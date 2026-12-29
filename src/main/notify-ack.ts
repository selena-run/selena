// ─────────────────────────────────────────────────────────────────────────────
// 「这件事我回应了」—— 全 app 处理 ack 的**唯一集散点**。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// `notify-event.ts` 是**出去**那一半(一件事说一次,多个出口共用一个 key);
// 这个文件是**回来**那一半(在任一出口回应一次,别处全部跟上)。
//
// 为什么非得收成一个函数:ack 一次要做四件事,而它们散落在四个模块里
// (notify / butler-attention / nav)。今天有三条入口路会到这儿 ——
//
//   ① 你点了桌面的系统横幅        → notify.ts 的 click handler
//   ② 你在 🔔 里点了那一行        → 渲染层 → `notify:ack-here`(system-ipc.ts)
//   ③ 你点了手机上那条推送        → 手机 → 远程 op `notify.ack`(phone-ops.ts)
//
// —— 三条路各自抄一遍那四件事,漏掉任何一件都是**静默**的:比如漏了 ackAttention,
// 表现就是"我点掉了通知,✦ 秘书头像那个红点还亮着",而三条路里只有一条坏,更难发现。
//
// ⚠️ 别把这里和 `dismissBanner` 搞混(§2.3 的两条轴):
//   · 轴 A `dismissBanner` —— 只回收展示副本。🔔 里**删除**某条 / 全部清空走它。
//   · 轴 B 本文件         —— 进状态机。删除刻意**不**走这儿:你删掉一条「会议要开始了」
//                            的记录,会议并不会因此不开。

import { dismissBanner, noteEventAcked } from './notify'
import { ackAttention } from './butler-attention'
import { notifyAck } from './nav'

export interface AckEventOptions {
  /**
   * 要不要把这次 ack 回写给桌面渲染层(🔔 里同 key 的那几条标灰、角标扣掉)。
   *
   * 三条入口路里**两条要、一条不要**:
   *  · 横幅点击、手机推送 → **要**:渲染层压根不知道发生过这件事。
   *  · 🔔 里点那一行     → **不要**:渲染层自己已经先 `ackByKey` 过了(乐观更新,
   *    点下去那一刻就该变灰,不该等一趟 IPC 回来)。再回写一次不会出错(幂等),
   *    但会多一次无谓的整列表重渲。
   */
  echoToRenderer?: boolean
}

/**
 * 记下「这件事我回应了」,并让所有出口跟上。
 *
 * `key` 不对应任何东西时(绝大多数 key 都不是 attention 条目 id)各步骤自己空转 ——
 * 刻意不在这儿先判断"这个 key 有没有人认领":判断要读四个模块的状态,而**空转是免费的**。
 */
export function ackEvent(key: string, opts: AckEventOptions = {}): void {
  if (typeof key !== 'string' || !key) return
  dismissBanner(key) //   ① 系统通知中心里那张撤掉(轴 A 那一件,ack 顺带也做)
  noteEventAcked(key) //  ② 以后不再为这件事弹横幅(notify.ts 的 BANNER_ACK_MUTE_MS)
  ackAttention(key) //    ③ 秘书「需要你关注」里对应那条降级:沉底、不抢屏、不计 ✦ 角标
  if (opts.echoToRenderer) notifyAck(key) // ④ 🔔 里同 key 的标灰、角标扣掉
}
