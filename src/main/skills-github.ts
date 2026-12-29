// ─────────────────────────────────────────────────────────────────────────────
// 从 GitHub 仓库快装技能——设计文档 §3.P1(b)追加。对齐社区
// `npx skills add owner/repo --skill <name>` 的约定:一个仓库可能挂多个技能,每个技能是一个
// 含 SKILL.md 的目录;先「查找」列出仓库里所有 SKILL.md 供用户勾选,不是查完就自动全装。
// ─────────────────────────────────────────────────────────────────────────────
//
// ⚠️ **一个技能 = 一整个目录,不是一个 SKILL.md**(2026-09-03 修)。这里第一版只抓 SKILL.md
// 正文、再交给 `writeUserSkill` 重建一份,装出来的技能在真仓库上**是坏的**:拿
// `tt-a1i/archify` 实测,技能目录 `archify/` 有 192 个文件 / 7.26 MB,SKILL.md 通篇在说
// 「读 `schemas/` 里的 schema」「跑 `node bin/archify.mjs`」——附件一个都没装,模型照着做必然
// 撞 ENOENT。同一轮还查出另外两条**静默毁坏**:
//   ① `buildSkillDoc` 把正文截到 `MAX_SKILL_BODY`(8000)、description 截到 300,而 archify 的
//      SKILL.md 正文 ~15k / description 583 —— 装进去的是半篇手册,界面上看不出来。
//   ② 重建只保留 name/description,frontmatter 里的 `license`/`metadata`/`allowed-tools` 全丢。
// 所以现在:**目录内所有文件逐字下载、逐字落盘**(`installSkillFiles`),SKILL.md 不再重建。
//
// 仍然只用 GitHub 两个只读 REST 端点,不下整个仓库、不需要 git/tar/zip(仓库里没有任何 zip/tar
// 库,user-skills.ts 的"导入"那半已经明确裁掉了 zip 那条路——这里延续同一条裁剪):
//   1. Git Trees API(`GET /repos/{owner}/{repo}/git/trees/{branch}?recursive=1`)——拿到仓库
//      的完整文件路径列表(**连 mode 和 size**:可执行位只有这里有,raw 那边拿不到),筛出以
//      `SKILL.md` 结尾的那些当技能目录,其余按"最近的祖先技能目录"归属。
//   2. raw.githubusercontent.com ——按路径逐个把文件内容抓下来(二进制走 arrayBuffer)。
// 都是匿名只读请求,公开仓库不需要 token;仓库不存在/私有/限流都归一成"没查到",不把 GitHub
// 那边的错误细节透给用户。
//
// **为什么不下 tarball 一把梭**:同一次实测,archify 整仓 40.05 MB、技能目录只有 7.26 MB——
// 整仓 tar 要多下 5.5 倍,而且 tar/gz 解包要么引依赖要么手写。逐文件下(并发 8)多花的是请求数,
// raw.githubusercontent 是 CDN,不吃 api.github.com 那 60 次/小时的匿名额度。
//
// slug 优先取 SKILL.md frontmatter 的 `name`,没有就退回它所在目录名(仓库根目录下单文件的
// 技能退回仓库名)——跟 `importUserSkillDir` 的本地导入同一条规则,复用 learned-skills.ts 的
// `isSkillSlug`/`parseFrontmatterField`/`parseSkillDesc`/`parseSkillBody`。
//
// ⚠️ 装进来的技能正文会被塞进以后每次会话的技能清单、成为模型看到的指令的一部分——风险等级
// 和用户自己在技能面板里手打一份技能一样(user-commands.ts 文件头同一条论证);这里不做额外的
// 内容审查,但"查找"和"安装"是两步——UI 必须先让用户看到正文再点确认,不能一步到位。
// 装的东西现在**还包括可执行脚本**(`bin/*.mjs`),这条风险比第一版更实——所以查找阶段就要把
// 「这份技能带 N 个文件、X MB」摆在用户眼前,不能等他点完才知道下了 192 个文件。

import { isSkillSlug, parseFrontmatterField, parseSkillDesc, parseSkillBody } from './learned-skills'
import { installSkillFiles } from './user-skills'
import type { SkillFile } from './user-skills'

/** 一份技能最多几个文件。archify(目前见过最大的一份)192 个,留 2.5 倍余量。 */
export const MAX_SKILL_FILES = 500
/** 一份技能总字节上限。archify 7.26 MB。超了**整份拒**,不截断——半份技能比装不上更坏。 */
export const MAX_SKILL_BYTES = 32 * 1024 * 1024
/** 单个文件上限(archify 里最大的是 720 KB 的 example HTML)。 */
export const MAX_SKILL_FILE_BYTES = 8 * 1024 * 1024
/** 同时开几个 raw 下载。 */
const DOWNLOAD_CONCURRENCY = 8

export interface GithubSkillCandidate {
  /** 仓库里的路径,如 `skills/frontend-design/SKILL.md`——纯展示用,不参与写入。 */
  path: string
  slug: string
  description: string
  body: string
  /** 这份技能在仓库里的目录前缀(根目录技能是空串)。安装时按它圈定要下哪些文件。 */
  dir: string
  owner: string
  repo: string
  /** 解析好的分支(用户没写就是仓库默认分支)——安装时不再查一次。 */
  branch: string
  /** 这个目录下一共几个文件(含 SKILL.md 本身)。查找阶段就从 trees API 算出来。 */
  fileCount: number
  /** 这个目录下一共多少字节。 */
  byteCount: number
}

/** 装完一批的报告。**失败必须可见**:哪几份没装上、为什么,以及装上的那几份实际落了多少文件。 */
export interface GithubInstallReport {
  added: string[]
  /** 同名已存在,没动它。 */
  skipped: string[]
  failed: Array<{ slug: string; reason: GithubFailReason }>
  /** slug → 实际落盘的文件数/字节数。用来在界面上直接证伪"是不是又只装了个 SKILL.md"。 */
  installed: Record<string, { files: number; bytes: number }>
}

export type GithubFailReason =
  /** 候选形状不对 / owner-repo-branch 认不出来(IPC 边界不信任)。 */
  | 'ref'
  /** 仓库或那个目录在这个分支上找不着了。 */
  | 'not-found'
  | 'rate-limited'
  | 'network'
  /** 文件太多 / 太大,超过上限。 */
  | 'too-big'
  /** 有文件下不下来——**整份不装**,不留半份。 */
  | 'partial'
  /** 落盘失败(含路径穿越被闸住)。 */
  | 'io'

/** 解析 `owner/repo`、`owner/repo@branch`,或完整 GitHub URL(可选 `/tree/<branch>`)。 */
export function parseGithubRepoRef(input: unknown): { owner: string; repo: string; branch?: string } | null {
  if (typeof input !== 'string') return null
  const s = input.trim().replace(/\.git$/, '')
  if (!s) return null
  let m = /^(?:https?:\/\/)?github\.com\/([\w.-]+)\/([\w.-]+)(?:\/tree\/([\w./-]+))?\/?$/.exec(s)
  if (m) return { owner: m[1], repo: m[2], branch: m[3] }
  m = /^([\w.-]+)\/([\w.-]+)(?:@([\w./-]+))?$/.exec(s)
  if (m) return { owner: m[1], repo: m[2], branch: m[3] }
  return null
}

async function resolveDefaultBranch(owner: string, repo: string): Promise<string | null> {
  try {
    const r = await fetch(`https://api.github.com/repos/${owner}/${repo}`)
    if (!r.ok) return null
    const j = (await r.json()) as { default_branch?: unknown }
    return typeof j.default_branch === 'string' ? j.default_branch : null
  } catch {
    return null
  }
}

/** trees API 里的一个文件。`exec` 只有这里拿得到(raw 那边没有 mode)。 */
interface TreeBlob {
  path: string
  size: number
  exec: boolean
}

/**
 * 拉一次仓库全树。**symlink(mode 120000)和 submodule 直接剔掉**——symlink 在 trees API 里
 * 也是 `type: 'blob'`,照抓会把"链接目标那行字"当文件内容写下去,得到一个看着像文件的坏文件。
 *
 * `truncated: true` 是 GitHub 对超大仓库的截断信号。**这时候必须失败**:树不全 = 技能目录里
 * 少哪几个文件我们根本不知道,照装就是静默装了个残废。
 */
async function fetchTree(
  owner: string,
  repo: string,
  branch: string
): Promise<{ ok: true; blobs: TreeBlob[] } | { ok: false; reason: GithubFailReason }> {
  try {
    const r = await fetch(`https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`)
    if (r.status === 403 || r.status === 429) return { ok: false, reason: 'rate-limited' }
    if (!r.ok) return { ok: false, reason: 'not-found' }
    const j = (await r.json()) as { tree?: unknown; truncated?: unknown }
    if (j.truncated === true) return { ok: false, reason: 'too-big' }
    const tree = Array.isArray(j.tree) ? j.tree : []
    const blobs: TreeBlob[] = []
    for (const e of tree) {
      if (!e || typeof e !== 'object') continue
      const rec = e as Record<string, unknown>
      if (rec['type'] !== 'blob') continue
      const path = rec['path']
      if (typeof path !== 'string') continue
      const mode = typeof rec['mode'] === 'string' ? rec['mode'] : ''
      if (mode === '120000' || mode === '160000') continue
      blobs.push({ path, size: typeof rec['size'] === 'number' ? rec['size'] : 0, exec: mode === '100755' })
    }
    return { ok: true, blobs }
  } catch {
    return { ok: false, reason: 'network' }
  }
}

/** 一个路径的目录前缀(`archify/SKILL.md` → `archify`;`SKILL.md` → `''`)。 */
function dirOf(path: string): string {
  const i = path.lastIndexOf('/')
  return i < 0 ? '' : path.slice(0, i)
}

/**
 * 一个文件属于哪份技能——**最近的祖先技能目录**。仓库根目录有 SKILL.md、`skills/a/` 下面又有
 * 一个时,`skills/a/bin/x` 归 `skills/a` 而不是根,否则两份技能会互相把对方的文件也装一遍。
 */
function nearestSkillDir(path: string, skillDirs: readonly string[]): string | null {
  let best: string | null = null
  for (const d of skillDirs) {
    const prefix = d === '' ? '' : `${d}/`
    if (!path.startsWith(prefix)) continue
    if (best === null || d.length > best.length) best = d
  }
  return best
}

/** 一个技能目录下、按上面那条归属规则真正属于它的文件。 */
function filesUnder(dir: string, blobs: readonly TreeBlob[], skillDirs: readonly string[]): TreeBlob[] {
  return blobs.filter((b) => nearestSkillDir(b.path, skillDirs) === dir)
}

function rawUrl(owner: string, repo: string, branch: string, path: string): string {
  // 路径逐段编码(仓库里出现空格/中文文件名时 raw 那边要的是编码后的)。
  const encoded = path
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/')
  return `https://raw.githubusercontent.com/${owner}/${repo}/${encodeURIComponent(branch)}/${encoded}`
}

/** 有限并发地跑一批异步任务(不引依赖;`Promise.all` 铺 192 个请求出去对 CDN 不礼貌)。 */
async function mapPool<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++
      if (i >= items.length) return
      out[i] = await fn(items[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

/**
 * 查一个仓库里所有的 SKILL.md,把正文抓下来解析好——不落盘,装不装、装哪些由用户在 UI 上
 * 勾选后再调 `installGithubSkills`。仓库不存在/限流/网络失败都回 `{ ok:false }`,永不抛。
 *
 * 顺带把每份技能的**文件数与总字节**算出来一起返回(trees API 已经把 size 给了,不用多发请求):
 * 用户在点「安装」之前就该看见"这一下要下 192 个文件 / 7.3 MB",而不是点完才知道。
 */
export async function discoverGithubSkills(
  repoRef: unknown
): Promise<{ ok: true; skills: GithubSkillCandidate[] } | { ok: false; reason: string }> {
  const ref = parseGithubRepoRef(repoRef)
  if (!ref) return { ok: false, reason: 'ref' }
  const branch = ref.branch ?? (await resolveDefaultBranch(ref.owner, ref.repo))
  if (!branch) return { ok: false, reason: 'not-found' }

  const tree = await fetchTree(ref.owner, ref.repo, branch)
  if (!tree.ok) return { ok: false, reason: tree.reason }
  const docPaths = tree.blobs.map((b) => b.path).filter((p) => p === 'SKILL.md' || p.endsWith('/SKILL.md'))
  const skillDirs = docPaths.map(dirOf)

  const skills: GithubSkillCandidate[] = []
  for (const path of docPaths) {
    let doc: string
    try {
      const r = await fetch(rawUrl(ref.owner, ref.repo, branch, path))
      if (!r.ok) continue
      doc = await r.text()
    } catch {
      continue
    }
    const dir = dirOf(path)
    const name = parseFrontmatterField(doc, 'name')
    const slug = (name || (dir === '' ? ref.repo : (dir.split('/').pop() ?? ''))).trim()
    if (!isSkillSlug(slug)) continue
    const description = parseSkillDesc(doc)
    const body = parseSkillBody(doc)
    if (!description || !body) continue
    const own = filesUnder(dir, tree.blobs, skillDirs)
    skills.push({
      path,
      slug,
      description,
      body,
      dir,
      owner: ref.owner,
      repo: ref.repo,
      branch,
      fileCount: own.length,
      byteCount: own.reduce((n, b) => n + b.size, 0)
    })
  }
  return { ok: true, skills }
}

/** 候选从 IPC 回来时**一个字段都不信**——owner/repo/branch 要拼 URL,dir 要圈定下载范围。 */
function coerceCandidate(c: unknown): { slug: string; owner: string; repo: string; branch: string; dir: string } | null {
  if (!c || typeof c !== 'object') return null
  const r = c as Record<string, unknown>
  const { slug, owner, repo, branch, dir } = r
  if (!isSkillSlug(slug)) return null
  if (typeof owner !== 'string' || typeof repo !== 'string' || typeof branch !== 'string') return null
  if (!parseGithubRepoRef(`${owner}/${repo}`)) return null
  if (!/^[\w./-]{1,200}$/.test(branch)) return null
  const d = typeof dir === 'string' ? dir : ''
  // dir 只用来跟树里的路径做前缀比对,不进 URL;但仍然挡掉 `..` 这类,免得比对逻辑被绕。
  if (d !== '' && (!/^[\w.\-/]{1,512}$/.test(d) || d.split('/').some((s) => !s || s === '.' || s === '..'))) return null
  return { slug, owner, repo, branch, dir: d }
}

/**
 * 如果 SKILL.md 的 frontmatter 里 `name` 跟落盘的目录名对不上(或者压根没写 name),补/改这一行。
 * 除此之外**逐字不动**——`license`、`metadata`、`allowed-tools` 这些字段全部原样保留。
 */
export function ensureFrontmatterName(doc: string, slug: string): string {
  if (parseFrontmatterField(doc, 'name') === slug) return doc
  const fm = /^(---\r?\n)([\s\S]*?)(\r?\n---)/.exec(doc)
  if (!fm) return doc
  const body = /^name:\s*.*$/m.test(fm[2]) ? fm[2].replace(/^name:\s*.*$/m, `name: ${slug}`) : `name: ${slug}\n${fm[2]}`
  return fm[1] + body + doc.slice(fm.index + fm[0].length - fm[3].length)
}

/**
 * 把「查找」里勾中的技能**整目录**装进 `skills-plugin/skills/`。
 *
 * 一份技能一条流水:重新拉一次树(不信渲染层递回来的文件清单,只信 owner/repo/branch/dir 这四个
 * 已经逐个校验过的字段)→ 圈出属于它的文件 → 过上限 → 并发下载 → `installSkillFiles` 暂存目录
 * 落盘再整体 rename。**任何一个文件下不下来就整份不装**(`partial`),不留半份。
 *
 * 同名已存在的**跳过**——不覆盖用户自己已经改过的同名技能,跟 agents/commands 两颗同步按钮
 * 一样的"不覆盖"承诺(这里是"装",不是"同步",但风险是同一件事)。
 */
export async function installGithubSkills(candidates: unknown, existingSlugs: ReadonlySet<string>): Promise<GithubInstallReport> {
  const report: GithubInstallReport = { added: [], skipped: [], failed: [], installed: {} }
  if (!Array.isArray(candidates)) return report
  // 拷一份可变的——同一批候选里出现重复 slug(理论上不该发生,但别假设)时,后一条也按
  // "已存在" 处理,不能在同一次安装里自己覆盖自己刚写的那份。
  const seen = new Set(existingSlugs)
  // 同一个仓库的多份技能共用一次 trees 调用(api.github.com 匿名 60 次/小时,别一份技能烧一次)。
  const trees = new Map<string, Awaited<ReturnType<typeof fetchTree>>>()

  for (const raw of candidates) {
    const c = coerceCandidate(raw)
    if (!c) {
      const s = raw && typeof raw === 'object' ? (raw as Record<string, unknown>)['slug'] : undefined
      report.failed.push({ slug: typeof s === 'string' ? s.slice(0, 60) : '?', reason: 'ref' })
      continue
    }
    if (seen.has(c.slug)) {
      report.skipped.push(c.slug)
      continue
    }

    const key = `${c.owner}/${c.repo}@${c.branch}`
    let tree = trees.get(key)
    if (!tree) {
      tree = await fetchTree(c.owner, c.repo, c.branch)
      trees.set(key, tree)
    }
    if (!tree.ok) {
      report.failed.push({ slug: c.slug, reason: tree.reason })
      continue
    }

    const skillDirs = tree.blobs.map((b) => b.path).filter((p) => p === 'SKILL.md' || p.endsWith('/SKILL.md')).map(dirOf)
    const docPath = c.dir === '' ? 'SKILL.md' : `${c.dir}/SKILL.md`
    if (!tree.blobs.some((b) => b.path === docPath)) {
      report.failed.push({ slug: c.slug, reason: 'not-found' })
      continue
    }
    const own = filesUnder(c.dir, tree.blobs, skillDirs)
    const total = own.reduce((n, b) => n + b.size, 0)
    if (own.length > MAX_SKILL_FILES || total > MAX_SKILL_BYTES || own.some((b) => b.size > MAX_SKILL_FILE_BYTES)) {
      report.failed.push({ slug: c.slug, reason: 'too-big' })
      continue
    }

    const prefix = c.dir === '' ? '' : `${c.dir}/`
    const downloaded = await mapPool(own, DOWNLOAD_CONCURRENCY, async (b): Promise<SkillFile | null> => {
      try {
        const r = await fetch(rawUrl(c.owner, c.repo, c.branch, b.path))
        if (!r.ok) return null
        const buf = Buffer.from(await r.arrayBuffer())
        if (buf.byteLength > MAX_SKILL_FILE_BYTES) return null
        const rel = b.path.slice(prefix.length)
        // SKILL.md 逐字落盘(见文件头②③),只在 frontmatter 的 name 跟目录名对不上时补那一行。
        const data = rel === 'SKILL.md' ? Buffer.from(ensureFrontmatterName(buf.toString('utf8'), c.slug), 'utf8') : buf
        return { path: rel, data, exec: b.exec }
      } catch {
        return null
      }
    })
    if (downloaded.some((f) => f === null)) {
      report.failed.push({ slug: c.slug, reason: 'partial' })
      continue
    }
    const files = downloaded as SkillFile[]

    const res = installSkillFiles(c.slug, files)
    if (!res.ok) {
      // 'exists' 是"目录已经在盘上、但不在 existingSlugs 里"——列表刚好过期,当"跳过"报,不是失败。
      if (res.reason === 'exists') report.skipped.push(c.slug)
      else report.failed.push({ slug: c.slug, reason: 'io' })
      seen.add(c.slug)
      continue
    }
    report.added.push(c.slug)
    report.installed[c.slug] = { files: files.length, bytes: files.reduce((n, f) => n + f.data.byteLength, 0) }
    seen.add(c.slug)
  }
  return report
}
