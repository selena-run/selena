// 「项目里找文件」(`⌥M p f`)的**手感**验收 —— 打字到出结果之间不许有 IPC、不许有防抖。
//
// 文件名里的 `qopen` 是历史:面板从 `.qopen` 换成了 helm 的「文件」源(2026-08-17),
// 但这支探针要守的东西一个字没变 —— 索引一次性取走、打字路径上零 await。改名会断掉
// 一串 commit 里对它的引用,不值。
//
// 为什么非要真跑:这次优化的全部收益都在"每按一个键发生了什么"上。单测能证明
// rankMatches 排得对,却证明不了「按键 → 列表更新」这条链上没有 await:老实现每个键都
// `fs.findFiles`(一趟 IPC + 主进程重走整棵树,实测 xiaoai 那种大树 19–42ms),外面还压着
// 120ms 防抖 —— 连续打字时你看不到任何中间结果,这就是"比 VSCode 迟钝"的来源。
//
// 判据刻意分两层:
//   ① **调用计数**(硬判据,不受机器忙闲影响):整个打字过程 findFiles 必须是 0 次,
//      listAllFiles 只在浮层打开时 1 次。老实现在这里必然是"每键 1 次 findFiles"。
//   ② **按键→DOM 更新的延迟**(软判据,阈值放宽到 60ms):只用来拦住"又把 await 塞回
//      渲染路径"这种量级的退化 —— 120ms 防抖回来的话这条会红。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/qopen-perf-probe.mjs

import { mkdirSync, mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { launchApp, api, group, check, report, ok, eq, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'
import { trackTemp } from './cleanup.mjs'

group('⌥M p f 项目里找文件 —— 打字路径上没有 IPC')

// ── 一棵"够大"的假项目树 ──────────────────────────────────────────────────────
// 目录数比文件数更决定遍历成本(readdir 的次数),所以刻意做成 240 个目录 × 15 个文件。
// 名字里埋一批含 "alarm" 的文件,好断言排序把它们顶到前面。
const dir = trackTemp(mkdtempSync(join(tmpdir(), 'selena-e2e-qopen-')))
let made = 0
for (let d = 0; d < 240; d++) {
  const sub = join(dir, `src/pkg-${d}/mod-${d % 12}`)
  mkdirSync(sub, { recursive: true })
  for (let f = 0; f < 15; f++) {
    const name = d % 20 === 0 && f === 0 ? `alarm-judge-${d}.ts` : `unit-${d}-${f}.ts`
    writeFileSync(join(sub, name), `// ${d}/${f}\n`)
    made++
  }
}
mkdirSync(join(dir, 'Selena'), { recursive: true })

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': {
      projects: [
        { id: 'general', name: '日常工作台', kind: 'general', dir: join(dir, 'Selena') },
        { id: 'pBig', name: '大项目', kind: 'opened', dir }
      ],
      currentProjectId: 'pBig'
    },
    'selena-state.json': { version: 1, iconTheme: 'material' }
  }
})
await api(M.page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['general', 'pBig'])))
await M.page.reload()
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(500)

// ── 数 IPC 的次数:必须在**主进程**这一侧数 ────────────────────────────────────
//
// 第一版把 `window.api.fs.findFiles` 在页面里包了一层 —— 结果计数恒为 0,而"0 次调用"正好
// 就是这条测试想要的答案,于是它假绿了一轮。原因:contextBridge 暴露给页面的对象是**冻结**
// 的,赋值静默失效。所以改成在主进程替换 ipcMain 的 invoke handler,并且下面有一道
// `selfTest` —— 故意发一次真调用,计数器必须跳到 1。没有这道自检,这条测试就只是在
// 测"我的探针有没有坏"。
async function instrumentMain() {
  await M.app.evaluate(({ ipcMain }) => {
    const counts = { 'fs:find-files': 0, 'fs:list-all-files': 0 }
    globalThis.__ipcCounts = counts
    // `_invokeHandlers` 是 ipcMain.handle 存 handler 的私有 Map(Electron 内部实现)。
    const handlers = ipcMain._invokeHandlers
    for (const ch of Object.keys(counts)) {
      const orig = handlers.get(ch)
      if (!orig) throw new Error(`没有注册 ${ch} 的 handler,探针拦不到`)
      handlers.delete(ch)
      ipcMain.handle(ch, (...args) => {
        counts[ch]++
        return orig(...args)
      })
    }
  })
}
const ipcCounts = () => M.app.evaluate(() => globalThis.__ipcCounts)
const resetIpcCounts = () =>
  M.app.evaluate(() => {
    for (const k of Object.keys(globalThis.__ipcCounts)) globalThis.__ipcCounts[k] = 0
  })

/** 把「项目里找文件」开出来。走 channel:这支量的是**打字路径**,不是入口(前缀键到不了 page.keyboard)。 */
async function openPalette() {
  await M.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.send('shortcut:quick-open')
  })
  await M.page.waitForSelector('.helm__input', { timeout: 5000 })
  return 'ipc'
}

await instrumentMain()
// 探针自检:故意走一次真调用,计数器必须动。不动就说明拦截失败,下面的"0 次"毫无意义。
await api(M.page, () => window.api.fs.findFiles('zzz-self-test', 'pBig', 5))
const selfTest = await ipcCounts()
await resetIpcCounts()

const how = await openPalette()
console.log(`  \x1b[2m(浮层打开方式:${how};假项目 ${made} 个文件 / 240 个目录)\x1b[0m`)
await M.page.waitForSelector('.helm__row', { timeout: 5000 })

// 按键 → 列表 DOM 变化 的延迟,在页面内量(不含 Playwright 的往返噪声)。
await api(M.page, () => {
  window.__lat = []
  const lat = window.__lat
  let t0 = null
  document.querySelector('.helm__input').addEventListener(
    'keydown',
    () => {
      t0 = performance.now()
    },
    true
  )
  new MutationObserver(() => {
    if (t0 !== null) {
      lat.push(performance.now() - t0)
      t0 = null
    }
  }).observe(document.querySelector('.helm__list'), { childList: true, subtree: true, characterData: true })
})

for (const ch of 'alarm') {
  await M.page.keyboard.type(ch)
  await sleep(180) // 比老实现的 120ms 防抖更长 —— 老实现在这个间隔下"每键一次 IPC"跑得最足
}
await sleep(300)

const calls = await ipcCounts()
const lat = await api(M.page, () => window.__lat)
const rows = await api(M.page, () =>
  [...document.querySelectorAll('.helm__row')].slice(0, 5).map((r) => r.getAttribute('title'))
)
const hits = await api(M.page, () => {
  const first = document.querySelector('.helm__row')
  return {
    // `.hit` 而不是 `.helm__hit` —— 2026-08-16 三处候选列表统一走 ui-shared 的 markHits。
    marks: [...(first?.querySelectorAll('.hit') ?? [])].map((b) => b.textContent),
    icon: !!first?.querySelector('.ftree__icon')
  }
})

await check('QP-0', '探针自己是活的(拦得到 fs:find-files)', () => {
  eq(selfTest['fs:find-files'], 1, '自检时数到的 find-files 次数')
})
await check('QP-1', '打字过程中 fs:find-files 一次都没发(老实现:每键一次)', () => {
  eq(calls['fs:find-files'], 0, 'fs:find-files 次数')
})
await check('QP-2', '全量索引只拿一次', () => {
  eq(calls['fs:list-all-files'], 1, 'fs:list-all-files 次数')
})
await check('QP-3', '每次按键都让列表变了(没有被防抖吞掉)', () => {
  ok(lat.length >= 4, `列表更新次数=${lat.length}(打了 5 个字)`)
})
await check('QP-4', `按键→列表更新 ≤60ms(实测 max ${Math.max(...lat).toFixed(1)}ms)`, () => {
  ok(Math.max(...lat) < 60, `最慢一次 ${Math.max(...lat).toFixed(1)}ms`)
})
await check('QP-5', '排序把 alarm-* 顶到最前面', () => {
  ok(
    rows.length > 0 && rows[0].includes('alarm'),
    `第一行=${rows[0]}`
  )
})
await check('QP-6', '命中的字符有高亮,且图标是文件树那套主题图标', () => {
  eq(hits.marks.join(''), 'alarm', '高亮出来的字符')
  ok(hits.icon, '行内有 .ftree__icon')
})

// ── 缓存的两面:省了多少,以及会不会给出过期的列表 ────────────────────────────
// 新建文件必须让索引立刻失效 —— 否则"刚 new 出来的文件搜不到"就是这次优化引入的新 bug。
// 顺手量一下冷(刚失效,含整棵树遍历)/ 热(命中缓存)两次的耗时差,两个数都含一趟 IPC。
const NEW_FILE = 'src/pkg-0/mod-0/brand-new-marker.ts'
const timing = await api(M.page, async (rel) => {
  await window.api.fs.create(rel, false, 'pBig') // ← 这一步把索引标脏
  const t1 = performance.now()
  await window.api.fs.listAllFiles('pBig')
  const cold = performance.now() - t1
  const t2 = performance.now()
  const warmList = await window.api.fs.listAllFiles('pBig')
  return { cold, warm: performance.now() - t2, hasNew: warmList.includes(rel), total: warmList.length }
}, NEW_FILE)
console.log(
  `  \x1b[2m(索引:冷 ${timing.cold.toFixed(1)}ms / 热 ${timing.warm.toFixed(1)}ms,含 IPC;${timing.total} 条路径)\x1b[0m`
)

await check('QP-7', '新建的文件立刻能被搜到(索引失效没漏)', () => {
  ok(timing.hasNew, `新文件在索引里(共 ${timing.total} 条)`)
})

// 关掉重开一次:走的是"索引已经在缓存里"的那条路,列表仍要包含新文件。
await M.page.keyboard.press('Escape')
await M.page.waitForSelector('.helm', { state: 'detached', timeout: 5000 })
await openPalette()
await M.page.locator('.helm__input').type('brand-new-marker')
await sleep(200)
const found = await api(M.page, () =>
  [...document.querySelectorAll('.helm__row')].map((r) => r.getAttribute('title'))
)
await check('QP-8', '重开浮层后仍能搜到它(缓存没把旧列表端回来)', () => {
  ok(found.includes(NEW_FILE), `搜到的:${JSON.stringify(found.slice(0, 3))}`)
})

process.exit(report() ? 0 : 1)
