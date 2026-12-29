// @vitest-environment jsdom
//
// 模型下拉的单子按什么存、没问到怎么办。守两件事:
//   ① 键要分得开:本机和 VM 上是两份安装、两份登录,单子不一样,串了就会选到那边没有的模型;
//   ② 第一趟撞上「节点还没连上」不能就此停在手写的那几行 —— 隔一会儿再问,但有个头。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ModelChoice } from '../../shared/agent'
import { RETRY_MS, modelsKeyOf, useModelRows } from './useModelRows'

const LIST: ModelChoice[] = [{ id: '', name: '默认', desc: '' }, { id: 'gpt-6-sol', name: 'GPT-6 Sol', desc: '' }]
let reply: () => Promise<ModelChoice[] | null>
const models = vi.fn((..._a: unknown[]) => reply())
;(window as unknown as { api: unknown }).api = { platform: 'darwin', agent: { models } }
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type Args = Parameters<typeof useModelRows>[0]
const BASE: Args = { ready: true, tabId: 't1', key: 'k', accountId: undefined, runtime: 'codex', projectId: 'p1' }

let root: Root
let got: Record<string, ModelChoice[]>
/** 整份入参装在一格里传:`key` 直接当 prop 会被 React 收走。 */
function Host({ o }: { o: Args }): null {
  got = useModelRows(o)
  return null
}
const show = (p: Partial<Args> = {}): Promise<void> =>
  act(async () => {
    root.render(<Host o={{ ...BASE, ...p }} />)
    await Promise.resolve()
  })
const wait = (ms: number): Promise<void> => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

beforeEach(() => {
  vi.useFakeTimers()
  models.mockClear()
  reply = async () => LIST
  root = createRoot(document.createElement('div'))
})
afterEach(() => {
  act(() => root.unmount())
  vi.useRealTimers()
})

describe('modelsKeyOf', () => {
  it('★ 本机、这台 VM、那台 VM 各是各的', () => {
    const keys = [undefined, 'vm-a', 'vm-b'].map((remoteHarnessId) => modelsKeyOf({ runtime: 'codex', remoteHarnessId }))
    expect(new Set(keys).size).toBe(3)
  })

  it('有会话就只认会话;Claude 还没读到账号时先没有键,别的引擎用自己的登录时有', () => {
    expect(modelsKeyOf({ sessionPin: 's:a', runtime: 'codex', remoteHarnessId: 'vm-a' })).toBe('s:a')
    expect(modelsKeyOf({ runtime: 'claude-code' })).toBeUndefined()
    expect(modelsKeyOf({ runtime: 'codex' })).toBeDefined()
  })

  it('★ 下一句换引擎开新的:不用会话那一格(存的是旧引擎的单子),也不写进新标签共用的那一格', () => {
    const o = { sessionPin: 's:a', runtime: 'codex' as const }
    const key = modelsKeyOf({ ...o, handover: true })
    expect(key).toBeDefined()
    expect([modelsKeyOf(o), modelsKeyOf({ runtime: 'codex' })]).not.toContain(key)
  })
})

describe('useModelRows', () => {
  it('★ 问的时候带上项目 —— 主进程靠它知道该问哪台机器', async () => {
    await show()
    expect(models.mock.calls).toEqual([['t1', undefined, 'codex', 'p1']])
    expect(got.k?.map((m) => m.id)).toEqual(['', 'gpt-6-sol'])
  })

  it('账号还没读到、没有键:不问', async () => {
    await show({ ready: false })
    await show({ key: undefined })
    expect(models).not.toHaveBeenCalled()
  })

  it('★ 第一趟没问到(节点还没连上):过一会儿再问,问到就停', async () => {
    reply = async () => null
    await show()
    expect(got.k).toBeUndefined()
    reply = async () => LIST
    await wait(RETRY_MS[0]!)
    expect(got.k).toHaveLength(LIST.length)
    await wait(600_000)
    expect(models).toHaveBeenCalledTimes(2)
  })

  it('一直问不到(抛错也算):问够次数就停;nudge 变了才从头再问', async () => {
    reply = async () => Promise.reject(new Error('隧道断了'))
    await show({ nudge: false })
    await wait(600_000)
    expect(models).toHaveBeenCalledTimes(1 + RETRY_MS.length)
    reply = async () => LIST
    await show({ nudge: true })
    expect(got.k).toHaveLength(LIST.length)
    // 已经有单子了,再变也不问。
    const asked = models.mock.calls.length
    await show({ nudge: false })
    expect(models).toHaveBeenCalledTimes(asked)
  })

  it('切走之后不再替那个键接着问;切走之前发出去的那趟回来了照收', async () => {
    let give: (l: ModelChoice[] | null) => void = () => {}
    reply = () => new Promise((r) => (give = r))
    await show()
    reply = async () => LIST
    await show({ key: 'k2' })
    await act(async () => give(LIST))
    expect(Object.keys(got).sort()).toEqual(['k', 'k2'])
    await wait(600_000)
    expect(models).toHaveBeenCalledTimes(2)
  })
})
