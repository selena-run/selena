// 撞额度的结构化信号 `rate-limited`(agent-translate 的 rate_limit_event 分支)。
// 消费方是 main/limit-resume.ts(停车 → 到点续跑),见 limit-resume.test.ts。
//
// 样本照 2026-11-14 / 11-28 真实 jsonl 里的 rate_limit_info 写:
//   {status:'rejected', resetsAt:1794657600, rateLimitType:'five_hour', overageStatus:'rejected', …}

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'

vi.mock('./mcp', () => ({
  getMcpServerMeta: () => undefined,
  opsModeEnabled: () => false
}))

import { newSlashState, translateSdkMessage, type TranslateCtx } from './agent-translate'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'

function makeCtx(): TranslateCtx {
  return {
    runId: 'r1',
    toolLabels: new Map(),
    usage: { session: 0, costUsd: 0, costCum: 0, tokCum: 0, liveOutputDone: 0, liveOutput: 0, thinkingDone: 0, thinkingLive: 0 },
    suppressed: new Set(),
    tasks: [],
    pendingCreates: new Map(),
    stream: { thinkingOpen: false },
    slash: newSlashState()
  }
}

const rl = (ctx: TranslateCtx, info: Record<string, unknown>) =>
  translateSdkMessage({ type: 'rate_limit_event', rate_limit_info: info } as unknown as SDKMessage, ctx)
const limited = (evs: ReturnType<typeof translateSdkMessage>) => evs.filter((e) => e.kind === 'rate-limited')

const REAL_5H = { status: 'rejected', resetsAt: 1794657600, rateLimitType: 'five_hour', overageStatus: 'rejected', isUsingOverage: false }

describe('rate-limited 信号', () => {
  it('rejected ⇒ 带窗口和 resetsAt 原值,同时照旧有那条 error notice', () => {
    const out = rl(makeCtx(), REAL_5H)
    expect(limited(out)).toEqual([{ kind: 'rate-limited', runId: 'r1', window: 'five_hour', resetsAt: 1794657600 }])
    expect(out.find((e) => e.kind === 'notice')).toMatchObject({ level: 'error' })
  })

  it('★ 连着第二次 rejected:notice 闭嘴(边沿闸),但信号照发 —— 到点续跑又被拒时停车表要能再收到', () => {
    const ctx = makeCtx()
    rl(ctx, REAL_5H)
    const again = rl(ctx, { ...REAL_5H, resetsAt: 1794657600 + 60 })
    expect(again.some((e) => e.kind === 'notice')).toBe(false)
    expect(limited(again)).toEqual([{ kind: 'rate-limited', runId: 'r1', window: 'five_hour', resetsAt: 1794657660 }])
  })

  it('周额度也照发(停不停车是 limit-resume 的判断,翻译层不替它决定)', () => {
    expect(limited(rl(makeCtx(), { ...REAL_5H, rateLimitType: 'seven_day' }))).toEqual([
      { kind: 'rate-limited', runId: 'r1', window: 'seven_day', resetsAt: 1794657600 }
    ])
  })

  it('allowed / allowed_warning 不发;缺 resetsAt 或缺窗口也不发(没法算什么时候续)', () => {
    expect(limited(rl(makeCtx(), { status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1 }))).toEqual([])
    expect(limited(rl(makeCtx(), { status: 'allowed_warning', rateLimitType: 'five_hour', resetsAt: 1, utilization: 0.9 }))).toEqual([])
    expect(limited(rl(makeCtx(), { status: 'rejected', rateLimitType: 'five_hour' }))).toEqual([])
    expect(limited(rl(makeCtx(), { status: 'rejected', resetsAt: 1794657600 }))).toEqual([])
  })

  it('不吃那条宽口径正则:形似拒绝但不是 SDK 枚举的状态不发信号(它决定的是几小时后替人发话)', () => {
    expect(limited(rl(makeCtx(), { ...REAL_5H, status: 'limit_reached' }))).toEqual([])
  })
})

// 2026-12-11 03:42 Orbit「B任务夜间续做」:主线收尾 → 后台子代理撞墙(这条 rate_limit_event
// 是唯一的结构化信号)→ 子代理失败通知把她叫醒 → 叫醒那一轮 0.3 秒就死在 `<synthetic>` 的
// error:'rate_limit' 上,没有第二条 rate_limit_event。原文照 jsonl 抄。
describe('一轮被额度掐断(synthetic error=rate_limit)也发信号', () => {
  const AT_HIT = Date.parse('2026-12-10T19:42:48.282Z')
  const SUB_HIT = { status: 'rejected', resetsAt: 1796942400, rateLimitType: 'five_hour' }
  const CUT = {
    type: 'assistant',
    error: 'rate_limit',
    isApiErrorMessage: true,
    message: { model: '<synthetic>', content: [{ type: 'text', text: "You've hit your 5-hour limit · resets 6:40am (Asia/Shanghai)" }] }
  }
  const cut = (ctx: TranslateCtx, msg: Record<string, unknown> = CUT) => translateSdkMessage(msg as unknown as SDKMessage, ctx)
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(AT_HIT)
  })
  afterEach(() => vi.useRealTimers())

  it('★★ 真实时间线:先前那条 rejected 的窗口/resetsAt 被补发出来,并标 cutTurn', () => {
    const ctx = makeCtx()
    rl(ctx, SUB_HIT)
    const out = cut(ctx)
    expect(limited(out)).toEqual([{ kind: 'rate-limited', runId: 'r1', window: 'five_hour', resetsAt: 1796942400, cutTurn: true }])
    // 给人看的那句照旧
    expect(out.find((e) => e.kind === 'notice')).toMatchObject({ level: 'error' })
  })

  it('这个进程从没收到过 rejected ⇒ 不发(不去猜 "6:40am" 是哪天)', () => {
    expect(limited(cut(makeCtx()))).toEqual([])
  })

  it('记下的 resetsAt 已经过去了 ⇒ 不发(旧窗口的账,拿来停车等于立刻续跑立刻再撞)', () => {
    const ctx = makeCtx()
    rl(ctx, SUB_HIT)
    vi.setSystemTime(1796942400 * 1000 + 1)
    expect(limited(cut(ctx))).toEqual([])
  })

  it('中间来过 allowed ⇒ 旧的 rejected 作废', () => {
    const ctx = makeCtx()
    rl(ctx, SUB_HIT)
    rl(ctx, { status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1796960400 })
    expect(limited(cut(ctx))).toEqual([])
  })

  it('别的断流(error 不是 rate_limit)不发 —— 只有被额度掐的才值得到点续跑', () => {
    const ctx = makeCtx()
    rl(ctx, SUB_HIT)
    expect(limited(cut(ctx, { ...CUT, error: 'server_error' }))).toEqual([])
  })
})
