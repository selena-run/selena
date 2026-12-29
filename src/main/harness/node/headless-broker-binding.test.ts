// ─────────────────────────────────────────────────────────────────────────────
// 节点 canUseTool 绑定到 ApprovalBroker(P1a-3,2026-12-22)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 判定顺序由 approval-broker.test.ts 钉死;名单、allowKey、allow-all、askpass 改写各有专门的
// headless-*.test.ts。这份补的是迁移时变异出来、之前**没人测**的几根线:
//   · 宿主执行通道的跑 / 查 / 停在节点快放(卡在控制面弹,§6.3);
//   · AskUserQuestion 走 requestAnswer;
//   · ExitPlanMode 和裸 sudo 的 askpass 在控制面回**任何一种** allow 档时都做 ——
//     本机 agent.ts 只认 `allow`,这是两边原有的漂移,迁移时刻意保留(agent-can-use-tool.test.ts 钉本机那半)。
//
// 打法同 headless-allow-all.test.ts:mock 掉 SDK 的 query(),扣下 options,直调 options.canUseTool。

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options, PermissionResult } from '@anthropic-ai/claude-agent-sdk'
import type { AgentMode, PermissionDecision } from '../../../shared/agent'
import type { SessionHandlers } from '../driver'

const box = vi.hoisted(() => ({ options: null as unknown }))

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const real = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()
  return {
    ...real,
    query: ({ options }: { options: unknown }) => {
      box.options = options
      return {
        [Symbol.asyncIterator]: async function* () {},
        interrupt: async () => {},
        setModel: async () => {},
        setPermissionMode: async () => {},
        applyFlagSettings: async () => {},
        supportedModels: async () => []
      }
    }
  }
})

import { createHeadlessSession } from './headless-query-driver'
import { HOST_CHECK_TOOL, HOST_EXEC_TOOL, HOST_STOP_TOOL } from './host-exec-tool'

let CWD = ''
beforeAll(() => {
  CWD = mkdtempSync(join(tmpdir(), 'selena-headless-broker-'))
})
afterAll(() => {
  rmSync(CWD, { recursive: true, force: true })
})

function start(answer: PermissionDecision, extra: Partial<SessionHandlers> = {}, mode: AgentMode = 'edit') {
  box.options = null
  const asks: string[] = []
  const questions: unknown[] = []
  const session = createHeadlessSession(
    { cwd: CWD, runId: 'run-1', mode },
    {
      onEvent: () => {},
      requestPermission: async (req) => {
        asks.push(req.tool)
        return answer
      },
      requestAnswer: async (q) => {
        questions.push(q)
        return { kind: 'answer', answers: { 选哪个: 'B' } }
      },
      ...extra
    }
  )
  const canUseTool = (box.options as Options).canUseTool
  if (!canUseTool) throw new Error('options 里没有 canUseTool —— 这个闸掉了')
  const signal = new AbortController().signal
  return {
    session,
    asks,
    questions,
    run: (tool: string, input: Record<string, unknown>) =>
      canUseTool(tool, input as never, { signal, toolUseID: 'tu-1', requestId: 'rq-1' }) as Promise<PermissionResult>
  }
}

describe('节点 canUseTool → ApprovalBroker 的绑定', () => {
  it('宿主执行通道的跑 / 查 / 停在节点快放,不回控制面', async () => {
    const s = start({ behavior: 'deny' })
    try {
      for (const tool of [HOST_EXEC_TOOL, HOST_CHECK_TOOL, HOST_STOP_TOOL]) {
        expect((await s.run(tool, { command: 'ls' })).behavior).toBe('allow')
      }
      expect(s.asks).toEqual([])
    } finally {
      s.session.end()
    }
  })

  it('AskUserQuestion 走 requestAnswer,答案塞回 updatedInput,不弹权限卡', async () => {
    const s = start({ behavior: 'deny' })
    try {
      const r = await s.run('AskUserQuestion', { questions: [{ question: '选哪个', header: 'h', options: [{ label: 'A' }, { label: 'B' }] }] })
      expect(r).toMatchObject({ behavior: 'allow', updatedInput: { answers: { 选哪个: 'B' } } })
      expect(s.questions).toHaveLength(1)
      expect(s.asks).toEqual([])
    } finally {
      s.session.end()
    }
  })

  it('ExitPlanMode:控制面回 allow-always 也跟档位(节点原有口径)', async () => {
    const s = start({ behavior: 'allow-always' }, {}, 'plan')
    try {
      expect(s.session.currentMode?.()).toBe('plan')
      await s.run('ExitPlanMode', { plan: 'p' })
      expect(s.session.currentMode?.()).toBe('edit')
    } finally {
      s.session.end()
    }
  })

  it('裸 sudo:控制面回 allow-all 也挂 askpass(节点原有口径)', async () => {
    const s = start({ behavior: 'allow-all' }, { requestAskpassPassword: async () => null })
    try {
      const r = await s.run('Bash', { command: 'sudo ls' })
      expect(r.behavior).toBe('allow')
      const cmd = (r as { updatedInput?: { command?: string } }).updatedInput?.command
      expect(cmd).toContain('sudo -A')
    } finally {
      s.session.end()
    }
  })
})
