// 节点上那段 Claude 会话的 CLI 子进程死了之后(和 main/agent-dead-session.test.ts 同一件事的节点版)。
//
// 比本机多一层:死讯要过 wire。连接还通着,控制面光看连接看不出那头已经没人了 —— 不报的话它会一直
// 复用这段会话,这个标签页从此一直转圈,而且关掉重开应用之前都这样。所以两头各钉一次:
//   · 节点自己:消费循环收场 ⇒ isAlive=false、说一句人话、再发一句不亮转圈;人主动结束什么都不说。
//   · 过 serve ⇄ remote-client 之后:控制面收到 busy:false 的**那一刻**已经知道要重建。
//
// 多数用例桩掉 SDK 的 query:「迭代器抛」「自己走完」「先报错再抛」这几种收场要能逐个点名。
// 最后一格是真 SDK + 真 CLI + SIGKILL:桩里那句「被杀 ⇒ 迭代器抛」是我们替 SDK 定的,得有一格证明它真这样。

import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEvent } from '../../../shared/agent'
import type { Harness } from '../../../shared/harness'
import type { AgentSession, HarnessDriver, SessionConfig, SessionHandlers } from '../driver'
import type { NodeMsg } from '../transport'

vi.mock('../../phone-tab-options', () => ({ noteRemoteTabOptions: () => {} }))
vi.mock('../../writes-lost-notify', () => ({ notifyWritesLostAfterEnd: () => {} }))

/** 一个假的 CLI 子进程:测试决定它说什么、什么时候死、怎么死。 */
interface FakeCli {
  /** 它从输入流里读走了几句。 */
  read: number
  interrupts: number
  say: (message: unknown) => void
  /** 迭代器抛(被杀 / 起来就退出)。 */
  crash: (error: string) => void
  /** 迭代器自己走完(正常退出)。 */
  exit: () => void
}
const box = vi.hoisted(() => ({ clis: [] as unknown[], real: false, endsQuietly: false }))
const cli = (): FakeCli => box.clis.at(-1) as FakeCli

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const real = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()
  type Args = Parameters<typeof real.query>[0]
  const fakeQuery = ({ prompt, options }: Args): unknown => {
    const queue: Array<{ say: unknown } | { crash: string } | { exit: true }> = []
    let wake = (): void => {}
    const put = (x: (typeof queue)[number]): void => {
      queue.push(x)
      wake()
    }
    const it: FakeCli = {
      read: 0,
      interrupts: 0,
      say: (m) => put({ say: m }),
      crash: (error) => put({ crash: error }),
      exit: () => put({ exit: true })
    }
    box.clis.push(it)
    void (async () => {
      for await (const _ of prompt as AsyncIterable<unknown>) it.read++
    })()
    // abort 之后两种收场都有:迭代器抛;或者 CLI 先读到 stdin 关了、自己走完。
    options?.abortController?.signal.addEventListener('abort', () => put(box.endsQuietly ? { exit: true } : { crash: 'Claude Code process aborted by user' }))
    return {
      [Symbol.asyncIterator]: async function* () {
        for (;;) {
          while (!queue.length) await new Promise<void>((r) => (wake = r))
          const x = queue.shift()!
          if ('crash' in x) throw new Error(x.crash)
          if ('exit' in x) return
          yield x.say
        }
      },
      interrupt: async () => {
        it.interrupts++
      },
      setModel: async () => {},
      setPermissionMode: async () => {},
      applyFlagSettings: async () => {},
      supportedModels: async () => [],
      supportedCommands: async () => []
    }
  }
  return { ...real, query: (args: Args) => (box.real ? real.query(args) : fakeQuery(args)) }
})

import { createHeadlessSession } from './headless-query-driver'
import { serveHarnessNode } from './serve'
import { createRemoteHarnessClient, type RemoteHarnessClient } from '../remote-client'
import { COLIMA_NODE_CAPS } from './headless-driver'

const RUN = 'run-1'
/** 刻意含 `401`:宽口径的 isAuthMessage 会把「找不到会话 …401…」认成登录失败,写死成会撞的那种。 */
const MISSING = '0b5e4012-4013-4401-8401-000000000401'
const KILLED = 'Claude Code process terminated by signal SIGKILL'

let CWD = ''
beforeAll(() => {
  CWD = mkdtempSync(join(tmpdir(), 'selena-headless-dead-'))
})
afterAll(() => {
  rmSync(CWD, { recursive: true, force: true })
})
beforeEach(() => {
  box.clis.length = 0
  box.real = false
  box.endsQuietly = false
})

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
/** 轮询到成立或超时;不抛,交给后面的断言说清楚哪一格不对。 */
async function until(pred: () => boolean, ms = 2_000): Promise<void> {
  for (const end = Date.now() + ms; !pred() && Date.now() < end; ) await sleep(5)
}

function collect(onEvent?: (e: AgentEvent) => void): { events: AgentEvent[]; handlers: SessionHandlers } {
  const events: AgentEvent[] = []
  return {
    events,
    handlers: {
      onEvent: (e) => {
        events.push(e)
        onEvent?.(e)
      },
      requestPermission: async () => ({ behavior: 'deny' }),
      requestAnswer: async () => ({ kind: 'cancel' })
    }
  }
}
const start = (config: Partial<SessionConfig> = {}): { s: AgentSession; events: AgentEvent[] } => {
  const { events, handlers } = collect()
  return { s: createHeadlessSession({ cwd: CWD, runId: RUN, ...config }, handlers), events }
}
type Notice = Extract<AgentEvent, { kind: 'notice' }>
const errors = (events: readonly AgentEvent[]): Notice[] => events.filter((e): e is Notice => e.kind === 'notice' && e.level === 'error')
const busy = (events: readonly AgentEvent[]): boolean[] => events.flatMap((e) => (e.kind === 'busy' ? [e.busy] : []))
const INIT = { type: 'system', subtype: 'init', session_id: 'sess-1', apiKeySource: 'none', slash_commands: [], tools: [], mcp_servers: [] }

describe('节点上的 Claude 会话:CLI 子进程死了之后', () => {
  it('★ 中途被杀 ⇒ 会话报死、说清进程退出了和下一步,原始报错放 detail,收一拍 busy:false', async () => {
    const { s, events } = start()
    cli().say(INIT)
    s.send('第一句')
    await until(() => cli().read === 1)
    expect(s.isAlive?.()).toBe(true)
    cli().crash(KILLED)
    await until(() => busy(events).includes(false))

    expect(s.isAlive?.()).toBe(false)
    expect(s.resumeId?.(), '死了也要答得出该接哪一段').toBe('sess-1')
    expect(errors(events)).toHaveLength(1)
    expect(errors(events)[0].text).toMatch(/Claude Code.*退出.*再发/s)
    expect(errors(events)[0].detail).toContain('SIGKILL')
    expect(busy(events)).toEqual([true, false])
  })

  it('迭代器自己走完(CLI 正常退出)⇒ 同样是死了,同样说出来', async () => {
    const { s, events } = start({ resume: 'sess-0' })
    cli().exit()
    await until(() => busy(events).includes(false))
    expect(s.isAlive?.()).toBe(false)
    expect(s.resumeId?.(), '还没报过自己的 id 就退了 ⇒ 接开会话时要接的那一段').toBe('sess-0')
    expect(errors(events).map((e) => e.text)).toEqual([expect.stringMatching(/退出/)])
  })

  it('★ 死会话上再发一句:不亮转圈、不往没人读的队列里推,说清这一句没发出去;停止键不碰 SDK', async () => {
    const { s, events } = start()
    cli().crash(KILLED)
    await until(() => busy(events).includes(false))
    const mark = events.length

    s.send('第二句')
    await sleep(30)
    expect(busy(events.slice(mark))).toEqual([false])
    expect(errors(events.slice(mark)).map((e) => e.text)).toEqual([expect.stringMatching(/没有发出去.*再发/)])
    expect(cli().read).toBe(0)
    await s.interrupt()
    expect(cli().interrupts).toBe(0)
  })

  // end 会 abort 那个进程,它的收场和真死掉长得一样 —— 分不开就是每关一个标签都弹一条「进程退出了」。
  it.each([
    ['迭代器抛', false],
    ['CLI 自己走完', true]
  ])('★ 人主动结束不算死(%s):立刻不再可用,但不报错、不说退出', async (_how, quietly) => {
    box.endsQuietly = quietly
    const { s, events } = start()
    cli().say(INIT)
    s.send('第一句')
    await until(() => cli().read === 1)
    s.end()
    expect(s.isAlive?.(), '进程还在收摊,这段会话已经不能再用').toBe(false)
    await until(() => busy(events).includes(false))
    expect(busy(events)).toEqual([true, false])
    expect(events.filter((e) => e.kind === 'notice' || e.kind === 'auth-required')).toEqual([])
  })

  it('★ 要接的会话记录不在 ⇒ 只说一遍「上下文没接上」和下一步(开新对话),不弹登录框', async () => {
    const { s, events } = start({ resume: MISSING })
    const raw = `No conversation found with session ID: ${MISSING}`
    // CLI 的真实形态:先一条报错的 result,再带着同一句退出。
    cli().say({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [raw], session_id: 'x', usage: {}, modelUsage: {}, permission_denials: [] })
    cli().crash(raw)
    await until(() => s.isAlive?.() === false)

    const said = events.flatMap((e) => (e.kind === 'result' ? [e.summary] : e.kind === 'notice' ? [e.text] : []))
    expect(said).toHaveLength(1)
    expect(said[0]).toMatch(/上下文没接上.*新对话/s)
    expect(said[0], '这台机器上再发也接不上,不能劝人再试').not.toMatch(/会重新启动/)
    expect(events.some((e) => e.kind === 'auth-required')).toBe(false)
    expect(s.isAlive?.()).toBe(false)
  })
})

describe('死讯过 wire:serve ⇄ remote-client', () => {
  const HARNESS: Harness = { id: 'vm', name: 'vm', runtime: 'claude-code', location: 'remote' }
  /** 两半直连。节点那头开的是真的 createHeadlessSession。 */
  function wire() {
    const wires: NodeMsg[] = []
    const driver: HarnessDriver = { harness: HARNESS, capabilities: () => COLIMA_NODE_CAPS, createSession: createHeadlessSession }
    const client: RemoteHarnessClient = createRemoteHarnessClient({
      harness: HARNESS,
      caps: COLIMA_NODE_CAPS,
      transport: { send: (m) => node.handle(m) }
    })
    const node = serveHarnessNode(driver, {
      send: (m) => {
        wires.push(m)
        client.handle(m)
      }
    })
    return { client, wires }
  }

  it('★ 收到 busy:false 的那一刻,控制面已经知道它死了;拿 resumeId 重建 ⇒ 新的活着,话送得到', async () => {
    const { client } = wire()
    const aliveAtIdle: Array<boolean | undefined> = []
    const first = collect((e) => {
      if (e.kind === 'busy' && !e.busy) aliveAtIdle.push(s.isAlive?.())
    })
    const s = client.driver.createSession({ cwd: CWD, runId: RUN }, first.handlers)
    cli().say(INIT)
    s.send('第一句')
    await until(() => cli().read === 1)
    expect(s.isAlive?.()).toBe(true)
    cli().crash(KILLED)
    await until(() => aliveAtIdle.length > 0)
    expect(aliveAtIdle).toEqual([false])
    expect(s.resumeId?.()).toBe('sess-1')

    const again = collect()
    const fresh = client.driver.createSession({ cwd: CWD, runId: RUN, resume: s.resumeId?.() }, again.handlers)
    expect(box.clis).toHaveLength(2)
    expect([fresh.isAlive?.(), s.isAlive?.()]).toEqual([true, false])
    fresh.send('第二句')
    await until(() => cli().read === 1)
    expect(cli().read).toBe(1)
    expect(errors(again.events)).toEqual([])
    fresh.end()
  })

  it('★ 人主动结束 ⇒ wire 上没有 alive:false,也没有报错', async () => {
    const { client, wires } = wire()
    const { events, handlers } = collect()
    const s = client.driver.createSession({ cwd: CWD, runId: RUN }, handlers)
    cli().say(INIT)
    await until(() => s.resumeId?.() === 'sess-1')
    s.end()
    await sleep(30)
    expect(wires.filter((m) => m.t === 'state' && m.alive === false)).toEqual([])
    expect(errors(events)).toEqual([])
  })

  // 换账号 / 重新登录就是这条路:活着的会话被人拆掉,同一个标签马上重建。旧进程的收尾晚到一步。
  it('★ 活着的会话被拆掉、同名重建 ⇒ 旧进程的收尾不许把新会话判死(否则往后每一句都白重建一次)', async () => {
    const { client } = wire()
    const s = client.driver.createSession({ cwd: CWD, runId: RUN }, collect().handlers)
    cli().say(INIT)
    await until(() => s.resumeId?.() === 'sess-1')
    s.end()
    const fresh = client.driver.createSession({ cwd: CWD, runId: RUN, resume: 'sess-1' }, collect().handlers)
    await sleep(30)
    expect(fresh.isAlive?.()).toBe(true)
    fresh.end()
  })
})

describe('真 SDK + 真 CLI', () => {
  /** 本进程的直接子进程里的 Claude Code CLI(写法和理由见 agent-dead-session.test.ts 的同名函数)。 */
  const cliPids = (): number[] =>
    execFileSync('ps', ['-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf8' })
      .split('\n')
      .map((l) => l.trim().split(/\s+/))
      .filter((c) => Number(c[1]) === process.pid && /claude-agent-sdk/.test(c.slice(2).join(' ')))
      .map((c) => Number(c[0]))

  it('★ 子进程真被 SIGKILL ⇒ 会话报死、detail 里有原始信号', async () => {
    const envBefore = { ...process.env }
    const home = mkdtempSync(join(tmpdir(), 'selena-headless-dead-home-'))
    // 一次性的家 + 关着的代理端口 + 不带凭据:不碰真实会话历史,也出不去网(这一格一句话都不发)。
    for (const k of Object.keys(process.env)) if (/^(CLAUDE_|ANTHROPIC_|npm_)/.test(k)) delete process.env[k]
    Object.assign(process.env, {
      HOME: home,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      HTTPS_PROXY: 'http://127.0.0.1:9',
      HTTP_PROXY: 'http://127.0.0.1:9',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1'
    })
    box.real = true
    const { s, events } = start()
    try {
      await until(() => cliPids().length > 0, 15_000)
      const [pid] = cliPids()
      expect(pid, 'CLI 子进程没起来').toBeDefined()
      await sleep(500)
      expect(s.isAlive?.()).toBe(true)
      process.kill(pid, 'SIGKILL')
      await until(() => busy(events).includes(false), 15_000)
      expect(s.isAlive?.()).toBe(false)
      expect(errors(events)[0]?.text).toMatch(/退出/)
      expect(errors(events)[0]?.detail).toMatch(/SIGKILL/)
    } finally {
      s.end()
      await until(() => cliPids().length === 0, 10_000)
      for (const k of Object.keys(process.env)) if (!(k in envBefore)) delete process.env[k]
      Object.assign(process.env, envBefore)
      rmSync(home, { recursive: true, force: true })
    }
  }, 40_000)
})
