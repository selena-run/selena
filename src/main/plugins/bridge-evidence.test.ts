// evidence 能力里第 4 期加的两样:对账前现拉(`evidence.provide`)、会中状态(`evidence.meeting`)。
// 存和合并在 evidence-sources.test.ts;这里钉桥这一层(清洗、来源名由核心填、插件停了撤干净)。
import { describe, expect, it } from 'vitest'
import { setup } from './__fixtures__/bridge-kit'
import { CALL_EVIDENCE_PROVIDE, EVIDENCE_PROVIDE_TIMEOUT_MS } from './protocol'
import { NOTE_TEXT_MAX } from './bridge'

const T = Date.parse('2026-12-20T10:00:00.000Z')

describe('evidence.provide', () => {
  it('★ 登记 ⇒ 核心问的时候交回插件(ISO 窗口);条目清洗,source 一律是插件名', async () => {
    const { run, deps, providers } = setup({ p: ['evidence'] })
    await run('p', 'evidence.provide', { on: true })
    deps.call.mockResolvedValueOnce({
      items: [
        { at: '2026-12-20T10:05:00Z', kind: 'msg', label: '王五', source: '冒充的来源' },
        { at: '不是时间', kind: 'msg', label: 'x' },
        { at: '2026-12-20T10:06:00Z', kind: 'msg' }
      ],
      notes: [
        { at: '2026-12-20T10:07:00Z', where: '项目群', text: '  正文  ' },
        { at: '2026-12-20T10:08:00Z', text: 'y'.repeat(NOTE_TEXT_MAX + 50) },
        { at: '2026-12-20T10:09:00Z', where: 'g', text: '   ' }
      ]
    })
    const r = await providers.get('p')!(T, T + 3600_000)
    expect(deps.call).toHaveBeenLastCalledWith(
      'p',
      CALL_EVIDENCE_PROVIDE,
      { from: '2026-12-20T10:00:00.000Z', to: '2026-12-20T11:00:00.000Z' },
      { timeoutMs: EVIDENCE_PROVIDE_TIMEOUT_MS }
    )
    expect(r.items).toEqual([{ at: '2026-12-20T10:05:00.000Z', kind: 'msg', label: '王五', source: '清单名-p' }])
    expect(r.notes).toEqual([
      { at: '2026-12-20T10:07:00.000Z', where: '项目群', text: '正文' },
      { at: '2026-12-20T10:08:00.000Z', where: '清单名-p', text: 'y'.repeat(NOTE_TEXT_MAX) }
    ])
  })

  it('★ 插件停了 / {on:false}:提供者撤掉', async () => {
    const { b, run, providers } = setup({ p: ['evidence'] })
    await run('p', 'evidence.provide', { on: true })
    await run('p', 'evidence.provide', { on: true })
    expect(providers.size).toBe(1)
    b.down('p')
    expect(providers.size).toBe(0)
    await run('p', 'evidence.provide', { on: true })
    await run('p', 'evidence.provide', { on: false })
    expect(providers.size).toBe(0)
  })
})

describe('evidence.meeting', () => {
  it('在会里 / 散会原样交给核心;主题截断;没给主题是空串', async () => {
    const { run, deps } = setup({ p: ['evidence'] })
    await run('p', 'evidence.meeting', { state: { topic: '周会' } })
    await run('p', 'evidence.meeting', { state: {} })
    await run('p', 'evidence.meeting', { state: { topic: 'z'.repeat(500) } })
    await run('p', 'evidence.meeting', { state: null })
    expect(deps.meeting.mock.calls).toEqual([
      ['p', { topic: '周会' }],
      ['p', { topic: '' }],
      ['p', { topic: 'z'.repeat(120) }],
      ['p', null]
    ])
  })

  it('★ 在会里时插件停了 ⇒ 替它推一次散会;没推过的不推', async () => {
    const { b, run, deps } = setup({ p: ['evidence'], q: ['evidence'] })
    await run('p', 'evidence.meeting', { state: { topic: '周会' } })
    b.down('p')
    b.down('q')
    expect(deps.meeting.mock.calls).toEqual([
      ['p', { topic: '周会' }],
      ['p', null]
    ])
  })
})
