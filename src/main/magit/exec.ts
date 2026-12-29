// 跑命令层拼出来的 git。校验在 shared/magit/policy.ts;这里管:在哪个目录跑、带什么环境、
// git 要人写字时怎么把文件递给界面、几样 git 做不了的盘上动作。MAIN PROCESS ONLY.
import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, statSync, unlinkSync, existsSync } from 'node:fs'
import { posix } from 'node:path'
import { gitHostFor, hookedTimeout, run, withRepoRoute } from '../git-run'
import { gitExists, gitReadFile, gitReaddir, gitUnlink, gitWriteFile } from '../git-fs'
import { shQuote } from '../git-seq-editor'
import { GLOBAL_ARGS, type GitIo } from '../../shared/magit/ctx'
import type { FsOp, GitOut, RunOpts, Todo } from '../../shared/magit/cx'
import { bare, checkArgv, gitKind, wantsEditor } from '../../shared/magit/policy'
import type { EditAsk, RunRes } from '../../shared/magit/wire'

export interface Repo { root: string; gitDir: string }
// 惰性:它背后是 registry → driver → Agent SDK 整条链,而多数项目在本机。
const loadRemoteFs = async (): Promise<(typeof import('../harness/remote-fs'))['remoteFs']> => (await import('../harness/remote-fs')).remoteFs
const FAIL = (err: string): GitOut => ({ ok: false, code: -1, out: '', err })

// ── 只读 ──────────────────────────────────────────────────────────────────────

export function repoIo(root: string): GitIo {
  return {
    root,
    async read(args, opts) {
      const r = await run(['--no-optional-locks', ...args], { cwd: root, class: 'read-heavy', expectFailure: true, ...(opts?.stdin === undefined ? {} : { stdin: opts.stdin }) })
      return r.ok || (r.code !== null && opts?.okCodes?.includes(r.code)) ? r.stdout : null
    },
    file: gitReadFile,
    list: gitReaddir
  }
}

export async function repoOf(root: string): Promise<Repo | null> {
  const d = (await repoIo(root).read(['rev-parse', '--absolute-git-dir']))?.trim()
  return d ? { root, gitDir: d } : null
}

/** 界面能读的文件:仓库里的和 .git 里的。 */
export const readable = (r: Repo, p: string): boolean => inside(r.root, p) || inside(r.gitDir, p)
export const inside = (dir: string, p: string): boolean => {
  const a = posix.normalize(p), d = posix.normalize(dir).replace(/\/+$/, '')
  return !p.includes('\0') && (a === d || a.startsWith(`${d}/`))
}

// ── 换目录 ────────────────────────────────────────────────────────────────────

/** 这次开着的应用里刚 clone / init 出来的目录。 */
const made = new Set<string>()

/** 只许:仓库里面、它的 worktree、刚建出来的。 */
export async function resolveDir(repo: Repo, dir: string): Promise<string | null> {
  const abs = posix.resolve(repo.root, dir).replace(/\/+$/, '') || '/'
  if (inside(repo.root, abs) || made.has(abs)) return abs
  const trees = (await repoIo(repo.root).read(['worktree', 'list', '--porcelain'])) ?? ''
  for (const l of trees.split('\n')) if (l.startsWith('worktree ') && inside(l.slice(9), abs)) return abs
  return null
}

// ── git 要人写字 ──────────────────────────────────────────────────────────────
//
// GIT_EDITOR 指向一段 sh:把 git 给的文件路径写成 `<会话>.<pid>.req`,然后等 `.ok` / `.no`。
// 主进程看见 `.req` 就把文件内容递给界面。全程只靠 gitDir 里的几个文件,所以远程仓库也走得通。

const EDIT_SH = `#!/bin/sh
# Selena 写的:git 要编辑文件时,把路径交给 Selena,等它编辑完。每次用都会重写,手改会被覆盖。
b="$1"; f="$2"
case "$f" in /*) ;; *) f="$PWD/$f" ;; esac
n="$b.$$"
printf '%s' "$f" > "$n.tmp" && mv "$n.tmp" "$n.req" || exit 1
while [ -f "$b.live" ]; do
  if [ -f "$n.ok" ]; then rm -f "$n.ok"; exit 0; fi
  if [ -f "$n.no" ]; then rm -f "$n.no"; echo 'Canceled by user' >&2; exit 1; fi
  sleep 0.1
done
exit 1
`
const DAY = 24 * 3600_000

interface Session {
  id: string
  root: string
  base: string
  dir: string
  argv: string[]
  host: string | null
  done: Promise<GitOut>
  over: boolean
  todo?: Todo
  /** 递出去、还没收回来的那一份。 */
  asked: (EditAsk & { file: string; req: string }) | null
}
const sessions = new Map<string, Session>()
const swept = new Set<string>()

const tick = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function openSession(repo: Repo, argv: string[], todo?: Todo): Promise<{ s: Session; editor: string } | null> {
  const dir = `${repo.gitDir}/selena-magit`, id = randomUUID()
  if (!swept.has(dir)) {
    // 上次没收干净的(应用被杀了):`.live` 一没,那边还挂着的 git 就会自己放弃。
    swept.add(dir)
    for (const f of await gitReaddir(dir)) if (f !== 'edit.sh') await gitUnlink(`${dir}/${f}`)
  }
  const base = `${dir}/${id}`
  if (!(await gitWriteFile(`${dir}/edit.sh`, EDIT_SH)) || !(await gitWriteFile(`${base}.live`, ''))) return null
  const s: Session = { id, root: repo.root, base, dir, argv, host: gitHostFor(repo.gitDir), done: Promise.resolve(FAIL('')), over: false, asked: null, ...(todo ? { todo } : {}) }
  sessions.set(id, s)
  return { s, editor: `sh ${shQuote(`${dir}/edit.sh`)} ${shQuote(base)}` }
}

/** 照 `Todo` 改变基清单。只动指令行,注释原样。 */
export function editTodo(text: string, t: Todo): string {
  if (t.act === 'keep') return text
  const l = text.split('\n')
  if (t.act === 'drop') return l.filter((x) => { const m = /^pick ([0-9a-f]+)/.exec(x); return !m || !t.hashes.some((h) => h.startsWith(m[1]) || m[1].startsWith(h)) }).join('\n')
  const i = l.findIndex((x) => /^pick /.test(x))
  if (i >= 0) l[i] = t.act === 'remove' ? 'noop' : l[i].replace(/^pick/, t.act)
  return l.join('\n')
}

/** 等到 git 结束,或者它又要人写字。 */
async function step(s: Session): Promise<RunRes> {
  for (;;) {
    if (s.over) { const r = await s.done; await close(s); return { done: r } }
    const req = (await gitReaddir(s.dir)).find((f) => f.startsWith(`${s.id}.`) && f.endsWith('.req'))
    if (req) {
      const file = (await gitReadFile(`${s.dir}/${req}`)) ?? '', text = await gitReadFile(file)
      const base = req.slice(0, -4), name = posix.basename(file)
      await gitUnlink(`${s.dir}/${req}`)
      if (text === null) { await gitWriteFile(`${s.dir}/${base}.no`, ''); continue }
      if (s.todo && name === 'git-rebase-todo') {
        await gitWriteFile(file, editTodo(text, s.todo))
        await gitWriteFile(`${s.dir}/${base}.ok`, '')
        delete s.todo
        continue
      }
      s.asked = { id: s.id, name, text, argv: s.argv, file, req: base }
      return { edit: { id: s.id, name, text, argv: s.argv } }
    }
    await Promise.race([s.done, tick(s.host ? 300 : 60)])
  }
}

async function close(s: Session): Promise<void> {
  sessions.delete(s.id)
  for (const f of await gitReaddir(s.dir)) if (f.startsWith(`${s.id}.`)) await gitUnlink(`${s.dir}/${f}`)
}

const execLines = (t: string): string[] => t.split('\n').map((l) => l.trim()).filter((l) => /^(?:x|exec)(?:\s|$)/.test(l))

/** 界面写完了(null = 放弃)。变基清单里不许多出 exec 行 —— 那等于让界面跑任意 shell。 */
export async function finishEdit(root: string, id: string, text: string | null): Promise<RunRes> {
  const s = sessions.get(id)
  if (!s || s.root !== root || !s.asked) return { done: FAIL('This edit is no longer pending') }
  const a = s.asked
  if (text !== null && a.name === 'git-rebase-todo') {
    const had = execLines(a.text)
    if (execLines(text).some((l) => !had.includes(l))) {
      const r = await finishEdit(root, id, null)
      return 'edit' in r ? r : { done: FAIL('Running shell commands from a rebase is disabled in Selena') }
    }
  }
  if (text !== null && !(await gitWriteFile(a.file, text))) return { done: FAIL(`Cannot write ${a.file}`) }
  s.asked = null
  await gitWriteFile(`${s.dir}/${a.req}.${text === null ? 'no' : 'ok'}`, '')
  return step(s)
}
export const pendingEdits = (root: string): EditAsk[] =>
  [...sessions.values()].filter((s) => s.root === root && s.asked).map(({ asked: a }) => ({ id: a!.id, name: a!.name, text: a!.text, argv: a!.argv }))

/** 应用要退了:没写完的一律当放弃,别留下一条永远等着的 git。 */
export function abandonEdits(): void {
  for (const s of sessions.values()) if (!s.host) try { unlinkSync(`${s.base}.live`) } catch { /* 已经没了 */ }
}

// ── 命令记录(`$`)──────────────────────────────────────────────────────────────

export interface Proc { id: number; dir: string; argv: string[]; code: number | null; out: string; stop?: () => void }
const procs = new Map<string, Proc[]>()
let procId = 0
export const procLog = (root: string): Proc[] => procs.get(root) ?? []
/** 结束一条还在跑的。交给远端节点跑的停不了 —— 给 false。 */
export function killProc(root: string, id: number): boolean { const p = procLog(root).find((x) => x.id === id); if (!p?.stop || p.code !== null) return false; p.stop(); return true }

// ── 跑 ────────────────────────────────────────────────────────────────────────

const HOOKS: Record<string, string[]> = {
  commit: ['pre-commit', 'commit-msg', 'prepare-commit-msg', 'post-commit'], merge: ['pre-merge-commit', 'commit-msg', 'post-merge'], push: ['pre-push'],
  rebase: ['pre-rebase', 'pre-commit', 'post-rewrite'], checkout: ['post-checkout'], pull: ['post-merge', 'pre-rebase'], am: ['applypatch-msg', 'pre-applypatch']
}
/** 自己就要跑很久的。 */
const SLOW = new Set(['clone', 'submodule', 'subtree', 'filter-branch', 'fetch', 'pull', 'push'])

export async function runGit(repo: Repo, argv: string[], o: RunOpts): Promise<RunRes> {
  const why = checkArgv(argv)
  if (why) return { done: FAIL(why) }
  if (o.index !== undefined && !/^[\w-]+$/.test(o.index)) return { done: FAIL('bad index name') }
  if (o.date !== undefined && !/^[\w\d @:+-]+$/.test(o.date)) return { done: FAIL('bad date') }
  const cwd = o.dir === undefined ? repo.root : await resolveDir(repo, o.dir)
  if (!cwd) return { done: FAIL(`${o.dir} is outside of this repository`) }

  const sub = argv[0], kind = gitKind(argv), log: Proc = { id: ++procId, dir: cwd, argv, code: null, out: '' }
  const list = procs.get(repo.root) ?? []
  procs.set(repo.root, list)
  // magit-process-log-max = 32,只留最近这些。
  list.push(log)
  if (list.length > 32) list.splice(0, list.length - 32)

  const human = !o.noedit && wantsEditor(argv)
  const env = { ...(o.index ? { GIT_INDEX_FILE: `${repo.gitDir}/magit-index-${o.index}` } : {}), ...(o.date ? { GIT_COMMITTER_DATE: o.date } : {}), ...(sub === 'filter-branch' ? { FILTER_BRANCH_SQUELCH_WARNING: '1' } : {}) }
  const full = [...GLOBAL_ARGS, ...(o.nosign ? ['-c', 'commit.gpgsign=false'] : []), ...argv]
  const net = kind === 'net'
  const exec = async (editor?: string): Promise<GitOut> => {
    const base = await hookedTimeout(net ? 'net' : kind === 'read' ? 'read-heavy' : 'write', cwd, HOOKS[sub] ?? [])
    const go = (): ReturnType<typeof run> => run(full, {
      cwd,
      // 等人写字的不排进写队列:一篇提交说明写十分钟,不该把别处的暂存也堵十分钟。
      class: editor ? 'read-heavy' : net ? 'net' : kind === 'read' ? 'read-heavy' : 'write',
      env: net ? 'net-no-edit' : 'no-edit',
      timeoutMs: editor ? DAY : SLOW.has(sub) ? Math.max(base, 600_000) : Math.max(base, 60_000),
      ...(o.quiet ? { expectFailure: true } : {}),
      onStart: (stop) => { log.stop = stop },
      ...(o.stdin === undefined ? {} : { stdin: o.stdin }),
      ...(editor ? { sequenceEditor: editor } : {}),
      extraEnv: { ...env, ...(editor ? { GIT_EDITOR: editor } : {}) }
    })
    const r = cwd === repo.root || inside(repo.root, cwd) ? await go() : await withRepoRoute(cwd, gitHostFor(repo.root), go)
    const out: GitOut = { ok: r.ok, code: r.code ?? -1, out: r.stdout, err: r.timedOut ? `git ${sub} timed out after ${Math.round(r.ms / 1000)}s` : r.stderr }
    log.code = out.code
    delete log.stop
    log.out = [r.stdout, r.stderr].filter(Boolean).join('')
    if (out.ok && (sub === 'clone' || sub === 'init')) made.add(posix.resolve(cwd, argv.at(-1) ?? '').replace(/\/+$/, ''))
    return out
  }
  if (!human && !o.todo) return { done: await exec() }

  const opened = await openSession(repo, argv, o.todo)
  if (!opened) return { done: FAIL(`Cannot write to ${repo.gitDir}`) }
  const { s, editor } = opened
  s.done = exec(editor).catch((e: unknown) => FAIL(String(e))).finally(() => { s.over = true })
  return step(s)
}

// ── git 做不了的 ──────────────────────────────────────────────────────────────

export interface FsDeps { trash(abs: string): Promise<boolean> }
type FsRes = { ok: boolean; out?: string; error?: string }
const no = (error: string): FsRes => ({ ok: false, error })

export async function runFs(repo: Repo, op: FsOp, deps: FsDeps): Promise<FsRes> {
  const abs = (p: string): string => posix.resolve(repo.root, p)
  const host = gitHostFor(repo.root)
  const inTree = (p: string): boolean => inside(repo.root, abs(p)) && abs(p) !== repo.root && !inside(`${repo.root}/.git`, abs(p))
  const rel = (p: string): string => posix.relative(repo.root, abs(p))
  /** 路径中间隔着软链就不碰:字面上在仓库里,实际会写到外面去。远端也一样问得到。 */
  const linked = async (...ps: string[]): Promise<boolean> => {
    const l = ps.map(rel).filter((p) => p && !p.startsWith('..'))
    if (!l.length) return false
    const r = await run(['check-ignore', '-z', '--stdin'], { cwd: repo.root, class: 'read-heavy', expectFailure: true, stdin: l.join('\0') + '\0' })
    return /beyond a symbolic link/.test(r.stderr)
  }
  const touched = op.op === 'trash' ? op.files : op.op === 'write' || op.op === 'mkdir' ? [op.path] : op.op === 'mv' ? [op.from, op.to] : op.op === 'append' && typeof op.where === 'object' ? [`${op.where.sub}/.gitignore`] : []
  if (touched.length && (await linked(...touched))) return no('Refusing to write through a symbolic link')
  switch (op.op) {
    case 'trash': {
      const trees = ((await repoIo(repo.root).read(['worktree', 'list', '--porcelain'])) ?? '').split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9))
      const bad = op.files.find((f) => !(inTree(f) || trees.slice(1).includes(abs(f)) || (inside(`${repo.gitDir}/modules`, abs(f)) && abs(f) !== `${repo.gitDir}/modules`)))
      if (bad !== undefined) return no(`Refusing to trash ${bad}: it is outside of this repository`)
      for (const f of op.files) {
        const ok = host ? ((await (await loadRemoteFs())(host, { op: 'fs.trash', root: repo.root, path: rel(f) }))?.ok ?? false) : await deps.trash(abs(f))
        if (!ok) return no(`Cannot move ${f} to the trash`)
      }
      return { ok: true }
    }
    case 'append': {
      const w = op.where
      let file: string
      if (w === 'top') file = `${repo.root}/.gitignore`
      else if (w === 'gitdir') file = `${(await repoIo(repo.root).read(['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude']))?.trim() || `${repo.gitDir}/info/exclude`}`
      else if (w === 'system') {
        const c = (await repoIo(repo.root).read(['config', '--type=path', '--get', 'core.excludesFile']))?.trim()
        if (!c) return no('Variable `core.excludesFile\' is not set')
        file = c
      } else {
        const d = abs(w.sub)
        if (!inside(repo.root, d)) return no(`${w.sub} is outside of this repository`)
        file = `${d}/.gitignore`
      }
      const old = (await gitReadFile(file)) ?? ''
      const ok = await gitWriteFile(file, `${old}${old && !old.endsWith('\n') ? '\n' : ''}${op.line}\n`)
      return ok ? { ok: true, out: file } : no(`Cannot write ${file}`)
    }
    case 'write':
      if (!inTree(op.path)) return no(`${op.path} is outside of this repository`)
      return (await gitWriteFile(abs(op.path), op.text)) ? { ok: true, out: abs(op.path) } : no(`Cannot write ${op.path}`)
    case 'mv': {
      if (!inTree(op.from) || !inTree(op.to)) return no('Both names have to be inside of this repository')
      if (await gitExists(abs(op.to))) return no(`${op.to} already exists`)
      if (host) { const r = await (await loadRemoteFs())(host, { op: 'fs.rename', root: repo.root, from: rel(op.from), to: rel(op.to) }); return r?.ok ? { ok: true } : no(r?.error || `Cannot rename ${op.from}`) }
      try { renameSync(abs(op.from), abs(op.to)); return { ok: true } } catch (e) { return no((e as Error).message) }
    }
    case 'mkdir': {
      if (!inTree(op.path)) return no(`${op.path} is outside of this repository`)
      if (host) { if (await gitExists(abs(op.path))) return { ok: true }; const r = await (await loadRemoteFs())(host, { op: 'fs.create', root: repo.root, path: rel(op.path), isDir: true }); return r?.ok ? { ok: true } : no(r?.error || `Cannot create ${op.path}`) }
      try { mkdirSync(abs(op.path), { recursive: true }); return { ok: true } } catch (e) { return no((e as Error).message) }
    }
    case 'exists': {
      const p = abs(op.path)
      if (host) { const st = await (await loadRemoteFs())(host, { op: 'raw.stat', path: p }); return st?.exists ? { ok: true, out: st.file ? 'file' : 'dir' } : { ok: false } }
      if (!existsSync(p)) return { ok: false }
      return { ok: true, out: statSync(p).isFile() ? 'file' : 'dir' }
    }
    case 'move-reflog': {
      if (![op.from, op.to].every((r) => /^refs\/[^\0]+$/.test(r) && !r.split('/').includes('..'))) return no('bad ref name')
      const from = `${repo.gitDir}/logs/${op.from}`, text = await gitReadFile(from)
      if (text === null) return { ok: false }
      if (!(await gitWriteFile(`${repo.gitDir}/logs/${op.to}`, text))) return no('Cannot move the reflog')
      await gitUnlink(from)
      return { ok: true }
    }
    case 'drop-index':
      if (!/^[\w-]+$/.test(op.index)) return no('bad index name')
      return { ok: await gitUnlink(`${repo.gitDir}/magit-index-${op.index}`) }
    case 'bisect-output': {
      const f = `${repo.gitDir}/BISECT_CMD_OUTPUT`
      return { ok: op.text === null ? await gitUnlink(f) : await gitWriteFile(f, op.text) }
    }
  }
}

/** 界面要的只读 git。 */
export async function readGit(root: string, argv: string[], opts: { stdin?: string; okCodes?: number[] }): Promise<string | null> {
  const b = bare(argv)
  const why = checkArgv(b, true)
  if (why) { console.warn(`[magit] ${why}`); return null }
  return repoIo(root).read(b === argv ? argv : [...GLOBAL_ARGS, ...b], opts)
}
