import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AttentionItem, IntegActionRequest, IntegDialog, OrgTask, PluginContext, PluginIntegrationDef, PluginJob, PluginTool, PluginUsageSnapshot, PluginWeather, PluginWorkDay } from '../../../../src/plugin-api'
import type { BattGuard, DeviceStatus, LearnResult, NetResult, OrientResult, PackResult, PushResult, RotDir, TendResult } from './device'
import { createKindlePlugin, drainText, PACK_DAYS, PACK_EVERY_MS, PACK_RETRY_MS, TIMELINE_BEAT_MS, UNREACHABLE_ALERT_MS } from './index'
import type { LayoutId } from './layout-ids'
import type { DashModel } from './model'
import type { Orientation } from './png'
import type { PackFiles, PackInput, RenderSet } from './render-wire'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const PNG = Buffer.from('fake-png')
const LAND = Buffer.from('fake-landscape')
const SET: RenderSet = { device: { portrait: PNG, landscape_left: Buffer.from('fake-left'), landscape_right: Buffer.from('fake-right'), landscape_left_edge: Buffer.from('fake-left-edge'), landscape_right_edge: Buffer.from('fake-right-edge') }, landscape: LAND }

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error('没登记上')
  return v
}
const at = (h: number, m = 0): number => new Date(2026, 11, 21, h, m).getTime()

const STATUS: DeviceStatus = {
  time: '2026-12-21 10:00:00',
  epoch: 0,
  battery: 87,
  charging: true,
  mode: 'dash',
  usbnet: true,
  lastShow: null,
  orientation: 'portrait',
  keys: true,
  orientKeys: [],
  cwKeys: [191],
  ccwKeys: [104],
  battGuard: { on: false, lo: 40, hi: 80 },
  chargeEnabled: true,
  battHold: null,
  battCron: true,
  linkGuard: null,
  away: false,
  scene: null
}

type WeatherResult = ({ ok: true } & PluginWeather) | { ok: false; reason: 'off' | 'unavailable' }

function harness(o: { day?: Partial<PluginWorkDay>; reachable?: boolean; push?: PushResult['kind']; tasks?: OrgTask[]; storage?: string; net?: NetResult; now?: number; status?: Partial<DeviceStatus>; link?: boolean; weather?: () => Promise<WeatherResult>; usage?: () => PluginUsageSnapshot | null } = {}) {
  const dir = o.storage ?? mkdtempSync(join(tmpdir(), 'kindle-plugin-'))
  if (!o.storage) dirs.push(dir)
  let clock = o.now ?? at(10)
  let integ: PluginIntegrationDef | null = null
  let jobs: PluginJob[] = []
  let tools: PluginTool[] = []
  const attention: AttentionItem[][] = []
  const listeners: Array<{ name: string; fn: (p?: unknown) => void }> = []
  const emit = (name: string, p?: unknown): void => listeners.filter((l) => l.name === name).forEach((l) => l.fn(p))
  const tasks = o.tasks ?? [{ id: 'a', title: '写周报', state: 'TODO', createdAt: new Date(2026, 11, 1).toISOString(), scheduled: new Date(2026, 11, 21).toISOString() } as OrgTask]
  const ctx = {
    plugin: { id: 'kindle', version: '0.1.0', dir: '/plugin', capabilities: [] },
    storagePath: dir,
    log: { info() {}, warn() {}, error() {} },
    onDispose() {},
    tasks: { snapshot: () => ({ tasks, workflow: { active: ['TODO'], done: ['DONE'] } }) },
    weather: { today: o.weather ?? (async () => ({ ok: false as const, reason: 'off' as const })) },
    usage: { get: async () => o.usage?.() ?? null },
    workcal: { day: async () => ({ date: '2026-12-21', workday: true, kind: 'work', source: 'official', spans: [{ start: 9 * 60, end: 20 * 60 }], ...o.day }) },
    integration: { register: (d: PluginIntegrationDef) => (integ = d), setState() {}, prompt() {}, changed() {} },
    jobs: { register: (j: PluginJob[]) => (jobs = j) },
    attention: { set: (items: AttentionItem[]) => attention.push(items), onRun: () => () => {} },
    events: { on: (name: string, fn: (p?: unknown) => void) => {
        const l = { name, fn }
        listeners.push(l)
        return () => listeners.splice(listeners.indexOf(l), 1)
      } },
    tools: { register: (t: PluginTool[]) => (tools = t), describe() {}, supersede() {} }
  } as unknown as PluginContext
  const render = vi.fn(async (_m: DashModel, _layout: LayoutId) => ({ set: SET, summary: { ms: 300, family: 'X' } }))
  const push = vi.fn(async (_set: RenderSet['device'], _force: boolean, _locked: boolean): Promise<PushResult> => ({ kind: o.push ?? 'shown', detail: o.push ?? 'shown' }))
  const reachable = vi.fn(async () => o.reachable ?? true)
  // 设备那一侧:读数可以改(dev);给了电池保护就像 batt.sh ensure 那样记下(旧脚本 battGuard = null 的不认)
  const dev: { status: DeviceStatus } = { status: { ...STATUS, ...o.status } }
  const tend = vi.fn(async (_wantDash: boolean, batt?: BattGuard, linkGuard?: boolean): Promise<TendResult> => {
    if (batt && dev.status.battGuard && dev.status.chargeEnabled !== null) dev.status = { ...dev.status, battGuard: { ...batt } }
    if (linkGuard !== undefined && dev.status.linkGuard !== null) dev.status = { ...dev.status, linkGuard }
    return { ok: true, status: dev.status, skewS: 1, detail: 'ok' }
  })
  const setMode = vi.fn(async (mode: 'dash' | 'normal'): Promise<{ ok: boolean; detail: string }> => ({ ok: true, detail: mode }))
  const ensureNet = vi.fn(async (): Promise<NetResult> => o.net ?? { kind: 'ok', detail: '网卡已是 192.168.2.1' })
  const setOrientation = vi.fn(async (or: Orientation): Promise<OrientResult> => ({ ok: true, orientation: or, outcome: 'shown', detail: '已换向' }))
  const learnKey = vi.fn(async (_dir: RotDir): Promise<LearnResult> => ({ ok: true, key: 191, detail: '顺时针键设成了键码 191' }))
  const makePack = vi.fn(async (_i: PackInput): Promise<PackFiles> => ({ head: PNG, 'pack.bin': PNG, 'pack.idx': PNG, 'pack.md5': PNG }))
  // 装上以后设备报的就是这一份的版本
  let packs = 0
  const pushPack = vi.fn(async (_p: PackFiles): Promise<PackResult> => {
    const version = String(++packs).padStart(32, '0')
    dev.status = { ...dev.status, scene: version }
    return { ok: true, version, detail: '已装上' }
  })
  const lockScene = vi.fn(async (): Promise<PushResult> => {
    dev.status = { ...dev.status, away: false }
    return { kind: 'shown', detail: '已显示' }
  })
  const cable = { up: o.link ?? false }
  const p = createKindlePlugin(ctx, { now: () => clock, render, push, reachable, tend, setMode, ensureNet, setOrientation, learnKey, changeDebounceMs: 0, lockRetryMs: [1, 1], linkUp: () => cable.up, makePack, pushPack, lockScene })
  return {
    p,
    dir,
    /** 多一条今天的待办(不发 tasks.changed):让下一趟定时有东西可推。 */
    addTask: (title: string) => tasks.push({ ...tasks[0], id: title, title }),
    render,
    push,
    reachable,
    tend,
    dev,
    cable,
    makePack,
    pushPack,
    lockScene,
    /** 拔 / 插线,再让插件看一眼网卡。 */
    plug: (up: boolean) => {
      cable.up = up
      p.checkLink()
    },
    setMode,
    ensureNet,
    setOrientation,
    learnKey,
    attention,
    tasksChanged: () => emit('tasks.changed'),
    screenLock: (locked: boolean) => emit('screen.lock', { locked }),
    tool: (name: string) => must(tools.find((t) => t.name === name)),
    setNow: (ms: number) => (clock = ms),
    job: () => jobs[0],
    act: (req: Omit<IntegActionRequest, 'integrationId' | 'dialogId'>) => must(must(integ).runAction)({ integrationId: 'kindle', dialogId: 'settings', ...req }),
    card: async (): Promise<IntegDialog> => must(must(integ).settings)()
  }
}

describe('定时任务', () => {
  it('登记一条每 5 分钟的 refresh', () => {
    const h = harness()
    expect(h.job()).toMatchObject({ id: 'refresh', everyMin: 5 })
  })

  it('上班时间:画 + 推;没有变化就一直不推,过几个小时也不推', async () => {
    const h = harness()
    await h.job().run()
    expect(h.render).toHaveBeenCalledTimes(1)
    expect(h.push).toHaveBeenCalledWith(SET.device, false, false)
    h.setNow(at(10, 5))
    await h.job().run()
    expect(h.render).toHaveBeenCalledTimes(1)
    expect(h.p.state().lastSkip?.why).toBe('没有要刷屏的变化')
    h.setNow(at(15))
    await h.job().run()
    expect(h.push).toHaveBeenCalledTimes(1)
    // 不推图,设备照样照看
    expect(h.tend).toHaveBeenCalledTimes(3)
  })

  it('时间轴版:没变化也每 30 分钟推一次,「现在」那条线要往前走', async () => {
    const h = harness()
    await h.act({ actionId: 'dialog.refresh', values: { layout: 'timeline' } })
    await h.p.idle()
    expect(h.push).toHaveBeenCalledTimes(1)
    h.setNow(at(10) + TIMELINE_BEAT_MS - 60_000)
    await h.job().run()
    expect(h.push).toHaveBeenCalledTimes(1)
    h.setNow(at(10) + TIMELINE_BEAT_MS)
    await h.job().run()
    expect(h.push).toHaveBeenCalledTimes(2)
  })

  it('额度一点点涨:和屏上那个数差满 5 个点才推,推完从新的数重新算', async () => {
    let pct = 36.4
    const h = harness({ usage: () => ({ available: true, windows: [{ key: 'five_hour', label: '', utilization: pct, resetsAt: new Date(at(14)).toISOString() }], fetchedAt: at(10), receivedAt: at(10), stale: false }) })
    const pushes: number[] = []
    for (let i = 0; i <= 14; i++) {
      pct = 36.4 + i
      h.setNow(at(10, i * 5))
      const n = h.push.mock.calls.length
      await h.job().run()
      if (h.push.mock.calls.length > n) pushes.push(i)
    }
    expect(pushes).toEqual([0, 5, 10])
  })

  it('升级上来的 state 没记屏上的额度和气温:推一次补上,之后照常不推', async () => {
    const h = harness()
    await h.job().run()
    const { lastSoft: _soft, ...old } = h.p.state()
    writeFileSync(join(h.dir, 'state.json'), JSON.stringify(old))
    const h2 = harness({ storage: h.dir })
    await h2.job().run()
    await h2.job().run()
    expect(h2.push).toHaveBeenCalledTimes(1)
  })

  it('内容变了,下一趟就推', async () => {
    const tasks = [{ id: 'a', title: '写周报', state: 'TODO', createdAt: '2026-12-01T00:00:00Z', scheduled: new Date(2026, 11, 21).toISOString() } as OrgTask]
    const h = harness({ tasks })
    await h.job().run()
    tasks.push({ ...tasks[0], id: 'b', title: '新来的' })
    h.setNow(at(10, 5))
    await h.job().run()
    expect(h.push).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['周末', { workday: false, kind: 'weekend' as const }, at(10), '今天不上班'],
    ['下班后', {}, at(20, 30), '不在工作时段(09:00–20:00)'],
    ['上班前', {}, at(8, 59), '不在工作时段']
  ])('%s:电脑锁着不刷,也不起渲染子进程;没锁就照常刷', async (_n, day, now, why) => {
    const h = harness({ day })
    h.setNow(now)
    h.screenLock(true)
    await h.p.idle()
    await h.job().run()
    expect(h.reachable).not.toHaveBeenCalled()
    expect(h.render).not.toHaveBeenCalled()
    expect(h.p.state().lastSkip?.why).toContain(why)
    expect(h.p.state().lastSkip?.why).toContain('电脑锁着')
    h.screenLock(false)
    await h.p.idle()
    await h.job().run()
    expect(h.push).toHaveBeenCalledTimes(1)
    await h.job().run()
    expect(h.push).toHaveBeenCalledTimes(1)
    expect(h.p.state().lastSkip?.why).toBe('没有要刷屏的变化')
  })

  it('上班时间锁着、没开锁屏隐私:照常刷', async () => {
    const h = harness()
    h.screenLock(true)
    await h.p.idle()
    await h.job().run()
    expect(h.push).toHaveBeenCalledTimes(1)
  })

  it('下班后没锁屏:照看设备,但不自动切回看板(可能在看书)', async () => {
    const h = harness()
    await h.job().run()
    expect(h.tend.mock.calls.at(-1)?.[0]).toBe(true)
    h.setNow(at(21))
    await h.job().run()
    expect(h.tend).toHaveBeenCalledTimes(2)
    expect(h.tend.mock.calls.at(-1)?.[0]).toBe(false)
  })

  it.each([['上班时间关着自动切回', at(10)], ['下班后', at(21)]])('%s,Kindle 在普通模式:定时、待办变了都不推,免得盖在书上;切回看板就推', async (_n, now) => {
    const h = harness({ now, status: { mode: 'normal' } })
    await h.act({ actionId: 'dialog.refresh', values: { autoDash: false } })
    await h.job().run()
    h.addTask('新来的')
    h.tasksChanged()
    await h.p.idle()
    expect(h.push).not.toHaveBeenCalled()
    expect(h.p.state().lastSkip?.why).toContain('普通模式')
    // 绕过 Selena 切回来的:待办一变就认得出,不用等下一趟定时
    h.dev.status = { ...h.dev.status, mode: 'dash' }
    h.tasksChanged()
    await h.p.idle()
    expect(h.push).toHaveBeenCalledTimes(1)
  })

  it('刚切到普通模式、设备还读成看板的那两分钟:待办变了也不推', async () => {
    const h = harness()
    await h.job().run()
    await h.act({ actionId: 'mode.normal' })
    await h.p.idle()
    h.addTask('新来的')
    h.tasksChanged()
    await h.p.idle()
    expect(h.push).toHaveBeenCalledTimes(1)
  })

  it('Kindle 连不上:不起渲染子进程', async () => {
    const h = harness({ reachable: false })
    await h.job().run()
    expect(h.reachable).toHaveBeenCalled()
    expect(h.render).not.toHaveBeenCalled()
    expect(h.p.state().lastSkip?.why).toContain('连不上')
  })

  it('关了自动刷新:什么都不做', async () => {
    const h = harness()
    await h.act({ actionId: 'dialog.refresh', values: { auto: false } })
    await h.job().run()
    expect(h.reachable).not.toHaveBeenCalled()
    expect(h.render).not.toHaveBeenCalled()
  })

  it('推送失败(设备报错)让任务失败,且不记成「已推」—— 下一轮还会推', async () => {
    const h = harness({ push: 'error' })
    await expect(h.job().run()).rejects.toThrow()
    expect(h.p.state().lastKey).toBeUndefined()
    expect(h.p.state().lastPush?.kind).toBe('error')
  })

  it('设备正忙不算失败', async () => {
    const h = harness({ push: 'busy' })
    await expect(h.job().run()).resolves.toBeUndefined()
  })
})

describe('设置页', () => {
  it('只预览:画了、存了 last.png,不碰设备', async () => {
    const h = harness()
    await h.act({ actionId: 'preview' })
    await h.p.idle()
    expect(h.push).not.toHaveBeenCalled()
    expect(readFileSync(join(h.dir, 'last.png'))).toEqual(PNG)
    expect(readFileSync(join(h.dir, 'last-landscape.png'))).toEqual(LAND)
    const card = await h.card()
    expect(card.blocks.find((b) => b.kind === 'image')).toMatchObject({ src: `data:image/png;base64,${PNG.toString('base64')}` })
  })

  it('立即刷新:强制重刷(-f);跑着的时候卡带 pollMs、按钮置灰,跑完撤掉', async () => {
    const h = harness()
    let release!: () => void
    h.push.mockImplementationOnce(() => new Promise((r) => (release = () => r({ kind: 'shown', detail: '已显示' }))))
    const r = await h.act({ actionId: 'refresh' })
    expect(r.kind === 'dialog' && r.dialog.pollMs).toBeTruthy()
    await vi.waitFor(() => expect(h.push).toHaveBeenCalledWith(SET.device, true, false))
    const mid = await h.card()
    const btns = mid.blocks.find((b) => b.kind === 'buttons')
    expect(btns?.kind === 'buttons' && btns.buttons.every((b) => b.disabled)).toBe(true)
    release()
    await h.p.idle()
    const after = await h.card()
    expect(after.pollMs).toBeUndefined()
    expect(JSON.stringify(after.blocks)).toContain('已显示')
  })

  it('勾选框的状态落盘,重启插件还在', async () => {
    const h = harness()
    await h.act({ actionId: 'dialog.refresh', values: { auto: false } })
    const h2 = harness({ storage: h.dir })
    expect(h2.p.state().auto).toBe(false)
  })

  it('渲染失败:错误显示在卡上', async () => {
    const h = harness()
    h.render.mockRejectedValueOnce(new Error('这台机器上没找到能用的中文字体'))
    await h.act({ actionId: 'refresh' })
    await h.p.idle().catch(() => undefined)
    await vi.waitFor(async () => expect(JSON.stringify((await h.card()).blocks)).toContain('没找到能用的中文字体'))
  })
})

describe('照看设备(P3)', () => {
  it('定时那趟:先照看(要求切回看板)再推;读到的电量 / 模式 / 时钟偏差进设置卡', async () => {
    const h = harness()
    await h.job().run()
    expect(h.tend).toHaveBeenCalledWith(true)
    const text = JSON.stringify((await h.card()).blocks)
    expect(text).toContain('87% · 充电中')
    expect(text).toContain('比本机快 1 秒')
  })

  it('关了「自动切回看板」:照看时不切', async () => {
    const h = harness()
    await h.act({ actionId: 'dialog.refresh', values: { autoDash: false } })
    await h.job().run()
    expect(h.tend).toHaveBeenCalledWith(false)
  })

  it('在设置页手动切到普通模式:当天不自动切回,第二天照常', async () => {
    const h = harness()
    await h.act({ actionId: 'mode.normal' })
    await h.p.idle()
    expect(h.setMode).toHaveBeenCalledWith('normal')
    await h.job().run()
    expect(h.tend).toHaveBeenLastCalledWith(false)
    h.setNow(new Date(2026, 11, 22, 10).getTime())
    await h.job().run()
    expect(h.tend).toHaveBeenLastCalledWith(true)
  })

  it('点「看板模式」撤掉当天的保留', async () => {
    const h = harness()
    await h.act({ actionId: 'mode.normal' })
    await h.p.idle()
    await h.act({ actionId: 'mode.dash' })
    await h.p.idle()
    expect(h.p.state().normalHeldOn).toBeUndefined()
    await h.job().run()
    expect(h.tend).toHaveBeenLastCalledWith(true)
  })

  it('刚切到普通模式时设备仍读成看板(framework 还没起来):卡上写「正在启动」,两分钟后照读数写', async () => {
    // Mac 真机:mode.sh normal 返回后立刻读 status,mode 仍是 dash(按 cvm 进程判的)
    const h = harness()
    await h.act({ actionId: 'mode.normal' })
    await h.p.idle()
    const text = JSON.stringify((await h.card()).blocks)
    expect(text).toContain('原生界面正在启动')
    expect(text).not.toContain('"看板"')
    h.setNow(at(10, 5))
    await h.job().run()
    const later = JSON.stringify((await h.card()).blocks)
    expect(later).not.toContain('原生界面正在启动')
    expect(later).toContain('"看板"')
  })

  it('切模式失败:不记保留,错误上卡', async () => {
    const h = harness()
    h.setMode.mockResolvedValueOnce({ ok: false, detail: '连不上 Kindle' })
    await h.act({ actionId: 'mode.normal' })
    await h.p.idle()
    expect(h.p.state().normalHeldOn).toBeUndefined()
    expect(JSON.stringify((await h.card()).blocks)).toContain('连不上 Kindle')
  })

  it('照看失败不挡推送(推送自己会报错),失败原因上卡', async () => {
    const h = harness()
    h.tend.mockResolvedValueOnce({ ok: false, detail: 'status.sh: not found' })
    await h.job().run()
    expect(h.push).toHaveBeenCalled()
    expect(JSON.stringify((await h.card()).blocks)).toContain('status.sh: not found')
  })

  it('待办变了那一路不照看(不多握一次手)', async () => {
    const h = harness()
    h.tasksChanged()
    await h.p.idle()
    expect(h.render).toHaveBeenCalledTimes(1)
    expect(h.tend).not.toHaveBeenCalled()
  })
})

describe('连不上的提醒(P3)', () => {
  it('上班时间连续 30 分钟连不上才挂一条;连上了撤掉', async () => {
    const h = harness({ reachable: false })
    await h.job().run()
    expect(h.attention).toEqual([])
    for (let t = at(10) + 5 * 60_000; t < at(10) + UNREACHABLE_ALERT_MS; t += 5 * 60_000) {
      h.setNow(t)
      await h.job().run()
    }
    expect(h.attention).toEqual([])
    h.setNow(at(10) + UNREACHABLE_ALERT_MS)
    await h.job().run()
    expect(h.attention.at(-1)).toMatchObject([{ id: 'unreachable', kind: 'rule', title: 'Kindle 看板连不上了', integ: { actionId: 'retry' } }])
    h.reachable.mockResolvedValue(true)
    h.setNow(at(10, 35))
    await h.job().run()
    expect(h.attention.at(-1)).toEqual([])
  })

  it('中间断了档(Selena 关着 / 机器睡了):重新计时,不拿两段拼成 30 分钟', async () => {
    const h = harness({ reachable: false })
    await h.job().run()
    h.setNow(at(10, 40))
    await h.job().run()
    expect(h.attention).toEqual([])
    expect(h.p.state().unreachable?.since).toBe(at(10, 40))
  })

  it('下班了:不算连不上,已挂的撤掉', async () => {
    const h = harness({ reachable: false })
    for (let t = at(19); t <= at(19, 35); t += 5 * 60_000) {
      h.setNow(t)
      await h.job().run()
    }
    expect(h.attention.at(-1)).toHaveLength(1)
    h.setNow(at(20, 5))
    await h.job().run()
    expect(h.attention.at(-1)).toEqual([])
    expect(h.p.state().unreachable).toBeUndefined()
    // 没锁屏,还在每 5 分钟试;电脑带回家了也不提醒
    h.reachable.mockClear()
    for (let t = at(20, 10); t <= at(21); t += 5 * 60_000) {
      h.setNow(t)
      await h.job().run()
    }
    expect(h.reachable).toHaveBeenCalled()
    expect(h.attention.at(-1)).toEqual([])
    expect(h.p.state().unreachable).toBeUndefined()
  })

  it('重启后接着挂(核心那边的关注是整份替换,重启后是空的)', async () => {
    const h = harness({ reachable: false })
    for (let t = at(10); t <= at(10, 30); t += 5 * 60_000) {
      h.setNow(t)
      await h.job().run()
    }
    const h2 = harness({ storage: h.dir, now: at(10, 32) })
    expect(h2.attention.at(-1)).toHaveLength(1)
    const h3 = harness({ storage: h.dir, now: at(15) })
    expect(h3.attention).toEqual([])
  })

  it('关注条目上的「再试一次」:等结果,用 toast 回话', async () => {
    const h = harness()
    const r = await h.act({ actionId: 'retry' })
    expect(r).toEqual({ kind: 'close', toast: 'Kindle:shown' })
  })
})

describe('Mac 网卡自检(F13)', () => {
  it('启动就查一次', async () => {
    const h = harness()
    await h.p.idle()
    expect(h.ensureNet).toHaveBeenCalledTimes(1)
    expect(JSON.stringify((await h.card()).blocks)).toContain('网卡已是 192.168.2.1')
  })

  it('连不上时再查;刚改好网卡就再探一次', async () => {
    const h = harness({ reachable: false, net: { kind: 'set', detail: '已设' } })
    await h.p.idle()
    h.setNow(at(10, 20))
    h.reachable.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    await h.job().run()
    expect(h.ensureNet).toHaveBeenCalledTimes(2)
    expect(h.push).toHaveBeenCalled()
  })

  it('连不上时查网卡限频:10 分钟内不重复查', async () => {
    const h = harness({ reachable: false })
    await h.p.idle()
    h.setNow(at(10, 5))
    await h.job().run()
    expect(h.ensureNet).toHaveBeenCalledTimes(1)
    h.setNow(at(10, 15))
    await h.job().run()
    expect(h.ensureNet).toHaveBeenCalledTimes(2)
  })
})

describe('待办变了就推(F6)', () => {
  it('变了 → 推(不强制);没变化就不推', async () => {
    const h = harness()
    await h.job().run()
    h.tasksChanged()
    await h.p.idle()
    expect(h.push).toHaveBeenCalledTimes(1)
    expect(h.p.state().lastSkip?.why).toBe('没有要刷屏的变化')
  })

  it('下班后没锁屏:照样推', async () => {
    const h = harness()
    h.setNow(at(21))
    h.tasksChanged()
    await h.p.idle()
    expect(h.push).toHaveBeenCalledTimes(1)
  })

  it('下班后锁着 / 关了自动刷新:不推', async () => {
    const h = harness()
    h.setNow(at(21))
    h.screenLock(true)
    h.tasksChanged()
    await h.p.idle()
    expect(h.render).not.toHaveBeenCalled()
    h.screenLock(false)
    h.setNow(at(10))
    await h.act({ actionId: 'dialog.refresh', values: { auto: false } })
    h.tasksChanged()
    await h.p.idle()
    expect(h.render).not.toHaveBeenCalled()
  })

  it('正在推的时候又变了:前一趟推完再推一次(前一趟取数时还没有这次的改动)', async () => {
    const tasks = [{ id: 'a', title: '写周报', state: 'TODO', createdAt: '2026-12-01T00:00:00Z', scheduled: new Date(2026, 11, 21).toISOString() } as OrgTask]
    const h = harness({ tasks })
    let release!: () => void
    h.push.mockImplementationOnce(() => new Promise((r) => (release = () => r({ kind: 'shown', detail: 'shown' }))))
    const first = h.job().run()
    await vi.waitFor(() => expect(h.push).toHaveBeenCalledTimes(1))
    tasks.push({ ...tasks[0], id: 'b', title: '新来的' })
    h.tasksChanged()
    await new Promise((r) => setTimeout(r, 5))
    release()
    await first
    await h.p.idle()
    expect(h.push).toHaveBeenCalledTimes(2)
  })
})

describe('隐私模式 / 备注(F8 / F6)', () => {
  const meeting = { id: 'm', title: '和老板一对一', state: 'TODO', createdAt: '2026-12-01T00:00:00Z', scheduled: new Date(2026, 11, 21, 15).toISOString(), scheduledEnd: new Date(2026, 11, 21, 16).toISOString(), room: 'F3-会议室', mirror: { event: true } } as unknown as OrgTask

  it('开隐私模式:会议标题画成「忙碌」,并重推', async () => {
    const h = harness({ tasks: [meeting] })
    await h.job().run()
    expect(h.render.mock.calls[0][0].events[0].title).toBe('和老板一对一')
    await h.act({ actionId: 'dialog.refresh', values: { privacy: true } })
    await h.p.idle()
    expect(h.render).toHaveBeenCalledTimes(2)
    expect(h.render.mock.calls[1][0].events[0]).toMatchObject({ title: '忙碌', start: '15:00' })
    expect(h.render.mock.calls[1][0].events[0].location).toBeUndefined()
  })

  it('kindle_note:存下、立即推(下班后也推 —— 人明确要的),回推送结果', async () => {
    const h = harness()
    h.setNow(at(21))
    const r = await h.tool('kindle_note').run({ text: '  三点前\n交周报 ' }, { butler: false, signal: new AbortController().signal })
    expect(h.p.state().note).toBe('三点前 交周报')
    expect(h.render.mock.calls[0][0].note).toBe('三点前 交周报')
    expect(r.content[0]).toEqual({ type: 'text', text: '备注已改成「三点前 交周报」;推送:shown' })
  })

  it('kindle_note 写一样的字:屏上已经是这张,不再推(不闪屏)', async () => {
    const h = harness()
    const sig = { butler: false, signal: new AbortController().signal }
    await h.tool('kindle_note').run({ text: '周报' }, sig)
    const r = await h.tool('kindle_note').run({ text: '周报' }, sig)
    expect(h.push).toHaveBeenCalledTimes(1)
    expect(r.content[0]).toEqual({ type: 'text', text: '备注已改成「周报」;推送:没有要刷屏的变化,没推' })
  })

  it('kindle_note 推不上去:备注照存,说清楚没推上', async () => {
    const h = harness({ reachable: false })
    const r = await h.tool('kindle_note').run({ text: '' }, { butler: false, signal: new AbortController().signal })
    expect(r.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('备注已清除(已保存,下次刷新时上屏);这次没推上去:连不上 Kindle') })
  })

  it('设置页备注回车保存:推上屏;没改就不推', async () => {
    const h = harness()
    await h.act({ actionId: 'note.save', values: { note: '午饭后开会' } })
    await h.p.idle()
    expect(h.push).toHaveBeenCalledTimes(1)
    await h.act({ actionId: 'note.save', values: { note: '午饭后开会' } })
    await h.p.idle()
    expect(h.push).toHaveBeenCalledTimes(1)
  })

  it('kindle_status:状态文字 + 最近那张图', async () => {
    const h = harness()
    await h.job().run()
    const r = await h.tool('kindle_status').run({}, { butler: false, signal: new AbortController().signal })
    expect(r.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('电量:87%') })
    expect(r.content[1]).toEqual({ type: 'image', data: PNG })
  })
})

describe('横屏(P4)', () => {
  const landStatus: DeviceStatus = { ...STATUS, orientation: 'landscape_left' }
  const imageSrc = async (h: ReturnType<typeof harness>): Promise<string | undefined> => {
    const b = (await h.card()).blocks.find((x) => x.kind === 'image')
    return b?.kind === 'image' ? b.src : undefined
  }

  it('三张一起推;设备读到横放:预览和 kindle_status 给横版原样(不是转过的那张)', async () => {
    const h = harness()
    h.tend.mockResolvedValue({ ok: true, status: landStatus, detail: 'ok' })
    await h.job().run()
    expect(h.push).toHaveBeenCalledWith(SET.device, false, false)
    expect(h.p.state().orientation).toBe('landscape_left')
    expect(await imageSrc(h)).toBe(`data:image/png;base64,${LAND.toString('base64')}`)
    const r = await h.tool('kindle_status').run({}, { butler: false, signal: new AbortController().signal })
    expect(r.content[1]).toEqual({ type: 'image', data: LAND })
    const text = JSON.stringify((await h.card()).blocks)
    expect(text).toContain('横放 · 键盘在右 · 转屏键:顺时针 191 · 逆时针 104')
    // 重启插件:横版预览从盘上读回来
    const h2 = harness({ storage: h.dir })
    expect(await imageSrc(h2)).toBe(`data:image/png;base64,${LAND.toString('base64')}`)
  })

  it('设置页选方向:调 orient.sh,记下;不重画不重推(设备上已有那张)', async () => {
    const h = harness()
    await h.job().run()
    await h.act({ actionId: 'dialog.refresh', values: { orientation: 'landscape_right' } })
    await h.p.idle()
    expect(h.setOrientation).toHaveBeenCalledWith('landscape_right')
    expect(h.p.state().orientation).toBe('landscape_right')
    expect(h.render).toHaveBeenCalledTimes(1)
    const f = (await h.card()).blocks.find((b) => b.kind === 'field' && b.name === 'orientation')
    expect(f).toMatchObject({ type: 'select', value: 'landscape_right' })
    // 「方向」那一行立刻跟着变(真机上曾落后一步:还写着上次握手读到的竖放)
    const rows = (await h.card()).blocks.flatMap((b) => (b.kind === 'rows' ? b.rows : []))
    expect(rows.find((r) => r.k === '方向')?.v).toMatch(/^横放 · 键盘在左 · /)
    // 同一个值再提交(表单里别的项改了):不再调
    await h.act({ actionId: 'dialog.refresh', values: { orientation: 'landscape_right', privacy: false } })
    await h.p.idle()
    expect(h.setOrientation).toHaveBeenCalledTimes(1)
  })

  it('设备上还没有那张(刚 deploy 完):换向后强制推一次', async () => {
    const h = harness()
    h.setOrientation.mockResolvedValueOnce({ ok: true, orientation: 'landscape_left', outcome: 'noimage', detail: '已记下;设备上还没有这个方向的图,推一次就有' })
    await h.act({ actionId: 'dialog.refresh', values: { orientation: 'landscape_left' } })
    await h.p.idle()
    expect(h.push).toHaveBeenCalledWith(SET.device, true, false)
  })

  it('换向失败(旧脚本):错误上卡,方向不变', async () => {
    const h = harness()
    h.setOrientation.mockResolvedValueOnce({ ok: false, detail: 'Kindle 上的脚本是旧版' })
    await h.act({ actionId: 'dialog.refresh', values: { orientation: 'landscape_left' } })
    await h.p.idle()
    expect(h.p.state().orientation).toBeUndefined()
    expect(JSON.stringify((await h.card()).blocks)).toContain('Kindle 上的脚本是旧版')
  })

  it('设顺时针键 / 逆时针键:方向传给设备,等设备回话,再读一次状态;超时 / 普通模式的原话上卡', async () => {
    const h = harness()
    const buttons = (await h.card()).blocks.flatMap((b) => (b.kind === 'buttons' ? b.buttons : []))
    expect(buttons.filter((b) => b.id.startsWith('learnKey')).map((b) => [b.id, b.label])).toEqual([
      ['learnKey.cw', '设顺时针键'],
      ['learnKey.ccw', '设逆时针键']
    ])
    await h.act({ actionId: 'learnKey.cw' })
    await h.p.idle()
    expect(h.learnKey).toHaveBeenLastCalledWith('cw')
    expect(h.tend).toHaveBeenCalledWith(false)
    await h.act({ actionId: 'learnKey.ccw' })
    await h.p.idle()
    expect(h.learnKey).toHaveBeenLastCalledWith('ccw')
    h.learnKey.mockResolvedValueOnce({ ok: false, detail: '30 秒里 Kindle 上没读到按键' })
    await h.act({ actionId: 'learnKey.cw' })
    await h.p.idle()
    expect(JSON.stringify((await h.card()).blocks)).toContain('30 秒里 Kindle 上没读到按键')
  })

  it.each([
    [{ keys: null, cwKeys: [], ccwKeys: [] }, '设备上的脚本是旧版', false],
    [{ cwKeys: [], ccwKeys: [] }, '还没设转屏键(点「设顺时针键」「设逆时针键」)', false],
    [{ ccwKeys: [] }, '转屏键:顺时针 191;逆时针键还没设', false],
    [{ cwKeys: [] }, '转屏键:逆时针 104;顺时针键还没设', false],
    [{ cwKeys: [], ccwKeys: [], orientKeys: [30] }, '转屏键:来回切 30', false],
    [{ keys: false }, '按键监听没在跑', true],
    [{ mode: 'normal' as const }, '看板模式下才管用', false]
  ])('方向那一行:%j', async (patch, want, bad) => {
    const h = harness()
    h.tend.mockResolvedValue({ ok: true, status: { ...STATUS, ...patch }, detail: 'ok' })
    await h.job().run()
    const rows = (await h.card()).blocks.flatMap((b) => (b.kind === 'rows' ? b.rows : []))
    const row = rows.find((r) => r.k === '方向')
    expect(row?.v).toContain(want)
    expect(row?.tone === 'bad').toBe(bad)
  })
})

describe('版式', () => {
  const layoutField = async (h: ReturnType<typeof harness>) => (await h.card()).blocks.find((b) => b.kind === 'field' && b.name === 'layout')

  it('默认经典;设置页四个选项', async () => {
    const h = harness()
    const f = await layoutField(h)
    expect(f).toMatchObject({ type: 'select', value: 'classic' })
    expect(JSON.stringify(f)).toMatch(/经典.*日历页.*时间轴.*专注/)
  })

  it('选时间轴:落盘、按时间轴重画,内容没变也立刻推上屏;预览标题写版式', async () => {
    const h = harness()
    await h.job().run()
    expect(h.render).toHaveBeenLastCalledWith(expect.anything(), 'classic')
    expect(h.push).toHaveBeenCalledTimes(1)
    await h.act({ actionId: 'dialog.refresh', values: { layout: 'timeline' } })
    await h.p.idle()
    expect(h.p.state().layout).toBe('timeline')
    expect(h.render).toHaveBeenCalledTimes(2)
    expect(h.render).toHaveBeenLastCalledWith(expect.anything(), 'timeline')
    expect(h.push).toHaveBeenCalledTimes(2)
    expect(await layoutField(h)).toMatchObject({ value: 'timeline' })
    expect(JSON.stringify((await h.card()).blocks)).toContain('时间轴 · ')
    // 同一个值再提交(表单里别的项改了):不重画
    await h.act({ actionId: 'dialog.refresh', values: { layout: 'timeline', privacy: false } })
    await h.p.idle()
    expect(h.render).toHaveBeenCalledTimes(2)
    // 重启插件还在
    expect(harness({ storage: h.dir }).p.state().layout).toBe('timeline')
  })

  it('换了版式后,定时那趟照常去重(去重键带版式,不会每趟都当成变了)', async () => {
    const h = harness()
    await h.act({ actionId: 'dialog.refresh', values: { layout: 'focus' } })
    await h.p.idle()
    expect(h.push).toHaveBeenCalledTimes(1)
    h.setNow(at(10, 5))
    await h.job().run()
    expect(h.push).toHaveBeenCalledTimes(1)
    expect(h.p.state().lastSkip?.why).toBe('没有要刷屏的变化')
  })

  it('选回经典:state 里不留 layout,去重键和升级前一样(不白推)', async () => {
    const h = harness()
    await h.job().run()
    const classicKey = h.p.state().lastKey
    await h.act({ actionId: 'dialog.refresh', values: { layout: 'calendar' } })
    await h.p.idle()
    expect(h.p.state().lastKey).not.toBe(classicKey)
    await h.act({ actionId: 'dialog.refresh', values: { layout: 'classic' } })
    await h.p.idle()
    expect(h.p.state().layout).toBeUndefined()
    expect(h.p.state().lastKey).toBe(classicKey)
  })

  it('连不上 Kindle:只更新预览,卡上说清没推上去', async () => {
    const h = harness({ reachable: false })
    await h.act({ actionId: 'dialog.refresh', values: { layout: 'focus' } })
    await h.p.idle()
    await vi.waitFor(() => expect(h.p.state().lastSkip?.why).toMatch(/^换了版式,没推上去\(连不上 Kindle/))
    expect(h.push).not.toHaveBeenCalled()
    expect(h.render).toHaveBeenLastCalledWith(expect.anything(), 'focus')
    expect(h.p.state().lastRender?.layout).toBe('focus')
    expect(JSON.stringify((await h.card()).blocks)).toContain('专注 · ')
  })

  it('不认识的值:提交的不理,盘上的丢掉回经典', async () => {
    const h = harness()
    await h.act({ actionId: 'dialog.refresh', values: { layout: 'nope' } })
    await h.p.idle()
    expect(h.p.state().layout).toBeUndefined()
    expect(h.render).not.toHaveBeenCalled()
    const statePath = join(h.dir, 'state.json')
    writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, 'utf8')), layout: 'nope' }))
    const h2 = harness({ storage: h.dir })
    expect(h2.p.state().layout).toBeUndefined()
    expect(await layoutField(h2)).toMatchObject({ value: 'classic' })
  })
})

describe('看板上的小动物', () => {
  const field = async (h: ReturnType<typeof harness>) => (await h.card()).blocks.find((b) => b.kind === 'field' && b.name === 'buddy')
  const drawn = (h: ReturnType<typeof harness>): DashModel => h.render.mock.lastCall?.[0] as DashModel

  it('默认开;关掉立刻重画并推,模型里不留痕迹;定时那趟照常去重;重启还记得', async () => {
    const h = harness()
    await h.job().run()
    expect(drawn(h).buddy).toBe(true)
    expect(await field(h)).toMatchObject({ type: 'checkbox', value: true })
    await h.act({ actionId: 'dialog.refresh', values: { buddy: false } })
    await h.p.idle()
    expect(drawn(h)).not.toHaveProperty('buddy')
    expect(h.push).toHaveBeenCalledTimes(2)
    h.setNow(at(10, 5))
    await h.job().run()
    expect(h.push).toHaveBeenCalledTimes(2)
    expect(harness({ storage: h.dir }).p.state().buddy).toBe(false)
  })

  it('同一个值再提交不重画;老的 state.json 没有这一项 = 开', async () => {
    const h = harness()
    await h.act({ actionId: 'dialog.refresh', values: { buddy: true } })
    await h.p.idle()
    expect(h.render).not.toHaveBeenCalled()
    writeFileSync(join(h.dir, 'state.json'), JSON.stringify({ auto: true, autoDash: true, privacy: false }))
    expect(harness({ storage: h.dir }).p.state().buddy).toBe(true)
  })

  it('别的版式:没有这个开关,模型里也不带', async () => {
    const h = harness()
    await h.act({ actionId: 'dialog.refresh', values: { layout: 'timeline' } })
    await h.p.idle()
    expect(drawn(h)).not.toHaveProperty('buddy')
    expect(await field(h)).toBeUndefined()
  })

  it('连不上 Kindle:只更新预览,写清没推上去', async () => {
    const h = harness({ reachable: false })
    await h.act({ actionId: 'dialog.refresh', values: { buddy: false } })
    await h.p.idle()
    await vi.waitFor(() => expect(h.p.state().lastSkip?.why).toMatch(/^拿掉了小动物,没推上去\(连不上 Kindle/))
    expect(h.push).not.toHaveBeenCalled()
  })
})

describe('电池保护', () => {
  it('估时:两小时内按 10 分钟取整(最少 10 分钟),再往上按半小时', () => {
    expect(drainText(5)).toBe('40 分钟')
    expect(drainText(1)).toBe('10 分钟')
    expect(drainText(40)).toBe('5.5 小时')
    expect(drainText(80)).toBe('11.5 小时')
  })
  const field = async (h: ReturnType<typeof harness>, name: string) => (await h.card()).blocks.find((b) => b.kind === 'field' && b.name === name)
  const row = async (h: ReturnType<typeof harness>, k: string) => (await h.card()).blocks.flatMap((b) => (b.kind === 'rows' ? b.rows : [])).find((r) => r.k === k)
  /** 设置页每次 refresh 都把整张表的值带上(界面就是这么发的)。 */
  const submit = async (h: ReturnType<typeof harness>, v: Record<string, string | boolean>) => {
    const values: Record<string, string | boolean> = { auto: true, autoDash: true, privacy: false }
    for (const b of (await h.card()).blocks) if (b.kind === 'field') values[b.name] = b.value
    await h.act({ actionId: 'dialog.refresh', values: { ...values, ...v } })
    await h.p.idle()
  }

  it('没在 Selena 里动过:照看时不带电池保护(不碰设备上的配置);勾选框关着,不显示阈值', async () => {
    const h = harness()
    await h.job().run()
    expect(h.tend).toHaveBeenLastCalledWith(true)
    expect(await field(h, 'battOn')).toMatchObject({ type: 'checkbox', value: false })
    expect(await field(h, 'battHi')).toBeUndefined()
    expect(await row(h, '电池保护')).toBeUndefined()
    // 动别的设置也不算动了电池保护
    await submit(h, { privacy: true })
    expect(h.p.state().batt).toBeUndefined()
  })

  it('勾上:默认 80% 停、40% 再充,落盘,立刻照看一趟设到设备上;之后定时照看也带着', async () => {
    const h = harness()
    await submit(h, { battOn: true })
    expect(h.p.state().batt).toEqual({ on: true, lo: 40, hi: 80 })
    expect(h.tend).toHaveBeenLastCalledWith(false, { on: true, lo: 40, hi: 80 })
    expect(await field(h, 'battHi')).toMatchObject({ type: 'select', value: '80' })
    expect(await field(h, 'battLo')).toMatchObject({ type: 'select', value: '40' })
    expect(await row(h, '电池保护')).toEqual({ k: '电池保护', v: '充到 80% 停' })
    await h.job().run()
    expect(h.tend).toHaveBeenLastCalledWith(true, { on: true, lo: 40, hi: 80 })
    const h2 = harness({ storage: h.dir })
    expect(h2.p.state().batt).toEqual({ on: true, lo: 40, hi: 80 })
  })

  it('下限的选项只到「上限 − 5」;上限往下调挤到下限,下限跟着让', async () => {
    const h = harness()
    await submit(h, { battOn: true })
    const lo = await field(h, 'battLo')
    expect(lo?.kind === 'field' && lo.options?.map((o) => o.value).pop()).toBe('75')
    await submit(h, { battHi: '60', battLo: '70' })
    expect(h.p.state().batt).toEqual({ on: true, lo: 55, hi: 60 })
    expect(h.tend).toHaveBeenLastCalledWith(false, { on: true, lo: 55, hi: 60 })
  })

  it('关掉:照看时带 off(设备上要是正停着充就恢复);阈值收起来', async () => {
    const h = harness()
    await submit(h, { battOn: true })
    await submit(h, { battOn: false })
    expect(h.tend).toHaveBeenLastCalledWith(false, { on: false, lo: 40, hi: 80 })
    expect(await field(h, 'battHi')).toBeUndefined()
  })

  it('设备报「停充中」:写出从几点停的、降到多少再充', async () => {
    const hold = Math.floor(at(9, 12) / 1000)
    const h = harness({ status: { battGuard: { on: true, lo: 40, hi: 80 }, chargeEnabled: false, charging: false, battHold: hold } })
    await h.job().run()
    expect(await row(h, '电池保护')).toEqual({ k: '电池保护', v: '停充中(09:12 起),降到 40% 再充' })
    // 设备上设过(kindle-ctl / 别的 Selena)、这边没动过:勾选框和阈值照设备显示
    expect(await field(h, 'battOn')).toMatchObject({ value: true })
    expect(await field(h, 'battLo')).toMatchObject({ value: '40' })
  })

  it.each([
    ['旧版脚本(没有 batt.sh)', { battGuard: null, chargeEnabled: null, battCron: null }, '设备上的脚本是旧版'],
    ['没有充电开关节点', { chargeEnabled: null }, '找不到充电开关'],
    ['cron 里没有每分钟检查', { battCron: false }, '只在 Selena 照看时检查']
  ])('勾上了但%s:那一行标红说清楚', async (_n, patch, want) => {
    const h = harness({ status: patch as Partial<DeviceStatus> })
    await submit(h, { battOn: true })
    const r = await row(h, '电池保护')
    expect(r?.v).toContain(want)
    expect(r?.tone).toBe('bad')
  })

  it('设没设上(照看失败):错误上卡,设置照样记着,下次照看再设', async () => {
    const h = harness()
    h.tend.mockResolvedValueOnce({ ok: false, detail: '连不上 Kindle' })
    await submit(h, { battOn: true })
    expect(JSON.stringify((await h.card()).blocks)).toContain('没设上:连不上 Kindle')
    expect(h.p.state().batt?.on).toBe(true)
  })

  it('盘上的电池保护坏了(范围不对):丢掉', async () => {
    const h = harness()
    const statePath = join(h.dir, 'state.json')
    writeFileSync(statePath, JSON.stringify({ auto: true, autoDash: true, privacy: false, batt: { on: true, lo: 10, hi: 80 } }))
    expect(harness({ storage: h.dir }).p.state().batt).toBeUndefined()
  })
})

describe('锁屏隐私保护', () => {
  const NOTE = '备注里的秘密'
  /** 开着保护、已经推过一张平常的看板。 */
  async function ready(o: Parameters<typeof harness>[0] = {}) {
    const h = harness(o)
    await h.act({ actionId: 'dialog.refresh', values: { lockPrivacy: true } })
    await h.job().run()
    await h.p.idle()
    return h
  }
  const shown = (h: ReturnType<typeof harness>): boolean => must(h.p.state().lastKey).startsWith('lock:')
  /** 每次渲染返回不同的图,好认出推上去的是哪一张。 */
  function tagImages(h: ReturnType<typeof harness>): void {
    h.render.mockImplementation(async (m) => {
      const b = Buffer.from(m.locked ? 'LOCK' : 'BOARD')
      return { set: { device: { ...SET.device, portrait: b }, landscape: b }, summary: { ms: 1, family: 'X' } }
    })
  }
  const pushed = (h: ReturnType<typeof harness>): string[] => h.push.mock.calls.map((c) => c[0].portrait.toString())

  it('默认关:锁屏什么都不做', async () => {
    const h = harness()
    await h.job().run()
    h.screenLock(true)
    await h.p.idle()
    expect(h.p.state().lockPrivacy).toBe(false)
    expect(h.push).toHaveBeenCalledTimes(1)
    expect(h.render).toHaveBeenCalledTimes(1)
  })

  it('锁屏 → 推锁屏页,模型里没有待办和备注;解锁 → 推回平常的看板', async () => {
    const h = harness()
    tagImages(h)
    await h.act({ actionId: 'dialog.refresh', values: { lockPrivacy: true } })
    await h.act({ actionId: 'note.save', values: { note: NOTE } })
    await h.p.idle()
    const before = pushed(h).length
    expect(JSON.stringify(h.render.mock.calls.filter(([m]) => !m.locked))).toContain('写周报')
    h.screenLock(true)
    await h.p.idle()
    expect(pushed(h).slice(before)).toEqual(['LOCK'])
    for (const [m] of h.render.mock.calls.filter(([m]) => m.locked)) {
      expect(m).toMatchObject({ date: '2026-12-21', todos: [], events: [], quotas: [] })
      expect(JSON.stringify(m)).not.toMatch(/写周报|秘密/)
    }
    h.screenLock(false)
    await h.p.idle()
    expect(pushed(h).slice(before)).toEqual(['LOCK', 'BOARD'])
    expect(shown(h)).toBe(false)
  })

  it('Kindle 在普通模式:锁屏、解锁都不碰屏,锁着时也不切回看板;切回看板后照样藏', async () => {
    const h = await ready()
    expect(shown(h)).toBe(false) // 先推过一张看板:从没推过的话锁屏那趟本来就不跑
    await h.act({ actionId: 'mode.normal' })
    await h.p.idle()
    h.dev.status = { ...h.dev.status, mode: 'normal' }
    h.setNow(at(10, 10))
    await h.job().run()
    const n = h.push.mock.calls.length
    h.addTask('新来的')
    h.screenLock(true)
    await h.p.idle()
    delete h.p.state().normalHeldOn
    h.tend.mockClear()
    await h.job().run()
    expect(h.tend.mock.calls.map((c) => c[0])).toEqual([false])
    h.screenLock(false)
    await h.p.idle()
    expect(h.push).toHaveBeenCalledTimes(n)
    expect(h.lockScene).not.toHaveBeenCalled()
    // 绕过 Selena 切回看板:上次的读数还是普通模式,锁屏那一下也要藏住
    h.dev.status = { ...h.dev.status, mode: 'dash' }
    h.screenLock(true)
    await h.p.idle()
    expect(shown(h)).toBe(true)
  })

  it('锁屏页是事先画好的:锁屏那一下不再起渲染子进程', async () => {
    const h = await ready()
    expect(h.render.mock.calls.filter(([m]) => m.locked)).toHaveLength(1)
    const n = h.render.mock.calls.length
    h.screenLock(true)
    await h.p.idle()
    expect(h.render).toHaveBeenCalledTimes(n)
    expect(shown(h)).toBe(true)
  })

  it('事先画好的是昨天的:不用,现画', async () => {
    const h = await ready()
    const n = h.render.mock.calls.length
    h.setNow(new Date(2026, 11, 22, 10).getTime())
    h.screenLock(true)
    await h.p.idle()
    expect(h.render).toHaveBeenCalledTimes(n + 1)
    expect(h.render.mock.calls[n][0]).toMatchObject({ locked: true, date: '2026-12-22' })
  })

  it('下班后、关着自动刷新也照样换;不照看设备', async () => {
    const h = await ready()
    await h.act({ actionId: 'dialog.refresh', values: { auto: false } })
    h.setNow(at(22))
    const tends = h.tend.mock.calls.length
    h.screenLock(true)
    await h.p.idle()
    expect(shown(h)).toBe(true)
    h.screenLock(false)
    await h.p.idle()
    expect(shown(h)).toBe(false)
    expect(h.tend).toHaveBeenCalledTimes(tends)
  })

  it('锁着的时候待办变了、定时那趟:屏上还是锁屏页,不重推', async () => {
    const h = await ready()
    h.screenLock(true)
    await h.p.idle()
    const n = h.push.mock.calls.length
    h.tasksChanged()
    await h.p.idle()
    await h.job().run()
    expect(h.push).toHaveBeenCalledTimes(n)
    expect(shown(h)).toBe(true)
  })

  it('平常的看板正画着就锁屏了:那张不推,推锁屏页', async () => {
    const h = await ready()
    tagImages(h)
    let release!: () => void
    h.render.mockImplementationOnce(async () => {
      await new Promise<void>((r) => (release = r))
      return { set: { device: { ...SET.device, portrait: Buffer.from('BOARD') }, landscape: LAND }, summary: { ms: 1, family: 'X' } }
    })
    const n = h.push.mock.calls.length
    h.addTask('新来的')
    const job = h.job().run()
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    h.screenLock(true)
    release()
    await job
    await h.p.idle()
    expect(h.push.mock.calls.length).toBe(n + 1)
    expect(pushed(h)[n]).not.toBe('BOARD')
    expect(shown(h)).toBe(true)
  })

  it('平常的看板正推着就锁屏了:推完接着换锁屏页', async () => {
    const h = await ready()
    let release!: () => void
    h.push.mockImplementationOnce(() => new Promise((r) => (release = () => r({ kind: 'shown', detail: 'shown' }))))
    h.addTask('新来的')
    const n = h.push.mock.calls.length
    const job = h.job().run()
    await vi.waitFor(() => expect(h.push).toHaveBeenCalledTimes(n + 1))
    h.screenLock(true)
    release()
    await job
    await h.p.idle()
    expect(h.push).toHaveBeenCalledTimes(n + 2)
    expect(shown(h)).toBe(true)
  })

  it('头一张看板还在推就锁屏了(之前从没推成过):推完也换锁屏页', async () => {
    const h = harness()
    await h.act({ actionId: 'dialog.refresh', values: { lockPrivacy: true } })
    await h.p.idle()
    let release!: () => void
    h.push.mockImplementationOnce(() => new Promise((r) => (release = () => r({ kind: 'shown', detail: 'shown' }))))
    const job = h.job().run()
    await vi.waitFor(() => expect(h.push).toHaveBeenCalledTimes(1))
    expect(h.p.state().lastKey).toBeUndefined()
    h.screenLock(true)
    release()
    await job
    await h.p.idle()
    expect(h.push).toHaveBeenCalledTimes(2)
    expect(shown(h)).toBe(true)
  })

  it('设备正忙:隔一会儿再试;一直不成就由定时任务补,下班后也补', async () => {
    const h = await ready()
    h.push.mockResolvedValueOnce({ kind: 'busy', detail: 'busy' })
    h.screenLock(true)
    await h.p.idle()
    expect(shown(h)).toBe(true)

    h.reachable.mockResolvedValue(false)
    h.screenLock(false)
    await h.p.idle()
    expect(shown(h)).toBe(true)
    h.reachable.mockResolvedValue(true)
    h.setNow(at(21))
    await h.job().run()
    expect(shown(h)).toBe(false)
    const n = h.push.mock.calls.length
    await h.job().run()
    expect(h.push).toHaveBeenCalledTimes(n)
  })

  it('下班后换不了锁屏页:不挂「连不上」的提醒', async () => {
    const h = await ready({ reachable: true })
    h.reachable.mockResolvedValue(false)
    h.setNow(at(21))
    h.screenLock(true)
    await h.p.idle()
    await h.job().run()
    h.setNow(at(21) + UNREACHABLE_ALERT_MS + 60_000)
    await h.job().run()
    expect(h.p.state().unreachable).toBeUndefined()
    expect(h.attention.flat()).toEqual([])
  })

  it('刚锁就解锁:不留在锁屏页', async () => {
    const h = await ready()
    h.screenLock(true)
    h.screenLock(false)
    await h.p.idle()
    expect(shown(h)).toBe(false)
  })

  it('锁着的时候关掉 / 打开开关:当场换', async () => {
    const h = await ready()
    h.screenLock(true)
    await h.p.idle()
    await h.act({ actionId: 'dialog.refresh', values: { lockPrivacy: false } })
    await h.p.idle()
    expect(shown(h)).toBe(false)
    await h.act({ actionId: 'dialog.refresh', values: { lockPrivacy: true } })
    await h.p.idle()
    expect(shown(h)).toBe(true)
    expect((await h.card()).blocks.find((b) => b.kind === 'image')).toMatchObject({ caption: expect.stringContaining('锁屏页') })
  })

  it('锁着时写备注:存下,说清楚解锁后上屏', async () => {
    const h = await ready()
    h.screenLock(true)
    await h.p.idle()
    const n = h.push.mock.calls.length
    const r = JSON.stringify(await h.tool('kindle_note').run({ text: '带工牌' }, { butler: false, signal: new AbortController().signal }))
    expect(r).toContain('解锁后上屏')
    expect(h.p.state().note).toBe('带工牌')
    expect(h.push).toHaveBeenCalledTimes(n)
  })
})

describe('断线保护(拔线走人,Kindle 自己换成断开页;插回来由这边换掉)', () => {
  const ON = { lockPrivacy: true }
  const submit = async (h: ReturnType<typeof harness>, values: IntegActionRequest['values']): Promise<void> => {
    await h.act({ actionId: 'dialog.refresh', values })
    await h.p.idle()
  }
  const row = async (h: ReturnType<typeof harness>) => (await h.card()).blocks.flatMap((b) => (b.kind === 'rows' ? b.rows : [])).find((r) => r.k === '断线保护')
  /** 开着保护、推过一次看板、线插着。 */
  const ready = async (o: Parameters<typeof harness>[0] = {}): Promise<ReturnType<typeof harness>> => {
    const h = harness({ link: true, ...o, status: { linkGuard: false, ...o.status } })
    await submit(h, ON)
    await h.job().run()
    await h.p.idle()
    h.push.mockClear()
    h.tend.mockClear()
    return h
  }
  /** 拔线,Kindle 换成断开页。 */
  const leave = (h: ReturnType<typeof harness>): void => {
    h.plug(false)
    h.dev.status = { ...h.dev.status, away: true }
  }

  it('没锁屏就拔线,插回来:内容没变也马上推回看板,只推一次', async () => {
    const h = await ready()
    leave(h)
    h.plug(true)
    await h.p.idle()
    expect(h.push).toHaveBeenCalledTimes(1)
    expect(h.push).toHaveBeenCalledWith(SET.device, false, false)
    expect(h.tend.mock.calls[0][0]).toBe(false)
    // 换回来以后照常去重
    h.dev.status = { ...h.dev.status, away: false }
    await h.job().run()
    expect(h.push).toHaveBeenCalledTimes(1)
  })

  it('插回来时电脑还锁着:推锁屏页,不推看板', async () => {
    const h = await ready()
    leave(h)
    h.reachable.mockResolvedValue(false)
    h.screenLock(true)
    await h.p.idle()
    expect(h.push).not.toHaveBeenCalled()
    h.reachable.mockResolvedValue(true)
    h.plug(true)
    await h.p.idle()
    expect(h.push.mock.calls.map((c) => c[2])).toEqual([true])
    expect(h.p.state().lastKey).toMatch(/^lock:/)
  })

  it('插回来时屏上不是断开页(线晃了一下):只问一句,不推', async () => {
    const h = await ready()
    h.plug(false)
    h.plug(true)
    await h.p.idle()
    expect(h.tend).toHaveBeenCalledTimes(1)
    expect(h.push).not.toHaveBeenCalled()
  })

  it('线一直插着:不去问设备;两次看之间隔了很久(机器睡过)才再问', async () => {
    const h = await ready()
    h.p.checkLink()
    h.p.checkLink()
    await h.p.idle()
    expect(h.tend).not.toHaveBeenCalled()
    h.dev.status = { ...h.dev.status, away: true }
    h.setNow(at(10, 1))
    h.p.checkLink()
    await h.p.idle()
    expect(h.push).toHaveBeenCalledTimes(1)
  })

  it('下班后、关着自动刷新:插回来也照样换', async () => {
    const h = await ready()
    await submit(h, { auto: false })
    h.setNow(at(22))
    leave(h)
    h.plug(true)
    await h.p.idle()
    expect(h.push).toHaveBeenCalledTimes(1)
  })

  it('插回来那几下都没成(ssh 还没通):由定时任务补,关着自动刷新也补;补完就不再碰设备', async () => {
    const h = await ready()
    await submit(h, { auto: false })
    h.setNow(at(22))
    leave(h)
    h.reachable.mockResolvedValue(false)
    h.plug(true)
    await h.p.idle()
    expect(h.push).not.toHaveBeenCalled()
    h.reachable.mockResolvedValue(true)
    await h.job().run()
    expect(h.push).toHaveBeenCalledTimes(1)
    h.reachable.mockClear()
    await h.job().run()
    expect(h.reachable).not.toHaveBeenCalled()
  })

  it('读状态失败:隔一会儿再试,不盲推', async () => {
    const h = await ready()
    leave(h)
    h.tend.mockResolvedValueOnce({ ok: false, detail: 'ssh 断了' })
    h.plug(true)
    await h.p.idle()
    expect(h.tend).toHaveBeenCalledTimes(2)
    expect(h.push).toHaveBeenCalledTimes(1)
  })

  it('没赶上插线那一下:定时那趟读到断开页也推(不被「没有要刷屏的变化」挡掉)', async () => {
    const h = await ready()
    h.dev.status = { ...h.dev.status, away: true }
    await h.job().run()
    expect(h.push).toHaveBeenCalledTimes(1)
  })

  it('Kindle 在普通模式:插回来不推,也不切模式', async () => {
    const h = await ready({ status: { mode: 'normal', away: true } })
    h.plug(false)
    h.push.mockClear()
    h.tend.mockClear()
    h.plug(true)
    await h.p.idle()
    expect(h.tend.mock.calls.map((c) => c[0])).toEqual([false])
    expect(h.push).not.toHaveBeenCalled()
  })

  it('先开的 Selena 还是先插的线都行:启动时线在,就问一次', async () => {
    const h = await ready()
    const h2 = harness({ storage: h.dir, link: true, status: { linkGuard: true, away: true } })
    await h2.p.idle()
    expect(h2.push).toHaveBeenCalledTimes(1)
  })

  it('没开保护:插拔都不碰设备,照看也不带这一项', async () => {
    const h = harness({ link: true })
    h.plug(false)
    h.plug(true)
    await h.p.idle()
    expect(h.tend).not.toHaveBeenCalled()
    await h.job().run()
    expect(h.tend).toHaveBeenCalledWith(true)
    expect(await row(h)).toBeUndefined()
  })

  it('开 / 关保护:当场让设备开始 / 停止看着线;停了以后照看不再带', async () => {
    const h = harness({ link: true, status: { linkGuard: false } })
    await submit(h, ON)
    expect(h.tend).toHaveBeenLastCalledWith(false, undefined, true)
    expect((await row(h))?.v).toContain('开着')
    expect(h.push).not.toHaveBeenCalled()
    await submit(h, { lockPrivacy: false })
    expect(h.tend).toHaveBeenLastCalledWith(false, undefined, false)
    expect(await row(h)).toBeUndefined()
    await h.job().run()
    expect(h.tend).toHaveBeenLastCalledWith(true)
  })

  it('设置卡:旧脚本、没在跑都标红说清楚;屏上是断开页也写出来', async () => {
    const h = await ready({ status: { linkGuard: null } })
    expect(await row(h)).toMatchObject({ tone: 'bad', v: expect.stringContaining('kindle-ctl.sh deploy') })
    must(h.p.state().device).status.linkGuard = false
    expect(await row(h)).toMatchObject({ tone: 'bad', v: expect.stringContaining('没在跑') })
    Object.assign(must(h.p.state().device).status, { linkGuard: true, away: true })
    expect((await row(h))?.v).toContain('等着换回来')
  })
})

describe('预报存着,天气取不到时顶上', () => {
  const today = (o: Partial<PluginWeather> = {}): WeatherResult => ({
    ok: true, city: '北京', temp: 3, condition: '晴', high: 5, low: -4, humidity: 20, wind: '', aqi: null, quality: '', fetchedAt: at(10),
    forecast: [{ date: '2026-12-21', condition: '晴', high: 5, low: -4 }, { date: '2026-12-22', condition: '小雪', high: 0, low: -7 }], ...o
  })
  const drawn = (h: ReturnType<typeof harness>) => must(h.render.mock.calls.at(-1))[0].weather

  it('取到就落盘;之后取不到:看板用存着的那天,写明是几点的预报;重启插件还在', async () => {
    let w: WeatherResult = today()
    const h = harness({ weather: async () => w })
    await h.job().run()
    expect(drawn(h)).toMatchObject({ temp: 3 })
    w = { ok: false, reason: 'unavailable' }
    const h2 = harness({ storage: h.dir, weather: async () => w, now: new Date(2026, 11, 22, 10).getTime() })
    await h2.job().run()
    expect(drawn(h2)).toMatchObject({ temp: null, condition: '小雪', high: 0, low: -7, details: ['12-21 10:00 的预报'] })
  })

  it('用户关了天气:存着的也不用', async () => {
    let w: WeatherResult = today()
    const h = harness({ weather: async () => w })
    await h.job().run()
    w = { ok: false, reason: 'off' }
    await h.job().run()
    expect(drawn(h)).toBeNull()
    expect(h.p.state().forecast).toBeUndefined()
  })

  it('老一点的 Selena 不给 forecast:至少有今天', async () => {
    const h = harness({ weather: async () => today({ forecast: undefined }) })
    await h.job().run()
    expect(h.p.state().forecast?.days).toEqual([{ date: '2026-12-21', condition: '晴', high: 5, low: -4 }])
  })
})

describe('离线包(锁屏页 / 离线页的钟由 Kindle 自己走)', () => {
  const forecast = [{ date: '2026-12-21', condition: '晴', high: 5, low: -4 }, { date: '2026-12-22', condition: '小雪', high: 0, low: -7 }]
  const fresh = (days = forecast, fetchedAt = at(10)): WeatherResult => ({
    ok: true, city: '北京', temp: 3, condition: '晴', high: 5, low: -4, humidity: 20, wind: '', aqi: null, quality: '', fetchedAt, forecast: days
  })
  const row = async (h: ReturnType<typeof harness>) => (await h.card()).blocks.flatMap((b) => (b.kind === 'rows' ? b.rows : [])).find((r) => r.k === '离线画面')
  /** 开着保护、线插着、新脚本;看板和离线包都推过一次。 */
  async function ready(o: Parameters<typeof harness>[0] = {}) {
    const h = harness({ link: true, weather: async () => fresh(), ...o, status: { linkGuard: false, scene: '', ...o.status } })
    await h.act({ actionId: 'dialog.refresh', values: { lockPrivacy: true } })
    await h.p.idle()
    await h.job().run()
    await h.p.idle()
    return h
  }
  const tick = async (h: ReturnType<typeof harness>, ms: number): Promise<void> => {
    h.setNow(ms)
    await h.job().run()
    await h.p.idle()
  }

  it('开着保护、插着线:画往后 10 天的推过去,推成了记下版本;没变就不再推', async () => {
    const h = await ready()
    expect(h.makePack).toHaveBeenCalledTimes(1)
    expect(h.makePack.mock.calls[0][0]).toEqual({ start: '2026-12-21', days: PACK_DAYS, forecast, fetched: '北京 · 12月21日 10:00 取的预报', expired: '预报用完了，连上电脑再更新' })
    expect(h.p.state().pack).toMatchObject({ version: h.dev.status.scene, start: '2026-12-21' })
    expect((await row(h))?.v).toContain('备到 12月30日')
    await tick(h, at(10, 5))
    expect(h.pushPack).toHaveBeenCalledTimes(1)
  })

  it.each<[string, Parameters<typeof harness>[0]]>([
    ['没插线', { link: false }],
    ['旧脚本', { status: { scene: null } }],
    ['普通模式', { status: { mode: 'normal' } }]
  ])('%s:不画也不推', async (_n, o) => {
    const h = await ready(o)
    expect(h.makePack).not.toHaveBeenCalled()
  })

  it('没开保护:不推', async () => {
    const h = harness({ link: true, status: { linkGuard: null, scene: '' } })
    await h.job().run()
    await h.p.idle()
    expect(h.makePack).not.toHaveBeenCalled()
    expect(await row(h)).toBeUndefined()
  })

  it('预报变了:离上次不到 3 小时不推,够了才推;换了一天马上推', async () => {
    let w = fresh()
    const h = await ready({ weather: async () => w })
    w = fresh([{ ...forecast[0], high: 9 }, forecast[1]], at(11))
    await tick(h, at(11))
    expect(h.pushPack).toHaveBeenCalledTimes(1)
    await tick(h, at(10) + PACK_EVERY_MS)
    expect(h.pushPack).toHaveBeenCalledTimes(2)
    expect(h.makePack.mock.calls[1][0].forecast[0].high).toBe(9)
    await tick(h, new Date(2026, 11, 22, 0, 5).getTime())
    expect(h.pushPack).toHaveBeenCalledTimes(3)
    expect(h.makePack.mock.calls[2][0]).toMatchObject({ start: '2026-12-22', forecast: [forecast[1]] })
  })

  it('设备上的包没了(重刷 / 换了一台):再推', async () => {
    const h = await ready()
    h.dev.status = { ...h.dev.status, scene: '' }
    await tick(h, at(10, 5))
    expect(h.pushPack).toHaveBeenCalledTimes(2)
  })

  it('没推成:说清原因,10 分钟后再试;看板照推', async () => {
    const h = harness({ link: true, status: { linkGuard: false, scene: '' } })
    h.pushPack.mockResolvedValueOnce({ ok: false, detail: 'Kindle 存储满了' })
    await h.act({ actionId: 'dialog.refresh', values: { lockPrivacy: true } })
    await h.p.idle()
    await h.job().run()
    await h.p.idle()
    expect(h.push).toHaveBeenCalled()
    expect(await row(h)).toMatchObject({ tone: 'bad', v: expect.stringContaining('Kindle 存储满了') })
    await tick(h, at(10, 5))
    expect(h.pushPack).toHaveBeenCalledTimes(1)
    await tick(h, at(10) + PACK_RETRY_MS)
    expect(h.pushPack).toHaveBeenCalledTimes(2)
    expect((await row(h))?.v).toContain('备到')
  })

  it('锁屏:叫 Kindle 自己换,不画也不推图;锁着时定时那趟不再碰屏;解锁推回看板', async () => {
    const h = await ready()
    const [renders, pushes] = [h.render.mock.calls.length, h.push.mock.calls.length]
    h.screenLock(true)
    await h.p.idle()
    expect(h.lockScene).toHaveBeenCalledTimes(1)
    await tick(h, at(10, 30))
    h.tasksChanged()
    await h.p.idle()
    expect(h.lockScene).toHaveBeenCalledTimes(1)
    expect(h.render).toHaveBeenCalledTimes(renders)
    expect(h.push).toHaveBeenCalledTimes(pushes)
    h.screenLock(false)
    await h.p.idle()
    expect(h.push).toHaveBeenCalledTimes(pushes + 1)
    expect(h.push.mock.lastCall?.[2]).toBe(false)
  })

  it('锁屏那一下设备正忙:它自己会补上,不重试;解锁照样换回来', async () => {
    const h = await ready()
    const pushes = h.push.mock.calls.length
    h.lockScene.mockResolvedValueOnce({ kind: 'busy', detail: '设备正在刷屏' })
    h.screenLock(true)
    await h.p.idle()
    expect(h.lockScene).toHaveBeenCalledTimes(1)
    expect(h.push).toHaveBeenCalledTimes(pushes)
    h.screenLock(false)
    await h.p.idle()
    expect(h.push).toHaveBeenCalledTimes(pushes + 1)
  })

  it.each(['noscene', 'error'] as const)('设备说换不了(%s):当场推一整张锁屏页', async (kind) => {
    const h = await ready()
    h.lockScene.mockResolvedValueOnce({ kind, detail: '显示不了' })
    h.screenLock(true)
    await h.p.idle()
    expect(h.push.mock.lastCall?.[2]).toBe(true)
    expect(h.p.state().lastKey).toMatch(/^lock:(?!scene)/)
  })

  it('这台显示不了(bad):标红,不重推,锁屏走整张的', async () => {
    const h = await ready()
    h.dev.status = { ...h.dev.status, scene: 'bad' }
    await tick(h, at(10, 5))
    expect(h.pushPack).toHaveBeenCalledTimes(1)
    expect(await row(h)).toMatchObject({ tone: 'bad' })
    h.screenLock(true)
    await h.p.idle()
    expect(h.lockScene).not.toHaveBeenCalled()
    expect(h.push.mock.lastCall?.[2]).toBe(true)
  })

  it('Kindle 上换钟点的 link.sh 没在跑:不用会停住的钟,推整张的', async () => {
    const h = await ready()
    must(h.p.state().device).status.linkGuard = false
    h.screenLock(true)
    await h.p.idle()
    expect(h.lockScene).not.toHaveBeenCalled()
    expect(h.push.mock.lastCall?.[2]).toBe(true)
  })

  it('包还在推就锁了屏:先推整张的,推完换成会走的', async () => {
    const h = harness({ link: true, status: { linkGuard: false, scene: '' } })
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const send = must(h.pushPack.getMockImplementation())
    h.pushPack.mockImplementationOnce(async (p) => {
      await gate
      return send(p)
    })
    await h.act({ actionId: 'dialog.refresh', values: { lockPrivacy: true } })
    await vi.waitFor(() => expect(h.pushPack).toHaveBeenCalled())
    await h.job().run()
    h.screenLock(true)
    await vi.waitFor(() => expect(h.push.mock.lastCall?.[2]).toBe(true))
    expect(h.lockScene).not.toHaveBeenCalled()
    release()
    await h.p.idle()
    expect(h.lockScene).toHaveBeenCalledTimes(1)
    expect(h.p.state().lastKey).toBe('lock:scene')
  })

  it('锁着时拔了线又插回来:屏上是离线页,换回锁屏页', async () => {
    const h = await ready()
    h.screenLock(true)
    await h.p.idle()
    h.plug(false)
    h.dev.status = { ...h.dev.status, away: true }
    h.plug(true)
    await h.p.idle()
    expect(h.lockScene).toHaveBeenCalledTimes(2)
    expect(h.dev.status.away).toBe(false)
  })
})
