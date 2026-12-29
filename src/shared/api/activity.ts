// Bridge contract fragment: the `activity` namespace of window.api. See ./index.ts.
// 活动时间线的对账卡(设计文档 §3.4)。

import type {
  ActivityTimelineView,
  ClockEdit,
  ClockEditResult,
  LedgerUndo,
  LedgerUndoResult,
  ReconcileApplyResult,
  ReconcileCard,
  ReconcileDecision,
  ReconcilePending
} from '../activity'

export interface ActivityApi {
  /** 最近几天(今天 + 往前 2 天)还有没对上的段的那些天。不调模型,可以随手调。 */
  pending: () => Promise<ReconcilePending[]>
  /** 建某一天的对账卡(会调模型给建议,可能要几秒)。 */
  reconcile: (day: string) => Promise<ReconcileCard>
  /** 按他的选择落账。每段独立成败,失败的带原因回来。 */
  apply: (day: string, decisions: ReconcileDecision[]) => Promise<ReconcileApplyResult>
  /** 某一天(`YYYY-MM-DD`)采样器记下的原始时间线,折成连续的段。只读盘,不调模型。 */
  timeline: (day: string) => Promise<ActivityTimelineView>
  /** 撤回一次落账 / 改钟(把 apply / editClock 回的 `undo` 原样送回来)。逐项成败。 */
  undo: (u: LedgerUndo) => Promise<LedgerUndoResult>
  /** 时间栏上对一块已记的钟动手:改算给另一件 / 退回待对账。成功带 `undo`。 */
  editClock: (edit: ClockEdit) => Promise<ClockEditResult>
  /** 主进程觉得「该出卡了」(他离开一小时以上回来时)。返回 unsubscribe。 */
  onPendingChanged: (cb: () => void) => () => void
}
