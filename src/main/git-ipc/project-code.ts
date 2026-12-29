// 只读地看一个项目的代码,**给模型用的那几样**(能力 `agent.read`)。全部只用 git 的只读命令:
// 出不了仓库,看的是指定的那个提交而不是工作区(没提交的 `.env` 看不到),远程项目也一样能用。
//
// 参数来自模型,一律不可信:提交按字符集收、不许像选项,路径放在 `--` 后面;不跑仓库配置里的外部 diff / textconv。
// 每样都回一段给模型看的文字;看不了就抛,文案同样是给模型看的。
import { run, withGitOp, withRepoRoute, type GitRun } from '../git-run'
import { redactSecrets } from '../git-redact'
import { reachProject } from './project-remotes'

/** 一次最多回多少字。再多就让模型缩小范围,不是悄悄截掉。 */
const OUT_MAX = 40_000
const LINE_MAX = 400
const FILE_LINES = 400
const HITS_MAX = 200
const LIST_MAX = 600
const LOG_MAX = 50
const GIT_BUFFER = 8 * 1024 * 1024

export interface ProjectCode {
  /** 本地没有的那几个提交。 */
  missing(revs: readonly string[]): Promise<string[]>
  file(a: { rev: string; path: string; from?: number | undefined }): Promise<string>
  search(a: { rev: string; pattern: string; path?: string | undefined }): Promise<string>
  list(a: { rev: string; dir?: string | undefined; recursive?: boolean | undefined }): Promise<string>
  log(a: { rev: string; since?: string | undefined; path?: string | undefined; limit?: number | undefined }): Promise<string>
  diff(a: { from: string; to: string; path?: string | undefined; stat?: boolean | undefined }): Promise<string>
}

const REV = /^[A-Za-z0-9][A-Za-z0-9._/@{}^~+-]{0,199}$/
const isRev = (v: string): boolean => REV.test(v) && !v.includes('..')
const rev = (v: string): string => {
  if (!isRev(v)) throw new Error(`提交写得不对:${v.slice(0, 80)}(写提交号、分支名或标签)`)
  return v
}
const path = (v: string): string => {
  const p = v.trim().replace(/^(\.?\/)+/, '').replace(/\/+$/, '')
  if (p.includes('\0') || p.split('/').includes('..')) throw new Error('路径要从仓库根写起,不能带 ..')
  return p
}
const NO_REV = /unknown revision|bad revision|bad object|not a valid object name|invalid object name|ambiguous argument|not a tree object/i

function why(r: GitRun, what: string): Error {
  if (r.timedOut) return new Error(`${what}太久没跑完,缩小范围再试`)
  if (NO_REV.test(r.stderr)) return new Error(`本地没有这个提交:${firstLine(r.stderr)}`)
  return new Error(`${what}没成:${firstLine(r.stderr) || 'git 没跑成'}`)
}
const firstLine = (s: string): string => redactSecrets(s.trim().split('\n')[0]!.slice(0, 200)).text
const cut = (l: string): string => (l.length > LINE_MAX ? `${l.slice(0, LINE_MAX)}…(这行太长,截了)` : l)

/** 收尾:去凭据、封顶。`more` = 截掉时告诉模型怎么缩小范围。 */
function out(text: string, more: string): string {
  const t = redactSecrets(text).text
  if (t.length <= OUT_MAX) return t || '(空的)'
  const at = t.lastIndexOf('\n', OUT_MAX)
  return `${t.slice(0, at > 0 ? at : OUT_MAX)}\n…(后面还有,没给全。${more})`
}

export async function openProjectCode(projectId: string, channel: string): Promise<{ ok: true; code: ProjectCode } | { ok: false; error: string }> {
  const at = await reachProject(projectId)
  if (!at.ok) return at
  const git = (cwd: string, argv: string[], cls: 'read-fast' | 'read-heavy' = 'read-heavy'): Promise<GitRun> =>
    // 工具是 SDK 回调进来的,不在任何一次操作的上下文里 —— 每条自己挂。
    withRepoRoute(cwd, at.host, () => withGitOp(channel, projectId, () => run(['--no-optional-locks', ...argv], { cwd, class: cls, expectFailure: true, maxBuffer: GIT_BUFFER })))
  // 从仓库根跑:项目可能是仓库里的一个子目录,而改动和依赖常在它外面。
  const top = await git(at.dir, ['rev-parse', '--show-toplevel'], 'read-fast')
  const root = top.stdout.replace(/\n$/, '')
  if (!top.ok || !root) return { ok: false, error: /not a git repository/i.test(top.stderr) ? '这个项目不是 git 仓库' : why(top, '打开仓库').message }
  const g = (...argv: string[]): Promise<GitRun> => git(root, argv)

  const code: ProjectCode = {
    missing: async (revs) => {
      const bad: string[] = []
      for (const r of revs) if (!isRev(r) || !(await git(root, ['cat-file', '-e', `${r}^{commit}`], 'read-fast')).ok) bad.push(r)
      return bad
    },
    file: async ({ rev: r, path: p, from }) => {
      const res = await g('cat-file', 'blob', `${rev(r)}:${path(p)}`)
      if (!res.ok && !res.bufferOverflow) {
        // 提交不存在时 git 报的也是「path … does not exist in …」。
        if (/does not exist|exists on disk, but not in/i.test(res.stderr)) throw new Error((await code.missing([r])).length ? `本地没有这个提交:${r}` : `${r} 里没有 ${path(p)}`)
        throw why(res, '读文件')
      }
      if (res.stdout.slice(0, 8000).includes('\0')) throw new Error(`${path(p)} 是二进制文件`)
      const lines = res.stdout.split('\n')
      if (lines.at(-1) === '') lines.pop()
      const start = Math.max(1, Math.floor(from ?? 1))
      const part = lines.slice(start - 1, start - 1 + FILE_LINES)
      if (!part.length) return `(这个文件一共 ${lines.length} 行)`
      const end = start - 1 + part.length
      const tail = end < lines.length ? `\n…(一共 ${lines.length} 行,接着看传 from: ${end + 1})` : ''
      return out(part.map((l, i) => `${start + i}\t${cut(l)}`).join('\n') + tail, '用 from 指定从第几行看起')
    },
    search: async ({ rev: r, pattern, path: p }) => {
      if (!pattern || pattern.includes('\0') || pattern.includes('\n')) throw new Error('要搜的内容写一行')
      const res = await g('grep', '-n', '-I', '-E', '--no-color', '--full-name', '-e', pattern, rev(r), '--', ...(p ? [path(p)] : []))
      if (!res.ok && !res.bufferOverflow) {
        if (res.code === 1 && !res.stderr.trim()) return '没搜到'
        throw why(res, '搜索')
      }
      const hits = res.stdout.split('\n').filter(Boolean)
      const text = hits.slice(0, HITS_MAX).map((l) => cut(l.startsWith(`${r}:`) ? l.slice(r.length + 1) : l)).join('\n')
      const more = hits.length > HITS_MAX || res.bufferOverflow
      return out(text + (more ? `\n…(只给了前 ${HITS_MAX} 处,把内容写具体一点,或者用 path 限定目录)` : ''), '把内容写具体一点,或者用 path 限定目录')
    },
    list: async ({ rev: r, dir, recursive }) => {
      const d = dir ? path(dir) : ''
      const res = await g('ls-tree', '-z', ...(recursive ? ['-r'] : []), d ? `${rev(r)}:${d}` : rev(r))
      if (!res.ok && !res.bufferOverflow) throw why(res, '列文件')
      const all = res.stdout.split('\0').filter(Boolean).map((l) => {
        const tab = l.indexOf('\t')
        return l.slice(tab + 1) + (/^\d+ tree /.test(l) ? '/' : '')
      })
      return out(all.slice(0, LIST_MAX).join('\n') + (all.length > LIST_MAX ? `\n…(一共 ${all.length} 个,只给了前 ${LIST_MAX} 个,用 dir 看小一点的目录)` : ''), '用 dir 看小一点的目录')
    },
    log: async ({ rev: r, since, path: p, limit }) => {
      const n = Math.min(LOG_MAX, Math.max(1, Math.floor(limit ?? 20)))
      const res = await g('log', '--no-color', '--no-show-signature', '--date=short', '--format=%h %ad %an%n  %s%n%w(0,2,2)%-b', '-n', String(n), since ? `${rev(since)}..${rev(r)}` : rev(r), '--', ...(p ? [path(p)] : []))
      if (!res.ok) throw why(res, '看历史')
      return res.stdout.trim() ? out(res.stdout.trimEnd(), '用 limit 少看几个') : '没有提交'
    },
    diff: async ({ from, to, path: p, stat }) => {
      const res = await g('diff', '--no-ext-diff', '--no-textconv', '--no-color', ...(stat ? ['--stat=200'] : []), rev(from), rev(to), '--', ...(p ? [path(p)] : []))
      if (!res.ok && !res.bufferOverflow) throw why(res, '看改动')
      return res.stdout.trim() ? out(res.stdout.split('\n').map(cut).join('\n'), '先用 stat 看改了哪些文件,再用 path 一个一个看') : '没有改动'
    }
  }
  return { ok: true, code }
}
