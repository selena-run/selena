// Bridge contract fragment: the `model` namespace of window.api. See ./index.ts.

import type { ModelChoice } from '../agent'
import type { BackgroundSpend } from '../background-spend'
import type { EnginePick } from '../engine-binding'
import type { ModelConfig, ModelStatus } from '../model-config'

/**
 * 全局层(设置→模型):默认账号 id / 主对话工具名单 / 压缩窗口。**令牌永不过桥** ——
 * 渲染层只从 `status()` 得知 `hasToken`,值永远拿不到(同 mcp / stt 的密钥口径)。
 * 「用哪个服务 / 各槽位模型名」不在这里,那是 `window.api.account`(`Account` 实体)。
 */
export interface ModelApi {
  /** 当前全局层配置 + 全局默认账号有没有设令牌 + 安全存储可不可用。 */
  status: () => Promise<ModelStatus>
  /** 合并写入(partial);返回落盘后的完整配置。 */
  setConfig: (patch: Partial<ModelConfig>) => Promise<ModelConfig>
  /**
   * 设全局默认的「引擎 + 账号」。默认引擎 = 默认节点的引擎,所以这一步会把默认节点切过去(本机还没有
   * 那个引擎的节点就登记一台)。失败时 `error` 是能直接显示的话,什么都没改。
   */
  setDefaultEngine: (pick: EnginePick, accountOnly?: boolean) => Promise<{ error?: string; config: ModelConfig }>
  /**
   * 直接问引擎「这个账号有哪些模型」,不需要先有一段会话。`null` = 这个引擎没有这种问法(Claude 的单子要活会话
   * 才答得出来,走 `agent.models`)。`error` 是能直接显示的原因。
   */
  engineModels: (pick: EnginePick) => Promise<{ models: ModelChoice[] } | { error: string } | null>
  /** 存全局默认账号的令牌;空串 = 清除。安全存储不可用时返回 false。 */
  setToken: (token: string) => Promise<boolean>
  /** 探一下服务地址通不通(不带令牌;任何 HTTP 响应都算通)。返回可直接展示的大白话。 */
  testGateway: (url: string) => Promise<{ ok: boolean; message: string }>
  /**
   * 后台那几个槽位最近烧了多少(按槽位 × 按天)。只读,主进程在 `ask-once.ts` 里自己记的。
   *
   * ⚠️ 它和「用量详情」(`agent.usageDetail`)**不是同一份数**,口径也不同 ——
   *    别把两边的数字放在一起比(理由见 shared/background-spend.ts 顶注)。
   */
  spend: () => Promise<BackgroundSpend>
}
