// 助理那块原生视图:命令单(M-x、helm)从它里面叫出来、收起之后,键盘得回到它这儿。
// 收单子和助理的退场动画谁先结束不一定,两种次序都要接得住。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BaseWindow } from 'electron'

const h = vi.hoisted(() => ({ focused: 0, shown: false }))
vi.mock('electron', () => ({
  nativeTheme: { shouldUseDarkColors: false },
  WebContentsView: class {
    webContents = {
      id: 5,
      on() {},
      once() {},
      send() {},
      loadFile: async () => {},
      loadURL: async () => {},
      // 对藏着的页面要焦点是白要:键盘哪边都不在。
      focus: () => void (h.shown && h.focused++)
    }
    setBackgroundColor(): void {}
    setBounds(): void {}
    setVisible(v: boolean): void {
      h.shown = v
    }
  }
}))
vi.mock('./store', () => ({ loadState: () => ({ theme: 'light' }) }))

const { ButlerViewManager } = await import('./butler-view')

const win = {
  getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
  contentView: { addChildView() {} },
  on() {},
  webContents: { send() {}, focus() {} }
} as unknown as BaseWindow

describe('命令单从助理里叫出来,收起之后键盘回助理', () => {
  let m: InstanceType<typeof ButlerViewManager>
  /** 主窗口报的那几位(butler-view-ipc.ts 照这样转进来)。`self` = 她自己弹出来的,露面时不抢键盘。 */
  const sync = (open: boolean, leaving: boolean, self = false): void => m.setVisible(open || leaving, { open, focusOnShow: open && !self })
  beforeEach(() => {
    vi.useFakeTimers()
    h.focused = 0
    h.shown = false
    m = new ButlerViewManager()
    m.attach(win)
    m.reportSize({ width: 400, height: 600 })
    sync(true, false, true) // 她自己弹出来的:底下每一次给键盘,都只能是「还给它」给的
    expect(h.focused).toBe(0)
  })
  afterEach(() => vi.useRealTimers())

  it('正摊开着:当场就给', () => {
    m.takeKeyboard()
    expect(h.focused).toBe(1)
  })

  it.each([
    ['退场还没演完就选好了(手快)', false],
    ['已经整个藏起来了', true]
  ])('%s:等它重新露面再给,只给一次', (_, gone) => {
    sync(false, true)
    if (gone) sync(false, false)
    m.takeKeyboard()
    expect(h.focused, '盖着的时候不给').toBe(0)
    sync(true, false, true)
    expect(h.focused).toBe(1)
    m.reportSize({ width: 400, height: 620 })
    expect(h.focused, '之后重算尺寸不再抢一遍').toBe(1)
  })

  it('单子收起后它没有跟着露面:过后她自己弹出来的那次不抢键盘', () => {
    sync(false, true)
    m.takeKeyboard()
    sync(false, false)
    vi.advanceTimersByTime(5_000)
    sync(true, false, true)
    expect(h.focused).toBe(0)
  })
})
