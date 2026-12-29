// ─────────────────────────────────────────────────────────────────────────────
// 输入框 `@` 的**多源候选**:把文件、文件夹、git ref、待办、最近会话合并成一张列表。
// ─────────────────────────────────────────────────────────────────────────────
//
// 触发判据在 inline-complete.ts(`@` 和 `/` 共用),这个文件只管"拿到几堆候选之后,它们
// 按什么次序排、谁进得来、选中之后算哪一类落地"。纯函数,不碰 DOM 也不发 IPC —— 单测钉边界。
//
// ── 为什么不直接复用 helm-sources.ts ─────────────────────────────────────────
// 那 790 行是给 **helm 面板**写的:每一档有抬头、有动作菜单(⌃Z 那一列)、有 `IDLE_MAX`。
// `@` 是行内补全,菜单只有十行高、没有抬头的位置、选中只有一个动作。共用的其实只有
// "打分"这一件事,而打分的出口本来就是 shared/path-match.ts 的 `rankPath` —— 这个文件
// 用的就是它,于是 `@` 里的顺序和 ⌘P / helm 里的顺序出自同一条规则。
//
// ── 排序:先看命中得有多准,再看它是哪一档 ───────────────────────────────────
// 主键是 `rankPath` 的档(0 = 连续命中名字 / 1 = 连续命中整条路径 / 2 = 模糊子序列),
// 同档之内才轮到源的固定次序(下面的 KIND_ORDER)。反过来"先按源分组"的话,你把一个
// 分支名打全了,它还是会排在二十条模糊命中的文件后面 —— 那正是 path-match.ts 文件头
// 说的"列表看着就像在骗人"。
//
// ⚠️ **空 query 只给文件**。没打字的 `@` 今天列的是整个仓库(rankMatches 的空串行为),
//    这时把三五条分支和待办插进去,列表就从"这个项目的文件"变成了一锅什么都有的东西,
//    而用户此刻还没表达任何意图。空串时非文件源一条都不进 —— 今天的行为逐字保留。

import { rankPath } from '../../shared/path-match'

/** 候选来自哪一源。渲染时决定画哪个图标,选中时决定怎么落地(见 {@link mentionApply})。 */
export type MentionKind = 'file' | 'dir' | 'ref' | 'task' | 'session'

export interface MentionItem {
  kind: MentionKind
  /**
   * 落地用的值:
   * · file / dir —— 项目内相对路径(附件 chip 要的就是它);
   * · ref —— ref 名字(`main` / `origin/main` / 标签名),原样写进正文;
   * · task / session —— 标题,由 {@link mentionText} 包成一句人话。
   */
  value: string
  /** 菜单第一行显示的名字(文件是 basename,其余就是它自己的名字/标题)。 */
  label: string
  /** 第二列淡字:整条路径 / 提交标题 / 待办状态 / 「昨天 23:40」。没有就不画。 */
  meta?: string
  /**
   * 这一条在它那一源里的**稳定标识**,会一起写进正文(见 {@link mentionText})。
   *
   * 目前只有 session 用:会话 id。没有它的话正文里只剩一个标题,而引擎那边
   * `list_recent_sessions` 每行给的是**首条消息的摘要**、`agent.sessions()` 给的 title 是
   * CLI 改写过的摘要标题(shared/agent.ts 的 `SessionSummary.realTitle`)—— 两个字符串对不上,
   * 于是"查不到"会被说成"你没聊过这事"。有 id 就不必靠标题比对。
   */
  id?: string
  /**
   * 只有 session 用:那份 jsonl 的**绝对路径**(`SessionSummary.transcriptPath`)。
   *
   * ⚠️ 这是 id 的**升级版,不是补充**:`mcp__selena__*` 那套主对话是有的(mcp.ts 的
   * `out['selena']` 恒在),但里面**没有一条按 sessionId 寻址的工具** —— `search_history`
   * 只吃 `query`。而她有 Read/Grep/Glob:**给路径她就读得回来,给 id 她只能猜。**
   *
   * 远程项目没有这个字段 —— 记录躺在那台节点上,控制面算不出对面的 home
   * (main/session-repo.ts 的 `transcriptPathAt`)。那时退回写 id。
   */
  path?: string
}

/**
 * 每个**非文件**源最多进几条。
 *
 * 封顶不是为了省地方,是为了"文件那一档还认得出来":菜单一屏十行,四个新源各放开就能
 * 把文件挤下去 —— 而 `@` 十次有九次要的是文件。三条是"够你看见这一源有东西、不够它
 * 改变这块菜单是干什么的"。打得再具体一点,想要的那条自然会浮上来。
 */
export const SOURCE_MAX = 3

/** 同一档内部的源次序。文件夹排在文件前面:它是一串文件的前缀,先给"整块"再给"其中一个"。 */
const KIND_ORDER: Record<MentionKind, number> = { dir: 0, file: 1, ref: 2, task: 3, session: 4 }

/**
 * 一条在菜单里的身份 —— **React 的 `key` 和这里的去重键必须是同一个字符串**。
 *
 * 真实现场(用户 2026-09-18,日志里 26 条):待办池 92/93 条是外部日历同步来的,「早会」
 * 这种重复标题天天有,而菜单那时拿 `${kind}:${value}` 当 key ⇒ React 一路刷
 * `Encountered two children with the same key, task:早会`。代价和 slash 菜单那次
 * (`slash-match.ts`,提交 1af38d3)一模一样:列表变短时旧行赖在 DOM 里不走,
 * ⌃N/⌃P 够不着那几行僵尸。
 *
 * 用 `id ?? value`:
 * · `session` 有 id ⇒ 两条同名会话是两条真记录,**不会**被误杀;
 * · `task` 没有 id ⇒ 按标题去重。这不丢信息 —— 两条同名待办在屏幕上 label/meta 全一样,
 *   `mentionText` 写进正文的也是同一句「待办「早会」」,留着第二条只是噪音;
 * · `file`/`dir`/`ref` 的 value 本来就唯一。
 *
 * 把这个函数同时用在 key 和去重上,是为了让"key 撞车"这件事**在结构上不可能再发生**:
 * 只要列表是 `mergeMentions` 出来的,同 key 的第二条根本进不了列表。
 */
export function mentionKey(item: MentionItem): string {
  return `${item.kind}:${item.id ?? item.value}`
}

/** 同 key 只留第一条(口径同 `rankSlashCommands` / `dedupeCapabilityNames`:不去挑"哪条更全")。 */
function dedupe(items: MentionItem[]): MentionItem[] {
  const seen = new Set<string>()
  return items.filter((it) => {
    const k = mentionKey(it)
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

/** 命中得比任何档都准的那一层:名字**全等于**你打的字。见 mergeMentions 里的说明。 */
const TIER_EXACT = -1

function baseNameOf(path: string): string {
  const cut = path.replace(/\/+$/, '')
  return cut.slice(cut.lastIndexOf('/') + 1) || cut
}

/** 一条候选在这次查询下的档;-1 = 全等命中(置顶),负数之外同 `rankPath`,不匹配给 null。 */
function tierOf(q: string, text: string): number | null {
  const lower = text.toLowerCase()
  if (lower === q || baseNameOf(lower) === q) return TIER_EXACT
  const t = rankPath(q, lower)
  return t < 0 ? null : t
}

/**
 * 合并出最终列表。
 *
 * `files` / `dirs` 是主进程**已经筛过也排过**的(`fs.findFiles` / `fs.findDirs` 里跑的
 * 就是 `rankMatches`),这里只重新算一次档用来决定它们和别的源怎么交错,同档内的相对
 * 次序原样保留(`Array#sort` 稳定)。`extras` 是渲染层自己缓存的那三源(ref / 待办 /
 * 会话),**没筛过**,在这儿按同一把尺子筛。
 */
export function mergeMentions(
  rawQuery: string,
  files: readonly string[],
  dirs: readonly string[] = [],
  extras: readonly MentionItem[] = []
): MentionItem[] {
  const fileItems = files.map<MentionItem>((p) => ({ kind: 'file', value: p, label: baseNameOf(p), meta: p }))
  const q = rawQuery.trim().toLowerCase()
  // 空 query:今天的 `@` 是什么样,现在还是什么样(文件档的空串语义见 rankMatches)。
  if (!q) return dedupe(fileItems)

  // ⚠️ 这儿**也筛一遍**,不只是打档:主进程回的那一批是**上一个查询词**的结果,直到下一趟
  //    IPC 落地为止(100ms 防抖 + 一趟往返)。老代码里整张列表一起过期,看起来只是"慢半拍";
  //    多源之后不筛就更难看了 —— 新查询词的命中排在上面,下面跟着一串跟它毫无关系的文件,
  //    像是匹配规则坏了。筛掉不会误杀:主进程用的是同一个 `rankPath`,它选中的必然命中。
  const scored: { item: MentionItem; tier: number }[] = []
  for (const item of fileItems) {
    const tier = tierOf(q, item.value)
    if (tier !== null) scored.push({ item, tier })
  }

  const dirItems = dirs.map<MentionItem>((p) => ({ kind: 'dir', value: p, label: baseNameOf(p), meta: p }))
  let dirsKept = 0
  for (const item of dirItems) {
    const tier = tierOf(q, item.value)
    if (tier === null || dirsKept >= SOURCE_MAX) continue
    dirsKept++
    scored.push({ item, tier })
  }

  // 非文件源:各自筛、各自封顶。档好的在前,同档短名字在前(`main` 该排在 `maintenance` 前)。
  const byKind = new Map<MentionKind, { item: MentionItem; tier: number }[]>()
  for (const item of extras) {
    const tier = tierOf(q, item.label)
    if (tier === null) continue
    const bucket = byKind.get(item.kind) ?? []
    bucket.push({ item, tier })
    byKind.set(item.kind, bucket)
  }
  for (const bucket of byKind.values()) {
    bucket.sort((a, b) => (a.tier !== b.tier ? a.tier - b.tier : a.item.label.length - b.item.label.length))
    // ⚠️ **先去重再封顶**。反过来的话三条同名「早会」会把待办这一源 SOURCE_MAX 的配额吃光,
    //    去重完只剩一行 —— 那是把一个 key 撞车的 bug 修成了一个"列表莫名其妙变短"的 bug。
    //    配额的语义是"这一源最多占几行",重复项不该算进去。
    const seen = new Set<string>()
    const uniq = bucket.filter((b) => {
      const k = mentionKey(b.item)
      if (seen.has(k)) return false
      seen.add(k)
      return true
    })
    scored.push(...uniq.slice(0, SOURCE_MAX))
  }

  scored.sort((a, b) => (a.tier !== b.tier ? a.tier - b.tier : KIND_ORDER[a.item.kind] - KIND_ORDER[b.item.kind]))
  // 兜底再去一次重:上面是**按源**去的,跨源同 key 理论上不该有(kind 是 key 的一部分),
  // 但这一条是 React 唯一的保障,宁可多扫一遍 —— 它保证的是「这个函数的返回值里 key 唯一」,
  // 而不是「我检查过的那几条路上 key 唯一」。
  return dedupe(scored.map((s) => s.item))
}

/**
 * 选中之后干什么 —— 这是两类,不是一类:
 *
 * · `attach` —— 文件、文件夹:它们是"我指着这块内容让你去看",@token 从正文里切掉、
 *   换成一枚 chip(纯 textarea 装不下行内富文本,chip 就是那个行内引用)。
 * · `text`  —— git ref、待办、最近会话:它们是**句子里的一个词**(「把 @main 和 magit
 *   比一下」),切成 chip 反而把话说断了。而且这三样引擎那边都能自己解析:ref 走 git,
 *   待办和会话走进程内的 `mcp__selena__list_tasks` / `list_recent_sessions`
 *   (main/butler-tools/,主对话的 MCP 表里有这台服务器 —— 见 main/mcp.ts 的
 *   `out['selena']`),所以写一句人话过去不是"悬空的指针"。
 */
export function mentionApply(kind: MentionKind): 'attach' | 'text' {
  return kind === 'file' || kind === 'dir' ? 'attach' : 'text'
}

/**
 * 走 `text` 那一档时,往正文里写什么。
 *
 * ref 原样写(它本来就是命令行里能用的那个词);待办和会话包一层「」并点明是哪一类 ——
 * 少了这层,正文里只剩一个光秃秃的标题,读的人(和引擎)都不知道那是待办还是别的什么。
 *
 * 会话那一档写的是**记录路径**(`{@link MentionItem.path}`),这是 2026-09-19 改的。原来写
 * 的是 id,而那个 id **没有任何工具吃得下** —— `mcp__selena__*` 那套主对话是有的,但里面
 * 没有一条按 sessionId 寻址(`search_history` 只吃 `query`,`list_recent_sessions` 只按小时
 * 往回列)。标题又对不上:这一头是 CLI 改写过的摘要,那一头是首条消息的前 80 字。于是
 * "引用了一段会话"实际等于**给了她一个读不回来的指针**,而她会拿标题去搜、搜不到还不报错。
 * 给路径就不一样了:Read/Grep/Glob 是她本来就有的。
 *
 * 拿不到路径时**退回写 id**(远程项目:记录躺在那台节点上,控制面算不出对面的 home)。
 * id 至少还能和 `list_recent_sessions` 的每一行对上(main/butler-tools/misc.ts 带着它)。
 *
 * ⚠️ 两者都没有时**一个括号都不写**:空括号比不写更糟 —— 引擎会拿空串去搜。
 */
export function mentionText(item: MentionItem): string {
  if (item.kind === 'task') return `待办「${item.value}」`
  if (item.kind === 'session') {
    const ptr = item.path ? `(会话记录 ${item.path})` : item.id ? `(会话 id ${item.id})` : ''
    return `之前那段会话「${item.value}」${ptr}`
  }
  return item.value
}
