// 全部命令汇到一处:键位和菜单只认名字,名字在这里换成做法。
import type { Cmds } from './cx'
import { MENUS } from './spec.gen'
import { APPLY } from './cmd/apply'
import { BRANCH } from './cmd/branch'
import { COMMIT } from './cmd/commit'
import { DIFF } from './cmd/diff'
import { BLAME, EDIFF, FILES, IGNORE, POINT } from './cmd/files'
import { BLOB, LOG } from './cmd/log'
import { MERGE, RESET } from './cmd/merge-reset'
import { BISECT, CLONE, EXTRA_COMMIT, PATCH, SPARSE, SUBMODULE, SUBTREE, VIEW, WORKTREE } from './cmd/misc'
import { FETCH, PULL, PUSH, REBASE_ONTO, REMOTE } from './cmd/remote'
import { SEQUENCE } from './cmd/sequence'
import { STASH } from './cmd/stash'
import { NOTES, TAG } from './cmd/tag-notes'

export const COMMANDS: Cmds = {
  ...APPLY, ...BRANCH, ...COMMIT, ...DIFF, ...BLAME, ...EDIFF, ...FILES, ...IGNORE, ...POINT, ...BLOB, ...LOG, ...MERGE, ...RESET,
  ...BISECT, ...CLONE, ...EXTRA_COMMIT, ...PATCH, ...SPARSE, ...SUBMODULE, ...SUBTREE, ...VIEW, ...WORKTREE,
  ...FETCH, ...PULL, ...PUSH, ...REBASE_ONTO, ...REMOTE, ...SEQUENCE, ...STASH, ...NOTES, ...TAG
}

/** 名字和菜单一样的动作(菜单里那条「执行」)。这几条平时直接做,带 C-u 才先开菜单。 */
const DIRECT = ['magit-commit-absorb', 'magit-commit-autofixup', 'magit-fetch-modules', 'magit-git-mergetool']
/** 这个名字此刻是开菜单,还是执行同名的动作。`menu` 是从哪张菜单里按的。 */
export const opensMenu = (name: string, menu: string | null, arg: number | null): boolean =>
  !!MENUS[name] && menu !== name && (!DIRECT.includes(name) || arg !== null)
