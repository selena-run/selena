// 权限卡内联化(设计文档 B 组)的专项验收 —— 在**真实应用**里。
//
// 从前它是 `.perm-overlay`:铺满窗口的模态,进 `modalUp` 那本让位税账本 —— 弹一张卡,
// 秘书抽屉整个 display:none、原生预览被拆掉。批准一次权限 = 界面抖一次。
// 现在它长在会话 `.chat__log` 的末尾(`.perm-inline`),是一段普通内容。
//
// 为什么非要真跑(单测覆盖不到的):
//  ① 「抽屉不再让位」是**没有东西发生**的断言 —— 只有把 DOM 真渲染出来才量得到。
//  ② y / n 那几记裸键要走"焦点落在卡上 → data-focus-region → 分层键位表"整条链,
//     链上任何一环(自动聚焦被输入框挡住、冒泡被 .chat__log 抢走)断了,单测都看不见。
//  ③ 合并成一批的判据在 renderer/perm-batch.ts 有单测,但「三条请求最后只画出一张卡」
//     是渲染层的事 —— 那是 `active && batch.length > 0` 那一句在管。
//
// 权限请求是**合成**的(harness 的 pushPermission,主进程本来就是这么推的),所以整条不花
// token、不碰网络。⚠️ 合成的这条在主进程没有对应的 pending,「允许」点下去只是把这边收掉,
// 不会有回执 —— 验的是渲染层这一侧,别拿它当"回答真的送达了"的证据。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/perm-inline-probe.mjs

import { check, eq, group, launchApp, ok, pushPermission, report, sleep, until } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

const P = projects()

// ⚠️ t3 的历史必须**长到把会话区撑出滚动条**:PI13 量的是"卡的下沿有没有被裁在会话区外",
//    而内容装得下一屏时压根没有可滚的余量 ⇒ 那条断言在**未修的代码上也是绿的**(它量
//    getBoundingClientRect,不是 scrollHeight —— 这正是 harness.mjs 文首铁律说的那类失效)。
//    40 条 × 每条两行,比任何窗口尺寸下的会话区都高。
const longLog = Array.from({ length: 40 }, (_, i) => ({
  id: i + 1,
  kind: 'user',
  text: `第 ${i + 1} 条历史提问,写长一点让它换行:把这一段无关紧要的话重复着摆满两行,好让会话区真的滚起来。`
}))

// 三个会话:t2 给「藏起来的标签不许登记 Esc」那条用;t3 是唯一有长历史的那条(见上)。
const { app, page } = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': {
      version: 1,
      tabs: [
        { id: 't1', title: '对话 1', model: '', effort: 'medium', mode: 'default', projectId: 'pA', sessionId: null, log: [] },
        { id: 't2', title: '对话 2', model: '', effort: 'medium', mode: 'default', projectId: 'pA', sessionId: null, log: [] },
        { id: 't3', title: '长历史', model: '', effort: 'medium', mode: 'default', projectId: 'pA', sessionId: null, log: longLog }
      ],
      activeTabId: 't1',
    }
  }
})
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

let seq = 0
/** 推一条权限请求。`file` 给 null = 没有 change 的工具(Bash 那一族)。 */
const send = (file, { runId = 't1', tool = 'Write', danger = 'normal', allowAlways = false } = {}) =>
  pushPermission(app, {
    runId,
    requestId: `probe-perm-${(seq += 1)}`,
    tool,
    title: file ? `写 ${file}` : '跑一条命令',
    summary: file ? `把一行字写进 ${file}` : '在项目目录里跑一条命令',
    danger,
    technical: file ? `Write(${file})` : 'Bash(ls)',
    allowAlways,
    ...(file ? { change: { filePath: file, hunks: [{ oldText: '', newText: 'x\n' }] } } : {})
  })

const cards = () => page.locator('.perm-inline .perm-card')
const waitCard = () => page.waitForSelector('.perm-inline .perm-card', { timeout: 4000 })
/**
 * 等卡把焦点拿走。它要等人停手一秒才拿(typing-heartbeat.ts 的 TYPING_PAUSE_MS),而上一条用例
 * 多半刚按过键 —— 睡一个固定的短觉会随机红。等不到不在这儿抛:让各条自己的断言去说缺了什么。
 */
const waitSeat = () =>
  until(() => page.evaluate(() => !!document.activeElement?.closest('.perm-inline')), { timeout: 2500, interval: 50 }).catch(() => {})
const gone = async () => {
  for (let i = 0; i < 20; i++) {
    if ((await cards().count()) === 0) return true
    await sleep(100)
  }
  return false
}
/** 把当前所有卡答掉,别让它漏给下一条用例。 */
async function clearAll() {
  for (let i = 0; i < 6 && (await cards().count()); i++) {
    await page.locator('.perm-card__actions .btn', { hasText: '拒绝' }).first().click()
    await sleep(150)
  }
  eq(await cards().count(), 0, '收尾没清干净,后面几条会被上一张卡带偏')
}

// ── ① 它到底长在哪儿 ────────────────────────────────────────────────────────
group('① 位置:卡长在时间线里,不是铺满窗口的模态')

await check('PI1', '卡的祖先里有 .chat__log,而且页面上没有它的模态外壳', async () => {
  await send('/p/src/a.ts')
  await waitCard()
  const where = await page.evaluate(() => {
    const card = document.querySelector('.perm-inline .perm-card')
    return {
      inLog: !!card?.closest('.chat__log'),
      // 活跃标签那份 .chat__log 才带 data-focus-region —— 卡必须在**那一份**里,
      // 在藏起来的那份里等于画在了 display:none 底下。
      inActiveLog: card?.closest('.chat__log')?.getAttribute('data-focus-region') === 'chat',
      // 模态外壳还在(设置/通知/登录都用 .perm-overlay),但**不能是这张卡的**。
      asModal: !!document.querySelector('.perm-overlay[aria-label="需要你确认"]'),
      role: card?.parentElement?.getAttribute('role') ?? null,
      region: card?.getAttribute('data-focus-region') ?? null
    }
  })
  ok(where.inLog, '卡不在 .chat__log 里 —— 内联化没生效,或者它又被挪回 App 顶层了')
  ok(where.inActiveLog, '卡在**藏起来的**那份 .chat__log 里(那份是 display:none)')
  ok(!where.asModal, '还存在 role=dialog 的权限模态 —— 模态那条死分支复活了')
  eq(where.role, 'group', '外壳的 role 变了(读屏该把它当一段内容顺着念,不是打断)')
  eq(where.region, 'perm', 'data-focus-region 没挂在卡上 —— 裸键 y/n 会落到 chat 层去')
  await clearAll()
})

// ── ② 让位税:这是 B 组最大的一笔收益 ─────────────────────────────────────────
group('② 让位税:卡开着时助理抽屉不再被请下去')

await check('PI2', '抽屉开着 + 卡弹出来,抽屉仍然是显示的', async () => {
  // Stage 3e 起 `.butler-drawer` 活在独立的 WebContentsView 里,这份主窗口文档里查不到它的
  // computed style 了 —— 这条只验"显示/让位"这个状态,改用同步到 <html data-butler-state>
  // 的状态位代理就够(驱动可见性的就是同一个 butlerShown 布尔值)。
  await page.locator('.titlebar__butler-btn').click()
  await page.waitForSelector('html[data-butler-state="open"]', { timeout: 5000 })
  await sleep(300)
  const before = await page.evaluate(() => document.documentElement.dataset.butlerState)
  ok(before === 'open', `抽屉一开就是 ${before} —— 这条的前提就不成立,先修抽屉`)

  await send('/p/src/b.ts')
  await waitCard()
  await sleep(300)
  const after = await page.evaluate(() => document.documentElement.dataset.butlerState)
  eq(
    after,
    before,
    '弹一张权限卡把助理抽屉请下去了 —— `permHeld` 又被加回 modalUp 那份名单里了(App.tsx 的 modalUp)'
  )
  await clearAll()
  await page.locator('.titlebar__butler-btn').click()
  await sleep(300)
})

// ── ③ 键盘 ─────────────────────────────────────────────────────────────────
group('③ 键盘:焦点自动落在「允许」,y / n 就地生效,Esc 不答卡')

await check('PI3', '卡一出现,焦点就在「允许」上(输入框是空的时候)', async () => {
  await send('/p/src/c.ts')
  await waitCard()
  await waitSeat()
  const focused = await page.evaluate(() => {
    const a = document.activeElement
    return { text: a?.textContent?.trim() ?? null, inCard: !!a?.closest('.perm-inline') }
  })
  ok(focused.inCard, `焦点没进卡里(落在「${focused.text}」上)—— 裸键 y/n 一记都不会生效`)
  eq(focused.text, '允许', '焦点不在「允许」上 —— 默认动作变了')
  await clearAll()
})

await check('PI4', '按 n = 拒绝,卡收掉', async () => {
  await send('/p/src/d.ts')
  await waitCard()
  await waitSeat()
  await page.keyboard.press('n')
  ok(await gone(), '按 n 之后卡还在 —— 裸键没走到 perm 层(查 bare-keys.ts / layer-report.ts)')
  // 答完焦点要还给输入框,否则整个界面对键盘失联。
  // ⚠️ 必须**轮询等**,不能读一次就断言:焦点是 App 那边 `answer()` 里的 `focusSoon`
  //    (ui-shared.tsx)在 **requestAnimationFrame** 里还的,比卡从 DOM 上消失晚一帧;而
  //    `gone()` 第一轮就命中(卡是按 n 那一次 React 提交里同步删掉的,一次 sleep 都不睡)
  //    ⇒ 紧接着读 activeElement 读到的是 `<body>`。2026-08-18 实测这一段的时间线:
  //    +0ms `BODY`、+30ms 起才是 `TEXTAREA.chat__input` 并从此稳住 —— 读一次的写法是一条
  //    **随机红**的断言(同一份代码连跑三次,一红两绿),红的时候还会把人引去查产品代码。
  //    上限 1s > focusSoon 自己那 800ms 的截止时间:它放弃了这儿才该判红。
  let back = ''
  for (let i = 0; i < 20 && !/chat__input/.test(back); i++) {
    back = await page.evaluate(() => document.activeElement?.className ?? '')
    if (!/chat__input/.test(back)) await sleep(50)
  }
  ok(/chat__input/.test(back), `答完之后焦点落在「${back}」上,没还给输入框`)
})

// 2026-11-26 反转:从前这条验「Esc = 拒绝」,用户报经常误触发 —— 取消链是捕获阶段的全局监听,
// 焦点在哪都会被卡抢走答成拒绝。现在 Esc / ⌃G 一律不答这张卡,拒绝只剩 n 和按钮。
// 两个落点都要按:① 焦点在卡上(卡自己把焦点送到「允许」,习惯性一记 Esc 最常撞在这儿);
// ② 焦点在输入框里(这是"和卡毫无关系的一记 Esc 也被吃掉"的那一类)。
// 分辨力:把 PermissionCard 里那段 useCancelable(OVERLAY, deny) 装回去,①② 两处都红。
await check('PI5', '★ Esc 不答卡(焦点在卡上 / 在输入框里都不答)', async () => {
  await send('/p/src/e.ts')
  await waitCard()
  await waitSeat()
  const onCard = await page.evaluate(() => !!document.activeElement?.closest('.perm-inline'))
  ok(onCard, '焦点不在卡上 —— 这条 ① 的前提不成立(先看 PI3)')
  await page.keyboard.press('Escape')
  await sleep(400)
  eq(await cards().count(), 1, '焦点在卡上按 Esc 把卡答掉了 —— Esc→拒绝 又被登记回取消链了')

  await page.locator('textarea.chat__input:visible').first().click()
  await sleep(100)
  await page.keyboard.press('Escape')
  await sleep(400)
  eq(await cards().count(), 1, '焦点在输入框里按 Esc 把卡答掉了 —— 卡在抢全局 Esc')
  await clearAll()
})

await check('PI6', '⌘⏎ = 允许', async () => {
  await send('/p/src/f.ts')
  await waitCard()
  await waitSeat()
  await page.keyboard.press('Meta+Enter')
  ok(await gone(), '⌘⏎ 没答掉这张卡')
})

await check('PI7', '★ 焦点在「告诉 AI 该怎么做」里打字时,n 是一个字母不是拒绝', async () => {
  await send('/p/src/g.ts')
  await waitCard()
  await sleep(250)
  await page.locator('.perm-card__custom-input').click()
  await page.keyboard.type('no')
  eq(await cards().count(), 1, '在输入框里打 n 把卡答掉了 —— 裸键没给输入框让路')
  eq(await page.locator('.perm-card__custom-input').inputValue(), 'no', '字没打进输入框')
  await page.keyboard.press('Escape')
  await sleep(200)
  eq(await cards().count(), 1, '在那个框里按 Esc 把卡答掉了 —— 它只该退回「允许」上')
  eq(await page.evaluate(() => document.activeElement?.textContent?.trim()), '允许', '框里按 Esc 没退回「允许」上')
  await page.keyboard.press('e')
  await sleep(100)
  eq(await page.evaluate(() => document.activeElement?.className), 'perm-card__custom-input', '按 e 没进那个框')
  eq(await page.locator('.perm-card__custom-input').inputValue(), 'no', '那记 e 被打成了字')
  await clearAll()
})

// ── ④ 同类批量 ─────────────────────────────────────────────────────────────
group('④ 批量:同工具同目录的几条并成一张卡')

await check('PI8', '三条同目录的 Write 只画一张卡,按钮写「全部允许(3 项)」', async () => {
  await send('/p/src/one.ts')
  await send('/p/src/two.ts')
  await send('/p/src/three.ts')
  await waitCard()
  await sleep(300)
  eq(await cards().count(), 1, '画出了不止一张卡 —— 内联卡不是"每条一张"')
  const listed = await page.locator('.perm-card__batch-list li').allTextContents()
  eq(listed, ['two.ts', 'three.ts'], '批量清单里列的东西不对(它必须在按钮之前把项目摆出来)')
  const btn = page.locator('.perm-card__actions .btn', { hasText: '全部允许' })
  eq(await btn.count(), 1, '没有「全部允许」那颗按钮')
  eq((await btn.first().textContent()).trim(), '全部允许(3 项)', '按钮上的计数不对')
  await btn.first().click()
  ok(await gone(), '点了「全部允许」还有卡剩下 —— 三条没有一次性答掉(patchTab 被批处理吃了?)')
})

await check('PI9', '★ 红线项永不合并 —— 后面那条不可撤销的不进这一批', async () => {
  await send('/p/src/ok.ts')
  await send('/p/src/danger.ts', { danger: 'irreversible' })
  await waitCard()
  await sleep(300)
  eq(await cards().count(), 1, '同时画了两张卡')
  eq(await page.locator('.perm-card__actions .btn', { hasText: '全部允许' }).count(), 0, '红线项被并进批量里了')
  await clearAll()
})

await check('PI10', '★ 不同目录不合并,答掉队首之后下一条自己顶上来', async () => {
  await send('/p/src/x.ts')
  await send('/p/dist/y.ts')
  await waitCard()
  await sleep(300)
  eq(await cards().count(), 1, '两个目录的请求同时画出来了')
  eq(await page.locator('.perm-card__batch').count(), 0, '不同目录的被并成了一批')
  await page.locator('.perm-card__actions .btn', { hasText: '拒绝' }).first().click()
  await sleep(300)
  eq(await cards().count(), 1, '答掉队首之后,队列里第二条没顶上来 —— 队列卡死了')
  const title = await page.locator('.perm-card__title').first().textContent()
  ok(/y\.ts/.test(title), `顶上来的不是第二条(标题是「${title}」)`)
  await clearAll()
})

await check('PI11', '没有 change 的工具(Bash)一条都不合并', async () => {
  await send(null, { tool: 'Bash' })
  await send(null, { tool: 'Bash' })
  await waitCard()
  await sleep(300)
  eq(await cards().count(), 1, '画了两张卡')
  eq(await page.locator('.perm-card__batch').count(), 0, '两条 Bash 被并成了一批 —— 它们的共同点只有工具名')
  await clearAll()
})

// ── ⑤ 别的会话的卡不许被这一记 Esc 答掉 ──────────────────────────────────────
group('⑤ 隔离:藏起来的标签上的卡,不参与取消链')

await check('PI12', '★ 卡在 t2 上、人在 t1,Esc 不该把它答掉', async () => {
  await send('/p/src/other.ts', { runId: 't2' })
  await sleep(300)
  eq(await cards().count(), 0, 't1 上画出了属于 t2 的卡')
  await page.keyboard.press('Escape')
  await sleep(300)
  // 切过去看它还在不在。还在 = 那一记 Esc 没有越过标签边界去替你答。
  await page.locator('.tabbar .tab', { hasText: '对话 2' }).first().click()
  await waitCard()
  eq(await cards().count(), 1, '在 t1 按的那记 Esc,把 t2 上那张看不见的卡答掉了')
  await clearAll()
})

// ── ⑥ 几何:卡一出现就整张可见 ───────────────────────────────────────────────
// ⚠️ 这条断言的形状是**实测逼出来的**,别照"卡有没有被裁"那个直觉写。用户报的是「默认显示
//    不全,底部有一点未显示出来,要下滑一下」,而在未修的代码上量出来是:卡的下沿只差 1px
//    在可视区内(`cardOver: -1`),同时**还能再往下滚 15px**(`remaining: 15`)——
//    也就是 `.chat__body` 那 16px 的 padding-bottom 一次都没露出来,卡的下边框(连圆角和
//    box-shadow)贴死在会话区下沿上。所以"有没有被裁"那种写法在未修的代码上是**绿的**,
//    白写一条(harness.mjs 文首铁律说的正是这类)。判据必须是**两条一起**:
//    真的到底了(remaining === 0) + 下沿有刻意留出的呼吸(cardOver 明显小于 0)。
//    ⚠️ 顺带纠正一个流传的推断:这里**不是** focus() 的隐式滚动跨过 onLogScroll 的 48px
//       吸底阈值 —— 实测剩余量 15 < 48,吸底态压根没被解除。
group('⑥ 几何:长历史里弹出的卡,整张露在会话区里、下沿还留着呼吸')

await check('PI13', '★ 卡一出现就到了时间线真正的底,下沿不贴死在会话区边上', async () => {
  // 到有长历史的那条会话上去 —— 短会话装得下一屏,这条断言在那儿恒绿。
  await page.locator('.tabbar .tab', { hasText: '长历史' }).first().click()
  await page.waitForSelector('.chat__log[data-focus-region="chat"] .msg--user', { timeout: 4000 })
  await sleep(400)
  const scrolls = await page.evaluate(() => {
    const el = document.querySelector('.chat__body')
    return el.scrollHeight - el.clientHeight
  })
  ok(scrolls > 200, `会话区压根没滚起来(可滚余量 ${Math.round(scrolls)}px)—— 前提不成立,这条断言恒绿,加长 longLog`)

  await send('/p/src/clip.ts', { runId: 't3' })
  await waitCard()
  await sleep(500) // 等 focus effect 的显式滚动 + RO/MO 那套 settle 心跳都落定
  const g = await page.evaluate(() => {
    const el = document.querySelector('.chat__body')
    const r = (sel) => document.querySelector(sel)?.getBoundingClientRect() ?? null
    const card = r('.perm-inline .perm-card')
    const keys = r('.perm-card__keys')
    const body = el.getBoundingClientRect()
    return {
      // 还剩多少能往下滚 —— 这就是用户手上那"要下滑一下"的量。
      remaining: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight),
      padBottom: Math.round(parseFloat(getComputedStyle(el).paddingBottom)),
      cardOver: Math.round(card.bottom - body.bottom),
      keysOver: keys ? Math.round(keys.bottom - body.bottom) : null,
      cardTopOver: Math.round(body.top - card.top),
      tall: card.height > el.clientHeight
    }
  })
  // 探针推的 change 只有一行 diff,卡必定比一屏矮 ⇒ 走的是 block:'end' 那一支。
  ok(!g.tall, '合成的卡竟然比一屏还高 —— 那它走的是 block:"start" 那一支,下面几条断言就不适用了')
  ok(g.keysOver !== null, '找不到 .perm-card__keys —— 那行裸键提示是这条 bug 的主角,别把它删了')
  // 主判据。⚠️ 就是这条抓得住 bug:未修的代码上 remaining = 15(`scrollIntoView` 把哨兵对齐到
  //    内容边缘就停了,`.chat__body` 那 16px padding-bottom 一次都不露)。
  ok(g.remaining <= 1, `卡弹出来了却还剩 ${g.remaining}px 能往下滚 —— 用户看到的就是"底部有一点没显示出来,要下滑一下"`)
  ok(g.padBottom >= 8, `.chat__body 的 padding-bottom 只有 ${g.padBottom}px —— 下面那条"留呼吸"的阈值是照它定的,改了样式就得一起改`)
  // 到底之后,卡的下沿离可视下沿应当正好隔着那圈内边距(实测 16px):圆角和 box-shadow 完整,
  // 不是"差 1px 挤进来"那种贴死。未修的代码上这里是 −1。
  ok(g.cardOver <= -(g.padBottom - 4), `卡的下沿贴死在会话区下沿上(只差 ${-g.cardOver}px)—— 圆角和投影会被切掉`)
  ok(g.keysOver <= -(g.padBottom - 4), `裸键提示行离会话区下沿只有 ${-g.keysOver}px,太挤`)
  await clearAll()
})

await app.close()
process.exit(report() ? 0 : 1)
