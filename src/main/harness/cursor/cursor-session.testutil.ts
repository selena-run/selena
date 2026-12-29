// 测试台:真的会话 + 真的引擎连接 + 真的宿主,只有 `@cursor/sdk` 是假的。中间走的是一行行 JSON,和两个进程时一样。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEvent } from '../../../shared/agent'
import type { ApprovalBroker } from '../../approval-broker'
import type { AgentSession, SessionConfig, SessionHandlers } from '../driver'
import type { EngineChild } from '../engine-connection'
import { FakeChild } from '../fake-engine-child.testutil'
import { createCursorEngine, type CursorEngine } from './cursor-engine'
import { createCursorSession, type CursorSessionDeps } from './cursor-session'
import { createCursorStore, type CursorStore } from './cursor-store'
import { createCursorHost } from './host/cursor-host'
import { createFakeSdk, type FakeSdk, type FakeSdkOptions } from './host/fake-sdk.testutil'

export type BrokerCall = Parameters<ApprovalBroker['decide']>[0]

/** 假子进程背后接一个真宿主。 */
export function hostChild(sdk: FakeSdk, tmpRoot: string, loadError?: string): FakeChild {
  const child = new FakeChild()
  const host = createCursorHost({ loadSdk: () => { if (loadError) throw new Error(loadError); return sdk }, tmpRoot, send: (m) => child.send(m) })
  child.on('line', (m) => host.handle(m as Record<string, unknown>))
  return child
}

export interface Rig {
  dir: string
  sdk: FakeSdk
  engine: CursorEngine
  store: CursorStore
  events: AgentEvent[]
  asked: BrokerCall[]
  children: FakeChild[]
  /** 没还的票(引擎连接的 acquire)。 */
  tickets(): number
  /** 开一段会话(同一个引擎、同一个 store,可以开好几段)。 */
  open(config?: Partial<SessionConfig>, deps?: Partial<CursorSessionDeps>): AgentSession
  /** 等到出现满足条件的事件(已经有了就立即给)。`from` = 从第几条看起。 */
  until(pred: (e: AgentEvent) => boolean, from?: number): Promise<AgentEvent>
  /** 等这一轮跑完。 */
  idle(from?: number): Promise<AgentEvent>
  of<K extends AgentEvent['kind']>(kind: K): Array<Extract<AgentEvent, { kind: K }>>
  close(): Promise<void>
}

export function rig(o: FakeSdkOptions & { /** 宿主握手时加载 SDK 失败。 */ loadError?: string; decide?: (c: BrokerCall) => Promise<{ behavior: 'allow' } | { behavior: 'deny'; message: string }> | { behavior: 'allow' } | { behavior: 'deny'; message: string } } = {}): Rig {
  const dir = mkdtempSync(join(tmpdir(), 'cursor-session-'))
  const sdk = createFakeSdk(o)
  const children: FakeChild[] = []
  const engine = createCursorEngine({
    spawn: () => {
      const c = hostChild(sdk, dir, o.loadError)
      children.push(c)
      return c as unknown as EngineChild
    }
  })
  let tickets = 0
  const acquire = engine.acquire.bind(engine)
  engine.acquire = () => {
    const release = acquire()
    tickets++
    let back = false
    return () => {
      if (!back) tickets--
      back = true
      release()
    }
  }
  const store = createCursorStore({ root: join(dir, 'store') })
  const events: AgentEvent[] = []
  const asked: BrokerCall[] = []
  const waiters: Array<{ pred: (e: AgentEvent) => boolean; res: (e: AgentEvent) => void }> = []
  const handlers = {
    onEvent: (e: AgentEvent) => {
      events.push(e)
      for (const w of [...waiters]) if (w.pred(e)) {
        waiters.splice(waiters.indexOf(w), 1)
        w.res(e)
      }
    }
  } as unknown as SessionHandlers
  const broker = {
    decide: async (c: BrokerCall) => {
      asked.push(c)
      return (await o.decide?.(c)) ?? { behavior: 'allow' }
    }
  } as unknown as ApprovalBroker
  const sessions: AgentSession[] = []
  const records: Array<ReturnType<CursorStore['record']>> = []
  const record: CursorStore['record'] = (id, cwd) => {
    const rec = store.record(id, cwd)
    records.push(rec)
    return rec
  }
  const until: Rig['until'] = (pred, from = 0) => {
    const hit = events.slice(from).find(pred)
    if (hit) return Promise.resolve(hit)
    return new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`等不到;已有:${events.slice(from).map((e) => JSON.stringify(e).slice(0, 160)).join('\n')}`)), 3_000)
      waiters.push({ pred, res: (e) => (clearTimeout(timer), res(e)) })
    })
  }
  return {
    dir,
    sdk,
    engine,
    store,
    events,
    asked,
    children,
    tickets: () => tickets,
    open(config = {}, deps = {}) {
      const s = createCursorSession({ runId: 'r1', cwd: '/w', ...config } as SessionConfig, handlers, { engine, broker, record, ...deps })
      sessions.push(s)
      return s
    },
    until,
    idle: (from) => until((e) => e.kind === 'busy' && !e.busy, from),
    of: (kind) => events.filter((e): e is never => e.kind === kind),
    async close() {
      for (const s of sessions) s.end()
      await engine.dispose()
      // end() 不等日志写完;不等它就删目录,删到一半又会冒出新文件(ENOTEMPTY)。
      await Promise.all(records.map((rec) => rec.log.flush()))
      rmSync(dir, { recursive: true, force: true })
    }
  }
}
