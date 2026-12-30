// 从手机新建 / 关掉一段对话。
//
// ── 难点在哪 ─────────────────────────────────────────────────────────────────
// 一段对话由两半组成:main 里那个 SDK 会话(键 `local:<tabId>`),和渲染层 `tabs[]` 里的
// 那一条(标题/模型/项目/日志)。后者**只有渲染层能写** —— `selena-state.json` 的唯一入口
// 是 `store:save`,而它是**整块覆写**;main 直接往里写会被下一次覆写抹掉(`memory` 字段
// 当年正是因此搬去了自己的 sidecar)。
//
// 所以 main 不写那个 blob,而是把新对话记成一条**存根**,由渲染层认领:
//  · 有窗口开着 ⇒ 广播 `agent:tab-created`,渲染层当场加一条 tab、下一次 store:save 落盘;
//  · 没有窗口  ⇒ 存进 sidecar,等窗口起来时 `takePendingTabs()` 一次性认领。
//
// ⚠️ 两条路**互斥**:有窗口时不存存根,否则下次启动会再认领一遍、同一段对话出现两条。
//
// **关掉一段**走的是同一副骨架的镜像:广播 `agent:tab-closed` / 攒进 `remote-tabs-closed.json`。
// 只多一件事 —— 那条 tab 在 `tabs[]` 里还会**留一小会儿**(渲染层去抖落盘;没窗口时更是要等到
// 下次开机),而手机的列表读的正是那份盘上的东西。所以另有一张内存表 `closing`:`listChats`
// 拿它过滤,不然人在手机上关掉一段、下拉刷新它又回来了。

import { randomBytes } from 'node:crypto'
import { BrowserWindow } from 'electron'
import { broadcast } from './fanout'
import { currentProjectId, listProjects } from './projects'
import { join } from 'node:path'
import { app } from 'electron'
import { createWriter, readJson } from './store-file'
import { loadState } from './store'
import { pinTitle, unpinTitle } from './tab-title-pin'
import { CH } from '../shared/api/channels'
import type { TabPast } from '../shared/api/agent'

/** 一条还没被渲染层认领的新对话。**只有壳,没有日志** —— 日志本来就走事件环 + store:save。 */
export interface TabStub {
  id: string
  projectId: string
  createdAt: string
  /**
   * 跑过一句之后 CLI 给的会话 id(`noteRemoteTabMeta` 补上)。`tabs[]` 那条的 sessionId 只有
   * 渲染层收到 `session` 事件才会写 —— 没窗口时那一下没人接,这段对话就再也接不回上文:会话被回收
   * 之后手机上再说一句、或者开窗认领之后桌面上再说一句,起的都是一段空会话(2026-12-10)。
   */
  sessionId?: string
  /** 智能标题(没窗口时 `title` 事件没人接,同 sessionId 一样由 `noteRemoteTabMeta` 补上)。 */
  title?: string
  /** 开的时候就定好的模型(插件开的对话)。 */
  model?: string
  /** 从历史里接回来的那种才有(见 {@link TabPast})。 */
  past?: TabPast
}

/** 新开时可以带的几样:插件开的对话(plugins/agent-session.ts),和手机上接回来的历史会话。 */
export interface NewTabOptions {
  title?: string
  model?: string
  /** 接的是哪段历史会话。`sessionId` 当场就进存根,下一句话直接 resume 它。 */
  past?: TabPast
  /** 标题就用给的这个,不让智能标题盖掉。只管到这次运行结束。 */
  pinTitle?: boolean
  /** 开出来就切过去(只对开着的窗口有用)。 */
  activate?: boolean
}

/** 攒着的存根上限。手机上连点二十下"新对话"不该让下次启动冒出二十个空 tab。 */
const MAX_PENDING = 10

function file(): string {
  return join(app.getPath('userData'), 'remote-tabs.json')
}

/**
 * 手机上关掉、但还没人去 `tabs[]` 里落实的那些 id。
 *
 * ⚠️ **单独一个文件**,不和上面那份存根挤在一起:那份的 `coerce` 认的是「有 id 和 projectId
 * 的对象」,往同一个数组里塞字符串会被它整条丢掉 —— 而且是静默的。
 */
function closedFile(): string {
  return join(app.getPath('userData'), 'remote-tabs-closed.json')
}

/** 形状不对就当没有(那段照样接得上,只是电脑上不补旧记录)。 */
function coercePast(v: unknown): TabPast | undefined {
  if (!v || typeof v !== 'object') return undefined
  const { sessionId, items } = v as Record<string, unknown>
  if (typeof sessionId !== 'string' || !sessionId) return undefined
  if (typeof items !== 'number' || !Number.isInteger(items) || items < 0) return undefined
  return { sessionId, items }
}

/** 盘上的东西一律 UNTRUSTED —— 形状不对就当没有。 */
function coerce(raw: unknown): TabStub[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(
      (x): x is TabStub =>
        !!x && typeof x === 'object' && typeof (x as TabStub).id === 'string' && typeof (x as TabStub).projectId === 'string'
    )
    // sessionId 形状不对就丢掉这个字段(不丢整条):它会原样变成下一轮的 resume。
    .map(({ sessionId, title, model, past, ...rest }) => ({
      ...rest,
      ...(coercePast(past) ? { past: coercePast(past) } : {}),
      ...(typeof model === 'string' && model ? { model } : {}),
      ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
      ...(typeof title === 'string' && title ? { title } : {})
    }))
    .slice(-MAX_PENDING)
}

let cache: TabStub[] | null = null
const writer = createWriter(file, () => cache ?? [])

function load(): TabStub[] {
  cache ??= readJson(file(), coerce)
  return cache
}

function save(list: TabStub[]): void {
  cache = capStubs(list)
  writer.schedule()
}

/**
 * 超过上限时**先丢一句都没跑过的**(没有 sessionId 的空壳),再丢从历史里接回来的(还能再接一次),
 * 最后才丢最老的。上限本来是挡"连点二十下新对话"的;手机上新聊的那段被一个空壳、或者被随手翻开的
 * 几段历史挤掉,就是整段对话从列表里凭空消失。
 */
function capStubs(list: TabStub[]): TabStub[] {
  const dropFirst = (l: TabStub[], which: (s: TabStub) => boolean): TabStub[] => {
    let drop = l.length - MAX_PENDING
    return drop <= 0 ? l : l.filter((s) => !(drop > 0 && which(s) && drop--))
  }
  return dropFirst(dropFirst(list, (s) => !s.sessionId), (s) => !!s.past).slice(-MAX_PENDING)
}

function coerceClosed(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((x): x is string => typeof x === 'string').slice(-MAX_PENDING)
}

let closedCache: string[] | null = null
const closedWriter = createWriter(closedFile, () => closedCache ?? [])

function loadClosed(): string[] {
  closedCache ??= readJson(closedFile(), coerceClosed)
  return closedCache
}

function saveClosed(list: string[]): void {
  closedCache = list.slice(-MAX_PENDING)
  closedWriter.schedule()
}

/**
 * 新开一段对话,返回它的 id。
 *
 * id 前缀刻意和渲染层的 `tab-N` **不同形状**:那边靠 `^tab-(\d+)$` 认序号来避免撞号,
 * `tab-r-…` 不匹配那条正则,所以两边各发各的号、永远撞不上。
 */
export function createRemoteTab(want?: string, opts: NewTabOptions = {}): { id: string; projectId: string; projectName: string } {
  const id = `tab-r-${randomBytes(6).toString('hex')}`
  // 归哪个项目:**手机自己选的那个**(它顶栏上写着,所以不会有意外)。
  // 未知 id 一律不认 —— 同 `dirForRequest` 立的规矩,网络那头给的东西不能凭空造出一个项目。
  // 手机停在「全部」时给不出具体项目 ⇒ 落到**日常工作台**(它本来就是那个兜底的地方),
  // 而手机上那句提示会直说落在哪儿。
  const reg = listProjects()
  const known = want && reg.projects.some((p) => p.id === want) ? want : ''
  const general = reg.projects.find((p) => p.kind === 'general')?.id
  const projectId = known || general || currentProjectId()
  const projectName = reg.projects.find((p) => p.id === projectId)?.name ?? projectId
  const stub: TabStub = {
    id,
    projectId,
    createdAt: new Date().toISOString(),
    ...(opts.title ? { title: opts.title } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.past ? { sessionId: opts.past.sessionId, past: opts.past } : {})
  }
  if (opts.pinTitle && opts.title) pinTitle(id)

  // 两条路都要登记进 `recent` —— 它管的是"落盘之前手机能不能打开它",和走哪条路无关。
  recent.set(id, {
    projectId,
    projectName,
    ...(opts.title ? { title: opts.title } : {}),
    ...(opts.past ? { sessionId: opts.past.sessionId, past: opts.past } : {})
  })
  if (recent.size > MAX_PENDING * 2) recent.delete(recent.keys().next().value as string)

  if (BrowserWindow.getAllWindows().some((w) => !w.isDestroyed())) {
    broadcast(CH.agent.tabCreated, { ...stub, ...(opts.activate ? { activate: true } : {}) })
  } else {
    save([...load(), stub])
  }
  return { id, projectId, projectName }
}

/**
 * 刚开出来但**渲染层还没落盘**的那些。
 *
 * 为什么需要它:`tabs[]` 只有渲染层能写,而它是去抖落盘的 —— 手机点完「新对话」到那条 tab
 * 出现在 `selena-state.json` 里,中间有几百毫秒;没有窗口时更是**永远不会**出现。
 * 而手机点完就要立刻打开它。少了这张表,那一下就是一句"这段对话已经不在了"(e2e 抓到的)。
 *
 * 只在内存里、只留最近几条 —— 它的寿命只需要覆盖"落盘之前"那一小段,落了盘就划掉
 * (`noteTabsLanded`)。重启之后靠盘上的存根顶上(见 `recentRemoteTab`)。
 */
const recent = new Map<string, Omit<UnclaimedTab, 'createdAt'>>()

/** 一段还没落进 `tabs[]` 的手机对话。`createdAt` 只有盘上存根那一路有。 */
export interface UnclaimedTab {
  projectId: string
  projectName: string
  sessionId?: string
  createdAt?: string
  title?: string
  past?: TabPast
}

/**
 * 这些 id 已经在 `tabs[]` 里了 —— 从内存表里划掉,往后以 `tabs[]` 为准。
 *
 * 不划的话,这段在**电脑上**被关掉之后,这张表还说它在:手机上从历史里再点它,接到的是一个电脑上
 * 已经没有的标签页,说的话在电脑上看不见。跟着 `store:save` 调(store-ipc.ts)。
 */
export function noteTabsLanded(ids: readonly string[]): void {
  for (const id of ids) recent.delete(id)
}

/**
 * 接着这段历史会话的那条 tab(没有就是 `null`)。手机上再点同一段历史时回到它,不另开一条 ——
 * 同一个会话被两条标签页各自 resume,两边的历史就此分叉。口径同桌面的 `openHistorySession`。
 */
export function tabForSession(sessionId: string): { id: string; projectId: string; projectName: string } | null {
  const tab = loadState().tabs.find((t) => (pendingTabMeta(t.id)?.sessionId ?? t.sessionId) === sessionId && !closing.has(t.id))
  if (tab) return { id: tab.id, projectId: tab.projectId, projectName: projectNameOf(tab.projectId) }
  for (const id of pendingTabIds()) {
    const t = recentRemoteTab(id)
    if (t?.sessionId === sessionId) return { id, projectId: t.projectId, projectName: t.projectName }
  }
  return null
}

/**
 * 这段是不是手机开出来、还没落进 `tabs[]` 的。先查内存表,再查**盘上的存根**:
 * Mac 重启之后、窗口开起来之前,内存表是空的,而存根还躺在 `remote-tabs.json` 里 ——
 * 只查内存的话,这段对话在手机上就成了"已经不在了"(2026-12-10)。
 */
export function recentRemoteTab(id: string): UnclaimedTab | null {
  const stub = load().find((s) => s.id === id)
  const r = recent.get(id)
  if (!stub && !r) return null
  return {
    projectId: r?.projectId ?? stub?.projectId ?? '',
    projectName: r?.projectName ?? projectNameOf(stub?.projectId ?? ''),
    ...((stub?.sessionId ?? r?.sessionId) ? { sessionId: stub?.sessionId ?? r?.sessionId } : {}),
    ...(stub?.createdAt ? { createdAt: stub.createdAt } : {}),
    ...((stub?.title ?? r?.title) ? { title: stub?.title ?? r?.title } : {}),
    ...((stub?.past ?? r?.past) ? { past: stub?.past ?? r?.past } : {})
  }
}

/** 盘上那批还没认领的存根(手机列表要列出它们 —— 不列的话,人一离开会话页就再也找不回来)。 */
export function unclaimedRemoteTabIds(): string[] {
  return load().map((s) => s.id)
}

function projectNameOf(projectId: string): string {
  return listProjects().projects.find((p) => p.id === projectId)?.name ?? projectId
}

/** 渲染层不在的时候,main 代收的那几个 tab 字段。 */
export interface TabMetaPatch {
  sessionId?: string
  title?: string
}

/**
 * 一段对话拿到了会话 id / 智能标题 —— 渲染层不在的时候,main 得自己记下来(`session`/`title`
 * 事件那会儿没人往 `tabs[]` 写)。不记的话:会话一被回收,这段就接不回上文;标题永远是第一句话
 * (2026-12-10)。按 tab 的来路分三处:
 *
 *  · **手机新开、还没落进 `tabs[]`**(有存根)⇒ 记进存根,认领时一起带走;
 *  · **`tabs[]` 里本来就有、此刻没窗口**(典型:桌面上建的空 tab,关了窗口从手机说第一句)⇒
 *    记进 `remote-tab-meta.json`,开窗时 `takePendingTabMeta` 认领;
 *  · 有窗口 ⇒ 什么都不落盘,渲染层自己收事件。
 *
 * `recent` 那张内存表跟着更新 sessionId(只要它认得这个 id)。
 */
export function noteRemoteTabMeta(id: string, patch: TabMetaPatch): void {
  const sessionId = patch.sessionId || undefined
  const title = patch.title || undefined
  if (!sessionId && !title) return
  const r = recent.get(id)
  if (r && sessionId && r.sessionId !== sessionId) recent.set(id, { ...r, sessionId })
  const list = load()
  const i = list.findIndex((s) => s.id === id)
  if (i >= 0) {
    const cur = list[i]
    const next = { ...cur, ...(sessionId ? { sessionId } : {}), ...(title ? { title } : {}) } as TabStub
    if (cur?.sessionId !== next.sessionId || cur?.title !== next.title) save(list.map((s, j) => (j === i ? next : s)))
    return
  }
  if (BrowserWindow.getAllWindows().some((w) => !w.isDestroyed())) return
  // 只认 `tabs[]` 里**确有其人**的:秘书 / 不认识的 runId 不许占名额。和 `tabs[]` 一样的字段
  // 不记(回到那个值就划掉)—— 没变就没什么可认领的。
  const tab = loadState().tabs.find((t) => t.id === id)
  if (!tab) return
  const notes = loadMeta()
  const cur = notes.find((n) => n.id === id)
  const next: TabMetaNote = { id, ...(cur?.sessionId ? { sessionId: cur.sessionId } : {}), ...(cur?.title ? { title: cur.title } : {}) }
  if (sessionId) {
    if (sessionId === tab.sessionId) delete next.sessionId
    else next.sessionId = sessionId
  }
  if (title) {
    if (title === tab.title) delete next.title
    else next.title = title
  }
  if (cur?.sessionId === next.sessionId && cur?.title === next.title) return
  const rest = notes.filter((n) => n.id !== id)
  saveMeta(next.sessionId || next.title ? [...rest, next] : rest)
}

/** `tabs[]` 里已有的 tab 在没窗口时换上的会话 id / 标题。一段对话一条(按字段合并)。 */
export interface TabMetaNote extends TabMetaPatch {
  id: string
}

/** 只记 `tabs[]` 里确有其人的,所以名额可以比存根宽 —— 挤掉一条真的就是那段又接不上了。 */
const MAX_META = 50

function metaFile(): string {
  return join(app.getPath('userData'), 'remote-tab-meta.json')
}

function coerceMeta(raw: unknown): TabMetaNote[] {
  if (!Array.isArray(raw)) return []
  const out: TabMetaNote[] = []
  for (const x of raw) {
    if (!x || typeof x !== 'object') continue
    const o = x as Record<string, unknown>
    if (typeof o['id'] !== 'string' || !o['id']) continue
    const sessionId = typeof o['sessionId'] === 'string' && o['sessionId'] ? o['sessionId'] : undefined
    const title = typeof o['title'] === 'string' && o['title'] ? o['title'] : undefined
    if (sessionId || title) out.push({ id: o['id'], ...(sessionId ? { sessionId } : {}), ...(title ? { title } : {}) })
  }
  return out.slice(-MAX_META)
}

let metaCache: TabMetaNote[] | null = null
const metaWriter = createWriter(metaFile, () => metaCache ?? [])

function loadMeta(): TabMetaNote[] {
  metaCache ??= readJson(metaFile(), coerceMeta)
  return metaCache
}

function saveMeta(list: TabMetaNote[]): void {
  metaCache = list.slice(-MAX_META)
  metaWriter.schedule()
}

/**
 * 这段对话没窗口时换上、还没被渲染层认领的会话 id / 标题(**只看不取**)。手机那几条路用:
 * 它比 `tabs[]` 那条新(`tabs[]` 是窗口关掉之前落的盘)。
 */
export function pendingTabMeta(id: string): TabMetaPatch | undefined {
  const n = loadMeta().find((s) => s.id === id)
  return n ? { ...(n.sessionId ? { sessionId: n.sessionId } : {}), ...(n.title ? { title: n.title } : {}) } : undefined
}

/** 窗口起来时认领一次(取走即清,同 `takePendingTabs`)。 */
export function takePendingTabMeta(): TabMetaNote[] {
  const list = loadMeta()
  if (list.length) saveMeta([])
  return list
}

/** 这一批 id 此刻都"是真的",只是还没落进 `tabs[]` —— `tab-log.ts` 的 GC 扫日志目录时
 *  要把它们当成"活的"排除掉,否则会把刚开出来的对话当孤儿文件删掉。**盘上的存根也算**:
 *  重启之后内存表是空的,只认它的话,开窗后第一次落盘就把没认领那几段的日志删了。 */
export function pendingTabIds(): ReadonlySet<string> {
  return new Set([...recent.keys(), ...load().map((s) => s.id)])
}

/** 窗口起来时认领一次(取走即清 —— 认领两遍就是同一段对话出现两条)。 */
export function takePendingTabs(): TabStub[] {
  const list = load()
  if (list.length) save([])
  return list
}

/**
 * 手机上按下 `×` 之后、`tabs[]` 里还留着的那些。
 *
 * 为什么要这张内存表:关这一下是**两半**的事 —— 渲染层把它从 `tabs[]` 里去掉(只有它写得动
 * 那个 blob),main 把 SDK 子进程 `end()` 掉。而渲染层落盘是去抖的、没窗口时压根不落,
 * 手机的列表(`listChats`)读的偏偏就是盘上那份。少了这张表,手机上关掉一段、下一次刷新
 * 它原样回来 —— 而人只会认为"关不掉"。
 *
 * 它**只活到那条 tab 真的从 `tabs[]` 里消失为止**(`pruneClosingTabs`),不做持久化:
 * 进程重启之后盘上那份已经是渲染层认领过的结果了。
 */
const closing = new Set<string>()

export function isTabClosing(id: string): boolean {
  return closing.has(id)
}

/** `tabs[]` 里已经没有的,从表里划掉 —— 那一半落实了,这张表就没有理由再拦着谁。 */
export function pruneClosingTabs(liveIds: ReadonlySet<string>): void {
  for (const id of [...closing]) if (!liveIds.has(id)) closing.delete(id)
}

/**
 * 关掉一段对话(手机上那颗 `×`,等同电脑上关标签页)。
 *
 * 两条路和 `createRemoteTab` **对称**:有窗口就广播、让渲染层走它自己那条 `closeTab`
 * (那儿还管着预览视图的销毁、以及"一个项目至少留一条 tab");没窗口就攒进 sidecar,
 * 等下次开机认领。
 *
 * ⚠️ SDK 会话**两条路都要关**,而且在这儿关:有窗口那条路渲染层随后也会调一次
 * `closeSession`(幂等,`sessions.get` 拿不到就什么都不做),而没窗口那条路除了这儿
 * 没有别人会关 —— 漏了它就是一个在后台一直挂着的子进程。
 */
export function closeRemoteTab(id: string): void {
  closing.add(id)
  recent.delete(id)
  unpinTitle(id)
  // 还没认领的存根一并划掉:不划的话下次开窗它被认领回来,关掉的那段原样又出现在标签条上
  // (`adoptClosedTabs` 只过滤 `tabs[]` 里的,管不到存根)。
  const stubs = load()
  if (stubs.some((s) => s.id === id)) save(stubs.filter((s) => s.id !== id))
  if (BrowserWindow.getAllWindows().some((w) => !w.isDestroyed())) {
    broadcast(CH.agent.tabClosed, { id })
  } else {
    saveClosed([...loadClosed().filter((x) => x !== id), id])
  }
}

/** 窗口起来时认领一次(取走即清,同 `takePendingTabs`)。 */
export function takeClosedTabs(): string[] {
  const list = loadClosed()
  if (list.length) saveClosed([])
  return list
}
