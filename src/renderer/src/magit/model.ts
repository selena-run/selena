// 新 magit 界面的数据形状:窗口、buffer、菜单状态。规则在 host.ts,画在各个 tsx。
import type { BufferMode, BufferReq, Line, Section, Span } from '../../../shared/magit/buffer'
import type { MenuFacts, MenuValue } from '../../../shared/magit/menu'
import type { EditAsk, MagitAsk, MagitReply } from '../../../shared/magit/wire'
import type { Keymap } from '../../../shared/magit/spec-types'
import type { ReadStringOptions } from '../emacs/minibuffer'
import { lineText, isSection } from '../../../shared/magit/buffer'
import { View, type Point, type Row } from '../../../shared/magit/view'
import type { Todo } from './todo'

/** 一行多高(px)。样式里的 `--magit-row-h` 与它是同一个数。 */
export const ROW = 22

export type Ask = <K extends MagitAsk['k']>(ask: Extract<MagitAsk, { k: K }>, at?: string) => Promise<MagitReply[K]>

export interface Deps {
  ask: Ask
  readString(o: ReadStringOptions): Promise<string | null>
  /** 在编辑器里打开项目里的一份文件(路径从项目目录算)。 */
  openFile(path: string, line?: number): void
  quit(): void
  copy(text: string): void
  browse(url: string): void
  message(s: string): void
  /** `C-x …` 里这儿没有的一串(Selena 的写法,`ctrl+x ctrl+f`):交给它自己那棵前缀树。
   *  `ask` = 只问这一串是什么(C-h k),答案由 Selena 那边画。 */
  walk(sequence: string, ask?: boolean): void
  home(): Promise<string>
  load<T>(key: string): T | null
  save(key: string, v: unknown): void
}

export interface MarginState { on: boolean; style: 'age' | 'age-abbreviated' | 'date'; details: boolean; author: number; stat: boolean }

export interface EditState {
  ask: EditAsk
  text: string
  /** 注释字符。 */
  cc: string
  /** 最近一次的光标;host 改了它,编辑框要跟过去(`jump` 变了就是要跟)。 */
  sel: [number, number]
  jump: number
  /** M-p / M-n 翻到历史的第几条。 */
  at: number
  /** 打开之前窗口是什么样。 */
  conf: Conf
  done(text: string | null): void
}
export interface TodoState extends Omit<EditState, 'text' | 'sel' | 'jump' | 'at'> { st: Todo; undo: Todo[] }

export interface Past { req: BufferReq; p: Point }

export interface Buf {
  n: number
  kind: 'magit' | 'text' | 'edit' | 'todo' | 'compare'
  root: string
  title: string
  req: BufferReq
  header: string
  /** 主进程给的原样;`view` 是加了按钮、报错、换了 blame 样式之后的。 */
  sec: Section | null
  hidden: Map<string, boolean>
  view: View
  p: Point
  /** 上下走时想回到的那一列。 */
  goal: number | null
  mark: Point | null
  active: boolean
  top: number
  margin: MarginState
  locked: boolean
  stale: boolean
  back: Past[]
  fwd: Past[]
  refine: 'none' | 'one' | 'all'
  /** blame:标题 → 高亮 → 细线。 */
  style: 0 | 1 | 2
  marks: Set<string>
  gen: number
  error: string | null
  pick: { hint: string; done(v: string | null): void } | null
  edit: EditState | null
  todo: TodoState | null
  pair: { before: string; after: string; path: string; a: string; b: string } | null
}

export interface Pane { id: number; buf: Buf; stack: Buf[]; /** 正文高(px)。 */ h: number }
export interface Conf { panes: Pane[]; sel: number; split: 'below' | 'right' }

export interface MenuState {
  name: string
  buf: Buf
  f: MenuFacts
  v: MenuValue
  scope: string | null
  arg: number | null
  /** 里面的命令做完之后回到上一层菜单,而不是整串关掉。 */
  ret: boolean
  /** 已经按下的半截键。 */
  seq: string
  /** `?` 之后:下一个键只解释、不执行。 */
  help: boolean
  /** `C-x l` 之后:下一个键是给它设层级。 */
  leveling: boolean
  /** 在历史里翻到第几份(0 = 手上这份)。 */
  past: number
  own: MenuValue
}

export interface Question { kind: 'yn' | 'char'; prompt: string; keys: string; done(v: string | null): void }
export interface Search { dir: 1 | -1; q: string; from: Point; top: number; hit: { row: number; from: number; to: number } | null; fail: boolean; wrap: boolean }

// ── 键位:magit 自己的表之外,界面这边补的 ─────────────────────────────────────

/** 编辑 git 递过来的文件时(with-editor)。 */
export const EDITOR: Keymap = { 'C-c C-c': 'with-editor-finish', 'C-c C-k': 'with-editor-cancel', 'C-x C-s': 'with-editor-save', 'C-x #': 'with-editor-finish' }
export const WINDOW: Keymap = {
  'C-x o': 'other-window', 'C-x 0': 'delete-window', 'C-x 1': 'delete-other-windows', 'C-x 2': 'split-window-below', 'C-x 3': 'split-window-right',
  'C-x k': 'kill-buffer', 'C-x b': 'switch-to-buffer', 'C-M-v': 'scroll-other-window', 'C-M-S-v': 'scroll-other-window-down', 'C-x g': 'magit-status'
}
/** 一屏纯文字(special-mode)。 */
export const PLAIN: Keymap = {
  q: 'quit-window', SPC: 'scroll-up', DEL: 'scroll-down', 'S-SPC': 'scroll-down', n: 'next-line', p: 'previous-line', '<': 'beginning-of-buffer', '>': 'end-of-buffer',
  h: 'describe-mode', '?': 'describe-mode', g: 'revert-buffer', 'remap:self-insert-command': 'undefined'
}

/** 菜单里通用的那些键(transient 自己的,不属于哪张菜单)。 */
export const COMMON: { head: string; rows: [key: string, what: string][] }[] = [
  { head: 'Value commands', rows: [['C-x s', 'Set'], ['C-x C-s', 'Save'], ['C-x C-k', 'Reset'], ['C-x p', 'Previous value'], ['C-x n', 'Next value']] },
  { head: 'Sticky commands', rows: [['C-g', 'Quit prefix or transient'], ['C-q', 'Quit transient stack'], ['C-z', 'Suspend transient stack']] },
  { head: 'Customize', rows: [['C-x t', 'Toggle common'], ['C-x l', 'Show/hide suffixes'], ['C-x a', 'Toggle level limit']] }
]

const NAMES: Partial<Record<BufferMode, string>> = { status: 'magit', submodules: 'magit-submodules', repos: 'magit-repos' }
export const base = (p: string): string => p.replace(/\/+$/, '').split('/').at(-1) ?? p
export function titleOf(req: BufferReq, root: string): string {
  if (req.mode === 'repos') return '*Magit Repositories*'
  if (req.mode === 'blob' || req.mode === 'blame') {
    const r = req.revs?.[0], f = req.files?.[0] ?? ''
    return !r || r === '{worktree}' ? f : `${f}.~${r}~`
  }
  return `${NAMES[req.mode] ?? `magit-${req.mode}`}: ${base(root)}`
}

export function marginFor(mode: BufferMode): MarginState {
  const m: MarginState = { on: false, style: 'age', details: false, author: 18, stat: false }
  if (['log', 'log-select', 'cherry'].includes(mode)) return { ...m, on: true, details: true }
  if (['reflog', 'stashes'].includes(mode)) return { ...m, on: true }
  if (mode === 'status') return { ...m, style: 'age', author: 18 }
  return m
}

/** 一行摊成 span。hunk 正文的颜色由行首字符定。 */
export function spansOf(r: Row): Span[] {
  if (r.k === 'head') return r.s.h
  if (r.k === 'line') return r.line?.s ?? []
  return [r.text]
}
/** 第 col 列压着的那一段。 */
export function spanAt(r: Row | undefined, col: number): Span | null {
  if (!r || r.k === 'raw') return null
  let n = 0
  for (const s of spansOf(r)) {
    const len = (typeof s === 'string' ? s : s[0]).length
    if (col < n + len) return s
    n += len
  }
  return null
}

export function* walk(s: Section): Generator<Section> {
  yield s
  for (const k of s.b ?? []) if (isSection(k)) yield* walk(k)
}
export const textSection = (text: string): Section => ({ t: 'text', h: [], raw: text.replace(/\n$/, '').split('\n') })
export const BLANK: Line = { s: [] }
export const headText = (s: Section): string => lineText(s.h)
