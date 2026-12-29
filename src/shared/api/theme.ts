// Bridge contract fragment: the `theme` namespace of window.api. See ./index.ts.
//
// 秘书独立 WebContentsView 的皮肤/主题热更新通道——只管"秘书已经开着、用户又换了皮/主题"
// 这一种情况(初始值另有来源,见 channels.ts `CH.theme` 那段头注)。
import type { SkinId, ThemeChoice } from '../store'

export interface ThemeApi {
  /** 主窗口发:skin/theme 变了,main 进程转发给秘书 view(如果它已经创建)。 */
  sync: (skinId: SkinId, theme: ThemeChoice) => void
  /** 秘书自己的文档订阅:main 进程转发来的最新 skin/theme。 */
  onChange: (callback: (skinId: SkinId, theme: ThemeChoice) => void) => () => void
}
