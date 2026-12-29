// @vitest-environment jsdom
//
// isearch 的 DOM 半边(它与 mark 的来往也在内),外加 ⌘F 用的那个计数(`allHits`)。
//
// 计数错了不会报错,只是「3/17」变成了一句假话,而人正照着它决定"还要不要接着按"。
// 高亮有没有和字对齐、滚没滚到位,jsdom 里没有排版,量不出来 —— 那得真浏览器。

// ⚠️ ui-shared 在**模块加载时**就读 `window.api.platform`(kbRef 的初值),而静态 import
//    会被提到文件顶 —— 所以桥必须先立、再动态 import。同 alt-glyph-guard.test.ts。
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'

;(window as unknown as { api: unknown }).api = { platform: 'darwin' }

const { allHits, configureIsearch, isearchActive, isearchBy, resetIsearch, startIsearch, toggleWordSearch } = await import('./isearch')

describe('allHits', () => {
  it('空查询串给空数组(还没打字时不该有分数)', () => {
    expect(allHits('随便什么', '')).toEqual([])
  })

  it('数的是起点,按文档序', () => {
    expect(allHits('foo bar foo', 'foo')).toEqual([0, 8])
  })

  /**
   * ★ 命中**不重叠**地数:`aaaa` 里搜 `aa` 是 2 个,不是 3 个。
   *
   * 判据不是"数学上有几处",而是**一路按 ⌃S 会停几次** —— 搜索的下一步是从命中的末尾
   * 接着找(见 locate 与 search 的步进)。数成 3 的话那个 `/3` 永远数不到,人会以为
   * 「还有一个没找到」而反复按。
   */
  it('★ 不重叠:aaaa 里的 aa 是 2 个,和「按 ⌃S 会停几次」对得上', () => {
    expect(allHits('aaaa', 'aa')).toEqual([0, 2])
  })

  /**
   * ★ smart case,和 locate 用的是同一条规矩(fold):全小写的查询串不分大小写,
   * 带了大写就精确匹配。两处若漂了,分母会和实际能跳到的地方对不上。
   */
  it('★ 全小写不分大小写', () => {
    expect(allHits('TODO todo ToDo', 'todo')).toEqual([0, 5, 10])
  })

  it('★ 带大写就精确匹配(那是在筛)', () => {
    expect(allHits('TODO todo ToDo', 'TODO')).toEqual([0])
  })

  it('一个都没有时是空数组(不是 null —— 调用方直接读 .length)', () => {
    expect(allHits('foo', 'zzz')).toEqual([])
  })
})

// ── 输入框里的一整趟 ────────────────────────────────────────────────────────
// 找到哪儿、回绕、历史这些判断在 emacs/isearch.test.ts 里逐条对过真 Emacs;这里验的是
// 按键真的接上了、焦点和选区交接得对、提示说的是实话。

const { configureCancelRouting, registerCancel, resetCancelStack, CANCEL_LEVEL } = await import('./cancel-stack')
const { currentMessage, resetEcho } = await import('./echo')
const { eventSignature, kbRef } = await import('./ui-shared')
const { hasMark, hasTextMark, placeAt, pointOf, regionBounds, runPointCommand, runTextPointCommand } = await import('./point')
const { fieldMarks } = await import('./text-mark')
const { resetPrefixArg, startCommandArgs } = await import('./prefix-arg')

/** ⌃ ⌥ ⇧ 前缀 + 键名,按在此刻拿着焦点的元素上。返回那个事件,看它有没有被拦下。 */
function press(combo: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const [, mods, key] = /^([⌃⌥⇧]*)(.+)$/u.exec(combo)!
  const code = /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : key
  const e = new KeyboardEvent('keydown', {
    key,
    code,
    ctrlKey: mods.includes('⌃'),
    altKey: mods.includes('⌥'),
    shiftKey: mods.includes('⇧'),
    bubbles: true,
    cancelable: true,
    ...init
  })
  document.activeElement!.dispatchEvent(e)
  return e
}
const type = (s: string): void => [...s].forEach((c) => press(c))
const compose = (kind: 'start' | 'update' | 'end', data: string): boolean =>
  document.activeElement!.dispatchEvent(new CompositionEvent(`composition${kind}`, { data, bubbles: true }))

let clip = ''
beforeEach(() => {
  ;(window as unknown as { api: unknown }).api = {
    platform: 'darwin',
    clipboard: { readText: () => Promise.resolve(clip), writeText: () => {} },
    shortcuts: { noteLocalCommand: () => {} }
  }
  configureCancelRouting({
    signatureOf: () => kbRef.current.cancel,
    signatureFor: eventSignature,
    capturing: () => false
  })
})
afterEach(() => {
  resetIsearch()
  resetCancelStack()
  resetEcho()
})

describe('在输入框里搜', () => {
  const TEXT = 'foo bar baz\nfoo bar baz\n'
  let box: HTMLDivElement
  let ta: HTMLTextAreaElement

  const caret = (): number[] => [ta.selectionStart, ta.selectionEnd]
  const start = (at: number, dir: 'forward' | 'backward' = 'forward'): void => {
    ta.focus()
    ta.setSelectionRange(at, at)
    startIsearch(dir, { kind: 'field', el: ta })
  }

  beforeEach(() => {
    document.body.innerHTML = '<div data-focus-region="scratch"><textarea></textarea></div><input id="other">'
    box = document.querySelector('div')!
    ta = document.querySelector('textarea')!
    ta.value = TEXT
  })

  it('边打边找,⏎ 停在命中上,焦点回到输入框,一个字都没打进去', () => {
    start(0)
    type('ba')
    expect(currentMessage()).toBe('往下找:ba 1/4 · ⌃G 回原处')
    press('⌃s')
    expect(currentMessage()).toBe('往下找:ba 2/4 · ⌃G 回原处')
    press('Enter')
    expect(isearchActive()).toBe(false)
    expect(document.activeElement).toBe(ta)
    expect(caret()).toEqual([10, 10])
    expect(ta.value).toBe(TEXT)
    expect(currentMessage()).toBe('')
  })

  it('⌃M 也是落定;⇧⏎ 下一个、⌥⇧⏎ 上一个', () => {
    start(0)
    type('ba')
    press('⇧Enter')
    press('⇧Enter')
    expect(currentMessage()).toContain('3/4')
    press('⌥⇧Enter') // 换方向先停在同一处的另一头
    press('⌥⇧Enter')
    expect(currentMessage()).toBe('往上找:ba 2/4 · ⌃G 回原处')
    press('⌃m')
    expect(caret()).toEqual([8, 8])
  })

  it('⌃W 接着取词,⌫ 退回上一步的命中(不是从起点重搜)', () => {
    start(4)
    press('⌃w')
    press('⌃w')
    expect(currentMessage()).toContain('往下找:bar baz 1/2')
    press('Backspace')
    expect(currentMessage()).toContain('往下找:bar 1/2')
    press('⌃s')
    press('Backspace')
    press('Enter')
    expect(caret()).toEqual([7, 7])
  })

  it('刚打完大写、⇧ 还没松就按 ⌫:退的是查询串,不是输入框里的字', () => {
    start(0)
    type('ba')
    const e = press('⇧Backspace')
    expect(e.defaultPrevented).toBe(true)
    expect(currentMessage()).toContain('往下找:b 1/4')
  })

  for (const key of ['⌃g', 'Escape'])
    it(`${key}:找不到时先退回找得到的那段,再按才回到出发的地方`, () => {
      ta.setSelectionRange(5, 5)
      start(5)
      type('bazq')
      expect(currentMessage()).toBe('找不到:bazq(⌃G 退回「baz」)')
      press(key)
      expect(currentMessage()).toContain('往下找:baz 1/2')
      press(key)
      expect(isearchActive()).toBe(false)
      expect(document.activeElement).toBe(ta)
      expect(caret()).toEqual([5, 5])
    })

  it('到底先说找不到,再按一次才从头来', () => {
    start(14)
    type('foo')
    expect(currentMessage()).toBe('找不到:foo(再按一次从头找,⌃G 退回重打)')
    press('⌃s')
    expect(currentMessage()).toBe('往下找(已从头开始):foo 1/2 · ⌃G 回原处')
    press('⌃s')
    expect(currentMessage()).toBe('往下找(绕了一圈,又过了出发点):foo 2/2 · ⌃G 回原处')
  })

  it('⌥P ⌥N 翻搜过的词;⌃G 退掉的那次不记', () => {
    for (const w of ['foo', 'baz']) {
      start(0)
      type(w)
      press('Enter')
    }
    start(0)
    type('bar')
    press('⌃g')
    start(0)
    press('⌥p')
    expect(currentMessage()).toContain(':baz ')
    press('⌥p')
    expect(currentMessage()).toContain(':foo ')
    press('⌥n')
    expect(currentMessage()).toContain(':baz ')
  })

  it('mac 上 ⌥N 是死键,带着输入法那个 229,照样认', () => {
    start(0)
    type('foo')
    press('Enter')
    start(0)
    const e = press('⌥n', { key: 'Dead', keyCode: 229 })
    expect(e.defaultPrevented).toBe(true)
    expect(currentMessage()).toContain(':foo ')
  })

  it('空着按 ⌃S = 重搜上一个词;从没搜过就说没有', () => {
    start(0)
    press('⌃s')
    expect(currentMessage()).toBe('往下找:还没搜过别的词')
    type('baz')
    press('Enter')
    start(0)
    press('⌃s')
    expect(currentMessage()).toContain('往下找:baz 1/2')
  })

  it('⌃Y 把剪切环最近一条接进查询串;落定之后 ⌥Y 不去换输入框里的字', async () => {
    clip = 'bar'
    start(0)
    press('⌃y')
    await vi.waitFor(() => expect(currentMessage()).toContain('往下找:bar 1/2'))
    press('Enter')
    expect(caret()).toEqual([7, 7])
    const { rotateYank } = await import('./kill-ring')
    expect(rotateYank()).toBeNull()
  })

  it('⌥R 切正则、⌥C 切大小写,都写在提示里;写到一半的正则说没写完', () => {
    start(0)
    press('⌥r')
    type('b[')
    expect(currentMessage()).toBe('往下找(正则):b[ · 正则还没写完')
    type('a]')
    expect(currentMessage()).toBe('往下找(正则):b[a] 1/4 · ⌃G 回原处')
    press('⌥c')
    expect(currentMessage()).toContain('(正则,分大小写)')
  })

  it('⌥S W 只找整词,写在提示里;正打着的词先不算完,历史记得它是整词', () => {
    ta.value = 'foobar foo foo bar'
    start(0)
    expect(toggleWordSearch(null)).toBe(true)
    type('foo')
    expect(currentMessage()).toBe('往下找(整词):foo · ⌃G 回原处') // 停在 foobar 上,那不算一处,不报第几个
    press('⌃s')
    expect(currentMessage()).toBe('往下找(整词):foo 1/2 · ⌃G 回原处')
    press('Enter')
    expect(caret()).toEqual([10, 10])
    start(0)
    press('⌃s')
    expect(currentMessage()).toBe('往下找(整词):foo 1/2 · ⌃G 回原处')
    press('⌥r')
    expect(currentMessage()).toMatch(/^往下找\(正则\):foo/)
  })

  it('⌥S W:没在搜时,有处可搜就搜起来,没有就说不行;给它绑了直接键也认', () => {
    ta.focus()
    ta.setSelectionRange(0, 0)
    expect(toggleWordSearch({ kind: 'field', el: ta })).toBe(true)
    expect(currentMessage()).toMatch(/^往下找\(整词\):/)
    kbRef.current = { ...kbRef.current, 'isearch-toggle-word': 'ctrl+alt+w' }
    press('⌃⌥w')
    expect(currentMessage()).toMatch(/^往下找:/)
    press('⌃g')
    expect(toggleWordSearch(null)).toBe(false)
    expect(isearchActive()).toBe(false)
  })

  it('⌃⌥S 起手就是正则,往下;搜着的时候再按是下一处', () => {
    ta.focus()
    ta.setSelectionRange(0, 0)
    expect(isearchBy('isearch-forward-regexp', { kind: 'field', el: ta })).toBe(true)
    press('f')
    press('.')
    press('o')
    expect(currentMessage()).toMatch(/^往下找\(正则\):f\.o 1\//)
    press('⌃⌥s')
    expect(currentMessage()).toMatch(/^往下找\(正则\):f\.o 2\//)
    press('⌥r')
    expect(currentMessage()).toMatch(/^往下找:f\.o/)
  })

  it('★ ⌃⌥R 起手就是正则,往上;搜着的时候再按是上一处,换着方向按还是正则', () => {
    ta.focus()
    ta.setSelectionRange(ta.value.length, ta.value.length)
    expect(isearchBy('isearch-backward-regexp', { kind: 'field', el: ta })).toBe(true)
    for (const k of ['f', '.', 'o']) press(k)
    const at = (): string => /(\d+)\/\d+/.exec(currentMessage() ?? '')?.[1] ?? ''
    expect(currentMessage()).toMatch(/^往上找\(正则\):f\.o/)
    const first = Number(at())
    press('⌃⌥r')
    expect(currentMessage()).toMatch(/^往上找\(正则\):f\.o/)
    expect(Number(at())).toBe(first - 1)
    press('⌃⌥s')
    press('⌃⌥s')
    expect(currentMessage()).toMatch(/^往下找\(正则\):f\.o/)
    press('⌃⌥r')
    expect(currentMessage()).toMatch(/^往上找\(正则\):f\.o/)
  })

  it('普通搜索搜着的时候按 ⌃⌥R:往上走,不改成正则', () => {
    ta.focus()
    ta.setSelectionRange(0, 0)
    isearchBy('isearch-forward', { kind: 'field', el: ta })
    type('foo')
    press('⌃⌥r')
    expect(currentMessage()).toMatch(/^往上找:foo/)
  })

  it('没做成的那一记也说一句,连按两次不会把它擦没', async () => {
    start(0)
    press('Backspace')
    expect(currentMessage()).toBe('往下找:已经退到头了')
    await new Promise((r) => setTimeout(r, 5)) // 回显区隔一拍才开始听下一记
    press('Backspace')
    expect(currentMessage()).toBe('往下找:已经退到头了')
  })

  describe('别的键 = 先落定,再把那一记执行掉', () => {
    it('输入框接得住的(⌥F):只执行一次,在命中处执行,浏览器不再管', () => {
      const seen: number[] = []
      box.addEventListener('keydown', (e) => {
        if (!e.altKey) return
        seen.push(ta.selectionStart)
        if (runTextPointCommand('forward-word', e.target as HTMLTextAreaElement)) e.preventDefault()
      })
      start(0)
      type('ba')
      const e = press('⌥f')
      expect(isearchActive()).toBe(false)
      expect(seen).toEqual([6])
      expect(caret()).toEqual([7, 7])
      expect(e.defaultPrevented).toBe(true)
    })
    it('没人接的(方向键):原来那一记放行,焦点已经在输入框上', () => {
      start(0)
      type('ba')
      const e = press('ArrowRight')
      expect(e.defaultPrevented).toBe(false)
      expect(document.activeElement).toBe(ta)
      expect(caret()).toEqual([6, 6])
    })
    it('主进程送来的(⌃X U、M-x、⌘ 键):落定在先,执行的人看到的已经是那块输入框', () => {
      const send: Record<string, (what: string) => void> = {}
      for (const on of ['onLocalCommand', 'onAppCommand', 'onZoomed', 'onRepeat', 'onLeader'])
        (window.api.shortcuts as unknown as Record<string, unknown>)[on] = (f: (what: string) => void) => void (send[on] ??= f)
      resetPrefixArg()
      startCommandArgs()
      start(0)
      type('ba')
      // 还归这次搜索管的:再找一下、开关整词、接着换;缩放只是通报一声。
      for (const id of ['isearch-forward', 'isearch-backward', 'isearch-toggle-word']) send.onLocalCommand(id)
      send.onAppCommand('query-replace')
      send.onZoomed('110')
      expect(isearchActive()).toBe(true)
      send.onLocalCommand('undo')
      expect(isearchActive()).toBe(false)
      expect(document.activeElement).toBe(ta)
      expect(caret()).toEqual([6, 6])
    })
  })

  it('选着一段的时候:搜到哪儿选到哪儿,⌃G 还原', () => {
    ta.focus()
    ta.setSelectionRange(4, 4)
    runTextPointCommand('set-mark', ta)
    startIsearch('forward', { kind: 'field', el: ta })
    type('baz')
    press('Enter')
    expect(caret()).toEqual([4, 11])
    startIsearch('forward', { kind: 'field', el: ta })
    type('foo')
    press('⌃g')
    expect(caret()).toEqual([4, 11])
  })

  it('输入法:候选跟着找、不报找不到;上屏的整段 ⌫ 一次退掉;组字中的键不碰', async () => {
    ta.value = '先找 zhao,再找找看'
    start(0)
    compose('start', '')
    compose('update', 'zhaop')
    expect(currentMessage()).toBe('往下找:zhaop · ⌃G 回原处')
    await new Promise((r) => setTimeout(r, 5))
    const e = press('ArrowDown', { isComposing: true })
    expect(e.defaultPrevented).toBe(false)
    expect(isearchActive()).toBe(true)
    expect(currentMessage()).toBe('往下找:zhaop · ⌃G 回原处') // 选候选词的键不把提示擦掉
    compose('end', '找找')
    expect(currentMessage()).toContain('往下找:找找 1/1')
    press('Backspace')
    expect(currentMessage()).toContain('往下找:(打字开始找')
  })

  it('开在一块面板里:Esc 先退搜索,再按一次才轮到关面板', () => {
    const close = vi.fn(() => true)
    registerCancel(CANCEL_LEVEL.PANEL, close, 'scratch')
    registerCancel(CANCEL_LEVEL.OVERLAY, close, 'scratch')
    start(0)
    type('ba')
    press('Escape')
    expect([isearchActive(), close.mock.calls.length]).toEqual([false, 0])
    press('Escape')
    expect(close).toHaveBeenCalledOnce()
  })

  it('焦点被拿走 = 落定,不抢回来;那边收起来还焦点时,转给输入框', () => {
    start(0)
    type('baz')
    const sink = document.activeElement as HTMLElement
    document.getElementById('other')!.focus()
    expect(isearchActive()).toBe(false)
    expect(document.activeElement!.id).toBe('other')
    expect(caret()).toEqual([11, 11])
    sink.focus()
    expect(document.activeElement).toBe(ta)
    expect(box.querySelector('input')).toBeNull()
  })

  it('切去别的程序再回来(焦点还算在它身上):接着搜', () => {
    start(0)
    type('ba')
    document.activeElement!.dispatchEvent(new FocusEvent('blur'))
    expect(isearchActive()).toBe(true)
    type('z')
    expect(currentMessage()).toMatch(/^往下找:baz 1\/2/)
  })

  it('鼠标点下去 = 落定', () => {
    start(0)
    type('baz')
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    expect(isearchActive()).toBe(false)
    expect(document.activeElement).toBe(ta)
  })

  it('那块地方整个没了:下一记按键不再被它吃掉', () => {
    start(0)
    box.remove()
    const e = press('a')
    expect(isearchActive()).toBe(false)
    expect(e.defaultPrevented).toBe(false)
  })

  it('只有那块输入框换了一个(秘书收起 / 展开对话):同上', () => {
    start(0)
    ta.replaceWith(document.createElement('textarea'))
    const e = press('a')
    expect(isearchActive()).toBe(false)
    expect(e.defaultPrevented).toBe(false)
  })

  it('跳转环:挪了才记,⌃G 不记', () => {
    const pushed: unknown[] = []
    configureIsearch({ siteNow: () => ({ at: 'here' }) as never, pushSite: (x) => pushed.push(x), replace: () => {} })
    start(0)
    type('ba')
    press('⌃g')
    start(0)
    type('qqq')
    press('Enter')
    expect(pushed).toEqual([])
    start(0)
    type('ba')
    press('Enter')
    expect(pushed).toEqual([{ at: 'here' }])
  })

  describe('高亮', () => {
    const lit = (name: string): string[] => [...(reg.get(name) ?? [])].map((r) => `${r.startOffset}-${r.endOffset}`)
    let reg: Map<string, Set<Range>>
    beforeEach(() => {
      reg = new Map()
      vi.stubGlobal('CSS', { highlights: reg })
      vi.stubGlobal('Highlight', class extends Set<Range> {})
    })
    afterEach(() => void vi.unstubAllGlobals())

    it('当前那处一层、其余一层;退出就清,别人画的不动', () => {
      const mine = document.createRange()
      reg.set('selena-find', new Set([mine]))
      start(0)
      type('ba')
      expect(lit('selena-find-on')).toEqual(['4-6'])
      expect(lit('selena-find')).toEqual(['0-0', '8-10', '16-18', '20-22'])
      const sheet = box.querySelector('.field-hits')!
      expect(sheet.textContent).toBe(TEXT)
      press('Enter')
      expect(lit('selena-find-on')).toEqual([])
      expect([...reg.get('selena-find')!]).toEqual([mine])
      expect(box.querySelector('.field-hits')).toBeNull()
    })

    it('一行框(nowrap)里连打的空格、换行照样占位:textarea 不合并空白', () => {
      ta.style.whiteSpace = 'nowrap'
      start(0)
      expect(box.querySelector<HTMLElement>('.field-hits > div')!.style.whiteSpace).toBe('pre')
    })

    it('行高抄原样的倍数,不抄换算好的像素:两者取整不同,长稿子翻到后面会错开', () => {
      Object.assign(ta, { computedStyleMap: () => new Map([['line-height', '1.55']]) })
      ta.style.lineHeight = '21.7px'
      start(0)
      expect(box.querySelector<HTMLElement>('.field-hits > div')!.style.lineHeight).toBe('1.55')
    })
  })
})

// 真 Emacs 29.3:RET 落定而且挪过 ⇒ 出发的地方进 mark-ring(不激活);出发时正选着 ⇒ 不进,接着选。
describe('落定之后 mark 去哪儿了', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    Range.prototype.getBoundingClientRect ??= () => ({ top: 0, bottom: 0, width: 0, height: 0 }) as DOMRect
  })

  describe('输入框', () => {
    let ta: HTMLTextAreaElement
    beforeEach(() => {
      ta = document.body.appendChild(document.createElement('textarea'))
      ta.value = 'one two three'
      ta.focus()
      ta.setSelectionRange(1, 1)
    })

    it('出发的地方记着,没有在选', () => {
      startIsearch('forward', { kind: 'field', el: ta })
      type('tw')
      press('Enter')
      expect([ta.selectionStart, ta.selectionEnd]).toEqual([6, 6])
      expect(fieldMarks(ta)).toEqual({ mark: 1, active: false, ring: [] })
    })

    it('正选着:落定接着选,⌃G / Esc 退回来也还选着', () => {
      runTextPointCommand('set-mark', ta)
      runTextPointCommand('forward-word', ta)
      startIsearch('forward', { kind: 'field', el: ta })
      type('tw')
      press('Escape')
      expect([ta.selectionStart, ta.selectionEnd, hasTextMark(ta)]).toEqual([1, 3, true])
      startIsearch('forward', { kind: 'field', el: ta })
      type('tw')
      press('Enter')
      expect([ta.selectionStart, ta.selectionEnd, hasTextMark(ta)]).toEqual([1, 6, true])
    })
  })

  describe('对话', () => {
    let log: HTMLElement
    beforeEach(() => {
      log = document.body.appendChild(document.createElement('div'))
      log.innerHTML = '<div data-row="a">one</div><div data-row="b">two</div><div data-row="c">three</div>'
      placeAt(log, { row: 'a', offset: 1 })
    })

    it('出发的地方记着,没有在选', () => {
      startIsearch('forward', { kind: 'text', scope: log })
      type('tw')
      press('Enter')
      expect(pointOf(log)).toEqual({ row: 'b', offset: 2 })
      expect(hasMark(log)).toBe(false)
      runPointCommand('set-mark', log, { n: 4, given: true, bare: true })
      expect(pointOf(log)).toEqual({ row: 'a', offset: 1 })
    })

    it('正选着:落定接着选,Esc 退回来也还选着', () => {
      runPointCommand('set-mark', log)
      startIsearch('forward', { kind: 'text', scope: log })
      type('tw')
      press('Escape')
      expect(hasMark(log)).toBe(true)
      startIsearch('forward', { kind: 'text', scope: log })
      type('tw')
      press('Enter')
      expect(regionBounds(log)).toEqual({ from: { row: 'a', offset: 1 }, to: { row: 'b', offset: 2 } })
    })
  })
})
