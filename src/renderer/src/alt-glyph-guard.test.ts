// @vitest-environment jsdom
//
// 守 alt-glyph-guard 的两件事:**该吞的三条真吞了**、**不该碰的一条都没碰**。
// 前者是用户 2026-08-15 报的那个 bug(「∑π¥这几个还是出字符」),后者是这道闸的风险面 ——
// 它挂在 window 冒泡末端,吞错了就是"某个键在 Selena 里莫名其妙打不出字符"。
//
// ⚠️ ui-shared 在**模块加载时**就读 `window.api.platform`(kbRef 的初值),而静态 import 会被
//    提到文件顶 —— 所以桥必须先立、再动态 import。同 emacs-keys.test.ts / which-key.test.tsx。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { defaultKeybindings } from '../../shared/store'
import type { KeybindAction } from '../../shared/store'

;(window as unknown as { api: unknown }).api = { platform: 'darwin' }
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { shouldSwallowAltGlyph, shouldParkDeadKey, parkDeadKeyComposition, useAltGlyphGuard } =
  await import('./alt-glyph-guard')
const { parkTextInput, unparkTextInput, useLeaderImePark } = await import('./leader-ime')
const { setOptionIsMeta } = await import('./term-meta')
const { kbRef } = await import('./ui-shared')

const KB = defaultKeybindings('darwin') as Record<KeybindAction, string>

type Mods = Partial<Record<'ctrl' | 'meta' | 'alt' | 'shift' | 'composing', boolean>>

/**
 * 造一记真按键并从 `el` 派发出去(默认 body)。
 *
 * 一定要**派发**而不是干造一个 Event:`shouldSwallowAltGlyph` 要读 `e.target`(.xterm 那条
 * 例外),不派发的话 target 是 null,`.closest()` 那支根本走不到。`cancelable: true` 也不能
 * 省 —— 否则 preventDefault 是空操作,`defaultPrevented` 永远是 false,测了个寂寞。
 */
function press(key: string, code: string, mods: Mods = {}, el: Element = document.body): KeyboardEvent {
  const e = new KeyboardEvent('keydown', {
    key,
    code,
    bubbles: true,
    cancelable: true,
    ctrlKey: !!mods.ctrl,
    metaKey: !!mods.meta,
    altKey: !!mods.alt,
    shiftKey: !!mods.shift,
    isComposing: !!mods.composing
  })
  el.dispatchEvent(e)
  return e
}

/** ⌥+字母:macOS 上 `key` 是合成出来的字形,`code` 才是按下的那个键。两者都要照实给。 */
function alt(glyph: string, code: string, mods: Mods = {}, el?: Element): KeyboardEvent {
  return press(glyph, code, { ...mods, alt: true }, el)
}

beforeEach(() => {
  document.body.innerHTML = ''
  kbRef.current = { ...KB }
})

describe('shouldSwallowAltGlyph —— 该吞的', () => {
  // 这三条就是用户报的现场。它们的共同点:命令**绑着**,但这一刻没人接手
  // (焦点在没人认 emacs 键的框里、⌥P 既不在底栏也不在输入框),于是没人 preventDefault。
  it('⌥W / ⌥Y / ⌥P:绑着却没人接住 ⇒ 吞', () => {
    expect(shouldSwallowAltGlyph(alt('∑', 'KeyW'), kbRef.current), '⌥W kill-ring-save').toBe(true)
    expect(shouldSwallowAltGlyph(alt('¥', 'KeyY'), kbRef.current), '⌥Y yank-pop').toBe(true)
    expect(shouldSwallowAltGlyph(alt('π', 'KeyP'), kbRef.current), '⌥P history-prev').toBe(true)
  })

  it('带 ⇧ 的也算(⌥⇧, = M-<,合成出来是 `¯`)', () => {
    expect(shouldSwallowAltGlyph(alt('¯', 'Comma', { shift: true }), kbRef.current)).toBe(true)
  })

  it('附加键也算(⌥⇧- 是重做,没人接住时会漏出一个破折号);整格让出去之后跟着主键走', () => {
    const dash = (): KeyboardEvent => alt('—', 'Minus', { shift: true })
    expect(shouldSwallowAltGlyph(dash(), kbRef.current)).toBe(true)
    kbRef.current = { ...KB, 'toggle-terminal': 'alt+shift+-' }
    expect(shouldSwallowAltGlyph(dash(), kbRef.current)).toBe(true)
  })

  // Monaco **不**在例外名单里:编辑器里同样会漏 `∑`(editor/emacs-keys.ts 那边 run() 返回
  // false 时也不 preventDefault)。这条钉住"别顺手把 .monaco-editor 加进 .xterm 那行"。
  it('Monaco 里照吞', () => {
    document.body.innerHTML = '<div class="monaco-editor"><textarea></textarea></div>'
    const ta = document.querySelector('textarea')!
    expect(shouldSwallowAltGlyph(alt('∑', 'KeyW', {}, ta), kbRef.current)).toBe(true)
  })

  it('键位表换了就跟着换:解绑 ⌥W 之后不吞,改绑 ⌥O 之后吞 ⌥O', () => {
    expect(shouldSwallowAltGlyph(alt('ø', 'KeyO'), kbRef.current), '改之前的 ⌥O').toBe(false)
    kbRef.current = { ...KB, 'kill-ring-save': 'alt+o' }
    expect(shouldSwallowAltGlyph(alt('∑', 'KeyW'), kbRef.current), '解绑后的 ⌥W').toBe(false)
    expect(shouldSwallowAltGlyph(alt('ø', 'KeyO'), kbRef.current), '改绑后的 ⌥O').toBe(true)
  })
})

describe('shouldSwallowAltGlyph —— 不该碰的', () => {
  it('已经有人接住了(defaultPrevented)⇒ 不重复插手', () => {
    const e = alt('∑', 'KeyW')
    e.preventDefault()
    expect(shouldSwallowAltGlyph(e, kbRef.current)).toBe(false)
  })

  // 这条是这道闸的**边界**:没绑就是没绑,⌥O 该打出 `ø`。
  // 同 emacs-keys.ts 文件头那条纪律 —— 用户把某条解绑了,那就是他要它不响应。
  it('没绑的 ⌥ 键照常出字符', () => {
    expect(shouldSwallowAltGlyph(alt('ø', 'KeyO'), kbRef.current), '⌥O').toBe(false)
    expect(shouldSwallowAltGlyph(alt('∞', 'Digit5'), kbRef.current), '⌥5').toBe(false)
  })

  it('⌥ 带上 ⌘ 或 ⌃ 就不合成字形 ⇒ 不吞', () => {
    expect(shouldSwallowAltGlyph(alt('w', 'KeyW', { meta: true }), kbRef.current), '⌘⌥W').toBe(false)
    expect(shouldSwallowAltGlyph(alt('w', 'KeyW', { ctrl: true }), kbRef.current), '⌃⌥W').toBe(false)
  })

  it('压根没按 ⌥ 的一律不关我们事', () => {
    expect(shouldSwallowAltGlyph(press('w', 'KeyW', { ctrl: true }), kbRef.current), '⌃W').toBe(false)
    expect(shouldSwallowAltGlyph(press('a', 'KeyA'), kbRef.current), '裸 a').toBe(false)
  })

  it('输入法组字期间不碰(搅坏 composition 比多一个 ∑ 坏得多)', () => {
    expect(shouldSwallowAltGlyph(alt('∑', 'KeyW', { composing: true }), kbRef.current)).toBe(false)
  })

  // 终端里 ⌥W 要原样送给 shell(readline 的 M-w)。emacs 那族的 layers 里本来就不含
  // terminal(shared/commands.ts 的纪律),这行是同一条边界在 DOM 上的兑现。
  it('.xterm 里放行(连同它的后代)', () => {
    document.body.innerHTML = '<div class="xterm"><div class="xterm-screen"><span></span></div></div>'
    const deep = document.querySelector('span')!
    expect(shouldSwallowAltGlyph(alt('∑', 'KeyW', {}, deep), kbRef.current)).toBe(false)
  })

  // 表里 `select-project` 那族存的是 `meta+alt+num`、magit 让出去的是 `alt+num` ——
  // 都是**族签名**,和真实按键的 `alt+3` 对不上,精确匹配天然不会命中。
  // (它们另有归宿:tab-numbers 在捕获阶段吞,还带 stopImmediatePropagation。)
  it('数字键不被 `alt+num` 那族误伤', () => {
    expect(shouldSwallowAltGlyph(alt('£', 'Digit3'), kbRef.current)).toBe(false)
  })

  it('只按下 ⌥ 键本身:签名为 null ⇒ 不吞', () => {
    expect(shouldSwallowAltGlyph(press('Alt', 'AltLeft', { alt: true }), kbRef.current)).toBe(false)
  })
})

// ── 死键那一半 ───────────────────────────────────────────────────────────────
//
// ⚠️ jsdom 里**没有输入法**,所以这里量不到「`¨` 到底还漏不漏」—— 那件事只有 e2e
//    (deadkey-probe.mjs)在真 ABC 布局上能量。这一组守的是它的两个可测面:
//    判据(该摘哪些死键)和摘/还本身(尤其是**还得回去**)。
describe('shouldParkDeadKey —— 该摘的', () => {
  // ⌥U = upcase-word、⌥N = minibuffer-history-next。macOS 上这两个键位恰好都是死键
  // (¨ / ˜),于是命令跑完屏幕上是 `HELLO¨ world` —— 那 `¨` 是命令写 value 时把 marked
  // text 一起固化进去的。
  it('⌥U / ⌥N / ⌥E:绑着的死键 ⇒ 摘', () => {
    expect(shouldParkDeadKey(alt('Dead', 'KeyU'), kbRef.current), '⌥U upcase-word').toBe(true)
    expect(shouldParkDeadKey(alt('Dead', 'KeyN'), kbRef.current), '⌥N history-next').toBe(true)
    expect(shouldParkDeadKey(alt('Dead', 'KeyE'), kbRef.current), '⌥E forward-sentence').toBe(true)
  })

  it('键位表换了就跟着换:把 upcase-word 挪到 ⌥I 之后,摘的是 ⌥I', () => {
    expect(shouldParkDeadKey(alt('Dead', 'KeyI'), kbRef.current), '改之前的 ⌥I').toBe(false)
    kbRef.current = { ...KB, 'upcase-word': 'alt+i' }
    expect(shouldParkDeadKey(alt('Dead', 'KeyU'), kbRef.current), '解绑后的 ⌥U').toBe(false)
    expect(shouldParkDeadKey(alt('Dead', 'KeyI'), kbRef.current), '改绑后的 ⌥I').toBe(true)
  })

  // xterm 送出 ESC n 之后,系统的输入法还捏着那个 `˜`,接着打的 n 会变成 ñ 进 shell(deadkey-probe D5b)。
  it('★ 终端里 ⌥ 当 Meta 用时,字母上的死键一律摘,绑没绑命令都一样', () => {
    document.body.innerHTML = '<div class="xterm"><span></span></div>'
    const deep = document.querySelector('span')!
    expect(shouldParkDeadKey(alt('Dead', 'KeyN', {}, deep), kbRef.current), '⌥N').toBe(true)
    expect(shouldParkDeadKey(alt('Dead', 'KeyI', {}, deep), kbRef.current), '没绑的 ⌥I').toBe(true)
    expect(shouldParkDeadKey(alt('Dead', 'KeyN', { composing: true }, deep), kbRef.current), '拼音打到一半').toBe(false)
    expect(shouldParkDeadKey(alt('Dead', 'Backquote', {}, deep), kbRef.current), '⌥`:xterm 什么都不送,摘了就两头落空').toBe(false)
  })
})

describe('shouldParkDeadKey —— 不该碰的', () => {
  // 这条是整个死键方案的**边界**,也是它唯一的风险面:摘错了就是"用户在 Selena 里
  // 打不出 î"。⌥I 本仓没绑 ⇒ 放行。
  it('没绑的死键照常组合(⌥I→î)', () => {
    expect(shouldParkDeadKey(alt('Dead', 'KeyI'), kbRef.current), '⌥I').toBe(false)
  })

  // 合字归上面那道闸:preventDefault 就够了(实测 ⌥C 基线本来就不漏 ç),
  // 为它动 readOnly 是白担风险。这条钉住"别把判据放宽成任意 ⌥ 键"。
  it('合字不走这条路(⌥C 的 key 是 `ç` 不是 `Dead`)', () => {
    kbRef.current = { ...KB, 'upcase-word': 'alt+c' }
    expect(shouldParkDeadKey(alt('ç', 'KeyC'), kbRef.current)).toBe(false)
  })

  it('⌥ 带上 ⌘ 或 ⌃ 不产死键 ⇒ 不摘', () => {
    expect(shouldParkDeadKey(alt('Dead', 'KeyU', { meta: true }), kbRef.current), '⌘⌥U').toBe(false)
    expect(shouldParkDeadKey(alt('Dead', 'KeyU', { ctrl: true }), kbRef.current), '⌃⌥U').toBe(false)
  })

  it('中文输入法组字期间不插手', () => {
    expect(shouldParkDeadKey(alt('Dead', 'KeyU', { composing: true }), kbRef.current)).toBe(false)
  })

  it('终端里把「⌥ 当 Meta 键」关掉之后放行:人就是要打 ñ', () => {
    document.body.innerHTML = '<div class="xterm"><span></span></div>'
    const deep = document.querySelector('span')!
    setOptionIsMeta(false)
    expect(shouldParkDeadKey(alt('Dead', 'KeyN', {}, deep), kbRef.current)).toBe(false)
    setOptionIsMeta(true)
  })

  // 这道闸**不**看 defaultPrevented(它跑在捕获阶段,那时恒为 false)。这条把这个
  // 差异钉住 —— 顺手抄一份 shouldSwallowAltGlyph 的判据进来就会把它抄坏。
  it('已经被 preventDefault 过也照摘(捕获阶段问 defaultPrevented 等于没问)', () => {
    const e = alt('Dead', 'KeyU')
    e.preventDefault()
    expect(shouldParkDeadKey(e, kbRef.current)).toBe(true)
  })
})

describe('parkDeadKeyComposition —— 摘了必须还回去', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  // ⚠️ 这里的 100 不是随手写的,是 PARK_MS。别改成"一个 tick 就够" —— 探针上量过:
  //    `setTimeout(restore, 0)` 还得太早,readOnly 一还回去 NSView 重新拿到输入上下文,
  //    还没被丢弃的 marked text 又活了(D1b 稳定红成 `Hello¨ç world`)。
  it('设上 readOnly,PARK_MS 之后还原', () => {
    vi.useFakeTimers()
    const ta = document.createElement('textarea')
    document.body.appendChild(ta)
    ta.focus()
    expect(parkDeadKeyComposition()).toBe(true)
    expect(ta.readOnly, '摘掉的那一瞬').toBe(true)
    vi.advanceTimersByTime(99)
    expect(ta.readOnly, 'PARK_MS 之前不能提前还 —— 还早了组合态就活过来了').toBe(true)
    vi.advanceTimersByTime(1)
    expect(ta.readOnly, 'PARK_MS 之后').toBe(false)
  })

  // 还回去是无条件 `readOnly = false` —— 本来只读的框要是也摘,还的时候就把它改成可写了。
  // 同 leader-ime.ts 里那条纪律。
  it('本来就只读/禁用的框不碰', () => {
    const ro = document.createElement('textarea')
    ro.readOnly = true
    document.body.appendChild(ro)
    ro.focus()
    expect(parkDeadKeyComposition(), '只读框').toBe(false)
    expect(ro.readOnly, '还是只读').toBe(true)
  })

  it('焦点不在能打字的地方就什么都不做', () => {
    document.body.innerHTML = '<div tabindex="0"></div>'
    document.querySelector('div')!.focus()
    expect(parkDeadKeyComposition()).toBe(false)
  })

  // Monaco 收到组字事件就直接写进文件内容 —— 摘晚一步,`¨` 就在代码里了。
  it('★ 代码编辑器:摘掉 editContext,PARK_MS 之后还同一个', () => {
    vi.useFakeTimers()
    const context = new EventTarget()
    const code = Object.assign(document.createElement('div'), { editContext: context as EventTarget | null })
    code.tabIndex = 0
    document.body.appendChild(code)
    code.focus()
    expect(parkDeadKeyComposition()).toBe(true)
    expect(code.editContext).toBe(null)
    expect(parkDeadKeyComposition(), '重入不叠').toBe(false)
    vi.advanceTimersByTime(99)
    expect(code.editContext).toBe(null)
    vi.advanceTimersByTime(1)
    expect(code.editContext).toBe(context)
  })

  // 连按两下 ⌥U 时第二记会重入。第二次看到 `el.readOnly` 已是 true 就直接退出,
  // 不叠第二个 timer —— 否则先还原的那个 timer 会把还在摘着的状态提前解掉。
  it('重入不叠 timer:连按两下,第一记的还原照样生效', () => {
    vi.useFakeTimers()
    const ta = document.createElement('textarea')
    document.body.appendChild(ta)
    ta.focus()
    expect(parkDeadKeyComposition(), '第一记').toBe(true)
    expect(parkDeadKeyComposition(), '第二记(已摘着)').toBe(false)
    vi.advanceTimersByTime(100)
    expect(ta.readOnly).toBe(false)
  })

  // 大写完一个词紧接着按 ⌥M:看门狗那一记到的时候,输入法是等待态摘着的,还回去就又被它吃字了。
  it('★ 自己那份还过了,看门狗就不再动 —— 那时可能正被等待态摘着', () => {
    vi.useFakeTimers()
    const ta = document.createElement('textarea')
    document.body.appendChild(ta)
    ta.focus()
    parkDeadKeyComposition()
    vi.advanceTimersByTime(300)
    expect(parkTextInput({ composing: false })).toBe(true)
    vi.advanceTimersByTime(1000)
    expect(ta.readOnly).toBe(true)
    unparkTextInput()
    expect(ta.readOnly).toBe(false)
  })

  // 主 timer 被节流吞掉时的兜底。漏还的表现是「输入框突然打不了字」,比原 bug 坏得多。
  it('看门狗兜底:主 timer 没跑也会还回去', () => {
    vi.useFakeTimers()
    const ta = document.createElement('textarea')
    document.body.appendChild(ta)
    ta.focus()
    vi.spyOn(globalThis, 'setTimeout').mockImplementationOnce(() => 0 as never) // 主 timer 丢了
    parkDeadKeyComposition()
    vi.advanceTimersByTime(799)
    expect(ta.readOnly).toBe(true)
    vi.advanceTimersByTime(1)
    expect(ta.readOnly).toBe(false)
  })
})

// 挂载这一层单独验:判据对不对上面已经守住了,这里只问「监听器挂上了吗、拆得干净吗」。
// ⚠️ 挂在冒泡还是捕获,从外面**观测不到**(两种都会让 defaultPrevented 变 true)——
//    那条只能靠 alt-glyph-guard.ts 里的注释和 review 守。
describe('useAltGlyphGuard —— 挂载与拆除', () => {
  let root: Root
  let host: HTMLDivElement

  function Probe(): null {
    useAltGlyphGuard()
    return null
  }

  beforeEach(() => {
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
  })

  it('挂上之后 ⌥W 到不了输入框,⌥O 照旧打得出 ø', () => {
    act(() => root.render(createElement(Probe)))
    const input = document.createElement('input')
    document.body.appendChild(input)
    expect(alt('∑', 'KeyW', {}, input).defaultPrevented, '⌥W').toBe(true)
    expect(alt('ø', 'KeyO', {}, input).defaultPrevented, '⌥O').toBe(false)
  })

  // 代码编辑器里组字中那几记 keydown 的 `isComposing` 是 false,只能靠 leader-ime 听着的那一份。
  it('代码编辑器里拼音打到一半,死键那一记不去摘(摘了半截拼音会被强行上屏)', () => {
    const off = (): (() => void) => () => undefined
    Object.assign(window.api, { shortcuts: { onLeader: off, onDescribeArm: off, onDescribeKey: off } })
    act(() =>
      root.render(
        createElement(() => {
          useLeaderImePark()
          useAltGlyphGuard()
          return null
        })
      )
    )
    const context = new EventTarget()
    const code = Object.assign(document.createElement('div'), { editContext: context as EventTarget | null })
    code.tabIndex = 0
    document.body.appendChild(code)
    code.focus()
    context.dispatchEvent(new Event('compositionstart'))
    alt('Dead', 'KeyU', {}, code)
    expect(code.editContext).toBe(context)
    context.dispatchEvent(new Event('compositionend'))
    alt('Dead', 'KeyU', {}, code)
    expect(code.editContext).toBe(null)
  })

  it('卸载之后监听器不留在 window 上', () => {
    act(() => root.render(createElement(Probe)))
    expect(alt('∑', 'KeyW').defaultPrevented, '还挂着的时候').toBe(true)
    act(() => root.render(null))
    expect(alt('∑', 'KeyW').defaultPrevented, '拆掉之后').toBe(false)
  })
})

// ── ★ 这道闸够不着的地方(2026-08-17)────────────────────────────────────────
//
// 它挂在 **window 冒泡末端**,而 minibuffer / helm 这两块面板的 onKeyDown **开头就
// `e.stopPropagation()`**(它们可能长在一块纯裸键的界面上方,不拦的话每个字母都会
// 同时触发那边的裸键)。React 的 `stopPropagation` 会连 `nativeEvent.stopPropagation()`
// 一起做,而 React 17+ 的事件挂在**根容器**上 —— 停在那儿就再也冒不到 window。
//
// 于是那两块面板成了这道闸的盲区:表现是「在底栏问话时按 ⌥W,框里落一个 ∑」。
// 补法不是改这道闸(挂捕获会让判据退化,见 alt-glyph-guard.ts 里那段),而是让那两个
// handler **自己在末尾调一次同一个纯函数**。下面两条把这件事的两半都钉住。
describe('★ stopPropagation 之后这道闸就够不着了', () => {
  let root: Root
  let host: HTMLDivElement

  function Probe({ selfGuard }: { selfGuard: boolean }): ReactElement {
    useAltGlyphGuard()
    return createElement('input', {
      onKeyDown: (e: { stopPropagation: () => void; preventDefault: () => void; nativeEvent: KeyboardEvent }) => {
        e.stopPropagation() // ← 那两块面板开头的那一记
        if (selfGuard && shouldSwallowAltGlyph(e.nativeEvent, kbRef.current)) e.preventDefault()
      }
    })
  }

  beforeEach(() => {
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
  })

  it('handler 里不自己收尾 ⇒ ⌥W 漏进输入框(这就是那个 bug 的形状)', () => {
    act(() => root.render(createElement(Probe, { selfGuard: false })))
    const input = host.querySelector('input')!
    expect(alt('∑', 'KeyW', {}, input).defaultPrevented).toBe(false)
  })

  it('handler 末尾调同一个纯函数 ⇒ 吞住了,而没绑的 ⌥O 照旧打得出 ø', () => {
    act(() => root.render(createElement(Probe, { selfGuard: true })))
    const input = host.querySelector('input')!
    expect(alt('∑', 'KeyW', {}, input).defaultPrevented, '⌥W').toBe(true)
    expect(alt('ø', 'KeyO', {}, input).defaultPrevented, '⌥O').toBe(false)
  })
})

// ⚠️ 上面两条量的是**机制**,量不到"那两块面板真的照做了没有" —— 它们要真跑起来得先立
//    一整个 window.api 桥。所以这一条直接读源码:判据糙,但它守的正是最容易在下一次重构里
//    被顺手删掉的那一行(删掉之后没有任何报错,只有底栏里多出来的 ∑)。
describe('★ 两块面板的 handler 里必须自己收尾', () => {
  it('minibuffer / helm 都调了 shouldSwallowAltGlyph', async () => {
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    for (const f of ['minibuffer.tsx', 'helm.tsx']) {
      const src = readFileSync(join(__dirname, f), 'utf8')
      expect(src.includes('shouldSwallowAltGlyph('), `${f} 里没人调这道闸`).toBe(true)
    }
  })
})
