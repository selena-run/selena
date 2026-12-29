// mermaid 被**外部化**之后还画不画得出图(2026-10-22)。
//
// 背景:`electron.vite.config.ts` 的 `vendorExternal()` 把 `import('mermaid')` 原样改写成了
// `import('../vendor/mermaid.js')`,产物由另一趟构建打好、再由 `scripts/vendor-renderer.mjs`
// 同步进 `out/renderer/vendor/`。省下的时间很实在(这台机器上 renderer 构建 38.5s → 15.7s),
// 但引入了一个**只在运行期才暴露**的失败形态:
//
//   那条 `../vendor/…` 是**写死的相对路径**。rollup 不会替外部化的 specifier 重算路径,
//   所以它赌的是"引用它的 chunk 落在 out/renderer/assets/ 这一层"。赌错了的症状是
//   file:// 下一个 404 —— 而 `ui-shared.tsx` 的 MermaidFigure 在渲染失败时会**退回原样的
//   ```mermaid 代码块**(那是有意的降级),于是界面上只是"图变成了代码块",
//   没有报错、没有红、没有崩溃。单测测不到(vi.mock 掉了 mermaid),
//   jsdom 也测不到(缺 CSSStyleSheet)。
//
// 所以必须在**真 Electron + 真 file:// 产物**这一层量。e2e 的 harness 会摘掉
// `ELECTRON_RENDERER_URL`,走的正是 `loadFile(out/renderer/index.html)` 这条生产路径。
//
// 跑法:
//   node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/mermaid-vendor-probe.mjs
//
// ── 三张图为什么挑这三种 ─────────────────────────────────────────────────────
// vendor 产物是 123 个文件,不是一个大球:mermaid 自己按图种做了动态 import。所以验的不只是
// "入口拿得到",还要验**vendor 内部那一圈相对 import 也解析得了**(它们相对的是
// out/renderer/vendor/ 而不是 assets/)。三种图分别落在不同的 chunk 上:
//   · flowchart       → 还会额外走 `@mermaid-js/layout-elk`(`wantsElk()` 对 flowchart/graph
//                       恒为真,见 src/shared/mermaid.ts:94)⇒ **两个外部化入口一起验到**
//   · sequenceDiagram → 另一个懒 chunk,dagre 那条路
//   · stateDiagram-v2 → 又一个懒 chunk,而且会走 mermaid.ts 里"间距不够就调大重渲一次"的二次渲染

import { readFileSync, readdirSync } from 'node:fs'

import { launchApp, api, group, check, report, ok, until } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('mermaid 外部化 —— 真 file:// 产物里还画不画得出来')

const DIAGRAMS = {
  flowchart: ['flowchart TD', '  A["接到需求"] --> B["先量一遍"]', '  B --> C["再动手"]'].join('\n'),
  // 给 MV-5 用。四个节点宽窄不一是故意的:ELK 装箱按面积排序,一样大就看不出乱序。
  loose: [
    'flowchart TB',
    '  subgraph S[一层]',
    '    direction TB',
    '    A[松散甲]',
    '    B[松散乙,这一个特别特别宽]',
    '    C[松散丙,中等宽]',
    '    D[松散丁]',
    '  end',
    '  S --> Z[下一层]'
  ].join('\n'),
  sequence: ['sequenceDiagram', '  用户->>应用: 点一下', '  应用-->>用户: 画出来'].join('\n'),
  state: ['stateDiagram-v2', '  [*] --> 待构建', '  待构建 --> 已缓存: 指纹对得上', '  已缓存 --> [*]'].join('\n')
}

const WANT = Object.keys(DIAGRAMS).length
const log = [{ id: 1, kind: 'user', text: '画几张图。' }]
let n = 2
for (const [name, src] of Object.entries(DIAGRAMS)) {
  log.push({ id: n++, kind: 'assistant', text: `这是 ${name}:\n\n\`\`\`mermaid\n${src}\n\`\`\`` })
}

const TABS = [
  { id: 'mmd', title: 'mermaid vendor', model: '', effort: 'medium', mode: 'manual', projectId: 'general', sessionId: null, log }
]

const { app, page } = await launchApp({
  seed: { ...defaultSeed(), 'selena-state.json': { version: 1, tabs: TABS, activeTabId: 'mmd' } }
})

// ⚠️ 这两个收集器必须在**等图画出来之前**挂好。失败形态是静默降级,到时候 DOM 上什么线索都
//    没有,控制台那条 404 / pageerror 是唯一的证据。事后再去翻是翻不到的。
const pageErrors = []
const consoleErrors = []
const failedRequests = []
page.on('pageerror', (e) => pageErrors.push(String(e)))
page.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(m.text())
})
page.on('requestfailed', (r) => failedRequests.push(`${r.url()} —— ${r.failure()?.errorText ?? '?'}`))

const svgCount = () => api(page, () => document.querySelectorAll('.chat__log .md-mermaid svg').length)
/** 降级回 ```mermaid 代码块的有几块 —— 这就是"图没画出来"长的样子。 */
const fallbackCount = () =>
  api(page, () => document.querySelectorAll('.chat__log .md-mermaid pre, .chat__log pre code.language-mermaid').length)

await check('MV-1', '几张图都真的画成了 <svg>', async () => {
  // 冷渲染:第一张要先下载 vendor/mermaid.js(821KB)+ 它那串懒 chunk,给够时间。
  await until(async () => (await svgCount()) >= WANT, { timeout: 30_000, label: `${WANT} 张 mermaid svg` })
  const svg = await svgCount()
  const fb = await fallbackCount()
  ok(svg >= WANT, `画出来的 svg 数 = ${svg}(要 ≥${WANT})`)
  ok(fb === 0, `退回代码块的有 ${fb} 块(要 0)—— 有的话就是渲染失败被静默降级了`)
})

// ⚠️ 这一条**第一版是死的**。原来写的是"收集 `requestfailed` 事件,vendor 那几条要为 0" ——
//    实测把 out/renderer/vendor/mermaid.js 删掉之后它**照样绿**:file:// 下失败的动态
//    `import()` 根本不发 `requestfailed`。对照组和实验组读数一样 = 没有分辨力
//。
//    改成从页面里**真 import 一次**:这是唯一能同时覆盖两个入口、而且删文件就会红的量法。
await check('MV-2', '两个 vendor 入口都能从页面里真 import 到', async () => {
  const r = await api(page, async () => {
    const out = {}
    for (const name of ['mermaid', 'layout-elk']) {
      try {
        const m = await import(new URL(`./vendor/${name}.js`, location.href).href)
        out[name] = m && m.default ? 'ok' : `拿到了模块但没有 default(${Object.keys(m ?? {}).join(',')})`
      } catch (e) {
        out[name] = `✗ ${String(e).slice(0, 200)}`
      }
    }
    return out
  })
  // ⚠️ 这条**不是** MV-1 的重复。实测对照组:只删 `vendor/layout-elk.js`,**MV-1 照样全绿** ——
  //    因为 `src/shared/mermaid.ts:353` 写着"ELK 砸了就退回 dagre 再画一次"(那是正确的产品
  //    行为)。结果就是 elk 这个入口整个坏掉也只表现为"图的布局换了一种",肉眼和 svg 计数
  //    都看不出来。只有在这儿直接 import 才抓得到。
  for (const [name, verdict] of Object.entries(r)) ok(verdict === 'ok', `vendor/${name}.js → ${verdict}`)
  // 顺带把失败请求报出来 —— **不作为判据**(上面刚说了它对这个失败形态是瞎的),只给现场。
  if (failedRequests.length) console.log(`      (另有 ${failedRequests.length} 条失败请求,仅供现场参考)`)
})

await check('MV-3', '渲染期间没有未捕获的异常', async () => {
  // 盯的是**另一类**坏法:DI 循环引用那种(monaco 那次的 `reading 'serviceIds'`)。
  // 它不会让 svg 数变 0,所以 MV-1 盖不住它,得单独有一条。
  //
  // ⚠️ 这一条的分辨力**没有被实测过** —— "删掉 vendor/mermaid.js" 那个对照组里它是绿的,
  //    因为 ui-shared.tsx 把渲染失败 catch 掉降级成代码块了,错误压根没冒到 window 上。
  //    也就是说:它绿**不代表** vendor 这条路没问题(那件事归 MV-1 和 MV-2 管)。
  //    真要给它造对照组得去改 monaco/mermaid 内部的初始化顺序,代价远大于收益,先这样。
  ok(pageErrors.length === 0, pageErrors.length ? `pageerror ${pageErrors.length} 条:\n      ${pageErrors.join('\n      ')}` : '0 条')
  const mmd = consoleErrors.filter((s) => /mermaid|vendor|Failed to fetch dynamically imported/i.test(s))
  ok(mmd.length === 0, mmd.length ? `控制台错误 ${mmd.length} 条:\n      ${mmd.join('\n      ')}` : '0 条')
})

await check('MV-4', '产物里引的确实是 ../vendor/,不是又打回包里了', async () => {
  // 防的是"插件被谁顺手注释掉了,于是优化静默没了" —— 那种退化**所有**功能测试都是绿的,
  // 只有构建变慢,而没人会每天盯着秒表。
  const dir = new URL('../out/renderer/assets/', import.meta.url)
  const hit = readdirSync(dir).filter(
    (f) => f.endsWith('.js') && readFileSync(new URL(f, dir), 'utf8').includes('../vendor/mermaid.js')
  )
  ok(hit.length === 1, `引用 ../vendor/mermaid.js 的 chunk 有 ${hit.length} 个(要正好 1 个):${hit.join(', ')}`)
})

await check('MV-5', '框里互不相连的节点按源码顺序排成一行(我们改 ELK 的那一层真的生效了)', async () => {
  // `src/shared/mermaid-elk.ts` 改的是 elkjs 的原型,前提是它和适配层用的是**同一份** elkjs。
  // 打包时要是分成了两份,补丁打在没人用的那份上:图照画、不报错,只是又变回一摞乱序的方块。
  // 单测和 MV-1/MV-2 都看不见,只有在真产物里量位置才行。
  const rows = await api(page, () => {
    const svg = [...document.querySelectorAll('.chat__log .md-mermaid svg')].find((s) => s.textContent.includes('松散甲'))
    return [...svg.querySelectorAll('.node')]
      .map((n) => ({ t: n.textContent.trim(), r: n.getBoundingClientRect() }))
      .filter((n) => n.t.startsWith('松散'))
      .sort((a, b) => a.r.left - b.r.left)
      .map((n) => ({ t: n.t.slice(0, 3), mid: Math.round((n.r.top + n.r.bottom) / 2) }))
  })
  const order = rows.map((r) => r.t).join(' ')
  ok(order === '松散甲 松散乙 松散丙 松散丁', `从左到右 = ${order}`)
  const spread = Math.max(...rows.map((r) => r.mid)) - Math.min(...rows.map((r) => r.mid))
  ok(spread <= 2, `四个节点的中线最多差 ${spread}px(要 ≤2,也就是同一行)`)
})

await app.close()
report()
