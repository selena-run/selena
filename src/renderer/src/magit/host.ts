// magit 界面的全部规则:有哪些窗口、按键派给谁、菜单怎么开合、命令看到的世界。
// 不碰 React / DOM:组件订阅 `version`,把键名、尺寸、鼠标落点递进来。
import { isLeaderRootSig } from '../../../shared/leader'
import { isSection, spanText, type BufferReq, type Section } from '../../../shared/magit/buffer'
import { COMMANDS, opensMenu } from '../../../shared/magit/commands'
import { loadCtx, type Ctx, type GitIo } from '../../../shared/magit/ctx'
import { die, GitFailed, Quit, UserError, type Cx, type GitOut, type RunOpts } from '../../../shared/magit/cx'
import { press, readScope } from '../../../shared/magit/infix'
import { GLOBAL, keySigs, keysOf, lookup, mapsFor, prefixStep, prefixValue, type Hit, type Prefix } from '../../../shared/magit/keys'
import {
  ALL_LEVELS, argsOf, DEFAULT_LEVEL, draw, initial, isInfix, isMagitMode, LEVELS, loadFacts, majorMode, parseValue, nextChoice, setArg,
  type Entry, type MenuValue
} from '../../../shared/magit/menu'
import { KEYMAPS, MENUS } from '../../../shared/magit/spec.gen'
import type { Keymap, MenuItem } from '../../../shared/magit/spec-types'
import { UI_COMMANDS } from '../../../shared/magit/cmd/misc'
import { kids, View, type Point } from '../../../shared/magit/view'
import type { EditAsk, RunRes } from '../../../shared/magit/wire'
import { addTrailer, body, check, setBody, TOKENS } from './message'
import {
  base, COMMON, EDITOR, headText, marginFor, PLAIN, ROW, spanAt, spansOf, textSection, titleOf, walk, WINDOW,
  type Buf, type Conf, type Deps, type MenuState, type Pane, type Question, type Search
} from './model'
import * as T from './todo'

interface Job { root: string; buf: Buf; dirty: boolean; opening: Promise<unknown> | null; after: (() => void)[]; cc: string }

const UI = new Set<string>([...UI_COMMANDS])
/** 要等网络的:一开跑就放开键盘。 */
const NET = new Set(['fetch', 'push', 'pull', 'clone', 'submodule', 'subtree', 'ls-remote'])
const HISTORY = new Set(['log', 'reflog', 'diff', 'revision', 'cherry', 'refs', 'stash', 'stashes', 'merge-preview'])
const FOLLOW = new Set(['status', 'log', 'cherry', 'reflog'])
const REF_FACE = /^magit-(tag|branch-remote|branch-remote-head|branch-local|branch-current|branch-upstream|branch-warning|head|refname|refname-stash|refname-wip|refname-pullreq)$/
const ACTS: Record<string, string | null> = {
  'git-rebase-pick': 'pick', 'git-rebase-reword': 'reword', 'git-rebase-edit': 'edit', 'git-rebase-squash': 'squash', 'git-rebase-fixup': 'fixup',
  'git-rebase-squish': 'fixup -c', 'git-rebase-alter': 'fixup -C', 'git-rebase-drop': 'drop', 'git-rebase-kill-line': null
}
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
const sameReq = (a: BufferReq, b: BufferReq): boolean => {
  const k = (r: BufferReq): unknown[] => [r.mode, r.revs ?? [], r.args ?? [], r.logArgs ?? [], r.files ?? [], r.typearg, r.dtype, r.counts]
  return same(k(a), k(b))
}
/** 键名统一成一种写法:`C-m` 就是 RET,`M-x` 在序列里写成 `ESC x`。 */
const SAME: Record<string, string> = { 'C-m': 'RET', '<return>': 'RET', 'C-i': 'TAB', '<tab>': 'TAB', 'C-[': 'ESC' }
/** 规格里的键 → 逐个按下的样子。`-n` / `=s` / `--` 是先按符号再按字母,拆成两下。 */
const norm = (k: string): string => k.trim().split(/ +/).map((t) => SAME[t] ?? (/^[^\w<]\S$/.test(t) ? `${t[0]} ${t[1]}` : t)).join(' ')
const esc = (seq: string): string => seq.replace(/(^| )M-(?=\S)/g, '$1ESC ')
const plural = (n: number, s: string): string => `${n} ${s}${n === 1 ? '' : 's'}`

export class Host {
  version = 0
  /** 项目所在的仓库;还没问到是 null。 */
  root: string | null = null
  prefix = ''
  panes: Pane[] = []
  sel = 0
  split: Conf['split'] = 'below'
  menus: MenuState[] = []
  /** 菜单底下那几排通用命令(`C-x t`)。 */
  common = false
  level = DEFAULT_LEVEL
  menuScroll = { n: 0, by: 0 }
  question: Question | null = null
  search: Search | null = null
  seq = ''
  arg: Prefix = null
  describing = false
  running = new Map<number, string>()
  /** `repo → {hash → [文件, 加, 减]}`,shortstat 那一栏用。 */
  stats = new Map<string, [number, number, number] | null>()

  /** 并排对比那一屏自己会滚,由组件接。 */
  onCompare: ((what: 'next' | 'previous' | 'up' | 'down') => void) | null = null

  private bufs: Buf[] = []
  private subs = new Set<() => void>()
  private ids = 0
  private block: Job | null = null
  private queue: string[] = []
  private timer: ReturnType<typeof setTimeout> | null = null
  private follow: ReturnType<typeof setTimeout> | null = null
  private ext: ReturnType<typeof setTimeout> | null = null
  private poll: ReturnType<typeof setInterval> | null = null
  private last = ''
  private cycle = 0
  private lastSearch = ''
  private refreshed = 0
  private failed = new Map<string, string>()
  private revStack: { root: string; rev: string }[] = []
  private dims = { w: 1200, h: 800, cw: 8 }
  private dead = false
  /** 项目目录还不是仓库(`root` 是那个目录)。 */
  private none = false
  /** 上次是按 q 走的。 */
  private left = false

  constructor(private readonly deps: Deps) {}

  // ── 订阅 ────────────────────────────────────────────────────────────────────

  subscribe = (f: () => void): (() => void) => { this.subs.add(f); return () => this.subs.delete(f) }
  emit(): void { this.version++; for (const f of this.subs) f() }
  say(s: string): void { this.deps.message(s) }
  get pane(): Pane { return this.panes[this.sel] }
  get buf(): Buf { return this.pane.buf }
  get menu(): MenuState | null { return this.menus.at(-1) ?? null }
  get busy(): boolean { return !!this.block }
  measure(w: number, h: number, cw: number): void { this.dims = { w, h, cw } }
  /** 量到 0 是这一层正在收起(元素先离开页面,ResizeObserver 后撤):照它算,光标那一行会被顶到最上面,再打开就不是原来那一屏了。 */
  sized(p: Pane, h: number): void { if (h && p.h !== h) { p.h = h; this.reveal(p); this.emit() } }
  dispose(): void {
    this.dead = true
    for (const t of [this.timer, this.follow, this.ext]) if (t) clearTimeout(t)
    if (this.poll) clearInterval(this.poll)
    this.subs.clear()
  }
  /** 这一层收起来了。buffer 都留着(emacs 的 bury),在跑的 git 接着跑;问到一半的话和菜单不留。 */
  detach(): void {
    for (const t of [this.follow, this.ext]) if (t) clearTimeout(t)
    const q = this.question
    this.question = null
    q?.done(null)
    if (this.search) this.searchAbort()
    this.menus = []
    this.seq = ''
    this.arg = null
    this.describing = false
  }

  // ── 起步 ────────────────────────────────────────────────────────────────────

  /** 打开 status;`first` 是打开之后接着要做的那条命令。 */
  async start(first?: string | null): Promise<void> {
    const w = await this.deps.ask({ k: 'where' })
    if (this.dead) return
    this.none = !w || !!w.none
    if (!w || w.none) {
      this.root = w?.root ?? ''
      this.bufs = []
      this.sel = 0
      const b = this.make('text', this.root, { mode: 'repos' }, 'magit')
      this.fill(b, textSection('Not inside a Git repository.\n\nType I to create one here, or C to clone one.'))
      this.panes = [{ id: ++this.ids, buf: b, stack: [], h: 400 }]
      this.emit()
      return
    }
    const kept = this.root === w.root ? this.bufs.find((b) => b.req.mode === 'status' && b.root === w.root) : undefined
    this.root = w.root
    this.prefix = w.prefix
    if (kept) {
      // 按 q 走的,回来看状态页;点到外面走的,原来几个窗口还在原处。
      if (this.left || !this.panes.every((p) => this.bufs.includes(p.buf))) { this.panes = [{ id: ++this.ids, buf: kept, stack: [], h: 400 }]; this.sel = 0 }
      this.left = false
      this.emit()
      await Promise.all([...new Set(this.panes.map((p) => p.buf.root))].map((r) => this.refresh(r)))
      if (first) this.invoke(first, null)
      return
    }
    this.left = false
    this.sel = 0
    const b = this.make('magit', w.root, this.statusReq())
    this.panes = [{ id: ++this.ids, buf: b, stack: [], h: 400 }]
    this.emit()
    await this.load(b)
    // 上次关掉面板时还在等人写字的那条 git,接着写。
    for (const e of await this.deps.ask({ k: 'edits' })) {
      const job = this.job()
      void this.edit(e, job).then((text) => this.pump(w.root, { k: 'edit', id: e.id, text }, job)).then((r) => { if (!r.ok) this.gitError(w.root, r) }).finally(() => this.refresh(w.root))
    }
    if (first) this.invoke(first, null)
  }
  private statusReq(): BufferReq {
    const args = this.saved('status-diff'), logArgs = this.saved('status-log')
    return { mode: 'status', ...(args ? { args } : {}), ...(logArgs ? { logArgs } : {}) }
  }
  private at(root: string): string | undefined { return root === this.root || !root ? undefined : root }

  // ── buffer ──────────────────────────────────────────────────────────────────

  private make(kind: Buf['kind'], root: string, req: BufferReq, title?: string): Buf {
    const sec: Section = { t: kind, h: [] }, hidden = new Map<string, boolean>()
    const b: Buf = {
      n: ++this.ids, kind, root, req, title: title ?? titleOf(req, root), header: '', sec: null, hidden, view: new View(sec, hidden), p: { row: 0, col: 0 }, goal: null,
      mark: null, active: false, top: 0, margin: { ...marginFor(req.mode), ...(kind === 'magit' ? this.deps.load<object>(`margin:${req.mode}`) ?? {} : {}) }, locked: false, stale: false,
      back: [], fwd: [], refine: 'none', style: 0, marks: new Set(), gen: 0, error: null, pick: null, edit: null, todo: null, pair: null
    }
    this.bufs.push(b)
    return b
  }

  /** 主进程给的那棵树,加上这边自己要多画的几样。 */
  private dress(b: Buf): Section {
    const sec = b.sec!
    let list = sec.b
    if (b.req.mode === 'blame' && b.style) list = list?.map((c) => (isSection(c) && c.t === 'chunk' ? { ...c, h: [] } : c))
    const err = b.req.mode === 'status' ? this.failed.get(b.root) : undefined
    if (err) list = [{ t: 'error', h: [['GitError! ', 'error'], [err, 'font-lock-warning-face']] }, { s: [] }, ...(list ?? [])]
    if (HISTORY.has(b.req.mode) && !b.locked && (b.back.length || b.fwd.length)) {
      list = [...(list ?? []), { t: 'button', h: [...(b.back.length ? [['[back]', 'magit-button'] as [string, string]] : []), ...(b.back.length && b.fwd.length ? [' '] : []), ...(b.fwd.length ? [['[forward]', 'magit-button'] as [string, string]] : [])] }]
    }
    return list === sec.b ? sec : { ...sec, b: list }
  }
  private fill(b: Buf, sec: Section, focus?: string): void {
    const old = b.sec ? b.view : null
    b.sec = sec
    b.view = new View(this.dress(b), b.hidden)
    b.p = old ? View.successor(old, b.p, b.view) : { row: 0, col: 0 }
    if (!old && b.req.mode === 'status') {
      const s = kids(b.view.root).filter((k) => k.t !== 'error')[1]
      if (s) b.p = { row: Math.max(0, b.view.start(s)), col: 0 }
    }
    if (focus !== undefined) this.focus(b, focus)
    if (b.active && b.mark && b.mark.row >= b.view.rows.length) b.active = false
    this.clip(b)
  }
  private rebuild(b: Buf): void { if (b.sec) this.fill(b, b.sec) }
  private focus(b: Buf, v: string): void {
    if (b.req.mode === 'blob' || b.req.mode === 'blame') {
      const n = Number(v)
      if (n > 0) b.p = { row: b.req.mode === 'blob' ? n - 1 : Math.max(0, b.view.rows.findIndex((r) => r.k === 'raw' && (r.s.bl?.at ?? 1) + r.i >= n)), col: 0 }
      return
    }
    for (const s of walk(b.view.root)) if (s.t === 'commit' && s.v && (s.v.startsWith(v) || v.startsWith(s.v)) && b.view.start(s) >= 0) { b.p = { row: b.view.start(s), col: 0 }; return }
  }
  private clip(b: Buf): void {
    const row = Math.max(0, Math.min(b.p.row, b.view.rows.length - 1))
    b.p = { row, col: Math.min(b.p.col, b.view.rows[row]?.text.length ?? 0) }
  }

  private async load(b: Buf, focus?: string): Promise<boolean> {
    if (b.kind !== 'magit') return true
    const gen = ++b.gen
    const r = await this.deps.ask({ k: 'buffer', req: b.req }, this.at(b.root))
    if (gen !== b.gen || this.dead) return true
    b.stale = false
    if (!r.ok || !r.section) {
      b.error = r.error ?? 'Failed'
      this.say(b.error)
      this.emit()
      return false
    }
    b.error = null
    b.header = r.header ?? ''
    b.title = titleOf(b.req, b.root)
    this.fill(b, r.section, focus)
    await this.expandLazy(b)
    if (b.margin.stat) void this.loadStats(b)
    for (const p of this.panes) if (p.buf === b) this.reveal(p)
    this.emit()
    return true
  }
  /** 展开着却还没取正文的(refs 里的分支),补取。 */
  private async expandLazy(b: Buf): Promise<void> {
    const want = [...walk(b.view.root)].filter((s) => s.lazy && !s.b && !b.view.isHidden(s))
    if (!want.length) return
    await Promise.all(want.map(async (s) => {
      s.b = b.req.mode === 'refs' ? await this.deps.ask({ k: 'cherries', focus: b.req.revs?.[0] ?? 'HEAD', ref: s.v ?? '' }, this.at(b.root)) : []
    }))
    if (b.sec) { const p = b.p; this.rebuild(b); b.p = p; this.clip(b) }
  }

  /** 看得见的同仓库 buffer 全部重读,看不见的记一笔。 */
  async refresh(root: string): Promise<void> {
    if (this.dead) return
    this.refreshed = Date.now()
    const seen = new Set(this.panes.map((p) => p.buf))
    for (const b of this.bufs) if (b.root === root && !seen.has(b)) b.stale = true
    await Promise.all([...seen].filter((b) => b.kind === 'magit' && b.root === root && !b.pick).map((b) => this.load(b)))
    this.failed.delete(root)
  }
  /** 外面有人动了文件 / .git。 */
  external(): void {
    if (this.ext) clearTimeout(this.ext)
    this.ext = setTimeout(() => {
      if (this.block || Date.now() - this.refreshed < 400) return
      for (const r of new Set(this.panes.map((p) => p.buf.root))) void this.refresh(r)
    }, 300)
  }

  // ── 窗口 ────────────────────────────────────────────────────────────────────

  private conf(): Conf { return { panes: this.panes.map((p) => ({ ...p, stack: [...p.stack] })), sel: this.sel, split: this.split } }
  private restore(c: Conf, gone: Buf): void {
    this.panes = c.panes.map((p) => ({ ...p, stack: p.stack.filter((b) => b !== gone) }))
    this.sel = Math.min(c.sel, this.panes.length - 1)
    this.split = c.split
    for (const p of this.panes) if (p.buf.stale) void this.load(p.buf)
  }
  private sensible(): Conf['split'] {
    const { w, h, cw } = this.dims
    return h / ROW < 80 && w / cw >= 160 ? 'right' : 'below'
  }
  /** magit-display-buffer-traditional。 */
  private display(b: Buf, o: { same?: boolean; noselect?: boolean } = {}): void {
    const shown = this.panes.findIndex((p) => p.buf === b)
    let i = shown
    if (i < 0 && o.same) i = this.sel
    if (i < 0 && this.panes.length > 1) i = this.sel ? 0 : 1
    if (i < 0) {
      this.split = this.sensible()
      this.panes = [...this.panes, { id: ++this.ids, buf: b, stack: [], h: this.split === 'below' ? Math.floor(this.pane.h / 2) : this.pane.h }]
      i = this.panes.length - 1
    } else if (this.panes[i].buf !== b) {
      const p = this.panes[i]
      p.stack = [...p.stack.filter((x) => x !== b), p.buf]
      p.buf = b
    }
    if (!o.noselect) this.sel = i
    for (const p of this.panes) this.reveal(p)
    this.emit()
  }
  private leave(): void { this.left = true; this.deps.quit() }
  /** 收起当前这一屏:回到这个窗口上一次显示的;没有就关掉窗口;最后一个就是退出。 */
  private bury(kill = false): void {
    const p = this.pane, b = p.buf
    if (b.pick) { const d = b.pick.done; b.pick = null; d(null) }
    if (kill || b.kind === 'text' || b.kind === 'compare') this.bufs = this.bufs.filter((x) => x !== b)
    const prev = p.stack.pop()
    if (prev) { p.buf = prev; if (prev.stale) void this.load(prev) }
    else if (this.panes.length > 1) { this.panes = this.panes.filter((x) => x !== p); this.sel = 0 }
    else { this.leave(); return }
    this.emit()
  }

  private find(req: BufferReq, root: string): Buf | undefined {
    const own = this.bufs.filter((b) => b.kind === 'magit' && b.root === root && b.req.mode === req.mode)
    if (req.mode === 'blob' || req.mode === 'blame') return own.find((b) => titleOf(b.req, root) === titleOf(req, root))
    return own.find((b) => b.locked && sameReq(b.req, req)) ?? own.find((b) => !b.locked)
  }
  private async openReq(req: BufferReq, root: string, o: { focus?: string; same?: boolean; noselect?: boolean; past?: boolean } = {}): Promise<Buf | null> {
    const from = this.buf
    let b = this.find(req, root)
    const fresh = !b
    if (!b) b = this.make('magit', root, req.mode === 'status' ? { ...this.statusReq(), ...req } : req)
    else if (req.mode !== 'status' && !sameReq(b.req, req)) {
      if (HISTORY.has(req.mode) && !o.past) { b.back = [...b.back, { req: b.req, p: b.p }].slice(-30); b.fwd = [] }
      b.req = req
      b.sec = null
      b.top = 0
    }
    if (!(await this.load(b, o.focus))) {
      if (fresh) { this.bufs = this.bufs.filter((x) => x !== b); return null }
      const was = b.back.pop()
      if (was) { b.req = was.req; await this.load(b) }
      return null
    }
    const inside = from.kind === 'magit' && isMagitMode(from.req.mode)
    const other = ['process', 'revision', 'diff', 'stash', 'status'].includes(req.mode)
    this.display(b, { same: o.same ?? (['blob', 'blame'].includes(req.mode) || (inside && !other) || from.kind === 'text'), ...(o.noselect ? { noselect: true } : {}) })
    return b
  }

  // ── 画面上的位置 ────────────────────────────────────────────────────────────

  private reveal(p: Pane = this.pane): void {
    const b = p.buf, y = b.p.row * ROW, h = Math.max(ROW, Math.floor(p.h / ROW) * ROW)
    if (y < b.top) b.top = y
    else if (y + ROW > b.top + h) b.top = y + ROW - h
    b.top = Math.max(0, Math.min(b.top, Math.max(0, b.view.rows.length * ROW - ROW)))
  }
  private move(p: Point, keepGoal = false): void {
    const b = this.buf
    const was = b.view.at(b.p.row)
    b.p = p
    if (!keepGoal) b.goal = null
    this.clip(b)
    this.reveal()
    // blame 只画细线时,提交信息改在回显行里说。
    const now = b.view.at(b.p.row)
    if (b.style === 2 && now !== was && now.t === 'chunk') { const c = kids(b.sec!).find((s) => s.bl?.at === now.bl?.at); if (c) this.say(headText(c).trim()) }
    this.emit()
  }
  /** 段与段之间的走动:落到标题上;一块 hunk 放不下就从它的标题开始显示。 */
  private goto(row: number): void {
    this.move({ row, col: 0 })
    const b = this.buf, s = b.view.at(row), end = b.view.end(s)
    if (s.t === 'hunk' && end >= 0 && (end + 1) * ROW > b.top + this.pane.h) { b.top = b.view.start(s) * ROW; this.emit() }
    this.moved()
  }
  /** 光标停在提交上时,旁边开着的那一屏跟着换。 */
  private moved(): void {
    if (this.follow) clearTimeout(this.follow)
    const b = this.buf, s = b.view.at(b.p.row)
    if (b.kind !== 'magit' || !FOLLOW.has(b.req.mode) || !s.v || (s.t !== 'commit' && s.t !== 'stash')) return
    const mode = s.t === 'stash' ? 'stash' : 'revision'
    const to = this.panes.find((p) => p.buf !== b && p.buf.req.mode === mode && p.buf.kind === 'magit' && !p.buf.locked && p.buf.root === b.root)?.buf
    if (!to || to.req.revs?.[0] === s.v) return
    this.follow = setTimeout(() => { if (this.buf === b && b.view.at(b.p.row) === s) void this.openReq({ ...to.req, revs: [s.v!] }, b.root, { noselect: true }) }, 200)
  }
  select(i: number): void { if (i !== this.sel && this.panes[i]) { this.sel = i; this.emit() } }

  // 鼠标
  click(i: number, row: number, col: number, shift = false): void {
    this.select(i)
    const b = this.buf
    if (shift) { b.mark ??= b.p; b.active = true } else { b.active = false; b.mark = null }
    b.goal = null
    b.p = { row, col }
    this.clip(b)
    const s = b.view.at(b.p.row)
    if (s.t === 'button' && !shift) this.button(col)
    this.emit()
  }
  drag(row: number, col: number): void {
    const b = this.buf
    if (row === b.p.row && col === b.p.col) return
    b.mark ??= b.p
    b.active = true
    b.p = { row, col }
    this.clip(b)
    this.emit()
  }
  scrolled(i: number, top: number): void {
    const p = this.panes[i]
    if (!p || Math.abs(p.buf.top - top) < 1) return
    const b = p.buf
    b.top = top
    // emacs 的 point 不会离开画面。
    const lo = Math.ceil(top / ROW), hi = Math.floor((top + p.h) / ROW) - 1
    const row = Math.min(Math.max(b.p.row, lo), Math.max(lo, hi))
    if (row !== b.p.row && b.kind !== 'edit') { b.p = { row, col: Math.min(b.p.col, b.view.rows[row]?.text.length ?? 0) }; this.clip(b) }
    this.emit()
  }
  fold(i: number, row: number): void {
    this.select(i)
    this.buf.active = false
    this.move({ row, col: 0 })
    this.attempt(() => this.ui('magit-section-toggle', null))
  }
  private button(col: number): void {
    const s = spanAt(this.buf.view.rows[this.buf.p.row], col)
    if (s) this.attempt(() => this.ui(spanText(s) === '[back]' ? 'magit-go-backward' : 'magit-go-forward', null))
  }

  // ── 按键 ────────────────────────────────────────────────────────────────────

  /** 一记按键(emacs 键名)。返回收没收下。 */
  key(k: string): boolean {
    if (!this.panes.length) return true
    if (k === 'C-g') {
      this.queue = []
      if (!this.cancel()) this.say('Quit')
      return true
    }
    if (this.question) { this.answer(k); return true }
    if (this.search) return this.searchKey(k)
    if (this.block) { this.queue.push(k); return true }
    if (this.menu) { this.menuKey(k); return true }
    return this.plain(k)
  }

  /** C-g / Esc:一次退一层。没什么可退给 false。 */
  cancel(): boolean {
    const m = this.menu, b = this.panes.length ? this.buf : null
    if (this.question) { const q = this.question; this.question = null; q.done(null) }
    else if (this.search) this.searchAbort()
    else if (this.block) { this.release(this.block); this.say(this.running.size ? 'Quit (git is still running)' : 'Quit') }
    else if (m) {
      if (m.seq || m.help || m.leveling) { m.seq = ''; m.help = m.leveling = false } else this.menus = this.menus.slice(0, -1)
    } else if (this.seq || this.arg || this.describing) { this.seq = ''; this.arg = null; this.describing = false }
    else if (b?.active) { b.active = false }
    else return false
    this.emit()
    return true
  }

  private maps(): Keymap[] {
    const b = this.buf, own = (n: string): Keymap[] => (KEYMAPS[n] ? [KEYMAPS[n]] : [])
    if (b.kind === 'todo') return [...own('git-rebase-mode-map'), EDITOR, GLOBAL]
    if (b.kind === 'edit') return [...own('git-commit-mode-map'), EDITOR, WINDOW]
    if (b.kind !== 'magit') return [...(this.none && b.root === this.root ? [{ I: 'magit-init', C: 'magit-clone' }] : []), PLAIN, GLOBAL]
    const rev = b.req.revs?.[0]
    return mapsFor(b.req.mode, b.view.at(b.p.row).t, !!rev && rev !== '{worktree}')
  }
  private look(seq: string): Hit {
    const m = this.maps()
    const hit = lookup(m, seq)
    if (hit && !('cmd' in hit && hit.cmd === 'undefined')) return hit
    // 表里序列中的 Meta 写成 `ESC x`;反过来,单按一次 ESC 再按 x 就是 M-x。
    for (const s of [esc(seq), seq.replace(/^ESC (?=\S+$)/, 'M-')]) if (s !== seq) { const h = lookup(m, s); if (h) return h }
    return hit
  }

  private plain(k: string): boolean {
    const a = this.arg
    if (a && !this.seq && !this.describing) {
      if (/^\d$/.test(k)) { this.arg = prefixStep(a, 'digit-argument', +k); this.emit(); return true }
      if (k === '-' && a.us && a.n === null) { this.arg = prefixStep(null, 'negative-argument'); this.emit(); return true }
    }
    const seq = this.seq ? `${this.seq} ${k}` : k
    const hit = this.look(seq)
    if (hit && 'prefix' in hit) { this.seq = seq; this.emit(); return true }
    const inside = !!this.seq
    this.seq = ''
    // C-x 在这一层归 magit(shared/leader.ts 的 yieldTo),它没有的那几串(C-x C-f …)交回 Selena,
    // 有没有这条命令、没有时说什么都由那边答。问「后面有什么」的 C-h 不交(C-x 4 C-h):那边只列得出
    // 自己那一半,而这儿的一半没进过它的表。
    const path = !hit && inside && !seq.endsWith(' C-h') ? keySigs(seq) : ''
    const theirs = !!path && isLeaderRootSig(path.split(' ')[0])
    if (this.describing) {
      this.describing = false
      if (theirs) this.deps.walk(path, true)
      else this.say(hit ? `${seq} runs the command ${hit.cmd}` : `${seq} is undefined`)
      this.emit()
      return true
    }
    if (!hit) {
      if (theirs) {
        this.arg = null
        this.deps.walk(path)
        this.emit()
        return true
      }
      // 编辑框里没绑的键是人在打字。
      if (this.buf.kind === 'edit' && !inside) return false
      this.arg = null
      if (inside || /^(C-|M-)*\S$/.test(k)) this.say(`${seq} is undefined`)
      this.emit()
      return inside || k.length < 6
    }
    if (hit.cmd === 'undefined') { this.arg = null; this.say(`${seq} is undefined`); this.emit(); return true }
    if (hit.cmd === 'universal-argument' || hit.cmd === 'negative-argument' || hit.cmd === 'digit-argument') {
      this.arg = prefixStep(a, hit.cmd, Number(/\d$/.exec(k)?.[0] ?? 0))
      this.emit()
      return true
    }
    const n = prefixValue(a)
    this.arg = null
    this.invoke(hit.cmd, n)
    return true
  }

  /** 跑一条命令。名字先认界面自己的,再认菜单,最后是命令层。 */
  invoke(cmd: string, arg: number | null, from: MenuState | null = null): void {
    if (cmd !== this.last) this.cycle = 0
    this.attempt(() => {
      const b = this.buf
      if (b.kind === 'todo' && this.todoCmd(cmd, arg)) return
      if ((b.edit || b.todo) && this.editCmd(cmd, arg)) return
      if (b.view.at(b.p.row).t === 'button' && cmd === 'magit-visit-thing') { this.button(b.p.col); return }
      if (UI.has(cmd)) { this.ui(cmd, arg); return }
      if (this.global(cmd, arg)) return
      if (opensMenu(cmd, from?.name ?? null, arg)) { void this.openMenu(cmd, arg, from, false); return }
      if (COMMANDS[cmd]) { void this.exec(cmd, arg, from); return }
      this.say(`${cmd} is not available in Selena`)
    })
    this.last = cmd
    this.emit()
  }
  private attempt(f: () => void | Promise<unknown>): void {
    try { void Promise.resolve(f()).catch((e) => this.report(e)) } catch (e) { this.report(e) }
  }
  private report(e: unknown): void {
    if (e instanceof Quit) this.say('Quit')
    else if (e instanceof GitFailed) { /* 失败那句在 git() 里已经说过 */ }
    else {
      if (!(e instanceof UserError) && !(e instanceof Error && /^(No |Cannot )/.test(e.message))) console.error('[magit]', e)
      this.say(e instanceof Error ? e.message : String(e))
    }
    this.emit()
  }

  // ── 跑命令:期间的按键先排着 ───────────────────────────────────────────────

  private job(): Job { return { root: this.buf.root, buf: this.buf, dirty: false, opening: null, after: [], cc: '#' } }
  private hold(j: Job): void {
    this.block = j
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => this.release(j), 1000)
  }
  private release(j: Job): void {
    if (this.block !== j) return
    this.block = null
    if (this.timer) clearTimeout(this.timer)
    this.drain()
  }
  private drain(): void { while (this.queue.length && !this.block && !this.dead) this.key(this.queue.shift()!) }
  /** 提前敲进来的字,交给刚打开的提问。 */
  private typed(): string {
    let s = ''
    for (const k of this.queue) { if (k === 'SPC') s += ' '; else if ([...k].length === 1) s += k; else break }
    this.queue = []
    return s
  }

  private async exec(cmd: string, arg: number | null, from: MenuState | null): Promise<void> {
    const j = this.job()
    this.hold(j)
    try {
      const io = this.io(j.root), c = await loadCtx(io)
      j.cc = c.cfg('core.commentChar')?.replace('auto', '#') ?? '#'
      await COMMANDS[cmd](this.cx(cmd, arg, from, c, io, j))
    } catch (e) { this.report(e) }
    await this.settle(j)
  }
  private async settle(j: Job): Promise<void> {
    try {
      await j.opening
      for (const f of j.after) f()
      if (j.dirty) await this.refresh(j.root)
    } catch (e) { this.report(e) }
    this.release(j)
  }

  private io(root: string): GitIo {
    const at = this.at(root), { ask } = this.deps
    return {
      root,
      read: (argv, o) => ask({ k: 'read', argv, ...(o?.stdin === undefined ? {} : { stdin: o.stdin }), ...(o?.okCodes ? { okCodes: o.okCodes } : {}) }, at),
      file: (path) => ask({ k: 'file', path: this.abs(root, path) }, at),
      list: (path) => ask({ k: 'list', path: this.abs(root, path) }, at)
    }
  }
  private abs(root: string, p: string): string { return p.startsWith('/') ? p : `${root}/${p}` }

  private gitError(root: string, r: GitOut): void {
    const all = `${r.err}\n${r.out}`
    if (/^Canceled by user$/m.test(all)) { this.say('Canceled by user'); return }
    const why = (/^\*\*\* (.*)$/m.exec(all) ?? /^(?:error|fatal|git): (.*)$/m.exec(all))?.[1] ?? all.trim().split('\n').at(-1) ?? ''
    this.failed.set(root, why || `git exited abnormally with code ${r.code}`)
    this.say(`Git error: ${this.failed.get(root)} [Type $ to see magit-process: ${base(root)} for details]`)
  }
  /** 跑一条 git;它停下来要人写字就开编辑框,写完接着等。 */
  private async pump(root: string, first: { k: 'run'; argv: string[]; o: RunOpts } | { k: 'edit'; id: string; text: string | null }, j: Job): Promise<GitOut> {
    let r: RunRes = first.k === 'run' ? await this.deps.ask(first, this.at(root)) : await this.deps.ask(first, this.at(root))
    while ('edit' in r) {
      const e: EditAsk = r.edit
      r = await this.deps.ask({ k: 'edit', id: e.id, text: await this.edit(e, j) }, this.at(root))
    }
    return r.done
  }
  private async git(argv: string[], o: RunOpts, j: Job): Promise<GitOut> {
    j.dirty = true
    if (NET.has(argv[0])) this.release(j)
    const id = ++this.ids
    this.running.set(id, argv[0])
    this.watch()
    this.emit()
    try {
      const r = await this.pump(j.root, { k: 'run', argv, o }, j)
      if (!r.ok && !o.quiet) this.gitError(j.root, r)
      return r
    } finally {
      this.running.delete(id)
      this.emit()
    }
  }
  /** 进程屏开着时,跟着正在跑的那条往下刷。 */
  private watch(): void {
    if (this.poll) return
    this.poll = setInterval(() => {
      const p = this.panes.find((x) => x.buf.kind === 'magit' && x.buf.req.mode === 'process')
      if (p) void this.load(p.buf)
      if (!this.running.size && this.poll) { clearInterval(this.poll); this.poll = null }
    }, 700)
  }

  // ── 提问 ────────────────────────────────────────────────────────────────────

  private ask1(kind: Question['kind'], prompt: string, keys: string): Promise<string> {
    return new Promise((ok, no) => {
      this.question = { kind, prompt, keys, done: (v) => { this.question = null; this.emit(); if (v === null) no(new Quit()); else ok(v) } }
      this.emit()
      // 提前敲的键就是答案。
      while (this.question && this.queue.length) this.answer(this.queue.shift()!)
    })
  }
  private answer(k: string): void {
    const q = this.question!
    if (q.kind === 'yn') {
      const v = /^(y|Y|SPC)$/.test(k) ? 'y' : /^(n|N|DEL)$/.test(k) ? 'n' : null
      if (v) q.done(v); else this.say('Please answer y or n.')
      return
    }
    if (q.keys.includes(k) && k.length === 1) q.done(k)
    else this.say(`Please type one of: ${[...q.keys].join(' ')}`)
  }
  private async line(j: Job, prompt: string, o: { def?: string | null; init?: string | null; must?: boolean; multi?: boolean; choices?: string[]; key: string }): Promise<string> {
    const p = prompt.replace(/:?\s*$/, ''), list = [...new Set(o.choices)]
    const typed = this.typed()
    const def = o.def || null
    const v = await this.deps.readString({
      prompt: def ? `${p} (default ${def})` : p, historyKey: o.key, allowEmpty: true, ...(def ? { def } : {}),
      ...(o.init ? { initial: o.init } : {}), ...(typed ? { typed } : {}),
      ...(o.choices ? { candidates: def && list.includes(def) ? [def, ...list.filter((c) => c !== def)] : list } : {}),
      ...(o.must ? { requireMatch: true, takeTop: true } : {}), ...(o.multi ? { multi: true } : {})
    })
    if (v === null) throw new Quit()
    const got = v === '' && def ? def : v
    if (!got && o.must) die('Nothing selected')
    if (this.block !== j) this.hold(j)
    return got
  }

  // ── 命令看到的世界 ───────────────────────────────────────────────────────────

  private cx(cmd: string, arg: number | null, from: MenuState | null, ctx: Ctx, io: GitIo, j: Job): Cx {
    const b = j.buf, v = b.view, row = v.rows[b.p.row], magit = b.kind === 'magit'
    const level = this.level
    const own = (menu: string): MenuValue => {
      const m = from?.name === menu ? from : null
      return m ? m.v : initial(menu, magit ? b.req : { mode: 'blob' }, this.savedFor(menu, b))
    }
    const region = b.active && b.mark ? v.region(b.mark.row, b.p.row) : null
    const x: Cx = {
      cmd, arg, menu: from?.name ?? null, buf: magit ? b.req : { mode: 'blob' }, at: v.path(v.at(b.p.row)), span: spanAt(row, b.p.col), raw: row?.k === 'raw' ? row.i : null, col: b.p.col,
      region, lines: b.active && b.mark && !region ? v.hunkLines(b.mark.row, b.p.row) : null, c: ctx, io,
      fresh: async () => (x.c = await loadCtx(io)),
      args: (menu) => argsOf(menu, own(menu), from?.name === menu ? from.f : null, level),
      files: (menu) => own(menu).files,
      read: (prompt, choices, o = {}) => this.line(j, prompt, { ...o, choices, key: 'magit-revision' }),
      text: (prompt, o = {}) => this.line(j, prompt, { ...o, key: 'magit' }),
      num: async (prompt, def) => {
        const t = (await this.line(j, prompt, { def: def === undefined ? null : String(def), key: 'magit' })).trim()
        if (!/^-?\d+$/.test(t)) die('Please enter a number')
        return Number(t)
      },
      path: (prompt, o = {}) => this.path(j, prompt, o),
      yn: async (prompt) => (await this.ask1('yn', prompt.replace(/\s*$/, ' '), 'yn')) === 'y',
      char: (prompt, keys) => this.ask1('char', prompt, keys),
      git: (argv, o = {}) => this.git(argv, o, j),
      fs: (op) => { j.dirty = true; return this.deps.ask({ k: 'fs', op }, this.at(j.root)) },
      open: (req, focus) => { j.opening = this.openReq(req, j.root, focus === undefined ? {} : { focus }) },
      set: (patch) => { b.req = { ...b.req, ...patch }; j.opening = this.load(b) },
      visit: (file, rev, line) => { j.opening = this.visit(j.root, file, rev, line) },
      compare: (p, q) => { j.opening = this.compare(j.root, p, q) },
      show: (title, text) => {
        const t = this.make('text', j.root, { mode: 'repos' }, title)
        this.fill(t, textSection(text))
        this.display(t)
      },
      status: (dir) => { j.opening = this.status(this.abs(j.root, dir)) },
      msg: (s) => this.say(s),
      copy: (s) => {
        if (/^[0-9a-f]{7,64}$/.test(s)) this.revStack.push({ root: j.root, rev: s })
        this.deps.copy(s)
      },
      browse: (url) => this.deps.browse(url),
      pick: (msg, init) => this.pick(j, msg, init ?? x.at.at(-1)?.v ?? null),
      jump: (type, val, expand) => {
        if (j.opening) { j.after.push(() => { this.jump(type, val, expand) }); return true }
        return this.jump(type, val, expand)
      },
      call: async (name) => {
        if (opensMenu(name, null, null)) { this.release(j); await this.openMenu(name, null, null, false); return }
        x.cmd = name
        const f = COMMANDS[name] ?? die(`${name} is not available in Selena`)
        await f(x)
      },
      ui: (name, val) => { const n = val === undefined ? null : /^-?\d+$/.test(val) ? Number(val) : null; j.opening = Promise.resolve(this.ui(name, n, val)) },
      other: (mode) => this.panes.find((p) => p.buf !== b && p.buf.kind === 'magit' && p.buf.root === j.root && p.buf.req.mode === mode)?.buf.req ?? null
    }
    return x
  }

  private async path(j: Job, prompt: string, o: { dir?: boolean; def?: string; base?: string; must?: boolean }): Promise<string> {
    let v = (await this.line(j, prompt, { init: o.def ?? `${o.base ?? j.root}/`, key: 'magit' })).trim()
    if (v === '~' || v.startsWith('~/')) {
      const home = await this.deps.home()
      if (!home || !j.root.startsWith(home.replace(/\/$/, '') + '/')) die('Cannot expand ~ here; use an absolute path')
      v = home.replace(/\/$/, '') + v.slice(1)
    }
    if (v.length > 1) v = v.replace(/\/+$/, '')
    if (!v) die('Need non-empty input')
    if (o.must && !(await this.deps.ask({ k: 'fs', op: { op: 'exists', path: v } }, this.at(j.root))).ok) die(`${v} does not exist`)
    return v
  }

  private jump(type: string, val?: string, expand = false): boolean {
    const b = this.buf, want = type.split('/')
    const hit = [...walk(b.view.root)].find((s) => {
      if (s.t !== want.at(-1) || (val !== undefined && s.v !== val)) return false
      return want.length === 1 || b.view.up.get(s)?.t === want[0]
    })
    if (!hit) return false
    for (const s of b.view.path(hit).slice(0, -1)) b.view.set(s, false)
    if (expand) b.view.set(hit, false)
    b.view.layout()
    this.goto(Math.max(0, b.view.start(hit)))
    if (expand) void this.expandLazy(b).then(() => this.emit())
    return true
  }

  private async status(dir: string): Promise<void> {
    const w = await this.deps.ask({ k: 'where' }, dir)
    if (!w || w.none) die(`${dir} is not a Git repository`)
    // 项目目录本身刚变成仓库:从头开。
    if (this.none && (dir === this.root || w.root === this.root)) { this.bufs = []; return this.start() }
    await this.openReq({ mode: 'status' }, w.root)
  }

  private async visit(root: string, file: string, rev: string, line?: number): Promise<void> {
    if (rev === '{worktree}' && root === this.root && file.startsWith(this.prefix)) { this.deps.openFile(file.slice(this.prefix.length), line); return }
    await this.openReq({ mode: 'blob', revs: [rev], files: [file] }, root, { same: true, ...(line ? { focus: String(line) } : {}) })
  }
  private async compare(root: string, p: { file: string; rev: string }, q: { file: string; rev: string }): Promise<void> {
    const io = this.io(root)
    const get = async (s: typeof p): Promise<string> =>
      (s.rev === '{worktree}' ? await io.file(s.file) : await io.read(['show', s.rev === '{index}' ? `:${s.file}` : /^:\d:?$/.test(s.rev) ? `:${s.rev[1]}:${s.file}` : `${s.rev}:${s.file}`])) ?? ''
    const [before, after] = await Promise.all([get(p), get(q)])
    const name = (s: typeof p): string => (s.rev === '{worktree}' ? s.file : `${s.file}.~${s.rev}~`)
    const b = this.make('compare', root, { mode: 'repos' }, `*ediff: ${name(p)} | ${name(q)}*`)
    b.pair = { before, after, path: q.file, a: name(p), b: name(q) }
    this.display(b, { same: true })
  }

  private async pick(j: Job, msg: string, init: string | null): Promise<string> {
    const args = this.saved('magit-log-select') ?? ['-n256', '--decorate']
    const hint = `${msg}${/,\s*$/.test(msg) ? ' or %q to abort' : ''}`.replace(/%p/g, 'C-c C-c').replace(/%q/g, 'C-c C-k')
    const b = await this.openReq({ mode: 'log-select', revs: [(await this.io(j.root).read(['symbolic-ref', '--short', '-q', 'HEAD']))?.trim() || 'HEAD'], args }, j.root, { same: true, ...(init ? { focus: init } : {}) })
    if (!b) throw new Quit()
    this.say(hint)
    return new Promise((ok, no) => {
      b.pick = { hint, done: (v) => (v === null ? no(new Quit()) : ok(v)) }
      this.emit()
      this.release(j)
    })
  }

  // ── 菜单 ────────────────────────────────────────────────────────────────────

  private saved(key: string): string[] | null { return this.sets.get(key) ?? this.deps.load<string[]>(`args:${key}`) }
  /** 本次会话里设的默认(`C-x s`),还没存。 */
  private sets = new Map<string, string[]>()
  private slot(menu: string, b: Buf): string {
    const log = menu.startsWith('magit-log'), refresh = menu === 'magit-log-refresh' || menu === 'magit-diff-refresh'
    if (refresh && b.req.mode === 'status') return log ? 'status-log' : 'status-diff'
    if (refresh && b.req.mode === 'log-select') return 'magit-log-select'
    return menu.replace(/-refresh$/, '')
  }
  private savedFor(menu: string, b: Buf): string[] | null { return this.saved(this.slot(menu, b)) }

  private async openMenu(name: string, arg: number | null, up: MenuState | null, stay: boolean): Promise<void> {
    const j = this.job()
    this.hold(j)
    try {
      const io = this.io(j.root), c = await loadCtx(io), b = j.buf
      const x = this.cx(name, arg, up, c, io, j)
      const scope = up || arg !== null ? await readScope(x, name) : null
      const f = await loadFacts(c, x.buf, b.view.root, scope)
      const v = initial(name, x.buf, this.savedFor(name, b))
      this.menus = [...(up ? this.menus : []), { name, ret: !!up && stay, buf: b, f, v, scope, arg, seq: '', help: false, leveling: false, past: 0, own: v }]
    } catch (e) { if (up && !stay) this.menus = []; this.report(e) }
    this.emit()
    this.release(j)
  }
  private async refacts(m: MenuState): Promise<void> {
    m.f = await loadFacts(await loadCtx(this.io(m.buf.root)), m.f.buf.mode === 'blob' && m.buf.kind !== 'magit' ? m.f.buf : m.buf.req, m.buf.view.root, m.scope)
    this.emit()
  }

  blocks(m: MenuState): ReturnType<typeof draw> { return draw(m.name, m.f, m.v, this.level) }
  private entries(m: MenuState): Entry[] { return this.blocks(m).flatMap((b) => b.cols.flatMap((c) => c.rows.flatMap((e) => e ?? []))) }

  private menuKey(k: string): void {
    const m = this.menu!, seq = m.seq ? `${m.seq} ${k}` : k
    const all = this.entries(m), key = norm(seq), alt = esc(key)
    const hit = all.find((e) => { const w = norm(e.it.k); return w === key || w === alt || esc(w) === alt })
    if (hit) {
      m.seq = ''
      if (m.help) { m.help = false; this.say(`${key}  ${hit.it.c}${hit.it.a ? `  (${hit.it.a})` : hit.it.d ? `  — ${hit.it.d}` : ''}`); this.emit(); return }
      if (m.leveling) { m.leveling = false; void this.setLevel(m, hit.it); return }
      if (hit.inapt) { this.say('That command is currently inapt'); this.emit(); return }
      this.press(m, hit.it)
      return
    }
    const more = (w: string): boolean => w.startsWith(`${key} `) || esc(w).startsWith(`${alt} `)
    if (all.some((e) => more(norm(e.it.k)))) { m.seq = seq; this.emit(); return }
    if (this.commonKey(m, key)) { m.seq = ''; this.emit(); return }
    if (key === 'C-x' || key === 'ESC' || key === 'ESC ESC') { m.seq = seq; this.emit(); return }
    m.seq = ''
    m.help = false
    this.say(`Unbound suffix: \`${key}' (Use \`C-g' to abort, \`?' for help)`)
    this.emit()
  }
  private commonKey(m: MenuState, k: string): boolean {
    const scroll = (by: number): boolean => { this.menuScroll = { n: this.menuScroll.n + 1, by }; return true }
    const slot = this.slot(m.name, m.buf)
    switch (k) {
      case 'C-q': case 'C-z': case 'ESC ESC ESC': this.menus = []; return true
      case '?': case 'C-h': m.help = !m.help; if (m.help) this.say('Describe which key? '); return true
      case 'C-x t': case 'C-t': this.common = !this.common; return true
      case 'C-x a': this.level = this.level === ALL_LEVELS ? DEFAULT_LEVEL : ALL_LEVELS; return true
      case 'C-x l': m.leveling = true; this.say('Set level for which suffix? '); return true
      case 'C-x s': this.sets.set(slot, this.valueArgs(m)); this.say('Set'); return true
      case 'C-x C-s': this.sets.set(slot, this.valueArgs(m)); this.deps.save(`args:${slot}`, this.valueArgs(m)); this.say('Saved'); return true
      case 'C-x C-k': this.sets.delete(slot); this.deps.save(`args:${slot}`, null); m.v = parseValue(m.name, MENUS[m.name].value ?? []); this.say('Reset'); return true
      case 'C-x p': case 'C-M-p': case 'C-x n': case 'C-M-n': {
        const list = this.deps.load<string[][]>(`past:${slot}`) ?? [], to = m.past + (k.endsWith('p') ? 1 : -1)
        if (to < 0 || to > list.length) { this.say(to < 0 ? 'End of history' : 'Beginning of history'); return true }
        if (m.past === 0) m.own = m.v
        m.past = to
        m.v = to ? parseValue(m.name, list[to - 1], m.v.files) : m.own
        return true
      }
      case 'C-v': case '<next>': case 'C-M-v': return scroll(1)
      case 'M-v': case '<prior>': return scroll(-1)
      case 'C-u': { const n = m.arg; m.arg = n === null ? 4 : n * 4; this.say(`C-u (${m.arg})`); return true }
      case 'C--': m.arg = -1; this.say('C--'); return true
    }
    const d = /^(?:M-|C-|ESC )(\d)$/.exec(k)
    if (d) { m.arg = Number(d[1]); return true }
    return false
  }
  private valueArgs(m: MenuState): string[] { return argsOf(m.name, m.v, null, ALL_LEVELS) }
  private async setLevel(m: MenuState, it: MenuItem): Promise<void> {
    try {
      const v = await this.line(this.job(), `Set level for \`${it.c}'`, { def: String(it.l ?? DEFAULT_LEVEL), key: 'magit' })
      if (!/^[0-7]$/.test(v)) die('Level must be between 0 and 7')
      LEVELS.set(`${m.name} ${it.c}`, Number(v))
      this.deps.save('levels', [...LEVELS])
    } catch (e) { this.report(e) }
    if (this.block) this.release(this.block)
    this.emit()
  }

  /** 点了 / 按了菜单里的一条。 */
  press(m: MenuState, it: MenuItem): void {
    const arg = m.arg
    m.arg = null
    if (it.t === 'switch') { m.v = setArg(m.name, m.v, it, m.v.on.has(it.a ?? '') ? null : ''); this.emit(); return }
    if (it.t === 'choice') { m.v = setArg(m.name, m.v, it, nextChoice(it, m.v.on.get(it.a ?? ''))); this.emit(); return }
    if (isInfix(it)) { void this.pressInfix(m, it, arg); return }
    if (opensMenu(it.c, m.name, arg)) { void this.openMenu(it.c, arg, m, !!it.stay); return }
    const list = this.valueArgs(m), slot = this.slot(m.name, m.buf)
    if (list.length) this.deps.save(`past:${slot}`, [list, ...(this.deps.load<string[][]>(`past:${slot}`) ?? []).filter((p) => !same(p, list))].slice(0, 10))
    if (it.c === 'transient-set-and-exit' || it.c === 'transient-save-and-exit') {
      this.sets.set(slot, list)
      if (it.c === 'transient-save-and-exit') this.deps.save(`args:${slot}`, list)
      this.menus = []
      void this.exec(m.name, null, m)
      return
    }
    if (it.stay) {
      if (UI.has(it.c)) { this.attempt(() => this.ui(it.c, arg)); void this.refacts(m) }
      else void this.exec(it.c, arg, m).then(() => this.refacts(m))
      return
    }
    this.menus = m.ret ? this.menus.slice(0, -1) : []
    if (it.c === 'imenu') { void this.imenu(); return }
    this.invoke(it.c, arg, m)
  }
  private async pressInfix(m: MenuState, it: MenuItem, arg: number | null): Promise<void> {
    const j = this.job()
    this.hold(j)
    try {
      const io = this.io(j.root)
      m.v = await press(this.cx(it.c, arg, m, await loadCtx(io), io, j), m.f, m.name, m.v, it)
      if (it.t === 'var') await this.refacts(m)
      if (j.dirty) void this.refresh(j.root)
    } catch (e) { this.report(e) }
    this.emit()
    this.release(j)
  }
  private async imenu(): Promise<void> {
    const b = this.buf, l = kids(b.view.root).filter((s) => s.h.length)
    const names = l.map((s) => headText(s).trim())
    try {
      const v = await this.line(this.job(), 'Index item', { choices: [...new Set(names)], must: true, key: 'magit' })
      const s = l[names.indexOf(v)]
      if (s) this.goto(Math.max(0, b.view.start(s)))
    } catch (e) { this.report(e) }
    if (this.block) this.release(this.block)
  }

  // ── 搜索 ────────────────────────────────────────────────────────────────────

  private finder(q: string): (t: string, from: number, dir: 1 | -1) => number {
    const low = q === q.toLowerCase()
    return (t, from, dir) => {
      if (from < 0) return -1
      const hay = low ? t.toLowerCase() : t
      return dir > 0 ? hay.indexOf(q, from) : hay.lastIndexOf(q, from)
    }
  }
  private seek(from: Point, wrap: boolean): void {
    const s = this.search!, b = this.buf
    if (!s.q) { s.hit = null; s.fail = false; this.move(s.from); return }
    const at = b.view.search(this.finder(s.q), from, s.dir, wrap)
    s.fail = !at
    if (at) {
      s.hit = { row: at.row, from: at.col, to: at.col + s.q.length }
      this.move({ row: at.row, col: s.dir > 0 ? s.hit.to : s.hit.from })
    }
    this.emit()
  }
  searchType(q: string): void {
    const s = this.search
    if (!s || s.q === q) return
    s.q = q
    s.wrap = false
    this.seek(s.from, false)
  }
  searchKey(k: string): boolean {
    const s = this.search!
    if (k === 'C-s' || k === 'C-r') {
      const dir = k === 'C-s' ? 1 : -1
      if (!s.q) { s.q = this.lastSearch; s.dir = dir; this.seek(s.from, false); return true }
      const turn = s.fail && s.dir === dir
      s.dir = dir
      if (turn) { s.wrap = true; this.seek(s.from, true) }
      else this.seek(s.hit ? { row: s.hit.row, col: dir > 0 ? s.hit.to : s.hit.from - 1 } : s.from, false)
      return true
    }
    if (k === 'RET' || k === 'ESC') { this.searchEnd(); return true }
    // 别的命令:结束搜索,停在这儿,再照常执行。
    if (/^(C-|M-)/.test(k) || /^<(up|down|next|prior)>$/.test(k)) {
      if (['C-a', 'C-e', 'C-f', 'C-b', 'C-d', 'C-h', 'C-k', 'C-w', 'C-y'].includes(k)) return false
      this.searchEnd()
      return this.key(k)
    }
    return false
  }
  searchEnd(): void {
    const s = this.search
    if (!s) return
    if (s.q) this.lastSearch = s.q
    this.search = null
    const b = this.buf
    if (!b.active && (s.from.row !== b.p.row || s.from.col !== b.p.col)) b.mark = s.from
    this.moved()
    this.emit()
  }
  private searchAbort(): void {
    const s = this.search!
    this.search = null
    this.buf.top = s.top
    this.move(s.from)
  }

  // ── emacs 通用命令 ──────────────────────────────────────────────────────────

  private page(p: Pane, dir: 1 | -1, n: number | null): boolean {
    const b = p.buf, vis = Math.floor(p.h / ROW), by = (n ?? Math.max(1, vis - 2)) * dir
    const top = Math.round(b.top / ROW), max = Math.max(0, b.view.rows.length - 1)
    // 和 emacs 一样:翻过去还剩得下一行就翻(最后一页下面留空),剩不下就原地报到底。
    if ((by > 0 && top + by > max) || (by < 0 && top <= 0)) return false
    const to = Math.max(0, top + by), row = Math.max(to, Math.min(b.p.row, to + vis - 1, max))
    b.top = to * ROW
    b.p = { row, col: row === b.p.row ? b.p.col : 0 }
    this.clip(b)
    this.emit()
    return true
  }
  private text(b: Buf): string {
    if (!b.mark) die('The mark is not set now, so there is no region')
    const [a, z] = b.mark.row < b.p.row || (b.mark.row === b.p.row && b.mark.col <= b.p.col) ? [b.mark, b.p] : [b.p, b.mark]
    return b.view.rows.slice(a.row, z.row + 1).map((r, i, l) => r.text.slice(i ? 0 : a.col, i === l.length - 1 ? z.col : undefined)).join('\n')
  }

  /** 认不得的名字给 false。 */
  private global(cmd: string, arg: number | null): boolean {
    const go = this.buf.pair && ({ 'next-line': 'next', 'previous-line': 'previous', 'scroll-up': 'down', 'scroll-down': 'up' } as const)[cmd as 'next-line']
    if (go) { this.onCompare?.(go); return true }
    const b = this.buf, n = arg ?? 1, rows = b.view.rows, len = (r: number): number => rows[r]?.text.length ?? 0
    const line = (d: number): void => {
      const row = b.p.row + d
      if (row < 0) die('Beginning of buffer')
      if (row >= rows.length) die('End of buffer')
      const goal = b.goal ?? b.p.col
      this.move({ row, col: Math.min(goal, len(row)) }, true)
      b.goal = goal
    }
    const char = (d: number): void => {
      let { row, col } = b.p
      col += d
      while (col > len(row) && row < rows.length - 1) { col -= len(row) + 1; row++ }
      while (col < 0 && row > 0) { row--; col += len(row) + 1 }
      if (col < 0) die('Beginning of buffer')
      if (col > len(row)) die('End of buffer')
      this.move({ row, col })
    }
    const word = (d: number): void => {
      let { row, col } = b.p
      for (let i = Math.abs(d); i > 0; i--) {
        for (;;) {
          const t = rows[row]?.text ?? ''
          if (d > 0) { const m = /[\p{L}\p{N}]+/u.exec(t.slice(col)); if (m) { col += m.index + m[0].length; break } if (row >= rows.length - 1) { col = t.length; break } row++; col = 0 }
          else { const m = /[\p{L}\p{N}]+[^\p{L}\p{N}]*$/u.exec(t.slice(0, col)); if (m) { col = m.index; break } if (!row) { col = 0; break } row--; col = len(row) }
        }
      }
      this.move({ row, col })
    }
    switch (cmd) {
      case 'next-line': case 'forward-line': line(n); break
      case 'previous-line': case 'git-rebase-backward-line': line(-n); break
      case 'forward-char': char(n); break
      case 'backward-char': char(-n); break
      case 'forward-word': word(n); break
      case 'backward-word': word(-n); break
      case 'move-beginning-of-line': this.move({ row: b.p.row, col: 0 }); break
      case 'move-end-of-line': this.move({ row: b.p.row, col: len(b.p.row) }); break
      case 'back-to-indentation': this.move({ row: b.p.row, col: /^\s*/.exec(rows[b.p.row]?.text ?? '')![0].length }); break
      case 'scroll-up': case 'scroll-up-command': if (!this.page(this.pane, 1, arg)) die('End of buffer'); break
      case 'scroll-down': case 'scroll-down-command': if (!this.page(this.pane, -1, arg)) die('Beginning of buffer'); break
      case 'scroll-other-window': case 'scroll-other-window-down': {
        const o = this.panes.find((p) => p !== this.pane) ?? die('There is no other window')
        if (!this.page(o, cmd.endsWith('down') ? -1 : 1, arg)) die(cmd.endsWith('down') ? 'Beginning of buffer' : 'End of buffer')
        break
      }
      case 'beginning-of-buffer': if (!b.active) b.mark = b.p; this.move({ row: 0, col: 0 }); break
      case 'end-of-buffer': if (!b.active) b.mark = b.p; this.move({ row: rows.length - 1, col: len(rows.length - 1) }); break
      case 'recenter-top-bottom': {
        const vis = Math.floor(this.pane.h / ROW), at = arg ?? [Math.floor(vis / 2), 0, vis - 1][this.cycle++ % 3]
        b.top = Math.max(0, (b.p.row - (at < 0 ? vis + at : at)) * ROW)
        break
      }
      case 'move-to-window-line-top-bottom': {
        const vis = Math.floor(this.pane.h / ROW), top = Math.ceil(b.top / ROW), last = Math.min(vis, rows.length - top) - 1
        const at = arg ?? [Math.floor(last / 2), 0, last][this.cycle++ % 3]
        this.move({ row: top + (at < 0 ? last + 1 + at : at), col: 0 })
        break
      }
      case 'set-mark-command':
        if (arg !== null) { if (!b.mark) die('No mark set in this buffer'); const m = b.mark; b.active = false; this.move(m); break }
        if (b.active && b.mark && b.mark.row === b.p.row && b.mark.col === b.p.col) { b.active = false; this.say('Mark deactivated'); break }
        b.mark = { ...b.p }; b.active = true; this.say('Mark set'); break
      case 'exchange-point-and-mark': { if (!b.mark) die('No mark set in this buffer'); const m = b.mark; b.mark = { ...b.p }; b.active = arg === null; this.move(m); break }
      case 'mark-whole-buffer': b.p = { row: 0, col: 0 }; b.mark = { row: rows.length - 1, col: len(rows.length - 1) }; b.active = true; this.reveal(); break
      case 'kill-ring-save': case 'copy-region-as-kill': this.deps.copy(this.text(b)); b.active = false; break
      case 'kill-region': this.deps.copy(this.text(b)); b.active = false; die('Text is read-only')
      // eslint-disable-next-line no-fallthrough
      case 'undo': die('Buffer is read-only')
      // eslint-disable-next-line no-fallthrough
      case 'keyboard-quit': case 'keyboard-escape-quit': this.cancel(); break
      case 'isearch-forward': case 'isearch-backward': this.search = { dir: cmd === 'isearch-forward' ? 1 : -1, q: '', from: { ...b.p }, top: b.top, hit: null, fail: false, wrap: false }; break
      case 'other-window':
        // 里头只有一块时,「换一块」说的是 Selena 的面板 —— 不交出去的话,光标进了这儿就走不出去。
        if (this.panes.length > 1) this.sel = (this.sel + 1) % this.panes.length
        else this.deps.walk('ctrl+x o')
        break
      case 'delete-window':
        if (this.panes.length < 2) die('Attempt to delete minibuffer or sole ordinary window')
        this.panes = this.panes.filter((_, i) => i !== this.sel); this.sel = 0; break
      case 'delete-other-windows': this.panes = [this.pane]; this.sel = 0; break
      case 'split-window-below': case 'split-window-right':
        if (this.panes.length > 1) die('Window too small for splitting')
        this.split = cmd.endsWith('below') ? 'below' : 'right'
        this.panes = [...this.panes, { id: ++this.ids, buf: b, stack: [], h: this.pane.h }]
        break
      case 'kill-buffer': case 'quit-window': if (b.edit || b.todo) this.editCmd('with-editor-cancel', null); else this.bury(cmd === 'kill-buffer'); break
      case 'switch-to-buffer': void this.switchTo(this.bufs, 'Switch to buffer'); break
      case 'previous-buffer': case 'next-buffer': {
        const l = this.bufs.filter((x) => !x.edit && !x.todo), to = l[(l.indexOf(b) + (cmd === 'next-buffer' ? 1 : -1) + l.length) % l.length]
        if (to && to !== b) { this.display(to, { same: true }); if (to.stale) void this.load(to) }
        break
      }
      case 'revert-buffer': void this.load(b); break
      case 'forward-button': this.move({ row: (b.p.row + 1) % Math.max(1, rows.length), col: 0 }); break
      case 'backward-button': this.move({ row: (b.p.row - 1 + rows.length) % Math.max(1, rows.length), col: 0 }); break
      case 'describe-key': this.describing = true; this.say('Describe the following key, mouse click, or menu item: '); break
      case 'describe-mode': this.describe(); break
      case 'execute-extended-command': void this.mx(arg); break
      case 'imenu': this.say(`${cmd} is not available in Selena`); break
      default: if (!cmd.startsWith('tabulated-list-')) return false; this.say(`${cmd} is not available in Selena`)
    }
    this.emit()
    return true
  }
  private async mx(arg: number | null): Promise<void> {
    const names = [...new Set([...Object.keys(COMMANDS), ...Object.keys(MENUS), ...UI])].filter((c) => /^magit|^git-/.test(c)).sort()
    try {
      const v = await this.line(this.job(), 'M-x', { choices: names, must: true, key: 'magit-mx' })
      if (this.block) this.release(this.block)
      this.invoke(v, arg)
    } catch (e) { this.report(e) }
  }
  private async switchTo(list: Buf[], prompt: string): Promise<void> {
    const l = list.filter((b) => b !== this.buf)
    if (!l.length) { this.say('No other buffer'); return }
    try {
      const v = await this.line(this.job(), prompt, { choices: l.map((b) => b.title), must: true, key: 'magit-buffer', def: l.at(-1)!.title })
      const b = l.find((x) => x.title === v)
      if (b) { this.display(b, { same: true }); if (b.stale) await this.load(b) }
    } catch (e) { this.report(e) }
    if (this.block) this.release(this.block)
  }
  private describe(): void {
    const b = this.buf, maps = this.maps(), seen = new Set<string>()
    const lines: string[] = [], put = (head: string, m: Keymap): void => {
      const l = Object.keys(m).filter((k) => !k.startsWith('remap:')).flatMap((k) => {
        const h = lookup(maps, k)
        if (seen.has(k) || !h || !('cmd' in h) || h.cmd === 'undefined') return []
        seen.add(k)
        return [`${k.padEnd(16)}${h.cmd}`]
      })
      if (l.length) lines.push(head, '', ...l.sort(), '')
    }
    const mode = b.kind === 'todo' ? 'git-rebase-mode' : b.kind === 'magit' ? majorMode(b.req.mode) : 'special-mode'
    maps.forEach((m, i) => put(i === maps.length - 1 ? 'Global bindings' : m === KEYMAPS['magit-mode-map'] ? 'magit-mode bindings' : i === 0 && maps.length > 3 ? `Bindings for the section at point (${b.view.at(b.p.row).t})` : `${mode} bindings`, m))
    const t = this.make('text', b.root, { mode: 'repos' }, '*Help*')
    this.fill(t, textSection(lines.join('\n')))
    this.display(t)
  }

  // ── magit 自己的界面命令 ─────────────────────────────────────────────────────

  private ui(cmd: string, arg: number | null, val?: string): void | Promise<unknown> {
    const b = this.buf, v = b.view, { row, col } = b.p
    const lvl = /^magit-section-show-level-(\d)(-all)?$/.exec(cmd)
    if (lvl) {
      const r = b.active && b.mark ? v.region(b.mark.row, row) : null
      this.goto(lvl[2] ? v.levelAll(row, +lvl[1]) : v.level(row, +lvl[1], r))
      return this.unfolded(b)
    }
    const margin = (): void => {
      if (!['status', 'log', 'log-select', 'cherry', 'reflog', 'refs', 'stashes'].includes(b.req.mode)) die('Magit margin isn\'t supported in this buffer')
    }
    const keep = (): void => { const { on, style, details, author } = b.margin; this.deps.save(`margin:${b.req.mode}`, { on, style, details, author }) }
    switch (cmd) {
      case 'magit-section-forward': this.goto(v.forward(row, col)); break
      case 'magit-section-backward': this.goto(v.backward(row, col)); break
      case 'magit-section-forward-sibling': this.goto(v.nextSibling(row, col)); break
      case 'magit-section-backward-sibling': this.goto(v.prevSibling(row, col)); break
      case 'magit-section-up': this.goto(v.parentRow(row)); break
      case 'magit-section-toggle': this.move({ row: v.toggle(row), col: 0 }); return this.unfolded(b)
      case 'magit-section-cycle': this.move({ row: v.cycle(row), col: 0 }); return this.unfolded(b)
      case 'magit-section-cycle-global': this.move({ row: v.cycleAll(row), col: 0 }); return this.unfolded(b)
      case 'magit-next-line': this.global('next-line', arg); break
      case 'magit-previous-line': this.global('previous-line', arg); break
      case 'magit-back-to-indentation': {
        const t = v.rows[row]?.text ?? '', raw = v.rows[row]?.k === 'raw' && v.at(row).t === 'hunk' ? (v.at(row).cmb ? 2 : 1) : 0
        this.move({ row, col: raw + /^\s*/.exec(t.slice(raw))![0].length })
        break
      }
      case 'magit-next-reference': case 'magit-previous-reference': this.reference(cmd === 'magit-next-reference' ? 1 : -1); break
      case 'magit-go-backward': case 'magit-go-forward': return this.travel(cmd === 'magit-go-backward')
      case 'magit-refresh': return this.refresh(b.root)
      case 'magit-refresh-all': return Promise.all([...new Set(this.bufs.map((x) => x.root))].map((r) => this.refresh(r)))
      case 'magit-mode-bury-buffer':
        if (arg !== null && arg >= 16) { const { root } = b; this.bufs = this.bufs.filter((x) => x.root !== root || x.edit || x.todo); this.leave(); break }
        this.bury(arg !== null); break
      case 'magit-log-bury-buffer': {
        if (arg !== null && arg < 0) {
          const i = this.panes.findIndex((p) => p.buf.req.mode === 'revision' && p.buf.kind === 'magit')
          if (i < 0) die('No revision buffer in this frame')
          const was = this.buf
          this.sel = i
          this.bury()
          this.sel = Math.max(0, this.panes.findIndex((p) => p.buf === was))
          break
        }
        this.bury(arg !== null); break
      }
      case 'magit-bury-or-kill-buffer': this.bury(true); break
      case 'magit-toggle-buffer-lock':
        if (!HISTORY.has(b.req.mode)) die('Buffer has no value it could be locked to')
        b.locked = !b.locked
        this.rebuild(b)
        this.say(b.locked ? `Buffer locked to ${b.req.revs?.join(' ') ?? ''}` : 'Buffer unlocked')
        break
      case 'magit-toggle-margin': margin(); b.margin.on = !b.margin.on; keep(); break
      case 'magit-toggle-margin-details': margin(); b.margin.details = !b.margin.details; keep(); break
      case 'magit-cycle-margin-style': margin(); b.margin.style = b.margin.style === 'age' ? 'age-abbreviated' : b.margin.style === 'age-abbreviated' ? 'date' : 'age'; keep(); break
      case 'magit-toggle-log-margin-style': if (b.req.mode !== 'log') die('This command can only be used in magit-log-mode'); b.margin.on = true; b.margin.stat = !b.margin.stat; if (b.margin.stat) void this.loadStats(b); break
      case 'magit-log-select-pick': case 'magit-log-select-quit': {
        const k = b.pick, s = v.at(row)
        if (!k) { this.bury(); break }
        if (cmd === 'magit-log-select-pick' && s.t !== 'commit') die('No commit at point')
        b.pick = null
        this.bury(true)
        k.done(cmd === 'magit-log-select-pick' ? s.v ?? null : null)
        break
      }
      case 'magit-process-buffer': return this.openReq({ mode: 'process' }, b.root).then((p) => { if (p && p === this.buf) this.global('end-of-buffer', null) })
      case 'magit-process-kill': return this.killProc()
      case 'magit-display-repository-buffer': return this.switchTo(this.bufs.filter((x) => x.root === b.root), 'Display buffer')
      case 'magit-dired-jump': this.say('Dired is not available in Selena; use the file tree'); break
      case 'magit-describe-section': this.say(v.path(v.at(row)).map((s) => (s.v ? `(${s.t} . ${s.v})` : s.t)).reverse().join(' < ')); break
      case 'magit-info': this.deps.browse('https://docs.magit.vc/magit/'); break
      case 'magit-pop-revision-stack': return this.popRev()
      case 'magit-repolist-mark': case 'magit-repolist-unmark': { const id = v.at(row).v; if (id) b.marks[cmd.endsWith('unmark') ? 'delete' : 'add'](id); if (row < v.rows.length - 1) this.global('next-line', 1); break }
      case 'magit-repolist-status': case 'magit-repolist-find-file-other-frame': { const s = v.at(row); if (!s.v || (s.t !== 'repo' && s.t !== 'module')) die('There is no repository at point'); return this.status(this.abs(b.root, s.v)) }
      case 'magit-repolist-fetch': return this.fetchAll(b)
      case 'magit-diff-scroll-up': case 'magit-diff-scroll-down': return this.scrollRev('revision', val ?? null, cmd.endsWith('up') ? 1 : -1)
      case 'magit-stash-scroll-up': case 'magit-stash-scroll-down': return this.scrollRev('stash', val ?? null, cmd.endsWith('up') ? 1 : -1)
      case 'magit-diff-toggle-file-filter': {
        const o = this.panes.find((p) => p.buf !== b && p.buf.req.mode === 'revision')?.buf ?? die('No revision buffer')
        const { files = [], parked = [] } = o.req
        const own = b.req.files ?? []
        o.req = files.length ? { ...o.req, files: parked.length ? parked : [], parked: files } : { ...o.req, files: parked.length ? parked : own, parked: [] }
        return this.load(o)
      }
      case 'magit-diff-toggle-refine-hunk': b.refine = b.refine === 'none' ? (val === 'all' ? 'all' : 'one') : val === 'all' && b.refine === 'one' ? 'all' : 'none'; this.say(`magit-diff-refine-hunk: ${{ none: 'nil', one: 't', all: 'all' }[b.refine]}`); break
      case 'magit-ediff-resolve-rest': case 'magit-ediff-resolve-all': {
        const file = val ?? die('No file')
        this.say('ours | theirs — back in the diff, use C-c ^ u / l / a / b on a conflict to resolve it')
        return this.compare(b.root, { file, rev: ':2:' }, { file, rev: ':3:' })
      }
      case 'copy-region-as-kill': this.global(cmd, null); break
      case 'magit-blame-quit': this.bury(true); break
      case 'magit-blame-next-chunk': case 'magit-blame-previous-chunk': case 'magit-blame-next-chunk-same-commit': case 'magit-blame-previous-chunk-same-commit': this.chunk(cmd); break
      case 'magit-blame-cycle-style': b.style = ((b.style + 1) % 3) as Buf['style']; this.rebuild(b); this.reveal(); break
      default: die(`${cmd} is not available in Selena`)
    }
    this.emit()
  }
  private unfolded(b: Buf): Promise<void> { this.reveal(); this.emit(); return this.expandLazy(b).then(() => this.emit()) }

  private reference(dir: 1 | -1): void {
    const { rows } = this.buf.view, { p } = this.buf
    for (let r = p.row; r >= 0 && r < rows.length; r += dir) {
      let n = 0
      const at = spansOf(rows[r]).flatMap((s) => { const c = n; n += spanText(s).length; return typeof s !== 'string' && s[1].split(' ').some((f) => REF_FACE.test(f)) ? [c] : [] })
      const c = dir > 0 ? at.find((c) => r !== p.row || c > p.col) : at.findLast((c) => r !== p.row || c < p.col)
      if (c !== undefined) { this.move({ row: r, col: c }); return }
    }
    this.say('No more references')
  }
  private async travel(back: boolean): Promise<void> {
    const b = this.buf, from = back ? b.back : b.fwd, to = from.pop()
    if (!to) die(`No ${back ? 'previous' : 'next'} entry in buffer's history`)
    ;(back ? b.fwd : b.back).push({ req: b.req, p: b.p })
    b.req = to.req
    b.sec = null
    if (await this.load(b)) { b.p = to.p; this.clip(b); for (const p of this.panes) if (p.buf === b) this.reveal(p); this.emit() }
  }
  private chunk(cmd: string): void {
    const b = this.buf, l = kids(b.view.root), cur = b.view.at(b.p.row), dir = cmd.includes('next') ? 1 : -1
    let i = l.indexOf(cur) + dir
    if (cmd.endsWith('same-commit')) while (l[i] && l[i].v !== cur.v) i += dir
    if (!l[i]) die('No more chunks')
    this.move({ row: b.view.start(l[i]), col: 0 })
  }
  private async scrollRev(mode: 'revision' | 'stash', rev: string | null, dir: 1 | -1): Promise<void> {
    const b = this.buf, want = rev ?? (b.view.at(b.p.row).t === 'chunk' ? b.view.at(b.p.row).v ?? null : null)
    if (!want || /^0{40}/.test(want)) die('Nothing at point to show')
    const p = this.panes.find((x) => x.buf !== b && x.buf.kind === 'magit' && x.buf.req.mode === mode && x.buf.root === b.root)
    const now = p?.buf.req.revs?.[0]
    if (p && now && (now.startsWith(want) || want.startsWith(now))) {
      if (!this.page(p, dir, null)) { p.buf.p = { row: dir > 0 ? 0 : p.buf.view.rows.length - 1, col: 0 }; this.reveal(p); this.emit() }
      return
    }
    await this.openReq({ mode, revs: [want], args: p?.buf.req.args ?? argsOf('magit-diff', initial('magit-diff', { mode: 'status' }, this.saved('magit-diff')), null, this.level) }, b.root, { noselect: true })
  }
  private async killProc(): Promise<void> {
    const b = this.buf, s = b.view.path(b.view.at(b.p.row)).find((x) => x.t === 'process') ?? die('No process at point')
    if ((await this.ask1('yn', 'Kill this process? ', 'yn')) !== 'y') return
    if (!(await this.deps.ask({ k: 'kill', id: s.v ?? '' }, this.at(b.root)))) die('Process isn\'t running, or cannot be stopped from here')
    await this.load(b)
  }
  private async fetchAll(b: Buf): Promise<void> {
    const at = b.view.at(b.p.row).v, l = b.marks.size ? [...b.marks] : at ? [at] : []
    if (!l.length) die('There is no repository at point')
    if ((await this.ask1('yn', `Fetch ${l.length === 1 ? l[0] : plural(l.length, 'repositories').replace(/ss?$/, 's')}? `, 'yn')) !== 'y') return
    for (const dir of l) {
      const root = this.abs(b.root, dir), r = await this.pump(root, { k: 'run', argv: ['remote', 'update'], o: {} }, this.job())
      if (!r.ok) this.gitError(root, r)
    }
    await this.load(b)
  }
  private async loadStats(b: Buf): Promise<void> {
    const want = [...walk(b.view.root)].flatMap((s) => (s.t === 'commit' && s.v && !this.stats.has(s.v) ? [s.v] : []))
    for (const h of want) this.stats.set(h, null)
    for (let i = 0; i < want.length; i += 100) {
      const part = want.slice(i, i + 100)
      const out = (await this.io(b.root).read(['show', '--format=%x01%H', '--shortstat', ...part, '--'])) ?? ''
      for (const e of out.split('\x01').slice(1)) {
        const hash = e.split('\n')[0], num = (r: RegExp): number => Number(r.exec(e)?.[1] ?? 0)
        const key = part.find((h) => hash.startsWith(h))
        if (key) this.stats.set(key, [num(/(\d+) files? changed/), num(/(\d+) insertion/), num(/(\d+) deletion/)])
      }
      this.emit()
    }
  }

  // ── 写提交说明、改变基清单 ───────────────────────────────────────────────────

  private edit(ask: EditAsk, j: Job): Promise<string | null> {
    return new Promise((ok) => {
      const conf = this.conf(), todo = ask.name === 'git-rebase-todo'
      const b = this.make(todo ? 'todo' : 'edit', j.root, { mode: 'blob' }, ask.name)
      const done = (text: string | null): void => {
        this.bufs = this.bufs.filter((x) => x !== b)
        DRAFTS.delete(ask.id)
        this.restore(conf, b)
        this.emit()
        ok(text)
      }
      const s = { ask, cc: j.cc, conf, done }
      if (todo) { b.todo = { ...s, st: T.open(DRAFTS.get(ask.id) ?? ask.text, j.cc), undo: [] }; this.paintTodo(b) }
      else {
        const text = DRAFTS.get(ask.id) ?? ask.text
        b.edit = { ...s, text, sel: [0, 0], jump: 1, at: -1 }
      }
      this.display(b, { same: true })
      this.say(todo ? 'Type C-c C-c to finish, or C-c C-k to cancel' : 'Type C-c C-c to finish, C-c C-k to cancel, and M-p and M-n to recover older messages')
      this.release(j)
      if (!todo && ask.name === 'COMMIT_EDITMSG') void this.commitDiff(b, false)
    })
  }
  /** 编辑框里人打的字。 */
  wrote(b: Buf, text: string, sel: [number, number]): void {
    if (!b.edit) return
    b.edit.sel = sel
    if (b.edit.text === text) return
    b.edit.text = text
    DRAFTS.set(b.edit.ask.id, text)
    this.emit()
  }
  private put(b: Buf, text: string, at: number): void {
    b.edit!.text = text
    b.edit!.sel = [at, at]
    b.edit!.jump++
    DRAFTS.set(b.edit!.ask.id, text)
    this.emit()
  }

  /** 旁边那一屏:这次提交到底会带上什么(magit-commit-diff-1)。 */
  private async commitDiff(b: Buf, alt: boolean): Promise<void> {
    const io = this.io(b.root), argv = b.edit!.ask.argv, has = (f: string): boolean => argv.includes(f)
    const dir = (await io.read(['rev-parse', '--absolute-git-dir']))?.trim() ?? ''
    const [files, staged, unstaged, head] = await Promise.all([
      io.list(dir), io.read(['diff', '--cached', '--quiet'], { okCodes: [0] }), io.read(['diff', '--quiet'], { okCodes: [0] }), io.read(['rev-parse', '--verify', '-q', 'HEAD^'])
    ])
    const rebasing = files.includes('rebase-merge'), amend = has('--amend')
    if (staged === null && argv[0] !== 'commit' && !rebasing) return
    const none = staged !== null && unstaged !== null
    let req: BufferReq
    if (alt) {
      if (amend) req = { mode: 'diff', typearg: '--cached' }
      else if (rebasing && files.includes('rebase-merge')) req = { mode: 'diff', revs: ['HEAD^'], typearg: '--cached' }
      else die('No alternative diff while committing')
    } else if (amend && head) req = { mode: 'diff', revs: ['HEAD^'], typearg: '--cached' }
    else if (has('--allow-empty') && none) req = { mode: 'diff', revs: ['HEAD'] }
    else if (none && head) req = { mode: 'diff', revs: ['HEAD^..HEAD'] }
    else if (has('--all') && unstaged === null) req = { mode: 'diff', revs: ['HEAD'] }
    else req = { mode: 'diff', typearg: '--cached' }
    if (!this.panes.some((p) => p.buf === b)) return
    const args = argsOf('magit-diff', initial('magit-diff', { mode: 'status' }, this.saved('magit-diff')), null, this.level)
    await this.openReq({ ...req, args }, b.root, { noselect: true })
  }

  private ring(): string[] { return this.deps.load<string[]>('messages') ?? [] }
  private remember(text: string, cc: string): void {
    const m = body(text, cc)
    if (m) this.deps.save('messages', [m, ...this.ring().filter((x) => x !== m)].slice(0, 32))
  }
  /** 认不得的名字给 false。 */
  private editCmd(cmd: string, arg: number | null): boolean {
    const b = this.buf, e = b.edit ?? b.todo!, msg = b.edit
    if (TOKENS[cmd] && msg) { void this.trailer(b, cmd, arg); return true }
    switch (cmd) {
      case 'with-editor-finish': void this.finish(b); return true
      case 'with-editor-cancel': void (async () => {
        if (b.todo?.undo.length && (await this.ask1('yn', 'Abort this rebase? ', 'yn')) !== 'y') return
        if (msg?.ask.name === 'COMMIT_EDITMSG') this.remember(msg.text, msg.cc)
        e.done(null)
      })().catch((x) => this.report(x)); return true
      case 'with-editor-save': this.say('Saved (kept until you finish or cancel)'); return true
      case 'magit-diff-while-committing': {
        const shown = this.panes.some((p) => p.buf !== b && p.buf.req.mode === 'diff')
        if (msg) void this.commitDiff(b, shown).catch((x) => this.report(x))
        return true
      }
      case 'git-commit-save-message': if (msg) { this.remember(msg.text, msg.cc); this.say('Message saved') } return true
      case 'git-commit-prev-message': case 'git-commit-next-message': if (msg) this.recall(b, (cmd === 'git-commit-prev-message' ? 1 : -1) * (arg ?? 1)); return true
      case 'git-commit-search-message-backward': case 'git-commit-search-message-forward': if (msg) void this.recallBy(b, cmd.endsWith('backward') ? 1 : -1); return true
    }
    return false
  }
  private async finish(b: Buf): Promise<void> {
    try {
      const m = b.edit
      if (b.todo) { b.todo.done(T.text(b.todo.st)); return }
      if (!m) return
      if (m.ask.name === 'COMMIT_EDITMSG') {
        for (const q of check(m.text, m.cc)) if ((await this.ask1('yn', q, 'yn')) !== 'y') return
        this.remember(m.text, m.cc)
      }
      m.done(m.text.endsWith('\n') || !m.text ? m.text : m.text + '\n')
    } catch (e) { this.report(e) }
  }
  private recall(b: Buf, by: number): void {
    const e = b.edit!, cur = body(e.text, e.cc)
    let l = this.ring()
    if (!l.length) { this.say('Empty comment ring'); return }
    // 手上这份没存过就先存进去,再往前多翻一格。
    if (cur && !l.includes(cur)) { this.remember(e.text, e.cc); l = this.ring(); if (e.at < 0) e.at = 0 }
    else if (cur && e.at < 0) e.at = l.indexOf(cur)
    e.at = e.at < 0 ? (by > 0 ? by - 1 : l.length + by) : e.at + by
    e.at = ((e.at % l.length) + l.length) % l.length
    this.put(b, setBody(e.text, l[e.at], e.cc), 0)
    this.say(`Comment ${e.at + 1}`)
  }
  private async recallBy(b: Buf, dir: 1 | -1): Promise<void> {
    try {
      const l = this.ring(), e = b.edit!, s = await this.line(this.job(), 'Comment substring', { key: 'magit' })
      for (let i = e.at + dir; i >= 0 && i < l.length; i += dir) if (l[i].includes(s)) { e.at = i; this.put(b, setBody(e.text, l[i], e.cc), 0); this.say(`Comment ${i + 1}`); return }
      this.say('Not found')
    } catch (x) { this.report(x) } finally { if (this.block) this.release(this.block) }
  }
  private async trailer(b: Buf, cmd: string, arg: number | null): Promise<void> {
    try {
      const { token, self } = TOKENS[cmd], io = this.io(b.root)
      let who = ''
      if (self && arg === null) {
        const [n, m] = await Promise.all([io.read(['config', 'user.name']), io.read(['config', 'user.email'])])
        who = `${n?.trim() ?? ''} <${m?.trim() ?? ''}>`
      } else {
        const seen = new Map<string, number>()
        for (const l of ((await io.read(['log', '-n9999', '--format=%aN <%ae>'])) ?? '').split('\n')) if (l) seen.set(l, (seen.get(l) ?? 0) + 1)
        who = await this.line(this.job(), token, { choices: [...seen].sort((p, q) => q[1] - p[1]).map((p) => p[0]), key: 'magit' })
        if (!/^.+ <[^>]+>$/.test(who)) die('Invalid input')
      }
      this.put(b, ...addTrailer(b.edit!.text, token, who, b.edit!.cc))
    } catch (e) { this.report(e) } finally { if (this.block) this.release(this.block) }
  }
  private async popRev(): Promise<void> {
    const b = this.buf, top = this.revStack.pop()
    if (!top) die('Revision stack is empty')
    if (!b.edit) { this.revStack.push(top); die('Buffer is read-only') }
    const [h, day, full, subj] = ((await this.io(top.root).read(['show', '-s', '--format=%h%n%cs%n%H%n%s', top.rev, '--'])) ?? '').split('\n')
    const e = b.edit, n = [...e.text.matchAll(/\[(\d+)[\]:]/g)].reduce((m, x) => Math.max(m, +x[1]), 0) + 1
    const mark = `[${n}: ${h}] `, text = e.text.slice(0, e.sel[0]) + mark + e.text.slice(e.sel[1])
    const msg = (body(text, e.cc) ?? '').trimEnd()
    this.put(b, setBody(text, `${msg}\n${n > 1 ? '' : '\n'}${n}: ${day} ${full}\n   ${subj}\n`, e.cc), e.sel[0] + mark.length)
  }

  // 变基清单
  private paintTodo(b: Buf): void {
    b.sec = T.toSection(b.todo!.st)
    b.view = new View(b.sec, b.hidden)
    this.clip(b)
    DRAFTS.set(b.todo!.ask.id, T.text(b.todo!.st))
  }
  private change(b: Buf, st: T.Todo | null, row = b.p.row): void {
    if (!st) { this.say('Nothing to change on this line'); return }
    b.todo!.undo.push(b.todo!.st)
    b.todo!.st = st
    this.paintTodo(b)
    this.move({ row, col: 0 })
  }
  private todoCmd(cmd: string, arg: number | null): boolean {
    const b = this.buf, t = b.todo!, { st } = t, row = b.p.row
    const [a, z] = b.active && b.mark ? [Math.min(b.mark.row, row), Math.max(b.mark.row, row)] : [row, row]
    const hash = T.actionAt(st, row)
    if (cmd in ACTS) {
      const n = T.setAction(st, a, z, ACTS[cmd])
      this.change(b, n, n && a === z ? Math.min(row + 1, Math.max(0, st.lines.length - 1)) : row)
      b.active = false
      return true
    }
    const run = (f: () => Promise<void>): true => { void f().catch((e) => this.report(e)).finally(() => { if (this.block) this.release(this.block) }); return true }
    switch (cmd) {
      case 'undo': case 'git-rebase-undo': { const was = t.undo.pop(); if (!was) { this.say('No further undo information'); return true } t.st = was; this.paintTodo(b); this.move({ row, col: 0 }); return true }
      case 'git-rebase-move-line-down': case 'git-rebase-move-line-up': {
        const by = (cmd.endsWith('down') ? 1 : -1) * (arg ?? 1), n = T.move(st, a, z, by)
        if (!n) { this.say(by > 0 ? 'End of the list' : 'Beginning of the list'); return true }
        if (b.mark) b.mark = { row: b.mark.row + by, col: 0 }
        this.change(b, n, row + by)
        return true
      }
      case 'git-rebase-noop': case 'git-rebase-break': { const [n, at] = T.insert(st, Math.min(row, st.help - 1), cmd === 'git-rebase-noop' ? 'noop' : 'break'); this.change(b, n, at); return true }
      case 'git-rebase-merge-toggle-editmsg': this.change(b, T.toggleMergeEdit(st, row)); return true
      case 'git-rebase-exec': this.say('Running shell commands from a rebase is disabled in Selena; use a terminal tab'); return true
      case 'git-rebase-show-commit': case 'git-rebase-show-or-scroll-up': case 'git-rebase-show-or-scroll-down': return run(async () => {
        const c = hash && (hash.type === 'commit' ? hash.target : /[0-9a-f]{7,}/.exec(hash.opt)?.[0])
        if (!c) die('No commit at point')
        if (cmd === 'git-rebase-show-commit') await this.openReq({ mode: 'revision', revs: [c], args: ['--stat', '--no-ext-diff'] }, b.root)
        else await this.scrollRev('revision', c, cmd.endsWith('up') ? 1 : -1)
      })
      case 'git-rebase-insert': return run(async () => {
        const rev = await this.line(this.job(), 'Insert revision', { key: 'magit-revision', choices: ((await this.io(b.root).read(['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes', 'refs/tags'])) ?? '').split('\n').filter(Boolean) })
        const l = rev.startsWith('-') ? null : await this.io(b.root).read(['log', '-1', '--no-walk', `--format=%h ${st.mark ? '# ' : ''}%s`, rev, '--'])
        if (!l) die('Unknown revision')
        const [n, at] = T.insert(t.st, Math.min(row, st.help - 1), `pick ${l.trim()}`)
        this.change(b, n, at)
      })
      case 'git-rebase-label': case 'git-rebase-reset': case 'git-rebase-update-ref': case 'git-rebase-merge': return run(async () => {
        const act = cmd.slice('git-rebase-'.length), own = hash && hash.act === act && arg === null ? hash : null
        const merge = act === 'merge'
        const v = (await this.line(this.job(), { label: 'Label', reset: 'Label', 'update-ref': 'Ref', merge: 'Merge' }[act] ?? act, {
          init: own ? [own.opt, own.target, own.trailer].filter(Boolean).join(' ') : null, key: 'magit', ...(act === 'reset' || merge ? { choices: T.labels(st) } : {})
        })).trim()
        if (own) { this.change(b, v ? T.replace(st, row, `${act} ${v}`) : T.remove(st, row)); return }
        if (!v) return
        const [n, at] = T.insert(st, Math.min(row, st.help - 1), `${act} ${v}`)
        this.change(b, n, at)
      })
    }
    return false
  }

  /** 命令绑在哪些键上(菜单与提示里用)。 */
  keysFor(cmd: string): string[] { return keysOf(this.maps(), cmd) }
  get commonRows(): typeof COMMON { return COMMON }
  /** 把存过的菜单层级装回来。 */
  loadLevels(): void { for (const [k, v] of this.deps.load<[string, number][]>('levels') ?? []) LEVELS.set(k, v) }
}

/** 没写完就关了面板的那份,重开时接着写。 */
const DRAFTS = new Map<string, string>()
