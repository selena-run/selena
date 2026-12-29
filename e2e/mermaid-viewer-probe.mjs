// mermaid 看大图(renderer/src/mermaid-viewer.tsx)的真 Electron 验收。
//
// jsdom 那份单测(mermaid-viewer.test.tsx)钉的是算术和状态机;这里钉 jsdom 量不出来的:
//   · 按钮真的落在图**可见部分**的左上角(rect 是真排版出来的);
//   · 查看层里克隆出来的图和气泡里那张**同一种排版**(标签宽 / 图宽之比一致 —— 换渲染上下文
//     导致字宽变化、标签探出框外,是这条路最可能的坏法,见 mermaid-viewer.tsx 文件头);
//   · 捏合(ctrl+wheel)以光标为不动点、拖动真的平移、Esc 走取消链关掉。
// 截图落在 .selena-out/mermaid-viewer/。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/mermaid-viewer-probe.mjs

import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchApp, api, group, check, report, ok, until, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', '.selena-out', 'mermaid-viewer')
mkdirSync(OUT, { recursive: true })

group('mermaid 看大图')

// 一张又宽又密的图:气泡里被 max-width:100% 压得字很小,正是要放大看的那种。
const lines = ['flowchart LR']
for (let k = 0; k < 14; k++) lines.push(`  S${k}["第 ${k} 步 · 读取配置并校验签名"] -->|"通过 ${k}"| S${k + 1}["第 ${k + 1} 步"]`)
lines.push('  S3 --> X["旁路:失败重试三次后告警"]', '  X -.-> S9')
const MERMAID = '```mermaid\n' + lines.join('\n') + '\n```'

const TABS = [
  {
    id: 'm', title: '看大图', model: '', effort: 'medium', mode: 'manual', projectId: 'general', sessionId: null,
    log: [
      { id: 1, kind: 'user', text: '画一张流程图' },
      { id: 2, kind: 'assistant', text: `整条链路是这样:\n\n${MERMAID}\n\n后面还有一段说明文字。` }
    ]
  }
]

const { app, page } = await launchApp({
  seed: { ...defaultSeed(), 'selena-state.json': { version: 1, tabs: TABS, activeTabId: 'm' } }
})
const snap = (name) => page.screenshot({ path: join(OUT, `${name}.png`) })

await until(() => api(page, () => !!document.querySelector('.chat__log .md-mermaid svg')), { timeout: 30_000, label: '图画出来' })
await sleep(400)

const figBox = () =>
  api(page, () => {
    const r = document.querySelector('.chat__log .md-mermaid').getBoundingClientRect()
    return { left: r.left, top: r.top, w: r.width, h: r.height }
  })
const btnBox = () =>
  api(page, () => {
    const b = document.querySelector('.mzv-hover')
    if (!b) return null
    const r = b.getBoundingClientRect()
    return { left: r.left, top: r.top, w: r.width, h: r.height, opacity: getComputedStyle(b).opacity }
  })

await check('V1', '指针没进图之前没有按钮', async () => {
  await page.mouse.move(5, 5)
  await sleep(150)
  ok((await btnBox()) === null, '按钮不该在')
})

await check('V2', '指针进图 ⇒ 按钮出现在图左上角(+8px)', async () => {
  const f = await figBox()
  // 图可能比聊天区宽(不该,max-width:100%)—— 量一下顺手记下。
  await page.mouse.move(f.left + f.w / 2, f.top + f.h / 2)
  await sleep(300)
  const b = await btnBox()
  ok(b !== null, '按钮应该出现')
  ok(Math.abs(b.left - (f.left + 8)) <= 1 && Math.abs(b.top - (f.top + 8)) <= 1, `按钮在 ${b.left},${b.top},图左上 ${f.left},${f.top}`)
  ok(Number(b.opacity) > 0.9, `淡入完应该不透明,实际 ${b.opacity}`)
  const curs = await api(page, () => getComputedStyle(document.querySelector('.mzv-hover')).cursor)
  ok(curs === 'pointer', `悬停按钮光标应是 pointer,实际 ${curs}`)
  await snap('1-hover')
})

await check('V3', '指针挪到按钮上不消失,挪出图就收起', async () => {
  const b = await btnBox()
  await page.mouse.move(b.left + b.w / 2, b.top + b.h / 2)
  await sleep(150)
  ok((await btnBox()) !== null, '在按钮上时应该还在')
  const f = await figBox()
  await page.mouse.move(f.left + f.w / 2, f.top + f.h + 60)
  await sleep(150)
  ok((await btnBox()) === null, '挪出图应该收起')
})

/** 一个节点标签宽 / 整张图宽 —— 同一种排版这个比例应该一模一样。 */
const labelRatio = (rootSel) =>
  api(
    page,
    (sel) => {
      const root = document.querySelector(sel)
      const svg = root?.querySelector('svg')
      const lab = root?.querySelector('.nodeLabel')
      if (!svg || !lab) return null
      return lab.getBoundingClientRect().width / svg.getBoundingClientRect().width
    },
    rootSel
  )

let chatRatio = null
await check('V4', '点按钮 ⇒ 全屏查看层,克隆的 id 全部改过名', async () => {
  chatRatio = await labelRatio('.chat__log .md-mermaid')
  const f = await figBox()
  await page.mouse.move(f.left + f.w / 2, f.top + f.h / 2)
  await sleep(200)
  const b = await btnBox()
  await page.mouse.click(b.left + b.w / 2, b.top + b.h / 2)
  await until(() => api(page, () => !!document.querySelector('.mzv__layer svg')), { label: '查看层挂上' })
  await sleep(350)
  const info = await api(page, () => {
    const svg = document.querySelector('.mzv__layer svg')
    const ids = [...svg.querySelectorAll('[id]')].map((e) => e.id).concat(svg.id)
    const dup = ids.filter((id) => document.querySelectorAll(`[id="${CSS.escape(id)}"]`).length > 1)
    return {
      n: ids.length,
      bad: ids.filter((id) => !id.endsWith('-zv')).length,
      dup: dup.length,
      markers: svg.querySelectorAll('marker').length,
      pct: document.querySelector('.mzv .imgtools__pct')?.textContent,
      focused: document.activeElement?.className
    }
  })
  ok(info.n > 0 && info.bad === 0 && info.dup === 0, JSON.stringify(info))
  ok(info.markers > 0, '应该有箭头 marker')
  ok(info.focused === 'mzv', `焦点应该在查看层,实际 ${info.focused}`)
  console.log('    查看层初始', info.pct)
  await snap('2-viewer-fit')
})

await check('V5', '查看层里的图和气泡里那张同一种排版(标签宽 / 图宽之比差 <1%)', async () => {
  const r = await labelRatio('.mzv__layer')
  ok(chatRatio && r, `量不到:${chatRatio} / ${r}`)
  ok(Math.abs(r / chatRatio - 1) < 0.01, `气泡 ${chatRatio.toFixed(4)},查看层 ${r.toFixed(4)}`)
})

const layerBox = () =>
  api(page, () => {
    const r = document.querySelector('.mzv__layer').getBoundingClientRect()
    return { left: r.left, top: r.top, w: r.width, h: r.height, pct: document.querySelector('.mzv .imgtools__pct').textContent }
  })

/** 整页有没有被缩放 —— 捏合要是漏到 Chromium 自己那里,四周的界面会跟着一起变大 / 变小。 */
const chrome = () =>
  api(page, () => {
    const r = document.querySelector('.mzv__close').getBoundingClientRect()
    return { close: Math.round(r.width * 100) / 100, vv: window.visualViewport?.scale, dpr: window.devicePixelRatio, iw: window.innerWidth }
  })
let chrome0 = null

await check('V6', '捏合(ctrl+wheel)放大,以光标为不动点', async () => {
  chrome0 = await chrome()
  const a = await layerBox()
  const cx = a.left + a.w * 0.3
  const cy = a.top + a.h * 0.5
  await page.mouse.move(cx, cy)
  await page.keyboard.down('Control')
  for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -40)
  await page.keyboard.up('Control')
  await sleep(200)
  const b = await layerBox()
  ok(b.w > a.w * 1.5, `应该放大了:${a.w} → ${b.w}(${a.pct} → ${b.pct})`)
  const u0 = (cx - a.left) / a.w
  const u1 = (cx - b.left) / b.w
  ok(Math.abs(u0 - u1) < 0.01, `光标下的内容点横向漂了:${u0.toFixed(3)} → ${u1.toFixed(3)}`)
  await snap('3-viewer-zoomed')
})

await check('V6b', '捏合只缩图,不缩整页(✕ 尺寸 / visualViewport / dpr 不变)', async () => {
  const c = await chrome()
  ok(JSON.stringify(c) === JSON.stringify(chrome0), `前 ${JSON.stringify(chrome0)} 后 ${JSON.stringify(c)}`)
})

await check('V6c', '按下(还没挪)光标就是 grabbing,抬起回 grab', async () => {
  const cur = () => api(page, () => getComputedStyle(document.querySelector('.mzv__stage')).cursor)
  await page.mouse.move(640, 300)
  ok((await cur()) === 'grab', `静止应是 grab,实际 ${await cur()}`)
  await page.mouse.down()
  await sleep(50)
  const down = await cur()
  await page.mouse.up()
  await sleep(50)
  ok(down === 'grabbing', `按下应是 grabbing,实际 ${down}`)
  ok((await cur()) === 'grab', `抬起应回 grab,实际 ${await cur()}`)
})

await check('V7', '按住拖动 ⇒ 平移', async () => {
  const a = await layerBox()
  await page.mouse.move(600, 400)
  await page.mouse.down()
  await page.mouse.move(500, 380, { steps: 8 })
  await page.mouse.up()
  await sleep(100)
  const b = await layerBox()
  ok(Math.abs(b.left - a.left + 100) <= 2, `横向应该挪 -100,实际 ${b.left - a.left}`)
})

await check('V8', '不带修饰键的滚轮 = 平移(触控板两指滑)', async () => {
  const a = await layerBox()
  await page.mouse.wheel(120, 0)
  await sleep(150)
  const b = await layerBox()
  ok(Math.abs(b.left - a.left + 120) <= 2 && Math.abs(b.w - a.w) < 1, `left ${a.left}→${b.left},w ${a.w}→${b.w}`)
})

await check('V9', '双击:≥1:1 时回到完整显示', async () => {
  await page.mouse.dblclick(600, 400)
  await sleep(150)
  const b = await layerBox()
  const vw = await api(page, () => window.innerWidth)
  ok(b.w <= vw + 1, `应该回到放得下:宽 ${b.w},窗宽 ${vw},读数 ${b.pct}`)
})

await check('V10', 'Esc 关掉查看层', async () => {
  await page.keyboard.press('Escape')
  await until(() => api(page, () => !document.querySelector('.mzv')), { timeout: 3_000, label: '查看层收起' })
})

await snap('4-closed')
await app.close().catch(() => {})
report()
