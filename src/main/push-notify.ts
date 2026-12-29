// 「让他手机响一下」—— 推送的**发送层**。
//
// 这是所有推送的唯一出口:测试通知走它,以后真正的触发点(她卡在一张权限卡上等你)也走它。
// 别在别处直接调 `sendPush` —— 那样就绕过了下面这三件必须一起做的事:
//   ① 逐台发(一个人可能有 iPhone 和 iPad 两台都订了);
//   ② **404/410 就把那条订阅删掉**(见下面那段);
//   ③ 一台发失败不影响别台。
//
// ⚠️ 它**刻意不做节流、也不去重**。那属于"什么时候该推"那一层(还没做),而不是这一层。
//    这一层的契约很窄:叫我一次,我就尽力让每台订过的设备响一次。

import { listPushSubscriptions, getVapidKeys, removePushSubscription } from './phone-store'
import { mintVapidKeys, sendPush } from './web-push'
import { getProfile } from './profile'

/**
 * VAPID 的 `sub` —— "这条推送出问题时联系谁",规范要求 `mailto:` 或 `https:`。
 *
 * 苹果只校验**形状**(它不会给这个地址发信),但填个假域名有被拒的风险。优先级:
 * 环境变量 `SELENA_VAPID_SUB` → 设置→通用里的联系邮箱(RFC 8292 让填的本意就是它)→ 占位地址。
 * 走到占位那一档时推送**可能**被苹果拒,所以设置页那一栏的说明里写明了用途。
 * 每次发送时现取:改了设置不用重启。
 */
const PLACEHOLDER_SUBJECT = 'mailto:noreply@example.com'
function vapidSubject(): string {
  const env = process.env['SELENA_VAPID_SUB']
  if (env) return env
  const email = getProfile().email
  return email ? `mailto:${email}` : PLACEHOLDER_SUBJECT
}

/** 推给手机的正文。SW 那边按这个形状读(见 mobile/public/sw.js 的 push handler)。 */
export interface Notice {
  title: string
  body: string
  /**
   * 同一件事的多条通知互相顶掉用的标记(通知中心里只留最新那条)。
   * 比如权限卡可以都用 `perm` —— 她一轮里问三次,他手机上不该堆三条。
   */
  tag?: string
  /** 点开通知去哪。现在只有 `'./'`,留着是为了以后"点通知直接进那段对话"。 */
  url?: string
}

export interface NotifyResult {
  /** 真发出去了几台。 */
  sent: number
  /** 订阅已经死了、被清掉的几台(用户删了 PWA / 系统换了 token)。 */
  gone: number
  /** 发失败的(连不上苹果、或苹果拒了)—— `status` 和 `body` 原样带出来,这是唯一的诊断线索。 */
  failed: Array<{ deviceId: string; status: number; body: string }>
  /**
   * 一台都没订 —— **和"全都失败了"是两件事**,调用方要分开说:
   * 前者是"你还没在手机上开通知",后者是"开了但推不过去"。
   */
  noSubscribers: boolean
  /** 这台电脑上压根开不了推送(safeStorage 不可用 / VAPID 密钥解不开)。 */
  unavailable: boolean
}

/**
 * 推一条给所有订过的手机。
 *
 * 回一份**能直接说给人听**的结果,而不是抛 —— 这条路上"一台都没订"、"苹果拒了"、
 * "这台电脑开不了"是三种完全不同的情况,压成一个 throw 就分不出来了。
 */
export async function notifyPhones(notice: Notice): Promise<NotifyResult> {
  const out: NotifyResult = { sent: 0, gone: 0, failed: [], noSubscribers: false, unavailable: false }

  const keys = getVapidKeys(mintVapidKeys)
  if (!keys) {
    out.unavailable = true
    return out
  }

  const subs = listPushSubscriptions()
  if (subs.length === 0) {
    out.noSubscribers = true
    return out
  }

  const payload = JSON.stringify({
    title: notice.title,
    body: notice.body,
    ...(notice.tag ? { tag: notice.tag } : {}),
    ...(notice.url ? { url: notice.url } : {})
  })

  for (const { deviceId, sub } of subs) {
    // 一台一台发。**并发没有意义**:最多两三台,而串行的好处是失败日志的顺序和设备列表一致。
    const r = await sendPush(sub, payload, keys, vapidSubject(), { ttl: 300, urgency: 'high' })
    if (r.gone) {
      // ⚠️ **404/410 必须当场删**:那是 push service 在说"这个端点不存在了"(用户把 PWA 从
      //    主屏删了、或者系统换了 token)。留着的话之后每一条推送都会往它发一遍 —— 一个
      //    永远不会自己好的失败。
      //
      //    ⚠️ 而 `status === 0`(连不上苹果,比如VPN 掐了路由)**绝不能**走这条路:
      //    那是我们这边的网络问题,删了订阅就要他重新去手机上开一次通知。`gone` 的判据
      //    在 web-push.ts 里,只认那两个码。
      removePushSubscription(deviceId)
      out.gone++
    } else if (r.status >= 200 && r.status < 300) {
      out.sent++
    } else {
      out.failed.push({ deviceId, status: r.status, body: r.body })
    }
  }
  return out
}

/** 一句人话 —— 设置页那颗「发一条测试通知」直接显示它。 */
export function describeNotifyResult(r: NotifyResult): string {
  if (r.unavailable) return '这台电脑上开不了推送(加密存储不可用)。'
  if (r.noSubscribers) return '还没有手机开通知 —— 在手机上打开 Selena,助理那一屏里点「开启」。'
  const bits: string[] = []
  if (r.sent) bits.push(`推给了 ${r.sent} 台`)
  if (r.gone) bits.push(`${r.gone} 台的订阅已经失效,清掉了(要用就在那台手机上重新开一次)`)
  for (const f of r.failed) {
    // 状态码和原文都摆出来 —— 401/403 基本是 VAPID 签名的事,0 是连不上苹果,
    // 而这两句话让人做的事完全不同。
    bits.push(f.status === 0 ? `一台没发出去:${f.body}` : `一台被拒了(HTTP ${f.status}):${f.body || '没有说明'}`)
  }
  return bits.join(';') || '什么都没发生。'
}
