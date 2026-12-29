// @vitest-environment jsdom
//
// 历史侧栏的**空态是三态,不是两态**。(§5.6 / B4.5)
//
// 这一份只钉一句话在什么时候出现在屏幕上,而它值得单独一份测试的理由是:
// 「暂无历史对话」和「读不到那台节点上的记录」在**像素上完全一样**(都是一个空列表),
// 但它们对用户的意思正好相反 —— 前者是"你还没在这个项目里聊过",后者是"你聊过的都在,
// 只是这条隧道断了"。挑错了那一句,人会去新建一段对话,而他要找的那 231 段就在 VM 里躺着。
//
// 三态:
//   ① 空 + 无错             → 「暂无历史对话」
//   ② 空 + 无错 + 有搜索词  → 「没有匹配的对话」(和 ① 分开:列表不空只是被搜没了)
//   ③ 空 + 有错             → 那句人话 + 「这不代表这个项目没聊过」
// 外加一条反向不变式:**有内容时**那句错误不许把列表顶掉(部分读到也得画出来)。
//
// 跟着 project-engine.test.tsx 的做法:文件级 jsdom,不引 @testing-library,直接
// react-dom/client;桥在 import 之前立好(ui-shared 在模块加载期就读 window.api.platform)。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { SessionSummary } from '../../shared/agent'

;(window as unknown as { api: unknown }).api = { platform: 'darwin' }
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// 侧栏里的 useFlip 一挂载就问 `prefers-reduced-motion` —— 这个 jsdom 没有 matchMedia,
// 少了这个桩整份测试在渲染的第一帧就抛(和空态毫无关系)。恒 false = 「动效照常」。
;(window as unknown as { matchMedia: unknown }).matchMedia = (q: string) => ({
  matches: false,
  media: q,
  addEventListener: () => {},
  removeEventListener: () => {}
})

const { HistorySidebar } = await import('./history-sidebar')

const row = (id: string, title: string): SessionSummary => ({
  id,
  title,
  realTitle: true,
  mtime: 1_700_000_000_000,
  tags: []
})

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

async function mount(sessions: SessionSummary[], sessionsError: string | null, sessionsPartial: string | null = null): Promise<void> {
  await act(async () => {
    root.render(
      <HistorySidebar
        sessions={sessions}
        sessionsError={sessionsError}
        sessionsPartial={sessionsPartial}
        activeSessionId={null}
        width={240}
        allTags={[]}
        tagFilter={null}
        onTagFilter={vi.fn()}
        presetTags={[]}
        onRetag={vi.fn()}
        onOpen={vi.fn()}
        onNew={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onSashDown={vi.fn()}
        historyDone={true}
        onLoadMore={vi.fn()}
        onClose={vi.fn()}
      />
    )
    await Promise.resolve()
  })
}

/** 侧栏里那条空态 `<li>`。 */
const empty = (): HTMLElement | null => host.querySelector('.sidebar__empty')
// 受控 input 必须走**原生** setter:直接 `input.value = q` 会同时更新 React 的 value
// tracker,React 于是认为"值没变"、onChange 一次都不触发(new-project.test.tsx 同一个坑)。
const nativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set

/** 在侧栏搜索框里打字。 */
async function type(q: string): Promise<void> {
  const input = host.querySelector<HTMLInputElement>('.sidebar__search-input')
  expect(input, '侧栏里找不到搜索框').toBeTruthy()
  await act(async () => {
    nativeValue?.call(input!, q)
    input!.dispatchEvent(new Event('input', { bubbles: true }))
    await Promise.resolve()
  })
}

describe('历史侧栏的空态', () => {
  it('① 空 + 无错 ⇒ 「暂无历史对话」', async () => {
    await mount([], null)
    expect(empty()?.textContent).toBe('暂无历史对话')
    expect(empty()?.className).not.toContain('--error')
  })

  it('② 搜没了 ⇒ 「没有匹配的对话」(和"这个项目没聊过"分开)', async () => {
    await mount([row('s1', '改配色')], null)
    expect(empty()).toBeNull()
    await type('zzz不存在')
    expect(empty()?.textContent).toBe('没有匹配的对话')
  })

  it('★ ③ 空 + 有错 ⇒ 报原因,并且明说「不代表这个项目没聊过」', async () => {
    // 这一条就是 B4.5 修的那个 bug 在界面上的形状。少了它,一次隧道断掉会被读成
    // 「这个项目是空的」—— 而那是一句我们替远端说的、没人验证过的话。
    await mount([], '读不到节点「colima」上的会话记录(sessions.list)。')
    const li = empty()
    expect(li?.className).toContain('sidebar__empty--error')
    expect(li?.textContent).toContain('读不到节点「colima」')
    expect(li?.textContent).toContain('不代表这个项目没聊过')
    // 「暂无历史对话」这四个字**不许**同时出现 —— 两句话一起说等于什么都没说。
    expect(li?.textContent).not.toContain('暂无历史对话')
  })

  it('★ 有错但列表**不空** ⇒ 照常画列表,那句错误不许把它顶掉', async () => {
    // 覆盖层读到了、远端也回了一部分的情形。空态只管"没有一行可画"这一种。
    await mount([row('s1', '改配色')], '读不到节点「colima」上的会话记录(sessions.list)。')
    expect(empty()).toBeNull()
    expect(host.textContent).toContain('改配色')
  })

  // 一个引擎的记录没读到、其余照列:缺的那半必须说出来,不然看着就是「那些对话没了」。
  it('★ 只缺一个引擎的记录:照常画列表,并写明缺了哪份', async () => {
    await mount([row('s1', '改配色')], null, 'Codex 的历史没读到:目录打不开')
    expect(host.textContent).toContain('改配色')
    expect(empty()?.textContent).toBe('Codex 的历史没读到:目录打不开')
    expect(host.querySelectorAll('.sidebar__empty')).toHaveLength(1)
  })

  it('★ 列得出的那半是空的:说缺的那份,不说「暂无历史对话」', async () => {
    await mount([], null, 'Codex 的历史没读到:目录打不开')
    expect(empty()?.textContent).toContain('Codex 的历史没读到')
    expect(empty()?.textContent).not.toContain('暂无历史对话')
    expect(host.querySelectorAll('.sidebar__empty')).toHaveLength(1)
  })
})
