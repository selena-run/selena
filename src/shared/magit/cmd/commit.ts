// 提交:magit-commit.el。写说明这一步由 host 接管(git 起编辑器 → 界面里那份 COMMIT_EDITMSG)。
import type { BufferReq } from '../buffer'
import type { Cmds, Cx, RunOpts } from '../cx'
import {
  anyStaged, anyUnstaged, assertAmend, commitAt, die, inGitDir, isAncestor, must, q, qLines, rebasing,
  revFormat, unmergedFiles, upstream
} from '../cx'
import { rebaseFrom, rewritable } from './sequence'

const A = (x: Cx): string[] => x.args('magit-commit')

/** 有没有东西可提交;没有就按 magit 的顺序问。返回 null = 已经改走别的路(继续 rebase)。 */
export async function assertCommit(x: Cx, args: string[], nopatch = false, strict = false): Promise<string[] | null> {
  const some = args.length ? args : ['--']
  if (nopatch || (await anyStaged(x))) return some
  const unstaged = await anyUnstaged(x)
  if (unstaged && args.includes('--all')) return some
  if (!strict && args.some((a) => /^--(amend|allow-empty|reset-author|signoff)$|^--(author|date)=/.test(a))) return some
  if (!unstaged && (await rebasing(x)) && (await x.yn('Nothing staged.  Continue in-progress rebase? '))) {
    await must(x, ['rebase', '--continue'])
    return null
  }
  if (await inGitDir(x, 'MERGE_MSG')) {
    if ((await unmergedFiles(x)).length) die('Unresolved conflicts')
    if (unstaged && !(await x.yn('Proceed with merge despite unstaged changes? '))) die('Abort')
    return some
  }
  if (!unstaged) die('Nothing staged (or unstaged)')
  return (await x.yn('Nothing staged.  Commit all uncommitted changes? ')) ? ['--all', ...some] : null
}

/** C-u:提交日期沿用原来的。 */
const keepDate = async (x: Cx): Promise<RunOpts> => (x.arg !== null ? { date: await revFormat(x, '%cD') } : {})

interface Squash { nopatch?: boolean; edit?: boolean; rebase?: boolean }

async function squash(x: Cx, option: string, o: Squash): Promise<void> {
  const args0 = await assertCommit(x, A(x), o.nopatch, !o.edit)
  if (!args0) return
  let rebase = !!o.rebase
  let at = commitAt(x)
  if (at && rebase && !(await isAncestor(x, at, 'HEAD'))) {
    const k = await x.char(`${at} isn't an ancestor of HEAD.  [c]reate without rebasing, [s]elect other, or [a]bort `, 'csa')
    if (k === 'a') die('Quit')
    if (k === 'c') rebase = false
    else at = null
  }
  if (at) at = await rewritable(x, at, { delay: true })
  let c: string | null = null
  while (!c) c = await rewritable(x, await x.pick(`Type %p on a commit to ${option.slice(2)} into it,`, at), { delay: true })
  const argv = ['commit', ...(rebase ? ['--no-gpg-sign'] : []), o.edit ? '--edit' : '--no-edit', option + c,
    ...(rebase ? args0.filter((a) => !a.startsWith('--gpg-sign=')) : args0)]
  await must(x, argv)
  if (!rebase) return
  await assertAmend(x, c)
  await rebaseFrom(x, c, ['--autosquash', '--autostash', '--keep-empty'], { todo: { act: 'keep' }, noedit: true, noassert: true })
}

export const COMMIT: Cmds = {
  async 'magit-commit-create'(x) {
    const a = await assertCommit(x, A(x))
    if (a) await must(x, ['commit', ...a])
  },
  async 'magit-commit-extend'(x) {
    const a = await assertCommit(x, A(x))
    if (!a) return
    await assertAmend(x)
    await must(x, ['commit', '--amend', '--no-edit', ...a], await keepDate(x))
  },
  async 'magit-commit-amend'(x) {
    await assertAmend(x)
    await must(x, ['commit', '--amend', ...A(x)])
  },
  async 'magit-commit-reword'(x) {
    await assertAmend(x)
    const a = A(x)
    await must(x, ['commit', '--amend', '--only', ...(a.includes('--allow-empty') ? a : ['--allow-empty', ...a])], await keepDate(x))
  },
  'magit-commit-fixup': (x) => squash(x, '--fixup=', {}),
  'magit-commit-squash': (x) => squash(x, '--squash=', {}),
  'magit-commit-alter': (x) => squash(x, '--fixup=amend:', { edit: true }),
  'magit-commit-augment': (x) => squash(x, '--squash=', { edit: true }),
  'magit-commit-revise': (x) => squash(x, '--fixup=reword:', { edit: true, nopatch: true }),
  'magit-commit-instant-fixup': (x) => squash(x, '--fixup=', { rebase: true }),
  'magit-commit-instant-squash': (x) => squash(x, '--squash=', { rebase: true }),
  async 'magit-commit-reshelve'(x) {
    const me = await q(x, 'config', 'user.name')
    const mail = await q(x, 'config', 'user.email')
    const both = x.arg === null && (await revFormat(x, '%an <%ae>')) === `${me} <${mail}>`
    const date = (await x.text(both ? 'Change author and committer dates to' : 'Change committer date to', { init: stamp(new Date()) })).trim()
    if (!date) die('Need non-empty input')
    await must(x, ['commit', '--amend', '--no-edit', ...(both ? [`--date=${date}`] : []), ...A(x)], { date })
  },
  async 'magit-commit-absorb-modules'(x) {
    const mods = await modifiedModules(x)
    if (!mods.length) die('There are no modified modules that could be absorbed')
    const up = x.c.branch ? upstream(x, x.c.branch) : null
    const c = await x.pick('Type %p on a commit to select it,', up)
    if (!(await rewritable(x, c, { delay: true }))) return
    for (const m of mods) {
      const subject = await q(x, 'log', '-1', '--format=%s', `${c}..`, '--', m)
      if (subject) await must(x, ['commit', '-m', `fixup! ${subject}`, '--only', '--', m])
    }
  }
}

async function modifiedModules(x: Cx): Promise<string[]> {
  const raw = await qLines(x, 'diff-files', '--diff-filter=M', '--raw')
  const mods = raw.filter((l) => /^:160000 160000 /.test(l)).map((l) => l.split('\t')[1])
  return mods
}

/** `2026-12-24 01:02:03 +0800`(`%F %T %z`)。 */
export function stamp(d: Date): string {
  const p = (n: number, w = 2): string => String(Math.trunc(Math.abs(n))).padStart(w, '0')
  const o = -d.getTimezoneOffset()
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} ${o < 0 ? '-' : '+'}${p(o / 60)}${p(o % 60)}`
}

/** 写说明时旁边那份 diff 看什么;`cmd` 是正在跑的那条提交命令。没有合适的给 null。 */
export async function commitDiff(x: Cx, cmd: string, args: string[]): Promise<BufferReq | null> {
  const [staged, unstaged] = [await anyStaged(x), await anyUnstaged(x)]
  const req = (rev?: string, cached = false): BufferReq => ({
    mode: 'diff', revs: rev ? [rev] : undefined, typearg: cached ? '--cached' : undefined, args: x.args('magit-diff')
  })
  const pending = await x.io.file(`${x.c.gitDir}/rebase-merge/rewritten-pending`)
  if (cmd === 'magit-rebase-continue' && pending) return req(`HEAD~${pending.split('\n').filter(Boolean).length}`, true)
  if (cmd === 'magit-commit-amend') return req('HEAD^', true)
  if (cmd === 'magit-commit-reword') return req('HEAD^..HEAD')
  if (unstaged && args.includes('--all')) return req('HEAD')
  if (!staged && !unstaged) return req(args.includes('--allow-empty') ? 'HEAD' : 'HEAD^..HEAD')
  return req(undefined, true)
}
