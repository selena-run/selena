// 「从一个卡片第二行往第一行划(**从下往上**),选中的区域包含了前面好几个卡片」
// —— 2026-10-09 用户报,附截图(绿箭头从正文第二行往**右上**划,高亮却把上面 6 条消息
//    —— ToolSearch 工具卡、两条思考行、TodoWrite 清单 —— 全框进去了)。
//
// 真因不是卡片/分段渲染,是**浮在会话区上的那几个浮层参与了文本选区**:它们 absolute
// 定位在视觉上的某个角落,DOM 里却排在别处 —— 拖选的端点一旦被吸到它们身上,选区就按
// **文档顺序**重新结算,当场炸成一大片。同 `.md-mermaid svg` 那条(styles.css)是一个模式。
// 这支探针守的就是这一族:`.turnhud` / `.msg__copy` / `.codeblock__copy` / `.jumplatest`。
//
// ⚠️ 真正有罪的**只有 `.turnhud`**,产品代码里也只有它那一条 user-select:none。
//    复制钮一度被当成同案,前后错了两次,记在这儿免得第三次:
//      ① plan() 挑起手块时没滤掉 absolute 的子节点,`blocks[last]` 取到的就是那颗复制钮,
//         **按下**那一枪直接落在按钮上 —— 被判炸的是 anchor 不是 focus(那轮报的 focus 是
//         `DIV.composer__box`,压根不在浮层里,当时没看出来);
//      ② 滤掉之后改用「选区顶出卡片上沿多少」,拿两大遍扫描做 A/B,读出 486 字/顶出 139px
//         对 154 字/顶出 0px —— 看着像铁证,其实差别全在**扫描顺序**:第一遍里某一枪蹭到
//         容器上缘触发了自动滚动,把会话带跑了 56px,第二遍同一个坐标对着的已经是另一张卡片。
//    改成**逐枪交替**(同一枪 off→on→off→on 连打四发、每发都核按下/松手时靶子上沿)之后:
//      `.turnhud`   修复前 900 字/顶出 821px → 现状 313 字/顶出 119px,两发一致 ⇒ 真缺陷
//      `.msg__copy` 修复前 154 字/顶出 0px   → 现状 154 字/顶出 0px   ,四发一样 ⇒ 无影响
//      `.jumplatest` 同上,324 字/顶出 0px,两侧一个样 ⇒ 无影响
//    这三颗仍留在 OVERLAYS 和 U-3 里当哨兵 —— 现在它们两侧都是 0,U-3 是**回归闸**不是证据。
//
// 做法是**扫描 + A/B**,不是逐个猜:
//   · 从靶子卡片最后一个块里的固定一点按下,终点沿整个会话区扫网格(y 每 12px、x 四档),
//     上下两个方向都扫;网格之外再给**每个浮层各补一个定点**(它们只有二三十 px 见方,
//     网格扫不扫得到全看起手点凑巧在哪儿);
//   · 同一次启动里把那条 `user-select: none` 翻开/翻关各扫一遍 —— 同一份构建、同一屏几何,
//     只差这一个属性。(**不用 git stash 做对照**:这个工作区常有别的会话在写。)
//   · ⚠️ 两大遍扫描**有顺序效应**,只配当概览:蹭到容器上下缘的那几枪会触发自动滚动,把会话
//     带跑,后面的坐标就对不上原来那张卡片了。要当证据用的数一律走定点那组的**逐枪交替**
//     (同一枪 off→on→off→on 四发,每发都核按下/松手时靶子卡片的上沿,对不上就作废)。
//
// 判据是「选区的端点有没有落进浮层里」,**不是**「跨了几行」。后者试过,不可用:终点贴近
// 容器上下缘时浏览器会自动滚动,量几何那一刻和松手那一刻不是同一屏,预期行数当场失真
// (踩过:176 个落点报 95 个"炸",绝大多数是滚动造成的错位)。
//
// ⚠️ 前后踩过两次「口径取窄 ⇒ 假绿」:
//    ① 第一版只垂直往上拖、会话里全是纯文本段落 —— 两条断言全绿,等于什么都没证;
//    ② 第二版拿 `Range.intersectsNode` 数跨行 —— 选区明明 346 字、303px 高(卡片才 159px),
//       它仍然只报「跨 1 条」。
//    所以 U-1 那条断言是**反向自检**:关掉修复之后必须抓得到炸点,否则 U-2 的绿不算数。
//    (U-3 没有这种自检 —— 它守的那三颗浮层两侧读数本来就一样;它是回归闸,不是证据。)
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/chat-select-overlay-probe.mjs

import { launchApp, api, group, check, report, ok, until, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('会话拖选 —— 从下往上划,落点扫描')

// 照着截图搭一节:用户提问 → 工具卡 → 思考行 → TodoWrite → 思考行 → 带标题的长正文。
// 正文那条就是靶子(第一个块是标题行,第二个块也是标题行 —— 截图里的起手点正是第二个)。
const BODY = [
  { kind: 'tool', toolUseId: 'u-1', tool: 'ToolSearch', label: 'ToolSearch', argSummary: '一个操作', done: true },
  { kind: 'thinking', text: '', seconds: 7 },
  { kind: 'todos', todos: [
    { content: '重跑 verify-ui.sh macos 验证 6 处 menu-click-id', status: 'pending', activeForm: '重跑 verify-ui.sh' },
    { content: '修 ax-frames 遍历不到 D1 列表行', status: 'pending', activeForm: '修 ax-frames' }
  ] },
  { kind: 'thinking', text: '', seconds: 42 },
  {
    kind: 'assistant',
    text:
      '**#18 做完了。结论、改动、以及 7 条红的处置:**\n\n' +
      '**id 的答案(已回填 UIAUTO-6 和 §8)**\n\n' +
      'NSMenuItem 透,8/8 全在 AX 树上。`verify-macos-ui.sh` 的 6 处 `menu-click <标题>` 已改成 ' +
      '`menu-click-id`×4、`menu.autoReveal`×2),`bash -n` 通过,没有残留的按标题调用。这一段要够长,' +
      '长到它自己折成好几行,拖选才有地方下手;再补一句把卡片撑得更高一些,免得落点网格扫不开。\n\n' +
      'SwiftUI 那两处**这一轮没测到** —— 不是不透。`ax-frames` 连列表行都遍历不到(只回 11~20 个元素,' +
      '`panel.row.*` 那一层根本没机会出现)。所以 SwiftUI 的调用点**一点没动**,「没看到 ≠ 不透」。' +
      '同样再补一句话,让这一段也折成多行,这样第二个块的下面还留得出第三、第四行可以起手。'
  }
]

const log = []
let n = 1
log.push({ id: n++, kind: 'user', text: '继续 #18 吧' })
// 先垫一批杂行,让会话真的滚起来(turnhud 这类 sticky/absolute 的浮层才会进场),
// 靶子因此落在视口下半,上方留出一整屏可以扫。
for (let i = 0; i < 10; i++) {
  log.push({ id: n++, kind: 'tool', toolUseId: `pad-${i}`, tool: 'Bash', label: `垫行${i}`, argSummary: `第 ${i} 次垫行`, done: true })
  log.push({ id: n++, kind: 'assistant', text: `垫行正文 ${i}:随便写点东西占住高度,让上面这一截够长,扫描才扫得到各种落点。` })
}
for (const b of BODY) log.push({ id: n++, ...b })
// 靶子**后面**也要有行:往下扫的那半边才有「该跨几行」可言。
// 刻意全用工具/思考行 —— plan() 里靶子是「最后一条 assistant」,这些不会把它顶掉。
for (let i = 0; i < 8; i++) {
  log.push({ id: n++, kind: 'tool', toolUseId: `tail-${i}`, tool: 'Bash', label: `收尾${i}`, argSummary: `第 ${i} 次收尾`, done: true })
  log.push({ id: n++, kind: 'thinking', text: '', seconds: 3 + i })
}

const TABS = [
  { id: 'small', title: '小会话', model: '', effort: 'medium', mode: 'manual', projectId: 'general', sessionId: null, log }
]

const { app, page } = await launchApp({
  seed: { ...defaultSeed(), 'selena-state.json': { version: 1, tabs: TABS, activeTabId: 'small' } }
})

const rowCount = () =>
  api(page, () => document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row').length)

/** 靶子 = 最后一条 assistant 正文行;给出它第二个块里的起手点,以及一整片候选终点。 */
const plan = () =>
  api(page, () => {
    const rows = [...document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')]
    const target = rows.findLast?.((el) => el.querySelector('.msg--assistant')) ?? null
    if (!target) return { why: '没找到 assistant 行' }
    const msg = target.querySelector('.msg--assistant')
    // ⚠️ 必须滤掉 absolute 的子节点 —— `.msg` 的**最后一个**子元素是右上角那颗复制钮,
    //    不滤的话「最后一个块」取到的是它,起手点落在 (右沿-ish, 卡片顶) 上,整轮 anchor 全废
    //    (踩过一次:176 个落点里 99 个"炸",其实是起手就按在按钮上)。
    const blocks = [...msg.children].filter(
      (el) => el.getBoundingClientRect().height > 4 && getComputedStyle(el).position !== 'absolute'
    )
    if (blocks.length < 2) return { why: `正文只有 ${blocks.length} 个块` }
    const mr = msg.getBoundingClientRect()
    const rr = target.getBoundingClientRect()
    const b0 = blocks[0].getBoundingClientRect() // 第一行(标题)
    const b1 = blocks[1].getBoundingClientRect() // 第二行(起手的那个块)
    const named = (el) =>
      el ? el.nodeName + (typeof el.className === 'string' && el.className ? '.' + el.className.split(' ')[0] : '') : 'null'

    // 起手点:**最后一个块**的左起 30px —— 起手越靠下,往上能跨过的块越多,
    // 和用户「从卡片中段往上划」的手势一致。
    const bl = blocks[blocks.length - 1].getBoundingClientRect()
    const downX = Math.round(bl.left + 30)
    const downY = Math.round(bl.top + Math.min(10, bl.height / 2))

    // 候选终点 —— **整列扫描**:x 三档,y 从起手点一路往上每 12px 一个,直到会话区顶边。
    // 不再按"我猜是哪个元素"挑点(前一版那么挑,24 个点全绿、什么都没证)。
    const body = document.querySelector('.chat__body').getBoundingClientRect()
    const xs = [
      { tag: '左30', x: Math.round(mr.left + 30) },
      { tag: '中间', x: Math.round(mr.left + mr.width * 0.47) },
      { tag: '右内', x: Math.round(mr.right - 20) },
      // 最右一档贴着会话区右沿 —— 右下角那颗「回到最新」(.jumplatest)就浮在这条线上
      { tag: '极右', x: Math.round(body.right - 24) }
    ]
    // 预期跨行数:终点 y 落在哪一行里(落在缝里就取上下两行中较近的那条),
    // 从它数到起手那一行,闭区间。往上拖本来就会跨行 —— 判据是「跨的行数对不对」,
    // 不是「跨没跨」。
    const geoRows = rows.map((el) => el.getBoundingClientRect())
    const downIdx = rows.indexOf(target)
    const nearestIdx = (y) => {
      let best = 0
      let bestD = Infinity
      for (let i = 0; i < geoRows.length; i++) {
        const g = geoRows[i]
        const d = y < g.top ? g.top - y : y > g.bottom ? y - g.bottom : 0
        if (d < bestD) { bestD = d; best = i }
        if (d === 0) break
      }
      return best
    }
    // 上下**两个方向**都扫:往上是用户报的那一路(撞 .turnhud),往下同样会撞上浮层
    // (卡片右上角的复制钮、右下角的「回到最新」)—— 一支探针盖住一整族缺陷。
    const pts = []
    for (let y = body.top + 2; y < body.bottom - 2; y += 12)
      for (const a of xs)
        pts.push({
          tag: `y=${y} ${a.tag}`,
          x: a.x,
          y,
          hit: named(document.elementFromPoint(a.x, y)),
          expectRows: Math.abs(downIdx - nearestIdx(y)) + 1
        })
    // 再**定点**补一组:每个浮层各瞄它自己的中心一枪。
    // 12px 的网格会漏 —— 复制钮只有 24×18px、「回到最新」也就那么一颗,网格能不能落在上面
    // 全看起手点凑巧在哪儿(实测:同一支探针换了个起手块,`.msg__copy` 就再没被扫到过)。
    // 浮层是**有限几个、位置可枚举**的,与其靠网格碰,不如一个个点名。
    // ⚠️ `.msg__copy` 平时 opacity:0(hover 才显形),但没有 pointer-events:none —— 几何量得到,
    //    也命中得了;拖的时候手正压在卡片上,它本来就是显形的。
    for (const el of document.querySelectorAll('.turnhud, .msg__copy, .codeblock__copy, .jumplatest')) {
      const b = el.getBoundingClientRect()
      if (b.width < 2 || b.height < 2) continue
      const x = Math.round(b.left + b.width / 2)
      const y = Math.round(b.top + b.height / 2)
      if (y < body.top || y > body.bottom) continue
      pts.push({
        tag: `定点:${named(el)}`,
        x,
        y,
        hit: named(document.elementFromPoint(x, y)),
        // 这一族现在各自是什么 user-select —— A/B 的「关掉」那一侧是注入 text !important,
        // 不等于基线;基线是什么得单独报出来,否则会把「我这条没生效」读成「我这条生效了」。
        sel: getComputedStyle(el).userSelect,
        // 靶子卡片的上沿:选区顶过了这条线,就是吃到上面的卡片了
        msgTop: Math.round(mr.top),
        // 这颗浮层是不是**靶子自己**的 —— 只有自己这颗,「选区不许顶出卡片」才说得通
        own: msg.contains(el),
        expectRows: Math.abs(downIdx - nearestIdx(y)) + 1
      })
    }

    return {
      rowId: target.getAttribute('data-row'),
      totalRows: rows.length,
      downX,
      downY,
      geo: `row ${Math.round(rr.left)}..${Math.round(rr.right)} × ${Math.round(rr.top)}..${Math.round(rr.bottom)} | ` +
        `msg ${Math.round(mr.left)}..${Math.round(mr.right)} × ${Math.round(mr.top)}..${Math.round(mr.bottom)} | ` +
        `块0 ${Math.round(b0.top)}..${Math.round(b0.bottom)} 块1 ${Math.round(b1.top)}..${Math.round(b1.bottom)}`,
      pts
    }
  })

const selInfo = (rowId) =>
  api(page, (rowId) => {
    // ⚠️ 靶子卡片的上沿必须**松手这一刻现量**,不能用 plan() 那一刻的值:拖到容器上下缘
    //    浏览器会自动滚动,两遍扫描之间会话早就被带跑了。踩过:同一个落点两轮给出
    //    154 字/顶出 0px 和 486 字/顶出 139px,差的根本不是 user-select,是**扫描顺序**。
    const tgt = document.querySelector(`.chat__row[data-row="${rowId}"] .msg--assistant`)
    const msgTopNow = tgt ? Math.round(tgt.getBoundingClientRect().top) : null
    const s = document.getSelection()
    if (!s || s.rangeCount === 0) return { len: 0, h: 0, rows: 0, msgTopNow, anchor: '-', focus: '-' }
    const r = s.getRangeAt(0)
    const rect = r.getBoundingClientRect()
    const where = (node, off) => {
      if (!node) return 'null'
      const el = node instanceof Element ? node : node.parentElement
      const row = el?.closest?.('.chat__row')?.getAttribute('data-row')
      const tag = node.nodeType === 3 ? `#text(${JSON.stringify((node.textContent ?? '').slice(0, 14))})` : node.nodeName
      const cls = typeof el?.className === 'string' && el.className ? '.' + el.className.split(' ')[0] : ''
      return `${tag}@${off} ${row ? 'row=' + row : '不在 row 里(' + (el?.nodeName ?? '?') + cls + ')'}`
    }
    const rows = [...document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')]
      .filter((el) => r.intersectsNode(el)).length
    // ★ 主判据:**选区的端点有没有掉进浮层里**。
    //   「跨了几行」这个口径被证明不可用 —— 终点贴近容器上下缘时浏览器会自动滚动,
    //   量几何的那一刻和松手那一刻不是同一屏,预期行数当场失真(踩过:176 个落点报 95 个"炸",
    //   其实绝大多数是滚动造成的错位)。而"端点落在 .turnhud / 复制钮 / 回到最新 里"
    //   是这次缺陷的**定义本身**,滚不滚动都成立。
    const OVERLAYS = '.turnhud, .msg__copy, .codeblock__copy, .jumplatest'
    const inOverlay = (node) => {
      const el = node instanceof Element ? node : node?.parentElement
      const hit = el?.closest?.(OVERLAYS)
      return hit ? hit.nodeName + '.' + String(hit.className).split(' ')[0] : null
    }
    const bad = inOverlay(s.focusNode) ?? inOverlay(s.anchorNode)
    // ⚠️ 第二口径:`intersectsNode` 单独用过一轮,给了一片假绿(选区明明 346 字 / 303px 高、
    //    远超靶子卡片的 159px,它仍然只报「跨 1 条」)。这里直接数**选区文本里出现了几个
    //    上游行的独有标记** —— 这是用户肉眼看到的那个口径,不会被 Range API 的边界语义绕过去。
    const text = s.toString()
    const marks = (window.__PROBE_MARKS ?? []).filter((m) => text.includes(m))
    return {
      len: text.length,
      h: Math.round(rect.height),
      top: Math.round(rect.top),
      rows,
      bad,
      marks: marks.length,
      markList: marks,
      msgTopNow,
      anchor: where(s.anchorNode, s.anchorOffset),
      focus: where(s.focusNode, s.focusOffset)
    }
  }, rowId)

await until(async () => (await rowCount()) > 4, { timeout: 30_000, label: '会话挂出来' })
await sleep(800)

// 上游每条行的独有标记 —— selInfo 的第二口径靠它数「选区吃到了前面几条」
await api(page, () => {
  window.__PROBE_MARKS = ['ToolSearch', '思考了 7 秒', '重跑 verify-ui.sh', '修 ax-frames', '思考了 42 秒', '继续 #18 吧']
})

// 靶子得先滚进视口中段 —— 会话默认贴底,靶子后面还垫了 16 行,不滚它会跑到视口上方外头。
await api(page, () => {
  const rows = [...document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')]
  const target = rows.findLast((el) => el.querySelector('.msg--assistant'))
  target?.scrollIntoView({ block: 'center' })
})
await sleep(500)

const p = await plan()
if (p?.why) { console.log(`  \x1b[33m挑不出靶子:${p.why}\x1b[0m`); ok(false, '前置:找得到靶子') }
console.log(`  \x1b[2m挂载 ${p.totalRows} 行,靶子 row=${p.rowId}\n  ${p.geo}\n  起手 (${p.downX},${p.downY})\x1b[0m`)

const dragTo = async (x, y) => {
  await api(page, () => document.getSelection()?.removeAllRanges())
  // ⚠️ 每一枪之前把会话滚回 plan() 那一刻的位置。上一枪要是蹭到容器边缘触发了自动滚动,
  //    不复位的话这一枪的 (x,y) 对着的就是另一张卡片了 —— 两遍扫描之间这种漂移会把
  //    A/B 读成「翻了属性所以变了」,其实变的是滚动位置(踩过,见 selInfo 里那段 ⚠️)。
  await api(page, (rowId) => {
    const el = document.querySelector(`.chat__row[data-row="${rowId}"]`)
    el?.scrollIntoView({ block: 'center' })
  }, p.rowId)
  await sleep(60)
  // 复位到底成没成,得**量**,不能假定。(实测:两大遍扫描里同一枪,一遍松手时靶子上沿是 338
  //  —— 和 plan 对得上 —— 另一遍是 394,差 56px,于是「同一个坐标」对着的是另一张卡片。)
  const topAtDown = await api(page, (rowId) => {
    const el = document.querySelector(`.chat__row[data-row="${rowId}"] .msg--assistant`)
    return el ? Math.round(el.getBoundingClientRect().top) : null
  }, p.rowId)
  await page.mouse.move(p.downX, p.downY)
  await page.mouse.down()
  await sleep(20)
  await page.mouse.move(x, y, { steps: 8 })
  await sleep(120)
  await page.mouse.up()
  await sleep(120)
  return { topAtDown, ...(await selInfo(p.rowId)) }
}

/**
 * A/B 开关:同一份构建、同一次启动,只翻 `user-select` 这一条属性。
 * `on=false` 时注入一条 !important 把三处浮层的 user-select 顶回 text —— 等于回到修复前。
 * (**不用 git stash 做对照**:这个工作区同时有别的会话在写,stash 会把人家的改动一起卷走。)
 */
const setFix = (on) =>
  api(
    page,
    (on) => {
      let st = document.getElementById('__probe_ab')
      if (!st) {
        st = document.createElement('style')
        st.id = '__probe_ab'
        document.head.appendChild(st)
      }
      // `.turnhud` 的「修复前」是 text(它的字进了选区 ⇒ 现在是 none);复制钮**没改过**,
      // 这里把它注回 `auto`(button 的基线值)只是为了确认「翻这个属性对它到底有没有影响」——
      // 实测没有,两侧四发全是 154 字/顶出 0px。
      st.textContent = on
        ? ''
        : '.turnhud, .turnhud * { user-select: text !important; -webkit-user-select: text !important }' +
          '.msg__copy, .msg__copy *, .codeblock__copy, .codeblock__copy *' +
          '{ user-select: auto !important; -webkit-user-select: auto !important }'
    },
    on
  )

// ── 扫描:每个落点量一次,先全部跑完再判,这样一次就能看清「哪几类落点会炸」
const sweep = async () => {
  const out = []
  for (const pt of p.pts) {
    const s = await dragTo(pt.x, pt.y)
    out.push({ ...pt, ...s })
  }
  return out
}

await setFix(false)
const before = await sweep()
await setFix(true)
const results = await sweep()

const bads = (rs) => rs.filter((r) => r.bad)
// 选区顶端越过靶子卡片上沿多少 —— 这才是用户肉眼看到的「吃掉了上面的卡片」。
// msgTopNow 是**松手那一刻**现量的靶子上沿,所以这个差值不受两遍扫描之间的滚动漂移影响
// (而 msgTopNow 本身要打出来:它和 plan() 那一刻对不上,就说明这一枪根本没对准同一张卡片)。
const over = (z) => (z?.msgTopNow == null ? 0 : Math.max(0, z.msgTopNow - z.top))
// 「跨了几行」只作为旁证打印,不进断言(理由见 selInfo 里那段 ★)
const spread = (rs) => Math.max(0, ...rs.map((r) => r.rows))
console.log(
  `\n  \x1b[1mA/B(同一次启动,只翻 user-select 这一条)\x1b[0m\n` +
    `    关掉修复:${bads(before).length}/${before.length} 个落点让选区端点掉进浮层(最宽的一次跨 ${spread(before)} 条消息)\n` +
    `    打开修复:${bads(results).length}/${results.length} 个(最宽 ${spread(results)} 条)`
)
// 定点那几枪单独打印:要让人一眼看出它是「瞄准了也没炸」还是「压根没瞄到」。
// (`.msg__copy` 当年被当成同一族缺陷记过账,靠的就是这里 —— 见文件头那段。)
// ── 定点那几枪**重测**:逐枪交替 A/B,不走两大遍扫描。
// 两大遍扫描有顺序效应 —— 上一枪蹭到容器上缘触发的自动滚动会带进下一枪,复位也不总拉得回来。
// 实测过:同一个坐标、同一个属性值,放在第一遍得 154 字 / 顶出 0px,放在第二遍得 384 字 /
// 顶出 242px,差别全在「松手时靶子上沿 338 还是 394」。定点这几个数要当证据用,
// 顺序这个变量必须消掉:同一枪 off→on→off→on 连打四发,再要求两发 off 自己对得上。
const dpts = before.filter((x) => x.tag.startsWith('定点:'))
const pinned = new Map()
for (const r of dpts) {
  const off = []
  const on = []
  for (let i = 0; i < 2; i++) {
    await setFix(false)
    off.push(await dragTo(r.x, r.y))
    await setFix(true)
    on.push(await dragTo(r.x, r.y))
  }
  pinned.set(r.tag, { off, on })
}
await setFix(true)

for (const r of dpts) {
  const a = results.find((x) => x.tag === r.tag)
    const pin = pinned.get(r.tag)
  // 一发的读数:几何对不上 plan 就标出来 —— 那一发对着的不是同一张卡片,不能当证据
  const shot = (z) =>
    (z?.bad ? `\x1b[31m掉进 ${z.bad}\x1b[0m ` : '') +
    `${z?.len ?? '-'} 字/顶出 ${z ? over(z) : '-'}px` +
    (z?.topAtDown === r.msgTop && z?.msgTopNow === r.msgTop ? '' : `\x1b[33m(几何漂了:按下 ${z?.topAtDown}、松手 ${z?.msgTopNow},plan ${r.msgTop})\x1b[0m`)
  console.log(
    `      \x1b[2m定点\x1b[0m ${r.tag.slice(3)} @(${r.x},${r.y}) 命中 ${r.hit} | 仓库现状 user-select=${r.sel}\n` +
      `        逐枪交替 修复前:${pin.off.map(shot).join(' | ')}\n` +
      `                 仓库现状:${pin.on.map(shot).join(' | ')}\n` +
      `        (大扫描里的同一枪,仅供对照:修复前 ${shot(r)} / 现状 ${shot(a)};focus ${a?.focus})`
  )
}
const byOverlay = new Map()
for (const r of bads(before)) byOverlay.set(r.bad, [...(byOverlay.get(r.bad) ?? []), r])
for (const [k, rs] of byOverlay) {
  const w = rs.reduce((a, b) => (b.rows > a.rows ? b : a))
  console.log(
    `      \x1b[31m修复前\x1b[0m 端点掉进 ${k} —— ${rs.length} 个落点;最坏 (${w.x},${w.y}) 命中 ${w.hit},` +
      `选区跨 ${w.rows} 条 / ${w.len} 字 / 高 ${w.h}px\n        focus: ${w.focus}`
  )
}
await check('U-1', '★ 修复前这支探针抓得到缺陷(否则下面那条绿灯不算数)', async () => {
  ok(
    bads(before).length > 0,
    `关掉修复之后一个炸点都没抓到 —— 探针本身没有分辨力,别拿它的绿当证据` +
      `(扫了 ${before.length} 个落点,最宽的选区跨 ${spread(before)} 条消息)`
  )
})

const blown = bads(results)
await check('U-2', `★ 打开修复后,${results.length} 个落点里没有一个让选区端点掉进浮层`, async () => {
  ok(
    blown.length === 0,
    `${blown.length}/${results.length} 个落点仍然掉进浮层:\n    ` +
      blown
        .slice(0, 10)
        .map((r) => `(${r.x},${r.y}) 命中 ${r.hit} → 端点在 ${r.bad},选区跨 ${r.rows} 条 / ${r.len} 字\n       focus: ${r.focus}`)
        .join('\n    ')
  )
})

// ── U-3:复制钮是另一个病,另一副药(none ⇄ text),所以要自己的判据。
//    「端点掉进浮层」抓不到它 —— 它的 focus 根本不在按钮里,而是被甩到上游某一行去了。
//    这里量的是用户肉眼看到的那件事:**选区的顶端有没有越过靶子卡片的上沿**。
//    起手点就在靶子卡片里、终点是靶子**自己**那颗复制钮 —— 这一枪不该碰到上面任何卡片。
const ownCopyPts = dpts.filter((r) => r.own && r.tag.includes('msg__copy'))
await check('U-3', '★ 拖到靶子卡片自己的复制钮上,选区不许顶出卡片上沿', async () => {
  ok(ownCopyPts.length > 0, '没扫到靶子自己的复制钮 —— 这条断言等于没跑(定点那一组没把它收进来)')
  for (const r of ownCopyPts) {
    const { off, on } = pinned.get(r.tag)
    // 先验几何:四发里但凡有一发对着的不是同一张卡片,这一枪的读数就不能用
    const steady = [...off, ...on].every((z) => z.topAtDown === r.msgTop && z.msgTopNow === r.msgTop)
    ok(steady, `(${r.x},${r.y}) 四发里有几何漂移,读数作废:` +
      [...off, ...on].map((z) => `按下 ${z.topAtDown}/松手 ${z.msgTopNow}`).join('、') + `,plan ${r.msgTop}`)
    // 再验重复性:同一侧两发必须一致,否则这不是一个可判的量
    const same = (a, b) => over(a) === over(b)
    ok(same(off[0], off[1]) && same(on[0], on[1]),
      `(${r.x},${r.y}) 同一侧两发对不上(修复前 ${off.map(over).join('/')}px、现状 ${on.map(over).join('/')}px)` +
        ` —— 不稳定的量不能当判据`)
    ok(over(on[0]) === 0,
      `(${r.x},${r.y}) 仓库现状下选区顶出靶子卡片 ${over(on[0])}px(${on[0].len} 字)\n       focus: ${on[0].focus}`)
  }
})

await app.close()
report()
