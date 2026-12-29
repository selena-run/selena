// @vitest-environment jsdom
//
// 终端的拷贝模式。跑的是真 xterm(它的缓冲区、折行、宽字符、标记),只把「一个字多大」喂给它 ——
// jsdom 量不出来,格子高 0 的话 xterm 自己的滚动全是 NaN。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

for (const [k, v] of [['offsetWidth', 320], ['offsetHeight', 16]] as const)
  Object.defineProperty(HTMLElement.prototype, k, { configurable: true, get: () => v })
const off = (): void => {}
window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener: off, removeEventListener: off, addListener: off, removeListener: off })) as unknown as typeof window.matchMedia
const writeText = vi.fn()
;(window as unknown as { api: unknown }).api = { platform: 'darwin', clipboard: { writeText, readText: async () => '' } }

const { Terminal } = await import('@xterm/xterm')
const { attachCopyMode, enterCopyMode, lineAt } = await import('./term-copy-mode')
const { currentMessage, resetEcho } = await import('./echo')
const { resetKillRing, ringSnapshot, killText } = await import('./kill-ring')
const { configureCancelRouting, resetCancelStack } = await import('./cancel-stack')
const { eventSignature, kbRef } = await import('./ui-shared')
const { parkDeadKeyComposition } = await import('./alt-glyph-guard')

type Term = InstanceType<typeof Terminal>
let host: HTMLElement
let term: Term
let mode: ReturnType<typeof attachCopyMode>
let sent: string[]

function open(cols = 20, rows = 5, scrollback = 100): void {
  host = document.body.appendChild(document.createElement('div'))
  host.dataset.focusRegion = 'terminal'
  term = new Terminal({ cols, rows, scrollback })
  term.open(host)
  mode = attachCopyMode(term, host)
  sent = []
  term.onData((d) => void (mode.take(d) || sent.push(d)))
  term.focus()
}
const write = (s: string): Promise<void> => new Promise((r) => term.write(s.replace(/\n/g, '\r\n'), r))

const KEYS: Record<string, Partial<KeyboardEventInit & { keyCode: number }>> = {
  enter: { key: 'Enter', keyCode: 13 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  bs: { key: 'Backspace', keyCode: 8 },
  space: { key: ' ', code: 'Space', keyCode: 32 },
  '<': { key: '¯', code: 'Comma', shiftKey: true },
  '>': { key: '˘', code: 'Period', shiftKey: true }
}
/** `C-n` / `M-f` / `D-a`(⌘)/ `q` / `enter`,空格隔开一串。 */
function press(seq: string): void {
  for (const k of seq.split(' ')) {
    const [, mods, name] = /^((?:[CMD]-)*)(.+)$/.exec(k)!
    const e = new KeyboardEvent('keydown', {
      key: name,
      code: `Key${name.toUpperCase()}`,
      keyCode: name.toUpperCase().charCodeAt(0),
      ctrlKey: mods.includes('C-'),
      altKey: mods.includes('M-'),
      metaKey: mods.includes('D-'),
      bubbles: true,
      cancelable: true,
      ...KEYS[name]
    })
    term.textarea!.dispatchEvent(e)
  }
}
const type = (text: string): void => press([...text].join(' '))
const badge = (): string | undefined => host.querySelector('.terminal__copybadge')?.textContent ?? undefined
/** 光标画在哪一格(行, 列, 几格宽)。 */
const point = (): [number, number, number] => {
  const d = (term as unknown as { _core: { _decorationService: { decorations: Iterable<{ marker: { line: number }; options: { x: number; width: number } }> } } })._core._decorationService.decorations
  const all = [...d]
  expect(all).toHaveLength(1)
  return [all[0].marker.line, all[0].options.x, all[0].options.width]
}

/** 剪贴板是排着队写的,晚一拍。 */
const copied = (text: unknown): Promise<void> => vi.waitFor(() => expect(writeText).toHaveBeenLastCalledWith(text))

beforeEach(() => {
  resetEcho()
  resetKillRing()
  writeText.mockClear()
  configureCancelRouting({ signatureOf: () => kbRef.current.cancel, signatureFor: eventSignature, capturing: () => false })
})
afterEach(() => {
  mode.dispose()
  term.dispose()
  host.remove()
  resetCancelStack()
})

describe('接成一行', () => {
  it('折行接回去;宽字符占两格只算一个字;放不下提前折行时空出来的那格不算', async () => {
    open(5)
    await write('a你好bc\nx')
    const l = lineAt(term, 0)
    expect(l).toMatchObject({ first: 0, last: 1, text: 'a你好bc' })
    // cols + 1 = 6:a@0 你@1 好@3 | b@6 c@7 行尾@8
    expect(l.at).toEqual([0, 1, 3, 6, 7, 8])
    expect(lineAt(term, 1).text).toBe('a你好bc')
    expect(lineAt(term, 2).text).toBe('x')
    await write('\nab你好')
    // ab你 占四格,好 放不下 ⇒ 第五格空着
    expect(lineAt(term, 3)).toMatchObject({ first: 3, last: 4, text: 'ab你好', at: [18, 19, 20, 24, 26] })
  })

  it('一行正好写满时,行尾和下一行开头不是同一处', async () => {
    open(5)
    await write('12345\nab')
    expect(lineAt(term, 0).at.at(-1)).toBe(5)
    expect(lineAt(term, 1).at[0]).toBe(6)
  })

  it('跳着写的格子补成空格', async () => {
    open()
    await write('a\x1b[5Gb')
    expect(lineAt(term, 0).text).toBe('a   b')
  })
})

describe('★ 进去之后键盘归它', () => {
  it('从焦点所在的终端进;光标从 shell 光标那儿起,角上看得出来', async () => {
    open()
    await write('$ ls')
    expect(enterCopyMode()).toBe(true)
    expect(badge()).toBe('拷贝模式')
    expect(point()).toEqual([0, 4, 1])
    expect(currentMessage()).toContain('q 退出')
    expect(enterCopyMode()).toBe(true)
    expect(currentMessage()).toContain('已经在拷贝模式里')
    ;(document.activeElement as HTMLElement).blur()
    expect(enterCopyMode()).toBe(false)
  })

  it('没进的时候一记都不动 shell 的', async () => {
    open()
    press('C-n C-s q')
    expect(sent).toEqual(['\x0e', '\x13', 'q'])
  })

  it('进去之后打字、粘贴都不进 shell,但终端自己的回话照发', async () => {
    open()
    enterCopyMode()
    press('x C-c')
    expect(currentMessage()).toContain('没有这个键')
    expect(mode.take('\x1b[200~粘进来的\x1b[201~')).toBe(true)
    expect(currentMessage()).toContain('进不了终端')
    expect(sent).toEqual([])
    await write('\x1b[6n') // 程序问光标在哪
    expect(sent).toEqual(['\x1b[1;1R'])
  })

  it('不收字(中文输入法开着时 q 才不会变成候选框);只有打查找词时收', () => {
    open()
    expect(term.textarea!.readOnly).toBe(false)
    enterCopyMode()
    expect(term.textarea!.readOnly).toBe(true)
    press('C-s')
    expect(term.textarea!.readOnly).toBe(false)
    press('enter')
    expect(term.textarea!.readOnly).toBe(true)
    press('q')
    expect(term.textarea!.readOnly).toBe(false)
  })

  it('★ 用死键(⌥N 之类)进来的:那记死键临时盖的只读到点撤掉,不能连这里的一起撤', () => {
    vi.useFakeTimers()
    try {
      open()
      parkDeadKeyComposition()
      expect(term.textarea!.readOnly, '前置:死键摘着').toBe(true)
      enterCopyMode()
      vi.advanceTimersByTime(1000)
      expect(term.textarea!.readOnly).toBe(true)
      press('q')
      expect(term.textarea!.readOnly).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['q', 'C-g', 'esc'])('%s 退出,不复制,键盘还给 shell', async (k) => {
    open()
    await write('abc')
    enterCopyMode()
    press(`C-space C-a ${k}`)
    expect(badge()).toBeUndefined()
    expect(term.hasSelection()).toBe(false)
    expect(writeText).not.toHaveBeenCalled()
    press('q')
    expect(sent).toEqual(['q'])
  })

  it('焦点在别处时,Esc 不来退它', () => {
    open()
    enterCopyMode()
    const box = document.body.appendChild(document.createElement('input'))
    box.focus()
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    expect(badge()).toBe('拷贝模式')
    box.remove()
  })

  it('全屏程序起来了就退出,并说一声', async () => {
    open()
    enterCopyMode()
    await write('\x1b[?1049h')
    expect(badge()).toBeUndefined()
    expect(currentMessage()).toContain('换了一屏')
  })

  it('用户给它绑了直接键,在终端里按得动', () => {
    open()
    const was = kbRef.current
    kbRef.current = { ...was, 'terminal-copy-mode': 'ctrl+t' }
    press('C-t')
    kbRef.current = was
    expect(badge()).toBe('拷贝模式')
    expect(sent).toEqual([])
  })
})

describe('★ 走', () => {
  it('⌃F ⌃B 一个字一个字走,宽字符是一步、光标盖两格;走过行尾到下一行', async () => {
    open()
    await write('a你b\nc')
    enterCopyMode()
    press('M-<')
    const seen: unknown[] = []
    for (let i = 0; i < 5; i++) {
      seen.push(point())
      press('C-f')
    }
    expect(seen).toEqual([[0, 0, 1], [0, 1, 2], [0, 3, 1], [0, 4, 1], [1, 0, 1]])
    press('C-f')
    expect(currentMessage()).toBe('已经到底了')
    press('C-b C-b C-b C-b')
    expect(point()).toEqual([0, 1, 2])
  })

  it('⌃N ⌃P 落在宽字符的前半格,路过短行不丢原来那一列', async () => {
    open()
    await write('abcdef\n你好吗\nx\nabcdef')
    enterCopyMode()
    press('M-< C-f C-f C-f C-n')
    expect(point()).toEqual([1, 2, 2])
    press('C-n')
    expect(point()).toEqual([2, 1, 1])
    press('C-n')
    expect(point()).toEqual([3, 3, 1])
    press('C-n')
    expect(currentMessage()).toBe('已经到底了')
    press('C-p C-p C-p')
    expect(point()).toEqual([0, 3, 1])
    press('C-p')
    expect(currentMessage()).toBe('已经到顶了')
  })

  it('⌃A ⌃E 按折行之前的那一整行算', async () => {
    open(5)
    await write('abcdefgh\nx')
    enterCopyMode()
    press('M-< C-e')
    expect(point()).toEqual([1, 3, 1])
    press('C-a')
    expect(point()).toEqual([0, 0, 1])
  })

  it('⌥F ⌥B 一个词一个词走,跨空行', async () => {
    open()
    await write('ab 你好 cd\n\n  ef')
    enterCopyMode()
    press('M-< M-f M-f')
    expect(point()).toEqual([0, 7, 1])
    press('M-f M-f')
    expect(point()).toEqual([2, 4, 1])
    press('M-f')
    expect(currentMessage()).toBe('已经到底了')
    press('M-b')
    expect(point()).toEqual([2, 2, 1])
    press('M-b M-b')
    expect(point()).toEqual([0, 3, 2])
  })

  it('⌥F ⌥B 的一个词和别处同一把尺:标点断开,行尾只剩标点就接着去下一行', async () => {
    open()
    await write('a/b.c --\n$ d\n--')
    enterCopyMode()
    press('M-< M-f M-f')
    expect(point()).toEqual([0, 3, 1])
    press('M-f M-f')
    expect(point()).toEqual([1, 3, 1])
    press('M-b M-b')
    expect(point()).toEqual([0, 4, 1])
    press('M-f M-f M-f')
    expect(point()).toEqual([2, 2, 1])
  })

  it('⌃V ⌥V 翻一屏留两行,光标和画面一起走', async () => {
    open()
    await write(Array.from({ length: 30 }, (_, i) => `L${i}`).join('\n'))
    enterCopyMode()
    expect(term.buffer.active.viewportY).toBe(25)
    press('M-v')
    expect([point()[0], term.buffer.active.viewportY]).toEqual([26, 22])
    press('M-<')
    expect([point()[0], term.buffer.active.viewportY]).toEqual([0, 0])
    press('C-v')
    expect([point()[0], term.buffer.active.viewportY]).toEqual([3, 3])
    press('M->')
    expect([point()[0], term.buffer.active.viewportY]).toEqual([29, 25])
  })
})

describe('★ 输出照常进来,画面不跟', () => {
  it('在底部进的也不跟;退出才回到底部', async () => {
    open()
    await write('1\n2\n3\n4\n5\n6')
    enterCopyMode()
    press('C-p')
    const top = term.buffer.active.viewportY
    await write('\n7\n8\n9')
    expect(term.buffer.active.viewportY).toBe(top)
    expect(point()[0]).toBe(4)
    expect(lineAt(term, 8).text).toBe('9')
    press('q')
    expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY)
  })

  it('回滚区满了往外掉行:光标、选区跟着那几行走', async () => {
    open(20, 3, 5)
    await write('a\nb\nc\nd\ne\nf\ng\nhhh')
    enterCopyMode()
    press('C-a C-space C-e')
    expect(term.getSelection()).toBe('hhh')
    await write('\ni\nj\nk')
    expect(point()[0]).toBe(4)
    expect(term.getSelection()).toBe('hhh')
    // 连光标那行都掉出去了:退到最上面,不留在一个不存在的行上。
    await write('\nl\nm\nn\no\np\nq')
    expect(point()).toEqual([0, 0, 1])
    press('C-n')
    expect(point()[0]).toBe(1)
  })

  const LINES = Array.from({ length: 30 }, (_, i) => `L${i}`).join('\n')
  const place = (): number[] => [term.buffer.active.viewportY, ...point()]

  // 进度条、整屏刷新都是「擦掉重画」,xterm 会让那几行的标记失效 —— 和「从回滚区掉出去」长得一样。
  it.each([
    ['整屏重画', '\x1b[H\x1b[2Jnew'],
    ['光标上移、擦到底再写', '\x1b[2A\r\x1b[Jp1\np2\np3']
  ])('程序把光标那几行%s:画面和光标留在原处', async (_, redraw) => {
    open()
    await write(`${LINES}\np1\np2\np3`)
    enterCopyMode()
    press('C-p')
    const before = place()
    expect(before).toEqual([28, 31, 2, 1])
    await write(redraw)
    expect(place()).toEqual(before)
  })

  it('选着的几行被重画:起点还在那儿,选中的是新画的字', async () => {
    open()
    await write(`${LINES}\np1\np2\np3`)
    enterCopyMode()
    press('C-p C-a C-space C-n C-e')
    await write('\x1b[2A\r\x1b[Jq1\nq2\nq3')
    expect(term.getSelection()).toBe('q2\nq3')
    await write('\x1b[H\x1b[2J') // 接着又整屏来一遍
    await write('\x1b[Ba\nb\nc\nd')
    expect(term.getSelection()).toBe('c\nd')
  })

  it('回滚区满着的时候重画还多吐了几行:跟着往上挪同样几行', async () => {
    open(20, 5, 10)
    await write(LINES)
    enterCopyMode()
    press('C-p C-p')
    expect(place()).toEqual([10, 12, 3, 1]) // L27
    // 最后两行擦掉重写,又多写三行 ⇒ 头上掉三行。
    await write('\x1b[3A\r\x1b[Ja\nb\nc\nd\ne\nf\ng')
    expect(place()).toEqual([7, 9, 3, 1])
    expect(lineAt(term, 9).text).toBe('b')
  })

  it('拿鼠标选着的时候重画,不把那段选区换掉', async () => {
    open()
    await write('abcdef\nxyz')
    enterCopyMode()
    host.querySelector('.xterm')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    term.select(1, 0, 2)
    await write('\r\x1b[Jnew')
    expect(term.getSelection()).toBe('bc')
    expect(point()).toEqual([1, 3, 1])
  })

  it('改宽度重新折行:光标和选区起点还在原来那个字上', async () => {
    open(10)
    await write('前\nabcd你好efgh\nxyz')
    enterCopyMode()
    press('M-< C-n C-f C-space C-e C-b C-b')
    expect(term.getSelection()).toBe('bcd你好ef')
    for (const cols of [20, 5, 9]) {
      term.resize(cols, 5)
      expect(term.getSelection(), `${cols} 列`).toBe('bcd你好ef')
    }
  })
})

describe('★ 选和复制', () => {
  it('⌃⎵ 起、⏎ 复制:中文不多不少,进剪贴板也进杀死环,说一声,退出', async () => {
    open()
    await write('看a你好b')
    enterCopyMode()
    press('C-a C-f C-space')
    expect(badge()).toBe('拷贝模式 · 正在选')
    press('C-f C-f C-f enter')
    await copied('a你好')
    expect(ringSnapshot().entries[0]).toBe('a你好')
    expect(currentMessage()).toContain('已复制')
    expect(badge()).toBeUndefined()
  })

  it('折行的接成一行,跨行的带换行;⌥W 一样;不和前面剪的接成一条', async () => {
    open(5)
    await write('abcdefgh\n12345\nxy')
    enterCopyMode()
    killText('之前')
    press('M-< C-space C-n C-n C-e M-w')
    await copied('abcdefgh\n12345')
  })

  it('没选就复制光标那一整行;空行不退出,说清楚', async () => {
    open(5)
    await write('abcdefgh\n\nx')
    enterCopyMode()
    press('C-p enter')
    expect(writeText).not.toHaveBeenCalled()
    expect(currentMessage()).toContain('空的')
    press('C-p enter')
    await copied('abcdefgh')
  })

  it('全屏程序里也能用:光标那一格不算选中', async () => {
    open()
    await write('\x1b[?1049h你好 vim')
    enterCopyMode()
    press('C-a')
    expect(term.getSelection()).toBe('你')
    press('C-space C-f C-f')
    expect(term.getSelection()).toBe('你好')
    press('C-space')
    press('enter')
    await copied('你好 vim')
  })

  it('拿鼠标另选一段,就复制鼠标选的', async () => {
    open()
    await write('abcdef')
    enterCopyMode()
    press('C-space C-a')
    host.querySelector('.xterm')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    term.select(1, 0, 2)
    await write('\nmore')
    press('enter')
    await copied('bc')
  })

  it('⌘A 全选(xterm 在 mac 上自己接)之后 ⏎,复制的是全部', async () => {
    open()
    await write('aa\nbb')
    enterCopyMode()
    press('C-space C-a D-a')
    term.selectAll() // jsdom 里 xterm 不认自己在 mac 上,替它按
    await write('\ncc')
    press('enter')
    await copied(expect.stringMatching(/^aa\nbb\ncc/))
  })
})

describe('★ 找', () => {
  const SEED = 'foo 一\nbar\nFoo 二\nfoo 三\nend'

  it('⌃R 往上、⌃S 往下,边打边跳;第几个、一共几个看得见;到头再按一次从头来', async () => {
    open()
    await write(SEED)
    enterCopyMode()
    press('C-r')
    type('foo')
    expect(badge()).toBe('往上找:foo 3/3')
    expect(point()).toEqual([3, 0, 1])
    press('C-r')
    expect(point()).toEqual([2, 0, 1])
    press('C-r C-r')
    expect(badge()).toContain('找不到:foo')
    expect(point()).toEqual([0, 0, 1])
    press('C-r')
    expect(point()).toEqual([3, 0, 1])
    press('C-r C-s')
    expect(badge()).toBe('往下找:foo 3/3')
    expect(point()).toEqual([3, 3, 1])
  })

  it('大小写:打了大写才分;⌫ 回到前面更近的那处;中文找得到、落点不歪', async () => {
    open()
    await write(SEED)
    enterCopyMode()
    press('M-< C-s')
    type('Foo')
    expect(point()).toEqual([2, 3, 1])
    press('bs bs bs')
    mode.take('三') // 输入法上屏的字走 onData
    expect(term.getSelection()).toBe('三')
    expect(point()).toEqual([3, 6, 1])
  })

  it('⏎ 停在这处、模式还在;⌃G 第一下回到出发的地方,第二下才退出', async () => {
    open()
    await write(SEED)
    enterCopyMode()
    press('M-< C-s')
    type('bar')
    press('C-g')
    expect(point()).toEqual([0, 0, 1])
    expect(badge()).toBe('拷贝模式')
    press('C-s C-s') // 接着找上一个词
    expect(badge()).toBe('往下找:bar 1/1')
    press('enter')
    expect(badge()).toBe('拷贝模式')
    expect(point()).toEqual([1, 3, 1])
    press('C-g')
    expect(badge()).toBeUndefined()
  })

  it('定了起点再找,选区一路拉过去;找的时候按别的命令 = 停下并执行它', async () => {
    open()
    await write(SEED)
    enterCopyMode()
    press('M-< C-space C-s')
    type('bar')
    expect(term.getSelection()).toBe('foo 一\nbar')
    press('C-a enter')
    await copied('foo 一\n')
  })

  it('折在两排里的词也找得到', async () => {
    open(5)
    await write('abcfoobar\nx')
    enterCopyMode()
    press('C-r')
    type('foob')
    expect(term.getSelection()).toBe('foob')
  })
})
