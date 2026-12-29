// 「秘书面板里拖好的选区,不能被别处的重渲染清掉」—— **零 token**。
//
// 用户 2026-08-05 报:秘书的回答复制不了。⌘C 那条路是通的(没有任何一处拦它:主进程
// routeShortcut 对 meta+c 直接 return false,渲染层的 swallow 只吞 Digit1-9)—— 出事的是**选区**。
//
// 真凶:`<div dangerouslySetInnerHTML={{ __html: … }}>`。那个 `{{…}}` 是**每次渲染新建的对象
// 字面量**,而 React 19 的 updateProperties 对 props 只做**引用比较** —— 引用永远不等,于是
// 每一次重渲染都无条件 setInnerHTML,**哪怕 HTML 一个字都没变**(React 18 还会比一次字符串,19 没了)。
// innerHTML 一重写,落在里面的 Selection 就被折叠成一个点:rangeCount 还是 1,toString() 变空。
// 于是面板里任何一处无关的状态更新 —— 简报到货、按一下 ⌘、计时器跳一秒 —— 都让用户复制到空气。
// 修法见 ui-shared.tsx 的 MarkdownView(memo:文本没变就连渲染都不进)。
//
// 为什么非要真跑:上面这串是 React 19 + Chromium 的实际行为,静态读代码只会得出"字符串没变、
// React 会跳过"这个**错误**结论(这条弯路真走过一轮)。而它一旦回归,表现是「⌘C 复制了个空」——
// 不报错、不留痕、只让人骂街。
//
// 判据刻意是 **getSelection().toString() 还剩多少字**,不是"有没有重渲染":用户能不能复制,
// 只取决于这一件事。
//
// 跑法:node e2e/butler-copy-probe.mjs(需要先 npx electron-vite build)

import { rmSync } from 'node:fs'
import {
  launchApp,
  check,
  group,
  report,
  ok,
  eq,
  expandButlerChat,
  openDrawer,
  pushAgentEvent,
  butlerPage,
  sleep
} from './harness.mjs'
import { butler, defaultSeed, modelConfig, noAttention } from './seeds.mjs'

/** 秘书自己的 runId(main 用它把事件路由进抽屉,而不是主对话)。 */
const BUTLER_RUN = '__butler__'
const ANSWER = '这段话是拿来拖选并复制的,一个字都不能在你按下 ⌘ 之前消失。'

group('助理面板 · 拖好的选区不能被重渲染清掉')

const A = await launchApp({
  seed: {
    ...defaultSeed(),
    'model-config.json': modelConfig(),
    // 不要「需要你关注」自动弹抽屉 —— 这里要的是"人点开"的那条路。
    'butler.json': butler({ attention: noAttention() })
  }
})

await A.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await openDrawer(A.app, A.page)
// ⚠️ 2026-10-01 起 `.butler-drawer` 活在秘书自己的 WebContentsView 里(Stage 3e)。
//    openDrawer() 内部已经等到它出现,这里直接拿同一个秘书 page 复用,后面所有读抽屉内部
//    (选区、消息文本)的操作都要在这个 page 上做,不能再查 A.page。
const bp = await butlerPage(A.app)
await pushAgentEvent(A.app, { kind: 'assistant-text', runId: BUTLER_RUN, text: ANSWER })
await bp.waitForSelector('.butler-drawer .butler__msg--assistant', { timeout: 10_000 })
// ⚠️ 必须先把对话**拉开**。抽屉打开后的默认相是看板态,那时整块 `.butler-drawer__chat` 被
//    挪去 `top: 100%`(styles.css:3173)—— 消息节点还在 DOM 里(所以 BC6 那种读 textContent
//    的断言照样绿),但 Chromium 的 Selection 在它上面 `toString()` 返回空串,于是 BC1–BC4
//    全报"选中 0 字",读起来像是那个 memo 修复回归了,其实是探针拖选在了一块看不见的对话上。
//    (2026-08-12 抽屉改成看板态时漏改的;这四条从那天起就红着,而它不在旧 e2e:all 名单里。)
await expandButlerChat(A.app)
await sleep(300)

/** 在秘书那条回答上拖一个选区(Range 覆盖整条消息),返回选中的字数。 */
const selectAnswer = () =>
  bp.evaluate(() => {
    const el = document.querySelector('.butler-drawer .butler__msg--assistant')
    const sel = window.getSelection()
    sel.removeAllRanges()
    const r = document.createRange()
    r.selectNodeContents(el)
    sel.addRange(r)
    return sel.toString().trim().length
  })

const selectedLen = () => bp.evaluate(() => window.getSelection().toString().trim().length)

/** 这条标签条上「真的看得见」的编号个数(熄灭态是 opacity:0 的浮层真元素,光看类名不算)。 */
const litNumbers = () =>
  A.page.evaluate(() =>
    [...document.querySelectorAll('.pane--chat .tabbar .tabnum')].filter(
      (n) => n.getBoundingClientRect().width > 0 && +getComputedStyle(n).opacity > 0.5
    ).length
  )

await check('BC1', '拖选助理的回答 —— 选得中', async () => {
  ok((await selectAnswer()) > 10, `选中的字数(实际 ${await selectedLen()})`)
})

await check('BC2', '什么都不做,静置 3 秒:选区还在', async () => {
  // 一个键都不碰。抽屉自己就会重渲染好几轮(简报到货、待办快照、计时),从前选区活不过第一轮。
  await selectAnswer()
  await sleep(3_000)
  const after = await selectedLen()
  ok(after > 10, `静置 3s 后仍选中的字数(实际 ${after};0 = 选区被重渲染折叠了)`)
})

await check('BC3', '按住 ⌘ 不放:选区还在(⌘C 才有东西可复制)', async () => {
  await selectAnswer()
  await A.page.keyboard.down('Meta')
  // 给重渲染 / 主进程那条 onModsFamily IPC 足够的时间把该做的坏事做完。
  await sleep(400)
  const after = await selectedLen()
  await A.page.keyboard.up('Meta')
  ok(after > 10, `按下 ⌘ 之后仍选中的字数(实际 ${after})`)
})

await check('BC4', '⌘ 反复按放三轮:选区还在(不是只活过第一下)', async () => {
  await selectAnswer()
  for (let i = 0; i < 3; i++) {
    await A.page.keyboard.down('Meta')
    await sleep(120)
    await A.page.keyboard.up('Meta')
    await sleep(120)
  }
  ok((await selectedLen()) > 10, `三轮按放之后仍选中的字数(实际 ${await selectedLen()})`)
})

await check('BC5', '同一下 ⌘ 仍然把标签编号点亮 —— 修选区没把功能修没', async () => {
  await A.page.keyboard.down('Meta')
  await sleep(600) // 按住满 150ms 才亮(tab-numbers.tsx 的 SHOW_DELAY_MS)+ 过渡
  const lit = await litNumbers()
  await A.page.keyboard.up('Meta')
  await sleep(300)
  const off = await litNumbers()
  ok(lit > 0, `按住 ⌘ 时看得见的编号个数(实际 ${lit})`)
  eq(off, 0, '松手后看得见的编号个数')
})

await check('BC6', '助理接着说话时,新内容照常长出来(memo 没把流式冻住)', async () => {
  await pushAgentEvent(A.app, { kind: 'assistant-text', runId: BUTLER_RUN, text: '第二段回答,验证 memo 不会挡住新消息。' })
  // ⚠️ 判据是「数出来有两条」,不是 `:nth-of-type(2)`(2026-08-07 换掉):秘书抽屉改成
  // 主对话那条时间线之后,每条消息各自躺在自己的 `.tl__body` 里 —— 每一条都是它那层的
  // 第一个 div,`nth-of-type(2)` 永远不再命中。这个测试要守的是"新内容长得出来",
  // 和它躺在第几层没关系,所以判据也不该绑 DOM 层级。
  await bp.waitForFunction(() => document.querySelectorAll('.butler-drawer .butler__msg--assistant').length === 2, null, {
    timeout: 5_000
  })
  const texts = await bp.evaluate(() =>
    [...document.querySelectorAll('.butler-drawer .butler__msg--assistant')].map((n) => n.textContent.trim())
  )
  eq(texts.length, 2, '抽屉里助理的消息条数')
  ok(texts[1].includes('第二段回答'), `第二条的正文(实际「${texts[1]}」)`)
})

await A.app.close()
rmSync(A.profile, { recursive: true, force: true })

process.exit(report() ? 0 : 1)
