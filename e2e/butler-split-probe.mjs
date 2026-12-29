// 秘书面板「看板 ↔ 对话」的高度 —— **零 token**。
//
// 2026-08-12 整个换了判据。原先这里测的是**分账**:用户 2026-08-05 报「会话区域被压到特别小」,
// 于是定了「对话不低于面板整高的 40%」,靠 `--butler-chat-share` + `--butler-chrome` + 看板的
// max-height 公式实现,BS1/BS3/BS4 都在量那条比例(`shareOk`)。
//
// 现在对话改成了底部抽屉(`.butler-drawer__sheet`):看板态下对话是
// 一条 56px 的 bar,对话态下看板收成 0 —— **同屏一次只有一块在争高度,没有可分的账**。
// 那三个变量/公式已从 styles.css 删除,再量 40% 就是量一个不存在的东西,所以 shareOk 一并删掉。
//
// 换成量这五件真正撑着新结构的事:
//   BS1 对话态:看板真的让到 0,对话吃掉除固定件之外的全部,而且自己能滚(不是被切掉)。
//   BS2 话少时:面板按内容矮下来(这条从旧版留下来,判据加严 —— 旧版只要求"没顶到上限")。
//   BS3 看板态:那条 bar 恒 56,**不跟着看板一起被压**(它是固定件;写成 flex:0 1 auto 时实测
//       被压到 43.2,抓手和里面那个输入框跟着切掉一截)。顺带钉死"bar 里是**真**输入框"。
//   BS4 最矮窗口:输入区不被 overflow:hidden 切出卡外(旧版这条保留,只去掉 40% 那半)。
//   BS5 两条定稿的自动化:分级 Esc(先收对话、再关面板,**且不清空输入框**)+ 发送即展开。
//   BS7 回车的两种身份(2026-08-13):空着按 = 开合键,打了字按 = 只发送(展开态不许顺手收起)。
// ⚠️ 段间清理用 `rmTemp` 不是裸 `rmSync`:这支一支里起 7 次应用,上一段的 profile 常被
//    活得比 app.close() 长的 CLI 子进程占着,macOS 上会抛 EACCES —— 抛在 E 段(313 行)那次
//    把已经绿的 BS1–BS5 连同没跑的 BS6/BS7 一起判成了红。理由全文见 cleanup.mjs 的 rmTemp。
import { rmTemp } from './cleanup.mjs'
import {
  launchApp,
  butlerPage,
  check,
  group,
  report,
  ok,
  eq,
  until,
  pushAgentEvent,
  openDrawer,
  settleAnimations,
  sleep
} from './harness.mjs'
import { butler, gatewayAccounts, modelConfig, laterToday, noAttention, tasks } from './seeds.mjs'

const BUTLER_RUN = '__butler__'

/** 看板灌满用的种子:8 条 90 分钟内到期的待办 + 提前 120 分钟预警 ⇒ 8 行「需要你关注」。 */
const loadedSeed = () => ({
  'model-config.json': modelConfig(),
  'accounts.json': gatewayAccounts(),
  'butler.json': butler({
    // taskLeadMin 默认 0(到期那一刻 tasks-scheduler 才提醒),这里显式开大才生得出多条预警。
    attention: { autoOpen: true, meetingLeadMin: 10, taskLeadMin: 120, larkStaleMin: 0 }
  }),
  'tasks.json': tasks({
    tasks: Array.from({ length: 8 }, (_, i) => ({
      id: `t-load-${i}`,
      title: `看板灌满用的第 ${i + 1} 件事`,
      state: 'TODO',
      tags: [],
      recurrence: null,
      createdAt: new Date(Date.now() - 86_400_000).toISOString(),
      scheduled: laterToday(10 + i * 8),
      source: { kind: 'manual' }
    }))
  })
})

const geometry = (page) =>
  page.evaluate(async () => {
    const card = document.querySelector('.butler-drawer')
    // 滑入动画(butler-summon 的 scale(0.9)→1)+ 开合过渡都跑完再量,否则量到的是中间态。
    //
    // ⚠️ 这段和 harness 的 `settleAnimations()` 是**同一件事**(那个 helper 就是从这里抽的)。
    //    这里刻意保留内联版本:等待和量测在同一个 evaluate 里是**原子**的,换成 helper 就是
    //    两次往返,中间给"等完了又起一条新动画"留了缝。改这里的判据时把那边一起改。
    //
    // ⚠️ 两处**都是有代价换来的**:
    //  ① `subtree: true` —— 开合的过渡长在**后代**上(`__sheet` / `__info` / `__badges`),
    //     不带 subtree 的 `getAnimations()` 只返回卡自己那一个,于是这一等等了个寂寞。
    //     2026-08-12 展开从 .26s 放慢到 2s 之后这个洞才现形:BS1/BS4/BS5 量在动画中途,
    //     看板还没让到 0,报出来像"看板不让位"这种功能 bug(实测 info 应为 0、量到 489.5)。
    //  ② 只等**时间轴上**的、有限次的那些。两类必须滤掉,它们的 `finished` 永远不 resolve,
    //     不滤就是整条探针挂死在这里(实测挂了 15 分钟没动):
    //       · 无限循环 —— 办事时输入区那条扫光 `butler-seam-flow` 是 infinite;
    //       · **滚动驱动** —— 抽屉的滚动阴影伪元素挂着 `animation-timeline: scroll(nearest)`,
    //         它按滚动进度走、根本没有"结束"这回事,而 iterations 读出来是 1,只滤 Infinity
    //         拦不住它。判据用时间轴本身:`a.timeline === document.timeline`。
    await Promise.all(
      card
        .getAnimations({ subtree: true })
        .filter((a) => a.timeline === document.timeline && a.effect?.getComputedTiming().iterations !== Infinity)
        .map((a) => a.finished.catch(() => {}))
    )
    const box = (sel) => {
      const el = document.querySelector(sel)
      return el ? Math.round(el.getBoundingClientRect().height * 10) / 10 : 0
    }
    const chat = document.querySelector('.butler-drawer__chat')
    const info = document.querySelector('.butler-drawer__info')
    // ⚠️ Stage 3e(2026-10-01)之后这个 evaluate 跑在秘书自己的独立 WebContentsView 文档里——
    //    那份文档的 `innerHeight` 是被自己内容反过来撑出来的(ResizeObserver → reportSize →
    //    recompute(),见 butler-view-vwvh-deadlock 的死锁说明),不是主窗口真实可用高度。
    //    `--butler-vh-ref` 才是主窗口真高度(hostSize IPC 同步进来的),styles.css 的
    //    `--butler-h` 本身也是拿它算的——和 offline.mjs 的 H2 是同一类误判,同一个修法。
    const vhRef = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--butler-vh-ref')) || innerHeight
    // ⚠️ Stage 3e(2026-10-01)起 `.butler-drawer` 自己的 CSS `top` 恒为 0(卡贴死独立 view
    //    的左上角,见 styles.css:2840 头注)——真正两态的顶边偏移挪进了 `--butler-top`
    //    这个变量(58/77px,由 `:root[data-toolbar=...]` 驱动),只在 `--butler-h` 的 calc
    //    里被引用。继续读 `getComputedStyle(card).top` 会恒得 0,cap 因此被多算出整整 58px
    //    (真机探针 BS1/BS3 抓到:card 到了真实上限但算出来的 cap 比它还大,判成"没顶到上限")。
    const butlerTop = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--butler-top')) || 0
    return {
      card: Math.round(card.getBoundingClientRect().height * 10) / 10,
      head: box('.butler-drawer__head'),
      badges: box('.butler-drawer__badges'),
      info: box('.butler-drawer__info'),
      sheet: box('.butler-drawer__sheet'),
      sheetbar: box('.butler-drawer__sheetbar'),
      chat: box('.butler-drawer__chat'),
      composer: box('.butler-drawer__composer'),
      infoOverflow: info ? info.scrollHeight - info.clientHeight : -1,
      chatOverflow: chat ? chat.scrollHeight - chat.clientHeight : -1,
      // styles.css 的 --butler-h。顶边是两态的(工具条打开时 58→77),所以这里跟 --butler-h
      // 同一个式子算,别写死 96 —— 写死的话工具条一开这个数就整整差 19。
      cap: Math.min(920, vhRef - 38 - butlerTop),
      innerH: Math.round(vhRef),
      isChat: card.classList.contains('is-chat'),
      attn: document.querySelectorAll('.butler__attn-row').length
    }
  })

/** 展开对话抽屉(点收起态 bar 上的抓手)。展开态没有抓手可点,所以只在收起态调。 */
const expandChat = async (page) => {
  await page.locator('.butler-drawer__grip').click()
  await page.waitForSelector('.butler-drawer.is-chat', { timeout: 5_000 })
  await settleAnimations(page, '.butler-drawer')
}

const flood = async (app, n) => {
  for (let i = 0; i < n; i++) {
    const base = { kind: 'tool', runId: BUTLER_RUN, toolUseId: `bs-${i}`, tool: 'Bash' }
    await pushAgentEvent(app, { ...base, status: 'start', label: `查空闲会议室 ${i}…` })
    await pushAgentEvent(app, { ...base, status: 'done', label: `查空闲会议室 ${i}`, output: 'ok' })
  }
}

group('助理面板 · 看板/对话 的高度')

const A = await launchApp({ seed: loadedSeed() })

await check('BS1', '对话态:看板让到 0,对话吃掉除固定件外的全部,而且自己能滚', async () => {
  // 到期预警会让抽屉自己弹开(autoOpen),不用点头像。`.butler-drawer` 活在秘书自己的
  // 独立 WebContentsView 文档里(Stage 3e),量它得用 butlerPage() 拿到的那个 page。
  const bp = await butlerPage(A.app, { timeout: 45_000 })
  await bp.waitForSelector('.butler-drawer.is-open', { timeout: 45_000 })
  await bp.waitForSelector('.butler__attn-row', { timeout: 10_000 })
  await flood(A.app, 24)
  await expandChat(bp)

  const g = await until(
    async () => {
      const m = await geometry(bp)
      return m.isChat && m.chatOverflow > 40 ? m : null
    },
    { timeout: 15_000, label: '进对话态且对话灌到能滚' }
  )

  console.log('   ', JSON.stringify(g))
  eq(g.info, 0, '对话态下看板的高度(必须整个让位,padding 也要归零)')
  ok(g.card >= g.cap - 1, `面板已到高度上限(实际 ${g.card} / 上限 ${g.cap})`)
  // 对话态的固定件:面板头 + 徽章行 28 + bar 35 + 输入区。剩下全归对话。
  const fixed = g.head + g.badges + g.sheetbar + g.composer
  ok(
    Math.abs(g.chat - (g.card - fixed)) <= 1,
    `对话 = 面板 − 固定件(实际 ${g.chat},算出来 ${Math.round((g.card - fixed) * 10) / 10} = ${g.card} − ${fixed})`
  )
  ok(g.chat / g.card > 0.7, `对话占面板整高的比例(实际 ${((g.chat / g.card) * 100).toFixed(1)}%,该压倒性地多)`)
  eq(g.sheetbar, 35, '展开态 bar 的高度(它此刻兼任「刚才聊到」节头)')
  eq(g.badges, 28, '对话态下徽章行的高度(看板收走了,它是看板的索引)')
  // 被压时消息不该跟着被压扁 —— `.butler__sec` 的 flex:none 就是防这个(见 styles.css 那段 ⚠️)。
  ok(g.chatOverflow > 40, `对话内容溢出后自己滚(溢出 ${g.chatOverflow}px,不是被切掉)`)
})

await A.app.close()
rmTemp(A.profile)

// ② 话少时:面板必须**自己矮下来**。
//    旧版这条只要求"没顶到上限";删掉 `__chat` 的 min-height: 150px 之后要求可以严得多 ——
//    面板高度就是内容的和,不再有任何东西凭空撑着它。
{
  const B = await launchApp({ seed: { ...loadedSeed(), 'butler.json': noAttention() } })
  await check('BS2', '话少时:面板按内容矮下来,对话区不被撑出一片空白', async () => {
    await openDrawer(B.app, B.page)
    const bp = await butlerPage(B.app)
    await bp.waitForSelector('.butler-drawer.is-open', { state: 'attached', timeout: 5_000 })
    // ⚠️ 这里原先测的是**空对话**,现在测「只有一句话」—— 不是判据放松了,是那一态从 UI 上
    //    **拉不开了**:2026-08-12 定稿「没有历史消息就不长抓手」(空对话拉开只能看到一句
    //    引导语),而收起态的 bar 是个 div、点它不展开。于是空对话的展开态没有任何用户路径
    //    能到达,再测它就是在测一个用户永远看不到的状态。要测的那条不变量("话少 ⇒ 面板
    //    自己矮下来,对话区不被撑出空白")一句话照样钉得住。
    await pushAgentEvent(B.app, { kind: 'assistant-text', runId: BUTLER_RUN, text: '好的。' })
    await bp.waitForSelector('.butler-drawer__grip', { timeout: 5_000 })
    await expandChat(bp)
    await sleep(200)
    const g = await geometry(bp)
    console.log('   ', JSON.stringify(g))
    // 旧判据是 `card < cap - 20`。现在没有 min-height 撑着,话少时面板该矮得多。
    ok(g.card < g.cap * 0.6, `话少时的面板高度(实际 ${g.card},上限 ${g.cap} —— 该远低于它)`)
    ok(g.chat <= 90, `话少时对话区只有那一句那么高(实际 ${g.chat};旧版这里被 min-height 撑到 150)`)
    eq(g.chatOverflow, 0, '一句话不该有溢出')
  })
  await B.app.close()
  rmTemp(B.profile)
}

// ③ 看板态:那条 bar 是**固定件**,看板再长也不许压它。
//    这条钉的是一个真摔过的坑:`.butler-drawer__sheet` 写成 `flex: 0 1 auto` 时,看板一长、
//    面板顶到上限,看板和 bar 会一起 shrink —— 实测 bar 被压到 43.2(该是 56),抓手和里面
//    那个输入框跟着被切掉一截。收起态必须是 flex: none。
{
  const C = await launchApp({ seed: loadedSeed() })
  await check('BS3', '看板态:看板灌满顶到上限时,那条 bar 仍是 56(不跟着被压)', async () => {
    const bp = await butlerPage(C.app, { timeout: 45_000 })
    await bp.waitForSelector('.butler-drawer.is-open', { timeout: 45_000 })
    await bp.waitForSelector('.butler__attn-row', { timeout: 10_000 })
    const g = await until(
      async () => {
        const m = await geometry(bp)
        return !m.isChat && m.card >= m.cap - 1 && m.infoOverflow > 0 ? m : null
      },
      { timeout: 15_000, label: '看板态、面板顶到上限、看板已经在滚' }
    )
    console.log('   ', JSON.stringify(g))
    eq(g.sheet, 56, '收起态 sheet 的高度')
    eq(g.sheetbar, 56, '收起态 bar 的高度(被压的话抓手和输入框会被切)')
    eq(g.badges, 0, '看板态下徽章行收到 0(看板就在眼前,不需要索引)')
    // 面板 = 头 + 看板 + bar,看板吃掉剩下的全部。
    ok(
      Math.abs(g.info - (g.card - g.head - g.sheet)) <= 1,
      `看板 = 面板 − 头 − bar(实际 ${g.info},算出来 ${Math.round((g.card - g.head - g.sheet) * 10) / 10})`
    )
    // 收起态那个输入框必须是**真**的 —— 候选 ② 的全部意义就是零额外点击:面板一露面光标
    // 就在这儿,张嘴就能打字。做成"点一下才能打字的样子货"等于把候选 ① 的缺点搬过来。
    const bar = await bp.evaluate(() => {
      const el = document.querySelector('.butler-drawer__barinput')
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { tag: el.tagName, h: Math.round(r.height), w: Math.round(r.width) }
    })
    ok(bar && bar.tag === 'TEXTAREA', `收起态 bar 里是真输入框(实际 ${bar ? bar.tag : '没有'})`)
    ok(bar && bar.h > 20 && bar.w > 200, `那个输入框没被切(实际 ${bar ? `${bar.w}×${bar.h}` : '—'})`)
  })
  await C.app.close()
  rmTemp(C.profile)
}

// ④ 最矮的窗口(index.ts 的 minHeight = 600):`.butler-drawer` 是 overflow: hidden,
//    一溢出就是"输入框没了、没法跟她说话"。
//    ⚠️ 必须先断言窗口**真的**收到了那么矮:旧版第一版写了 460px 并且绿了,而实际窗口卡在
//       minHeight 600 上一动没动 —— 那条断言压根没测到东西(空虚断言)。
{
  const D = await launchApp({ seed: loadedSeed() })
  await check('BS4', '最矮窗口(minHeight 600):输入区不被切出卡外', async () => {
    const bp = await butlerPage(D.app, { timeout: 45_000 })
    await bp.waitForSelector('.butler-drawer.is-open', { timeout: 45_000 })
    await bp.waitForSelector('.butler__attn-row', { timeout: 10_000 })
    await flood(D.app, 24)
    await expandChat(bp)
    await D.app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0]
      w.setBounds({ ...w.getBounds(), height: 600 })
    })
    const g = await until(
      async () => {
        const m = await geometry(bp)
        return m.innerH === 600 && m.isChat && m.chatOverflow > 40 ? m : null
      },
      { timeout: 10_000, label: '窗口收到 600px 且仍在对话态' }
    )
    const inside = await bp.evaluate(() => {
      const card = document.querySelector('.butler-drawer').getBoundingClientRect()
      const c = document.querySelector('.butler-drawer__composer').getBoundingClientRect()
      const b = document.querySelector('.butler-drawer__sheetbar').getBoundingClientRect()
      return {
        over: Math.round(c.bottom - card.bottom),
        composer: Math.round(c.height),
        bar: Math.round(b.height)
      }
    })
    console.log('   ', JSON.stringify({ ...g, ...inside }))
    // 这一条就是防上面那种空虚断言:窗口没真收下去,后面几句都没意义。
    // 原来钉的是 cap === 504(= 100vh − 96)。顶边拆成两态之后 504 只在工具条收起时成立,
    // 而这条断言的本意是「窗口真的收下去了」,直接量 innerHeight 更贴,也不受工具条影响。
    eq(g.innerH, 600, '窗口真的收到了 600px')
    ok(inside.over <= 1, `输入区下沿不该超出卡片(超出 ${inside.over}px)`)
    ok(inside.composer >= 40, `输入区还有完整高度(实际 ${inside.composer}px)`)
    eq(inside.bar, 35, '最矮窗口里 bar 仍是展开态的 35(固定件不许被压)')
    ok(g.chat > 60, `挤到这一档,对话仍留得住几行(实际 ${g.chat}px)`)
  })
  await D.app.close()
  rmTemp(D.profile)
}

// ⑤ 两条定稿的自动化(2026-08-12)。
//    分级 Esc 的第三条最要紧:**不清空输入框**。用户原话「我更习惯 esc 是退出的逻辑」——
//    Esc 一旦兼职清空,想退出的那一下就会顺手毁掉刚打的一段话。
{
  const E = await launchApp({ seed: { ...loadedSeed(), 'butler.json': noAttention() } })
  await check('BS5', '分级 Esc(先收对话、再关面板,且不清空输入)+ 发送即展开', async () => {
    await openDrawer(E.app, E.page)
    const bp = await butlerPage(E.app)
    await bp.waitForSelector('.butler-drawer.is-open', { state: 'attached', timeout: 5_000 })

    // 打开时是**看板态** —— 候选 ② 让说话零额外点击(光标已经在 bar 的输入框里),
    // 所以不必默认展开对话把她摆出来的简报/今天/待裁决藏起来。
    let m = await geometry(bp)
    ok(!m.isChat, '面板打开时进看板态')
    ok(m.info > 0, `看板可见(实际 ${m.info}px)`)

    // 在收起态那条 bar 里打字,发送 ⇒ 消息发出去 + 抽屉自己拉开(发送即展开)。
    // 发送键跟随「设置→快捷键」,默认是 `enter`(store.ts 的 DEFAULT_KEYS)—— 别写死 ⌘Enter。
    await bp.locator('.butler-drawer__barinput').fill('这句是 e2e 打的')
    await bp.locator('.butler-drawer__barinput').press('Enter')
    await bp.waitForSelector('.butler-drawer.is-chat', { timeout: 5_000 })
    await sleep(400)
    m = await geometry(bp)
    ok(m.isChat, '发送之后抽屉自己展开了')
    eq(m.info, 0, '展开之后看板让位')
    const sent = await bp.evaluate(
      () => document.querySelector('.butler-drawer__chat')?.textContent?.includes('这句是 e2e 打的') ?? false
    )
    ok(sent, '刚打的那句进了对话')

    // 展开态往输入框里放一段草稿,然后 Esc:只收对话,字要还在。
    // ⚠️ Esc 必须发给 bp(秘书自己的 WebContentsView),不是 E.page(主窗口)——
    //    Playwright 的 keyboard.press 走 CDP 直送目标自己的 webContents,输入框的焦点
    //    这会儿就在 bp 里,发给 E.page 等于对着一个没有任何输入焦点的文档按键,
    //    cancel-stack 的 Esc 处理器压根收不到这个事件,表现成"抽屉死活收不起来"。
    await bp.locator('.butler-drawer__composer .butler__input').fill('别把我清掉')
    await bp.keyboard.press('Escape')
    await sleep(360)
    m = await geometry(bp)
    ok(!m.isChat, 'Esc ①:对话抽屉收起')
    ok(await bp.locator('.butler-drawer.is-open').count(), 'Esc ①:面板还在(没有一下关到底)')
    const kept = await bp.evaluate(() => document.querySelector('.butler-drawer__barinput')?.value ?? '')
    eq(kept, '别把我清掉', 'Esc 不清空输入框(收起后草稿原样出现在 bar 的输入框里)')

    // 再按一次才关面板。
    await bp.keyboard.press('Escape')
    await sleep(300)
    const closed = await bp.evaluate(() =>
      document.querySelector('.butler-drawer').classList.contains('is-hidden')
    )
    ok(closed, 'Esc ②:面板关掉')
  })
  await E.app.close()
  rmTemp(E.profile)
}

// ⑥ 收起态那条 bar 的**成分与可见性**(2026-08-12 用户报的两件事,一并钉死)。
//
//    用户报的是「打开后没有展开手柄,可是明明有历史消息」和「Esc 收回来有手柄、却没有了录音
//    按钮」。查下来是**同一个根因**:收起态下 `__chat`/`__composer` 还在 DOM 里、只是被 sheet
//    的 56px 裁掉,而当时有一个 effect 在打开抽屉时 focus 展开态那个输入框 —— 对被裁掉的后代
//    调 focus(),浏览器会把 `overflow: hidden` 的裁剪容器**滚下去**把它露出来。实测 sheet 在
//    513–569,bar 被顶到 455–511:56px 的窗口里露出来的是展开态输入区。于是抓手(长在 bar 上)
//    消失、而那颗球(长在输入区里)出现 —— 两个现象都是"你看到的根本不是那条 bar"。
//
//    所以这里量的是三件事,缺一件都会让这一幕原样回来:
//      · bar 的顶边必须和 sheet 的顶边**齐平**、sheet 没有被滚过 ⇒ 露出来的确实是 bar;
//      · 有历史 ⇒ 有抓手,没历史 ⇒ 没有(定稿:空对话拉开只能看到一句引导语);
//      · 两态都有语音球,且球在 bar **里面**(用户:「与无消息的折叠状态完全一致,只是多了个手柄」)。
{
  const F = await launchApp({ seed: { ...loadedSeed(), 'butler.json': noAttention() } })
  const barShape = (page) =>
    page.evaluate(() => {
      const sheet = document.querySelector('.butler-drawer__sheet')
      const bar = document.querySelector('.butler-drawer__sheetbar')
      const orb = document.querySelector('.butler-orb')
      return {
        grip: !!document.querySelector('.butler-drawer__grip'),
        input: !!bar?.querySelector('.butler-drawer__barinput'),
        orbInBar: !!(orb && bar?.contains(orb)),
        orbCount: document.querySelectorAll('.butler-orb').length,
        // 0 = bar 就是露出来的那一行;负数 = bar 被顶到裁剪线以上(那一幕)。
        //
        // ⚠️ 必须减掉 sheet 的 **border-top**(styles.css:3008,1px,和这只抽屉同一次改动
        //    fe1e37e 引进来的)。getBoundingClientRect 给的是**边框盒**,而 bar 作为第一个
        //    子元素从内容框开始排 —— 两者天生差一个边框宽,这个数**永远是 1、从来不是 0**。
        //    BS6 那两条 `eq(offset, 0)` 因此从写下那天起就红着(它下面那段 ②③ 的注释里
        //    2026-08-13 记过"刚打开 offset 就是 1",当时绕开了没查根因)。减掉边框之后
        //    这个 0 才真的表示"bar 的顶边贴着 sheet 的内容顶边",也就是它本来要说的那件事。
        offset:
          bar && sheet
            ? Math.round(
                bar.getBoundingClientRect().top -
                  sheet.getBoundingClientRect().top -
                  parseFloat(getComputedStyle(sheet).borderTopWidth || '0')
              )
            : null,
        scrolled: sheet ? Math.round(sheet.scrollTop) : -1
      }
    })

  await check('BS6', '收起态露出来的确实是那条 bar:没历史只少一条抓手,球一直在', async () => {
    await openDrawer(F.app, F.page)
    const bp = await butlerPage(F.app)
    await bp.waitForSelector('.butler-drawer.is-open', { state: 'attached', timeout: 5_000 })
    await sleep(400)

    const empty = await barShape(bp)
    console.log('    没历史:', JSON.stringify(empty))
    ok(!empty.grip, '空对话没有抓手(拉开只能看到一句引导语)')
    ok(empty.input, '空对话时 bar 里有真输入框')
    ok(empty.orbInBar, '空对话时语音球长在 bar 里')
    eq(empty.orbCount, 1, '全 DOM 只有一颗语音球(两处都挂 = 读屏念两遍、e2e 撞上被裁掉的那颗)')
    eq(empty.offset, 0, 'bar 的顶边与 sheet 齐平(露出来的就是 bar 本身)')
    eq(empty.scrolled, 0, 'sheet 没有被滚过(被滚过 = 露出来的是展开态输入区)')

    // 有历史:再打开一次(用户原话的那一幕是「打开后」),该多出一条抓手,别的一模一样。
    await pushAgentEvent(F.app, { kind: 'assistant-text', runId: BUTLER_RUN, text: '好的。' })
    await bp.waitForSelector('.butler-drawer__grip', { timeout: 5_000 })
    await bp.keyboard.press('Escape')
    await sleep(300)
    await openDrawer(F.app, F.page)
    await sleep(500)

    const loaded = await barShape(bp)
    console.log('    有历史:', JSON.stringify(loaded))
    ok(loaded.grip, '有历史消息 ⇒ 收起态有抓手')
    ok(loaded.input, '有历史时 bar 里仍是真输入框')
    ok(loaded.orbInBar, '有历史时语音球仍在 bar 里(和没历史那一态完全一致)')
    eq(loaded.orbCount, 1, '仍然只有一颗球')
    eq(loaded.offset, 0, 'bar 的顶边与 sheet 齐平 —— 抓手看得见,靠的就是这一条')
    eq(loaded.scrolled, 0, 'sheet 仍然没有被滚过')
  })
  await F.app.close()
  rmTemp(F.profile)
}

// ⑦ 空输入下的回车 = 开合键(2026-08-13 用户要求)。
//
//    分流的判据是"输入框里有没有东西",两半各自的落点必须都钉住:
//      · 空 + 收起 ⇒ 展开(键盘版的抓手,连空对话也能开 —— 抓手那条"没历史不长"的规矩
//        只管鼠标,键盘是明确动作);
//      · 空 + 展开 ⇒ 收起,而且**焦点要交回 bar 里那个输入框**。这一条是这段的重点:展开态
//        那个 textarea 收起后仍挂在 DOM 里、只是被 sheet 的 56px 裁掉,焦点留在它身上会把
//        裁剪容器滚下去 —— 就是 BS6 那一幕(bar 被顶出可视区)。
//        ⚠️ 这里量的是**按键前后的差**,不是 BS6 那个绝对的 `offset === 0`:2026-08-13 实测
//           刚打开时 offset 就已经是 1(BS6 因此也红着,那条与本段无关、红在第一段),拿绝对值
//           当判据只会把那条既有偏差再抄一遍。而这段要钉的本来就是"走这条路不会把 bar 顶出去",
//           那是一个 56px 量级的位移 —— 用差值判,既避开 1px 的既有噪音,也照样抓得住它。
//      · 非空 + 展开 ⇒ **只发送,不收起**。你刚问出去一句,把答案所在的那块收走是反的。
{
  const G = await launchApp({ seed: { ...loadedSeed(), 'butler.json': noAttention() } })
  const focusCls = (page) =>
    page.evaluate(() => {
      const el = document.activeElement
      const v = el ? el.className || '' : ''
      return /butler__input|butler-drawer__barinput/.test(v) ? v : `(其它:${el?.tagName ?? 'null'})`
    })
  const barOffset = (page) =>
    page.evaluate(() => {
      const sheet = document.querySelector('.butler-drawer__sheet')
      const bar = document.querySelector('.butler-drawer__sheetbar')
      return {
        top: Math.round(bar.getBoundingClientRect().top - sheet.getBoundingClientRect().top),
        scrolled: Math.round(sheet.scrollTop)
      }
    })
  await check('BS7', '空回车开合、有字回车只发送', async () => {
    await openDrawer(G.app, G.page)
    const bp = await butlerPage(G.app)
    await bp.waitForSelector('.butler-drawer.is-open', { state: 'attached', timeout: 5_000 })
    await sleep(400)

    // ① 空 + 收起 ⇒ 展开。此刻对话还是空的(连抓手都没有),键盘照样开得动。
    let m = await geometry(bp)
    ok(!m.isChat, '起点是看板态')
    const before = await barOffset(bp) // 一次都没按过的收起态 —— 后面拿它当基准
    await bp.locator('.butler-drawer__barinput').press('Enter')
    await bp.waitForSelector('.butler-drawer.is-chat', { timeout: 5_000 })
    await sleep(400)
    m = await geometry(bp)
    ok(m.isChat, '空输入回车 ①:抽屉展开')
    eq(
      await bp.evaluate(() => document.querySelectorAll('.butler__msg--user').length),
      0,
      '空输入回车没有发出一条空消息'
    )

    // ② 空 + 展开 ⇒ 收起,焦点回 bar,而且 sheet 没被滚过(BS6 那一幕不许借这条路回来)。
    await bp.locator('.butler-drawer__composer .butler__input').press('Enter')
    await bp.waitForSelector('.butler-drawer.is-open:not(.is-chat)', { timeout: 5_000 })
    await sleep(400)
    m = await geometry(bp)
    ok(!m.isChat, '空输入回车 ②:抽屉收起')
    const cls = await focusCls(bp)
    ok(/barinput/.test(cls), `收起后焦点落回 bar 那个框(实际「${cls}」)`)
    const after = await barOffset(bp)
    eq(after.top, before.top, `收起后 bar 还在原来那一行(按键前 ${before.top} → 按键后 ${after.top})`)
    eq(after.scrolled, before.scrolled, 'sheet 没有被多滚一下(滚了 = 焦点留在被裁掉的那个框上)')

    // ③ 非空 + 展开 ⇒ 只发送,抽屉留在展开态。
    await bp.locator('.butler-drawer__barinput').press('Enter') // 先回到展开态
    await bp.waitForSelector('.butler-drawer.is-chat', { timeout: 5_000 })
    await sleep(400)
    await bp.locator('.butler-drawer__composer .butler__input').fill('展开态发的这句')
    await bp.locator('.butler-drawer__composer .butler__input').press('Enter')
    await sleep(400)
    m = await geometry(bp)
    ok(m.isChat, '有字回车:发完仍是展开态(不许顺手收起)')
    const landed = await bp.evaluate(
      () => document.querySelector('.butler-drawer__chat')?.textContent?.includes('展开态发的这句') ?? false
    )
    ok(landed, '那句进了对话')
  })
  await G.app.close()
  rmTemp(G.profile)
}

process.exit(report() ? 0 : 1)
