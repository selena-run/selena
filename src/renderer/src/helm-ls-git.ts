// **⌃X ⌃L** —— 用户在 Emacs 里绑给 `helm-ls-git` 的那块面板:手上这个仓库的东西一次摆齐。
//
// 段的次序照 helm-ls-git 的默认来源表:改动的文件 → 分支 → 已打开的 → 文件 → 放一边的改动 →
// 新建分支。和「项目里找文件」(⌥M p f)是两块面板:那块只有文件,按最近碰过的分档。

import { message } from './echo'
import { fileActions, fileSource, IDLE_MAX, rankBy, type FileSourceDeps } from './helm-sources'
import { candidateHits } from './emacs/minibuffer'
import { baseName, dirName } from './ui-shared'
import { friendlyGitError, GIT_STATUS_LABEL, gitUndo, gitWarn, timeAgo } from './editor/git-shared'
import { toProjectPath, type GitStashEntry, type GitStatusFile } from '../../shared/git'
import type { SelenaApi } from '../../shared/api'
import type { AnyHelmSource } from './helm'
import type { HelmRow, HelmSource } from './emacs/helm'

type GitApi = SelenaApi['git']
type OpResult = Awaited<ReturnType<GitApi['checkout']>>

/** 同一个文件的「已暂存」和「没暂存」两条并成一行。 */
export interface Change {
  /** 仓库根相对 —— git 的动作要的是它。 */
  path: string
  /** 项目相对 —— 打开、改名要的是它。 */
  rel: string
  status: GitStatusFile['status']
  staged: boolean
  unstaged: boolean
  renamedFrom?: string
  /** 整个目录都没被 git 记过。 */
  dir: boolean
  /** 盘上已经没有这个文件了。 */
  gone: boolean
}

export interface Branch {
  name: string
  remote: boolean
  current: boolean
}

/** 一枚开着的文件。 */
export interface OpenedFile {
  path: string
  dirty: boolean
  show: () => void
}

export interface LsGitDeps extends FileSourceDeps {
  git: Pick<
    GitApi,
    | 'status'
    | 'branches'
    | 'stashList'
    | 'checkout'
    | 'checkoutRemote'
    | 'createBranch'
    | 'stage'
    | 'unstage'
    | 'discard'
    | 'stashPush'
    | 'stashApply'
    | 'stashPop'
    | 'stashDrop'
  >
  /** 开着的文件,正看着的那份排最后(回车就是切去另一份)。 */
  opened: readonly OpenedFile[]
  recent: readonly string[]
  openDir: (dir: string) => void
  /** 动手前问一句:列出来的这些、这么做,对吗。 */
  ask: (title: string, label: string, rows: readonly string[]) => Promise<boolean>
}

/** 项目目录外面的那些列不进来(打不开),数出来交给抬头说。 */
export function mergeChanges(files: readonly GitStatusFile[], prefix: string): { rows: Change[]; outside: number } {
  const rows = new Map<string, Change>()
  const out = new Set<string>()
  for (const f of files) {
    const rel = toProjectPath(prefix, f.path)
    if (rel === null) {
      out.add(f.path)
      continue
    }
    const had = rows.get(f.path)
    const gone = f.status === 'D'
    if (!had) {
      rows.set(f.path, {
        path: f.path,
        rel: rel.replace(/\/$/, ''),
        status: f.status,
        staged: f.staged,
        unstaged: !f.staged,
        renamedFrom: f.renamedFrom,
        dir: !!f.isDir,
        gone
      })
      continue
    }
    had.staged ||= f.staged
    had.unstaged ||= !f.staged
    had.gone &&= gone
    had.renamedFrom ??= f.renamedFrom
    // 两条说法不一样时,工作区那条是眼前的样子。
    if (!f.staged) had.status = f.status
  }
  return { rows: [...rows.values()], outside: out.size }
}

/** 远程分支切过去落在哪条本地分支上。 */
const localName = (ref: string): string => ref.slice(ref.indexOf('/') + 1)

/** 当前那条排最前;本地还没有同名的远程分支跟在后面。 */
export function branchRows(b: { current: string; branches: readonly string[]; remotes: readonly string[] }): Branch[] {
  const local = new Set(b.branches)
  return [
    ...(local.has(b.current) ? [b.current] : []),
    ...b.branches.filter((n) => n !== b.current)
  ]
    .map((name): Branch => ({ name, remote: false, current: name === b.current }))
    .concat(b.remotes.filter((r) => !local.has(localName(r))).map((name) => ({ name, remote: true, current: false })))
}

const failed = (e: unknown): OpResult => ({ ok: false, error: e instanceof Error ? e.message : '没成功' })

/** 逐个做,做完说一句;失败的点名说原因,不因为一个失败就停。 */
export async function reportEach<T>(items: readonly T[], nameOf: (t: T) => string, done: string, f: (t: T) => Promise<OpResult>): Promise<void> {
  const bad: string[] = []
  for (const t of items) {
    const r = await f(t).catch(failed)
    if (!r.ok) bad.push(`${nameOf(t)}:${friendlyGitError(r.error)}`)
  }
  const ok = items.length - bad.length
  message([ok > 0 ? `${done} ${items.length === 1 ? nameOf(items[0]) : `${ok} 个`}` : '', ...bad].filter(Boolean).join(' · '))
}

/** 改动列表里的一行:文件名、它在哪个目录、是哪一种改动。 */
function changeRow(path: string, dir: boolean, state: string, q: string): HelmRow {
  const name = baseName(path)
  const hits = candidateHits(q, path)
  return {
    main: name,
    mainHits: hits,
    mainOffset: path.length - name.length,
    meta: dirName(path),
    metaHits: hits,
    metaOffset: 0,
    icon: name,
    iconDir: dir,
    key: state,
    keyProse: true,
    title: path
  }
}

/** 「暂存哪几个文件」(magit-stage-files)。`files` 只给还没暂存的那些;路径照仓库根写,和经典改动列表画的一样。 */
export function stageFilesSource(files: readonly GitStatusFile[], stage: (picks: readonly GitStatusFile[]) => void | Promise<void>): HelmSource<GitStatusFile> {
  const bare = (f: GitStatusFile): string => f.path.replace(/\/$/, '')
  return {
    id: 'stage-files',
    title: '还没暂存的改动',
    keyOf: (f) => f.path,
    candidates: (q) => rankBy(q, files, bare),
    render: (f, q) => changeRow(bare(f), !!f.isDir, GIT_STATUS_LABEL[f.status], q),
    actions: [{ key: 's', label: '暂存', run: stage }]
  }
}

const stateOf = (c: Change): string =>
  GIT_STATUS_LABEL[c.status] + (c.staged ? (c.unstaged ? ' · 一半已暂存' : ' · 已暂存') : '')

export function lsGit(projectId: string, deps: LsGitDeps): { sources: AnyHelmSource[]; load: () => void } {
  const { git } = deps
  interface Loaded {
    repo: boolean
    changes: Change[]
    branches: Branch[]
    stashes: readonly GitStashEntry[]
  }
  const none: Loaded = { repo: false, changes: [], branches: [], stashes: [] }
  let data: Loaded | null = null
  let flying: Promise<Loaded> = Promise.resolve(none)

  /** 面板先开、这三趟后到:等它们回来再开的话,那一拍里打的字会落进原来那个框。 */
  const load = (): void => {
    data = null
    changes.title = '改动的文件'
    branches.title = '分支'
    flying = Promise.all([git.status(projectId), git.branches(projectId), git.stashList(projectId)])
      .then(([st, br, sl]): Loaded => {
        if (!st.isRepo) {
          message('这个项目不是 git 仓库,只列文件')
          return none
        }
        const { rows, outside } = mergeChanges(st.files, st.prefix)
        if (outside > 0) changes.title = `改动的文件 · 另有 ${outside} 个在项目目录外面`
        branches.title = br.current ? `分支 · 现在在 ${br.current}` : '分支 · 现在不在任何分支上'
        if (!sl.ok) message(`读不到放一边的改动:${sl.error}`)
        return { repo: true, changes: rows, branches: branchRows(br), stashes: sl.entries }
      })
      .catch((e: unknown) => {
        message(`读不到 git 状态:${e instanceof Error ? e.message : String(e)}`)
        return none
      })
      .then((d) => (data = d))
  }
  const from =
    <T,>(pick: (d: Loaded, q: string) => readonly T[]) =>
    (q: string): readonly T[] | Promise<readonly T[]> =>
      data ? pick(data, q) : flying.then((d) => pick(d, q))

  const each = (cs: readonly Change[], done: string, f: (c: Change) => Promise<OpResult>): Promise<void> => reportEach(cs, (c) => c.rel, done, f)
  const say = (r: OpResult, done: string): void => message(r.ok ? done : friendlyGitError(r.error))

  const checkout = async (b: Branch, stashed = false): Promise<void> => {
    if (b.current) return message(`已经在 ${b.name} 上了`)
    const to = b.remote ? localName(b.name) : b.name
    const r = await (b.remote ? git.checkoutRemote(b.name, projectId) : git.checkout(b.name, projectId)).catch(failed)
    const kept = stashed ? ',刚才那些改动放在一边(⌃X ⌃L 里能取回)' : ''
    if (r.ok) return message(`切到 ${to}${kept}`)
    // 判据同 git 面板那条「先放一边,再切到 X」(editor/git.tsx 的 doCheckout)。
    if (stashed || !/would be overwritten|local changes/i.test(r.error)) return message(friendlyGitError(r.error) + kept)
    if (!(await deps.ask('没提交的改动和它冲突', `先放一边,再切到 ${to}`, [to]))) return
    const s = await git.stashPush(undefined, projectId).catch(failed)
    if (!s.ok) return message(friendlyGitError(s.error))
    await checkout(b, true)
  }

  const [, ...fileActs] = fileActions<Change>(
    deps,
    (c) => c.rel,
    (c) => c.dir
  )
  const changes: HelmSource<Change> = {
    id: 'ls-git-status',
    title: '改动的文件',
    keyOf: (c) => c.path,
    candidates: from((d, q) => rankBy(q, d.changes, (c) => c.rel)),
    render: (c, q) => changeRow(c.rel, c.dir, stateOf(c), q),
    actions: [
      {
        key: 'o',
        label: '打开',
        hint: '在「代码」里打开',
        run: (cs) => {
          const gone = cs.filter((c) => c.gone)
          for (const c of cs) if (!c.gone) (c.dir ? deps.openDir : deps.open)(c.rel)
          if (gone.length > 0) message(`${gone.map((c) => c.rel).join('、')} 已经删掉了,打不开`)
        }
      },
      {
        key: 'g',
        label: '暂存',
        run: (cs) => {
          const todo = cs.filter((c) => c.unstaged)
          if (todo.length === 0) return message('这些都已经暂存了')
          return each(todo, '暂存了', (c) => git.stage(c.path, projectId))
        }
      },
      {
        key: 'u',
        label: '取消暂存',
        run: (cs) => {
          const todo = cs.filter((c) => c.staged)
          if (todo.length === 0) return message('这些都还没暂存')
          return each(todo, '取消暂存了', (c) => git.unstage(c.path, c.renamedFrom, projectId))
        }
      },
      {
        key: 'k',
        label: '放弃改动',
        hint: '先列出来问一句;没被 git 记过的新文件会删掉',
        run: async (cs) => {
          // 放弃的是工作区里还没暂存的那一半,全暂存了的对它没有动作可做。
          const todo = cs.filter((c) => c.unstaged)
          if (todo.length === 0) return message('这些改动都暂存了 —— 先取消暂存,才放弃得掉')
          const isNew = (c: Change): string => (c.dir ? '(整个新文件夹,放弃就是连里面的全删掉)' : '(新文件,放弃就是删掉)')
          const rows = todo.map((c) => c.rel + (c.status === 'U' ? isNew(c) : ''))
          if (!(await deps.ask('要放弃的改动', gitWarn.discardFiles(todo.length), rows))) return
          await each(todo, '放弃了改动:', (c) => git.discard(c.path, projectId))
        }
      },
      ...fileActs
    ]
  }

  const branches: HelmSource<Branch> = {
    id: 'ls-git-branches',
    title: '分支',
    keyOf: (b) => b.name,
    candidates: from((d, q) => {
      // 还没打字时只摆头几条本地的:远程分支动辄上百,会把后面几段全挤出去。
      const idle = !q.trim()
      const all = idle ? d.branches.filter((b) => !b.remote).slice(0, IDLE_MAX) : rankBy(q, d.branches, (b) => b.name)
      branches.overflow = idle ? d.branches.length - all.length : 0
      return all
    }),
    render: (b, q) => ({
      main: b.name,
      mainHits: candidateHits(q, b.name),
      meta: b.current ? '现在就在这条上' : b.remote ? `远程的,切过去会在本地建一条 ${localName(b.name)}` : ''
    }),
    markable: false,
    actions: [
      { key: 'c', label: '切过去', bulk: false, run: (bs) => checkout(bs[0]) },
      {
        key: 'w',
        label: '复制分支名',
        bulk: false,
        run: (bs) => {
          window.api.clipboard.writeText(bs[0].name)
          message(`复制了 ${bs[0].name}`)
        }
      }
    ]
  }

  const byPath = new Map(deps.opened.map((o) => [o.path, o]))
  const opened = fileSource(
    projectId,
    { ...deps, open: (p) => byPath.get(p)?.show() },
    undefined,
    [...byPath.keys()],
    { id: 'ls-git-opened', title: '已打开的', when: (p) => (byPath.get(p)?.dirty ? '没存' : undefined) }
  )
  const files = fileSource(projectId, deps, IDLE_MAX, undefined, {
    idlePool: deps.recent.slice(0, IDLE_MAX),
    recent: deps.recent
  })

  const stashes: HelmSource<GitStashEntry> = {
    id: 'ls-git-stashes',
    title: '放一边的改动',
    keyOf: (s) => s.hash,
    candidates: from((d, q) => rankBy(q, d.stashes, (s) => s.message)),
    render: (s, q) => ({
      main: s.message,
      mainHits: candidateHits(q, s.message),
      mainProse: true,
      key: timeAgo(s.date),
      keyProse: true
    }),
    markable: false,
    actions: [
      {
        key: 'a',
        label: '取回,但这条留着',
        bulk: false,
        run: async ([s]) => say(await git.stashApply(s.index, s.hash, projectId).catch(failed), '取回来了,那条还留着')
      },
      {
        key: 'p',
        label: '取回(并从列表里删掉)',
        bulk: false,
        run: async ([s]) => say(await git.stashPop(s.index, s.hash, projectId).catch(failed), '取回来了')
      },
      {
        key: 'd',
        label: '丢掉',
        hint: '先问一句',
        bulk: false,
        run: async ([s]) => {
          if (!(await deps.ask('要丢掉的', gitWarn.dropStash(`「${s.message}」`), [s.message]))) return
          say(
            await git.stashDrop(s.index, s.hash, projectId).catch(failed),
            `丢掉了 —— ${gitUndo.stash(s.hash.slice(0, 10))}`
          )
        }
      }
    ]
  }

  const create = async (name: string, go: boolean): Promise<void> =>
    say(
      await git.createBranch(name, { checkout: go }, projectId).catch(failed),
      go ? `新建了分支 ${name},已经切过去` : `新建了分支 ${name}`
    )
  const fresh: HelmSource<string> = {
    id: 'ls-git-new-branch',
    title: '新建分支',
    keyOf: () => 'new',
    // 分支名里不能有空白:打成两个词是在筛,不是在起名字。
    candidates: from((d, q) => {
      const name = q.trim()
      return d.repo && name && !/\s/.test(name) && !d.branches.some((b) => b.name === name) ? [name] : []
    }),
    render: (name) => ({ main: name, meta: '从现在这条分支长出来' }),
    markable: false,
    actions: [
      { key: 'n', label: '新建并切过去', bulk: false, run: ([name]) => create(name, true) },
      { key: 's', label: '只新建,人留在这儿', bulk: false, run: ([name]) => create(name, false) }
    ]
  }

  return { sources: [changes, branches, opened, files, stashes, fresh], load }
}
