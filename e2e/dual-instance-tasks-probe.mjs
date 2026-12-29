// 两个实例、一份 tasks.json —— 用户 2026-08-17 报的那条:「我在调试用的 selena 里建了个待办,
// 正式版 selena 看不到」。
//
// 病根不是路径分叉:`electron-vite dev` 和 `Selena.app` 的 `app.getName()` 都是 package.json
// 里的 "selena"(`productName: Selena` 只改 .app 的名字),所以两边**共用**
// `~/Library/Application Support/selena/`。而 store 是「启动读一次进内存 → 之后只改内存 →
// 落盘整份覆写」,于是:
//   ① A 建的待办 B 的界面上不出现(B 永远不重读);
//   ② 更糟的是 B 下一次写盘会拿它启动时的旧快照把 A 那条**整份盖掉**,无声无息。
//
// 这里起两个 Electron 实例指向**同一个** profile,把这两条各钉一遍。① 靠 watchExternal
// (盯目录不是盯文件 —— 原子写 rename 换 inode,盯文件的 watcher 第一次写之后就哑了),
// ② 靠 store-file 的 rebase 钩子 + tasks.ts 的三方合并。
//
// ⚠️ 这份探针验的是**接线**,不是并发正确性:它能不能撞上竞态取决于两边去抖窗口错开多少毫秒 ——
//    实测加一行日志(多一次 statSync,~1ms)就能让它由红转绿。真正压并发的是
//    `e2e/store-lock-probe.mjs`(多进程压测,自带不加锁的对照组)。两份都要跑。
//
// 跑:node e2e/dual-instance-tasks-probe.mjs

import { launchApp, api } from './harness.mjs'
import { readFileSync } from 'fs'
import { join } from 'path'

const T0 = Date.now()
const ms = () => String(Date.now() - T0).padStart(5)
const onDiskTitles = (profile) => {
  try {
    return JSON.parse(readFileSync(join(profile, 'tasks.json'), 'utf8')).tasks.map((t) => t.title)
  } catch (e) {
    return `<读不到: ${e.code ?? e.message}>`
  }
}

const T = (label, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? `  — ${extra}` : ''}`)
  if (!ok) process.exitCode = 1
}

/** 轮询等一个条件成立(watch + 去抖是异步的,不能只测一次)。 */
async function until(fn, ms = 6000, step = 150) {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > ms) return null
    await new Promise((r) => setTimeout(r, step))
  }
}

const titles = (page) => api(page, async () => (await window.api.tasks.list()).tasks.map((t) => t.title))
const addTask = (page, title) => api(page, (t) => window.api.tasks.add({ title: t }), title)

const A = await launchApp()
console.log('profile =', A.profile)
// B 复用 A 的 profile —— 这就是「调试版和正式版共用 userData」的真实形态。
const B = await launchApp({ profile: A.profile })

try {
  // ── ① 双向可见 ────────────────────────────────────────────────────────────
  await addTask(A.page, '调试版建的')
  const seenInB = await until(async () => (await titles(B.page)).includes('调试版建的'))
  T('A 建的待办,B 不用重启就看得见', Boolean(seenInB), seenInB ? '' : `B 看到的是 ${JSON.stringify(await titles(B.page))}`)

  await addTask(B.page, '正式版建的')
  const seenInA = await until(async () => (await titles(A.page)).includes('正式版建的'))
  T('反过来也一样(B 建的 A 看得见)', Boolean(seenInA))

  // ── ② 谁也盖不掉谁 ────────────────────────────────────────────────────────
  // 这条才是真正会丢数据的那个:让两边**都**再写一次,然后看两条是不是都还在。
  const trace = async (tag) =>
    console.log(`  [${ms()}ms] ${tag}\n      A=${JSON.stringify(await titles(A.page))}\n      B=${JSON.stringify(await titles(B.page))}\n      盘=${JSON.stringify(onDiskTitles(A.profile))}`)

  await trace('并发写之前')
  await addTask(A.page, 'A 的第二条')
  await trace('A 加完(还在去抖窗口里)')
  await addTask(B.page, 'B 的第二条')
  await trace('B 加完')
  await new Promise((r) => setTimeout(r, 1500))
  await trace('等 1.5s(两边的去抖都该落盘了)')
  const all = await until(async () => {
    const t = await titles(A.page)
    return ['调试版建的', '正式版建的', 'A 的第二条', 'B 的第二条'].every((x) => t.includes(x)) ? t : null
  })
  T('四条待办一条不少 —— 后写的那次没把对方的整份盖掉', Boolean(all), all ? '' : `A 手里只有 ${JSON.stringify(await titles(A.page))}`)

  // 盘上那份也得是四条(界面对了但盘上少了 = 重启就没)。
  const onDisk = await until(async () => {
    const t = await titles(B.page)
    return ['调试版建的', '正式版建的', 'A 的第二条', 'B 的第二条'].every((x) => t.includes(x)) ? t : null
  })
  T('B 那边看到的也是同一份四条(两个实例最终一致)', Boolean(onDisk))

  // ── ③ 删除也要传得过去(合并里最容易做成"删不掉"的一头) ──────────────────
  const id = await api(B.page, async () => (await window.api.tasks.list()).tasks.find((t) => t.title === 'A 的第二条')?.id)
  await api(B.page, (x) => window.api.tasks.remove(x), id)
  const goneInA = await until(async () => !(await titles(A.page)).includes('A 的第二条'))
  T('B 删掉的那条,A 这边也跟着没了(不会被 A 的旧快照复活)', Boolean(goneInA))
} finally {
  await A.app.close()
  await B.app.close()
}
