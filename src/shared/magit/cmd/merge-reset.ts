// 合并与重置:magit-merge.el、magit-reset.el。
import type { Cmds, Cx } from '../cx'
import {
  anyModified, confirm, die, localBranches, mainBranch, merging, must, readBranchOrCommit, readOtherBranchOrCommit,
  readOtherLocalBranch, remoteBranches, revParse, upstream
} from '../cx'
import { dropPushRemote } from './branch'

const A = (x: Cx): string[] => x.args('magit-merge')

async function check(x: Cx): Promise<void> {
  if (await anyModified(x, true)) await confirm(x, 'Merging with dirty worktree is risky.  Continue')
}
const noFf = (a: string[]): string[] => (a.includes('--no-ff') ? a : ['--no-ff', ...a]).filter((v) => v !== '--ff-only')

/** 并进来之后把那条分支删掉(连同它的推送目标)。 */
async function absorb(x: Cx, b: string, args: string[]): Promise<void> {
  if (b === mainBranch(x)) await confirm(x, `Do you really want to merge \`${b}' into another branch`)
  const remote = x.c.cfg(`branch.${b}.pushremote`) ?? x.c.cfg('remote.pushdefault')
  if (remote && remoteBranches(x).includes(`${remote}/${b}`)) await must(x, ['push', '-v', '--force-with-lease', remote, `${b}:${b}`])
  await must(x, ['merge', ...args, '--no-edit', b])
  await dropPushRemote(x, b)
  await must(x, ['branch', '-D', b])
}

/** 问一个要并的,确认工作区,然后跑。 */
const merge = (prompt: string, argv: (x: Cx) => string[]) => async (x: Cx): Promise<void> => {
  const r = await readOtherBranchOrCommit(x, prompt)
  await check(x)
  await must(x, ['merge', ...argv(x), r])
}

export const MERGE: Cmds = {
  'magit-merge-plain': merge('Merge', (x) => [x.arg !== null ? '--no-commit' : '--no-edit', ...A(x)]),
  'magit-merge-editmsg': merge('Merge', (x) => ['--edit', ...noFf(A(x))]),
  'magit-merge-nocommit': merge('Merge', (x) => ['--no-commit', ...noFf(A(x))]),
  'magit-merge-squash': merge('Squash', () => ['--squash']),
  'magit-merge-absorb': async (x) => absorb(x, await readOtherLocalBranch(x, 'Absorb branch'), A(x)),
  async 'magit-merge-dissolve'(x) {
    const cur = x.c.branch
    const head = (await revParse(x, 'HEAD')) ?? 'HEAD'
    const up = cur ? upstream(x, cur) : null
    const to = await readOtherLocalBranch(x, `Merge \`${cur ?? head}' into`, null, up && localBranches(x).includes(up) ? up : null)
    const args = A(x)
    await must(x, ['checkout', to])
    await x.fresh()
    if (cur) await absorb(x, cur, args)
    else await must(x, ['merge', ...args, head])
  },
  async 'magit-merge-preview'(x) {
    x.open({ mode: 'merge-preview', revs: [await readOtherBranchOrCommit(x, 'Preview merge')] })
  },
  async 'magit-merge-abort'(x) {
    if (!(await merging(x))) die('No merge in progress')
    await confirm(x, 'Abort merge')
    await must(x, ['merge', '--abort'])
  }
}

const readReset = async (x: Cx, p: string): Promise<string> => {
  const b = x.c.branch ?? 'detached head'
  return readBranchOrCommit(x, p.replace('%s', b))
}

async function reset(x: Cx, how: string, to: string): Promise<void> {
  await must(x, ['reset', how, to, '--'])
}

export const RESET: Cmds = {
  'magit-reset-mixed': async (x) => reset(x, '--mixed', await readReset(x, 'Reset %s to')),
  'magit-reset-soft': async (x) => reset(x, '--soft', await readReset(x, 'Soft reset %s to')),
  'magit-reset-hard': async (x) => reset(x, '--hard', await readReset(x, 'Hard reset %s to')),
  'magit-reset-keep': async (x) => reset(x, '--keep', await readReset(x, 'Reset %s to')),
  async 'magit-reset-quickly'(x) {
    const hard = x.arg !== null
    await reset(x, hard ? '--hard' : '--mixed', await readReset(x, hard ? 'Hard reset %s to' : 'Reset %s to'))
  },
  async 'magit-reset-index'(x) {
    await must(x, ['reset', await readBranchOrCommit(x, 'Reset index to'), '--', '.'])
  },
  async 'magit-reset-worktree'(x) {
    const to = await readBranchOrCommit(x, 'Reset worktree to')
    if (!(await revParse(x, `${to}^{commit}`))) die(`Not a valid revision: ${to}`)
    const index = 'reset-worktree'
    try {
      await must(x, ['read-tree', to], { index })
      await must(x, ['checkout-index', '--all', '--force'], { index })
    } finally {
      await x.fs({ op: 'drop-index', index })
    }
  }
}
