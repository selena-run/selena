// window-active.ts:窗口这一层的前台 / 后台推给主渲染层。真 Electron 里的接线由
// e2e/prompt-banner-probe.mjs 的 UB7 / UB8 钉(焦点在子 view 里不叫、转后台时补叫)。

import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { CH } from '../shared/api/channels'
import { wireWindowActive } from './window-active'

function rig(focused = false) {
  const win = Object.assign(new EventEmitter(), { focusedNow: focused, isFocused: () => win.focusedNow })
  const sent: unknown[][] = []
  const wc = Object.assign(new EventEmitter(), {
    destroyed: false,
    isDestroyed: () => wc.destroyed,
    send: (...args: unknown[]) => void sent.push(args)
  })
  wireWindowActive(win, wc)
  return { win, wc, sent }
}

describe('wireWindowActive', () => {
  it('focus → true;blur / hide / minimize 三条都推 false(哪条漏了都会把横幅压掉)', () => {
    const { win, sent } = rig()
    win.emit('focus')
    win.emit('blur')
    win.emit('focus')
    win.emit('hide')
    win.emit('focus')
    win.emit('minimize')
    expect(sent).toEqual([
      [CH.notify.windowActive, true],
      [CH.notify.windowActive, false],
      [CH.notify.windowActive, true],
      [CH.notify.windowActive, false],
      [CH.notify.windowActive, true],
      [CH.notify.windowActive, false]
    ])
  })

  it('页面每次载入完补推一次当时的状态(重载后的新页面不补就一直不知道)', () => {
    const { win, wc, sent } = rig(true)
    wc.emit('did-finish-load')
    win.focusedNow = false
    wc.emit('did-finish-load')
    expect(sent).toEqual([
      [CH.notify.windowActive, true],
      [CH.notify.windowActive, false]
    ])
  })

  it('页面已经销毁就不推(关窗那一刻的 blur 不该抛)', () => {
    const { win, wc, sent } = rig()
    wc.destroyed = true
    expect(() => win.emit('blur')).not.toThrow()
    expect(sent).toEqual([])
  })
})
