// @vitest-environment jsdom
//
// 回显区的**寿命**(echo.ts 的「下一记命令会擦掉」那段)。
//
// 这一档规则是 2026-09-20 补的,起因是那句话经常永久贴在底部挡正文 —— 在那之前能清掉它的
// 只有 ⌃G 和下一条消息。每条用例各守一种具体的坏法:
//   ① 说出这句话的**那记按键自己**把它当场清掉 —— 界面上什么都不出现,而且不报错(★最坏)
//   ② 按住 ⌘ 正要按下一记时话就没了
//   ③ 往下滚一看正文,那句在说这块正文的话被滚没了
//   ④ 清空之后监听还挂着 —— 泄漏,而且下一句话会被一记无关按键立刻清掉
//   ⑤ (2026-12-13 起有自动隐藏,12-15 起 5 秒)上一句的计时器把新说的话提前清掉
//   ⑥ 宏放超过 5 秒,「重放中…」自己没了,看着像已经放完(sticky 那一组)

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AUTO_HIDE_MS, clearMessage, currentMessage, message, onMessage, resetEcho } from './echo'

/**
 * 派发一记真按键。
 *
 * ⚠️ 从一个**子元素**上发,不是 `window.dispatchEvent` —— 这一条是量出来的:直接在 window
 * 上发的话,DOM 规范保证那一层的监听器列表在派发开始时已取快照,派发途中新挂的监听收不到,
 * 于是「说出这句话的那记按键把它自己清掉」这个坏法**永远测不出来**(把 arm 改成同步挂载,
 * 那条用例照样绿)。真机上 message() 的调用方都在更里层的元素处理器里,事件还在冒泡的路上。
 */
function key(k: string, from: EventTarget = document.body): void {
  from.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }))
}

beforeEach(() => {
  vi.useFakeTimers()
  resetEcho()
})

afterEach(() => {
  resetEcho()
  vi.useRealTimers()
})

describe('说完之后的下一记命令', () => {
  it('★ 说出这句话的那记按键不算 —— 否则界面上什么都不出现,而且不报错', async () => {
    // 真机的形状:某个**里层元素**的 keydown 处理器里调了 message(),事件接着往 window 冒。
    //
    // ⚠️ 这条用例的分辨力实测过:echo.ts 的 `arm()` 有两道各自够用的闸(捕获阶段 + 延一个
    // 宏任务),拆掉**任一道**这里都还绿,两道都拆才红。所以它守的是行为,不是某一道闸;
    // 真要动 arm() 的实现,得回去读 arm() 的注释,别以为这条绿了就没事。
    const el = document.createElement('div')
    document.body.append(el)
    el.addEventListener('keydown', () => message('没有可以撤销的改动了'))
    key('z', el)
    expect(currentMessage()).toBe('没有可以撤销的改动了')
    // 微任务跑完也还在(监听在宏任务里才挂)。
    await Promise.resolve()
    expect(currentMessage()).toBe('没有可以撤销的改动了')
    el.remove()
  })

  it('下一记普通按键把它擦掉', () => {
    message('复制了 3 行')
    vi.advanceTimersByTime(0)
    key('j')
    expect(currentMessage()).toBe('')
  })


  it('★ 修饰键单按不算', () => {
    message('复制了 3 行')
    vi.advanceTimersByTime(0)
    for (const k of ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock']) key(k)
    expect(currentMessage()).toBe('复制了 3 行')
    // 修饰键之后真按下那一记,才算。
    key('w')
    expect(currentMessage()).toBe('')
  })

  it('点击算', () => {
    message('挂上了 2 个文件')
    vi.advanceTimersByTime(0)
    window.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    expect(currentMessage()).toBe('')
  })

  it('★ 滚轮不算 —— 往下滚常常正是为了看那句话说的那块内容', () => {
    message('跳到测试 src/renderer/src/echo.test.ts')
    vi.advanceTimersByTime(0)
    window.dispatchEvent(new Event('wheel', { bubbles: true }))
    expect(currentMessage()).toBe('跳到测试 src/renderer/src/echo.test.ts')
  })

  it('订阅者收得到被擦掉这一下', () => {
    const seen: string[] = []
    onMessage((s) => seen.push(s))
    message('预览放大到 150% —— 再轻点一下还原')
    vi.advanceTimersByTime(0)
    key('g')
    expect(seen).toEqual(['', '预览放大到 150% —— 再轻点一下还原', ''])
  })
})

describe('5 秒没人理自己走', () => {
  // 2026-12-13 起(echo.ts 文件头):整条浮层盖着底部按钮,不能无限期挂着。

  it('一记没按:差一点到 5 秒还在,到点就没', () => {
    message('这个项目里没有更早的位置了')
    vi.advanceTimersByTime(AUTO_HIDE_MS - 1)
    expect(currentMessage()).toBe('这个项目里没有更早的位置了')
    vi.advanceTimersByTime(1)
    expect(currentMessage()).toBe('')
  })

  it('订阅者收得到到点清掉这一下(否则数据清了、条还画着)', () => {
    const seen: string[] = []
    onMessage((s) => seen.push(s))
    message('复制了 3 行')
    vi.advanceTimersByTime(AUTO_HIDE_MS)
    expect(seen).toEqual(['', '复制了 3 行', ''])
  })

  it('★ 换了一句话就从这句重算 —— 上一句的计时器不能把新话提前清掉', () => {
    message('第一句')
    vi.advanceTimersByTime(AUTO_HIDE_MS - 1000)
    message('第二句')
    vi.advanceTimersByTime(1000)
    expect(currentMessage()).toBe('第二句')
    vi.advanceTimersByTime(AUTO_HIDE_MS - 1000)
    expect(currentMessage()).toBe('')
  })

  it('同一句又说一遍也重新给满 5 秒(去重只省渲染,不省计时)', () => {
    message('没有更早的了')
    vi.advanceTimersByTime(AUTO_HIDE_MS - 1000)
    message('没有更早的了')
    vi.advanceTimersByTime(1000)
    expect(currentMessage()).toBe('没有更早的了')
    vi.advanceTimersByTime(AUTO_HIDE_MS - 1000)
    expect(currentMessage()).toBe('')
  })

  it('★ 提前清掉之后,旧计时器不会把随后说的新话清掉', () => {
    message('第一句')
    vi.advanceTimersByTime(AUTO_HIDE_MS - 1000)
    clearMessage()
    message('第二句')
    // 第一句那个计时器若还活着,这 1 秒后就会触发。
    // ⚠️ 实测(2026-12-13):这里有两道各自够用的闸 —— 清空分支的 cancelHide() 与
    // scheduleHide() 开头那次 cancel。只拆前一道这条还绿;拆后一道,上面「换了一句话」那条红。
    vi.advanceTimersByTime(1000)
    expect(currentMessage()).toBe('第二句')
  })
})

describe('sticky —— 只给宏重放的「重放中…」', () => {
  it('★ 不定时清 —— 宏放超过 5 秒,话没了就像是已经放完了', () => {
    message('重放中…(12 步 × 30 遍)', { sticky: true })
    vi.advanceTimersByTime(AUTO_HIDE_MS * 6)
    expect(currentMessage()).toBe('重放中…(12 步 × 30 遍)')
  })

  it('只免定时,不免下一记命令', () => {
    message('重放中…(3 步 × 1 遍)', { sticky: true })
    vi.advanceTimersByTime(0)
    key('j')
    expect(currentMessage()).toBe('')
  })

  it('★ 收尾那句是普通的话,5 秒照样走 —— sticky 不能「传染」给下一句', () => {
    message('重放中…(3 步 × 5 遍)', { sticky: true })
    vi.advanceTimersByTime(AUTO_HIDE_MS * 2)
    message('放完了 5 遍')
    vi.advanceTimersByTime(AUTO_HIDE_MS)
    expect(currentMessage()).toBe('')
  })

  it('★ 普通的话正在计时,接着说一句 sticky 的 —— 旧计时器不能把它清掉', () => {
    message('复制了 3 行')
    vi.advanceTimersByTime(AUTO_HIDE_MS - 1000)
    message('重放中…(3 步 × 1 遍)', { sticky: true })
    vi.advanceTimersByTime(AUTO_HIDE_MS)
    expect(currentMessage()).toBe('重放中…(3 步 × 1 遍)')
  })

  it('同一句重复说,以这一次的 sticky 为准', () => {
    message('重放中…(3 步 × 1 遍)')
    message('重放中…(3 步 × 1 遍)', { sticky: true })
    vi.advanceTimersByTime(AUTO_HIDE_MS * 2)
    expect(currentMessage()).toBe('重放中…(3 步 × 1 遍)')
  })
})

describe('监听的拆装', () => {
  it('★ 清空之后不再听 —— 否则下一句话会被一记无关按键立刻清掉', () => {
    message('复制了 3 行')
    vi.advanceTimersByTime(0)
    clearMessage()
    // 这一句是新说的,它自己那一轮的 arm 还没到期。
    message('存好了:/tmp/a.md')
    key('j')
    expect(currentMessage()).toBe('存好了:/tmp/a.md')
    vi.advanceTimersByTime(0)
    key('j')
    expect(currentMessage()).toBe('')
  })

  it('连说两句 —— 计时从最后那句重新起算', () => {
    message('第一句')
    vi.advanceTimersByTime(0)
    message('第二句')
    // 前一句挂上的监听必须已经被拆掉,否则这一记按键会把第二句也擦了。
    key('j')
    expect(currentMessage()).toBe('第二句')
    vi.advanceTimersByTime(0)
    key('j')
    expect(currentMessage()).toBe('')
  })

  it('resetEcho 把监听一起收走(模块级状态会跨用例活下来)', () => {
    message('复制了 3 行')
    vi.advanceTimersByTime(0)
    resetEcho()
    const seen: string[] = []
    onMessage((s) => seen.push(s))
    key('j')
    // 只有订阅时那一次立刻回调,没有被监听清出来的第二次。
    expect(seen).toEqual([''])
  })
})
