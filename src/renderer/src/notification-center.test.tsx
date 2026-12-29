// @vitest-environment jsdom
//
// 🔔 通知中心上的**两条轴**(计划 §2.3)。这一份钉的不是长相,是**哪一下走哪条轴** ——
// 而这两条轴长得几乎一样(都让那一行不再碍眼),错接了不会报错、界面也不塌:
//
//   轴 A 撤展示副本(`onDismissBanner`)—— 删除 / 全部清空走它。**不改事件状态**:
//        你删掉一条「会议要开始了」的记录,会议并不会因此不开。
//   轴 B 进状态机(`onAck`)—— 整行点一下走它。同一件事在别处的出口一起标上。
//
// 接反的后果各是一句人话:
//   · 删除误接 onAck   → 你只是不想看这条记录,秘书那条「需要你关注」却跟着灰了、红点没了,
//                        于是那个会你真的错过。
//   · 整行误接 dismiss → 点了之后横幅撤了,但 ✦ 红点还亮着 —— 用户报的那个 bug 的原样。
//
// 跟着 history-empty.test.tsx 的做法:文件级 jsdom,不引 @testing-library,直接 react-dom/client。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { AppNotification } from '../../shared/store'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// 翻屏那条会带上 ui-shared,它加载期就读 window.api.platform,桥要先立好。
;(window as unknown as { api: unknown }).api = { platform: 'darwin' }

const { NotificationCenter } = await import('./notification-center')
const { kbRef } = await import('./ui-shared')
const { currentMessage } = await import('./echo')
const { fireCancel } = await import('./cancel-stack')
const { defaultKeybindings } = await import('../../shared/store')
kbRef.current = defaultKeybindings('darwin')

const notice = (over: Partial<AppNotification> = {}): AppNotification => ({
  id: `n-${over.key ?? 'x'}`,
  title: '连不上 ops-mcp',
  body: '',
  level: 'warn',
  ts: '2026-09-15T02:00:00.000Z',
  read: false,
  ...over
})

let host: HTMLDivElement
let root: Root
const acked: string[] = []
const dismissed: string[] = []
let list: AppNotification[] = []
const onClose = vi.fn()

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  acked.length = 0
  dismissed.length = 0
  list = []
  onClose.mockClear()
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

async function mount(notices: AppNotification[], liveSrc = new Set<string>()): Promise<void> {
  await act(async () => {
    root.render(
      <NotificationCenter
        notices={notices}
        onNotices={(n) => (list = n)}
        onAck={(k) => acked.push(k)}
        onDismissBanner={(k) => dismissed.push(k)}
        liveSrc={liveSrc}
        onClose={onClose}
      />
    )
    await Promise.resolve()
  })
}

const rows = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('.butler__notice')]
const click = async (el: Element): Promise<void> => {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

describe('轴 B:整行点一下 = 「这件事我回应了」', () => {
  it('★ 点行 ⇒ 走 onAck,不碰 onDismissBanner(后者不改事件状态)', async () => {
    await mount([notice({ key: 'mcp:ops-mcp' })])
    await click(rows()[0])
    expect(acked).toEqual(['mcp:ops-mcp'])
    expect(dismissed).toEqual([])
  })

  it('键盘也要能 ack —— 它是个 role=button,Enter / 空格都算', async () => {
    await mount([notice({ key: 'mcp:ops-mcp' })])
    const row = rows()[0]
    expect(row.getAttribute('role')).toBe('button')
    expect(row.tabIndex).toBe(0)
    for (const key of ['Enter', ' ']) {
      await act(async () => {
        row.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
      })
    }
    expect(acked).toEqual(['mcp:ops-mcp', 'mcp:ops-mcp'])
  })

  // ★ 老存档里的通知(这次改动之前记下的)没有 key。ack 的单位是**事件**,没有事件身份
  //   就无从"标到别处去" —— 假装能点的话,点了什么都不会发生,那比不能点更让人迷惑。
  it('没有 key 的旧通知点不动,也不摆出可点的样子', async () => {
    await mount([notice({ key: undefined })])
    const row = rows()[0]
    expect(row.getAttribute('role')).toBeNull()
    expect(row.className).not.toContain('actionable')
    await click(row)
    expect(acked).toEqual([])
  })

  it('已经 acked 的行不再点得动(也不该再 ack 一遍)', async () => {
    await mount([notice({ key: 'mcp:ops-mcp', acked: true })])
    const row = rows()[0]
    expect(row.className).toContain('is-acked')
    expect(row.className).not.toContain('actionable')
    await click(row)
    expect(acked).toEqual([])
  })
})

describe('轴 A:删除 / 全部清空 —— 回收展示副本,不进状态机', () => {
  // ⚠️⚠️ 整行现在是 ack 按钮,删除 × 在**它里面**。不掐掉冒泡的话按一次删除会先 ack 一遍 ——
  //    而删除刻意不算 ack。这是这个文件最值钱的一条断言:漏掉 stopPropagation 的表现是
  //    "我只是删了条记录,秘书那边也跟着不提醒了"。
  it('★ 点删除 × ⇒ 撤横幅 + 从列表里去掉,**绝不** ack', async () => {
    await mount([notice({ key: 'mcp:ops-mcp' })])
    await click(host.querySelector('.butler__del')!)
    expect(acked).toEqual([])
    expect(dismissed).toEqual(['mcp:ops-mcp'])
    expect(list).toEqual([])
  })

  // 同一个 key 还有别的行挂着,横幅就还有落点,不算孤儿 —— 这时不该撤。
  it('同 key 还剩别的行 ⇒ 只删这一行,横幅留着', async () => {
    const two = [
      { ...notice({ key: 'k' }), id: 'n-1' },
      { ...notice({ key: 'k' }), id: 'n-2' }
    ]
    await mount(two)
    await click(host.querySelectorAll('.butler__del')[0])
    expect(dismissed).toEqual([])
    expect(list.map((n) => n.id)).toEqual(['n-2'])
  })

  it('全部清空 ⇒ 每个 key 各撤一次横幅(否则它们会变成点了跳向空处的孤儿),不 ack', async () => {
    await mount([notice({ key: 'k1' }), { ...notice({ key: 'k2' }), id: 'n-2' }])
    const clear = [...host.querySelectorAll('button')].find((b) => b.textContent === '全部清空')!
    await click(clear)
    expect(dismissed.sort()).toEqual(['k1', 'k2'])
    expect(acked).toEqual([])
    expect(list).toEqual([])
  })

  it('一条都没有时「全部清空」是禁用的', async () => {
    await mount([])
    const clear = [...host.querySelectorAll('button')].find((b) => b.textContent === '全部清空')!
    expect((clear as HTMLButtonElement).disabled).toBe(true)
  })
})

it('⌃V 翻通知这一页 —— 打开时焦点还留在背后的输入框里也一样', async () => {
  const composer = document.createElement('textarea')
  host.before(composer)
  composer.focus()
  await mount([notice({ key: 'k' })])
  const body = host.querySelector<HTMLElement>('.settings__body')!
  Object.defineProperty(body, 'clientHeight', { value: 400, configurable: true })
  composer.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'v', code: 'KeyV', ctrlKey: true, bubbles: true, cancelable: true })
  )
  expect(body.scrollTop).toBeGreaterThan(0)
  composer.remove()
})

describe('q 关掉通知', () => {
  const press = (init: KeyboardEventInit): void => {
    act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
    })
  }
  it('★ 打开时焦点进来(不然 q 打进背后的输入框里),按 q 关', async () => {
    const composer = document.createElement('textarea')
    host.before(composer)
    composer.focus()
    await mount([notice({ key: 'k' })])
    expect(host.contains(document.activeElement), '焦点还在背后').toBe(true)
    press({ key: 'q', ctrlKey: true })
    press({ key: 'q', isComposing: true })
    expect(onClose).not.toHaveBeenCalled()
    press({ key: 'q' })
    expect(onClose).toHaveBeenCalledTimes(1)
    composer.remove()
  })

  it('删掉一条之后焦点还在这块里,q 照样关;焦点已经在别处的不抢', async () => {
    await mount([notice({ key: 'k' }), notice({ key: 'k2' })])
    host.querySelector<HTMLElement>('.butler__del')!.focus()
    await mount([notice({ key: 'k2' })])
    press({ key: 'q' })
    expect(onClose).toHaveBeenCalledTimes(1)
    const mx = document.createElement('input')
    document.body.append(mx)
    mx.focus()
    await mount([])
    expect(document.activeElement).toBe(mx)
    mx.remove()
  })

  it('站在某一条通知上按 q 也关,不算「回应了」', async () => {
    await mount([notice({ key: 'k' })])
    rows()[0].focus()
    press({ key: 'q' })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(acked).toEqual([])
  })
})

describe('键盘:焦点落在一条一条的通知上', () => {
  let kept: AppNotification[]
  let composer: HTMLTextAreaElement
  /** 和 App 一样:改了列表就拿新的重画。 */
  const show = (leaving = false): void => {
    act(() =>
      root.render(
        <NotificationCenter
          notices={kept}
          onNotices={(n) => {
            kept = n
            show(leaving)
          }}
          onAck={(k) => {
            acked.push(k)
            kept = kept.map((n) => (n.key === k ? { ...n, acked: true } : n))
            show(leaving)
          }}
          onDismissBanner={(k) => dismissed.push(k)}
          liveSrc={new Set()}
          leaving={leaving}
          onClose={onClose}
        />
      )
    )
  }
  const press = (key: string, init: KeyboardEventInit = {}): boolean => {
    const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
    act(() => void document.activeElement!.dispatchEvent(e))
    return e.defaultPrevented
  }
  const at = (): string | null => document.activeElement?.querySelector('.butler__notice-title')?.textContent ?? null
  const titles = (): string[] => kept.map((n) => n.title)

  beforeEach(() => {
    composer = document.createElement('textarea')
    host.before(composer)
    composer.focus()
    kept = [notice({ key: 'a', title: '甲' }), notice({ key: undefined, id: 'n-b', title: '乙' }), notice({ key: 'c', title: '丙' })]
  })
  afterEach(() => composer.remove())

  it('★ 打开就停在第一条上;n / p / ⌃N / ⌃P / g / ⇧G 走行,点不动的行也走得到', () => {
    show()
    expect(at()).toBe('甲')
    for (const [key, to, init] of [
      ['n', '乙', {}], ['ArrowDown', '丙', {}], ['n', '丙', {}], ['p', '乙', { ctrlKey: true }], ['g', '甲', {}], ['G', '丙', { shiftKey: true }], ['p', '乙', {}]
    ] as const) {
      expect(press(key, init), key).toBe(true)
      expect(at(), key).toBe(to)
    }
    expect(acked).toEqual([])
  })

  it('★ ⏎ 只确认一次,光标不动;确认不了的说一声', () => {
    show()
    press('Enter')
    expect([acked, at()]).toEqual([['a'], '甲'])
    press('Enter')
    expect(acked).toEqual(['a'])
    expect(currentMessage()).toContain('已经确认过')
    press('n')
    press('Enter')
    expect(acked).toEqual(['a'])
    expect(currentMessage()).toContain('不用确认')
  })

  it('★ d 删这条:撤横幅、不算确认,光标落到顶上来的那条;删光了焦点还在这块里', () => {
    show()
    press('n')
    press('d')
    expect([titles(), at()]).toEqual([['甲', '丙'], '丙'])
    press('d')
    expect([titles(), at()]).toEqual([['甲'], '甲'])
    press('d')
    expect([dismissed, acked]).toEqual([['c', 'a'], []])
    expect(host.contains(document.activeElement)).toBe(true)
    press('d')
    expect(currentMessage()).toContain('先走到一条通知上')
    press('q')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('★ u 把刚删的放回原位,光标停在它上面;只放得回一次', () => {
    show()
    press('n')
    press('d')
    press('u')
    expect([titles(), at()]).toEqual([['甲', '乙', '丙'], '乙'])
    press('u')
    expect(titles()).toEqual(['甲', '乙', '丙'])
    expect(currentMessage()).toContain('没有刚删掉的')
  })

  it('焦点在按钮上时 ⏎ 是在按它', () => {
    show()
    host.querySelector<HTMLElement>('.butler__del')!.focus()
    expect(press('Enter')).toBe(false)
    expect(acked).toEqual([])
  })

  it('★ Esc 关;开始收起的那一拍焦点就还给来处,正在淡出的这块不再接键;淡出途中又打开,焦点再进来', () => {
    show()
    expect(fireCancel()).toBe(true)
    expect(onClose).toHaveBeenCalledTimes(1)
    show(true)
    expect(document.activeElement).toBe(composer)
    expect(fireCancel()).toBe(false)
    show(false)
    expect(at()).toBe('甲')
  })

  it('组字中的 d 不算', () => {
    show()
    expect(press('d', { isComposing: true })).toBe(false)
    expect(titles()).toHaveLength(3)
  })
})
