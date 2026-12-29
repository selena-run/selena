// `git` namespace factory for window.api. Returns SelenaApi['git'].

import { ipcRenderer } from 'electron'
import type { SelenaApi } from '../../shared/api'
import { CH } from '../../shared/api/channels'

export function createGitApi(): SelenaApi['git'] {
  return {
    magit: (ask, at, projectId) => ipcRenderer.invoke(CH.git.magit, ask, at, projectId),
    fileDiff: (path, projectId) => ipcRenderer.invoke(CH.git.fileDiff, path, projectId),
    status: (projectId) => ipcRenderer.invoke(CH.git.status, projectId),
    log: (skip, limit, opts, projectId) => ipcRenderer.invoke(CH.git.log, skip, limit, opts, projectId),
    commitDetail: (hash, projectId) => ipcRenderer.invoke(CH.git.commitDetail, hash, projectId),
    commitFileDiff: (hash, path, oldPath, projectId) =>
      ipcRenderer.invoke(CH.git.commitFileDiff, hash, path, oldPath, projectId),
    branches: (projectId) => ipcRenderer.invoke(CH.git.branches, projectId),
    fetch: (opts, projectId) => ipcRenderer.invoke(CH.git.fetch, opts, projectId),
    pull: (opts, projectId) => ipcRenderer.invoke(CH.git.pull, opts, projectId),
    push: (opts, projectId) => ipcRenderer.invoke(CH.git.push, opts, projectId),
    checkout: (name, projectId) => ipcRenderer.invoke(CH.git.checkout, name, projectId),
    checkoutRemote: (remoteRef, projectId) => ipcRenderer.invoke(CH.git.checkoutRemote, remoteRef, projectId),
    createBranch: (name, opts, projectId) => ipcRenderer.invoke(CH.git.createBranch, name, opts, projectId),
    deleteBranch: (name, projectId) => ipcRenderer.invoke(CH.git.deleteBranch, name, projectId),
    renameBranch: (from, to, projectId) => ipcRenderer.invoke(CH.git.renameBranch, from, to, projectId),
    setUpstream: (branch, upstream, projectId) => ipcRenderer.invoke(CH.git.setUpstream, branch, upstream, projectId),
    commit: (message, opts, projectId) => ipcRenderer.invoke(CH.git.commit, message, opts, projectId),
    commitFixup: (hash, opts, projectId) => ipcRenderer.invoke(CH.git.commitFixup, hash, opts, projectId),
    discard: (path, projectId) => ipcRenderer.invoke(CH.git.discard, path, projectId),
    stage: (path, projectId) => ipcRenderer.invoke(CH.git.stage, path, projectId),
    unstage: (path, renamedFrom, projectId) => ipcRenderer.invoke(CH.git.unstage, path, renamedFrom, projectId),
    stageAll: (projectId) => ipcRenderer.invoke(CH.git.stageAll, projectId),
    unstageAll: (projectId) => ipcRenderer.invoke(CH.git.unstageAll, projectId),
    stashPush: (opts, projectId) => ipcRenderer.invoke(CH.git.stashPush, opts, projectId),
    stashHalf: (opts, projectId) => ipcRenderer.invoke(CH.git.stashHalf, opts, projectId),
    stashList: (projectId) => ipcRenderer.invoke(CH.git.stashList, projectId),
    stashPop: (index, hash, projectId) => ipcRenderer.invoke(CH.git.stashPop, index, hash, projectId),
    stashApply: (index, hash, projectId) => ipcRenderer.invoke(CH.git.stashApply, index, hash, projectId),
    stashDrop: (index, hash, projectId) => ipcRenderer.invoke(CH.git.stashDrop, index, hash, projectId),
    amend: (opts, projectId) => ipcRenderer.invoke(CH.git.amend, opts, projectId),
    reset: (opts, projectId) => ipcRenderer.invoke(CH.git.reset, opts, projectId),
    revert: (hash, opts, projectId) => ipcRenderer.invoke(CH.git.revert, hash, opts, projectId),
    cherryPick: (hash, opts, projectId) => ipcRenderer.invoke(CH.git.cherryPick, hash, opts, projectId),
    merge: (ref, opts, projectId) => ipcRenderer.invoke(CH.git.merge, ref, opts, projectId),
    rebaseStart: (opts, projectId) => ipcRenderer.invoke(CH.git.rebaseStart, opts, projectId),
    sequencer: (action, projectId) => ipcRenderer.invoke(CH.git.sequencer, action, projectId),
    rebaseTodo: (items, projectId) => ipcRenderer.invoke(CH.git.rebaseTodo, items, projectId),
    ignoreAdd: (rule, projectId) => ipcRenderer.invoke(CH.git.ignoreAdd, rule, projectId),
    untrack: (path, projectId) => ipcRenderer.invoke(CH.git.untrack, path, projectId),
    patchFiles: (projectId) => ipcRenderer.invoke(CH.git.patchFiles, projectId),
    formatPatch: (range, projectId) => ipcRenderer.invoke(CH.git.formatPatch, range, projectId),
    am: (files, opts, projectId) => ipcRenderer.invoke(CH.git.am, files, opts, projectId),
    applyPatch: (file, opts, projectId) => ipcRenderer.invoke(CH.git.applyPatch, file, opts, projectId),
    init: (projectId) => ipcRenderer.invoke(CH.git.init, projectId),
    noteRead: (hash, projectId) => ipcRenderer.invoke(CH.git.noteRead, hash, projectId),
    noteWrite: (hash, message, projectId) => ipcRenderer.invoke(CH.git.noteWrite, hash, message, projectId),
    worktrees: (projectId) => ipcRenderer.invoke(CH.git.worktrees, projectId),
    worktreeAdd: (path, opts, projectId) => ipcRenderer.invoke(CH.git.worktreeAdd, path, opts, projectId),
    worktreeMove: (from, to, projectId) => ipcRenderer.invoke(CH.git.worktreeMove, from, to, projectId),
    worktreeRemove: (path, projectId) => ipcRenderer.invoke(CH.git.worktreeRemove, path, projectId),
    submodules: (projectId) => ipcRenderer.invoke(CH.git.submodules, projectId),
    submoduleAdd: (url, path, projectId) => ipcRenderer.invoke(CH.git.submoduleAdd, url, path, projectId),
    submoduleUpdate: (mode, path, projectId) => ipcRenderer.invoke(CH.git.submoduleUpdate, mode, path, projectId),
    submoduleUnpopulate: (path, projectId) => ipcRenderer.invoke(CH.git.submoduleUnpopulate, path, projectId),
    submoduleRemove: (path, confirm, projectId) =>
      ipcRenderer.invoke(CH.git.submoduleRemove, path, confirm, projectId),
    subtree: (mode, opts, projectId) => ipcRenderer.invoke(CH.git.subtree, mode, opts, projectId),
    bisectState: (projectId) => ipcRenderer.invoke(CH.git.bisectState, projectId),
    bisectStart: (bad, good, projectId) => ipcRenderer.invoke(CH.git.bisectStart, bad, good, projectId),
    bisectMark: (action, ref, projectId) => ipcRenderer.invoke(CH.git.bisectMark, action, ref, projectId),
    clone: (url, dest, opts, projectId) => ipcRenderer.invoke(CH.git.clone, url, dest, opts, projectId),
    configRead: (scope, name, projectId) => ipcRenderer.invoke(CH.git.configRead, scope, name, projectId),
    configWrite: (scope, name, key, value, projectId) =>
      ipcRenderer.invoke(CH.git.configWrite, scope, name, key, value, projectId),
    mergePreview: (ref, projectId) => ipcRenderer.invoke(CH.git.mergePreview, ref, projectId),
    mergeDissolve: (into, opts, projectId) => ipcRenderer.invoke(CH.git.mergeDissolve, into, opts, projectId),
    cherryMove: (hash, opts, projectId) => ipcRenderer.invoke(CH.git.cherryMove, hash, opts, projectId),
    stashSnapshot: (message, projectId) => ipcRenderer.invoke(CH.git.stashSnapshot, message, projectId),
    stashBranch: (name, index, opts, projectId) => ipcRenderer.invoke(CH.git.stashBranch, name, index, opts, projectId),
    stashFormatPatch: (index, projectId) => ipcRenderer.invoke(CH.git.stashFormatPatch, index, projectId),
    branchReset: (name, to, opts, projectId) => ipcRenderer.invoke(CH.git.branchReset, name, to, opts, projectId),
    branchSpinoff: (name, opts, projectId) => ipcRenderer.invoke(CH.git.branchSpinoff, name, opts, projectId),
    resetWorktree: (ref, opts, projectId) => ipcRenderer.invoke(CH.git.resetWorktree, ref, opts, projectId),
    refs: (projectId) => ipcRenderer.invoke(CH.git.refs, projectId),
    cherries: (upstream, head, projectId) => ipcRenderer.invoke(CH.git.cherries, upstream, head, projectId),
    tags: (projectId) => ipcRenderer.invoke(CH.git.tags, projectId),
    tagCreate: (name, opts, projectId) => ipcRenderer.invoke(CH.git.tagCreate, name, opts, projectId),
    tagPrune: (remote, projectId) => ipcRenderer.invoke(CH.git.tagPrune, remote, projectId),
    tagDelete: (name, projectId) => ipcRenderer.invoke(CH.git.tagDelete, name, projectId),
    remotes: (projectId) => ipcRenderer.invoke(CH.git.remotes, projectId),
    remoteAdd: (name, url, opts, projectId) => ipcRenderer.invoke(CH.git.remoteAdd, name, url, opts, projectId),
    remoteRename: (from, to, projectId) => ipcRenderer.invoke(CH.git.remoteRename, from, to, projectId),
    remoteRemove: (name, projectId) => ipcRenderer.invoke(CH.git.remoteRemove, name, projectId),
    remotePrune: (name, projectId) => ipcRenderer.invoke(CH.git.remotePrune, name, projectId),
    resetFile: (path, ref, opts, projectId) => ipcRenderer.invoke(CH.git.resetFile, path, ref, opts, projectId),
    createBranchAt: (name, hash, projectId) => ipcRenderer.invoke(CH.git.createBranchAt, name, hash, projectId),
    fileLog: (path, skip, limit, projectId) => ipcRenderer.invoke(CH.git.fileLog, path, skip, limit, projectId),
    // ⚠️ 参数是**一个对象**,不是 projectId 在最后 —— 这一条不作用于某个仓库,它是「跑过的
    // 命令」这条流本身(projectId 只是个过滤条件)。这是 git 域里唯一不守那条约定的通道。
    procList: (opts) => ipcRenderer.invoke(CH.git.procList, opts),
    repoState: (projectId) => ipcRenderer.invoke(CH.git.repoState, projectId),
    untrackedList: (prefix, limit, projectId) => ipcRenderer.invoke(CH.git.untrackedList, prefix, limit, projectId),
    diff: (path, side, opts, projectId) => ipcRenderer.invoke(CH.git.diff, path, side, opts, projectId),
    commitDiff: (hash, path, opts, projectId) =>
      ipcRenderer.invoke(CH.git.commitDiff, hash, path, opts, projectId),
    commitFullDiff: (hash, opts, projectId) => ipcRenderer.invoke(CH.git.commitFullDiff, hash, opts, projectId),
    commitRefInfo: (hash, projectId) => ipcRenderer.invoke(CH.git.commitRefInfo, hash, projectId),
    rangeDetail: (range, projectId) => ipcRenderer.invoke(CH.git.rangeDetail, range, projectId),
    rangeDiff: (range, path, opts, projectId) =>
      ipcRenderer.invoke(CH.git.rangeDiff, range, path, opts, projectId),
    applySelection: (req, projectId) => ipcRenderer.invoke(CH.git.applySelection, req, projectId),
    commitApply: (req, projectId) => ipcRenderer.invoke(CH.git.commitApply, req, projectId),
    turnPair: (from, to, projectId) => ipcRenderer.invoke(CH.git.turnPair, from, to, projectId),
    onChanged: (callback: (projectId: string) => void): (() => void) => {
      const listener = (_e: unknown, projectId: unknown): void =>
        callback(typeof projectId === 'string' ? projectId : '')
      ipcRenderer.on(CH.git.changed, listener)
      return () => {
        ipcRenderer.removeListener(CH.git.changed, listener)
      }
    }
  }
}
