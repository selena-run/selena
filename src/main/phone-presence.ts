// 手机此刻在不在前台、看的是哪个项目 —— MAIN PROCESS ONLY,纯内存。
//
// 由 `presence.report`(phone-ops.ts)写,活动采样器(activity-sampler.ts)读:人不在电脑前、
// 而手机 app 在前台时,那一分钟记「手机」而不是「离开」。为什么要手机自己报、为什么不看
// WebSocket 连没连着,见 shared/remote.ts 里 `presence.report` 那段。
//
// 刻意的几件事:
//  * **按设备分**,取最近报过的那台。一个人配两台手机(iPhone + iPad)时,哪台在前台都算。
//  * **过期即不在**:切后台那一下可能永远到不了(进程被挂起 / 杀掉、网断了),所以每条记录
//    只在 `PHONE_PRESENCE_TTL_S` 内有效;前台期间手机按 `PHONE_PRESENCE_BEAT_S` 续命。
//  * **不落盘**:app 重启后谁在前台本来就不知道,等下一次心跳(≤1 分钟)就又知道了。
//  * **项目在报的那一刻就查好**(phone-ops 里查 `projectIdForTab`),这里只存结果 —— 采样器
//    20 秒一跳,不该每跳都去读一遍 tabs 状态;而且这个文件因此一个 import 都不用,采样器引它
//    不会把 phone-chat 那一串拉进启动路径。

import { PHONE_PRESENCE_TTL_S } from '../shared/remote'

interface Entry {
  fg: boolean
  /** 打开着的那段对话归哪个项目;没开对话 / 查不到 ⇒ undefined。 */
  projectId?: string
  at: number
}

const byDevice = new Map<string, Entry>()

/** 记一次上报。`deviceId` 来自令牌(服务端认出来的),不是手机报上来的。永不抛。 */
export function notePhonePresence(deviceId: string, fg: boolean, projectId: string | undefined, at = Date.now()): void {
  if (!deviceId) return
  byDevice.set(deviceId, projectId ? { fg, projectId, at } : { fg, at })
}

/**
 * 此刻有没有一台手机在前台。有 ⇒ `{ projectId? }`(多台时取最近报的那台);没有 ⇒ null。
 * 过期的记录顺手清掉。
 */
export function phoneForeground(now = Date.now()): { projectId?: string } | null {
  let best: Entry | null = null
  for (const [id, e] of byDevice) {
    if (now - e.at > PHONE_PRESENCE_TTL_S * 1000) {
      byDevice.delete(id)
      continue
    }
    // 时钟被往回拨时 `at` 可能在未来 —— 当成刚报过,不至于整段丢掉。
    if (e.fg && (!best || e.at > best.at)) best = e
  }
  if (!best) return null
  return best.projectId ? { projectId: best.projectId } : {}
}

/** 测试用。 */
export function _resetPhonePresenceForTest(): void {
  byDevice.clear()
}
