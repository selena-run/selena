// 正文里的「文件提及」可点击 + 「AI 新写完文档 → 编辑器摊开」的专项验收。
//
// 为什么非要真跑(file-mentions.test.ts / auto-preview.test.ts 那 38 条覆盖不到的):
//   ① rehype 插件是挂在 react-markdown 上的,插件产出的 `data-file-path` 要真被
//      MD_COMPONENTS 的 `code` 读到、渲染成 button —— 那是三方(remark/rehype/react)
//      的接缝,单测里我拿手搓的 hast 树验不了。
//   ② 代码块里的路径**不能**变成按钮。这条在单测里靠 parent 判断,这里要在真渲染的
//      DOM 上再确认一次。
//   ③ 点下去到底有没有落到编辑器 —— 跨 MD_COMPONENTS(模块级常量)→ 注册的 opener →
//      openInEditor → usePanels 三层。
//   ④ 「新建 .md 自动打开」是事件时序的事(change 在 start、真正开在 result)。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/file-mention-probe.mjs

import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { check, eq, group, launchApp, ok, openPreviewTab, pushAgentEvent, report, shot, sleep, until } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('正文文件提及 · 新建文档自动摊开')

const P = projects()
mkdirSync(join(P.dirA, 'src'), { recursive: true })
writeFileSync(join(P.dirA, 'src', 'hello.ts'), 'export const hi = 1\n')
writeFileSync(join(P.dirA, 'NOTES.md'), '# 笔记\n')
// 只给 F8 用:一个**埋在子目录里、谁都没开过**的文件。正文里只写它的裸名 —— 落不到
// `src/deep/` 就等于没修好(见 F8 里那条前置断言的注释)。
mkdirSync(join(P.dirA, 'src', 'deep'), { recursive: true })
writeFileSync(join(P.dirA, 'src', 'deep', 'only-here.ts'), 'export const only = 1\n')
// 只给 F11 用:三版预览图。正文里她会写成一句简写 `e2e/shots/brief-{now,A,B}.png` ——
// 那不是一个文件名,拿它原样去搜恒定 0 条(见 file-mentions.ts 的 ⓪)。
mkdirSync(join(P.dirA, 'e2e', 'shots'), { recursive: true })
for (const v of ['now', 'A', 'B']) writeFileSync(join(P.dirA, 'e2e', 'shots', `brief-${v}.png`), 'x')

// 正文里同时放:该点的、不该点的、以及一个代码块(块里那条绝不能变按钮)。
const TEXT = [
  '方案写好了:`src/hello.ts`,行号形式 `src/hello.ts:2`。',
  '',
  '不该点的:`npm run dev`、`window.api.preview.sync`、`0.0.0.0:8080`。',
  '',
  '```js',
  "const p = 'src/hello.ts'",
  '```'
].join('\n')

const M = await launchApp({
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
          log: []
        }
      ],
      activeTabId: 't1',
    }
  }
})
const page = M.page
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

// 用**真事件**灌正文,而不是往 seed 的 log 里塞 —— seed 那个字段是会话 transcript 的形状
// (由 chat-log.ts 的 fromLog 还原),和 ChatItem 不是一回事;推事件走的正是产品里的实时路径。
await pushAgentEvent(M.app, { kind: 'assistant-text', runId: 't1', text: TEXT })
await page.waitForSelector('.msg--assistant', { timeout: 15_000 })

const mentions = () => page.locator('.msg--assistant .filemention')

await check('F1', '★ 正文里的文件路径渲染成可点按钮', async () => {
  const texts = await mentions().evaluateAll((ns) => ns.map((n) => n.textContent))
  eq(texts, ['src/hello.ts', 'src/hello.ts:2'], '被认出来的提及')
})

await check('F2', '★ 不该点的一个都没变成按钮', async () => {
  const texts = (await mentions().evaluateAll((ns) => ns.map((n) => n.textContent))).join(' | ')
  for (const bad of ['npm run dev', 'window.api.preview.sync', '0.0.0.0:8080']) {
    ok(!texts.includes(bad), `「${bad}」没被画成链接`)
  }
})

await check('F3', '★ 代码块里的路径不变按钮(否则整块代码会被画成一堆链接)', async () => {
  eq(await page.locator('.msg--assistant pre .filemention').count(), 0, '代码块里的按钮数')
  // 而且那段代码本身还在。
  ok((await page.locator('.msg--assistant pre').textContent())?.includes('src/hello.ts'), '代码块内容还在')
})

await check('F4', '按钮上挂了完整提示(带行号的那个要显示行号)', async () => {
  eq(await mentions().nth(0).getAttribute('title'), '在编辑器中打开 src/hello.ts', '无行号的 title')
  eq(await mentions().nth(1).getAttribute('title'), '在编辑器中打开 src/hello.ts:2', '带行号的 title')
})

await check('F5', '★ 点一下 → 右侧面板打开并切到「代码」tab', async () => {
  // 先确认它此刻不是代码 tab(否则这条断言等于没测)。
  const before = await page.locator('.pane--preview .tab--code.is-active').count()
  eq(before, 0, '点之前代码 tab 未激活')
  await mentions().nth(0).click()
  await page.waitForSelector('.pane--preview .tab--code.is-active', { timeout: 10_000 })
  eq(await page.locator('.pane--preview .tab--code.is-active').count(), 1, '点之后代码 tab 激活')
})

// ── 新建文档 → 自动摊开 ──────────────────────────────────────────────────────
//
// 走真事件:tool(start, change.created) 记下,result 那一下才开 —— 和产品里的时序一致。

await check('F6', '★ AI 新建 .md,一轮结束后编辑器摊开', async () => {
  // 先切走到预览 tab,好让"摊开代码 tab"这件事是可观察的变化。
  // (c10fccf 之后预览标签默认不存在,openPreviewTab 会先造一格 —— 见 harness。)
  await openPreviewTab(page)
  await sleep(300)
  eq(await page.locator('.pane--preview .tab--code.is-active').count(), 0, '前置:代码 tab 未激活')

  await pushAgentEvent(M.app, {
    kind: 'tool',
    runId: 't1',
    toolUseId: 'tu-doc',
    tool: 'Write',
    status: 'start',
    label: '写文件…',
    change: { filePath: join(P.dirA, 'PLAN.md'), created: true, hunks: [{ oldText: '', newText: '# 方案' }] }
  })
  await sleep(200)
  // 只记不开:此刻还不该动。
  eq(await page.locator('.pane--preview .tab--code.is-active').count(), 0, 'start 事件后仍不该摊开')

  await pushAgentEvent(M.app, { kind: 'result', runId: 't1', ok: true, summary: '写完了' })
  await page.waitForSelector('.pane--preview .tab--code.is-active', { timeout: 10_000 })
  eq(await page.locator('.pane--preview .tab--code.is-active').count(), 1, 'result 之后摊开')
})

await check('F7', '★ 改**已有**文档不摊开 —— 顺手改一行 CLAUDE.md 不该抢面板', async () => {
  await openPreviewTab(page)
  await sleep(300)
  await pushAgentEvent(M.app, {
    kind: 'tool',
    runId: 't1',
    toolUseId: 'tu-edit',
    tool: 'Edit',
    status: 'start',
    label: '改文件…',
    change: { filePath: join(P.dirA, 'NOTES.md'), created: false, hunks: [{ oldText: 'a', newText: 'b' }] }
  })
  await pushAgentEvent(M.app, { kind: 'result', runId: 't1', ok: true, summary: '改完了' })
  await sleep(1200)
  eq(await page.locator('.pane--preview .tab--code.is-active').count(), 0, '代码 tab 仍未激活')
})

// ── 裸文件名点得动(2026-08-09)────────────────────────────────────────────────
//
// 用户报「有些文件点得开、有些点不开」。原因:画成链接是**纯语法**判断(扩展名白名单),
// 而点击是按**项目相对路径**解析的 —— 正文里一多半只写了个裸名(`hello.ts`,它其实在
// `src/` 下),于是去仓库根下找一个不存在的东西,`fs.read` 给 null,编辑器一声不吭。
//
// 为什么必须在真应用里验:这条链路是「rehype 打标 → 点击 → fs.findFiles 走 IPC 到主进程的
// 文件名索引 → chooseMentionTarget → openInEditor / helm 找文件」。中间那趟 IPC 和索引是 jsdom 里
// 不存在的东西,单测只钉得住 chooseMentionTarget 那个纯函数(它自己在 file-mentions.test.ts)。

/** 正文换一段,并等它上屏(每条用例各自灌自己的文本,互不干扰)。 */
async function say(text) {
  await pushAgentEvent(M.app, { kind: 'assistant-text', runId: 't1', text })
  await sleep(300)
}
/** 此刻编辑器摊开的是哪个文件(没摊开 = null)。 */
const openedFile = () =>
  page.evaluate(() => document.querySelector('.pane--preview .editor__path')?.getAttribute('title') ?? null)

await check('F8', '★ 裸文件名 —— 点下去落到它真正待的那个目录里', async () => {
  // ⚠️ 用一个**谁都没开过**的文件。第一版拿的是 `hello.ts`,而 F5 早就把 `src/hello.ts`
  //    摊开了 —— 于是"点下去没反应"和"点对了"在断言眼里一模一样:把修复回退掉这条照样绿。
  //    (实测过:回退后 F8 仍然通过。)判据必须是**这一下点击造成的变化**。
  eq(await openedFile(), 'src/hello.ts', '前置:此刻开着的是上一条留下的那个')

  await say('顺手看一眼 `only-here.ts` 就知道了。')
  const btn = page.locator('.msg--assistant .filemention').last()
  eq(await btn.textContent(), 'only-here.ts', '前置:这颗按钮就是那个裸名')
  await btn.click()
  await page.waitForSelector('.pane--preview .tab--code.is-active', { timeout: 10_000 })
  // ★ 关键:开出来的必须是 `src/deep/only-here.ts`,而不是仓库根下那个不存在的裸名。
  await until(async () => (await openedFile()) === 'src/deep/only-here.ts', {
    timeout: 8000,
    label: '摊开的是 src/deep/only-here.ts'
  })
})

// ⚠️ 「摊开让人挑」那块面板 2026-08-17 从 `.qopen` 换成了 **helm 的「文件」源**(`.helm`)。
//    对这条用例来说只是换了个选择器 —— 它守的是"不替人猜着开一个 + 已经替人填好了词",
//    那两件事一个字没变。
await check('F9', '★ 好几个同名的 —— 摊开让人挑,而且已经替人填好了词', async () => {
  // 造第二个 hello.ts:此时"裸名 → 唯一候选"那条路不再成立,必须走"让人挑"。
  mkdirSync(join(P.dirA, 'lib'), { recursive: true })
  writeFileSync(join(P.dirA, 'lib', 'hello.ts'), 'export const hi = 2\n')
  // 主进程那份文件名索引 TTL 5s,而这个文件是**从外面**写的(watcher 会标脏,但别赌它)。
  await sleep(5200)

  // ⚠️ 记下**此刻**开着的是谁,而不是写死一个文件名 —— 前面加一条用例就会把那个常数弄错,
  //    而错法是"断言红了但产品没坏"(第一版就栽在这儿:F8 换了文件,这条当场假失败)。
  const before = await openedFile()

  await say('两处都有 `hello.ts`,你挑一个。')
  await page.locator('.msg--assistant .filemention').last().click()
  await page.waitForSelector('.helm', { timeout: 10_000 })
  eq(await page.locator('.helm__input').inputValue(), 'hello.ts', '输入框里该已经是那个名字')
  const rows = await page.locator('.helm__row').count()
  ok(rows >= 2, `该列出两处同名的(实际 ${rows} 行)`)
  // ⚠️ **绝不能替人猜着开一个** —— 开错文件比不开更糟,它后面还可能被编辑。
  eq(await openedFile(), before, '编辑器没有被偷偷换掉')
  await page.keyboard.press('Escape')
})

await check('F10', '★ 真的不存在 —— 说一句话,而不是一动不动', async () => {
  // 上一条要是红了,它的 Escape 就没跑成,helm 浮层还盖在上面 —— 那样这一条会以一句
  // 「click 超时」跟着红,而它自己其实好好的。别让一条失败连累下一条。
  if (await page.locator('.helm').count()) await page.keyboard.press('Escape')

  await say('再看看 `nowhere-at-all.ts`。')
  await page.locator('.msg--assistant .filemention').last().click()
  // 以前这里是彻底的静默:fs.read 给 null,doOpen 直接 return。「点了没反应」查不出原因 ——
  // 分不清是没接线、被拦了、还是文件不在。
  await page.waitForSelector('.pane--preview .gitpanel__error', { timeout: 10_000 })
  const msg = await page.locator('.pane--preview .gitpanel__error').textContent()
  ok(msg.includes('nowhere-at-all.ts') && msg.includes('打不开'), `要点出是哪个路径(实际「${msg}」)`)
})

await check('F11', '★ 花括号简写 —— 摊开搜索并列出那几张,而不是一句"路径不存在"', async () => {
  if (await page.locator('.helm').count()) await page.keyboard.press('Escape')
  const before = await openedFile()

  await say('三版预览在 `e2e/shots/brief-{now,A,B}.png`(2 倍图)。')
  const btn = page.locator('.msg--assistant .filemention').last()
  eq(await btn.textContent(), 'e2e/shots/brief-{now,A,B}.png', '前置:这颗按钮就是那句简写')
  // 提示语得说实话:点它是去搜,不是"在编辑器中打开"。
  eq(await btn.getAttribute('title'), '在项目里查找 e2e/shots/brief-{now,A,B}.png', 'title')

  await btn.click()
  await page.waitForSelector('.helm', { timeout: 10_000 })
  // ★ 关键:填进去的是**派生**出来的词。填原样那串花括号会一条都搜不出来,等于摔个空框给人。
  eq(await page.locator('.helm__input').inputValue(), 'e2e/shots/brief-', '输入框里是派生词')
  const rows = await page.locator('.helm__row').count()
  ok(rows >= 3, `该列出三张预览图(实际 ${rows} 行)`)
  eq(await openedFile(), before, '没有替人猜着开一个')
  // ★ 用户报的那个 bug 本身:以前这一下会把整串花括号当路径去 open,编辑器回一句
  //   「打不开「e2e/shots/brief-{now,A,B}.png」」。
  //   ⚠️ 不能断言"一条红字都没有" —— F10 那条还挂在那儿(只有下一次 doOpen 才清,而这条路
  //      根本不走 doOpen)。判据是**红字里不许出现这串花括号**。
  const err = (await page.locator('.pane--preview .gitpanel__error').textContent().catch(() => '')) ?? ''
  ok(!err.includes('brief-{'), `不该报"路径不存在"(实际红字「${err}」)`)

  // 挑一张:Enter 开当前高亮那条,落到编辑器里(png → 图片视图)。
  await page.keyboard.press('Enter')
  await until(async () => /^e2e\/shots\/brief-/.test((await openedFile()) ?? ''), {
    timeout: 8000,
    label: '摊开的是 e2e/shots/brief-* 里的某一张'
  })
})

await shot(page, 'file-mention')
// ⚠️ 少了这一句,断言跑完之后 node 不退出(playwright 还连着 Electron)—— 从外面看像跑挂了。
// 全绿时碰巧还能退,一旦有条用例红了就会吊在那儿:两次"超时"其实都是跑完了的。
await M.app.close()
report()
