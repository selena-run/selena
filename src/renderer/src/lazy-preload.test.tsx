// @vitest-environment jsdom
import { Suspense, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { lazyWithPreload } from './lazy-preload'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const Page = ({ n }: { n: number }): React.JSX.Element => <p>正文{n}</p>
let root: Root
const mount = (C: React.ComponentType<{ n: number }>): string => {
  const host = document.createElement('div')
  root = createRoot(host)
  act(() => flushSync(() => root.render(<Suspense fallback="占位">{<C n={1} />}</Suspense>)))
  return host.textContent ?? ''
}
afterEach(() => act(() => root.unmount()))

describe('lazyWithPreload', () => {
  it('★ 预取到手之后首次渲染直接是正文,一拍占位都没有', async () => {
    const load = vi.fn(async () => ({ default: Page }))
    const C = lazyWithPreload(load)
    await C.preload()
    await C.preload()
    expect(mount(C)).toBe('正文1')
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('没预取:照常走占位', () => {
    expect(mount(lazyWithPreload(async () => ({ default: Page })))).toBe('占位')
  })

  it('预取失败不抛,渲染时重取', async () => {
    const load = vi.fn(async () => ({ default: Page }))
    load.mockRejectedValueOnce(new Error('断'))
    const C = lazyWithPreload(load)
    await expect(C.preload()).resolves.toBeUndefined()
    mount(C)
    expect(load).toHaveBeenCalledTimes(2)
  })
})
