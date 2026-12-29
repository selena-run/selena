// ctx.panels 在插件宿主里的那一半:登记、实例、防重入、合批、收尾。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PanelInstance, PluginPanelDef } from '../../plugin-api'
import { createHostPanels, type HostPanels } from './host-panels'
import { CALL_PANEL_ACTION, CALL_PANEL_APPLIES, CALL_PANEL_CLOSE, CALL_PANEL_HIDE, CALL_PANEL_RENDER, CALL_PANEL_SHOW } from './protocol'

const PROJ = { id: 'pA', name: 'A', remote: false, remotes: [], subdir: '' }
const at = (id = 'pA') => ({ panel: 'rel', instance: `rel@${id}`, project: { ...PROJ, id } })
const CARD = { id: 'c', title: 't', blocks: [], buttons: [] }

let fired: Array<[string, any]>
let warned: string[]
let calls: string[]
let h: HostPanels
const reg = (over: Partial<PluginPanelDef> = {}): void =>
  h.api.register({
    id: 'rel',
    title: '发布',
    glyph: '🚀',
    render: () => CARD,
    onShow: (p) => void calls.push(`show ${p.id}`),
    onHide: (p) => void calls.push(`hide ${p.id}`),
    onClose: (p) => void calls.push(`close ${p.id}`),
    ...over
  })
const sent = (m: string): any[] => fired.filter((f) => f[0] === m).map((f) => f[1])

beforeEach(() => {
  vi.useFakeTimers()
  fired = []
  warned = []
  calls = []
  h = createHostPanels({ fire: (m, p) => void fired.push([m, p]), warn: (t) => void warned.push(t) })
})
afterEach(() => vi.useRealTimers())

describe('登记', () => {
  it('只把 id / 标题 / 图标发给主进程;同 id 再登记是换掉,第五个面板当场抛', () => {
    reg()
    reg({ title: '发布 2' })
    expect(sent('panels.register')).toEqual([
      { id: 'rel', title: '发布', glyph: '🚀', auto: false },
      { id: 'rel', title: '发布 2', glyph: '🚀', auto: false }
    ])
    for (const id of ['b', 'c', 'd']) reg({ id })
    expect(() => reg({ id: 'e' })).toThrow('最多 4 个')
  })
  it('id 里带 @ / 没有 render 当场抛', () => {
    expect(() => reg({ id: 'a@b' })).toThrow('id')
    expect(() => reg({ render: undefined as never })).toThrow('render')
  })
})

describe('适不适用', () => {
  const ask = (v: unknown): Promise<unknown> => {
    reg({ appliesTo: () => v as boolean })
    return h.call(CALL_PANEL_APPLIES, { panel: 'rel', project: PROJ })
  }
  it('true / false / unknown 各是各的;没写 = manual;忘了 return 的要报错,不能当不适用', async () => {
    expect(await ask(true)).toEqual({ fit: 'yes' })
    expect(await ask(false)).toEqual({ fit: 'no' })
    expect(await ask({ unknown: '清单没取到' })).toEqual({ fit: 'unknown', reason: '清单没取到' })
    await expect(ask(undefined)).rejects.toThrow('appliesTo')
    reg()
    expect(await h.call(CALL_PANEL_APPLIES, { panel: 'rel', project: PROJ })).toEqual({ fit: 'manual' })
  })
})

describe('实例', () => {
  it('显示 / 收起成对;重复的不重复叫;两个项目各一份', async () => {
    let seen: PanelInstance | null = null
    reg({ onShow: (p) => void (calls.push(`show ${p.id} ${p.visible}`), (seen = p)) })
    await h.call(CALL_PANEL_SHOW, at())
    await h.call(CALL_PANEL_SHOW, at())
    await h.call(CALL_PANEL_SHOW, at('pB'))
    await h.call(CALL_PANEL_HIDE, at('pB'))
    await h.call(CALL_PANEL_HIDE, at('pB'))
    expect(calls).toEqual(['show rel@pA true', 'show rel@pB true', 'hide rel@pB'])
    expect(seen!.visible).toBe(false)
  })
  it('宿主里没有这个实例时,取卡 / 发动作当场建;项目信息换成最新的', async () => {
    let p!: PanelInstance
    reg({ render: (x) => ((p = x), CARD) })
    expect(await h.call(CALL_PANEL_RENDER, at())).toEqual({ card: CARD })
    await h.call(CALL_PANEL_RENDER, { ...at(), project: { ...PROJ, subdir: 'pkg' } })
    expect(p.project.subdir).toBe('pkg')
    expect(p.visible).toBe(false)
  })
  it('上一次没画完再来:回 busy,不叠第二次;画完(哪怕抛错)以后又能画', async () => {
    let fail!: (e: Error) => void
    let n = 0
    reg({ render: () => (n++ ? CARD : new Promise((_r, j) => (fail = j))) })
    const first = h.call(CALL_PANEL_RENDER, at())
    expect(await h.call(CALL_PANEL_RENDER, at())).toEqual({ busy: true })
    expect(n).toBe(1)
    fail(new Error('x'))
    await expect(first).rejects.toThrow('x')
    expect(await h.call(CALL_PANEL_RENDER, at())).toEqual({ card: CARD })
  })
  it('动作:表单值和按钮自带的 input 分开交;没写 runAction 的回错误', async () => {
    const got: unknown[] = []
    reg({ runAction: (p, id, input) => (got.push([p.id, id, input]), { kind: 'close' }) })
    const input = { dialogId: 'c', values: { v: '1' }, input: { v: 2 } }
    expect(await h.call(CALL_PANEL_ACTION, { ...at(), action: 'go', input })).toEqual({ kind: 'close' })
    expect(got).toEqual([['rel@pA', 'go', input]])
    reg()
    expect(await h.call(CALL_PANEL_ACTION, { ...at(), action: 'go', input })).toMatchObject({ kind: 'error' })
  })
  it('on* 抛错(同步、异步)只记日志', async () => {
    reg({
      onShow: () => {
        throw new Error('同步')
      },
      onHide: async () => {
        throw new Error('异步')
      }
    })
    await h.call(CALL_PANEL_SHOW, at())
    await h.call(CALL_PANEL_HIDE, at())
    await vi.advanceTimersByTimeAsync(0)
    expect(warned.join()).toMatch(/同步.*异步/)
  })
})

describe('refresh 和日志', () => {
  it('100ms 合一批;日志在前、refresh 在后', async () => {
    reg({
      onShow: (p) => {
        p.refresh()
        p.log('build').append('a')
        p.log('build').append('b\n')
        p.refresh()
      }
    })
    await h.call(CALL_PANEL_SHOW, at())
    expect(sent('panels.log')).toEqual([])
    vi.advanceTimersByTime(100)
    expect(fired.slice(1)).toEqual([
      ['panels.log', { instance: 'rel@pA', stream: 'build', chunk: { text: 'ab\n' } }],
      ['panels.refresh', { instances: ['rel@pA'] }]
    ])
    vi.advanceTimersByTime(1000)
    expect(fired).toHaveLength(3)
  })
  it('超过限速的留到后面几批发完,一个字不少', async () => {
    let p!: PanelInstance
    reg({ onShow: (x) => void (p = x) })
    await h.call(CALL_PANEL_SHOW, at())
    const line = 'x'.repeat(1023) + '\n'
    p.log('b').append(line.repeat(1800))
    vi.advanceTimersByTime(100)
    p.log('b').append(line.repeat(1800))
    vi.advanceTimersByTime(3000)
    const all = sent('panels.log').map((x) => x.chunk)
    expect(all.length).toBeGreaterThan(2)
    expect(all.reduce((n, c) => n + c.text.length, 0)).toBe(1024 * 3600)
    expect(all.some((c) => c.lost)).toBe(false)
  })
  it('流名不合规、第五条流都当场抛', async () => {
    let p!: PanelInstance
    reg({ onShow: (x) => void (p = x) })
    await h.call(CALL_PANEL_SHOW, at())
    expect(() => p.log('a b')).toThrow('日志流')
    for (const s of ['a', 'b', 'c', 'd', 'a']) p.log(s)
    expect(() => p.log('e')).toThrow('4 条')
  })
})

describe('关掉', () => {
  it('还看得见的先 onHide 再 onClose;之后 refresh / log 都不发,攒着的也不发', async () => {
    let p!: PanelInstance
    reg({
      onShow: (x) => void (p = x),
      onClose: (x) => {
        calls.push('close')
        x.refresh()
        x.log('new').append('z')
      }
    })
    await h.call(CALL_PANEL_SHOW, at())
    p.log('b').append('没发出去的')
    await h.call(CALL_PANEL_CLOSE, at())
    p.refresh()
    p.log('b').append('x')
    vi.advanceTimersByTime(1000)
    expect(calls).toEqual(['hide rel@pA', 'close'])
    expect(sent('panels.log')).toEqual([])
    expect(sent('panels.refresh')).toEqual([])
  })
  it('整个收掉:所有实例都收到;有一个不肯完也只等到时限;之后的调用一律拒', async () => {
    reg({ onClose: (p) => (calls.push(`close ${p.id}`), p.id === 'rel@pA' ? new Promise<void>(() => {}) : undefined) })
    await h.call(CALL_PANEL_SHOW, at())
    await h.call(CALL_PANEL_RENDER, at('pB'))
    let done = false
    void h.close(2000).then(() => (done = true))
    await vi.advanceTimersByTimeAsync(1900)
    expect(calls).toEqual(['show rel@pA', 'hide rel@pA', 'close rel@pA', 'close rel@pB'])
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(200)
    expect(done).toBe(true)
    await expect(h.call(CALL_PANEL_SHOW, at())).rejects.toThrow()
  })
})
