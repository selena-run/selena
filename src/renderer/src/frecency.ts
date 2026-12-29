// ─────────────────────────────────────────────────────────────────────────────
// 「最近碰过什么」的两张表 —— 纯函数,不碰 React / IPC / window,所以能直接单测。
// ─────────────────────────────────────────────────────────────────────────────
//
// 计划:设计文档。要解决的是这么一件事:她刚写完一份方案,
// 你要去看它,却得回聊天记录里找那个文件链接 —— 因为「找文件」那块面板空查询串时给的是
// **走目录树的顺序**(shared/path-match.ts 的 rankMatches 在空串时直接 slice)。
//
// ── 两张表,刻意分开 ────────────────────────────────────────────────────────
//   · **新文件**(`written`)—— 她 **新建** 的文件,**1 小时滑动窗口**,跨会话。
//   · **最近打开**(`opened`)—— **你自己**打开过的文件,LRU,不带时间闸门。
//
// 合成一张带 `kind` 的表也能跑,但它们的**闸门不一样**(时间窗口 vs 队列长度)、
// **信号强度不一样**(她刚写的是"你现在就要看的",最近打开是"你昨天看过的")、
// **过期方式不一样**。合成之后每次读都要先按 `kind` 分流,而分流之后它本来就是两张表。
// 这个分法在本仓有先例 —— closedTabSource 与 sessionSource 就是同一个道理
// (renderer/helm-sources.ts 上那段:「⌘W 能翻多久以前」合成一档就没有答案了)。
//
// ── ⚠️ 路径口径:**项目相对路径** ─────────────────────────────────────────────
// 工具卡给的 `change.filePath` 是**绝对路径**,而「找文件」的候选是项目相对路径。
// 归一化(App.tsx 的 toProjectRel)必须在**采集点**做完再进来。混了的表现是:
// 表一直在长、排序一点变化没有、**不报任何错** —— 这类功能最典型的死法。

/** 表里的一条。 */
export interface RecentFile {
  /** **项目相对路径**(见文件头那条 ⚠️)。 */
  path: string
  /** epoch ms。「新文件」靠它算 1 小时窗口,两档都靠它画「12 分钟前」。 */
  at: number
}

/** `projectId` → 最近的在最前。
 *
 *  ⚠️ **必须按项目分格**。命令历史是全局一份(那是操作习惯,同 shared/store.ts 上
 *  「宏是操作习惯,不是项目数据」那条),文件路径不是:不分格的话 A 项目的 `src/App.tsx`
 *  会排进 B 项目的候选里。 */
export type RecentFileTable = Record<string, RecentFile[]>

/** 两张表一起存,一起落盘(见 shared/store.ts 的 `recentFiles`)。 */
export interface RecentFiles {
  /** 你自己打开过的(LRU)。 */
  opened: RecentFileTable
  /** 她新建的(1 小时窗口在**读的时候**算,见 {@link freshWithin})。 */
  written: RecentFileTable
}

/** 「最近打开」留多少条/项目。够把常开的那几个顶上来就行,再长只是存档变大。 */
export const OPENED_MAX = 50

/** 「新文件」留多少条/项目。1 小时窗口是主闸门,这个数只防"她一轮新建 200 个文件把存档撑爆"。 */
export const WRITTEN_MAX = 30

/** 「新文件」的滑动窗口。用户拍板 1 小时、**跨会话** —— 你离开电脑十分钟回来,她这期间
 *  写的东西正是你要找的,而"这次会话"那个边界在那一刻毫无意义。 */
export const FRESH_WINDOW_MS = 60 * 60 * 1000

// ── LRU:把刚用过的顶到最前 ──────────────────────────────────────────────────

/**
 * 把刚用过的这条顶到最前面。**纯函数,返回新数组**。
 *
 * 这是 renderer/emacs/command-match.ts 的 `noteCommandUsed` 泛化出来的那一份 ——
 * 那个函数现在是这里的一行转发。去重是必须的:不去重的话连按五次同一条,前五名全是它,
 * 而那正好把"我常用的另外几条"挤出了榜。
 */
export function noteUsed<T extends string>(list: readonly T[], key: T, max: number): T[] {
  return [key, ...list.filter((x) => x !== key)].slice(0, max)
}

/**
 * 同 {@link noteUsed},但表里是 `{path, at}` 而不是裸字符串 —— 按 `path` 去重,
 * 时间戳**取新的那一次**(所以同一个文件反复打开会一直待在第一名,而不是停在初次时间上)。
 */
export function noteFile(list: readonly RecentFile[], path: string, at: number, max: number): RecentFile[] {
  return [{ path, at }, ...list.filter((f) => f.path !== path)].slice(0, max)
}

/** 在一张按项目分格的表里记一条。表本身不变(返回新表)—— 调用方拿它去 setState。 */
export function noteInTable(
  table: RecentFileTable,
  projectId: string,
  path: string,
  at: number,
  max: number
): RecentFileTable {
  return { ...table, [projectId]: noteFile(table[projectId] ?? [], path, at, max) }
}

// ── 读:窗口、去重、取路径 ──────────────────────────────────────────────────

/**
 * 1 小时窗口 —— **读的时候算**,不起定时器。
 *
 * 起定时器的话要么让面板每分钟重渲染一次,要么在面板正开着的时候把一行抽掉。
 * "读的时候算"天然就是对的:只有开面板那一刻需要这个答案。
 *
 * `now` 由调用方传(渲染层给 `Date.now()`)—— 这个文件里不读时钟,不然单测得跟时间赛跑。
 *
 * 下界那一半是防**未来时间戳**:存档跨机器同步过、或系统时间被往回拨过的时候,表里会
 * 出现 `at > now` 的条目。差一点点(时钟微偏)当"刚刚"处理没问题,偏出一整个窗口的
 * 那种就是坏数据,让它一直霸占第一名不如直接不列。
 */
export function freshWithin(list: readonly RecentFile[], now: number, windowMs = FRESH_WINDOW_MS): RecentFile[] {
  return list.filter((f) => now - f.at < windowMs && now - f.at > -windowMs)
}

/** 只要路径那一列(helm 的文件源吃的就是 `readonly string[]`)。 */
export function pathsOf(list: readonly RecentFile[]): string[] {
  return list.map((f) => f.path)
}

/**
 * 两张表按时间**合并**成一条队列(最近的在最前),同一个路径只留最近那一次。
 *
 * 吃这个的有三处,共同点是它们要的都是一条"最近碰过什么"的单子,不是两档:
 * helm-mini 的文件档(那个框里**不分档** —— 用户拍板:「其他源也都没有按照时间来分,
 * 否则都包含『最近 xx』等分类,就太复杂了」)、`⌥M p f`「文件」档的 recency 加权、
 * 以及输入框里 `@` 那个行内补全的加权。
 *
 * ⚠️ **不套 1 小时窗口**(所以这个函数压根不需要 `now`)。那道窗口只回答一个问题:
 * 「这个文件配不配在 `⌥M p f` 里单开一档『新文件』」—— 它是**那一档的闸门**,不是这份
 * 数据的有效期。拿它来筛加权列表的话,她两小时前写的那份方案在排序上会突然变得和一个
 * 从没碰过的文件一样重,而"两小时前刚写的"明显是个信号。
 */
export function mergedRecent(files: RecentFiles, projectId: string, limit: number): RecentFile[] {
  const written = files.written[projectId] ?? []
  const opened = files.opened[projectId] ?? []
  const seen = new Set<string>()
  const out: RecentFile[] = []
  // 同一个路径两张表里都有时,取**时间新的那一条** —— 先归并再去重,不是先去重再排。
  for (const f of [...written, ...opened].sort((a, b) => b.at - a.at)) {
    if (seen.has(f.path)) continue
    seen.add(f.path)
    out.push(f)
    if (out.length >= limit) break
  }
  return out
}

// ── 已经不在项目里的那些路径(被删了、改了名、切了分支)────────────────────────
//
// **不过滤**。原计划是"拿全量索引筛一遍"(不 stat,省 IPC),落地时撤掉了,理由有两条:
//
// ① 「新文件」那一档**本来就不能筛**:她 30 秒前刚建的文件很可能还不在那份缓存索引里
//    (renderer/helm-sources.ts 的 listAllFiles 有缓存),筛一遍那一档就永远是空的 ——
//    而它恰恰是整个功能的正主。于是只有「最近打开」那一档能筛,两档行为不一致。
// ② 筛掉能省的只是"回车之后那句红字"。而编辑器那条路**本来就要把话说出来**
//    (editor/index.tsx 的 reportOpenFailed:「打不开『x』—— 这个路径在本项目里不存在」),
//    那句话比"这一行悄悄不见了"更好 —— 后者你会以为自己记错了文件名。
//
// 代价:切个分支之后「最近打开」里可能躺着两三条点下去报错的行。它们会被后续的打开挤下去
// (LRU),而且 coerce 不会把它们当脏数据(路径形状是对的)。

// ── 存档是不可信输入 ────────────────────────────────────────────────────────

/**
 * 一张表的 coerce。仿 `coerceRecentCommands`:认得的留下、顺序不动、超长截断。
 *
 * 会遇到的脏数据是真实的:上个版本写进去的形状、手改坏的 json、以及**绝对路径**
 * (万一某天有个采集点忘了归一化,它会一直躺在存档里)——绝对路径直接丢掉,
 * 留着它只会让面板里出现一条点了打不开的行。
 */
export function coerceRecentFileTable(raw: unknown, max: number): RecentFileTable {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: RecentFileTable = {}
  for (const [pid, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(v)) continue
    const list: RecentFile[] = []
    const seen = new Set<string>()
    for (const e of v) {
      if (!e || typeof e !== 'object') continue
      const { path, at } = e as { path?: unknown; at?: unknown }
      if (typeof path !== 'string' || !path || path.startsWith('/') || seen.has(path)) continue
      if (typeof at !== 'number' || !Number.isFinite(at)) continue
      seen.add(path)
      list.push({ path, at })
      if (list.length >= max) break
    }
    if (list.length > 0) out[pid] = list
  }
  return out
}

/** 整个 `recentFiles` 字段的 coerce。缺字段 / 整个不是对象都给一份空表。 */
export function coerceRecentFiles(raw: unknown): RecentFiles {
  const o = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as {
    opened?: unknown
    written?: unknown
  }
  return {
    opened: coerceRecentFileTable(o.opened, OPENED_MAX),
    written: coerceRecentFileTable(o.written, WRITTEN_MAX)
  }
}

/** 空表 —— hydrate 之前的初值。 */
export function emptyRecentFiles(): RecentFiles {
  return { opened: {}, written: {} }
}
