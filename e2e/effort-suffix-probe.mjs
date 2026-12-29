// Effort 从 Modes 面板搬进模型面板(方案 A:模型按钮后缀显示当前档位)的专项验收。
//
// 为什么非要真跑 —— 这次改动的全部风险都在**布局**上,而布局单测量不出来:
//   ① 后缀让模型按钮变宽,而 composer 那一行已经站了 8 个东西(+/模型/状态/用量/信息/
//      模式/话筒/发送),`.composer__row` 既没 wrap 也没 overflow 兜底。到底多窄会崩、
//      崩成"按钮里的字换行"还是"发送键被挤出去",只有真渲染出来量得到。
//   ② 面板从 .modes__menu(320px)换宿主到 .picker__menu(340px),effort 轨道靠
//      space-between 右对齐 —— 换了宽度还贴不贴边,得看真盒子。
//   ③ 「后缀到底要了多少宽度」这个数,是决定要不要加窄窗降级的唯一依据。这里用
//      同一个窗口把后缀 display:none 前后各扫一遍,量出的差值才是真的代价。
//
// ⚠️ `.picker__btn` 这个类名 composer 里有**两个**(「+」附件键也是),按它取到的是附件键。
//    取模型键一律用 aria-label(见 ModelPicker)。
//
// 跑法:node e2e/effort-suffix-probe.mjs

import { api, check, eq, group, launchApp, ok, report, shot, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('Effort 搬进模型面板 + 常态后缀(方案 A)')

const MODEL_BTN = '.picker__btn[aria-label^="模型:"]'
/** 模型面板 = 既不是附件面板也不是模式面板的那一张。 */
const MODEL_MENU = '.picker__menu:not(.attach__menu):not(.modes__menu)'

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'selena-state.json': { version: 1, tabs: [], activeTabId: null }
  }
})
const page = M.page
await sleep(1200)

/** 量一行工具条:整行高度(换行了就 > 34)、溢出量、每个孩子的宽度。 */
const measureRow = () =>
  api(page, () => {
    const row = document.querySelector('.composer__row')
    if (!row) return null
    const r = row.getBoundingClientRect()
    return {
      rowH: Math.round(r.height),
      overflow: row.scrollWidth - Math.round(r.width),
      // 换行时是谁高起来的一眼可辨:宽度后面跟一个 ↕ 高度(只有超过 34 才标)
      kids: Array.from(row.children).map((el) => {
        const b = el.getBoundingClientRect()
        return Math.round(b.height) > 36 ? `${Math.round(b.width)}↕${Math.round(b.height)}` : `${Math.round(b.width)}`
      })
    }
  })

const setWinWidth = async (width) => {
  await M.app.evaluate(async ({ BrowserWindow }, w) => {
    const win = BrowserWindow.getAllWindows()[0]
    const [, h] = win.getSize()
    win.setSize(w, h)
  }, width)
  await sleep(400)
}

await check('E1', '模型按钮上带出了当前档位后缀', async () => {
  const btn = await api(page, (sel) => {
    const b = document.querySelector(sel)
    const suf = b?.querySelector('.picker__btn-effort')
    return b && suf
      ? { text: b.textContent.trim(), suffix: suf.textContent.trim(), title: b.title, aria: b.getAttribute('aria-label') }
      : null
  }, MODEL_BTN)
  ok(btn, '找得到模型按钮和它的后缀')
  // ⚠️ 期望值是**中文**的 `label`,不是 Claude Code 那套技术词。2026-08-11 定的界线:
  //    标签一律中文,`name`(High / Ultracode…)只在说明行里以括注形式出现 ——
  //    见 shared/agent-choices.ts:83 那段注释("别改回去")。默认档 = high ⇒「仔细」。
  eq(btn.suffix, '仔细', '默认档位后缀')
  ok(btn.text.includes('·'), `按钮读作「${btn.text}」`)
  ok(btn.aria.includes('用心程度'), `aria-label 报了档位(「${btn.aria}」)`)
})

await check('E2', 'Modes 面板里已经没有 effort 轨道了', async () => {
  await page.click('.mode-btn')
  await sleep(250)
  const r = await api(page, () => {
    const menu = document.querySelector('.modes__menu')
    return menu
      ? { hasEffort: !!menu.querySelector('.effort'), hasDivider: !!menu.querySelector('.modes__divider') }
      : null
  })
  ok(r, '模式面板打开了')
  eq(r.hasEffort, false, '模式面板里的 effort 轨道')
  eq(r.hasDivider, false, '连它上面那道分隔线也一起摘了')
  await shot(page, 'effort-a-modes-menu')
  await page.keyboard.press('Escape')
  await sleep(250)
})

await check('E3', '模型面板底部接住了 effort 轨道,340px 宿主里没挤变形', async () => {
  await page.click(MODEL_BTN)
  await sleep(300)
  const r = await api(page, (sel) => {
    const menu = document.querySelector(sel)
    const track = menu?.querySelector('.effort__track')
    const label = menu?.querySelector('.effort__label')
    if (!menu || !track || !label) return null
    const m = menu.getBoundingClientRect()
    const t = track.getBoundingClientRect()
    const l = label.getBoundingClientRect()
    return {
      menuW: Math.round(m.width),
      rightGap: Math.round(m.right - t.right),
      dots: track.querySelectorAll('.effort__dot').length,
      labelText: label.textContent.trim(),
      gapLabelToTrack: Math.round(t.left - l.right),
      // 轨道是不是真在列表下面(不是被塞进哪个角)
      belowList: Math.round(t.top) > Math.round(menu.querySelector('.picker__opt').getBoundingClientRect().bottom)
    }
  }, MODEL_MENU)
  ok(r, '模型面板里找得到 effort 轨道')
  eq(r.dots, 6, '档位点数')
  // 面板里是「中文档位名 · 技术名」两截(chat-views 的 EffortSlider)。
  eq(r.labelText, '用心程度(仔细 · High)', '面板里的档位名')
  eq(r.belowList, true, '轨道在模型列表下方')
  ok(r.rightGap >= 10 && r.rightGap <= 20, `轨道右边距 ${r.rightGap}px(应 10~20)`)
  ok(r.gapLabelToTrack > 4, `档位名与轨道不打架(间距 ${r.gapLabelToTrack}px)`)
  await shot(page, 'effort-a-model-menu')
})

await check('E4', '点最高档 → 面板不关、轨道转金;收起后按钮后缀也是金的', async () => {
  await api(page, (sel) => {
    const dots = document.querySelectorAll(`${sel} .effort__dot`)
    dots[dots.length - 1].click()
  }, MODEL_MENU)
  await sleep(300)
  const r = await api(page, (sel) => {
    const menu = document.querySelector(sel)
    const last = menu?.querySelector('.effort__dot.is-ultra')
    return {
      stillOpen: !!menu,
      ultraOn: !!last?.classList.contains('is-on'),
      dotColor: last ? getComputedStyle(last).backgroundColor : '',
      labelText: menu?.querySelector('.effort__label')?.textContent.trim()
    }
  }, MODEL_MENU)
  eq(r.stillOpen, true, '改档位后面板保持打开')
  eq(r.ultraOn, true, 'Ultracode 点亮')
  eq(r.labelText, '用心程度(极致 · Ultracode - xhigh + workflows)', '面板里用中文名 + 完整技术名')
  await shot(page, 'effort-a-model-menu-gold')

  await page.keyboard.press('Escape')
  await sleep(250)
  const suf = await api(page, (sel) => {
    const s = document.querySelector(`${sel} .picker__btn-effort`)
    return s
      ? {
          text: s.textContent.trim(),
          hot: s.classList.contains('is-hot'),
          color: getComputedStyle(s).color,
          weight: getComputedStyle(s).fontWeight,
          // 「普通灰」现场量,不写死:--muted 的值会调(2026-10-31 U1 就从 #6b7280 加深过一档),
          // 写死的 rgb 一改就变成恒真的废断言。
          muted: (() => {
            const p = document.createElement('span')
            p.style.color = 'var(--muted)'
            s.parentElement.appendChild(p)
            const c = getComputedStyle(p).color
            p.remove()
            return c
          })()
        }
      : null
  }, MODEL_BTN)
  eq(suf.text, '极致', '收起后用中文短名(不是那串 41 字的全名)')
  eq(suf.hot, true, '最高档走金色')
  eq(suf.weight, '600', '金色档加粗')
  ok(suf.color !== suf.muted, `后缀不再是普通灰(实际 ${suf.color},--muted 是 ${suf.muted})`)
  await shot(page, 'effort-a-collapsed-gold')
})

// ── 真正的风险点:后缀多要了多少宽度、这一行几时会崩 ────────────────────────
// 一路扫到 minWidth(src/main/index.ts:275 = 450)—— 用户真能把窗口拖到那么窄,
// 而右侧预览一开,聊天栏还会再窄一截。
const WIDTHS = [1400, 1200, 1000, 880, 760, 700, 640, 560, 470]

/** 扫一遍宽度,返回「第一个会换行的窗口宽」。 */
async function sweep(label) {
  const rows = []
  for (const w of WIDTHS) {
    await setWinWidth(w)
    rows.push({ w, ...(await measureRow()) })
  }
  const firstBreak = rows.find((r) => r.rowH > 40)
  console.log(`\n[${label}] 窗口宽 → 行高 / 溢出 / 各控件宽`)
  for (const r of rows) {
    console.log(
      `  ${String(r.w).padStart(5)}  行高 ${String(r.rowH).padStart(3)}  溢出 ${String(r.overflow).padStart(4)}  ${r.kids.join('/')}`
    )
  }
  return { rows, breakAt: firstBreak ? firstBreak.w : null }
}

const withSuffix = await sweep('带后缀')
await shot(page, 'effort-a-narrow')

// 把后缀藏掉再扫一遍 —— 这就是「加后缀之前」的基线。
await api(page, () => {
  const s = document.createElement('style')
  s.id = 'no-suffix'
  s.textContent = '.picker__btn-sep, .picker__btn-effort { display: none !important; }'
  document.head.appendChild(s)
})
const noSuffix = await sweep('无后缀(基线)')
await api(page, () => document.getElementById('no-suffix')?.remove())

const modelW = (rows) => parseInt(rows.rows[0].kids[1], 10)
console.log(
  `\n后缀的代价:模型按钮 ${modelW(noSuffix)}px → ${modelW(withSuffix)}px(+${modelW(withSuffix) - modelW(noSuffix)}px);` +
    ` 换行阈值 ${noSuffix.breakAt ?? '未触发'} → ${withSuffix.breakAt ?? '未触发'}`
)

await check('E5', '常用宽度(≥1000)下这一行不换行、不溢出', async () => {
  for (const r of withSuffix.rows.filter((x) => x.w >= 1000)) {
    ok(r.rowH <= 40, `${r.w}px 时行高 ${r.rowH}px(单行应 ≤40)`)
    ok(r.overflow <= 0, `${r.w}px 时溢出 ${r.overflow}px`)
  }
})

// 后缀值 73px,而这一行没有 wrap 也没有滚动条 —— 所以真正的判据不是"多花了多少宽",
// 而是"窄到底也不能换行":该被牺牲的是模型名的尾巴(省略号),不是整条工具条的行高。
await check('E6', '一路窄到 minWidth 都不换行 —— 崩的是模型名,不是这一行', async () => {
  for (const r of withSuffix.rows) ok(r.rowH <= 40, `${r.w}px 时行高 ${r.rowH}px`)
  const base = noSuffix.rows.find((r) => r.rowH > 40)
  ok(!base, `没后缀的基线也不换行(${base ? base.w + 'px 崩了' : '全绿'})`)
})

await check('E7', '窄到 470px 时,后缀还在,省略的是模型名', async () => {
  await setWinWidth(470)
  const r = await api(page, (sel) => {
    const b = document.querySelector(sel)
    const name = b?.querySelector('.picker__btn-name')
    const suf = b?.querySelector('.picker__btn-effort')
    if (!name || !suf) return null
    return {
      suffixW: Math.round(suf.getBoundingClientRect().width),
      // scrollWidth > clientWidth = 真的在打省略号
      nameClipped: name.scrollWidth > name.clientWidth + 1,
      suffixText: suf.textContent.trim()
    }
  }, MODEL_BTN)
  ok(r, '按钮还在')
  eq(r.suffixText, '极致', '后缀完整没被截')
  // 阈值跟着字面量一起缩:两个汉字比 "Ultracode" 窄得多,原来的 40px 是照英文写的。
  ok(r.suffixW > 20, `后缀没被压扁(${r.suffixW}px)`)
  eq(r.nameClipped, true, '模型名打了省略号')
  await shot(page, 'effort-a-narrow-470')
})

await setWinWidth(1400)

// 面板 max-height:320px 会滚,而默认 5 个模型已经占到 ~305px —— 订阅多给一两个模型,
// 整张面板一起滚的话轨道就掉到视野外(等于又藏起来了)。这里灌 12 个假模型,验轨道
// 仍然钉在可视区里、且列表自己在滚。
await check('E8', '模型列表很长时,档位轨道仍钉在面板底部够得着', async () => {
  // ⚠️ 必须**先把面板打开**再往里塞。`.picker__list` 只在面板展开时存在,面板关着时
  //    `document.querySelector` 返回 null,`null.firstElementChild` 当场抛
  //    「Cannot read properties of null (reading 'appendChild')」—— 这条以前就是这么红的
  //    (E4 末尾按了 Escape 把面板收了,而这里想当然地以为它还开着)。
  await page.click(MODEL_BTN)
  await sleep(300)
  await api(page, () => {
    // 往列表里塞 DOM 就够了 —— 要验的是 CSS 的滚动分区,不是模型从哪来的。
    const list = document.querySelector('.picker__list')
    if (!list) return
    for (let i = 0; i < 8; i++) list.appendChild(list.children[0].cloneNode(true))
  })
  await sleep(200)
  const r = await api(page, (sel) => {
    const menu = document.querySelector(sel)
    const list = menu?.querySelector('.picker__list')
    const track = menu?.querySelector('.effort__track')
    if (!menu || !list || !track) return null
    const m = menu.getBoundingClientRect()
    const t = track.getBoundingClientRect()
    return {
      menuH: Math.round(m.height),
      opts: list.querySelectorAll('.picker__opt').length,
      listScrolls: list.scrollHeight > list.clientHeight + 1,
      // 轨道整个落在面板盒子里 = 没被挤出去
      trackInside: t.bottom <= m.bottom + 1 && t.top >= m.top
    }
  }, MODEL_MENU)
  ok(r, '面板还在')
  ok(r.opts >= 12, `列表里有 ${r.opts} 个模型`)
  ok(r.menuH <= 322, `面板没被撑破 max-height(${r.menuH}px)`)
  eq(r.listScrolls, true, '滚的是列表本身')
  eq(r.trackInside, true, '轨道仍在面板可视区内')
  await shot(page, 'effort-a-long-model-list')
})

// 深色下走的是另一套 token(--muted / --brand-gold / --panel-alt 全换值)。
//
// ⚠️ 这里**不做**对比度数值断言。试过了:磨砂/壁纸模式下按钮底色是 rgba(255,255,255,0.1),
//    真正的底是一张壁纸图 + backdrop-filter,CSSOM 里根本拿不到 —— 顺着 background-color
//    往上叠算出来的"底"是 rgb(164,163,171),那个数跟屏幕上painted 的完全是两回事,
//    照着它写阈值就是在给自己发假绿。对比度靠 shots/effort-a-dark.png 用眼睛看。
//    这条自动断言只守一件会**悄悄坏掉**的事:token 用错(比如深色下后缀没走 --brand-gold,
//    或者分隔点又被调成一个近乎透明的 color-mix)。
await check('E9', '深色主题下,后缀走金、分隔点有实色', async () => {
  await api(page, () => (document.documentElement.dataset.theme = 'dark'))
  await sleep(300)
  const r = await api(page, (sel) => {
    const b = document.querySelector(sel)
    return {
      sufColor: getComputedStyle(b.querySelector('.picker__btn-effort')).color,
      sepColor: getComputedStyle(b.querySelector('.picker__btn-sep')).color
    }
  }, MODEL_BTN)
  console.log(`  深色实测:分隔点 ${r.sepColor} · 后缀 ${r.sufColor}`)
  await shot(page, 'effort-a-dark')
  eq(r.sufColor, 'rgb(232, 194, 116)', '深色下的金 = --brand-gold')
  // alpha 必须是 1:任何 color-mix 掺透明都会在磨砂底上把这一粒墨稀释没
  ok(!/[\d.]+\)$/.test(r.sepColor) || !/0\.\d+\)$/.test(r.sepColor), `分隔点是实色(${r.sepColor})`)
  await api(page, () => delete document.documentElement.dataset.theme)
})

await M.app.close()
report()
