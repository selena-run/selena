// **helm** —— 「一个框里摆几个来源,每条候选都不止一种用法」的那一层。**纯数据 + 纯函数**,
// 不认识 React、不认识 DOM(组件在 renderer/helm.tsx)。
//
// ── 它不是第五块面板 ────────────────────────────────────────────────────────
// 仓里已经有四块**长得一样但各写各的**贴底面板:minibuffer(问一句话)、M-x(找命令)、
// ⌘P(找文件)、swoop(在这条对话里找)。它们共用骨架、共用 markHits、共用 list-nav,
// 但**各只有一种回车**。helm 相对 vertico / ivy 的全部差别恰好落在这里。
//
// 所以这一层要补的是三条原语,而不是再摆一块面板:
//   ① **多来源**:一个框里同时列文件、命令、待办,各自带抬头和条数;
//   ② **候选 × 动作**(⌃Z;2026-11-11 前是 ⇥):一个文件真实想干的事至少五件,不是只有"打开";
//   ③ **标记 + 批量**(⌃⎵):三个文件一次 @ 进对话。仓里此前一个多选都没有。
// 再加两条会话能力:看一眼不关(follow / ⇥ 或 ⌃J)、恢复上一次(resume)。
//
// 做成第五块面板的话,一年后仓里会有五块贴底面板、五套焦点抢夺、五处 markHits —— 那正是
// minibuffer.tsx 文件头当初要消掉的局面(那时是四份互不相认的 prompt 实现)。
//
// ── 三条纪律(写在这儿,别在别处再解释一遍)────────────────────────────────
// ① `run` **恒收数组**。让"批量"是默认形状,而不是事后给每个动作补一个 runMany。
// ② `actions[0]` **就是回车**,不另设 defaultAction 字段。两个地方表达同一件事,必然有
//    一天对不上;而对不上的表现是"回车干了另一件事",这类 bug 没有任何界面痕迹。
// ③ 源**只声明自己是什么**,不知道自己被谁组装。「文件源」在 ⌘P 里和在 helm-mini 里是
//    同一个对象、同一串动作 —— 不能出现"在这个入口能 @ 进对话、在那个入口不能"。

import type { MatchRange } from '../../../shared/path-match'

// ── 一行长什么样 ────────────────────────────────────────────────────────────

/**
 * 一条候选画出来的样子。**只有字符串和下标** —— 不收 React 节点。
 *
 * 收节点的话这个文件就得 import React,而它同时被主进程侧的单测读;更实际的理由是:
 * 让源自己拼 JSX 等于让每个源自己决定行的排版,四个源四种行高 —— 那是这一层要消掉的。
 *
 * 三列(主 / 附注 / 右端键帽)是从现有那四块面板倒推出来的**最小公倍数**:
 * M-x 是 `id + 中文 + 键位`,找文件是 `文件名 + 目录`,swoop 是 `正文 + 第几轮`。
 */
export interface HelmRow {
  /** 主列。M-x 的 id、「找文件」的文件名、swoop 的那行正文。 */
  main: string
  /** 主列里命中的字。下标落在**打分用的那个原串**上,配 `mainOffset` 平移。 */
  mainHits?: readonly MatchRange[]
  /**
   * `main` 这段文字在原串里的起点。
   *
   * ⌘P 把一条路径拆成「文件名」和「目录」两段分别渲染,而命中区间是落在**整条路径**上的
   * —— 少了这个位移就会亮到隔壁那半截去(这正是 ui-shared 的 markHits 第三个参数)。
   */
  mainOffset?: number
  /** 右边那列小字:命令的中文名、文件的目录、待办的截止时间。emacs 那边叫 marginalia。 */
  meta?: string
  metaHits?: readonly MatchRange[]
  metaOffset?: number
  /** 最右端画成键帽的那一小段(命令的键位、对话的 ⌘1),几种按法就给几个、一个一副键帽。空 = 不画,**不画占位符**。 */
  key?: string | readonly string[]
  /**
   * 最右那列是**一句话**,不是键位。`⌥M p f` 分档时那列画的是「12 分钟前」。
   *
   * 少了这一格的下场是那句中文被画成一枚键帽(`.kbd` 是按 `key` 非空**无条件**加的),
   * 屏幕上就是一个写着「12 分钟前」的按键 —— 看着像"按这个键能做什么",而它压根不是键。
   * 与 `mainProse` 同一个路子:这是一句**关于内容是什么**的声明,不是让源自己挑样式。
   */
  keyProse?: boolean
  /**
   * 鼠标停上去的那句提示。不给就用 `main`。
   *
   * 它存在的理由是**那一行是拆开画的**:文件那条的 `main` 只有文件名、`meta` 那半截目录还
   * 带省略号,两段拼起来都不是一条能复制的路径。给一句完整的原文,悬停就仍然答得出
   * "这到底是哪一个"。e2e 探针读的也是它(比拼两个 span 的文本稳)。
   */
  title?: string
  /**
   * 主列是**自然语言**,不是标识符/路径。
   *
   * 只影响一件事:等宽还是正文字体。默认等宽 —— 现有的源(文件、命令)主列全是要**逐字符
   * 对齐着扫**的东西,等宽是对的。swoop 的主列是她说过的一句中文,用等宽画出来字距会散开,
   * 读起来像代码。这是一句**关于内容是什么**的声明,不是让源自己挑字体:挑字体的口子一开,
   * 四个源四种排版,那正是这一层要消掉的东西。
   */
  mainProse?: boolean
  /**
   * 要画图标的话,给一个**文件名** —— 画什么由渲染层的图标主题决定。
   *
   * 不在这里给节点的理由同上;给文件名而不是给图标 id 是因为图标主题认的就是文件名
   * (icons.ts 的 `file(name)`),多一层映射只是多一处会漂的对应关系。
   */
  icon?: string
  /** `icon` 给的是一个**目录**名 —— 画文件夹那套图标。 */
  iconDir?: boolean
}

// ── 动作 ────────────────────────────────────────────────────────────────────

export interface HelmAction<T> {
  /**
   * 这条动作的**稳定 id**(React key、单测认它)。同一个源里不许重复 —— 由
   * {@link assertSource} 在开发期抓。
   *
   * ⚠️ 2026-12-25 起它**不再是一记能按的键**:动作菜单照原版 helm —— 打字是筛选动作,
   * 直接执行走 F1–F12(第几条就是第几个)。
   */
  key: string
  label: string
  /**
   * 不进菜单就能按的那记组合键(helm 的 `M-D` 删除、`M-R` 改名)。写成签名
   * (`alt+shift+d`),与键位表同一种写法。菜单里照着它画键帽。
   * 两段的(`ctrl+c ctrl+e`)只认 ⌃C 打头 —— 那是这块面板唯一的前缀。
   */
  chord?: string
  /**
   * **没标记时吃整个源**,而不是高亮那一条(helm-ag 的批量编辑:`C-c C-e` 编辑的是全部命中)。
   * 标记过就照旧只吃标记的。
   */
  whole?: boolean
  /** 一句话说清后果。危险动作在这儿把话说死。 */
  hint?: string
  /**
   * 标记了多条时这条动作还成立吗。**默认成立** —— 见文件头纪律 ①。
   * 写 `false` 的都是"对三个文件做没有意义"的那种(比如「在改动列表里定位」)。
   */
  bulk?: boolean
  /** ⚠️ 恒收数组。没标记时数组里就一条(高亮那条)。 */
  run: (picks: readonly T[]) => void | Promise<void>
}

/**
 * 「面板不关,但往前走一步」—— 回车进目录、⇥ 补全、⌃L 上一级都是它。
 *
 *  · `q`:换成这一串查询;`at` 是换完之后要停在哪条上({@link HelmSource.keyOf} 给的那个身份)。
 *  · `reopen`:这块面板得换成另一块(helm-ag 换搜索目录)。**不算取消** —— onCancel 不会被调。
 *  · `say`:走不动,说一句为什么。
 */
export type HelmStep = { q: string; at?: string } | { reopen: () => void } | { say: string }

export interface HelmSource<T> {
  id: string
  /** 分组抬头:「文件」「命令」「打开的对话」。 */
  title: string
  /**
   * 给查询串,给候选。同步优先;返回 Promise 的源在结果回来之前画「正在找…」。
   *
   * ⚠️ **别在这里做缓存**。她流式回话时候选一直在变,一份停在旧内容上的候选表会把人
   * 带到一个已经不在那儿的位置上(现版 swoop 的第五条毛病就是这个)。
   */
  candidates: (q: string) => readonly T[] | Promise<readonly T[]>
  render: (t: T, q: string) => HelmRow
  /**
   * 这条候选的**稳定身份**。标记集合、React key 都用它。
   *
   * 不能用下标:筛一下下标全变,而标记是跨查询串活着的(标三个文件、再打两个字缩小范围、
   * 然后一起 @ 进对话)。也不能用 render 出来的主列文字:两条候选的主列可能一样
   * (两个目录下的同名文件)。
   */
  keyOf: (t: T) => string
  /** ⚠️ 第一条就是回车(纪律 ②)。空数组不合法。 */
  actions: readonly HelmAction<T>[]
  /** 看一眼不关(⇥ / ⌃J;有它 ⇥ 就是看一眼,没有 ⇥ 才退回补全/动作菜单):滚到那一处、把文件读出来。不给就是这个源没有可预览的东西。 */
  follow?: (t: T) => void
  /**
   * 回车落在这一条上时**不关面板、走一步**(目录 = 进去)。给 null = 照常跑 `actions[0]`。
   *
   * 只在「没有标记、按的就是回车」时问 —— 标了三个再按回车是批量执行,不是往里走。
   */
  enter?: (t: T, q: string) => HelmStep | null
  /** ⇥ / ⌃J 的走一步(目录 = 进去、文件 = 补全文件名)。给 null 才轮到 `follow`。 */
  persist?: (t: T, q: string) => HelmStep | null
  /** 页脚上 ⇥ 那一格写什么。不给:有 `follow` 就写「看一眼不关」,没有就不画。 */
  persistHint?: string
  /** ← / → 按什么分段跳(helm-ag:按文件)。不给 = ← / → 是上 / 下一个源。 */
  groupOf?: (t: T) => string
  /** ⌃C ⌃Y 填进输入框、⌃C ⌃K 复制走的那段字。不给就用 `render().main`。 */
  fill?: (t: T) => string
  /**
   * 高亮挪到哪条就自动 follow 一次(helm 的 follow-mode)。
   *
   * 分开是必须的:swoop **要**(选哪条原文就滚到哪条,那是它存在的理由),
   * ⌘P **不能**(上下走一遍等于把十个文件依次打开)。
   */
  followAuto?: boolean
  /** 这个源的候选能不能被标记。默认能。 */
  markable?: boolean
  /**
   * 这一源**默认折着**,人按 ⌃⌥E 才展开(swoop 的「工具输出」:几百行 bash 输出会把对话
   * 正文整个淹掉)。
   *
   * ⚠️ 是「默认折着」不是「空查询串时折着」(2026-08-17 改的,原名 `foldWhenIdle`)。
   * 那一版的前提是"空查询串会把所有候选都列出来",而 swoop 恰恰**空查询串一条都不列** ——
   * 于是它折的永远是一张空单子,真正会淹人的那种情形(打了字、bash 输出里 37 处命中)
   * 一次都折不到。淹没是**有查询串时**才发生的事,折叠也就得在那时候成立。
   */
  foldByDefault?: boolean
  /**
   * 上一次 `candidates` **截掉了多少条没给**。0 / 不给 = 一条没截。
   *
   * ⚠️ 有上限的源必须报这个数。「文件」封顶 100 条、swoop 封顶 200 条,而抬头右端画的是
   * "列出来几条" —— 不报的话那个数看着就是全部,人会照着它下"就这些了"的判断。**静默截断
   * 比截断本身糟得多**:截断只是少看见几条,静默截断是一句假话。
   *
   * 它是 `candidates` 顺手写进来的**可变字段**(源是每次开面板现造的对象,不共享)。面板在
   * 调完 candidates 的当下把它抄进 {@link HelmGroup} —— 之后画的是那份快照,不是这里,
   * 所以异步源回来晚了也不会串到别的查询串上。
   */
  overflow?: number
}

// ── 压平:多个源 → 一条能用 ⌃N 连续走的线 ──────────────────────────────────

/** 一个源这一轮的结果。`pending` = 异步源还没回来。 */
export interface HelmGroup {
  source: HelmSource<unknown>
  items: readonly unknown[]
  pending?: boolean
  /** 这一组此刻是折起来的(foldByDefault 且人还没按 ⌃⌥E 展开)。 */
  folded?: boolean
  /** 这一轮源截掉了多少条(见 {@link HelmSource.overflow})—— 调完 candidates 抄下来的快照。 */
  overflow?: number
}

/** 压平之后的一条。`si` = 它属于第几个源(画抬头、找动作都要用)。 */
export interface HelmEntry {
  si: number
  item: unknown
  /** 全局唯一:`源id + NUL + 源内身份`。标记集合存的就是这个。 */
  key: string
}

/**
 * 分隔符。⚠️ **写转义,不许敲真的 NUL 字节** —— 源码里嵌一个 0x00,git / grep /
 * `file(1)` 会一致把整个文件判成二进制(grep 只回一句 "Binary file matches",
 * 连自己写的注释都搜不出来)。2026-08-17 就这么栽过一次。
 */
const SEP = '\u0000'

/** 全局身份。用 NUL 分隔 —— 路径、命令 id、行文本里都不可能出现它。 */
export function entryKey(sourceId: string, own: string): string {
  return `${sourceId}${SEP}${own}`
}

/**
 * 把各源的候选压成一条线。**折起来的源贡献 0 条** —— 折叠不是"画小一点",是"此刻不在
 * 这条线上",不然 ⌃N 会走进一片看不见的候选里。
 */
export function flattenGroups(groups: readonly HelmGroup[]): HelmEntry[] {
  const out: HelmEntry[] = []
  groups.forEach((g, si) => {
    if (g.folded) return
    for (const item of g.items) {
      out.push({ si, item, key: entryKey(g.source.id, g.source.keyOf(item)) })
    }
  })
  return out
}

/**
 * ⌃O:跳到**下一个源**的第一条(dir = -1 则是上一个源的第一条)。
 *
 * 和 ⌃N 的分工照 helm:⌃N 跨源边界连续走(走到「文件」最后一条再按一下就进下一档),
 * ⌃O 才是"整段跳过去"。**两头绕回**(helm 的 `helm-next-source` 就是这样;准绳场景
 * source-wrap),所以只有一个源时回到它自己的第一条。
 */
export function nextSourceStart(entries: readonly HelmEntry[], from: number, dir: 1 | -1): number {
  if (entries.length === 0) return 0
  const cur = entries[Math.max(0, Math.min(from, entries.length - 1))]?.si ?? 0
  // 列表里真有候选的那几个源,按画的顺序。空源跳过 —— 它没有"第一条"可落。
  const srcs = [...new Set(entries.map((e) => e.si))]
  const to = srcs[(srcs.indexOf(cur) + dir + srcs.length) % srcs.length]
  return entries.findIndex((e) => e.si === to)
}

/**
 * ← / →:在**同一个源里**跳到上 / 下一段的第一条(helm-ag 的「上 / 下一个文件」)。
 * 到头不绕回,原地不动。`groupOf` 见 {@link HelmSource.groupOf}。
 */
export function nextGroupStart(
  entries: readonly HelmEntry[],
  from: number,
  dir: 1 | -1,
  groupOf: (item: unknown) => string
): number {
  const cur = entries[from]
  if (!cur) return from
  const same = (i: number, g: string): boolean =>
    !!entries[i] && entries[i].si === cur.si && groupOf(entries[i].item) === g
  let i = from
  const here = groupOf(cur.item)
  while (same(i, here)) i += dir
  const e = entries[i]
  if (!e || e.si !== cur.si) return from
  if (dir === 1) return i
  const g = groupOf(e.item)
  while (same(i - 1, g)) i -= 1
  return i
}

/** ⌥⇧9 / ⌥⇧0(helm 的 `M-(` / `M-)`):上 / 下一条已标记的。没有就原地不动。 */
export function nextMarked(
  entries: readonly HelmEntry[],
  marks: ReadonlySet<string>,
  from: number,
  dir: 1 | -1
): number {
  for (let i = from + dir; i >= 0 && i < entries.length; i += dir) if (marks.has(entries[i].key)) return i
  return from
}

/** 源内身份在哪一条上(不问是哪个源)。找不到给 -1。 */
export function indexOfOwn(entries: readonly HelmEntry[], own: string): number {
  return entries.findIndex((e) => e.key.slice(e.key.indexOf(SEP) + 1) === own)
}

/** 页脚那个 `L3`:高亮这条是**它那一源里**的第几条(1 起)。helm 的状态行就是这么数的。 */
export function lineInSource(entries: readonly HelmEntry[], active: number): number {
  const cur = entries[active]
  if (!cur) return 0
  let first = active
  while (first > 0 && entries[first - 1].si === cur.si) first -= 1
  return active - first + 1
}

// ── 标记与批量 ──────────────────────────────────────────────────────────────

/**
 * 这一次动作作用在哪几条上。
 *
 * **有标记就只认标记**,高亮那条不额外算进去 —— 哪怕高亮此刻正停在一条没标记的候选上。
 * 反过来(把高亮也算上)会让「标了 3 条」的页脚和实际执行的 4 条对不上,而页脚上那个
 * 数字是这块面板在标记态下唯一的安全绳。
 *
 * 顺序恒按列表顺序,不按标记的先后 —— 「一起打开这三个文件」的开法要可预期。
 */
export function picksFor(
  entries: readonly HelmEntry[],
  marks: ReadonlySet<string>,
  active: number
): HelmEntry[] {
  if (marks.size > 0) {
    const picked = entries.filter((e) => marks.has(e.key))
    if (picked.length > 0) return picked
    // 标记的那几条被查询串筛没了 —— 退回高亮那条。空数组会让回车静默什么都不做。
  }
  const e = entries[active]
  return e ? [e] : []
}

/** {@link HelmAction.whole} 的动作吃哪几条:标记过就是标记的,否则是高亮所在那个源的全部。 */
export function wholePicksFor(
  entries: readonly HelmEntry[],
  marks: ReadonlySet<string>,
  active: number
): HelmEntry[] {
  const picked = entries.filter((e) => marks.has(e.key))
  if (picked.length > 0) return picked
  const si = entries[active]?.si
  return entries.filter((e) => e.si === si)
}

/** 标记了 n 条时,这条动作成立吗(见 HelmAction.bulk)。 */
export function actionEnabled(a: HelmAction<never>, n: number): boolean {
  return n <= 1 || a.bulk !== false
}

/** 不成立时页脚上那句理由。**画灰还要给理由** —— 灰着不说话的按钮是本仓一直在拆的东西。 */
export function actionOffReason(a: HelmAction<never>, n: number): string {
  return actionEnabled(a, n) ? '' : `「${a.label}」一次只能对一条,现在标了 ${n} 条`
}

// ── 开发期自检 ──────────────────────────────────────────────────────────────

/**
 * 一个源立不立得住。**开发期抛**,不做运行期兜底 —— 这三条错全都是写源时的手误,
 * 而它们的运行期表现都是"回车没反应 / 菜单里两条动作串了",最难查的那一类。
 */
// 它只读 id 和 actions 的 key,和候选的类型无关 —— 收结构而不是收 `HelmSource<T>`,
// 调用点(一个会话里几个源各是各的 T)就不用先 `as` 一下。`as` 才是这里真正的风险:
// 一旦养成习惯,某天把一个根本不是源的东西 cast 进来也不会有人拦。
export function assertSource(s: { id: string; actions: readonly { key: string }[] }): void {
  if (s.actions.length === 0) throw new Error(`helm 源「${s.id}」没有动作 —— 回车会没反应(见纪律 ②)`)
  const seen = new Set<string>()
  for (const a of s.actions) {
    if (seen.has(a.key)) throw new Error(`helm 源「${s.id}」的动作键 ${a.key} 重复了`)
    seen.add(a.key)
  }
}
