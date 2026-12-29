// 手机上的主对话:列出有哪些对话、打开一段、说一句。
//
// **历史怎么来的**(这是这个文件的全部难点):四个来源各有空档 ——
//  · 问渲染层最准,但要求有活着的窗口(而"关窗远程照常工作"正是第 4 期立起来的);
//  · 磁盘上的冷底稿(tab-cold.ts) 不要窗口、不要新 IPC,但它只写到**最后一次 `store:save`** 为止,
//    正在流式输出的那一轮只有第一个 token 在盘上;
//  · 内存事件环对活着的会话零延迟,但从会话开始才有;
//  · CLI 的 JSONL 是**模型**的记录不是 UI 日志,没有 notice/小结。
//
// 取「**磁盘冷底稿 + 环里的热尾巴**」,接缝用 `store:save` 当**水位线**(见 fanout 的
// `noteStateSaved`)—— 渲染层的日志只有那一个入口能到 main,所以这个数是确定的,不用猜。
//
// ⚠️ `pushEvent` **不幂等**(同一条放两遍会多一行),所以不能"多接一点保险"。环够不到水位线
// 时返回 `gap: true`,由界面**在时间线里明说**「有一小段实时内容没能补上」——
// 本仓在"静默的空"上栽过三次(消息扫描的 lark-error、日程同步的 hasPayload、插件读不到会议室名)。

import { coerceAgentMode, coerceEffortChoice, DEFAULT_EFFORT_CHOICE, DEFAULT_MODE, effortToWire } from '../shared/agent-choices'
import {
  coldIndexForLastLines,
  linesFromLog,
  MAX_LINES,
  pushEvent,
  stripRawHunks,
  type ChatSummary,
  type Line
} from '../shared/chat-lines'
import { CHAT_MORE_PAGE, type ChatOptions, type PhoneProjectsReply } from '../shared/remote'
import { engineModes, modeForEngine } from '../shared/engines'
import { LOCAL_CLAUDE_HARNESS_ID, type HarnessRuntime } from '../shared/harness'
import { backlogSince, stateSavedOnce, stateWatermark } from './fanout'
import { noteSessionFilesFromLines } from './session-files'
import { isRunBusy } from './run-busy'
import { runSuggestion } from './run-suggestion'
import { runContext } from './run-context'
import { isAllowAll, setAllowAll } from './session-allow-all'
import {
  closeRemoteTab,
  isTabClosing,
  pendingTabMeta,
  pruneClosingTabs,
  recentRemoteTab,
  unclaimedRemoteTabIds,
  type UnclaimedTab
} from './phone-tabs'
import { pendingTabOptionsFor } from './phone-tab-options'
import { tabLog } from './tab-log'
import { loadState } from './store'
import { coldLog } from './tab-cold'
import type { ImageInput, ModelChoice } from '../shared/agent'
import type { TabLayer } from '../shared/store'
import type { TabRunOptions } from './agent-ipc'
import { CH } from '../shared/api/channels'

// 这两个形状 2026-10-09 搬去了 `shared/remote-proto.ts`(那张表同时喂 TS 和 Swift 两边的
// 生成器)。字段上那些 ⚠️ 全在那边,别在这儿再写一遍 —— 两份注释漂移比没注释更坏。
import type { EarlierChat, OpenedChat } from '../shared/remote-proto'
export type { EarlierChat, OpenedChat }

/**
 * **服务端产出的**那一份 —— 比线上契约**更严**:`seq` 必填。
 *
 * 为什么两边不一样,而且这个差必须留着:
 *   · 读的那一头(手机 / Swift)`seq` 是**可选**的 —— 新客户端连上一台没升级的电脑时它真的
 *     会缺。按必填解的结果是整条响应解不出来、一屏空白,而不是一句"版本太老"。
 *   · 写的这一头**没有任何借口不给**。`pushEvent` 不幂等,而 `chat.open` 的响应和 WS 上的
 *     实时/补齐是两股各自到达的流;没有这个共同坐标,同一条事件会被折两遍 —— 表现是
 *     "我问的那句显示了两遍"。秘书那一屏 2026-08-04 栽过一次,主对话 2026-08-19 又栽一次。
 *     少写一处 `seq` 就复发,而且**不报错**,所以这道约束必须由 tsc 在这个文件里盯着。
 */
type ServedChat = OpenedChat & Required<Pick<OpenedChat, 'seq'>>

/**
 * 打开一段对话时先给多少条冷底稿(按日志条目数)。
 *
 * 取 `MAX_LINES` 是让"第一屏"和手机那边的行上限对齐 —— 日志条目 ≥ 行数(有些条目不画成
 * 一行),所以转出来的行数一定不超过那个上限,`pushEvent` 的 trim 不会在打开的那一刻就
 * 把开头砍掉(砍了的话游标指的位置和屏幕上最早那一行就对不上了)。
 */
const FIRST_PAGE = MAX_LINES
/** 往前翻一页给多少条 —— 手机那颗按钮上写的是同一个数(所以它在协议里,不在这儿)。 */
const MORE_PAGE = CHAT_MORE_PAGE

/**
 * 一条 tab 上的档位;老存档里字段可能缺,逐个兜底成和 `emptyTab` 一样的默认值。
 * `allowAll` 不从 tab 读 —— 它不在 `tabs[]` 里,真值在 session-allow-all.ts(重启清零)。
 */
function optionsOf(tabId: string, tab: { model?: unknown; effort?: unknown; mode?: unknown }, runtime?: HarnessRuntime): ChatOptions {
  // 没窗口时手机上改过的档位还在 phone-tab-options 的存根里(`tabs[]` 那条是旧的)——
  // 不盖上去的话,改完退出去再点进来,胶囊又显示回旧档位(而发下去的是新档,见 runOptionsOfTab)。
  const pending = pendingTabOptionsFor(tabId)
  const model = pending?.model ?? tab.model
  const mode = pending?.mode ?? coerceAgentMode(tab.mode) ?? DEFAULT_MODE
  return {
    model: typeof model === 'string' ? model : '',
    effort: pending?.effort ?? coerceEffortChoice(tab.effort) ?? DEFAULT_EFFORT_CHOICE,
    // 显示实际会跑的那档:标签上存着「智能」、对话却在 Codex 上时,建会话那一刻会降到「放手做」。
    mode: runtime ? modeForEngine(runtime, mode) : mode,
    allowAll: isAllowAll(tabId)
  }
}

/**
 * 一条 tab 在手机上显示的标题。**列表和会话页只此一份** —— 原来两边各写一个兜底:列表退到第一句话、
 * 会话页退到「新对话」,于是同一段对话在列表里叫 A、点进去叫「新对话」(2026-12-09 用户实测)。
 *
 * 标题可能还没生成(CLI 异步落盘;远程那条要等主进程的标题轮询),那就拿第一句话顶上。
 */
export function titleOf(tab: { title?: unknown; log?: unknown }): string {
  if (typeof tab.title === 'string' && tab.title) return tab.title
  const log = Array.isArray(tab.log) ? tab.log : []
  const first = log.find((x) => (x as { kind?: string } | null)?.kind === 'user') as { text?: unknown } | undefined
  return (typeof first?.text === 'string' ? first.text.slice(0, 24) : '') || '新对话'
}

/**
 * 手机那几条路眼里的「一条 tab」:`tabs[]` 里那条(配上 tab-cold 里它的冷底稿),或者一条还没
 * 认领的存根。
 */
interface ChatTab {
  id: string
  projectId: string
  title?: string | null
  sessionId?: string | null
  createdAt?: string
  log: unknown[]
  model?: unknown
  effort?: unknown
  mode?: unknown
  layer?: TabLayer
  /** 是存根变出来的(从没进过 `tabs[]`)。 */
  stub?: true
}

/**
 * 按 id 找手机要的那条 tab。**手机这一侧所有的路都走这儿**,两件事只在这里做一次:
 *  · `tabs[]` 里有 ⇒ 把没窗口时 main 代收的 sessionId / 标题(`pendingTabMeta`)盖上去 ——
 *    `tabs[]` 是关窗前落的盘,那之后换的会话 / 生成的标题都不在里面;
 *  · `tabs[]` 里没有 ⇒ 认还没认领的存根(内存表 + 盘上的,见 `recentRemoteTab`):重启之后
 *    窗口开起来之前,手机开的那几段只存在于这儿。
 */
function findChatTab(tabs: readonly TabMeta[], id: string): ChatTab | undefined {
  const tab = tabs.find((t) => t.id === id)
  if (tab) return withMeta(tab)
  const stub = recentRemoteTab(id)
  return stub ? stubTab(id, stub) : undefined
}

/** `tabs[]` 里那一条(不带日志 —— 日志在 tab-cold)。 */
type TabMeta = Omit<ChatTab, 'log' | 'stub'>

/** 冷底稿在这里挂上:**手机这一侧读日志只有这一个入口**(列表、打开、往前翻都经过它)。 */
function withMeta(tab: TabMeta): ChatTab {
  const meta = pendingTabMeta(tab.id)
  return { ...tab, log: coldLog(tab.id), ...(meta ?? {}) }
}

function stubTab(id: string, s: UnclaimedTab): ChatTab {
  return {
    id,
    projectId: s.projectId,
    log: [],
    stub: true,
    ...(s.title ? { title: s.title } : {}),
    ...(s.sessionId ? { sessionId: s.sessionId } : {}),
    ...(s.createdAt ? { createdAt: s.createdAt } : {})
  }
}

/** 一句话的摘要,给列表当副标题。 */
function previewOf(lines: Line[]): string {
  const last = lines[lines.length - 1]
  if (!last) return ''
  const who = last.who === 'me' ? '你:' : last.who === 'her' ? '' : ''
  return `${who}${last.text}`.replace(/\s+/g, ' ').slice(0, 60)
}

/**
 * 手机顶栏那个项目下拉。
 *
 * ⚠️ **它只决定手机自己看哪个**,不改电脑那边的当前项目(2026-08-03 用户拍板)——
 * 你人在电脑前时,手机上一点就把桌面的项目切走是很吓人的;而你不在电脑前时,切不切桌面
 * 对你没区别。`current` 只是个默认选中项,不是"切过去了"。
 */
export async function listProjectsForPhone(): Promise<PhoneProjectsReply> {
  const { listProjects, currentProjectId, openProjectIds } = await import('./projects')
  const { countSessionsAt } = await import('./session-repo')
  const reg = listProjects()
  // ⚠️ 逐个项目**并发**问,而不是顺着 for 里 await:远程项目那一支每个都要过一趟隧道
  //    (~30ms),串起来的话八个项目就是 240ms 挂在手机每一次刷新上。
  const counts = await Promise.all(
    reg.projects.map(async (p) => {
      try {
        // ⚠️ `ifLive`:这是**枚举**(手机每次刷新都会来一趟),没有活连接就当即算读不到,
        //    绝不为了数一个数字去把睡着的引擎叫起来 —— 那趟 ssh + pollHealth 是 ~12 秒,
        //    而手机端 `ask` 的预算只有 10 秒(2026-08-26 用户实测:整份列表红成「等超时了」)。
        return await countSessionsAt(p.dir, { ifLive: true })
      } catch {
        // 那台引擎读不到。⚠️ 回 **null** 而不是 0 —— 手机那边把 null 显示成「? 段」,
        //    因为「读不到」和「一段都没聊过」在一个数字上根本分不开(0 就是在替它说谎)。
        return null
      }
    })
  )
  return {
    projects: reg.projects.map((p, i) => ({
      id: p.id,
      name: p.name,
      general: p.kind === 'general',
      // 绑在哪台引擎上(H6)。⚠️ **默认值在这儿兜**:老项目记录里根本没有这个字段
      // (`harnessId?`),而"没绑过 = 就地那台"这条规矩只该有一份 —— 让手机自己 `?? 'local'`
      //  的话,那份默认迟早和这边分叉,表现成"手机上说它在 colima,电脑上说在本机"。
      harnessId: p.harnessId ?? LOCAL_CLAUDE_HARNESS_ID,
      // ⚠️ **数的是这个项目真实的会话总量**(磁盘上的 `<id>.jsonl`),不是"电脑上开着几个
      //    标签页"。原来是后者,而那个数在用户眼里就是错的:一个项目 231 段会话,下拉里
      //    写着「3 段」(2026-08-04 用户实测报的)。开着的标签页是总量里的一小撮,
      //    而这一栏回答的是"这个项目里有多少东西",不是"我现在开着几个"。
      // ⚠️ 数在**哪台机器**上数,由 `countSessionsAt` 按项目路径分流(§5.6 / B4.5):
      //    远程项目的 jsonl 在 VM 里,在这台 mac 上数永远是 0。
      chats: counts[i]
    })),
    current: currentProjectId(),
    // 标签条上那几个。⚠️ **只过一遍注册表,不排序** —— 顺序是渲染层给的(= 条上的顺序),
    // 在这儿按别的规矩重排就等于把"用户眼里的排布"换掉了。`?? undefined` 把"还没被告知"
    // 原样传下去,手机据此退回全量平铺(见 PhoneProjectsReply.open)。
    open: openProjectIds()?.filter((id) => reg.projects.some((p) => p.id === id))
  }
}

export async function listChats(): Promise<ChatSummary[]> {
  const st = loadState()
  // 项目名要现查:手机是**平列表**(所有项目混在一起),而电脑上的标签条只显示当前项目
  // 那几条 —— 不说项目名的话,手机上点开一段别的项目的对话,回电脑会发现"打不开"。
  const { listProjects, currentProjectId } = await import('./projects')
  const { mtimesAt } = await import('./session-repo')
  const projects = listProjects().projects
  const names = new Map(projects.map((p) => [p.id, p.name]))
  const cur = currentProjectId()
  const liveIds = new Set(st.tabs.map((t) => t.id))
  // `tabs[]` 那批(盖上没窗口时代收的标题 / 会话) + 还没认领的存根。后者不列的话,重启之后
  // 手机上开的那几段一离开会话页就再也找不回来了(窗口开起来之前它们不在 `tabs[]` 里)。
  const tabs: ChatTab[] = [
    ...st.tabs.map(withMeta),
    ...unclaimedRemoteTabIds()
      .filter((id) => !liveIds.has(id))
      .flatMap((id) => {
        const s = recentRemoteTab(id)
        return s ? [stubTab(id, s)] : []
      })
  ]

  // 「最后什么时候动过」—— 时间来自会话记录文件的 mtime(`PersistedTab` 里只有建出来那一刻的
  // `createdAt`,没有"最后动过"的时间;前者是下面那条兜底)。
  // 按项目分批 stat:每个项目的记录在自己那个目录里,而一个 tab 的 sessionId 只可能在
  // 它自己项目的目录下。刚开出来、还没落盘的那段拿不到时间 —— 那就不给,界面上不显示,
  // 而不是拿 Date.now() 编一个"刚刚"。
  // ⚠️ 时间在**哪台机器**上 stat,由 `mtimesAt` 按项目路径分流(§5.6 / B4.5):远程项目的
  //    jsonl 在 VM 里,在这台 mac 上 stat 永远失败 ⇒ 那些对话在手机列表里一行时间都没有。
  //    某台引擎够不着时**只丢它那一批**(catch 在每一支里),别让一台离线的机器把整份列表的
  //    时间清空 —— 时间没了列表就退化成 tabs[] 的摆放顺序,而人在手机上找的几乎总是"刚才那段"。
  // ⚠️ 逐项目**并发**,不是顺着 for 里 await:每一支的代价是"那台引擎的往返",串起来就是
  //    各项目之和。远程那支慢的时候(隧道刚建、引擎在忙)总耗时会直接撞穿手机端 `ask` 的
  //    10 秒预算,而并发版本的总耗时是**最慢那一支**。
  // ⚠️ `ifLive` 同上:列表是枚举,不许把睡着的引擎叫起来。
  const at = new Map<string, number>()
  await Promise.all(
    projects.map(async (p) => {
      const ids = tabs.filter((t) => t.projectId === p.id && t.sessionId).map((t) => t.sessionId as string)
      if (ids.length === 0) return
      try {
        for (const [id, ms] of await mtimesAt(p.dir, ids, { ifLive: true })) at.set(id, ms)
      } catch (e) {
        console.error(`[remote-chat] 「${p.name}」的会话时间读不到:${e instanceof Error ? e.message : String(e)}`)
      }
    })
  )

  // 手机上刚关掉、渲染层还没落实的那些不出现在列表里。**放在这儿而不是让手机自己记**:
  // 手机每次冷启动都是一个新的 browsing context(PWA 从主屏图标进来就是),它记不住
  // "我刚才关过谁";而没有窗口时那条 tab 会在盘上一直留到下次开机(见 phone-tabs.ts)。
  pruneClosingTabs(liveIds)

  const out = tabs.filter((t) => !isTabClosing(t.id)).map((t) => {
    const log = Array.isArray(t.log) ? t.log : []
    // ⚠️ **列表只算尾巴,不跑整份日志。** 以前这里对每个 tab 都 `linesFromLog(整份)`,
    //    只为取一行摘要 —— 几十段对话 × 每段几百条,白算一遍。详情等你点进去再拉
    //    (`chat.open`),那才是需要完整时间线的地方。
    // 存根没有冷底稿,摘要 / 条数只能从 main 的权威日志里拿(最多十条,读一次盘)。
    const logged = t.stub ? (tabLog(t.id)?.lines ?? []) : null
    const lines = logged ? logged.slice(-6) : linesFromLog(log.slice(-6))
    return {
      id: t.id,
      // 标题还没生成就拿第一句话顶上 —— 和会话页同一份(见 titleOf)。
      title: titleOf(t),
      projectId: t.projectId,
      // 认不出来的(空 projectId、或指向已移出的项目)也要**看得见** —— 那些往往正是
      // 你在找的老对话。给个说得过去的名字,而不是让它从列表里消失。
      projectName: names.get(t.projectId) || t.projectId || '未归类',
      current: t.projectId === cur,
      preview: previewOf(lines),
      count: logged ? logged.length : log.length,
      // 会话文件还没落盘(刚建出来,一条消息都没发完)时 `at.get` 拿不到 mtime ——
      // 落到 `createdAt`(建出来那一刻),而不是 0:0 会被手机端排序算法当成
      // "不知道",一条全新的对话反而排到最后面,还得靠相邻冒泡+5分钟迟滞慢慢爬回来
      // (2026-10-18 用户实测:新建的会话没有排在最上面)。两边都没有才真的是 0。
      at: (t.sessionId && at.get(t.sessionId)) || (t.createdAt && Date.parse(t.createdAt)) || 0,
      ...(isAllowAll(t.id) ? { allowAll: true as const } : {})
    }
  })
  // 电脑此刻停在的那个项目排前面 —— 那是你最可能想接着聊的,也是回电脑上一眼能看见的。
  // 每一组里再按**最后动过的时间**新的在前(没有时间的排最后):手机上你找的几乎总是
  // 刚才那段,而 `tabs[]` 的顺序是标签条的摆放顺序,和"最近"没关系。
  const byTime = (a: ChatSummary, b: ChatSummary): number => b.at - a.at
  return [...out.filter((c) => c.current).sort(byTime), ...out.filter((c) => !c.current).sort(byTime)]
}

/**
 * **历史会话** —— `~/.claude/projects` 里那些,不是 `chat.list` 给的“电脑上开着的标签页”。
 *
 * 这两件事我一开始搞混了(用户实测:新建的能看到、历史很多看不到)。桌面上它们本来也是
 * 两个地方:标签条 vs 左侧的「历史」。手机上混成一份只会更糊涂,所以分成两个 op、两节列表。
 *
 * 每个项目各自 listSessions(它按 cwd 分目录),合起来按时间排。
 *
 * `projectId` 给了就**只翻那一个**(手机顶栏选了某个项目)。⚠️ 这条筛必须在这儿,不能让
 * 手机拿全部再自己筛:分页是按条数给的,而某个项目可能占了最近的绝大多数(实测:一个项目
 * 227 段,另两个各二十来段)—— 前 30 条里可能只有 3 条属于你选的那个,屏幕上就只有 3 条,
 * 点「再翻」也几乎不动。顺带它还快得多:只扫一个目录,不是全部。
 */
export async function listHistory(
  limit = 30,
  projectId?: string
): Promise<Array<{ id: string; title: string; projectId: string; projectName: string; at: number }>> {
  const { listProjects } = await import('./projects')
  const { listProjectSessions } = await import('./agent')
  const out: Array<{ id: string; title: string; projectId: string; projectName: string; at: number }> = []
  // 认不出的 projectId 一律当「全部」—— 那只是没筛,不是错误(而"筛出个空列表"会被读成
  // "这个项目没有历史",那是假话)。
  const all = listProjects().projects
  const scope = projectId ? all.filter((p) => p.id === projectId) : all
  const targets = scope.length > 0 ? scope : all
  // ⚠️ **只有点定了某个项目才允许把引擎叫起来。** 全部项目那一趟是扇出扫描:里面每一台
  //    离线引擎都要白等一次 ssh + pollHealth(~12 秒),两台就已经超过手机端 `askSlow`
  //    之外那些 10 秒的口子,并且把这一屏历史整体拖红(2026-08-26 用户实测的正是这条路)。
  //    而顶栏点了某个项目 = 明确说"我要看这个",那一趟等得起(60 秒预算),失败也有冷却兜着。
  const opts = { ifLive: !projectId }
  // ⚠️ 逐项目**并发**:串行时总耗时是各项目之和,一台慢引擎就能把整屏拖超时;并发之后
  //    总耗时是最慢那一支。项目之间没有任何顺序依赖(下面统一按时间排)。
  const per = await Promise.all(
    targets.map(async (p) => {
      try {
        // ⚠️ 每个项目都要按**总数**去取,不能各取 limit/3 —— 历史是按时间混排的,
        //    某个项目可能占了最近的绝大多数(实测:一个项目 227 段,另两个各二十来段)。
        // ⚠️ `error` 在时 `sessions` 一定是空的,这里**照旧跳过**(不给手机报错):同一次翻页
        //    里别的项目可能好着,让一台连不上的引擎把整份历史清空是更坏的结果。桌面侧栏那边
        //    会把这句话说出口(它一次只看一个项目)。
        return (await listProjectSessions(p.dir, limit, opts)).sessions.map((s) => ({
          id: s.id,
          title: s.title || '(没有标题)',
          projectId: p.id,
          projectName: p.name,
          at: s.mtime
        }))
      } catch {
        // 某个项目的目录读不了,不该让整份历史空掉 —— 跳过它,别的照给。
        return []
      }
    })
  )
  for (const rows of per) out.push(...rows)
  // 新的在前。**分页**而不是写死上限:一个项目就可能有两百多段,砍到 30 等于"看不到历史"
  //(用户实测)。手机上按 30 一屏往下翻。
  return out.sort((a, b) => b.at - a.at).slice(0, limit)
}

/**
 * 打开一段历史会话:**只读**。
 *
 * 要接着聊得回电脑上点「继续」—— 手机上刻意不给 resume:那会在这台机器上起一段新会话、
 * 却没有对应的 tab 落在 `tabs[]` 里(那个 blob 只有渲染层能写),于是它在电脑上看不见也
 * 关不掉。等第 6 期把日志搬进 sidecar 之后再说。
 */
export async function openSession(sessionId: string): Promise<ServedChat> {
  // ⚠️ 那份 jsonl 在**跑这段会话的那台机器**上。原来这里直读本机盘 ⇒ 远程项目的每一段历史
  //    在手机上都是一句「这段历史读不出来了(记录可能已经不在)」,而记录就在 VM 里躺着。
  //    手上只有 sessionId,所以先找归属项目(见 projectDirForSession 的代价说明)。
  const { projectDirForSession, transcriptAt } = await import('./session-repo')
  const dir = await projectDirForSession(sessionId)
  if (!dir) throw new Error('这段历史读不出来了(记录可能已经不在)。')
  // `transcriptAt` 读不到那台引擎时**抛**,那句话原样递给手机(含引擎名和修法)——
  // 别在这儿翻译成「记录可能已经不在」:那是在替一台够不着的机器说话。
  const items = await transcriptAt(dir, sessionId)
  if (!items || items.length === 0) throw new Error('这段历史读不出来了(记录可能已经不在)。')
  const from = Math.max(0, items.length - FIRST_PAGE)
  const lines = stripRawHunks(linesFromLog(items.slice(from) as unknown[]))
  // 这一段里的文件行,手机点得开 —— 见 openChat 里同一句上面的理由。
  noteSessionFilesFromLines(lines)
  // 历史是**只读快照**,不接实时(它的 id 是 sessionId,事件的 `runId` 永远对不上)。`seq` 仍然
  // 给当下的环尾,让那道去重门在这条路上也有个不会误伤的坐标。
  // 项目名按目录认(手上只有 sessionId,归属项目是 projectDirForSession 刚找出来的那个目录)。
  const { listProjects } = await import('./projects')
  const projectName = listProjects().projects.find((p) => p.dir === dir)?.name
  return {
    id: sessionId,
    title: '历史',
    lines,
    gap: false,
    busy: false,
    cursor: from,
    seq: backlogSince(stateWatermark()).latest,
    ...(projectName ? { projectName } : {})
  }
}

/**
 * 再往前翻一页,**冷底稿**那一段(磁盘上原始的 `log`:主对话是 tab-cold.ts 里那份,历史会话是
 * CLI 的 JSONL)。游标是这个数组自己的下标。
 *
 * 游标一律夹回范围内:手机手上那份可能比磁盘旧(比如这段对话在电脑上被整理过)。
 * 越界当"前面没有了"处理,而不是报错 —— 那只是没得翻,不是坏了。
 */
function earlierFromCold(log: unknown[], cursor: number): EarlierChat {
  const to = Math.max(0, Math.min(cursor, log.length))
  const from = Math.max(0, to - MORE_PAGE)
  if (from >= to) return { lines: [], cursor: 0 }
  const lines = stripRawHunks(linesFromLog(log.slice(from, to)))
  // 翻出来的这些行里的文件也要点得开 —— 授权是按"画得出来的那些文件行"给的
  // (session-files.ts 那条不变式),不补这一句,老对话里的文件行就是看得见点不开。
  noteSessionFilesFromLines(lines)
  return { lines, cursor: from }
}

/**
 * 再往前翻一页。**纯读**,而且服务端不记任何状态 —— 手机把上一页的起点(`cursor`)连同它的
 * 空间标记(`isLogCursor`)一起还回来,这儿就取它前面那一段。
 *
 * 游标有两个互不相通的空间(方案 §7):
 *  · 日志 `Line[]` 自己的下标 —— `isLogCursor: true`,翻到底(`cursor <= 0`)之后**切回
 *    冷底稿**,接缝靠 `coldIndexForLastLines` **数**出来(条数和行数不是一回事,不能相减;
 *    原来那版 `coldLen - 日志行数` 偏大,实测重了 472 行,而 `pushEvent` 不幂等)。
 *  · 冷底稿(tab-cold.ts)自己的下标 —— `isLogCursor` 缺席或 `false`。
 *
 * ⚠️ **`cursor === 0 && isLogCursor` 这一跳是整条链的必经之路,不是边角情况。** 活跃对话
 *    第一页给的就是日志空间的游标,而日志只是整段对话的尾巴 —— 客户端必须在游标归零之后
 *    **再问一次**,才拿得到冷底稿里的会话开头。客户端那半边的判据见
 *    `ChatModel.swift` 的 `hasEarlierPages`(只看 `cursor > 0` 会让这一跳永远不发生,
 *    用户 2026-10-23 截图)。
 *
 * ⚠️ **该走哪条路只认调用方回传的 `isLogCursor`,不自己重新判断"日志这会儿是不是有效"。**
 *    第一版是后者 —— 结果是:日志翻到底切回冷底稿、拿到一个冷空间游标之后,下一次翻页请求
 *    如果还认"日志此刻仍然有效"就走日志分支,会把这个冷空间下标**当成日志 `Line[]` 下标**
 *    去切,轻则切出不相干的内容,重则正好切出**已经在第一屏显示过的那一截**(两个数组的
 *    下标大小没有任何关系,凑巧落在 `[0, logLen)` 范围内完全可能)—— 这正是
 *    `pushEvent` 不幂等要命的那种重复,而且不会自愈。`isLogCursor` 这个标记就是为了让
 *    "这个数属于哪个数组"这件事**不用猜**。
 *
 * **不要**试图把 `Line[]` 的下标换算回冷底稿的下标 —— 那是有损转换,换不回去。
 *
 * ⚠️ `earlierChat` 只有手机在用(`src/main/*.ts` 里除这个文件自己和测试外没有别的调用方),
 * 这是一处自包含的改动。
 *
 * @param history 打开的是历史会话(id 是 sessionId、日志在 CLI 的 JSONL 里),不是 tab —— 这条路
 *   读的是 CLI 的记录,和这份权威日志无关,**别误伤**。
 */
export async function earlierChat(id: string, cursor: number, history = false, isLogCursor = false): Promise<EarlierChat> {
  if (history) {
    // 同 openSession:记录在跑这段会话的机器上。找不到归属项目就当"前面没有了"
    // (往前翻不该因为这个报错),但**引擎够不着时照旧抛** —— 让那句话说出口。
    const { projectDirForSession, transcriptAt } = await import('./session-repo')
    const dir = await projectDirForSession(id)
    const log = dir ? ((await transcriptAt(dir, id)) ?? []) as unknown[] : []
    return { ...earlierFromCold(log, cursor), isLogCursor: false }
  }

  const tab = findChatTab(loadState().tabs, id)
  const cold = Array.isArray(tab?.log) ? tab.log : []

  if (!isLogCursor) return { ...earlierFromCold(cold, cursor), isLogCursor: false }

  const fromLog = tabLog(id)
  // 坑②的核对,和 openChat 同一道:冷底稿没有比日志记的 coldLen 短,日志才作数 ——
  // 短了就是这个 tabId 被重新发放过(或者日志这会儿被 GC 掉了),日志里那些行(如果还在)
  // 归了上一段对话,不能拿出来用。调用方说这是日志游标,但日志此刻不作数 ⇒ 没有任何一个
  // 数组可以安全地拿这个下标去切 —— 宁可少给,回空的,不猜着翻。
  if (!fromLog || cold.length < fromLog.coldLen) return { lines: [], cursor: 0, isLogCursor: false }

  const to = Math.max(0, Math.min(cursor, fromLog.lines.length))
  if (to > 0) {
    const from = Math.max(0, to - MORE_PAGE)
    const lines = stripRawHunks(fromLog.lines.slice(from, to))
    noteSessionFilesFromLines(lines)
    return { lines, cursor: from, isLogCursor: true }
  }
  // 日志这一侧翻完了 ⇒ 切回冷底稿。接缝**数出来**,不能拿 `coldLen - 日志行数` 去算:
  // 那是"条数 - 行数",偏大,会把日志已经给过的那一截再给一遍(见 coldIndexForLastLines)。
  return { ...earlierFromCold(cold, coldIndexForLastLines(cold, fromLog.lines.length)), isLogCursor: false }
}

/**
 * 冷底稿最后那条**其实还在流** —— 把它重新标成 `live`,好让紧接着的实时事件续在同一行上。
 *
 * ── 为什么必须在这儿判,而不能读日志里的 `streaming` ──────────────────────────────
 * 2026-08-17 修过一版:`linesFromLog` 看到 `{kind:'assistant', streaming:true}` 就标 `live`。
 * **那个字段在盘上根本不存在**:渲染层落盘走 `toPersistedTab → sealLog`,而 sealLog 对
 * 每一条流式中的 assistant/thinking 调 `sealItem`,里面写死 `streaming: false`
 * (它那么做是对的 —— 电脑重启后不该有个气泡在那儿闪光标)。于是那个分支恒假,
 * 修完等于没修,用户 2026-08-19 又拍了同一张截图(一个半截"趁"、一个完整版)。
 * ⚠️ 当时的单测能绿,是因为它直接构造了 `streaming: true` 的日志 —— 一个**盘上不存在的形状**。
 *
 * ── 判据 ────────────────────────────────────────────────────────────────────
 * 不去猜"她是不是还在说",而是问一件确定的事:**水位线之后属于这一段的第一条事件,
 * 是不是正好在续写尾部那一行**。是 ⇒ 那一行当时确实被切了一半,重新开着。
 *  · 尾部 `her` + 首条 `assistant-delta`/`assistant-text`
 *  · 尾部 `think` + 首条 `thinking-stop`(只认 stop:`thinking-start` 是**新一轮**在想,
 *    标了 live 会被 `pushEvent` 当成"连着来两条"吞掉,那一轮的思考节点就没了)
 *
 * 误判的代价是**有上限的**:万一尾部那条其实已定稿、后面是新说的一段,两段会先粘成一条,
 * 而这一轮收尾的 `assistant-text` 带的是**权威全文**,`pushEvent` 用它整条替换 —— 自己就正回来了。
 * 反过来不标的代价就是用户截图里那两张卡,而且它不会自愈。
 */
function reopenTail(cold: Line[], mine: readonly { payload: unknown }[]): Line[] {
  const last = cold[cold.length - 1]
  if (!last || last.live) return cold
  const first = mine[0]?.payload as Record<string, unknown> | undefined
  const kind = first?.['kind']
  const cont =
    (last.who === 'her' && (kind === 'assistant-delta' || kind === 'assistant-text')) ||
    (last.who === 'think' && kind === 'thinking-stop')
  return cont ? [...cold.slice(0, -1), { ...last, live: true }] : cold
}

/**
 * `chat.open` 的入口:`openChat` 再补上项目名和引擎。项目注册表、agent-ipc 走动态 import(同 `listChats`),
 * 所以这一层是 async;`openChat` 本身保持同步 —— 它的几十条用例都是直接读返回值的。
 */
export async function openChatServed(tabId: string): Promise<ServedChat> {
  const { listProjects } = await import('./projects')
  const { tabEngine } = await import('./agent-ipc')
  return openChat(tabId, new Map(listProjects().projects.map((p) => [p.id, p.name])), tabEngine(tabId, engineHint(tabId)).runtime)
}

/** 问「这条 tab 是哪个引擎」要带的两样(见 agent-ipc 的 `tabEngine`)。 */
function engineHint(tabId: string): { projectId?: string; runtime?: HarnessRuntime } {
  const projectId = projectIdForTab(tabId)
  const runtime = loadState().tabs.find((t) => t.id === tabId)?.runtime
  return { ...(projectId ? { projectId } : {}), ...(runtime ? { runtime } : {}) }
}

/** 这段对话能选哪些模型(`chat.models` 带 id 的那一支)。未知 id 失败即拒,同 `setChatOptions`。 */
export async function modelsForChat(tabId: string): Promise<ModelChoice[] | null> {
  if (!loadState().tabs.some((t) => t.id === tabId) && !recentRemoteTab(tabId)) throw new Error('这段对话已经不在了。')
  return (await import('./agent-ipc')).selectableModels(tabId, engineHint(tabId))
}

export function openChat(tabId: string, projectNames?: ReadonlyMap<string, string>, runtime?: HarnessRuntime): ServedChat {
  const st = loadState()
  // 存根变出来的那条(手机刚开、渲染层还没落盘;重启之后窗口开起来之前也是它)冷底稿是空的,
  // 历史全在权威日志里 —— 下面两条路对它照走:日志在 ⇒ 日志那条路(coldLen 是 0,核对必过);
  // 一句都没跑过 ⇒ fallback,冷底稿空、环里没有它的事件,给出来就是一段空的。
  const tab = findChatTab(st.tabs, tabId)
  if (!tab) throw new Error('这段对话已经不在了。')

  const log = Array.isArray(tab.log) ? tab.log : []
  // 会话页标题下那一行(见 OpenedChat.projectName / context)。两样都是「认得出才给」:
  // 认不出的项目不拿 projectId 顶上(那串 id 对人没意义),没读到过的记忆不给 0。
  const projectName = tab.projectId ? projectNames?.get(tab.projectId) : undefined
  const context = runContext(tabId)
  const meta = {
    ...(projectName ? { projectName } : {}),
    ...(context ? { context } : {}),
    ...(runtime ? { engine: { runtime, modes: [...engineModes(runtime)] } } : {})
  }

  // ── 权威日志那条路(方案 设计文档 §6)──────
  // main 同时是广播和这份日志的作者,接缝精确到序号,结构上不存在 `gap` —— 两道核对都过
  // 才信它:tabId 对得上(`tabLog` 自己查,查不过回 null)、冷底稿没有比它记的 coldLen 短
  // (坑②:短了就是这个 tabId 被重新发放过,日志里的内容归了上一段对话)。
  const fromLog = tabLog(tabId)
  if (fromLog && log.length >= fromLog.coldLen) {
    const lines = stripRawHunks(fromLog.lines.slice(-FIRST_PAGE))
    noteSessionFilesFromLines(lines)
    return {
      id: tab.id,
      title: titleOf(tab),
      lines,
      gap: false,
      busy: isRunBusy(tabId),
      suggestion: runSuggestion(tabId),
      cursor: fromLog.lines.length - lines.length,
      // 这个 `cursor` 是 `Line[]` 的下标 —— 下一次 `chat.earlier` 必须带着这个标记原样回传,
      // 否则 earlierChat 没法知道该拿它切哪个数组(见 OpenedChat.isLogCursor)。
      isLogCursor: true,
      // ⚠️ 日志自己的接缝,不是环的 `latest`:环里可能还有更新的、属于这一段的事件,
      //    手机按 `seq > 回包的 seq` 筛重放(`ChatModel.swift` 的 `foldSeam`),
      //    给 `latest` 会把那几条**吞掉**。
      seq: fromLog.seq,
      options: optionsOf(tab.id, tab, runtime),
      ...meta
    }
  }

  // ── fallback:冷底稿 + 环的热尾巴 ───────────────────────────────────────────────
  // ⚠️ **长期保留,不是过渡脚手架** —— 这是"旧对话(日志还没覆盖到的那些)仍然打得开"的
  //    唯一保证。日志只在新代码上线之后、这条 tab 真的收到过广播才会有内容。
  //
  // ⚠️ 切的是**日志条目**,不是"转完再砍行"。两者结果差不多,但只有前者说得出"这一页从
  //    第几条起" —— 而那个数就是往前翻的游标(见 OpenedChat.cursor)。
  const from = Math.max(0, log.length - FIRST_PAGE)
  const cold = linesFromLog(log.slice(from))
  // 水位线之后的实时事件 —— 只要这一段对话的。
  const { entries, gap, latest } = backlogSince(stateWatermark(), new Set([CH.agent.event]))
  const mine = entries.filter((e) => (e.payload as Record<string, unknown>)?.['runId'] === tabId)
  const lines = stripRawHunks(mine.reduce((acc, e) => pushEvent(acc, e.payload as Record<string, unknown>), reopenTail(cold, mine)))

  // 冷底稿里的文件行也要能点开。**光靠 fanout 那个挂点是不够的** —— 环里只有这次启动之后的
  // 尾巴,而这份日志是从磁盘解析出来的:重启一次,昨天那段对话的每一行文件就全都点不开了,
  // 且界面上看不出任何异常(见 session-files.ts)。
  noteSessionFilesFromLines(lines)

  return {
    id: tab.id,
    title: titleOf(tab),
    lines,
    // 还没收到过一次 store:save(刚启动)= 冷底稿就是全部,不存在"断了" ——
    // 别把冷启动报成故障。⚠️ 判据是 `stateSavedOnce()` 而不是 `watermark > 0`:
    // 后者还可能是"落盘那一刻恰好一条事件都还没有"。
    // 存根走到这儿 = 它没有任何日志(有的话上面那条路就接住了),也就没有"没补上的那一段" ——
    // 没窗口时水位线停在关窗那一刻,环早转过一圈了,不排除的话每段新对话都报一句"断了"。
    gap: gap && stateSavedOnce() && !tab.stub,
    // ⚠️ **问电平,不要从 `entries` 里往回扫最后一条 busy**(第一版那样写的)。`entries` 只是
    //    「水位线之后」那一段,而 `busy:true` 一轮只发一条 —— 渲染层一落盘就把它甩出窗口,
    //    于是点进一段**正在跑**的对话读到 false:那行不出现、「停一下」也没有(用户实测)。
    //    理由和"为什么也不能扫整个环"都在 run-busy.ts。
    busy: isRunBusy(tabId),
    suggestion: runSuggestion(tabId),
    cursor: from,
    // 这个 `cursor` 是 冷底稿(tab-cold.ts)的下标 —— 和日志那条路的 `Line[]` 下标不是
    // 同一个空间,见 OpenedChat.isLogCursor。
    isLogCursor: false,
    // ⚠️ 是**环的最新序号**,不是 `mine` 里最后那条的 —— `latest` 数的是所有频道所有会话,
    //    而这份 `lines` 确实已经吃过了这个序号之前所有属于这一段的事件。取 `mine` 末条的话,
    //    夹在中间的别人家的事件会把接缝留在过去,那之后手机收到的属于这一段的旧事件就又折一遍。
    seq: latest,
    options: optionsOf(tab.id, tab, runtime),
    ...meta
  }
}

/**
 * 改这一段对话的档位(模型 / 用心程度 / 编辑模式)。
 *
 * **两半都要落**,少一半这次修改就会静默失效:
 *  ① 活着的 SDK 会话 —— `applyTabOptions` 走的是桌面续轮时那三句同样的实时切换;
 *  ② 渲染层 `tabs[]` 里那一条 —— 只有渲染层写得动,所以交给 `noteRemoteTabOptions`
 *    (有窗口广播、没窗口攒存根)。桌面**每一轮**都把 tab 上那三个值发下去,不落这一半的话
 *    你回电脑上再发一句就被打回去了,而屏幕上一点痕迹都没有。
 *
 * 顺序刻意是**先②后①**:①要 await 一次 SDK 往返(`setModel` 会真的发下去),而②是本地的一下;
 * 反过来的话,手机上那颗胶囊要等 SDK 应答才更新,读作"点了没反应"。
 *
 * ⚠️ 未知 id **失败即拒**(同 `sendToChat`):不拦的话网络那头随便给个字符串就能让 main 记下
 * 一条永远认领不掉的存根。
 */
export async function setChatOptions(tabId: string, fullPatch: Partial<ChatOptions>): Promise<{ ok: true }> {
  if (!loadState().tabs.some((t) => t.id === tabId) && !recentRemoteTab(tabId)) throw new Error('这段对话已经不在了。')
  // 「全放行」先**摘出来**单独办:它只进主进程内存,绝不能跟着下面那条 patch 进 `tabs[]` /
  // 落盘存根 —— 窗口关着时手机打开它,存根会在下次开窗被认领回来,重启清零(D4)就破了。
  const { allowAll, ...patch } = fullPatch
  if (allowAll !== undefined) setAllowAll(tabId, allowAll)
  if (Object.keys(patch).length === 0) return { ok: true }
  const { noteRemoteTabOptions } = await import('./phone-tab-options')
  noteRemoteTabOptions({ id: tabId, ...patch })
  const { applyTabOptions } = await import('./agent-ipc')
  // 六档 → 线上的两个字段(ultracode 不是一个 effort 档,是 xhigh + workflows)。
  // **缺席 = 别动它**,所以没给 effort 时这两个字段一个都不能出现。
  const wire = patch.effort ? effortToWire(patch.effort) : undefined
  await applyTabOptions(tabId, {
    ...(patch.model !== undefined ? { model: patch.model } : {}),
    ...(wire ? { effort: wire.effort, ultracode: wire.ultracode } : {}),
    ...(patch.mode !== undefined ? { mode: patch.mode } : {})
  })
  return { ok: true }
}

/**
 * 从手机说一句。
 *
 * **走的是桌面 composer 那条同一条 IPC 的函数体** —— 不在这里另起会话,那会绕开项目解析、
 * 模型/effort/mode 的实时切换,以及 `user` 事件的广播。
 */
/**
 * content-id → 发给模型的那种图块。**手机那两条发送路径(主对话/秘书)共用这一处**。
 *
 * 图是手机先经 `POST /img` 传上来的,已经在边车库里躺着了 —— 这里只是按 id 读回来转
 * base64。⚠️ id 的**形状**校验在 `argImageIds`,**能不能读**由 `readImageById` 说
 * (它自己那道正则是路径穿越的最后一关);读不到的那张**直接丢掉、不报错**:
 * 边车文件被 gc 掉是可能的,而为一张图让整句话发不出去不划算。
 */
export async function imagesFromIds(ids: readonly string[]): Promise<ImageInput[]> {
  if (ids.length === 0) return []
  const { readImageById } = await import('./images')
  const out: ImageInput[] = []
  for (const id of ids) {
    const got = readImageById(id)
    if (got) out.push({ mediaType: got.mediaType, dataBase64: got.bytes.toString('base64') })
  }
  return out
}

/**
 * 一条 tab id → 它归哪个项目。**给 `mention.resolve` 用**(phone-ops.ts):那条 op 手上只有
 * `chatId`,要靠这个才知道该拿哪个项目根去核实一条相对路径。
 *
 * 两条来源和 `sendToChat`/`setChatOptions` 认 tab 存不存在用的是同一对(`tabs[]` 落盘的 +
 * `recentRemoteTab` 刚开还没落盘的),没有 projectId 的(极少见,理论上 `createRemoteTab`
 * 落地时一定会给)按"这段对话认不出项目"处理,回 `undefined`。
 */
export function projectIdForTab(tabId: string): string | undefined {
  const tab = loadState().tabs.find((t) => t.id === tabId)
  return tab?.projectId || recentRemoteTab(tabId)?.projectId
}

/**
 * 这条 tab 上的档位 → runTurn 认的那几个字段。**组法同桌面 sendTurn**(App.tsx):
 * `model: tab.model || undefined`(空串 = 「默认」那一行,不当显式模型)、effort 经
 * `effortToWire` 拆成两个字段、mode、layer 原样。
 *
 * ⚠️ 没窗口时手机上改的档位还躺在 phone-tab-options 的存根里(`tabs[]` 那条是旧的),所以
 *    存根按字段**盖在** tab 上面 —— 不盖的话,刚在手机上改完档位再发一句,会拿旧档位建会话;
 *    活会话上更糟:`applyLiveOptions` 会把 `setChatOptions` 刚切好的那一档又切回去。
 * ⚠️ 刻意**不带 resume**,理由见 agent-ipc 的 `TabRunOptions`。会话不在时接哪一段,由 `sendToChat`
 *    把 tab.sessionId 当 `sendToTab` 的 `resumeIfGone` 单独带下去。
 * 认不出的字段(老存档缺字段 / 值不合法)就缺着 —— 缺席 = 别动它,不是"重置为默认"。
 */
export function runOptionsOfTab(
  tab: { model?: unknown; effort?: unknown; mode?: unknown; fast?: unknown; layer?: TabLayer } | undefined,
  pending: Partial<ChatOptions> | null
): TabRunOptions {
  const model = pending?.model ?? tab?.model
  const effort = pending?.effort ?? coerceEffortChoice(tab?.effort)
  const mode = pending?.mode ?? coerceAgentMode(tab?.mode)
  return {
    ...(typeof model === 'string' && model ? { model } : {}),
    ...(effort ? effortToWire(effort) : {}),
    ...(mode ? { mode } : {}),
    // 手机上没有这颗开关,但会话重建时得带上:不带的话电脑上开着的 Fast 会悄悄没了。
    ...(typeof tab?.fast === 'boolean' ? { fast: tab.fast } : {}),
    ...(tab?.layer ? { layer: tab.layer } : {})
  }
}

export async function sendToChat(
  tabId: string,
  text: string,
  imageIds: readonly string[] = [],
  /** 插件发的那种:聊天里显示哪句、这段刚开出来时用哪个模型(它还没落进 `tabs[]`)。 */
  extra: { shown?: string; model?: string } = {}
): Promise<{ ok: true }> {
  // ⚠️ **未知 id 失败即拒**(同 `dirForRequest` 立的规矩)。不拦的话,网络那头随便给个字符串
  // 就能让 main 起一段会话 —— 而它对应的 tab 在 `tabs[]` 里根本不存在,于是那段对话在电脑上
  // 永远看不见、也关不掉,只有一个 SDK 子进程在后台跑着。
  // 刚开出来、渲染层还没落盘的那些也要认(`findChatTab` 的存根那一支)。⚠️ 这一路**必须留着**:
  // 手机点完「新对话」到那条 tab 落进 `selena-state.json` 中间有几百毫秒,没有窗口时更是永远
  // 不落盘(见 phone-tabs.ts 里 `recent` 的注释)—— 而「开一段并且立刻说第一句」正是手机上最常见的用法。
  const tab = findChatTab(loadState().tabs, tabId)
  if (!tab) throw new Error('这段对话已经不在了。')
  const { sendToTab } = await import('./agent-ipc')
  // ⚠️ projectId 要从**这条 tab**上取,不能让 agent-ipc 去问全局「当前项目」——
  //    那是电脑此刻停在哪个项目,和手机上这段对话归谁无关(设计文档)。
  sendToTab(
    tabId,
    text,
    await imagesFromIds(imageIds),
    tab.projectId,
    // 这条 tab 的 model/effort/mode/layer —— 会话不在(重启后 / 被回收 / CLI 死了要重建)时
    // makeSession 只认这一轮带下去的值,不带就是默认档位,和标签上显示的对不上。
    { ...runOptionsOfTab(tab, pendingTabOptionsFor(tabId)), ...(extra.model ? { model: extra.model } : {}) },
    // 会话不在时接哪一段。只在要新建会话时用,活会话上不起作用(所以不触发改绑账号)。
    // 不带的话,重启 / 回收之后手机上这一句会起一段空会话(2026-12-09 用户实测)。
    // 渲染层不在时 `session` 事件没人往 `tabs[]` 写,main 自己记了一份(phone-tabs 的
    // noteRemoteTabMeta),`findChatTab` 已经按新旧盖好了:没窗口时换上的 > `tabs[]` 那条;
    // 存根就是存根上记的。都没有 = 一句都还没跑过,本来就是新对话,不接是对的。
    typeof tab.sessionId === 'string' && tab.sessionId ? tab.sessionId : undefined,
    extra.shown
  )
  return { ok: true }
}

/**
 * 关掉一段对话 —— 等同电脑上按那个标签页的 `×`。
 *
 * 三件事,缺一件都会留下一个看不见的残骸:
 *  ① `tabs[]` 那一半交给渲染层(只有它写得动那个 blob):有窗口广播、没窗口攒着;
 *  ② SDK 子进程由 main 自己 `end()`(没窗口时没有别人会关它);
 *  ③ 手机的列表当场就得少一条 —— 那由 `closing` 那张表在 `listChats` 里挡着。
 * ①②③ 全在 `closeRemoteTab` + `closeTabSession` 里,这儿只做那道"认不认识这个 id"。
 *
 * ⚠️ **不删记录**:会话的 JSONL 还在 `~/.claude/projects` 下,手机上「以前的对话」那一节
 * 仍然翻得到。关掉 ≠ 删掉。
 */
export async function closeChat(tabId: string): Promise<{ ok: true }> {
  // 认不认识:盘上的 `tabs[]`,或者刚从手机开出来还没落盘的那几条。都不认识就什么都不做
  // (不报错 —— 手机手上那份列表比电脑旧几秒是常事,而"关一个已经不在的"和"关掉了"
  // 在人眼里是同一件事)。
  const known = loadState().tabs.some((t) => t.id === tabId) || !!recentRemoteTab(tabId)
  if (!known) return { ok: true }
  closeRemoteTab(tabId)
  ;(await import('./agent-ipc')).closeTabSession(tabId)
  return { ok: true }
}

export async function interruptChat(tabId: string): Promise<{ ok: true }> {
  const { interruptTab } = await import('./agent-ipc')
  await interruptTab(tabId)
  return { ok: true }
}
