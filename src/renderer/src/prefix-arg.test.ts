// @vitest-environment jsdom
//
// `⌃U` 在**输入框**里怎么收尾。等待态会吃掉裸数字,所以「什么时候不等了」比「怎么等」更要紧:
// 漏一种,人后面打的数字就一个个不见了。(状态机本身在 emacs/prefix-arg.test.ts,代码编辑器那侧
// 在 editor/emacs-keys.test.ts。)

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  // ui-shared 在模块加载时就读 platform。
  ;(globalThis as unknown as { window: Record<string, unknown> }).window.api = {
    platform: 'darwin',
    clipboard: { writeText: () => {}, readText: async () => '' }
  }
})

import { defaultKeybindings } from '../../shared/store'
import { currentMessage, resetEcho } from './echo'
import { consumeArgDigit, runEmacsInField, type EmacsAction } from './emacs-keys'
import { resetKillRing, ringSnapshot } from './kill-ring'
import {
  argPending,
  cancelArg,
  carryArg,
  commandArg,
  onPrefixArg,
  peekArg,
  pushDigit,
  pushDigitKey,
  pushMinus,
  pushUniversal,
  resetPrefixArg,
  startCommandArgs,
  takeArg,
  takeOptionalArg,
  withArg
} from './prefix-arg'
import { kbRef } from './ui-shared'

let box: HTMLTextAreaElement

/** 按一记:先问参数,没人要的可打印字符照浏览器那样打进去。返回这一记有没有被吃掉。 */
function press(key: string, init: KeyboardEventInit = {}): boolean {
  const code = /^\d$/.test(key) ? `Digit${key}` : `Key${key.toUpperCase()}`
  const e = new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true, ...init })
  Object.defineProperty(e, 'target', { value: box })
  const took = consumeArgDigit(e)
  if (!took && [...key].length === 1 && !init.ctrlKey && !init.altKey) box.setRangeText(key, box.selectionStart, box.selectionEnd, 'end')
  return took
}

beforeEach(() => {
  kbRef.current = { ...defaultKeybindings('darwin') }
  resetPrefixArg()
  resetEcho()
  box = document.body.appendChild(document.createElement('textarea'))
  box.focus()
})
afterEach(() => box.remove())

describe('⌃U 之后', () => {
  it('打字:插 4 个,等待结束,后面的数字是字', () => {
    pushUniversal()
    for (const k of ['a', '5', 'b', '6']) press(k)
    expect(box.value).toBe('aaaa5b6')
  })

  it('⌃U 8 *:8 个,插在光标处', () => {
    box.value = 'xy'
    box.setSelectionRange(1, 1)
    pushUniversal()
    press('8')
    press('*', { code: 'Digit8', shiftKey: true })
    expect(box.value).toBe('x********y')
    expect(box.selectionStart).toBe(9)
  })

  it('绑着命令的键不动它,参数留给那条命令', () => {
    pushUniversal()
    expect(press('n', { ctrlKey: true })).toBe(false)
    expect(argPending()).toBe(true)
  })

  it.each<[string, KeyboardEventInit]>([
    ['Enter', { code: 'Enter' }],
    ['ArrowDown', { code: 'ArrowDown' }],
    ['j', { ctrlKey: true, altKey: true }]
  ])('没绑的 %s:放行,但不再等', (key, init) => {
    pushUniversal()
    expect(press(key, init)).toBe(false)
    expect(argPending()).toBe(false)
  })

  it.each(['kill-line', 'kill-region', 'yank-pop'] as const)('%s 在改不了的框里:放行,也不再等', (cmd) => {
    box.value = 'abc'
    box.readOnly = true
    pushUniversal()
    expect(runEmacsInField(cmd, box)).toBe(false)
    expect(argPending()).toBe(false)
  })

  it('只读正文里不认的命令(⌃K):不再等', () => {
    const log = document.body.appendChild(document.createElement('div'))
    pushUniversal()
    const e = new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, bubbles: true })
    Object.defineProperty(e, 'target', { value: log })
    expect(consumeArgDigit(e)).toBe(false)
    expect(argPending()).toBe(false)
    log.remove()
  })

  it('单按修饰键:还在等', () => {
    pushUniversal()
    expect(press('Shift', { code: 'ShiftLeft', shiftKey: true })).toBe(false)
    expect(argPending()).toBe(true)
  })

  it('输入法开头那一记(229):不拿来重复,也不再等', () => {
    pushUniversal()
    expect(press('n', { keyCode: 229 } as KeyboardEventInit)).toBe(false)
    expect(argPending()).toBe(false)
  })

  it('组字中选候选的数字归输入法', () => {
    pushUniversal()
    expect(press('5', { isComposing: true })).toBe(false)
    expect(argPending()).toBe(false)
  })

  it('紧跟着的 - 是负号:不插,接着等,底栏照样显示', () => {
    const hints: string[] = []
    onPrefixArg((h) => hints.push(h))
    pushUniversal()
    expect(press('-', { code: 'Minus' })).toBe(true)
    expect([box.value, argPending(), hints.at(-1)]).toEqual(['', true, 'C-u - -'])
    press('3')
    expect(hints.at(-1)).toBe('C-u -3-')
    expect(box.value).toBe('')
  })

  it('数字后面的 - 是字', () => {
    pushUniversal()
    for (const k of ['3', '-']) press(k)
    expect(box.value).toBe('---')
  })

  it('⌃U 6 ⌃U 1:插六个 1', () => {
    pushUniversal()
    press('6')
    pushUniversal()
    press('1')
    expect(box.value).toBe('111111')
  })

  it('字打不出负数个:不插,说一声', () => {
    pushUniversal()
    for (const k of ['-', '2', 'a']) press(k)
    expect([box.value, argPending()]).toEqual(['', false])
    expect(currentMessage()).toContain('字打不出 -2 个')
  })

  it('只读的输入框:不插,也不再等', () => {
    box.readOnly = true
    pushUniversal()
    expect(consumeArgDigit(Object.defineProperty(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA' }), 'target', { value: box }))).toBe(false)
    expect([box.value, argPending()]).toEqual(['', false])
  })

  it('焦点走了就不等了,底栏那句也收掉', () => {
    const hints: string[] = []
    onPrefixArg((h) => hints.push(h))
    pushUniversal()
    box.blur()
    expect(argPending()).toBe(false)
    expect(hints.at(-1)).toBe('')
    expect(currentMessage()).toBe('')
  })

  it('人按 ⌃G 取消:说一声;本来没在等就不吭声', () => {
    expect(cancelArg()).toBe(false)
    expect(currentMessage()).toBe('')
    pushUniversal()
    expect(cancelArg()).toBe(true)
    expect(currentMessage()).not.toBe('')
  })
})

describe('★ ⌃5 自己就能开头,后面和 ⌃U 一样', () => {
  const c = { ctrlKey: true }

  it('⌃1 ⌃2 x 插十二个;⌃1 2 x 也是', () => {
    for (const k of ['1', '2']) expect(press(k, c)).toBe(true)
    press('x')
    expect(box.value).toBe('x'.repeat(12))
    press('1', c)
    press('2')
    press('y')
    expect(box.value).toBe('x'.repeat(12) + 'y'.repeat(12))
  })

  it('⌃5 ⌃U 之后的 3 是字,插五个;⌃5 - 插五道杠', () => {
    press('5', c)
    pushUniversal()
    press('3')
    expect(box.value).toBe('33333')
    press('5', c)
    press('-', { code: 'Minus' })
    expect(box.value).toBe('33333-----')
  })

  it('⌃0 x 一个都不插;⌃- x 说打不出;底栏一路显示着攒到几', () => {
    const hints: string[] = []
    onPrefixArg((h) => hints.push(h))
    press('0', c)
    expect(hints.at(-1)).toBe('C-u 0-')
    press('x')
    expect(hints.at(-1)).toBe('')
    press('-', { ...c, code: 'Minus' })
    expect(hints.at(-1)).toBe('C-u - -')
    press('x')
    expect(currentMessage()).toContain('字打不出 -1 个')
    expect(box.value).toBe('')
  })

  it('没按 ⌃ 的数字、小键盘的 ⌃5、组字中的 ⌃5 都不是', () => {
    expect(press('5')).toBe(false)
    expect(press('5', { ...c, code: 'Numpad5' })).toBe(false)
    expect(press('5', { ...c, isComposing: true })).toBe(false)
    expect(press('5', { ...c, keyCode: 229 } as KeyboardEventInit)).toBe(false)
    expect(argPending()).toBe(false)
  })
})

const nextTask = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))
const keydown = (key: string): boolean => window.dispatchEvent(new KeyboardEvent('keydown', { key }))

describe('谁都不认的键:等待到此为止', () => {
  it('按了一记没人接的,这一记派发完就作废', async () => {
    pushUniversal()
    keydown('ArrowDown')
    expect(argPending()).toBe(true) // 还在派发里,排在后面的人要来取还来得及
    await nextTask()
    expect(argPending()).toBe(false)
  })

  it('那一记接着打了数字 —— 到顶了也算接了;单按修饰键不算一记', async () => {
    pushUniversal()
    for (const d of [9, 9, 9, 9]) {
      keydown('9')
      pushDigit(d)
      await nextTask()
    }
    keydown('Control')
    await nextTask()
    expect(peekArg()).toBe(999)
  })
})

describe('没给和给了 1 分得清', () => {
  it('没按过 ⌃U:null;takeArg 那边当 1', () => {
    expect([peekArg(), takeOptionalArg(), takeArg()]).toEqual([null, null, 1])
    pushUniversal()
    pushDigit(1)
    expect(takeOptionalArg()).toBe(1)
    expect(takeOptionalArg()).toBeNull()
  })
})

describe('参数跟着命令走一段', () => {
  it('交出去的取一次就没了,不画提示', () => {
    const hints: string[] = []
    onPrefixArg((h) => hints.push(h))
    carryArg(7)
    expect([argPending(), hints.at(-1)]).toEqual([false, ''])
    expect([takeOptionalArg(), takeOptionalArg()]).toEqual([7, null])
  })

  it('没人来取的,人再按一记键就作废;交 null 等于收回', () => {
    carryArg(7)
    keydown('a')
    expect(peekArg()).toBeNull()
    carryArg(7)
    carryArg(null)
    expect(peekArg()).toBeNull()
  })

  it('替人按一记键的那种:只在按着的时候有', () => {
    expect(withArg(5, () => takeArg())).toBe(5)
    expect(() => withArg(5, () => { throw new Error('x') })).toThrow()
    expect(peekArg()).toBeNull()
  })
})

// ── 主进程送来的命令 ────────────────────────────────────────────────────────

describe('★ 主进程送来的命令:进门时取一次', () => {
  /** 假的 preload 桥:每条通道上的监听照登记先后跑,和 ipcRenderer 一样。 */
  const channels = new Map<string, ((v?: unknown) => void)[]>()
  const send = (name: string, v?: unknown): void => channels.get(name)?.forEach((f) => f(v))
  let got: (number | null)[]

  beforeEach(() => {
    channels.clear()
    got = []
    const shortcuts: Record<string, unknown> = { runCommand: () => {}, onlyLooksLikeOne: () => { throw new Error('不是订阅') } }
    for (const name of ['onStepTab', 'onNewTab', 'onLeader', 'onMacroStep', 'onModsFamily', 'onDescribeKey', 'onRepeat', 'onLocalCommand'])
      shortcuts[name] = (f: (v?: unknown) => void) => channels.set(name, [...(channels.get(name) ?? []), f])
    ;(window.api as unknown as { shortcuts: unknown }).shortcuts = shortcuts
    startCommandArgs()
    // 界面在它之后才订阅。
    channels.get('onStepTab')!.push(() => got.push(commandArg()))
  })

  it('⌃U 3 之后来的命令读得到 3,底栏那句当场收掉;下一条就没有了', () => {
    const hints: string[] = []
    onPrefixArg((h) => hints.push(h))
    pushUniversal()
    pushDigit(3)
    expect(hints.at(-1)).toContain('3')
    send('onStepTab', 'next-tab')
    send('onStepTab', 'next-tab')
    expect(got).toEqual([3, null])
    expect([argPending(), hints.at(-1)]).toEqual([false, ''])
  })

  it('不认数字的命令也算用掉', () => {
    pushUniversal()
    send('onNewTab')
    send('onStepTab', 'next-tab')
    expect(got).toEqual([null])
  })

  it.each(['onLeader', 'onMacroStep', 'onModsFamily', 'onDescribeKey'])('%s 是通知不是命令,不动参数', (name) => {
    pushUniversal()
    send(name, name === 'onLeader' ? { path: '' } : undefined)
    send('onStepTab', 'next-tab')
    expect(got).toEqual([4])
  })

  // 主进程的次序:先说一声要重复谁,紧跟着把那一条再发一遍(shortcut-router.ts 的 repeatLast)。
  const again = (id = 'next-tab'): void => {
    send('onRepeat', id)
    send('onStepTab', id)
  }

  it('⌃X z 连参数一起重复:⌃U 4 切标签之后,每按一下 z 都是 4', () => {
    pushUniversal()
    send('onStepTab', 'next-tab')
    again()
    again()
    expect(got).toEqual([4, 4, 4])
    // 又来一条不带数的,那个 4 就过去了。
    send('onStepTab', 'next-tab')
    again()
    expect(got.slice(3)).toEqual([null, null])
  })

  it('⌃U 2 ⌃X z:用这一次给的,之后接着按 z 还是它', () => {
    send('onStepTab', 'next-tab')
    pushUniversal()
    pushDigit(2)
    again()
    again()
    expect(got).toEqual([null, 2, 2])
  })

  it('上一条是按键按出来的(⌃U 3 ⌃N)也记得住;再按一条不带数的就忘掉', () => {
    pushUniversal()
    pushDigit(3)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true }))
    takeArg()
    again()
    expect(got).toEqual([3])
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' })) // 单按修饰键不是一条命令
    again()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true }))
    again()
    expect(got).toEqual([3, 3, null])
  })

  it('重复的那一条是替人按一记键做的、而且没人来取数:数还在', () => {
    pushUniversal()
    send('onStepTab', 'next-tab')
    withArg(4, () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true })))
    again()
    expect(got).toEqual([4, 4])
  })

  it('没有上一条、或者那一条不肯重复:说一句,不挂参数', () => {
    send('onRepeat', '')
    expect(currentMessage()).toContain('没有可以重复的命令')
    pushUniversal()
    send('onStepTab', 'next-tab')
    send('onRepeat', 'git-push')
    expect(currentMessage()).toContain('推送')
    expect(peekArg()).toBeNull()
  })

  it('前缀键按成了:面板先收、命令后到,参数还在', () => {
    pushUniversal()
    pushDigit(6)
    send('onLeader', { path: 'M-m' })
    send('onLeader', null)
    send('onStepTab', 'next-tab')
    expect(got).toEqual([6])
  })

  it('前缀键按到一半取消:参数一起作废', async () => {
    pushUniversal()
    send('onLeader', null)
    await nextTask(150)
    expect(argPending()).toBe(false)
  })

  // ⌥M u:面板先收(null),命令后到;真正接它的是渲染层自己(⌃U 走的同一支),这儿看的是等着的那个参数
  // 有没有被这一趟吃掉。
  const metaMU = (): void => {
    send('onLeader', { path: 'M-m' })
    send('onLeader', null)
    send('onLocalCommand', 'universal-argument')
  }

  it.each<[string, () => void, number]>([
    ['⌥M u', () => metaMU(), 4],
    ['⌥M u ⌥M u', () => (metaMU(), metaMU()), 16],
    ['⌃U ⌥M u', () => (pushUniversal(), metaMU()), 16],
    ['⌥M u ⌃U', () => (metaMU(), pushUniversal()), 16],
    ['⌥M u 5', () => (metaMU(), pushDigit(5)), 5],
    ['⌥M u - 5', () => (metaMU(), pushMinus(), pushDigit(5)), -5],
    // 数字参数那两条也能绑到前缀路径上、从 M-x 来
    ['⌃1、送来的 2', () => (pushDigitKey(1), send('onLocalCommand', 'digit-argument 2'), pushDigitKey(2)), 12],
    ['⌃U 5、送来的 -', () => (pushUniversal(), send('onLocalCommand', 'negative-argument'), pushDigit(5)), 5],
    // 真 Emacs:打过数字再来一次 ⌃U 就收口了,后面那个 6 是打字(⌃U 5 ⌃U 6 打出 66666)
    ['⌃U 5 ⌥M u 6', () => (pushUniversal(), pushDigit(5), metaMU(), expect(pushDigit(6)).toBe(false)), 5]
  ])('★ %s 和一路按 ⌃U 一样', async (_name, keys, n) => {
    channels.set('onLocalCommand', [...(channels.get('onLocalCommand') ?? []), (id) => void (id === 'universal-argument' && pushUniversal())])
    keys()
    await nextTask(150) // 前缀键退出那一声不许把它当成「按到一半取消」收走
    expect([argPending(), takeArg()]).toEqual([true, n])
  })

  // 读源码:main.tsx 挂不起来(它一 import 就画整个应用),而这一句没了的表现是所有主进程来的
  // 命令都拿不到数字、底栏那句一直挂着 —— 没有任何地方报错。
  it('main.tsx 在挂界面之前就把它装上', () => {
    const main = readFileSync(join(__dirname, 'main.tsx'), 'utf8')
    const at = main.search(/^if \(window\.api\) startCommandArgs\(/m)
    expect(at).toBeGreaterThan(-1)
    expect(main.search(/^\s+import\('\.\/App'\)/m)).toBeGreaterThan(at)
  })

  it('热更新再跑一遍不订第二份 —— 订了的话第二份取到的恒是空', () => {
    startCommandArgs()
    expect(channels.get('onNewTab')).toHaveLength(1)
  })
})

// ── 带着参数跑一条 ──────────────────────────────────────────────────────────
//
// 每一行的结果都是真 Emacs 29.3 跑出来的(text-mode,`emacs -Q --batch`):正文、光标、进环的那条。
describe('⌃U n 之后的那条命令(期望值取自真 Emacs)', () => {
  /** 按 `⌃U` 和后面那几个字(`-2`),再跑 `cmd`。kill 那族是异步的,让出一轮。 */
  async function run(arg: string, cmd: EmacsAction): Promise<void> {
    pushUniversal()
    for (const c of arg) (c === '-' ? pushMinus : pushDigit)(Number(c))
    expect(runEmacsInField(cmd, box)).toBe(true)
    await new Promise((r) => setTimeout(r, 0))
  }

  beforeEach(resetKillRing)

  it.each<[cmd: EmacsAction, arg: string, before: string, after: string, killed?: string]>([
    ['kill-word', '3', '|one two three four', '| four', 'one two three'],
    ['kill-word', '-2', 'one two three four|', 'one two |', 'three four'],
    ['backward-kill-word', '2', 'one two three|', 'one |', 'two three'],
    ['backward-kill-word', '-2', '|one two three', '| three', 'one two'],
    ['delete-char', '3', 'ab|cdef', 'ab|f', 'cde'],
    ['delete-char', '-2', 'abcd|ef', 'ab|ef', 'cd'],
    ['kill-line', '2', 'one\nt|wo\nthree', 'one\nt|', 'wo\nthree'],
    ['kill-line', '0', 'one\nt|wo\nthree', 'one\n|wo\nthree', 't'],
    ['kill-line', '-1', 'one\nt|wo\nthree', '|wo\nthree', 'one\nt'],
    ['transpose-chars', '4', 'a|bcdef', 'bcdea|f'],
    ['transpose-chars', '-2', 'abcde|f', 'abe|cdf'],
    ['transpose-words', '2', 'one| two three four', 'two three one| four'],
    ['transpose-words', '-1', 'one two three| four', 'one three| two four'],
    ['upcase-word', '2', '|one two three', 'ONE TWO| three'],
    ['upcase-word', '-2', 'one two three|', 'one TWO THREE|'],
    ['capitalize-word', '-1', 'one two|', 'one Two|'],
    ['downcase-word', '-2', 'ONE TWO |THREE', 'one two |THREE'],
    ['forward-word', '3', '|one two three four', 'one two three| four'],
    ['forward-word', '-2', 'one two three four|', 'one two |three four'],
    ['backward-word', '-2', '|one two three four', 'one two| three four'],
    // 这两个键在他那儿是 mwim:⌃U n 走 n 行(原版是 n-1 行),⌃U 0 和没给一样。
    ['beginning-of-line', '2', 'a|a\nbb\n  cc\ndd', 'aa\nbb\n  |cc\ndd'],
    ['beginning-of-line', '-1', 'aa\nbb\ncc\nd|d', 'aa\nbb\n|cc\ndd'],
    ['end-of-line', '2', 'a|a\nbb\ncc\ndd', 'aa\nbb\ncc|\ndd'],
    ['beginning-of-line', '0', 'aa\n  b|b', 'aa\n  |bb'],
    ['forward-paragraph', '2', '|a\n\nb\n\nc\n\nd', 'a\n\nb\n|\nc\n\nd'],
    ['forward-paragraph', '-2', 'a\n\nb\n\nc\n\n|d', 'a\n\nb\n|\nc\n\nd']
  ])('%s ⌃U %s:%j → %j', async (cmd, arg, before, after, killed) => {
    box.value = before.replace('|', '')
    box.setSelectionRange(before.indexOf('|'), before.indexOf('|'))
    await run(arg, cmd)
    expect(box.value.slice(0, box.selectionStart) + '|' + box.value.slice(box.selectionEnd)).toBe(after)
    expect(ringSnapshot().entries).toEqual(killed === undefined ? [] : [killed])
    expect(argPending()).toBe(false)
  })

  it.each<[EmacsAction, string, string]>([
    ['delete-char', '5', 'abcd|ef'],
    ['transpose-chars', '9', 'a|bc'],
    ['kill-line', '0', '|abc'],
    ['kill-word', '2', 'abc|']
  ])('不够的整个不做,说一声:%s ⌃U %s 在 %j', async (cmd, arg, text) => {
    box.value = text.replace('|', '')
    box.setSelectionRange(text.indexOf('|'), text.indexOf('|'))
    await run(arg, cmd)
    expect(box.value).toBe(text.replace('|', ''))
    expect(ringSnapshot().entries).toEqual([])
    expect(currentMessage()).not.toBe('')
  })

  it('整个算一步:⌃/ 一记全回来', async () => {
    box.value = 'one two three four'
    box.setSelectionRange(0, 0)
    await run('3', 'kill-word')
    runEmacsInField('undo', box)
    expect(box.value).toBe('one two three four')
  })

  // jsdom 没有 Selection.modify,桩一个记账的;真的走几行由 e2e/point-probe.mjs 量。
  it('⌃U 5 ⌃N 自己走五遍(浏览器只会走一行);负数反着走', async () => {
    const steps: string[] = []
    ;(window.getSelection() as unknown as { modify: unknown }).modify = (...a: string[]) => void steps.push(a.join(' '))
    try {
      await run('5', 'next-line')
      expect(steps).toEqual(Array(5).fill('move forward line'))
      steps.length = 0
      await run('-2', 'next-line')
      expect(steps).toEqual(Array(2).fill('move backward line'))
      steps.length = 0
      expect(runEmacsInField('next-line', box), '不带参数的照旧归浏览器').toBe(false)
      expect(steps).toEqual([])
    } finally {
      Reflect.deleteProperty(window.getSelection()!, 'modify')
    }
  })

  it('⌃U 0:一步不走,说一声,这一记也不漏给浏览器', async () => {
    box.value = 'ab'
    await run('0', 'forward-char')
    expect(currentMessage()).toContain('0')
  })
})
