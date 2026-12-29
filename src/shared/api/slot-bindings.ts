// Bridge contract fragment: the `slotBindings` namespace of window.api. See ./index.ts.
//
// 设置页「各处用哪个模型」那 8 格的账号/压缩窗口/放行名单覆盖(§2.3 的槽位层,`main` 除外 ——
// 它没有这一层,见 shared/settings-bindings.ts 文件头)。

import type { ModelSlot } from '../model-config'
import type { SlotLayer } from '../engine-binding'

export type BackgroundSlotBindings = Partial<Record<Exclude<ModelSlot, 'main'>, SlotLayer>>

export interface SlotBindingsApi {
  /** 整张表(8 格里非 main 的那 7 格,缺席 = 跟随本机节点)。 */
  list: () => Promise<BackgroundSlotBindings>
  /**
   * 只改传的那几个字段,其余原样保留。`runtime` 是引擎,和 `accountId` 成对:传了 `runtime` 而没传
   * `accountId` = 用那个引擎自己的登录。选的引擎在本机还没有节点时顺手登记一台。
   */
  patch: (
    slot: Exclude<ModelSlot, 'main'>,
    patch: Partial<SlotLayer>
  ) => Promise<SlotLayer | null>
  /** 恢复跟随(清掉整层)。 */
  clear: (slot: Exclude<ModelSlot, 'main'>) => Promise<void>
}
