// @vitest-environment jsdom
//
// 「紧接着又按了一次同一条命令吗」。

import { beforeEach, expect, it } from 'vitest'
import { breakStreak, streakOf } from './command-chain'
import { startCommandArgs } from './prefix-arg'

const box = {}
const key = (k: string): void => void window.dispatchEvent(new KeyboardEvent('keydown', { key: k }))

/** 按一记绑着 `cmd` 的键。 */
function press(cmd: string, where: object = box): number {
  key('l')
  return streakOf(cmd, where)
}

beforeEach(() => void press('别的命令', {}))

it('连着按就往上数', () => {
  expect([press('a'), press('a'), press('a')]).toEqual([0, 1, 2])
})

it('隔着别的命令 / 换了个地方:从头数', () => {
  press('a')
  press('b')
  expect(press('a')).toBe(0)
  expect(press('a', {})).toBe(0)
})

// 打字、方向键、macOS 自己接走的 ⌃F,都不会来报到。
it('隔着一记不归我们管的键:也从头数', () => {
  press('a')
  key('x')
  expect(press('a')).toBe(0)
})

it('点了一下鼠标:从头数', () => {
  press('a')
  window.dispatchEvent(new MouseEvent('mousedown'))
  expect(press('a')).toBe(0)
})

it('单按一下修饰键不算数(⌃⎵ 松开 ⌃ 再按,中间就隔着它)', () => {
  press('a')
  key('Control')
  expect(press('a')).toBe(1)
})

// ⌃X ⌃S、⌘B 这些主进程当场就接走了,渲染层一记按键都看不到,只收到「跑这条」。
it('中间隔着一条主进程送来的命令:从头数;⌃X z 重复自己不算隔着', () => {
  const sent: Record<string, () => void> = {}
  const on = (name: string) => (f: () => void) => void (sent[name] = f)
  const names = ['onAppCommand', 'onLocalCommand', 'onRepeat', 'onLeader']
  Object.assign(window, { api: { shortcuts: Object.fromEntries(names.map((n) => [n, on(n)])) } })
  startCommandArgs(breakStreak)
  press('a')
  sent.onAppCommand()
  expect(press('a')).toBe(0)
  sent.onLocalCommand()
  expect(streakOf('a', box)).toBe(1)
})

// 宏重放时没有按键,全靠每一条都报到。
it('没有按键的时候:同一条接着算,别的命令断开', () => {
  press('a')
  expect(streakOf('a', box)).toBe(1)
  streakOf('b', box)
  expect(streakOf('a', box)).toBe(0)
})
