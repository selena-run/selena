// transient 的运行时:一张菜单在当前仓库里长什么样、哪些开关开着、按下去怎么变。
// 菜单本体是 spec.gen.ts;这里只有规则。画成 DOM 是渲染层的事,`menuText` 是给对照测试的纯文字。
import type { BufferMode, BufferReq, Section, Span } from './buffer'
import type { Ctx } from './ctx'
import type { Menu, MenuGroup, MenuItem } from './spec-types'
import { lineText, spanText } from './buffer'
import { branchRemote, primaryRemote, someRemote, type Cx } from './cx'
import { hasRemoteRef, lines, normKey, pushRemoteOf, pushTargetOf, upstreamOf } from './ctx'
import { MENUS } from './spec.gen'

export const DEFAULT_LEVEL = 4
/** `C-x a`:连 0 级(平时怎么都不显示)的也摆出来。 */
export const ALL_LEVELS = 99
/** 人自己改过的层级(`C-x l`):`菜单 命令` → 层。 */
export const LEVELS = new Map<string, number>()
const reach = (l: number | undefined, level: number): boolean => level === ALL_LEVELS || ((l ?? DEFAULT_LEVEL) >= 1 && (l ?? DEFAULT_LEVEL) <= level)

/** 画一张菜单要知道的全部事实。打开时取一次,改了 git 配置之后重取。 */
export interface MenuFacts {
  c: Ctx
  buf: BufferReq
  /** branch-configure / remote-configure 说的是哪个分支、哪个远端。 */
  scope: string | null
  local: Map<string, string[]>
  global: Map<string, string[]>
  am: boolean
  bisect: boolean
  sequencer: boolean
  merge: boolean
  rebase: boolean
  notesMerge: boolean
  /** 没有上游,或上游已经包含 HEAD:status 那一段叫「最近的提交」。 */
  recent: boolean
  /** 当前 buffer 是哪份文件(blob / blame);不是文件时为 null。 */
  file: string | null
  /** 当前 buffer 里有哪些段(跳转菜单用)。 */
  has: Set<string>
}

const MAJOR: Record<BufferMode, string> = {
  status: 'magit-status-mode', log: 'magit-log-mode', 'log-select': 'magit-log-select-mode', reflog: 'magit-reflog-mode',
  cherry: 'magit-cherry-mode', refs: 'magit-refs-mode', diff: 'magit-diff-mode', revision: 'magit-revision-mode',
  stash: 'magit-stash-mode', stashes: 'magit-stashes-mode', 'merge-preview': 'magit-merge-preview-mode',
  process: 'magit-process-mode', blob: 'magit-blob-mode', blame: 'magit-blame-mode',
  submodules: 'magit-submodule-list-mode', repos: 'magit-repolist-mode'
}
const NOT_MAGIT: BufferMode[] = ['blob', 'blame', 'submodules', 'repos']
export const majorMode = (m: BufferMode): string => MAJOR[m]
export const isMagitMode = (m: BufferMode): boolean => !NOT_MAGIT.includes(m)

export async function loadFacts(c: Ctx, buf: BufferReq, root: Section | null, scope: string | null): Promise<MenuFacts> {
  const [conf, dir, todo, apply, notes] = await Promise.all([
    c.io.read(['config', '--list', '-z', '--show-scope']),
    c.io.list(c.gitDir),
    c.io.file(`${c.gitDir}/sequencer/todo`),
    c.io.list(`${c.gitDir}/rebase-apply`),
    c.io.list(`${c.gitDir}/NOTES_MERGE_WORKTREE`)
  ])
  const local = new Map<string, string[]>(), global = new Map<string, string[]>()
  const it = (conf ?? '').split('\0')
  for (let i = 0; i + 1 < it.length; i += 2) {
    const into = it[i] === 'local' ? local : it[i] === 'global' ? global : null
    if (!into) continue
    const nl = it[i + 1].indexOf('\n')
    const k = nl < 0 ? it[i + 1] : it[i + 1].slice(0, nl)
    into.set(k, [...(into.get(k) ?? []), nl < 0 ? 'true' : it[i + 1].slice(nl + 1)])
  }
  const has = new Set<string>()
  const walk = (s: Section): void => {
    has.add(s.t)
    if (s.v) has.add(`${s.t} ${s.v}`)
    for (const b of s.b ?? []) if ('t' in b) walk(b)
  }
  if (root) walk(root)
  // 「跳到 diff」认的是直属根的文件段,status 里那些不算。
  has.delete('file')
  if (root?.b?.some((s) => 't' in s && s.t === 'file')) has.add('file')
  const next = lines(todo)[0] ?? ''
  const up = upstreamOf(c)
  const recent = !up || (await c.io.read(['merge-base', '--is-ancestor', 'HEAD', up])) !== null
  return {
    recent, c, buf, scope, local, global, has,
    am: apply.includes('applying'),
    bisect: dir.includes('BISECT_LOG'),
    sequencer: dir.includes('CHERRY_PICK_HEAD') || dir.includes('REVERT_HEAD') || /^(pick|revert)/.test(next),
    merge: dir.includes('MERGE_HEAD'),
    rebase: dir.includes('rebase-merge') || apply.includes('onto'),
    notesMerge: notes.some((f) => !f.startsWith('.')),
    file: buf.mode === 'blob' || buf.mode === 'blame' ? buf.files?.[0] ?? null : null
  }
}

// ── 出不出现、点不点得动 ─────────────────────────────────────────────────────────

const world = (f: MenuFacts): Cx => ({ c: f.c }) as Cx
const curRemote = (f: MenuFacts): string | null => {
  const x = world(f)
  return branchRemote(x) ?? (f.c.remotes.length === 1 ? f.c.remotes[0] : primaryRemote(x))
}

function modeIs(f: MenuFacts, want: string): boolean {
  if (want === 'magit-mode') return isMagitMode(f.buf.mode)
  return MAJOR[f.buf.mode] === want
}

function holds(f: MenuFacts, menu: string, cond: string): boolean {
  if (cond.startsWith('!')) return !holds(f, menu, cond.slice(1))
  if (cond.startsWith('mode:')) return cond.slice(5).split(' ').some((m) => modeIs(f, m))
  switch (cond) {
    case 'magit-am-in-progress-p': return f.am
    case 'magit-bisect-in-progress-p': return f.bisect
    case 'magit-sequencer-in-progress-p': return f.sequencer
    case 'magit-merge-in-progress-p': return f.merge
    case 'magit-notes-merging-p': return f.notesMerge
    case 'magit-rebase-in-progress-p': return f.rebase
    case 'magit-sparse-checkout-enabled-p': return f.c.cfg('core.sparseCheckout') === 'true'
    case 'magit-blame-mode': return f.buf.mode === 'blame'
    case 'branch-scope': case 'magit-get-current-branch': return !!f.c.branch
    case 'remote-scope': return !!curRemote(f)
    case 'magit-branch-direct-configure': return true
    case 'magit-file-relative-name': return !!f.file
    case 'core.excludesfile': return !!f.c.cfg('core.excludesFile')
    case 'magit-log-infix-arguments--show-p': return menu !== 'magit-log-refresh' || f.buf.mode === 'log'
    default: return false
  }
}

/** 看的是工作区那份文件,不是哪个旧版本。 */
const workFile = (f: MenuFacts): boolean => !!f.file && !f.buf.revs?.length

/** 只在某些情形下才有的命令(magit 写在命令定义里的 `:if`,不在菜单里)。 */
const ONLY_IF: Record<string, (f: MenuFacts, menu: string) => boolean> = {
  'magit-pull-from-pushremote': (f) => !!f.c.branch,
  'magit-pull-from-upstream': (f) => !!f.c.branch,
  'magit-rebase-onto-pushremote': (f) => !!f.c.branch,
  'magit-rebase-onto-upstream': (f) => !!f.c.branch,
  'magit-fetch-from-upstream': (f) => !!curRemote(f),
  'magit-blame-quit': (f) => f.buf.mode === 'blame',
  'magit-blame-echo': (f) => workFile(f) && f.buf.mode !== 'blame',
  'magit-blame-removal': (f) => !workFile(f),
  'magit-blame-reverse': (f) => !workFile(f),
  'magit-refs-set-show-commit-count': (f) => f.buf.mode === 'refs',
  'magit-jump-to-revision-headers': (f) => f.buf.mode === 'revision',
  'magit-jump-to-revision-message': (f) => f.buf.mode === 'revision',
  'magit-jump-to-revision-notes': (f) => f.buf.mode === 'revision',
  // status 默认不列这几段,列不出来就没处跳。
  'magit-jump-to-tracked': (f) => f.has.has('tracked'),
  'magit-jump-to-ignored': (f) => f.has.has('ignored'),
  'magit-jump-to-skip-worktree': (f) => f.has.has('skip-worktree'),
  'magit-jump-to-assume-unchanged': (f) => f.has.has('assume-unchanged')
}
for (const a of ['-R', '--stat', '--show-signature'])
  ONLY_IF[`magit-diff:${a}`] = (f, menu) => menu !== 'magit-diff-refresh' || ['diff', 'revision', 'stash', 'merge-preview'].includes(f.buf.mode)

const INAPT: Record<string, (f: MenuFacts) => boolean> = {
  'magit-update-default-branch': (f) => !someRemote(world(f))
}

// ── 动态说明 ─────────────────────────────────────────────────────────────────────

const LOCAL = 'magit-branch-local', REMOTE = 'magit-branch-remote'
const bold = (s: string): Span => [s, 'bold']

const upstreamSpan = (f: MenuFacts): Span | null => {
  const u = upstreamOf(f.c)
  return u ? [u, f.c.cfg(`branch.${f.c.branch}.remote`) === '.' ? LOCAL : REMOTE] : null
}
function badUpstream(f: MenuFacts): { kind: 'unnamed' | 'valid' | 'invalid' | 'none'; remote: string; merge: string } {
  const remote = f.c.cfg(`branch.${f.c.branch}.remote`) ?? '', merge = f.c.cfg(`branch.${f.c.branch}.merge`) ?? ''
  const ref = merge.startsWith('refs/')
  const kind = remote && ref && /^\.{0,2}\/|[:@]/.test(remote) ? 'unnamed'
    : (remote === '.' || f.c.remotes.includes(remote)) && ref ? 'valid' : remote || merge ? 'invalid' : 'none'
  return { kind, remote, merge }
}
function pushSpans(f: MenuFacts, missing: (r: string) => Span[]): Span[] {
  const t = pushTargetOf(f.c), r = pushRemoteOf(f.c)
  if (t && hasRemoteRef(f.c, t)) return [[t, REMOTE]]
  if (r && f.c.remotes.includes(r)) return missing(r)
  return [bold('pushRemote'), r ? ', replacing invalid' : ', setting that']
}
function pullUpstream(f: MenuFacts, unnamed: (r: string, m: string) => Span[]): Span[] {
  const u = upstreamSpan(f)
  if (u) return [u]
  const b = badUpstream(f)
  if (b.kind === 'unnamed') return unnamed(b.remote, b.merge)
  return [bold('@{upstream}'), { valid: ', replacing non-existent', invalid: ', replacing invalid', none: ', setting that' }[b.kind]]
}

const DESC: Record<string, (f: MenuFacts) => Span[]> = {
  'magit-push-current-to-pushremote': (f) => pushSpans(f, (r) => [[`${r}/${f.c.branch}`, REMOTE], ', creating it']),
  'magit-push-current-to-upstream': (f) => {
    const u = upstreamSpan(f)
    if (u) return [u]
    const b = badUpstream(f)
    if (b.kind === 'unnamed') return [bold(b.remote), ' as ', [b.merge, REMOTE]]
    if (b.kind === 'valid') return [[b.remote, REMOTE], ' creating ', [b.merge, REMOTE]]
    return [bold('@{upstream}'), b.kind === 'invalid' ? ', creating it and replacing invalid' : ', creating it']
  },
  'magit-pull-from-pushremote': (f) => pushSpans(f, () => [bold('pushRemote'), ', replacing non-existent']),
  'magit-rebase-onto-pushremote': (f) => pushSpans(f, () => [bold('pushRemote'), ', replacing non-existent']),
  'magit-pull-from-upstream': (f) => pullUpstream(f, (r, m) => [[m, REMOTE], ' of ', bold(r)]),
  'magit-rebase-onto-upstream': (f) => pullUpstream(f, () => [bold('@{upstream}'), ', replacing unnamed']),
  'magit-fetch-from-pushremote': (f) => {
    const r = pushRemoteOf(f.c)
    if (r && f.c.remotes.includes(r)) return [[r, REMOTE]]
    return [bold('pushRemote'), r ? ', replacing invalid' : ', setting that']
  },
  'magit-fetch-from-upstream': (f) => [[curRemote(f) ?? '', REMOTE]],
  'magit-jump-to-unpushed-to-upstream': (f) => [f.recent ? 'Recent commits' : 'Unmerged into upstream'],
  'magit-log-current': (f) => [f.c.branch ? 'current' : 'HEAD'],
  'magit-gitignore-on-system': (f) => [`privately for all repositories (${f.c.cfg('core.excludesFile')})`]
}

const HEAD = 'transient-heading'
function heading(f: MenuFacts, menu: string, g: MenuGroup): Span[] | null {
  const d = g.d
  if (d === undefined) return null
  const b = f.c.branch
  if (d.startsWith('<(closure')) return [['Configure ', HEAD], [scopeOf(f, menu) ?? '', menu.startsWith('magit-remote') ? REMOTE : LOCAL]]
  if (menu === 'magit-push' && /^Push .+ to$/.test(d)) return [['Push ', HEAD], [b ?? '', LOCAL], [' to', HEAD]]
  if (menu === 'magit-pull' && /^Pull .*from$/.test(d)) return b ? [['Pull into ', HEAD], [b, LOCAL], [' from', HEAD]] : [['Pull from', HEAD]]
  if (menu === 'magit-rebase' && /^Rebase .+ onto$/.test(d)) return [['Rebase ', HEAD], [b ?? 'HEAD', LOCAL], [' onto', HEAD]]
  return [[d, HEAD]]
}

// ── git 变量 ─────────────────────────────────────────────────────────────────────

const VAR_DEFAULT: Record<string, string> = {
  'branch.%s.rebase': 'false', 'pull.rebase': 'false', 'branch.autoSetupMerge': 'true', 'branch.autoSetupRebase': 'never',
  'mergetool.hideResolved': 'false', 'mergetool.keepBackup': 'true', 'mergetool.keepTemporaries': 'false', 'mergetool.writeToTemp': 'false'
}
const VAR_FALLBACK: Record<string, string> = { 'branch.%s.rebase': 'pull.rebase', 'branch.%s.pushRemote': 'remote.pushDefault' }
const VAR_MULTI = ['notes.displayRef', 'global:notes.displayRef', 'remote.%s.url', 'remote.%s.fetch', 'remote.%s.pushurl']

/** `%s` 填的是谁:配置菜单自己的对象,或当前分支 / 当前远端。 */
export function scopeOf(f: MenuFacts, menu: string): string | null {
  if (f.scope) return f.scope
  return menu.startsWith('magit-remote') ? curRemote(f) : f.c.branch
}

export interface Var {
  key: string
  global: boolean
  multi: boolean
  values: string[]
  choices: string[] | null
}
export function varOf(f: MenuFacts, menu: string, it: MenuItem): Var {
  const v = it.v ?? '', global = v.startsWith('global:')
  const key = v.replace(/^global:/, '').replace('%s', scopeOf(f, menu) ?? '')
  return {
    key, global, multi: VAR_MULTI.includes(v),
    values: (global ? f.global : f.local).get(normKey(key)) ?? [],
    choices: it.ch ?? (it.r === 'magit-list-remotes' ? f.c.remotes : null)
  }
}

const ON = 'transient-value', OFF = 'transient-inactive-value'
function varValue(f: MenuFacts, menu: string, it: MenuItem): Span[] {
  const v = varOf(f, menu, it)
  if (!v.choices) {
    if (!v.values.length) return [['unset', OFF]]
    if (v.multi && v.values.length > 1) return v.values.map((s): Span => [`\n     ${s}`, ON])
    return [[(v.multi ? v.values[0] : v.values.at(-1) ?? '').split('\n')[0], ON]]
  }
  const value = v.values.at(-1)
  const out: Span[] = [['[', OFF]]
  const all = value !== undefined && !v.choices.includes(value) ? [value, ...v.choices] : v.choices
  all.forEach((c, i) => {
    if (i) out.push(['|', OFF])
    out.push([c, c !== value ? OFF : v.choices?.includes(c) ? ON : 'font-lock-warning-face'])
  })
  const glob = f.global.get(normKey(v.key))?.at(-1)
  const fall = VAR_FALLBACK[it.v ?? ''], fallen = fall ? f.c.cfg(fall) : null
  const def = VAR_DEFAULT[it.v ?? '']
  const dim = value === undefined ? ON : OFF
  const last: Span | null = glob && !v.global ? [`global:${glob}`, value !== undefined ? OFF : v.choices.includes(glob) ? ON : 'font-lock-warning-face']
    : fallen ? [`${fall}:${fallen}`, dim] : def ? [`default:${def}`, dim] : null
  if (last) out.push(['|', OFF], last)
  out.push([']', OFF])
  return out
}

// ── 参数 ────────────────────────────────────────────────────────────────────────

/** 菜单上开着的东西:参数原文 → 值(开关的值是空串);files 单放。 */
export interface MenuValue {
  on: Map<string, string>
  files: string[]
}

/** 一张菜单里的全部条目,连同它们外面各层组的条件与层级。 */
function* items(m: Menu, f: MenuFacts | null, menu: string, level: number): Generator<MenuItem> {
  function* walk(g: MenuGroup): Generator<MenuItem> {
    if (f && !shown(f, menu, g, level)) return
    for (const c of g.cols ?? []) yield* walk(c)
    for (const it of g.items ?? []) if (it && (!f || visible(f, menu, it, level))) yield it
  }
  for (const g of m.groups) yield* walk(g)
}
const shown = (f: MenuFacts, menu: string, g: MenuGroup, level: number): boolean =>
  reach(g.l, level) && (!g.if || holds(f, menu, g.if))
const visible = (f: MenuFacts, menu: string, it: MenuItem, level: number): boolean =>
  reach(LEVELS.get(`${menu} ${it.c}`) ?? it.l, level) && (!it.if || holds(f, menu, it.if)) && (ONLY_IF[it.c]?.(f, menu) ?? true)

export const isInfix = (it: MenuItem): boolean => !!it.t
const choiceArg = (it: MenuItem, c: string): string => (it.a ?? '').replace('%s', c)

/** 参数表 → 菜单的值。认不出的参数丢掉(transient 也是)。 */
export function parseValue(menu: string, args: string[], files: string[] = []): MenuValue {
  const on = new Map<string, string>()
  const all = [...items(MENUS[menu], null, menu, 9)]
  for (const a of args) {
    const it = all.find((i) => (i.t === 'switch' && i.a === a) || (i.t === 'choice' && i.ch?.some((c) => choiceArg(i, c) === a)))
      ?? all.filter((i) => i.t === 'option' && i.a && a.startsWith(i.a) && (i.e || a !== i.a)).sort((p, q) => (q.a?.length ?? 0) - (p.a?.length ?? 0))[0]
    if (!it?.a) continue
    if (it.t === 'switch') on.set(it.a, '')
    else if (it.t === 'choice') on.set(it.a, it.ch?.find((c) => choiceArg(it, c) === a) ?? '')
    else if (!on.has(it.a)) on.set(it.a, a.slice(it.a.length))
  }
  return { on, files: all.some((i) => i.t === 'files') ? files : [] }
}

/** 菜单的值 → 参数表,按菜单里的顺序。看不见的开关不算数。 */
export function argsOf(menu: string, v: MenuValue, f: MenuFacts | null, level: number): string[] {
  const out: string[] = []
  for (const it of items(MENUS[menu], f, menu, level)) {
    const val = it.a === undefined ? undefined : v.on.get(it.a)
    if (val === undefined || it.t === 'files') continue
    const s = it.t === 'switch' ? it.a ?? '' : it.t === 'choice' ? choiceArg(it, val) : (it.a ?? '') + val
    if (!out.includes(s)) out.push(s)
  }
  return out
}

/** 菜单打开时哪些开着。log / diff 跟着当前这一屏走;`saved` 是人存过的那份。 */
export function initial(menu: string, buf: BufferReq, saved: string[] | null): MenuValue {
  const own = saved ?? MENUS[menu].value ?? []
  const log = buf.mode === 'log', diff = buf.mode === 'diff'
  const file = !isMagitMode(buf.mode) ? buf.files?.slice(0, 1) ?? [] : null
  switch (menu) {
    case 'magit-log': return parseValue(menu, (log ? buf.args : null) ?? own, file ?? (log ? buf.files : []))
    case 'magit-log-refresh': return parseValue(menu, (buf.mode === 'status' ? buf.logArgs : buf.args) ?? own, buf.files)
    case 'magit-diff': return parseValue(menu, (diff ? buf.args : null) ?? own, file ?? (diff ? buf.files : []))
    case 'magit-diff-refresh': return parseValue(menu, buf.args ?? own, buf.files)
    default: return parseValue(menu, own)
  }
}

/** 设一个参数(null = 关),并把与它互斥的关掉。 */
export function setArg(menu: string, v: MenuValue, it: MenuItem, val: string | null): MenuValue {
  const on = new Map(v.on), a = it.a ?? ''
  if (val === null) on.delete(a)
  else {
    on.set(a, val)
    const whole = it.t === 'choice' ? choiceArg(it, val) : a + val
    for (const rule of MENUS[menu].inc ?? []) {
      const hit = rule.includes(a) ? a : rule.includes(whole) ? whole : null
      if (!hit) continue
      for (const [k, w] of [...on]) if (k !== a && k !== hit && (rule.includes(k) || rule.includes(k + w))) on.delete(k)
    }
  }
  return { on, files: v.files }
}

/** 单选循环的下一个;转完一圈回到「都不要」。 */
export const nextChoice = (it: MenuItem, cur: string | undefined): string | null => {
  const ch = it.ch ?? []
  return cur === undefined ? ch[0] ?? null : ch[ch.indexOf(cur) + 1] ?? null
}

/** 给 git 变量挑下一个值:没设过取第一个,最后一个之后是删掉。 */
export const nextVar = (v: Var): string | null => {
  const ch = v.choices ?? [], cur = v.values.at(-1)
  return cur === undefined ? ch[0] ?? null : ch.includes(cur) ? ch[ch.indexOf(cur) + 1] ?? null : null
}

// ── 画 ─────────────────────────────────────────────────────────────────────────

export interface Entry {
  it: MenuItem
  /** 键,按组补齐过宽度。 */
  key: string
  d: Span[]
  /** 右边的值:参数包在括号里,变量直接跟着。 */
  val: Span[] | null
  on: boolean
  inapt: boolean
}
/** 空的一行(`null`)只在并排时占位。 */
export interface Col { head: Span[] | null; rows: (Entry | null)[] }
/** 一组:一列到底(`cols` 只有一列且 `wide` 假),或几列并排。 */
export interface Block { head: Span[] | null; cols: Col[]; side: boolean }

function entry(f: MenuFacts, menu: string, it: MenuItem, v: MenuValue): Entry {
  const cur = it.a === undefined ? undefined : v.on.get(it.a)
  let val: Span[] | null = null, d: Span[] = DESC[it.c]?.(f) ?? [it.d]
  const A = 'transient-argument', a = it.a ?? ''
  if (it.t === 'switch') val = [[a, cur === undefined ? 'transient-inactive-argument' : A]]
  else if (it.t === 'option') val = cur === undefined ? [[a, 'transient-inactive-argument']] : [[a, A], [cur, ON]]
  else if (it.t === 'files') val = v.files.length ? [[a + ' ', A], [v.files.map((p) => JSON.stringify(p)).join(' '), ON]] : [[a, 'transient-inactive-argument']]
  else if (it.t === 'choice') {
    const [p, q] = a.split('%s'), face = cur === undefined ? 'transient-inactive-argument' : A
    val = [[p, face], ['[', 'transient-delimiter']]
    it.ch?.forEach((c, i) => val?.push(...(i ? [['|', 'transient-delimiter'] as Span] : []), [c, c === cur ? ON : OFF]))
    val.push([']', 'transient-delimiter'], [q, face])
  } else if (it.v === 'upstream') {
    const b = scopeOf(f, menu)
    const one = (k: string): Span => {
      const s = f.c.cfg(`branch.${b}.${k}`)
      return s && f.c.cfg(`branch.${b}.remote`) && f.c.cfg(`branch.${b}.merge`) ? [s, A] : ['unset', 'transient-inactive-argument']
    }
    d = [`branch.${b}.merge `, one('merge'), `\n   branch.${b}.remote `, one('remote')]
  } else if (it.v) {
    d = [varOf(f, menu, it).key]
    val = varValue(f, menu, it)
  }
  return { it, key: it.p ?? it.k, d, val, on: cur !== undefined, inapt: !!INAPT[it.c]?.(f) || jumpInapt(f, it) }
}

const JUMP: Record<string, string | ((f: MenuFacts) => string)> = {
  'magit-jump-to-stashes': 'stashes', 'magit-jump-to-untracked': 'untracked', 'magit-jump-to-unstaged': 'unstaged',
  'magit-jump-to-staged': 'staged', 'magit-jump-to-revision-headers': 'headers', 'magit-jump-to-revision-message': 'commit-message',
  'magit-jump-to-revision-notes': 'notes', 'magit-jump-to-revision-diffstat': 'diffstat', 'magit-jump-to-revision-diff': 'file',
  'magit-jump-to-unpulled-from-upstream': 'unpulled ..@{upstream}', 'magit-jump-to-unpushed-to-upstream': 'unpushed @{upstream}..',
  'magit-jump-to-unpulled-from-pushremote': (f) => `unpulled ..${pushTargetOf(f.c)}`,
  'magit-jump-to-unpushed-to-pushremote': (f) => `unpushed ${pushTargetOf(f.c)}..`
}
const jumpInapt = (f: MenuFacts, it: MenuItem): boolean => {
  const t = JUMP[it.c]
  return !!t && !f.has.has(typeof t === 'string' ? t : t(f))
}

export function draw(menu: string, f: MenuFacts, v: MenuValue, level = DEFAULT_LEVEL): Block[] {
  const out: Block[] = []
  const col = (g: MenuGroup): Col => ({
    head: heading(f, menu, g),
    rows: (g.items ?? []).filter((it) => !it || visible(f, menu, it, level)).map((it) => it && entry(f, menu, it, v))
  })
  for (const g of MENUS[menu].groups) {
    if (!shown(f, menu, g, level)) continue
    // 条目全被层级藏掉的组,标题照样在 —— 和 magit 一样。
    const one = (c: Col): Block => ({ head: c.head, cols: [{ head: null, rows: c.rows }], side: false })
    if (!g.cols) { out.push(one(col(g))); continue }
    const cols = g.cols.filter((c) => shown(f, menu, c, level)).map(col)
    if (g.sub) out.push(...cols.map(one))
    else if (cols.length) out.push({ head: heading(f, menu, g), cols, side: true })
  }
  return out
}

/** 条目的整段文字(不含前导空格与键)。 */
export const entryTail = (e: Entry): Span[] =>
  !e.val ? e.d : e.it.v ? (spanText(e.val[0]).startsWith('\n') ? [...e.d, ...e.val] : [...e.d, ' ', ...e.val]) : [...e.d, ' (', ...e.val, ')']

const entryText = (e: Entry): string => ` ${e.key} ${lineText(entryTail(e))}`

export function menuText(blocks: Block[]): string {
  return blocks.map((b) => {
    let s = b.head ? lineText(b.head) + '\n' : ''
    if (!b.side) return s + b.cols[0].rows.map((e) => (e ? entryText(e) + '\n' : '')).join('')
    const cols = b.cols.map((c) => [...(c.head ? [lineText(c.head)] : []), ...c.rows.map((e) => (e ? entryText(e) : ''))])
    const wide = cols.map((c) => Math.max(...c.map((l) => l.length)) + 2)
    for (let r = 0; r < Math.max(...cols.map((c) => c.length)); r++) {
      s += cols.map((c, i) => (i === cols.length - 1 ? c[r] ?? '' : (c[r] ?? '').padEnd(wide[i]))).join('').trimEnd() + '\n'
    }
    return s
  }).join('\n')
}
