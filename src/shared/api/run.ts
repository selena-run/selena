// Bridge contract fragment: the `run` namespace of window.api. See ./index.ts.
//
// 顶部「项目工具条」那排按钮的全部数据与动作。
//
// ⚠️ **合并与命名都在主进程做,渲染层拿的是成品。** `run:start` 取 exec 读的是同一份合并
// 结果 —— 两边各并一次的话,main 与渲染层对"这条按钮到底跑什么"会有两种答案。
// `mergeCommands` / `labelFor` 是 shared 的纯函数,两边都 import 得到,但**调用点只有 main 一处**。
//
// ⚠️ projectId 一律是最后一个参数,且**必传**:起 pty 是有生命周期的操作,
// src/main/projects.ts 的那条 RULE 要求这类通道显式带项目,不许回落到"当前项目"。

import type { CommandOverride, CustomCommand, MergedCommand } from '../run-commands'

/**
 * 起不来的几种说法。渲染层照它出中文提示,别让按钮"点了没反应"。
 *
 * `remote-node` 和 `spawn-failed` **必须分开**(§8.2 / H7):后者是"这台机器上试过了,没起来"
 * (去查 PATH、查依赖),前者是"根本没试,因为命令要跑的地方不在这台机器上"。混成一句
 * 「起不来」会把人送去查自己的 mac,而项目目录在执行节点里。
 */
export type RunError =
  | 'unknown-command'
  | 'no-project'
  | 'spawn-failed'
  | 'remote-node'
  /**
   * 远程项目 + 宿主执行开着 + **这个项目还没有同意过**。不是失败,是"该问人了":
   * 渲染层弹一句「这条命令要在你这台 mac 上跑,同意吗」,同意之后带 `onHost` 再调一次。
   *
   * 为什么不在 main 里弹权限卡:人**刚刚亲手点了那个按钮**,那已经是一次意图表达。再弹一张
   * 「要不要执行你刚才点的东西」是在训练人对卡片无脑点「是」—— 而那正是权限卡失效的方式。
   * 红线闸(isRedlineBash)一条都没少,它拦的是命令内容,和谁点的无关。
   */
  | 'needs-host-consent'
  /** 同步/起进程那一步自己失败了(rsync 断了、镜像路径撞了真项目)。`message` 里有原话。 */
  | 'host-failed'
  /**
   * 要在执行节点(VM)里跑,但连那条 ssh 都没搭起来(引擎记录里认不出 colima 承载、VM 没起)。
   *
   * 和 `host-failed` 分开的理由和 `remote-node` 一样:两句话把人送去的地方不同 —— 这条是
   * 「去把那台引擎叫起来」,`host-failed` 是「去看这台 mac 上的镜像/rsync」。`message` 里有原话。
   */
  | 'vm-failed'

/**
 * 手上这个文件跑不了的几种。`no-region` = 这种语言单跑一段跑不起来(go、c…),整个文件可以;
 * `bad-path` = 不是项目里的文件。
 */
export type QuickRunError = 'no-project' | 'bad-path' | 'unknown-ext' | 'no-region' | 'too-long'

/**
 * 命令表。**三态**:有正文 / 读不到那台引擎(§8.2 / H7)。
 *
 * 远程项目的命令是从**执行节点**上扫出来的(run-remote.ts),隧道断了的时候必须和「这个项目
 * 确实没有 Makefile」分得开 —— 两者在屏幕上都是一条空工具条,而前者该去重连引擎。
 */
export interface RunListing {
  list: MergedCommand[]
  /** 读不到时给人看的一句话。缺席 = 这一份是完整的。 */
  error?: string
  /** 只有远程项目有。工具条据它画那枚「在哪儿跑」的开关,见 {@link RunHostChoice}。 */
  host?: RunHostChoice
}

/**
 * 这个项目的按钮**在哪儿跑**,以及那个选择此刻可不可选。
 *
 * 状态的家在 main(ProjectRunConfig.runOnHost),渲染层只是画它 —— 所以这里跟着命令表一起下来,
 * 而不是渲染层自己存一份:开关和按钮说的必须是同一件事,两份状态就会有"开关显示 Mac、命令
 * 其实打进了 VM"这种最坏的错。
 */
export interface RunHostChoice {
  /** 这个项目在远程执行节点上。false 时工具条不画开关(本机项目没有这个选择)。 */
  remote: boolean
  /** true = 在这台 mac 上跑(验证镜像);false = 在执行节点里跑。**默认 false**。 */
  onHost: boolean
  /** 那台引擎开了宿主执行通道没有。false 时开关是**灰的**(点了也只能报错,不如说清为什么)。 */
  hostExecReady: boolean
}

export interface RunStartResult {
  termId: string
  /** true = 它本来就在跑,没有新起一路。渲染层据此**切到那个 tab**,而不是干瞪眼。 */
  already: boolean
}

/** 哪些命令此刻在跑。工具条按钮的「运行中 / 停止」态跟着它变。 */
export interface RunsChangedEvent {
  projectId: string
  /** 正在跑的 commandId。 */
  running: string[]
}

/**
 * 一条长跑命令在输出里报出了它的监听地址。
 *
 * 用户 2026-08-18 原话:「点击调试等按钮,如果有打开端口,我希望可以自动新建一个预览 tab
 * 打开对应监听端口,常态下不必常驻一个空的预览 tab」—— 这条事件就是那个「如果有打开端口」。
 *
 * 每一路 pty 只会发**一次**(main 侧 sniffer 抓到第一条就停),所以渲染层收到它 = 「这是一个
 * 新的预览目标」,不用自己判重。重载后补不回来,靠 `terminal.list()` 里的 `url` 字段(见那儿)。
 */
export interface RunUrlEvent {
  projectId: string
  commandId: string
  /** 这条命令在工具条上的名字 —— 直接当预览 tab 的标题(「调试」比第三个「预览」有用)。 */
  label: string
  /** 这一路 pty 的 id —— 预览 tab 和它绑定,命令停了就知道该把 tab 标成「已停」。 */
  termId: string
  url: string
}

export interface RunApi {
  /**
   * 这个项目的按钮(自动发现 × 用户配置,已并好、已算过中文名)。
   *
   * 项目在远程执行节点上时,这一趟是**三个隧道往返**(结构/指纹/正文),不是同步扫盘 ——
   * 所以它可能回 `error`(读不到那台引擎),见 {@link RunListing}。
   */
  list: (projectId: string) => Promise<RunListing>
  /** 忽略 mtime 缓存重扫一遍(浮层里的「重新扫描」)。 */
  refresh: (projectId: string) => Promise<RunListing>
  /**
   * 改一条的覆盖项。传 `null` 的字段表示**清掉它**。
   *
   * 改名就走这条:`{ label: '发测试' }` = 人工锁定,此后任何自动命名都不再碰它;
   * `{ label: null }` = 恢复自动命名。
   */
  setOverride: (
    id: string,
    patch: { [K in keyof CommandOverride]?: CommandOverride[K] | null },
    projectId: string
  ) => Promise<MergedCommand[]>
  /** 整份顺序覆写(拖拽 / 上移下移之后)。 */
  setOrder: (ids: string[], projectId: string) => Promise<MergedCommand[]>
  // ⚠️ 原先这里还有 `setPreviewCommand`(指定/取消「本项目的预览命令」)。I4 删了 ——
  //    见 shared/run-commands.ts 里 `previewCommandId` 那条注释。
  /** 浮层关掉时调:把这些 id 记成"见过了",小圆点消失。 */
  markSeen: (ids: string[], projectId: string) => Promise<void>
  /** 加一条自己的命令。返回新 id 与最新列表。 */
  addCustom: (
    draft: Pick<CustomCommand, 'name' | 'exec' | 'cwdRel' | 'doc'>,
    projectId: string
  ) => Promise<{ id: string; list: MergedCommand[] }>
  removeCustom: (id: string, projectId: string) => Promise<MergedCommand[]>
  /** 彻底忘掉一条(消失了的那些,浮层里的「移除」)。 */
  forget: (id: string, projectId: string) => Promise<MergedCommand[]>
  /**
   * 第 3 级:请模型给「1、2、4 级都给不出好名字」的那几条补中文名。
   *
   * **用户点一下才跑**,不是自动的。结果缓存在 autoLabels(同一条只花一次钱),而且永远
   * 压在用户手改的名字之下。模型不可用 / 超时 → 一个名字都不改,原样返回。
   */
  autoName: (projectId: string) => Promise<MergedCommand[]>
  /**
   * 工具条那枚开关:这个项目的按钮改到哪儿跑。回的是**改过之后**的选择(含 hostExecReady)。
   *
   * `true`(在这台 mac 上跑)在引擎没开宿主执行通道时会被 main 拒掉、原样回 `onHost: false` ——
   * UI 上那枚开关此时本来就是灰的,这一道是防"UI 状态陈旧"而不是防用户。
   *
   * `null` = 这个项目不在远程执行节点上(本机项目没有这个选择)。
   */
  setOnHost: (projectId: string, value: boolean) => Promise<RunHostChoice | null>
  /**
   * 跑一条。
   *
   * `onHost` 只对**远程项目 + 开关已经打开**的情况有意义 = 「我知道它会跑在这台 mac 的验证
   * 镜像里,继续」。这种情况下第一次点按钮 main 会回 `needs-host-consent`,渲染层问一句,同意
   * 后带 `{ onHost: true }` 再调一次 —— 同意**按项目记一次**,之后这个项目的按钮就直接跑了。
   *
   * ⚠️ 它**不能**改变命令跑在哪儿:那件事只看 main 侧的 `runOnHost`(见 shared/run-commands.ts)。
   * 开关关着时带 `onHost: true` 进来,命令照样进 VM。
   */
  start: (
    id: string,
    projectId: string,
    opts?: { onHost?: boolean }
  ) => Promise<RunStartResult | { error: RunError; message?: string }>
  /**
   * 给手上这个文件拼一条命令(按扩展名,见 main/quickrun.ts),拿到之后和别的命令一样 `start`。
   * `rel` 从项目根写起;给了 `code` 就只跑那一段。
   */
  quick: (rel: string, code: string | null, projectId: string) => Promise<{ cmd: MergedCommand } | { error: QuickRunError }>
  /** 停一条(会发一条 `terminal:exit`,reason='killed')。 */
  stop: (id: string, projectId: string) => void
  /** 正在跑的集合变了。 */
  onRunsChanged: (callback: (e: RunsChangedEvent) => void) => () => void
  /** 一条长跑命令报出了监听地址 —— 去开(或复用)它的预览 tab。见 {@link RunUrlEvent}。 */
  onUrl: (callback: (e: RunUrlEvent) => void) => () => void
}
