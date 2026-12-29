// 标签拖拽排序的**落点指示**在每套皮 × 每种标签风格 × 昼夜下都真的画出来了。
//
// ── 这一支守的是哪个洞 ───────────────────────────────────────────────────────
// 2026-12-13 用户报「手帐皮下拖标签排序,没有目标位置的指示,松手前不知道会不会成功」。
// 手势本身(tab-dnd.ts)一直好好地给目标挂 `is-drop-before/after`;是**画法被盖掉了**:
// 基座的落点线是 inset box-shadow(styles.css `.tab.is-drop-before`),手账皮 safari 档把
// `.tab` / `.tab.is-active` 的 box-shadow 换成补纸片底边的两层,选择器更重 ⇒ 整条线没了。
// 读 CSS 看不出来(两个文件各一条,单看都对),没有报错 —— 只能运行时量。
//
// 判据:同一张标签、同一个皮/风格/昼夜,**挂着落点 class 时的画法**和**拖动结束后的画法**必须不同,
// 而且不同的那部分是看得见的(inset 线有宽度且不透明,或 ::after 有内容、有尺寸、有颜色/形状)。
// 两个落点各量一遍:两张普通标签之间、当前那张旁边(手账皮当前那张有自己的 box-shadow,两头都栽过)。
//
// 手账皮 safari 档(对夹 ▶◀,手账皮插件的 CSS「拖拽排序的落点」那节)另外核几何:
//   对夹的中线落在两张纸片的缝正中(±0.5px —— 缝宽是写死的 3px,纸片 margin 一改这条就红),
//   底边在轨底线上,顶边不出轨(轨 overflow-y:hidden,出去就被裁成半截)。
//
// ⚠️ 皮 / 风格 / 昼夜靠运行时改 documentElement.dataset 切:这几支全是纯 CSS 属性选择器,切换是
//    忠实的;落点 class 是 React 挂的,改 dataset 不会触发重渲染,所以一次拖动能量完全部组合。
//    动效设成 off:box-shadow 有 --dur-3 的过渡,不关的话切完立刻读会读到过渡中间值。
import { check, group, launchApp, mountAllSkinCss, ok, report, settleAnimations, skip, sleep } from './harness.mjs'
import { defaultSeed, projects, skinNamed } from './seeds.mjs'

/** 手账皮的 id(外观包按显示名查;没装 = null,对夹那条几何跳过)。 */
const JOURNAL = skinNamed('手账')
const STYLES = ['safari', 'chrome', 'editor', 'firefox', 'underline']
const THEMES = ['light', 'dark']
const Q = '.pane--chat .tabbar[aria-label="对话标签"]'

/** 已知没画、等用户定画法的组合。键 `场景|皮`,值是理由 —— 不是"允许没有",是"知道没有、在等决定"。
 *  一旦那边修了,这条会让 TD2/TD5 报「白名单里的组合其实有落点了」,逼着把它删掉。 */
const PENDING = new Map()

const tab = (i, title) => ({ id: `t${i}`, title, model: '', effort: 'medium', mode: 'manual', projectId: 'pA', sessionId: null, log: [] })
const TABS = [tab(1, '同步报错'), tab(2, '周报'), tab(3, '迁移方案'), tab(4, '证书巡检')]
// [被拖的下标, 目标下标, 落在目标右半边?]
const SCENES = [
  { key: '两张普通标签之间', from: 3, to: 2, after: false },
  { key: '当前那张右边', from: 3, to: 0, after: true }
]

const { app, page } = await launchApp({
  seed: { ...defaultSeed(), 'projects.json': projects().registry,
    'selena-state.json': { version: 1, tabs: TABS, activeTabId: 't1', skinId: 'selena', theme: 'light', allowLocationWeather: false } }
})
await page.waitForSelector(`${Q} > .tab`)
await page.locator('button:has-text("忽略")').first().click({ timeout: 2000 }).catch(() => {})
await sleep(400)
await settleAnimations(page)
// 全部皮(内置 + 外观包);插件皮的 CSS 先全挂上,逐皮改 data-skin 才量得到那套皮。
const SKINS = await mountAllSkinCss(page)

/** 在当前拖动状态下把全部组合扫一遍,返回每个组合下目标标签的画法 + 手账档要用的几何。 */
const sweep = (sc) =>
  page.evaluate(
    ([q, sc, SKINS, STYLES, THEMES]) => {
      const root = document.documentElement
      const was = { skin: root.dataset.skin, tabstyle: root.dataset.tabstyle, theme: root.dataset.theme, motion: root.dataset.motion }
      root.dataset.motion = 'off'
      const out = []
      for (const skin of SKINS)
        for (const tabstyle of STYLES)
          for (const theme of THEMES) {
            Object.assign(root.dataset, { skin, tabstyle, theme })
            const bar = document.querySelector(q), tabs = [...bar.querySelectorAll(':scope > .tab')]
            const t = tabs[sc.to], nb = tabs[sc.after ? sc.to + 1 : sc.to - 1]
            const cs = getComputedStyle(t), af = getComputedStyle(t, '::after')
            const r = t.getBoundingClientRect(), b = bar.getBoundingClientRect(), n = nb.getBoundingClientRect()
            out.push({
              skin, tabstyle, theme, cls: t.className,
              shadow: cs.boxShadow,
              af: { content: af.content, display: af.display, w: af.width, h: af.height, bg: af.backgroundColor, img: af.backgroundImage,
                mask: af.maskImage || af.webkitMaskImage || 'none', left: af.left, right: af.right, bottom: af.bottom },
              geo: { tL: r.left, tR: r.right, tB: r.bottom, bwL: parseFloat(cs.borderLeftWidth), bwR: parseFloat(cs.borderRightWidth),
                nL: n.left, nR: n.right, barT: b.top, barB: b.bottom }
            })
          }
      Object.assign(root.dataset, was)
      if (was.motion === undefined) delete root.dataset.motion
      return out
    },
    [Q, sc, SKINS, STYLES, THEMES]
  )

const alpha = (c) => {
  const m = /\(([^)]+)\)/.exec(c || '')
  if (!m) return c === 'transparent' ? 0 : 1
  const p = m[1].split(/[,/]/).map((x) => x.trim()).filter(Boolean)
  return p.length < 4 ? 1 : parseFloat(p.at(-1)) / (p.at(-1).endsWith('%') ? 100 : 1)
}
/** 画法里有没有一条看得见的落点:inset 线(横向偏移 ≥1px、不透明)或 ::after(有内容、有尺寸、有色或有形)。 */
const visibleMark = (s) => {
  const inset = s.shadow.split(/,(?![^(]*\))/).some((l) => {
    if (!/inset/.test(l)) return false
    const col = (/(rgba?\([^)]*\)|color\([^)]*\))/.exec(l) || [])[1]
    const nums = l.replace(/(rgba?\([^)]*\)|color\([^)]*\))/, '').match(/-?[\d.]+px/g) || []
    return Math.abs(parseFloat(nums[0] ?? '0')) >= 1 && alpha(col) > 0.2
  })
  const a = s.af
  const pseudo = a.content !== 'none' && a.content !== 'normal' && a.display !== 'none' && parseFloat(a.w) > 0 && parseFloat(a.h) > 0 &&
    (alpha(a.bg) > 0.2 || a.img !== 'none') && (a.mask === 'none' || /url\(/.test(a.mask))
  return inset || pseudo
}
const sig = (s) => JSON.stringify({ shadow: s.shadow, af: s.af })

const drag = (sc) =>
  page.evaluate(
    async ([q, sc]) => {
      const tabs = [...document.querySelectorAll(`${q} > .tab`)]
      const src = tabs[sc.from], tgt = tabs[sc.to], dt = new DataTransfer()
      src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }))
      await new Promise((r) => requestAnimationFrame(() => r()))
      const r = tgt.getBoundingClientRect()
      const x = sc.after ? r.right - 6 : r.left + 6, y = r.top + r.height / 2
      for (const type of ['dragenter', 'dragover']) tgt.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y }))
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
      return tgt.className
    },
    [Q, sc]
  )
const endDrag = () =>
  page.evaluate(async (q) => {
    document.querySelector(`${q} > .tab.is-dragging`)?.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() }))
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
  }, Q)

for (const [i, sc] of SCENES.entries()) {
  group(`落点:${sc.key}`)
  const want = sc.after ? 'is-drop-after' : 'is-drop-before'
  let on, off
  await check(`TD${i * 3 + 1}`, `拖动手势真的给目标挂上了 ${want}(探针前提)`, async () => {
    const cls = await drag(sc)
    ok(cls.includes(want), `目标类名「${cls}」`)
    on = await sweep(sc)
    await endDrag()
    off = await sweep(sc)
    ok(on.every((s) => s.cls.includes(want)) && off.every((s) => !/is-drop/.test(s.cls)), '扫描期间落点 class 一直挂着,拖完全部摘掉')
    console.log(`      量了 ${on.length} 个组合(${SKINS.length} 皮 × ${STYLES.length} 风格 × 昼夜)`)
  })

  await check(`TD${i * 3 + 2}`, '每个组合下,挂落点时都画出了一条看得见、且拖完就消失的标记', () => {
    ok(on && off, '上一条没量到')
    const bad = [], pending = new Map()
    for (const [k, s] of on.entries()) {
      const name = `${s.skin}/${s.tabstyle}/${s.theme}`
      const why = PENDING.get(`${sc.key}|${s.skin}`)
      const fine = visibleMark(s) && sig(s) !== sig(off[k])
      if (why) { pending.set(name, fine); continue }
      if (!visibleMark(s)) bad.push(`${name}:挂着 ${want} 却没有看得见的标记(box-shadow ${s.shadow.slice(0, 90)};::after ${s.af.content})`)
      else if (sig(s) === sig(off[k])) bad.push(`${name}:挂不挂落点画法一模一样`)
    }
    if (pending.size) {
      const healed = [...pending].filter(([, f]) => f).map(([n]) => n)
      // 只有整套皮都好了才算修完;修了一半的话照样留在待定里
      if (healed.length === pending.size) bad.push(`待定名单里的 ${[...new Set(on.filter((s) => PENDING.has(`${sc.key}|${s.skin}`)).map((s) => s.skin))].join('/')} 其实全都有落点了 —— 把 PENDING 那条删掉`)
      console.log(`      待定(不计红):${pending.size} 个组合 —— ${[...new Set([...pending.keys()].map((n) => n.split('/')[0]))].map((s) => PENDING.get(`${sc.key}|${s}`)).join(';')}`)
    }
    ok(bad.length === 0, `全部组合都有落点\n        ${bad.join('\n        ') || '(无)'}`)
  })

  if (!JOURNAL) skip(`TD${i * 3 + 3}`, '手账皮 safari 档:对夹居中于缝、底在底线、顶不出轨', '这份仓库里没装手账皮')
  else await check(`TD${i * 3 + 3}`, '手账皮 safari 档:对夹居中于缝、底在底线、顶不出轨', () => {
    ok(on, '上一条没量到')
    const bad = []
    for (const s of on.filter((x) => x.skin === JOURNAL && x.tabstyle === 'safari')) {
      const g = s.geo, a = s.af, w = parseFloat(a.w), h = parseFloat(a.h)
      ok(/url\(/.test(a.mask), `${s.theme}:::after 应该是 mask 画的对夹(mask ${a.mask.slice(0, 40)})`)
      const center = sc.after ? g.tR - g.bwR - parseFloat(a.right) - w / 2 : g.tL + g.bwL + parseFloat(a.left) + w / 2
      const mid = sc.after ? (g.tR + g.nL) / 2 : (g.nR + g.tL) / 2
      const bottom = g.tB - parseFloat(a.bottom), top = bottom - h
      if (Math.abs(center - mid) > 0.5) bad.push(`${s.theme}:对夹中线 ${center.toFixed(1)} ≠ 缝中 ${mid.toFixed(1)}(缝 ${(sc.after ? g.nL - g.tR : g.tL - g.nR).toFixed(1)}px)`)
      if (Math.abs(bottom - g.barB) > 0.5) bad.push(`${s.theme}:对夹底 ${bottom.toFixed(1)} ≠ 轨底线 ${g.barB.toFixed(1)}`)
      if (top < g.barT - 0.5) bad.push(`${s.theme}:对夹顶 ${top.toFixed(1)} 出了轨顶 ${g.barT.toFixed(1)},会被裁`)
    }
    ok(bad.length === 0, `几何都对\n        ${bad.join('\n        ') || '(无)'}`)
  })
}

await app.close()
report()
