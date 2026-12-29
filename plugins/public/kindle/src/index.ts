// Kindle 墨水屏看板:每 5 分钟看一眼「今日待办 / 日程 / 天气 / 额度」,有值得刷屏的变化就排成一张 600×800 的灰度图,
// 经 USB 网络 ssh 推到桌上那台旧 Kindle(设计见 README.md)。
//
// 一次刷新:取数(tasks / weather / usage,全在插件宿主里)→ 模型 → 去重 → 起渲染子进程出 PNG → ssh 推。
// 渲染单独起进程的原因见 render-child.ts;这个文件同时是子进程的入口(同一份 dist/main.cjs,靠环境变量分流)。
//
// P3 加的:定时那一趟顺手「照看」设备(一条 ssh 里校时 + 普通模式切回看板 + 读电量模式,device.ts 的 tend);
// 连续连不上 30 分钟挂一条「需要你关注」;待办一变就重推;隐私模式;对话里写备注的工具;启动时自检 Mac 网卡。
//
// P4 横屏:每趟画竖版 + 横版,横版在 JS 里转成两张 600×800(键盘在右 / 在左),三张一起推上设备。
// 方向的真身在设备上(state/orientation,按方向键会改),插件只读它(status)和改它(orient.sh);
// 预览跟着最近一次读到的方向走。
//
// 锁屏隐私:电脑一锁屏就换成锁屏页(时间、日期、天气和一只小动物),解锁再换回来(README §7.6)。这两下不受「自动刷新」和
// 工作时段管 —— 下班锁屏走人,屏上留着一整晚的正是最该藏的那张。
//
// 下班后和休息日:电脑没锁(人还在用)就照常刷,锁着就停。这时连不上不提醒(电脑多半带走了),也不自动切回看板(可能在看书)。
//
// Kindle 在普通模式时,自动的那几趟(定时、待办变了、锁屏 / 解锁、插回线)都不推:设备脚本不管模式,推了就盖在书上。
//
// 没锁屏就直接拔线走人的,这边已经推不过去了,所以同一个开关还让 Kindle 自己看着线(设备上的 link.sh):断开就换成
// 离线页。换回来归这边:隔 3 秒看一眼本机那块 USB 网卡,插回来就问设备屏上是不是离线页,是就推新的(README §7.7)。
//
// 锁屏页和离线页上的钟由 Kindle 自己走(README §7.8):趁连着的时候把往后 10 天、每 5 分钟一张的画面压成离线包推过去
// (syncPack),锁屏那一下只叫设备换过去(lockScene)。没有能用的包(旧脚本、还没推过)就退回推一整张不走钟的锁屏页。

import { createHash } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AttentionItem, IntegActionRequest, IntegActionResult, IntegBlock, IntegDialog, PluginContext, PluginToolResult } from '../../../../src/plugin-api'
import {
  BATT_DEFAULT,
  BATT_MIN_GAP,
  BATT_MIN_LO,
  battGuardOk,
  DEFAULT_HOST,
  ensureMacNet,
  learnKey,
  LEARN_S,
  lockScene,
  macLinkUp,
  probe,
  ROT_LABEL,
  pushPack,
  pushSet,
  setMode,
  setOrientation,
  tend,
  type BattGuard,
  type DeviceStatus,
  type LearnResult,
  type NetResult,
  type OrientResult,
  type PackResult,
  type PushResult,
  type RotDir,
  type TendResult
} from './device'
import { isLayoutId, LAYOUT_HINT, LAYOUT_IDS, LAYOUT_LABEL, type LayoutId } from './layout-ids'
import { buildModel, dashKey, lockModel, QUOTA_STEP, softMoved, softOf, staleWeather, TEMP_STEP, type DashModel, type DashSoft, type SavedForecast } from './model'
import type { Orientation } from './png'
import { packInChild, renderInChild, type RenderResult } from './render'
import { PACK_FORMAT, type DeviceSet, type PackFiles, type PackInput } from './render-wire'

// 子进程模式:只渲染,不进插件生命周期。动态 import 让 render-child(连带 2.5MB 的 wasm)只在这一支里求值。
if (process.env.SELENA_KINDLE_RENDER === '1') {
  void import('./render-child').then((m) => m.runChild())
}

/** 时间轴版没变化时多久仍推一次:它那条「现在」线要靠重推才往前走。别的版式没变化就不推。 */
export const TIMELINE_BEAT_MS = 30 * 60_000
/** 备着的锁屏页放多久算旧(图上有「更新于」)。 */
const LOCK_READY_MS = 30 * 60_000
/** 没推的原因:离屏上那张没有值得闪一次的差别(额度、气温差一点也算没有,见 model.ts 的 softMoved)。 */
const NO_CHANGE = '没有要刷屏的变化'
const EVERY_MIN = 5
/** 上班时间里连续连不上这么久,挂一条「需要你关注」。 */
export const UNREACHABLE_ALERT_MS = 30 * 60_000
/**
 * 两次「连不上」隔了这么久,算新的一段(中间 Selena 关着 / 机器睡着,不知道那段时间通没通)。
 * 比两个定时周期稍长,免得一次任务迟到就把计时清零。
 */
const UNREACHABLE_GAP_MS = 2 * EVERY_MIN * 60_000 + 3 * 60_000
/** 连不上时自检 Mac 网卡(F13)最多这么频繁一次。 */
const NET_RETRY_MS = 10 * 60_000
/** 切到普通模式后,原生界面多久内读成「看板」算正在启动(实测 60–75 秒出主页,留余量)。 */
const NORMAL_BOOT_MS = 2 * 60_000
/** 充电开关被别人关了时,告诉人怎么手动打开(写 1;写 100 不管用,README §6.8)。 */
const CHARGE_ON_CMD = "kindle-ctl.sh sh 'printf 1 > /sys/devices/platform/fsl-usb2-udc/charger_state'"
/** 电池保护的两个下拉(5% 一档;batt.sh 自己还会再验一遍范围)。 */
const BATT_HI_OPTIONS = [60, 65, 70, 75, 80, 85, 90, 95, 100]
const BATT_LO_OPTIONS = [20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90, 95]
/** 停充后掉 pct 个百分点大约多久:每格 8.5 分钟(README §6.8,满电附近实测 8 分钟、按电流推 9 分钟)。 */
export function drainText(pct: number): string {
  const min = pct * 8.5
  if (min < 120) return `${Math.max(10, Math.round(min / 10) * 10)} 分钟`
  return `${Math.round(min / 30) / 2} 小时`
}
/** 待办变了以后等这么久再推:一口气勾好几条时只推一次。 */
export const CHANGE_DEBOUNCE_MS = 10_000
export const NOTE_MAX = 120
/** 锁屏 / 解锁那一下没推成(设备正忙、刚唤醒 USB 网卡还没起来),隔这么久各再试一次;还不成就交给定时任务。 */
export const LOCK_RETRY_MS = [2_000, 5_000, 15_000, 30_000]
/** 锁屏那一下等天气最多这么久:先把隐私藏起来,天气没有就不画。 */
const LOCK_WEATHER_MS = 1_000
/** 隔这么久看一眼 Mac 上有没有 Kindle 那块 USB 网卡(只查本机地址,不碰网络)。 */
const LINK_POLL_MS = 3_000
/** 两次看隔了这么久 = 中间机器睡过:睡着那会儿 Kindle 可能已经换成离线页了,当成刚插上。 */
const LINK_GAP_MS = 30_000
/** 锁屏页的去重键前缀:看 lastKey 就知道屏上现在是不是锁屏页。 */
const LOCK_KEY = 'lock:'
/** 锁屏页由设备自己走着(离线包)。 */
const SCENE_KEY = `${LOCK_KEY}scene`
/** 离线包备几天。多一天大约多 1MB;拔了线只靠电池也撑不了这么久,主要是给插着充电器、电脑不在的时候用。 */
export const PACK_DAYS = 10
/** 预报变了也最多这么久重推一次(十来 MB,要写设备的闪存);换了一天的不等。预报也按这个间隔重新取。 */
export const PACK_EVERY_MS = 3 * 60 * 60_000
/** 离线包没画成 / 没推成,隔这么久再试。 */
export const PACK_RETRY_MS = 10 * 60_000
const ALERT_ID = 'unreachable'

export interface KindleState {
  /** 定时自动刷新(设置页那个勾)。 */
  auto: boolean
  /** 上班时间发现 Kindle 在普通模式,就切回看板(F9)。 */
  autoDash: boolean
  /** 隐私模式:会议只画「忙碌」(F8)。 */
  privacy: boolean
  /** 电脑锁屏后换成锁屏页;线断开后 Kindle 自己换成离线页。 */
  lockPrivacy: boolean
  /** 看板上画今天的角色(只有经典版有)。 */
  buddy: boolean
  /** 屏上那行备注(对话工具 / 设置页写)。 */
  note?: string
  /** 在 Selena 里手动切到普通模式的那天(`YYYY-MM-DD`):当天不自动切回看板 —— 人家要看书。 */
  normalHeldOn?: string
  /** 上一次成功推上屏的模型键和时刻。 */
  lastKey?: string
  lastPushAt?: number
  /** 那一张上的额度百分比和气温:差得够多才再推。 */
  lastSoft?: DashSoft
  /** 上一次推送(不论成败)。 */
  lastPush?: { at: number; kind: PushResult['kind'] | 'render-failed'; detail: string }
  /** 上一次渲染的摘要。 */
  lastRender?: { at: number; ms?: number; family?: string; fontMB?: number; exe?: string; layout?: LayoutId; locked?: boolean }
  /** 上一次定时任务为什么没推(「不在工作时段,电脑锁着」「没有要刷屏的变化」)。 */
  lastSkip?: { at: number; why: string }
  /** 最近一次读到的设备状态。 */
  device?: { at: number; status: DeviceStatus; skewS?: number; clockSetAt?: number }
  /** 最近一次照看(tend)失败的原因;成功就删掉。 */
  tendError?: { at: number; detail: string }
  /** 这一段连不上从什么时候开始、最近一次看到连不上是什么时候。 */
  unreachable?: { since: number; last: number }
  /** 最近一次 Mac 网卡自检。 */
  net?: { at: number } & NetResult
  /** 最近一次知道的设备方向(读 status / 设方向时更新)。真身在设备上。 */
  orientation?: Orientation
  /** 版式原型(设置页选);没有 = 经典。 */
  layout?: LayoutId
  /** 电池保护(设置页设的);没有 = 没在 Selena 里动过,照看时不碰设备上的配置。真身在设备上(cron 每分钟查)。 */
  batt?: BattGuard
  /** 最近一次取到的逐日预报:天气取不到时看板拿它顶上,离线包也用它。 */
  forecast?: SavedForecast
  /** 上一次推成的离线包。 */
  pack?: { key: string; version: string; at: number; start: string; days: number; format: number }
  /** 最近一次离线包没画成 / 没推成;成功就删掉。 */
  packError?: { at: number; detail: string }
}

export const ORIENT_LABEL: Record<Orientation, string> = {
  portrait: '竖放',
  landscape_left: '横放 · 键盘在右',
  landscape_right: '横放 · 键盘在左'
}

export interface KindleDeps {
  now?: () => number
  render?: (model: DashModel, layout: LayoutId) => Promise<RenderResult>
  /** `locked` = 这套是锁屏页。 */
  push?: (set: DeviceSet, force: boolean, locked: boolean) => Promise<PushResult>
  /** 设备在不在线(定时任务先探,不在就不起渲染子进程)。 */
  reachable?: () => Promise<boolean>
  tend?: (wantDash: boolean, batt?: BattGuard, linkGuard?: boolean) => Promise<TendResult>
  setMode?: (mode: 'dash' | 'normal') => Promise<{ ok: boolean; detail: string }>
  setOrientation?: (o: Orientation) => Promise<OrientResult>
  learnKey?: (dir: RotDir) => Promise<LearnResult>
  ensureNet?: () => Promise<NetResult>
  /** 单测把防抖调成 0。 */
  changeDebounceMs?: number
  lockRetryMs?: readonly number[]
  /** Mac 上这会儿有没有 Kindle 那块网卡。 */
  linkUp?: () => boolean
  makePack?: (i: PackInput) => Promise<PackFiles>
  pushPack?: (p: PackFiles) => Promise<PackResult>
  /** 让设备换成自己走钟的锁屏页。 */
  lockScene?: () => Promise<PushResult>
}

/**
 * job = 定时;change = 待办变了;manual = 设置页「立即刷新」;tool = 对话工具;preview = 只画不推。
 * lock = 屏上该换成 / 换掉锁屏页了;link = 线刚插回来,屏上要是离线页就换掉。
 * job / change 受「自动刷新」管,下班后电脑锁着也不跑;manual / tool 不管(人明确要的),lock / link 也不管(见文件头)。
 */
type Reason = 'job' | 'change' | 'manual' | 'tool' | 'preview' | 'lock' | 'link'

const pad = (n: number): string => String(n).padStart(2, '0')
const hhmm = (min: number): string => `${pad(Math.floor(min / 60))}:${pad(min % 60)}`
const clock = (ms: number): string => {
  const d = new Date(ms)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}
const ymd = (ms: number): string => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
const cnDate = (day: string): string => {
  const [, m, d] = day.split('-').map(Number)
  return `${m}月${d}日`
}
/** `YYYY-MM-DD` 往后数几天。 */
const dayAfter = (day: string, n: number): string => new Date(Date.parse(day) + n * 86_400_000).toISOString().slice(0, 10)
const sleep = (t: number): Promise<void> => new Promise((r) => setTimeout(r, t))
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export function createKindlePlugin(ctx: PluginContext, deps: KindleDeps = {}) {
  const now = deps.now ?? Date.now
  const statePath = join(ctx.storagePath, 'state.json')
  const pngPath = join(ctx.storagePath, 'last.png')
  const landPath = join(ctx.storagePath, 'last-landscape.png')
  const render = deps.render ?? ((m: DashModel, l: LayoutId) => renderInChild(m, { entry: join(ctx.plugin.dir, 'dist', 'main.cjs') }, l))
  const push = deps.push ?? ((set: DeviceSet, force: boolean, isLock: boolean) => pushSet(set, { force, locked: isLock }))
  const reachable = deps.reachable ?? (() => probe())
  const tendDevice = deps.tend ?? ((wantDash: boolean, batt?: BattGuard, linkGuard?: boolean) => tend({ wantDash, batt, linkGuard }))
  const switchMode = deps.setMode ?? ((mode: 'dash' | 'normal') => setMode(mode))
  const orient = deps.setOrientation ?? ((o: Orientation) => setOrientation(o))
  const learn = deps.learnKey ?? ((dir: RotDir) => learnKey(dir))
  const ensureNet = deps.ensureNet ?? (() => ensureMacNet())
  const debounceMs = deps.changeDebounceMs ?? CHANGE_DEBOUNCE_MS
  const lockRetry = deps.lockRetryMs ?? LOCK_RETRY_MS
  const linkUp = deps.linkUp ?? macLinkUp
  const makePack = deps.makePack ?? ((i: PackInput) => packInChild(i, { entry: join(ctx.plugin.dir, 'dist', 'main.cjs') }))
  const sendPack = deps.pushPack ?? ((f: PackFiles) => pushPack(f))
  const showLockScene = deps.lockScene ?? (() => lockScene())

  let state: KindleState = { auto: true, autoDash: true, privacy: false, lockPrivacy: false, buddy: true }
  try {
    state = { ...state, ...(JSON.parse(readFileSync(statePath, 'utf8')) as Partial<KindleState>) }
  } catch {
    // 第一次跑 / 文件坏了:用默认
  }
  // 新版写的版式、旧版读到(或者手改坏了):按经典画
  if (state.layout !== undefined && !isLayoutId(state.layout)) delete state.layout
  const layoutNow = (): LayoutId => state.layout ?? 'classic'
  if (state.batt !== undefined && !(state.batt && typeof state.batt.on === 'boolean' && battGuardOk(state.batt))) delete state.batt
  /** 设置页上显示的电池保护:Selena 里设过的为准,没设过就照设备报的,都没有 = 默认(关)。 */
  const battNow = (): BattGuard => state.batt ?? state.device?.status.battGuard ?? BATT_DEFAULT
  /** 最近一次画出来的:竖版(600×800)和横版原样(800×600)。 */
  let preview: Buffer | null = null
  let previewLand: Buffer | null = null
  try {
    preview = readFileSync(pngPath)
    previewLand = readFileSync(landPath)
  } catch {
    // 还没画过 / P3 时代只有竖版
  }
  /** 照设备当前方向给人看的那张(横放给横版原样,不给转过的 —— 人看的是摆正以后的样子)。 */
  const shownPreview = (): Buffer | null => (state.orientation && state.orientation !== 'portrait' && previewLand ? previewLand : preview)
  let running: Promise<string> | null = null
  let runningWhat: Reason | null = null
  let lastError: string | null = null
  /** 设置页上切模式 / 检查连接这类不画图的设备操作在跑。 */
  let busyDevice: string | null = null
  /** 在设置页点「普通模式」的时刻。status.sh 按 framework 进程判模式,原生界面刚开始起的头几秒仍读成看板,
   *  这段时间里卡上要写「正在启动」,不能照读数写「看板」(Mac 实测:切完立刻读 = dash)。 */
  let normalStartedAt: number | null = null
  let alerting = false
  let changeTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false
  /** 电脑此刻锁着(核心的 screen.lock 事件;没收到过 = 没锁)。 */
  let locked = false
  /** 正在把屏换成 / 换掉锁屏页(含重试);新的一次开始,旧的那次就作废。 */
  let lockSync: Promise<void> | null = null
  let lockGen = 0
  /** 预先画好的锁屏页:锁屏后 Mac 可能马上就睡(合盖),现起渲染子进程要多花约一秒。 */
  let lockReady: { m: DashModel; at: number; r: RenderResult } | null = null
  let warming: Promise<void> | null = null
  let packing: Promise<void> | null = null

  /** 上一次看那块网卡;null = 还没看过。 */
  let link: { up: boolean; at: number } | null = null
  /** 线插回来了,还没弄清屏上是不是离线页 / 还没换掉。 */
  let linkPending = false
  let linkSync: Promise<void> | null = null
  let linkGen = 0

  /** 现在屏上只该有锁屏页。 */
  const hiding = (): boolean => locked && state.lockPrivacy
  /** 屏上那张和该给人看的对不上(该藏的没藏 / 该恢复的没恢复)。从没推过就没有要藏的。 */
  const lockPending = (): boolean => state.lastKey !== undefined && state.lastKey.startsWith(LOCK_KEY) !== hiding()

  /** 上一次问设备时在普通模式。刚切过去的头两分钟设备仍读成看板,也算。 */
  const inNormal = (): boolean => {
    const d = state.device
    return d !== undefined && (d.status.mode === 'normal' || (normalStartedAt !== null && d.at - normalStartedAt < NORMAL_BOOT_MS))
  }

  /** 上一次问设备时,屏上是离线页。 */
  const showingAway = (): boolean => state.device?.status.away === true

  /** 设备上有能用的离线包,能自己走锁屏页的钟:包就是这边推的那份、今天还在里面,而且负责换钟点的 link.sh 在跑。 */
  const sceneReady = (): boolean => {
    const p = state.pack
    const s = state.device?.status
    const today = ymd(now())
    return p !== undefined && p.format === PACK_FORMAT && s?.scene === p.version && s.linkGuard === true && today >= p.start && today < dayAfter(p.start, p.days)
  }

  const save = (): void => {
    const tmp = `${statePath}.tmp`
    writeFileSync(tmp, JSON.stringify(state, null, 2))
    renameSync(tmp, statePath)
  }

  /** 现在是不是上班时间:上班日,且在第一段工作时间开始到最后一段结束之间。 */
  async function inWorkHours(): Promise<{ ok: boolean; why: string }> {
    if (!ctx.workcal) return { ok: true, why: '' }
    const day = await ctx.workcal.day()
    if (!day.workday) return { ok: false, why: `今天不上班(${day.name ?? day.kind})` }
    if (!day.spans.length) return { ok: true, why: '' }
    const d = new Date(now())
    const min = d.getHours() * 60 + d.getMinutes()
    const start = day.spans[0].start
    const end = day.spans[day.spans.length - 1].end
    if (min < start || min >= end) return { ok: false, why: `不在工作时段(${hhmm(start)}–${hhmm(end)})` }
    return { ok: true, why: '' }
  }

  // ── 连不上的提醒(F7)────────────────────────────────────────────────────

  function syncAlert(): void {
    const u = state.unreachable
    const want = Boolean(state.auto && u && u.last - u.since >= UNREACHABLE_ALERT_MS)
    if (want === alerting || !ctx.attention) return
    alerting = want
    if (!want || !u) {
      ctx.attention.set([])
      return
    }
    const item: AttentionItem = {
      id: ALERT_ID,
      kind: 'rule',
      label: 'Kindle',
      title: 'Kindle 看板连不上了',
      meta: `${clock(u.since)} 起一直连不上 ${DEFAULT_HOST}:22 —— 线松了,或者 Kindle 重启后 USB 网络没开(先拔线,;debugOn → ~usbNetwork,再插)`,
      at: new Date(u.since).toISOString(),
      integ: { integrationId: ctx.plugin.id, actionId: 'retry', label: '再试一次' }
    }
    ctx.attention.set([item])
  }

  function markUnreachable(): void {
    const t = now()
    const u = state.unreachable
    state.unreachable = u && t - u.last <= UNREACHABLE_GAP_MS ? { since: u.since, last: t } : { since: t, last: t }
    syncAlert()
  }

  function markReachable(): void {
    if (state.unreachable) delete state.unreachable
    syncAlert()
  }

  /** 不在该看着它的时候(下班、关了自动):不算连不上,已挂的提醒撤掉。 */
  function forgetUnreachable(): void {
    if (state.unreachable) delete state.unreachable
    syncAlert()
  }

  // ── Mac 网卡自检(F13)───────────────────────────────────────────────────

  async function checkNet(): Promise<NetResult> {
    let r: NetResult
    try {
      r = await ensureNet()
    } catch (e) {
      r = { kind: 'failed', detail: errText(e) }
    }
    state.net = { at: now(), ...r }
    if (r.kind === 'set' || r.kind === 'failed') ctx.log.info(`网卡自检:${r.detail}`)
    return r
  }

  /** 探 22 端口;不通就(限频地)自检一次网卡,网卡是刚改好的就再探一次。 */
  async function reachableWithNetFix(): Promise<boolean> {
    if (await reachable()) return true
    if (state.net && now() - state.net.at < NET_RETRY_MS) return false
    const n = await checkNet()
    return n.kind === 'set' ? reachable() : false
  }

  // ── 照看设备(F7 / F9 / F10)─────────────────────────────────────────────

  function wantDash(): boolean {
    return state.autoDash && state.normalHeldOn !== ymd(now())
  }

  async function tendNow(dash: boolean): Promise<TendResult> {
    let r: TendResult
    try {
      // 没在 Selena 里设过电池保护:不传,照看时不碰设备上的配置
      // 断线保护同理:开着就让设备看着线;关了以后只有设备上还在看着的才叫它停
      const guard = state.lockPrivacy ? true : state.device?.status.linkGuard ? false : undefined
      r = await (guard !== undefined ? tendDevice(dash, state.batt, guard) : state.batt ? tendDevice(dash, state.batt) : tendDevice(dash))
    } catch (e) {
      r = { ok: false, detail: errText(e) }
    }
    const t = now()
    if (r.ok && r.status) {
      state.device = { at: t, status: r.status, skewS: r.skewS, clockSetAt: r.clockSet ? t : state.device?.clockSetAt }
      state.orientation = r.status.orientation
      delete state.tendError
      if (r.switchedToDash) ctx.log.info('Kindle 在普通模式,已切回看板')
    } else {
      state.tendError = { at: t, detail: r.detail }
    }
    return r
  }

  // ── 刷新 ────────────────────────────────────────────────────────────────

  /** 今天的天气。取到就把逐日预报存下来;取不到时拿存着的那份顶上。 */
  async function weatherNow(): Promise<Parameters<typeof lockModel>[1]> {
    if (!ctx.weather) return null
    const w = await ctx.weather.today().catch(() => null)
    if (w?.ok) {
      // 老一点的 Selena 不给 forecast:至少有今天这一天
      const days = w.forecast?.length ? w.forecast : [{ date: ymd(w.fetchedAt), condition: w.condition, high: w.high, low: w.low }]
      if (state.forecast?.at !== w.fetchedAt || state.forecast.city !== w.city) state.forecast = { city: w.city, days, at: w.fetchedAt }
      return w
    }
    if (w?.reason === 'off') {
      delete state.forecast
      return w
    }
    return staleWeather(state.forecast, now()) ?? w
  }

  async function model(): Promise<DashModel> {
    const t = now()
    if (hiding()) return lockModel(t, await Promise.race([weatherNow(), sleep(LOCK_WEATHER_MS).then(() => null)]))
    const tasks = ctx.tasks?.snapshot() ?? { tasks: [], workflow: { active: [], done: [] } }
    const [weather, usage] = await Promise.all([
      weatherNow(),
      ctx.usage ? ctx.usage.get().catch(() => null) : Promise.resolve(null)
    ])
    return buildModel({ now: t, tasks, weather, usage, note: state.note, privacy: state.privacy, buddy: state.buddy && layoutNow() === 'classic' })
  }

  /** 趁没锁把锁屏页画好备着。后台跑,画不成就算了(锁屏时现画)。 */
  function warmLockPage(): void {
    if (warming || disposed || !state.lockPrivacy || locked || sceneReady()) return
    warming = (async () => {
      const m = lockModel(now(), await weatherNow())
      // 图上有「更新于」,太旧的也重画
      if (lockReady && dashKey(lockReady.m) === dashKey(m) && now() - lockReady.at < LOCK_READY_MS) return
      lockReady = { m, at: now(), r: await render(m, layoutNow()) }
    })()
      .catch((e: unknown) => ctx.log.warn(`锁屏页没预先画成:${errText(e)}`))
      .finally(() => {
        warming = null
      })
  }

  /**
   * 离线包该换新的了就后台画一份推过去(README §7.8)。只在连着、设备会用的时候:没插线、旧脚本、普通模式都不动。
   * 这台显示不了的(bad)不重推,除非画法改过(PACK_FORMAT)。
   */
  function syncPack(): void {
    if (packing || disposed || !state.lockPrivacy) return
    const s = state.device?.status
    if (typeof s?.scene !== 'string' || s.mode === 'normal' || !linkUp()) return
    if (s.scene === 'bad' && state.pack?.format === PACK_FORMAT) return
    if (state.packError && now() - state.packError.at < PACK_RETRY_MS) return
    packing = packOnce()
      .catch((e: unknown) => {
        state.packError = { at: now(), detail: errText(e) }
        ctx.log.warn(`离线画面没推成:${errText(e)}`)
        if (!disposed) save()
      })
      .finally(() => {
        packing = null
      })
  }

  async function packOnce(): Promise<void> {
    const start = ymd(now())
    const has = (d: string): boolean => state.forecast?.days.some((x) => x.date === d) === true
    if (!has(start) || now() - (state.forecast?.at ?? 0) >= PACK_EVERY_MS) await weatherNow()
    const f = state.forecast
    const forecast = (f?.days ?? []).filter((d) => d.date >= start)
    // 取预报的时刻不进键:光是钟点变了不值得重推十来 MB
    const key = createHash('sha1').update(JSON.stringify([PACK_FORMAT, PACK_DAYS, start, f?.city ?? '', forecast])).digest('hex')
    const old = state.pack
    const stale = !old || old.format !== PACK_FORMAT || old.start !== start || old.version !== state.device?.status.scene || (old.key !== key && now() - old.at >= PACK_EVERY_MS)
    if (!stale) return
    const files = await makePack({
      start,
      days: PACK_DAYS,
      forecast,
      fetched: f ? `${f.city} · ${cnDate(ymd(f.at))} ${clock(f.at)} 取的预报` : '',
      expired: f ? '预报用完了，连上电脑再更新' : ''
    })
    if (disposed || !linkUp()) return
    const r = await sendPack(files)
    if (!r.ok || !r.version) throw new Error(r.detail)
    state.pack = { key, version: r.version, at: now(), start, days: PACK_DAYS, format: PACK_FORMAT }
    delete state.packError
    if (state.device) state.device = { ...state.device, status: { ...state.device.status, scene: r.version } }
    save()
    // 推着的时候锁了屏,屏上是不走钟的那张:换成会走的
    if (hiding() && state.lastKey !== SCENE_KEY) await refresh('lock').catch(() => undefined)
  }

  /** 电脑锁着、设备能自己走锁屏页:叫它换过去。回 null = 没换成,照旧推一整张锁屏页。 */
  async function showScene(why: Reason): Promise<string | null> {
    if (state.lastKey === SCENE_KEY && !linkPending && !showingAway() && why !== 'manual') {
      return skip(why === 'tool' ? '电脑锁着,屏上是锁屏页,没推;解锁后上屏' : '电脑锁着,锁屏页的钟由 Kindle 自己走')
    }
    const p = await showLockScene()
    if (p.kind === 'unreachable') {
      state.lastPush = { at: now(), kind: p.kind, detail: p.detail }
      save()
      throw new Error(p.detail)
    }
    if (p.kind !== 'shown' && p.kind !== 'unchanged' && p.kind !== 'busy') {
      ctx.log.warn(`Kindle 没换成自己走钟的锁屏页:${p.detail}`)
      // 当它显示不了,到下次照看读到真实状态为止
      if (state.device) state.device = { ...state.device, status: { ...state.device.status, scene: 'bad' } }
      return null
    }
    const detail = p.kind === 'busy' ? '设备正在刷屏,锁屏页十来秒内由它自己换上' : '已换成锁屏页,钟由 Kindle 自己走'
    state.lastPush = { at: now(), kind: p.kind === 'busy' ? 'shown' : p.kind, detail }
    // 忙也算换过去了:设备已经记下该显示锁屏页,link.sh 会补上;解锁时照样要换回来
    state.lastKey = SCENE_KEY
    state.lastPushAt = now()
    linkPending = false
    if (state.device) state.device = { ...state.device, status: { ...state.device.status, away: false } }
    delete state.lastSkip
    save()
    return detail
  }

  /**
   * 把屏换成该给人看的那张(锁屏页 / 平常的看板)。先等手上这趟跑完再看要不要换:那一趟可能正好把新状态推上去了,
   * 也可能是锁屏前取的数、刚推上去。
   */
  function syncLock(): void {
    const gen = ++lockGen
    const p = (async () => {
      for (const wait of [0, ...lockRetry]) {
        if (wait) await sleep(wait)
        while (running) await running.catch(() => undefined)
        if (disposed || gen !== lockGen || !lockPending()) return
        await refresh('lock').catch((e: unknown) => ctx.log.warn(`${hiding() ? '锁屏,换锁屏页' : '解锁,换回看板'}失败:${errText(e)}`))
        // 普通模式不换,不用接着试;切回看板后由定时任务补
        if (inNormal()) return
      }
    })().finally(() => {
      if (lockSync === p) lockSync = null
    })
    lockSync = p
  }

  /** 线插回来了:Kindle 那头的 ssh 要过几秒才通,隔一会儿试一次;一直不成就交给定时任务。 */
  function syncLink(): void {
    linkPending = true
    const gen = ++linkGen
    const p = (async () => {
      for (const wait of [0, ...lockRetry]) {
        if (wait) await sleep(wait)
        while (running) await running.catch(() => undefined)
        if (disposed || gen !== linkGen || !linkPending) return
        await refresh('link').catch((e: unknown) => ctx.log.warn(`插回线,换掉离线页失败:${errText(e)}`))
      }
    })().finally(() => {
      if (linkSync === p) linkSync = null
    })
    linkSync = p
  }

  function checkLink(): void {
    if (disposed) return
    const was = link
    link = { up: linkUp(), at: now() }
    // 又拔了:没换完的不用换了,下次插上再说
    if (!link.up) linkPending = false
    // 第一次看就在的也算刚插上:可能是插回线以后才开的 Selena
    else if (!was?.up || link.at - was.at > LINK_GAP_MS) {
      // 保护刚关、设备上还没停的,离线页也可能挂着
      if (state.lockPrivacy || state.device?.status.linkGuard) syncLink()
    }
  }

  function skip(why: string): string {
    state.lastSkip = { at: now(), why }
    save()
    return why
  }

  /** 跑一趟,回一句给人看的结果(对话工具原样交给模型)。 */
  async function refreshOnce(why: Reason): Promise<string> {
    const timed = why === 'job' || why === 'change'
    let gated = timed
    let working = true
    if (timed) {
      const hours = await inWorkHours()
      working = hours.ok
      const off = !state.auto ? '自动刷新关着' : !working && locked ? `${hours.why},电脑锁着` : ''
      if (off || !working) forgetUnreachable()
      if (off) {
        // 锁屏 / 解锁、插回线那一下没换成的,锁着、关着自动也要补上;这一趟就只干这个
        if (!lockPending() && !linkPending) return state.auto ? skip(off) : off
        gated = false
      }
    }
    if (why !== 'preview') {
      // Kindle 没插时别起一个几百 MB 的渲染子进程
      if (!(await reachableWithNetFix())) {
        if (gated && working) markUnreachable()
        const msg = `连不上 Kindle(${DEFAULT_HOST}:22)`
        if (why !== 'tool' && why !== 'manual') return skip(msg)
        save()
        throw new Error(state.net && state.net.kind !== 'ok' ? `${msg}:${state.net.detail}` : msg)
      }
      markReachable()
      // 照看设备:定时那一趟和手动刷新做;待办变了 / 对话工具那种只推图,不多握一次手
      const full = (why === 'job' && gated) || why === 'manual'
      // 刚插回线:不管哪一趟都先问一句屏上是不是离线页。锁屏那一下不问,反正要推,推了离线页就没了
      const asked = full || (linkPending && why !== 'lock')
      if (asked) {
        // 锁着就先不切:切回看板那一下会重画待办和日程
        const t = await tendNow(full && working && !hiding() && wantDash())
        // 普通模式:原生界面占着屏,没有离线页要换
        if (t.ok && (!showingAway() || t.status?.mode === 'normal')) linkPending = false
        if (why === 'link' && !t.ok) return skip(`插回线后读不到 Kindle 状态:${t.detail}`)
        if (!full && !linkPending && !lockPending() && (why === 'link' || (timed && !gated))) {
          save()
          return '屏上不是离线页,不用换'
        }
      }
      if (why !== 'manual' && why !== 'tool' && inNormal()) {
        // 跳过之前问一次准的:已经切回看板了还当它是普通模式,锁屏就藏不住待办
        if (!asked) await tendNow(false)
        if (inNormal()) return skip('Kindle 在普通模式(可能在看书),没推')
      }
      if (hiding() && sceneReady()) {
        const r = await showScene(why)
        if (r !== null) return r
      }
    }
    // 锁屏那一下直接用备好的(同一天的就行,天气差一点无所谓):早一秒藏起来比天气新一点要紧
    const ready = (why === 'lock' || why === 'link') && hiding() && lockReady?.m.date === ymd(now()) ? lockReady : null
    const m = ready ? ready.m : await model()
    const isLock = m.locked === true
    const layout = layoutNow()
    // 版式进去重键:换了版式内容没变也算「变了」。经典版不加前缀,升级后不白推一次。锁屏页不分版式
    const key = isLock ? LOCK_KEY + dashKey(m) : layout === 'classic' ? dashKey(m) : `${layout}:${dashKey(m)}`
    const soft = softOf(m)
    const sameAsScreen = !showingAway() && key === state.lastKey && state.lastPushAt !== undefined && state.lastSoft !== undefined && !softMoved(state.lastSoft, soft)
    const beat = !isLock && layout === 'timeline' && now() - (state.lastPushAt ?? 0) >= TIMELINE_BEAT_MS
    if (gated && sameAsScreen && !beat) return skip(NO_CHANGE)
    if (why === 'tool' && sameAsScreen) return skip(isLock ? '电脑锁着,屏上是锁屏页,没推;解锁后上屏' : `${NO_CHANGE},没推`)
    let r: RenderResult
    try {
      r = ready ? ready.r : await render(m, layout)
    } catch (e) {
      if (why !== 'preview') state.lastPush = { at: now(), kind: 'render-failed', detail: errText(e) }
      save()
      throw e
    }
    // 画的这会儿锁屏 / 解锁了:这张不能上屏(尤其是锁屏前取的数),由 syncLock 那趟重画
    if (isLock !== hiding()) return skip('画的时候电脑锁屏状态变了,没推')
    preview = r.set.device.portrait
    previewLand = r.set.landscape
    writeFileSync(pngPath, preview)
    writeFileSync(landPath, previewLand)
    state.lastRender = { at: now(), ms: r.summary.ms, family: r.summary.family, fontMB: r.summary.fontMB, exe: r.summary.exe, layout, ...(isLock ? { locked: true } : {}) }
    if (why === 'preview') {
      save()
      return '画好了(没推)'
    }
    // 手动刷新强制重刷:人点了按钮就该看到屏闪一下,哪怕图一样
    const p = await push(r.set.device, why === 'manual', isLock)
    state.lastPush = { at: now(), kind: p.kind, detail: p.detail }
    if (p.kind === 'shown' || p.kind === 'unchanged') {
      state.lastKey = key
      state.lastSoft = soft
      state.lastPushAt = now()
      // 设备收下新图时就把离线页撤了(present.sh)
      linkPending = false
      if (state.device) state.device = { ...state.device, status: { ...state.device.status, away: false } }
    }
    delete state.lastSkip
    save()
    if (p.kind !== 'shown' && p.kind !== 'unchanged' && p.kind !== 'busy') throw new Error(p.detail)
    return p.detail
  }

  /**
   * 同一时刻只跑一趟。定时那趟撞上正在跑的,就算这一趟;别的(待办变了、手动、工具)等前一趟跑完再跑
   * 一次 —— 前一趟取数时还没有这次的改动。
   */
  function refresh(why: Reason): Promise<string> {
    if (running) {
      if (why === 'job' || why === runningWhat) return running
      return running.catch(() => '').then(() => refresh(why))
    }
    runningWhat = why
    const p = refreshOnce(why)
      .then((r) => {
        lastError = null
        return r
      })
      .catch((e: unknown) => {
        lastError = errText(e)
        throw e
      })
      .finally(() => {
        if (running === p) {
          running = null
          runningWhat = null
        }
        warmLockPage()
        syncPack()
      })
    running = p
    return p
  }

  function onTasksChanged(): void {
    if (disposed || !state.auto) return
    if (changeTimer) clearTimeout(changeTimer)
    changeTimer = setTimeout(() => {
      changeTimer = null
      refresh('change').catch((e: unknown) => ctx.log.warn(`待办变了,重推失败:${errText(e)}`))
    }, debounceMs)
  }

  function onScreenLock(p: { locked: boolean }): void {
    if (disposed || p.locked === locked) return
    locked = p.locked
    syncLock()
  }

  // ── 设置页 ──────────────────────────────────────────────────────────────

  function deviceRows(): Extract<IntegBlock, { kind: 'rows' }>['rows'] {
    const rows: Extract<IntegBlock, { kind: 'rows' }>['rows'] = []
    const u = state.unreachable
    const d = state.device
    if (u) rows.push({ k: '连接', v: `${clock(u.since)} 起连不上 ${DEFAULT_HOST}:22(最近一次 ${clock(u.last)})`, tone: 'bad' })
    else if (d) rows.push({ k: '连接', v: `root@${DEFAULT_HOST} · ${clock(d.at)} 读到状态` })
    else rows.push({ k: '连接', v: `root@${DEFAULT_HOST}(USB 网络)· 还没读到过状态` })
    if (state.tendError && (!d || state.tendError.at > d.at)) rows.push({ k: '读状态失败', v: `${clock(state.tendError.at)} · ${state.tendError.detail}`, tone: 'bad' })
    if (d) {
      const s = d.status
      if (s.battery !== null) rows.push({ k: '电量', v: `${s.battery}%${s.charging ? ' · 充电中' : ''}`, ...(s.battery <= 15 && !s.charging ? { tone: 'bad' as const } : {}) })
      const b = battRow(s)
      if (b) rows.push(b)
      const held = state.normalHeldOn === ymd(now())
      const starting = s.mode === 'dash' && normalStartedAt !== null && d.at - normalStartedAt < NORMAL_BOOT_MS
      rows.push({
        k: '模式',
        v: starting ? '普通 · 原生界面正在启动,约一分钟后出主页' : s.mode === 'dash' ? '看板' : held ? '普通 · 今天是你切过去的,不会自动切回看板' : '普通'
      })
      const keyNames = [
        ...(s.cwKeys.length ? [`顺时针 ${s.cwKeys.join('、')}`] : []),
        ...(s.ccwKeys.length ? [`逆时针 ${s.ccwKeys.join('、')}`] : []),
        ...(s.orientKeys.length ? [`来回切 ${s.orientKeys.join('、')}`] : [])
      ].join(' · ')
      // 只设了一个方向:另一边转不回来(到头了屏底会提示),在这儿先说清楚
      const half = s.cwKeys.length && !s.ccwKeys.length ? ';逆时针键还没设' : s.ccwKeys.length && !s.cwKeys.length ? ';顺时针键还没设' : ''
      rows.push({
        k: '方向',
        v:
          `${ORIENT_LABEL[s.orientation]} · ` +
          (s.keys === null ? '设备上的脚本是旧版,没有转屏键(跑一次 kindle-ctl.sh deploy)'
          : !keyNames ? '还没设转屏键(点「设顺时针键」「设逆时针键」)'
          : s.mode === 'normal' ? `转屏键 ${keyNames}(看板模式下才管用)`
          : s.keys ? `转屏键:${keyNames}${half}`
          : `转屏键 ${keyNames},但按键监听没在跑`),
        ...(s.keys === false && keyNames && s.mode === 'dash' ? { tone: 'bad' as const } : {})
      })
      const l = linkRow(s)
      if (l) rows.push(l)
      const p = packRow(s)
      if (p) rows.push(p)
      if (d.skewS !== undefined) {
        const set = d.clockSetAt && d.clockSetAt >= d.at ? ',已按本机校准' : ''
        rows.push({ k: '时钟', v: `比本机${d.skewS >= 0 ? '快' : '慢'} ${Math.abs(d.skewS)} 秒(含连接延迟)${set}` })
      }
    }
    if (state.net) rows.push({ k: 'Mac 网卡', v: `${clock(state.net.at)} · ${state.net.detail}`, ...(state.net.kind === 'failed' ? { tone: 'bad' as const } : {}) })
    return rows
  }

  /** 「电池保护」那一行:设备实际在干什么(停充中 / 在充),和设置页的期望对不上就直说。 */
  function battRow(s: DeviceStatus): Extract<IntegBlock, { kind: 'rows' }>['rows'][number] | null {
    const want = state.batt
    const g = s.battGuard
    if (!g) return want?.on ? { k: '电池保护', v: '设备上的脚本是旧版,没有 batt.sh(跑一次 kindle-ctl.sh deploy)', tone: 'bad' } : null
    if (s.chargeEnabled === null) return want?.on ? { k: '电池保护', v: '这台设备上找不到充电开关(fsl-usb2-udc/charger_state),开不了', tone: 'bad' } : null
    if (want && (want.on !== g.on || (want.on && (want.lo !== g.lo || want.hi !== g.hi)))) {
      return { k: '电池保护', v: `设备上还是「${g.on ? `${g.hi}% 停、${g.lo}% 再充` : '关'}」,没对上设置(下次照看时再设;点「检查连接」立刻设)`, tone: 'bad' }
    }
    const hold = s.chargeEnabled === false ? s.battHold : null
    if (!g.on) return s.chargeEnabled === false ? { k: '电池保护', v: `关 · 但充电开关是关着的,不是插件关的(${CHARGE_ON_CMD})`, tone: 'bad' } : null
    const held = hold !== null
    const now = hold !== null ? `停充中(${clock(hold * 1000)} 起),降到 ${g.lo}% 再充` : s.chargeEnabled ? `充到 ${g.hi}% 停` : `充电开关关着,不是插件关的,降到下限也不会自己打开(${CHARGE_ON_CMD})`
    const cron = s.battCron === false ? ' · 设备 cron 里没有每分钟的检查,只在 Selena 照看时检查' : ''
    return { k: '电池保护', v: `${now}${cron}`, ...(cron || (!held && !s.chargeEnabled) ? { tone: 'bad' as const } : {}) }
  }

  /** 「断线保护」那一行:拔了线会不会自己换成离线页。 */
  function linkRow(s: DeviceStatus): Extract<IntegBlock, { kind: 'rows' }>['rows'][number] | null {
    if (!state.lockPrivacy) return s.linkGuard ? { k: '断线保护', v: '锁屏隐私保护关了,设备上还开着(下次照看时关;点「检查连接」立刻关)' } : null
    if (s.linkGuard === null) return { k: '断线保护', v: '设备上的脚本是旧版,拔了线屏上还是原来那张(跑一次 kindle-ctl.sh deploy)', tone: 'bad' }
    if (!s.linkGuard) return { k: '断线保护', v: '设备上没在跑,拔了线屏上还是原来那张(下次照看时再开;点「检查连接」立刻开)', tone: 'bad' }
    return { k: '断线保护', v: s.away ? '开着 · 屏上是离线页,等着换回来' : '开着 · 拔了线自己换成离线页' }
  }

  /** 「离线画面」那一行:锁屏页 / 离线页的钟、日期、天气能不能自己走,备到哪天。 */
  function packRow(s: DeviceStatus): Extract<IntegBlock, { kind: 'rows' }>['rows'][number] | null {
    if (!state.lockPrivacy) return null
    const k = '离线画面'
    if (typeof s.scene !== 'string') return { k, v: '设备上的脚本是旧版,锁屏页和离线页不走钟(跑一次 kindle-ctl.sh deploy)', tone: 'bad' }
    if (packing) return { k, v: `正在准备往后 ${PACK_DAYS} 天的…` }
    if (s.scene === 'bad') return { k, v: '推过去的画面这台 Kindle 显示不了,锁屏和断开时用不走钟的那张', tone: 'bad' }
    if (state.packError) return { k, v: `${clock(state.packError.at)} 没推成,${PACK_RETRY_MS / 60_000} 分钟后再试:${state.packError.detail}`, tone: 'bad' }
    const p = state.pack
    if (!p || p.version !== s.scene) return { k, v: '还没推过,线插着的时候会自动推' }
    return { k, v: `备到 ${cnDate(dayAfter(p.start, p.days - 1))},每 5 分钟走一次 · ${cnDate(ymd(p.at))} ${clock(p.at)} 推的` }
  }

  function settingsCard(): IntegDialog {
    const busy = Boolean(running) || Boolean(busyDevice)
    const blocks: IntegBlock[] = []
    blocks.push({ kind: 'section', title: '屏上现在这张', anchor: 'preview' })
    const shown = shownPreview()
    if (shown) {
      const at = state.lastRender ? `画于 ${clock(state.lastRender.at)}` : ''
      const o = state.orientation ?? 'portrait'
      blocks.push({
        kind: 'image',
        src: `data:image/png;base64,${shown.toString('base64')}`,
        alt: 'Kindle 看板预览',
        caption: [at, `${state.lastRender?.locked ? '锁屏页' : LAYOUT_LABEL[state.lastRender?.layout ?? 'classic']} · ${ORIENT_LABEL[o]}`, '这是最近一次画出来的图,不一定已经推上屏'].filter(Boolean).join(' · ')
      })
    } else if (!runningWhat) {
      blocks.push({ kind: 'note', text: '还没画过。点「只预览」先看一眼版面(不碰设备)。' })
    }
    if (runningWhat) blocks.push({ kind: 'note', text: runningWhat === 'preview' ? '正在画…' : '正在画、推送…' })
    if (busyDevice) blocks.push({ kind: 'note', text: busyDevice })
    if (lastError) blocks.push({ kind: 'note', tone: 'bad', text: lastError })

    blocks.push({ kind: 'section', title: '推送', anchor: 'push' })
    blocks.push({
      kind: 'field',
      name: 'auto',
      label: '有变化就自动刷新',
      type: 'checkbox',
      value: state.auto,
      refresh: true,
      hint: `上班时间(设置里第一段工作时间开始到最后一段结束)照常刷;下班后和休息日,电脑没锁屏才刷。每 ${EVERY_MIN} 分钟看一次,没有要刷屏的变化就不推(墨水屏整屏刷会闪),所以「更新于」可能停在几小时前。待办、日程、备注、天气现象和高低温、空气等级变了就刷;额度差 ${QUOTA_STEP} 个点以上、用光或重置,气温差 ${TEMP_STEP} 度以上才刷;湿度和风不单独刷。待办改了 ${CHANGE_DEBOUNCE_MS / 1000} 秒后就刷,不等这 ${EVERY_MIN} 分钟。时间轴版至少每 ${TIMELINE_BEAT_MS / 60_000} 分钟刷一次,让「现在」线往前走。`
    })
    blocks.push({
      kind: 'field',
      name: 'layout',
      label: '版式',
      type: 'select',
      value: layoutNow(),
      options: LAYOUT_IDS.map((id) => ({ value: id, label: LAYOUT_LABEL[id] })),
      refresh: true,
      disabled: busy,
      hint: `${LAYOUT_HINT[layoutNow()]} 换了立即重画并推上屏(连不上就只更新上面的预览);竖放、横放都跟着换。`
    })
    if (layoutNow() === 'classic') {
      blocks.push({
        kind: 'field',
        name: 'buddy',
        label: '看板上放一只小动物',
        type: 'checkbox',
        value: state.buddy,
        refresh: true,
        disabled: busy,
        hint: '企鹅、猫、天气团子、柴犬一天一个,跟着天气打伞、戴围巾。有空白就坐着说句话,排满了就趴在标题线上露个头,天气那行少写几项给它让位;待办和日程一行都不少。它不会多刷一次屏。只有经典版有。改了立即重画并推上屏。'
      })
    }
    blocks.push({ kind: 'field', name: 'privacy', label: '隐私模式:会议只显示「忙碌」', type: 'checkbox', value: state.privacy, refresh: true, hint: '会议标题换成「忙碌」,会议室不画;钟点照常。待办不受影响。' })
    blocks.push({
      kind: 'field',
      name: 'lockPrivacy',
      label: '锁屏隐私保护:电脑锁屏或断开后不显示待办和日程',
      type: 'checkbox',
      value: state.lockPrivacy,
      refresh: true,
      hint: '锁屏:换成只有时间、日期、天气和一只小动物的一页(企鹅、猫、天气团子、柴犬一天一个),解锁后换回来。没锁屏就拔线:Kindle 自己发现断线,几秒后换成离线页,插回来再换回来。两种页上的时间每 5 分钟走一次,日期和天气跟着换,不用电脑。待办、日程、额度、备注都不画;下班时间、关着自动刷新时也照样换。线插着但 Selena 没在运行时,锁屏换不了,屏上会停在原来那张。'
    })
    blocks.push({
      kind: 'field',
      name: 'note',
      label: '备注',
      type: 'text',
      value: state.note ?? '',
      placeholder: '画在屏幕底部的一行字;空 = 不画',
      submitOnEnter: 'note.save',
      hint: `回车保存并立即推上屏。对话里也能写(工具 kindle_note)。最多 ${NOTE_MAX} 字,一行放不下的截成「…」。`
    })
    const rows: Extract<IntegBlock, { kind: 'rows' }>['rows'] = []
    if (state.lastPush) {
      const ok = state.lastPush.kind === 'shown' || state.lastPush.kind === 'unchanged'
      rows.push({ k: '上次推送', v: `${clock(state.lastPush.at)} · ${state.lastPush.detail}`, ...(ok ? {} : { tone: 'bad' as const }) })
    }
    if (state.lastSkip) rows.push({ k: '上次没推', v: `${clock(state.lastSkip.at)} · ${state.lastSkip.why}` })
    if (state.lastRender?.ms) rows.push({ k: '渲染', v: `${state.lastRender.ms}ms · ${state.lastRender.family ?? ''}${state.lastRender.fontMB ? `(字体 ${state.lastRender.fontMB}MB)` : ''}` })
    if (rows.length) blocks.push({ kind: 'rows', rows })
    blocks.push({
      kind: 'buttons',
      buttons: [
        { id: 'refresh', label: '立即刷新', tone: 'primary', disabled: busy },
        { id: 'preview', label: '只预览', disabled: busy }
      ]
    })

    blocks.push({ kind: 'section', title: '设备', anchor: 'device' })
    blocks.push({ kind: 'rows', rows: deviceRows() })
    blocks.push({
      kind: 'field',
      name: 'autoDash',
      label: '上班时间发现 Kindle 在普通模式,就切回看板',
      type: 'checkbox',
      value: state.autoDash,
      refresh: true,
      hint: 'Kindle 重启后一定回到普通模式。在这里点了「普通模式」的那一天不自动切回。定时刷新时顺手校时(偏差超过 5 秒才校)。'
    })
    blocks.push({
      kind: 'field',
      name: 'orientation',
      label: '方向',
      type: 'select',
      value: state.orientation ?? 'portrait',
      options: (Object.keys(ORIENT_LABEL) as Orientation[]).map((o) => ({ value: o, label: ORIENT_LABEL[o] })),
      refresh: true,
      disabled: busy,
      hint: '三个方向的图每次都一起推上去,换向不用等 Mac。设了转屏键的话,在 Kindle 上按顺时针键 / 逆时针键,画面跟着转 90°(只有竖放和两个横放,已经转到头再按,屏底会提示按另一个键)。'
    })
    const bg = battNow()
    blocks.push({
      kind: 'field',
      name: 'battOn',
      label: '电池保护:一直插着线时不充满',
      type: 'checkbox',
      value: bg.on,
      refresh: true,
      disabled: busy,
      hint: `锂电池常年满电老得快。开了以后电量到上限就停充(Kindle 改吃电池,看板模式约 100mA),降到下限再充;Kindle 自己每分钟查一次,Selena 没开也照样管。关掉立刻恢复充电。电量低于 15% 一定会充。`
    })
    if (bg.on) {
      blocks.push({
        kind: 'field',
        name: 'battHi',
        label: '充到多少停',
        type: 'select',
        value: String(bg.hi),
        options: BATT_HI_OPTIONS.map((v) => ({ value: String(v), label: `${v}%` })),
        refresh: true,
        disabled: busy
      })
      blocks.push({
        kind: 'field',
        name: 'battLo',
        label: '降到多少再充',
        type: 'select',
        value: String(bg.lo),
        options: BATT_LO_OPTIONS.filter((v) => v <= bg.hi - BATT_MIN_GAP).map((v) => ({ value: String(v), label: `${v}%` })),
        refresh: true,
        disabled: busy,
        hint: `两个数离得越远,一天里停充、再充来回的次数越少。看板模式下停充后约 100mA 放电,满电附近实测掉 1% 约 8 分钟(中段没量过),按每格 8.5 分钟估,从 ${bg.hi}% 降到 ${bg.lo}% 约 ${drainText(bg.hi - bg.lo)}。`
      })
    }
    blocks.push({
      kind: 'buttons',
      buttons: [
        { id: 'mode.dash', label: '看板模式', disabled: busy },
        { id: 'mode.normal', label: '普通模式', disabled: busy },
        { id: 'check', label: '检查连接', disabled: busy },
        { id: 'learnKey.cw', label: '设顺时针键', disabled: busy },
        { id: 'learnKey.ccw', label: '设逆时针键', disabled: busy }
      ]
    })
    return {
      integrationId: ctx.plugin.id,
      id: 'settings',
      title: 'Kindle 看板',
      glyph: 'K',
      ...(state.unreachable ? { status: { text: '连不上', tone: 'bad' as const } } : {}),
      blocks,
      buttons: [],
      ...(busy ? { pollMs: 1500 } : {})
    }
  }

  /** 设置页上不画图的设备操作:后台跑,卡上显示「正在…」。 */
  function deviceOp(label: string, fn: () => Promise<void>): void {
    if (busyDevice || running) return
    busyDevice = label
    fn()
      .then(() => {
        lastError = null
      })
      .catch((e: unknown) => {
        lastError = errText(e)
      })
      .finally(() => {
        busyDevice = null
        save()
      })
  }

  function changeOrientation(o: Orientation): void {
    deviceOp(`正在换成${ORIENT_LABEL[o]}…`, async () => {
      const r = await orient(o)
      if (r.orientation) {
        state.orientation = r.orientation
        // orient.sh 回的是设备换完以后的方向:「方向」那一行(读的是上次握手的状态)跟着改,不然要等下一趟照看才对上
        if (state.device) state.device = { ...state.device, status: { ...state.device.status, orientation: r.orientation } }
      }
      if (!r.ok) throw new Error(r.detail)
      // 刚 deploy 完的设备上还没有整套图:推一次(手动那一路,内容一样也推)
      if (r.outcome === 'noimage') await refresh('manual')
    })
  }

  /** 设置页改了电池保护:记下,马上照看一趟把它设到设备上(tend 里 batt.sh ensure)。 */
  function changeBatt(values: IntegActionRequest['values']): void {
    const cur = battNow()
    const num = (v: unknown): number | null => (typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : null)
    const on = typeof values?.['battOn'] === 'boolean' ? values['battOn'] : cur.on
    const hi = num(values?.['battHi']) ?? cur.hi
    // 上限往下调、挤到下限了:下限跟着往下让
    const lo = Math.max(BATT_MIN_LO, Math.min(num(values?.['battLo']) ?? cur.lo, hi - BATT_MIN_GAP))
    const next: BattGuard = { on, lo, hi }
    if (!battGuardOk(next) || (next.on === cur.on && next.lo === cur.lo && next.hi === cur.hi)) return
    state.batt = next
    save()
    deviceOp(on ? `正在设电池保护(${hi}% 停、${lo}% 再充)…` : '正在关电池保护…', async () => {
      const r = await tendNow(false)
      if (!r.ok) throw new Error(`没设上:${r.detail}`)
    })
  }

  /** 换版式、开关角色:人点的,立刻推(两样都进去重键);连不上就退一步只画预览,让人先看到新版面。 */
  function redraw(what: string): void {
    refresh('tool')
      .catch(async (e: unknown) => {
        await refresh('preview')
        skip(`${what},没推上去(${errText(e)}),只更新了预览`)
      })
      .catch(() => undefined)
  }

  function setNote(text: string): string {
    const t = text.replace(/\s+/g, ' ').trim().slice(0, NOTE_MAX)
    if (t) state.note = t
    else delete state.note
    save()
    return t
  }

  async function runAction(req: IntegActionRequest): Promise<IntegActionResult> {
    switch (req.actionId) {
      case 'dialog.refresh': {
        const o = req.values?.['orientation']
        if (typeof o === 'string' && o in ORIENT_LABEL && o !== (state.orientation ?? 'portrait')) changeOrientation(o as Orientation)
        const l = req.values?.['layout']
        if (isLayoutId(l) && l !== layoutNow()) {
          if (l === 'classic') delete state.layout
          else state.layout = l
          save()
          redraw('换了版式')
        }
        const b = req.values?.['buddy']
        if (typeof b === 'boolean' && b !== state.buddy) {
          state.buddy = b
          save()
          redraw(b ? '放上了小动物' : '拿掉了小动物')
        }
        changeBatt(req.values)
        let changed = false
        for (const k of ['auto', 'autoDash', 'privacy', 'lockPrivacy'] as const) {
          const v = req.values?.[k]
          if (typeof v === 'boolean' && v !== state[k]) {
            state[k] = v
            changed = true
            // 隐私开关改了屏上的内容:按「待办变了」那一路推(受工作时段管)
            if (k === 'privacy') onTasksChanged()
            if (k === 'lockPrivacy') {
              warmLockPage()
              syncLock()
              // 顺手把设备上的断线保护开 / 关掉;没插着就等插上再说
              if (linkUp()) syncLink()
            }
          }
        }
        if (changed) {
          if (!state.auto) forgetUnreachable()
          save()
        }
        break
      }
      case 'note.save': {
        const v = req.values?.['note']
        if (typeof v === 'string' && v.replace(/\s+/g, ' ').trim().slice(0, NOTE_MAX) !== (state.note ?? '')) {
          setNote(v)
          refresh('tool').catch(() => undefined)
        }
        break
      }
      case 'refresh':
      case 'preview':
        // 不等:卡上先显示「正在…」,靠 pollMs 自己刷回结果
        refresh(req.actionId === 'refresh' ? 'manual' : 'preview').catch(() => undefined)
        break
      case 'mode.dash':
      case 'mode.normal': {
        const mode = req.actionId === 'mode.dash' ? 'dash' : 'normal'
        deviceOp(mode === 'dash' ? '正在切到看板模式…' : '正在切到普通模式…', async () => {
          const r = await switchMode(mode)
          if (!r.ok) throw new Error(r.detail)
          if (mode === 'normal') {
            state.normalHeldOn = ymd(now())
            normalStartedAt = now()
          } else {
            delete state.normalHeldOn
            normalStartedAt = null
          }
          await tendNow(false)
        })
        break
      }
      case 'learnKey.cw':
      case 'learnKey.ccw': {
        const dir: RotDir = req.actionId === 'learnKey.cw' ? 'cw' : 'ccw'
        deviceOp(`Kindle 屏底出现提示后,按一下要当${ROT_LABEL[dir]}的键(${LEARN_S} 秒内)…`, async () => {
          const r = await learn(dir)
          if (!r.ok) throw new Error(r.detail)
          ctx.log.info(r.detail)
          await tendNow(false)
        })
        break
      }
      case 'check':
        deviceOp('正在检查连接…', async () => {
          const n = await checkNet()
          if (await reachable()) {
            markReachable()
            const r = await tendNow(false)
            if (!r.ok) throw new Error(r.detail)
          } else {
            throw new Error(`连不上 ${DEFAULT_HOST}:22${n.kind !== 'ok' ? `(${n.detail})` : ''}`)
          }
        })
        break
      case 'retry':
        // 「需要你关注」那条上的按钮:等结果,用 toast 回话
        try {
          return { kind: 'close', toast: `Kindle:${await refresh('manual')}` }
        } catch (e) {
          return { kind: 'error', message: errText(e) }
        }
    }
    return { kind: 'dialog', dialog: settingsCard() }
  }

  // ── 对话工具(F6:加 / 勾待办用 Selena 自己的 add_task / complete_task,改完这里会自动重推)───────

  function statusText(): string {
    const lines: string[] = []
    for (const r of deviceRows()) lines.push(`${r.k}:${r.v}`)
    if (state.lastPush) lines.push(`上次推送:${clock(state.lastPush.at)} ${state.lastPush.detail}`)
    if (state.lastSkip) lines.push(`上次没推:${clock(state.lastSkip.at)} ${state.lastSkip.why}`)
    lines.push(`自动刷新:${state.auto ? '开' : '关'};版式:${LAYOUT_LABEL[layoutNow()]}${layoutNow() === 'classic' ? `(小动物:${state.buddy ? '开' : '关'})` : ''};隐私模式:${state.privacy ? '开' : '关'};锁屏隐私保护:${state.lockPrivacy ? (hiding() ? '开(电脑锁着)' : '开') : '关'};备注:${state.note ?? '(无)'}`)
    return lines.join('\n')
  }

  ctx.tools?.register([
    {
      name: 'kindle_note',
      description: `设置 Kindle 墨水屏看板底部那行备注(给自己看的提醒,比如「下午三点前交周报」),并立即推上屏。text 传空字符串 = 清掉备注。最多 ${NOTE_MAX} 字。加 / 勾待办不用这个工具 —— 用 Selena 的待办工具,看板会自动跟着更新。`,
      class: 'local',
      inputSchema: { type: 'object', properties: { text: { type: 'string', description: '备注内容;空字符串 = 清除' } }, required: ['text'] },
      run: async (input): Promise<PluginToolResult> => {
        const t = setNote(typeof input['text'] === 'string' ? input['text'] : '')
        const head = t ? `备注已改成「${t}」` : '备注已清除'
        try {
          return { content: [{ type: 'text', text: `${head};推送:${await refresh('tool')}` }] }
        } catch (e) {
          return { content: [{ type: 'text', text: `${head}(已保存,下次刷新时上屏);这次没推上去:${errText(e)}` }] }
        }
      }
    },
    {
      name: 'kindle_status',
      description: 'Kindle 墨水屏看板的现状:连没连上、电量、模式、时钟偏差、上次推送,附最近一次画出来的看板图。',
      class: 'read',
      inputSchema: { type: 'object', properties: {} },
      run: async (): Promise<PluginToolResult> => {
        const content: PluginToolResult['content'] = [{ type: 'text', text: statusText() }]
        const img = shownPreview()
        if (img) content.push({ type: 'image', data: img })
        return { content }
      }
    }
  ])

  ctx.integration?.register({
    name: 'Kindle 看板',
    glyph: 'K',
    alias: 'kindle 墨水屏 看板 电子纸 dashboard',
    settingsPage: {
      name: 'Kindle 看板',
      index: [
        { label: 'Kindle 看板预览', anchor: 'preview' },
        { label: 'Kindle 自动刷新 / 版式 / 隐私模式 / 锁屏隐私保护 / 备注', anchor: 'push' },
        { label: 'Kindle 设备状态 / 看板模式 / 横屏方向 / 转屏键', anchor: 'device' }
      ]
    },
    settings: async () => settingsCard(),
    runAction
  })
  ctx.integration?.setState({ connected: true })

  ctx.jobs?.register([
    {
      id: 'refresh',
      name: '刷新 Kindle 看板',
      description: `每 ${EVERY_MIN} 分钟(下班后和休息日只在电脑没锁屏时):看一眼待办、日程、天气和额度,有要刷屏的变化才重画推到 Kindle;顺手读电量、校时,上班时间发现在普通模式就切回看板。`,
      everyMin: EVERY_MIN,
      run: async () => {
        await refresh('job')
      }
    }
  ])

  const offTasks = ctx.events?.on('tasks.changed', onTasksChanged)
  const offLock = ctx.events?.on('screen.lock', onScreenLock)
  const linkTimer = setInterval(checkLink, LINK_POLL_MS)
  linkTimer.unref()
  ctx.onDispose(() => {
    disposed = true
    clearInterval(linkTimer)
    offTasks?.()
    offLock?.()
    if (changeTimer) clearTimeout(changeTimer)
  })

  // 启动自检(F13):Mac 上 Kindle 那块网卡地址不对就设一次。不等它,也不让它的失败挡住启动。
  const started = checkNet().then(() => save())

  // 重启后把已挂的提醒状态接回来(attention 是整份替换,重启后核心那边是空的);
  // 隔夜那种早就断了档的,不算「一直连不上」
  if (state.unreachable && now() - state.unreachable.last > UNREACHABLE_GAP_MS) delete state.unreachable
  syncAlert()
  checkLink()

  return {
    refresh,
    checkLink,
    runAction,
    settings: settingsCard,
    state: () => state,
    idle: async () => {
      await started
      while (running || busyDevice || changeTimer || lockSync || linkSync || warming || packing) {
        if (running) await running.catch(() => undefined)
        else if (lockSync) await lockSync
        else if (linkSync) await linkSync
        else if (warming) await warming
        else if (packing) await packing
        else await new Promise((r) => setTimeout(r, 5))
      }
    },
    tasksChanged: onTasksChanged,
    tools: () => ctx.tools
  }
}

export function activate(ctx: PluginContext): void {
  createKindlePlugin(ctx)
}

export function deactivate(): void {}
