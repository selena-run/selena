// 杀死环的闸。
//
// 三条 ★ 各自守着一个**具体会被用户报出来的坏结果**:
//   ① 连按三下 ⌃K 再 ⌃Y 只粘回最后一行(追加规则丢了)
//   ② 从 Safari 复制的东西 ⌃Y 粘不进来(环和系统剪贴板走散了)
//   ③ 同一段文字复制两次把 M-y 的历史堆成一串重复

import { describe, expect, it } from 'vitest'
import {
  adoptClipboard,
  emptyRing,
  kill,
  KILL_RING_MAX,
  ringSize,
  tuck,
  yankPop,
  yankText,
  type KillRing
} from './kill-ring'

describe('kill —— 剪进环', () => {
  it('最新的在最前面', () => {
    let r = emptyRing()
    r = kill(r, '第一段')
    r = kill(r, '第二段')
    expect(yankText(r)).toBe('第二段')
    expect(ringSize(r)).toBe(2)
  })

  it('空串不进环 —— 在行尾按 ⌃K 不该把上一条挤走', () => {
    let r = kill(emptyRing(), '有用的东西')
    r = kill(r, '')
    expect(yankText(r)).toBe('有用的东西')
    expect(ringSize(r)).toBe(1)
  })

  // ★ ①「连按三下 ⌃K 再 ⌃Y,三行一起回来」。少了这条,这功能最常被抱怨的就是它。
  it('★ append:连续的 kill 追加到同一条,不是三条', () => {
    let r = emptyRing()
    r = kill(r, '第一行\n')
    r = kill(r, '第二行\n', { append: true })
    r = kill(r, '第三行', { append: true })
    expect(yankText(r)).toBe('第一行\n第二行\n第三行')
    expect(ringSize(r), '追加不该新开条目').toBe(1)
  })

  it('往前剪时追加到**头**,否则连剪两个词会倒序', () => {
    let r = emptyRing()
    r = kill(r, 'world')
    r = kill(r, 'hello ', { append: true, where: 'start' })
    expect(yankText(r)).toBe('hello world')
  })

  it('中间隔了别的命令(append=false)就新开一条', () => {
    let r = emptyRing()
    r = kill(r, 'A')
    r = kill(r, 'B') // 默认 append=false
    expect(ringSize(r)).toBe(2)
    expect(yankText(r)).toBe('B')
  })

  it('环空时 append 也不会炸', () => {
    const r = kill(emptyRing(), 'X', { append: true })
    expect(yankText(r)).toBe('X')
    expect(ringSize(r)).toBe(1)
  })

  it(`超过 ${KILL_RING_MAX} 条时丢最旧的`, () => {
    let r = emptyRing()
    for (let i = 0; i < KILL_RING_MAX + 10; i++) r = kill(r, `第${i}条`)
    expect(ringSize(r)).toBe(KILL_RING_MAX)
    expect(yankText(r)).toBe(`第${KILL_RING_MAX + 9}条`)
  })

  it('任何一次 kill 都把 M-y 的指针归零', () => {
    let r = emptyRing()
    r = kill(r, 'A')
    r = kill(r, 'B')
    r = yankPop(r) // 翻到 A
    expect(yankText(r)).toBe('A')
    r = kill(r, 'C')
    expect(yankText(r), 'kill 之后 ⌃Y 该粘最新的那条').toBe('C')
  })
})

describe('yankPop —— M-y 往回翻', () => {
  it('一条条往回,翻到底绕回头', () => {
    let r = emptyRing()
    r = kill(r, 'A')
    r = kill(r, 'B')
    r = kill(r, 'C')
    expect(yankText(r)).toBe('C')
    r = yankPop(r)
    expect(yankText(r)).toBe('B')
    r = yankPop(r)
    expect(yankText(r)).toBe('A')
    r = yankPop(r)
    expect(yankText(r), '翻到底该绕回环头').toBe('C')
  })

  it('空环上翻不炸,也不改变什么', () => {
    const r = emptyRing()
    expect(yankPop(r)).toEqual(r)
    expect(yankText(yankPop(r))).toBe('')
  })
})

// ★ ② 从 Safari 复制一段文字回到 Selena,按 ⌃Y 必须粘得出来。
//    ⚠️ 2026-08-14 到 08-15 之间这条是**救命条款**:那时 ⌘ 扮演 Meta、⌘V 是「上一屏」,
//       ⌃Y 是唯一的粘贴路。⌥ 接过 Meta 之后 ⌘V 还给了系统的「粘贴」—— 这条降了一级,
//       但守的东西没变:环和系统剪贴板必须通着(emacs 的 `select-enable-clipboard`)。
describe('★ adoptClipboard —— 外面复制的东西,⌃Y 也拿得到', () => {
  it('★ 外部复制的东西:yank 之前先压进环', () => {
    let r = kill(emptyRing(), 'Selena 里剪的')
    r = adoptClipboard(r, '从 Safari 复制的 URL')
    expect(yankText(r)).toBe('从 Safari 复制的 URL')
    // 而且**没有把原来那条挤掉** —— M-y 还翻得回去。
    expect(yankText(yankPop(r))).toBe('Selena 里剪的')
  })

  it('★ 环不空时也照样接 —— 判据不是"环是空的"', () => {
    // 这条是反着写的:如果实现改成"只在环空时才接剪贴板",它只在冷启动第一次管用,
    // 之后从别的应用复制的东西就再也进不来了,而那正是这条不变式要防的场面。
    let r = emptyRing()
    for (let i = 0; i < 5; i++) r = kill(r, `内部第${i}条`)
    r = adoptClipboard(r, '外部的')
    expect(yankText(r)).toBe('外部的')
  })

  it('★ ③ 和环头一样就不重复压 —— 否则 M-y 的历史会堆成一串重复', () => {
    let r = kill(emptyRing(), '同一段')
    r = adoptClipboard(r, '同一段')
    r = adoptClipboard(r, '同一段')
    expect(ringSize(r)).toBe(1)
  })

  it('剪贴板是空的(或者读不到)时什么都不做', () => {
    const r = kill(emptyRing(), 'A')
    expect(adoptClipboard(r, '')).toEqual(r)
  })

  it('剪贴板里那份在环里**更深处**时仍然压到最前 —— 它才是"最近复制的"', () => {
    let r = emptyRing()
    r = kill(r, '老的')
    r = kill(r, '新的')
    r = adoptClipboard(r, '老的') // 用户刚在别处又复制了一遍「老的」
    expect(yankText(r)).toBe('老的')
  })
})

describe('tuck —— 剪之前先收下剪贴板里外来的那段', () => {
  const ring = (...entries: string[]): KillRing => entries.reduceRight((r, t) => kill(r, t), emptyRing())

  it('塞在这一次剪的那条底下,环头不变', () => {
    expect(tuck(ring('B', 'A'), '外来', 0).entries).toEqual(['B', '外来', 'A'])
  })

  it('等剪贴板那会儿又剪了一条:还是垫在它自己那条底下', () => {
    expect(tuck(ring('C', 'B', 'A'), '外来', 1).entries).toEqual(['C', 'B', '外来', 'A'])
  })

  it('空的、挨着就有一模一样的:不塞', () => {
    const r = ring('B', 'A')
    for (const t of ['', 'B', 'A']) expect(tuck(r, t, 0)).toBe(r)
  })

  it('正翻到下面某一条:指针跟着那条走', () => {
    const r = tuck(yankPop(ring('B', 'A')), '外来', 0)
    expect(yankText(r)).toBe('A')
  })

  it('环满了挤掉最老的', () => {
    const full = ring(...Array.from({ length: KILL_RING_MAX }, (_, i) => `${i}`))
    const r = tuck(full, '外来', 0)
    expect(ringSize(r)).toBe(KILL_RING_MAX)
    expect(r.entries.slice(0, 3)).toEqual(['0', '外来', '1'])
  })
})
