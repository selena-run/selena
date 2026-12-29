// ─────────────────────────────────────────────────────────────────────────────
// Which project is this editor pane about?  (multi-project tabs)
// ─────────────────────────────────────────────────────────────────────────────
//
// Editor panes are RESIDENT per project: several are mounted at once and only the
// active one is visible. So "the current project" (a main-process global) is no longer
// the same thing as "the project this pane is showing" — and a background pane's
// auto-save flush, landing after the user switched, would otherwise resolve its
// relative path inside whatever project is current NOW and overwrite a same-named file
// in the wrong tree.
//
// The fix is mechanical rather than disciplinary: the pane publishes its id here, and
// everything below it calls `useProjectFs()` / `useProjectGit()` instead of
// `window.api.fs` / `window.api.git`. Those bind the trailing projectId, so forgetting
// to pass it is not something a component inside this domain can do.
//
// Call sites OUTSIDE this domain (the composer's file finder, the login terminal)
// legitimately mean "whatever is current" or name their project
// explicitly — they keep using window.api directly.

import { createContext, useContext, useMemo } from 'react'
import type { SelenaApi } from '../../../shared/api'
import type { FileIndexStatus } from '../../../shared/fs'

/** The project id every editor-domain API call is bound to. '' outside a provider. */
const ProjectScopeCtx = createContext<string>('')

export const ProjectScopeProvider = ProjectScopeCtx.Provider

/** The pane's project id — for localStorage keys, terminal cwd, tab labels. */
export function useProjectId(): string {
  return useContext(ProjectScopeCtx)
}

/** `window.api.fs` with the project bound. watch/unwatch take no id (it's implied), and
 *  `onChanged` only fires for THIS project — otherwise every resident pane would re-read
 *  its open file and re-run git status on any project's file churn. `findFiles` drops the
 *  id from the MIDDLE of its parameter list, so it's restated here rather than left as a
 *  trailing-arg-you-must-not-pass. */
export type ProjectFs = Omit<
  SelenaApi['fs'],
  | 'watch'
  | 'unwatch'
  | 'onChanged'
  | 'findFiles'
  | 'findDirs'
  | 'listAllFiles'
  | 'indexStatus'
  | 'homeDir'
  // 远程图不属于哪个项目(按 URL 取),MarkdownView 直接走 window.api.fs,不经这层。
  | 'fetchRemoteImage'
> & {
  watch: () => void
  unwatch: () => void
  onChanged: (callback: () => void) => () => void
  findFiles: (query: string, limit?: number) => Promise<string[]>
  /** 同 findFiles:id 从参数表中间抽掉了。 */
  findDirs: (query: string, limit?: number) => Promise<string[]>
  /** 同 findFiles:id 已经绑好了,这里不该再收一个会被忽略的参数。 */
  listAllFiles: () => Promise<string[]>
  /** 同 listAllFiles。 */
  indexStatus: () => Promise<FileIndexStatus | null>
}

/** `window.api.git` with the project bound (its trailing projectId is already filled).
 *  `onChanged` 和 fs 那条同样待遇:只为**这个**项目响,否则别的项目一提交,常驻的每块面板都
 *  会去跑一遍 status + log。 */
export type ProjectGit = Omit<SelenaApi['git'], 'onChanged'> & {
  onChanged: (callback: () => void) => () => void
}

export function useProjectFs(): ProjectFs {
  const pid = useProjectId()
  return useMemo<ProjectFs>(() => {
    const fs = window.api.fs
    return {
      list: (path) => fs.list(path, pid),
      read: (path) => fs.read(path, pid),
      write: (path, content, expectMtime) => fs.write(path, content, expectMtime, pid),
      search: (query, flags) => fs.search(query, flags, pid),
      findFiles: (query, limit) => fs.findFiles(query, pid, limit),
      findDirs: (query, limit) => fs.findDirs(query, pid, limit),
      listAllFiles: () => fs.listAllFiles(pid),
      indexStatus: () => fs.indexStatus(pid),
      create: (path, isDir) => fs.create(path, isDir, pid),
      rename: (from, to) => fs.rename(from, to, pid),
      copy: (from, toDir) => fs.copy(from, toDir, pid),
      trash: (path) => fs.trash(path, pid),
      reveal: (path) => fs.reveal(path, pid),
      openInApp: (path) => fs.openInApp(path, pid),
      readImage: (path) => fs.readImage(path, pid),
      previewUrl: (path) => fs.previewUrl(path, pid),
      watch: () => fs.watch(pid),
      unwatch: () => fs.unwatch(pid),
      onChanged: (callback) =>
        fs.onChanged((changedId) => {
          if (changedId === pid) callback()
        })
    }
  }, [pid])
}

export function useProjectGit(): ProjectGit {
  const pid = useProjectId()
  return useMemo<ProjectGit>(() => {
    const git = window.api.git
    return {
      magit: (ask, at) => git.magit(ask, at, pid),
      fileDiff: (path) => git.fileDiff(path, pid),
      status: () => git.status(pid),
      // ⚠️ `opts` 必须原样转下去。少写这一格 TS 不会响(参数少是合法的),表现是 magit 的
      //    `L` 菜单里筛什么都没反应 —— 筛子在这一层被安静地扔了。
      log: (skip, limit, opts) => git.log(skip, limit, opts, pid),
      commitDetail: (hash) => git.commitDetail(hash, pid),
      commitFileDiff: (hash, path, oldPath) => git.commitFileDiff(hash, path, oldPath, pid),
      branches: () => git.branches(pid),
      // 联网三条同样带 pid —— 后台项目的面板也在发 IPC,漏了 id 就会 fetch/push 到**屏幕上
      // 那个**项目去(多项目那轮立的规矩:项目是请求参数,不是进程级全局)。
      fetch: (opts) => git.fetch(opts, pid),
      pull: (opts) => git.pull(opts, pid),
      push: (opts) => git.push(opts, pid),
      checkout: (name) => git.checkout(name, pid),
      checkoutRemote: (ref) => git.checkoutRemote(ref, pid),
      createBranch: (name, opts) => git.createBranch(name, opts, pid),
      deleteBranch: (name) => git.deleteBranch(name, pid),
      renameBranch: (from, to) => git.renameBranch(from, to, pid),
      setUpstream: (branch, upstream) => git.setUpstream(branch, upstream, pid),
      commit: (message, opts) => git.commit(message, opts, pid),
      commitFixup: (hash, opts) => git.commitFixup(hash, opts, pid),
      discard: (path) => git.discard(path, pid),
      stage: (path) => git.stage(path, pid),
      unstage: (path, renamedFrom) => git.unstage(path, renamedFrom, pid),
      stageAll: () => git.stageAll(pid),
      unstageAll: () => git.unstageAll(pid),
      stashPush: (opts) => git.stashPush(opts, pid),
      stashHalf: (opts) => git.stashHalf(opts, pid),
      stashList: () => git.stashList(pid),
      stashPop: (index, hash) => git.stashPop(index, hash, pid),
      stashApply: (index, hash) => git.stashApply(index, hash, pid),
      stashDrop: (index, hash) => git.stashDrop(index, hash, pid),
      amend: (opts) => git.amend(opts, pid),
      reset: (opts) => git.reset(opts, pid),
      revert: (hash, opts) => git.revert(hash, opts, pid),
      cherryPick: (hash, opts) => git.cherryPick(hash, opts, pid),
      merge: (ref, opts) => git.merge(ref, opts, pid),
      rebaseStart: (opts) => git.rebaseStart(opts, pid),
      sequencer: (action) => git.sequencer(action, pid),
      rebaseTodo: (items) => git.rebaseTodo(items, pid),
      ignoreAdd: (rule) => git.ignoreAdd(rule, pid),
      untrack: (path) => git.untrack(path, pid),
      patchFiles: () => git.patchFiles(pid),
      formatPatch: (range) => git.formatPatch(range, pid),
      am: (files, opts) => git.am(files, opts, pid),
      applyPatch: (file, opts) => git.applyPatch(file, opts, pid),
      init: () => git.init(pid),
      noteRead: (hash) => git.noteRead(hash, pid),
      noteWrite: (hash, message) => git.noteWrite(hash, message, pid),
      worktrees: () => git.worktrees(pid),
      worktreeAdd: (path, opts) => git.worktreeAdd(path, opts, pid),
      worktreeMove: (from, to) => git.worktreeMove(from, to, pid),
      worktreeRemove: (path) => git.worktreeRemove(path, pid),
      submodules: () => git.submodules(pid),
      submoduleAdd: (url, path) => git.submoduleAdd(url, path, pid),
      submoduleUpdate: (mode, path) => git.submoduleUpdate(mode, path, pid),
      submoduleUnpopulate: (path) => git.submoduleUnpopulate(path, pid),
      submoduleRemove: (path, confirm) => git.submoduleRemove(path, confirm, pid),
      subtree: (mode, opts) => git.subtree(mode, opts, pid),
      bisectState: () => git.bisectState(pid),
      bisectStart: (bad, good) => git.bisectStart(bad, good, pid),
      bisectMark: (action, ref) => git.bisectMark(action, ref, pid),
      // ⚠️ clone 也带 pid,但主进程那边**不看** —— 它不在任何项目里跑。带着只是为了让这一层
      //    的形状保持一致(以后要按项目定默认落脚处时,那格就在手上了)。
      clone: (url, dest, opts) => git.clone(url, dest, opts, pid),
      configRead: (scope, name) => git.configRead(scope, name, pid),
      configWrite: (scope, name, key, value) => git.configWrite(scope, name, key, value, pid),
      mergePreview: (ref) => git.mergePreview(ref, pid),
      mergeDissolve: (into, opts) => git.mergeDissolve(into, opts, pid),
      cherryMove: (hash, opts) => git.cherryMove(hash, opts, pid),
      stashSnapshot: (message) => git.stashSnapshot(message, pid),
      stashBranch: (name, index, opts) => git.stashBranch(name, index, opts, pid),
      stashFormatPatch: (index) => git.stashFormatPatch(index, pid),
      branchReset: (name, to, opts) => git.branchReset(name, to, opts, pid),
      branchSpinoff: (name, opts) => git.branchSpinoff(name, opts, pid),
      resetWorktree: (ref, opts) => git.resetWorktree(ref, opts, pid),
      refs: () => git.refs(pid),
      cherries: (upstream, head) => git.cherries(upstream, head, pid),
      tags: () => git.tags(pid),
      tagCreate: (name, opts) => git.tagCreate(name, opts, pid),
      tagPrune: (remote) => git.tagPrune(remote, pid),
      tagDelete: (name) => git.tagDelete(name, pid),
      remotes: () => git.remotes(pid),
      remoteAdd: (name, url, opts) => git.remoteAdd(name, url, opts, pid),
      remoteRename: (from, to) => git.remoteRename(from, to, pid),
      remoteRemove: (name) => git.remoteRemove(name, pid),
      remotePrune: (name) => git.remotePrune(name, pid),
      resetFile: (path, ref, opts) => git.resetFile(path, ref, opts, pid),
      createBranchAt: (name, hash) => git.createBranchAt(name, hash, pid),
      fileLog: (path, skip, limit) => git.fileLog(path, skip, limit, pid),
      // `$` 只看这个面板自己那个项目跑过的命令 —— 四个常驻面板混在一条流里等于看不了。
      procList: (opts) => git.procList({ ...opts, projectId: pid }),
      repoState: () => git.repoState(pid),
      untrackedList: (prefix, limit) => git.untrackedList(prefix, limit, pid),
      diff: (path, side, opts) => git.diff(path, side, opts, pid),
      commitDiff: (hash, path, opts) => git.commitDiff(hash, path, opts, pid),
      commitFullDiff: (hash, opts) => git.commitFullDiff(hash, opts, pid),
      commitRefInfo: (hash) => git.commitRefInfo(hash, pid),
      rangeDetail: (range) => git.rangeDetail(range, pid),
      rangeDiff: (range, path, opts) => git.rangeDiff(range, path, opts, pid),
      applySelection: (req) => git.applySelection(req, pid),
      commitApply: (req) => git.commitApply(req, pid),
      turnPair: (from, to) => git.turnPair(from, to, pid),
      onChanged: (callback) =>
        git.onChanged((changedId) => {
          if (changedId === pid) callback()
        })
    }
  }, [pid])
}
