// Bridge contract: 外部集成的通用插槽(`window.api.integrations`)。
//
// 渲染层只认这一层和 shared/integrations.ts 的视图模型,不认具体哪一家集成 —— 文案、按钮、
// 表单都由主进程拼好发过来(外部集成插槽的设计,§8.3)。

import type {
  IntegActionRequest,
  IntegActionResult,
  IntegBadge,
  IntegBulkAction,
  IntegDialog,
  IntegLayer,
  IntegPrompt,
  IntegSection,
  IntegrationInfo
} from '../integrations'

export interface IntegrationsApi {
  /** 装了哪些集成、连没连上(设置页左栏、要不要画图层)。 */
  list: () => Promise<IntegrationInfo[]>
  /** 待办 id → 行上的角标。只含已连接的集成。 */
  badges: () => Promise<Record<string, IntegBadge[]>>
  /** 待办详情里各集成的那一节(没有关联、也没连上的集成不出)。 */
  section: (taskId: string) => Promise<IntegSection[]>
  /** 设置页里这家集成的那一页。 */
  settings: (integrationId: string) => Promise<IntegDialog | null>
  /** 周视图图层(YYYY-MM-DD,含两端)。没开图层的集成不出。 */
  layer: (start: string, end: string) => Promise<IntegLayer[]>
  /** 多选待办后底栏上多出的那几颗。 */
  bulkActions: () => Promise<IntegBulkAction[]>
  /** 点了任何一颗集成给的按钮。 */
  runAction: (req: IntegActionRequest) => Promise<IntegActionResult>
  /** 角标 / 那一节 / 图层要重拉。`ids` = 这一拍变了的集成;null = 说不清(全部重拉)。返回取消订阅。 */
  onChanged: (cb: (ids: string[] | null) => void) => () => void
  /** 底部提示条。返回取消订阅。 */
  onPrompt: (cb: (p: IntegPrompt) => void) => () => void
}
