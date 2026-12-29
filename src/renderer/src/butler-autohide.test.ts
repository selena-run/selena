import { describe, it, expect } from 'vitest'
import { autoHideTick, type AutoHideState } from './butler-autohide'

/**
 * 自动收起的六个闸门。
 *
 * 全部钉在纯判定 `autoHideTick` 上 —— 那儿是唯一有判断的地方(hook 只是"挂一口钟 + 转发事件")。
 * 每条 it 的名字写的是**它挡住的那种误伤**,不是它测的那个布尔值:这几条闸门单看代码都像多余的,
 * 只有"少了它会怎样"能拦住下一个人顺手删掉一条。
 */

const BASE: AutoHideState = {
  seconds: 10,
  open: true,
  selfOpened: true,
  busy: false,
  hold: false,
  pointerInside: false,
  windowFocused: true
}

/** 到点了那一刻(比阈值多 1ms)。 */
const DUE = 10_001
/** 还差一点。 */
const NOT_YET = 9_000

describe('autoHideTick', () => {
  it('①「她自弹的那次」到点了就收', () => {
    expect(autoHideTick(BASE, DUE)).toBe('hide')
    expect(autoHideTick(BASE, NOT_YET)).toBe('wait')
  })

  it('① 你自己点头像叫她出来的那次**永不**自动收 —— 那时你在读简报/翻待办,焦点本来就不在她身上', () => {
    expect(autoHideTick({ ...BASE, selfOpened: false }, DUE)).toBe('reset')
    expect(autoHideTick({ ...BASE, selfOpened: false }, 10 * 60_000)).toBe('reset')
  })

  it('③ 她还在说话时不收 —— 否则等于把她的输出藏起来', () => {
    expect(autoHideTick({ ...BASE, busy: true }, DUE)).toBe('reset')
  })

  it('④ 你输入框里有字 / 语音在录时不收(hold)', () => {
    expect(autoHideTick({ ...BASE, hold: true }, DUE)).toBe('reset')
  })

  it('② 鼠标停在面板上时不收 —— 用鼠标读一行字、划词复制草稿都不产生焦点', () => {
    expect(autoHideTick({ ...BASE, pointerInside: true }, DUE)).toBe('reset')
  })

  it('⑤ 窗口不在最前面时**暂停而不是收起**(2026-08-21 用户否掉了"照样计时")', () => {
    // 他切走处理第一条提醒时收起来,回来只剩一个角标数字、第二条的内容看不见 —— 极易忘掉。
    expect(autoHideTick({ ...BASE, windowFocused: false }, DUE)).toBe('reset')
  })

  it('⑤ 暂停的口径是**续命**,所以回到窗口后是重新数完整一轮(不是接着走)', () => {
    // 'reset' 的语义就是把"上次活跃"推到现在 —— 失焦期间每一跳都 reset,于是回来那一刻
    // 空闲时长归零。这条断言的是判定的**返回值选择**:如果哪天有人把它改成 'wait'
    // (= 冻结剩余时间),回来后可能一两秒就滑走,而那正是用户不想要的。
    expect(autoHideTick({ ...BASE, windowFocused: false }, DUE)).toBe('reset')
    expect(autoHideTick({ ...BASE, windowFocused: false }, NOT_YET)).toBe('reset')
  })

  it('模态/标题栏下拉盖住她时(open 为假)也是暂停 —— 那会儿她是 display:none,收了你根本没看见', () => {
    expect(autoHideTick({ ...BASE, open: false }, DUE)).toBe('reset')
  })

  it('0 = 不自动收(和「需要你关注」那三个阈值同口径)', () => {
    expect(autoHideTick({ ...BASE, seconds: 0 }, DUE)).toBe('reset')
    expect(autoHideTick({ ...BASE, seconds: 0 }, 60 * 60_000)).toBe('reset')
  })

  it('负数/NaN 也当"关" —— 兜底那层夹过了,但这儿不许再信它一次', () => {
    expect(autoHideTick({ ...BASE, seconds: -5 }, DUE)).toBe('reset')
    expect(autoHideTick({ ...BASE, seconds: Number.NaN }, DUE)).toBe('reset')
  })

  it('恰好到点算到点,差 1ms 不算', () => {
    expect(autoHideTick(BASE, 10_000)).toBe('hide')
    expect(autoHideTick(BASE, 9_999)).toBe('wait')
  })
})
