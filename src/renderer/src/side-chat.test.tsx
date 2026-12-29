// @vitest-environment jsdom
//
// 「岔开问一句」面板(side-chat.tsx + side-chat-store.ts)。纯逻辑在 side-chat-model.test.ts,
// 这里只钉**挂载时序**那几件纯逻辑测不到的事:
//   ① StrictMode(dev 构建)下"卸载 → 立刻重挂"那一下:带着一句打开时只问**一次**,不被取消;
//   ② 人真关掉(closeSide)时还在路上的那一问会被取消,带的是同一个 reqId;
//   ⑥ **卸载不是关掉**:切项目 / 常驻名额淘汰会卸载输入区,面板、问答、在路上的那一问都得留着,
//      卸载期间回来的答案也得落地(2026-11-23 用户实测:切项目回来面板没了、那一问被取消);
//   ③ Esc 只在焦点就在面板里时才收它 —— 焦点在主输入框时那一记 Esc 归原来的主人;
//   ④ 续问带上之前答上来的那几轮;
//   ⑤ 上一问还在路上时又 `/btw` 了一句,那句落进面板的输入框,不凭空消失。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { resetCancelStack } from './cancel-stack'
import type { SideAnswer, SideQaTurn } from '../../shared/agent'

type Call = { tabId: string; reqId: string; q: string; history: SideQaTurn[]; resolve: (r: SideAnswer) => void }
let calls: Call[] = []
let cancels: Array<{ tabId: string; reqId: string }> = []

vi.hoisted(() => {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = { platform: 'darwin' }
})

const { SideChat } = await import('./side-chat')
const { closeSide, getSide, openSide, resetSideStore } = await import('./side-chat-store')

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  calls = []
  cancels = []
  resetSideStore()
  ;(window as unknown as { api: unknown }).api = {
    platform: 'darwin',
    agent: {
      sideQuestion: (tabId: string, reqId: string, q: string, history: SideQaTurn[]) =>
        new Promise<SideAnswer>((resolve) => calls.push({ tabId, reqId, q, history, resolve })),
      sideCancel: (tabId: string, reqId: string) => {
        cancels.push({ tabId, reqId })
        return Promise.resolve()
      }
    }
  }
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(async () => {
  act(() => root.unmount())
  await new Promise<void>((r) => setTimeout(r, 0))
  host.remove()
  resetCancelStack()
})

const tick = (): Promise<void> => act(() => new Promise<void>((r) => setTimeout(r, 0)))

/** 和 Composer 一样:面板开着(store 里有这一格)才挂 SideChat。 */
function render(onClose = vi.fn(), strict = true): typeof onClose {
  const el = getSide('t1') ? (
    <SideChat tabId="t1" active onClose={onClose} renderAnswer={(t) => <p className="ans">{t}</p>} />
  ) : null
  act(() => root.render(strict ? <StrictMode>{el}</StrictMode> : el))
  return onClose
}

/** 打开(或开着时再 `/btw` 一句)并渲染。 */
function open(q: string, onClose = vi.fn()): typeof onClose {
  act(() => openSide('t1', q))
  return render(onClose)
}

/** 模拟切项目:整个输入区(连同面板)被摘掉。 */
function unmountComposer(): void {
  act(() => root.render(<StrictMode>{null}</StrictMode>))
}

const input = (): HTMLTextAreaElement => host.querySelector('.sidechat__input') as HTMLTextAreaElement

function typeAndEnter(text: string): void {
  const ta = input()
  act(() => {
    // React 受控组件:走原生 setter + input 事件,onChange 才收得到。
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(ta, text)
    ta.dispatchEvent(new Event('input', { bubbles: true }))
  })
  act(() => {
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
}

describe('SideChat', () => {
  it('① StrictMode 下带着一句打开:只问一次,答案落地,没有被假卸载取消', async () => {
    open('这个函数干嘛的')
    await tick()
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ tabId: 't1', q: '这个函数干嘛的', history: [] })
    expect(cancels).toEqual([])
    // StrictMode 第二遍要是没被挡住,那一问会因为"上一问还在路上"落进输入框 —— 一句话出现两次。
    expect(input().value).toBe('')
    await act(async () => calls[0].resolve({ ok: true, text: '它算哈希', synthetic: false }))
    expect(host.querySelector('.ans')?.textContent).toBe('它算哈希')
    expect(host.querySelector('.sidechat__wait')).toBeNull()
  })

  it('② 人关掉(closeSide)时还在路上的那一问被取消,reqId 对得上;面板清空', async () => {
    open('问')
    await tick()
    expect(calls).toHaveLength(1)
    act(() => closeSide('t1'))
    render()
    expect(cancels).toEqual([{ tabId: 't1', reqId: calls[0].reqId }])
    expect(host.querySelector('.sidechat')).toBeNull()
    // 关了之后迟到的回话不复活面板。
    await act(async () => calls[0].resolve({ ok: true, text: '迟到', synthetic: false }))
    expect(getSide('t1')).toBeNull()
  })

  it('②b 已经答完再关:不发多余的取消', async () => {
    open('问')
    await tick()
    await act(async () => calls[0].resolve({ ok: true, text: 'A', synthetic: false }))
    act(() => closeSide('t1'))
    await tick()
    expect(cancels).toEqual([])
  })

  it('⑥ 卸载(切项目)不是关掉:在路上的那一问不取消,卸载期间到的答案切回来看得见', async () => {
    open('第一问')
    await tick()
    await act(async () => calls[0].resolve({ ok: true, text: '第一答', synthetic: false }))
    typeAndEnter('第二问')
    await tick()
    expect(calls).toHaveLength(2)

    unmountComposer()
    await tick()
    expect(cancels).toEqual([])
    // 答案在"人在别的项目里"的时候回来。
    await act(async () => calls[1].resolve({ ok: true, text: '第二答', synthetic: false }))

    render()
    await tick()
    expect([...host.querySelectorAll('.sidechat__q')].map((e) => e.textContent)).toEqual(['第一问', '第二问'])
    expect([...host.querySelectorAll('.ans')].map((e) => e.textContent)).toEqual(['第一答', '第二答'])
    // 重挂不把 seed 那句再问一遍。
    expect(calls).toHaveLength(2)
    expect(cancels).toEqual([])
  })

  it('⑥b 卸载时还在答:切回来仍显示「在想…」,答案到了照常落;面板里没发的字也还在', async () => {
    open('问')
    await tick()
    const ta = input()
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(ta, '还没发的')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })
    unmountComposer()
    await tick()
    render()
    expect(host.querySelector('.sidechat__wait')).not.toBeNull()
    expect(input().value).toBe('还没发的')
    await act(async () => calls[0].resolve({ ok: true, text: '答', synthetic: false }))
    expect(host.querySelector('.ans')?.textContent).toBe('答')
    expect(cancels).toEqual([])
  })

  it('⑥c 重挂不抢焦点:人正在主输入框里打字', async () => {
    const outside = document.createElement('textarea')
    document.body.appendChild(outside)
    open('')
    await tick()
    expect(document.activeElement).toBe(input())
    unmountComposer()
    outside.focus()
    render()
    await tick()
    expect(document.activeElement).toBe(outside)
    outside.remove()
  })

  it('③ Esc:焦点在面板里 → 收起;焦点在外面 → 不归它管', async () => {
    const outside = document.createElement('textarea')
    document.body.appendChild(outside)
    const onClose = open('')
    await tick()
    outside.focus()
    act(() => {
      outside.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(onClose).not.toHaveBeenCalled()
    input().focus()
    act(() => {
      input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(onClose).toHaveBeenCalledTimes(1)
    outside.remove()
  })

  it('③b 空着打开时光标落在面板的输入框里', async () => {
    open('')
    await tick()
    expect(document.activeElement).toBe(input())
    expect(calls).toHaveLength(0)
  })

  it('④ 续问带上之前答上来的那一轮;失败的那轮不带', async () => {
    open('第一问')
    await tick()
    await act(async () => calls[0].resolve({ ok: true, text: '第一答', synthetic: false }))
    typeAndEnter('第二问')
    await tick()
    expect(calls).toHaveLength(2)
    expect(calls[1].history).toEqual([{ question: '第一问', response: '第一答' }])
    await act(async () => calls[1].resolve({ ok: false, error: '断了' }))
    expect(host.querySelector('.sidechat__err')?.textContent).toBe('断了')
    typeAndEnter('第三问')
    await tick()
    expect(calls[2].history).toEqual([{ question: '第一问', response: '第一答' }])
    expect(input().value).toBe('')
  })

  it('④b 还在答时回车不发第二问,打的字留在框里', async () => {
    open('第一问')
    await tick()
    typeAndEnter('急着问')
    await tick()
    expect(calls).toHaveLength(1)
    expect(input().value).toBe('急着问')
  })

  it('④c 同一拍里连按两次回车(按键连发):只发一问', async () => {
    open('')
    await tick()
    const ta = input()
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(ta, '问')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })
    // 两记回车放在**同一个** act 里:中间不重渲染,turns 还是旧的 —— 只有同步记账的 pendingId 挡得住。
    act(() => {
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    await tick()
    expect(calls).toHaveLength(1)
  })

  it('⑤ 上一问还在路上又 /btw 了一句:那句落进输入框,没丢', async () => {
    open('第一问')
    await tick()
    open('第二句')
    await tick()
    expect(calls).toHaveLength(1)
    expect(input().value).toBe('第二句')
  })

  it('取消按钮:发的是那一问的 reqId', async () => {
    open('问')
    await tick()
    const btn = host.querySelector('.sidechat__cancel') as HTMLButtonElement
    act(() => btn.click())
    expect(cancels).toEqual([{ tabId: 't1', reqId: calls[0].reqId }])
    await act(async () => calls[0].resolve({ ok: false, error: '已取消。', cancelled: true }))
    expect(host.querySelector('.sidechat__meta')?.textContent).toBe('已取消。')
    expect(host.querySelector('.sidechat__err')).toBeNull()
  })
})
