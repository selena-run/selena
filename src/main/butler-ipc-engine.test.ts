import { describe, it, expect, beforeEach, vi } from 'vitest'

// 秘书跟着默认引擎走(12-23,butler-ipc 的 theSession / sendToButler)。会话层、引擎选择都桩掉,
// 只看 butler-ipc 自己的那几条决定:建哪台、什么时候换、重建接哪台、网关防呆闸问不问。

vi.mock('electron', () => ({
  ipcMain: { handle: () => undefined, on: () => undefined, removeHandler: () => undefined },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
  app: { getPath: () => '/tmp/selena-butler-ipc-engine-test' }
}))
const events: Array<Record<string, unknown>> = []
vi.mock('./fanout', () => ({ broadcast: (_ch: string, p: Record<string, unknown>) => events.push(p) }))
vi.mock('./butler', () => ({ getSnapshot: () => ({}) }))
vi.mock('./notify-event', () => ({ notifyEvent: () => undefined }))
vi.mock('./butler-jobs', () => ({ listJobViews: () => [] }))
vi.mock('./butler-briefing', () => ({ getBriefing: async () => ({}) }))
vi.mock('./butler-attention', () => ({ registerAttentionRunner: () => () => undefined }))
vi.mock('./open-with', () => ({ openExternalUrl: () => undefined }))
vi.mock('./images', () => ({ pickImageFile: async () => null }))
let gatewayWarn: string | null = null
let codexWarn: string | null = null
vi.mock('./model-config', () => ({
  modelUnconfiguredWarning: (_slot: string, o: { runtime?: string }) => (o.runtime === 'codex' ? codexWarn : gatewayWarn)
}))
let lastId: string | null = null
vi.mock('./butler-log', () => ({ lastButlerSessionId: () => lastId }))

interface FakeSession {
  engine: string
  resume?: string
  sent: string[]
  alive: boolean
  ended: boolean
  sessionId?: string
}
const sessions: FakeSession[] = []
vi.mock('./butler-session', () => ({
  createButlerSession: (_emit: unknown, opts?: { resume?: string; build?: { engine: string } }) => {
    const s: FakeSession = { engine: opts?.build?.engine ?? 'claude', ...(opts?.resume ? { resume: opts.resume } : {}), sent: [], alive: true, ended: false }
    sessions.push(s)
    return {
      send: (p: string) => s.sent.push(p),
      end: () => {
        s.ended = true
        s.alive = false
      },
      interrupt: async () => undefined,
      reloadSkills: async () => undefined,
      isAlive: () => s.alive,
      resumeId: () => s.sessionId ?? s.resume
    }
  }
}))

/** 「现在的默认引擎」和「Codex 认得哪些 id」—— 用例直接改这两格。 */
let defaultKey: 'claude' | 'codex:A' | 'codex:B' = 'claude'
const codexIds = new Set<string>()
vi.mock('./butler-codex', () => {
  const eng = (key: string): Record<string, unknown> =>
    key === 'claude' ? { runtime: 'claude-code', key } : { runtime: 'codex', key, harness: { id: key.slice(6), name: `引擎${key.slice(6)}` } }
  return {
    butlerEngineNow: (resume?: string) => (resume ? eng(codexIds.has(resume) ? 'codex:A' : 'claude') : eng(defaultKey)),
    butlerSessionBuilder: (e: { runtime: string; key: string }) => (e.runtime === 'codex' ? { engine: e.key } : undefined)
  }
})

import { resumeLastButlerSession, sendToButler, startNewButlerSession } from './butler-ipc'

const kinds = (): string[] => events.map((e) => (e['kind'] === 'boundary' ? `boundary:${String(e['mode'])}` : String(e['kind'])))

beforeEach(() => {
  startNewButlerSession()
  sessions.length = 0
  events.length = 0
  defaultKey = 'claude'
  codexIds.clear()
  gatewayWarn = null
  codexWarn = null
  lastId = null
})

describe('秘书跟着默认引擎走', () => {
  it('默认是本机 Codex ⇒ 新开的那段建在 Codex 上;默认是 Claude ⇒ 不传 build(Claude 那条原样)', () => {
    defaultKey = 'codex:A'
    sendToButler('你好')
    expect(sessions.map((s) => s.engine)).toEqual(['codex:A'])
    startNewButlerSession()
    defaultKey = 'claude'
    sendToButler('你好')
    expect(sessions.map((s) => s.engine)).toEqual(['codex:A', 'claude'])
  })

  it('默认引擎中途换了 ⇒ 下一句拆旧的、说一声、在新引擎上开一段新的(分隔线 new)', () => {
    sendToButler('一')
    events.length = 0
    defaultKey = 'codex:A'
    sendToButler('二')
    expect(sessions).toHaveLength(2)
    expect(sessions[0]).toMatchObject({ engine: 'claude', ended: true, sent: ['一'] })
    expect(sessions[1]).toMatchObject({ engine: 'codex:A', sent: ['二'] })
    expect(kinds()).toEqual(['notice', 'boundary:new'])
    expect(String(events[0]['text'])).toContain('Codex(引擎A)')
  })

  it('引擎没变、只换了账号 ⇒ 下一句换到新账号上接着原来那段说,不画线、不说「不记得了」', () => {
    defaultKey = 'codex:A'
    sendToButler('一')
    sessions[0].sessionId = 'T9'
    events.length = 0
    defaultKey = 'codex:B'
    sendToButler('二')
    expect(sessions[0].ended).toBe(true)
    expect(sessions[1]).toMatchObject({ engine: 'codex:B', resume: 'T9', sent: ['二'] })
    expect(kinds()).toEqual([])
    sendToButler('三')
    expect(sessions).toHaveLength(2)
  })

  it('默认没换 ⇒ 同一段一直用下去(不反复重建)', () => {
    defaultKey = 'codex:A'
    sendToButler('一')
    sendToButler('二')
    expect(sessions).toHaveLength(1)
    expect(sessions[0].sent).toEqual(['一', '二'])
  })

  it('「继续」接回 Claude 的老会话:Codex 默认下照样建在 Claude 上,之后也不被「默认换了」拆掉', async () => {
    defaultKey = 'codex:A'
    lastId = 'claude-session'
    await resumeLastButlerSession()
    sendToButler('一')
    sendToButler('二')
    expect(sessions).toHaveLength(1)
    expect(sessions[0]).toMatchObject({ engine: 'claude', resume: 'claude-session', sent: ['一', '二'] })
  })

  it('「继续」接 Codex 的线程 ⇒ Codex,哪怕默认是 Claude', async () => {
    codexIds.add('T1')
    lastId = 'T1'
    await resumeLastButlerSession()
    sendToButler('一')
    expect(sessions[0]).toMatchObject({ engine: 'codex:A', resume: 'T1' })
  })

  it('会话死了带 resume 重建:接在原来那台上、不画线;期间默认换了的话,再下一句才换过去', () => {
    defaultKey = 'codex:A'
    sendToButler('一')
    sessions[0].sessionId = 'T9'
    sessions[0].alive = false
    defaultKey = 'claude'
    events.length = 0
    sendToButler('二')
    expect(sessions[1]).toMatchObject({ engine: 'codex:A', resume: 'T9', sent: ['二'] })
    expect(kinds()).toEqual([])
    sendToButler('三')
    expect(sessions[2]).toMatchObject({ engine: 'claude', sent: ['三'] })
    expect(kinds()).toEqual(['notice', 'boundary:new'])
  })

  it('没配好的闸按这句要落到的引擎问:Claude 没配好不拦 Codex,反过来也一样', () => {
    gatewayWarn = '助理槽位没配模型'
    defaultKey = 'codex:A'
    sendToButler('一')
    expect(sessions).toHaveLength(1)
    startNewButlerSession()
    defaultKey = 'claude'
    sendToButler('二')
    expect(sessions).toHaveLength(1)
    gatewayWarn = null
    codexWarn = 'Codex 网关没填令牌'
    sendToButler('三')
    expect(sessions).toHaveLength(2)
    startNewButlerSession()
    defaultKey = 'codex:A'
    sendToButler('四')
    expect(sessions).toHaveLength(2)
  })
})
