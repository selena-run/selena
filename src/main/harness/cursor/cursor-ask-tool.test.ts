import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it } from 'vitest'
import type { AgentAnswer, AgentQuestionItem } from '../../../shared/agent'
import { cursorAskServer } from './cursor-ask-tool'

async function call(answer: AgentAnswer, args: Record<string, unknown>): Promise<{ text: string; asked: AgentQuestionItem[] }> {
  let asked: AgentQuestionItem[] = []
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 't', version: '1' })
  await Promise.all([cursorAskServer(async (q) => ((asked = q), answer)).connect(a as never), client.connect(b)])
  const r = (await client.callTool({ name: 'ask_user', arguments: args })) as { content: Array<{ text: string }> }
  await client.close()
  return { text: r.content[0].text, asked }
}
const Q = { questions: [{ question: '用哪个?', options: [{ label: 'A' }, { label: 'B', description: '慢' }] }] }

describe('ask_user', () => {
  it('问题变成提问卡,回答变成工具结果', async () => {
    const r = await call({ kind: 'answer', answers: { '用哪个?': 'B' } }, Q)
    expect(r.asked).toEqual([{ question: '用哪个?', header: '需要你定一下', multiSelect: false, options: [{ label: 'A', description: '' }, { label: 'B', description: '慢' }] }])
    expect(r.text).toBe('用哪个?\n→ B')
  })
  it('关掉了:说清楚没有回答', async () => {
    expect((await call({ kind: 'cancel' }, Q)).text).toContain('没有回答')
  })
})
