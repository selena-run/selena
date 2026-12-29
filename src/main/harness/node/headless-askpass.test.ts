// ─────────────────────────────────────────────────────────────────────────────
// N 注入器(P2,场景 3:agent 宿主和提权目标是**同一台 colima VM**)的落地证明。
// ─────────────────────────────────────────────────────────────────────────────
//
// headless-perms.test.ts 已经证过「裸 sudo 降级成确认」这条策略在节点侧也生效;这一份证的是
// 再往下一层 —— 那张卡被批了之后,命令真的被 `beginAskpassSession` 改写成调 askpass helper,
// 密码请求真的经 `requestAskpassPassword` 回到控制面,而且带的是 `nodeCredentialTarget()`
// (`scope: 'remote', via: 'node'`),不是 `localCredentialTarget()`(那会把 VM 误报成 Mac,
// 正是需求文档 §6.1 要堵的那种误判,见 sudo-askpass.ts 里 `nodeCredentialTarget` 的注释)。
//
// 打法和 headless-perms.test.ts 一致:mock SDK 的 `query()`,扣下 `options.canUseTool` 直调。
// 但这里还要再往下一步 —— `beginAskpassSession` 只有等 sudo **真的**连上那个 Unix socket
// 才会调 `onPasswordNeeded`(§6.2「通道恒武装,卡片惰性」),所以直接拿改写后命令里的
// `SELENA_ASKPASS_SOCK` 路径,用一条真 `net.Socket` 去连,逼出那次回调。

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConnection } from 'node:net'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import type { SudoAskpassRequest } from '../../../shared/agent'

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
  CWD = mkdtempSync(join(tmpdir(), 'selena-headless-askpass-'))
})
afterAll(() => {
  rmSync(CWD, { recursive: true, force: true })
})

describe('节点侧 Bash 裸 sudo → askpass 注入(P2,N 注入器)', () => {
  it('canUseTool 改写命令;真连 socket 触发 onPasswordNeeded,target 是 nodeCredentialTarget()', async () => {
    box.options = null
    const askpassCalls: SudoAskpassRequest[] = []
    const holder: { resolve: ((p: string | null) => void) | null } = { resolve: null }

    const session = createHeadlessSession(
      { cwd: CWD, runId: 'run-1' },
      {
        onEvent: () => {},
        requestPermission: async () => ({ behavior: 'allow' }),
        requestAnswer: async () => ({ kind: 'cancel' }),
        requestAskpassPassword: (info) => {
          askpassCalls.push(info)
          return new Promise<string | null>((res) => {
            holder.resolve = res
          })
        }
      }
    )
    try {
      const options = box.options as Options
      const canUseTool = options.canUseTool
      if (!canUseTool) throw new Error('options 里没有 canUseTool')
      const signal = new AbortController().signal

      const result = await canUseTool('Bash', { command: 'sudo apt install x' } as never, {
        signal,
        toolUseID: 'tu-1',
        requestId: 'rq-1'
      })
      expect(result?.behavior).toBe('allow')
      const rewritten = (result as { updatedInput?: { command?: string } }).updatedInput?.command
      // 改写过:不再是原样命令,而且带着这套机制的标志性环境变量。
      expect(rewritten).toBeDefined()
      expect(rewritten).not.toBe('sudo apt install x')
      expect(rewritten).toContain('SUDO_ASKPASS=')
      expect(rewritten).toContain('sudo -A')

      const m = rewritten?.match(/SELENA_ASKPASS_SOCK='([^']+)'/)
      expect(m).not.toBeNull()
      const sockPath = m?.[1] ?? ''

      // 密码请求是惰性的:canUseTool 返回时还没问过人,直到这条 sudo 真的连上 socket。
      expect(askpassCalls).toHaveLength(0)

      const sock = createConnection(sockPath)
      await new Promise<void>((resolve, reject) => {
        sock.on('connect', resolve)
        sock.on('error', reject)
      })
      await vi.waitFor(() => expect(askpassCalls).toHaveLength(1))

      const info = askpassCalls[0]
      expect(info.commandPreview).toBe('sudo apt install x')
      expect(info.kind).toBe('sudo')
      expect(info.attempt).toBe(1)
      // 关键断言(task #12):这台执行节点是 VM 自己,不是 Mac —— target 必须是 remote/node,
      // 绝不能是 localCredentialTarget() 那种会被 UI 读成"这台 Mac"的 scope:'local'。
      expect(info.target).toMatchObject({ scope: 'remote', via: 'node' })
      expect(info.target?.host).toBeTruthy()

      const received: Buffer[] = []
      sock.on('data', (d) => received.push(d))
      const ended = new Promise<void>((resolve) => sock.on('end', resolve))
      holder.resolve?.('hunter2')
      await ended
      expect(Buffer.concat(received).toString()).toBe('hunter2\n')
      sock.destroy()
    } finally {
      session.end()
    }
  })

  it('没接 requestAskpassPassword 的老控制面:命令原样放行,不是回归', async () => {
    box.options = null
    const session = createHeadlessSession(
      { cwd: CWD, runId: 'run-2' },
      {
        onEvent: () => {},
        requestPermission: async () => ({ behavior: 'allow' }),
        requestAnswer: async () => ({ kind: 'cancel' })
        // 故意不传 requestAskpassPassword —— 模拟更老的控制面版本。
      }
    )
    try {
      const options = box.options as Options
      const canUseTool = options.canUseTool
      if (!canUseTool) throw new Error('options 里没有 canUseTool')
      const signal = new AbortController().signal
      const result = await canUseTool('Bash', { command: 'sudo apt install x' } as never, {
        signal,
        toolUseID: 'tu-2',
        requestId: 'rq-2'
      })
      expect(result).toEqual({ behavior: 'allow', updatedInput: { command: 'sudo apt install x' } })
    } finally {
      session.end()
    }
  })
})
