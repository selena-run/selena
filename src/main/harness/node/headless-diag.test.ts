// ─────────────────────────────────────────────────────────────────────────────
// 「VM 里出事了,mac 这边看得见」—— 节点侧那两条诊断通道的执行证明。
// ─────────────────────────────────────────────────────────────────────────────
//
// 用户 2026-08-29 实测(colima 引擎,VM 出不去外网):界面上「思考中…」转了 **245 秒**,然后只
// 收到一句 `Request timed out`。同一时刻 VM 里 `claude` 手跑一次的输出是
// 「Unable to connect to Anthropic services / Failed to connect to api.anthropic.com: ETIMEOUT」——
// 那句唯一说清了问题的话走的是 **stderr**,而节点侧当时把它整块丢了(只在 SELENA_DEBUG 下
// console.error 到 mac 终端)。这一份钉住修法的三件事:
//   ① 卡住了有人喊(首响应看门狗,判据与 mac 那条共用 agent-stall.ts);
//   ② 喊的时候把 stderr 尾巴一起带回控制面(notice.detail);
//   ③ CLI 那句英文被顶成中文,后面再挂一条原始报错。
//
// 打法照抄 headless-compact.test.ts:mock 掉 SDK 的 `query`,扣下它收到的 `options`(那是
// `stderr` 回调在真实运行时被调用的唯一入口),消息流由 box.messages 喂。

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEvent } from '../../../shared/agent'
import { CONNECT_FAILED_TEXT } from '../../agent-helpers'
import { stallMs } from '../../agent-stall'

const box = vi.hoisted(() => ({
  options: null as unknown as { stderr?: (d: string) => void },
  /** 这段会话要吐出来的 SDK 消息。 */
  messages: [] as unknown[],
  /** 第一条消息之前,先往 stderr 写这一行(模拟 CLI 把真正的原因写在那儿)。 */
  stderrFirst: '',
  /** 真时,消息吐完之后**永不结束**(= 真实会话的形状:流一直开着)。 */
  hang: false,
  /** 非空时,消息吐完之后整条流抛这个错(SDK/CLI 挂掉的那条路)。 */
  throwErr: ''
}))

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const real = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()
  return {
    ...real,
    query: ({ options }: { options: unknown }) => {
      box.options = options as { stderr?: (d: string) => void }
      return {
        [Symbol.asyncIterator]: async function* () {
          if (box.stderrFirst) box.options.stderr?.(box.stderrFirst)
          for (const m of box.messages) yield m
          if (box.throwErr) throw new Error(box.throwErr)
          if (box.hang) await new Promise(() => {}) // 流不结束
        },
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
  CWD = mkdtempSync(join(tmpdir(), 'selena-headless-diag-'))
})
afterAll(() => {
  rmSync(CWD, { recursive: true, force: true })
})
beforeEach(() => {
  box.messages = []
  box.stderrFirst = ''
  box.hang = false
  box.throwErr = ''
})
afterEach(() => {
  vi.useRealTimers()
})

const ETIMEOUT = 'Unable to connect to Anthropic services\nFailed to connect to api.anthropic.com: ETIMEOUT\n'

function start(): { events: AgentEvent[]; session: ReturnType<typeof createHeadlessSession> } {
  const events: AgentEvent[] = []
  const session = createHeadlessSession(
    { cwd: CWD, runId: 'run-1' },
    { onEvent: (e) => events.push(e), requestPermission: async () => ({ behavior: 'deny' }), requestAnswer: async () => ({ kind: 'cancel' }) }
  )
  return { events, session }
}

const notices = (events: AgentEvent[]): Extract<AgentEvent, { kind: 'notice' }>[] =>
  events.filter((e): e is Extract<AgentEvent, { kind: 'notice' }> => e.kind === 'notice')

/**
 * 看门狗那句话的认领特征,以及它的节拍。
 *
 * ⚠️ 两个都**从源头取,不写死**:2026-09-10 抬阈值(20s→40s)+ 改措辞那一次,这个文件里写死
 *    的 `19_000`/`21_000`/「还没有任何回应」三处一起失效,而失败信息看起来像是功能坏了、不像
 *    是常数漂了。节拍的真实默认值由 agent-stall.test.ts 用假时钟单独钉住(见 test-clock.ts
 *    文件头那条"每处调用点都要有一条单测钉住默认档"的纪律),这里只负责"到点了有没有喊"。
 */
const STALL_MS = stallMs()
const stalled = (n: Extract<AgentEvent, { kind: 'notice' }>): boolean => n.text.includes('还没开始回')

describe('节点侧:卡住了要有人喊,而且要带上 stderr', () => {
  it('★ 发出一轮后到点一个实质事件都没有 → 一条 warn,并挂上 CLI 的 stderr 尾巴', async () => {
    vi.useFakeTimers()
    box.hang = true // 真实形态:CLI 活着静默重试,流一直开着、一条消息都不来
    const { events, session } = start()
    session.send('你好')
    // 这一行必须在 send **之后**:`send` 会把上一轮的尾巴扔掉(上一轮的报错挂在这一轮的失败下面
    // 比没有更误导人),而真实时序里 CLI 也正是发出这一轮之后才往 stderr 写的。
    box.options.stderr?.(ETIMEOUT)
    await vi.advanceTimersByTimeAsync(STALL_MS - 1_000)
    expect(notices(events).filter(stalled), '没到点就喊 = 正常回合被误报').toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1_500)
    const warn = notices(events).find(stalled)
    expect(warn, '到点了一个字都没有 —— 这正是用户那 245 秒里缺的那句话').toBeTruthy()
    expect(warn?.level).toBe('warn')
    // 说清该去查哪台机器:这条路上的会话跑在 VM 里,mac 的网络好着呢。
    expect(warn?.text).toContain('执行节点')
    // ★ 真正的原因必须跟着过 wire。detail 缺席就等于回到"只有一句超时"的老样子。
    expect(warn?.detail).toContain('ETIMEOUT')
    session.end()
  })

  it('stderr 一个字都没有时不带空的「详情」(点开来是空的比没有更糟)', async () => {
    vi.useFakeTimers()
    box.hang = true
    const { events, session } = start()
    session.send('你好')
    await vi.advanceTimersByTimeAsync(STALL_MS + 1_000)
    const warn = notices(events).find(stalled)
    expect(warn).toBeTruthy()
    expect(warn && 'detail' in warn).toBe(false)
    session.end()
  })
})

describe('节点侧:CLI 把「连不上服务」当正文吐出来的那条路', () => {
  it('★ 英文顶成中文,后面再挂一条带 stderr 的原始报错', async () => {
    box.stderrFirst = ETIMEOUT
    // 用户截图里那句(CLI 把机器串当一句普通 assistant 正文发)。
    box.messages = [{ type: 'assistant', message: { content: [{ type: 'text', text: 'Request timed out' }] } }]
    const { events } = start()
    await vi.waitFor(() => expect(events.some((e) => e.kind === 'assistant-text')).toBe(true))
    const text = events.find((e) => e.kind === 'assistant-text') as Extract<AgentEvent, { kind: 'assistant-text' }>
    expect(text.text).toBe(CONNECT_FAILED_TEXT)
    expect(JSON.stringify(text)).not.toContain('Request timed out')
    const diag = notices(events).find((n) => n.detail)
    expect(diag?.level).toBe('error')
    expect(diag?.detail).toContain('ETIMEOUT')
  })

  it('她自己聊到超时时照常透传,也不会凭空多一条原始报错', async () => {
    box.stderrFirst = ETIMEOUT // 就算 stderr 里有东西,也不该往一句正常回答后面贴
    const said = '这个 "Request timed out" 是 SDK 的 APIConnectionTimeoutError,我建议把重试次数调到 3。'
    box.messages = [{ type: 'assistant', message: { content: [{ type: 'text', text: said }] } }]
    const { events } = start()
    await vi.waitFor(() => expect(events.some((e) => e.kind === 'assistant-text')).toBe(true))
    const text = events.find((e) => e.kind === 'assistant-text') as Extract<AgentEvent, { kind: 'assistant-text' }>
    expect(text.text).toBe(said)
    expect(notices(events).some((n) => n.detail)).toBe(false)
  })
})

describe('节点侧:整条流抛了', () => {
  // `toFriendlyError` 那句是通用兜底(「我这边遇到了一个问题」),对排错一点用没有 ——
  // 唯一有信息量的东西在 stderr 里。
  it('★ 兜底那句人话后面挂上 stderr;而且**用量超限**那条 error 通知不许把尾巴顺走', async () => {
    box.stderrFirst = ETIMEOUT
    // 先来一条用量超限(agent-translate 对它发的也是 notice level:'error')——
    // 它不是引擎故障,不该贴日志,更不该把尾巴消耗掉让真正的失败什么都拿不到。
    box.messages = [{ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' } }]
    box.throwErr = 'socket hang up'
    const { events } = start()
    await vi.waitFor(() => expect(notices(events).length).toBeGreaterThanOrEqual(2))
    const [rate, fatal] = notices(events)
    expect(rate.text).toContain('用量上限')
    // 它自己带 detail(翻译层挂的 rate_limit 原始字段,对账用,见 agent-translate 的 rateLimitWindowName),
    // 所以不能判"有没有 detail 这一格",要判里面有没有 stderr 尾巴。
    expect(rate.detail ?? '', '用量超限不该挂引擎日志').not.toContain('ETIMEOUT')
    expect(rate.detail ?? '').toMatch(/^rate_limit /)
    expect(fatal.level).toBe('error')
    expect(fatal.detail, '真正的失败反而拿不到尾巴 —— 说明它被上一条顺走了').toContain('ETIMEOUT')
  })
})

describe('节点侧:收工时贴不贴日志', () => {
  it('报错收场 → 补一条带 stderr 的原始报错', async () => {
    box.stderrFirst = ETIMEOUT
    box.messages = [{ type: 'result', subtype: 'error_during_execution', usage: {} }]
    const { events } = start()
    await vi.waitFor(() => expect(events.some((e) => e.kind === 'busy' && !e.busy)).toBe(true))
    expect(notices(events).find((n) => n.detail)?.detail).toContain('ETIMEOUT')
  })

  it('★ 正常收工绝不贴 —— 一切正常时甩一段日志纯属吓人', async () => {
    box.stderrFirst = 'some harmless chatter on stderr\n'
    box.messages = [{ type: 'result', subtype: 'success', usage: {} }]
    const { events } = start()
    await vi.waitFor(() => expect(events.some((e) => e.kind === 'busy' && !e.busy)).toBe(true))
    expect(notices(events).some((n) => n.detail)).toBe(false)
  })
})
