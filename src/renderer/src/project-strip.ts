// ─────────────────────────────────────────────────────────────────────────────
// Project strip logic — pure, so the off-by-one lives somewhere testable.
// ─────────────────────────────────────────────────────────────────────────────
//
// Three jobs, all of them index arithmetic that is easy to get subtly wrong and
// impossible to see in the UI until it bites:
//   · the MRU stack behind「切到上一个项目」(Cmd+/)
//   · which editor panes stay resident (an LRU with a HARD exception, see below)
//   · what renderer state has to be dropped when a project leaves the strip
//
// Nothing here touches window / localStorage / IPC — callers own the side effects.

import { editorExpandedKey, editorExternalKey, editorFileKey, editorPreviewThemeKey } from './editor-local-keys'

/** How many editor panes may stay mounted. Each costs a Monaco instance, a recursive
 *  FS watcher and (if opened) a real login shell, so this is much lower than the
 *  conversation-tab cap. 4 projects + 日常 is the shape this was sized for. */
export const RESIDENT_EDITOR_CAP = 4

/** Anything with the two fields the strip's order depends on. */
interface StripProject {
  id: string
  kind: string
}

/** Newest-first, deduped, bounded. Module-private on purpose: the editor-pane LRU below
 *  genuinely wants recency (evict what you looked at longest ago), whereas the project
 *  SWITCHER deliberately does not — see cycleProject. Keeping this unexported stops the
 *  two ideas from being confused again. */
function pushMru(mru: readonly string[], id: string, cap: number): string[] {
  if (!id) return [...mru]
  return [id, ...mru.filter((x) => x !== id)].slice(0, cap)
}

/**
 * The one true order of the project strip: 日常 pinned first, then the rest in registry
 * order. The rendered tabs, the Nth-project shortcut and the cycle shortcut ALL derive
 * from this, so「第 N 个」and「下一个」can never mean something different from what the
 * eye sees.
 */
export function stripOrder<T extends StripProject>(projects: readonly T[]): T[] {
  return [...projects.filter((p) => p.kind === 'general'), ...projects.filter((p) => p.kind !== 'general')]
}

/**
 * Step `delta` places through the strip, wrapping — the target of「下一个/上一个项目」.
 *
 * Positional, deliberately NOT most-recently-used. An MRU flip is only useful with
 * exactly two projects; from three on it ping-pongs between the last two and the others
 * become unreachable by keyboard. Positional cycling degenerates to exactly that flip
 * when there are two, so it is a strict improvement rather than a trade.
 *
 * Returns null when there is nowhere else to go (0 or 1 projects). An unknown
 * `currentId` starts from the head, so a stale id still moves somewhere sensible.
 */
export function cycleProject<T extends StripProject>(
  projects: readonly T[],
  currentId: string,
  delta: number
): string | null {
  const order = stripOrder(projects)
  if (order.length < 2) return null
  const at = order.findIndex((p) => p.id === currentId)
  const from = at < 0 ? 0 : at
  const n = order.length
  // Two %n: the first can still be negative in JS, the second lands it in range.
  const next = (((from + delta) % n) + n) % n
  return order[next].id
}

// ─────────────────────────────────────────────────────────────────────────────
// 顺序的两个改法。两条都作用在**注册表的全量 id 序列**上,不是屏幕上看得见的那几个 —— 关着
// 的项目也在那张表里,只按可见标签重排会把它们的相对位置洗掉。算出来的序列交给
// `project:reorder`,主进程写回 projects.json,于是重启后顺序还在。
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 把 `id` 挪到末尾 ——「最后打开的排在最后」。
 *
 * 只在项目**从关着变成打开**时调。已经在条上的标签之间来回切是不算"打开"的:那会让标签在
 * 鼠标底下重排(你要点的那个跑掉了),而且 ⌘⌥N 的编号每切一次就变一次含义。
 */
export function moveToEnd(ids: readonly string[], id: string): string[] {
  if (!ids.includes(id)) return [...ids]
  return [...ids.filter((x) => x !== id), id]
}

/**
 * 拖拽落位:把 `movedId` 插到 `targetId` 的前面(`after=false`)或后面。
 *
 * 先删后插 —— 顺序反过来的话,当 moved 在 target 左边时删除会让插入点左移一格,拖动看起来
 * "少走了一位"。这就是这段要做成纯函数、并且有测试的原因。
 */
export function moveNextTo(
  ids: readonly string[],
  movedId: string,
  targetId: string,
  after: boolean
): string[] {
  if (movedId === targetId || !ids.includes(movedId) || !ids.includes(targetId)) return [...ids]
  const rest = ids.filter((x) => x !== movedId)
  const at = rest.indexOf(targetId)
  rest.splice(after ? at + 1 : at, 0, movedId)
  return rest
}

/** 常驻标签 ↔ 会话标签之间的拖拽落点(见 App.tsx 的分隔线元素)专用哨兵 id —— 拖到分隔线
 *  本身上时,`targetId` 就是这个值。不会和真实的 `RightTab.id`(`nextRightId()` 生成)撞车。 */
export const PIN_SEP = '__pin-sep__'

/**
 * 「代码」那块常驻编辑器面板在右面板 id 体系里的身份。
 *
 * 它**不是**一个 `RightTab` —— site/doc/file 三种 kind 各自带着真实载荷(原生 view id /
 * 方案正文 / 文件路径),而「代码」背后是另一棵 React 子树(per-project 挂载的 Monaco,
 * `editorMountedIds`)。给共享的 `RightTab` union 加第四种 kind 等于逼所有 `switch (rt.kind)`
 * 去处理一个没有载荷、永远不该到那儿的分支。所以统一发生在**这一层**:它有一个 id,能进
 * 常驻区的 id 序列、能当拖放落点、能当选中值 —— 至于"它显示的是什么",渲染层自己分叉。
 *
 * 和 `PIN_SEP` 同理不会撞车:`nextRightId()` 铸的是 `rt-<n>`。
 */
export const CODE_ID = '__code'

/**
 * 「记忆」那一档的身份。理由同 {@link CODE_ID} —— 它背后也不是一个 `RightTab`,而是另一棵
 * 子树(读 `window.api.notes` 的那块只读面板)。
 *
 * ⚠️ 它和「代码」有一处**刻意的不同**:不进常驻区的 id 序列(`pinnedVisibleIds`),因此
 *    `reorderRightTabs` 永远看不见它,也就不用在写回时再摘一次。代价是拖一枚标签**落在它
 *    身上**时得有个说法 —— 渲染层把那一下按「落在代码右边」处理(见 App.tsx 那颗标签的
 *    dragover),而不是让它变成标签条中间一块什么都不接的死区。
 *
 * ⚠️ 名字里是 `notes` 不是 `memory`:`memory` 在这个仓库里是**另一套东西**(Selena 自己的
 *    长期记忆库,设置 → 记忆)。界面上两处都叫「记忆」,代码里一律分开,见 shared/notes.ts。
 */
export const NOTES_ID = '__notes'

/**
 * 一格 raw 的「右面板选中值」→ 归一成 `CODE_ID` / 某个常驻 tab 的 id / `null`(交给这条会话
 * 自己的 `activeRightId`)。App.tsx 的 `rightSelOf` 和 useRightPane 共用,免得两边各抄一份。
 *
 * ⚠️ **认字符串,不信类型**:这一格是从布局预设(`stateAfterRemove`/`stateAfterClose` 的
 *    `byProject`,值类型 `unknown`)一路流过来的,而它在 2026-09-29 之前存的是**旧的两档
 *    `RightMode`**(`'code'`/`'preview'`),更早还存过一个已经删掉的 `'tasks'`。老值必须在这
 *    一个地方收干净,否则右面板会停在一个谁都不渲染的档上 —— 表现是一块空白面板。
 *
 * `undefined`(这个项目上谁都没选过)→ `CODE_ID`:2026-08-04 定的默认档,理由是这台机器上的
 * 项目多半是后端 / CLI / 库,压根没有网页,而一块空预览读起来像"坏了",代码永远有内容。
 * 这个"没选过"本身也是 `openRunUrl` 判"要不要替用户切档"的判据,所以**不能**在这儿把
 * `undefined` 和 `null` 抹平 —— 判据读的是原始的那一格,见 useRightPane 的 `openRunUrl` ②。
 */
export function normalizeRightSel(raw: unknown): string | null {
  if (raw === null || raw === 'preview') return null
  if (typeof raw === 'string' && raw !== 'code' && raw !== 'tasks') return raw
  return CODE_ID
}

/**
 * 右侧面板「常驻区／会话区」之间的一次拖放:把两串 id 拼成一个中间插着 `PIN_SEP` 哨兵的
 * 组合数组,直接喂给已经测过的 `moveNextTo`,再从哨兵的位置切回两段。
 *
 * 同一行代码天然覆盖三种情况:`movedId`/`targetId` 都在同一串里 ⇒ 纯重排,哨兵原地不动;
 * `movedId` 跨到另一串某个具体标签旁边 ⇒ 跨区且定点;`targetId === PIN_SEP` ⇒ 跨区落在
 * 对面那一区当前为空、没有任何标签可以当落点的场景(分隔线本身就是唯一能命中的靶子)。
 */
export function reorderRightZones(
  pinnedIds: readonly string[],
  sessionIds: readonly string[],
  movedId: string,
  targetId: string,
  after: boolean
): { pinnedIds: string[]; sessionIds: string[] } {
  const combined = moveNextTo([...pinnedIds, PIN_SEP, ...sessionIds], movedId, targetId, after)
  const at = combined.indexOf(PIN_SEP)
  return { pinnedIds: combined.slice(0, at), sessionIds: combined.slice(at + 1) }
}

/** What a pane says about itself when the LRU asks whether it can be dropped.
 *
 *  以前还有一条 `hasTerm`(集成终端开着 ⇒ 不可回收,否则 unmount 会杀掉 pty)。终端已经搬去
 *  整窗底部那块面板、按项目常驻,和编辑器的挂载彻底解耦 —— 那条保护于是永远为假,留着只会
 *  让人误以为终端还受这套 LRU 保护。 */
export interface PaneVitals {
  /** Unsaved buffer (auto-save off, or a save-conflict banner is up). */
  dirty: boolean
}

/**
 * Which panes stay mounted after `activeId` is shown.
 *
 * The cap is SOFT. Unmounting an EditorPane is not the cheap "pay the mount cost again"
 * that evicting a conversation tab is: there is no flush on the way out, so a dirty
 * buffer is silently lost. So a pane that reports dirty is never evicted, and if every
 * candidate is protected we stay over the cap rather than destroy the user's work.
 * The active pane is always resident.
 *
 * `mounted` is MRU-ordered (newest first); the return value keeps that order.
 */
export function nextResident(
  mounted: readonly string[],
  activeId: string,
  vitals: Readonly<Record<string, PaneVitals | undefined>>,
  cap = RESIDENT_EDITOR_CAP
): string[] {
  const order = pushMru(mounted, activeId, Math.max(cap * 4, 16))
  if (order.length <= cap) return order
  const protectedPane = (id: string): boolean => {
    if (id === activeId) return true
    const v = vitals[id]
    return !!v && v.dirty
  }
  // Walk oldest → newest, dropping only unprotected panes until we're at the cap.
  const keep = new Set(order)
  for (let i = order.length - 1; i >= 0 && keep.size > cap; i--) {
    if (!protectedPane(order[i])) keep.delete(order[i])
  }
  return order.filter((id) => keep.has(id))
}

/**
 * 常驻编辑器面板**画出来的顺序** —— 和上面那份"存着的顺序"刻意分开。
 *
 * `nextResident` 返回的是 MRU 序(刚看过的排最前),淘汰逻辑要的就是这个;但**直接拿它去
 * `.map()` 渲染**的话,每切一次项目那个数组就重排一次,React 于是按 key 去**移动 DOM 节点**。
 * 而 iframe 只要被摘下来再插回去,它那个 nested browsing context 就没了(HTML 规范如此,
 * 跟 `display:none` 无关)—— 插回去等于**重新导航一遍**。用户那边看到的就是:切个项目,右侧
 * 预览整份重跑,滚动位置、展开的面板、计时器全清零,重稿子还要白一段(2026-09-04 实测,
 * e2e/preview-switch-flash-probe.mjs 的 PF8)。
 *
 * 排序键取 id:同一批 id 排出来的相对顺序**与"谁最近用过"无关** ⇒ 已经挂着的面板之间永远
 * 不会换位;新挂一块 / 淘汰一块只是在中间插入或删除,React 不会因此去动旁边的节点。
 *
 * ⚠️ 顺序在视觉上没有意义(同一时刻只有一块不是 `display:none`),所以这里可以随便挑一个
 *    **稳定**的键 —— 但它必须稳定,别改成"按最近使用""按项目名"这类会随状态变的键。
 * ⚠️ 但它**不再是"当前项目排第一"**了(MRU 序顺带有这个性质)。所以 e2e 里凡是同时挂着两块
 *    以上面板的地方,`.editor__xxx` 这种不带 `[data-project]` 的选择器 + `.first()` 可能落到
 *    一块 `display:none` 的面板上。2026-09-04 普查过一遍:全仓只有 offline.mjs 同时出现"多
 *    项目"和"无作用域选择器",而那些无作用域的点都在**各自 launchApp 出来的单项目实例**里,
 *    真正多面板的那一段(P3/P4)全都写了 `[data-project]` —— 所以当时不用改。新写探针时注意。
 */
export function residentRenderOrder(mounted: readonly string[]): string[] {
  return [...mounted].sort()
}

/** Renderer state that must be dropped when a project leaves the strip. Pure so the
 *  caller can't半-clean: it returns the whole next shape, not a list of things to do. */
export interface StripState<T> {
  /** Conversation tabs (any shape with a projectId). */
  tabs: readonly T[]
  /** Mounted editor panes. */
  resident: readonly string[]
  /** Per-project right-pane mode / dev status — keyed by project id. */
  byProject: Readonly<Record<string, unknown>>
}

export interface StripStateAfterRemove<T> {
  tabs: T[]
  resident: string[]
  byProject: Record<string, unknown>
  /** The tabs that were dropped — the caller closes their preview views first. */
  droppedTabs: T[]
}

export function stateAfterRemove<T extends { projectId?: string }>(
  state: StripState<T>,
  removedId: string
): StripStateAfterRemove<T> {
  const droppedTabs = state.tabs.filter((t) => t.projectId === removedId)
  const byProject: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(state.byProject)) if (k !== removedId) byProject[k] = v
  return {
    tabs: state.tabs.filter((t) => t.projectId !== removedId),
    resident: state.resident.filter((id) => id !== removedId),
    byProject,
    droppedTabs
  }
}

/**
 * 关闭项目 — the same teardown as removal EXCEPT the conversations, which stay.
 *
 * That difference is the whole point of having two verbs: a closed project keeps its
 * chat history (each tab holds a resumable `sessionId`), so reopening it puts you back
 * where you were. Deleting conversations is reserved for 移出列表, where the project
 * itself stops existing.
 */
export function stateAfterClose<T extends { projectId?: string }>(
  state: StripState<T>,
  closedId: string
): { resident: string[]; byProject: Record<string, unknown>; keptTabs: T[] } {
  const byProject: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(state.byProject)) if (k !== closedId) byProject[k] = v
  return {
    resident: state.resident.filter((id) => id !== closedId),
    byProject,
    keptTabs: state.tabs.filter((t) => t.projectId === closedId)
  }
}

/** localStorage key for which projects are OPEN (shown as tabs). */
export const OPEN_KEY = 'selena.openProjects'

/**
 * The projects shown as tabs, reconciled against the registry.
 *
 * Two invariants no caller should have to remember: 日常 is always open (it's the pinned
 * landing place, and something must be open), and the CURRENT project is by definition
 * open. Ids the registry no longer knows are dropped — a stale localStorage blob must
 * never put a phantom tab on the strip.
 */
export function reconcileOpen<T extends StripProject>(
  open: readonly string[],
  projects: readonly T[],
  currentId: string
): string[] {
  const known = new Map(projects.map((p) => [p.id, p]))
  const out: string[] = []
  const add = (id: string): void => {
    if (id && known.has(id) && !out.includes(id)) out.push(id)
  }
  for (const p of projects) if (p.kind === 'general') add(p.id)
  for (const id of open) add(id)
  add(currentId)
  // Strip order, not insertion order — the tabs must read the way the registry lists them.
  return stripOrder(projects.filter((p) => out.includes(p.id))).map((p) => p.id)
}

/** Where to land after closing `closedId`: the nearest other open project (previous
 *  neighbour first, since that's where the eye is), else 日常. */
export function landingAfterClose<T extends StripProject>(
  open: readonly string[],
  projects: readonly T[],
  closedId: string,
  currentId: string
): string | null {
  if (closedId !== currentId) return null // closing a background project doesn't move you
  const order = reconcileOpen(open, projects, currentId)
  const at = order.indexOf(closedId)
  const rest = order.filter((id) => id !== closedId)
  if (rest.length === 0) return null
  const prev = order[at - 1]
  if (prev && rest.includes(prev)) return prev
  return rest[0]
}

/**
 * 标签条横向滚动:要让 `item` 完整露出来,`scrollLeft` 该变成多少 —— 已经全露着就返回
 * **null**,而不是返回当前值。
 *
 * 两件事都是刻意的:
 *   · 纯函数(不碰 DOM),因为这套 off-by-one 只有在测试里才看得清:少留一格 pad,标签就
 *     贴着裁剪边、看起来像"被切了一半";
 *   · "已经露着"返回 null 而不是原值 —— 调用方据此**一个字节都不写** `scrollLeft`。写一次
 *     即使值没变也会掐掉正在跑的惯性滚动(macOS 触控板甩一下之后每次重渲染都写 = 滑不动)。
 *
 * `item.left` 是相对**滚动内容**的偏移(即 `offsetLeft`,不是视口坐标),`pad` 是两侧要留出
 * 的余量:边缘渐隐盖住约 16px,留窄了标签会停在渐隐里、读起来像半透明。
 */
export function scrollLeftToReveal(
  box: { scrollLeft: number; clientWidth: number },
  item: { left: number; width: number },
  pad = 16
): number | null {
  if (box.clientWidth <= 0) return null // 还没布局(首帧 / display:none)—— 这时候算出来的都是垃圾
  const start = item.left - pad
  const end = item.left + item.width + pad
  const target =
    // 一整个标签都装不下(名字很长 + 窗口很窄)⇒ **左对齐**。编号、图标、名字都在标签左端,
    // 右对齐会把它们全滚出去、只留一个 ×,那是"露出来"的反面。
    end - start > box.clientWidth
      ? start
      : start < box.scrollLeft
        ? start
        : end > box.scrollLeft + box.clientWidth
          ? end - box.clientWidth
          : box.scrollLeft
  const clamped = Math.max(0, target)
  return clamped === box.scrollLeft ? null : clamped
}

/** Per-project localStorage keys the editor owns, so removal doesn't leave them behind.
 *  串本身在 editor-local-keys.ts —— 这里只拼表,不碰 localStorage(见文件头)。 */
export function projectLocalKeys(projectId: string): string[] {
  return [
    editorExpandedKey(projectId),
    editorFileKey(projectId),
    editorExternalKey(projectId),
    editorPreviewThemeKey(projectId)
  ]
}
