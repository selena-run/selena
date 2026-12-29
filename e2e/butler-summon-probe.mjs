// 秘书面板**出场 / 退场**的逐帧账 —— 零 token。
//
// 和 butler-morph-probe 的分工:那支量的是**面板开着的时候**看板↔对话那一下的形变;这一支量的是
// 面板**整块的来和走**。用户 2026-08-13 报了两条,一条一支断言:
//
//   #1「弹出时有动画,隐藏时当前缺少动画」
//      抽屉是**常驻挂载**的,收起只是 `.is-hidden { display: none }` —— 一帧就没了。补法是
//      在"关"和"真的消失"之间插一小段 `.is-leaving`(时长由 `:root` 的 `--butler-leave-dur`
//      给,JS 侧 `useButlerLeave` 读的就是这个变量)。SM1/SM2 钉的就是这一段真的被演出来了、
//      而且吊挂那几块跟着一起走(它们是卡的兄弟,不跟着退就是"卡在淡出、绳子却原地消失")。
//
//   #2「弹出时那个顶部的『今天 2』徽章会展示一下再隐藏掉,整个面板有一点抖动(偶发)」
//      根因是 `chatOpen` 在关面板时不复位,复位又放在 `useEffect` 里:重开的**第一帧**带着
//      `is-chat`(徽章行 28px)被画了出来,下一帧才归零。连带后果是那一帧把面板高度记成了
//      对话态的,于是在出场动画之上又叠了一条 0.55s 的高度形变 —— 那就是"抖动"。
//      改成渲染期复位(React 官方那套「props 变了就在渲染期调整 state」)之后,屏幕上不该
//      再有任何一帧是对话态。SM3 钉这件事:**出场期间每一帧**徽章行都得是 0、面板高度不许动。
//
// 量法上的三个讲究:
//   · 高度一律用 `offsetHeight`(布局高),**不用** getBoundingClientRect —— 出场那套
//     bounce/sway 是 scaleY,rect 会跟着缩,拿它判"高度动没动"全是假红。
//   · 淡出用 `getComputedStyle().opacity`:动画跑在合成器上,只有计算值说得出它到哪儿了。
//   · 采样循环用**代号**停(同 butler-morph-probe 那段注释:布尔版会两个循环同时写一个数组)。
//
// ⚠️ 必须 `noThrottle: true`,理由同 morph 探针:后台窗口默认被降频,帧间隔 ~100ms 时
//    "只采到 2 帧"根本说明不了动画的好坏。
import { rmSync } from 'node:fs'
import { launchApp, butlerPage, check, group, report, ok, sleep, pushAgentEvent, openDrawer } from './harness.mjs'
import { noAttention, gatewayAccounts, modelConfig, laterToday, tasks } from './seeds.mjs'

const BUTLER_RUN = '__butler__'

/**
 * 有「今天 N」可数、有对话历史可展开 —— #2 那一条必须在**对话态下关掉**才复现。
 *
 * ⚠️ 主动提醒整类关掉(`noAttention`),面板改成自己点开。这不是图省事:这支探针判的是
 *    「出场期间面板的**布局高**一动不动」,而「需要你关注」是会自己长出来 / 自己消失的
 *    —— 一条告警行 49px,而套件跑在**加速时钟**下,提前量的边界会在一次运行里被跨过。
 *    实测因此报出过一次 49px 的摆动:那是真的内容变高了(而且它本来就该被平滑地补上去,
 *    见 morph 探针的 BM4),不是这支要抓的毛病。判几何的探针里,内容必须是静的。
 */
const seed = () => ({
  'model-config.json': modelConfig(),
  'accounts.json': gatewayAccounts(),
  'butler.json': noAttention(),
  'tasks.json': tasks({
    tasks: Array.from({ length: 3 }, (_, i) => ({
      id: `t-summon-${i}`,
      title: `出场探针用的第 ${i + 1} 件事`,
      state: 'TODO',
      tags: [],
      recurrence: null,
      createdAt: new Date(Date.now() - 86_400_000).toISOString(),
      scheduled: laterToday(12 + i * 9),
      source: { kind: 'manual' }
    }))
  })
})

/**
 * 逐帧记:类名三态 / display / 计算 opacity / 卡与徽章行的布局高。
 *
 * ⚠️ 2026-10-01 起(Stage 3e)`.butler-drawer` 活在秘书自己的 WebContentsView 里;一度
 *    `.bhang`(绳身)还留在主窗口文档,于是拆成了两个独立的 rAF 循环靠墙钟 `epoch` 对齐。
 *    **2026-10-04 绳身也搬进了秘书文档**(「绳子与面板放在一个进程主体中」),两支采样
 *    因此跑在同一个 `bp` 上、同一条 `performance.now()` 时间轴上——`cordAt()` 那套最近邻
 *    对齐退化成了精确匹配,留着是因为它现在不要钱,而不是因为还需要它。
 */
const sampleCard = (page) =>
  page.evaluate(() => {
    window.__sumGen = (window.__sumGen ?? 0) + 1
    const gen = window.__sumGen
    window.__sum = []
    const card = document.querySelector('.butler-drawer')
    const tick = (t) => {
      if (window.__sumGen !== gen) return
      const cs = getComputedStyle(card)
      const badges = card.querySelector('.butler-drawer__badges')
      window.__sum.push({
        t: Math.round(t * 100) / 100,
        epoch: Date.now(),
        state: card.classList.contains('is-open')
          ? 'open'
          : card.classList.contains('is-leaving')
            ? 'leaving'
            : 'hidden',
        chat: card.classList.contains('is-chat'),
        display: cs.display,
        pe: cs.pointerEvents,
        opacity: Math.round(parseFloat(cs.opacity) * 1000) / 1000,
        cardH: card.offsetHeight,
        badgesH: badges ? badges.offsetHeight : -1,
        // 卡的高度动起来时,是哪一块在动 —— 判据不用它,但报错时它是唯一说得出"为什么"的东西。
        parts: ['__head', '__info', '__sheet', '__sheetbar']
          .map((k) => {
            const el = card.querySelector(`.butler-drawer${k}`)
            return el ? el.offsetHeight : -1
          })
          .join('/'),
        // 卡的**子树里此刻在跑的动画**,记成 `类名:名字`。判据不用它,但它是唯一说得出
        // "为什么高度在动"的东西 —— 这次就是靠它认出出场期间多跑了一条 WAAPI 高度动画
        // (`butler-drawer:composite+height`),从而找到 rect 量到 scaleY 后尺寸那个根因。
        anims: card
          .getAnimations({ subtree: true })
          .filter((a) => a.playState === 'running')
          .map((a) => {
            const el = a.effect?.target
            const cls = typeof el?.className === 'string' ? el.className.split(' ')[0] : String(el?.nodeName)
            // CSS 过渡认 transitionProperty、CSS 动画认 animationName、WAAPI 两个都没有 ⇒ 报它动的属性。
            const what =
              a.transitionProperty ||
              a.animationName ||
              [...new Set((a.effect?.getKeyframes?.() ?? []).flatMap((k) => Object.keys(k)))]
                .filter((x) => !['offset', 'computedOffset', 'easing', 'composite'].includes(x))
                .join('+')
            return `${cls}:${what || '?'}`
          })
          .join(',')
      })
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })

const harvestCard = (page) =>
  page.evaluate(() => {
    window.__sumGen = (window.__sumGen ?? 0) + 1
    return window.__sum
  })

/** 绳身(`.bhang`,2026-10-04 起也在秘书文档里)那半 —— 只记 opacity + 墙钟时间戳。 */
const sampleCord = (page) =>
  page.evaluate(() => {
    window.__cordGen = (window.__cordGen ?? 0) + 1
    const gen = window.__cordGen
    window.__cord = []
    const tick = () => {
      if (window.__cordGen !== gen) return
      const cord = document.querySelector('.bhang')
      window.__cord.push({
        epoch: Date.now(),
        opacity: cord ? Math.round(parseFloat(getComputedStyle(cord).opacity) * 1000) / 1000 : null
      })
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })

const harvestCord = (page) =>
  page.evaluate(() => {
    window.__cordGen = (window.__cordGen ?? 0) + 1
    return window.__cord
  })

/** 按墙钟最近邻,把某一帧卡的 epoch 对到绳身那条独立采样序列上的一帧。 */
const cordAt = (cordRows, epoch) => {
  let best = null
  let bestDiff = Infinity
  for (const r of cordRows) {
    const diff = Math.abs(r.epoch - epoch)
    if (diff < bestDiff) {
      bestDiff = diff
      best = r
    }
  }
  return best
}

/** CSS 声明的退场时长(ms)—— 判据的分母走这个变量,不写死。 */
const leaveDur = (page) =>
  page.evaluate(() => {
    const v = getComputedStyle(document.documentElement).getPropertyValue('--butler-leave-dur').trim()
    return v.endsWith('ms') ? parseFloat(v) : parseFloat(v) * 1000
  })

const dump = (tag, rows) => {
  if (!process.env.SUMMON_DUMP) return
  console.log(`     ── ${tag} 逐帧(t / 态 / display / opacity / 卡高 / 徽章高 / is-chat)`)
  for (const r of rows) {
    console.log(
      `       ${String(r.t).padStart(9)} ${r.state.padEnd(7)} ${r.display.padEnd(5)} ${String(r.opacity).padStart(5)}` +
        ` ${String(r.cardH).padStart(5)} ${String(r.badgesH).padStart(4)}` +
        ` ${r.parts.padEnd(20)} ${r.chat ? 'chat' : ''} ${r.anims}`
    )
  }
}

const toggle = (page) => page.locator('.titlebar__butler-btn').click()

group('助理面板 · 出场与退场')

const A = await launchApp({ seed: seed(), noThrottle: true })

// 自己点开(种子里关掉了自动弹出,理由见 seed 那段)。openDrawer 顺带等到简报块出现。
// ⚠️ 等的是简报块,不是 `.butler__today-row` —— 「今天」那一节按 scheduled 的时刻筛,深夜
//    跑套件时会是空的(seeds.mjs 里记着同一个坑)。这支探针判的是徽章行的**高度**,有没有
//    「今天 N」这枚徽章不影响任何一条断言。
await A.page.waitForSelector('.titlebar__butler-btn', { timeout: 45_000 })
await openDrawer(A.app, A.page)
// ⚠️ 2026-10-01 起 `.butler-drawer` 活在秘书自己的 WebContentsView 里(Stage 3e),
//    2026-10-04 起 `.bhang`(绳身)也在里面 —— 除了标题栏那颗按钮(`toggle()`)和读
//    `--butler-leave-dur`(根变量两份文档都有),底下一律查 `bp`。
const bp = await butlerPage(A.app)
// 有历史才长得出抓手,才能进对话态 —— #2 那条的前提。
for (let i = 0; i < 3; i++) {
  await pushAgentEvent(A.app, {
    kind: 'assistant-text',
    runId: BUTLER_RUN,
    text: `第 ${i + 1} 段:攒一点对话历史,好让抓手长出来、也让对话态和看板态的高度差得开。`
  })
}
await bp.waitForSelector('.butler-drawer__grip', { timeout: 5_000 })
await sleep(600)

const dur = await leaveDur(A.page)
console.log(`   (CSS 声明的退场时长:${dur}ms)`)

// ── 关一次,把整段采下来。SM1/SM2 共用这一份样本(同一次退场的两个侧面,没必要关两遍)。
await bp.locator('.butler-drawer__grip').click()
await bp.waitForSelector('.butler-drawer.is-chat', { timeout: 5_000 })
await sleep(700)
await sampleCard(bp)
await sampleCord(bp)
await toggle(A.page)
// ⚠️ `state: 'attached'` —— is-hidden 就是 `display: none`,默认的 'visible' 永远等不到
//    (卡是**常驻挂载**的,它从来不会真的离开 DOM)。
await bp.waitForSelector('.butler-drawer.is-hidden', { timeout: 5_000, state: 'attached' })
await sleep(120)
const out = await harvestCard(bp)
const cordRows = await harvestCord(bp)
dump('退场', out)
const leavingRows = out.filter((r) => r.state === 'leaving')

await check('SM1', '退场:卡不是一帧消失,而是演完一段再收走', async () => {
  ok(Number.isFinite(dur) && dur > 0, `CSS 里读到了 --butler-leave-dur(${dur}ms —— 读不到 JS 那边就整个不进退场态)`)
  ok(leavingRows.length > 0, `退场态(.is-leaving)真的出现过(采到 ${leavingRows.length} 帧)`)
  // 60Hz 下 240ms ≈ 14 帧。判 5 是给机器忙的时候留余量 —— 低于 5 帧就谈不上"演"了。
  ok(leavingRows.length >= 5, `退场至少演了 5 帧(实际 ${leavingRows.length} 帧)`)
  const first = leavingRows[0]
  const last = leavingRows[leavingRows.length - 1]
  ok(first.display !== 'none', `退场期间卡还看得见(第一帧 display=${first.display})`)
  ok(first.opacity >= 0.8, `退场从"还在"开始,不是一上来就透明(第一帧 opacity ${first.opacity})`)
  ok(last.opacity <= 0.35, `收走之前真的淡掉了(最后一帧 opacity ${last.opacity})`)
  // 单调:反向 = 淡出中途又亮回来,那是两条动画打架的读数。
  const back = leavingRows.filter((r, i) => i > 0 && r.opacity - leavingRows[i - 1].opacity > 0.02).length
  ok(back === 0, `淡出过程单调不回头(反向 ${back} 帧)`)
  const span = last.t - first.t
  ok(span >= dur * 0.5, `退场真正在演的时长(${Math.round(span)}ms / 声明 ${dur}ms —— 太短 = 定时器把动画切了)`)
  ok(span <= dur * 2.5, `退场没有赖着不走(${Math.round(span)}ms / 声明 ${dur}ms)`)
  const after = out.filter((r) => r.state === 'hidden' && r.t > first.t)
  ok(after.length > 0 && after.every((r) => r.display === 'none'), '演完之后卡真的收走了(display: none)')
})

await check('SM2', '退场:点不动,而且吊挂那几块跟着一起走', async () => {
  ok(
    leavingRows.every((r) => r.pe === 'none'),
    `退场期间卡不吃点击(pointer-events 全程 none;否则一张看不见的卡会吞掉你在它身后的第一次点击)`
  )
  // ⚠️ 两条采样现在同在秘书文档里,epoch 对齐已退化成精确匹配,见 sampleCard 的头注。
  ok(
    leavingRows.every((r) => cordAt(cordRows, r.epoch)?.opacity != null),
    '退场期间绳身/立柱还在 DOM 里(不跟着退就是"卡在淡出、绳子先没了")'
  )
  const lastCord = cordAt(cordRows, leavingRows[leavingRows.length - 1].epoch)?.opacity
  ok(lastCord != null && lastCord <= 0.5, `绳身也在淡出,不是原地站着等卡走(最后一帧 opacity ${lastCord})`)
})

// ── 再打开一次。注意上面那次是**在对话态下关的** —— 这正是 #2 的复现前提。
await sleep(500)
await sampleCard(bp)
await toggle(A.page)
await bp.waitForSelector('.butler-drawer.is-open', { timeout: 5_000 })
await sleep(1000) // 出场 0.62–0.86s,再留一点尾巴
const back = await harvestCard(bp)
dump('出场', back)

await check('SM3', '出场:徽章行不许露脸,面板高度不许补一段形变', async () => {
  // 只看**看得见**的那些帧:采样是在点击之前开的,前面必然有一截 display: none 的帧,
  // 而那一截里类名还留着上次关掉时的 is-chat(它就该留着 —— 退场要照原样收回去)。
  const vis = back.filter((r) => r.display !== 'none')
  ok(vis.length >= 5, `采到了出场期间的帧(${vis.length} 帧)`)
  // ① 用户原话的直接读数:「顶部那个『今天 2』徽章会展示一下再隐藏掉」。
  const badgeMax = Math.max(...vis.map((r) => r.badgesH))
  ok(badgeMax <= 0, `徽章行全程 0 高(实际最高 ${badgeMax}px)`)
  // ② 「整个面板会有一点抖动」:出场那套动的是 transform(scaleY,合成器),**布局高**全程不该变。
  const hs = vis.map((r) => r.cardH)
  const swing = Math.max(...hs) - Math.min(...hs)
  ok(swing <= 2, `出场期间面板的布局高不动(实际摆动 ${swing}px;${Math.min(...hs)} → ${Math.max(...hs)})`)
  // ③ 上面两条都是"结果";这条钉的是"原因",而且**不靠采到那一帧**:补跑的高度动画要跑 0.55s,
  //    任何一次采样都躲不过它,而 `is-chat` 只存在一帧,采不采得到全看运气(实测漏过)。
  //    白名单只有出场自己那三条 keyframes —— 别的都不该在这时候动卡或徽章行。
  const ENTRANCE = /^(bh-bounce-panel|bh-sway-panel|butler-summon)$/
  const extra = new Set()
  for (const r of vis) {
    for (const a of r.anims.split(',').filter(Boolean)) {
      const [cls, what] = a.split(':')
      if (cls !== 'butler-drawer' && cls !== 'butler-drawer__badges') continue
      if (ENTRANCE.test(what)) continue
      extra.add(a)
    }
  }
  ok(
    extra.size === 0,
    `出场期间除了出场本身,没有别的动画在动卡/徽章行(多出来的:${[...extra].join(' ') || '无'})`
  )
})

await A.app.close()
rmSync(A.profile, { recursive: true, force: true })

report()
