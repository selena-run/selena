// @vitest-environment jsdom
//
// ⌥/ 补全在输入框里走一整轮。认词那半在 emacs/dabbrev.test.ts,代码编辑器那半在
// editor/emacs-keys.test.ts。
//
// ★ 钉的都是「看着像对的」那种坏:撤一次只退回上一个候选、打字退字之后还当成在换下一个、
// 读盘读到一半人已经接着写了,词却补进了别处。

import { beforeEach, describe, expect, it, vi } from 'vitest'

const listAllFiles = vi.fn(async (): Promise<string[]> => [])
const read = vi.fn(async (_path: string): Promise<{ content: string } | null> => null)
;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  clipboard: { writeText() {}, readText: async () => '' },
  fs: { listAllFiles, read }
}

const { configureDabbrev } = await import('./dabbrev')
const { currentMessage, resetEcho } = await import('./echo')
const { runEmacsInField } = await import('./emacs-keys')
const { resetKillRing, yankSettled } = await import('./kill-ring')
const { parkTextInput, unparkTextInput } = await import('./leader-ime')
const { registerLocalRunner } = await import('./local-command')
const { hasTextMark, pointTo, runTextPointCommand } = await import('./point')
const { pushDigit, pushUniversal, resetPrefixArg } = await import('./prefix-arg')
const { replaceIn } = await import('./text-edit')

let el: HTMLTextAreaElement
const look = (): string => `${el.value.slice(0, el.selectionStart)}|${el.value.slice(el.selectionStart)}`

/** `|` 是光标。 */
function field(text: string): void {
  const at = text.indexOf('|')
  el = document.createElement('textarea')
  document.body.replaceChildren(el)
  el.value = text.slice(0, at) + text.slice(at + 1)
  el.setSelectionRange(at, at)
}

/** 按一下 ⌥/,等它把该读的读完。返回光标前面那几个字。 */
async function press(): Promise<string> {
  runEmacsInField('dabbrev-expand', el)
  await yankSettled()
  return look()
}

beforeEach(() => {
  resetPrefixArg()
  resetKillRing()
  resetEcho()
  listAllFiles.mockReset().mockResolvedValue([])
  read.mockReset().mockResolvedValue(null)
  configureDabbrev({ chat: () => [], project: () => null })
})

describe('连着按', () => {
  it('★ 一个个换,走完说一声并还原,再按从头来', async () => {
    field('aa1 aa2 aa| aa3')
    expect(await press()).toBe('aa1 aa2 aa2| aa3')
    expect(await press()).toBe('aa1 aa2 aa1| aa3')
    expect(await press()).toBe('aa1 aa2 aa3| aa3')
    expect(currentMessage()).toBe('')
    expect(await press()).toBe('aa1 aa2 aa| aa3')
    expect(currentMessage()).toBe('「aa」没有别的可补了,已经还原')
    expect(await press()).toBe('aa1 aa2 aa2| aa3')
  })

  it('★ 换过几个之后,⌃/ 一次回到没补的时候', async () => {
    field('aa1 aa2 aa|')
    replaceIn(el, 10, 10, 'x') // 前面还有一步改动
    replaceIn(el, 10, 11, '')
    await press()
    await press()
    expect(look()).toBe('aa1 aa2 aa1|')
    runEmacsInField('undo', el)
    expect(look()).toBe('aa1 aa2 aa|')
    runEmacsInField('undo', el)
    expect(look()).toBe('aa1 aa2 aax|')
  })

  it('走完还原之后,⌃/ 撤的是补全之前那一步', async () => {
    field('aa1 |')
    replaceIn(el, 4, 4, 'aa')
    await press()
    await press()
    expect(look()).toBe('aa1 aa|')
    runEmacsInField('undo', el)
    expect(look()).toBe('aa1 |')
  })

  it('⌃U 2 直接给第二个', async () => {
    field('aa1 aa2 aa3 aa|')
    pushUniversal()
    pushDigit(2)
    expect(await press()).toBe('aa1 aa2 aa3 aa2|')
    expect(await press()).toBe('aa1 aa2 aa3 aa1|')
  })
})

describe('接受了就是接受了', () => {
  it('打了字再按,是拿新的这半个词重新找', async () => {
    field('aa1xy aa1 aa|')
    expect(await press()).toBe('aa1xy aa1 aa1|')
    replaceIn(el, 13, 13, 'x')
    expect(await press()).toBe('aa1xy aa1 aa1xy|')
  })

  it('★ 打一个字又退掉,字和光标都没变,也不算接着换', async () => {
    field('aa1xy aa1 aa|')
    await press()
    replaceIn(el, 13, 13, 'x')
    replaceIn(el, 13, 14, '')
    expect(await press()).toBe('aa1xy aa1 aa1xy|')
  })

  it('中间按过别的命令也一样', async () => {
    field('aa1xy aa1 aa|')
    await press()
    runEmacsInField('set-mark', el)
    expect(await press()).toBe('aa1xy aa1 aa1xy|')
  })

  it('放着 mark:补完选区收起来,补的是光标前面那半个词', async () => {
    field('|zebra zeb')
    runTextPointCommand('set-mark', el)
    pointTo(el, 9)
    expect([el.selectionStart, el.selectionEnd]).toEqual([0, 9])
    expect(await press()).toBe('zebra zebra|')
    expect(hasTextMark(el)).toBe(false)
    expect([el.selectionStart, el.selectionEnd]).toEqual([11, 11])
  })
})

describe('去哪儿找', () => {
  const chat = ['新的一条 aa-new2 aa-new3', '旧的一条 aa-old aa1']

  it('★ 正文 → 对话(新的在前)→ 开着的编辑器 → 打开着的文件 → 文件名,补过的不再给', async () => {
    const root = document.createElement('div')
    const off = registerLocalRunner(root, {
      run: () => 'unknown',
      where: () => ({ path: 'open.ts', line: 1, column: 1, selection: null, text: '' }),
      text: () => ({ locked: false, text: () => 'aa1 aa_editor', at: () => 0, region: () => [0, 0], marked: () => false, go() {}, land() {}, type: () => null, replace: () => false })
    })
    read.mockImplementation(async (path) => (path === 'other.ts' ? { content: 'aa_editor aa_file' } : null))
    listAllFiles.mockResolvedValue(['src/aa-name.ts', 'src/bb.ts'])
    configureDabbrev({ chat: () => chat, project: () => ({ id: 'p', open: ['gone.ts', 'other.ts'] }) })
    field('aa1 aa|')
    const got: string[] = []
    for (let i = 0; i < 7; i++) got.push((await press()).slice(4, -1))
    expect(got).toEqual(['aa1', 'aa-new3', 'aa-new2', 'aa-old', 'aa_editor', 'aa_file', 'aa-name.ts'])
    expect(await press()).toBe('aa1 aa|')
    off()
  })

  it('手上就有的不去读盘', async () => {
    configureDabbrev({ chat: () => chat, project: () => ({ id: 'p', open: ['a.ts'] }) })
    field('aa1 aa|')
    await press()
    await press()
    expect(read).not.toHaveBeenCalled()
    expect(listAllFiles).not.toHaveBeenCalled()
  })

  it('列不出文件名(远程断了),打开着的文件照样能补', async () => {
    listAllFiles.mockRejectedValue(new Error('断了'))
    read.mockResolvedValue({ content: 'aa_file' })
    configureDabbrev({ chat: () => [], project: () => ({ id: 'p', open: ['a.ts'] }) })
    field('aa|')
    expect(await press()).toBe('aa_file|')
  })

  it('★ 还在读的时候接着打了字:读回来的不往里塞', async () => {
    let back = (_: string[]): void => {}
    listAllFiles.mockReturnValue(new Promise((r) => (back = r)))
    configureDabbrev({ chat: () => [], project: () => ({ id: 'p', open: [] }) })
    field('see aa|')
    runEmacsInField('dabbrev-expand', el)
    replaceIn(el, 6, 6, 'b')
    back(['aa-name.ts'])
    await yankSettled()
    expect(look()).toBe('see aab|')
    expect(currentMessage()).toBe('')
  })

  // ⌃X z 接着按的时候、读着盘按了 ⌥M / ⌘J 的时候,框都是临时只读的(leader-ime.ts)。
  it('★ 读回来的时候框正摘着输入法:照样先撤再写,不把上一个候选写花', async () => {
    let back = (_: string[]): void => {}
    listAllFiles.mockReturnValue(new Promise((r) => (back = r)))
    configureDabbrev({ chat: () => [], project: () => ({ id: 'p', open: [] }) })
    field('aa1xyz aa|')
    el.focus()
    expect(await press()).toBe('aa1xyz aa1xyz|')
    runEmacsInField('dabbrev-expand', el)
    expect(parkTextInput({ composing: false })).toBe(true)
    back(['aa-name.ts'])
    await yankSettled()
    expect(look()).toBe('aa1xyz aa-name.ts|')
    expect(el.readOnly).toBe(true)
    unparkTextInput()
    runEmacsInField('undo', el)
    expect(look()).toBe('aa1xyz aa|')
  })

  it('还在读的时候又按了一下:只补一次', async () => {
    let back = (_: string[]): void => {}
    listAllFiles.mockReturnValue(new Promise((r) => (back = r)))
    configureDabbrev({ chat: () => [], project: () => ({ id: 'p', open: [] }) })
    field('aa|')
    runEmacsInField('dabbrev-expand', el)
    runEmacsInField('dabbrev-expand', el)
    back(['aa1.ts', 'aa2.ts'])
    await yankSettled()
    expect(look()).toBe('aa1.ts|')
    expect(listAllFiles).toHaveBeenCalledTimes(1)
  })
})

describe('没得补', () => {
  it.each([
    ['foo |', '光标前面没有写到一半的词'],
    ['|', '光标前面没有写到一半的词'],
    ['zebr|', '没找到「zebr」开头的词']
  ])('%j → 说一句,字不动', async (text, said) => {
    field(text)
    expect(await press()).toBe(text)
    expect(currentMessage()).toBe(said)
  })

  it('没找到之后再按是重新找:这会儿对话里可能刚说到', async () => {
    field('zebr|')
    await press()
    configureDabbrev({ chat: () => ['zebra'], project: () => null })
    expect(await press()).toBe('zebra|')
  })

  it('只读的说一句', async () => {
    field('aa1 aa|')
    el.readOnly = true
    expect(await press()).toBe('aa1 aa|')
    expect(currentMessage()).toBe('这份内容是只读的,改不了')
  })
})
