// token 解析矩阵 —— 在**真实 Chromium** 里问「这个变量到底解析出什么」。
//
// 和 `src/renderer/src/styles.lint.test.ts` 是两层分工,谁也替不了谁:
//   · 单测答的是**源码事实**「这个名字在文件里定义过吗」—— 纯字符串,零启动成本,进 pre-push。
//   · 这里答的是**运行时事实**「五种主题轴组合下它各自解析成什么」—— 只有真浏览器知道。
//     jsdom 不实现自定义属性的 var() 层叠解析,拿它测这件事永远是空字符串 = 假绿。
//
// ⚠️ 一个必须记住的语义:**未注册的自定义属性,计算值只做 `var()` 代换,不求值颜色函数。**
//    `getPropertyValue('--x')` 读一个 `color-mix(...)` 的 token,拿到的是**原文**而不是数值。
//    所以 P1 只断言「解析出非空」;要真数值必须先塞给一个元素的 `background-color`
//    让浏览器求值(见 resolve())。`styles.css:58-65` 否掉 `light-dark()` 是同一条性质。
//
// 跑法:node e2e/css-tokens-probe.mjs   (先 npm run build,harness 会替你查)

import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { butlerPage, check, eq, group, launchApp, ok, report } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const BASE_DIR = join(process.cwd(), 'e2e', 'baselines')
const BASE_FILE = join(BASE_DIR, 'computed-metrics.json')

const { app, page } = await launchApp({ seed: defaultSeed() })

// ── 主题轴 ───────────────────────────────────────────────────────────────────
//
// 四条轴互相影响,不是各自独立的:`data-platform='darwin'` 会把 --panel/--bg 整组
// **重新指向**毛玻璃 token(styles.css:365 起),壁纸再往上叠一层 alpha。所以要的是
// 组合,不是"分别测四次"。
const AXES = [
  { name: '浅色 · 无毛玻璃', theme: 'light', frost: false },
  { name: '暗色(强制) · 无毛玻璃', theme: 'dark', frost: false },
  { name: '浅色 · 毛玻璃', theme: 'light', frost: true },
  { name: '暗色(强制) · 毛玻璃', theme: 'dark', frost: true },
  { name: 'OS 暗 + auto(不写 data-theme)', theme: null, frost: false, emulateDark: true }
]

/** 打一组轴到 <html> 上,并返回还原用的原值。 */
async function stamp(page, ax) {
  if (ax.emulateDark) await page.emulateMedia({ colorScheme: 'dark' })
  else await page.emulateMedia({ colorScheme: 'light' })
  await page.evaluate((a) => {
    const r = document.documentElement
    if (a.theme) r.setAttribute('data-theme', a.theme)
    else r.removeAttribute('data-theme')
    // 毛玻璃这一档由 data-platform 开(真机上是 darwin 才有;这里强制打上,好在任何机器上都能验)
    if (a.frost) r.setAttribute('data-platform', 'darwin')
    else r.setAttribute('data-platform', 'linux')
  }, ax)
  await page.waitForTimeout(50)
}

/**
 * 收集**根级选择器上定义的**自定义属性,连同它所在的选择器与媒体条件一起。
 *
 * 为什么要带上选择器和媒体条件:一部分 token 是**有门的** —— 毛玻璃那 7 个只在
 * `:root[data-platform='darwin']` 下存在,暗色那一组只在 `@media (prefers-color-scheme: dark)`
 * 或 `[data-theme='dark']` 下存在。不带门就断言"每个 token 在每种轴下都非空",会造出一批
 * 必然失败的假红,然后有人把断言删掉。所以每种轴下的**应有集合**是现算的:
 * 媒体条件命中 且 documentElement 命中这条选择器。
 *
 * ⚠️ 只收根级(documentElement 自己能 match 的),不收 `.butler-drawer` 作用域里重指的那几个
 * 和 JS 挂在具体元素上的(`--git-indent`/`--bh-x`)—— 它们在 root 上本来就该是空。
 */
const tokenRules = await page.evaluate(() => {
  const out = []
  const visit = (rules, media) => {
    for (const r of rules) {
      if (r.style && r.selectorText) {
        const sel = r.selectorText.trim()
        if (/^(:root|html)\b/.test(sel)) {
          const names = []
          for (const p of r.style) if (p.startsWith('--')) names.push(p)
          if (names.length) out.push({ sel, media, names })
        }
      }
      // ⚠️ **不能写成 `if (r.cssRules) { visit(); continue }`** —— 现代 Chromium 支持嵌套 CSS,
      // 于是**每条 CSSStyleRule 都带一个 `.cssRules`**(通常是空列表,但**是真值**)。
      // 那样写会把所有样式规则当成容器跳过去,收集结果恒为 0 个 —— 第一版就是这么写的,
      // 而 T1 那条"收得到吗"的守卫正是为此存在:没有它,下面五条 T1 会以 0 个 token 全绿。
      if (r.cssRules && r.cssRules.length) visit(r.cssRules, r.media ? r.conditionText || r.media.mediaText : media)
    }
  }
  for (const sheet of document.styleSheets) {
    try {
      visit(sheet.cssRules, null)
    } catch {
      /* 跨源样式表读不到,本地不会有 */
    }
  }
  return out
})

const rootTokens = [...new Set(tokenRules.flatMap((r) => r.names))].sort()

group('P1 · token 解析矩阵(五种主题轴组合)')

await check('T1', `根级 token 收得到(${rootTokens.length} 个)`, () => {
  ok(rootTokens.length > 40, `只收到 ${rootTokens.length} 个 —— 收集器坏了,后面全是假绿`)
})

const perAxis = {}
for (const ax of AXES) {
  await stamp(page, ax)
  const { vals, expected } = await page.evaluate(
    ([names, rules]) => {
      const root = document.documentElement
      const cs = getComputedStyle(root)
      const vals = {}
      for (const n of names) vals[n] = cs.getPropertyValue(n).trim()
      // 这一轴下**应该**解析出值的:媒体条件命中 且 root 命中这条选择器。
      const exp = new Set()
      for (const r of rules) {
        if (r.media && !window.matchMedia(r.media).matches) continue
        try {
          if (!root.matches(r.sel)) continue
        } catch {
          continue
        }
        for (const n of r.names) exp.add(n)
      }
      return { vals, expected: [...exp].sort() }
    },
    [rootTokens, tokenRules]
  )
  perAxis[ax.name] = vals
  await check(`T1·${ax.name}`, `${ax.name}:该有值的 ${expected.length} 个 token 全非空`, () => {
    const empty = expected.filter((n) => !vals[n])
    eq(empty, [], '解析为空的 token(= 引用它的声明会被整条丢弃)')
  })
}

await check('T2', 'OS 暗 + auto 与「强制暗」逐字节相同', () => {
  // 这两条路走的是两个不同的 CSS 块(媒体查询 vs 属性选择器),CSS 无法跨媒体边界共享
  // token 表 —— 所以只能靠"两份手工同步"。差一个值,两种走法下的界面就不一样,
  // 而**用两种走法的是两批不同的用户**,没人会同时看到两边。
  const a = perAxis['暗色(强制) · 无毛玻璃']
  const b = perAxis['OS 暗 + auto(不写 data-theme)']
  const diff = rootTokens.filter((n) => a[n] !== b[n]).map((n) => `${n}: 强制「${a[n]}」 vs auto「${b[n]}」`)
  eq(diff, [], '两块暗色 token 表不一致')
})

await check('T3', '暗色确实翻了(防"两边都没生效"式假绿)', () => {
  const light = perAxis['浅色 · 无毛玻璃']
  const dark = perAxis['暗色(强制) · 无毛玻璃']
  const flipped = rootTokens.filter((n) => light[n] !== dark[n])
  ok(flipped.length > 20, `只有 ${flipped.length} 个 token 在两个主题间不同 —— 暗色大概没生效`)
})

// ── P2 · 定点断言:那几个"改完还是没画出来"的高危点 ──────────────────────────
group('P2 · 定点断言(A1/A2 修完的唯一证据)')

await stamp(page, AXES[0])
await page.locator('.titlebar__butler-btn').click()
// ⚠️ 2026-10-01 起秘书面板活在自己的 WebContentsView 里(Stage 3e),`.butler-drawer`
// 以及下面所有读它内部内容的 evaluate 都要换到 `butlerPage()` 找出来的 bp 上,不是主窗口 page。
const bp = await butlerPage(app)
await bp.waitForSelector('.butler-drawer', { timeout: 5000 })
// ⚠️ 等**简报的第一条**,不是只等抽屉外壳:简报是异步取回来的,只等 `.butler-drawer` + 300ms
// 会赶在它渲染之前 —— 下面 P2-5 拿它当缩进的参照物,拿不到就只能整条不验(假绿)。
await bp.waitForSelector('.butler-brief__item', { timeout: 8000 })
await bp.waitForTimeout(300)

const probe = (sel, fn) => bp.evaluate(([s, f]) => {
  const el = document.querySelector(s)
  if (!el) return { missing: true }
  return new Function('el', 'cs', `return (${f})(el, cs)`)(el, getComputedStyle(el))
}, [sel, fn.toString()])

await check('P2-1', '.butler-drawer__head 那条域界线真的在画', async () => {
  const r = await probe('.butler-drawer__head', (el, cs) => ({
    style: cs.borderBottomStyle,
    width: cs.borderBottomWidth,
    color: cs.borderBottomColor,
    image: cs.borderImageSource
  }))
  ok(!r.missing, '选择器没命中 —— 抽屉没开?')
  // ⚠️ 断言 style + width,**不能只看 color**:病因不在颜色而在那条**简写**——
  // `border-bottom: 1px solid var(--border-soft)` 里有一个 IACVT 的 var() ⇒ 整条简写 unset
  // ⇒ border-style: none ⇒ 计算宽度 0。只看 color 会拿到一个像样的值然后判成绿(假绿)。
  ok(r.style !== 'none', 'border-bottom-style = none —— 简写被 IACVT 吞了,这条线不会画')
  ok(parseFloat(r.width) > 0, `border-bottom-width = ${r.width}`)
  // ⚠️ 这里**不能**断言 border-bottom-color 不透明:发光线是靠 border-image 画的,
  //    `border-color: transparent` 正是它的写法之一。真正的证据是下面那条 border-image。
  // 发光线本体:紫→金→紫的 border-image。它在 2026-08-11 之前**一个像素都没画过**
  // (承载它的简写被 IACVT 吞了),所以这条断言是那次修复的唯一证据。
  ok(r.image !== 'none', 'border-image 没了 —— 发光分隔线回到"只有雾没有线"的老样子了')
  ok(/gradient/.test(r.image), `border-image 不是渐变:${r.image}`)
})

await check('P2-6', '★ 办事中:两道线在扫光,卡缘不再有彩条', async () => {
  // 2026-08-11 用户验收:「周边的彩条去掉,只留中间两个彩条保持动态效果」。
  // 这条钉三件事,少任何一件都能出现"看着没问题其实没动/没删"的假绿:
  //   ① 卡缘那圈虹彩(`.butler-drawer::after` 的 conic-gradient)不再生成;
  //   ② `--butler-seam` 真的在插值 —— 未注册的自定义属性在动画里是**离散**的(直接跳终值),
  //      漏掉 `@property` 注册的话这一条会红;
  //   ③ `border-image-source` 跟着变。②绿③红是一个真实的失效形态:属性动了,但依赖它的
  //      border-image 没有重解析 ⇒ 线一动不动。所以两条都要读,不能只读属性值。
  const sample = () => probe('.butler-drawer__head', (el, cs) => ({
    seam: cs.getPropertyValue('--butler-seam').trim(),
    image: cs.borderImageSource,
    // 伪元素单独取:主元素的 cs 读不到 ::after
    rimContent: getComputedStyle(el.closest('.butler-drawer'), '::after').content,
    rimBg: getComputedStyle(el.closest('.butler-drawer'), '::after').backgroundImage,
    glow: getComputedStyle(el.closest('.butler-drawer')).boxShadow
  }))

  // 先取"不办事"时的投影当基线 —— ④ 那条断言比的是两态相同,不是某个字面量。
  const idleGlow = (await sample()).glow

  await bp.evaluate(() => document.querySelector('.butler-drawer').classList.add('is-busy'))
  await bp.waitForTimeout(600)
  const a = await sample()
  await bp.waitForTimeout(900)
  const b = await sample()
  await bp.evaluate(() => document.querySelector('.butler-drawer').classList.remove('is-busy'))

  ok(!a.missing && !b.missing, '选择器没命中 —— 抽屉没开?')
  // ① 卡缘无彩条。规则整个删掉后伪元素不生成 ⇒ content 是 'none'。
  //    也顺手验 backgroundImage:万一将来谁只把 content 留下、背景改回 conic,这条会拦住。
  ok(a.rimContent === 'none', `卡缘 ::after 又生成了(content=${a.rimContent})—— 周边彩条回来了`)
  ok(!/conic/.test(a.rimBg), `卡缘 ::after 在画 conic 渐变:${a.rimBg}`)
  // ② --butler-seam 在插值。3.4s 单程 ease-in-out,600ms→1500ms 这段大约走 30%→36%,
  //    差 5 个百分点以上;取 1.0 当门槛是给舍入和调度抖动留余量。
  const [sa, sb] = [parseFloat(a.seam), parseFloat(b.seam)]
  ok(Number.isFinite(sa) && Number.isFinite(sb), `--butler-seam 读不出数值:「${a.seam}」/「${b.seam}」`)
  ok(Math.abs(sb - sa) > 1, `--butler-seam 两次采样几乎一样(${sa}% → ${sb}%)—— 动画没跑,或属性没注册成 <percentage>`)
  // 摆动必须留在 30–70:越界会让 `calc(seam - 28%)` 变负,被 clamp 成前一档 ⇒ 端点多一道硬边。
  for (const s of [sa, sb]) ok(s >= 29.5 && s <= 70.5, `--butler-seam 摆出范围:${s}%`)
  // ③ border-image 跟着重解析。
  ok(/gradient/.test(a.image), `border-image 不是渐变:${a.image}`)
  ok(a.image !== b.image, 'border-image-source 两次完全相同 —— 属性在动但线没跟着动')
  // ④ 卡片**外面**一点都不变。两步删完(虹彩 → 卡外紫泛光),办事与不办事的投影必须逐字节相同
  //    —— 「她在忙」只由面板内那道扫光表达。这条断言的方向和上一版**相反**(上一版要求泛光存在),
  //    所以拿"和不办事时比"当判据,而不是去匹配某个颜色字面量:下次谁再往 .is-busy 加任何
  //    box-shadow(不管什么颜色)都会红。
  ok(!/159, 123, 255/.test(a.glow), `办事中又出现了卡外紫泛光:${a.glow}`)
  ok(a.glow === idleGlow, `办事中的投影和不办事时不同:\n  忙 ${a.glow}\n  闲 ${idleGlow}`)
})

await check('P2-4', '★ 抽屉里那批「卡片」真的有底色(注入真实结构后读计算值)', async () => {
  // ⚠️ 这条是补一个**假的覆盖感**:上一轮只验了 `.butler__proposal` 和头像,而它们恰好不在
  //    `styles.css` 那份「内部元素一律不描边」的名单里。名单里那几个被一条 (0,3,0) 的规则
  //    设成了 `background: transparent` —— 特异性压过 :root 那层的 --fill-1,于是"6 张卡片长出
  //    底色"在抽屉里一个像素都没兑现,而当时的断言全绿。
  // ⚠️ 用**注入**而不是"页面上恰好有就验":这几块只在特定状态才渲染(有对话/有工具调用),
  //    条件性跳过的断言等于没有断言。注入进真实的 `.butler-drawer` 里,层叠和作用域都是真的。
  const got = await bp.evaluate(() => {
    const drawer = document.querySelector('.butler-drawer')
    if (!drawer) return { missing: true }
    const host = document.createElement('div')
    host.style.cssText = 'position:absolute;left:-9999px;top:0'
    const NAMES = ['butler__tool', 'surface', 'butler__msg--assistant', 'butler__notice', 'butler__rule', 'butler__proposal', 'butler-chip']
    host.innerHTML = NAMES.map((c) => `<div class="${c}" data-n="${c}">x</div>`).join('')
    drawer.appendChild(host)
    const out = {}
    for (const c of NAMES) out[c] = getComputedStyle(host.querySelector(`[data-n="${c}"]`)).backgroundColor
    // 容器那一个刻意仍是透明 —— 给它填色就成了"方框套方框"。
    const brief = document.createElement('div')
    brief.className = 'butler-brief'
    drawer.appendChild(brief)
    const briefBg = getComputedStyle(brief).backgroundColor
    host.remove()
    brief.remove()
    return { out, briefBg }
  })
  ok(!got.missing, '抽屉没开')
  const naked = Object.entries(got.out).filter(([, bg]) => bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent')
  console.log(`      \x1b[2m${Object.entries(got.out).map(([k, v]) => `${k} ${v}`).join(' · ')}\x1b[0m`)
  eq(naked.map(([k]) => k), [], '这些块在抽屉里没有底色(大概被那条 (0,3,0) 的 transparent 压住了)')
  eq(got.briefBg, 'rgba(0, 0, 0, 0)', '.butler-brief 是**容器**,应保持透明(填了就是方框套方框)')
})

await check('P2-7', '★ 简报的条目那一段是卡,问候句不是(方案甲)', async () => {
  // 2026-08-11 用户问「简报那几行没有灰底是正常的吗」,三版看图后选了**甲**:
  // 卡只套条目那一段,问候与芯片行留在卡外(问候是她在说话,不该被卡化)。
  const g = await bp.evaluate(() => {
    const d = document.querySelector('.butler-drawer')
    const items = document.querySelector('.butler-drawer .butler-brief__items')
    const brief = document.querySelector('.butler-drawer .butler-brief')
    const sec = document.querySelector('.butler-drawer .butler-sec')
    if (!d || !items || !brief || !sec) return { missing: true }
    const dl = d.getBoundingClientRect().left
    const ci = getComputedStyle(items)
    const cs = getComputedStyle(sec)
    return {
      itemsEdge: items.getBoundingClientRect().left - dl,
      secEdge: sec.getBoundingClientRect().left - dl,
      itemsBg: ci.backgroundColor,
      secBg: cs.backgroundColor,
      itemsRadius: ci.borderTopLeftRadius,
      secRadius: cs.borderTopLeftRadius,
      briefBg: getComputedStyle(brief).backgroundColor,
      hiBg: getComputedStyle(document.querySelector('.butler-drawer .butler-brief__hi')).backgroundColor
    }
  })
  ok(!g.missing, '找不到 .butler-brief__items / .butler-sec —— 抽屉没开,或者类名变了')
  console.log(
    `      \x1b[2m简报卡边 ${g.itemsEdge.toFixed(1)}px · 小节卡边 ${g.secEdge.toFixed(1)}px` +
      ` · 底色 ${g.itemsBg} · 圆角 ${g.itemsRadius}\x1b[0m`
  )
  // ① 真的有底色(这就是用户报的那件事)。
  ok(g.itemsBg !== 'rgba(0, 0, 0, 0)', '简报条目那一段又没有底色了')
  // ② 和 `.butler-sec` 是**同一枚皮**:底色与圆角都逐字相同。两张同级卡长得不一样比没有卡更糟。
  eq(g.itemsBg, g.secBg, '简报卡与小节卡底色不同 —— 三个值必须照抄 .butler-sec,不许另配一套')
  eq(g.itemsRadius, g.secRadius, '简报卡与小节卡圆角不同')
  // ③ 卡边对齐 12。`.butler-brief` 有 padding-inline: 10px,所以 `__items` 必须靠 margin-inline: -10px
  //    把边拉回来 —— 少了那条负边距,卡边会落在 22,和小节卡差一格(这正是最容易被"顺手清理"掉的东西)。
  ok(
    Math.abs(g.itemsEdge - g.secEdge) <= 0.5,
    `简报卡边 ${g.itemsEdge.toFixed(1)} 与小节卡边 ${g.secEdge.toFixed(1)} 不齐 —— ` +
      '大概是 .butler-brief__items 的 margin-inline: -10px 被删了'
  )
  // ④ **方案甲与乙的分水岭**:问候句不能有面。谁给 `.butler-brief` 填了色,甲就悄悄变成乙 ——
  //    整块简报(含问候)成一张卡。那一版看图时被否掉的理由是"问候从一句话变成卡的标题"。
  eq(g.briefBg, 'rgba(0, 0, 0, 0)', '.butler-brief 被填了底色 —— 方案甲变成乙了(问候被卡化)')
  eq(g.hiBg, 'rgba(0, 0, 0, 0)', '问候句自己被填了底色')
})

await check('P2-5', '带标题的小节是**真内嵌**的卡:离玻璃边 12px,且与简报行同一列', async () => {
  const g = await bp.evaluate(() => {
    const d = document.querySelector('.butler-drawer')
    const sec = document.querySelector('.butler-drawer .butler-sec')
    if (!d || !sec) return { missing: true }
    const head = sec.querySelector('.butler__section-head, .butler-sec__toggle')
    const item = document.querySelector('.butler-drawer .butler-brief__item')
    const dl = d.getBoundingClientRect().left
    return {
      cardInset: sec.getBoundingClientRect().left - dl,
      marginInline: getComputedStyle(sec).marginLeft,
      secTextX: head ? head.getBoundingClientRect().left - dl : null,
      briefTextX: item ? item.getBoundingClientRect().left - dl : null
    }
  })
  // ⚠️ **不许静默跳过**。第一版写成"找不到就 return",于是 `.butler-brief__item` 还没渲染出来时
  //    (简报是异步取的,而这个探针只等了 300ms)那条缩进断言直接不跑,输出里只留一个
  //    `简报行文字 x=undefined` —— 断言绿着,却什么都没验。条件性跳过的断言等于没有断言。
  ok(!g.missing, '找不到 .butler-drawer 或 .butler-sec —— 抽屉没开,或者小节改名了')
  ok(g.secTextX != null, '找不到小节的节头 —— 类名变了,把这个探针一起改')
  ok(g.briefTextX != null, '找不到 .butler-brief__item(简报还没取回来?等久一点)—— 缩进那条没有参照物就验不了')
  console.log(
    `      \x1b[2m卡片离玻璃边 ${g.cardInset.toFixed(1)}px · 小节文字 x=${g.secTextX?.toFixed(1)}` +
      ` · 简报行文字 x=${g.briefTextX?.toFixed(1)}\x1b[0m`
  )
  // ⚠️ 钉住的是**决定**:2026-08-11 三个变体并排看图后选了"真内嵌"。
  //    否掉的那版用负外边距把卡片铺到玻璃边(离边只剩 2px),读作通栏色带而不是卡片。
  eq(g.marginInline, '0px', '小节又被负外边距铺到玻璃边了(那一版读作色带,不是卡片)')
  ok(g.cardInset >= 10, `卡片离玻璃边只有 ${g.cardInset.toFixed(1)}px`)
  // ⚠️ 这条断言我改过一次,过程值得记:内嵌卡把小节文字推到 22、简报还在 12,我一开始把那 10px
  //    落差当成"缩进"、当成优点钉了下来。**但 `e2e/offline.mjs` 的 H1/H2 早就钉着反面的规矩**
  //    (`eq(hiLeft, secLeft)`「问候与节头必须同一列」),而那条闸的来历是用户曾经报过
  //    「问候比下面每一条都多缩一格」—— 我造的是同一类错位,只是方向相反。
  //    所以简报和「刚才聊到」也一起缩 10px:**全部落在同一列**,而卡片仍然内嵌。
  ok(
    Math.abs(g.secTextX - g.briefTextX) <= 1,
    `小节文字 x=${g.secTextX.toFixed(1)} 与简报行 x=${g.briefTextX.toFixed(1)} 不在同一列 ——` +
      ' 这正是 offline.mjs H1/H2 守的那条规矩(用户报过「问候比下面每一条都多缩一格」)'
  )
})

for (const [id, sel, why] of [
  ['P2-2', '.butler__proposal', '--hover 链'],
  ['P2-3', '.butler-drawer__avatar', '--accent-tint 链(两级 fallback 都曾是空)']
]) {
  await check(id, `${sel} 有底色(${why})`, async () => {
    const r = await probe(sel, (el, cs) => ({ bg: cs.backgroundColor }))
    if (r.missing) return // 抽屉里这一块当前没渲染(比如没有待办提案)—— 不算失败
    ok(r.bg !== 'rgba(0, 0, 0, 0)' && r.bg !== 'transparent', `background-color = ${r.bg}(等于没有底色)`)
  })
}

// ── P3 · 计算值全量快照 ──────────────────────────────────────────────────────
//
// 给 3a 那 153 条"精确等值字面量 → token"的机械替换用:改前存基线、改后逐元素比对,
// 任何一条不等就是替换错了。让一大片机械 diff 从"靠人眼审"变成"机器证明"。
group('P3 · 计算值全量快照(给 3a 的机械替换做证明)')

await page.keyboard.press('Escape')
await page.waitForTimeout(200)
await stamp(page, AXES[0])

const metrics = await page.evaluate(() => {
  // 用「标签 + class + **在同名里的序号**」当键。
  // ⚠️ 序号那一半是必须的:第一版只按数组下标逐个对,于是**新增一个元素就会把后面全部错位**,
  //    报出一串假的"变化"(2026-08-11 亲测:加了两枚小标签就冒出 2 处莫名其妙的差异)。
  const seen = new Map()
  const out = []
  for (const el of document.querySelectorAll('*')) {
    const cs = getComputedStyle(el)
    const base = `${el.tagName.toLowerCase()}.${el.className || '-'}`
    const n = (seen.get(base) ?? 0) + 1
    seen.set(base, n)
    out.push([`${base}#${n}`, cs.fontSize, cs.borderRadius, cs.zIndex])
  }
  return out
})

await check('P3', `快照落盘(${metrics.length} 个元素)`, () => {
  mkdirSync(BASE_DIR, { recursive: true })
  let prev = null
  try {
    prev = JSON.parse(readFileSync(BASE_FILE, 'utf8'))
  } catch {
    /* 第一次跑,没有基线 */
  }
  writeFileSync(BASE_FILE, JSON.stringify(metrics, null, 0))
  if (!prev) {
    console.log(`  \x1b[2m(首次跑,基线已写入 ${BASE_FILE};3a 替换完再跑一次就能逐元素比对)\x1b[0m`)
    return
  }
  // 按 key 对,不按下标 —— 只出现在一边的 key 不算"变化"(那是 DOM 增删,由下面单独报)。
  const now = new Map(metrics.map(([k, ...v]) => [k, v.join('/')]))
  const was = new Map(prev.map(([k, ...v]) => [k, v.join('/')]))
  const diff = []
  for (const [k, v] of now) {
    const old = was.get(k)
    if (old !== undefined && old !== v) diff.push(`${k}: ${old} → ${v}`)
  }
  const added = [...now.keys()].filter((k) => !was.has(k))
  const gone = [...was.keys()].filter((k) => !now.has(k))
  if (diff.length) {
    console.log(`  \x1b[33m计算值有 ${diff.length} 处变化:\x1b[0m`)
    for (const d of diff.slice(0, 30)) console.log(`    ${d}`)
    if (diff.length > 30) console.log(`    …另 ${diff.length - 30} 处`)
  }
  if (added.length || gone.length)
    console.log(`  \x1b[2m(DOM 增 ${added.length} / 减 ${gone.length} 个元素 —— 不算"计算值变化")\x1b[0m`)
  console.log(`  \x1b[2m(${diff.length} 处变化 —— 做"零像素"替换时这个数必须是 0)\x1b[0m`)
})

await app.close()
process.exit(report() ? 0 : 1)
