// 用量详情的专项验收 —— 走**设置页那条路**(设置 → 用量)。
//
// 为什么非要真跑:这次改动的风险几乎全在布局和真链路上,单测一条都够不着 ——
//   * 7 根堆叠柱的高度是按当天占比算的行内 style。"最高那根是不是满格""没跑过的那天有没有从
//     图上消失",只能量像素(jsdom 没有布局引擎,getBoundingClientRect 全是 0)。
//   * 数据链路是 renderer → preload → ipcMain → 扫文件系统。这条链任何一节断了,面板都停在
//     一句「正在统计…」—— **而那看起来很正常**,正是最该被自动化盯住的失败形态。
//
// **pill 那条路能被测到,靠的是 `reconcileUsage` 的宽限期**,这里的因果值得写下来:
// pill 只在拿得到账号用量时才渲染,而账号用量来自 SDK 的 `/usage`、要真实登录态;harness 把
// HOME 指进了临时 profile(铁律 1),那里没有登录态,`normalizeUsage` 一路返回
// `{available:false}`。修之前,往 localStorage 塞的缓存会被挂载后第一次轮询直接覆盖掉,pill 消失,
// 这条路根本测不了 —— 而那正是那个 bug 本身(见 shared/usage.ts 的 `reconcileUsage`)。
// 修之后:缓存里那份 available:true 先渲染出 pill,随后回来的 available:false 落在宽限期内
// (轮询 45 秒一次,探针几秒就跑完,只会撞上一次),pill 稳稳留着。
// 所以下面 usage-1 那条**同时是那个 bug 的回归闸**:哪天有人把宽限期去掉,它第一个红。
//
// 数据从哪来:usage-ledger 读的是 `claudeHomeDir()/projects`(usage-ledger.ts),而主进程启动时
// 无条件设 `CLAUDE_CONFIG_DIR=<userData>/claude-home` —— 所以种在 profile 的 `claude-home/projects/`
// 下,扫到的就只有它们:碰不到用户真实的会话记录,数字也完全可预期。
// ⚠️ **不是 `.claude/projects/`(2026-10-31 修正)**:会话落点搬进 claude-home 之后这支一直种错地方,
//    详情区恒为「近 7 天没有任何模型请求」,4/20 —— 和 helm-mini 09-18 那次同一个坑。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/usage-detail-probe.mjs

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { check, eq, group, launchApp, ok, report, shot, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('用量详情')

/** 造一条 assistant 行,字段名照抄真实日志。 */
function line(dayOffset, { output = 0, cacheRead = 0, w1h = 0, model = 'claude-opus-5', id } = {}) {
  const d = new Date()
  d.setDate(d.getDate() - dayOffset)
  d.setHours(12, 0, 0, 0)
  return JSON.stringify({
    type: 'assistant',
    timestamp: d.toISOString(),
    message: {
      id: id ?? `msg_${dayOffset}_${output}_${cacheRead}_${Math.random().toString(36).slice(2, 8)}`,
      model,
      usage: {
        input_tokens: 2,
        output_tokens: output,
        cache_read_input_tokens: cacheRead,
        cache_creation_input_tokens: w1h,
        cache_creation: { ephemeral_1h_input_tokens: w1h, ephemeral_5m_input_tokens: 0 }
      }
    }
  })
}

const BIG = { output: 20_000, cacheRead: 4_000_000, w1h: 90_000 }

// 1 天前给 6 条(最高那根),其余各 2 条;**3 天前刻意一条都不给** —— 空的那天必须仍然占位。
const SESSION = [
  ...[0, 1, 2, 4, 5, 6].flatMap((d) => Array.from({ length: d === 1 ? 6 : 2 }, () => line(d, BIG))),
  line(2, { output: 500, cacheRead: 30_000, model: 'claude-haiku-4-5-20251001' }),
  // 同一个 id 写两遍 —— 真实日志里 45% 的消息是这样重复的,去重没生效的话所有数字翻倍。
  line(4, { ...BIG, id: 'dup-me' }),
  line(4, { ...BIG, id: 'dup-me' })
].join('\n')

// ── 习惯那一块的种子 ──────────────────────────────────────────────────────────
//
// 三件事要一起造出来,缺一条就验不到:
//  · 够数的人机会话(规则有样本门槛,少于 5 个只会给一句「还看不出习惯」);
//  · 明显偏向 shell 的搜索(该用 Grep 工具却走 grep)—— 这是「可以改的」那栏的内容;
//  · 一个 Selena 自己的后台会话(在 userData 里起),它必须被排除在统计之外。
//
// 而且这些会话的 cwd 故意落在 `/Users/e2e/other/alpha` —— 和 workspace 那个 alpha 末段同名,
// 正好把「两行一模一样的项目名」那个 bug 一起钉住。

/** 应用的 userData 就是这个 profile —— 后台会话的启动目录要写它,所以得先建出来。 */
const profile = mkdtempSync(join(tmpdir(), 'selena-e2e-'))

/** 一条带 cwd 的普通行 —— 项目归属和「是不是后台会话」都从这里读。entrypoint 两边一样,和真日志一致。 */
function head(cwd) {
  return JSON.stringify({
    type: 'user',
    cwd,
    entrypoint: 'sdk-ts',
    timestamp: new Date().toISOString(),
    message: { role: 'user', content: '帮我看看这个' }
  })
}

/** 一条助手消息,带 n 个工具调用。`cmd` 给 Bash,不给就是 Grep 工具。 */
function tools(id, n, cmd) {
  const content = Array.from({ length: n }, (_, i) =>
    cmd
      ? { type: 'tool_use', id: `${id}-t${i}`, name: 'Bash', input: { command: cmd } }
      : { type: 'tool_use', id: `${id}-t${i}`, name: 'Grep', input: { pattern: 'foo' } }
  )
  return JSON.stringify({
    type: 'assistant',
    timestamp: new Date().toISOString(),
    message: { id, model: 'claude-opus-5', content }
  })
}

/** 一个人机会话:一条极小的计费行(不这么给,整个文件会因为落在窗口外被丢掉)+ 一堆工具调用。 */
function habitSession(i) {
  return [
    head('/Users/e2e/other/alpha'),
    line(0, { output: 10 }),
    ...Array.from({ length: 10 }, (_, k) => tools(`h${i}-m${k}`, 4, 'grep -rn foo src/')),
    tools(`h${i}-g`, 1)
  ].join('\n')
}

const habitSeed = {}
for (let i = 0; i < 6; i += 1) habitSeed[`claude-home/projects/-Users-e2e-other-alpha/hab-${i}.jsonl`] = habitSession(i)
// 后台会话:量给得很大,好让「它被排除了」这件事一眼能验 —— 混进去的话统计口径全歪。
habitSeed['claude-home/projects/-Users-e2e-bg/bg-1.jsonl'] = [
  head(profile),
  line(0, { output: 10 }),
  ...Array.from({ length: 20 }, (_, k) => tools(`bg-m${k}`, 4, "sed -i '' 's/a/b/' src/x.ts"))
].join('\n')

const M = await launchApp({
  profile,
  seed: {
    ...defaultSeed(),
    ...habitSeed,
    'claude-home/projects/-Users-e2e-workspace-alpha/sess-a.jsonl': [head('/Users/e2e/workspace/alpha'), SESSION].join('\n'),
    'claude-home/projects/-Users-e2e-workspace-beta/sess-b.jsonl': [
      head('/Users/e2e/workspace/beta'),
      line(1, { output: 1000, cacheRead: 200_000, w1h: 10_000 })
    ].join('\n')
  }
})
const page = M.page
await sleep(1400)

/** 7 天窗口的重置时刻 —— 缓存快照和下面那份趋势记录必须是同一代,图才会画(weekTrendView)。 */
const RESET_7D = Date.now() + 2.7e8
/** 上一次成功探到的账号用量 —— 冷启动时 pill 就是从这份缓存起画的(App.tsx `selena:usage`)。 */
const CACHED_USAGE = {
  available: true,
  subscriptionType: 'max',
  windows: [
    {
      key: 'five_hour',
      label: 'Session · 5 小时',
      utilization: 16,
      resetsAt: new Date(Date.now() + 3.2e6).toISOString()
    },
    {
      key: 'seven_day',
      label: 'Weekly · 7 天',
      utilization: 45,
      resetsAt: new Date(RESET_7D).toISOString()
    }
  ]
}
/**
 * 本周期「7 天」的采样记录(useAccountUsage.ts `selena:usage-week-trend`,形状见 shared/usage-trend.ts)。
 * 种的是**最高的那种形态**:周期中途才开始记(带 pre 缺口 → 结论句后面多一句括注、折成两行)+
 * 中间一段 mid 缺口 + 图例四项全出。usage-pill-4 的"不需要滚动"量的就是这个最坏情况。
 * harness 里探测恒答 available:false,applyUsage 不会往里追加,所以这份记录在整支探针里保持原样。
 */
const H_MS = 3.6e6
const START_7D = RESET_7D - 7 * 24 * H_MS
const WEEK_TREND = {
  v: 1,
  resetsAt: RESET_7D,
  runs: [
    { t0: START_7D + 20 * H_MS, t1: START_7D + 22 * H_MS, u: 12 },
    { t0: START_7D + 22.1 * H_MS, t1: START_7D + 30 * H_MS, u: 20 },
    { t0: START_7D + 40 * H_MS, t1: START_7D + 44 * H_MS, u: 33 },
    { t0: START_7D + 44.1 * H_MS, t1: START_7D + 92 * H_MS, u: 45 }
  ]
}
await page.evaluate(
  ([u, t]) => {
    localStorage.setItem('selena:usage', JSON.stringify(u))
    localStorage.setItem('selena:usage-week-trend', JSON.stringify(t))
  },
  [CACHED_USAGE, WEEK_TREND]
)
await page.reload()
await sleep(1800) // 留够时间让挂载后那次 `agent:usage` 轮询回来(它会答 available:false)

await check('usage-pill-1', '探测答「用不了」时,pill 靠缓存留住,不闪没', async () => {
  // ★ 这条同时是 `reconcileUsage` 宽限期的回归闸:修之前,挂载后第一次轮询回来的
  //   `{available:false}` 会把缓存值直接覆盖掉,pill 消失(而重启又会回来 —— 时有时无)。
  const pill = await page.$('.usage__pill')
  ok(pill, 'pill 应该还在(轮询已经答过一次 available:false 了)')
  const text = await page.$eval('.usage__pill', (e) => e.textContent.replace(/\s+/g, ' ').trim())
  // ⚠️ pill 上现在只有**一格** —— 2026-08-11 从"两格并排"合成"更紧张的那一个"
  //    (App.tsx:7016 那段注释写着「别改回去」,判断在 shared/usage.ts 的 tightestLeg)。
  //    缓存里 5 小时 16% / 7 天 45%,更紧张的是 7 天,所以脸上就该是「7 天 45%」。
  //    原断言 `/16%/ && /45%/` 是照两格那版写的,从那次改动起一直红着。
  ok(/7 天/.test(text) && /45%/.test(text), `脸上是更紧张的那一格,值来自缓存(实测:${text})`)
  // 另一格没丢,只是挪进了 tooltip(usageHint 把两窗都列出来)—— 这一条才是
  // 「缓存里两个窗口都留住了」的真闸,顺带钉住"合并不等于丢数据"。
  const hint = await page.$eval('.usage__pill', (e) => e.getAttribute('title') ?? '')
  ok(/16%/.test(hint) && /45%/.test(hint), `tooltip 里两窗都在(实测:${hint})`)
})

await check('usage-pill-2', '点开是原来那两格,并且多一行「详情」', async () => {
  await page.click('.usage__pill')
  await page.waitForSelector('.usage__menu', { timeout: 5000 })
  eq(await page.$$eval('.usage__menu .usage__row', (n) => n.length), 2, '窗口行数')
  ok(await page.$('.usage__detail-toggle'), '要有「详情」这一行')
})

await check('usage-pill-3', '点「详情」把数据拉回来,图真的画出来了', async () => {
  await page.click('.usage__detail-toggle')
  // 链路任何一节断了都会停在「正在统计…」上 —— 所以等的是**图出来**,不是等那句话消失。
  await page.waitForSelector('.usage__detail .uzd__cols .uzd__col', { timeout: 25000 })
  eq(await page.$$eval('.usage__detail .uzd__col', (n) => n.length), 7, '柱子根数')
})

await check('usage-pill-3b', '详情顶部有本周期趋势图,线和结论都画出来了', async () => {
  // 只验"挂上了"不够:同一代判断错了(resetsAt 对不上)会退化成那一行「还没采到」,DOM 照样在。
  const r = await page.evaluate(() => {
    const tr = document.querySelector('.usage__detail .uzd-tr')
    const first = document.querySelector('.usage__detail')?.firstElementChild
    const line = tr?.querySelector('.uzd-tr__line')
    return {
      isFirst: first === tr,
      lines: tr?.querySelectorAll('.uzd-tr__line').length ?? 0,
      // 取最宽那段:第一段可能只有几小时(种的是 20h→30h),量它会把"画出来了"判成没画。
      lineW: Math.max(0, ...[...(tr?.querySelectorAll('.uzd-tr__line') ?? [])].map((e) => e.getBoundingClientRect().width)),
      stroke: line ? getComputedStyle(line).strokeWidth : '',
      holes: tr?.querySelectorAll('.uzd-tr__bridge').length ?? 0,
      verdict: tr?.querySelector('.uzd-tr__verdict')?.textContent ?? '',
      key: tr?.querySelector('.uzd-tr__key')?.textContent ?? '',
      holeLab: tr?.querySelector('.uzd-tr__holelab')?.textContent ?? '',
      verdictH: tr?.querySelector('.uzd-tr__verdict')?.getBoundingClientRect().height ?? 0,
      empty: !!tr?.querySelector('.uzd-tr__empty')
    }
  })
  ok(r.isFirst, '趋势图要在详情的最上面(它和上面两根条同一个数据源)')
  ok(!r.empty, '不该退化成「还没采到」—— 种的记录和缓存快照是同一代')
  eq(r.lines, 2, '实线按 mid 缺口切成两段')
  eq(r.holes, 2, '两处缺口(pre + mid)各一条点线')
  ok(r.lineW > 100 && parseFloat(r.stroke) >= 1.5, `实线要真的画出来(宽 ${r.lineW}px,线宽 ${r.stroke})`)
  ok(/重置时约用到 \d+%/.test(r.verdict), `结论句(实测:${r.verdict})`)
  // 「开始记录前」直接标在斜纹里,不进结论句 —— 放结论句会折成两行,usage-pill-4 就红(实测超 35px)。
  eq(r.holeLab, '开始记录前', 'pre 缺口里的直接标注')
  ok(/没有记录/.test(r.key), `图例要解释斜纹(实测:${r.key})`)
  ok(r.verdictH < 30, `结论句只占一行(实测高 ${r.verdictH}px)`)
})

await check('usage-pill-4', '★ 展开后一屏看得全 —— 不需要滚动', async () => {
  // 这条是「一次性看全」那次改动的回归闸。`.picker__menu` 基类锁着 max-height:320px,
  // 详情要把它覆盖掉;而单列时内容 729px、窗口只有 800px,只剩 7px 余量 —— 所以还改成了两列。
  // 任何一头退回去(有人删了 max-height 覆盖、或把两列改回单列、或往里塞更多内容),这里就红。
  const box = await page.evaluate(() => {
    const m = document.querySelector('.usage__menu')
    const r = m.getBoundingClientRect()
    return {
      scrolls: m.scrollHeight > m.clientHeight + 1,
      contentH: m.scrollHeight,
      h: Math.round(r.height),
      w: Math.round(r.width),
      right: Math.round(r.right),
      left: Math.round(r.left),
      bottom: Math.round(r.bottom),
      vw: innerWidth,
      vh: innerHeight
    }
  })
  ok(!box.scrolls, `详情不该需要滚动(内容 ${box.contentH}px / 可视 ${box.h}px,窗口高 ${box.vh})`)
  ok(box.bottom <= box.vh + 1, `底边不能出屏(bottom=${box.bottom} vh=${box.vh})`)
  ok(box.right <= box.vw + 1, `右缘不能出屏(right=${box.right} vw=${box.vw})`)
  ok(box.left >= -1, `左缘不能出屏(left=${box.left} —— 面板往左长,窄窗口下最容易在这儿翻车)`)
})

await check('usage-pill-5', '两列都排上了,不是挤成一列', async () => {
  // 两列是"一屏看得下"的前提。用两个子块的 y 坐标判断:同一行 = 真的并排。
  const cols = await page.$$eval('.usage__detail .uzd__grid > div', (n) =>
    n.map((e) => ({ top: Math.round(e.getBoundingClientRect().top), w: Math.round(e.getBoundingClientRect().width) }))
  )
  eq(cols.length, 2, '详情区应该是两块')
  ok(Math.abs(cols[0].top - cols[1].top) < 20, `两块要并排(top 分别是 ${cols[0].top} / ${cols[1].top})`)
  ok(cols[0].w > 200 && cols[1].w > 200, `两列都要有可用宽度(实测 ${cols[0].w} / ${cols[1].w})`)
})

await shot(page, 'usage-pill-detail')

await check('usage-pill-6', '「完整报告 →」落到设置页的用量分区', async () => {
  await page.click('.usage__detail .uzd__link')
  await page.waitForSelector('.settings__nav', { timeout: 8000 })
  const active = await page.$eval('.settings__navitem.is-active', (e) => e.textContent.trim())
  eq(active, '用量', '应该直接落在「用量」这一页')
})

// 上一条已经把设置页开在「用量」上了 —— 下面几条接着在这一页上验完整报告那侧。
await check('usage-detail-1', '设置页的完整报告也把图画出来了', async () => {
  await page.waitForSelector('.uzd__rank-row', { timeout: 25000 })
  const cols = await page.$$eval('.settings .uzd__cols .uzd__col', (n) => n.length)
  eq(cols, 7, '柱子根数(近 7 天,每天一根)')
})

await check('usage-detail-2', '空的那天仍占一个位置,最高那根接近满格', async () => {
  const heights = await page.$$eval('.settings .uzd__col', (n) => n.map((e) => e.getBoundingClientRect().height))
  ok(
    heights.every((h) => h > 0),
    `每根都要有高度(没跑过的那天画成一条线也得在,实测 ${heights.map((h) => Math.round(h)).join('/')})`
  )
  const max = Math.max(...heights)
  const min = Math.min(...heights)
  ok(max > 80, `最高那根应接近满格 120px(实测 ${Math.round(max)}px)`)
  ok(min < max / 3, `空着的那天应明显矮于最高(min=${Math.round(min)} max=${Math.round(max)})`)
})

await check('usage-detail-3', '三段是三个能分开的颜色,且每段都带可见数字', async () => {
  const segs = await page.$$eval('.settings .uzd__split-seg', (n) => n.map((e) => getComputedStyle(e).backgroundColor))
  eq(segs.length, 3, '构成条的段数')
  eq(new Set(segs).size, 3, '三段的颜色必须互不相同')
  // ★ 浅色下「缓存读」对白底只有 2.74:1,低于 3:1 —— 按 dataviz 的 relief 规则,合法的前提就是
  //   每段都带**可见的数字标签**。哪天为了"简洁"把标签删了,这条就该红。
  const pcts = await page.$$eval('.settings .uzd__legend-pct', (n) => n.map((e) => e.textContent.trim()))
  eq(pcts.length, 3, '每段都要有百分比标签')
  ok(
    pcts.every((t) => /\d/.test(t)),
    `标签里得有数字(实测 ${pcts.join(' / ')})`
  )
})

await check('usage-detail-4', '两个项目都在排行里,而且名字不一样', async () => {
  const rows = await page.$$eval('.settings .uzd__rank-row .uzd__rank-name', (n) => n.map((e) => e.textContent.trim()))
  ok(rows.length >= 2, `造了两个项目,排行至少两行(实测 ${rows.length}:${rows.join(' / ')})`)
  eq(new Set(rows.slice(0, 2)).size, 2, '前两行的名字不能重名')
})

await check('usage-detail-5', '分位数有值,不是 NaN / Infinity', async () => {
  const pcts = await page.$$eval('.settings .uzd__pct-n', (n) => n.map((e) => e.textContent.trim()))
  eq(pcts.length, 4, '上下文分位要有四格')
  ok(
    pcts.every((t) => !/NaN|Infinity/.test(t)),
    `分位数不能是 NaN / Infinity(实测 ${pcts.join(' ')})`
  )
  ok(
    pcts.some((t) => /\d/.test(t)),
    '至少要有数字'
  )
})

await check('usage-detail-6', '金额免责跟着金额一起出现', async () => {
  const notes = await page.$$eval('.settings .uzd__note', (n) => n.map((e) => e.textContent).join(' '))
  ok(/API/.test(notes), `免责要点明"按 API 价目表折算"(实测:${notes.slice(0, 120)})`)
  ok(/订阅/.test(notes), '免责要点明"与订阅账单无关"')
})

await check('usage-detail-7', '建议至少给一条,而且不劝人降级模型', async () => {
  const tips = await page.$$eval('.settings .uzd__advice', (n) => n.map((e) => e.textContent.trim()))
  ok(tips.length >= 1, `至少一条建议(实测 ${tips.length})`)
  const all = tips.join(' ')
  ok(!/NaN|Infinity|undefined/.test(all), `建议里不能出现 NaN / undefined(实测:${all.slice(0, 200)})`)
  // ★ 用哪个模型是用户的取舍 —— 这块只报占比,不能出现劝人换便宜模型的话。
  ok(!/应该换|建议改用|换成便宜|降级/.test(all), `不该劝人降级模型(实测:${all.slice(0, 200)})`)
})

// ★★ 用户报的那个 bug:设置页「花在哪个项目」里并排两行一模一样的 `selena`。
//    成因是注册项目的真名直接定名就不再参与撞名检测,和从路径取出的同名字符串谁也没发现对方。
await check('usage-detail-4b', '两个末段同名的目录不能显示成一模一样的两行', async () => {
  const rows = await page.$$eval('.settings .uzd__rank-row .uzd__rank-name', (n) => n.map((e) => e.textContent.trim()))
  eq(new Set(rows).size, rows.length, `项目名必须两两不同(实测 ${rows.join(' / ')})`)
  // 造了 /Users/e2e/workspace/alpha 和 /Users/e2e/other/alpha —— 都该带上前一段才分得清。
  ok(
    rows.some((r) => /workspace\/alpha/.test(r)) && rows.some((r) => /other\/alpha/.test(r)),
    `同名的两个 alpha 要各自带上前一段(实测 ${rows.join(' / ')})`
  )
})

await check('usage-habit-1', '「你的用法」这块画出来了,而且后台会话没混进统计', async () => {
  // 标题行是两个 span(名字 + 口径),所以按整行的文本找,不能用 :text-is 去套整个元素。
  const heads = await page.$$eval('.settings .uzd__h', (n) => n.map((e) => e.textContent.replace(/\s+/g, ' ').trim()))
  const mine = heads.find((t) => t.startsWith('你的用法'))
  ok(mine, `要有「你的用法」这一块(实测标题有:${heads.join(' | ')})`)
  // 造了 8 个人机会话(6 个习惯用的 + alpha/beta 各一)和 1 个后台会话 —— 后者必须被排除,
  // 混进来的话这里就是 9。
  ok(/8 个对话会话/.test(mine), `应统计到 8 个人机会话(实测:${mine})`)
  ok(/1 个后台会话未计入/.test(mine), `后台会话要单独说、且不计入(实测:${mine})`)
})

await check('usage-habit-2', '分成「可以改的」和「保持住的」两栏,都不是空的', async () => {
  const subs = await page.$$eval('.settings .uzd__sub', (n) => n.map((e) => e.textContent.trim()))
  ok(subs.includes('可以改的'), `要有「可以改的」这一栏(实测 ${subs.join(' / ')})`)
  ok(subs.includes('保持住的'), `要有「保持住的」这一栏 —— 只报警的面板会被关掉(实测 ${subs.join(' / ')})`)
})

await check('usage-habit-3', '每条建议都指得回一个具体数字,没有空话和 NaN', async () => {
  const tips = await page.$$eval('.settings .uzd__advice', (n) => n.map((e) => e.textContent.trim()))
  ok(tips.length >= 2, `至少两条(实测 ${tips.length})`)
  const all = tips.join(' ')
  ok(!/NaN|Infinity|undefined/.test(all), `不能出现 NaN / undefined(实测:${all.slice(0, 200)})`)
  // 造的数据里 240 次 shell grep 对 6 次 Grep 工具 —— 这条必须被逮到。
  ok(/搜索/.test(all) && /grep/i.test(all), `该逮到「搜索走了 shell」这条(实测:${all.slice(0, 300)})`)
  // ★ 后台会话里造了 80 次 sed -i。它要是漏进统计,这里就会冒出「用 shell 改的文件」那条。
  ok(!/次是用 shell 改的文件/.test(all), `后台会话的 sed -i 不该进统计(实测:${all.slice(0, 300)})`)
})

// 这一块在页面下半截,视口截图照不到 —— 单独滚过去留一张,好用眼睛验排版。
await page.evaluate(() => {
  const h = [...document.querySelectorAll('.settings .uzd__h')].find((e) => e.textContent.includes('你的用法'))
  h?.scrollIntoView({ block: 'start' })
})
await sleep(250)
await shot(page, 'usage-habits')

await check('usage-detail-8', '不把设置面板撑出横向滚动', async () => {
  const overflow = await page.evaluate(() => {
    const el = document.querySelector('.settings__panel') ?? document.querySelector('.settings')
    return el ? el.scrollWidth > el.clientWidth + 1 : null
  })
  ok(overflow === false, `用量分区不该撑出横向滚动(实测 ${overflow})`)
})

await shot(page, 'usage-report-light')

await check('usage-detail-9', '深色下三段依然互不相同(暗色是单独选的一组,不是把浅色翻过来)', async () => {
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
  await sleep(350)
  const segs = await page.$$eval('.settings .uzd__split-seg', (n) => n.map((e) => getComputedStyle(e).backgroundColor))
  eq(new Set(segs).size, 3, '深色下三段的颜色也必须互不相同')
  await shot(page, 'usage-report-dark')
})

await M.app.close()

// ── 读不到日志时 ──────────────────────────────────────────────────────────────
// **不画空图**:空图和「你没用过」长得一模一样。这个坑本仓踩过两次(episodic 的 unavailable、
// 消息扫描的 lark-error),所以要有一条用例专门守着"它会说出来"。
const M2 = await launchApp({ seed: { ...defaultSeed() } }) // 不造任何 claude-home/projects
await sleep(1400)

await check('usage-detail-10', '没有会话日志时如实说读不到,而不是画一张全 0 的图', async () => {
  await M2.page.click('.titlebar__icon-btn[aria-label="设置"]')
  await M2.page.waitForSelector('.settings__nav', { timeout: 8000 })
  await M2.page.click('.settings__navitem:text-is("用量")')
  // `:not(.is-loading)` 是关键:loading 和「读不到」都是一行灰字,同一个选择器等到的可能是
  // 还在转的那个 —— 那就把"它已经放弃了"测成了"它还在努力"。
  await M2.page.waitForSelector('.uzd__empty:not(.is-loading)', { timeout: 25000 })
  const text = await M2.page.$eval('.uzd__empty:not(.is-loading)', (e) => e.textContent.trim())
  ok(!/正在统计/.test(text), `不该停在「正在统计…」(实测:${text})`)
  ok(/读不到|没有/.test(text), `要说出读不到(实测:${text})`)
  const cols = await M2.page.$$eval('.uzd__col', (n) => n.length)
  eq(cols, 0, '这时候一根柱子都不该画')
})

await M2.app.close()
report()
