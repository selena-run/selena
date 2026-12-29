// Bridge contract fragment: the `project` namespace of window.api. See ./index.ts.

import type { EnginePick } from '../engine-binding'
import type { ProjectList } from '../project'
import type { LayerSettings } from '../settings-bindings'

/**
 * Projects — the working directory the agent / preview / dev server operate in.
 * The renderer names projects by id only; main owns the id→dir mapping (S3).
 */
export interface ProjectApi {
  /** List all projects + the current one. */
  list: () => Promise<ProjectList>
  /**
   * Create a new project folder and switch to it.
   * `dir`(可选)= 人自己挑的存放目录(配 `harness.pickLocalParent`)——项目文件夹建在
   * `<dir>/<name>` 下面。不给就走老路:建在 Selena 自己 managed 的目录里。
   * `harnessId`(可选)= 绑哪台**本机**引擎;不给 = 设置里标了默认的那台(远程节点 / 未实现的引擎不认,回落本机 Claude)。
   */
  create: (name?: string, dir?: string, harnessId?: string) => Promise<ProjectList>
  /**
   * Open an existing real folder via the OS dialog; switch to it. Resolves the new list, or null if canceled.
   * `harnessId` 同 `create`;目录已经登记过就复用原记录,引擎不动。
   */
  openFolder: (harnessId?: string) => Promise<ProjectList | null>
  /**
   * 给项目改个名(leader `p R`,spacemacs 的 `SPC p R`)。
   *
   * ⚠️ **只改显示名,文件夹不动** —— `dir` 是这个项目的授权根,改它等于换了一个项目。
   * 空名字 / 未知 id ⇒ 回 null(调用方据此说一句,别静默)。名字超过 40 字会被截。
   */
  rename: (id: string, name: string) => Promise<ProjectList | null>
  /** Switch the current project. Resolves the updated list. */
  setCurrent: (id: string) => Promise<ProjectList>
  /**
   * 重排项目 —— 标签条的顺序就是注册表数组的顺序,所以拖拽落位和「最后打开的排最后」都走它。
   * 给一份**完整**的 id 序列(未点名的项目会被接到末尾)。只排序:不建、不删、不切当前项目。
   */
  reorder: (ids: readonly string[]) => Promise<ProjectList>
  /**
   * 关闭项目 — stop working on it, but KEEP it in the registry (it stays in the project
   * list, ready to reopen). Lets go of everything main holds open for it: live agent
   * sessions END (their CLI subprocesses die — warn the user first if any are running),
   * the dev server stops, the file watcher and its stamped terminals go away. The
   * conversations themselves live on the renderer side and can resume when reopened.
   */
  close: (id: string) => Promise<boolean>
  /**
   * 移出列表 — drop a project from the registry too, so it stops existing as far as
   * Selena is concerned. Does everything `close` does. NOTHING on disk is touched: the
   * folder and its transcripts stay byte-for-byte. Resolves the updated list, or null if
   * the id is unknown or is the daily workspace (which can't be removed).
   */
  remove: (id: string) => Promise<ProjectList | null>
  /**
   * 工具条项目药丸(设计文档 §6.6②③):写这个项目的层级覆盖——今天只有
   * 账号(`accountId`)和 MCP 项目层(`mcp`)两个字段真的被写。
   *
   * ⚠️ **整层替换,不是逐字段合并**(同 `HarnessCard` 那颗「这台单独配」的规矩)——
   * 调用方必须自己把现有 `project.layer` 展开进来,只改要改的那个字段,否则「改账号」会
   * 顺手把已经写好的 MCP 覆盖抹掉。`null` = 清掉整层(恢复跟随「项目所在节点 → 全局」)。
   * 改动只影响**之后**开的回合,不动正在跑的那条。
   */
  setLayer: (id: string, layer: LayerSettings | null) => Promise<ProjectList>
  /**
   * 这个项目改用哪个「引擎 + 账号」。引擎变了就换到**同一台机器**上跑那个引擎的节点(没有就登记一条),工作目录不动;
   * MCP / 技能那些项目级设置照旧。只影响之后新开的对话。`error` 是能直接显示的话,这时什么都没改。
   * `gap` = 换成了,但项目所在的那台 VM 上这个引擎还没装或者没登录,也是能直接显示的话。
   */
  setEngine: (id: string, pick: EnginePick) => Promise<{ projects: ProjectList; error?: string; gap?: string }>
  /**
   * 告诉主进程**标签条上现在摆着哪几个项目**(按条上的顺序)。
   *
   * ⚠️ 这是条**通知,不是设置** —— 哪些项目开着是渲染层说了算的状态(`useProjects` 的
   * `openProjectIds`,落在 localStorage),主进程这边存的只是一份**副本**,给自己没有界面的
   * 那些消费者用。今天唯一的消费者是手机:`chat.projects` 的 `open` 字段。
   *
   * 为什么不把这块状态搬进 `PersistedState`:那个 blob 是**整块覆写**的,而这条信息要
   * "一变就到",搬过去等于把它挂在 `persistSig` 的节奏上,还要连带改 App.tsx 的水合路径
   * (那个文件同时有别的会话在动)。副本的代价写在 `listProjectsForPhone` 那头:主进程
   * 还没被告知过时回 `undefined`(**不是空数组**),手机据此退回"全量平铺",不替它猜。
   */
  setOpen: (ids: readonly string[]) => void
  /**
   * 打字心跳:**这个项目里刚有过键盘输入**(编辑器 / 终端 / 聊天输入框)。通知,没有回值。
   *
   * 给活动采样器分工时用(主进程 attention-signal.ts,方案稿 activity-autoclock §3.1)——
   * 主进程自己看不见渲染层里的打字。**只报"有输入"和项目 id,不带任何按键内容。**
   * 节流在调用方(typing-heartbeat.ts,每个项目最多 15s 一次),这里一次调用就是一条 IPC。
   */
  noteTyping: (projectId: string) => void
}
