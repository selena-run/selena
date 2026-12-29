// 插件面板在主进程的那一半:适不适用、实例的可见 / 关闭、取卡、去抖、日志、插件重启。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginCapability } from '../../shared/plugins'
import type { ProjectRemotes } from '../git-ipc/project-remotes'
import { createPanels, type PluginPanelsMain } from './panels'
import { CALL_PANEL_ACTION, CALL_PANEL_APPLIES, CALL_PANEL_CLOSE, CALL_PANEL_HIDE, CALL_PANEL_RENDER, CALL_PANEL_SHOW } from './protocol'

const OK: ProjectRemotes = { ok: true, remotes: [{ name: 'o', url: 'h:a/b' }], subdir: '' }
const CARD = { id: 'c', title: 't', blocks: [], buttons: [] }
const at = (projectId = 'A', panel = 'rel') => ({ plugin: 'p', panel, projectId })

let caps: PluginCapability[]
let open: string[]
let answer: Record<string, (p: any) => unknown>
let calls: Array<[string, any]>
let warned: string[]
let remotes: ReturnType<typeof vi.fn<(id: string) => Promise<ProjectRemotes>>>
const fn = () => vi.fn<(...a: any[]) => void>()
let host: Record<'changed' | 'dirty' | 'log', ReturnType<typeof fn>>
let gone: boolean
let x: PluginPanelsMain

const tick = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)
const did = (m: string): any[] => calls.filter((c) => c[0] === m).map((c) => c[1])
const run = (method: string, params: unknown): Promise<unknown> => x.api[method]!.run('p', params) as Promise<unknown>
const reg = (over: object = {}): Promise<unknown> => run('panels.register', { id: 'rel', title: '发布', glyph: '🚀', auto: true, ...over })
const fit = (projectId = 'A', panel = 'rel'): unknown => {
  const v = x.views().find((q) => q.projectId === projectId && q.panel === panel)
  return v && [v.fit, v.reason, v.live]
}
const defer = <T>(): { p: Promise<T>; ok: (v: T) => void } => {
  let ok!: (v: T) => void
  return { p: new Promise<T>((r) => (ok = r)), ok }
}

beforeEach(() => {
  vi.useFakeTimers()
  caps = ['ui.panel', 'project.read']
  open = ['A', 'B']
  calls = []
  warned = []
  gone = false
  answer = { [CALL_PANEL_APPLIES]: () => ({ fit: 'yes' }), [CALL_PANEL_RENDER]: () => ({ card: CARD }) }
  remotes = vi.fn(async () => OK)
  host = { changed: fn(), dirty: fn(), log: fn() }
  x = createPanels({
    call: async (_p, m, params) => {
      calls.push([m, params])
      return answer[m]?.(params) ?? null
    },
    capsOf: () => caps,
    nameOf: () => (gone ? null : '插件 P'),
    warn: (_p, t) => void warned.push(t),
    fixDialog: (plugin, raw, _w, panel) => ({ ...(raw as object), integrationId: plugin, panel }) as never,
    fixResult: (plugin, raw, panel) => (((raw as any).kind === 'dialog' ? { kind: 'dialog', dialog: { ...(raw as any).dialog, integrationId: plugin, panel } } : raw) as never),
    host: { ...host, remotes, openProjects: () => open, project: (id) => (id === 'daily' ? null : { id, name: `项目${id}`, remote: false }) }
  })
})
afterEach(() => vi.useRealTimers())
const start = async (): Promise<void> => {
  await reg()
  x.up('p')
  await tick()
}
const show = async (sender = 1, projectId = 'A'): Promise<void> => {
  x.setVisible(at(projectId), sender, true)
  await tick()
}

describe('适不适用', () => {
  it.each(['先登记', '先激活'])('%s:两件事都到齐才问插件,每个打开的项目问一次', async (order) => {
    if (order === '先登记') await reg()
    else x.up('p')
    await tick()
    expect(calls).toEqual([])
    if (order === '先登记') x.up('p')
    else await reg()
    await tick()
    expect(did(CALL_PANEL_APPLIES).map((c) => c.project.id)).toEqual(['A', 'B'])
    expect(x.views()[0]).toEqual({ plugin: 'p', panel: 'rel', projectId: 'A', title: '发布', glyph: '🚀', name: '插件 P', fit: 'yes', live: true })
  })

  it('没写 appliesTo = 只能手动开,不问插件', async () => {
    await reg({ auto: false })
    x.up('p')
    await tick()
    expect(fit()).toEqual(['manual', undefined, true])
    expect(calls).toEqual([])
  })

  it('没取到 git remote:还不知道,不拿空名单去问插件', async () => {
    remotes.mockResolvedValue({ ok: false, error: '没连上' })
    await start()
    expect(fit()).toEqual(['unknown', '没连上', true])
    expect(did(CALL_PANEL_APPLIES)).toEqual([])
  })

  it('没声明 project.read:只给 id 和名字,也不去取 remote', async () => {
    caps = ['ui.panel']
    await start()
    expect(did(CALL_PANEL_APPLIES)[0]).toEqual({ panel: 'rel', project: { id: 'A', name: '项目A' } })
    expect(remotes).not.toHaveBeenCalled()
  })

  it('抛错 / 回了认不出的 = 还不知道,原因带上', async () => {
    answer[CALL_PANEL_APPLIES] = (p) => {
      if (p.project.id === 'A') throw new Error('炸了')
      return { fit: '??' }
    }
    await start()
    expect(fit('A')).toEqual(['unknown', '炸了', true])
    expect(fit('B')).toEqual(['unknown', '插件回了认不出的结果', true])
    expect(warned[0]).toContain('炸了')
  })

  it('判断途中又要重判:不叠着跑,完了再判一次;期间旧结论留着', async () => {
    open = ['A']
    await start()
    const d = defer<unknown>()
    answer[CALL_PANEL_APPLIES] = () => d.p
    x.projectSelected('A')
    x.projectSelected('A')
    x.projectSelected('A')
    await tick()
    expect(did(CALL_PANEL_APPLIES)).toHaveLength(2)
    expect(fit()).toEqual(['yes', undefined, true])
    answer[CALL_PANEL_APPLIES] = () => ({ fit: 'no' })
    d.ok({ fit: 'yes' })
    await tick()
    expect(did(CALL_PANEL_APPLIES)).toHaveLength(3)
    expect(fit()).toEqual(['no', undefined, true])
  })

  it('切到项目、remote 变了:重新取 remote;插件自己 recheck:攒 300ms,不重取', async () => {
    await start()
    expect(remotes).toHaveBeenCalledTimes(2)
    x.projectSelected('A')
    await tick()
    expect(remotes).toHaveBeenCalledTimes(3)
    x.remotesChanged()
    await tick()
    expect(remotes).toHaveBeenCalledTimes(5)
    calls = []
    await run('panels.recheck', { id: 'rel' })
    await run('panels.recheck', {})
    await tick(299)
    expect(calls).toEqual([])
    await tick(1)
    expect(did(CALL_PANEL_APPLIES)).toHaveLength(2)
    expect(remotes).toHaveBeenCalledTimes(5)
  })

  it('上次没取到 remote 的,recheck 会再取一次', async () => {
    open = ['A']
    remotes.mockResolvedValueOnce({ ok: false, error: '没连上' })
    await start()
    await run('panels.recheck', {})
    await tick(300)
    expect(fit()).toEqual(['yes', undefined, true])
  })

  it('新开的项目判一遍,原来的不重判;关掉的不再列出', async () => {
    await start()
    calls = []
    open = ['A', 'C']
    x.projectsChanged()
    await tick()
    expect(did(CALL_PANEL_APPLIES).map((c) => c.project.id)).toEqual(['C'])
    expect(x.views().map((v) => v.projectId)).toEqual(['A', 'C'])
  })

  it('插件停了:结论留着、标成没在跑;判断中途停的不算「还不知道」;回来重新判', async () => {
    open = ['A']
    await start()
    answer[CALL_PANEL_APPLIES] = () => {
      x.down('p')
      throw new Error('进程没了')
    }
    x.projectSelected('A')
    await tick()
    expect(fit()).toEqual(['yes', undefined, false])
    answer[CALL_PANEL_APPLIES] = () => ({ fit: 'no' })
    await start()
    expect(fit()).toEqual(['no', undefined, true])
  })

  it('卸载了的不列', async () => {
    await start()
    gone = true
    expect(x.views()).toEqual([])
  })

  it('登记:缺字段 / 坏 id / 第五个都拒;图标认内置的名字,别的只留一个字', async () => {
    await expect(reg({ id: 'a@b' })).rejects.toThrow()
    await expect(reg({ title: ' ' })).rejects.toThrow()
    await reg({ glyph: '👨‍👩‍👧发布' })
    expect(x.views()[0].glyph).toBe('👨‍👩‍👧')
    await reg({ glyph: ' rocket ' })
    expect(x.views()[0].glyph).toBe('rocket')
    await reg({ glyph: 'rockets' })
    expect(x.views()[0].glyph).toBe('r')
    for (const id of ['b', 'c', 'd']) await reg({ id })
    await expect(reg({ id: 'e' })).rejects.toThrow('最多 4 个')
    await reg({ title: '换个名' })
    expect(x.views()[0].title).toBe('换个名')
  })
})

describe('看得见 / 关掉', () => {
  it('两个窗口看着同一个:只告诉插件一次,都不看了才收起', async () => {
    await start()
    await show(1)
    await show(2)
    x.setVisible(at(), 1, false)
    await tick()
    expect(did(CALL_PANEL_SHOW)).toEqual([{ panel: 'rel', instance: 'rel@A', project: { id: 'A', name: '项目A', remote: false, remotes: OK.ok ? OK.remotes : [], subdir: '' } }])
    expect(did(CALL_PANEL_HIDE)).toEqual([])
    x.setVisible(at(), 2, false)
    await tick()
    expect(did(CALL_PANEL_HIDE)).toEqual([{ panel: 'rel', instance: 'rel@A' }])
  })

  it('显示还没送完就切走:随后补一次收起', async () => {
    await start()
    const d = defer<unknown>()
    answer[CALL_PANEL_SHOW] = () => d.p
    await show()
    x.setVisible(at(), 1, false)
    await tick()
    expect(did(CALL_PANEL_HIDE)).toEqual([])
    d.ok(null)
    await tick()
    expect(did(CALL_PANEL_HIDE)).toHaveLength(1)
  })

  it('一开一关快到还没发出去:什么都不发', async () => {
    await start()
    calls = []
    x.setVisible(at(), 1, true)
    x.setVisible(at(), 1, false)
    await tick()
    expect(calls).toEqual([])
  })

  it('关掉马上又开:先收尾旧的,再显示新的', async () => {
    await start()
    await show()
    calls = []
    x.close(at(), 1)
    x.setVisible(at(), 1, true)
    await tick()
    expect(calls.map((c) => c[0])).toEqual([CALL_PANEL_CLOSE, CALL_PANEL_SHOW])
  })

  it('「显示」还没回来就关掉又打开:收尾照样排在新的「显示」前面', async () => {
    await start()
    const d = defer<unknown>()
    answer[CALL_PANEL_SHOW] = () => d.p
    await show()
    x.close(at(), 1)
    await show()
    d.ok(null)
    await tick()
    expect(calls.map((c) => c[0]).filter((m) => m !== CALL_PANEL_APPLIES)).toEqual([CALL_PANEL_SHOW, CALL_PANEL_CLOSE, CALL_PANEL_SHOW])
  })

  it('还在取项目信息时就切走了:「显示」不发', async () => {
    await start()
    const d = defer<ProjectRemotes>()
    remotes.mockReturnValue(d.p)
    x.remotesChanged()
    await show()
    x.setVisible(at(), 1, false)
    d.ok(OK)
    await tick()
    expect(did(CALL_PANEL_SHOW)).toEqual([])
  })

  it('项目从标签条上拿掉了,但还有窗口正看着:不收', async () => {
    await start()
    await show()
    open = ['B']
    x.projectsChanged()
    await tick()
    expect(did(CALL_PANEL_CLOSE)).toEqual([])
  })

  it('别的窗口还看着:这边关了不收尾', async () => {
    await start()
    await show(1)
    await show(2)
    x.close(at(), 1)
    await tick()
    expect(did(CALL_PANEL_CLOSE)).toEqual([])
    expect((await x.render(at())).ok).toBe(true)
  })

  it('窗口重新加载:算看不见,实例留着;项目关了:没人看的收掉', async () => {
    await start()
    await show()
    x.windowGone(1)
    await tick()
    expect(did(CALL_PANEL_HIDE)).toHaveLength(1)
    expect(did(CALL_PANEL_CLOSE)).toEqual([])
    open = ['B']
    x.projectsChanged()
    await tick()
    expect(did(CALL_PANEL_CLOSE)).toEqual([{ panel: 'rel', instance: 'rel@A' }])
  })

  it('插件重启:看得见的补发一次显示,并请界面来取新卡', async () => {
    await start()
    await show()
    x.down('p')
    calls = []
    await tick(1000)
    expect(calls).toEqual([])
    await start()
    expect(did(CALL_PANEL_SHOW)).toHaveLength(1)
    expect(host.dirty).toHaveBeenLastCalledWith([1], at())
  })

  it('「日常」没有面板', async () => {
    await start()
    await show(1, 'daily')
    expect(await x.render(at('daily'))).toEqual({ ok: false, error: '这个面板已经关了' })
    expect(did(CALL_PANEL_SHOW)).toEqual([])
  })
})

describe('取卡', () => {
  it('等「显示」送到再取;同时来几次只取一次;卡盖上实例、去掉 wide', async () => {
    await start()
    answer[CALL_PANEL_RENDER] = () => ({ card: { ...CARD, wide: true } })
    calls = []
    expect(x.setVisible(at(), 1, true)).toEqual({ stale: true })
    const [a, b] = [x.render(at()), x.render(at())]
    await tick()
    expect(await a).toEqual({ ok: true, card: { ...CARD, integrationId: 'p', panel: 'rel@A' } })
    expect(await b).toEqual(await a)
    expect(calls.map((c) => c[0])).toEqual([CALL_PANEL_SHOW, CALL_PANEL_RENDER])
    expect(x.setVisible(at(), 1, true)).toMatchObject({ card: { id: 'c' }, stale: false })
  })

  it('失败 / 上一次还没画完:留着旧卡,标成该重取', async () => {
    await start()
    await show()
    await x.render(at())
    answer[CALL_PANEL_RENDER] = () => {
      throw new Error('超时')
    }
    expect(await x.render(at())).toEqual({ ok: false, error: '超时' })
    expect(x.setVisible(at(), 1, true)).toMatchObject({ card: { id: 'c' }, stale: true })
    answer[CALL_PANEL_RENDER] = () => ({ busy: true })
    expect(await x.render(at())).toMatchObject({ ok: false })
  })

  it('refresh:看得见时第一下马上、之后每 500ms 最多一次;看不见只记下', async () => {
    await start()
    await show()
    await x.render(at())
    host.dirty.mockClear()
    await tick(500)
    for (let i = 0; i < 5; i++) await run('panels.refresh', { instances: ['rel@A'] })
    expect(host.dirty).toHaveBeenCalledTimes(1)
    await tick(499)
    expect(host.dirty).toHaveBeenCalledTimes(1)
    await tick(1)
    expect(host.dirty).toHaveBeenCalledTimes(2)
    x.setVisible(at(), 1, false)
    await x.render(at())
    await tick(5000)
    await run('panels.refresh', { instances: ['rel@A', 'rel@没有'] })
    await tick(5000)
    expect(host.dirty).toHaveBeenCalledTimes(2)
    expect(x.setVisible(at(), 1, true).stale).toBe(true)
  })

  it('取卡途中又有新内容:这张照给,回来后再请界面取一次', async () => {
    await start()
    await show()
    await tick(500)
    host.dirty.mockClear()
    const d = defer<unknown>()
    answer[CALL_PANEL_RENDER] = () => d.p
    const r = x.render(at())
    await tick()
    await run('panels.refresh', { instances: ['rel@A'] })
    expect(host.dirty).not.toHaveBeenCalled()
    d.ok({ card: CARD })
    expect((await r).ok).toBe(true)
    await tick()
    expect(host.dirty).toHaveBeenCalledTimes(1)
  })

  it('插件没在跑:说清楚,不发调用', async () => {
    await start()
    await show()
    x.down('p')
    calls = []
    expect(await x.render(at())).toEqual({ ok: false, error: '插件没在运行' })
    expect(calls).toEqual([])
  })
})

describe('动作', () => {
  const req = { integrationId: 'p', panel: 'rel@A', actionId: 'go', dialogId: 'c', values: { a: '1' }, input: { b: 2 } }
  it('送到对的实例;回来的是面板自己那张就记下', async () => {
    await start()
    await show()
    await x.render(at())
    answer[CALL_PANEL_ACTION] = () => ({ kind: 'dialog', dialog: { ...CARD, title: '改了', wide: true } })
    expect(await x.action(req)).toMatchObject({ kind: 'dialog', dialog: { title: '改了', panel: 'rel@A' } })
    expect(did(CALL_PANEL_ACTION)[0]).toMatchObject({ panel: 'rel', instance: 'rel@A', action: 'go', input: { dialogId: 'c', values: { a: '1' }, input: { b: 2 } } })
    expect(x.setVisible(at(), 1, true).card).toEqual({ ...CARD, title: '改了', integrationId: 'p', panel: 'rel@A' })
  })
  it('弹出来的另一张不顶掉面板那张;面板关了回一句话', async () => {
    await start()
    await show()
    await x.render(at())
    answer[CALL_PANEL_ACTION] = () => ({ kind: 'dialog', dialog: { ...CARD, id: '别的' } })
    await x.action(req)
    expect(x.setVisible(at(), 1, true).card?.id).toBe('c')
    x.close(at(), 1)
    expect(await x.action(req)).toEqual({ kind: 'error', message: '这个面板已经关了' })
  })
})

describe('日志', () => {
  const log = (stream: string, text: string, extra: object = {}): Promise<unknown> => run('panels.log', { instance: 'rel@A', stream, chunk: { text, ...extra } })
  it('订阅拿到已有的,之后只收增量;没订的窗口收不到;看不见也照收', async () => {
    await start()
    await show()
    await log('out', '一\n二\n')
    expect(host.log).not.toHaveBeenCalled()
    const snap = x.logOpen(at(), 'out', 1)
    expect(snap?.lines.map((l) => l.text)).toEqual(['一', '二'])
    x.logOpen(at(), 'out', 1)
    x.setVisible(at(), 1, false)
    await log('out', '三\n')
    expect(host.log).toHaveBeenCalledTimes(1)
    expect(host.log.mock.calls[0]).toMatchObject([[1], { ...at(), stream: 'out', delta: { gen: snap?.gen, from: 2, add: [{ text: '三' }] } }])
    x.logClose(at(), 'out', 1)
    await log('out', '四\n')
    expect(host.log).toHaveBeenCalledTimes(1)
  })

  it('插件重启:换代并清空,订阅还在', async () => {
    await start()
    await show()
    await log('out', '旧\n')
    const gen = x.logOpen(at(), 'out', 1)!.gen
    x.down('p')
    const e = host.log.mock.calls[0][1]
    expect(e.delta.gen).toBeGreaterThan(gen)
    expect(e.delta.add).toEqual([])
    await start()
    await log('out', '新\n')
    expect(host.log).toHaveBeenCalledTimes(2)
  })

  it('最多 4 条流;坏名字、没开着的面板都不收;关掉就释放', async () => {
    await start()
    await show()
    for (const s of ['a', 'b', 'c', 'd', 'e', '坏 名']) await log(s, 'x\n')
    expect(x.logOpen(at(), 'd', 1)?.lines).toHaveLength(1)
    expect(x.logOpen(at(), 'e', 1)).toBeNull()
    expect(x.logOpen(at(), '坏 名', 1)).toBeNull()
    x.close(at(), 1)
    expect(x.logOpen(at(), 'a', 1)).toBeNull()
    await show()
    expect(x.logOpen(at(), 'a', 1)?.lines).toEqual([])
  })
})
