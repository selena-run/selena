// 长对话贴着底时往上翻:翻了就得真离开底,不能又落回去(2026-12-26 在 Mac 上查出来的)。
//
// 三条路都会让它落回去,都要有对照:
//   · 新挂上的行从 80px 估值换成真高,总高一下缩得比人停的地方还矮,浏览器把 scrollTop 夹到底上,
//     App.tsx 的 `onLogScroll` 就当成人自己翻回来了,重新吸底。A-1 按键、A-2 滚轮,Linux 也必现。
//   · 总高带小数(Retina 上是 .5)时,「上次的底」记的是带小数的 scrollTop、比的是取整过的总高,
//     永远像是变矮了 1px,于是在输入框里按一次 ⌥V 就被拽回来。A-3 把小数钉死,Linux 上也量得到。
//   · 她正往外说话时每来一个字都贴一次底,轻轻往上滑的那几像素当场被写回去,攒不到 48px 就永远
//     出不去。A-5 对话、A-6 助理面板。
// A-29 只拨一格:总高缩的时候人已经停手了,后面不会再有滚动事件来认。
// A-4 守反面:末尾真的塌了、人确实已经在底上,就得照旧跟着新内容走。
//
// 让路也不能让过头(A-8…A-16、A-18):只是蹭了十几像素的,停手之后照旧跟着;人明确要去最底(切对话、发消息、
// 点「回到最新」)时,触控板没停的那段惯性不能把他留在半截;斜着滑夹进来的横向格不打断往上滚。
// A-19…A-21:惯性作废期间按 ⌥V 是人真要走,不能也按回去。
// A-22…A-28:滚轮还没停就翻屏,走的距离和停着按一样;逆着翻的那段惯性既不带走它,也不让画面来回跳。
// A-30:滚轮没动过、从底上只挪两行,没出 48px 也不能被按回去。
// A-17 是没人说话的时候:一下一下轻轻往上滑,停手时没有新内容可补,不能拉回去。
//
// 每一条都另起一个应用:行高量过一次就记住了,同一条对话第二次不会再缩。
// `PROBE_ONLY=A-1,A-3` 只跑点名的几条。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/chat-scroll-away-probe.mjs
import {
  launchApp, api, group, check, report, ok, until, sleep, pushAgentEvent, butlerPage, openDrawer, expandButlerChat
} from './harness.mjs'
import { butler, defaultSeed, modelConfig, noAttention } from './seeds.mjs'

group('长对话贴着底往上翻 —— 翻了就得真离开底')

const ONLY = process.env.PROBE_ONLY?.split(',')
const TAB = 't'
/** 都是一行的短句:真高二十几像素,离 80px 的估值最远,缩得最狠。 */
const log = [{ id: 1, kind: 'user', text: '第1问:很长的一轮。' }]
for (let b = 0; b < 949; b++) log.push({ id: b + 2, kind: 'assistant', text: `第 ${b} 段说明,交代这一步做了什么。` })

/** 从没打开过的另一条对话:全是工具卡,行高和 80px 的估值差得远,切过去要好几帧才落定。 */
const cards = [{ id: 1, kind: 'user', text: '查一下这个。' }]
for (let i = 0; i < 25; i++) {
  cards.push({
    id: i + 2, kind: 'tool', toolUseId: `c-${i}`, tool: 'Bash', label: 'Bash', argSummary: `第 ${i} 次`, done: true,
    detail: Array.from({ length: 14 }, (_, k) => `grep -n "pattern-${k}" some/long/path/file-${k}.md | cut -c1-300;`).join('\n'),
    output: Array.from({ length: 40 }, (_, k) => `${k}: 输出的第 ${k} 行`).join('\n')
  })
}
const chat = (id, title, items) => ({ id, title, model: '', effort: 'medium', mode: 'manual', projectId: 'general', sessionId: null, log: items })

/** 要造的场景没造出来(不是断言不成立)。 */
class Broken extends Error {}
const retry = (once) => async (run) => {
  for (let left = 3; ; ) {
    try {
      return await once(run)
    } catch (e) {
      if (!(e instanceof Broken) || !--left) throw e
      console.log(`      ${e.message},重来`)
    }
  }
}

const withApp = retry(async (run) => {
  const { app, page } = await launchApp({
    macKeys: true,
    dpr: 2,
    seed: {
      ...defaultSeed(),
      'selena-state.json': {
        version: 1,
        tabs: [chat(TAB, '长会话', log), chat('t2', '另一条', cards)],
        activeTabId: TAB
      }
    }
  })
  const look = () =>
    api(page, () => {
      const el = document.querySelector('.chat__body')
      return {
        gap: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight),
        view: el.clientHeight,
        // 带小数的 scrollTop 比取整过的底还大 = 总高有小数
        over: el.scrollTop - (el.scrollHeight - el.clientHeight),
        shown: document.querySelector('.jumplatest')?.classList.contains('is-shown') ?? false
      }
    })
  try {
    await page.waitForSelector('.chat__log[data-focus-region="chat"] .chat__row', { timeout: 30_000 })
    await sleep(1500)
    const start = await look()
    ok(start.gap <= 2 && !start.shown, `前置:从底上起步(离底 ${start.gap}px)`)
    await run({ app, page, look })
  } finally {
    await app.close()
  }
})
const cases = []
const it = (id, name, run) => (!ONLY || ONLY.includes(id)) && cases.push([id, name, run])

const pageUp = async (page) => {
  await page.locator('textarea.chat__input[data-active="true"]').click()
  await page.keyboard.press('Alt+v')
}
/** 离开了、按钮也亮着,而且她接着说一句也不拽回去。 */
const stayed = async ({ app, look }, atLeast) => {
  await sleep(700)
  const a = await look()
  ok(a.gap >= atLeast && a.shown, `停在离底 ${a.gap}px(至少 ${Math.round(atLeast)}),「回到最新」${a.shown ? '亮' : '没亮'}`)
  await pushAgentEvent(app, { kind: 'assistant-text', runId: TAB, text: '她接着又说了一句。' })
  await sleep(500)
  const b = await look()
  ok(b.gap >= a.gap && b.shown, `她接着说话,没被拽回底部(${a.gap} → ${b.gap}px)`)
}

it('A-1', '★ 光标在输入框里按一次 ⌥V:往上翻一屏,停得住', async (m) => {
  const { view } = await m.look()
  await pageUp(m.page)
  await stayed(m, (view - 48) * 0.9)
})

it('A-2', '★ 滚轮往上滚小半屏:停得住', async (m) => {
  const b = await m.page.locator('.chat__body').boundingBox()
  await m.page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
  await m.page.mouse.wheel(0, -400)
  // 不要求正好 400:滚轮滚着时高度变了不补位置(`settle` 里 `wheeling` 那条让路,补了会抖),上面
  // 新挂的行接着缩,离底就从 401 掉到 164。这里钉的是「没被吸回底部」,也就是离底超过 48px。
  await stayed(m, 48)
})

it('A-29', '★ 滚轮只往上拨一格 60px 就停手:停在拨到的地方,不落回底上', async (m) => {
  await hover(m.page, '.chat__body')
  await m.page.mouse.wheel(0, -60)
  // 拨完再没有滚动事件来补:总高一缩、底追到人跟前,只有 `settle` 那边看得见。
  await stayed(m, 48)
})

/** 慢扫:一小格 10px,格与格之间等上一格真送到。 */
const slow = async (page) => {
  for (let i = 0; i < 23; i++) {
    await page.mouse.wheel(0, -10)
    await sleep(12)
  }
}
/** 快一点的一扫:照触控板的样子先加速再减速,16ms 一格,不等送达。 */
const quick = async (page) => {
  const sent = []
  for (const d of [2, 5, 10, 18, 25, 30, 28, 25, 20, 16, 12, 9, 7, 5, 3, 2, 1, 1]) {
    sent.push(page.mouse.wheel(0, -d))
    await sleep(16)
  }
  await Promise.all(sent)
}
/** 一边让她往外说话,一边在 `box` 上往上轻扫二百来 px;返回扫完停稳后的 `look()`。 */
async function swipeWhileTalking(app, page, box, runId, look, swipe = slow) {
  const b = await page.locator(box).boundingBox()
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
  let on = true
  const talking = (async () => {
    for (let i = 0; on; i++) {
      await pushAgentEvent(app, { kind: 'assistant-delta', runId, text: i % 12 ? '接着说,' : '\n\n又一段:' })
      await sleep(45)
    }
  })()
  try {
    await sleep(400)
    await until(async () => (await look()).gap <= 2, { timeout: 3000, label: '前置:字在来,人跟在底上' })
    await swipe(page)
    await sleep(900)
    return await look()
  } finally {
    on = false
    await talking
  }
}

it('A-5', '★ 她正往外说话时慢慢往上滑触控板:走得开', async (m) => {
  // 两个字之间攒不到 48px,每来一个字就贴一次底的话永远出不去。
  const end = await swipeWhileTalking(m.app, m.page, '.chat__body', TAB, m.look)
  ok(end.gap >= 48 && end.shown, `扫完她还在说,人停在离底 ${end.gap}px,「回到最新」${end.shown ? '亮' : '没亮'}`)
})

it('A-7', '★ 她正往外说话时快一点轻扫往上:走开之后停得住', async (m) => {
  // 一下就过了 48px,A-5 那个洞碰不着;可总高缩完,人多半停在离底十几到四十几 px,不正好夹在底上,
  // 一旦被当成自己翻回来的,下一个字就拽到最底。
  const end = await swipeWhileTalking(m.app, m.page, '.chat__body', TAB, m.look, quick)
  ok(end.gap >= 48 && end.shown, `扫完她还在说,人停在离底 ${end.gap}px,「回到最新」${end.shown ? '亮' : '没亮'}`)
})

it('A-3', '★ 总高带小数(Retina 常态)时按一次 ⌥V:停得住', async (m) => {
  // 垫到「scrollTop 比取整过的底还大」为止(总高是半个像素那一档)。
  let over = 0
  for (let px = 0.25; px < 2 && !(over > 0.2); px += 0.25) {
    await api(m.page, (v) => {
      const rows = document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')
      rows[rows.length - 1].style.paddingBottom = `${v}px`
    }, px)
    await sleep(200)
    over = (await m.look()).over
  }
  // 吸底那套再来一趟、这回位置没动所以不派发 scroll —— 平时每次高度微调都有这么一趟。
  await api(m.page, () => {
    const box = document.querySelector('.chat__body')
    box.append(document.createComment(''))
    box.lastChild.remove()
  })
  await sleep(200)
  ok(over > 0.2, `前置:scrollTop 比取整过的底大 ${over}`)
  const { view } = await m.look()
  await pageUp(m.page)
  await stayed(m, (view - 48) * 0.9)
})

it('A-4', '没吸底时末尾塌掉一大截、人已经在底上:照旧跟着新内容', async (m) => {
  const b = await m.page.locator('.chat__body').boundingBox()
  await m.page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
  await api(m.page, () => {
    const rows = document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')
    rows[rows.length - 1].style.paddingBottom = '600px'
  })
  await until(async () => (await m.look()).gap <= 2, { timeout: 3000, label: '垫高之后又贴回底' })
  await sleep(300)
  await m.page.mouse.wheel(0, -200)
  await sleep(700)
  const up = await m.look()
  ok(up.shown && up.gap >= 48, `前置:离开了底(${up.gap}px)`)
  await api(m.page, () => {
    const rows = document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')
    rows[rows.length - 1].style.paddingBottom = ''
  })
  await sleep(500)
  const now = await m.look()
  ok(now.gap <= 2 && !now.shown, `塌掉之后人在底上(离底 ${now.gap}px,按钮${now.shown ? '还亮着' : '灭'})`)
  await pushAgentEvent(m.app, { kind: 'assistant-text', runId: TAB, text: Array.from({ length: 12 }, (_, i) => `又说了第 ${i} 行。`).join('\n\n') })
  await sleep(600)
  const end = await m.look()
  ok(end.gap <= 2 && !end.shown, `新内容来了照旧跟着(离底 ${end.gap}px)`)
})

/** 平铺的一行一格,所以「第几格 × 行距」就是人眼前那一处在整篇里的位置,上方的行变了高也不受影响。 */
const spot = (page) =>
  api(page, () => {
    const box = document.querySelector('.chat__body')
    const top = box.getBoundingClientRect().top
    const rows = [...document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')].slice(1)
    const tops = rows.map((r) => r.getBoundingClientRect().top)
    const pitch = tops.slice(1).map((t, i) => t - tops[i]).sort((x, y) => x - y)[tops.length >> 1]
    const i = rows.findIndex((r) => r.getBoundingClientRect().bottom > top)
    return +rows[i].dataset.row * pitch - (tops[i] - top)
  })
/** 从按下 V 那一刻起记:眼前是哪一格、滚轮又送了多远、浏览器自己往下滚了几回。 */
const watchV = (page) =>
  api(page, () => {
    window.__late = null
    window.__back = []
    if (window.__watching) return
    window.__watching = true
    let was = 0
    const box = document.querySelector('.chat__body')
    document.addEventListener('keydown', (e) => {
      if (e.code !== 'KeyV') return
      window.__late = 0
      window.__from = [...document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')]
        .map((r) => ({ row: +r.dataset.row, y: r.getBoundingClientRect() }))
        .filter((r) => r.y.bottom > box.getBoundingClientRect().top)
        .map((r) => ({ row: r.row, d: r.y.top - box.getBoundingClientRect().top }))[0]
    }, { capture: true })
    window.addEventListener('wheel', (e) => window.__late !== null && (window.__late += e.deltaY), { capture: true, passive: true })
    window.addEventListener('scroll', (e) => {
      if (window.__late !== null && e.isTrusted && box.scrollTop > was + 1) window.__back.push(Math.round(box.scrollTop - was))
      was = box.scrollTop
      requestAnimationFrame(() => (was = box.scrollTop))
    }, { capture: true })
  })
const late = (page) => api(page, () => window.__late)
/**
 * 甩到一半按键。返回按键之后内容实际走了多远、其中滚轮送了多远;还有逆着翻的方向、浏览器自己滚了几回
 * (合成线程先画的那种,画面上就是先冲出去再弹回来)。
 */
async function pageMidSpin(page, deltas, keys) {
  await hover(page, '.chat__body')
  await watchV(page)
  await wheels(page, deltas, 4, async () => {
    for (const k of keys) await page.keyboard.press(k)
  })
  await sleep(700)
  const end = await spot(page)
  const { from, late, back } = await api(page, () => ({ from: window.__from, late: window.__late, back: window.__back }))
  const pitch = await api(page, () => {
    const [a, b] = [...document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')].slice(-3).map((r) => r.getBoundingClientRect().top)
    return b - a
  })
  return { went: Math.round(end - (from.row * pitch - from.d)), late, back }
}
/** 一屏(⌥V)或 N 行(⌃U N ⌥V)该走的距离,和停着按差不到一行。 */
const LINE = 29
const near = (got, want, what) => ok(Math.abs(got - want) <= LINE, `${what}走了 ${got}px,该走 ${want}px(差不到一行 ${LINE}px 就算)`)
const middle = async (page) => {
  await page.locator('textarea.chat__input[data-active="true"]').click()
  await api(page, () => {
    const el = document.querySelector('.chat__body')
    el.scrollTop = el.scrollHeight / 2
  })
  await sleep(900)
}
const U2 = ['Control+u', '2', 'Alt+v']

it('A-22', '★ 从底上甩一下、没停就按 ⌥V:走满一屏,再加上剩下的惯性', async (m) => {
  const { view } = await m.look()
  await m.page.locator('textarea.chat__input[data-active="true"]').click()
  const { went, late } = await pageMidSpin(m.page, HARD, ['Alt+v'])
  near(went - late, 48 - view, `惯性 ${late}px 以外`)
  await stayed(m, view)
})

it('A-23', '★ 从底上轻甩、没停就按 ⌃U 2 ⌥V:往上走两行,不被按回去', async (m) => {
  await m.page.locator('textarea.chat__input[data-active="true"]').click()
  const { went, late } = await pageMidSpin(m.page, FLICK, U2)
  near(went - late, -40, `惯性 ${late}px 以外`)
  await stayed(m, 48)
})

it('A-30', '★ 滚轮没动过,从底上按 ⌃U 2 ⌥V:往上走两行,不被按回去', async (m) => {
  await m.page.locator('textarea.chat__input[data-active="true"]').click()
  const was = await spot(m.page)
  for (const k of U2) await m.page.keyboard.press(k)
  await sleep(700)
  near(Math.round((await spot(m.page)) - was), -40, '')
})

it('A-24', '★ 翻在中间,甩着没停按 ⌥V、再 ⌃U 2 ⌥V:都走满', async (m) => {
  const { view } = await m.look()
  await middle(m.page)
  const a = await pageMidSpin(m.page, HARD, ['Alt+v'])
  near(a.went - a.late, 48 - view, `⌥V:惯性 ${a.late}px 以外`)
  await middle(m.page)
  await api(m.page, () => (document.querySelector('.chat__body').scrollTop -= 9000)) // 换一段没量过行高的
  await sleep(600)
  const b = await pageMidSpin(m.page, HARD, U2)
  near(b.went - b.late, -40, `⌃U 2 ⌥V:惯性 ${b.late}px 以外`)
})

it('A-25', '★ 往下甩着没停按 ⌥V:往上走一屏,剩下往下的惯性带不走它,画面也不来回跳', async (m) => {
  const { view } = await m.look()
  await middle(m.page)
  const { went, late, back } = await pageMidSpin(m.page, HARD.map((d) => -d), ['Alt+v'])
  ok(late > 200, `前置:按键之后还有 ${late}px 往下的惯性`)
  near(went, 48 - view, '')
  // 按键那一刻已经在路上的那一格拦不住
  ok(back.length <= 1, `按键之后画面被惯性带着往下冲了 ${back.length} 回(${back.join('、')})`)
  // 停手之后滚轮照样好使
  const was = await spot(m.page)
  await wheels(m.page, Array(10).fill(30))
  await sleep(400)
  const down = Math.round((await spot(m.page)) - was)
  ok(down >= 250, `停手之后再往下滚 300px,走了 ${down}px`)
})

it('A-26', '★ 光标在对话里、甩到它那行只露一半时翻屏:走满,⌃U 2 ⌥V 不倒着走', async (m) => {
  await m.page.locator('.chat__log[data-focus-region="chat"]').focus()
  await m.page.keyboard.press('Shift+Period')
  await sleep(300)
  await hover(m.page, '.chat__body')
  await m.page.mouse.wheel(0, -34)
  await sleep(700)
  const cut = await api(m.page, () => {
    const r = window.getSelection().getRangeAt(0).getBoundingClientRect()
    const b = document.querySelector('.chat__body').getBoundingClientRect().bottom
    return r.top < b && r.bottom > b
  })
  ok(cut, '前置:光标那行被下沿切掉一半')
  const was = await spot(m.page)
  for (const k of U2) await m.page.keyboard.press(k)
  await sleep(500)
  near(Math.round((await spot(m.page)) - was), -40, '⌃U 2 ⌥V ')
  const { view } = await m.look()
  const mid = await spot(m.page)
  await m.page.keyboard.press('Alt+v')
  await sleep(500)
  near(Math.round((await spot(m.page)) - mid), 48 - view, '⌥V ')
})

it('A-27', '没吸底时末尾塌了两回,头一回之后人就在底上:第二回照旧跟着新内容', async (m) => {
  await hover(m.page, '.chat__body')
  const pad = (v) =>
    api(m.page, (px) => {
      const rows = document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')
      rows[rows.length - 1].style.paddingBottom = px
    }, v)
  for (const up of [200, 500]) {
    await pad('600px')
    await until(async () => (await m.look()).gap <= 2, { timeout: 3000, label: '垫高之后又贴回底' })
    await sleep(300)
    await m.page.mouse.wheel(0, -up)
    await sleep(700)
    const a = await m.look()
    ok(a.shown && a.gap >= 48, `前置:离开了底(${a.gap}px)`)
    await pad('')
    await sleep(500)
    await pushAgentEvent(m.app, { kind: 'assistant-text', runId: TAB, text: Array.from({ length: 12 }, (_, i) => `又说了第 ${i} 行。`).join('\n\n') })
    await sleep(600)
    const b = await m.look()
    ok(b.gap <= 2 && !b.shown, `往上滚 ${up}px、末尾塌掉、新内容来了:离底 ${b.gap}px`)
  }
})

/** 把鼠标停到滚动区正中。 */
const hover = async (page, box) => {
  const b = await page.locator(box).boundingBox()
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
}
/**
 * 连着来的滚轮格,16ms 一格、不等送达;第 `at` 格真送到之后顺手做一件事(推内容、按键)。
 * 等它送到的时候每 40ms 顺着补一格 1px(反着补就成了人改主意):机器慢的时候光等着,格与格能隔出 150ms,应用就当停过手了。
 * 虚拟机卡得厉害时补了也会断。断没断照事件自己的时间戳量,断了就不是「一口气滚完」,整条重来。
 */
async function wheels(page, deltas, at, then) {
  const sent = []
  await api(page, () => {
    if (!window.__spins) window.addEventListener('wheel', (e) => window.__spins.push(e.timeStamp), { capture: true, passive: true })
    window.__spins = []
  })
  for (const [i, d] of deltas.entries()) {
    sent.push(page.mouse.wheel(...(Array.isArray(d) ? d : [0, d])))
    if (i === at) {
      // 机器忙的时候内容会比滚轮先到,那就不是"正滚着来了新内容"了
      for (let all = Promise.all(sent).then(() => true); !(await Promise.race([all, sleep(40)])); ) sent.push(page.mouse.wheel(0, Math.sign([d].flat().at(-1)) || -1))
      sent.push(then())
    }
    await sleep(16)
  }
  await Promise.all(sent)
  const gap = await api(page, () => Math.max(0, ...window.__spins.slice(1).map((t, i) => t - window.__spins[i])))
  if (gap >= 150) throw new Broken(`滚轮自己断了 ${Math.round(gap)}ms,没造出一口气滚完`)
}
/** 一次轻甩:前 5 格走了 40px(还算贴着底)就发送,后头还剩 74px 惯性 —— 光这截就够把人带离底。 */
const FLICK = [-10, -9, -8, -7, -6, -6, -6, -6, -6, -6, -5, -5, -5, -5, -4, -4, -4, -3, -3, -2, -2, -1, -1]
/** 用力一甩:发送之后还有几帧,单帧就走 48px 以上。 */
const HARD = [...FLICK.slice(0, 5), -90, -80, -70, -60, -50, -40, -30, -20, ...FLICK.slice(5)]
/** 她一个字一个字地说。 */
const speak = async (app, runId) => {
  for (let i = 0; i < 24; i++) {
    await pushAgentEvent(app, { kind: 'assistant-delta', runId, text: '好,' })
    await sleep(30)
  }
}
/** 回车发送,她紧跟着就回答。 */
const sendAndReply = async (app, page, runId) => {
  await page.keyboard.press('Enter')
  await speak(app, runId)
}
const blob = (n) => Array.from({ length: n }, (_, i) => `又说了第 ${i} 段,交代得长一点。`).join('\n\n')
/** 键从主进程送进去:`page.keyboard` 送的 ⌘ 组合到不了主进程那层路由。 */
const tap = (app, keyCode, code, modifiers) =>
  app.evaluate(({ BrowserWindow }, e) => {
    const w = BrowserWindow.getAllWindows()[0].webContents
    for (const type of ['keyDown', 'keyUp']) w.sendInputEvent({ type, ...e })
  }, { keyCode, code, modifiers })
/** 发送只记下来,不真的起会话。 */
const muteSend = (app, channel) =>
  app.evaluate(({ ipcMain }, ch) => {
    globalThis.__sent = 0
    ipcMain.removeAllListeners(ch)
    ipcMain.on(ch, () => globalThis.__sent++)
  }, channel)
const sent = (app) => app.evaluate(() => globalThis.__sent)
/** 惯性还在来的时候:回车发出去,紧跟着按 ⌥V。 */
const sendThenPageUp = async (page) => {
  await page.keyboard.press('Enter')
  await sleep(100)
  await page.keyboard.press('Alt+v')
}

it('A-8', '★ 只往上蹭了十几像素、恰好来了一大段:停手后还跟着', async (m) => {
  await hover(m.page, '.chat__body')
  await wheels(m.page, Array(8).fill(-2), 3, () => pushAgentEvent(m.app, { kind: 'assistant-text', runId: TAB, text: blob(3) }))
  await sleep(700)
  const a = await m.look()
  ok(a.gap < 48 && !a.shown, `停手后还算贴着底(离底 ${a.gap}px,按钮${a.shown ? '亮着' : '灭'})`)
  await pushAgentEvent(m.app, { kind: 'assistant-text', runId: TAB, text: blob(4) })
  await sleep(500)
  const b = await m.look()
  ok(b.gap <= 2 && !b.shown, `再来一段照旧跟着(离底 ${b.gap}px)`)
})

it('A-9', '★ 触控板惯性没停就切到另一条对话:那条停在最底,不停在半截', async (m) => {
  await hover(m.page, '.chat__body')
  await m.page.mouse.wheel(0, -20)
  await sleep(40)
  await tap(m.app, '2', 'Digit2', ['meta'])
  await wheels(m.page, Array(30).fill(-2))
  await sleep(900)
  const now = await api(m.page, () => document.querySelector('.chat__log[data-focus-region="chat"]')?.textContent.includes('查一下这个') ?? false)
  const { gap, view } = await m.look()
  ok(now, '前置:切过去了')
  // 剩下那 60px 惯性本身会真把它滚上去一点,那是照实滚的;停在半截是差好几屏。
  ok(gap <= 70, `离底 ${gap}px(一屏 ${view}px)`)
})

it('A-10', '★ 触控板惯性没停就回车发送:看得见自己刚发的那句,也跟着她的回答', async (m) => {
  await muteSend(m.app, 'agent:send')
  await m.page.locator('textarea.chat__input[data-active="true"]').fill('这句是我刚发的')
  await hover(m.page, '.chat__body')
  await wheels(m.page, FLICK, 4, () => sendAndReply(m.app, m.page, TAB))
  await sleep(700)
  ok((await sent(m.app)) === 1, '前置:发出去了')
  const below = await api(m.page, () => {
    const box = document.querySelector('.chat__body').getBoundingClientRect()
    const mine = [...document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')].filter((r) => r.textContent.includes('这句是我刚发的')).pop()
    return mine ? Math.round(mine.getBoundingClientRect().bottom - box.bottom) : null
  })
  const { gap, shown } = await m.look()
  ok(below !== null && below <= 0 && gap < 48 && !shown, `自己那句${below === null ? '没挂出来' : `离下沿 ${-below}px`},离底 ${gap}px`)
})

it('A-18', '★ 触控板用力一甩、惯性没停就回车发送,她隔一会儿才开口:照样在最底,也跟着她的回答', async (m) => {
  await muteSend(m.app, 'agent:send')
  await m.page.locator('textarea.chat__input[data-active="true"]').fill('这句是我刚发的')
  await hover(m.page, '.chat__body')
  await wheels(m.page, HARD, 4, () => m.page.keyboard.press('Enter'))
  await sleep(700)
  ok((await sent(m.app)) === 1, '前置:发出去了')
  const mute = await m.look()
  ok(mute.gap < 48 && !mute.shown, `她还没开口:惯性停下来时离底 ${mute.gap}px,「回到最新」${mute.shown ? '亮着' : '灭了'}`)
  await pushAgentEvent(m.app, { kind: 'assistant-text', runId: TAB, text: blob(4) })
  await sleep(600)
  const { gap, shown } = await m.look()
  ok(gap <= 2 && !shown, `她开口之后离底 ${gap}px,「回到最新」${shown ? '亮着' : '灭了'}`)
})

it('A-19', '★ 发完消息惯性还没停就按 ⌥V:真往上翻走,不被按回底', async (m) => {
  await muteSend(m.app, 'agent:send')
  await m.page.locator('textarea.chat__input[data-active="true"]').fill('这句是我刚发的')
  await hover(m.page, '.chat__body')
  await watchV(m.page)
  await wheels(m.page, HARD, 4, () => sendThenPageUp(m.page))
  ok((await sent(m.app)) === 1, '前置:发出去了')
  const { view } = await m.look()
  await stayed(m, view - 48 - (await late(m.page)) - LINE)
})

it('A-21', '★ 光标在对话里,惯性还没停就按 > 再按 ⌥V:真往上翻走一屏', async (m) => {
  // 光标在对话里时翻屏是另一条路(`pagePoint`),和输入框里的 A-19 不共用。
  await m.page.locator('.chat__log[data-focus-region="chat"]').focus()
  await m.page.keyboard.press('Shift+Period')
  await sleep(300)
  const on = await api(m.page, () => window.getSelection().focusNode?.textContent ?? '')
  const { gap } = await m.look()
  ok(on.startsWith('第 948 段') && gap <= 2, `前置:光标落在末尾那条消息里(「${on.slice(0, 12)}」),离底 ${gap}px`)
  await hover(m.page, '.chat__body')
  await watchV(m.page)
  await wheels(m.page, HARD, 4, async () => {
    await m.page.keyboard.press('Shift+Period')
    await sleep(100)
    await m.page.keyboard.press('Alt+v')
  })
  const { view } = await m.look()
  await stayed(m, view - 48 - (await late(m.page)) - LINE)
})

it('A-11', '★ 她正往外说话时斜着往上滑(夹着纯横向的格):也走得开', async (m) => {
  const slant = async (page) => {
    for (let i = 0; i < 60; i++) {
      await page.mouse.wheel(...(i % 4 === 3 ? [5, 0] : [0, -4]))
      await sleep(12)
    }
  }
  const end = await swipeWhileTalking(m.app, m.page, '.chat__body', TAB, m.look, slant)
  ok(end.gap >= 48 && end.shown, `扫完她还在说,人停在离底 ${end.gap}px,「回到最新」${end.shown ? '亮' : '没亮'}`)
})

it('A-16', '★ 触控板惯性没停就点「回到最新」:回到最底,也跟着她的回答', async (m) => {
  await hover(m.page, '.chat__body')
  // 先甩开两大格,按钮亮了才点得着;点完还剩 114px 惯性。
  await wheels(m.page, [-60, -40, ...FLICK], 1, async () => {
    // 鼠标留在正文上:挪去按钮那儿,剩下的惯性就滚不到正文了。
    await until(() => api(m.page, () => document.querySelector('.jumplatest')?.classList.contains('is-shown')), { label: '按钮亮起来' })
    await api(m.page, () => document.querySelector('.jumplatest').click())
    await speak(m.app, TAB)
  })
  await sleep(700)
  const { gap, shown } = await m.look()
  ok(gap < 48 && !shown, `离底 ${gap}px,「回到最新」${shown ? '亮着' : '灭了'}`)
})

it('A-17', '★ 没人说话时轻轻往上滑一下、停一停,再滑:一下一下攒得起来,不会每停一次就被拉回底', async (m) => {
  await hover(m.page, '.chat__body')
  const gaps = []
  for (let i = 0; i < 5; i++) {
    await wheels(m.page, [-10, -10, -10])
    await sleep(500)
    gaps.push((await m.look()).gap)
  }
  ok(gaps.at(-1) >= 48, `五下一共滑了 150px,每下停稳后离底 ${gaps.join(' → ')}px`)
})

for (const [id, name, run] of cases) await check(id, name, () => withApp(run))

const RUN = '__butler__'
const BOX = '.butler-drawer__chat'
const withButler = retry(async (run) => {
  const { app, page } = await launchApp({
    macKeys: true,
    seed: { ...defaultSeed(), 'model-config.json': modelConfig(), 'butler.json': butler({ attention: noAttention() }) }
  })
  try {
    await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
    await openDrawer(app, page)
    const bp = await butlerPage(app)
    const say = (text) => pushAgentEvent(app, { kind: 'assistant-text', runId: RUN, text })
    await pushAgentEvent(app, { kind: 'busy', runId: RUN, busy: true })
    await say(Array.from({ length: 60 }, (_, i) => `先把第 ${i} 件事交代清楚。`).join('\n\n'))
    // 新的一节从 0 长开要 0.55s,这当中没人补贴底:等它长完再拉开,不然起步就差着一截
    await sleep(900)
    await expandButlerChat(app)
    await sleep(800)
    await say('先说到这。') // 拉开的动画收尾时视口矮了十几像素,差着那一点;来一句话就贴齐
    const look = () =>
      api(bp, () => {
        const el = document.querySelector('.butler-drawer__chat')
        return { gap: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight), room: el.scrollHeight - el.clientHeight, view: el.clientHeight }
      })
    await until(async () => (await look()).gap <= 2, { timeout: 3000, label: '前置:从底上起步' })
    const { room } = await look()
    ok(room > 600, `前置:有得滚(${room}px)`)
    await run({ app, bp, look, say })
  } finally {
    await app.close()
  }
})
const inButler = async (id, name, run) => {
  if (!ONLY || ONLY.includes(id)) await check(id, `助理面板:${name}`, () => withButler(run))
}

await inButler('A-6', '★ 她正往外说话时轻扫往上,也走得开', async ({ app, bp, look }) => {
  // 一格 5px:两句之间顶多攒二十来 px,加上恰好换行长高的那一行也到不了 48。10px 一格的话,旧代码会碰巧走开。
  // 不等上一格送达:这块面板画得慢,等的话格与格能隔出两三百毫秒,那就成了滚一下停一下。
  const gentle = (page) => wheels(page, Array(44).fill(-5))
  const end = await swipeWhileTalking(app, bp, BOX, RUN, look, gentle)
  ok(end.gap >= 150, `扫完她还在说,人停在离底 ${end.gap}px`)
})

await inButler('A-12', '★ 自己滚回底之后按一次 ⌥V:走得开', async ({ bp, look, say }) => {
  await hover(bp, BOX)
  await bp.mouse.wheel(0, -500)
  await sleep(400)
  await say(blob(14))
  await sleep(300)
  const away = await look()
  ok(away.gap > 600, `前置:翻上去之后又来了一大段(离底 ${away.gap}px)`)
  await bp.mouse.wheel(0, 5000)
  await until(async () => (await look()).gap <= 2, { timeout: 3000, label: '前置:自己滚回了底' })
  await sleep(300)
  await bp.locator('[data-focus-region="butler-chat"] textarea').focus()
  await bp.keyboard.press('Alt+v')
  await sleep(500)
  const { gap, view } = await look()
  ok(gap >= (view - 48) * 0.9, `停在离底 ${gap}px(一屏 ${view}px)`)
})

await inButler('A-13', '★ 只蹭了十几像素、恰好来了一大段:停手后还跟着', async ({ bp, look, say }) => {
  await hover(bp, BOX)
  await wheels(bp, Array(16).fill(-1), 2, () => say(blob(8)))
  await sleep(900) // 新的一节长开要 0.55s,没长完时离底多远说明不了什么;还跟不跟看下一段
  await say(blob(4))
  await sleep(400)
  const b = await look()
  ok(b.gap <= 2, `再来一段照旧跟着(离底 ${b.gap}px)`)
})

await inButler('A-14', '★ 触控板惯性没停就回车发送:接着跟她的回答', async ({ app, bp, look, say }) => {
  await muteSend(app, 'butler:send')
  await bp.locator('[data-focus-region="butler-chat"] textarea').fill('这句是我刚发的')
  await hover(bp, BOX)
  // 她隔一会儿才开口,这中间没有新内容来贴底,全靠那一阵惯性自己不算数。
  await wheels(bp, HARD, 4, () => bp.keyboard.press('Enter'))
  await sleep(700)
  ok((await sent(app)) === 1, '前置:发出去了')
  const mute = await look()
  ok(mute.gap < 48, `她还没开口:惯性停下来时离底 ${mute.gap}px`)
  await say('这就去办。')
  await sleep(900) // 新开的一节要长 0.55s,长完了再来一句,到了就该贴齐
  await say('办好了。')
  await sleep(400)
  const { gap } = await look()
  ok(gap <= 2, `离底 ${gap}px`)
})

await inButler('A-20', '★ 发完消息惯性还没停就按 ⌥V:真往上翻走一屏', async ({ app, bp, look }) => {
  await muteSend(app, 'butler:send')
  await bp.locator('[data-focus-region="butler-chat"] textarea').fill('这句是我刚发的')
  await hover(bp, BOX)
  await wheels(bp, HARD, 4, () => sendThenPageUp(bp))
  await sleep(700)
  ok((await sent(app)) === 1, '前置:发出去了')
  const { gap, view } = await look()
  ok(gap >= (view - 48) * 0.9, `停在离底 ${gap}px(一屏 ${view}px)`)
})

await inButler('A-28', '★ 往下甩着没停就按 ⌥V:往上走一屏,剩下往下的惯性带不走它', async ({ bp, look }) => {
  await api(bp, () => (document.querySelector('.butler-drawer__chat').scrollTop = 0))
  await sleep(300)
  await hover(bp, BOX)
  await bp.mouse.wheel(0, 700)
  await sleep(500)
  await bp.locator('[data-focus-region="butler-chat"] textarea').focus()
  let from
  await wheels(bp, HARD.map((d) => -d), 4, async () => {
    from = await look()
    await bp.keyboard.press('Alt+v')
  })
  await sleep(500)
  const { gap, view } = await look()
  // 按键前后各有一两格赶不上拦
  ok(gap - from.gap >= (view - 48) * 0.7, `往上走了 ${gap - from.gap}px(一屏 ${view}px)`)
})

await inButler('A-15', '★ 滚动事件派发之前内容又长了 200px:不能当成人翻走了', async ({ bp, look, say }) => {
  // window 捕获阶段早于 React 挂在滚动区上的那个 onScroll。
  await api(bp, () => {
    window.addEventListener('scroll', () => {
      const el = document.querySelector('.butler-drawer__chat')
      el.querySelector('.butler__chat--flow').style.paddingBottom = '200px'
      window.__seen = el.scrollHeight - el.scrollTop - el.clientHeight
    }, { capture: true, once: true })
  })
  await say('接着说。')
  await sleep(400)
  const seen = await api(bp, () => window.__seen)
  ok(seen >= 48, `前置:事件派发时离底确实过了 48px(${seen})`)
  await say('再说一句。')
  await sleep(400)
  const { gap } = await look()
  ok(gap <= 2, `照旧跟着(离底 ${gap}px)`)
})
process.exit(report() ? 0 : 1)
