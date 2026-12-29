// **找文件**(⌃X ⌃F)—— 一级一级走目录,emacs 的 `helm-find-files`。
//
// 它和「项目里找文件」(⌥M p f,helm-sources.ts 的 fileSource)是两件事:那条在整个项目的
// 文件名里模糊搜,这条的输入框里是一个**路径**,列出来的恒是那一级目录里的东西。
// 每条行为的依据在 设计文档 §2(真 helm 跑出来的)。
//
// 路径一律相对项目根;根自己是空串。

import { fileActions, type FileSourceDeps } from './helm-sources'
import { candidateHits, rankCandidates } from './emacs/minibuffer'
import { baseName, dirName } from './ui-shared'
import type { HelmSource, HelmStep } from './emacs/helm'
import type { FsEntry } from '../../shared/fs'

/** 一条候选。`dot` = 这一级目录自己,`dotdot` = 上一级;两者的 `path` 都是它们**指的那个目录**。 */
export interface FindEntry {
  path: string
  kind: 'file' | 'dir' | 'dot' | 'dotdot'
}

export interface NewEntry {
  path: string
  dir: boolean
}

export interface FindFileDeps extends FileSourceDeps {
  /** 列一级目录。不存在的目录回空数组(fs.list 就是这样)。 */
  list: (dir: string) => Promise<readonly FsEntry[]>
  /** `.` 上回车:在文件树里摊开这个目录(= 原版的 dired)。 */
  openDir: (dir: string) => void
  /** 建一个文件(连同还没有的那几级目录)并打开,或者建一个目录。 */
  create: (e: NewEntry) => void
  /** 项目名,画在抬头里当根。 */
  root: string
}

export interface FindFile {
  sources: [HelmSource<FindEntry>, HelmSource<NewEntry>]
  /** ⌃L / ←:上一级。 */
  up: (q: string, cur: unknown) => HelmStep | null
  /** 扔掉目录缓存(每次开面板都要 —— helm-resume 把同一份源再开一遍)。 */
  reset: () => void
}

/** 目录 + 名字。`''` 当根,不留多余的斜杠。 */
function join(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name
}

/** 走进某个目录之后输入框里该是什么。 */
export function dirQuery(dir: string): string {
  return dir ? `${dir}/` : ''
}

/**
 * 输入框里的字 → 哪一级目录 + 正在打的名字。
 *
 * 开头的 `/` 是项目根(出不去);`//` 之后重新从根开始(emacs 就是这么用的);
 * `..` 和 `.` 当场算掉 —— `src/../` 就是根。
 */
export function parseFindQuery(q: string): { dir: string; base: string } {
  const restart = q.lastIndexOf('//')
  const s = (restart >= 0 ? q.slice(restart + 2) : q).replace(/^\/+/, '')
  const cut = s.lastIndexOf('/')
  const out: string[] = []
  for (const seg of cut >= 0 ? s.slice(0, cut).split('/') : []) {
    if (!seg || seg === '.') continue
    if (seg === '..') out.pop()
    else out.push(seg)
  }
  return { dir: out.join('/'), base: s.slice(cut + 1) }
}

/**
 * 在一级目录里按 `base` 挑。一个字只认字面子串(原版如此 —— 一个字的模糊匹配等于没筛),
 * 两个字起走全仓共用的那套排序;**名字以它开头的恒排最前**。
 */
export function rankNames(base: string, names: readonly string[]): string[] {
  const low = base.toLowerCase()
  const hit =
    [...base].length === 1 ? names.filter((n) => n.toLowerCase().includes(low)) : rankCandidates(base, names)
  const head = hit.filter((n) => n.toLowerCase().startsWith(low))
  return head.length === 0 ? [...hit] : [...head, ...hit.filter((n) => !n.toLowerCase().startsWith(low))]
}

export function findFile(deps: FindFileDeps): FindFile {
  // 目录列表按**这一次开面板**缓存:退回上一级不该再等一趟 IPC,而面板一关它就作废。
  const seen = new Map<string, readonly FsEntry[]>()
  const flying = new Map<string, Promise<readonly FsEntry[]>>()
  const list = (dir: string): readonly FsEntry[] | Promise<readonly FsEntry[]> => {
    const done = seen.get(dir)
    if (done) return done
    const p =
      flying.get(dir) ??
      deps
        .list(dir)
        .catch(() => [])
        .then((es) => {
          // 目录和文件**混排按字母**(原版就是;fs.list 给的是目录在前)。
          const sorted = [...es].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
          seen.set(dir, sorted)
          return sorted
        })
    flying.set(dir, p)
    return p
  }
  const then = <A, B>(v: A | Promise<A>, f: (a: A) => B | Promise<B>): B | Promise<B> =>
    v instanceof Promise ? v.then(f) : f(v)
  /** 目录在不在。空目录和不存在的目录列出来一样是空的,只能去上一级里认它的名字。 */
  const exists = (dir: string): boolean | Promise<boolean> =>
    !dir
      ? true
      : then(list(dir), (es) =>
          es.length > 0
            ? true
            : then(list(dirName(dir)), (up) => up.some((e) => e.type === 'dir' && e.name === baseName(dir)))
        )

  const files: HelmSource<FindEntry> = {
    id: 'find-file',
    title: deps.root,
    keyOf: (e) => (e.kind === 'dot' ? join(e.path, '.') : e.kind === 'dotdot' ? `${e.path}/..` : e.path),
    candidates: (q) => {
      const { dir, base } = parseFindQuery(q)
      files.title = `${deps.root}/${dirQuery(dir)}`
      return then(list(dir), (es) => {
        const kind = new Map(es.map((e) => [e.name, e.type]))
        const names = es.map((e) => e.name)
        const rows = (base ? rankNames(base, names) : names).map(
          (n): FindEntry => ({ path: join(dir, n), kind: kind.get(n) ?? 'file' })
        )
        if (base) return rows
        const dots: FindEntry[] = [{ path: dir, kind: 'dot' }]
        if (dir) dots.push({ path: dirName(dir), kind: 'dotdot' })
        return [...dots, ...rows]
      })
    },
    render: (e, q) => {
      if (e.kind === 'dot') return { main: '.', meta: '这个目录自己 —— 回车在文件树里摊开它', icon: '.', iconDir: true }
      if (e.kind === 'dotdot') return { main: '..', meta: '上一级', icon: '..', iconDir: true }
      const name = baseName(e.path)
      return {
        main: name,
        mainHits: candidateHits(parseFindQuery(q).base, name),
        meta: e.kind === 'dir' ? '目录' : '',
        icon: name,
        iconDir: e.kind === 'dir',
        title: e.path
      }
    },
    fill: (e) => (e.kind === 'file' ? e.path : dirQuery(e.path)),
    enter: (e, q) => into(e, q),
    persist: (e, q) => {
      if (e.kind === 'dot') return { say: '已经在这个目录里了' }
      if (e.kind !== 'file') return into(e, q)
      // 第一次补全文件名,第二次才是下面那条 follow(打开,面板不关)。
      return q === e.path ? null : { q: e.path, at: e.path }
    },
    persistHint: '进目录 / 补全',
    follow: (e) => deps.open(e.path),
    followAuto: false,
    actions: fileActions<FindEntry>(
      deps,
      (e) => e.path,
      (e) => e.kind !== 'file'
    )
  }

  const into = (e: FindEntry, q: string): HelmStep | null => {
    if (e.kind === 'dir') return { q: dirQuery(e.path) }
    if (e.kind === 'dotdot') return { q: dirQuery(e.path), at: parseFindQuery(q).dir }
    return null
  }

  const fresh: HelmSource<NewEntry> = {
    id: 'find-new',
    title: '新建',
    keyOf: (e) => e.path,
    candidates: (q) => {
      const { dir, base } = parseFindQuery(q)
      if (base === '.' || base === '..') return []
      if (base) {
        return then(list(dir), (es) => (es.some((e) => e.name === base) ? [] : [{ path: join(dir, base), dir: false }]))
      }
      return then(exists(dir), (yes) => (yes ? [] : [{ path: dir, dir: true }]))
    },
    render: (e) => ({
      main: e.dir ? `${e.path}/` : e.path,
      meta: e.dir ? '新建这个目录' : '新建这个文件(还没有的目录一起建)',
      icon: baseName(e.path),
      iconDir: e.dir
    }),
    markable: false,
    actions: [{ key: 'n', label: '新建', hint: '文件建好就打开;目录先问一句', bulk: false, run: (es) => deps.create(es[0]) }]
  }

  return {
    sources: [files, fresh],
    reset: () => {
      seen.clear()
      flying.clear()
    },
    up: (q, cur) => {
      const { dir, base } = parseFindQuery(q)
      // 正在打名字:先退回这一级(停在刚才高亮的那条上),再按才是上一级。
      if (base) {
        const e = cur as Partial<FindEntry> | undefined
        return { q: dirQuery(dir), at: e?.kind ? files.keyOf(e as FindEntry) : undefined }
      }
      if (!dir) return { say: '已经在项目根了' }
      return { q: dirQuery(dirName(dir)), at: dir }
    }
  }
}
