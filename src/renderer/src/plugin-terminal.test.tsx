// @vitest-environment jsdom
//
// 终端浮层的「只起一次」和结束那句话。主进程对同一个 termId 的第二次 start 回 false,
// 所以多发一次就会在跑得好好的终端下面写出「终端没能起来」。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80
    rows = 24
    options = {}
    loadAddon(): void {}
    open(): void {}
    write(): void {}
    onData(): void {}
    attachCustomKeyEventHandler(): void {}
    focus(): void {}
    dispose(): void {}
  }
}))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit(): void {} } }))
vi.mock('@xterm/xterm/css/xterm.css', () => ({}))

import { PluginTerminalHost } from './plugin-terminal'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const VIEW = { termId: 'plugin-term:', plugin: '', owner: 'Selena', title: '登录 Codex' }
let host: HTMLDivElement
let root: Root
let exitCbs: Set<(id: string, code: number) => void>
let start: ReturnType<typeof vi.fn>

beforeEach(() => {
  exitCbs = new Set()
  let started = false
  // 和 main/plugins/terminal.ts 的 attach 同一个约定:第一次 true,之后 false。
  start = vi.fn(async () => (started ? false : (started = true)))
  vi.stubGlobal('ResizeObserver', class { observe(): void {} disconnect(): void {} })
  ;(window as unknown as { api: unknown }).api = {
    plugins: {
      onTerminalOpen: () => () => {},
      onTerminalDismissed: () => () => {},
      terminalPending: async () => [VIEW],
      terminalStart: start,
      terminalClose: () => {}
    },
    terminal: {
      onData: () => () => {},
      onExit: (cb: (id: string, code: number) => void) => {
        exitCbs.add(cb)
        return () => exitCbs.delete(cb)
      },
      write: () => {},
      resize: () => {}
    }
  }
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

async function mount(): Promise<void> {
  await act(async () => root.render(<StrictMode><PluginTerminalHost /></StrictMode>))
  await vi.waitFor(() => expect(start).toHaveBeenCalled())
  await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
}

describe('终端浮层', () => {
  it('StrictMode 挂-拆-挂:只 start 一次,不报「没能起来」', async () => {
    await mount()
    expect(start).toHaveBeenCalledTimes(1)
    expect(host.textContent).not.toContain('终端没能起来')
  })

  it('真起不来时照样报', async () => {
    start.mockImplementation(async () => false)
    await mount()
    expect(host.textContent).toContain('终端没能起来')
  })

  it('退出码 0 不用报错的样式,非 0 才用', async () => {
    await mount()
    act(() => exitCbs.forEach((cb) => cb(VIEW.termId, 0)))
    expect(host.querySelector('[data-plugin-terminal-exit="0"]')?.className).toBe('perm-card__intro')
    act(() => exitCbs.forEach((cb) => cb(VIEW.termId, 1)))
    expect(host.querySelector('[data-plugin-terminal-exit="1"]')?.className).toBe('perm-card__flag')
  })
})
