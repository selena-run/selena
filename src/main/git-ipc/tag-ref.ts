// P3-5(见 设计文档)拆出来的一域:ref 总览(cherries)+ tag。

import { git, gitWrite, gitNet, withRepoDir, opResult, NOT_REPO, BAD_INPUT, ERR_CAP, afterWrite, on } from './shared'
import { safeTagName, safeRef, safeRemote } from './args'
import { classifyNet } from '../git-classify'
import type {
  GitRefList,
  GitRefRow,
  GitCherry,
  GitCherryList,
  GitTagList,
  GitOpResult,
  GitNetResult
} from '../../shared/git'
import { CH } from '../../shared/api/channels'

// ── ref 总览与 cherries(magit 的 `y` / `Y`)─────────────────────────────────

/** `for-each-ref` 的字段顺序。加字段要**同时**改这里和 rowOf 的下标。 */
const REF_FIELDS = [
  '%(refname)',
  '%(objectname)',
  '%(*objectname)',
  '%(upstream:short)',
  '%(upstream:track)',
  '%(contents:subject)',
  '%(*contents:subject)',
  '%(HEAD)'
] as const

/**
 * 一条 `%(upstream:track)`。git 给的是 `[ahead 2, behind 1]` / `[behind 3]` / `[gone]` / 空。
 *
 * ⚠️ **正则只认数字,不认那两个英文词的顺序** —— `ahead` 和 `behind` 各自独立匹配,因为只有
 * 一侧时 git 只写那一侧。另外这串**会跟着 git 的语言设置变**(中文 locale 下是别的词),所以
 * 调命令的地方钉了 `LC_ALL=C`(见 gitEnv)—— 那一层塌了这里就只会读出 0/0,不会读错。
 */
function parseTrack(s: string): { ahead: number; behind: number; gone: boolean } {
  if (s.includes('gone')) return { ahead: 0, behind: 0, gone: true }
  const a = /ahead (\d+)/.exec(s)
  const b = /behind (\d+)/.exec(s)
  return { ahead: a ? Number(a[1]) : 0, behind: b ? Number(b[1]) : 0, gone: false }
}

/**
 * `y` 那一屏:本地分支 / 远端跟踪 / 标签,一条 `for-each-ref` 全取回来。
 *
 * ⚠️ 用一条命令而不是三条,是因为三条之间会插进别的写操作 —— 三段列表各自是不同时刻的样子,
 * 屏幕上就会出现"这条分支在上半屏有、下半屏没有"。
 */
async function refsList(pid: unknown): Promise<GitRefList> {
  const bad = (why: string): GitRefList => ({ ok: false, branches: [], remotes: [], tags: [], error: why })
  return withRepoDir(pid, bad('这个项目不是 git 仓库。'), async (dir) => {
    // 字段之间用 \0 隔开:提交标题里什么字符都可能有,除了 \0。行之间仍用换行 —— refname
    // 不可能含换行,而 `%(contents:subject)` 按定义只有一行。
    const r = await git(
      ['for-each-ref', `--format=${REF_FIELDS.join('%00')}`, 'refs/heads', 'refs/remotes', 'refs/tags'],
      dir
    )
    if (!r.ok) return bad(r.stderr.trim().slice(0, ERR_CAP) || '列 ref 失败。')
    const out: GitRefList = { ok: true, branches: [], remotes: [], tags: [], error: '' }
    for (const line of r.stdout.split('\n')) {
      if (!line) continue
      const f = line.split('\0')
      if (f.length < REF_FIELDS.length) continue
      const full = f[0]
      // ⚠️ `refs/remotes/origin/HEAD` 是个**别名**(指向 origin/main),不是一条分支。留着的话
      //    同一条提交会在列表里出现两次,而删它的那条命令对别名根本不适用。
      if (full.endsWith('/HEAD')) continue
      const track = parseTrack(f[4])
      const row: GitRefRow = {
        name: full.replace(/^refs\/(heads|remotes|tags)\//, ''),
        // deref 优先:annotated tag 的本体 sha 和它指的提交不是一个东西。
        hash: f[2] || f[1],
        subject: f[6] || f[5],
        upstream: f[3],
        ahead: track.ahead,
        behind: track.behind,
        gone: track.gone,
        isHead: f[7] === '*'
      }
      if (full.startsWith('refs/heads/')) out.branches.push(row)
      else if (full.startsWith('refs/remotes/')) out.remotes.push(row)
      else out.tags.push(row)
    }
    return out
  })
}

/**
 * `Y` 那一屏:`git cherry -v <upstream> [head]`。
 *
 * ⚠️ 两端先各自 `rev-parse --verify` 并**直说是哪一端**解析不了 —— 同 {@link rangeDetail} 那条。
 * 这里尤其要紧:`git cherry` 对一个不存在的 upstream 会直接把整棵历史都算成 `+`,看起来像
 * "一条都没推上去",而真相是名字打错了。
 */
async function cherryList(upstream: unknown, head: unknown, pid: unknown): Promise<GitCherryList> {
  const up = safeRef(upstream)
  const hd = head === undefined || head === null || head === '' ? 'HEAD' : safeRef(head)
  const bad = (why: string): GitCherryList => ({
    ok: false,
    upstream: typeof upstream === 'string' ? upstream : '',
    head: typeof head === 'string' ? head : 'HEAD',
    commits: [],
    error: why
  })
  if (!up || !hd) return bad('要比的两条 ref 里有一个写法不合法。')
  return withRepoDir(pid, bad('这个项目不是 git 仓库。'), async (dir) => {
    for (const ref of [up, hd]) {
      const v = await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], dir, true)
      if (!v.ok || !v.stdout.trim())
        return bad(`解析不了 \`${ref}\` —— 它不是一条能找到的提交。`)
    }
    const r = await git(['cherry', '-v', up, hd], dir)
    if (!r.ok) return bad(r.stderr.trim().slice(0, ERR_CAP) || '比对失败。')
    const commits: GitCherry[] = []
    for (const line of r.stdout.split('\n')) {
      // 一行长这样:`+ 8c571a9… 标题`。标题可能是空的(有人真会提交一个空标题)。
      const m = /^([+-]) ([0-9a-f]{7,40})(?: (.*))?$/.exec(line)
      if (!m) continue
      commits.push({ mark: m[1] as '+' | '-', hash: m[2], subject: m[3] ?? '' })
    }
    return { ok: true, upstream: up, head: hd, commits, error: '' }
  })
}

// ── 标签(magit 的 `t`)───────────────────────────────────────────────────────

async function tagList(pid: unknown): Promise<GitTagList> {
  return withRepoDir(pid, { ok: false, tags: [], error: '这个项目不是 git 仓库。' }, async (dir) => {
    // ⚠️ 按 **creatordate 倒序**,不是字母序:`v1.10` 在字母序里排在 `v1.9` 前面,而人找的
    //    永远是"最近打的那几个"。`--sort` 前面那个 `-` 就是倒序。
    const r = await git(['tag', '--list', '--sort=-creatordate'], dir, true)
    if (!r.ok) return { ok: false, tags: [], error: r.stderr.trim().slice(0, ERR_CAP) }
    return { ok: true, tags: r.stdout.split('\n').map((s) => s.trim()).filter(Boolean), error: '' }
  })
}

async function tagCreate(
  name: unknown,
  opts: { at?: unknown; message?: unknown; sign?: boolean; force?: boolean; localUser?: unknown },
  pid: unknown
): Promise<GitOpResult> {
  const n = safeTagName(name)
  if (!n) return { ok: false, error: '标签名不能为空,且不能包含空格或特殊字符' }
  const at = opts.at === undefined || opts.at === null || opts.at === '' ? 'HEAD' : safeRef(opts.at)
  if (!at) return BAD_INPUT
  const msg = typeof opts.message === 'string' ? opts.message.trim().slice(0, 5000) : ''
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    // ⚠️ `-m` 一给,git 就当**带注释的标签**办(不用另给 `-a`);`-s` 也隐含带注释。
    //    没有说明又没签名 = 轻量标签,那只是一个指针 —— 界面上说清了这个区别。
    // `-u <key>` 自己就隐含签名(不用再给 `-s`)。只挡空白和开头的 `-` —— key id / email /
    // 指纹都是合法写法,白名单在这里不可能列全。
    const key = typeof opts.localUser === 'string' ? opts.localUser.trim() : ''
    if (key && (key.length > 200 || key.startsWith('-') || /[\s\x00-\x1f]/.test(key)))
      return { ok: false, error: 'gpg key 的写法不合法(不能有空格、不能以 - 开头)。' }
    const args = [
      'tag',
      ...(opts.force ? ['-f'] : []),
      ...(key ? [`--local-user=${key}`] : opts.sign ? ['-s'] : []),
      ...(msg ? ['-m', msg] : []),
      n,
      at
    ]
    const r = await gitWrite(args, dir)
    if (!r.ok) {
      // 打标签这条最常见的失败就是"已经有了" —— git 那句 `tag 'v1' already exists` 对着一屏
      // 中文界面很突兀,而且它没说该怎么办。
      if (/already exists/i.test(r.stderr))
        return { ok: false, error: `已经有一个叫 ${n} 的标签了 —— 想让它指到别处,回菜单开 -f(那会移动它)。` }
      return opResult(r)
    }
    return { ok: true, error: '' }
  })
}

async function tagDelete(name: unknown, pid: unknown): Promise<GitOpResult> {
  const n = safeTagName(name)
  if (!n) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    return opResult(await gitWrite(['tag', '-d', n], dir))
  })
}

/**
 * 清掉**远端已经没有**的本地标签(magit 的 `t p`)。
 *
 * ⚠️ **要联网**(得去问远端现在有哪些标签),所以回 {@link GitNetResult}。
 * ⚠️ 只做**一个方向**:删掉"本地有、远端没有"的那些。magit 还会反过来问"要不要把远端多出来
 * 的取下来" —— 那是一次 fetch,按 `f -t` 就是,不必在这条里再做一遍。
 * ⚠️ 远端一个标签都没有时**整条不做**:那多半是"这个远端根本没推过标签",而不是"你的标签
 * 全该删" —— 照字面做的话会把本地标签清光。
 */
async function tagPrune(remote: unknown, pid: unknown): Promise<GitNetResult> {
  const r = safeRemote(remote ?? 'origin')
  if (!r) return { ok: false, error: '远端名不合法。' }
  return withRepoDir(pid, { ok: false, error: '这个项目不是 git 仓库。' }, async (dir) => {
    const ls = await gitNet(['ls-remote', '--tags', r], dir)
    if (!ls.ok) return { ok: false, ...classifyNet(ls.stderr, ls.timedOut) }
    const onRemote = new Set(
      ls.stdout
        .split('\n')
        .map((line) => /refs\/tags\/(.+?)(\^\{\})?$/.exec(line.trim())?.[1] ?? '')
        .filter(Boolean)
    )
    if (onRemote.size === 0)
      return { ok: true, summary: `${r} 上一个标签都没有 —— 什么都没删(那多半是它从没推过标签)。` }
    const local = await git(['tag', '--list'], dir, true)
    if (!local.ok) return { ok: false, error: local.stderr.trim().slice(0, ERR_CAP) }
    const gone = local.stdout.split('\n').map((x) => x.trim()).filter((x) => x && !onRemote.has(x))
    if (gone.length === 0) return { ok: true, summary: `本地标签在 ${r} 上都还在,没什么要清的。` }
    const del = await gitWrite(['tag', '-d', ...gone], dir)
    if (!del.ok) return { ok: false, error: del.stderr.trim().slice(0, ERR_CAP) }
    return { ok: true, summary: `清掉了 ${gone.length} 个 ${r} 上已经没有的标签:\n${gone.slice(0, 12).join(' ')}` }
  })
}

export function registerTagRefHandlers(): void {
  on(CH.git.refs, (_e, pid: unknown): Promise<GitRefList> => refsList(pid))
  on(
    CH.git.cherries,
    (_e, upstream: unknown, head: unknown, pid: unknown): Promise<GitCherryList> =>
      cherryList(upstream, head, pid)
  )
  on(CH.git.tags, (_e, pid: unknown): Promise<GitTagList> => tagList(pid))
  on(CH.git.tagCreate, (_e, name: unknown, opts: unknown, pid: unknown): Promise<GitOpResult> => {
    // UNTRUSTED:两个开关只认字面 true;`at` / `message` 各自在 tagCreate 里过闸。
    const o = (opts ?? {}) as Record<string, unknown>
    return afterWrite(
      tagCreate(
        name,
        {
          at: o['at'],
          message: o['message'],
          sign: o['sign'] === true,
          force: o['force'] === true,
          localUser: o['localUser']
        },
        pid
      )
    )
  })
  on(CH.git.tagPrune, (_e, remote: unknown, pid: unknown): Promise<GitNetResult> => afterWrite(tagPrune(remote, pid)))
  on(CH.git.tagDelete, (_e, name: unknown, pid: unknown): Promise<GitOpResult> => afterWrite(tagDelete(name, pid)))
}
