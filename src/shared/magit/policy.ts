// 哪些 git 放行。渲染层能拼出任意 argv,所以主进程对每一条都过这张表:没写到的一律不放。
// 选项来自两处:菜单里有的(从 MENUS 自动取)+ 命令层自己会加的(EXTRA 手写)。
//
// 记号:`--x` 只认这一个词;`--x=` / `-U*` 认这个开头;`-m ` (带空格)后面一个词是它的值,不再当选项看。
import type { BufferReq } from './buffer'
import { GLOBAL_ARGS } from './ctx'
import { MENUS } from './spec.gen'

export type GitKind = 'read' | 'write' | 'net'

/** 菜单里有、但能带出「执行任意命令」的:不放。 */
const NEVER = new Set(['--exec=', '--template=', '++header'])

const FROM: Record<string, string[]> = {
  am: ['magit-am'], apply: ['magit-patch-apply'], bisect: ['magit-bisect'], blame: ['magit-blame'], branch: ['magit-branch', 'magit-show-refs'],
  bundle: ['magit-bundle-create'], checkout: ['magit-branch'], 'cherry-pick': ['magit-cherry-pick'], clone: ['magit-clone'], commit: ['magit-commit'],
  absorb: ['magit-commit-absorb'], autofixup: ['magit-commit-autofixup'], diff: ['magit-diff'], show: ['magit-diff'], stash: ['magit-stash', 'magit-stash-push'],
  fetch: ['magit-fetch', 'magit-fetch-modules'], log: ['magit-log'], merge: ['magit-merge'], notes: ['magit-notes'], 'format-patch': ['magit-patch-create'],
  pull: ['magit-pull'], push: ['magit-push'], rebase: ['magit-rebase'], remote: ['magit-remote'], revert: ['magit-revert'], shortlog: ['magit-shortlog'],
  'for-each-ref': ['magit-show-refs'], tag: ['magit-tag', 'magit-show-refs'], 'sparse-checkout': ['magit-sparse-checkout'], submodule: ['magit-submodule'],
  subtree: ['magit-subtree-export', 'magit-subtree-import'], reflog: ['magit-log'], cherry: []
}

/** 子命令 → [种类, 另外放行的选项]。表里没有的子命令不跑。 */
const EXTRA: Record<string, [GitKind, string]> = {
  // 只读
  blame: ['read', '--porcelain|--incremental|--reverse|-L '],
  'cat-file': ['read', '-t|-e|-p'],
  cherry: ['read', '-v|--abbrev'],
  describe: ['read', '--long|--tags|--contains|--abbrev=|--exact-match'],
  diff: ['read', '--cached|--merge-base|--no-index|--name-only|--name-status|--numstat|--quiet|--binary|--raw|--diff-filter=|--ignore-submodules|--ita-visible-in-index|--no-prefix|-p|-z|-R|-M|-U*|--stat|--submodule=|--no-ext-diff|--ours|--theirs|--base|--ignore-blank-lines|--ignore-cr-at-eol|--ignore-space-at-eol'],
  'diff-tree': ['read', '--quiet|--name-only|--name-status|--no-commit-id|-r|-z|-u|--root|-M'],
  'diff-files': ['read', '--diff-filter=|--raw|--name-only|--quiet|-z'],
  'diff-index': ['read', '--name-only|--cached|--quiet|-z'],
  'for-each-ref': ['read', '--format=|--points-at |--contains |--contains=|--merged |--merged=|--no-merged=|--sort=|--count='],
  log: ['read', '-1|-2|-z|--format=|--no-walk|--name-only|--name-status|--all|--branches|--branches=|--tags|--tags=|--remotes|--remotes=|--max-parents=0|--no-show-signature|-M|-p|--decorate=|--not|-n |--diff-filter=|--reflog|--walk-reflogs|--merges|--boundary|--left-right|--cherry-mark|--date='],
  'ls-files': ['read', '--cached|--others|--ignored|--exclude-standard|--directory|--no-empty-directory|--unmerged|--stage|--modified|--deleted|--full-name|--error-unmatch|--other|-z|-t|-v|-u|-s'],
  'ls-tree': ['read', '-r|-z|-t|-d|--name-only|--full-tree'],
  'merge-base': ['read', '--is-ancestor|--octopus|--fork-point|--all'],
  'name-rev': ['read', '--name-only|--no-undefined|--refs='],
  'rev-list': ['read', '--count|--left-right|--no-walk|--parents|--merges|--max-parents=0|--first-parent|--reverse|--all|--branches|--remotes|--tags|--not|-1|-n |--ancestry-path|--topo-order'],
  'rev-parse': ['read', '--verify|--short|--short=|--abbrev-ref|--absolute-git-dir|--git-dir|--git-path |--show-toplevel|--show-prefix|--show-cdup|--symbolic-full-name|--is-bare-repository|--is-inside-work-tree|--show-superproject-working-tree|-q'],
  show: ['read', '--format=|--no-patch|-s|-p|--name-only|-z|--cc|--no-prefix'],
  shortlog: ['read', ''],
  status: ['read', '-z|--porcelain|--porcelain=|--untracked-files=|--ignore-submodules=|--ignored'],
  'symbolic-ref': ['read', '--short|-q'],
  var: ['read', ''],
  reflog: ['read', '--format=|--date='],
  // 动仓库
  absorb: ['write', '-b |-h'],
  add: ['write', '-u|--all|--force|--intent-to-add'],
  am: ['write', '--abort|--continue|--skip'],
  apply: ['write', '-|--cached|--index|--reverse|--reject|--3way|--ignore-space-change|-p0|-C*'],
  autofixup: ['write', '-h'],
  bisect: ['write', ''],
  branch: ['write', '-D|-d|-m|-M|-r|-a|--list|--set-upstream-to |--set-upstream-to=|--unset-upstream|--format=|--no-track|--track|--contains |--merged |--edit-description'],
  bundle: ['write', ''],
  checkout: ['write', '-b |-B |--orphan |--detach|--merge|--ours|--theirs|--conflict='],
  'checkout-index': ['write', '--all|--force'],
  'cherry-pick': ['write', '--abort|--continue|--skip|--no-commit|--no-edit'],
  clean: ['write', '--force|-d|-x|-n'],
  commit: ['write', '-m |--amend|--no-edit|--edit|--only|--fixup=|--squash=|--no-gpg-sign|--quiet'],
  'commit-tree': ['write', '--no-gpg-sign|--gpg-sign=|-m |-p '],
  config: ['write', '--get|--get-all|--get-regexp|--list|--show-scope|--name-only|--unset|--unset-all|--replace-all|--add|--global|--local|--type=bool|-z|--type=|-f '],
  'filter-branch': ['write', '--force|--env-filter |--commit-filter '],
  'format-patch': ['write', ''],
  init: ['write', ''],
  merge: ['write', '--abort|--continue|--no-commit|--no-edit|--edit|--squash|-m '],
  'merge-tree': ['read', ''],
  mergetool: ['read', '--tool-help'],
  mv: ['write', ''],
  notes: ['write', '--abort|--commit|--ref '],
  'read-tree': ['write', '--reset|-i|-m|-u'],
  rebase: ['write', '-i|--root|--onto |--abort|--continue|--skip|--edit-todo|--rebase-merges|--no-autosquash'],
  'request-pull': ['read', '-p'],
  reset: ['write', '--hard|--soft|--mixed|--keep|--merge|-q'],
  revert: ['write', '--abort|--continue|--skip|--no-commit'],
  rm: ['write', '--cached|--force|-r'],
  'sparse-checkout': ['write', '--cone'],
  stash: ['write', '-m |--index|--format=|-z|-p|--include-untracked|--stat|--name-only|--no-ext-diff'],
  tag: ['write', '-d|-m |--list|-n|-l'],
  'update-index': ['write', '--add|--remove|-z|--stdin|--assume-unchanged|--no-assume-unchanged|--skip-worktree|--no-skip-worktree|--refresh'],
  'update-ref': ['write', '-d|-m |--create-reflog'],
  'when-merged': ['read', '-c|--abbrev=|-h'],
  worktree: ['write', '-b |--porcelain|-z|--force|--detach'],
  'write-tree': ['write', ''],
  // 要连网
  clone: ['net', '--bare|--mirror|--no-checkout|--depth='],
  fetch: ['net', '--all|--recurse-submodules|--unshallow|--jobs='],
  'ls-remote': ['net', '--heads|--tags|--symref'],
  pull: ['net', ''],
  push: ['net', '-v|--delete'],
  remote: ['write', '-v|--prune|--delete|--auto|-d|-f|--push|--add'],
  submodule: ['write', '--init|--name |--quiet|--cached'],
  subtree: ['write', '']
}

/** 带二级子命令的:第二个词只认这些。 */
const VERBS: Record<string, string[]> = {
  bundle: ['create', 'list-heads', 'verify'],
  notes: ['add', 'edit', 'remove', 'merge', 'prune', 'show', 'list', 'copy', 'append'],
  reflog: ['show', '--format=', 'exists'],
  remote: ['add', 'prune', 'rename', 'rm', 'set-head', 'set-url', 'update', '-v'],
  'sparse-checkout': ['add', 'disable', 'init', 'list', 'reapply', 'set'],
  stash: ['push', 'pop', 'apply', 'drop', 'branch', 'list', 'show', 'store', 'create'],
  submodule: ['add', 'absorbgitdirs', 'deinit', 'init', 'sync', 'update', 'status', 'summary'],
  subtree: ['add', 'merge', 'pull', 'push', 'split'],
  worktree: ['add', 'move', 'remove', 'prune', 'list', 'lock', 'unlock']
}

interface Allowed { exact: Set<string>; prefix: string[]; value: Set<string> }
const cache = new Map<string, Allowed>()

function fromMenus(sub: string): string[] {
  const out: string[] = []
  const walk = (x: unknown): void => {
    if (Array.isArray(x)) x.forEach(walk)
    else if (x && typeof x === 'object') {
      const i = x as { t?: string; a?: string; ch?: string[] }
      if (i.a && i.t !== 'var' && i.t !== 'files' && !NEVER.has(i.a)) {
        if (i.t === 'choice') for (const c of i.ch ?? []) out.push(i.a.replace('%s', c))
        // 策略名会变成要运行的程序名(git-merge-<名字>),只认菜单列出来的。
        else if (i.a === '--strategy=') for (const c of i.ch ?? []) out.push(i.a + c)
        else if (i.t === 'option') out.push(i.a.endsWith('=') ? i.a : `${i.a}*`)
        else out.push(i.a)
      }
      Object.values(x).forEach(walk)
    }
  }
  for (const m of FROM[sub] ?? []) walk(MENUS[m])
  return out
}

function allowed(sub: string): Allowed {
  let a = cache.get(sub)
  if (!a) {
    a = { exact: new Set(), prefix: [], value: new Set() }
    for (const o of [...fromMenus(sub), ...EXTRA[sub][1].split('|')]) {
      if (!o) continue
      if (o.endsWith(' ')) a.value.add(o.trim())
      else if (o.endsWith('*')) a.prefix.push(o.slice(0, -1))
      else if (o.endsWith('=')) a.prefix.push(o)
      else a.exact.add(o)
    }
    cache.set(sub, a)
  }
  return a
}

/** 能写的配置键:分支 / 远端的那几样 + 菜单里摆出来的变量。`core.editor`、`alias.*`、`filter.*` 之类会执行命令的都不在。 */
const KEYS = [
  /^branch\..+\.(remote|merge|rebase|pushremote|description)$/, /^branch\.autosetup(merge|rebase)$/,
  /^remote\..+\.(url|pushurl|fetch|push|tagopt)$/, /^remote\.pushdefault$/, /^pull\.rebase$/, /^push\.default$/,
  /^(core\.notesref|notes\.displayref)$/, /^merge\.(guitool|tool)$/, /^mergetool\.(hideresolved|keepbackup|keeptemporaries|writetotemp)$/,
  /^submodule\..+\.(url|active|update|branch)$/, /^magit\.[a-z]+$/
]
export const configWritable = (key: string): boolean => {
  const i = key.indexOf('.'), j = key.lastIndexOf('.')
  const k = key.slice(0, i).toLowerCase() + key.slice(i, j) + key.slice(j).toLowerCase()
  return !/[\0\n]/.test(key) && KEYS.some((r) => r.test(i === j ? k.toLowerCase() : k))
}

/** git 见到第一个不带 `-` 的词就不再认选项,后面全是键和值(`remote.x.tagOpt --no-tags`)。 */
function configSplit(rest: string[]): { flags: string[]; words: string[] } {
  let i = 0
  while (i < rest.length && rest[i].startsWith('-')) i += rest[i] === '-f' ? 2 : 1
  return { flags: rest.slice(0, i), words: rest.slice(i) }
}
/** `git config <键>` 光一个键也是读。 */
function configReads(rest: string[]): boolean {
  const { flags, words } = configSplit(rest)
  return flags.some((a) => ['--get', '--get-all', '--get-regexp', '--list'].includes(a)) || (!flags.some((a) => /^--(unset|replace|add)/.test(a)) && words.length < 2)
}

function checkConfig(rest: string[]): string | null {
  const { flags, words } = configSplit(rest)
  if (flags.includes('-f') && flags[flags.indexOf('-f') + 1] !== '.gitmodules') return 'only .gitmodules may be read with -f'
  if (configReads(rest)) return null
  if (flags.includes('-f')) return 'cannot write another config file'
  return words[0] && configWritable(words[0]) ? null : `config key not allowed: ${words[0] ?? ''}`
}

const ENV_FILTER = /^case \$GIT_COMMIT in (?:[0-9a-f]{40,64}\) export GIT_AUTHOR_DATE="[-+: \d]+"; export GIT_COMMITTER_DATE="[-+: \d]+";;\s*)+\nesac$/
const COMMIT_FILTER = /^git commit-tree --gpg-sign=[\w@.+-]* "\$@";?$/

/** 不放行就回一句为什么;放行回 null。`readonly` = 只许看。 */
export function checkArgv(argv: string[], readonly = false): string | null {
  const [sub, ...rest] = argv
  if (!argv.every((a) => typeof a === 'string') || argv.length > 20_000) return 'bad arguments'
  if (argv.some((a) => a.includes('\0'))) return 'NUL in arguments'
  if (!sub || !Object.hasOwn(EXTRA, sub)) return `git ${sub ?? ''} is not allowed`
  if (argv.some((a) => /(^|[=:+])ext::/.test(a))) return 'ext:: transport is not allowed'
  if (readonly && gitKind(argv) !== 'read') return `git ${sub} is not read-only`
  const ok = allowed(sub), verbs = VERBS[sub]
  if (verbs && rest.length && !verbs.some((v) => (v.endsWith('=') ? rest[0].startsWith(v) : v === rest[0])) && !(['notes', 'stash'].includes(sub) && rest[0].startsWith('--ref='))) return `git ${sub} ${rest[0]} is not allowed`
  if (sub === 'bisect' && ['run', 'visualize', 'view', 'replay'].includes(rest[0])) return `git bisect ${rest[0]} is not allowed`
  if (sub === 'mergetool' && (rest.length !== 1 || rest[0] !== '--tool-help')) return 'git mergetool is not allowed'
  if (sub === 'config') { const why = checkConfig(rest); if (why) return why }
  if (sub === 'filter-branch') {
    const v = (f: string): string => rest[rest.indexOf(f) + 1] ?? ''
    if (!ENV_FILTER.test(v('--env-filter')) || (rest.includes('--commit-filter') && !COMMIT_FILTER.test(v('--commit-filter')))) return 'filter is not allowed'
  }
  const end = sub === 'config' ? configSplit(rest).flags.length : rest.length
  for (let i = 0; i < end; i++) {
    const a = rest[i]
    if (a === '--') {
      const paths = rest.slice(i + 1)
      if (rest.includes('--no-index') && paths.some(outside)) return 'path is outside of the repository'
      return null
    }
    if (!a.startsWith('-')) {
      if (rest.includes('--no-index') && outside(a)) return 'path is outside of the repository'
      continue
    }
    if (ok.exact.has(a)) continue
    if (ok.value.has(a)) { i++; continue }
    const p = ok.prefix.find((x) => a.startsWith(x))
    if (!p) return `git ${sub} ${a} is not allowed`
    if (p === '--output-directory=' && outside(a.slice(p.length))) return 'output directory is outside of the repository'
    // -L 的「:函数名:」不执行东西,但值里不该再带选项。
  }
  return null
}
/** 只读命令前面固定带的那串 `-c`(GLOBAL_ARGS)去掉再看。 */
export function bare(argv: string[]): string[] {
  return argv.length > GLOBAL_ARGS.length && GLOBAL_ARGS.every((a, i) => argv[i] === a) ? argv.slice(GLOBAL_ARGS.length) : argv
}
const outside = (p: string): boolean => p.startsWith('/') || p.startsWith('~') || p.split('/').includes('..')

const READ_VERBS: Record<string, string[]> = {
  bundle: ['list-heads', 'verify'], notes: ['show', 'list'], stash: ['list', 'show'], submodule: ['status', 'summary'], worktree: ['list'], remote: ['-v'], 'sparse-checkout': ['list']
}
export function gitKind(argv: string[]): GitKind {
  const [sub, ...rest] = argv
  const k = EXTRA[sub]?.[0] ?? 'write'
  if (READ_VERBS[sub]?.includes(rest.find((a) => !a.startsWith('--')) ?? '')) return 'read'
  if (sub === 'notes' && !rest.length) return 'read'
  if (sub === 'config') return configReads(rest) ? 'read' : 'write'
  if (sub === 'mergetool') return 'read'
  if (sub === 'branch' || sub === 'tag') return rest.some((a) => a === '--list' || a === '-l' || a === '-n' && sub === 'tag' || a.startsWith('--format=')) ? 'read' : 'write'
  if (sub === 'am' || sub === 'absorb' || sub === 'autofixup') return rest[0] === '-h' ? 'read' : 'write'
  if (sub === 'remote' && (rest[0] === 'update' || rest[0] === 'prune' || rest.includes('-f') || rest.includes('--auto'))) return 'net'
  if (sub === 'submodule' && (rest[0] === 'add' || rest[0] === 'update')) return 'net'
  if (sub === 'subtree' && (rest[0] === 'pull' || rest[0] === 'push' || rest[0] === 'add')) return 'net'
  return k
}

/** 这条命令会停下来等人写点什么(提交说明 / 变基清单 / 标签说明)。 */
export function wantsEditor(argv: string[]): boolean {
  const [sub, ...a] = argv
  const has = (...f: string[]): boolean => a.some((x) => f.includes(x))
  switch (sub) {
    case 'commit': return has('--edit') || !(has('--no-edit', '-m') || a.some((x) => x.startsWith('--fixup=') && !x.startsWith('--fixup=amend') && !x.startsWith('--fixup=reword')))
    case 'merge': return !has('--no-edit', '--abort', '--no-commit', '--squash')
    case 'rebase': return !has('--abort')
    case 'cherry-pick': case 'revert': return !has('--no-edit', '--no-commit', '--abort')
    case 'am': return has('--continue')
    case 'tag': return (has('--edit', '--annotate', '--sign') || a.some((x) => x.startsWith('--local-user='))) && (has('--edit') || !has('-m'))
    case 'notes': return ['edit', 'add', 'append'].includes(a.find((x) => !x.startsWith('-')) ?? '')
    case 'pull': return true
    case 'branch': return has('--edit-description')
    default: return false
  }
}

/** 一屏的请求里带进来的参数也要过表。 */
export function checkReq(req: BufferReq): string | null {
  const flag = (sub: string, list: string[] | undefined): string | null => (list?.length ? checkArgv([sub, ...list], true) : null)
  const refs = req.mode === 'refs'
  const logs = req.mode === 'log' || req.mode === 'log-select' || req.mode === 'reflog' || req.mode === 'cherry'
  return flag(refs ? 'for-each-ref' : logs ? 'log' : req.mode === 'blame' ? 'blame' : 'diff', req.args)
    ?? flag('log', req.logArgs)
    ?? ((req.revs ?? []).some((r) => r.startsWith('-')) ? flag('log', req.revs) : null)
    ?? ([...(req.files ?? []), ...(req.parked ?? [])].some((f) => typeof f !== 'string' || f.includes('\0')) ? 'bad path' : null)
    ?? (req.typearg && !['--cached', '--no-index', 'addition', 'removal', 'final', 'echo'].includes(req.typearg) ? 'bad typearg' : null)
    ?? (req.typearg === '--no-index' && (req.files ?? []).concat(req.revs ?? []).some(outside) ? 'path is outside of the repository' : null)
}
