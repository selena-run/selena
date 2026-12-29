// swoop 重写之后的验收 —— 「在这条对话里找一句话」。
//
// 为什么必须真跑:这块面板的**唯一卖点**是"选哪条,原文就滚到哪条",而那句话只有一个
// 判据 —— 命中此刻画在屏幕的哪一行。老版栽的正是这一条:它用 `recenterPoint` 居中,而
// 面板占着下面 46vh,"滚动容器的正中"就在面板底下 —— 选中了,人什么也没看见。
// 单测证明不了这件事(jsdom 没有布局),它只能由真浏览器量。
//
// 这支探针钉的几条(S9 是 2026-12-04 加的「按屏幕上的字搜」),逐条对应 swoop.ts 文件头里"老版为什么不能用":
//   S2 ← ②  空查询串列全部、停在光标那行,而且正文一动不动(老版 follow 立刻把正文滚走)
//   S3 ← ④  工具输出自成一源、默认折着(老版把 bash 输出和对话正文混成一片)
//   S4 ← ③  **预览让位**:命中落在面板上方那块的正中,不在面板底下 —— 最致命的那条
//   S5 ← ⑤  Esc 回到出发的地方
//   S6 ← ①  打字路径上不碰 DOM(老版每键全量扫 `[data-row]` + 每格一遍 TreeWalker)
//
// ⚠️ 开面板走键盘 ⌃S,不走 channel:swoop 没有自己的全局快捷键,它的入口就是这块区域上
//    的 ⌃S / `/`,而"这块区域拿着焦点"正是它成立的前提 —— 绕过去测就等于没测入口。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/swoop-probe.mjs

import { api, check, eq, group, launchApp, ok, report, settleAnimations, sleep } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('swoop · 在这条对话里找')

const P = projects()

// ── 一条"够长"的假对话 ───────────────────────────────────────────────────────
// 长到目标命中一开始在屏幕外(不然"预览把它滚过来了"这句话没有内容可验)。
//
// ⚠️ 「北极星」放在**正中间**,前后各 12 轮铺垫。放在头几轮会让 S5 假绿:那时它离顶太近,
//    「滚到可视区中线」算出来的落点是负数、被浏览器钳回 0 —— 于是"预览前后 scrollTop 都是
//    0",看起来像"预览没生效",实际是没地方可滚。中间才有两个方向的余量。
const items = []
let id = 1
const filler = (t) => {
  items.push({ id: id++, kind: 'user', text: `问题 ${t}` })
  items.push({
    id: id++,
    kind: 'assistant',
    // ⚠️ 「回答的第一行正文」这一段**刻意不含空格和数字**:S6 要逐字打进去。
    //    当初这里记的是"Playwright 打完中文再发 ASCII keydown 不产生 beforeinput,值停在
    //    「回答」不动 —— 探针环境的怪癖"。**那不是怪癖,是产品 bug**:预览把浏览器选区搬进了
    //    对话记录,输入框的插入点没了(2026-11-11 用户报「打一个字母就动不了」,S8 钉着)。
    //    中文那一串保留,只是为了 S6 量的仍是原来那一档。
    // ⚠️ 用空行分段:她的回话按渲染后的字搜(2026-12-04 起),单个 `\n` 是段内软换行、屏幕上是
    //    空格,六行会并成一段一条候选 —— S6 要的是 144 条全中的那一档。
    text: Array.from({ length: 6 }, (_, i) => `回答的第一行正文 ${t}-${i}`).join('\n\n')
  })
}
// S9 用(放在最前面:放在「北极星」附近或末尾会改变 S4 的几何,碰出一个和本用例无关的
// 老 bug —— 预览落点贴在可视区顶边而不是居中,HEAD 上一样,单独记账):一个词被 markdown 标记拆成几段(屏幕上连着),以及只在源码里、屏幕上看不见的字。
items.push({ id: id++, kind: 'user', text: '纪要放哪了' })
items.push({
  id: id++,
  kind: 'assistant',
  text:
    '放在[**周会**纪要](http://wiki.example/zhoubaoyuanwen)里,跑 `npm run 归档` 能导出。\n\n' +
    '```mermaid\ngraph TD\n  图里的源码字 --> B\n```'
})
for (let t = 0; t < 12; t++) filler(t)
items.push({ id: id++, kind: 'user', text: '关键的那个问题' })
items.push({
  id: id++,
  kind: 'assistant',
  // 三行,中间那行带 markdown 强调 —— 落点要在渲染后的字里找才对得上(渲染吃掉了那两个星号)。
  text: '铺垫的一行\n\n**北极星**就在这一行上\n\n收尾的一行'
})
items.push({
  id: id++,
  kind: 'tool',
  toolUseId: 'tu-1',
  label: '运行命令',
  tool: 'Bash',
  done: true,
  detail: 'echo 北极星',
  output: Array.from({ length: 8 }, (_, i) => `北极星 输出第 ${i} 行`).join('\n')
})
for (let t = 12; t < 24; t++) filler(t)

// 这支写死了 mac 键位(⌃S 开 swoop)。非 darwin 上把 defaultKeybindings('darwin') 灌进种子 —— 见 harness 的 macKeys。
// ⚠️ 整套 emacs 键位在 darwin 之外是**空串 = 根本没绑**,所以不灌的话 ⌃S 连对照组 S1 都开不出来(实测 0/7)。
const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': {
      version: 1,
      tabs: [
        {
          id: 't1',
          title: '对话 1',
          model: '',
          effort: 'medium',
          mode: 'manual',
          projectId: 'pA',
          sessionId: null,
          log: items
        }
      ],
      activeTabId: 't1',
    }
  }
})
const page = M.page
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await page.waitForSelector('.chat__log[data-focus-region="chat"] .chat__row', { timeout: 10_000 })
await sleep(600)

const chat = () => page.locator('.chat__log[data-focus-region="chat"]')

/** 关干净。Esc 在 helm 里是两档的(动作态先退回候选),所以按到它真没了为止。 */
async function closeSwoop() {
  for (let i = 0; i < 4 && (await page.locator('.helm').count()); i++) {
    await page.keyboard.press('Escape')
    await sleep(150)
  }
  eq(await page.locator('.helm').count(), 0, '前置:上一条用例的面板已经关干净')
}

/**
 * ⌃S 开出 swoop。焦点必须先在对话记录上 —— 那是这记键成立的前提。
 *
 * ⚠️ **不用 click 抢焦点**:Playwright 点之前会把目标滚进视野,而目标是整块 `.chat__log`
 * —— 它把滚动条拉到顶,于是"预览前后滚动位置"那几条量的就不是同一件事了。
 * `focus({preventScroll:true})` 只做该做的那件事。
 */
async function focusChat() {
  await api(page, () =>
    document.querySelector('.chat__log[data-focus-region="chat"]').focus({ preventScroll: true })
  )
}

async function openSwoop() {
  await closeSwoop()
  await focusChat()
  await page.keyboard.press('Control+s')
  await page.waitForSelector('.helm__input', { timeout: 8000 })
  await settleAnimations(page, '.helm')
}

/** 那块真正会滚的祖先(`.chat__log` 自己不滚,滚的是外面的 `.pane__body`)。 */
const SCROLLER = `(() => {
  const scope = document.querySelector('.chat__log[data-focus-region="chat"]')
  for (let el = scope; el; el = el.parentElement) {
    const oy = getComputedStyle(el).overflowY
    if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') && el.scrollHeight > el.clientHeight) return el
  }
  return null
})()`

const scrollTop = () => api(page, `Math.round(${SCROLLER}?.scrollTop ?? -1)`)

/**
 * 回到贴底(对话本来就是从下往上读的,那才是"出发的地方"的常态)。
 *
 * ⚠️ 量滚动位置的用例**必须**先调它。上一条用例可能停在任何地方 —— 2026-08-17 S5 就这么
 * 假红过一次:进来时正好已经停在落点上,于是"回车之后没弹回出发点"这句话变成了同一个数
 * 和自己比,断言等于没写。
 */
async function scrollToBottom() {
  await api(page, `(() => { const s = ${SCROLLER}; if (s) s.scrollTop = s.scrollHeight })()`)
  await sleep(200)
}

// ─────────────────────────────────────────────────────────────────────────────
// S1 对照组 —— ⌃S 开出来的是 swoop
// ─────────────────────────────────────────────────────────────────────────────
await check('S1', '对照组:⌃S 在对话记录里开出 swoop', async () => {
  await openSwoop()
  eq(await page.locator('.helm__prompt').textContent(), 'swoop', '输入行最左那个名字')
})

// ─────────────────────────────────────────────────────────────────────────────
// S2 ★ 空查询串列全部,而且正文不动(老版第 ② 条)
// ─────────────────────────────────────────────────────────────────────────────
//
// helm-swoop 空着就列每一行、停在光标所在那行。老版也列,但一开就把正文滚走了 —— 所以
// 判据是两个一起:列得出来,**并且**滚动位置没动。画出来的行数要远小于总条数(只画看得见的)。
await check('S2', '★ 空查询串列全部,而且原文一动不动', async () => {
  await closeSwoop()
  await scrollToBottom()
  const before = await scrollTop()
  await openSwoop()
  await page.keyboard.press('Control+k')
  await sleep(400)
  eq(await page.locator('.helm__input').inputValue(), '', '前置:空查询串')
  const foot = await page.locator('.helm__src .n').first().textContent()
  // 24 轮 × (1 问 + 6 段) + 纪要 1+1 + 关键 1+3
  eq(foot.trim(), '174', '「对话」那一档的条数')
  ok((await page.locator('.helm__row').count()) > 5, '画得出来')
  eq(await scrollTop(), before, '开面板前后的滚动位置')
  await page.keyboard.press('Escape')
  await sleep(300)
  eq(await scrollTop(), before, 'Esc 之后的滚动位置')
})

// ─────────────────────────────────────────────────────────────────────────────
// S3 ★ 工具输出自成一源且默认折着(老版第 ④ 条)
// ─────────────────────────────────────────────────────────────────────────────
//
// helm 的 source 分组在这儿不是装饰:几百行 bash 输出会把对话正文整个淹掉。分了源之后
// 它既不淹没正文、也没有被丢掉 —— ⌃⌥E 一按就在。
await check('S3', '★ 对话一档(按原文顺序)、工具输出一档,工具那档折着', async () => {
  await openSwoop()
  await page.locator('.helm__input').type('北极星')
  await sleep(400)

  const heads = await api(page, () =>
    [...document.querySelectorAll('.helm__src .nm')].map((e) => e.textContent)
  )
  ok(heads.includes('对话'), `源抬头里该有「对话」(实际 ${JSON.stringify(heads)})`)
  ok(heads.includes('工具输出'), `源抬头里该有「工具输出」(实际 ${JSON.stringify(heads)})`)

  // 折着的那一源贡献 0 条 —— 折叠不是"画小一点",是"此刻不在这条线上"(不然 ⌃N 会走进
  // 一片看不见的候选里)。所以此刻列出来的只有她那一行。
  eq(await page.locator('.helm__folded').count(), 1, '折着的源数')
  eq(await page.locator('.helm__row').count(), 1, '折着时列出来的候选数')

  await page.keyboard.press('Control+Alt+e')
  await sleep(300)
  ok((await page.locator('.helm__row').count()) > 5, '⌃⌥E 展开之后工具那 9 行也在了')
})

// ─────────────────────────────────────────────────────────────────────────────
// S4 ★★ 预览让位 —— 老版第 ③ 条,最致命的那一条
// ─────────────────────────────────────────────────────────────────────────────
//
// 判据分两层,缺一不可:
//   ① **命中不在面板底下**(硬判据)。老版恰恰栽在这儿:它居中到滚动容器的正中,而那个
//      点被面板盖着,表现是「选中了,原文没动」。
//   ② 命中落在"面板上方那块"的**中线附近**(±60px)。只验 ① 的话,把命中顶到屏幕最上沿
//      一行也能过 —— 那同样不好用(上下文全在下面看不见)。
await check('S4', '★★ 选中一条,命中滚到面板上方那块的正中(不在面板底下)', async () => {
  await openSwoop()
  await page.locator('.helm__input').type('北极星')
  await sleep(500)

  const g = await api(page, () => {
    // 量的是预览高亮那一段(2026-11-11 起在 CSS.highlights 的 selena-swoop 层,不再是选区)。
    const hl = CSS.highlights.get('selena-swoop')
    const range = hl ? [...hl][0] : null
    const r = range ? range.getBoundingClientRect() : null
    const scope = document.querySelector('.chat__log[data-focus-region="chat"]')
    let sc = scope
    for (let el = scope; el; el = el.parentElement) {
      const oy = getComputedStyle(el).overflowY
      if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') && el.scrollHeight > el.clientHeight) {
        sc = el
        break
      }
    }
    const view = sc.getBoundingClientRect()
    const panel = document.querySelector('.helm__box').getBoundingClientRect()
    return r ? { hit: r.top + r.height / 2, viewTop: view.top, panelTop: panel.top } : null
  })
  ok(g !== null, '前置:预览把高亮画出来了(那一段量得到)')

  // ① 硬判据。
  ok(
    g.hit < g.panelTop,
    `命中(y=${Math.round(g.hit)})必须在面板顶边(y=${Math.round(g.panelTop)})之上`
  )
  ok(g.hit > g.viewTop, `命中(y=${Math.round(g.hit)})也得在可视区顶边(y=${Math.round(g.viewTop)})之下`)

  // ② 落在那块的中线附近。
  const mid = (g.viewTop + g.panelTop) / 2
  ok(
    Math.abs(g.hit - mid) < 60,
    `命中该落在面板上方那块的中线(y=${Math.round(mid)})附近,实际 y=${Math.round(g.hit)}`
  )
})

// ─────────────────────────────────────────────────────────────────────────────
// S5 ★ 出发的地方:Esc 回去,回车留下
// ─────────────────────────────────────────────────────────────────────────────
//
// 一次"看看而已"的搜索不该把人带走(老版第 ⑤ 条硬还原 scrollTop,她流式输出时那个数值
// 已经不指向同一处 —— 新版还的是地址,没有地址才退回记的那个数)。
// 反过来,**回车是落定**:那时就该留在新地方,回不去才是错的。
await check('S5', '★ Esc 回到出发的地方;回车则留在命中处', async () => {
  await closeSwoop()
  await scrollToBottom()
  await openSwoop()
  const before = await scrollTop()
  await page.locator('.helm__input').type('北极星')
  await sleep(500)
  const moved = await scrollTop()
  ok(Math.abs(moved - before) > 40, `前置:预览确实把原文滚走了(${before} → ${moved})`)

  await page.keyboard.press('Escape')
  await page.waitForSelector('.helm', { state: 'detached', timeout: 4000 })
  await sleep(400)
  eq(await scrollTop(), before, 'Esc 之后的滚动位置')

  await scrollToBottom()
  await openSwoop()
  await page.locator('.helm__input').type('北极星')
  await sleep(500)
  await page.keyboard.press('Enter')
  await page.waitForSelector('.helm', { state: 'detached', timeout: 4000 })
  await sleep(400)
  const landed = await scrollTop()
  ok(Math.abs(landed - before) > 40, `回车是落定,不该弹回出发点(出发 ${before},落定 ${landed})`)
})

// ─────────────────────────────────────────────────────────────────────────────
// S6 ★ 打字路径上不碰 DOM(老版第 ① 条)
// ─────────────────────────────────────────────────────────────────────────────
//
// 老版每敲一个键 `querySelectorAll('[data-row]')` + 每格一遍 TreeWalker,几千行的对话每键
// 几十毫秒,而中文输入法**每个组合字符**都触发一次。新版候选来自数据模型,打字路径上
// 一个 DOM 都不碰。
//
// ⚠️ 阈值放宽到 40ms:这条不是在测"快不快",是在拦住"又把全量扫 DOM 塞回渲染路径"那种
//    量级的退化。机器忙闲会影响绝对值,数量级不会。
//
// 逐字打「回答的第一行」—— 144 行**每一记都全部命中**,那正是最贵的一档:每按一次都要
// 重新筛全篇 + 重画 144 行。而且全是中文(见上面种数据那段的告警)。
await check('S6', '★ 连打六个字,每一记的「按键→列表更新」都在 40ms 内', async () => {
  await openSwoop()
  const input = page.locator('.helm__input')
  const worst = []
  for (const ch of ['回', '答', '的', '第', '一', '行']) {
    const t0 = await api(page, () => performance.now())
    await input.type(ch)
    await page.waitForFunction(() => document.querySelectorAll('.helm__row').length > 0, null, {
      timeout: 3000
    })
    worst.push(await api(page, (t) => Math.round(performance.now() - t), t0))
  }
  const max = Math.max(...worst)
  ok(max < 40, `每键延迟(逐记 ${worst.join(' / ')} ms),最坏 ${max}ms`)
})

// ─────────────────────────────────────────────────────────────────────────────
// S7 ★ 定位:markdown 语法被渲染吃掉了,落点仍然在那个词上
// ─────────────────────────────────────────────────────────────────────────────
//
// 「北极星」在源文本里写的是 `**北极星**`,渲染出来少两个星号 —— 偏移量对不上,所以在渲染后的字里找
// (见 swoop.ts 文件头)。判据取选区的文字:它必须**正好是**那三个字。
// 单测在 jsdom 里钉过这条,这里验的是它接到了真的渲染结果上(ReactMarkdown 出来的 DOM
// 里 `<strong>` 自成一个文本节点,和单测里手写的那个不是同一棵树)。
await check('S7', '★ markdown 星号被渲染吃掉,落点也不偏', async () => {
  await openSwoop()
  await page.locator('.helm__input').type('北极星')
  await sleep(500)
  // 2026-11-11 起预览高亮画在 `CSS.highlights` 的 selena-swoop 层,**不再借浏览器选区**
  // (借选区正是「打一个字就动不了」的根因,见 S8)。所以这里读那一层的 Range。
  const picked = await api(page, () => {
    const hl = CSS.highlights.get('selena-swoop')
    return hl ? [...hl].map((r) => r.toString()).join('|') : ''
  })
  eq(picked, '北极星', '预览高亮起来的那一段文字')
  // 选区不在对话记录里 —— 在的话输入框的插入点就被搬走了。
  const selInChat = await api(page, () => {
    const n = window.getSelection()?.anchorNode
    return !!n && !!document.querySelector('.chat__log[data-focus-region="chat"]')?.contains(n)
  })
  eq(selInChat, false, '预览期间浏览器选区没被搬进对话记录')
  await page.keyboard.press('Escape')
})

// ─────────────────────────────────────────────────────────────────────────────
// S8 ★★ 逐键打 ASCII:第一记之后输入框还收得进第二记(用户 2026-11-11 报的「打一个字母就动不了」)
// ─────────────────────────────────────────────────────────────────────────────
//
// 第一记 `3` 命中一大片 ⇒ followAuto 立刻把第一条预览出来。预览要是把浏览器的活选区搬进
// 对话记录,输入框 activeElement 照旧、插入点却没了 ⇒ 后面的 `-2` 一个都进不去。
// ⚠️ 必须走 page.keyboard(真 keydown → 浏览器自己插字),不能 fill():fill 直接写 value,
//    绕过的正是坏掉的那一段。上面 S6 那段「探针环境的怪癖」说的就是这件事。
await check('S8', '★★ 逐键打「3-2」:三个字符都进了输入框,焦点也还在', async () => {
  await openSwoop()
  for (const ch of ['3', '-', '2']) {
    await page.keyboard.type(ch)
    await sleep(120) // 给 followAuto 一拍:坏的那条路正是在这一拍里搬走选区的
  }
  eq(await page.locator('.helm__input').inputValue(), '3-2', '输入框里的值')
  const focused = await api(page, () => document.activeElement?.className ?? '')
  ok(focused.includes('helm__input'), `焦点还在 helm 输入框上(实际「${focused}」)`)
  ok((await page.locator('.helm__row').count()) > 0, '「3-2」在对话里有命中(回答正文里的 3-2)')
  await closeSwoop()
})

// ─────────────────────────────────────────────────────────────────────────────
// S9 ★★ 按屏幕上的字搜,不按 markdown 源码搜(2026-12-04 用户:「我能看到的肯定是渲染后的」)
// ─────────────────────────────────────────────────────────────────────────────
//
// 源码 `[**周会**纪要](http://…)`:屏幕上是连着的「周会纪要」。旧版搜源码,这四个字 0 条,
// 而 URL 里的 zhoubaoyuanwen、mermaid 源码里的字这些屏幕上没有的反倒搜得到。
// 判据三条:看得见的词跨标记能搜到,而且高亮**正好**落在这四个字上(落点那边找的是 DOM 文本,
// 和候选那边是两套口径,要真渲染才核得到);看不见的两种都 0 条。
await check('S9', '★★ 看得见的词跨 markdown 标记能搜到,看不见的(URL / 图源码)搜不到', async () => {
  await openSwoop()
  await page.locator('.helm__input').type('周会纪要')
  await sleep(500)
  ok((await page.locator('.helm__row').count()) >= 1, '「周会纪要」(源码里被 ** 和链接拆开)至少一条候选')
  const picked = await api(page, () => {
    const hl = CSS.highlights.get('selena-swoop')
    return hl ? [...hl].map((r) => r.toString()).join('|') : ''
  })
  eq(picked, '周会纪要', '预览高亮起来的那一段文字')

  for (const q of ['zhoubaoyuanwen', '图里的源码字']) {
    await page.locator('.helm__input').fill(q)
    await sleep(400)
    eq(await page.locator('.helm__row').count(), 0, `屏幕上没有的「${q}」的候选行数`)
  }
  // 行内代码在屏幕上是原样的字,照常能搜(对照组:证明上面的 0 条不是"什么都搜不到")。
  await page.locator('.helm__input').fill('npm run 归档')
  await sleep(400)
  ok((await page.locator('.helm__row').count()) >= 1, '对照组:行内代码里的「npm run 归档」搜得到')
  await closeSwoop()
})

// ─────────────────────────────────────────────────────────────────────────────
// S10 ★★ 预填光标处的词,但整段选中:接着打字是换掉它
// ─────────────────────────────────────────────────────────────────────────────
//
// 预填本身照 helm-swoop。它要是接在光标后面(Emacs 就是),⌃S 之后直接打的词会变成
// 「回答北极星」,一条都搜不到。
await check('S10', '★★ 光标在词上 ⇒ 预填它并停在那一行;直接打字是换掉它', async () => {
  await closeSwoop()
  await scrollToBottom()
  // 先真的跳一次,光标就落在「北极星」上、焦点也在对话记录里。
  await openSwoop()
  await page.keyboard.type('北极星')
  await sleep(400)
  await page.keyboard.press('Enter')
  await page.waitForSelector('.helm', { state: 'detached', timeout: 4000 })
  await sleep(400)
  const at = await scrollTop()
  await page.keyboard.press('Control+s')
  await page.waitForSelector('.helm__input', { timeout: 8000 })
  await sleep(400)
  const pre = await page.locator('.helm__input').inputValue()
  ok(pre.length > 0 && '北极星'.startsWith(pre), `预填的词(实际「${pre}」)`)
  eq(
    await api(page, () => document.querySelector('.helm__row.is-active .helm__main')?.textContent.trim()),
    '北极星就在这一行上',
    '停在光标那一行'
  )
  eq(await scrollTop(), at, '光标那行本来就看得见 ⇒ 正文不动')
  await page.keyboard.type('收尾的一行')
  await sleep(400)
  eq(await page.locator('.helm__input').inputValue(), '收尾的一行', '打字换掉预填')
  eq(await page.locator('.helm__row').count(), 1, '搜得到')
  await closeSwoop()
})

await M.app.close()
process.exit(report() ? 0 : 1)
