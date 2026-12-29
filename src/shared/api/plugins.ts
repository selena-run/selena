// Bridge contract: 插件(`window.api.plugins`,设置→插件管理)。
//
// 渲染层**不加载任何插件代码**:这里只有列表、开关、装卸。插件跑在主进程起的 utilityProcess 里
// (main/plugins/),见 设计文档 §4。

import type { MarketSource, MarketView } from '../plugin-market'
import type { IntegActionRequest, IntegActionResult } from '../integrations'
import type { LogView } from '../log-lines'
import type { PluginChipRun, PluginChipView, PluginPanelAt, PluginPanelCard, PluginPanelLog, PluginPanelShown, PluginPanelView, PluginPickResult, PluginsSnapshot, PluginTerminalView, TagStampView } from '../plugins'

export type PluginOpResult = { ok: true } | { ok: false; message: string; detail?: string }

export interface PluginsApi {
  list: () => Promise<PluginsSnapshot>
  /** 开 / 关一个插件。会整个重启插件宿主(见 main/plugins/manager.ts 文件头)。 */
  setEnabled: (id: string, on: boolean) => Promise<PluginOpResult>
  /**
   * 弹系统对话框选来源,拷进暂存区读清单,回同意卡要的东西。还**没装**,要再 commit。
   * `dir` = 插件目录(拷一份进去);`archive` = .tgz;`dev` = 本地目录(不拷,直接从那儿加载,改了自动重载)。
   */
  pick: (kind: 'dir' | 'archive' | 'dev') => Promise<PluginPickResult>
  /** 插件市场:各个源 + 合并后的条目。`refresh` = 不管缓存新不新都重取索引(会联网)。永不 reject:哪个源取不到写在它自己的 `error` 里。 */
  marketView: (refresh: boolean) => Promise<MarketView>
  /** 整张插件源列表换掉(增 / 改 / 停用 / 删 / 调顺序)。只认 https(本机回环可以 http);默认源不能删。 */
  marketSetSources: (sources: MarketSource[]) => Promise<PluginOpResult>
  /** 从市场下一个插件的包、核 sha256、读清单,回同意卡要的东西。和 `pick` 一样还**没装**,要再 commit。 */
  marketInstall: (id: string) => Promise<PluginPickResult>
  /** 同意卡上点了「安装」。装完默认启用。 */
  commit: (token: string) => Promise<PluginOpResult>
  /** 同意卡上点了「取消」。 */
  discard: (token: string) => Promise<void>
  /** 卸载「已安装」来源的插件。按目录认(同一个 id 可能有几份)。它的数据目录和密钥不删(重装回来还在)。 */
  uninstall: (dir: string) => Promise<PluginOpResult>
  /** 移除一个「本地目录」来源(不删那个目录)。 */
  removeDev: (dir: string) => Promise<PluginOpResult>
  /** 手动重启插件宿主:清掉崩溃隔离和计数。 */
  restartHost: () => Promise<PluginOpResult>
  /** 快照变了。返回取消订阅。 */
  onChanged: (cb: (s: PluginsSnapshot) => void) => () => void
  /** 秘书简报那排里该出现的插件 chip(插件没在跑 / 插件说现在办不了的不在里面)。 */
  chips: () => Promise<PluginChipView[]>
  /** 点了一颗插件 chip。永不 reject:办不成也回一句话。 */
  runChip: (key: string) => Promise<PluginChipRun>
  /** 插件 chip 的名单变了(收到后重取 `chips()`)。返回取消订阅。 */
  onChipsChanged: (cb: () => void) => () => void
  /** 插件声明的图章(只含此刻在跑的插件)。 */
  stamps: () => Promise<TagStampView[]>
  /** 图章名单变了(收到后重取 `stamps()`)。返回取消订阅。 */
  onStampsChanged: (cb: () => void) => () => void
  /**
   * 插件 `terminal.open` 那块浮层。渲染层**拿不到命令**:浮层挂好后拿 termId 回来 `terminalStart`,
   * 主进程按自己登记的命令起 pty;输出 / 输入 / 改尺寸走 `window.api.terminal` 那套通用通道。
   */
  terminalStart: (termId: string, cols: number, rows: number) => Promise<boolean>
  /** 用户关了浮层(还在跑就杀掉)。 */
  terminalClose: (termId: string) => void
  /** 还没起 pty 的(重载后补挂)。 */
  terminalPending: () => Promise<PluginTerminalView[]>
  onTerminalOpen: (cb: (v: PluginTerminalView) => void) => () => void
  onTerminalDismissed: (cb: (termId: string) => void) => () => void
  /** 插件面板:打开的项目 × 登记着的面板,各自适不适用。 */
  panels: () => Promise<PluginPanelView[]>
  /** 上面那张名单变了(收到后重取)。返回取消订阅。 */
  onPanelsChanged: (cb: () => void) => () => void
  /** 标签切到前面 / 离开(切走、收起、切项目)。看不见的不取卡。 */
  panelVisible: (at: PluginPanelAt, on: boolean) => Promise<PluginPanelShown>
  /** 取一张新卡,最长 5 秒。永不 reject。 */
  panelRender: (at: PluginPanelAt) => Promise<PluginPanelCard>
  /** 面板卡(和它弹出来的卡)上点的按钮。`req.panel` 是实例 id。 */
  panelAction: (req: IntegActionRequest) => Promise<IntegActionResult>
  /** 标签关了:插件那头收尾,日志释放。 */
  panelClose: (at: PluginPanelAt) => void
  /** 有新内容,来取。 */
  onPanelDirty: (cb: (at: PluginPanelAt) => void) => () => void
  /** 订阅一条日志流并取它此刻的全部内容;面板没开着 = null。增量走 `onPanelLog`,用 `applyLogDelta` 接上。 */
  panelLogOpen: (at: PluginPanelAt, stream: string) => Promise<LogView | null>
  panelLogClose: (at: PluginPanelAt, stream: string) => void
  onPanelLog: (cb: (e: PluginPanelLog) => void) => () => void
}
