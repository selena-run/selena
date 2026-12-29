// @vitest-environment jsdom
//
// 集成卡渲染层的四个运行期问题(方案 §4.5.1 的 R1~R4):
//   R1 同一张卡重拉 / 刷新回来,不清掉正在填的输入;
//   R2 刷新的回包乱序,过时的不盖上去;发出请求的卡已经不在了,结果不再弹出来;
//   R3 忙的时候「取消」(dialog.close)还能按,模态当场收起;
//   R4 设置卡只在自己那一家变了时重拉。
// 后半是扩块集(integ-blocks.tsx)里带交互的那几块:列表项按钮、后台按钮、标签、回车提交、拖放取文件。
// 文件级 jsdom,不引 @testing-library,桥在 import 之前立好。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { IntegActionRequest, IntegActionResult, IntegBlock, IntegButton, IntegDialog, IntegPrompt, IntegrationInfo } from '../../shared/integrations'
import type { PluginInfo, PluginsSnapshot } from '../../shared/plugins'

type Pending = { req: IntegActionRequest; resolve: (r: IntegActionResult) => void }
let pending: Pending[] = []
let changedCb: ((ids: string[] | null) => void) | null = null
let promptCb: ((p: IntegPrompt) => void) | null = null
const integrations = {
  list: vi.fn(async (): Promise<IntegrationInfo[]> => []),
  badges: vi.fn(async () => ({})),
  section: vi.fn(async () => []),
  settings: vi.fn(async (id: string): Promise<IntegDialog | null> => card({ integrationId: id, id: 'settings' })),
  layer: vi.fn(async () => []),
  bulkActions: vi.fn(async () => []),
  runAction: vi.fn((req: IntegActionRequest) => new Promise<IntegActionResult>((resolve) => pending.push({ req, resolve }))),
  onChanged: vi.fn((cb: (ids: string[] | null) => void) => {
    changedCb = cb
    return () => (changedCb = null)
  }),
  onPrompt: vi.fn((cb: (p: IntegPrompt) => void) => {
    promptCb = cb
    return () => {}
  })
}
/** 面板卡走自己的通道(按实例路由),和上面那条分开记,才看得出走错了没有。 */
const panelAction = vi.fn((req: IntegActionRequest) => new Promise<IntegActionResult>((resolve) => pending.push({ req, resolve })))
;(window as unknown as { api: unknown }).api = { integrations, plugins: { panelAction }, browser: { openExternal: vi.fn() } }
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { IntegDialogView, IntegrationsHost, IntegSettingsPage, runIntegAction, CANCEL_ACTION, withStoppedPages, lostWithHost } = await import('./integrations')
const { currentMessage } = await import('./echo')
const { collectFiles, TAGS_ADD, TAGS_REMOVE } = await import('./integ-blocks')

function card(over: Partial<IntegDialog> = {}): IntegDialog {
  return {
    integrationId: 'x',
    id: 'c1',
    title: '卡',
    blocks: [
      { kind: 'field', name: 'note', label: '备注', type: 'text', value: '' },
      { kind: 'field', name: 'proj', label: '项目', type: 'select', value: 'p1', options: [{ value: 'p1', label: 'p1' }, { value: 'p2', label: 'p2' }, { value: 'p3', label: 'p3' }], refresh: true }
    ],
    buttons: [
      { id: CANCEL_ACTION, label: '取消', tone: 'ghost' },
      { id: 'save', label: '保存', tone: 'primary' }
    ],
    ...over
  }
}

let host: HTMLDivElement
let root: Root
const flush = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve()
  })
}
const $ = <T extends Element>(sel: string): T | null => document.body.querySelector<T>(sel)
const modal = (): HTMLElement | null => $('[role="dialog"]')
function typeInto(el: HTMLInputElement | HTMLSelectElement, v: string): void {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, v)
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
}
const btn = (label: string): HTMLButtonElement => [...document.body.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === label)!
const pill = (): string | null => modal()?.querySelector('.integ-pill')?.textContent ?? null
async function answer(i: number, r: IntegActionResult): Promise<void> {
  await act(async () => pending[i]!.resolve(r))
  await flush()
}
/** 开一张模态卡(runIntegAction → 回一张卡 → 宿主开模态)。 */
async function openModal(d: IntegDialog): Promise<void> {
  void runIntegAction({ integrationId: d.integrationId, actionId: 'open' })
  await flush()
  await answer(pending.length - 1, { kind: 'dialog', dialog: d })
  expect(modal()).not.toBeNull()
}

beforeEach(async () => {
  pending = []
  vi.clearAllMocks()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => root.render(<IntegrationsHost />))
})
afterEach(async () => {
  await act(async () => root.unmount())
  document.body.innerHTML = ''
})

describe('R1 同一张卡回来,不清掉正在填的', () => {
  it('★ 文本框打到一半,改下拉触发刷新;回来的卡(没回显备注)不清掉它', async () => {
    await openModal(card())
    typeInto($<HTMLInputElement>('input.integ-input')!, '打到一半')
    typeInto($<HTMLSelectElement>('select')!, 'p2')
    await flush()
    expect(pending.at(-1)!.req).toMatchObject({ actionId: 'dialog.refresh', values: { note: '打到一半', proj: 'p2' } })
    await answer(pending.length - 1, { kind: 'dialog', dialog: card({ status: { text: '刷新过', tone: 'ok' }, blocks: [card().blocks[0]!, { ...(card().blocks[1] as Extract<IntegBlock, { kind: 'field' }>), value: 'p2' }] }) })
    expect(pill()).toBe('刷新过')
    expect($<HTMLInputElement>('input.integ-input')!.value).toBe('打到一半')
    expect($<HTMLSelectElement>('select')!.value).toBe('p2')
  })

  it('提交出去的值回来被清空:照清空(「加一条」之后输入框该空)', async () => {
    await openModal(card())
    typeInto($<HTMLInputElement>('input.integ-input')!, '新的一条')
    await act(async () => btn('保存').click())
    await answer(pending.length - 1, { kind: 'dialog', dialog: card({ status: { text: '存了', tone: 'ok' } }) })
    expect(pill()).toBe('存了')
    expect($<HTMLInputElement>('input.integ-input')!.value).toBe('')
  })

  it('换了一张卡(id 不同):整个重来', async () => {
    await openModal(card())
    typeInto($<HTMLInputElement>('input.integ-input')!, '旧卡上的')
    typeInto($<HTMLSelectElement>('select')!, 'p3')
    await flush()
    await answer(pending.length - 1, { kind: 'dialog', dialog: card({ id: 'c2' }) })
    expect($<HTMLInputElement>('input.integ-input')!.value).toBe('')
  })
})

describe('R2 回包乱序 / 卡已经不在', () => {
  it('★ 两趟刷新,后发的先回:先发的那趟晚到时丢掉,不把状态倒回去', async () => {
    await openModal(card())
    typeInto($<HTMLSelectElement>('select')!, 'p2')
    typeInto($<HTMLSelectElement>('select')!, 'p3')
    await flush()
    const [first, second] = [pending.length - 2, pending.length - 1]
    expect(pending[first]!.req.values).toMatchObject({ proj: 'p2' })
    await answer(second, { kind: 'dialog', dialog: card({ status: { text: '第二趟', tone: 'ok' } }) })
    await answer(first, { kind: 'dialog', dialog: card({ status: { text: '第一趟', tone: 'ok' } }) })
    expect(pill()).toBe('第二趟')
  })

  it('★ 模态关掉之后,先前那趟的结果回来不再把它弹出来', async () => {
    await openModal(card())
    await act(async () => btn('保存').click())
    const i = pending.length - 1
    await act(async () => modal()!.querySelector<HTMLButtonElement>('.integ-x')!.click())
    expect(modal()).toBeNull()
    await answer(i, { kind: 'dialog', dialog: card({ status: { text: '迟到的', tone: 'ok' } }) })
    expect(modal()).toBeNull()
  })

  it('不是从卡上发的(提示条 / 关注条目的按钮):结果照常开模态', async () => {
    void runIntegAction({ integrationId: 'x', actionId: 'go' })
    await flush()
    await answer(0, { kind: 'dialog', dialog: card() })
    expect(modal()).not.toBeNull()
  })
})

describe('R3 忙的时候「取消」还能按', () => {
  it('★ 保存卡住时:取消不是 aria-disabled,按了模态当场收起、dialog.close 发给插件;保存的结果晚到也不再弹出', async () => {
    await openModal(card())
    await act(async () => btn('保存').click())
    const save = pending.length - 1
    expect(btn('保存').getAttribute('aria-disabled')).toBe('true')
    expect(btn('取消').getAttribute('aria-disabled')).toBeNull()
    await act(async () => btn('取消').click())
    expect(modal()).toBeNull()
    expect(pending.at(-1)!.req).toMatchObject({ actionId: CANCEL_ACTION, dialogId: 'c1' })
    await answer(save, { kind: 'dialog', dialog: card({ status: { text: '迟到的', tone: 'ok' } }) })
    expect(modal()).toBeNull()
  })
})

describe('设置页表', () => {
  it('插件自己那一页只画它一家的卡,卡上挂 integCardId 当搜索落点;插件停了说一句,不留空白页', async () => {
    const h2 = document.createElement('div')
    document.body.appendChild(h2)
    const r2 = createRoot(h2)
    await act(async () => r2.render(<IntegSettingsPage info={{ id: 'b', name: 'B', glyph: 'B', connected: true, layer: false, settings: true }} loading={false} />))
    await flush()
    expect(integrations.settings.mock.calls.map((c) => c[0])).toEqual(['b'])
    expect(h2.querySelector('#set-integ-b')).not.toBeNull()
    await act(async () => r2.render(<IntegSettingsPage info={undefined} loading={false} />))
    expect(h2.textContent).toContain('已经停了')
    await act(async () => r2.unmount())
  })
})

describe('R4 设置卡只盯自己那一家', () => {
  it('★ 别家变了不重拉(不换掉正在填的);自己变了 / 说不清是谁变了才重拉', async () => {
    const h2 = document.createElement('div')
    document.body.appendChild(h2)
    const r2 = createRoot(h2)
    // 两页同时挂着(真界面里一次只挂一页;这里并排挂是为了一次看清「别家变了我不动」)。
    await act(async () =>
      r2.render(
        <>
          <IntegSettingsPage info={{ id: 'a', name: 'A', glyph: 'A', connected: true, layer: false, settings: true }} loading={false} />
          <IntegSettingsPage info={{ id: 'b', name: 'B', glyph: 'B', connected: true, layer: false, settings: true }} loading={false} />
        </>
      )
    )
    await flush()
    const calls = (id: string): number => integrations.settings.mock.calls.filter((c) => c[0] === id).length
    expect([calls('a'), calls('b')]).toEqual([1, 1])
    await act(async () => changedCb!(['b']))
    await flush()
    expect([calls('a'), calls('b')]).toEqual([1, 2])
    await act(async () => changedCb!(null))
    await flush()
    expect([calls('a'), calls('b')]).toEqual([2, 3])
    await act(async () => r2.unmount())
  })
})

const key = (el: Element, k: string, isComposing = false): void => {
  el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, isComposing }))
}

describe('扩块集', () => {
  it('★ 列表项上的按钮带上那一项的 id', async () => {
    await openModal(
      card({
        blocks: [
          {
            kind: 'list',
            items: [
              { id: 'i1', title: '一', buttons: [{ id: 'rm', label: '删一' }] },
              { id: 'i2', title: '二', buttons: [{ id: 'rm', label: '删二', input: { hard: true } }] }
            ]
          }
        ]
      })
    )
    await act(async () => btn('删二').click())
    expect(pending.at(-1)!.req).toMatchObject({ actionId: 'rm', input: { hard: true, itemId: 'i2' } })
  })

  it('★ 后台按钮:按了不锁整张卡,只它自己 aria-busy;回来后放开', async () => {
    await openModal(card({ buttons: [{ id: 'install', label: '装包', background: true }, { id: 'save', label: '保存', tone: 'primary' }] }))
    await act(async () => btn('装包').click())
    const i = pending.length - 1
    expect(btn('装包').getAttribute('aria-busy')).toBe('true')
    expect(btn('保存').getAttribute('aria-disabled')).toBeNull()
    expect(modal()!.querySelector('.integ-card')!.getAttribute('aria-busy')).not.toBe('true')
    // 跑着的时候再按一次:不重发。
    await act(async () => btn('装包').click())
    expect(pending.length - 1).toBe(i)
    await answer(i, { kind: 'dialog', dialog: card({ buttons: [{ id: 'install', label: '装包', background: true }, { id: 'save', label: '保存', tone: 'primary' }] }) })
    expect(btn('装包').getAttribute('aria-busy')).toBeNull()
  })

  it('★ 标签:回车加(输入法选字的回车不算、重复的不发),× 去掉', async () => {
    await openModal(card({ blocks: [{ kind: 'tags', name: 'kw', items: [{ value: 'a' }] }] }))
    const n0 = pending.length
    const inp = $<HTMLInputElement>('.integ-tags__in')!
    typeInto(inp, 'b')
    await act(async () => key(inp, 'Enter', true))
    expect(pending.length).toBe(n0)
    typeInto(inp, 'a')
    await act(async () => key(inp, 'Enter'))
    expect(pending.length).toBe(n0)
    typeInto(inp, ' b ')
    await act(async () => key(inp, 'Enter'))
    expect(pending.at(-1)!.req).toMatchObject({ actionId: TAGS_ADD, input: { name: 'kw', value: 'b' } })
    await answer(pending.length - 1, { kind: 'dialog', dialog: card({ blocks: [{ kind: 'tags', name: 'kw', items: [{ value: 'a' }, { value: 'b' }] }] }) })
    expect($<HTMLInputElement>('.integ-tags__in')!.value).toBe('')
    await act(async () => $<HTMLButtonElement>('[aria-label="去掉 a"]')!.click())
    expect(pending.at(-1)!.req).toMatchObject({ actionId: TAGS_REMOVE, input: { name: 'kw', value: 'a' } })
  })

  it('★ submitOnEnter:回车按那个动作、带上表单值;选字的回车不算', async () => {
    await openModal(card({ blocks: [{ kind: 'field', name: 'who', label: '名字', type: 'text', value: '', submitOnEnter: 'add' }] }))
    const n0 = pending.length
    const inp = $<HTMLInputElement>('input.integ-input')!
    typeInto(inp, '张')
    await act(async () => key(inp, 'Enter', true))
    expect(pending.length).toBe(n0)
    await act(async () => key(inp, 'Enter'))
    expect(pending.at(-1)!.req).toMatchObject({ actionId: 'add', values: { who: '张' } })
  })

  it('choices 带 refresh:选了就回主进程重算', async () => {
    await openModal(
      card({
        blocks: [{ kind: 'choices', name: 'pick', value: '', refresh: true, groups: [{ title: 'g', items: [{ value: 'v1', label: 'V1' }, { value: 'v2', label: 'V2' }] }] }]
      })
    )
    await act(async () => document.body.querySelectorAll<HTMLInputElement>('.integ-choice input')[1]!.click())
    await flush()
    expect(pending.at(-1)!.req).toMatchObject({ actionId: 'dialog.refresh', values: { pick: 'v2' } })
  })

  it('相邻的 inline 勾选框排进同一行,不相邻的分开', async () => {
    await openModal(
      card({
        blocks: [
          { kind: 'field', name: 'a', label: 'A', type: 'checkbox', value: false, inline: true },
          { kind: 'field', name: 'b', label: 'B', type: 'checkbox', value: true, inline: true },
          { kind: 'note', text: '隔开' },
          { kind: 'field', name: 'c', label: 'C', type: 'checkbox', value: false, inline: true }
        ]
      })
    )
    const rows = [...document.body.querySelectorAll('.integ-inline')].map((r) => r.querySelectorAll('input[type=checkbox]').length)
    expect(rows).toEqual([2, 1])
  })

  it('★ 拖放取文件:有路径给路径(不读内容、不受上限);没路径读成 base64,超上限 / 类型不对一个都不发', async () => {
    const b = { kind: 'drop' as const, action: 'up', label: 'l', accept: ['.apk', 'image/*'], maxBytes: 4 }
    const big = new File(['0123456789'], 'a.apk', { type: '' })
    const png = new File(['abc'], 'x.png', { type: 'image/png' })
    const paths = new Map<File, string>([[big, '/tmp/a.apk']])
    const pathFor = (f: File): string => paths.get(f) ?? ''
    expect(await collectFiles(b, [big, png], pathFor)).toEqual([
      { name: 'a.apk', size: 10, type: '', path: '/tmp/a.apk' },
      { name: 'x.png', size: 3, type: 'image/png', data: btoa('abc') }
    ])
    expect(await collectFiles(b, [new File(['0123456789'], 'y.png', { type: 'image/png' })], pathFor)).toMatch(/超过/)
    expect(await collectFiles(b, [png, new File(['x'], 'z.txt', { type: 'text/plain' })], pathFor)).toMatch(/z\.txt/)
    expect(await collectFiles({ ...b, accept: [] }, [new File(['x'], 'z.TXT', { type: 'text/plain' })], pathFor)).toHaveLength(1)
    expect(await collectFiles({ ...b, accept: ['.APK'] }, [new File(['x'], 'B.apk', { type: '' })], pathFor)).toHaveLength(1)
  })
})

describe('插件宿主停掉时设置页留占位(0-11)', () => {
  const info = (id: string, settings = true): IntegrationInfo => ({ id, name: id, glyph: 'x', connected: true, layer: false, settings })

  const plug = (id: string, over: Partial<PluginInfo> = {}): PluginInfo => ({
    id, name: id, version: '1.0.0', source: 'installed', dir: `/p/${id}`, enabled: true, state: 'failed',
    problem: { kind: 'host', message: '插件进程连续崩溃' }, dependents: [], removable: true, ...over
  })
  const snap = (plugins: PluginInfo[], state: PluginsSnapshot['host']['state'] = 'stopped'): PluginsSnapshot => ({ apiVersion: '0.1.4', plugins, host: { state, crashes: 3 } })
  const pages = (now: IntegrationInfo[], s: PluginsSnapshot | null): string[] => withStoppedPages(now, s && lostWithHost(s)).map((i) => i.id)

  it('★ 见过的带设置页的集成跟着宿主停了才补回左栏;没设置页的、正在重启的、快照还没到的不补', () => {
    const all = [info('zz-a'), info('zz-b'), info('zz-c', false)]
    const plugins = [plug('zz-a'), plug('zz-b'), plug('zz-c')]
    expect(withStoppedPages(all, null)).toBe(all)
    // 快照还没到 / 宿主崩着重启(restarting)时注销 —— 不补,马上会回来
    expect(pages([], null)).toEqual([])
    expect(pages([], snap(plugins, 'restarting'))).toEqual([])
    // 停掉了:a、b 回来当占位,c(没设置页)不回来
    expect(pages([], snap(plugins))).toEqual(['zz-a', 'zz-b'])
    // 还在的不重复
    expect(pages([info('zz-a')], snap(plugins))).toEqual(['zz-a', 'zz-b'])
  })

  it('★ 之前就卸载 / 关掉 / 依赖没开的插件,宿主后来停了也不冒占位页;卸了又装回来的照补', () => {
    withStoppedPages([info('yy-gone'), info('yy-off'), info('yy-dep'), info('yy-on')], null)
    const rest = [
      plug('yy-off', { enabled: false, state: 'disabled', problem: undefined }),
      plug('yy-dep', { problem: { kind: 'requires', message: '依赖的插件没开' } }),
      plug('yy-on')
    ]
    expect(pages([], snap(rest))).toEqual(['yy-on'])
    expect(pages([], snap([...rest, plug('yy-gone')]))).toEqual(['yy-gone', 'yy-on'])
  })

  it('★ 要重新授权的报错点名真实的那一页:page.name 优先,没有就用名字,问不到只说位置', async () => {
    const fail = async (): Promise<string> => {
      void runIntegAction({ integrationId: 'lark', actionId: 'x' })
      await flush()
      await answer(pending.length - 1, { kind: 'error', message: '授权过期了', reauth: true })
      return currentMessage()
    }
    integrations.list.mockResolvedValueOnce([{ ...info('lark'), name: '飞书' }])
    expect(await fail()).toBe('授权过期了。去「设置 → 飞书」重新连接。')
    integrations.list.mockResolvedValueOnce([{ ...info('lark'), name: '代码评审(GitLab)', page: { name: '评审' } }])
    expect(await fail()).toBe('授权过期了。去「设置 → 评审」重新连接。')
    expect(await fail()).toBe('授权过期了。去设置左栏「插件」组里它自己那一页重新连接。')
  })

  it('★ 占位页写原因,「去插件管理」按钮能点;不是 stopped 时照旧一句话', async () => {
    const onOpen = vi.fn()
    await act(async () => root.render(<IntegSettingsPage info={undefined} loading={false} hostStopped onOpenPlugins={onOpen} />))
    expect($('[data-integ-page-gone="host-stopped"]')?.textContent).toContain('重启插件进程')
    await act(async () => btn('去插件管理').click())
    expect(onOpen).toHaveBeenCalledTimes(1)
    await act(async () => root.render(<IntegSettingsPage info={undefined} loading={false} />))
    expect($('[data-integ-page-gone="gone"]')?.textContent).toBe('这一页的插件已经停了或卸掉了。')
  })
})

// ── 面板实例算进卡的身份(插件面板方案 §3.5)────────────────────────────────
describe('同一个插件在两个项目里的面板:卡 id 相同,不能串', () => {
  const at = (panel: string, over: Partial<IntegDialog> = {}): IntegDialog => card({ panel, ...over })

  it('★ 在 A 上按了、没回来就切到 B:A 的结果不画进 B,也不弹出来', async () => {
    await openModal(at('rel@A'))
    await act(async () => btn('保存').click())
    const save = pending.length - 1
    expect(pending[save]!.req).toMatchObject({ dialogId: 'c1', panel: 'rel@A' })
    expect(panelAction).toHaveBeenLastCalledWith(pending[save]!.req)
    await openModal(at('rel@B', { status: { text: 'B', tone: 'ok' } }))
    await answer(save, { kind: 'dialog', dialog: at('rel@A', { status: { text: 'A 的结果', tone: 'ok' } }) })
    expect(pill()).toBe('B')
  })

  it('★ A 的动作说「收起」:不把 B 的卡关掉', async () => {
    await openModal(at('rel@A'))
    await act(async () => btn('保存').click())
    const save = pending.length - 1
    await openModal(at('rel@B'))
    await answer(save, { kind: 'close' })
    expect(modal()).not.toBeNull()
  })

  it('★ 没重新挂载、直接换成 B 的卡:在 A 上填的值不并进 B,发出去的是 B 的', async () => {
    const h2 = document.createElement('div')
    document.body.appendChild(h2)
    const r2 = createRoot(h2)
    await act(async () => r2.render(<IntegDialogView dialog={at('rel@A')} framed={false} />))
    typeInto(h2.querySelector<HTMLInputElement>('input.integ-input')!, 'A 的分支')
    await flush()
    await act(async () => r2.render(<IntegDialogView dialog={at('rel@B')} framed={false} />))
    expect(h2.querySelector<HTMLInputElement>('input.integ-input')!.value).toBe('')
    await act(async () => btn('保存').click())
    expect(pending.at(-1)!.req).toMatchObject({ panel: 'rel@B', values: { note: '' } })
    await act(async () => r2.unmount())
  })

  it('面板弹出来的卡上再点按钮、轮询刷新:都带着同一个实例', async () => {
    vi.useFakeTimers()
    try {
      await openModal(at('rel@A', { id: 'c2', pollMs: 1000 }))
      await act(async () => vi.advanceTimersByTime(1000))
      expect(pending.at(-1)!.req).toMatchObject({ actionId: 'dialog.refresh', dialogId: 'c2', panel: 'rel@A' })
      await act(async () => btn('保存').click())
      expect(pending.at(-1)!.req).toMatchObject({ actionId: 'save', dialogId: 'c2', panel: 'rel@A' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('不是面板来的卡:请求里没有 panel 这一项,走原来那条通道', async () => {
    await openModal(card())
    await act(async () => btn('保存').click())
    expect(pending.at(-1)!.req).not.toHaveProperty('panel')
    expect(integrations.runAction).toHaveBeenLastCalledWith(pending.at(-1)!.req)
  })
})

describe('confirm:先展开确认,再按一次才发', () => {
  const pub = (over: Partial<IntegButton> = {}): IntegButton => ({ id: 'pub', label: '发布', confirm: { text: '发到线上?', label: '确定发布' }, input: { ver: 1 }, ...over })
  const ask = (): Element | null => $('.integ-confirm')

  it('★ 普通按钮:第一下只展开;「先不」收起;确定那颗才发,带着按钮自己的 input,焦点还给原来那颗', async () => {
    await openModal(card({ buttons: [pub()] }))
    const n0 = pending.length
    await act(async () => btn('发布').click())
    expect(ask()!.textContent).toContain('发到线上?')
    expect(btn('发布').getAttribute('aria-expanded')).toBe('true')
    await act(async () => btn('先不').click())
    expect(ask()).toBeNull()
    expect(pending.length).toBe(n0)
    await act(async () => btn('发布').click())
    btn('确定发布').focus()
    await act(async () => btn('确定发布').click())
    expect(pending.length).toBe(n0 + 1)
    expect(pending.at(-1)!.req).toMatchObject({ actionId: 'pub', input: { ver: 1 } })
    expect(ask()).toBeNull()
    expect(document.activeElement).toBe(btn('发布'))
  })

  it('★ 展开时卡换了:按钮没变就留着;input 变了就收起,换回来也不自己冒出来', async () => {
    await openModal(card({ buttons: [pub()] }))
    await act(async () => btn('发布').click())
    const swap = async (b: IntegButton): Promise<void> => {
      void runIntegAction({ integrationId: 'x', actionId: 'dialog.refresh', dialogId: 'c1' })
      await flush()
      await answer(pending.length - 1, { kind: 'dialog', dialog: card({ buttons: [b] }) })
    }
    await swap(pub())
    expect(ask()).not.toBeNull()
    await swap(pub({ input: { ver: 2 } }))
    expect(ask()).toBeNull()
    await swap(pub())
    expect(ask()).toBeNull()
  })

  it('★ 列表项:同名按钮只展开按的那一项', async () => {
    const item = (id: string): { id: string; title: string; buttons: IntegButton[] } => ({ id, title: id, buttons: [pub({ label: `发布${id}` })] })
    await openModal(card({ blocks: [{ kind: 'list', items: [item('1'), item('2')] }] }))
    await act(async () => btn('发布2').click())
    expect(document.body.querySelectorAll('.integ-confirm')).toHaveLength(1)
    await act(async () => btn('确定发布').click())
    expect(pending.at(-1)!.req.input).toEqual({ ver: 1, itemId: '2' })
  })

  it('★ 输入框回车:同名按钮要确认的,回车只展开,不直接发', async () => {
    await openModal(card({ blocks: [{ kind: 'field', name: 'who', label: '名字', type: 'text', value: '', submitOnEnter: 'pub' }], buttons: [pub()] }))
    const n0 = pending.length
    const inp = $<HTMLInputElement>('input.integ-input')!
    await act(async () => key(inp, 'Enter'))
    await act(async () => key(inp, 'Enter'))
    expect(pending.length).toBe(n0)
    expect(ask()).not.toBeNull()
  })

  it('★ 提示条:第一下展开、条还在;确定才发并收条;同一条被换掉就收起确认', async () => {
    const p = (b: IntegButton): IntegPrompt => ({ id: 'p1', integrationId: 'x', glyph: 'X', text: '有新版本', buttons: [b] })
    await act(async () => promptCb!(p(pub())))
    await act(async () => btn('发布').click())
    expect(pending).toHaveLength(0)
    expect(ask()).not.toBeNull()
    await act(async () => promptCb!(p(pub({ input: { ver: 2 } }))))
    expect(ask()).toBeNull()
    await act(async () => btn('发布').click())
    await act(async () => btn('确定发布').click())
    expect(pending.at(-1)!.req).toMatchObject({ actionId: 'pub', input: { ver: 2 } })
    expect($('.integ-prompt')).toBeNull()
  })
})

describe('enableAt:到点之前按不动', () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }))
  afterEach(() => vi.useRealTimers())
  const wait = (b: Partial<IntegButton> = {}): IntegButton => ({ id: 'go', label: '继续', enableAt: 1_003_000, ...b })
  const go = (): HTMLButtonElement => [...document.body.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent!.startsWith('继续'))!

  it('★ 普通按钮:显示剩余时间、自己走;到点能按', async () => {
    await openModal(card({ buttons: [wait()] }))
    const n0 = pending.length
    expect(go().textContent).toBe('继续0:03')
    expect(go().getAttribute('aria-disabled')).toBe('true')
    await act(async () => go().click())
    expect(pending.length).toBe(n0)
    for (const t of ['0:02', '0:01', '']) {
      await act(async () => vi.advanceTimersByTime(1000))
      expect(go().textContent).toBe(`继续${t}`)
    }
    expect(go().getAttribute('aria-disabled')).toBeNull()
    await act(async () => go().click())
    expect(pending.at(-1)!.req.actionId).toBe('go')
  })

  it('★ 回车和提示条也认', async () => {
    await openModal(card({ blocks: [{ kind: 'field', name: 'who', label: '名字', type: 'text', value: '', submitOnEnter: 'go' }], buttons: [wait()] }))
    const n0 = pending.length
    await act(async () => key($<HTMLInputElement>('input.integ-input')!, 'Enter'))
    expect(pending.length).toBe(n0)
    await act(async () => modal()!.querySelector<HTMLButtonElement>('.integ-x')!.click())
    await act(async () => promptCb!({ id: 'p1', integrationId: 'x', glyph: 'X', text: 't', buttons: [wait()] }))
    await act(async () => go().click())
    expect(pending.length).toBe(n0)
    expect($('.integ-prompt')).not.toBeNull()
  })

  it('展开了确认,新卡把时刻往后挪:确定那颗也按不动', async () => {
    const c = { text: '继续?', label: '确定' }
    await openModal(card({ buttons: [wait({ enableAt: 1, confirm: c })] }))
    await act(async () => go().click())
    void runIntegAction({ integrationId: 'x', actionId: 'dialog.refresh', dialogId: 'c1' })
    await flush()
    await answer(pending.length - 1, { kind: 'dialog', dialog: card({ buttons: [wait({ confirm: c })] }) })
    const n0 = pending.length
    await act(async () => btn('确定').click())
    expect(pending.length).toBe(n0)
  })
})
