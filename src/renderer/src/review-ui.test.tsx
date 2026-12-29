// @vitest-environment jsdom
//
// 「在 diff 上逐行评论,攒一批一次发回」的界面那一半(数据层在 review-comments.test.ts)。钉的是:
//   ① 「这一轮的改动」弹窗里点 + → 就地开框 → Enter 落进**这条会话**的篮子,行号 / 引用 / 锚点都对;
//   ② ⇧ 点另一行 = 选一段;区间里有新版行就按新版报,删掉的行照样进引用;
//   ③ 键位跟输入框一套:⌘⏎ 只换行、⌘⇧⏎ 添加并发出(发出去的是整篮,弹窗跟着收);
//   ④ Esc 先收编辑框,不连弹窗一起关(INLINE 先于 OVERLAY);
//   ⑤ 时间线 Edit 卡:没有行号栏、评论只带路径;没有会话(权限卡)就根本没有 +;
//   ⑥ 有框开着 / 有评论挂着时让外层 ClampBody 别裁(登记一次、撤一次);
//   ⑦ 输入框上方那条篮子:计数、展开、逐条删、清空、现在就发。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { fireCancel, resetCancelStack } from './cancel-stack'
import type { GitCommitDetail, GitCommitFile } from '../../shared/git'
import type { GitDiffFile } from '../../shared/git-diff'

vi.hoisted(() => {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = { platform: 'darwin' }
})

const { TurnDiffModal } = await import('./turn-diff')
const { DiffCard, diffLines } = await import('./ui-shared')
const { ClampHoldCtx, ReviewBasketBar, ReviewKeyCtx, ReviewSendCtx } = await import('./review-ui')
const { addComment, getComments, resetReviewComments } = await import('./review-comments')

let host: HTMLDivElement
let root: Root
let closed = 0
let sent: string[] = []

const diffOf = (path: string): GitDiffFile => ({
  ok: true,
  path,
  side: 'commit',
  fileHeader: '',
  token: `tok-${path}`,
  hunks: [
    {
      header: '@@ -1 +1 @@',
      oldStart: 1,
      oldCount: 1,
      newStart: 1,
      newCount: 1,
      lines: [
        { kind: '-', text: 'old' },
        { kind: '+', text: 'NEW_A' }
      ]
    },
    {
      header: '@@ -20,2 +20,2 @@',
      oldStart: 20,
      oldCount: 2,
      newStart: 20,
      newCount: 2,
      lines: [
        { kind: ' ', text: 'ctx' },
        { kind: '-', text: 'gone' },
        { kind: '+', text: 'NEW_B' }
      ]
    }
  ]
})

beforeEach(() => {
  closed = 0
  sent = []
  const files: GitCommitFile[] = [{ path: 'src/a.ts', status: 'M' }]
  ;(window as unknown as { api: unknown }).api = {
    platform: 'darwin',
    git: {
      turnPair: () => Promise.resolve({ ok: true, hash: 'P'.repeat(40) }),
      commitDetail: (hash: string): Promise<GitCommitDetail> =>
        Promise.resolve({ hash, parents: [], author: '', email: '', date: 0, message: '', files }),
      commitDiff: (_h: string, path: string) => Promise.resolve(diffOf(path)),
      commitApply: () => Promise.resolve({ ok: true, error: '', added: 0, removed: 0 })
    }
  }
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  resetCancelStack()
  resetReviewComments()
})

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await act(() => new Promise<void>((r) => setTimeout(r, 0)))
}

function withReview(node: ReactNode, key = 't1', send: ((k: string) => void) | null = (k) => sent.push(k)): ReactNode {
  return (
    <ReviewKeyCtx.Provider value={key}>
      <ReviewSendCtx.Provider value={send}>{node}</ReviewSendCtx.Provider>
    </ReviewKeyCtx.Provider>
  )
}

async function openModal(key = 't1'): Promise<void> {
  act(() =>
    root.render(
      withReview(
        <TurnDiffModal
          from={'a'.repeat(40)}
          to={'b'.repeat(40)}
          skipped={0}
          projectId="pX"
          onClose={() => closed++}
          onOpenFile={() => {}}
        />,
        key
      )
    )
  )
  await settle()
}

const rows = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('.diffrow')]
const rowWith = (text: string): HTMLElement => {
  const r = rows().find((x) => x.querySelector('.diffrow__text')?.textContent === text)
  if (!r) throw new Error(`没有「${text}」这一行`)
  return r
}
const plusOf = (text: string): HTMLButtonElement => rowWith(text).querySelector<HTMLButtonElement>('.diffrow__plus')!
const clickPlus = (text: string, shift = false): void => {
  act(() => {
    plusOf(text).dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: shift }))
  })
}
const editor = (): HTMLTextAreaElement | null => host.querySelector<HTMLTextAreaElement>('.rvedit__input')
/** 受控 textarea 打字:走原生 setter,React 才认得这次 input。 */
const type = (el: HTMLTextAreaElement, value: string): void => {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const key = (el: HTMLElement, init: KeyboardEventInit): void => {
  act(() => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init }))
  })
}
const btn = (scope: ParentNode, text: string): HTMLButtonElement => {
  const b = [...scope.querySelectorAll<HTMLButtonElement>('button')].find((x) => x.textContent?.trim() === text)
  if (!b) throw new Error(`没有「${text}」按钮;有的是:${[...scope.querySelectorAll('button')].map((x) => x.textContent).join(' / ')}`)
  return b
}

describe('改动弹窗里的逐行评论', () => {
  it('① 点 + 就地开框,Enter 落进这条会话的篮子;行号 / 引用 / 锚点都对,卡片画在那一行底下', async () => {
    await openModal()
    // 行号栏:新增 / 未变取新版,删掉的取旧版
    expect(rowWith('NEW_A').querySelector('.diffrow__num')?.textContent).toBe('1')
    expect(rowWith('gone').querySelector('.diffrow__num')?.textContent).toBe('21')
    expect(rowWith('NEW_B').querySelector('.diffrow__num')?.textContent).toBe('21')

    clickPlus('NEW_B')
    expect(rowWith('NEW_B').classList.contains('is-picked')).toBe(true)
    expect(host.querySelector('.rvedit__where')?.textContent).toContain('src/a.ts:21')
    expect(document.activeElement).toBe(editor())
    type(editor()!, '  改成常量  ')
    key(editor()!, {})
    expect(editor()).toBeNull()
    expect(getComments('t1')).toEqual([
      expect.objectContaining({
        source: 'diff',
        path: 'src/a.ts',
        line: 21,
        side: 'new',
        quote: '+ NEW_B',
        text: '改成常量',
        anchor: 'turn:src/a.ts#1:2-2'
      })
    ])
    // 卡片紧跟在被评的那一行后面,行带上「有评论」的标记
    const row = rowWith('NEW_B')
    expect(row.classList.contains('is-commented')).toBe(true)
    expect(row.nextElementSibling?.classList.contains('rvcard')).toBe(true)
    expect(row.nextElementSibling?.textContent).toContain('改成常量')
    // 底边那条:数的是整篮
    expect(host.querySelector('.turndiff__footcount')?.textContent).toBe('1 条评论待发')
  })

  it('② ⇧ 点另一行的 + = 选一段;有新版行就按新版报,删掉的那行照样进引用', async () => {
    await openModal()
    clickPlus('ctx')
    clickPlus('NEW_B', true)
    expect(rows().filter((r) => r.classList.contains('is-picked'))).toHaveLength(3)
    expect(host.querySelector('.rvedit__where')?.textContent).toContain('src/a.ts:20-21')
    type(editor()!, '这一段')
    key(editor()!, {})
    expect(getComments('t1')[0]).toMatchObject({ line: 20, endLine: 21, side: 'new', quote: '  ctx\n- gone\n+ NEW_B' })

    // 只评一行删掉的:报旧版行号,明说已删
    clickPlus('old')
    expect(host.querySelector('.rvedit__where')?.textContent).toContain('src/a.ts(旧版第 1 行,已删)')
  })

  it('③ ⌘⏎ 只换行不提交;⌘⇧⏎ 添加并把整篮发出去,弹窗跟着收', async () => {
    addComment('t1', { source: 'diff', path: 'x.ts', quote: '', text: '早先在时间线上留的' })
    await openModal()
    clickPlus('NEW_A')
    type(editor()!, '第一行')
    editor()!.selectionStart = editor()!.selectionEnd = 3
    key(editor()!, { metaKey: true })
    expect(editor()?.value).toBe('第一行\n')
    expect(getComments('t1')).toHaveLength(1)

    key(editor()!, { metaKey: true, shiftKey: true })
    expect(getComments('t1').map((c) => c.text)).toEqual(['早先在时间线上留的', '第一行'])
    expect(sent).toEqual(['t1'])
    expect(closed).toBe(1)
  })

  it('空内容不提交;底边「发给 AI」发的也是整篮', async () => {
    await openModal()
    clickPlus('NEW_A')
    key(editor()!, {})
    expect(editor()).not.toBeNull()
    expect(getComments('t1')).toHaveLength(0)
    expect(btn(host, '添加评论').disabled).toBe(true)
    type(editor()!, 'x')
    act(() => btn(host, '添加评论').click())
    act(() => btn(host.querySelector('.turndiff__foot')!, '发给 AI').click())
    expect(sent).toEqual(['t1'])
    expect(closed).toBe(1)
  })

  it('④ Esc 先收编辑框,弹窗还在;再按一次才关弹窗', async () => {
    await openModal()
    clickPlus('NEW_A')
    expect(editor()).not.toBeNull()
    act(() => {
      fireCancel()
    })
    expect(editor()).toBeNull()
    expect(closed).toBe(0)
    act(() => {
      fireCancel()
    })
    expect(closed).toBe(1)
  })

  it('改 / 删:卡片上的两颗按钮', async () => {
    await openModal()
    clickPlus('NEW_A')
    type(editor()!, '一')
    key(editor()!, {})
    act(() => btn(host.querySelector('.rvcard')!, '改').click())
    expect(editor()?.value).toBe('一')
    type(editor()!, '一改')
    act(() => btn(host, '保存').click())
    expect(getComments('t1')[0].text).toBe('一改')
    act(() => host.querySelector<HTMLButtonElement>('.rvcard [aria-label="删除这条评论"]')!.click())
    expect(getComments('t1')).toHaveLength(0)
    expect(host.querySelector('.turndiff__foot')).toBeNull()
  })

  it('没有会话(ReviewKeyCtx 为空)⇒ 一颗 + 都没有、也没有行号栏以外的变化', async () => {
    await openModal('')
    expect(rows().length).toBeGreaterThan(0)
    expect(host.querySelector('.diffrow__plus')).toBeNull()
    expect(host.querySelector('.turndiff__foot')).toBeNull()
  })
})

describe('时间线 Edit 卡(DiffCard)', () => {
  const hunks = [diffLines('a\nb\nc\n', 'a\nB\nc\n')]

  it('⑤ 没有行号栏;评论只带路径 + 引用,锚点挂在工具调用上', () => {
    act(() => root.render(withReview(<DiffCard hunks={hunks} review={{ anchorBase: 'tool:tu1', path: '/abs/a.ts' }} />)))
    expect(host.querySelector('.diffrow__num')).toBeNull()
    clickPlus('B')
    expect(host.querySelector('.rvedit__where')?.textContent).toContain('/abs/a.ts')
    type(editor()!, '为什么大写')
    key(editor()!, {})
    const c = getComments('t1')[0]
    expect(c).toMatchObject({ path: '/abs/a.ts', quote: '+ B', anchor: 'tool:tu1#0:' + c.anchor!.split(':').pop() })
    expect(c.line).toBeUndefined()
  })

  it('权限卡那种不传 review 的 ⇒ 普通行,没有 +', () => {
    act(() => root.render(withReview(<DiffCard hunks={hunks} />)))
    expect(host.querySelector('.diffrow__plus')).toBeNull()
  })

  it('⑥ 开着框 / 挂着评论时登记一次「别裁」,都没了才撤', () => {
    let held = 0
    const acquire = (): (() => void) => {
      held++
      return () => held--
    }
    act(() =>
      root.render(
        withReview(
          <ClampHoldCtx.Provider value={acquire}>
            <DiffCard hunks={hunks} review={{ anchorBase: 'tool:tu1', path: 'a.ts' }} />
          </ClampHoldCtx.Provider>
        )
      )
    )
    expect(held).toBe(0)
    clickPlus('B')
    expect(held).toBe(1)
    type(editor()!, 'x')
    key(editor()!, {})
    expect(held).toBe(1) // 框收了,但评论挂着 —— 卡片还在那一行底下,不能被裁掉
    act(() => host.querySelector<HTMLButtonElement>('.rvcard [aria-label="删除这条评论"]')!.click())
    expect(held).toBe(0)
  })
})

describe('⑦ 输入框上方的评论条', () => {
  it('篮子空就不画;有了就数、能展开、逐条删、清空、现在就发', () => {
    let now = 0
    act(() => root.render(<ReviewBasketBar storeKey="t1" onSendNow={() => now++} />))
    expect(host.querySelector('.rvbasket')).toBeNull()
    act(() => {
      addComment('t1', { source: 'diff', path: 'a.ts', line: 3, side: 'new', quote: '', text: '一' })
      addComment('t1', { source: 'plan', section: '## 步骤', quote: '', text: '二' })
    })
    expect(host.querySelector('.rvbasket__count')?.textContent).toBe('2 条评论')
    expect(host.querySelector('.rvbasket__list')).toBeNull()
    act(() => host.querySelector<HTMLButtonElement>('.rvbasket__toggle')!.click())
    expect([...host.querySelectorAll('.rvbasket__where')].map((x) => x.textContent)).toEqual(['a.ts:3', '方案 · ## 步骤'])
    act(() => host.querySelector<HTMLButtonElement>('.rvbasket__item [aria-label="删除这条评论"]')!.click())
    expect(getComments('t1').map((c) => c.text)).toEqual(['二'])
    act(() => btn(host, '现在就发').click())
    expect(now).toBe(1)
    act(() => btn(host, '清空').click())
    expect(getComments('t1')).toHaveLength(0)
    expect(host.querySelector('.rvbasket')).toBeNull()
  })
})
