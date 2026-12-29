// 装 / 升级 / 卸插件的文件操作。不碰 electron(选文件对话框在 index.ts),所以能在裸 node 里测。
//
// 流程(两步,中间是设置页的同意卡):
//   stage(来源)   → 拷 / 解压到 `plugins/.staging/<token>/`,读清单,算出同意卡要的东西
//   commit(token) → 原子换进 `plugins/<id>/`(已有的先挪到 .trash 再删)
//   discard(token)→ 删 staging
// 「本地目录」(开发中)不走 staging:同意卡照出,commit 只是把路径记进 devPaths(index.ts 做)。
//
// ⚠️ 解压用系统 tar。来源包是用户自己选的,「装了就是信任」(§4.3),这里不做防恶意包的加固
//    (GNU tar / bsdtar 默认都拒绝 `..` 和绝对路径成员,这层够挡手滑的包)。
//    插件市场下来的包(market.ts)也走这里:到这一步之前已经核过 sha256(和用户看到的那条索引对得上),
//    装之前照样过同意卡 —— 信任根是「用户选的源 + 同意卡」,不是这里的 tar。

import { execFile } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  MANIFEST_FILE,
  type PluginEgress,
  type PluginInstallPreview,
  type PluginManifest
} from '../../shared/plugins'
import { byPreference, hostProblem, type Discovered } from './plan'
import { readPluginDir } from './scan'

export interface Staged {
  token: string
  kind: PluginInstallPreview['kind']
  /** 拷好的目录(dev 来源 = 原路径本身)。 */
  dir: string
  from: string
  manifest: PluginManifest
}

export type StageResult = { ok: true; staged: Staged } | { ok: false; message: string; detail?: string }

const ARCHIVE_RE = /\.(tgz|tar\.gz)$/i

function untar(file: string, into: string): Promise<void> {
  return new Promise((res, rej) => {
    execFile('tar', ['-xzf', file, '-C', into], { timeout: 60_000 }, (err, _out, stderr) => {
      if (err) rej(new Error(stderr.trim() || err.message))
      else res()
    })
  })
}

/** npm pack 出来的包顶层是 `package/`;别的打包方式也常多套一层。根上没清单、只有一个子目录就往下走一层。 */
function manifestRoot(dir: string): string {
  if (existsSync(join(dir, MANIFEST_FILE))) return dir
  const subs = readdirSync(dir).filter((n) => !n.startsWith('.') && statSync(join(dir, n)).isDirectory())
  if (subs.length === 1 && existsSync(join(dir, subs[0], MANIFEST_FILE))) return join(dir, subs[0])
  return dir
}

export function stagingRoot(installedDir: string): string {
  return join(installedDir, '.staging')
}

/** 启动时清掉上次没走完的 staging / trash(装到一半退出了)。 */
export function sweepLeftovers(installedDir: string): void {
  for (const d of [stagingRoot(installedDir), join(installedDir, '.trash')]) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      // 删不掉下次再说,不挡启动。
    }
  }
}

function unusable(d: Discovered, message: string): StageResult {
  return { ok: false, message: d.needsUpdate ?? message, detail: (d.manifestErrors ?? []).join('\n') }
}

/** 把来源拷 / 解压进 staging 并读清单。`dev` = 本地目录,不拷。 */
export async function stage(from: string, kind: 'copy' | 'dev', installedDir: string): Promise<StageResult> {
  const token = randomBytes(8).toString('hex')
  if (kind === 'dev') {
    const d = readPluginDir(resolve(from), 'dev')
    if (!d.manifest) return unusable(d, '这个目录不是一个能用的插件')
    return { ok: true, staged: { token, kind: 'dev', dir: resolve(from), from, manifest: d.manifest } }
  }
  const box = join(stagingRoot(installedDir), token)
  try {
    mkdirSync(box, { recursive: true })
    let isDir = false
    try {
      isDir = statSync(from).isDirectory()
    } catch {
      return { ok: false, message: `找不到:${from}` }
    }
    if (isDir) {
      // .git / node_modules/.cache 之类不进安装目录;node_modules 本身要留(插件自带的依赖)。
      cpSync(from, box, { recursive: true, filter: (src) => basename(src) !== '.git' })
    } else if (ARCHIVE_RE.test(from)) {
      await untar(from, box)
    } else {
      rmSync(box, { recursive: true, force: true })
      return { ok: false, message: '只认插件目录或 .tgz / .tar.gz 包' }
    }
    const root = manifestRoot(box)
    const d = readPluginDir(root, 'installed')
    if (!d.manifest) {
      rmSync(box, { recursive: true, force: true })
      return unusable(d, '这不是一个能用的插件')
    }
    return { ok: true, staged: { token, kind: 'install', dir: root, from, manifest: d.manifest } }
  } catch (e) {
    rmSync(box, { recursive: true, force: true })
    return { ok: false, message: '拷贝 / 解压失败', detail: (e as Error).message }
  }
}

const egressKey = (e: PluginEgress): string => `${e.host}\u0000${e.when}`

/** 同意卡要的东西。升级时只列**新增**的能力和出口 —— 用户已经同意过的不再让他读一遍。加本地开发目录不算升级,全列。 */
export function previewOf(s: Staged, all: Discovered[], apiVersion: string, platform: string): PluginInstallPreview {
  const m = s.manifest
  const copies = all.filter((d) => d.id === m.id)
  const ranked = byPreference(copies, apiVersion, platform)
  // 和哪份比:已安装的里在用的那份;没装过就是现在在用的那份。
  const prev = s.kind === 'dev' ? undefined : (ranked.find((d) => d.source === 'installed') ?? ranked[0])?.manifest
  let kind = s.kind
  if (kind !== 'dev' && prev) kind = prev.version === m.version ? 'reinstall' : 'upgrade'
  const addedCapabilities = prev ? m.capabilities.filter((c) => !prev.capabilities.includes(c)) : [...m.capabilities]
  const prevEgress = new Set((prev?.egress ?? []).map(egressKey))
  const addedEgress = m.egress.filter((e) => !prevEgress.has(egressKey(e)))
  // 协议按名字比:同一个协议只改了 why 不算新增(能开的东西没变)。
  const prevSchemes = new Set((prev?.externalSchemes ?? []).map((s) => s.scheme))
  const addedSchemes = (m.externalSchemes ?? []).filter((s) => !prevSchemes.has(s.scheme))
  const warnings: string[] = []
  const why = hostProblem(m, apiVersion, platform)
  if (why) warnings.push(`${why.message} —— 装上也起不来`)
  for (const r of m.requires ?? []) {
    if (!all.some((d) => d.id === r && d.manifest)) warnings.push(`它依赖的插件 ${r} 没装`)
  }
  // 装完用的是哪一份:和 plan.ts 同一把尺子比,别在这里另写一套「谁压过谁」。
  const now = ranked[0]
  const mine: Discovered = { id: m.id, dir: s.dir, source: s.kind === 'dev' ? 'dev' : 'installed', manifest: m }
  const rest = copies.filter((d) => (mine.source === 'dev' ? d.dir !== mine.dir : d.source !== 'installed'))
  const then = byPreference([...rest, mine], apiVersion, platform)[0]
  if (then !== mine) {
    if (then.source === 'dev') warnings.push(`本地目录那份优先(${then.dir})—— 装了也用不上`)
    else warnings.push(why ? `装了也用不上,用的还是自带的 ${then.manifest?.version}` : `自带的 ${then.manifest?.version} 比这份新 —— 装了也用不上`)
  } else if (now?.manifest && now.source !== mine.source) {
    const v = now.manifest.version
    if (mine.source === 'dev') warnings.push(`会盖过${now.source === 'builtin' ? '自带' : '已装'}的 ${v}(移除本地目录后那份回来)`)
    else warnings.push(`会盖过自带的 ${v}(卸载后自带的那份回来)`)
  }
  return {
    token: s.token,
    kind,
    manifest: m,
    from: s.from,
    ...(prev && kind !== 'install' && kind !== 'dev' ? { previousVersion: prev.version } : {}),
    addedCapabilities,
    addedEgress,
    addedSchemes,
    warnings
  }
}

function inside(parent: string, child: string): boolean {
  return resolve(child).startsWith(resolve(parent) + sep)
}

/** 是不是同一个目录。比 inode 不比路径:Mac 的卷不分大小写,`Kindle` 和 `kindle` 是同一个。链接本身算另一个(删它不伤源码)。 */
function sameDir(a: string, b: string): boolean {
  try {
    const [x, y] = [lstatSync(a), lstatSync(b)]
    return x.dev === y.dev && x.ino === y.ino
  } catch {
    return false
  }
}

/** 把 staging 里的那份换进 `plugins/<id>/`。旧的先整个挪走再删,换的那一下是一次 rename。 */
export function commit(s: Staged, installedDir: string, all: readonly Discovered[]): void {
  const target = join(installedDir, s.manifest.id)
  if (all.some((d) => d.source === 'dev' && sameDir(d.dir, target))) throw new Error(`${target} 是在用的本地目录,装进去会盖掉它;先移除本地目录`)
  const trash = join(installedDir, '.trash', `${s.manifest.id}-${Date.now()}`)
  mkdirSync(join(installedDir, '.trash'), { recursive: true })
  const parked: Array<{ from: string; to: string }> = []
  const park = (dir: string): void => {
    const to = `${trash}-${parked.length}`
    renameSync(dir, to)
    parked.push({ from: dir, to })
  }
  try {
    // 手拷进来、目录名和 id 不一样的旧版本:也挪走,不然里面有更高的版本时,装完用的还是它。
    for (const d of all) {
      if (d.id === s.manifest.id && d.source === 'installed' && inside(installedDir, d.dir) && resolve(d.dir) !== resolve(target)) park(d.dir)
    }
    if (existsSync(target)) park(target)
    renameSync(s.dir, target)
  } catch (e) {
    // 换不进去就把旧的都挪回来,别让用户「升级失败 = 插件没了」。
    for (const { from, to } of parked) if (!existsSync(from)) renameSync(to, from)
    throw e
  }
  discard(s, installedDir)
  for (const { to } of parked) rmSync(to, { recursive: true, force: true })
}

export function discard(s: Staged, installedDir: string): void {
  if (s.kind === 'dev') return
  rmSync(join(stagingRoot(installedDir), s.token), { recursive: true, force: true })
}

/** 删已装的插件目录。只删 installedDir 底下的;数据目录和密钥**不删**(重装回来还在)。 */
export function uninstall(d: Discovered, installedDir: string): void {
  if (d.source !== 'installed' || !inside(installedDir, d.dir)) throw new Error('只能卸载「已安装」来源的插件')
  rmSync(d.dir, { recursive: true, force: true })
}
