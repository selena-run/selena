// @vitest-environment jsdom
//
// 引擎做不到的两样东西,界面上不摆按钮:「岔开问一句」(输入区,走 prop)和子代理行上的「停止」(时间线,走 context)。
// 今天是 Cursor(CURSOR_CAPS)。`/btw …` 也不能漏进主对话。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createRef, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { HarnessCaps, HarnessRuntime } from '../../shared/api'
import type { SubtaskView, Tab } from './chat-types'

/** 桥:订阅类回一个退订函数,其余一律挂着不回;`@` 的候选要有一个文件。 */
const bridge = (own: Record<string, unknown> = {}): unknown =>
  new Proxy(own, { get: (t, k) => t[String(k)] ?? (String(k).startsWith('on') ? () => () => {} : () => new Promise(() => {})) })
const group = bridge()
const fs = bridge({ findFiles: async () => ['src/foo.ts'], findDirs: async () => [] })
/** 账号标签读的四张表:项目绑在 Codex 节点上,默认账号是「C 席位」;`old` 是老对话在 Claude 上用的那个。 */
const tables: Record<string, unknown> = {
  account: bridge({ list: async () => [{ id: 'old', name: '旧账号', short: '旧席位', kind: 'gateway', protocol: 'anthropic' }, { id: 'cx', name: 'C', short: 'C 席位', kind: 'apikey', protocol: 'openai' }] }),
  model: bridge({ status: async () => ({ config: { engineAccounts: {} } }) }),
  project: bridge({ list: async () => ({ projects: [{ id: 'p', harnessId: 'h', layer: { accountId: 'cx' } }] }) }),
  harness: bridge({ list: async () => [{ id: 'h', runtime: 'codex' }] })
}
;(window as unknown as { api: unknown }).api = new Proxy({}, { get: (_t, k) => (k === 'platform' ? 'darwin' : k === 'fs' ? fs : (tables[String(k)] ?? group)) })
Element.prototype.scrollIntoView = () => {}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const { ChatTaskCtl, Composer, SubtaskList } = await import('./chat-views')
const { DEFAULT_HARNESS_CAPS, HarnessCapsContext, capsForTab } = await import('./harness-caps')
const { defaultKeybindings } = await import('../../shared/keybind-defaults')
const { getSide, openSide, resetSideStore } = await import('./side-chat-store')

const NO: HarnessCaps = { ...DEFAULT_HARNESS_CAPS, sideQuestion: false, stopTask: false }

let host: HTMLDivElement
let root: Root
const send = vi.fn()
const resend = vi.fn(async () => true)

beforeEach(() => {
  send.mockClear()
  resend.mockClear()
  resetSideStore()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const TAB = { id: 't1', projectId: 'p', title: null, items: [], perms: [], asks: [], running: false, model: '', effort: 'high', mode: 'edit', usage: null, startedAt: null, commands: [{ name: 'bug-triage-workflow', description: 'x', argumentHint: '' }] } as unknown as Tab

function composer(caps: HarnessCaps, draft = '', editingUuid: string | null = null, over: Partial<ComponentProps<typeof Composer>> = {}): void {
  const props: ComponentProps<typeof Composer> = {
    tab: TAB,
    projectId: 'p',
    active: true,
    models: [{ id: '', name: 'Default', desc: '' }],
    kbNow: defaultKeybindings('darwin'),
    isMac: true,
    planWaiting: false,
    permWaiting: false,
    askWaiting: false,
    pendingKey: '',
    editingUuid,
    voiceButton: null,
    voiceBanner: null,
    api: new Proxy({} as ComponentProps<typeof Composer>['api'], { get: (_t, k) => ({ send, resend, rewindPreview: async () => ({ canRewind: true, filesChanged: ['a.ts'], insertions: 1, deletions: 1 }) })[String(k)] ?? (() => {}) }),
    inputRef: createRef(),
    setValueSink: { current: () => {} },
    attachSink: { current: () => {} },
    swoopSink: { current: () => {} },
    mentionOpenRef: { current: false },
    carryFocusRef: { current: false },
    draftsRef: { current: new Map(draft ? [['t1', { input: draft, images: [], attachments: [] }]] : []) } as never,
    engineCaps: caps,
    ...over
  }
  act(() => root.render(<Composer {...props} />))
}

const sideBtn = (): Element | null => host.querySelector('[aria-label="岔开问一句"].picker__btn')
const box = (): HTMLTextAreaElement => host.querySelector('textarea.chat__input')!
const clickSend = (): void => act(() => host.querySelector<HTMLButtonElement>('.composer__send')!.click())

const settle = (ms = 0): Promise<void> => act(async () => void (await new Promise((r) => setTimeout(r, ms))))
function type(v: string): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(), v)
    box().setSelectionRange(v.length, v.length)
    box().dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('侧问', () => {
  it('支持的引擎:按钮在,`/btw` 开面板,不进主对话', () => {
    composer(DEFAULT_HARNESS_CAPS, '/btw 这是什么')
    expect(sideBtn()).not.toBeNull()
    expect(host.textContent).not.toContain('不支持侧问')
    clickSend()
    expect(getSide('t1')).not.toBeNull()
    expect(host.querySelector('.sidechat')).not.toBeNull()
    expect(box().value).toBe('')
    expect(send).not.toHaveBeenCalled()
  })

  it('★ 不支持:按钮不在;`/btw` 说清为什么发不出去,字留着,也不当普通的话发', () => {
    composer(NO, '/btw 这是什么')
    expect(sideBtn()).toBeNull()
    expect(host.textContent).toContain('这个引擎不支持侧问')
    clickSend()
    expect(getSide('t1')).toBeNull()
    expect(send).not.toHaveBeenCalled()
    expect(box().value).toBe('/btw 这是什么')
  })

  it('不支持:别的话照发,不多那句提示', () => {
    composer(NO, '你好')
    expect(host.textContent).not.toContain('不支持侧问')
    clickSend()
    expect(send).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['支持的引擎:改道去侧问', DEFAULT_HARNESS_CAPS, ''],
    ['不支持:字留着', NO, '/btw 这是什么']
  ])('★ 改写旧问题,确认页摊着时把字改成 `/btw …`,再点「重新提问」:不分叉、不回退。%s', async (_n, caps, left) => {
    composer(caps, '改写后的话', 'u1')
    clickSend()
    await settle()
    type('/btw 这是什么')
    const go = host.querySelector<HTMLButtonElement>('.qedit-confirm .btn:not(.btn--ghost)')!
    expect(go.textContent).toContain('重新提问')
    act(() => go.click())
    await settle()
    expect(resend).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(host.querySelector('.qedit-confirm')).toBeNull()
    expect(getSide('t1') !== null).toBe(caps.sideQuestion)
    expect(box().value).toBe(left)
  })

  it('★ 不支持的那句提示不盖住候选(两样占同一格):`@` 或 `/` 的候选开着时不画', async () => {
    composer(NO)
    const menus = (): string[] => [...host.querySelectorAll('.mention__menu')].map((e) => e.textContent ?? '')
    type('/btw 看下 @foo')
    await settle(200) // findFiles 有防抖
    expect(menus()).toEqual([expect.stringContaining('foo.ts')])
    type('/btw')
    await settle()
    expect(menus()).toEqual([expect.stringContaining('bug-triage-workflow')])
    type('/btw 看下')
    await settle(200)
    expect(menus()).toEqual([expect.stringContaining('不支持侧问')])
  })

  it('★ 面板开着时换成不支持的引擎:收起来;换回来问答还在', () => {
    act(() => openSide('t1', ''))
    composer(DEFAULT_HARNESS_CAPS)
    expect(host.querySelector('.sidechat')).not.toBeNull()
    composer(NO)
    expect(host.querySelector('.sidechat')).toBeNull()
    composer(DEFAULT_HARNESS_CAPS)
    expect(host.querySelector('.sidechat')).not.toBeNull()
  })
})

describe('账号标签:项目换过引擎的老对话', () => {
  it.each([
    ['没换过:写会话绑的那个', 'same', 'old', '旧席位'],
    ['还开在旧引擎上:也是会话绑的那个', 'still', 'old', '旧席位'],
    ['★ 还开在旧引擎上、用它自己的登录:不画,别写成新引擎的账号', 'still', undefined, null],
    ['★ 会话没了:写项目现在的,旧账号的章不算数', 'handover', 'old', 'C 席位']
  ] as const)('%s', async (_n, nextEngine, acctId, want) => {
    composer(DEFAULT_HARNESS_CAPS, '', null, { tab: { ...TAB, acctId }, nextEngine })
    await settle()
    const seen = ['旧席位', 'C 席位'].filter((x) => host.textContent?.includes(x))
    expect(seen).toEqual(want ? [want] : [])
  })
})

describe('单独停一个子代理', () => {
  const task = { taskId: 'k', status: 'running', description: '查一下' } as unknown as SubtaskView
  const list = (caps: HarnessCaps): Element | null => {
    act(() =>
      root.render(
        <HarnessCapsContext.Provider value={caps}>
          <ChatTaskCtl.Provider value={{ tabId: 't1', live: true }}>
            <SubtaskList tasks={{ k: task }} />
          </ChatTaskCtl.Provider>
        </HarnessCapsContext.Provider>
      )
    )
    expect(host.textContent).toContain('查一下')
    return host.querySelector('.skill__stop')
  }
  it('★ 支持才有「停止」', () => {
    expect(list(DEFAULT_HARNESS_CAPS)).not.toBeNull()
    expect(list(NO)).toBeNull()
  })
})

describe('按哪个引擎判(capsForTab)', () => {
  const harnesses = [
    { id: 'local', runtime: 'claude-code' },
    { id: 'cur', runtime: 'cursor' }
  ] as const
  const caps = { local: { ...DEFAULT_HARNESS_CAPS, fork: true }, cur: { ...NO, fork: false } }
  /** 活着的会话在 `running` 上、项目绑着 `harnessId`。 */
  const at = (running?: HarnessRuntime, harnessId?: string): HarnessCaps => capsForTab('p', running, [{ id: 'p', harnessId }], harnesses, caps)

  it('★ 对话还开在 Claude 上,项目换成 Grok Build:侧问和停子代理照旧给,别的按项目的来', () => {
    const c = at('claude-code', 'cur')
    expect(c).toEqual({ ...caps.cur, sideQuestion: true, stopTask: true })
    expect(at('claude-code', 'cur'), '引用稳定,不然 Composer 的 memo 白加').toBe(c)
  })

  it('★ 反过来:对话还开在 Grok Build 上,项目换成 Claude → 这段对话仍然给不了', () => {
    expect(at('cursor')).toEqual({ ...caps.local, sideQuestion: false, stopTask: false })
  })

  it('★ 没有开着的会话:下一段按项目的引擎开,就按项目的判', () => {
    expect(at(undefined, 'cur')).toBe(caps.cur)
    expect(at()).toBe(caps.local)
  })

  it('没换过引擎、或那个引擎的能力表还没取回来:就是项目那份', () => {
    expect(at('cursor', 'cur')).toBe(caps.cur)
    expect(at('codex', 'cur')).toBe(caps.cur)
  })
})
