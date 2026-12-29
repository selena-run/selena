// @vitest-environment jsdom
//
// QuestionCard / PermissionCard 的草稿在卸载后还在(2026-11-30):卡在 chat-views 里是 `active && … && <Card/>`,
// 切标签 = 卸载,回来 = 新挂载。草稿存在 overlays.tsx 的模块级 Map 里,按 requestId 隔离。
// 必须真渲染:要钉的正是"卸载→重挂载"这条生命周期,读源码断言不到。
// 写法跟 task-row.test.tsx:不引 @testing-library,直接 react-dom/client。
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { AgentQuestion, PermissionRequest } from '../../shared/agent'

;(window as unknown as { api: unknown }).api = { platform: 'darwin' }
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// jsdom 没有 scrollIntoView;卡挂载时会调。
Element.prototype.scrollIntoView = function () {}
const { QuestionCard, PermissionCard } = await import('./overlays')

const ask = (requestId: string): AgentQuestion =>
  ({
    requestId,
    questions: [
      {
        question: 'MR 基于哪个分支?',
        header: '分支',
        multiSelect: false,
        options: [
          { label: '基于该分支', description: '' },
          { label: '仍基于 master', description: '' }
        ]
      }
    ]
  }) as unknown as AgentQuestion

let host: HTMLDivElement
let root: Root
let answered: Record<string, string> | null
let skipped: boolean

function mount(a: AgentQuestion): void {
  root = createRoot(host)
  act(() => {
    root.render(
      <QuestionCard
        key={a.requestId}
        ask={a}
        onAnswer={(x) => (answered = x)}
        onSkip={() => (skipped = true)}
      />
    )
  })
}
function unmount(): void {
  act(() => root.unmount())
}
const input = (): HTMLInputElement => host.querySelector('.q-option__input') as HTMLInputElement
function type(text: string): void {
  const el = input()
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  act(() => {
    set.call(el, text)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const click = (sel: string, text: string): void => {
  const b = [...host.querySelectorAll<HTMLElement>(sel)].find((x) => x.textContent?.trim() === text)!
  act(() => b.click())
}

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  answered = null
  skipped = false
})
afterEach(() => host.remove())

describe('QuestionCard 草稿跨卸载保留', () => {
  it('「其他」里打的字:卸载再挂载同一 requestId 还在', () => {
    mount(ask('r1'))
    type('基于 fix 分支,先问 qianfeng')
    unmount()
    mount(ask('r1'))
    expect(input().value).toBe('基于 fix 分支,先问 qianfeng')
    unmount()
  })

  it('换了 requestId 是空白卡(不串到别的请求)', () => {
    mount(ask('r2'))
    type('只属于 r2')
    unmount()
    mount(ask('r3'))
    expect(input().value).toBe('')
    unmount()
  })

  it('勾选的选项也保留', () => {
    mount(ask('r4'))
    const radio = host.querySelectorAll<HTMLInputElement>('input[type=radio]')[1]
    act(() => radio.click())
    unmount()
    mount(ask('r4'))
    expect(host.querySelectorAll<HTMLInputElement>('input[type=radio]')[1].checked).toBe(true)
    unmount()
  })

  it('提交后草稿清掉,再挂载同一 requestId 是空白', () => {
    mount(ask('r5'))
    type('答完了')
    click('button', '完成')
    expect(answered).not.toBeNull()
    unmount()
    mount(ask('r5'))
    expect(input().value).toBe('')
    unmount()
  })

  it('跳过后草稿也清掉', () => {
    mount(ask('r6'))
    type('写了又跳过')
    click('button', '跳过')
    expect(skipped).toBe(true)
    unmount()
    mount(ask('r6'))
    expect(input().value).toBe('')
    unmount()
  })
})

// 权限卡「或者,告诉 AI 该怎么做…」那行字,同一个毛病同一种修法。
const perm = (requestId: string): PermissionRequest => ({
  runId: 'run',
  requestId,
  tool: 'Bash',
  title: '运行命令',
  summary: '跑一条命令',
  danger: 'normal',
  technical: 'ls',
  allowAlways: false
})
let permAnswer: { behavior: string; message?: string } | null
function mountPerm(r: PermissionRequest): void {
  root = createRoot(host)
  act(() => {
    root.render(
      <PermissionCard
        key={r.requestId}
        req={r}
        onAnswer={(behavior, message) => (permAnswer = { behavior, message })}
      />
    )
  })
}
const denyInput = (): HTMLInputElement =>
  host.querySelector('input[placeholder="或者,告诉 AI 该怎么做…"]') as HTMLInputElement
function typeDeny(text: string): void {
  const el = denyInput()
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  act(() => {
    set.call(el, text)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('PermissionCard 草稿跨卸载保留', () => {
  beforeEach(() => (permAnswer = null))

  it('打的字:卸载再挂载同一 requestId 还在', () => {
    mountPerm(perm('p1'))
    typeDeny('别删,先备份')
    unmount()
    mountPerm(perm('p1'))
    expect(denyInput().value).toBe('别删,先备份')
    unmount()
  })

  it('换了 requestId 是空的', () => {
    mountPerm(perm('p2'))
    typeDeny('只属于 p2')
    unmount()
    mountPerm(perm('p3'))
    expect(denyInput().value).toBe('')
    unmount()
  })

  it('答掉(任何一颗按钮)后草稿清掉', () => {
    mountPerm(perm('p4'))
    typeDeny('写了但点了允许')
    click('button', '允许')
    expect(permAnswer?.behavior).toBe('allow')
    unmount()
    mountPerm(perm('p4'))
    expect(denyInput().value).toBe('')
    unmount()
  })
})
