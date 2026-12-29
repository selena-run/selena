// @vitest-environment jsdom
//
// 回退的两处界面(chat-views):
//   · 确认页那句提醒按 `preview.wholeTree` 换 —— Codex 的回退会把手动改的也退回去,说反了人就白丢一份活;
//   · 回退通知上的「撤销这次回退」:有凭据才画,点了把凭据原样交出去,撤销中点不动。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ChatItem } from './chat-types'
import type { RewindPreview } from '../../shared/agent'

vi.hoisted(() => {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = { platform: 'darwin' }
})

const { ChatBubble, RewindMenu } = await import('./chat-views')

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
const render = (el: ReactNode): void => act(() => root.render(el))
const click = async (el: Element | null | undefined): Promise<void> => {
  expect(el).toBeTruthy()
  await act(async () => {
    ;(el as HTMLElement).click()
    await Promise.resolve()
  })
}
const byText = (sel: string, text: string): Element | undefined => [...host.querySelectorAll(sel)].find((e) => e.textContent?.includes(text))

// jsdom 没有它;菜单聚焦时会调。
Element.prototype.scrollIntoView = () => {}

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  act(() => {
    root = createRoot(host)
  })
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('回退确认页的提醒', () => {
  const noteFor = async (over: Partial<RewindPreview>, item = '回退代码到这里'): Promise<string> => {
    const preview: RewindPreview = { canRewind: true, filesChanged: ['a.ts'], insertions: 1, deletions: 2, ...over }
    const nop = (): void => {}
    render(<RewindMenu uuid="u1" onPreview={async () => preview} onRestore={nop} onFork={nop} onForkRewind={nop} />)
    await click(host.querySelector('.rewind__btn'))
    await click(byText('.rewind__item', item))
    return host.querySelector('.rewind__note')?.textContent ?? ''
  }

  it('★ 按整个目录还原的(Codex):说清手动改的也会退回去、可以撤销', async () => {
    const note = await noteFor({ wholeTree: true })
    expect(note).toContain('你自己改的')
    expect(note).toContain('撤销')
    expect(note).not.toContain('不影响')
  })

  it('只还原自己改过的(Claude):原来那句', async () => {
    expect(await noteFor({})).toBe('回退不影响你手动或用命令改过的文件。')
  })

  it('★ 分叉并回退:人会落到新标签上,说清撤销按钮在原来那个对话里', async () => {
    expect(await noteFor({ wholeTree: true }, '分叉对话并回退代码')).toContain('按钮在原来那个对话里')
  })
  it('只回退:不提原来那个对话', async () => {
    expect(await noteFor({ wholeTree: true })).not.toContain('原来那个对话')
  })

  it('★ 自带 git 仓库的目录不跟着回退:点名说;没有别的文件可回退时也说', async () => {
    expect(await noteFor({ wholeTree: true, nested: ['lib'] })).toContain('lib 里面是单独的 git 仓库,不跟着回退。')
  })
  it('★ 那时就在、没拍进快照的文件不跟着回退:点名说', async () => {
    expect(await noteFor({ wholeTree: true, filesChanged: [], kept: ['.env'] })).toBe('.env 没存进那时的快照(当时被忽略或者太大),不跟着回退。')
  })
  it('没有别的文件可回退:只说这一句,不提撤销', async () => {
    expect(await noteFor({ wholeTree: true, filesChanged: [], nested: ['a', 'b', 'c', 'd'] })).toBe('a、b、c 等 4 个目录里面是单独的 git 仓库,不跟着回退。')
  })
})

describe('没有可回退的文件', () => {
  const open = async (over: Partial<RewindPreview>, onRestore: (u: string) => void): Promise<void> => {
    const nop = (): void => {}
    render(<RewindMenu uuid="u1" onPreview={async () => ({ canRewind: true, filesChanged: [], insertions: 0, deletions: 0, ...over })} onRestore={onRestore} onFork={nop} onForkRewind={nop} />)
    await click(host.querySelector('.rewind__btn'))
    await click(byText('.rewind__item', '回退代码到这里'))
  }

  it('★ 退到这儿的那次还没撤销过(通知丢了也算):这页就能撤;主按钮仍是「好」', async () => {
    const onRestore = vi.fn()
    await open({ undo: 'undo:abc' }, onRestore)
    expect(host.querySelector('.rewind__confirm-head')?.textContent).toContain('还可以撤销')
    expect(host.querySelector('.rewind__actions .btn:not(.btn--ghost)')?.textContent).toBe('好')
    await click(byText('button', '撤销那次回退'))
    expect(onRestore.mock.calls).toEqual([['undo:abc']])
    expect(host.querySelector('.rewind__menu')).toBeNull()
  })

  it('★ 上次退到一半断了(还有文件要改):说清楚,也能撤那次;分叉那条不掺', async () => {
    const onRestore = vi.fn()
    await open({ filesChanged: ['a.ts'], undo: 'undo:abc' }, onRestore)
    expect(host.querySelector('.rewind__confirm')?.textContent).toContain('半路断了')
    expect(host.querySelector('.rewind__actions .btn:not(.btn--ghost)')?.textContent).toBe('回退')
    await click(byText('button', '撤销那次回退'))
    expect(onRestore.mock.calls).toEqual([['undo:abc']])
    await click(host.querySelector('.rewind__btn'))
    await click(byText('.rewind__item', '分叉对话并回退代码'))
    expect(host.querySelector('.rewind__confirm')?.textContent).not.toContain('断了')
  })

  it('没有就只有「好」', async () => {
    await open({}, () => {})
    expect([...host.querySelectorAll('.rewind__actions button')].map((b) => b.textContent)).toEqual(['好'])
  })
})

describe('回退通知上的撤销按钮', () => {
  const notice = (over: Partial<Extract<ChatItem, { kind: 'notice' }>>): ChatItem => ({ id: 1, kind: 'notice', level: 'info', text: '已回到这个版本。', ...over })
  const onRestore = vi.fn()
  beforeEach(() => onRestore.mockReset())

  it('★ 有凭据才画;点了交出凭据;撤销中点不动', async () => {
    render(<ChatBubble item={notice({})} onRestore={onRestore} />)
    expect(host.querySelector('button')).toBeNull()
    render(<ChatBubble item={notice({ undo: 'undo:abc' })} onRestore={onRestore} />)
    await click(byText('button', '撤销这次回退'))
    expect(onRestore.mock.calls).toEqual([['undo:abc']])
    render(<ChatBubble item={notice({ undo: 'undo:abc', undoing: true })} onRestore={onRestore} />)
    const busy = byText('button', '撤销中…') as HTMLButtonElement
    expect(busy.disabled).toBe(true)
  })

  it('失败那档(还原到一半)也画', () => {
    render(<ChatBubble item={notice({ level: 'warn', undo: 'undo:abc' })} onRestore={onRestore} />)
    expect(byText('button', '撤销这次回退')).toBeTruthy()
  })
})
