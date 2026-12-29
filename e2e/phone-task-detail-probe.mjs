// 手机端待办**详情**:点一行能看见全部明细、改得动时间,而且改的东西真的落到电脑上 ——
// 用户 2026-08-08 提("pwa的待办当前无法显示详情,新建待办也无法配置时间等明细信息")。
//
// 为什么必须是 e2e(单测 src/mobile/src/task-sheet.test.ts 钉的是另一半:发出去的是什么形状、
// 只读的那一半、正在打的字不被广播冲掉):
//
//  ① **改完到底存下来了没有。** 这条链路上新加了五个窄口 op(set-title / set-notes / set-tags /
//     set-waiting 与扩了 deadline 的 reschedule),它们各自的入参把关有单测,但"手机上点一下 →
//     WS → 主进程 → tasks.json"这一整条只有真跑一次才知道。判据取**电脑那边** `tasks.list()`
//     的读数,不是手机自己的屏幕 —— 屏幕上那份是它自己刚画的,拿它当证据等于自己给自己作证。
//  ② **`datetime-local` 的时区。** 这个控件的 value 里没有偏移,写错就是整整差 8 小时,而屏幕上
//     只是"时间不对",不报错、不空白。所以这里量的是"手机上填 10:30 → 落盘那个瞬间的**本地**
//     钟点还是 10:30"。
//  ③ **44pt 与"盖满整屏"。** 这一屏在 `.shell` 外面,右滑返回够不到它,唯一的退路就是左上那颗
//     ← —— 它的点击区在 jsdom 里量不出来。而浮层没铺满整屏的话,底下那排 tab 会露出来、
//     点得到,人就会在一屏"看起来还开着"的详情底下切走。
//  ④ **会议那一半是只读的。** 给一个能改的控件不是小毛病:改了会在下一次同步被静默覆盖回去。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/phone-task-detail-probe.mjs

import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, api, check, group, report, ok, eq } from './harness.mjs'
import { defaultSeed, tasks, noAttention } from './seeds.mjs'

const PORT = 47406
const ADDR = '127.0.0.1'

const at = (dayOffset, h, m = 0) => {
  const d = new Date()
  d.setDate(d.getDate() + dayOffset)
  d.setHours(h, m, 0, 0)
  return d.toISOString()
}
const task = (id, title, scheduled, extra = {}) => ({
  id,
  title,
  state: 'TODO',
  tags: [],
  recurrence: null,
  createdAt: at(-3, 9),
  scheduled,
  source: { kind: 'manual' },
  ...extra
})

// 两条就够:一条自己记的(全字段可编辑),一条日历同步来的会议(镜像字段只读)。
// ⚠️ 「今天」用**今天 12:00**,不是"现在 + N 分钟" —— 后者夜里跑会跨到明天、掉进「以后」
//    (那一节默认收起,行压根不渲染,于是探针点不到任何一行)。
const seed = defaultSeed({
  // ⚠️ `calendar: { autoComplete: false, autoClockIn: false }` 是**必须的**,不是洁癖:那两个开关
  //    默认是开的,而「会议结束就自动完成」(meeting-clock 的 tickMeetingClock)会把种子里这场
  //    12:30–13:30 的会**自己办掉** —— 于是"点一下 DONE 之后别的待办没被动到"这类断言会在下午
  //    之后的任何时刻莫名翻红(第一版排查这条花了不少工夫:tasks.json 里两条待办隔 1.8 秒各自
  //    closedAt,看起来像界面在偷偷办事,其实是应用自己那个功能在干正确的事)。
  'butler.json': noAttention({ calendar: { autoClockIn: false, autoComplete: false } }),
  'tasks.json': tasks({
    tasks: [
      task('t-mine', '交周报', at(0, 12), { tags: ['周报'], notes: '上周三件事' }),
      task('t-meet', '和设计组对一版', at(0, 12, 30), {
        scheduledEnd: at(0, 13, 30),
        source: { kind: 'feishu-calendar', externalId: 'ev-1' },
        room: '3层-NO.307 青松厅(6) Acme-A座',
        sourceInfo: '会议链接 https://vc.feishu.cn/j/999'
      })
    ]
  })
})

const M = await launchApp({ seed })

group('手机端待办详情(改完真的落到电脑上)')

const ran = await api(M.page, ({ addr, port }) => window.api.remote.setConfig({ address: addr, port, enabled: true }), {
  addr: ADDR,
  port: PORT
})
ok(ran && ran.state === 'running', `服务起来了(实际 ${JSON.stringify(ran)})`)
const offer = await api(M.page, () => window.api.remote.pair())
ok(offer && offer.url, '拿到配对地址')

// 假手机 = 同一个 Electron 里另开的窗(照 phone-tasks-fold-probe 那份:放行自签证书 /
// show:true + opacity:0 / 不给 preload —— 手机端页面**不该**有那座桥)。
const phone = await (async () => {
  await M.app.evaluate(({ app, BrowserWindow }, u) => {
    app.on('certificate-error', (e, _wc, _u, _err, _cert, cb) => {
      e.preventDefault()
      cb(true)
    })
    const w = new BrowserWindow({
      width: 390,
      height: 844,
      show: true,
      opacity: 0,
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        partition: 'persist:selena-e2e-phone-detail'
      }
    })
    w.setIgnoreMouseEvents(true)
    globalThis.__phone = w
    return w.loadURL(u).then(
      () => 'loaded',
      (e) => 'ERR ' + e.message
    )
  }, offer.url)
  for (let i = 0; i < 60; i++) {
    const w = M.app.windows().find((x) => x.url().startsWith('https://'))
    if (w) return w
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error('等不到手机端窗口')
})()

const errs = []
phone.on('console', (m) => {
  if (m.type() === 'error') errs.push(m.text())
})
phone.on('pageerror', (e) => errs.push('pageerror: ' + e.message))

await phone.waitForFunction(() => document.querySelector('.shell')?.getAttribute('data-conn') === 'open', null, {
  timeout: 15000
})

/** 电脑那边的地面真相 —— 判据一律取这儿,不取手机自己刚画的屏幕。 */
const onDesk = (id) =>
  api(M.page, async (taskId) => (await window.api.tasks.list()).tasks.find((t) => t.id === taskId) ?? null, id)

/**
 * 按标题点开清单里的某一行。
 *
 * ⚠️ 等的条件是「**这一屏上的标题就是它**」,不是「浮层开着」:详情是按需 import 的,而浮层
 * 一旦建出来就一直在 DOM 里 —— 只等"开着"的话,上一条还开着时这一等会立刻返回,后面几条断言
 * 就跑在了上一条待办的屏幕上。
 */
const openRow = async (title) => {
  await phone.evaluate((t) => {
    const row = Array.from(document.querySelectorAll('#pane-tasks .row')).find((r) =>
      (r.querySelector('.row__t')?.textContent ?? '').includes(t)
    )
    row?.click()
  }, title)
  await phone.waitForFunction(
    (t) => {
      const host = document.getElementById('taskview')
      if (!host || host.hidden) return false
      const now = host.querySelector('[data-field="title"]')?.value ?? host.querySelector('.tsheet__title--ro')?.textContent ?? ''
      return now.includes(t)
    },
    title,
    { timeout: 10000 }
  )
}

/**
 * 收起详情。
 *
 * ⚠️ 选择器**必须带 `#taskview`**:`data-act="close"` 在这份页面里有两个主人 —— 「点开的文件」
 * 那个浮层(`#fileview`,常驻 DOM 里、排在前面)也有一颗。不限定的话这一下点的是它,详情压根
 * 没关,而后面几条断言会在一个"上一条待办还开着"的屏幕上跑(第一版就是这么让 TD5 之后的顺序
 * 全乱掉的)。
 */
const closeSheet = async () => {
  await phone.evaluate(() => document.querySelector('#taskview [data-act="close"]')?.click())
  await phone.waitForFunction(() => !!document.getElementById('taskview')?.hidden, null, { timeout: 5000 })
}

/** 详情那一屏的一份读数。 */
const measure = () =>
  phone.evaluate(() => {
    const host = document.getElementById('taskview')
    const back = host.querySelector('.tsheet__back')
    const title = host.querySelector('[data-field="title"]')
    const rect = host.getBoundingClientRect()
    const tabs = document.querySelector('.tabs')?.getBoundingClientRect() ?? null
    return {
      hidden: host.hidden,
      // 盖满整屏?(底下那排 tab 不该露出来 —— 露出来就点得到,人会在一屏还开着的详情底下切走)
      covers: rect.width >= window.innerWidth - 0.5 && rect.height >= window.innerHeight - 0.5,
      // 浮层的层级必须**盖得住** tab 那排(它们是兄弟节点,靠 z-index 说话)
      z: Number(getComputedStyle(host).zIndex || 0),
      tabsCovered: tabs ? rect.top <= tabs.top && rect.bottom >= tabs.bottom : false,
      backH: back ? back.getBoundingClientRect().height : 0,
      backW: back ? back.getBoundingClientRect().width : 0,
      eyebrow: (host.querySelector('.tsheet__eyebrow')?.textContent ?? '').trim(),
      titleValue: title ? title.value : null,
      titleReadOnlyText: (host.querySelector('.tsheet__title--ro')?.textContent ?? '').trim(),
      scheduledType: host.querySelector('[data-field="scheduled"]')?.getAttribute('type') ?? null,
      scheduledValue: host.querySelector('[data-field="scheduled"]')?.value ?? null,
      hasDeadline: !!host.querySelector('[data-field="deadline"]'),
      notes: host.querySelector('[data-field="notes"]')?.value ?? null,
      notesTag: host.querySelector('[data-field="notes"]')?.tagName ?? null,
      states: Array.from(host.querySelectorAll('.tchips .tchip')).map((b) => b.textContent.trim()),
      tags: Array.from(host.querySelectorAll('.ttag')).map((e) => e.textContent.trim()),
      // 各小节的标题(「标签」「会议信息」「备注…」)。判"有没有留一个空的小节"要看这份,
      // 不能在整屏文字里找「标签」二字 —— 会议那句解释里就有这两个字。
      labels: Array.from(host.querySelectorAll('.tsheet__label')).map((e) => e.textContent.trim()),
      hasTagInput: !!host.querySelector('[data-field="tagin"]'),
      // 会议那条改不动时必须**当场说清为什么**
      hint: Array.from(host.querySelectorAll('.tsheet__hint')).map((p) => p.textContent.trim()).join(' | '),
      srcinfo: (host.querySelector('.tsheet__srcinfo')?.textContent ?? '').trim(),
      body: host.textContent.replace(/\s+/g, ' ').trim()
    }
  })

/** 在某个字段里填值并触发 change(和真人填完日期/失焦是同一条路)。 */
const fill = async (field, value) => {
  await phone.evaluate(
    ({ f, v }) => {
      const el = document.querySelector(`[data-field="${f}"]`)
      el.value = v
      el.dispatchEvent(new Event('change', { bubbles: true }))
    },
    { f: field, v: value }
  )
  await new Promise((r) => setTimeout(r, 400))
}

let m
await check('TD1', '点一行:详情盖满整屏,← 过 44pt,明细都在', async () => {
  await phone.evaluate(() => document.querySelector('[data-tab="tasks"]')?.click())
  await phone.waitForSelector('#pane-tasks .row', { timeout: 10000 })
  await openRow('交周报')
  m = await measure()
  ok(m.covers, '浮层该盖满整屏')
  ok(m.tabsCovered && m.z >= 40, `该盖住底部那排 tab(z=${m.z})`)
  // ③ 唯一的退路,右滑返回够不到这一屏
  ok(m.backH >= 44 && m.backW >= 44, `← 的点击区该 ≥44pt(实际 ${m.backW.toFixed(1)}×${m.backH.toFixed(1)})`)
  eq(m.titleValue, '交周报', '标题该是那一条,而且可编辑')
  eq(m.scheduledType, 'datetime-local', '计划该是真的日期时间控件')
  ok(m.hasDeadline, '截止那一行也要在(它和计划是并排的两行)')
  eq(m.notes, '上周三件事', '备注该原样出现')
  eq(m.notesTag, 'TEXTAREA', '备注该是能写的多行框')
  ok(m.tags.some((t) => t.includes('周报')), `标签该在(实际 ${JSON.stringify(m.tags)})`)
  ok(m.hasTagInput, '普通待办该给加标签的入口')
  // 状态那排照工作流画(种子里是 TODO | DONE/CANCELLED)
  ok(m.states.includes('TODO') && m.states.includes('DONE'), `状态该照工作流画(实际 ${JSON.stringify(m.states)})`)
  // ⑥ 这一屏改不了的两件事要说出来,不是摆两个按不动的控件
  ok(/重复规则和删除/.test(m.hint), `该说清哪些事要回电脑上做(实际「${m.hint}」)`)
})

await check('TD2', '★ 计划时间显示的是本地钟点,不是 UTC(差 8 小时那条)', async () => {
  const desk = await onDesk('t-mine')
  const d = new Date(desk.scheduled)
  const p = (n) => String(n).padStart(2, '0')
  const want = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
  eq(m.scheduledValue, want, '框里那个字面量该等于落盘那个瞬间的本地钟点')
})

await check('TD3', '★ 在手机上配一个截止时间 —— 电脑那边真的多了这个字段', async () => {
  const before = await onDesk('t-mine')
  ok(!before.deadline, '种子里本来没有截止时间')
  const d = new Date()
  d.setDate(d.getDate() + 2)
  const p = (n) => String(n).padStart(2, '0')
  const literal = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T18:45`
  await fill('deadline', literal)
  const after = await onDesk('t-mine')
  ok(after.deadline, '电脑那边该有截止时间了')
  const got = new Date(after.deadline)
  // ★ 时区那一条:手机上填的 18:45 落盘之后的**本地**钟点还得是 18:45
  eq(`${p(got.getHours())}:${p(got.getMinutes())}`, '18:45', `落盘的钟点该是 18:45(实际 ${after.deadline})`)
  eq(got.getDate(), d.getDate(), '日期也该是那一天')
  // 只动这一个字段 —— 计划时间不该被顺手清掉
  eq(after.scheduled, before.scheduled, '计划时间一个字都不该动')
})

await check('TD4', '备注 / 标签 / 等别人:各自落到电脑上,互不牵连', async () => {
  await fill('notes', '这周只有一件事:把周报交了')
  let desk = await onDesk('t-mine')
  eq(desk.notes, '这周只有一件事:把周报交了', '备注该存下来了')

  await phone.evaluate(() => {
    const el = document.querySelector('[data-field="tagin"]')
    el.value = '#家里'
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  await new Promise((r) => setTimeout(r, 400))
  desk = await onDesk('t-mine')
  // `#` 是界面上的装饰,不进标签本身
  eq(JSON.stringify(desk.tags), JSON.stringify(['周报', '家里']), `标签该多一个「家里」(实际 ${JSON.stringify(desk.tags)})`)
  eq(desk.notes, '这周只有一件事:把周报交了', '加标签不该动备注')

  await phone.evaluate(() => document.querySelector('[data-act="waiting"]')?.click())
  await new Promise((r) => setTimeout(r, 400))
  desk = await onDesk('t-mine')
  eq(desk.waiting, true, '「等别人」那面旗子该立起来了')
})

await check('TD5', '★ 日历会议:标题/时间/标签一个输入框都不给,而且说清为什么', async () => {
  await closeSheet()
  await openRow('和设计组对一版')
  const mm = await measure()
  eq(mm.titleValue, null, '标题不该是输入框')
  eq(mm.titleReadOnlyText, '和设计组对一版', '标题该是纯文本')
  eq(mm.scheduledType, null, '计划不该给日期控件(改了会被下一次同步覆盖回去)')
  ok(!mm.hasDeadline, '截止也不给')
  ok(!mm.hasTagInput, '标签不给编辑')
  // 一场没打标签的会:那一节整个不渲染(留个小标题配一片空白读起来像坏了)
  ok(!mm.labels.includes('标签'), `没有标签的会议不该留一个空的「标签」小节(实际 ${JSON.stringify(mm.labels)})`)
  ok(/由飞书上这场会议决定/.test(mm.hint), `该说清为什么改不了(实际「${mm.hint}」)`)
  // 会议信息那块只读、但有用:会议室给全名、链接可点
  ok(mm.srcinfo.includes('3层-NO.307'), `会议室该给全名(实际「${mm.srcinfo}」)`)
  ok(mm.body.includes('备注(你写的,同步不会覆盖)'), '备注要标明是人的地盘')
  // 备注**不在**镜像字段里,所以会议的备注照样写得进去
  await fill('notes', '记得带上上次那版')
  const desk = await onDesk('t-meet')
  eq(desk.notes, '记得带上上次那版', '会议的备注该存下来了')
  eq(desk.title, '和设计组对一版', '标题一个字都没被动')
})

await check('TD6', '★ 「明细」:记一件事之后直接进详情,在那儿配时间 —— 新那条真的建出来了', async () => {
  await closeSheet()
  // 输入框只剩壳底下那一条了(2026-08-09:清单顶上那一排拆了,一屏两个「记一件事」的框
  // 谁都不知道该用哪个)——「明细」跟着搬进了那一排,只在待办屏露面。
  const moreShown = await phone.evaluate(() => !document.getElementById('qmore').hidden)
  ok(moreShown, '待办屏上那颗「明细」该露面')
  // 它长在输入框**左边**、和别的屏上那颗「＋」同一个槽位同一身圆形几何(2026-08-09),
  // 而且是**图标**不是那两个字 —— 名字改挂 aria-label,读屏和这支探针都还找得到它。
  const more = await phone.evaluate(() => {
    const q = document.getElementById('qmore')
    const r = q.getBoundingClientRect()
    const say = document.getElementById('say').getBoundingClientRect()
    return {
      w: Math.round(r.width),
      h: Math.round(r.height),
      leftOfInput: r.right <= say.left + 1,
      text: (q.textContent ?? '').trim(),
      label: q.getAttribute('aria-label'),
      marks: q.querySelector('svg')?.children.length ?? 0
    }
  })
  ok(more.leftOfInput, '「明细」该在输入框左边(和别的屏上的「＋」同一个槽位)')
  eq(`${more.w}×${more.h}`, '42×42', '和「＋」、语音球等高等宽(那一排三样并排,不等高就是一大一小)')
  eq(more.text, '', '按钮里不该再有「明细」两个字')
  eq(more.label, '明细', '名字得留在 aria-label 上')
  // 空的 <svg></svg> 在屏幕上和"没这枚图标"长得一模一样
  ok(more.marks > 0, '里面得真的画了东西(推子那两条线 + 旋钮)')
  const inPane = await phone.evaluate(() => document.querySelectorAll('#pane-tasks input').length)
  eq(inPane, 0, '清单里不该再有自己的输入框(一屏只留底下那一个)')
  await phone.evaluate(() => {
    const q = document.getElementById('say')
    q.value = '订下周评审的会议室'
    q.dispatchEvent(new Event('input'))
  })
  const disabledBefore = await phone.evaluate(() => document.getElementById('qmore').disabled)
  ok(!disabledBefore, '有字之后那颗键该能按')
  await phone.evaluate(() => document.getElementById('qmore').click())
  await phone.waitForFunction(() => !document.getElementById('taskview')?.hidden && !!document.querySelector('[data-field="title"]'), null, { timeout: 10000 })
  const mm = await measure()
  eq(mm.titleValue, '订下周评审的会议室', '详情该开在刚记的那条上')

  const d = new Date()
  d.setDate(d.getDate() + 5)
  const p = (n) => String(n).padStart(2, '0')
  await fill('scheduled', `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T09:30`)
  const made = await api(M.page, async () => {
    const list = await window.api.tasks.list()
    return list.tasks.find((t) => t.title === '订下周评审的会议室') ?? null
  })
  ok(made, '电脑那边该有这条新待办')
  const got = new Date(made.scheduled)
  eq(`${p(got.getHours())}:${p(got.getMinutes())}`, '09:30', `新那条的计划时间该是 09:30(实际 ${made.scheduled})`)
  // 空着的时候那颗键按不动(它会真的建出一条,而远程刻意没有删除)
  await closeSheet()
  const disabledAfter = await phone.evaluate(() => document.getElementById('qmore').disabled)
  ok(disabledAfter, '记完之后输入框空了,那颗键该回到按不动')
})

await check('TD7', '★ 点完成态走的是 completeTask(重复才推得下去),而不是 set-state', async () => {
  await openRow('交周报')
  // 顺手把这一下**真的发出去的帧**收下来:下面两条断言看的是落盘结果,而"到底发了几帧、发的是
  // 哪个 op"是排查时唯一能一眼看清的东西(这一屏出过"一次点击发了两条 op"的问题,见 TD8)。
  const sent = await phone.evaluate(() => {
    globalThis.__sent = []
    const orig = WebSocket.prototype.send
    WebSocket.prototype.send = function (d) {
      if (typeof d === 'string') globalThis.__sent.push(d)
      return orig.call(this, d)
    }
    const chips = Array.from(document.querySelectorAll('.tchips .tchip'))
    chips.find((b) => b.textContent.trim() === 'DONE')?.click()
    return new Promise((r) => setTimeout(() => r(globalThis.__sent), 600))
  })
  const writes = sent.map((s) => JSON.parse(s)).filter((f) => f.op && f.op !== 'tasks.list')
  eq(writes.length, 1, `一次点击该只发一条写请求(实际 ${JSON.stringify(writes)})`)
  eq(writes[0].op, 'tasks.complete', `走的该是 completeTask(实际 ${writes[0].op})`)
  await new Promise((r) => setTimeout(r, 500))
  const desk = await onDesk('t-mine')
  eq(desk.state, 'DONE', '状态该是 DONE')
  // ★ 判据是 `completions` / `closedAt` —— 只有 completeTask 会写它们。走 set-state 也能把
  //   state 变成 DONE,而那条路会把重复待办的循环悄悄掐断(桌面端详情面板踩过这个洞)。
  ok(
    (Array.isArray(desk.completions) && desk.completions.length > 0) || !!desk.closedAt,
    `该留下完成的痕迹(completions=${JSON.stringify(desk.completions)} closedAt=${desk.closedAt})`
  )
  // ★★ 只该办掉**屏幕上这一条** —— 上面那个僵尸监听洞的第二道岗(第一道是这一节开头收下来的
  //    那几帧)。⚠️ 这条断言成立的前提是种子里关掉了「会议结束自动完成」,见文件顶上那段。
  const other = await onDesk('t-meet')
  eq(other.state, 'TODO', `别的待办一个都不该被顺手办掉(t-meet 实际 ${other.state} / closedAt=${other.closedAt})`)
})

await check('TD8', '★★ 取代码那几十毫秒里连点两行:后面点一下动作,只有一条待办被动到', async () => {
  await closeSheet()
  // 这条钉的是那个真存在过的洞:详情是按需 import 的,两次点击都看到"还没有浮层"时会在同一个
  // 节点上建出两个实例,旧那个的监听还挂着、记着上一条的 id —— 于是点一下动作会动到**两条**待办,
  // 而屏幕上一切正常(单测 tasks-view.test.ts 里那条量的是同一件事:一次点击发了两条 op)。
  // 这里用「等别人」而不是「完成」:它可逆,而且两条种子待办的初值都看得出来。
  const before = await Promise.all([onDesk('t-meet'), onDesk('t-mine')])
  await phone.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('#pane-tasks .row'))
    rows[0]?.click()
    rows[1]?.click()
  })
  await phone.waitForFunction(() => !document.getElementById('taskview')?.hidden, null, { timeout: 10000 })
  // 只该有一套详情的 DOM
  const sheets = await phone.evaluate(() => document.querySelectorAll('#taskview .tsheet__body').length)
  eq(sheets, 1, '同一个宿主里只该有一套详情')
  const openedId = await phone.evaluate(() => {
    const host = document.getElementById('taskview')
    return host.querySelector('[data-field="title"]')?.value ?? host.querySelector('.tsheet__title--ro')?.textContent ?? ''
  })
  await phone.evaluate(() => document.querySelector('#taskview [data-act="waiting"]')?.click())
  await new Promise((r) => setTimeout(r, 500))
  const after = await Promise.all([onDesk('t-meet'), onDesk('t-mine')])
  const flipped = after.filter((t, i) => (t?.waiting ?? false) !== (before[i]?.waiting ?? false))
  eq(flipped.length, 1, `只该有一条待办的旗子变了(屏幕上开着的是「${openedId}」,实际变了 ${flipped.length} 条)`)
})

ok(errs.length === 0, `手机端不该有控制台报错(实际 ${JSON.stringify(errs.slice(0, 3))})`)

// 出图给人看观感(断言看不出"读起来对不对"):自己记的那条 / 会议那条各一张。
// ⚠️ 不能用 `phone.screenshot()` —— 假手机窗是 opacity:0,那条路在不可见窗口上不返回。
const snap = async (name) => {
  await new Promise((r) => setTimeout(r, 400))
  const dataUrl = await M.app.evaluate(async () => (await globalThis.__phone.webContents.capturePage()).toDataURL())
  const f = join(process.cwd(), 'e2e', 'shots', name)
  writeFileSync(f, Buffer.from(dataUrl.split(',')[1], 'base64'))
  console.log('截图:', f)
}
await snap('phone-task-detail.png')
await closeSheet()
await openRow('和设计组对一版')
await snap('phone-task-detail-meeting.png')
// 第三张给的是**清单本身**:「明细」那颗键换成图标、搬到输入框左边之后,只有真出图才看得出
// 它和别的屏上那颗「＋」是不是同一颗键(尺寸和位置有断言,观感没有)。
await closeSheet()
await phone.evaluate(() => {
  const q = document.getElementById('say')
  q.value = '订下周评审的会议室'
  q.dispatchEvent(new Event('input'))
})
await snap('phone-tasks-compose.png')

await api(M.page, () => window.api.remote.setConfig({ enabled: false }))
await M.app.close()
if (process.env.SELENA_E2E_KEEP !== '1') rmSync(M.profile, { recursive: true, force: true })
process.exit(report() ? 0 : 1)
