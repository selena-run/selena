// 提问「改写并重发」(设计文档 C 组)的专项验收 —— 在**真实应用**里。
//
// C 组把一件事拆成了两段:先 ✎「把原文填回输入框 + 把之后那段压暗」(纯预告,磁盘和历史
// 一个字都没动),再「发送 → 摊开文件清单 → 确认」才真的分叉 + 回退 + 重问。
//
// 为什么非要真跑(单测覆盖不到的):
//  ① 「原文填回输入框、光标落在末尾」要走 startEdit → setInput → rAF → taRef.focus 整条链,
//     而**每个标签都有自己的 textarea**(display:none 藏着)—— 填错一份的表现是"点了没反应",
//     jsdom 里根本量不到(那儿没有布局、`data-active` 也没人筛)。
//  ② 压暗是纯 CSS 类的组合(`.chat__section.is-dim` / `.chat__row.is-dim` / `.msg--user.is-editing`),
//     判据是"被改的那一轮**自己不暗**、它之后的全暗" —— 只有把整条时间线真渲染出来才数得清。
//  ③ 「改写态下按发送 ≠ 发出去」是**没有东西发生**的断言(时间线不该多一条提问),
//     这类断言只在真应用里才有意义。
//  ④ Esc 的分层:确认页归 CANCEL_LEVEL.INLINE,按一记只该收掉确认页、**不该**连改写态一起撤。
//     取消链住在 ui-shared 的一本全局账里,单测拿不到那本账的真实层序。
//
// ⚠️ 种子里的会话在主进程**没有对应的 SDK session**,所以 `agent:fork` / `agent:rewind-preview`
//    一律走「这个对话还没有可分叉/可回退的进度点」那条失败分支。这不是缺陷,恰好是本探针最想
//    验的一条:分叉失败时输入框里那段字**是唯一的副本,绝不能清**(App 的 resendEdited 返回
//    false 就是为这个)。整条不花 token、不碰网络。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/qedit-probe.mjs

import { check, eq, group, launchApp, ok, report, sleep } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

const P = projects()

// 三问三答。第三问**故意不带 rewindUuid** —— 它是 ✎ 门槛那条用例的反例:真实会话里
// checkpoint 事件还没回填的那一瞬间就长这样(chat-log.ts:412),那时改写发不出去
// (fork 和 rewind 都认这个 uuid),所以按钮压根不该画出来。
const LOG = [
  { id: 1, kind: 'user', text: '把首页那张图换掉', rewindUuid: 'e2e-u-1' },
  { id: 2, kind: 'assistant', text: '换好了 —— 用的是 hero.png。' },
  { id: 3, kind: 'user', text: '换成 hero-v2.png', rewindUuid: 'e2e-u-2' },
  { id: 4, kind: 'assistant', text: '也换好了。' },
  { id: 5, kind: 'user', text: '这一条还没拿到进度点' },
  { id: 6, kind: 'assistant', text: '嗯。' }
]
const tab = (id, title) => ({
  id,
  title,
  model: '',
  effort: 'medium',
  mode: 'default',
  projectId: 'pA',
  sessionId: null,
  log: LOG.map((m) => ({ ...m }))
})

// 两个标签:第二个是给「改写态不该越过标签边界」那条用的(editing 带着 tabId,
// 别的那几份输入区拿到的是 null)。
const { app, page } = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': {
      version: 1,
      tabs: [tab('t1', '对话 1'), tab('t2', '对话 2')],
      activeTabId: 't1',
    }
  }
})
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await page.waitForSelector('.chat__log[data-focus-region="chat"] .msg--user', { timeout: 8000 })
await sleep(300)

/** 活跃那份时间线 / 输入框 —— 藏起来的那几份也在 DOM 里,不筛就会数到它们。 */
const LOG_SEL = '.chat__log[data-focus-region="chat"]'
const TA_SEL = '.chat__input[data-active="true"]'

/** 点某一条提问气泡角上的 ✎(按 data-row = item.id 定位,不用下标 —— 下标会随时间线增长而漂)。 */
const clickPencil = (rowId) => page.locator(`${LOG_SEL} .msg--user[data-row="${rowId}"] .qedit`).click()

/** 输入框此刻的值、光标位置、以及焦点在不在它身上。 */
const composerState = () =>
  page.evaluate((sel) => {
    const ta = document.querySelector(sel)
    return {
      value: ta?.value ?? null,
      caret: ta?.selectionStart ?? -1,
      focused: document.activeElement === ta
    }
  }, TA_SEL)

/** 活跃时间线上的压暗分布:每个 section 一项。 */
const dimMap = () =>
  page.evaluate((sel) => {
    const log = document.querySelector(sel)
    return Array.from(log?.querySelectorAll('.chat__section') ?? []).map((s) => ({
      dim: s.classList.contains('is-dim'),
      editing: !!s.querySelector('.msg--user.is-editing'),
      // 被改的那一轮里,提问自己不暗、回答暗 —— 所以这两个要分开数。
      userDim: !!s.querySelector('.msg--user.is-dim'),
      rowsDim: Array.from(s.querySelectorAll('.chat__row')).filter((r) => r.classList.contains('is-dim')).length,
      rows: s.querySelectorAll('.chat__row').length
    }))
  }, LOG_SEL)

const visible = (sel) => page.locator(`${sel}:visible`).count()

// ── ① 门槛:✎ 只长在拿到了进度点的提问上 ─────────────────────────────────────
group('① ✎ 的门槛和位置')

await check('QE1', '三条提问里只有带 rewindUuid 的两条有 ✎,而且它和 ↩ 成对出现', async () => {
  const n = await page.evaluate((sel) => {
    const log = document.querySelector(sel)
    const users = Array.from(log?.querySelectorAll('.msg--user') ?? [])
    return {
      users: users.length,
      pencils: users.filter((u) => u.querySelector('.qedit')).length,
      // ↩ 那颗角标(RewindMenu)门槛一样是 rewindUuid —— 两颗必须同进同退,
      // 否则会出现"左边空一格"或者"有 ✎ 却没有 ↩"这种半套。
      badges: users.filter((u) => u.querySelector('.rewind')).length,
      // 最后那条没有进度点的,一颗都不该有。
      lastHasPencil: !!users[users.length - 1]?.querySelector('.qedit')
    }
  }, LOG_SEL)
  eq(n.users, 3, '种子里的三条提问没都渲染出来,后面几条的下标全会错位')
  eq(n.pencils, 2, '✎ 的数量不对 —— 门槛不是 rewindUuid 了(没有它,改写发出去时 fork 必失败)')
  eq(n.badges, n.pencils, '✎ 和 ↩ 的数量对不上 —— 两颗的门槛应当是同一个')
  ok(!n.lastHasPencil, '没拿到进度点的那条也画了 ✎ —— 点下去只会得到一次注定失败的分叉')
})

// ── ② 点下去发生了什么:原文回到输入框 ───────────────────────────────────────
group('② ✎ 把原文填回输入框')

await check('QE2', '原文进的是**活跃**那份输入框,焦点在它身上,光标在末尾', async () => {
  await clickPencil(1)
  await sleep(300)
  const s = await composerState()
  eq(s.value, '把首页那张图换掉', '输入框里不是那条提问的原文')
  ok(s.focused, '焦点没落到输入框上 —— 人得自己再点一下才能改,那 ✎ 就只做了一半')
  eq(s.caret, '把首页那张图换掉'.length, '光标不在末尾 —— 改写多半是"在原话后面补一句",不该从头选起')
  // 藏起来的那份输入框绝不能被写脏:切过去会看到一段自己没打过的字。
  const other = await page.evaluate(() =>
    Array.from(document.querySelectorAll('.chat__input'))
      .filter((t) => t.dataset.active !== 'true')
      .map((t) => t.value)
  )
  eq(other.join('|'), '', `非活跃标签的输入框被写进了东西:${other.join('|')}`)
})

// ── ③ 压暗:预告"这一段发出去就不算数了" ─────────────────────────────────────
group('③ 压暗的边界')

await check('QE3', '★ 被改那轮的提问不暗、它的回答暗,之后的整段暗,之前的不暗', async () => {
  const m = await dimMap()
  const at = m.findIndex((s) => s.editing)
  ok(at >= 0, '没有任何 section 带 .is-editing —— 高亮那一条没画出来')
  ok(!m[at].dim, '被改的那一轮整段暗掉了 —— 那等于把人正在改的东西也一起藏了')
  ok(!m[at].userDim, '被改的那条**提问气泡自己**暗了(它是这一刻唯一还算数的东西)')
  ok(m[at].rowsDim > 0, '被改那一轮的回答没暗 —— 压暗的起点错了')
  for (let i = 0; i < at; i++) ok(!m[i].dim, `第 ${i} 段(在被改那轮之前)也暗了 —— 它不受这次改写影响`)
  for (let i = at + 1; i < m.length; i++) ok(m[i].dim, `第 ${i} 段(在被改那轮之后)没暗 —— 压暗没往后铺开`)
  ok(m.length > at + 1, '被改的那条后面没有别的段落,这条用例什么都没验到(种子退化了)')
})

await check('QE4', '输入框上方出提示条,而且它没被做成会挡住输入的模态', async () => {
  eq(await visible('.qedit-bar'), 1, '改写提示条没出现(或者出了不止一条)')
  const geo = await page.evaluate((sel) => {
    const bar = document.querySelector('.qedit-bar')
    const ta = document.querySelector(sel)
    if (!bar || !ta) return null
    const b = bar.getBoundingClientRect()
    const t = ta.getBoundingClientRect()
    return { above: b.bottom <= t.top + 1, w: b.width, modal: !!bar.closest('[role="dialog"]') }
  }, TA_SEL)
  ok(geo, '量不到提示条或输入框')
  ok(geo.above, '提示条不在输入框上方')
  ok(geo.w > 0, '提示条宽度是 0 —— 类名对了但根本看不见')
  ok(!geo.modal, '提示条被塞进了 role=dialog —— 改写这一步什么都没卡,不该做成模态')
})

// ── ④ 标签边界 ────────────────────────────────────────────────────────────────
group('④ 改写态不越过标签边界')

await check('QE5', '★ 切到另一个标签:没有提示条、没有压暗;切回来状态还在', async () => {
  await page.locator('.tabbar .tab', { hasText: '对话 2' }).first().click()
  await sleep(300)
  eq(await visible('.qedit-bar'), 0, '在对话 1 上开的改写,把对话 2 的输入区也变成了改写态')
  const m = await dimMap()
  eq(m.filter((s) => s.dim || s.editing).length, 0, '对话 2 的时间线跟着暗了 —— editingId 没按标签筛')
  eq((await composerState()).value, '', '对话 2 的输入框里出现了对话 1 的原文')

  await page.locator('.tabbar .tab', { hasText: '对话 1' }).first().click()
  await sleep(300)
  eq(await visible('.qedit-bar'), 1, '切回来之后改写态没了 —— 切个标签就把人改到一半的东西丢了')
  eq((await composerState()).value, '把首页那张图换掉', '切回来之后输入框里的原文没了')
})

// ── ⑤ 取消改写 ────────────────────────────────────────────────────────────────
group('⑤ 取消改写')

await check('QE6', '点「取消改写」:压暗、提示条、输入框里填回去的原文一起清掉', async () => {
  await page.locator('.qedit-bar__x').click()
  await sleep(300)
  eq(await visible('.qedit-bar'), 0, '提示条没收掉')
  const m = await dimMap()
  eq(m.filter((s) => s.dim || s.editing).length, 0, '改写态撤了,压暗却还留在时间线上')
  // 明确"不改了"就该把填回去的原文一起收掉 —— 留着反而像是没取消干净。
  eq((await composerState()).value, '', '取消改写之后输入框里的原文还留着')
})

// ── ⑥ 发送被拦下:先摊开文件清单 ──────────────────────────────────────────────
group('⑥ 改写态下的「发送」不是发送')

/** 时间线上此刻有几条提问 —— 「有没有真的发出去」就看它。 */
const questions = () => page.locator(`${LOG_SEL} .msg--user`).count()

await check('QE7', '★ 按发送出的是确认页,时间线上不多一条提问', async () => {
  await clickPencil(3) // 换第二条,顺带验一次 setInput 会覆盖上一次留下的字
  await sleep(300)
  eq((await composerState()).value, '换成 hero-v2.png', '第二次点 ✎ 没把输入框里的旧文本换掉')
  const before = await questions()
  await page.locator('.pane__footer:visible .composer__send').click()
  await page.waitForSelector('.qedit-confirm', { timeout: 4000 })
  await sleep(400)
  eq(await questions(), before, '按下发送真的把话发出去了 —— 分叉和回退绕过了确认这一步')
  eq(await visible('.qedit-bar'), 0, '确认页摊开了,提示条却还并排占着一行')
  const c = await page.evaluate(() => {
    const box = document.querySelector('.qedit-confirm')
    return {
      // 复用 ↩ 菜单那张确认页的整套类名 —— 「要回退这些文件」在这个应用里只该有一种长相。
      reuses: !!box?.querySelector('.rewind__confirm'),
      head: box?.querySelector('.rewind__confirm-head')?.textContent ?? '',
      btns: Array.from(box?.querySelectorAll('.rewind__actions .btn') ?? []).map((b) => b.textContent.trim()),
      focusedInside: !!document.activeElement?.closest('.qedit-confirm'),
      modal: !!box?.closest('[role="dialog"]')
    }
  })
  ok(c.reuses, '确认页没复用 .rewind__confirm —— 又造了第二套"要回退这些文件"的 UI')
  ok(c.head.includes('新建一个分支对话'), `确认页没说清会分叉:「${c.head}」`)
  eq(c.btns.length, 2, '确认页上不是「取消 / 重新提问」两颗键')
  eq(c.btns[0], '取消', '第一颗不是取消')
  ok(c.focusedInside, '焦点没接到确认页上 —— 人得用鼠标去够那颗主按钮')
  ok(!c.modal, '确认页被做成了模态 —— 这一步没有任何东西在等,人应该能滚上去再看一眼原文')
})

await check('QE8', '★ Esc 只收确认页,不撤改写态', async () => {
  await page.keyboard.press('Escape')
  await sleep(350)
  eq(await page.locator('.qedit-confirm').count(), 0, 'Esc 没收掉确认页 —— INLINE 那一档没登记上,或者被更外的一层先吃了')
  // 一记 Esc 同时干掉两层的话,人看到的是"我刚填回来的原文连同改写意图一起没了",
  // 而它并不可撤销 —— 所以改写态必须还在。
  eq(await visible('.qedit-bar'), 1, 'Esc 把改写态也一起撤了 —— 那是「取消改写」那颗按钮的事')
  eq((await composerState()).value, '换成 hero-v2.png', 'Esc 把输入框里的字也清了')
  const m = await dimMap()
  ok(
    m.some((s) => s.editing),
    'Esc 之后高亮和压暗没了 —— 改写态实际上被撤掉了,只是提示条还画着'
  )
})

// ── ⑦ 分叉失败时的落点 ────────────────────────────────────────────────────────
group('⑦ 分叉失败:那段字是唯一的副本')

await check('QE9', '★ 确认后 fork 失败 —— 输入框不清空,时间线上留一句人话', async () => {
  const before = await questions()
  await page.locator('.pane__footer:visible .composer__send').click()
  await page.waitForSelector('.qedit-confirm', { timeout: 4000 })
  await sleep(400)
  // 种子里的会话在主进程没有 SDK session ⇒ agent:fork 必定返回 ok:false。
  await page.locator('.qedit-confirm .rewind__actions .btn:not(.btn--ghost)').click()
  await sleep(600)
  eq(await page.locator('.qedit-confirm').count(), 0, '按完「重新提问」确认页还摊着')
  eq(await questions(), before, '分叉失败了,却还是往时间线上塞了一条提问')
  eq((await composerState()).value, '换成 hero-v2.png', '★ 分叉失败却把输入框清空了 —— 人改写的那段字是唯一的副本,没了就是没了')
  const said = await page.evaluate((sel) => document.querySelector(sel)?.textContent ?? '', LOG_SEL)
  ok(said.includes('进度点'), '分叉失败之后时间线上一句话都没有 —— 人只会以为自己没点中那颗按钮')
  // 失败不撤改写态:人可以原地再按一次(比如等会话恢复之后)。
  eq(await visible('.qedit-bar'), 1, '分叉失败把改写态也撤了 —— 想重试得从头再点一次 ✎')
})

await app.close()
process.exit(report() ? 0 : 1)
