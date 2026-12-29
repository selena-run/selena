// @vitest-environment jsdom
//
// 备注编辑器里的 emacs 键,挂一个真的 MDXEditor 来按。断言看的是导出的 markdown(格式丢没丢一眼看得出)
// 和光标落在哪儿。
//
// jsdom 没有 `Selection.modify`(按视觉行、按字符走都靠它),这儿桩一个只会在一个文字节点里挪的;
// 真的走法在 e2e/mdx-kill-ring-probe.mjs 里。它也不排版,Range 量不出位置,给个空框。

import { act, createRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const clip = vi.hoisted(() => {
  const clip = { text: '', left: 0 }
  ;(globalThis as unknown as { window: Record<string, unknown> }).window.api = {
    platform: 'darwin',
    clipboard: {
      writeText: (t: string) => void (clip.text = t),
      readText: () => Promise.resolve(clip.text)
    },
    shortcuts: { setCapture: () => {}, onLeader: () => () => {}, noteLocalCommand: () => {}, cancelLeader: () => void clip.left++ }
  }
  return clip
})

import {
  createRootEditorSubscription$,
  listsPlugin,
  MDXEditor,
  realmPlugin,
  thematicBreakPlugin,
  type MDXEditorMethods
} from '@mdxeditor/editor'
import {
  $getRoot,
  $getSelection,
  $isElementNode,
  $isRangeSelection,
  $isTextNode,
  CAN_UNDO_COMMAND,
  createEditor,
  type LexicalEditor,
  type LexicalNode,
  type RangeSelection,
  type TextNode
} from 'lexical'
import { KEYBIND_SHORT } from '../../../shared/keybinds'
import { CANCEL_LEVEL, fireCancel, registerCancel } from '../cancel-stack'
import { onMessage, resetEcho } from '../echo'
import { runLocalCommandAtFocus } from '../emacs-keys'
import type { Given } from '../emacs/prefix-arg'
import { configureKillRingUi, killText, noteOtherCommand, resetKillRing, ringSnapshot, yankHead } from '../kill-ring'
import { resetPrefixArg } from '../prefix-arg'
import { mdxEmacsKillPlugin } from './mdx-emacs-kill'
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let editor: LexicalEditor
let root: Root
let said = ''
const methods = createRef<MDXEditorMethods>()
const grabEditor = realmPlugin({
  init: (realm) =>
    realm.pub(createRootEditorSubscription$, (e: LexicalEditor) => {
      editor = e
      return () => {}
    })
})

beforeEach(() => {
  let line: { node: Node; at: number; col: number } | null = null
  Selection.prototype.modify = function (alter, dir, unit): void {
    const fwd = dir === 'forward'
    if (unit?.endsWith('boundary')) {
      const to = fwd ? (this.focusNode as Text).data.length : 0
      // Mac:选着一段再走到边界,只肯把那段往外撑。
      if (alter === 'extend' && !this.isCollapsed) {
        const r = this.getRangeAt(0)
        const [from, end] = fwd ? [r.startOffset, to] : [to, r.endOffset]
        this.setBaseAndExtent(r.startContainer, from, r.endContainer, end)
      } else if (alter === 'extend') this.extend(this.focusNode!, to)
      else this.collapse(this.focusNode, to)
      return
    }
    if (unit === 'line') {
      // 一段就是一行,列记着(光标被别处摆过就忘)。Mac:选着上下走,不肯越过锚点。
      const beside = (el: Element): Element | null => (fwd ? el.nextElementSibling : el.previousElementSibling)
      let block = beside(this.focusNode!.parentElement!.closest('p')!)
      // 分隔线这类整块的东西:选着走跨得过去,只拿光标走就停在它上头。
      if (block && !block.querySelector('span')) {
        if (alter === 'move') return this.collapse(block.parentNode, [...block.parentNode!.childNodes].indexOf(block))
        block = beside(block)
      }
      const next = block?.querySelector('span')?.firstChild as Text | undefined
      const text = next ?? (this.focusNode as Text)
      const col = line?.node === this.focusNode && line.at === this.focusOffset ? line.col : this.focusOffset
      const to = next ? Math.min(col, text.data.length) : fwd ? text.data.length : 0
      const [mark, at] = [this.anchorNode!, this.anchorOffset]
      const ahead = (): boolean => this.getRangeAt(0).startContainer === mark && this.getRangeAt(0).startOffset === at
      const [lit, was] = [alter === 'extend' && !this.isCollapsed, ahead()]
      if (alter === 'extend') this.extend(text, to)
      else this.collapse(text, to)
      if (lit && ahead() !== was) this.collapse(mark, at)
      line = { node: this.focusNode!, at: this.focusOffset, col }
      return
    }
    const at = this.focusOffset + (fwd ? 1 : -1)
    if (alter === 'extend') this.extend(this.focusNode!, at)
    else this.collapse(this.focusNode, at)
  }
  Range.prototype.getBoundingClientRect = () => new DOMRect()
  onMessage((s) => (said = s ?? ''))
})

afterEach(async () => {
  await settle() // 剪贴板是排着队写的,等它写完,别漏进下一条
  act(() => root.unmount())
  document.body.innerHTML = ''
  resetKillRing()
  resetPrefixArg()
  resetEcho()
  clip.text = ''
  clip.left = 0
  said = ''
})

function open(markdown: string): void {
  const host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  act(() =>
    root.render(
      <MDXEditor
        ref={methods}
        markdown={markdown}
        plugins={[listsPlugin(), thematicBreakPlugin(), grabEditor(), mdxEmacsKillPlugin()]}
      />
    )
  )
}

function textNodes(node: LexicalNode = $getRoot()): TextNode[] {
  if ($isTextNode(node)) return [node]
  return $isElementNode(node) ? node.getChildren().flatMap((n) => textNodes(n)) : []
}

/** 光标放到 `needle` 里竖线那儿。 */
function caret(needle: string): void {
  const back = needle.indexOf('|')
  act(() => editor.getRootElement()!.focus())
  act(() =>
    editor.update(
      () => {
        const word = needle.replace('|', '')
        const node = textNodes().find((n) => n.getTextContent().includes(word))!
        const at = node.getTextContent().indexOf(word) + back
        node.select(at, at)
      },
      { discrete: true }
    )
  )
}

/** 正文和光标:`|` 是光标,有选中时 `[` 是另一头,段落之间是 ` / `。 */
function shown(): string {
  return editor.getEditorState().read(() => {
    const sel = $getSelection()
    if (!$isRangeSelection(sel)) return '没有光标'
    let block: LexicalNode | null = null
    let out = ''
    for (const n of textNodes()) {
      const own = n.getTopLevelElement()
      if (block && !block.is(own)) out += ' / '
      block = own
      const t = n.getTextContent()
      for (let i = 0; i <= t.length; i++) {
        if (!sel.isCollapsed() && sel.anchor.key === n.getKey() && sel.anchor.offset === i) out += '['
        if (sel.focus.key === n.getKey() && sel.focus.offset === i) out += '|'
        out += t[i] ?? ''
      }
    }
    return out
  })
}

const md = (): string => methods.current!.getMarkdown().trim()

/** Lexical 把改动攒到微任务里才落定;断言要当场看,催它一下。 */
const flush = (): void => act(() => editor.update(() => {}, { discrete: true }))

/** 按一记。返回有没有被接住。 */
function press(key: string, code: string, mods: KeyboardEventInit): boolean {
  const e = new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true, ...mods })
  act(() => void editor.getRootElement()!.dispatchEvent(e))
  flush()
  return e.defaultPrevented
}
const alt = (letter: string): boolean => press(letter, `Key${letter.toUpperCase()}`, { altKey: true })
const ctrl = (letter: string): boolean => press(letter, `Key${letter.toUpperCase()}`, { ctrlKey: true })
const altBackspace = (): boolean => press('Backspace', 'Backspace', { altKey: true })
const setMark = (): boolean => press(' ', 'Space', { ctrlKey: true })
const undo = (): boolean => press('/', 'Slash', { ctrlKey: true })
const redo = (): boolean => press('?', 'Slash', { ctrlKey: true, shiftKey: true })
const settle = (): Promise<void> => act(() => new Promise<void>((r) => setTimeout(r)))

// ── 数字参数 ────────────────────────────────────────────────────────────────

const c = (d: number | '-'): boolean => press(String(d), d === '-' ? 'Minus' : `Digit${d}`, { ctrlKey: true })
const bare = (key: string): boolean => press(key, /\d/.test(key) ? `Digit${key}` : `Key${key.toUpperCase()}`, {})

it('★ ⌃5 x、⌃1 2 x、⌃U 3 x 插那么多个;平时的裸数字是字', () => {
  open('ab')
  caret('a|b')
  expect(bare('5')).toBe(false)
  expect(c(5)).toBe(true)
  expect(bare('x')).toBe(true)
  expect(md()).toBe('axxxxxb')
  c(1)
  expect(bare('2')).toBe(true)
  bare('y')
  expect(md()).toBe(`axxxxx${'y'.repeat(12)}b`)
  expect(ctrl('u')).toBe(true)
  bare('3')
  bare('z')
  expect(shown()).toBe(`axxxxx${'y'.repeat(12)}zzz|b`)
})

it('★ 带着数字走:按字、按词、按行、行头行尾、方向键,⌃- 反着走,⌃0 不动', () => {
  open('one two three four\n\nab\n\nlast line')
  caret('|one')
  c(3)
  ctrl('f')
  expect(shown()).toBe('one| two three four / ab / last line')
  c(2)
  alt('f')
  expect(shown()).toBe('one two three| four / ab / last line')
  c('-')
  alt('f')
  expect(shown()).toBe('one two |three four / ab / last line')
  c(3)
  press('ArrowLeft', 'ArrowLeft', {})
  expect(shown()).toBe('one t|wo three four / ab / last line')
  c(2)
  ctrl('n')
  expect(shown()).toBe('one two three four / ab / last |line')
  c(0)
  ctrl('b')
  expect(shown()).toBe('one two three four / ab / last |line')
  expect(said).toContain('参数是 0')
  c('-')
  c(2)
  ctrl('e')
  expect(shown()).toBe('one two three four| / ab / last line')
})

it('★ ⌃⎵ 之后带着数字走,选区跟着长', () => {
  open('one two three\n\nab')
  caret('|one')
  setMark()
  c(2)
  alt('f')
  expect(shown()).toBe('[one two| three / ab')
})

it('★ 剪 N 个词是一条进环;⌃3 ⌃D、⌃2 ⌫ 剪掉的也进环;不够就不动、说一声', () => {
  open('one two three four')
  caret('|one')
  c(2)
  alt('d')
  expect(shown()).toBe('| three four')
  expect(yankHead()).toBe('one two')
  c(3)
  ctrl('d')
  expect(yankHead()).toBe('one two th')
  expect(md()).toBe('ree four')
  caret('four|')
  c(2)
  press('Backspace', 'Backspace', {})
  expect(md()).toBe('ree fo')
  expect(yankHead()).toBe('ur')
  c(9)
  c(9)
  ctrl('d')
  expect(md()).toBe('ree fo')
  expect(said).toContain('没有那么多可以动的')
})

it('⌃2 ⌃K 剪到再下一行的行首;⌃0 ⌃K 剪回行首', () => {
  open('one\n\ntwo\n\nthree four')
  caret('o|ne')
  c(2)
  ctrl('k')
  expect(md()).toBe('othree four')
  expect(yankHead()).toBe('ne\ntwo\n')
  caret('three| ')
  c(0)
  ctrl('k')
  expect(shown()).toBe('| four')
})

it('⌃3 ⌥U 改三个词;⌃- ⌥U 改前面那个,光标不动', () => {
  open('one two three four')
  caret('|one')
  c(2)
  alt('u')
  expect(shown()).toBe('ONE TWO| three four')
  caret('four|')
  c('-')
  alt('u')
  expect(shown()).toBe('ONE TWO three FOUR|')
})

it('⌃2 ⌃/ 撤两步;⌃2 ⌃Y 粘环里第二条;光一个 ⌃U ⌃Y 光标留在前面', async () => {
  open('one two three')
  caret('|one')
  alt('u')
  await settle()
  alt('u')
  await settle()
  expect(md()).toBe('ONE TWO three')
  c(2)
  undo()
  expect(md()).toBe('one two three')
  killText('older')
  noteOtherCommand()
  killText('newer')
  noteOtherCommand()
  await settle()
  caret('three|')
  c(2)
  ctrl('y')
  await settle()
  flush()
  expect(shown()).toBe('one two threeolder|')
  ctrl('u')
  ctrl('y')
  await settle()
  flush()
  expect(shown()).toBe('one two threeolder|older')
})

it('组字中的 ⌃5 不抢;没得数的那几条照跑,数字不留给下一条', () => {
  open('one two three')
  caret('|one')
  expect(press('5', 'Digit5', { ctrlKey: true, isComposing: true })).toBe(false)
  c(3)
  expect(setMark()).toBe(true)
  expect(said).toContain('跳不回去')
  alt('f')
  expect(shown()).toBe('one| two three')
})

// ── 按词走 ──────────────────────────────────────────────────────────────────

it('⌥F ⌥B 按词走,一个词中间换了格式也是一个词', () => {
  open('one tw**o** three')
  caret('one| ')
  expect(alt('f')).toBe(true)
  expect(shown()).toBe('one two| three')
  alt('b')
  expect(shown()).toBe('one |two three')
  alt('b')
  expect(shown()).toBe('|one two three')
})

it('⌥F ⌥B 走到段尾接着进下一段,列表的一项也算一段', () => {
  open('one\n\n* two\n* three')
  caret('one|')
  alt('f')
  expect(shown()).toBe('one / two|three')
  alt('f')
  expect(shown()).toBe('one / twothree|')
  alt('b')
  alt('b')
  alt('b')
  expect(shown()).toBe('|one / twothree')
})

it('⌥F 跨过分隔线', () => {
  open('one\n\n***\n\ntwo')
  caret('one|')
  alt('f')
  expect(shown()).toBe('one / two|')
})

// ── 光标刚被浏览器挪过 ──────────────────────────────────────────────────────

/** 光标归浏览器自己挪的那几记(Home、⌃A、鼠标):真实选区变了,编辑器要等异步的 `selectionchange` 才知道。 */
function nativeSelect(from: number, to: number): void {
  const text = document.createTreeWalker(editor.getRootElement()!, NodeFilter.SHOW_TEXT).nextNode()!
  window.getSelection()!.setBaseAndExtent(text, from, text, to)
}

it('⌃A 之后紧跟着 ⌥D:按浏览器此刻的光标剪,不按编辑器还没更新的那份', () => {
  open('one two')
  caret('two|')
  nativeSelect(0, 0)
  expect(alt('d')).toBe(true)
  expect(shown()).toBe('| two')
  expect(yankHead()).toBe('one')
})

it('⇧→ 刚拉出选区就 ⌃W:剪得到', () => {
  open('one two')
  caret('one| ')
  nativeSelect(0, 3)
  expect(ctrl('w')).toBe(true)
  expect(shown()).toBe('| two')
  expect(yankHead()).toBe('one')
})

// ── 按词剪 ──────────────────────────────────────────────────────────────────

it('⌥D ⌥⌫ 剪的正好是 ⌥F ⌥B 走过的那段,连着剪接成一条', () => {
  open('one tw**o** three')
  caret('one| ')
  expect(alt('d')).toBe(true)
  expect(shown()).toBe('one| three')
  alt('d')
  expect(shown()).toBe('one|')
  expect(yankHead()).toBe(' two three')
  altBackspace()
  expect(yankHead()).toBe('one two three')
  expect(md()).toBe('')
})

it('⌥D 在段尾把下一段接上来', () => {
  open('one\n\ntwo three')
  caret('one|')
  alt('d')
  expect(shown()).toBe('one| three')
  expect(yankHead()).toBe('\ntwo')
})

it('⌥D 在空段落里也接得上下一段', () => {
  open('one\n\ntwo *th*ree')
  caret('|one')
  alt('d')
  alt('d')
  expect(shown()).toBe('| three')
  expect(yankHead()).toBe('one\ntwo')
})

it('从空段落拉选区到下一段中间,⌃W 剪得掉', () => {
  open('one\n\ntwo *th*ree')
  caret('|one')
  alt('d')
  setMark()
  alt('f')
  expect(ctrl('w')).toBe(true)
  expect(shown()).toBe('| three')
})

it('按词剪不带走分隔线、图片这类整块的东西,说一句', () => {
  open('one\n\n***\n\ntwo')
  caret('one|')
  expect(alt('d')).toBe(true)
  expect(said).toContain('剪不过去')
  caret('|two')
  altBackspace()
  expect(md()).toBe('one\n\n***\n\ntwo')
  expect(yankHead()).toBe('')
})

it('按词剪没有词可剪时说一句', () => {
  open('one')
  caret('one|')
  expect(alt('d')).toBe(true)
  expect(said).toBe('后面没有词了')
  caret('|one')
  expect(altBackspace()).toBe(true)
  expect(said).toBe('前面没有词了')
})

it('一个词和别处同一把尺:中文整段一个词,中英文交界、标点断开', () => {
  open('看git状态.foo')
  caret('foo|')
  altBackspace()
  expect(shown()).toBe('看git状态.|')
  altBackspace()
  expect(shown()).toBe('看git|')
  expect(yankHead()).toBe('状态.foo')
  caret('|看')
  alt('d')
  expect(shown()).toBe('|git')
})

it('⌥D 穿过粗体和段内换行', () => {
  open('ab**cd**\\\nef gh')
  caret('|ab')
  alt('d')
  alt('d')
  expect(yankHead()).toBe('abcd\nef')
  expect(shown()).toBe('| gh')
})

it('⌥⌫ 在列表项开头,把这一项并到上一项', () => {
  open('* one\n* two')
  caret('|two')
  altBackspace()
  expect(md()).toBe('* two')
  expect(yankHead()).toBe('one\n')
})

// ── ⌃K ⌃W ⌥W ─────────────────────────────────────────────────────────────

it('⌃K 连按:一行、换行、再一行,拼成一条;剪空了说一句', () => {
  open('one\n\ntwo')
  caret('|one')
  for (const _ of [1, 2, 3]) expect(ctrl('k')).toBe(true)
  expect(md()).toBe('')
  expect(ringSnapshot().entries).toEqual(['one\ntwo'])
  said = ''
  expect(ctrl('k')).toBe(true)
  expect(said).toBe('后面没有内容了')
})

it('⌃K 后面紧跟着分隔线:不留下剪了一半的', () => {
  open('one\n\n***\n\ntwo')
  caret('one|')
  ctrl('k')
  expect(md()).toBe('one\n\n***\n\ntwo')
  expect(yankHead()).toBe('')
  expect(said).toContain('剪不过去')
})

it('⌃W 没选中就往回剪一个词,和 ⌥⌫ 接成一条,也进了系统剪贴板', async () => {
  open('foo bar')
  caret('bar|')
  expect(ctrl('w')).toBe(true)
  expect(shown()).toBe('foo |')
  altBackspace()
  expect(ringSnapshot().entries).toEqual(['foo bar'])
  await settle()
  expect(clip.text).toBe('foo bar')
})

it('⌥W 没选中就复制到行尾,光标和正文不动,说一声复制了什么', () => {
  open('foo bar\\\nbaz')
  caret('foo |bar')
  expect(alt('w')).toBe(true)
  expect(ringSnapshot().entries).toEqual(['bar'])
  expect(said).toBe('已复制到行尾:bar')
  expect(shown()).toBe('foo |barbaz')
})

it('往回选的 ⌥W:光标留在开头;之后的 ⌃K 另起一条', () => {
  open('foo bar')
  caret('bar|')
  setMark()
  alt('b')
  alt('w')
  expect(shown()).toBe('foo |bar')
  ctrl('k')
  expect(ringSnapshot().entries).toEqual(['bar', 'bar'])
})

it('剪完挪过光标,再剪就另起一条', () => {
  open('one two')
  caret('|one')
  alt('d')
  caret('two|')
  altBackspace()
  expect(ringSnapshot().entries).toEqual(['two', 'one'])
})

// ── 大小写 ──────────────────────────────────────────────────────────────────

it('⌥U ⌥L ⌥C 从光标改到词尾,停在词尾,加粗还在', () => {
  open('hel**LO** wor**LD** foo')
  caret('h|el')
  expect(alt('u')).toBe(true)
  expect(md()).toBe('hEL**LO** wor**LD** foo')
  expect(shown()).toBe('hELLO| worLD foo')
  alt('c')
  expect(md()).toBe('hEL**LO** Wor**ld** foo')
  caret('|hEL')
  alt('l')
  expect(md()).toBe('hel**lo** Wor**ld** foo')
})

it('大写之后变长的字不丢', () => {
  open('stra**ße** x')
  caret('|stra')
  alt('u')
  expect(md()).toBe('STRA**SSE** x')
  expect(shown()).toBe('STRASSE| x')
})

it('后面没有词时 ⌥U 说一句', () => {
  open('one')
  caret('one|')
  expect(alt('u')).toBe(true)
  expect(said).toBe('后面没有词了')
})

// ── 选区 ────────────────────────────────────────────────────────────────────

it('⌃⎵ 之后按词走拉出选区,⌥W 复制完就收起来', () => {
  open('one two three')
  caret('one| ')
  expect(setMark()).toBe(true)
  alt('f')
  expect(shown()).toBe('one[ two| three')
  expect(alt('w')).toBe(true)
  expect(yankHead()).toBe(' two')
  expect(shown()).toBe('one two| three')
  alt('f')
  expect(shown()).toBe('one two three|')
})

it('⌃⎵ 之后往回走,⌃W 剪掉中间那段', () => {
  open('one two three')
  caret('two| ')
  setMark()
  alt('b')
  expect(shown()).toBe('one |two[ three')
  expect(ctrl('w')).toBe(true)
  expect(yankHead()).toBe('two')
  expect(shown()).toBe('one | three')
  alt('f')
  expect(shown()).toBe('one  three|')
})

it('⌃F ⌃B 只在放了 mark 时接管', () => {
  open('one two')
  caret('one|')
  expect(ctrl('f')).toBe(false)
  setMark()
  expect(ctrl('f')).toBe(true)
  ctrl('f')
  expect(shown()).toBe('one[ t|wo')
  ctrl('b')
  expect(shown()).toBe('one[ |two')
})

it('★ mark 在行中间:⌃E 之后 ⌃A 选到行首那边,不是把整行都选上', () => {
  open('one two')
  caret('one| ')
  setMark()
  ctrl('e')
  expect(shown()).toBe('one[ two|')
  ctrl('a')
  expect(shown()).toBe('|one[ two')
  ctrl('e')
  expect(shown()).toBe('one[ two|')
})

it('★ 选着时 ⌃P 一步跨过 mark 到上一段,⌃W 剪掉的是跨过去的那段', () => {
  open('one two\n\nthree four')
  caret('three| ')
  setMark()
  ctrl('f')
  ctrl('f')
  ctrl('p')
  expect(shown()).toBe('one two| / three[ four')
  ctrl('n')
  expect(shown()).toBe('one two / three[ f|our')
  ctrl('p')
  expect(ctrl('w')).toBe(true)
  expect(shown()).toBe('one two| four')
})

it('★ 标记旁边是分隔线这类整块的东西:⌃P 先停在标记上,选着的不丢;再按一下过去', () => {
  open('one two\n\n---\n\nthree four\n\nfive six')
  caret('three| ')
  setMark()
  ctrl('f')
  ctrl('p')
  expect(shown()).toBe('one two / three| four / five six')
  ctrl('p')
  expect(shown(), '停过一下,列没忘').toBe('one tw|o / three[ four / five six')
})

it('★ 整块的东西离标记还隔着一段:照样一步跨过去', () => {
  open('---\n\nzero\n\none two\n\nthree four')
  caret('three| ')
  setMark()
  ctrl('f')
  ctrl('p')
  expect(shown()).toBe('zero / one tw|o / three[ four')
})

it('★ 标记就在光标这儿时按 ⌃W:一个字不剪,只收标记;再按才是剪前一个词', () => {
  open('one two')
  caret('one two|')
  setMark()
  expect(ctrl('w')).toBe(true)
  expect(shown()).toBe('one two|')
  expect(said).toBe('标记就在光标这儿,没选中东西')
  ctrl('w')
  expect(shown()).toBe('one |')
})

it('放了 mark 又用鼠标点到别处,⌃W 照旧剪那儿的前一个词', () => {
  open('one two three')
  caret('one| ')
  setMark()
  caret('two| ')
  ctrl('w')
  expect(shown()).toBe('one | three')
})

it('放了 mark 又用鼠标点到别处,选区还是从 mark 拉', () => {
  open('one two three')
  caret('one| ')
  setMark()
  caret('two| ')
  ctrl('f')
  expect(shown()).toBe('one[ two |three')
  caret('two| ')
  alt('f')
  expect(shown()).toBe('one[ two three|')
})

it('走过几步再按 ⌃⎵:从新位置重新选起;原地再按:不选了', () => {
  open('one two three')
  caret('one| ')
  setMark()
  alt('f')
  setMark()
  expect(shown()).toBe('one two| three')
  alt('f')
  expect(shown()).toBe('one two[ three|')
  setMark()
  setMark()
  alt('b')
  expect(shown()).toBe('one two |three')
})

it('⌃G 撤掉 mark;没有 mark 时 ⌃G 让给别人', () => {
  open('one two three')
  caret('one two| ')
  setMark()
  alt('f')
  const closeDetail = vi.fn(() => true)
  const off = registerCancel(CANCEL_LEVEL.SUBPANEL, closeDetail)
  act(() => expect(fireCancel()).toBe(true))
  flush()
  expect(shown()).toBe('one two three|')
  expect(closeDetail).not.toHaveBeenCalled()
  fireCancel()
  expect(closeDetail).toHaveBeenCalledTimes(1)
  off()
  alt('b')
  expect(shown()).toBe('one two |three')
})

it('改了字,mark 就不算了', () => {
  open('one two three')
  caret('one| ')
  setMark()
  act(() => editor.update(() => void ($getSelection() as RangeSelection).insertText('X'), { discrete: true }))
  alt('f')
  expect(shown()).toBe('oneX two| three')
})

// ── 撤销重做 ────────────────────────────────────────────────────────────────

it('⌃/ ⌃⇧/ 走编辑器自己的历史,到头了说一句', () => {
  open('one two')
  caret('|one')
  expect(undo()).toBe(true)
  expect(said).toBe('没有可以撤销的改动了')
  alt('u')
  alt('u')
  expect(md()).toBe('ONE TWO')
  undo()
  expect(md()).toBe('ONE two')
  undo()
  expect(md()).toBe('one two')
  redo()
  redo()
  expect(md()).toBe('ONE TWO')
  said = ''
  redo()
  expect(said).toBe('没有可以重做的改动了')
})

it('⌘Z ⌘⇧Z 是同一份历史,一记一步,到头了也说一句', () => {
  open('one two')
  caret('|one')
  alt('u')
  alt('u')
  expect(press('z', 'KeyZ', { metaKey: true })).toBe(true)
  expect(md()).toBe('ONE two')
  undo()
  expect(md()).toBe('one two')
  press('z', 'KeyZ', { metaKey: true })
  expect(said).toBe('没有可以撤销的改动了')
  press('z', 'KeyZ', { metaKey: true, shiftKey: true })
  expect(md()).toBe('ONE two')
})

it('表格格子的历史不算正文的', () => {
  open('one two')
  caret('|one')
  const cell = createEditor({ parentEditor: editor })
  act(() => void cell.dispatchCommand(CAN_UNDO_COMMAND, true))
  said = ''
  undo()
  expect(said).toBe('没有可以撤销的改动了')
})

// ── 粘与换一条 ──────────────────────────────────────────────────────────────

async function killThree(): Promise<void> {
  open('one two three')
  caret('|one')
  alt('d')
  ctrl('e')
  alt('d')
  ctrl('e')
  alt('d')
  expect(ringSnapshot().entries).toEqual([' three', ' two', 'one'])
  ctrl('y')
  await settle()
  expect(shown()).toBe(' three|')
}

it('⌥Y 把刚粘的那段整段换掉', async () => {
  await killThree()
  expect(alt('y')).toBe(true)
  expect(shown()).toBe(' two|')
  alt('y')
  expect(shown()).toBe('one|')
})

it('刚粘的是表情,⌥Y 也不多删不少删', async () => {
  open('ab')
  caret('a|b')
  killText('x')
  noteOtherCommand()
  killText('😀😀')
  ctrl('y')
  await settle()
  expect(shown()).toBe('a😀😀|b')
  alt('y')
  expect(shown()).toBe('ax|b')
})

it('第三记 ⌥Y 摆出整个环,和输入框一样', async () => {
  await killThree()
  let asked: readonly string[] = []
  configureKillRingUi(((o: { candidates: string[] }) => {
    asked = o.candidates
    return Promise.resolve(o.candidates[1])
  }) as never)
  alt('y')
  alt('y')
  expect(asked).toEqual([])
  alt('y')
  await settle()
  expect(asked).toHaveLength(3)
  expect(shown()).toBe(`${ringSnapshot().entries[1] ?? ''}|`)
})

it('刚才不是粘,⌥Y 打开粘贴列表,选中的插到光标处;再按还是打开列表', async () => {
  open('one two')
  caret('|one')
  alt('d')
  ctrl('e')
  caret('two|')
  altBackspace()
  const asked = vi.fn((o: { candidates: string[] }) => Promise.resolve(o.candidates[1]))
  configureKillRingUi(asked as never)
  expect(alt('y')).toBe(true)
  await settle()
  expect(shown()).toBe(' one|')
  alt('y')
  await settle()
  expect(asked).toHaveBeenCalledTimes(2)
})

it('粘完挪过光标,⌥Y 就不是换一条了', async () => {
  await killThree()
  caret(' th|ree')
  const asked = vi.fn(() => Promise.resolve(null))
  configureKillRingUi(asked as never)
  alt('y')
  await settle()
  expect(asked).toHaveBeenCalledTimes(1)
  expect(shown()).toBe(' th|ree')
})

// ── 断行、照字面插、接上一次剪切 ────────────────────────────────────────────

it('★ ⌃O 断开一行,光标留在原处,只断一行(Lexical 自己也认 ⌃O);选着的不换掉', () => {
  open('one two')
  caret('one| ')
  expect(ctrl('o')).toBe(true)
  expect(md().split('\n')).toHaveLength(2)
  act(() => editor.update(() => $getSelection()!.insertText('X'), { discrete: true }))
  expect(md().split('\n')[0]).toMatch(/^oneX/) // 光标还在上一行末尾
  undo() // 打的那个字
  undo()
  expect(md()).toBe('one two')
  // 断完光标停在换行前面,接着的键照样认得那是哪儿
  caret('one| ')
  ctrl('o')
  alt('d')
  expect(md()).toBe('one')
  open('one two')
  caret('|one')
  setMark()
  alt('f')
  expect(shown()).toBe('[one| two')
  ctrl('o')
  expect(md().split('\n')[0]).toBe('one')
})

it('★ ⌃Q 照字面插:下一记的字符插在光标处;插不了的说一声', () => {
  open('one two')
  caret('one| ')
  expect(ctrl('q')).toBe(true)
  expect(said).toContain('照字面插入')
  expect(press('*', 'Digit8', { shiftKey: true })).toBe(true)
  expect(shown()).toBe('one*| two')
  ctrl('q')
  press('g', 'KeyG', { ctrlKey: true })
  expect(shown()).toBe('one*| two')
  expect(said).toContain('没有插')
})

it('★ 带着数字:⌃U 3 ⌃Q * 插三个,⌃3 ⌃O 断三行;⌃Q 等着的时候数字归它,不是参数', () => {
  open('one two')
  caret('one| ')
  ctrl('u')
  bare('3')
  expect(ctrl('q')).toBe(true)
  press('*', 'Digit8', { shiftKey: true })
  expect(shown()).toBe('one***| two')
  ctrl('q')
  for (const d of '101') bare(d)
  press('Enter', 'Enter', {})
  expect(shown()).toBe('one***A| two')
  c(3)
  expect(ctrl('o')).toBe(true)
  act(() => editor.update(() => $getSelection()!.insertText('X'), { discrete: true }))
  expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe('one***AX\n\n\n two')
})

it('★ ⌃⌥W:走开再剪也接在上一条后面', () => {
  open('one two three')
  caret('|one')
  alt('d')
  caret('two| ')
  expect(press('w', 'KeyW', { ctrlKey: true, altKey: true })).toBe(true)
  alt('d')
  expect(ringSnapshot().entries).toEqual(['one three'])
})

it('输入框里有、这儿没做的几条:说一声,正文和光标不动,也不算接住了', () => {
  open('one two. three')
  for (const [key, code, name] of [
    ['e', 'KeyE', '到句尾'],
    ['r', 'KeyR', '屏中/顶/底行'],
    ['z', 'KeyZ', '剪到某个字'],
    ['\\', 'Backslash', '删两侧空白']
  ]) {
    caret('two|')
    said = ''
    expect(press(key, code, { altKey: true })).toBe(false)
    expect(said).toBe(`待办备注里还不能用「${name}」`)
    expect(shown()).toBe('one two|. three')
  }
  said = ''
  press('n', 'KeyN', { ctrlKey: true }) // 浏览器自己会走的,不说
  expect(said).toBe('')
})

// ── ⌥M x 那一组:从前缀键、M-x 来,没有直接键 ───────────────────────────────

/** 前缀键把一条命令送到光标处。返回那边怎么答的。 */
function send(id: string, given: Given = null): string {
  let answer = ''
  act(() => void (answer = runLocalCommandAtFocus(id, given)))
  flush()
  return answer
}
/** 选中 `needle`(在一片文字里),光标在末尾。 */
function pick(needle: string): void {
  caret(needle + '|')
  act(() =>
    editor.update(
      () => {
        const sel = $getSelection() as RangeSelection
        sel.anchor.set(sel.focus.key, sel.focus.offset - needle.length, 'text')
      },
      { discrete: true }
    )
  )
}

it('⌥M x i 换命名写法:换的是光标挨着的那个,粗体还是粗体', () => {
  open('call **foo_bar** now')
  caret('foo|_bar')
  expect(send('string-inflection-camelcase')).toBe('done')
  expect(md()).toBe('call **FooBar** now')
  expect(shown()).toBe('call Foo|Bar now')
})

it('一个名字中间换了格式也算一个名字', () => {
  open('call foo_b**ar** now')
  caret('foo|_b')
  send('string-inflection-upcase')
  expect(shown()).toBe('call FOO|_BAR now')
})

it('⌥M x i 接着按 i 依次轮换;换出来的减号不会把名字切成两截', () => {
  open('see fooBar here')
  caret('foo|Bar')
  const seen = Array.from({ length: 5 }, () => (send('string-inflection-all-cycle'), md().split(' ')[1]))
  expect(seen).toEqual(['foo-bar', 'Foo_Bar', 'foo_bar', 'FOO_BAR', 'FooBar'])
})

it('换命名写法撤得回来,一下一步', () => {
  open('see fooBar here')
  caret('foo|Bar')
  send('string-inflection-underscore')
  expect(md()).toBe('see foo_bar here')
  undo()
  expect(md()).toBe('see fooBar here')
})

it('⌥M x u / U 改选中的那段大小写,别的格式不动', () => {
  open('see **HELLO** World')
  pick('HELLO')
  expect(send('downcase-region')).toBe('done')
  expect(md()).toBe('see **hello** World')
  pick('World')
  send('upcase-region')
  expect(md()).toBe('see **hello** WORLD')
})

it('⌥M x . 的 h l 挪一个词,选中了挪那几个字', () => {
  open('aa bb cc')
  caret('b|b')
  send('drag-stuff-right')
  expect(shown()).toBe('aa cc b|b')
  send('drag-stuff-left', 2)
  expect(shown()).toBe('b|b aa cc')
  pick('aa')
  send('drag-stuff-right')
  expect(shown()).toBe('bb  [aa|cc')
})

it('⌥M x . 的 l 碰上一模一样的词:字没变,光标走过去', () => {
  open('aa aa cc')
  caret('a|a aa')
  send('drag-stuff-right')
  expect(shown()).toBe('aa a|a cc')
  send('drag-stuff-right')
  expect(shown()).toBe('aa cc a|a')
})

it('⌥M x w r 打乱选中的词:一个不多一个不少,和原来不一样', () => {
  open('one two three four')
  pick('one two three')
  send('randomize-words')
  const words = md().split(' ')
  expect(words.slice(0, 3)).not.toEqual(['one', 'two', 'three'])
  expect([...words.slice(0, 3)].sort()).toEqual(['one', 'three', 'two'])
  expect(words[3]).toBe('four')
})

it('⌥M x l k 从光标剪到这一行开头,进剪切环', () => {
  open('first\n\none **two** three')
  caret(' |three')
  expect(send('kill-back-to-indentation')).toBe('done')
  expect(shown()).toBe('first / |three')
  expect(yankHead()).toBe('one two ')
  send('kill-back-to-indentation')
  expect(said).toBe('光标就在行首缩进后面,没有可剪的')
  expect(ringSnapshot().entries).toHaveLength(1)
})

it('这儿做不了的几条:说一声,正文不动,提示面板跟着收起来', () => {
  open('- b = 1\n- aa = 2')
  for (const id of ['align', 'drag-stuff-down', 'sort-lines-reverse'] as const) {
    caret('b| = 1')
    said = ''
    clip.left = 0
    expect(send(id)).toBe('done')
    expect(said).toBe(`待办备注里还不能用「${KEYBIND_SHORT[id]}」`)
    expect(clip.left).toBe(1)
    expect(shown()).toBe('b| = 1aa = 2')
  }
})

it('挪到别的行去的不做:一行可能是列表的一条,接断了格式就变了', () => {
  open('- aa bb\n- cc')
  caret('b|b')
  send('drag-stuff-right')
  expect(said).toBe('待办备注里只能在同一行里挪')
  expect(md()).toBe('* aa bb\n* cc')
})

it('光标不在正文里(焦点在别处)就不归它管', () => {
  open('foo_bar')
  caret('foo|')
  const box = document.body.appendChild(document.createElement('button'))
  act(() => box.focus())
  expect(send('string-inflection-camelcase')).not.toBe('done')
  expect(md()).toContain('foo')
  expect(shown()).toContain('foo|_bar')
})
