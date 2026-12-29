// 分叉切在哪一条 —— 四条 fork 路径(本机活会话 / 本机历史 / 节点活会话 / 节点历史)共用。
//
// SDK 的 `forkSession({ upToMessageId })` 是**含**那一条的(sdk.d.ts:「up to the message whose
// `uuid` field equals this value (inclusive)」)。对 ↩「从这儿分叉」这是对的 —— 分支从这一问
// 接着往下走。但对 ✎「改写重发」是错的:人按 ✎ 的意思是"当我没问过 A",切进去的却是
// 「…→ A」,再接着发 A′,分叉出来的会话就是「A、A′」两条提问挨着(界面上原话还在,模型也
// 两条都看得到)。
//
// 所以 `before: true` 时改切到 A 的**前一条**:按 `getSessionMessages`(沿 parentUuid 链、时间序)
// 找到 A 的位置,取它前面那条的 uuid 再交给 `forkSession`。A 已经是第一条 ⇒ 前面什么都没有,
// 分叉出来就是一段空会话 —— 回 `{ fresh: true }`,让渲染层开一个空白标签直接问 A′。
//
// ⚠️ `includeSystemMessages: true`:压缩边界是 system 消息,A 前面那条恰好是它时,不带这个
//    选项会跳过边界、切到压缩**之前**那条 —— 新会话就带着整段没压缩的历史。
// ⚠️ SDK 函数是注入的:节点侧(rpc.ts)是惰性 `sdk()` 拿到的模块,mac 侧是静态 import,
//    这里不替任何一边决定怎么加载。

import type { forkSession, getSessionMessages } from '@anthropic-ai/claude-agent-sdk'
import type { ForkResult } from '../shared/agent'

export interface ForkFns {
  forkSession: typeof forkSession
  getSessionMessages: typeof getSessionMessages
}

export interface ForkPointOpts {
  dir: string
  /** 一条提问的 uuid(气泡上的 `rewindUuid`)。 */
  upToMessageId: string
  /** true = 切到这条**之前**(✎ 改写重发);不给 = 含这一条(↩ 分叉)。 */
  before?: boolean
  title?: string
}

/**
 * 按 `before` 决定切点后分叉。失败一律**抛**(调用方各有各的 toFriendlyError / 回包纪律)。
 * 成功回 `{ ok: true, sessionId }`,或 `before` 且 A 是第一条时回 `{ ok: true, fresh: true }`。
 */
export async function forkAtPoint(fns: ForkFns, sessionId: string, o: ForkPointOpts): Promise<ForkResult> {
  let upTo = o.upToMessageId
  if (o.before) {
    const msgs = await fns.getSessionMessages(sessionId, { dir: o.dir, includeSystemMessages: true })
    const i = msgs.findIndex((m) => m.uuid === o.upToMessageId)
    // 找不到就别退回"含这一条" —— 那正是要修掉的那种坏,而且不报错。
    if (i < 0) throw new Error('在这段对话里没找到要改写的那条提问,没有分叉。')
    if (i === 0) return { ok: true, fresh: true }
    upTo = msgs[i - 1].uuid
  }
  const r = await fns.forkSession(sessionId, { dir: o.dir, upToMessageId: upTo, title: o.title })
  return { ok: true, sessionId: r.sessionId }
}
