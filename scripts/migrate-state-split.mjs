#!/usr/bin/env node
// 一次性迁移:把 selena-state.json 里内联的 tabs[].log 搬到 userData/tab-cold/(每 tab 一文件)。
//
//   node scripts/migrate-state-split.mjs                    # 迁本机默认的两个 userData(selena、selena-dev)
//   node scripts/migrate-state-split.mjs "<userData 目录>"   # 只迁指定的(可以给多个)
//
// 打包版的 userData 在 mac 上是 `~/Library/Application Support/selena`(app.getName() 是
// package.json 的 "selena",productName 不影响它);调试版是同级的 `selena-dev`(user-data.ts)。
//
// 为什么是独立脚本、不进 Selena:迁移只跑一次,留在应用里就是一段永远在
// 启动路径上、却再也不会被走到的代码。新版 Selena 发现盘上还是旧格式会**拒绝启动**并提示跑本脚本
// (main/index.ts + store.ts 的 stateHasInlineLogs),不会拿一份没有日志的 state 把旧文件盖掉。
// e2e harness 也调这里的 migrateUserData —— 探针的种子都还是内联 log 的旧形状。
//
// ── 顺序就是全部的正确性 ───────────────────────────────────────────────────────
//   ① 备份 selena-state.json.pre-split(只在第一次迁移时留;已有就不动 —— 留最早那份)
//   ② 每个 tab 的日志原子写进 tab-cold/(tmp → fsync → rename),目录 fsync
//   ③ 逐个读回核对(tabId、内容逐字节一致)—— 有一个不对就停,state 不动
//   ④ 原子重写 selena-state.json:去掉 log、version=2。**这一步是唯一的提交点。**
// ④ 之前任何一步崩了,selena-state.json 还是完整的旧文件 → 新版启动照样拒绝 → 再跑一遍本脚本,
// 冷文件被同样的内容覆盖(幂等),不会丢、不会重复。④ 自己是 rename,要么旧要么新。
//
// ⚠️ 冷文件的目录名、文件名规则、文件格式必须和 src/main/tab-cold.ts 逐字一致(闸在
//    src/main/tab-cold.test.ts:同一批怪 id 两边算出来的文件名全等,脚本写的文件应用读得回来)。

import { createHash } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeSync
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const STATE_FILE = 'selena-state.json'
export const BACKUP_SUFFIX = '.pre-split'
/** = src/main/tab-cold.ts 的 COLD_DIR */
export const COLD_DIR = 'tab-cold'
/** = src/main/tab-cold.ts 的 COLD_VERSION */
export const COLD_VERSION = 1
/** = src/shared/store.ts 的 STORE_VERSION(拆分之后那一版) */
export const SPLIT_STORE_VERSION = 2

/** = src/main/tab-cold.ts 的 coldFileName。改一边必须改另一边。 */
export function coldFileName(tabId) {
  const safe = tabId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40)
  const h = createHash('sha1').update(tabId, 'utf8').digest('hex').slice(0, 10)
  return `${safe}.${h}.json`
}

/** 原子写:tmp → fsync → rename。tmp 名带 pid,和应用自己的中转文件(`.<pid>.tmp`)区分开。 */
function writeAtomic(path, text) {
  const tmp = `${path}.migrate-${process.pid}.tmp`
  const fd = openSync(tmp, 'w')
  try {
    writeSync(fd, text, 0, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, path)
}

/** 目录 fsync:让 rename 本身落盘。有的平台不支持对目录 fsync(会抛 EISDIR/EPERM),那就算了。 */
function fsyncDir(dir) {
  let fd
  try {
    fd = openSync(dir, 'r')
    fsyncSync(fd)
  } catch {
    /* 尽力而为 */
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** 上一趟崩在写到一半时留下的中转文件(任何 pid 的)。应用的 GC 只认 `*.json`,不清它们。 */
function sweepStaleTmp(dir) {
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const n of names) if (/\.migrate-\d+\.tmp$/.test(n)) rmSync(join(dir, n), { force: true })
}

function copyDurable(from, to) {
  const tmp = `${to}.migrate-${process.pid}.tmp`
  copyFileSync(from, tmp)
  const fd = openSync(tmp, 'r+')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, to)
}

/**
 * 这个 userData 是不是有个 Selena 正开着。Chromium 在 user-data-dir 里放一个 `SingletonLock`
 * 软链,指向 `<hostname>-<pid>`。pid 还活着就当在跑。
 *
 * 判不出来(没有这个软链 / 格式不认识)回 false —— 那种情况下就算真在跑,迁完之后旧版 Selena
 * 再写一次内联 log 的 state,新版启动时会拒绝并提示再跑一遍本脚本,不会丢数据。
 */
export function selenaRunningIn(dir) {
  let target
  try {
    target = readlinkSync(join(dir, 'SingletonLock'))
  } catch {
    return false
  }
  const pid = Number(/-(\d+)$/.exec(target)?.[1])
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM' // 进程在、只是不归我们 —— 也算在跑
  }
}

/**
 * 迁一个 userData 目录。返回 `{ status, tabs, bytes }`:
 *   · 'absent'   —— 没有 selena-state.json
 *   · 'already'  —— 没有内联 log(已经迁过 / 本来就没有)
 *   · 'migrated' —— 迁完了;`tabs` 是写了几个冷文件,`bytes` 是它们的总大小
 * 出错就抛,**抛的时候 selena-state.json 一定还是原样**(见文件头的顺序)。
 *
 * `opts.backup`(默认 true)留 .pre-split 备份;`opts.checkRunning`(默认 true)拒绝迁正在用的目录;
 * `opts.onStep(name, info)` 测试用,在每一步之后回调 —— 在里面抛错就是"崩在这一步"。
 */
export function migrateUserData(dir, opts = {}) {
  const { backup = true, checkRunning = true, onStep = () => {} } = opts
  const statePath = join(dir, STATE_FILE)
  if (!existsSync(statePath)) return { status: 'absent', tabs: 0, bytes: 0 }

  const text = readFileSync(statePath, 'utf8')
  // 解析不了就停:这份文件坏了是另一件事,不该由迁移脚本决定怎么处理(应用的 readJson 会另存 .corrupt)。
  const raw = JSON.parse(text)
  const tabs = raw && typeof raw === 'object' && Array.isArray(raw.tabs) ? raw.tabs : []
  const carrying = tabs.filter((t) => t && typeof t === 'object' && Array.isArray(t.log))
  if (carrying.length === 0) return { status: 'already', tabs: 0, bytes: 0 }

  if (checkRunning && selenaRunningIn(dir)) {
    throw new Error(`${dir} 里有一个 Selena 正在运行,先退出它(⌘Q)再迁移`)
  }

  sweepStaleTmp(dir)
  sweepStaleTmp(join(dir, COLD_DIR))

  // ① 备份
  const backupPath = statePath + BACKUP_SUFFIX
  if (backup && !existsSync(backupPath)) copyDurable(statePath, backupPath)
  onStep('backup')

  // ② 冷文件。只认 id 是非空字符串的(应用的 coerce 会丢掉别的,它们本来就读不回来)。
  //    同一个 id 出现两次(手改过的存档):后面那条赢 —— 和应用 coerce 后 find() 拿到的不一样,
  //    但这种存档应用自己也会在下一次保存时只留一份,不值得更多逻辑。
  const coldDir = join(dir, COLD_DIR)
  mkdirSync(coldDir, { recursive: true })
  const written = new Map() // fileName → { tabId, text }
  for (const t of carrying) {
    if (typeof t.id !== 'string' || !t.id) continue
    const body = JSON.stringify({ v: COLD_VERSION, tabId: t.id, log: t.log })
    const name = coldFileName(t.id)
    writeAtomic(join(coldDir, name), body)
    written.set(name, { tabId: t.id, text: body })
    onStep('cold', { tabId: t.id })
  }
  fsyncDir(coldDir)

  // ③ 读回核对。核的是"写下去的字节就是我要写的字节",外加 tabId 对得上 —— 应用读冷文件时也核这个。
  let bytes = 0
  for (const [name, { tabId, text: body }] of written) {
    const back = readFileSync(join(coldDir, name), 'utf8')
    if (back !== body) throw new Error(`读回核对失败:${name}(tab ${tabId})内容和写入的不一致,state 未改动`)
    if (JSON.parse(back).tabId !== tabId) throw new Error(`读回核对失败:${name} 里的 tabId 不是 ${tabId},state 未改动`)
    bytes += Buffer.byteLength(back, 'utf8')
  }
  onStep('verified')

  // ④ 提交点:去掉 log 的 state。紧凑 JSON —— 和应用自己写的格式一样(store.ts 的 writer)。
  const next = {
    ...raw,
    version: SPLIT_STORE_VERSION,
    tabs: tabs.map((t) => {
      if (!t || typeof t !== 'object' || !('log' in t)) return t
      const { log: _drop, ...meta } = t
      return meta
    })
  }
  writeAtomic(statePath, JSON.stringify(next))
  fsyncDir(dir)
  onStep('committed')
  return { status: 'migrated', tabs: written.size, bytes }
}

/** 命令行不给目录时迁哪些:本机两个 userData(打包版 / 调试版)。 */
export function defaultUserDataDirs() {
  const base =
    process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Application Support')
      : process.platform === 'win32'
        ? process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming')
        : process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config')
  return ['selena', 'selena-dev'].map((n) => join(base, n))
}

function main(argv) {
  const dirs = argv.length ? argv : defaultUserDataDirs()
  let failed = false
  for (const dir of dirs) {
    try {
      const t0 = Date.now()
      const r = migrateUserData(dir)
      if (r.status === 'absent') console.log(`· ${dir}:没有 ${STATE_FILE},跳过`)
      else if (r.status === 'already') console.log(`· ${dir}:已经是新格式,不用迁`)
      else
        console.log(
          `✓ ${dir}:${r.tabs} 个 tab 的聊天记录 → ${COLD_DIR}/(${(r.bytes / 1048576).toFixed(1)}MB,${Date.now() - t0}ms);` +
            `原文件备份在 ${STATE_FILE}${BACKUP_SUFFIX}`
        )
    } catch (err) {
      failed = true
      console.error(`✗ ${dir}:${err instanceof Error ? err.message : String(err)}`)
    }
  }
  process.exitCode = failed ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2))

