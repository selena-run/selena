// ─────────────────────────────────────────────────────────────────────────────
// 「把系统 `~/.claude` 的会话数据接进 Selena 自己的 claude-home」那件事的**形状**。
// ─────────────────────────────────────────────────────────────────────────────
//
// 逻辑在 `main/claude-home-migrate.ts`(纯 fs、只在主进程跑),形状放这儿的理由同
// `main/harness-fs.ts` 的 `NodeSessionRow`:它要过桥给设置页画那张账,而渲染层 import
// 不到 main。两边都 import 这一份,不做两份 —— 两份分叉的表现是界面上少显示一项,而"少显示
// 一项"恰好是这次要修的病的形状(见 claude-home-migrate.ts 顶注)。
//
// 零依赖、零 import:两端(main / renderer)都能拿。

/** 一项(`projects/` / `file-history/` / `history.jsonl`)的账。 */
export interface ClaudeHomeItemPlan {
  name: string
  /** 人话说明 —— **由主进程给**,渲染层不再写第二份(那两份必然分叉)。 */
  what: string
  /** 系统那侧压根没有这一项。不是错误,照实显示为 0。 */
  exists: boolean
  files: number
  bytes: number
  /** 顶层 `<uuid>.jsonl` 的个数 —— 只有 `projects/` 有意义(人真正关心的「多少段历史」)。 */
  sessions: number
  /** 目标侧已经有同名的东西 ⇒ 这一项会走"下钻合并、同名不覆盖"那条路。 */
  collides: boolean
}

/** 动手前那张账 —— **只看不动**的结果。 */
export interface ClaudeHomeMigrationPlan {
  /** 系统那份(`~/.claude`)。 */
  from: string
  /** Selena 自己那份(`<userData>/claude-home`)。 */
  to: string
  /** 两个根就是同一个目录(没设 `CLAUDE_CONFIG_DIR`)⇒ 无事可做,其余字段全零。 */
  sameRoot: boolean
  items: ClaudeHomeItemPlan[]
  sessions: number
  files: number
  bytes: number
}

/**
 * 设置页拿到的那份状态 = 账 + 「此刻这个实例的 userData 是调试那份吗」。
 *
 * `devProfile` **必须过桥**:同一颗按钮在 `npm run dev` 起的实例里搬去的是
 * `<appData>/selena-dev/claude-home`,而人想搬进的几乎一定是正式那份。这件事渲染层自己
 * 判不出来(它看不到 userData 路径),而判错的代价是 770MB 搬进一个调试目录 —— 所以由
 * 主进程说,界面照着它大声警示。
 */
export interface ClaudeHomeStatus extends ClaudeHomeMigrationPlan {
  devProfile: boolean
}

/** 搬完之后的账。`kept`/`failed`/`skipped` 不为 0 时**必须让人看见**。 */
export interface ClaudeHomeMigrationReport {
  /** 真的搬过去的文件数。 */
  moved: number
  /** 其中靠"整目录一次 rename"搬过去的文件数(诊断用:解释为什么几百 MB 是秒级的)。 */
  fast: number
  /** 目标已有同名文件,没敢覆盖,源留在原处的。 */
  kept: number
  /** 搬失败的(权限/磁盘)。 */
  failed: number
  /** 既不是普通文件也不是目录(符号链接等),跳过没动的。 */
  skipped: number
  bytes: number
  /** 非空 = 整件事没开始做(两个根是同一个 / 源不存在)。**不是** best-effort 里的单条失败。 */
  note?: string
}
