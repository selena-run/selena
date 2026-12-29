// Bridge contract: 设置→使用→个人。形状与 coerce 见 ../profile.ts,落盘见 main/profile.ts。

import type { UserProfile } from '../profile'

export interface ProfileApi {
  get: () => Promise<UserProfile>
  /** 整份替换。返回主进程 coerce 之后真正存下的那份(非法的账户名、邮箱会被丢掉)。 */
  set: (p: UserProfile) => Promise<UserProfile>
  /** 任何一处改了个人设置(包括另一扇窗 / 秘书视图)都会推一次。返回取消订阅。 */
  onChange: (cb: (p: UserProfile) => void) => () => void
}
