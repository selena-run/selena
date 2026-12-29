// ─────────────────────────────────────────────────────────────────────────────
// 节点侧的「允许所有操作」—— 会话内缓存的执行证明。
// ─────────────────────────────────────────────────────────────────────────────
//
// 背景(2026-09-16 用户实测):colima 节点原来完全不缓存 allow-all,于是同一个对话 tab 里,
// 只要换一个参数(比如同一个 Monitor 工具换个 description/command),控制面已经点过的
// 「允许所有操作」就白点——下一次可撤销操作照样弹卡。本文件证的是补上的这份会话内状态:
// 一次 allow-all 之后,后续 danger:'normal' 的调用不再回控制面问;danger:'irreversible'
// 的调用永远还问,不受这份缓存影响。
//
// 打法与 headless-perms.test.ts 相同:mock 掉 SDK 的 query(),扣下 options,直调
// options.canUseTool——这是这个闸在真实运行时被调用的唯一方式。

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options, PermissionResult } from '@anthropic-ai/claude-agent-sdk'
import type { PermissionDecision, PermissionRequest } from '../../../shared/agent'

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

let CWD = ''
beforeAll(() => {
  CWD = mkdtempSync(join(tmpdir(), 'selena-headless-allow-all-'))
})
afterAll(() => {
  rmSync(CWD, { recursive: true, force: true })
})

/** 起一段节点会话;`answer` 是控制面每次弹卡时回的那一档,可按需换。 */
function start(answer: () => PermissionDecision): {
  asks: string[]
  canUseTool: (tool: string, input: Record<string, unknown>) => Promise<PermissionResult | null>
  end: () => void
} {
  box.options = null
  const asks: string[] = []
  const session = createHeadlessSession(
    { cwd: CWD, runId: 'run-1' },
    {
      onEvent: () => {},
      requestPermission: async (req: PermissionRequest) => {
        asks.push(req.tool)
        return answer()
      },
      requestAnswer: async () => ({ kind: 'cancel' })
    }
  )
  const options = box.options as Options
  const canUseTool = options.canUseTool
  if (!canUseTool) throw new Error('options 里没有 canUseTool —— 这个闸掉了')
  const signal = new AbortController().signal
  return {
    asks,
    canUseTool: (tool, input) => canUseTool(tool, input as never, { signal, toolUseID: 'tu-1', requestId: 'rq-1' }),
    end: () => session.end()
  }
}

describe('节点侧的「允许所有操作」', () => {
  it('拿到 allow-all 之后,同一个可撤销工具(哪怕换参数)不再回控制面问', async () => {
    let n = 0
    const s = start(() => (n++ === 0 ? { behavior: 'allow-all' } : { behavior: 'deny' }))
    try {
      // 第一次 Monitor:回控制面弹卡,拿到 allow-all。
      const first = await s.canUseTool('Monitor', { description: '60s timer', command: 'sleep 60' })
      expect(first?.behavior).toBe('allow')
      expect(s.asks).toEqual(['Monitor'])

      // 第二次 Monitor:换了 description/command,仍是同一个会话——不该再问。
      // (mock 的 answer() 第二次会回 deny,如果这次又回控制面问,断言会直接看出来。)
      const second = await s.canUseTool('Monitor', { description: '200s disasm run', command: 'sleep 200' })
      expect(second?.behavior).toBe('allow')
      expect(s.asks).toEqual(['Monitor']) // 没有第二次 ask
    } finally {
      s.end()
    }
  })

  it('不可逆操作(danger:irreversible)永远还问,不受 allow-all 缓存影响', async () => {
    const s = start(() => ({ behavior: 'allow-all' }))
    try {
      // 部署/发布类命令是 irreversible —— 先拿到一次 allow-all(走的是别的、normal 的工具)。
      await s.canUseTool('Monitor', { description: 'x', command: 'sleep 1' })
      expect(s.asks).toEqual(['Monitor'])

      // git push 是 irreversible,即使 allowAllReversible 已经置位,也必须再问控制面一次。
      await s.canUseTool('Bash', { command: 'git push origin main' })
      expect(s.asks).toEqual(['Monitor', 'Bash'])
    } finally {
      s.end()
    }
  })

  it('没拿到 allow-all 之前,每次都照旧回控制面问', async () => {
    const s = start(() => ({ behavior: 'allow' }))
    try {
      await s.canUseTool('Monitor', { description: 'a', command: 'sleep 1' })
      await s.canUseTool('Monitor', { description: 'b', command: 'sleep 2' })
      expect(s.asks).toEqual(['Monitor', 'Monitor'])
    } finally {
      s.end()
    }
  })
})
