// 节点侧 driver 的分发:一段会话该交给哪个引擎。两个引擎的会话本身各有各的测试,这里整个桩掉。
//
// 分错了不会报错:codex 项目会开出一段 Claude 会话,照样能聊,只是花的是另一家的额度。

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent } from '../../../shared/agent'
import { ENGINES, engineLabel, remoteRuntimes } from '../../../shared/engines'
import type { HarnessRuntime } from '../../../shared/harness'
import type { AgentSession, SessionConfig, SessionHandlers } from '../driver'

const box = vi.hoisted(() => ({
  /** 按先后记下来的动作:`refresh` / `claude` / `codex` / `cursor`。 */
  calls: [] as string[],
  configs: [] as unknown[],
  /** Cursor 会话库登记过几次。 */
  stores: 0,
  env: {} as NodeJS.ProcessEnv
}))

vi.mock('./claude-login-env', () => ({ refreshClaudeLoginEnv: () => void box.calls.push('refresh') }))
vi.mock('./engine-cli', () => ({ engineBin: () => null }))
vi.mock('./engine-env', () => ({ engineEnv: () => box.env }))
vi.mock('./headless-query-driver', () => ({
  createHeadlessSession: (config: SessionConfig) => {
    box.calls.push('claude')
    box.configs.push(config)
    return { from: 'claude' }
  }
}))
vi.mock('./node-codex', () => ({
  createNodeCodexSession: (config: SessionConfig) => {
    box.calls.push('codex')
    box.configs.push(config)
    return { from: 'codex' }
  }
}))
vi.mock('./node-cursor', () => ({
  nodeCursorStore: () => void box.stores++,
  createNodeCursorSession: (config: SessionConfig) => {
    box.calls.push('cursor')
    box.configs.push(config)
    return { from: 'cursor' }
  }
}))

const { createHeadlessDriver, NODE_RUNTIMES } = await import('./headless-driver')

let root = ''
let events: AgentEvent[] = []

function open(over: Partial<SessionConfig> = {}): AgentSession {
  const config = { runId: 'run-1', cwd: join(root, 'proj'), harnessId: 'colima', ...over } as SessionConfig
  const handlers = { onEvent: (e: AgentEvent) => void events.push(e), requestPermission: vi.fn() } as unknown as SessionHandlers
  return createHeadlessDriver().createSession(config, handlers)
}
/** 递一个控制面发来的、类型上不存在的 runtime。 */
const openRaw = (runtime: string): AgentSession => open({ runtime: runtime as HarnessRuntime })

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'selena-headless-driver-'))
  mkdirSync(join(root, 'proj'))
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'claude'))
  box.calls.length = 0
  box.configs.length = 0
  box.stores = 0
  box.env = { CODEX_HOME: join(root, 'codex') }
  events = []
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

describe('按 config.runtime 分发', () => {
  it('★ 没带 runtime(旧控制面)⇒ Claude Code', () => {
    expect(open()).toEqual({ from: 'claude' })
    expect(box.calls).not.toContain('codex')
  })

  it('★ codex ⇒ 走 Codex 那套,不碰 Claude 的登录', () => {
    expect(open({ runtime: 'codex' })).toEqual({ from: 'codex' })
    expect(box.calls).toEqual(['codex'])
  })

  it('★ cursor ⇒ 走 Cursor 那套,不碰 Claude 的登录', () => {
    expect(open({ runtime: 'cursor' })).toEqual({ from: 'cursor' })
    expect(box.calls).toEqual(['cursor'])
  })

  it('★ 开哪种会话都先登记 Cursor 的会话库:不登记,拿它的对话去别的引擎续接就认不出来', () => {
    open({ runtime: 'codex' })
    expect(box.stores).toBe(1)
  })

  it('★ 每次开 Claude 会话都先重看一眼盘上的登录,再开会话', () => {
    open({ runtime: 'claude-code' })
    open({ runtime: 'claude-code' })
    expect(box.calls).toEqual(['refresh', 'claude', 'refresh', 'claude'])
  })

  it('会话配置原样递下去', () => {
    open({ runtime: 'codex', model: 'gpt-x', runId: 'run-9' })
    expect(box.configs).toEqual([expect.objectContaining({ runtime: 'codex', model: 'gpt-x', runId: 'run-9', harnessId: 'colima' })])
  })

  it('★ 认识但这个节点跑不了的引擎:报它的名字和下一步怎么办,不退回 Claude', () => {
    const cannot = (Object.keys(ENGINES) as HarnessRuntime[]).filter((r) => !NODE_RUNTIMES.includes(r))
    expect(cannot.length).toBeGreaterThan(0)
    for (const r of cannot) {
      expect(() => openRaw(r)).toThrow(`这台执行节点跑不了 ${engineLabel(r)}。`)
      expect(() => openRaw(r)).toThrow('设置 → 连接')
    }
    expect(box.calls).toEqual([])
  })

  it('比这个节点更新的引擎:没有显示名就报原文', () => {
    expect(() => openRaw('gemini-9')).toThrow('这台执行节点跑不了 gemini-9。')
  })

  it('★ 原型链上的键不是引擎:一样报人话,而不是「open is not a function」或者真开出点什么', () => {
    for (const key of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      expect(() => openRaw(key), key).toThrow(`这台执行节点跑不了 ${key}。`)
    }
    expect(box.calls).toEqual([])
  })

  // Cursor 节点已经会跑,界面要等真账号测过才放出(`remote` 翻开之后这里的 'cursor' 可以去掉)。
  it('★ 节点跑得了的 = 界面上让选的那几种 + 还没放出的 Cursor(少了,选了才报错)', () => {
    expect([...NODE_RUNTIMES].sort()).toEqual([...new Set([...remoteRuntimes(), 'cursor'])].sort())
  })
})

describe('续接前先认这段是谁写的', () => {
  const ID = '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000'

  /** 在节点的盘上放一份 Codex 会话日志。 */
  function seedCodex(): void {
    const day = join(root, 'codex', 'sessions', '2026', '12', '23')
    mkdirSync(day, { recursive: true })
    writeFileSync(join(day, `rollout-2026-12-23T10-00-00-${ID}.jsonl`), '')
  }

  it('同一个引擎写的 ⇒ 带着 id 去续,不多话', () => {
    seedCodex()
    open({ runtime: 'codex', resume: ID })
    expect(box.configs).toEqual([expect.objectContaining({ resume: ID })])
    expect(events).toEqual([])
  })

  it('★ 别的引擎写的 ⇒ 不带 id 开新会话,并说一句', () => {
    seedCodex()
    open({ resume: ID })
    expect(box.configs).toEqual([expect.objectContaining({ resume: undefined })])
    expect(events).toEqual([expect.objectContaining({ kind: 'notice', runId: 'run-1', level: 'info' })])
  })
})
