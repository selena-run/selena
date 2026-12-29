// 和 `@cursor/sdk` 同接口的假 SDK(测试用)。剧本由测试在 `script` 里写:收到一句话,自己发 delta、要审批、给结果。
import type { CursorApprovalDecision, CursorApprovalRequest, CursorModelItem, CursorUpdate } from '../cursor-protocol'
import type { CursorSdk, SdkAgent, SdkRun, SdkRunResult, SdkSendOptions } from './cursor-host'

export interface FakeTurn {
  agentId: string
  message: string
  images: number
  opts: SdkSendOptions
  /** 建会话时的选项(resume 的也在这儿)。 */
  agentOpts: Record<string, unknown>
  delta(update: CursorUpdate): void
  status(status: string): void
  emit(m: Record<string, unknown>): void
  approve(req: CursorApprovalRequest): Promise<CursorApprovalDecision>
  /** run.cancel() 之后 resolve。 */
  cancelled: Promise<void>
  isCancelled(): boolean
  /** 收到的插话。 */
  steers: string[]
}

export type FakeScript = (t: FakeTurn) => Promise<Partial<SdkRunResult> | void> | Partial<SdkRunResult> | void

export interface FakeSdkOptions {
  script?: FakeScript
  models?: CursorModelItem[]
  steer?: (text: string) => 'complete_delivered' | 'revert_to_followup' | { outcome: 'queued'; run?: SdkRun }
  onOpen?: (how: 'create' | 'resume', opts: Record<string, unknown>) => void
  /** send() 本身抛。 */
  sendError?: (message: string, opts: Record<string, unknown>) => Error | null
  summarize?: FakeScript
}

export interface FakeSdk extends CursorSdk {
  opened: Array<{ how: 'create' | 'resume'; opts: Record<string, unknown> }>
  closed: string[]
  sent: string[]
}

let seq = 0

export function fakeRun(play: (r: { emit: (m: Record<string, unknown>) => void; cancelled: Promise<void>; isCancelled: () => boolean }) => Promise<Partial<SdkRunResult> | void>, steer?: SdkRun['steer']): SdkRun {
  const queue: Record<string, unknown>[] = []
  let wake = (): void => {}
  let over = false
  let stopped = false
  let stop = (): void => {}
  const cancelled = new Promise<void>((r) => (stop = r))
  const emit = (m: Record<string, unknown>): void => {
    queue.push(m)
    wake()
  }
  const done = Promise.resolve()
    .then(() => play({ emit, cancelled, isCancelled: () => stopped }))
    .then(
      (r): SdkRunResult => ({ status: stopped ? 'cancelled' : 'finished', ...(r ?? {}) }),
      (e): SdkRunResult => ({ status: stopped ? 'cancelled' : 'error', error: { message: e instanceof Error ? e.message : String(e) } })
    )
    .finally(() => {
      over = true
      wake()
    })
  return {
    id: `run-${++seq}`,
    async *stream() {
      for (;;) {
        const m = queue.shift()
        if (m) yield m
        else if (over) return
        else await new Promise<void>((r) => (wake = r))
      }
    },
    wait: () => done,
    cancel: async () => {
      stopped = true
      stop()
    },
    ...(steer ? { steer } : {})
  }
}

export function createFakeSdk(o: FakeSdkOptions = {}): FakeSdk {
  const opened: FakeSdk['opened'] = []
  const closed: string[] = []
  const sent: string[] = []

  function agentOf(agentId: string, agentOpts: Record<string, unknown>): SdkAgent {
    const start = (message: string, images: number, opts: SdkSendOptions, script: FakeScript | undefined): SdkRun => {
      const steers: string[] = []
      return fakeRun(
        async ({ emit, cancelled, isCancelled }) => {
          const ac = new AbortController()
          void cancelled.then(() => ac.abort())
          return script?.({
            agentId,
            message,
            images,
            opts,
            agentOpts,
            delta: (update) => void opts.onDelta?.({ update }),
            status: (status) => emit({ type: 'status', status }),
            emit,
            // 真 SDK 不给回调就直接放行 —— 假的也这样,漏接了测试才会红。
            approve: async (req) => (opts.local?.onToolApproval ? opts.local.onToolApproval(req, { signal: ac.signal }) : { kind: 'approved' }),
            cancelled,
            isCancelled,
            steers
          })
        },
        async (text) => {
          steers.push(text)
          return o.steer ? o.steer(text) : 'complete_delivered'
        }
      )
    }
    return {
      agentId,
      async send(message, opts = {}) {
        const m = typeof message === 'string' ? { text: message, images: [] } : (message as { text: string; images?: unknown[] })
        const err = o.sendError?.(m.text, agentOpts)
        if (err) throw err
        sent.push(m.text)
        return start(m.text, m.images?.length ?? 0, opts, o.script)
      },
      ...(o.summarize ? { summarize: async () => start('', 0, {}, o.summarize) } : {}),
      close: () => void closed.push(agentId)
    }
  }

  return {
    version: 'fake',
    opened,
    closed,
    sent,
    Agent: {
      async create(opts) {
        o.onOpen?.('create', opts)
        opened.push({ how: 'create', opts })
        return agentOf(String(opts['agentId'] ?? `agent-${++seq}`), opts)
      },
      async resume(agentId, opts) {
        o.onOpen?.('resume', opts)
        opened.push({ how: 'resume', opts })
        return agentOf(agentId, opts)
      }
    },
    Cursor: { models: { list: async () => o.models ?? [] } },
    JsonlLocalAgentStore: class {
      constructor(readonly root: string) {}
    }
  }
}
