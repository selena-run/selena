// 种子数据(临时 profile 里的 sidecar 文件)。形状对着源码核过:BUTLER_VERSION=1、
// TASKS_VERSION=1、DEFAULT_WORKFLOW。**时间一律相对"现在"生成** —— 写死日期过几天全变逾期。

import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { fileURLToPath } from 'url'
import { trackTemp } from './cleanup.mjs'
import { builtinSkinDirs, LOCAL_PLUGIN_ROOTS } from '../scripts/plugin-roots.mjs'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))

/** 死地址:所有模型调用都失败 → 零 token、不动用真实登录。不要用端口 9(undici 禁用端口表)。 */
export const DEAD_GATEWAY = 'http://127.0.0.1:9999'

const iso = (d) => d.toISOString()
const daysAgo = (n, h = 9) => {
  const d = new Date()
  d.setDate(d.getDate() - n)
  d.setHours(h, 0, 0, 0)
  return iso(d)
}
/** 今天但**还没到点**的时刻(+90min,跨天则贴到 23:58)。 */
// 今天之内的一个时刻。**跨午夜必须钳住** —— 落到明天的待办不在「今天」分段里,按行文字
// 定位它的断言就会集体超时(白天绿、夜里红)。任何往种子里写「现在 + N 分钟」的地方都该用它。
export const laterToday = (offsetMin = 90) => {
  const d = new Date()
  const end = new Date()
  end.setHours(23, 58, 0, 0)
  d.setMinutes(d.getMinutes() + offsetMin, 0, 0)
  return iso(d > end ? end : d)
}

/**
 * 会议的 [开始, 结束] —— 这套 e2e 里最容易在"某个时段莫名变红"的一处,三条不变式:
 *
 *   ① **落在今天**。跨过午夜就不在「今天」分段里,于是所有按行文字定位它的断言(CAL/SI/SRC
 *      共 11 条)找不到行、集体超时。症状极具误导性:白天全绿、晚上必红,而且看着像"会议待办
 *      不渲染了"。实测 2026-08-01 22:29 的 `meetingTask(120)` 落在了次日 00:29。
 *   ② **离现在足够远**(≥ `SAFE_LEAD`)。①的朴素修法是"跨天就贴到 23:58",但那在 23:53 之后
 *      会把会议推进「需要你关注」的会议提前量(默认 5 分钟)里 —— 抽屉自己弹开,后面几十条
 *      断言跟着乱(设计文档 记过:会议种子刻意不进 defaultSeed 就是这个原因)。
 *   ③ **不同 offset 落在不同时刻**。贴墙会让 180 与 240 撞成同一时刻;抽屉「今天」只取 5 行,
 *      一堆同时刻的行谁进谁出就成了随机的。压缩保序 ⇒ 截断也是确定的。
 *
 * 所以时间不够时**不是贴到 23:58,而是按次序压进今天剩下的窗口**。低于 `SAFE_LEAD` 的请求值
 * 原样返回 —— `meetingTask(6)` 是**故意**落在提醒窗内的(G9 那几条就靠它),不能被压走。
 *
 * 一天最后十几分钟今天真的放不下"一场还没开始的会"。那时**不抛错**:抛错会中断整套,把另外
 * 一百多条与会议无关的断言一起废掉 —— 信息量反而更少。改为把提前量降到剩余空间能容下的
 * 程度 + 打**一次**告警,其余照跑。②在那十几分钟里因此守不住,但**现有断言已不依赖它** ——
 * 会议那三组(CAL/SI/SRC)自己种了 `noAttention()`,不产生告警、行就不会被从「今天」滤掉
 * (实测 `TZ=Asia/Bangkok`(= 本地 23:45)下整套 115/115)。新加同类检查时照它们的样子来。
 *
 * `now` 只为自检注入(`e2e/seeds-time-check.mjs` 用假时钟直接跑这个函数,而不是复刻一份 ——
 * 复刻出来的副本测的是副本,这一轮已经因此被骗过一次)。
 */
let warnedTightDay = false
/** 一天快过完时说一次 —— 不刷屏(每个种子都会调 meetingWindow),但必须说,别让人对着红发呆。 */
const warnTightDay = (room, lead) => {
  if (warnedTightDay) return
  warnedTightDay = true
  console.log(
    `\x1b[33m[seeds] 离今天结束只剩 ${room} 分钟\x1b[0m —— 会议种子的提前量被压到 ${lead} 分钟` +
      `(想要的是 ${SAFE_LEAD})。**现有断言不受影响**:会议那三组(CAL/SI/SRC)自己种了 ` +
      `noAttention(),不产生告警、行就不会被从「今天」滤掉;实测本时段整套仍全绿。` +
      `⚠️ 但**新加**一组"默认 attention + 一场会"的检查时,它会在这十几分钟里翻 —— ` +
      `那时给那组也加上 noAttention()(或想清楚它到底要不要告警)。`
  )
}

const SAFE_LEAD = 15 // 分钟。必须宽于「需要你关注」的会议提前量(默认 5 分钟)
const OFFSET_SCALE = 480 // 压缩标尺:套件里用到的最大 offset(240)的上界,留一倍余量
export function meetingWindow(minutesFromNow, now = new Date()) {
  const dayEnd = new Date(now)
  dayEnd.setHours(23, 58, 0, 0)
  const room = Math.floor((dayEnd.getTime() - now.getTime()) / 60_000)
  const capped = Math.min(minutesFromNow, OFFSET_SCALE)
  // 剩余空间放不下 SAFE_LEAD 时把提前量降下来(留 4 分钟给"压缩后仍互不相同")。
  const lead = Math.min(SAFE_LEAD, Math.max(1, room - 4))
  if (lead < SAFE_LEAD) warnTightDay(room, lead)
  // 映射:比 `lead` 还近的请求值原样返回(`meetingTask(6)` 是**故意**落在提醒窗内的);其余
  // 一律走同一条**分段线性**映射 [lead, OFFSET_SCALE] → [lead, min(room, OFFSET_SCALE)]。
  // 三个细节都是自检抓出来的洞,改之前先读完:
  //   · **不能写"够放就原样、放不下才压"** —— 边界上会翻转次序:room=238 时 180 原样通过、
  //     240 被压到 126,240 反而比 180 早。全程走同一条映射才单调。
  //   · **判据是当时实际的 `lead`,不是常量 `SAFE_LEAD`** —— 23:50 时 lead=4,若按常量判,
  //     offset=6 会走恒等落在 360s,而压缩区间是 [240s,480s],360s 正夹在 180/240 中间。
  //   · **按秒算,不按分钟** —— room 很小时整分钟会把 180 和 240 压进同一分钟(违反 ③)。
  //     秒粒度让时间戳始终互不相同 ⇒ 排序确定;界面按 HH:mm 显示,秒数看不见、无人断言。
  // room 充裕时这**恰好是恒等映射**(span=480 → (28800−900)×105/465 = 6300s = 整 120 分钟),
  // 所以白天跑的种子和加这段之前逐字节相同,不会去扰动本来就绿的那些断言。
  let secs = capped * 60
  if (capped > lead) {
    const span = Math.min(room, OFFSET_SCALE)
    secs = lead * 60 + Math.round(((span * 60 - lead * 60) * (capped - lead)) / (OFFSET_SCALE - lead))
  }
  const start = new Date(now.getTime() + secs * 1000)
  start.setMilliseconds(0)
  // 兜底:①「落在今天」是唯一不允许有例外的一条(它就是本函数要治的那个 bug)。小于
  // SAFE_LEAD 的请求值走的是恒等路径,没经过上面的压缩 —— 23:53 之后 `meetingTask(6)` 会
  // 落到次日 00:0x。那几分钟里"今天还有一场 6 分钟后开始的会"物理上不存在,只能贴到 23:58。
  if (start > dayEnd) {
    warnTightDay(room, 0)
    start.setTime(dayEnd.getTime())
  }
  // 结束也压在今天:一场 23:30–00:30 的会在行里显示成跨天区间,读着像脏数据。
  const lastMoment = new Date(now)
  lastMoment.setHours(23, 59, 0, 0)
  const end = new Date(Math.min(start.getTime() + 3600_000, lastMoment.getTime()))
  return { start, end }
}

/**
 * 「行长什么样」这类检查用的 butler 种子:**把主动提醒整类关掉**(`meetingLeadMin <= 0` 在
 * attention-plan 里就是"不产生会议告警")。
 *
 * 为什么必须关:会议一旦落进「需要你关注」的提前量,那条待办就**按设计**从「今天」切片里
 * 滤掉(同一件事不上下两行)。而一天最后十几分钟里今天已经放不下一场更远的会(见
 * `meetingWindow`),会议**必然**落在提前量内 —— 于是 CAL1/SI1-3/SRC4 这些找
 * `.butler__today-row` 的断言会在深夜莫名变红(找 `.tv-card` 的照常绿,因为清单里它还在)。
 * 这几组测的是**行的样子**,主动提醒是无关的干扰项,关掉才是对的。
 *
 * ⚠️ 真正测主动提醒的 G9 组**不能**用它 —— 那组要的就是告警本身(它靠 `defaultSeed()` 里
 * 默认开着的 attention,所以默认值也不能改成关)。
 */
export const noAttention = (over = {}) =>
  butler({ attention: { autoOpen: false, meetingLeadMin: 0, taskLeadMin: 0 }, ...over })

// ⚠️ 2026-09-21 修的一个静默回归:账号重构(设计文档 §6/§8)之后,
// `model-config.json` 的形状收窄成只剩 `{accountId, permissions, compactWindow}` ——
// `source`/`baseUrl`/`models` 搬去了 `accounts.json` 的 `Account` 记录(main/account-store.ts),
// 旧形状的这几个字段**读不出来任何东西**。而 `accounts.json` 不存在时 main 会自己种两条
// 内建账号(订阅 + 网关),网关那条**没有 baseUrl**——于是"死地址,不花钱"全套种子实际上
// 从未生效过:CLI 子进程走的是订阅账号那条真链路,在隔离 HOME(没有 `~/.claude/.credentials.json`)
// 下报"没登录",命中 `isAuthMessage()` 弹登录框,而登录框(2026-09-10 补进 `modalUp`)会把
// 秘书抽屉焐死——这正是 H1/H2/32/33/34/35/35b/37/38/39/41/43 那一串"抽屉再也点不动"的根因,
// 也是第 7 条(坏地址看门狗)`realHome:true` 下"CLI 真的会去连 nope.invalid"这个假设失效的根因。
// 见 `gatewayAccounts()`:两个文件必须配套种,少种 `accounts.json` 等于白种。
//
// ⚠️ 默认账号**不在这里改成网关**:`accountId` 缺省仍走 `coerceModelConfig()` 的兜底
// (= 订阅),因为不少检查(4/9)钉的正是"种子档默认是订阅"这条产品不变式。真要在死地址下
// 真发一次(比如 check 22 的 `butler.send`),在那条检查自己身上现场
// `window.api.model.setConfig({ accountId: 'gateway' })` —— 全局默认不能被一条检查的
// 网络需求悄悄带偏,那样下一条读"默认账号"的检查就会莫名其妙看见网关。
export function modelConfig(over = {}) {
  return { permissions: { allow: [], deny: [] }, compactWindow: 0, ...over }
}

// 同 `src/shared/model-config.ts` 的 `MODEL_SLOTS`(e2e 不跨进程边界 import src/,照抄一份)。
const MODEL_SLOTS = ['main', 'butler', 'suggestions', 'greeting', 'classify', 'scan', 'reply', 'alarm', 'tasktag']
// 网关档每个槽位都得填上模型名:`modelUnconfiguredWarning()`(main/model-config.ts)见
// kind:'gateway' 且槽位没配 → 直接判"没配置",`sendToButler()`/主对话建会话前都拦在这一步,
// 连 CLI 子进程都不起——实测踩过一次:`models:{}` 时 `butler.send()` 一个 agent:event 都不发
// (拦截路径走的是另一条 notifyEvent,不进 `window.__evs`),看着像"发了但沉默",其实压根没发。
// 随便填个不存在的名字就够——目标本来就是**连不上那台网关**,请求根本到不了"校验模型名"那步。
const GATEWAY_SLOT_MODELS = Object.fromEntries(MODEL_SLOTS.map((slot) => [slot, 'e2e-gateway-model']))

/**
 * 配 `modelConfig()` 一起种的账号表(新形状的另一半,见上面注释)。默认建两条,跟 main 自己
 * 会种的种子账号同形状——只是把"网关"这条的 `baseUrl` 点上死地址,这样 `accountId:'gateway'`
 * 才真的解析得到一个有 `baseUrl` 的账号,CLI 子进程才会真的去连(而不是连都不连就报没登录)。
 */
/**
 * `plugins.json`:只开 `ids` 这几个,仓库里的自带插件(dev 下扫的本地插件组,见 scripts/plugin-roots.mjs)一律关掉。
 * 自带插件默认是开的 —— 探针不点名关掉,它们就会跟着起来,改变「宿主里有几个插件」「关掉一个宿主停不停」这类前提。
 * 手写关闭名单的话,每多一个本地插件都得回头改一遍所有插件探针。
 *
 * ⚠️ **纯外观包(清单里没有 `main`)不关**:它不进宿主,改变不了上面那几条前提;关了反而让种了
 *    `skinId` 的探针静默回落成 Selena 皮 —— 屏上照样有字有色,对比度探针照样出数,只是量的是另一套皮。
 */
export function pluginsOnly(ids = [], devPaths = []) {
  const enabled = {}
  for (const root of LOCAL_PLUGIN_ROOTS) {
    const dir = join(REPO_ROOT, root)
    if (!existsSync(dir)) continue
    for (const name of readdirSync(dir)) {
      const manifest = join(dir, name, 'selena-plugin.json')
      if (!existsSync(manifest)) continue
      const mf = JSON.parse(readFileSync(manifest, 'utf8'))
      if (mf.main) enabled[mf.id] = false
    }
  }
  for (const id of ids) enabled[id] = true
  return { enabled, devPaths }
}

/** 外观包(清单里没有 `main`、有 `skins` 段)声明的全部皮:`[{ id, name, modes, plugin }]`,按目录名排。 */
function repoSkinDecls() {
  // 只看 dev 下自带的;hello-skin 是样例,探针要用时自己经 devPaths 装
  const out = []
  for (const { dir } of builtinSkinDirs(REPO_ROOT)) {
    const mf = JSON.parse(readFileSync(join(dir, 'selena-plugin.json'), 'utf8'))
    for (const s of mf.skins) out.push({ id: s.id, name: s.name, modes: s.modes ?? ['light', 'dark'], plugin: mf.id })
  }
  return out
}

/**
 * 这份仓库里装着的全部皮 id:内置 selena 在前,后面是 dev 下自带的外观包声明的(scripts/plugin-roots.mjs 的 builtinSkinDirs)。
 * 同一个页面里逐皮改 `data-skin` 量的探针,还得先 `mountAllSkinCss(page)`(harness):插件皮的 CSS
 * 只注入当前生效的那一套,别的皮光改属性量到的是 Selena 的样式。
 */
export function repoSkins() {
  return ['selena', ...repoSkinDecls().map((s) => s.id)]
}

/** 皮 id 的明暗档(外观包清单的 `modes`;selena 两档都有)。 */
export function skinModes(id) {
  return repoSkinDecls().find((s) => s.id === id)?.modes ?? ['light', 'dark']
}

/**
 * 按外观包清单里的**显示名**找皮 id(如 `'倒影'`)。找不到 = 这份仓库里没有那套,调用处
 * 跳过那一段并说明。
 */
export function skinNamed(name) {
  return repoSkinDecls().find((s) => s.name === name)?.id ?? null
}

export function gatewayAccounts(baseUrl = DEAD_GATEWAY) {
  return {
    accounts: [
      { id: 'subscription', name: 'Claude 订阅', short: '订阅', protocol: 'anthropic', kind: 'subscription', models: {} },
      { id: 'gateway', name: '自建网关', short: '网关', protocol: 'anthropic', kind: 'gateway', baseUrl, models: GATEWAY_SLOT_MODELS }
    ]
  }
}

export function butler(over = {}) {
  return {
    version: 1,
    profile: { name: '秘书', avatar: { kind: 'preset', id: 'attendant' } },
    permissions: { level: 'full', allow: [], deny: [], redlines: true },
    proposals: [
      { id: 'p1', title: '回复设计组', source: 'chat', createdAt: daysAgo(1, 14) },
      { id: 'p2', title: '确认周会时间', source: 'butler-scan', createdAt: daysAgo(1, 15) }
    ],
    // IM 插件(dev 形态下会跟着起来)的三个 job 都关掉,id 是核心加的
    // `plugin:<插件>:` 前缀。干净 profile 启动会自动跑一次每日扫描(实测);日程同步更狠:每 30 分钟
    // 就 due 一次,在装了它那个 CLI 的机器上会**真去读外部日历、把今天的会真写进这个临时 profile 的
    // 待办里** —— 抽屉的「今天 · N」计数当场就被拉歪(实测:第 35 条断言从「还有 2 件」变成「还有
    // 4 件」)。「盯没回的消息」每 5 分钟就 due,启动即真去读会话。零 token + 确定性都靠这几行。
    // 「整理对话历史」也关:它不联网、不烧 token,但每 30 分钟就 due,启动即去遍历并读取本机
    // **真实的** ~/.claude/projects/**.jsonl(开发机上是几百个文件),把 profile 启动拖慢、
    // 顺带让 memory:index-state 的断言依赖跑测机器上有多少历史。要验索引就自己灌假数据。
    jobs: {
      'plugin:lark:daily-scan': { enabled: false },
      'plugin:lark:calendar-sync': { enabled: false },
      'plugin:lark:stale': { enabled: false },
      'memory-index': { enabled: false }
    },
    ...over
  }
}

/**
 * 一条**到点型**常驻规矩,`at` = **种子生成那一刻的 HH:mm**。
 *
 * 为什么这么选 `at`(而不是写死一个时刻):
 *  · 在任何钟点跑都确定成立 —— `now >= 今天的 HH:mm:00`(含 00:00 那一分钟);
 *  · 落在 2 小时的补跑窗口里,所以「立即检查一次」必然触发;
 *  · **不必碰午夜钳位** —— 写死 '23:00' 的话半夜跑就永远等不到,写死 '00:00' 又会撞上
 *    「错过太久今天作罢」那条路(见 shared/rules.ts 的 AT_CATCHUP_MIN)。
 *
 * 刻意用 `at` 而不是 `when`:驻留计时("连续 5 分钟")是纯时钟逻辑,该由单测用假时钟钉住
 * (rules-plan.test.ts),让 e2e 真等 5 分钟是本仓明确反对的(见 main/test-clock.ts 文件头)。
 * 这里要验的是**整条线路通不通**:IPC → runRules → 判定 → noteRuleItems → recompute →
 * announce → 渲染层的 🔔 和抽屉。
 */
export function atRule(over = {}) {
  const now = new Date()
  const at = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
  return {
    id: 'rl-e2e',
    text: '到点看一眼日报发了没',
    enabled: true,
    trigger: { kind: 'at', at },
    action: { kind: 'attention', title: 'E2E 规矩响了', meta: '这条是端到端用的' },
    cooldownMin: 60,
    source: 'user',
    createdAt: iso(now),
    ...over
  }
}

/**
 * 一条"6 分钟后开始"的日历会议待办 —— 落在默认的 10 分钟提前窗口里,所以起应用后秘书会
 * **自己把抽屉推开**。这是「主动提醒」端到端可零 token 验证的关键:整条链路(注意力 tick →
 * attention 事件 → useButler 置 butlerOpen)都不碰模型也不碰外部日历。
 *
 * ⚠️ 刻意**不放进 `defaultSeed()`**:抽屉一开就会打乱前面几十条断言(`openDrawer` 是"点一下
 * 头像"= 切换,已经开着的话那一下是关)。要用的检查自己起一个实例。
 */
/**
 * 日历镜像落盘的样子:来源带自描述(名字 / 图标 / 色档),外加 `mirror` 标记 —— 日历插件同步时就是这么
 * 写的(`ctx.mirror.sync` 的 label / glyph / tone / event / noun / ownerName)。核心只认 `mirror`,不认 kind,
 * 所以这里刻意用一个哪个插件都不用的 kind:种子里少了 `mirror`,会议就成了一条普通待办(时间能改、没有会前提醒、没有图章)。
 */
export const CALENDAR_KIND = 'acme-calendar'
export const calendarSource = (externalId) => ({ kind: CALENDAR_KIND, externalId, label: '日历会议', glyph: 'calendar', tone: 'info' })
export const CALENDAR_MIRROR = { event: true, noun: '会议', ownerName: 'Acme 日历' }

export function meetingTask(minutesFromNow = 6, over = {}) {
  const { start, end } = meetingWindow(minutesFromNow)
  return {
    id: `imp:${CALENDAR_KIND}:e2e-1`,
    title: '架构评审',
    state: 'TODO',
    tags: ['会议'],
    recurrence: null,
    createdAt: new Date().toISOString(),
    scheduled: iso(start),
    scheduledEnd: iso(end),
    // 地点/会议链接落 `sourceInfo`(同步覆写的只读字段),**不是** `notes` —— 备注只有人写。
    // 旧数据把这段写在 notes 里,那条回落路径由 attention-plan 的单测守着。
    sourceInfo: '会议室 A · https://meet.example.com/j/e2e123',
    // 会议室**完整**名(同步时另查一次参会人拿到的形状,取自真接口样本)。行内显示的是
    // `shortRoomName()` 缩过的「307 青松厅」,完整名进 tooltip。
    room: '3层-NO.307 青松厅(6) Acme-A座',
    source: calendarSource('e2e-1'),
    mirror: { ...CALENDAR_MIRROR },
    // `over` 在最后:要造"另一场会""已经盖了状态章的那场"时,id/source/tags 都得能整个换掉。
    ...over
  }
}

/** 夹具插件 probe-stamp 声明成图章的那枚标签(见 {@link stampPluginSeed})。 */
export const PROBE_STAMP = { tag: '已确认', label: '会议室已确认', hint: '探针插件声明的图章' }
export const PROBE_STAMP_PLUGIN = 'probe-stamp'

/**
 * 一个只做一件事的夹具插件:启动时 `ctx.tasks.mirrorTags.stamps([PROBE_STAMP])`。
 *
 * 图章是插件声明的(核心不认识任何具体标签),所以要验「镜像待办上那枚标签画成图章」,得有个插件在跑。
 * 不用现成的插件:它们要各自的外部依赖。连同 `plugins.json` 一起给 ——
 * 自带插件全关,只开它(否则别的插件也可能声明一枚,前提就不干净了)。
 * 插件是异步起来的:断言图章之前要等(`until`),不能一渲染就数。
 */
export function stampPluginSeed() {
  const id = PROBE_STAMP_PLUGIN
  return {
    [`plugins/${id}/selena-plugin.json`]: {
      id,
      name: '探针图章',
      version: '1.0.0',
      engines: { selena: '^0.1.0' },
      main: 'main.cjs',
      capabilities: ['tasks.read', 'tasks.write'],
      egress: [],
      description: 'e2e 夹具:声明一枚图章'
    },
    [`plugins/${id}/main.cjs`]: `exports.activate = async (ctx) => { await ctx.tasks.mirrorTags.stamps([${JSON.stringify(PROBE_STAMP)}]) }\n`,
    'plugins.json': pluginsOnly([id])
  }
}

/**
 * 带着图章标签的那场会 —— 界面上那枚图章的种子(配 {@link stampPluginSeed})。
 *
 * 标签在真实场景里是插件**派生**的(每次同步重新算),这里直接给标签就等于"派生过一次"之后的样子 —— 零 token。
 */
export function stampedMeetingTask(minutesFromNow = 6, event = 'e2e-signed') {
  return meetingTask(minutesFromNow, {
    id: `imp:${CALENDAR_KIND}:${event}`,
    title: '对下本周进度',
    tags: ['会议', PROBE_STAMP.tag],
    source: calendarSource(event)
  })
}

/**
 * 一个**自建的 git 仓库项目** —— 代码库管理面板(改动列表 / 提交历史 / diff)的测试地基。
 *
 * 刻意不拿 selena 自己的仓库当项目:那样结论会跟着"跑测时工作区脏不脏"变,提交一次就全空。
 * 这里 git init → 造长文件 + 一批小文件 → 提交 → 再改动它们,三件事都是断言的前提:
 *   • `long.ts` 只改**中间**一行:上下各几百行没变 → Monaco 的 hideUnchangedRegions 一定
 *     会折叠。没得折叠就无所谓"展开→折叠"那一跳,闪动那条测了也是空过。
 *   • `mod-NN.ts` 造够 **40 个**改动:改动列表必须**长到溢出**,否则「拖分隔条比鼠标慢」
 *     压根触发不到 —— 那个 bug 的机制正是"列表内容撑破面板 → flex 把两块一起压缩",
 *     实测退回旧 CSS 时,只有 2 个改动文件的仓库照样跟手(断言假过)。
 *   • 一个未跟踪文件:全是新增行、没有可折叠段,用来守"遮罩必须揭开"。
 * 署名走 -c 参数,不碰跑测机器的 git 配置。
 */
/**
 * `withSubmodule`:再造一个真的子模块接进来(magit 阶段 8 用)。
 *
 * ⚠️ **默认关**。这是一个**共享夹具**,而子模块会改变别的套件看到的世界:`git stash` 不收
 * 子模块里的内容,所以放一边之后工作区**并不干净** —— offline 的 `[S1]`(「放一边」把改动
 * 收走)当场就红了。共享夹具里加任何"会改变默认世界"的东西,都该是按需开启的。
 */
export function gitProject({ withSubmodule = false } = {}) {
  // trackTemp:登记进收尾清理(它也会在 ~/.claude/projects 下派生一个会话记录目录)
  const dir = trackTemp(mkdtempSync(join(tmpdir(), 'selena-e2e-git-')))
  const git = (...a) =>
    execFileSync('git', ['-c', 'user.name=E2E', '-c', 'user.email=e2e@selena.local', ...a], {
      cwd: dir,
      stdio: 'pipe'
    })
  const long = (marker) =>
    Array.from({ length: 400 }, (_, i) => (i === 200 ? `  const answer = '${marker}'` : `  line ${i + 1}`)).join('\n') +
    '\n'
  const MANY = 40
  const small = (i, marker) => `export const v${i} = '${marker}'\n`
  writeFileSync(join(dir, 'long.ts'), long('BEFORE'))
  writeFileSync(join(dir, 'README.md'), '# e2e\n')
  for (let i = 0; i < MANY; i++)
    writeFileSync(join(dir, `mod-${String(i).padStart(2, '0')}.ts`), small(i, 'BEFORE'))
  git('init', '-q', '-b', 'main')
  // ⚠️ 身份要**写进仓库的 config**,不能只靠上面那个 helper 的 `-c`。
  //    那两个 `-c` 只作用于**探针自己**跑的 git;被测应用跑的 git 不带它们,于是任何走
  //    界面的提交都会撞上 `Author identity unknown` —— 也就是说在这之前,产品里所有
  //    「提交」那条路在 e2e 里根本**测不到**(2026-08-12 阶段 3 的 T5 撞出来的)。
  //    gpgsign 同理:开发机上开了全局签名的话,应用跑的提交会挂在等口令上。
  git('config', 'user.name', 'E2E')
  git('config', 'user.email', 'e2e@selena.local')
  git('config', 'commit.gpgsign', 'false')
  git('add', '-A')
  git('commit', '-q', '-m', '第一次提交')
  git('commit', '-q', '--allow-empty', '-m', '第二次提交(空)')
  // 工作区改动:长文件改中间一行(可折叠的 diff)+ 40 个小改动(把列表撑到溢出)+ 未跟踪文件
  writeFileSync(join(dir, 'long.ts'), long('AFTER'))
  for (let i = 0; i < MANY; i++)
    writeFileSync(join(dir, `mod-${String(i).padStart(2, '0')}.ts`), small(i, 'AFTER'))
  if (withSubmodule) {
  // ── 一个真的子模块(阶段 8)────────────────────────────────────────────────
  //
  // ⚠️ 三样缺一不可,而每一样都是踩出来的:
  //  ① `protocol.file.allow=always` —— git 2.38 起默认**禁止** file:// 协议的子模块
  //     (CVE-2022-39253),不开的话 `submodule add` 直接失败,报的是一句和子模块无关的
  //     "transport 'file' not allowed"。
  //  ② 子模块自己得先有两条提交 —— 只有一条的话"把指针退回上一条"这件事做不出来,
  //     而那正是 `C`(指向的提交变了)那一格要测的东西。
  //  ③ 造完之后**同时**制造三种状态:指针退回上一条(C)、里面改一个已跟踪文件(M)、
  //     再放一个未跟踪文件(U)。三格分开测才看得出解析有没有错位。
  const subDir = trackTemp(mkdtempSync(join(tmpdir(), 'selena-e2e-sub-')))
  const sgit = (...a) =>
    execFileSync('git', ['-c', 'user.name=E2E', '-c', 'user.email=e2e@selena.local', ...a], {
      cwd: subDir,
      stdio: 'pipe'
    })
  sgit('init', '-q', '-b', 'main')
  sgit('config', 'user.name', 'E2E')
  sgit('config', 'user.email', 'e2e@selena.local')
  sgit('config', 'commit.gpgsign', 'false')
  writeFileSync(join(subDir, 'lib.ts'), 'export const v = 1\n')
  sgit('add', '-A')
  sgit('commit', '-qm', '子模块第一条')
  const subFirst = sgit('rev-parse', 'HEAD').toString().trim()
  writeFileSync(join(subDir, 'lib.ts'), 'export const v = 2\n')
  sgit('commit', '-qam', '子模块第二条')
  git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subDir, 'sub')
  git('commit', '-qm', '接入子模块')
  execFileSync('git', ['checkout', '-q', subFirst], { cwd: join(dir, 'sub'), stdio: 'pipe' }) // ① 指针退回
  writeFileSync(join(dir, 'sub', 'lib.ts'), 'export const v = 999\n') // ② 里面有改动
  writeFileSync(join(dir, 'sub', 'scratch.txt'), 'x\n') // ③ 里面有未跟踪文件
  }

  writeFileSync(join(dir, 'untracked.txt'), 'new\n')
  return {
    dir,
    registry: {
      projects: [{ id: 'pG', name: '代码库项目', kind: 'opened', dir }],
      currentProjectId: 'pG'
    }
  }
}

/**
 * 「有活放着没管」的地基:两个项目 —— **当前**那个干净,另一个既有放了几天的未提交改动、
 * 也有一个几天前提交却一直没推的提交。
 *
 * 三处刻意:
 *   ① 脏项目**不能是当前项目**(planLocalAlerts 会跳过它 —— 它就在你眼前)。所以当前设成
 *      日常工作台,`pS` 只是注册着。
 *   ② 未提交那一条的判据是文件的 **mtime**(不是"我第一次看见它是什么时候"),所以这里把
 *      mtime 真的拨回去 —— 刚写出来的文件按设计就不该报,那正是"你还在改"的语义。
 *   ③ 未推那一条要有 **upstream**(没有上游的分支谈不上"忘了推"),所以配一个本地 bare 仓库
 *      当 origin;那个提交的 **committer** 日期也拨回去(`%ct` 读的是 committer,不是 author)。
 */
export function staleProject({ dirtyDaysAgo = 3, unpushedDaysAgo = 4 } = {}) {
  const base = trackTemp(mkdtempSync(join(tmpdir(), 'selena-e2e-stale-')))
  const dir = join(base, 'repo')
  const bare = join(base, 'origin.git')
  const generalDir = join(base, 'Selena')
  mkdirSync(dir, { recursive: true })
  mkdirSync(generalDir, { recursive: true })
  const git = (env, ...a) =>
    execFileSync('git', ['-c', 'user.name=E2E', '-c', 'user.email=e2e@selena.local', ...a], {
      cwd: dir,
      stdio: 'pipe',
      env: { ...process.env, ...env }
    })
  execFileSync('git', ['init', '-q', '--bare', bare], { stdio: 'pipe' })
  writeFileSync(join(dir, 'a.ts'), 'export const a = 1\n')
  git({}, 'init', '-q', '-b', 'main')
  git({}, 'add', '-A')
  git({}, 'commit', '-q', '-m', '第一次提交')
  git({}, 'remote', 'add', 'origin', bare)
  git({}, 'push', '-q', '-u', 'origin', 'main')
  // 未推的那个提交:committer 日期拨回 unpushedDaysAgo 天
  const old = new Date()
  old.setDate(old.getDate() - unpushedDaysAgo)
  const stamp = old.toISOString()
  writeFileSync(join(dir, 'b.ts'), 'export const b = 2\n')
  git({}, 'add', '-A')
  git({ GIT_COMMITTER_DATE: stamp, GIT_AUTHOR_DATE: stamp }, 'commit', '-q', '-m', '还没推的提交')
  // 未提交的改动:内容改掉,再把 mtime 拨回 dirtyDaysAgo 天
  writeFileSync(join(dir, 'a.ts'), 'export const a = 999\n')
  const t = new Date()
  t.setDate(t.getDate() - dirtyDaysAgo)
  utimesSync(join(dir, 'a.ts'), t, t)
  return {
    dir,
    bare,
    registry: {
      projects: [
        { id: 'general', name: '日常工作台', kind: 'general', dir: generalDir },
        { id: 'pS', name: '放着的项目', kind: 'opened', dir }
      ],
      currentProjectId: 'general'
    }
  }
}

const WORKFLOW = { active: ['TODO', 'NEXT', 'WAITING', 'SOMEDAY'], done: ['DONE', 'CANCELLED'] }

/**
 * 待办种子:1 条逾期(昨天)+ 6 条今天(共 7 行 → 触发「还有 2 件」)+ 1 条循环。
 * 「逾期」的口径是**早于今天零点**(与待办面板 bucketOf 同源),所以逾期那条必须用昨天。
 */
export function tasks(over = {}) {
  const t = (id, title, scheduled, extra = {}) => ({
    id,
    title,
    state: 'TODO',
    tags: [],
    recurrence: null,
    createdAt: daysAgo(3),
    scheduled,
    source: { kind: 'manual' },
    ...extra
  })
  return {
    version: 1,
    workflow: WORKFLOW,
    clocks: [],
    tasks: [
      t('t-overdue', '交周报', daysAgo(1, 9)),
      t('t-a', '和设计组对一版', laterToday(60)),
      t('t-b', '回邮件', laterToday(70)),
      t('t-c', '看合同', laterToday(80)),
      t('t-d', '订会议室', laterToday(90)),
      t('t-e', '整理笔记', laterToday(100)),
      t('t-repeat', '每周一交周报', laterToday(110), {
        recurrence: { every: 1, unit: 'week', from: 'scheduled' },
        source: { kind: 'butler' }
      }),
      // 已完成的旧任务:不该出现在「今天」,也不该被算成逾期
      t('t-done', '上周就做完的事', daysAgo(5, 10), { state: 'DONE' })
    ],
    ...over
  }
}

/**
 * 后台槽位花销台账(`background-spend.json`,主进程在 ask-once.ts 里自己记的)。
 *
 * 数字取自用户 2026-09-18 那张真账单:**同一批 295 次**待办分类,走 Haiku ~1,121 万 token、
 * 落 Opus 5,955 万 —— 7 倍。这张表存在的全部理由就是让这种事下次一眼看得见,所以种子就用它。
 *
 * ⚠️ 日期**当场算**,不能写死:窗口是"近 30 天",写死的日期过一个月之后这条会自己变绿
 *    (窗口外 ⇒ 全是 0 ⇒ 断言只剩"没打过"也能过)。
 */
export function backgroundSpend() {
  const key = (daysAgo) => {
    const d = new Date()
    d.setDate(d.getDate() - daysAgo)
    const p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
  }
  return {
    tasktag: [
      { day: key(0), calls: 295, tokens: 59_550_000, costUsd: 0, aborted: 0 },
      // 窗口外 —— 这一行必须**不**被算进去(不然"近 30 天"这句话就是假的)。
      { day: key(40), calls: 999, tokens: 9_000_000, costUsd: 0, aborted: 0 }
    ],
    // 三次全是超时中断:拿不到 token 数。它要显示成"0 + 另有 3 次没数着",而不是被当成 0 花销。
    classify: [{ day: key(1), calls: 3, tokens: 0, costUsd: 0, aborted: 3 }]
  }
}

/** 默认整套种子。 */
export function defaultSeed(over = {}) {
  return {
    'model-config.json': modelConfig(),
    'accounts.json': gatewayAccounts(),
    'butler.json': butler(),
    'tasks.json': tasks(),
    ...over
  }
}

/**
 * 两个真项目的注册表(多项目标签)。
 *
 * 目录用 mkdtemp 建在 **profile 之外**且是真目录 —— 于是断言可以在跑测器进程里直接
 * readFileSync 这两个目录,**完全绕过应用**去看"到底写进了谁"。这是"跨项目误写"这条
 * 数据损坏能拿到的最硬的证据。
 *
 * `kind:'opened'` 是刻意的:dirForProject 对 managed/general 会 mkdir,对 opened 则要求
 * 目录已存在(所以"目录没了"也能测),而且它绕开了 Playwright 驱动不了的系统选目录对话框。
 * 两个目录里放**同名**的 notes.md、内容不同 —— 这正是让一次过期的写变得危险的形状。
 */
export function projects({ homeGeneral } = {}) {
  const base = trackTemp(mkdtempSync(join(tmpdir(), 'selena-e2e-proj-')))
  const dirA = join(base, 'A')
  const dirB = join(base, 'B')
  mkdirSync(dirA, { recursive: true })
  mkdirSync(dirB, { recursive: true })
  writeFileSync(join(dirA, 'notes.md'), 'A-ORIGINAL\n')
  writeFileSync(join(dirB, 'notes.md'), 'B-ORIGINAL\n')
  // 纯文本(不是 .md):打开 markdown 会**默认进预览**、渲染不出 Monaco,而"在编辑器里打字"
  // 那条测试需要真的编辑器。
  writeFileSync(join(dirA, 'plain.txt'), 'A-PLAIN\n')
  writeFileSync(join(dirB, 'plain.txt'), 'B-PLAIN\n')
  const generalDir = homeGeneral ?? join(base, 'Selena')
  mkdirSync(generalDir, { recursive: true })
  return {
    dirA,
    dirB,
    fileA: join(dirA, 'notes.md'),
    fileB: join(dirB, 'notes.md'),
    plainA: join(dirA, 'plain.txt'),
    plainB: join(dirB, 'plain.txt'),
    registry: {
      projects: [
        { id: 'general', name: '日常工作台', kind: 'general', dir: generalDir },
        { id: 'pA', name: '项目A', kind: 'opened', dir: dirA },
        { id: 'pB', name: '项目B', kind: 'opened', dir: dirB }
      ],
      currentProjectId: 'pA'
    }
  }
}
