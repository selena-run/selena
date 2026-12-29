// @vitest-environment jsdom
//
// ⌘/ 切项目(project-switch.ts)的接线:主进程推来一步,这边挪框还是说一句。
// 「下一个是谁」的算法在 project-strip.test.ts。

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectSwitchSignal } from '../../shared/keybinds'
import type { Project } from '../../shared/project'

let signal: (s: ProjectSwitchSignal) => void = () => {}
;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  shortcuts: { onProjectSwitch: (cb: typeof signal) => ((signal = cb), () => {}) }
}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { useProjectSwitchSignal, useProjectSwitchView } = await import('./project-switch')
const { currentMessage, resetEcho } = await import('./echo')

const project = (id: string): Project => ({ id, name: id, kind: 'project' }) as unknown as Project
let host: HTMLDivElement
let root: Root
const commit = vi.fn()

function Probe({ ids }: { ids: string[] }): React.JSX.Element {
  useProjectSwitchSignal({ pid: 'a', openProjects: ids.map(project), commit })
  return <i>{useProjectSwitchView()?.selectedId ?? ''}</i>
}
const mount = (ids: string[]): void => act(() => root.render(<Probe ids={ids} />))
const step = (): void => act(() => signal({ kind: 'step', delta: 1 }))

beforeEach(() => {
  commit.mockClear()
  resetEcho()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('⌘/ 切项目', () => {
  it.each([[[]], [['a']]])('打开的项目是 %j:没有别的可切,底栏说一句,不画框', (ids) => {
    mount(ids)
    step()
    expect(currentMessage()).toContain('没有别的项目')
    expect(host.textContent).toBe('')
    act(() => signal({ kind: 'commit' }))
    expect(commit).not.toHaveBeenCalled()
  })

  it('两个以上:框挪到下一个,不说话', () => {
    mount(['a', 'b'])
    step()
    expect(host.textContent).toBe('b')
    expect(currentMessage()).toBe('')
  })
})
