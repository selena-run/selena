// @vitest-environment jsdom
//
// 渲染层这一侧的按键分发 —— 「这一记是 emacs 那两族的哪一条」以及「⌃U 的参数怎么用掉」。
//
// 主进程那一侧的同一个问题由 shared/keymap.test.ts 的 resolveKey 守着。两处**读的是
// 同一份键位表和同一张 layersOf**,所以它们不会给出不同的答案 —— 这里量的是渲染层
// 独有的那半:层由调用方声明、空绑定不匹配、以及前缀参数的取用规则。

// ⚠️ ui-shared 在**模块加载时**就读 `window.api.platform`(kbRef 的初值),而静态 import
//    会被提到文件顶 —— 所以桥必须先立、再动态 import。同 menu-nav.test.tsx 的做法。

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultKeybindings } from '../../shared/store'
import type { Given } from './emacs/prefix-arg'

const writeText = vi.fn()
const readText = vi.fn(async () => '')
;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  clipboard: { writeText, readText }
}

const {
  consumeArgDigit,
  consumeListArg,
  emacsCommandFor,
  isearchCommandFor,
  runEmacsInField,
  runLocalCommandAtFocus,
  setMacroRecording
} = await import('./emacs-keys')
const { registerLocalRunner } = await import('./local-command')
const { resetPrefixArg, argPending, peekArg, pushUniversal, takeArg } = await import('./prefix-arg')
const { configureKillRingUi, resetKillRing, ringSnapshot } = await import('./kill-ring')
const { currentMessage, resetEcho } = await import('./echo')
const { kbRef } = await import('./ui-shared')

const KB = defaultKeybindings('darwin')

/** 造一记真的 KeyboardEvent(eventSignature 读的是 key/code/修饰键)。 */
function ev(key: string, code: string, mods: Partial<Record<'ctrl' | 'meta' | 'alt' | 'shift', boolean>> = {}): KeyboardEvent {
  return new KeyboardEvent('keydown', {
    key,
    code,
    ctrlKey: !!mods.ctrl,
    metaKey: !!mods.meta,
    altKey: !!mods.alt,
    shiftKey: !!mods.shift
  })
}

beforeEach(() => {
  document.body.innerHTML = ''
  kbRef.current = { ...KB }
  resetPrefixArg()
  resetKillRing()
  resetEcho()
  writeText.mockClear()
  readText.mockClear()
})

function ta(value = 'hello world', at = 0): HTMLTextAreaElement {
  const el = document.createElement('textarea')
  el.value = value
  document.body.appendChild(el)
  el.setSelectionRange(at, at)
  return el
}

describe('emacsCommandFor —— 这一记是哪一条', () => {
  it('认得 ⌃N / ⌥F / ⌃⎵', () => {
    expect(emacsCommandFor(ev('n', 'KeyN', { ctrl: true }), 'chat')).toBe('next-line')
    // ⚠️ 2026-08-15 起 Meta 那半边落在 **⌥** 上,而 macOS 的 ⌥+字母会**合成字形**
    //    (⌥F → `ƒ`)—— 所以这里故意把 `key` 写成 `ƒ`:只有从 `code` 取键名才认得出来。
    //    keySignature 里 `alt || shift` 才回落到 code 的那个分支,整半边键位都靠它。
    expect(emacsCommandFor(ev('ƒ', 'KeyF', { alt: true }), 'composer')).toBe('forward-word')
    expect(emacsCommandFor(ev(' ', 'Space', { ctrl: true }), 'chat')).toBe('set-mark')
  })

  it('组字中的键全归输入法:⌃N 是翻候选,⌃S 也不该弹出搜索', () => {
    const composing = (key: string, code: string): KeyboardEvent =>
      new KeyboardEvent('keydown', { key, code, ctrlKey: true, isComposing: true })
    expect(isearchCommandFor(ev('s', 'KeyS', { ctrl: true }), 'composer')).toBe('isearch-forward')
    expect(emacsCommandFor(composing('n', 'KeyN'), 'composer')).toBeNull()
    expect(isearchCommandFor(composing('s', 'KeyS'), 'composer')).toBeNull()
    expect(isearchCommandFor(composing('r', 'KeyR'), 'scratch')).toBeNull()
  })

  // ★ ⌃@(⌃⇧2)是 set-mark 的第二个键。⌃⎵ 在 macOS 上常被「切换输入法」吃掉,这一记是
  //   中文用户手上**真正按得出来**的那个。断言的是:认出来时就已经解成本尊 —— 下游的 switch
  //   和宏记账从来见不到 `set-mark-alt`。`key` 故意写成 `@`:shift 按着要从 code 取键。
  it('★ ⌃@ 在草稿纸 / 输入框 / 对话 / 编辑器四处都认成 set-mark 本尊', () => {
    const cAt = ev('@', 'Digit2', { ctrl: true, shift: true })
    for (const layer of ['scratch', 'composer', 'chat', 'editor'] as const) {
      expect(emacsCommandFor(cAt, layer), layer).toBe('set-mark')
    }
    // 终端不在这一族的层里 —— ⌃@ 在 shell 里是 NUL(emacs -nw 的 set-mark),不能抢。
    expect(emacsCommandFor(cAt, 'terminal')).toBeNull()
  })

  it('★ ⌃@ 和 ⌃⎵ 是同一条命令、同一个 mark:挨着按就是撤掉选中', () => {
    const el = ta('hello world', 0)
    expect(runEmacsInField(emacsCommandFor(ev(' ', 'Space', { ctrl: true }), 'scratch')!, el)).toBe(true)
    const a = emacsCommandFor(ev('@', 'Digit2', { ctrl: true, shift: true }), 'scratch')!
    runEmacsInField(a, el)
    runEmacsInField('forward-word', el)
    expect([el.selectionStart, el.selectionEnd], '⌃@ 应当撤掉 ⌃⎵ 放下的那个').toEqual([5, 5])
    // 走开了再按:在这儿重设,接着的移动从这儿拉
    runEmacsInField(a, el)
    runEmacsInField('forward-word', el)
    expect([el.selectionStart, el.selectionEnd]).toEqual([5, 11])
  })

  it('解绑了别名,⌃@ 就不响应(⌃⎵ 不受影响)', () => {
    kbRef.current = { ...KB, 'set-mark-alt': '' }
    expect(emacsCommandFor(ev('@', 'Digit2', { ctrl: true, shift: true }), 'scratch')).toBeNull()
    expect(emacsCommandFor(ev(' ', 'Space', { ctrl: true }), 'scratch')).toBe('set-mark')
  })

  // 反过来钉一遍:同一个 code,换个修饰键就不该是这一族。⌘F 是查找(编辑器里是
  // 查找框,见 monaco.ts),它绝不能还认成「前进一个词」—— 认走了就等于 ⌘ 那半边没真正让出来。
  it('⌘F 不是「前进一个词」(同一个 code,不同修饰键)', () => {
    expect(emacsCommandFor(ev('f', 'KeyF', { meta: true }), 'composer')).toBeNull()
  })

  // ★ 层由调用方声明。对话记录是**只读**的,所以「剪到行尾」在那儿不该被认出来 ——
  //   认出来就会被吞掉,而按下去什么都不发生(「面板撒谎比面板不存在更糟」的按键版)。
  // 附加键(shared/key-aliases.ts)。`key` 写成按出来的字:⌃⇧- 是 `_`,⌥⇧- 是破折号。
  it('⌃⇧- 是撤销、⌥⇧- 是重做,主键照旧;对话记录里两样都不算数', () => {
    const under = ev('_', 'Minus', { ctrl: true, shift: true })
    const dash = ev('—', 'Minus', { alt: true, shift: true })
    for (const layer of ['composer', 'editor', 'scratch', 'minibuffer', 'helm'] as const) {
      expect(emacsCommandFor(under, layer), layer).toBe('undo')
      expect(emacsCommandFor(dash, layer), layer).toBe('redo')
      expect(emacsCommandFor(ev('/', 'Slash', { ctrl: true }), layer), layer).toBe('undo')
    }
    expect(emacsCommandFor(under, 'chat')).toBeNull()
    expect(emacsCommandFor(under, 'terminal')).toBeNull()
  })

  it('附加键被别的命令占走就让位;解绑主键不影响它', () => {
    const under = ev('_', 'Minus', { ctrl: true, shift: true })
    kbRef.current = { ...KB, undo: '' }
    expect(emacsCommandFor(under, 'composer')).toBe('undo')
    kbRef.current = { ...KB, 'kill-line': 'ctrl+shift+-' }
    expect(emacsCommandFor(under, 'composer')).toBe('kill-line')
    kbRef.current = { ...KB, 'toggle-terminal': 'ctrl+shift+-' }
    expect(emacsCommandFor(under, 'composer'), '整格归那条,不会因为层不同又变回撤销').toBeNull()
  })

  it('★ 层不对就不认 —— ⌃K 在只读的对话记录里不算数', () => {
    expect(emacsCommandFor(ev('k', 'KeyK', { ctrl: true }), 'composer')).toBe('kill-line')
    expect(emacsCommandFor(ev('k', 'KeyK', { ctrl: true }), 'chat')).toBeNull()
  })

  it('★ 复制区域是唯一在只读正文里认的那条', () => {
    // `∑` 是 ⌥W 的合成字形 —— 同上,签名从 code 取。
    expect(emacsCommandFor(ev('∑', 'KeyW', { alt: true }), 'chat')).toBe('kill-ring-save')
    // ⌘W 已经归「关闭标签」(2026-08-15),这一族不该再认它。
    expect(emacsCommandFor(ev('w', 'KeyW', { meta: true }), 'chat')).toBeNull()
  })

  it('★ 终端层里一条都不认(⌃A 是 readline 的行首、⌃S 是 XOFF)', () => {
    for (const [k, c] of [['a', 'KeyA'], ['e', 'KeyE'], ['k', 'KeyK'], ['y', 'KeyY'], ['w', 'KeyW']]) {
      expect(emacsCommandFor(ev(k, c, { ctrl: true }), 'terminal'), `⌃${k} 不该被认走`).toBeNull()
    }
  })

  it('解绑了(空串)就不匹配 —— 别让一记裸键 match 上一整片解绑的动作', () => {
    kbRef.current = { ...KB, 'next-line': '' }
    expect(emacsCommandFor(ev('n', 'KeyN', { ctrl: true }), 'chat')).toBeNull()
  })

  it('读的是**当前生效**的键位,不是默认值', () => {
    kbRef.current = { ...KB, 'next-line': 'ctrl+alt+9' }
    expect(emacsCommandFor(ev('n', 'KeyN', { ctrl: true }), 'chat')).toBeNull()
    expect(emacsCommandFor(ev('9', 'Digit9', { ctrl: true, alt: true }), 'chat')).toBe('next-line')
  })

  it('纯修饰键给 null(按 ⌘ 时先到的是一记单独的 Meta)', () => {
    expect(emacsCommandFor(ev('Meta', 'MetaLeft', { meta: true }), 'chat')).toBeNull()
  })

  // ── 行内编辑那一族(2026-08-17)──────────────────────────────────────────
  // 三族**共用一次遍历**,所以这几条同时也在钉「第三张表真的被并进去了」——
  // 漏掉的表现是 ⌃D 在输入框里没反应,而它没有任何报错。
  it('认得 ⌃D / ⌃T / ⌥T / ⌥U(⌥ 那两条的 key 是合成字形)', () => {
    expect(emacsCommandFor(ev('d', 'KeyD', { ctrl: true }), 'composer')).toBe('delete-char')
    expect(emacsCommandFor(ev('t', 'KeyT', { ctrl: true }), 'composer')).toBe('transpose-chars')
    expect(emacsCommandFor(ev('†', 'KeyT', { alt: true }), 'composer')).toBe('transpose-words')
    expect(emacsCommandFor(ev('¨', 'KeyU', { alt: true }), 'composer')).toBe('upcase-word')
  })

  // ★ 这一族的判据是"能改字",所以只读的对话记录里一条都不认 —— 认走了就是按下去
  //   什么都不发生。而**单行框里全认**:那正是这次加 `text-line` 那层家谱的全部目的。
  it('★ 对话记录里一条都不认,minibuffer / helm 里全认', () => {
    expect(emacsCommandFor(ev('d', 'KeyD', { ctrl: true }), 'chat')).toBeNull()
    expect(emacsCommandFor(ev('d', 'KeyD', { ctrl: true }), 'minibuffer')).toBe('delete-char')
    expect(emacsCommandFor(ev('†', 'KeyT', { alt: true }), 'helm')).toBe('transpose-words')
  })

  // 顺带把光标那一族分的那两档也钉一遍:「往前走一个字」在单行框里说得通,
  // 「往下走一行」不说得通 —— 后者在 minibuffer 里被认走的话,⌃N 就翻不动候选列表了。
  it('★ 单行框里只继承得到「说得通的那几条」光标命令', () => {
    expect(emacsCommandFor(ev('ƒ', 'KeyF', { alt: true }), 'minibuffer')).toBe('forward-word')
    expect(emacsCommandFor(ev('n', 'KeyN', { ctrl: true }), 'minibuffer')).toBeNull()
    expect(emacsCommandFor(ev(' ', 'Space', { ctrl: true }), 'helm')).toBeNull() // ⌃⎵ 归 helm 自己标记
  })

  // ── 撤销/重做(2026-09-11)── 复用 EDIT_LAYERS,判据和认定方式和上面那一族一样。
  it('认得 ⌃/ / ⌃⇧/,且和就地改字那一族同一份层集(chat 不认、minibuffer/helm 都认)', () => {
    expect(emacsCommandFor(ev('/', 'Slash', { ctrl: true }), 'composer')).toBe('undo')
    expect(emacsCommandFor(ev('/', 'Slash', { ctrl: true, shift: true }), 'composer')).toBe('redo')
    expect(emacsCommandFor(ev('/', 'Slash', { ctrl: true }), 'chat')).toBeNull()
    expect(emacsCommandFor(ev('/', 'Slash', { ctrl: true }), 'minibuffer')).toBe('undo')
    expect(emacsCommandFor(ev('/', 'Slash', { ctrl: true }), 'helm')).toBe('undo')
  })

  it('待办面板认 ⌃/(撤最近一次待办改动)和 ⌃S(进搜索框),不认重做', () => {
    expect(emacsCommandFor(ev('/', 'Slash', { ctrl: true }), 'tasks')).toBe('undo')
    expect(emacsCommandFor(ev('/', 'Slash', { ctrl: true, shift: true }), 'tasks')).toBeNull()
    expect(isearchCommandFor(ev('s', 'KeyS', { ctrl: true }), 'tasks')).toBe('isearch-forward')
  })
})

describe('⌃U 前缀参数', () => {
  it('按下 ⌃U 进等待态', () => {
    const el = ta()
    expect(argPending()).toBe(false)
    const cmd = emacsCommandFor(ev('u', 'KeyU', { ctrl: true }), 'composer')
    expect(cmd).toBe('universal-argument')
    expect(runEmacsInField(cmd!, el)).toBe(true)
    expect(argPending()).toBe(true)
  })

  // ★ 不吃掉这一记的话,`5` 会被原样打进输入框 —— 表现是"按 ⌃U 之后打数字会漏字"。
  it('★ 等待态里裸数字被吃掉', () => {
    const el = ta()
    runEmacsInField('universal-argument', el)
    expect(consumeArgDigit(ev('5', 'Digit5'))).toBe(true)
  })

  it('★ 带修饰键的数字放行(⌘3 是切标签)', () => {
    const el = ta()
    runEmacsInField('universal-argument', el)
    expect(consumeArgDigit(ev('3', 'Digit3', { meta: true }))).toBe(false)
  })

  it('没在等待态时数字一律放行', () => {
    expect(consumeArgDigit(ev('5', 'Digit5'))).toBe(false)
  })

  it('★ ⌃U 3 ⌥D:真的剪掉三个词', async () => {
    const el = ta('one two three four', 0)
    runEmacsInField('universal-argument', el)
    consumeArgDigit(ev('3', 'Digit3'))
    runEmacsInField('kill-word', el)
    // 异步(kill 那族走 Promise 链),让出一轮
    await new Promise((r) => setTimeout(r, 0))
    expect(el.value).toBe(' four')
    expect(argPending(), '参数用完就该清掉').toBe(false)
  })

  // ★ 参数**必须被取走**,哪怕这条命令不按次数跑。留着的话它会溜给下一条命令 ——
  //   表现是"我明明按的是 ⌃N,它一下走了五行",而人早就忘了自己按过 ⌃U。
  it('★ 用不上次数的命令也要把参数吃掉(⌃⎵)', () => {
    const el = ta()
    runEmacsInField('universal-argument', el)
    consumeArgDigit(ev('5', 'Digit5'))
    runEmacsInField('set-mark', el)
    expect(argPending(), '参数没被吃掉,会溜给下一条命令').toBe(false)
  })

  it('★ ⌃U 3 ⌥F:走三个词,不是一个', () => {
    const el = ta('one two three four five', 0)
    runEmacsInField('universal-argument', el)
    consumeArgDigit(ev('3', 'Digit3'))
    runEmacsInField('forward-word', el)
    expect(el.value.slice(0, el.selectionStart)).toBe('one two three')
  })

  it('不带数字的 ⌃U 是 4 遍', () => {
    const el = ta('a b c d e f g h', 0)
    runEmacsInField('universal-argument', el)
    runEmacsInField('forward-word', el)
    expect(el.value.slice(0, el.selectionStart)).toBe('a b c d')
  })
})

// ── 不是按键来的(M-x、前缀键、宏重放)───────────────────────────────────────
describe('★ runLocalCommandAtFocus', () => {
  it('输入框:带着数字跑,做了 / 没得做分得清', async () => {
    const el = ta('one two three four', 0)
    el.focus()
    expect(runLocalCommandAtFocus('forward-word', 3)).toBe('done')
    expect(el.selectionStart).toBe('one two three'.length)
    expect(runLocalCommandAtFocus('forward-word', 0), '自己说过话了').toBe('done')
    expect(currentMessage()).toBe('参数是 0,什么都没动')
    expect(runLocalCommandAtFocus('kill-line', null)).toBe('done')
    await new Promise((r) => setTimeout(r, 0))
    expect(el.value).toBe('one two three')
    el.readOnly = true
    expect(runLocalCommandAtFocus('kill-word', null)).toBe('nothing')
  })

  it('没给数字就是一次,不去拿别人正在攒的那个', () => {
    const el = ta('one two three', 0)
    el.focus()
    pushUniversal()
    expect(runLocalCommandAtFocus('forward-word', null)).toBe('done')
    expect(el.selectionStart).toBe(3)
    expect(peekArg()).toBe(4)
  })

  it('输入框里 ⌃F ⌃N 那几条平时归浏览器走,这儿替它走一步', () => {
    const el = ta('abc', 0)
    el.focus()
    const modify = vi.fn()
    vi.spyOn(window, 'getSelection').mockReturnValue({ modify } as unknown as Selection)
    expect(runLocalCommandAtFocus('forward-char', 2)).toBe('done')
    expect(modify.mock.calls).toEqual([
      ['move', 'forward', 'character'],
      ['move', 'forward', 'character']
    ])
    vi.restoreAllMocks()
  })

  it('有人认领的那块归它,就算焦点停在一个输入框上(Monaco 正是这样)', () => {
    const host = document.body.appendChild(document.createElement('div'))
    const inner = host.appendChild(document.createElement('textarea'))
    inner.value = 'abc'
    inner.focus()
    const run = vi.fn((_id: string, _given: Given) => 'unknown' as const)
    const off = registerLocalRunner(host, { run })
    expect(runLocalCommandAtFocus('delete-char', 2)).toBe('unknown')
    expect(run.mock.calls).toEqual([['delete-char', 2]])
    expect(inner.value, '它说不认识,也不许落到里面那个输入框上去').toBe('abc')
    // 别名解成本尊再交过去。
    runLocalCommandAtFocus('set-mark-alt', null)
    expect(run).toHaveBeenLastCalledWith('set-mark', null)
    off()
  })

  it('这儿谁都不认识的:unknown,由调用方接着想办法', () => {
    const el = ta('abc', 0)
    el.focus()
    for (const id of ['send', 'isearch-forward', 'minibuffer-history-prev', 'no-such']) {
      expect(runLocalCommandAtFocus(id, null), id).toBe('unknown')
    }
  })

  it('人在别的面板里:不去动背后那条对话的光标', () => {
    document.body.innerHTML = `
      <div class="chat__log" data-focus-region="chat">正文</div>
      <div data-focus-region="tasks"><button id="card"></button></div>`
    document.getElementById('card')!.focus()
    expect(runLocalCommandAtFocus('next-line', null)).toBe('unknown')
  })

  it('录宏时不再捎一次账 —— 主进程送来的那条它自己记过了', () => {
    const noteLocalCommand = vi.fn()
    ;(window.api as unknown as { shortcuts: unknown }).shortcuts = { noteLocalCommand }
    const el = ta('one two', 0)
    el.focus()
    setMacroRecording(true)
    runLocalCommandAtFocus('forward-word', null)
    expect(noteLocalCommand).not.toHaveBeenCalled()
    runEmacsInField('backward-word', el)
    expect(noteLocalCommand.mock.calls).toEqual([['backward-word']])
    setMacroRecording(false)
  })
})

describe('consumeListArg —— 没有字可打的地方', () => {
  it('⌃U 和数字归它,别的键一律不碰', () => {
    expect(consumeListArg(ev('3', 'Digit3'), 'tasks')).toBe(false)
    expect(consumeListArg(ev('u', 'KeyU', { ctrl: true }), 'tasks')).toBe(true)
    expect(consumeListArg(ev('3', 'Digit3'), 'tasks')).toBe(true)
    expect(consumeListArg(ev('n', 'KeyN'), 'tasks')).toBe(false)
    expect(peekArg(), '留给 n 那条自己取').toBe(3)
  })

  it('⌃5 不用先按 ⌃U,接着打的数字续在后面', () => {
    expect(consumeListArg(ev('1', 'Digit1', { ctrl: true }), 'tasks')).toBe(true)
    expect(consumeListArg(ev('2', 'Digit2'), 'tasks')).toBe(true)
    expect(consumeListArg(ev('0', 'Digit0', { ctrl: true }), 'tasks')).toBe(true)
    expect(takeArg()).toBe(120)
    expect(consumeListArg(ev('-', 'Minus', { ctrl: true }), 'tasks')).toBe(true)
    expect(consumeListArg(ev('3', 'Digit3'), 'tasks')).toBe(true)
    expect(takeArg()).toBe(-3)
  })

  it('终端里的 ⌃U、⌃5、⌃- 不是我们的', () => {
    expect(consumeListArg(ev('u', 'KeyU', { ctrl: true }), 'terminal')).toBe(false)
    expect(consumeListArg(ev('5', 'Digit5', { ctrl: true }), 'terminal')).toBe(false)
    expect(consumeListArg(ev('-', 'Minus', { ctrl: true }), 'terminal')).toBe(false)
    expect(argPending()).toBe(false)
  })
})

describe('runEmacsInField —— 接不接管', () => {
  it('没放 mark 时 ⌃ 那半边的移动不接(mac 的浏览器自己就做了;放了 mark 的那一支见 point.test.ts)', () => {
    const el = ta()
    for (const cmd of ['forward-char', 'next-line', 'beginning-of-line'] as const) {
      expect(runEmacsInField(cmd, el), `${cmd} 不该被接管`).toBe(false)
    }
  })

  it('没选中时 ⌃W / ⌥W 也接:剪前一个词 / 复制到行尾', () => {
    const el = ta('abc def', 7)
    expect(runEmacsInField('kill-region', el)).toBe(true)
    expect(el.value).toBe('abc ')
    expect(runEmacsInField('kill-ring-save', el)).toBe(true)
    expect(el.value).toBe('abc ')
  })

  it('改不了的框里 ⌃W 不接,⌥W 照接', () => {
    const el = ta('abc def', 7)
    el.readOnly = true
    expect(runEmacsInField('kill-region', el)).toBe(false)
    expect(runEmacsInField('kill-ring-save', el)).toBe(true)
    expect(el.value).toBe('abc def')
  })

  it('★ ⌃U 3 ⌃W 有选中时只剪那一段,不接着往回吃词', async () => {
    const el = ta('one two three', 8)
    el.setSelectionRange(8, 13)
    runEmacsInField('universal-argument', el)
    consumeArgDigit(ev('3', 'Digit3'))
    runEmacsInField('kill-region', el)
    await new Promise((r) => setTimeout(r, 0))
    expect(el.value).toBe('one two ')
  })

  it('⌃K 接管,而且真的进了环', async () => {
    const el = ta('剪掉我', 0)
    expect(runEmacsInField('kill-line', el)).toBe(true)
    await new Promise((r) => setTimeout(r, 0))
    expect(ringSnapshot().entries[0]).toBe('剪掉我')
  })

  // 行内编辑那一族(2026-08-17)。变换本身在 text-edit.test.ts 里逐条按过,这里只量
  // **接线**:三族共用一次遍历,分发那儿少写一支的表现是"命令认得出、按下去没反应"。
  it('★ 编辑那一族接管,而且真的改了字', () => {
    const el = ta('teh', 3)
    expect(runEmacsInField('transpose-chars', el)).toBe(true)
    expect(el.value).toBe('the')
  })

  // ★ 「没什么可做」仍然算接管 —— 放行的话这一记会落回浏览器,而 macOS 的文本框自带
  //   ⌃D/⌃T,于是同一记键被做了两遍(⌃T 在文末尤其明显:刚对调完又被系统对调回去)。
  it('★ 没什么可做的时候也仍然算接管', () => {
    const el = ta('abc', 3)
    expect(runEmacsInField('delete-char', el)).toBe(true)
    expect(el.value).toBe('abc')
    const head = ta('abc', 0)
    expect(runEmacsInField('transpose-chars', head)).toBe(true)
  })

  it('⌃U 3 ⌃D:删三个字', () => {
    const el = ta('abcdef', 0)
    runEmacsInField('universal-argument', el)
    consumeArgDigit(ev('3', 'Digit3'))
    runEmacsInField('delete-char', el)
    expect(el.value).toBe('def')
  })
})

// 打在「⌃U 攒的那一份」上,所以后面怎么用掉不在这儿重验,只看这一记认不认、认成几。
describe('★ ⌃5 / ⌃-:自己就能开头的数字参数', () => {
  const digit = (d: number, more = {}): boolean => consumeArgDigit(ev(String(d), `Digit${d}`, { ctrl: true, ...more }))

  it('⌃5 ⌥F 走五个词;⌃- ⌥F 倒着走一个;⌃0 哪儿也不去', () => {
    const el = ta('a b c d e f g', 0)
    digit(5)
    expect(runEmacsInField('forward-word', el)).toBe(true)
    expect(el.selectionStart).toBe(9)
    consumeArgDigit(ev('-', 'Minus', { ctrl: true }))
    runEmacsInField('forward-word', el)
    expect(el.selectionStart).toBe(8)
    digit(0)
    runEmacsInField('forward-word', el)
    expect(el.selectionStart).toBe(8)
    expect(argPending()).toBe(false)
  })

  it('连着按、和裸数字混着按都续得上:⌃1 ⌃2 3 = 123', () => {
    digit(1)
    digit(2)
    expect(consumeArgDigit(ev('3', 'Digit3'))).toBe(true)
    expect(takeArg()).toBe(123)
  })

  it('★ mac 给控制字符当 key 也认:⌃2 是 ^@,⌃6 是 ^^', () => {
    for (const [key, d] of [['\0', 2], ['\u001e', 6]] as const) {
      expect(consumeArgDigit(ev(key, `Digit${d}`, { ctrl: true })), String(d)).toBe(true)
      expect(takeArg()).toBe(d)
    }
  })

  it('★ 组字中、输入法开头那一记(229)都不抢', () => {
    const e = ev('5', 'Digit5', { ctrl: true })
    Object.defineProperty(e, 'isComposing', { value: true })
    expect(consumeArgDigit(e)).toBe(false)
    const first = ev('5', 'Digit5', { ctrl: true })
    Object.defineProperty(first, 'keyCode', { value: 229 })
    expect(consumeArgDigit(first)).toBe(false)
    expect(argPending()).toBe(false)
  })

  it('小键盘的数字、解绑了的、归了别人的都不是', () => {
    expect(consumeArgDigit(ev('5', 'Numpad5', { ctrl: true }))).toBe(false)
    kbRef.current = { ...kbRef.current, 'select-right-tab': 'ctrl+num' }
    expect(digit(5)).toBe(false)
    kbRef.current = { ...kbRef.current, 'select-right-tab': '', 'digit-argument': '' }
    expect(digit(5)).toBe(false)
    expect(argPending()).toBe(false)
  })
})

describe('⌃U 的数字归命令自己用的那几条', () => {
  const pressU = (cmd: Parameters<typeof runEmacsInField>[0], el: HTMLTextAreaElement, digit?: string): void => {
    runEmacsInField('universal-argument', el)
    if (digit) consumeArgDigit(ev(digit, `Digit${digit}`))
    runEmacsInField(cmd, el)
    expect(argPending(), '参数用完就该清掉').toBe(false)
  }

  it('⌥⎵ 留几个空格、⌥⇧5 打几个 %、⌥H 选几段:都是一次做完', () => {
    const a = ta('a b', 1)
    pressU('just-one-space', a, '3')
    expect(a.value).toBe('a   b')
    const b = ta('ab', 1)
    pressU('goto-match-paren', b, '3')
    expect(b.value).toBe('a%%%b')
    const c = ta('a\n\nb\n\nc', 0)
    pressU('mark-paragraph', c, '2')
    expect(c.value.slice(c.selectionStart, c.selectionEnd)).toBe('a\n\nb\n')
  })

  it('⌃U ⌥⇧6 把下一行并上来(光一个 ⌃U 也算给了数字)', () => {
    const el = ta('a\nb\nc', 0)
    pressU('delete-indentation', el)
    expect(el.value).toBe('a b\nc')
  })

  it('⌃U 3 ⌥E / ⌥K / ⌃X ⌃T 是做三遍;⌃X ⌃O 做几遍都一样,只做一次', async () => {
    const el = ta('a. b. c. d', 0)
    pressU('forward-sentence', el, '3')
    expect(el.selectionStart).toBe(8)
    const k = ta('a. b. c. d', 0)
    pressU('kill-sentence', k, '2')
    await new Promise((r) => setTimeout(r, 0))
    expect([k.value, ringSnapshot().entries]).toEqual([' c. d', ['a. b.']])
    const t = ta('a\nb\nc\nd', 2)
    pressU('transpose-lines', t, '2')
    expect(t.value).toBe('b\nc\na\nd')
    const o = ta('a\n\n\n\nb', 2)
    pressU('delete-blank-lines', o, '5')
    expect(o.value, '特意留下的那个空行不许删掉').toBe('a\n\nb')
  })
})

describe('⌥Z 在底栏问剪到哪个字', () => {
  const settled = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

  it('答了就剪,焦点回到原来的框;⌃U 2 是第二个', async () => {
    const asked = vi.fn(async () => {
      ;(document.activeElement as HTMLElement).blur() // 底栏借走焦点
      return 'o'
    })
    configureKillRingUi(asked)
    const el = ta('foo boo', 0)
    el.focus()
    runEmacsInField('universal-argument', el)
    consumeArgDigit(ev('2', 'Digit2'))
    expect(runEmacsInField('zap-to-char', el)).toBe(true)
    await settled()
    expect(asked).toHaveBeenCalledWith({ prompt: '剪到哪个字符', candidates: [], oneChar: true })
    expect([el.value, ringSnapshot().entries, document.activeElement]).toEqual([' boo', ['foo'], el])
  })

  it('取消:一个字不动', async () => {
    configureKillRingUi(async () => null)
    const el = ta('foo', 0)
    runEmacsInField('zap-to-char', el)
    await settled()
    expect([el.value, ringSnapshot().entries]).toEqual(['foo', []])
  })

  it('问的工夫框没了:不剪,说一声', async () => {
    const el = ta('foo', 0)
    configureKillRingUi(async () => (el.remove(), 'o'))
    runEmacsInField('zap-to-char', el)
    await settled()
    expect([el.value, currentMessage()]).toEqual(['foo', '输入框已经收起来了,没有剪'])
  })

  it('改不了的框不问', () => {
    const el = ta('foo', 0)
    el.readOnly = true
    expect(runEmacsInField('zap-to-char', el)).toBe(false)
  })
})

// ── 撤销/重做(2026-09-11)── 改字命令和打字在同一条历史里,见 shared/store.ts 的
// EMACS_UNDO_ACTIONS、undo-ring.ts 头上那段。这里只量改字命令那一半的**接线**:
// 环本身的行为(past/future 怎么翻)在 emacs/undo-ring.test.ts 里逐条按过。
describe('⌃/ ⌃⇧/ 撤销/重做 —— 改字命令进得了这条历史', () => {
  it('⌥T 对调两个词之后 ⌃/ 能撤回去,⌃⇧/ 能重做回来', () => {
    const el = ta('alpha beta', 5)
    runEmacsInField('transpose-words', el)
    expect(el.value).toBe('beta alpha')
    expect(runEmacsInField('undo', el)).toBe(true)
    expect(el.value).toBe('alpha beta')
    // 撤销落点:回到改之前那个光标位置(不是 replaceIn 那条"落在替换段末尾"的规则——
    // 撤销要恢复的是"改之前长什么样",光标当然也是"改之前停在哪儿")。
    expect(el.selectionStart).toBe(5)
    expect(runEmacsInField('redo', el)).toBe(true)
    expect(el.value).toBe('beta alpha')
  })

  // ★ 这条钉的正是用户报的那个洞:⌃K 这类杀死环命令走的是 setNativeValue 那条绕开
  // React 受控组件的写法,原生 Ctrl+Z 接不住——但它一样要进这个环,因为两条路
  // 共用同一个 `replaceIn` 落点(text-edit.ts)。
  it('★ ⌃K(kill-ring 的命令,不是 text-edit 的)一样能被 ⌃/ 撤回去', async () => {
    const el = ta('剪掉我', 0)
    runEmacsInField('kill-line', el)
    await new Promise((r) => setTimeout(r, 0))
    expect(el.value).toBe('')
    expect(runEmacsInField('undo', el)).toBe(true)
    expect(el.value).toBe('剪掉我')
  })

  // 撤回来还选着的话,接着打的字会把刚找回来的那段盖掉。Emacs 撤完也没有选区。
  it.each(['kill-region', 'upcase-region', 'upcase-word'] as const)('★ 放了 mark 选着字 %s,撤回来只有光标', async (cmd) => {
    const el = ta('hello world', 0)
    runEmacsInField('set-mark', el)
    runEmacsInField('forward-word', el)
    runEmacsInField(cmd, el)
    await new Promise((r) => setTimeout(r, 0))
    expect(el.value).not.toBe('hello world')
    runEmacsInField('undo', el)
    expect([el.value, el.selectionStart, el.selectionEnd]).toEqual(['hello world', 5, 5])
  })

  it('没有可撤的历史:不改值,仍然算接管(同 delete-char 到文末那一档的先例)', () => {
    const el = ta('abc', 1)
    expect(runEmacsInField('undo', el)).toBe(true)
    expect(el.value).toBe('abc')
    expect(runEmacsInField('redo', el)).toBe(true)
    expect(el.value).toBe('abc')
  })

  // per-field:两个字段各自一份环,不该互相看见对方的历史。
  it('两个字段的撤销历史互不相干', () => {
    const a = ta('AAA', 0)
    const b = ta('BBB', 0)
    runEmacsInField('upcase-word', a)
    expect(a.value).toBe('AAA')
    expect(runEmacsInField('undo', b)).toBe(true) // b 自己什么都没改过
    expect(b.value).toBe('BBB')
    expect(runEmacsInField('undo', a)).toBe(true)
    expect(a.value).toBe('AAA')
  })

  // 真 Emacs 里 ⌃U N 是一条命令、一步撤销;代码编辑器那边也是。
  it.each([
    ['transpose-lines', 'a\nb\nc\nd', 2],
    ['delete-char', 'abcdef', 1],
    ['kill-sentence', 'One. Two. Three. Four.', 0],
    ['kill-word', 'one two three four', 0]
  ] as const)('★ ⌃U 3 %s:撤一下就全回来,再早的那一步还在', async (cmd, text, at) => {
    const el = ta(text, at)
    runEmacsInField('goto-match-paren', el) // 先垫一步:打进去一个 %
    const before = el.value
    runEmacsInField(cmd, el, 3)
    await new Promise((r) => setTimeout(r, 0))
    const after = el.value
    expect(after).not.toBe(before)
    runEmacsInField('undo', el)
    expect(el.value).toBe(before)
    runEmacsInField('redo', el)
    expect(el.value).toBe(after)
    runEmacsInField('undo', el, 2)
    expect(el.value).toBe(text)
  })

  it('⌃Y 等剪贴板的时候又改了一次:还是两步,不并成一步', async () => {
    let arrive = (_: string): void => {}
    readText.mockImplementationOnce(() => new Promise((r) => (arrive = r)))
    const el = ta('abc', 0)
    runEmacsInField('yank', el)
    await new Promise((r) => setTimeout(r, 0))
    runEmacsInField('delete-char', el)
    arrive('X')
    await new Promise((r) => setTimeout(r, 0))
    expect(el.value).toBe('Xbc')
    runEmacsInField('undo', el)
    expect(el.value).toBe('bc')
    runEmacsInField('undo', el)
    expect(el.value).toBe('abc')
  })

  // 自己认数字的那几条:一次办完,不能按次数重跑(剪两段会进两条,⌃⌥⎵ 会一层层往外要)
  it.each([
    ['kill-sexp', 2, 'a |b c d', 'a | d'],
    ['kill-sexp', -2, 'a b c| d', 'a | d'],
    ['forward-sexp', -2, 'a b c| d', 'a |b c d'],
    ['backward-sexp', -2, 'a |b c d', 'a b c| d']
  ] as const)('⌃U × %s %i', async (cmd, n, from, to) => {
    const at = from.indexOf('|')
    const el = ta(from.replace('|', ''), at)
    runEmacsInField(cmd, el, n)
    await new Promise((r) => setTimeout(r, 0))
    const pos = el.selectionStart ?? 0
    expect(`${el.value.slice(0, pos)}|${el.value.slice(pos)}`).toBe(to)
    if (cmd === 'kill-sexp') expect(ringSnapshot().entries[0]).toBe('b c')
  })

  // ⌃U N ⌃/ 是「撤 N 步」的真实 emacs 语义,靠的是 timesFor 默认允许重复
  // (undo/redo 不在 COUNTS_ITSELF 名单里)。
  it('⌃U 2 ⌃/:一口气撤两步', () => {
    const el = ta('abc', 0)
    runEmacsInField('delete-char', el) // 'bc'
    runEmacsInField('delete-char', el) // 'c'
    expect(el.value).toBe('c')
    runEmacsInField('universal-argument', el)
    consumeArgDigit(ev('2', 'Digit2'))
    runEmacsInField('undo', el)
    expect(el.value).toBe('abc')
  })
})
