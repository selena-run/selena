// ─────────────────────────────────────────────────────────────────────────────
// Codex 会话的两件「旁路」:上下文占用(getContextUsage)和侧问(askSide)。纯函数,会话只管接线。
// ─────────────────────────────────────────────────────────────────────────────
//
// 上下文占用(12-23 A1,实测 0.179.0 经 litellm):
//   · `thread/tokenUsage/updated` 每次模型请求后来一条 `{ total, last, modelContextWindow }`。
//     `total` 是整个线程的累计(回退后会重算),`last.inputTokens` 才是「这会儿窗口里装了多少」。
//   · 网关账号下 `modelContextWindow` **不是 null**:deepseek-v4-flash 报 258400 = 272000×95%。
//     那是 Codex 对不认识的模型的默认值,不是 deepseek 真实的窗口 —— 只能照它报的给。
//     gateway/gpt-6.3-astra 也是 258400(带网关前缀,Codex 的内置目录认不出)。
//   · Codex **不报分项**(没有 Claude CLI 那种 get_context_usage),也不报自动整理点。界面只能给
//     「已用 / 剩余」两行;分项的位置写明「Codex 不报分项」,不拿 0 充数(宁可不给,也别给会被误读的)。
//
// 侧问(12-23 A4,实测):
//   · `thread/sample {threadId, expectedTurnId, prompt}` 拿这条线程**当前的上下文**另问一句,回包
//     `{ text | null, inputTokens, … }`,**不写进**线程(turns / items 都没有它)。空闲时 ~1.4s。
//   · `expectedTurnId` 必须是最新一轮:空闲时是刚结束的那轮;回合进行中要带 `allowInProgressTurn: true`
//     + 正在跑的那轮(不带 ⇒ -32600 "sample source must be idle")。一轮都没有 ⇒ -32600。
//   · 没有 history 参数:续问时把之前几轮问答叠进 prompt(实测模型认得上一问的答案)。
//   · `thread/sample/cancel {requestId}`(requestId = 那条 thread/sample 的 JSON-RPC id)立刻让它
//     以 -32603 "sample canceled" 收尾;id 不对时静默回 `{}`、照跑到底 —— 所以 id 一定要拿对。
//
// R7:零 electron。

import type { ContextBreakdown, SideQaTurn } from '../../../shared/agent'
import type { ThreadTokenUsage } from './codex-protocol.gen'

/** 分项那一行的 id(渲染层按 id 找中文名;不在 CTX_ROW_LABEL 里就用 name)。 */
export const CODEX_CTX_ROW_ID = 'codex_context'

/** 最近一条 tokenUsage → 弹窗的数据。没收到过 / 窗口没报 → null(界面说「还不支持分项」那句)。 */
export function codexContextBreakdown(u: ThreadTokenUsage | null, model: string): ContextBreakdown | null {
  if (!u) return null
  const max = typeof u.modelContextWindow === 'number' && u.modelContextWindow > 0 ? u.modelContextWindow : null
  if (max === null) return null
  const used = Math.max(0, u.last.inputTokens)
  return {
    model,
    totalTokens: used,
    maxTokens: max,
    autoCompactAt: null,
    autoCompactUnreported: true,
    rows: [
      { id: CODEX_CTX_ROW_ID, name: '对话 + 系统提示 + 工具(Codex 不报分项)', tokens: used, kind: 'used' },
      { id: 'free_space', name: 'Free space', tokens: Math.max(0, max - used), kind: 'free' }
    ],
    messages: null,
    memoryFiles: [],
    mcpServers: []
  }
}

/** 侧问的 prompt:说明只答不动手 + 之前的几轮岔开问答 + 这一问。 */
export function codexSidePrompt(question: string, history: SideQaTurn[]): string {
  const head = '(这是一个岔开的小问题,不会写进主对话。不要调用任何工具、不要改任何东西,只根据上面的对话直接简短回答。)'
  const prior = history.map((t, i) => `第 ${i + 1} 问:${t.question}\n第 ${i + 1} 答:${t.response}`).join('\n\n')
  return prior ? `${head}\n\n之前岔开问过:\n${prior}\n\n现在的问题:${question}` : `${head}\n\n${question}`
}

/** -32600 里说的是「锚点不是最新一轮」(刚好有一轮开始 / 结束):换个锚点再试一次就行。 */
export function isStaleSampleAnchor(message: string): boolean {
  return /latest (finished )?turn|must be idle/i.test(message)
}
