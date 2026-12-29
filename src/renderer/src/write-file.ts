// **另存为**(⌃X ⌃W)—— 把手上这份文件存到另一个路径,再切过去(Emacs 的 write-file)。
//
// 存的是编辑器里**此刻**的内容,没存的改动跟着走到新文件;原来那份留在盘上不动。
// 问路径、问要不要覆盖都由 App 注入,这儿只管次序:先问全,一口气写,写成了才切。

import { parseFindQuery } from './find-file'
import { baseName } from './ui-shared'
import type { FsEntry } from '../../shared/fs'

/** 右边此刻开着的那份文件。 */
export interface OpenDoc {
  path: string
  /** null = 手上没有完整的正文:图片、二进制,或者太大只读了一段。 */
  text: string | null
  /** 有没存的改动。 */
  dirty: boolean
  /** 验证镜像的根;项目里的(以及项目外绝对路径的)给 null。镜像里同一个路径是**另一个**文件。 */
  root: string | null
  /** 没存的改动已经写进别处了 —— 清掉「没存」,切走时别再写回原来那份。 */
  settled: () => void
}

/** 问「存到哪儿」要用的那几样。 */
export interface AskWhereDeps {
  /** 底栏问一句路径。null = 取消。 */
  ask: (initial: string) => Promise<string | null>
  /** 列一级目录(`''` = 项目根);不存在的回空数组。 */
  list: (dir: string) => Promise<readonly FsEntry[]>
  exists: (path: string) => Promise<boolean>
  confirm: (title: string, label: string, path: string) => Promise<boolean>
}

export interface WriteFileDeps extends AskWhereDeps {
  /** 连同还没有的目录一起建。 */
  write: (path: string, text: string) => Promise<{ ok: boolean }>
  /** 填的就是原来那个路径时:照常保存(磁盘上那份被别人改过,由它去拦)。 */
  saveHere: () => Promise<string>
  open: (path: string) => void
}

const join = (dir: string, name: string): string => (dir ? `${dir}/${name}` : name)

/**
 * 问 `path` 这份东西存到哪儿:要盖掉一个文件、要新建一个目录,都先问过。
 * `same` = 填的就是它自己时怎么办(镜像里的那份没有「它自己」,同一个路径是另一个文件)。
 * 回 `said` 就是到此为止,底栏该说的那句;null = 人自己取消的,不用说。
 */
export async function askWhere(
  path: string,
  deps: AskWhereDeps,
  same: (() => string | Promise<string>) | null
): Promise<{ to: string } | { said: string | null }> {
  // 项目外的文件(绝对路径)给不出项目里的位置,只把名字带过来。
  const typed = await deps.ask(path.startsWith('/') ? baseName(path) : path)
  if (typed === null) return { said: null }
  const said = typed.trim()
  if (!said) return { said: '没写路径,没有存' }
  // 结尾的 `.` / `..` 是目录不是名字,补一道斜杠它才会被算掉。
  const at = parseFindQuery(/(^|\/)\.\.?$/.test(said) ? `${said}/` : said)
  const isDir = async (path: string): Promise<boolean> => {
    if (!path) return true
    const up = parseFindQuery(path)
    return (await deps.list(up.dir)).some((e) => e.type === 'dir' && e.name === up.base)
  }
  const named = join(at.dir, at.base)
  // 填的是一个目录(结尾带 /,或者那儿本来就有这么个目录):放进去,名字照旧。
  const dir = !at.base || (await isDir(named)) ? named.replace(/\/$/, '') : at.dir
  const to = dir === at.dir && at.base ? named : join(dir, baseName(path))
  if (to === path && same) return { said: await same() }

  if (await deps.exists(to)) {
    if (!(await deps.confirm('已经有这个文件了', '覆盖它', to))) return { said: null }
  } else if (!(await isDir(dir))) {
    if (!(await deps.confirm('还没有这个目录', '建这个目录,再存进去', `${dir}/`))) return { said: null }
  }
  return { to }
}

/** 回底栏该说的那句;null = 人自己取消的,不用说。 */
export async function writeFileAs(doc: OpenDoc | null, deps: WriteFileDeps): Promise<string | null> {
  if (!doc) return '没有开着的文件,没东西可另存'
  if (doc.text === null) return `「${baseName(doc.path)}」不是能整个写出去的文本,没法另存`

  const where = await askWhere(doc.path, deps, doc.root === null ? deps.saveHere : null)
  if ('said' in where) return where.said
  const { to } = where
  if (!(await deps.write(to, doc.text)).ok) return `没存上 ${to}`
  doc.settled()
  deps.open(to)
  return `已另存为 ${to}`
}
