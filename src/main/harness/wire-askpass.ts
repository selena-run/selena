// 执行节点发来的「要 sudo 密码」请求,在控制面这头重建成一张只含可信字段的卡(纯函数)。
//
// 为什么不能原样转发:节点进程和 agent 是同一个用户在跑,agent 拿得到节点令牌、也写得动节点的文件,
// 所以这条消息的**内容**要按不可信算。原样转发的下场是 VM 里的东西能画出一张写着「发往 这台电脑」的
// 密码卡 —— 人输的是这台 Mac 的管理员密码,送去的是 VM。
//
// 所以:目标机器由控制面自己填(它知道这条连接接的是哪台),种类只认 sudo(节点从来只要这一种),
// 文字去掉控制符和双向书写符(能让命令显示成另一条)、限长,认不出来的整条不接。

import type { SudoAskpassRequest } from '../../shared/agent'
import type { Harness } from '../../shared/harness'

/** 卡片上那段命令最多画多少字。 */
export const MAX_ASKPASS_PREVIEW = 4_000
/** 重试次数的上限:sudo 自己默认 3 次,留点余量。 */
const MAX_ATTEMPTS = 10

/** 控制符、格式符(含双向书写控制符、零宽字符);换行和制表符留着。 */
// eslint-disable-next-line no-misleading-character-class -- 就是要按类别删这些看不见的字符
const INVISIBLE = /(?![\n\t])[\p{Cc}\p{Cf}]/gu

const attemptOf = (v: unknown): number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 1 ? Math.min(v, MAX_ATTEMPTS) : 1

/** 这台节点在控制面的登记里叫什么。只用自己记的坐标,不问对面。 */
function hostOf(h: Harness): string {
  const t = h.transport
  if (t?.kind === 'colima') return `colima:${t.profile}`
  if (t?.kind === 'ssh') return t.host
  return h.name
}

/** 重建出来的请求;`null` = 不该接(不是 sudo、或者没有命令)。 */
export function askpassFromNode(info: SudoAskpassRequest, h: Harness): SudoAskpassRequest | null {
  const raw = info as unknown as Record<string, unknown>
  if (raw.kind !== undefined && raw.kind !== 'sudo') return null
  if (typeof raw.commandPreview !== 'string') return null
  const text = raw.commandPreview.replace(INVISIBLE, '')
  if (!text.trim()) return null
  const target = raw.target as { user?: unknown } | undefined
  const user = typeof target?.user === 'string' && /^[\w.-]{1,64}$/.test(target.user) ? target.user : undefined
  const maxAttempts = attemptOf(raw.maxAttempts)
  return {
    runId: info.runId,
    requestId: info.requestId,
    commandPreview: text.length > MAX_ASKPASS_PREVIEW ? `${text.slice(0, MAX_ASKPASS_PREVIEW)}\n…(后面还有 ${text.length - MAX_ASKPASS_PREVIEW} 字没显示)` : text,
    attempt: Math.min(attemptOf(raw.attempt), maxAttempts),
    maxAttempts,
    kind: 'sudo',
    target: { scope: 'remote', via: 'node', host: hostOf(h), ...(user ? { user } : {}) }
  }
}
