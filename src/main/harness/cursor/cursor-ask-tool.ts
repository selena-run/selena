// ─────────────────────────────────────────────────────────────────────────────
// 让 Cursor 能弹选择题:一台只有 `ask_user` 一个工具的进程内 MCP server
// ─────────────────────────────────────────────────────────────────────────────
//
// Cursor 自己的 askQuestion 在 SDK 里用不了(SDK 直接拒),所以换成 Selena 的:调用 → 提问卡 → 用户选的话作为工具结果回去。
// 弹卡本身就是在问用户,不用再过一道审批({@link askWithoutCard})。
//
// R7:不许 import electron。

import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { AgentAnswer, AgentQuestionItem } from '../../../shared/agent'
import type { ApprovalBroker } from '../../approval-broker'
import type { BridgeableMcpServer } from '../../mcp-http-bridge'

export const CURSOR_ASK_SERVER = 'selena_ask'
export const CURSOR_ASK_TOOL = `mcp__${CURSOR_ASK_SERVER}__ask_user`

/**
 * 提问工具自己就在问用户,再弹一张批准卡是重复确认。
 * 要赶在 Broker 前面放:桌面那份 Broker 的第一道是 mcpGate,它不认识 `selena_ask` 这台,会按「运维类」拒掉。
 */
export const askWithoutCard = (inner: ApprovalBroker): ApprovalBroker => ({
  get allowAllReversible() {
    return inner.allowAllReversible
  },
  decide: (c) =>
    c.tool === CURSOR_ASK_TOOL && !c.signal.aborted ? Promise.resolve({ behavior: 'allow', updatedInput: c.input, via: 'fast', forceAsk: false }) : inner.decide(c)
})

const text = (t: string): { content: Array<{ type: 'text'; text: string }> } => ({ content: [{ type: 'text', text: t }] })

const shape = {
  questions: z
    .array(
      z.object({
        question: z.string().describe('完整的问题,一句话'),
        header: z.string().optional().describe('很短的标签(十来个字以内),如「删除范围」'),
        multiSelect: z.boolean().optional().describe('能不能多选,默认单选'),
        options: z
          .array(z.object({ label: z.string().describe('选项的短名字'), description: z.string().optional().describe('选了会怎样') }))
          .min(2)
          .max(6)
      })
    )
    .min(1)
    .max(4)
}

export function cursorAskServer(ask: (questions: AgentQuestionItem[]) => Promise<AgentAnswer>): BridgeableMcpServer {
  const server = createSdkMcpServer({
    name: CURSOR_ASK_SERVER,
    version: '1.0.0',
    tools: [
      tool(
        'ask_user',
        '向用户提选择题并等他回答。需要用户拍板、又没法从代码或上下文里判断时用;用户也可以不选、自己打字。能自己定的小事不要问。',
        shape,
        async (args) => {
          const questions = args.questions.map((q): AgentQuestionItem => ({
            question: q.question,
            header: q.header?.trim() || '需要你定一下',
            multiSelect: q.multiSelect === true,
            options: q.options.map((o) => ({ label: o.label, description: o.description ?? '' }))
          }))
          const a = await ask(questions)
          if (a.kind !== 'answer') return text('用户没有回答(关掉了问题)。按你的判断继续,或者说明需要他定什么。')
          return text(questions.map((q) => `${q.question}\n→ ${a.answers[q.question] || '(没有选)'}`).join('\n\n'))
        }
      )
    ]
  })
  return server.instance as unknown as BridgeableMcpServer
}
