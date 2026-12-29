// Project model — shared across main <-> preload <-> renderer.
//
// A "project" is the working directory the agent, dev server, and preview all operate
// in. Three kinds (dual-track, per the plan review M6):
//   - managed : Selena-created folder under userData (safe by construction)
//   - opened  : an existing real folder the user picked via the OS dialog (its realpath
//               is recorded in the main-owned registry as the authorization root)
//   - general : the reserved singleton "日常工作台" (id 'general'). A neutral daily
//               workspace for non-project chores (notes, files, Q&A, ops), backed by a
//               VISIBLE folder (~/Selena) so its files are findable in Finder. Behaves
//               like a managed dir for auth, but drives a neutral (non-website) UX.
//
// SECURITY: the renderer refers to projects by `id` only. The MAIN process owns the
// id → dir mapping (projects.json) and is the sole authority on which dirs exist; the
// renderer can never make the agent run in an arbitrary path it invents (S3 model:
// "authorized dirs + realpath guard"). `dir` is included here for display only.

import type { LayerSettings } from './settings-bindings'

export type ProjectKind = 'managed' | 'opened' | 'general'

/** Reserved id + folder name of the singleton daily workspace (日常工作台). */
export const GENERAL_PROJECT_ID = 'general'
export const GENERAL_FOLDER_NAME = 'Selena'

export interface Project {
  id: string
  name: string
  kind: ProjectKind
  /** Absolute path (display/tooltip only — main resolves id→dir authoritatively). */
  dir: string
  /**
   * Which harness runs this project's agent turns. Optional for back-compat:
   * absent (old projects.json rows) means the built-in local Claude Code harness
   * (LOCAL_CLAUDE_HARNESS_ID = 'local'). Consumers resolve it as `harnessId ?? 'local'`,
   * so no rewrite of existing rows is needed. Like `dir`, this is main-owned: the
   * renderer only carries the id; main is the authority on what that harness is and
   * where it runs (§8). For a remote harness, `dir` is a path on the EXECUTION NODE,
   * not the host — that's how "code follows the execution plane" (it never lands on the host disk).
   */
  harnessId?: string
  /**
   * 这个项目**在本机的老家**(只有 `opened` 项目被搬到远程引擎时才写)。
   *
   * 为什么非记不可:`opened` 项目的 dir 是人自己挑的一个任意路径,一旦搬进 VM,那个路径就从
   * 登记项里消失了 —— 再想搬回本机时,控制面**无从知道**它原来在哪(`managed`/`general` 能算出来:
   * 一个在 `userData/projects/<id>`,一个在 `~/Selena`;`opened` 没有这种规律)。没有它,搬出去
   * 就是一条单程路,回来只能让人再挑一次目录、而且挑错了就是把两份代码混在一起。
   *
   * 搬回本机(或换成本机某个新落点)之后就**删掉** —— 它描述的是「现在不在家」这个状态,
   * 留着一个已经失效的老家路径会在下一次搬迁时把文件送回一个错的地方。
   */
  originDir?: string
  /**
   * 这个项目的层级覆盖(设计文档 §2.3/§6.5.6):主对话的账号/压缩窗口/
   * 放行名单在「项目」这一层的钉法。缺席 = 跟随「项目所在节点 → 全局默认」那条链。
   */
  layer?: LayerSettings
  /**
   * 语言服务(LSP)在这个项目上的开关(lsp-code-navigation-2026-10-20.md §9 第二档)。
   * 缺席 = 这个项目还没表过任何态。
   */
  lsp?: ProjectLspSettings
}

/**
 * 一个项目的语言服务开关。两档都是**三态**(缺席 / true / false),缺席不是 false。
 *
 * ⚠️ 这是整个开关设计的要害。§9 定的是「默认全关 + 就地开」:第一次在某个项目的某类文件上
 *    按 ⌥.,当场问「这个项目要开 <server 名> 吗」。要问得出来,就必须能区分
 *    **「没问过」** 和 **「问过了,他说不要」** —— 前者该弹,后者再弹就是骚扰。
 *    用一个 `enabled: boolean` 存这件事,两种下场二选一:要么永远不弹(功能开不起来,
 *    而用户以为键坏了),要么每次都弹。
 */
export interface ProjectLspSettings {
  /** 项目总开关。缺席 = 跟随全局(全局默认开)。false = 这个项目整个不跑语言服务。 */
  enabled?: boolean
  /**
   * 单个 server 在这个项目上的表态:`serverId` → 开/关。
   * **键不在表里 = 没问过**(该弹就地开的那张卡)。
   */
  servers?: Record<string, boolean>
}

/** The whole project registry snapshot the renderer sees. */
export interface ProjectList {
  projects: Project[]
  /** Id of the currently-active project (its dir is the cwd for new sessions/preview). */
  currentProjectId: string
}
