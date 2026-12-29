// 文档「全屏阅读」(editor/doc-fullscreen.tsx,2026-11-20)的真机验收。
//
// ── 为什么必须真跑 ──────────────────────────────────────────────────────────
// 实现是"DOM 不动、只把正文那层 position:fixed 出去"。fixed 能不能真的铺满整个窗口,
// 全看祖先:壁纸模式下 `.pane--preview` 带 backdrop-filter(会变成 fixed 的包含块)、
// 右侧铺满时它带 z-index:100(层叠上下文,低于标题栏 200)。styles.css 里那条
// `.app :has(.is-docfull)` 负责在全屏期间把这些中和掉 —— 这件事 jsdom 一个字都算不了。
//
// 判据都是**量出来的**:
//   · 几何:`.is-docfull` 的矩形 === 窗口 (0,0,innerWidth,innerHeight);
//   · 层叠:窗口四角 + 中心 + 标题栏那条带上的 elementFromPoint 全落在 `.is-docfull` 里;
//   · 对照组:同一现场里**强行把祖先的 backdrop-filter 钉回去**,几何必须当场坏掉 ——
//     证明这条判据看得见"中和规则"那一刀(不然"壁纸开着也全绿"可能只是壁纸没生效)。
//   · html iframe 不重载:进全屏前往 iframe 的 window 上写一个记号、滚到某处,进去之后还在;
//   · mermaid 放大镜按钮 / 查看层在全屏上面(这是没走 top layer 的全部理由)。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/doc-fullscreen-probe.mjs

import './xvfb.mjs' // ⚠️ 必须第一个 import
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { api, check, decodePng, eq, group, launchApp, mountAllSkinCss, ok, report, shot, sleep, until, clickPanelToggle } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'
import { trackTemp } from './cleanup.mjs'

group('全屏阅读(md / html / pdf / svg / csv)')

// ── 靶子项目 ───────────────────────────────────────────────────────────────
const base = trackTemp(mkdtempSync(join(tmpdir(), 'selena-e2e-docfull-')))
const dir = join(base, 'docs')
mkdirSync(dir, { recursive: true })
const para = (i) => `第 ${i} 段。` + '这是一段用来把文档撑长的正文,'.repeat(6)
writeFileSync(
  join(dir, 'doc.md'),
  [
    '# 全屏阅读靶子',
    '',
    '```mermaid',
    'flowchart LR',
    '  A["甲"] --> B["乙"] --> C["丙"]',
    '```',
    '',
    // 每 10 段一个二级标题:G1/G2 量目录跳转落在毛玻璃顶条下沿、高亮跟着跳到那一节。
    ...Array.from({ length: 40 }, (_, i) => (i % 10 === 9 ? `## 第 ${(i + 1) / 10} 节\n\n` : '') + para(i + 1) + '\n')
  ].join('\n')
)
writeFileSync(
  join(dir, 'page.html'),
  `<!doctype html><html><head><meta charset="utf-8"><title>p</title></head><body>
<h1 id="top">HTML-TARGET</h1>
${Array.from({ length: 80 }, (_, i) => `<p id="p${i}">row ${i}</p>`).join('\n')}
</body></html>\n`
)
// 全屏工具条跟 html 页面颜色走(T3/T4)的靶子:颜色只写在页面自己的 CSS 里,内容挤在左边一窄条,
// 右上角那块一定是纯底色,可以直接采点。
const tintPage = (css) =>
  `<!doctype html><html><head><meta charset="utf-8"><style>${css} body{margin:0} main{width:240px;padding:20px}</style></head>` +
  `<body><main><h1>TINT</h1>${Array.from({ length: 30 }, (_, i) => `<p>row ${i}</p>`).join('')}</main></body></html>\n`
writeFileSync(join(dir, 'light.html'), tintPage('body{background:#f5f7fa;color:#1f2937}'))
writeFileSync(join(dir, 'dark.html'), tintPage('html{background:#0d1117} body{color:#e6edf3}'))
writeFileSync(
  join(dir, 'pic.svg'),
  '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="120"><rect width="200" height="120" fill="#4a8"/></svg>\n'
)
writeFileSync(join(dir, 'data.csv'), 'a,b,c\n' + Array.from({ length: 30 }, (_, i) => `${i},${i * 2},${i * 3}`).join('\n') + '\n')
// 最小合法 PDF(同 html-preview-probe.mjs 的 writeMinimalPdf,offset/xref 都算对)。
{
  const objs = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 300]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
    null,
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'
  ]
  const stream = 'BT /F1 36 Tf 20 150 Td (HELLO PDF) Tj ET\n'
  objs[3] = `<</Length ${stream.length}>>\nstream\n${stream}endstream`
  let body = '%PDF-1.4\n'
  const offsets = []
  objs.forEach((o, i) => {
    offsets.push(body.length)
    body += `${i + 1} 0 obj\n${o}\nendobj\n`
  })
  const xref = body.length
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  for (const off of offsets) body += `${String(off).padStart(10, '0')} 00000 n \n`
  body += `trailer\n<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`
  writeFileSync(join(dir, 'doc.pdf'), body, 'latin1')
}

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { projects: [{ id: 'pF', name: '文档', kind: 'opened', dir }], currentProjectId: 'pF' },
    'selena-state.json': { version: 1, tabs: [], activeTabId: null }
  }
})
const page = M.page
await api(page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['pF'])))
await page.reload()
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(800)
await clickPanelToggle(page, '展开预览')
await page.locator('.tab--code').first().click()
const EDITOR = '.editor[data-project="pF"]'
await page.waitForSelector(EDITOR, { timeout: 20_000 })

const fsBtn = (scope = EDITOR) => page.locator(`${scope} [data-doc-fullscreen]`).first()
const isFull = () => api(page, () => !!document.querySelector('.is-docfull'))

async function openFile(name) {
  const row = page.locator(`${EDITOR} .ftree__row`, { hasText: name }).first()
  await row.waitFor({ timeout: 20_000 })
  await row.click()
  await sleep(400)
}

/** 进全屏(按钮必须在场)。 */
async function enter(scope = EDITOR) {
  await until(async () => (await fsBtn(scope).count()) === 1, { label: '全屏按钮出现' })
  await fsBtn(scope).click()
  await until(isFull, { label: '.is-docfull 挂上' })
  await sleep(120)
}
async function leaveByButton() {
  await page.locator('.is-docfull [data-doc-fullscreen]').first().click()
  await until(async () => !(await isFull()), { label: '退出全屏' })
}

/** 一条用例红了也别把全屏留给下一条(否则后面每条的点击都被全屏层拦住,一红一大片)。 */
async function checkFS(id, name, fn) {
  await check(id, name, async () => {
    try {
      await fn()
    } finally {
      if (await isFull()) {
        await api(page, () => document.querySelector('.is-docfull [data-doc-fullscreen]')?.click())
        await until(async () => !(await isFull()), { label: '收尾退出全屏' }).catch(() => {})
      }
    }
  })
}

/** 几何 + 层叠:铺满了吗、窗口上这几个点命中的是不是它。 */
const measure = () =>
  api(page, () => {
    const el = document.querySelector('.is-docfull')
    if (!el) return null
    const r = el.getBoundingClientRect()
    const W = window.innerWidth
    const H = window.innerHeight
    const pts = {
      center: [W / 2, H / 2],
      tl: [4, 4],
      tr: [W - 4, 4],
      titlebarMid: [W / 2, 20],
      bl: [4, H - 4],
      br: [W - 4, H - 4]
    }
    const miss = []
    for (const [k, [x, y]] of Object.entries(pts)) {
      const hit = document.elementFromPoint(x, y)
      if (!hit?.closest('.is-docfull')) miss.push(`${k}→${hit ? (hit.className || hit.tagName) : 'null'}`)
    }
    const bg = getComputedStyle(el).backgroundColor
    return {
      rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
      win: [0, 0, W, H],
      miss,
      bg
    }
  })

function assertCovers(m, what) {
  ok(m, `${what}:.is-docfull 在场`)
  eq(JSON.stringify(m.rect), JSON.stringify(m.win), `${what}:矩形 = 窗口`)
  eq(m.miss.join(' | '), '', `${what}:窗口各点都命中全屏层`)
  ok(!/rgba\(.*,\s*0\)$/.test(m.bg) && m.bg !== 'transparent', `${what}:实心底(${m.bg})`)
}

// ── 五种格式:按钮在场、铺满 ────────────────────────────────────────────────
const KINDS = [
  { file: 'doc.md', id: 'K1', label: 'md' },
  { file: 'page.html', id: 'K2', label: 'html' },
  { file: 'doc.pdf', id: 'K3', label: 'pdf' },
  { file: 'pic.svg', id: 'K4', label: 'svg', toggle: 'SVG 渲染预览 / 代码编辑切换' },
  { file: 'data.csv', id: 'K5', label: 'csv', toggle: '表格视图 / 源码编辑切换' }
]
for (const k of KINDS) {
  await checkFS(k.id, `${k.label}:有全屏按钮,点了铺满整个窗口,同一颗按钮退出`, async () => {
    await openFile(k.file)
    // svg / csv 默认档不一定是渲染档 —— 没按钮就点一次切换,切到渲染档上。
    if (k.toggle && (await fsBtn().count()) === 0) {
      await page.locator(`${EDITOR} .pane__header-btn[title="${k.toggle}"]`).first().click()
    }
    await enter()
    assertCovers(await measure(), k.label)
    await shot(page, `docfull-${k.label}`)
    await leaveByButton()
  })
}

// ── 每套皮 × 壁纸 × 右侧铺满:祖先困住 fixed 的几种现场 ──────────────────────
await openFile('doc.md')
// 全部皮(内置 + 外观包);插件皮的 CSS 先全挂上,逐皮改 data-skin 才量得到那套皮。
const SKINS = await mountAllSkinCss(page)
for (const skin of SKINS) {
  for (const wallpaper of [false, true]) {
    for (const maxed of [false, true]) {
      const tag = `${skin}${wallpaper ? '+壁纸' : ''}${maxed ? '+铺满' : ''}`
      await checkFS(`S-${tag}`, `${tag}:全屏仍盖满整个窗口(含标题栏)`, async () => {
        await api(
          page,
          ({ skin, wallpaper }) => {
            document.documentElement.dataset.skin = skin
            if (wallpaper) document.documentElement.dataset.wallpaper = 'on'
            else delete document.documentElement.dataset.wallpaper
          },
          { skin, wallpaper }
        )
        const isMax = () => api(page, () => !!document.querySelector('.pane--preview.is-max'))
        if (maxed !== (await isMax())) {
          await page.locator('.tabbar__max').first().click()
          await until(async () => (await isMax()) === maxed, { label: '铺满态到位' })
        }
        // 对照:这个现场里祖先**确实**会困住 fixed(否则这一格什么都没验)。
        const before = await api(page, () => {
          const p = document.querySelector('.pane--preview')
          const cs = getComputedStyle(p)
          return { bf: cs.backdropFilter, z: cs.zIndex }
        })
        if (wallpaper) ok(before.bf !== 'none', `对照:壁纸下 .pane--preview 带 backdrop-filter(${before.bf})`)
        if (maxed) eq(before.z, '100', '对照:铺满时 .pane--preview z-index=100')
        await enter()
        assertCovers(await measure(), tag)
        await leaveByButton()
      })
    }
  }
}
// 收回现场
await api(page, () => {
  document.documentElement.dataset.skin = 'selena'
  delete document.documentElement.dataset.wallpaper
})
if (await api(page, () => !!document.querySelector('.pane--preview.is-max'))) await page.locator('.tabbar__max').first().click()

await checkFS('C1', '判据分辨力:全屏中把祖先的 backdrop-filter 强行钉回去,几何必须当场坏掉', async () => {
  await api(page, () => (document.documentElement.dataset.wallpaper = 'on'))
  await enter()
  assertCovers(await measure(), '钉回去之前')
  await api(page, () => {
    const s = document.createElement('style')
    s.id = '__probe_pin_bf'
    s.textContent = '.app .pane--preview.pane--preview { backdrop-filter: blur(2px) !important; }'
    document.head.appendChild(s)
  })
  await sleep(100)
  const broken = await measure()
  ok(
    JSON.stringify(broken.rect) !== JSON.stringify(broken.win) || broken.miss.length > 0,
    `钉回去之后应该坏:rect=${JSON.stringify(broken.rect)} miss=${broken.miss.join(',')}`
  )
  await api(page, () => {
    document.getElementById('__probe_pin_bf')?.remove()
    delete document.documentElement.dataset.wallpaper
  })
  await leaveByButton()
})

await checkFS('M1', 'mac(data-platform=darwin):工具条给红绿灯让出「灯组右缘 + 16」,底仍是实心', async () => {
  // `--tl-right` 由 main.tsx 只在真 darwin 上按系统版本盖(这台 Linux 上没有)⇒ 不盖时回落 68 → 84;
  // 盖成 76(macOS 26 起的大灯)时要跟着变 92 —— 钉的是"跟着右缘走",不是某个死数。
  // 真 mac 上已经盖了,先摘掉再量回落那一档,最后原样放回去。
  const [prev, tl] = await api(page, () => {
    const d = document.documentElement
    const was = [d.dataset.platform ?? '', d.style.getPropertyValue('--tl-right')]
    d.dataset.platform = 'darwin'
    d.style.removeProperty('--tl-right')
    return was
  })
  try {
    await enter()
    const m = await measure()
    assertCovers(m, 'darwin')
    const pl = () => api(page, () => getComputedStyle(document.querySelector('.is-docfull > .editor__bar')).paddingLeft)
    eq(await pl(), '84px', '工具条 padding-left(无 --tl-right,回落 68)')
    await api(page, () => document.documentElement.style.setProperty('--tl-right', '76px'))
    eq(await pl(), '92px', '工具条 padding-left(--tl-right: 76px)')
    await leaveByButton()
  } finally {
    await api(page, (v) => (v ? document.documentElement.style.setProperty('--tl-right', v) : document.documentElement.style.removeProperty('--tl-right')), tl)
    await api(page, (p) => (p ? (document.documentElement.dataset.platform = p) : delete document.documentElement.dataset.platform), prev)
  }
})

// ── 行为 ────────────────────────────────────────────────────────────────────
await checkFS('E1', '父文档里按 Esc 退出', async () => {
  await enter()
  await page.keyboard.press('Escape')
  await until(async () => !(await isFull()), { label: 'Esc 退出' })
})

await checkFS('MZ1', 'md 全屏里 mermaid 放大镜按钮浮在全屏层上面,点开的查看层也在最上面', async () => {
  await enter()
  await until(() => api(page, () => !!document.querySelector('.is-docfull .md-mermaid svg')), { label: 'mermaid 画出来' })
  const f = await api(page, () => {
    const r = document.querySelector('.is-docfull .md-mermaid').getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + Math.min(r.height / 2, 40) }
  })
  await page.mouse.move(f.x, f.y)
  await until(() => api(page, () => !!document.querySelector('.mzv-hover')), { label: '放大镜按钮出现' })
  const b = await api(page, () => {
    const btn = document.querySelector('.mzv-hover')
    const r = btn.getBoundingClientRect()
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, onTop: !!hit?.closest('.mzv-hover') }
  })
  ok(b.onTop, '放大镜按钮中心命中的是它自己(没被全屏层压住)')
  await page.mouse.move(b.x, b.y)
  await page.mouse.click(b.x, b.y)
  await until(() => api(page, () => !!document.querySelector('.mzv')), { label: '查看层挂上' })
  const top = await api(page, () => !!document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.closest('.mzv'))
  ok(top, '窗口中心命中的是 mermaid 查看层')
  // 第一记 Esc 收查看层(它在取消链上更内),第二记才退全屏。
  await page.keyboard.press('Escape')
  await until(() => api(page, () => !document.querySelector('.mzv')), { label: '查看层收起' })
  ok(await isFull(), '收查看层那一记 Esc 没把全屏一起退掉')
  await page.keyboard.press('Escape')
  await until(async () => !(await isFull()), { label: '第二记 Esc 退全屏' })
})

// ── md 钉了「浅色纸面 / 深色」:全屏后工具条跟纸走,不全屏时仍跟皮 ─────────────────
// 量的是**计算色**,不是属性在不在(属性挂上了但 token 没换 / color 没重算,DOM 判据照样全绿)。
// 期望值 = styles.css `[data-md-theme]` 那两段的 GitHub 色;对照 = 同一现场「跟随设置」时的皮肤色,
// 先断言它和两档纸都不同,否则这条没有分辨力。
const PAPER = {
  浅色纸面: { bg: 'rgb(255, 255, 255)', ink: 'rgb(31, 35, 40)', btn: 'rgb(246, 248, 250)' },
  深色: { bg: 'rgb(13, 17, 23)', ink: 'rgb(240, 246, 252)', btn: 'rgb(21, 27, 35)' }
}
const barColors = (sel) =>
  api(
    page,
    (sel) => {
      const root = document.querySelector(sel)
      const bar = root?.querySelector(':scope > .editor__bar')
      if (!bar) return null
      // 工具条自己是透明的,看得见的底是铺满那层(或不全屏时面板)的底。
      return {
        attr: root.getAttribute('data-md-theme'),
        bg: getComputedStyle(root).backgroundColor,
        ink: getComputedStyle(bar).color,
        btn: getComputedStyle(bar.querySelector('.pane__header-btn')).backgroundColor
      }
    },
    sel
  )
async function pickTheme(name) {
  // 按 aria-label 找:独立文件标签那条工具条上还有别的 aria-haspopup 按钮排在前面。
  await page.locator('.is-docfull .pane__header-btn[aria-label^="预览配色"]').first().click()
  // 按选项名精确匹配:html 那几档的说明文字里也带着「深色」「浅色」。
  await page
    .locator('.prevtheme__opt')
    .filter({ has: page.locator('.picker__opt-name', { hasText: new RegExp(`^${name}$`) }) })
    .first()
    .click()
  await sleep(150)
}
async function checkPaperBar(scope) {
  // 靶子默认是浅色皮,字色恰好和 GitHub 浅色同值(31,35,40)—— 对照没分辨力。切深色皮来量。
  const prevTheme = await api(page, () => document.documentElement.dataset.theme ?? '')
  await api(page, () => (document.documentElement.dataset.theme = 'dark'))
  try {
    await checkPaperBarIn(scope)
  } finally {
    await api(page, (t) => (t ? (document.documentElement.dataset.theme = t) : delete document.documentElement.dataset.theme), prevTheme)
  }
}
async function checkPaperBarIn(scope) {
  await enter(scope)
  await pickTheme('跟随设置')
  const skin = await barColors('.is-docfull')
  eq(skin.attr, null, '跟随设置:全屏层不带 data-md-theme')
  for (const [name, want] of Object.entries(PAPER)) {
    ok(skin.bg !== want.bg && skin.ink !== want.ink, `对照:皮肤色(${skin.bg} / ${skin.ink})和「${name}」不同`)
    await pickTheme(name)
    const got = await barColors('.is-docfull')
    eq(JSON.stringify({ bg: got.bg, ink: got.ink, btn: got.btn }), JSON.stringify(want), `「${name}」:全屏工具条的底 / 字 / 按钮`)
  }
  await leaveByButton()
  // 退出后(仍钉着「深色」)工具条回到面板框架那身皮:看字色,底由面板管。
  const out = await barColors(`${scope}:not(.is-docfull)`)
  ok(out, '退出后找得到同一个根')
  eq(out.attr, null, '退出全屏:根上不再带 data-md-theme')
  eq(out.ink, skin.ink, '退出全屏:工具条字色回到皮肤色')
  // 收回:撤掉覆盖,别影响后面的用例。
  await enter(scope)
  await pickTheme('跟随设置')
  await leaveByButton()
}

await checkFS('T1', 'md 钉了浅色 / 深色:「代码」标签全屏后工具条跟纸走,退出回到皮肤色', async () => {
  await openFile('doc.md')
  await checkPaperBar(`${EDITOR} .editor__main`)
})

// ── html:全屏工具条跟页面自己的颜色走(颜色由预览桥报上来)──────────────────────────
// 判据是**像素**:同一张截图里,工具条空白处和页面右上角纯底色处必须是同一个颜色。只比 DOM 上的
// 字符串的话,"报上来的值对、但画出来不是那样"(半透明、token 没换、color-scheme 改了页面)全看不见。
const frameOf = (name) => page.frames().find((fr) => fr.url().startsWith('selena-preview://') && fr.url().endsWith(`/${name}`))
async function barVsPage() {
  const r = await api(page, () => {
    const root = document.querySelector('.is-docfull')
    const bar = root.querySelector(':scope > .editor__bar').getBoundingClientRect()
    const fr = root.querySelector('.editor__htmlview').getBoundingClientRect()
    // 工具条:路径和按钮之间那段 spacer 的中点。
    const sp = root.querySelector(':scope > .editor__bar .editor__spacer').getBoundingClientRect()
    return {
      look: root.getAttribute('data-doc-look'),
      bar: [sp.x + sp.width / 2, bar.y + bar.height / 2],
      // 页面铺到窗口顶、工具条盖在它上面:从工具条**下沿**往下取,不然取到的是工具条自己。
      page: [fr.right - 24, Math.max(fr.y, bar.bottom) + 24],
      ink: getComputedStyle(root.querySelector(':scope > .editor__bar')).color
    }
  })
  const img = decodePng(await page.screenshot())
  const dpr = await api(page, () => devicePixelRatio)
  const at = ([x, y]) => img.px(Math.round(x * dpr), Math.round(y * dpr)).slice(0, 3)
  const a = at(r.bar)
  const b = at(r.page)
  return { ...r, barPx: a, pagePx: b, dist: Math.round(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])) }
}
const hex = (rgb) => '#' + rgb.map((v) => v.toString(16).padStart(2, '0')).join('')
async function withDarkSkin(fn) {
  const prev = await api(page, () => document.documentElement.dataset.theme ?? '')
  await api(page, () => (document.documentElement.dataset.theme = 'dark'))
  try {
    await fn()
  } finally {
    await api(page, (t) => (t ? (document.documentElement.dataset.theme = t) : delete document.documentElement.dataset.theme), prev)
  }
}
async function openHtml(name) {
  await openFile(name)
  await until(async () => !!frameOf(name), { label: `${name} 载入` })
  await until(async () => (await fsBtn().count()) === 1, { label: `${name} 全屏按钮` })
  await sleep(200)
}
/** 「跟随设置」= 撤掉覆盖。离开时一定撤,别让下一条用例看到这个文件钉过档。 */
async function htmlCase(name, want, extra) {
  await openHtml(name)
  await enter()
  await pickTheme('跟随设置')
  try {
    await sleep(200)
    const m = await barVsPage()
    console.log(`    · ${name}:look=${m.look} 工具条 ${hex(m.barPx)} / 页面 ${hex(m.pagePx)} / 距离 ${m.dist} / 字 ${m.ink}`)
    eq(m.look, want, `${name}:全屏层的 data-doc-look`)
    ok(m.dist <= 3, `${name}:工具条像素 ${hex(m.barPx)} = 页面像素 ${hex(m.pagePx)}(距离 ${m.dist})`)
    if (extra) await extra(m)
  } finally {
    await pickTheme('跟随设置')
  }
}

await checkFS('T3a', 'html 浅灰底页面(像用户那份):全屏工具条和页面同色', () =>
  withDarkSkin(() => htmlCase('light.html', 'light', async (m) => {
    eq(m.ink, 'rgb(31, 41, 55)', '工具条字色 = 页面字色')
  }))
)
await checkFS('T3b', 'html 深底页面(底色写在 <html> 上):全屏工具条和页面同色', () =>
  withDarkSkin(() => htmlCase('dark.html', 'dark'))
)
await checkFS('T3c', 'html 什么都没写(UA 默认画布):全屏工具条和页面同色', () =>
  withDarkSkin(() => htmlCase('page.html', 'light'))
)
await checkFS('T3d', 'html 页面自己切了主题(改 body 的样式):工具条跟着换', () =>
  withDarkSkin(async () => {
    await htmlCase('light.html', 'light', async () => {
      await frameOf('light.html').evaluate(() => {
        document.body.style.background = '#2b1d3a'
        document.body.style.color = '#f3e8ff'
      })
      await until(() => api(page, () => document.querySelector('.is-docfull')?.getAttribute('data-doc-look') === 'dark'), {
        label: '工具条换成深色'
      })
      await sleep(150)
      const m = await barVsPage()
      console.log(`    · 切完:工具条 ${hex(m.barPx)} / 页面 ${hex(m.pagePx)} / 距离 ${m.dist}`)
      ok(m.dist <= 3, `切完主题后工具条像素 ${hex(m.barPx)} = 页面像素 ${hex(m.pagePx)}`)
      await frameOf('light.html').evaluate(() => document.body.removeAttribute('style'))
    })
  })
)
await checkFS('T3e', 'html「皮肤配色」档:页面是和皮肤底色混出来的,工具条不盖(仍跟皮)', () =>
  withDarkSkin(async () => {
    await openHtml('light.html')
    await enter()
    try {
      await pickTheme('皮肤配色')
      await sleep(200)
      eq(await api(page, () => document.querySelector('.is-docfull').getAttribute('data-doc-look')), null, '不带 data-doc-look')
    } finally {
      await pickTheme('跟随设置')
    }
  })
)
await checkFS('T3f', 'html 退出全屏:工具条回到面板那身皮(不带 data-doc-look)', async () => {
  await openHtml('light.html')
  await enter()
  await leaveByButton()
  eq(
    await api(page, () => document.querySelector('.editor[data-project="pF"] .editor__main').getAttribute('data-doc-look')),
    null,
    '退出后根上不再带 data-doc-look'
  )
})

const htmlFrame = () => page.frames().find((fr) => fr.url().startsWith('selena-preview://') && fr.url().includes('page.html'))

await checkFS('H1', 'html:进出全屏 iframe 不重载(页面里的记号和滚动位置都还在)', async () => {
  await openFile('page.html')
  await until(async () => !!htmlFrame() && (await htmlFrame().evaluate(() => !!document.getElementById('p79'))), {
    label: 'html 载入'
  })
  await htmlFrame().evaluate(() => {
    window.__probeMark = 42
    // 别选太靠底的:全屏后视口变高,最大可滚距离变小,靠底的位置会被夹回去(p60 实测
    // 2120 → 2032,差的正是视口多出来的那截),那是浏览器的物理,不是重载。
    document.getElementById('p20').scrollIntoView()
  })
  const y0 = await htmlFrame().evaluate(() => Math.round(document.scrollingElement.scrollTop))
  ok(y0 > 100, `滚下去了(${y0})`)
  await enter()
  eq(await htmlFrame().evaluate(() => window.__probeMark ?? null), 42, '进全屏后记号还在')
  eq(await htmlFrame().evaluate(() => Math.round(document.scrollingElement.scrollTop)), y0, '进全屏后滚动位置没变')
  await leaveByButton()
  eq(await htmlFrame().evaluate(() => window.__probeMark ?? null), 42, '退出后记号还在')
})

await checkFS('H2', 'html:焦点在 iframe 里按 Esc 也能退出(预览桥转出来)', async () => {
  await enter()
  const c = await api(page, () => {
    const r = document.querySelector('.is-docfull .editor__htmlview').getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  })
  await page.mouse.click(c.x, c.y)
  // 否则这条验的是父文档那条路。要等:点击落进 iframe 是另一个进程的事,机器忙时父侧晚一拍才看到焦点。
  await until(() => api(page, () => document.activeElement?.tagName === 'IFRAME'), { label: '焦点确实在 iframe 里' })
  await page.keyboard.press('Escape')
  await until(async () => !(await isFull()), { label: 'iframe 里 Esc 退出' })
})

// html 的毛玻璃顶条:只有「工具条浮起来」这一件事。iframe 从层的最顶上铺起、不让位,滚动时
// 父侧一个像素都不动(没有任何跟着滚动切换的状态)。
await checkFS('HG1', 'html:全屏顶条浮在 iframe 上,iframe 从顶上铺起,滚动时父侧几何不变', async () => {
  await openFile('page.html')
  await until(async () => !!htmlFrame() && (await htmlFrame().evaluate(() => !!document.getElementById('p79'))), {
    label: 'html 载入'
  })
  await htmlFrame().evaluate(() => document.scrollingElement.scrollTo(0, 0))
  await enter()
  const geom = () =>
    api(page, () => {
      const root = document.querySelector('.is-docfull')
      const bar = root.querySelector(':scope > .editor__bar')
      const fr = root.querySelector('.editor__htmlview')
      const r = fr.getBoundingClientRect()
      return {
        glass: root.hasAttribute('data-doc-glass'),
        pos: getComputedStyle(bar).position,
        blur: getComputedStyle(bar, '::before').backdropFilter,
        rootTop: Math.round(root.getBoundingClientRect().top),
        barBottom: Math.round(bar.getBoundingClientRect().bottom),
        frame: [Math.round(r.top), Math.round(r.height)],
        transform: getComputedStyle(fr).transform,
        attrs: root.getAttributeNames().filter((n) => n.includes('glass')).join(',')
      }
    })
  const g0 = await geom()
  console.log(`    · 顶部:${JSON.stringify(g0)}`)
  ok(g0.glass, '全屏层带 data-doc-glass')
  eq(g0.attrs, 'data-doc-glass', '和 md 是同一个属性,没有 html 专用的那份')
  eq(g0.pos, 'absolute', '工具条浮起来了(position)')
  ok(/blur\(/.test(g0.blur), `工具条 ::before 带 backdrop-filter(${g0.blur})`)
  eq(g0.frame[0], g0.rootTop, 'iframe 顶 = 全屏层顶(从 0 铺起,压在工具条底下)')
  ok(g0.barBottom > g0.frame[0], '工具条确实盖在 iframe 顶上那一条')
  eq(g0.transform, 'none', 'iframe 不带位移')
  // 一路滚下去再滚回顶:父侧几何逐点相同,页面里的 scrollTop 就是写进去的那个数。
  for (const t of [20, 60, 200, 900, 40, 0]) {
    await htmlFrame().evaluate((t) => document.scrollingElement.scrollTo(0, t), t)
    await sleep(250)
    const g = await geom()
    eq(JSON.stringify(g), JSON.stringify(g0), `滚到 ${t}:父侧几何 / 属性不变`)
    eq(await htmlFrame().evaluate(() => Math.round(document.scrollingElement.scrollTop)), t, `滚到 ${t}:页面位置没被改写`)
  }
  await leaveByButton()
  eq(
    await api(page, () => document.querySelector('.editor[data-project="pF"] .editor__main').hasAttribute('data-doc-glass')),
    false,
    '退出后根上不再带 data-doc-glass'
  )
})

// ── ⌘⇧F(doc-fullscreen)─────────────────────────────────────────────────────
// ⚠️ 必须走 webContents.sendInputEvent:路由挂在主进程 before-input-event 上,CDP / page.keyboard
//    派发的按键到不了那儿(command-probe.mjs 文首)。mod 跟平台:非 mac 默认是 ctrl。
const MOD = process.platform === 'darwin' ? 'meta' : 'control'
// leader 默认:mac 是 ⌥M,别处是 mod+M(keybind-defaults.ts 的 `leader`)。
const LEADER_MOD = process.platform === 'darwin' ? 'alt' : 'control'
const sendKey = (ev) =>
  M.app.evaluate(({ BrowserWindow }, e) => BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e), ev)
async function chord(keyCode, code, modifiers) {
  await sendKey({ type: 'keyDown', keyCode, code, modifiers })
  await sendKey({ type: 'keyUp', keyCode, code, modifiers })
  await sleep(250)
}
const pressDocFull = () => chord('f', 'KeyF', [MOD, 'shift'])
const fullHost = () =>
  api(page, () => {
    const el = document.querySelector('.is-docfull')
    if (!el) return null
    return el.closest('[data-project]') ? 'editor' : el.closest('.pane--preview') ? 'filepane' : 'other'
  })

await checkFS('KB1', '⌘⇧F:焦点在文件树(不在文档里)也能进,同一记退出;按钮标题写着这记键', async () => {
  await openFile('doc.md') // 点的是树里那一行 —— 焦点留在文件树上
  const title = await fsBtn().getAttribute('title')
  ok(/F/.test(title ?? ''), `按钮标题带快捷键(${title})`)
  await pressDocFull()
  await until(isFull, { label: '⌘⇧F 进全屏' })
  assertCovers(await measure(), '⌘⇧F 进的全屏')
  await pressDocFull()
  await until(async () => !(await isFull()), { label: '⌘⇧F 退出' })
})

await checkFS('KB2', '⌘⇧F:焦点在 html 的 iframe 里也能进、也能出(主进程那一路看得见)', async () => {
  await openFile('page.html')
  await until(async () => !!htmlFrame(), { label: 'html 载入' })
  const c = await api(page, () => {
    const r = document.querySelector('.editor__htmlview').getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  })
  await page.mouse.click(c.x, c.y)
  eq(await api(page, () => document.activeElement?.tagName), 'IFRAME', '焦点确实在 iframe 里')
  await pressDocFull()
  await until(isFull, { label: 'iframe 里 ⌘⇧F 进全屏' })
  eq(await api(page, () => document.activeElement?.tagName), 'IFRAME', '进全屏后焦点仍在 iframe 里(没被抢)')
  await pressDocFull()
  await until(async () => !(await isFull()), { label: 'iframe 里 ⌘⇧F 退出' })
})

await checkFS('KB3', '⌘⇧F:源码档(不能铺满)按了不进全屏', async () => {
  await openFile('pic.svg')
  // 切到代码档:K4 那颗切换按钮;切完全屏按钮应当消失。
  const tog = page.locator(`${EDITOR} .pane__header-btn[title="SVG 渲染预览 / 代码编辑切换"]`).first()
  if ((await fsBtn().count()) === 1) await tog.click()
  await until(async () => (await fsBtn().count()) === 0, { label: '代码档没有全屏按钮' })
  await pressDocFull()
  await sleep(300)
  eq(await isFull(), false, '没进全屏')
  await tog.click() // 还原到渲染档,别影响后面
})

await checkFS('KB4', '⌘⇧F:焦点在 pdf 里(PDFium)—— 实测能不能进', async () => {
  await openFile('doc.pdf')
  await until(async () => (await fsBtn().count()) === 1, { label: 'pdf 全屏按钮' })
  const c = await api(page, () => {
    const f = document.querySelector(`.editor[data-project="pF"] iframe, .editor[data-project="pF"] embed`)
    const r = f.getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, tag: f.tagName }
  })
  await page.mouse.click(c.x, c.y)
  await sleep(300)
  console.log(`    · pdf 容器 ${c.tag},点完后父文档 activeElement = ${await api(page, () => document.activeElement?.tagName)}`)
  await pressDocFull()
  await until(isFull, { label: 'pdf 里 ⌘⇧F 进全屏', timeout: 3000 })
})

await checkFS('P1', '右侧独立文件标签(FilePreviewPane)同样能全屏', async () => {
  await openFile('doc.md')
  await page.locator(`${EDITOR} .pane__header-btn[title="单独摊开成右侧的一个标签页"]`).first().click()
  const PANE = '.pane--preview .editor:not([data-project])'
  await page.waitForSelector(`${PANE} .editor__mdview`, { timeout: 15_000 })
  await enter(PANE)
  assertCovers(await measure(), 'FilePreviewPane')
  await shot(page, 'docfull-filepreviewpane')
  await page.keyboard.press('Escape')
  await until(async () => !(await isFull()), { label: 'Esc 退出' })
})

await checkFS('KB5', '⌘⇧F 落到看得见的那份:独立文件标签在前台时铺的是它,不是藏着的「代码」标签', async () => {
  // P1 之后右侧前台就是那个文件标签;「代码」标签里的编辑器同样是 doc.md、canEnter 也为真,
  // 只是藏着 —— 判据有没有分辨力全看这一条。
  await api(page, () => document.body.focus())
  await pressDocFull()
  await until(isFull, { label: '⌘⇧F 进全屏' })
  eq(await fullHost(), 'filepane', '铺的是前台的文件标签')
  await pressDocFull()
  await until(async () => !(await isFull()), { label: '⌘⇧F 退出' })
})

await checkFS('T2', 'md 钉了浅色 / 深色:右侧独立文件标签全屏后工具条同样跟纸走', async () => {
  await checkPaperBar('.pane--preview .editor:not([data-project])')
})

await checkFS('T4', 'html 右侧独立文件标签全屏:工具条同样跟页面颜色', () =>
  withDarkSkin(async () => {
    // P1 之后右侧前台是那个 md 文件标签,「代码」标签藏着,树点不到 —— 先切回去。
    await page.locator('.tab--code').first().click()
    await page.locator(EDITOR).waitFor({ state: 'visible', timeout: 10_000 })
    await openHtml('light.html')
    await page.locator(`${EDITOR} .pane__header-btn[title="单独摊开成右侧的一个标签页"]`).first().click()
    const PANE = '.pane--preview .editor:not([data-project])'
    await until(async () => (await page.locator(`${PANE} .editor__htmlview`).count()) === 1, { label: '文件标签里的 html' })
    await sleep(400)
    await enter(PANE)
    try {
      await pickTheme('跟随设置')
      await sleep(200)
      const m = await barVsPage()
      console.log(`    · 文件标签:look=${m.look} 工具条 ${hex(m.barPx)} / 页面 ${hex(m.pagePx)} / 距离 ${m.dist}`)
      eq(m.look, 'light', 'data-doc-look')
      ok(m.dist <= 3, `工具条像素 ${hex(m.barPx)} = 页面像素 ${hex(m.pagePx)}`)
    } finally {
      await leaveByButton()
    }
  })
)

await checkFS('KB6', '草稿纸拿着焦点时 ⌘⇧F 仍是草稿纸自己的「铺满 / 半屏」,不是文档全屏', async () => {
  await chord('m', 'KeyM', [LEADER_MOD]) // leader
  await sleep(350)
  await chord('b', 'KeyB', []) // b s → 草稿纸
  await sleep(200)
  await chord('s', 'KeyS', [])
  await page.waitForSelector('.scratch', { timeout: 5000 })
  await page.locator('.scratch textarea, .scratch [contenteditable]').first().click()
  const cls0 = await api(page, () => document.querySelector('.scratch').className)
  await pressDocFull()
  await sleep(300)
  const cls1 = await api(page, () => document.querySelector('.scratch').className)
  ok(cls0 !== cls1, `草稿纸布局变了(${cls0} → ${cls1})`)
  eq(await isFull(), false, '文档没进全屏')
  // 收尾:切回铺满再关掉纸(⌥M b s 开关)。
  for (let i = 0; i < 2; i++) await pressDocFull()
  await chord('m', 'KeyM', [LEADER_MOD])
  await sleep(350)
  await chord('b', 'KeyB', [])
  await sleep(200)
  await chord('s', 'KeyS', [])
})

// ── md 毛玻璃顶条(2026-12-05,styles.css `[data-doc-glass]`)────────────────────────────
// 工具条浮在正文上,正文从它底下滚过去。判据:
//   · 停在顶部时第一行**不被盖**(几何 + elementFromPoint);
//   · 滚下去之后工具条那块**真的透出了底下的字** —— 按像素:同一组采样点,停在顶部时 vs 滚下去
//     之后的颜色差。对照:同一现场把工具条钉回 static,差必须当场归零(否则"有差"可能是别的
//     东西在动,比如悬停态);
//   · 目录跳转停在工具条下沿,不是钻到它底下;目录高亮是跳到的那一节(md-toc.ts 的 headingTops
//     按 scroll-padding-top 量);
//   · 查找栏开着时它落在工具条下面、正文不再让位;退出全屏一切复原。
const glassGeom = () =>
  api(page, () => {
    const root = document.querySelector('.is-docfull')
    const bar = root?.querySelector(':scope > .editor__bar')
    const view = root?.querySelector('.editor__mdview')
    if (!bar || !view) return null
    const b = bar.getBoundingClientRect()
    const h1 = view.querySelector('h1').getBoundingClientRect()
    const hit = document.elementFromPoint(h1.x + Math.min(40, h1.width / 2), h1.y + h1.height / 2)
    const fb = root.querySelector('.findbar')?.getBoundingClientRect()
    return {
      glass: root.hasAttribute('data-doc-glass'),
      pos: getComputedStyle(bar).position,
      barH: bar.offsetHeight,
      barBottom: Math.round(b.bottom),
      varH: root.style.getPropertyValue('--docbar-h'),
      pad: getComputedStyle(view).paddingTop,
      h1Top: Math.round(h1.top),
      h1Hit: !!hit?.closest('h1'),
      findTop: fb ? Math.round(fb.top) : null
    }
  })
/** 工具条中段(路径和按钮之间那截 spacer)里一格网的像素。 */
async function barSamples() {
  const r = await api(page, () => {
    const sp = document.querySelector('.is-docfull > .editor__bar .editor__spacer').getBoundingClientRect()
    return { x: sp.x + 4, y: sp.y + 3, w: sp.width - 8, h: sp.height - 6 }
  })
  const img = decodePng(await page.screenshot())
  const dpr = await api(page, () => devicePixelRatio)
  const out = []
  for (let i = 0; i < 12; i++)
    for (let j = 0; j < 5; j++) {
      const x = r.x + (r.w * i) / 11
      const y = r.y + (r.h * j) / 4
      out.push(img.px(Math.round(x * dpr), Math.round(y * dpr)).slice(0, 3))
    }
  return out
}
const maxDist = (a, b) => Math.max(...a.map((p, i) => Math.round(Math.hypot(p[0] - b[i][0], p[1] - b[i][1], p[2] - b[i][2]))))
const setScroll = async (t) => {
  await api(page, (t) => (document.querySelector('.is-docfull .editor__mdview').scrollTop = t), t)
  await sleep(200)
}
/**
 * 停在顶部采一次、滚到「一段长正文的首行正好压在工具条中线上」再采一次,返回两次的最大色差。
 * ⚠️ 不能滚一个固定的量:第一版滚 420px,工具条底下恰好是段落间距 + 上一段只剩「文,」的短行,
 *    中段一个字都没有 —— 色差 0,读起来像玻璃不透。
 */
async function seeThrough() {
  await setScroll(0)
  const a = await barSamples()
  await api(page, () => {
    const root = document.querySelector('.is-docfull')
    const v = root.querySelector('.editor__mdview')
    const bar = root.querySelector(':scope > .editor__bar').getBoundingClientRect()
    const p = v.querySelectorAll('p')[6]
    const line = parseFloat(getComputedStyle(p).lineHeight) || 20
    v.scrollTop += p.getBoundingClientRect().top - (bar.top + bar.height / 2 - line / 2)
  })
  await sleep(200)
  const b = await barSamples()
  if (!(await api(page, () => !!document.getElementById('__probe_glass_off')))) await shot(page, 'docfull-glass-scrolled')
  await setScroll(0)
  return maxDist(a, b)
}

async function checkGlass(scope) {
  // 鼠标挪开,别让悬停态混进像素差里。
  await page.mouse.move(2, 400)
  await enter(scope)
  await setScroll(0)
  const g = await glassGeom()
  console.log(`    · 顶部:${JSON.stringify(g)}`)
  ok(g.glass, '全屏层带 data-doc-glass')
  eq(g.pos, 'absolute', '工具条浮起来了(position)')
  eq(g.varH, `${g.barH}px`, '--docbar-h = 工具条实际高度')
  eq(g.pad, `${g.barH + 20}px`, '正文上内边距 = 工具条高 + 原来的 20')
  ok(g.h1Top >= g.barBottom, `停在顶部时第一行不被盖:h1 顶 ${g.h1Top} ≥ 工具条下沿 ${g.barBottom}`)
  ok(g.h1Hit, '第一行那一点命中的是正文,不是工具条')

  const d = await seeThrough()
  console.log(`    · 工具条透出正文:停顶 vs 滚下去 最大色差 ${d}`)
  ok(d >= 8, `滚下去后工具条那块透出了底下的正文(色差 ${d} ≥ 8;对照组是 0)`)
  // 对照:工具条钉回 static,同样的滚动,差必须归零。
  await api(page, () => {
    const s = document.createElement('style')
    s.id = '__probe_glass_off'
    s.textContent = '.is-docfull[data-doc-glass] > .editor__bar.editor__bar { position: static !important; }'
    document.head.appendChild(s)
  })
  try {
    const d0 = await seeThrough()
    ok(d0 <= 3, `对照:工具条不浮起时同样的滚动,工具条那块不变(色差 ${d0} ≤ 3)`)
  } finally {
    await api(page, () => document.getElementById('__probe_glass_off')?.remove())
  }

  // 目录跳转:落在工具条下沿,高亮是这一节。
  const j = await api(page, async () => {
    const root = document.querySelector('.is-docfull')
    const h2 = root.querySelectorAll('.editor__mdview h2')[1]
    const item = Array.from(root.querySelectorAll('.mdtoc__item')).find((a) => decodeURIComponent(a.getAttribute('href')) === `#${h2.id}`)
    if (!item) return { err: `目录里没有 #${h2.id}` }
    item.click()
    // smooth 滚动:等它停下。
    let last = -1
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 50))
      const t = root.querySelector('.editor__mdview').scrollTop
      if (t === last) break
      last = t
    }
    await new Promise((r) => setTimeout(r, 120))
    const bar = root.querySelector(':scope > .editor__bar').getBoundingClientRect()
    return {
      id: h2.id,
      top: Math.round(h2.getBoundingClientRect().top),
      barBottom: Math.round(bar.bottom),
      active: decodeURIComponent(root.querySelector('.mdtoc__item.is-active')?.getAttribute('href') ?? '')
    }
  })
  console.log(`    · 目录跳转:${JSON.stringify(j)}`)
  ok(!j.err, j.err ?? '目录项在')
  ok(Math.abs(j.top - j.barBottom) <= 2, `跳到的标题停在工具条下沿(标题顶 ${j.top} / 下沿 ${j.barBottom})`)
  eq(j.active, `#${j.id}`, '目录高亮跟着跳到这一节')

  // 查找栏:落在工具条下面,正文不再让位。
  await setScroll(0)
  await api(page, () => document.querySelector('.is-docfull [data-focus-region="doc"], .is-docfull[data-focus-region="doc"]')?.focus())
  await chord('f', 'KeyF', [MOD])
  await until(() => api(page, () => !!document.querySelector('.is-docfull .findbar')), { label: '查找栏打开' })
  await sleep(250)
  const f = await glassGeom()
  console.log(`    · 查找栏:${JSON.stringify(f)}`)
  ok(f.findTop >= f.barBottom, `查找栏顶 ${f.findTop} ≥ 工具条下沿 ${f.barBottom}`)
  eq(f.pad, '20px', '查找栏开着时正文上内边距回到 20')
  ok(f.h1Hit, '查找栏开着时第一行仍不被盖')
  await page.locator('.is-docfull .findbar__input').press('Escape')
  await until(() => api(page, () => !document.querySelector('.is-docfull .findbar')), { label: '查找栏关掉' })

  await leaveByButton()
  const out = await api(
    page,
    (sel) => {
      const root = document.querySelector(sel)
      const bar = root.querySelector('.editor__bar')
      return {
        glass: root.hasAttribute('data-doc-glass'),
        pos: getComputedStyle(bar).position,
        varH: root.style.getPropertyValue('--docbar-h'),
        pad: getComputedStyle(root.querySelector('.editor__mdview')).paddingTop
      }
    },
    scope.replace(/:visible$/, '')
  )
  eq(JSON.stringify(out), JSON.stringify({ glass: false, pos: 'static', varH: '', pad: '20px' }), '退出全屏:属性 / 定位 / 变量 / 内边距全部复原')
}

await checkFS('G1', 'md「代码」标签全屏:毛玻璃顶条,正文从底下滚过、停顶不盖、目录跳转与查找栏让位', async () => {
  await page.locator('.tab--code').first().click()
  await page.locator(EDITOR).waitFor({ state: 'visible', timeout: 10_000 })
  await openFile('doc.md')
  await checkGlass(`${EDITOR} .editor__main`)
})

await checkFS('G2', 'md 右侧独立文件标签全屏:毛玻璃顶条同上', async () => {
  await page.locator(`${EDITOR} .pane__header-btn[title="单独摊开成右侧的一个标签页"]`).first().click()
  const PANE = '.pane--preview .editor:not([data-project]):has(.editor__mdview)'
  await page.waitForSelector(`${PANE} .editor__mdview`, { state: 'visible', timeout: 15_000 })
  await checkGlass(PANE)
})

await checkFS('G3', '「未保存 / 文件被改动」横幅挂着时毛玻璃退掉(横幅排在工具条上面,浮起来会盖住它)', async () => {
  await page.locator('.tab--code').first().click()
  await page.locator(EDITOR).waitFor({ state: 'visible', timeout: 10_000 })
  await openFile('doc.md')
  await enter()
  // 造横幅要先改出未保存的内容再让磁盘变 —— 这条只验 CSS 那一刀,直接塞一个同类名的节点进去。
  const r = await api(page, () => {
    const root = document.querySelector('.is-docfull')
    const bar = root.querySelector(':scope > .editor__bar')
    const before = getComputedStyle(bar).position
    const g = document.createElement('div')
    g.className = 'editor__guard'
    g.textContent = 'probe'
    root.insertBefore(g, root.firstChild)
    const after = getComputedStyle(bar).position
    g.remove()
    return { before, after }
  })
  eq(JSON.stringify(r), JSON.stringify({ before: 'absolute', after: 'static' }), '横幅在 → 工具条回到静态一行')
  await leaveByButton()
})

await M.app.close()
report()
