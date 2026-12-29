// **⌘F 那条查找栏 —— 键真的按得动、字真的打得进去**
//
// ── 为什么这支非有不可 ────────────────────────────────────────────────────────
// 2026-09-04 这一族两次栽的都是**单测/typecheck/build 全绿**的失效:
//   ① `setFind(scope)` 被顺手删掉 ⇒ ⌘F 按下去什么都不发生(那次是靠读源码的正则补的网);
//   ② 查找栏里**只能打进一个字**,第二个字开始全丢。用户报的原话是"输入一个字母后立即
//      失焦",而 `document.activeElement` 从头到尾都在那个框上 —— 真相是 runChatFind 末尾的
//      `placeAt` 把**文档选区**搬进了对话记录,而输入框的插入点跟着选区走,不跟着焦点走。
//      jsdom 里没有这套语义,那条 bug 在单测里是**测不出来**的(现在 find-chat.test.ts 有一条
//      "文档选区一动不动"的断言,但它守的是机制,守不了"整条链接对了没有")。
//   ③ 命中落在**折叠起来的内容**里(工具卡裁掉的下半截 / 收起来的长提问 / 没展开的思考块)
//      时,按 ⏎ 走下一个"界面上看起来完全没有动"。这一档的判据吃的是
//      `getComputedStyle().overflowY` 和真矩形 —— jsdom 两样都没有,单测只能喂假几何。
// 一句话:这一族的失效全是**安静**的,而它的入口是一记键 —— 只有真按一记键才验得到。
//
// 分组:F1–F4 焦点与打字 · C1–C5 折叠 · T1 待办那一档。
//
// ── 两条注入通道,别搞混 ──────────────────────────────────────────────────────
// ⚠️ 开栏那一记必须走 `webContents.sendInputEvent`:⌘F 的路由在**主进程**的
//    before-input-event 上,而 CDP / page.keyboard 派发的按键**不经过它**(实测:
//    page.keyboard.press('Control+f') 一点反应都没有)。同 avy-probe / command-probe 的纪律。
// ⚠️ 栏开出来之后的打字反过来要走 page.keyboard —— 那是渲染层自己的 input 事件,而
//    `sendInputEvent({type:'char'})` 那条路连中文都打不出来(command-probe 的头注)。
//
// 非 mac 上 find-in-page 的默认键位是 `ctrl+f`(mac 是 ⌘F);emacs 那族默认值只有 mac 有,
// 所以这台 Linux 上 ⌃F 没人跟它抢(store.ts 那条键位旁边写着整段理由)。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/findbar-probe.mjs

import { api, check, eq, group, launchApp, ok, report, sleep } from './harness.mjs'
import { defaultSeed, projects, tasks } from './seeds.mjs'

group('⌘F · 查找栏的焦点')

const P = projects()

const items = []
let id = 1
for (let t = 0; t < 20; t++) {
  items.push({ id: id++, kind: 'user', text: `问题 ${t} foo` })
  items.push({
    id: id++,
    kind: 'assistant',
    text: Array.from({ length: 5 }, (_, i) => `回答 foo 第 ${t}-${i} 行`).join('\n')
  })
}

// ── C 组的料:三种**折叠**形态各一件,命中词都埋在被折叠/被裁掉的那一截里 ──────────
// id 写死在 900 段(不接着上面那个 `id++` 数):这三格在报错信息里要一眼认得出是谁,
// 而且上面那个循环的长度改了也不会连累它们。
// ⚠️ 三个词互不相同、也不含 `foo`:C 组每一条都要能单独搜出**唯一一个**命中,
//    不然"跳到了哪张卡"这件事根本断言不了。整段分档理由在 reveal-fold.ts 的文件头。
items.push({ id: 901, kind: 'thinking', text: `先看一眼日志。\n\n这里提到 斑马思考 这个词。`, seconds: 3 })
items.push({
  id: 902,
  kind: 'user',
  // 长提问 → `.msg--user--clipped .msg__clip` 裁到三行,命中词在第 18 行(裁掉的那半截)。
  text: Array.from({ length: 20 }, (_, i) => (i === 17 ? '第十八行里有 斑马提问' : `提问的第 ${i} 行`)).join('\n')
})
items.push({
  id: 903,
  kind: 'tool',
  toolUseId: 'tu-fold',
  tool: 'Bash',
  // ⚠️ 存进 tab.log 的是**渲染层的 ChatItem**,不是 shared/agent 那个 LogItem:
  //    `label` / `done` 少一个,ToolItem 里 `item.label.replace` 当场抛,整棵树白屏
  //    (实测:rows=0,而症状是"探针等 .chat__row 等到超时")。
  label: '运行命令 ✓',
  done: true,
  detail: 'cat long.txt',
  argSummary: 'cat 一份很长的输出',
  // 工具输出 → `ClampBody` 裁到 214px(约 11 行),命中词在第 28 行。
  output: Array.from({ length: 30 }, (_, i) => (i === 27 ? '第二十八行里有 斑马输出' : `输出的第 ${i} 行`)).join('\n')
})

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'tasks.json': tasks(),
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
await page.waitForSelector('.chat__log[data-focus-region="chat"] .chat__row', { timeout: 15_000 })
await sleep(600)

const send = (ev) =>
  M.app.evaluate(({ BrowserWindow }, e) => {
    BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e)
  }, ev)

/** find-in-page 的默认键位:mac 是 ⌘F,别处是 ctrl+f(用例标题里写的 ⌃F 是后一种)。 */
const FIND_MOD = [process.platform === 'darwin' ? 'meta' : 'control']
async function pressFind() {
  await send({ type: 'keyDown', keyCode: 'f', code: 'KeyF', modifiers: FIND_MOD })
  await send({ type: 'keyUp', keyCode: 'f', code: 'KeyF', modifiers: FIND_MOD })
}

/** 此刻焦点在谁身上 —— tag.class,够定位就行。 */
const who = () =>
  api(page, () => {
    const a = document.activeElement
    if (!a) return '(null)'
    const cls = String(a.className || '').trim().split(/\s+/).filter(Boolean).join('.')
    return a.tagName.toLowerCase() + (cls ? '.' + cls : '')
  })

const val = () => page.locator('.findbar__input').inputValue()

await check('F1', '焦点在会话输入框时 ⌃F 能把栏开出来,光标落在栏里', async () => {
  await api(page, () => document.querySelector('.composer__box textarea')?.focus())
  ok((await who()).startsWith('textarea.chat__input'), `前置:焦点该在会话输入框,实际 ${await who()}`)
  await pressFind()
  await page.waitForSelector('.findbar__input', { timeout: 5000 })
  await sleep(200)
  ok((await who()).startsWith('input.findbar__input'), `开栏后焦点应在查找框,实际 ${await who()}`)
})

await check('F2', '★ 打第一个字之后焦点还在栏里(防抖 120ms 跑完)', async () => {
  await page.keyboard.type('f')
  eq(await val(), 'f', '第一个字进了框')
  const w0 = await who()
  await sleep(500) // > TYPE_DEBOUNCE_MS,让 runChatFind 真的跑一趟
  const w1 = await who()
  console.log(`   打字后立刻:${w0}\n   防抖跑完后:${w1}`)
  ok(w1.startsWith('input.findbar__input'), `失焦了 —— 焦点跑到 ${w1}`)
})

await check('F3', '★ 第二个字打得进去', async () => {
  await page.keyboard.type('o')
  await sleep(400)
  console.log(`   计数:${await page.locator('.findbar__count').innerText()}`)
  eq(await val(), 'fo', '两个字都在框里')
})

await check('F4', '⏎ 走下一个命中,焦点仍在栏里', async () => {
  await page.keyboard.press('Enter')
  await sleep(300)
  console.log(`   计数:${await page.locator('.findbar__count').innerText()}`)
  ok((await who()).startsWith('input.findbar__input'), `按 ⏎ 之后焦点跑到 ${await who()}`)
})

// ── C 组:命中落在**折叠起来的内容**里 ────────────────────────────────────────
// 用户 2026-09-04 报的:「搜索有可能会命中折叠起来的内容(比如代码内容,或者输出),
// 再选择下一个时,界面上看起来完全没有动,似乎跳转下一个功能失效了。」
//
// ⚠️ **这一组只有在真 Electron 里才有意义。** 判据吃的是 `getComputedStyle().overflowY`
//    和真矩形 —— jsdom 两样都没有(它连 `overflow: hidden` 这条简写都不展开成长写法),
//    所以 reveal-fold.test.ts 那 18 条是喂着假几何跑的:它们守判据,守不了
//    「接的是不是真的那张 `.toolbody__clip` / `.msg__clip`」。这一组守的正是后者。

/** 收栏 → 重新开栏 → 打一个词 → 等防抖跑完。每一条 C 都从干净状态起步。 */
async function findFor(q) {
  await page.keyboard.press('Escape')
  // ⚠️ 焦点得先回到会话那一层再按 ⌃F:栏收起后焦点可能落到 body,那时层栈塌成 ['global'],
  //    canFire 会直接拒掉 find-in-page(T1 里踩过同一个坑)。
  await api(page, () => document.querySelector('.composer__box textarea')?.focus())
  await pressFind()
  await page.waitForSelector('.findbar__input', { timeout: 5000 })
  await page.keyboard.type(q)
  await sleep(450) // > TYPE_DEBOUNCE_MS(120),让 runChatFind 真的跑完一趟
}

/** 栏上的战果 + 那张被标记的卡是谁 + 它在不在视野里。 */
const foldState = () =>
  api(page, () => {
    const bar = document.querySelector('.findbar')
    const marked = document.querySelector('[data-find-folded]')
    // 真正在滚的那个祖先(同 point.ts 的 scrollerOf:auto/scroll 才算)。
    const log = document.querySelector('.chat__log[data-focus-region="chat"]')
    let scroller = log
    for (let el = log; el; el = el.parentElement) {
      const oy = getComputedStyle(el).overflowY
      if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight) {
        scroller = el
        break
      }
    }
    const inView = (el) => {
      if (!el || !scroller) return false
      const a = el.getBoundingClientRect()
      const b = scroller.getBoundingClientRect()
      return a.bottom > b.top && a.top < b.bottom
    }
    return {
      count: bar?.querySelector('.findbar__count')?.textContent ?? '(没有栏)',
      folded: !!bar?.querySelector('.findbar__folded'),
      marks: document.querySelectorAll('[data-find-folded]').length,
      markCls: marked ? String(marked.className || '').trim() : '(没有记号)',
      // 「展开全部」/「显示更多」在不在描边里面 —— 这一条就是用户报的那一眼。
      markHasMore: !!marked && [...marked.querySelectorAll('button')].some((b) => /展开全部|显示更多/.test(b.textContent || '')),
      markInView: inView(marked),
      detailsOpen: [...document.querySelectorAll('details.msg--thinking')].map((d) => d.open),
      scrollTop: Math.round(scroller?.scrollTop ?? -1)
    }
  })

await check('C1', '★ 收着的思考块**就地展开**,不报「在折叠里」', async () => {
  const before = await foldState()
  ok(
    before.detailsOpen.length > 0 && before.detailsOpen.every((v) => !v),
    `前置:该有一个收着的思考块,实际 ${JSON.stringify(before.detailsOpen)}`
  )
  await findFor('斑马思考')
  const s = await foldState()
  console.log(`   ${JSON.stringify(s)}`)
  eq(s.count, '1/1', '这个词该只有一个命中')
  ok(s.detailsOpen.some((v) => v), '思考块没被展开 —— 命中在 DOM 里,屏幕上一个字都没有')
  eq(s.folded, false, '展开了就不该再说「在折叠里」')
})

await check('C2', '★ 工具输出被裁掉那一截:退到那张卡 + 栏上说出来', async () => {
  await findFor('斑马输出')
  const s = await foldState()
  console.log(`   ${JSON.stringify(s)}`)
  eq(s.count, '1/1', '这个词该只有一个命中')
  eq(s.folded, true, '栏上没有「在折叠里」—— 这一档就退回"看起来完全没动"')
  eq(s.marks, 1, '记号该恰好一个(上一条的没摘掉 = 两处同时亮着)')
  // ⚠️ 打在 `.toolbody`(那张卡)上,**不是** `.toolbody__clip`:「展开全部」是裁切容器的
  //    兄弟,框在裁切容器上时那圈边正好切在按钮上沿(用户 2026-09-04 报的第二眼)。
  ok(s.markCls.includes('toolbody') && !s.markCls.includes('toolbody__clip'), `记号该打在工具卡本身(.toolbody)上,实际 ${s.markCls}`)
  ok(s.markHasMore, '这张卡里没有「展开全部」⇒ 框对没框对根本判不了(前提塌了)')
  ok(s.markInView, '那张卡自己都不在视野里 —— 退到卡片这一步白做了')
})

await check('C3', '★ 长提问裁掉的那几行同理(记号落在气泡那一格,含「显示更多」)', async () => {
  await findFor('斑马提问')
  const s = await foldState()
  console.log(`   ${JSON.stringify(s)}`)
  eq(s.count, '1/1', '这个词该只有一个命中')
  eq(s.folded, true, '长提问这一档没报折叠')
  ok(
    s.markCls.includes('msg--user--clipped') && !s.markCls.includes('msg__clip'),
    `记号该打在气泡那一格上(含「显示更多」),实际 ${s.markCls}`
  )
  ok(s.markHasMore, '这一格里没有「显示更多」⇒ 前提塌了')
})

await check('C4', '★★ 从顶上搜底下那条折叠命中,**页面真的滚了**', async () => {
  // 这一条是用户那句"跳转下一个功能失效了"的正面反证:先把对话滚回最顶上,再去找一个
  // 埋在最底下、且落在折叠里的词 —— 滚不动就是没修好。
  // ⚠️ 断言的是"滚了"而不是"滚到某个位置":卡片本来就在眼前时**不滚才是对的**
  //    (reveal-fold.ts 文件头那段 ⚠️⚠️),所以这里刻意先把它推到视野之外。
  await page.keyboard.press('Escape')
  await api(page, () => {
    const log = document.querySelector('.chat__log[data-focus-region="chat"]')
    for (let el = log; el; el = el.parentElement) {
      const oy = getComputedStyle(el).overflowY
      if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight) {
        el.scrollTop = 0
        return
      }
    }
  })
  await sleep(200)
  const before = await foldState()
  eq(before.scrollTop, 0, '前置:该先滚回最顶上')
  await findFor('斑马输出')
  const after = await foldState()
  console.log(`   scrollTop ${before.scrollTop} → ${after.scrollTop}`)
  ok(after.scrollTop > 0, `一格都没滚 —— 这正是用户报的"看起来完全没动"`)
  ok(after.markInView, '滚了,但那张卡还是不在视野里')
})

await check('C5', '收栏之后记号要摘掉(不然那圈边框会一直亮着)', async () => {
  await page.keyboard.press('Escape')
  await sleep(200)
  const s = await foldState()
  eq(s.marks, 0, `还剩 ${s.marks} 个记号没摘`)
})

await check('T1', '待办里按 ⌃F:光标进「搜标题」框,而且**不闪**(2026-09-04 用户要的)', async () => {
  // 收栏,再把待办那一层摊上来(走通知跳转,同 notify-goto-probe —— 待办没有默认直接键)。
  await page.keyboard.press('Escape')
  await M.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.send('nav:goto', { kind: 'tasks' })
  })
  await page.waitForSelector('.tasks-stage:not(.is-hidden)', { timeout: 15_000 })
  await sleep(400)
  // 先把焦点挪出那个框 —— 打开待办本来就会把光标送进去(tasks.tsx 那条),不挪的话
  // 这一条测的是"它本来就在那儿",⌘F 有没有用完全看不出来。
  // ⚠️ 挪到**待办自己那块锚点**上(`data-focus-region="tasks"`,tabIndex=-1),不能挪到 body:
  //    挪到 body 层栈就塌成 ['global'],canFire 直接拒掉 find-in-page —— 那测的是另一件事。
  await api(page, () => document.querySelector('[data-focus-region="tasks"]')?.focus())
  await pressFind()
  await sleep(250)
  const r = await api(page, () => {
    const el = document.querySelector('[data-find-input="tasks"]')
    return {
      focused: document.activeElement === el,
      cls: el?.className ?? '(没有 class)',
      flash: el?.classList.contains('is-find-flash') ?? false,
      bars: document.querySelectorAll('.findbar').length
    }
  })
  ok(r.focused, `⌃F 该把光标送进「搜标题」框,实际焦点在 ${await who()}`)
  eq(r.flash, false, '不该再有 is-find-flash 那一下闪')
  eq(r.bars, 0, '待办这一档不开那条查找栏')
})

report()
await M.app.close()
