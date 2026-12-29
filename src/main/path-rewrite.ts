// ─────────────────────────────────────────────────────────────────────────────
// 项目**内部**对自己旧绝对路径的引用 —— 扫一遍、按类别改写(B5b,方案 §5.3)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 换引擎会把项目搬到另一条绝对路径下(`/Users/me/code/x` → `/home/selena/work/x`)。工作目录
// 一换,项目**自己文件里写死的那些绝对路径**就全部指向一个不存在的地方。最常见的三处:
//   · `.claude/settings.local.json` 里 `permissions.allow` 的 `Read(/Users/me/code/x/**)`
//   · `.vscode/*.json` 的 `cwd` / `program` / `args`
//   * `README.md` / 设计文档里「见 /Users/me/code/x/docs/…」这种指引
// 不改的后果都很安静:权限规则一条都不匹配(于是每个动作都来问一次)、调试配置起不来、
// 文档里的路径点开是空。
//
// ── 两个和 §5.4 那张时序图不一样的施工决定(刻意的,已写进 PLAN §8 拍板 H)────────────
//
// ① **这是"搬完之后"的独立一步,不是确认账单里的一段。** 原图把「命中 K 处」画在用户点确定
//    之前。改成 post-move 的三条理由:
//      (a) 要改的是**搬过去那一份**文件。搬之前扫源端得到的清单,在排除规则挑掉了文件、或者
//          搬运半路失败的时候,就是一份错清单 —— 拿它去改写等于对着不存在的文件动手。
//      (b) 确认前那张账单已经很密(文件数/体积/排除项/会话/blocked 原因)。再塞进「K 处命中 +
//          逐文件勾选」,会把「到底要不要搬」这个最该看清的决定淹掉。
//      (c) 只换绑定(不搬文件)时根本没有可改写的对象。post-move 天然不空转。
//
// ② **搜索要能看见点目录**,所以给 `SearchFlags` 加了可选的 `hidden`(见 `shared/fs.ts`)。
//    `fs-core.ts:searchIn` 原本把一切 `.` 开头的整片跳过,而上面价值最高的三类恰好全在点目录
//    里 —— 不放行的话,"扫了一遍没找到"和"根本没去看"长得一模一样。`.git` 仍然进不来
//    (它在 `IGNORED` 里,而 `IGNORED` 不受 `hidden` 影响)。
//
// ── 为什么本机和远端共用这一份代码 ──────────────────────────────────────────────
// 这里不 import 任何 fs / electron,只认一个三方法的 `RewriteIo`。本机的实现直接调
// `fs-core.ts`,远端的实现走 `fs.read`/`fs.write`/`fs.search` 三条**既有** RPC —— 零新增 RPC,
// 而且"扫描/分类/改写"这套逻辑两条路径上一个字都不会分叉。副作用是单测不用 mock 任何东西。

import { isAbsolute } from 'node:path'
import type { FsReadResult, FsWriteResult, SearchFlags, SearchResult } from '../shared/fs'
// 线上形状(渲染层也要认)住在 shared;这里只放判据和实现。
import type { PathRefClass, PathRefFile, PathRefScan, PathRewriteDone } from '../shared/api/harness'

/**
 * 「这段文本里真的提到了 `from` 这条路径」的判据 —— **带边界判断**的正则。
 *
 * 为什么不能裸 `split(from).join(to)`:`from` 是另一个目录的**前缀**时会误伤。真实例子:
 * 项目 `/w/proj` 搬走,而文件里提到过 `/w/proj2/README.md` —— 裸替换会把它改成
 * `/新路径2/README.md`,一条指向别人项目的路径被悄悄改成一个不存在的地方。
 *
 * 所以只在 `from` 后面**紧跟着一个不可能是名字延续**的字符时才算命中:`/`(继续往下走的
 * 路径)、`"`(JSON 字符串到头了)、空格、行尾…… 反过来,后面跟字母/数字/`_`/`-`/`.` 的一律
 * 不算(那说明它其实是 `proj2`、`proj.bak` 这种**别的**目录)。
 *
 * ★ 扫描和改写**必须共用这一个**判据。各写一份的坏法没有任何报错:界面说「命中 3 处」,
 *   点下去改了 0 处,而两边都觉得自己是对的。
 */
export function pathRefRegex(from: string): RegExp {
  const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`${escaped}(?![A-Za-z0-9_.-])`, 'g')
}

/** `from` 拿来做整串替换到底安不安全 —— 不安全就一切归零(不是报错,是"没什么可做")。 */
function usable(from: string, to: string): boolean {
  // 相对路径不行:`proj` 这种串到处都是,换了就是乱改。长度 < 2 不行:`/` 会命中整份文本。
  return from !== to && isAbsolute(from) && from.length >= 2
}

/**
 * 把一段文本里的旧路径换成新路径 —— 判据同 `pathRefRegex`。
 *
 * JSON 里 `/` 和空格都不转义(在真实 jsonl 上核过),所以这一招对 `.json`/`.jsonl` 直接成立,
 * 不用先解析再序列化 —— 那反而会把原文件的字段顺序、缩进和数字格式全洗一遍。
 */
export function rewritePaths(raw: string, from: string, to: string): string {
  if (!usable(from, to)) return raw
  return raw.replace(pathRefRegex(from), to)
}

/** 一个文件里的命中数(判据同上)。 */
export function countPathRefs(raw: string, from: string): number {
  if (!isAbsolute(from) || from.length < 2) return 0
  return raw.match(pathRefRegex(from))?.length ?? 0
}

/**
 * 这个文件该怎么处理 —— §5.3 那张表做成函数。**分类只看路径,不看内容。**
 *
 * `auto`/`ask`/`manual` 三档的取舍写在 `shared/api/harness.ts:PathRefClass`(渲染层要照它渲染)。
 * 这里多一档 `skip` = **连列都不列**,那是 main 独有的:锁文件、生成物、`.git` 下一切。
 */
export type RewriteClass = PathRefClass | 'skip'

/** 文本配置类:提到绝对路径时**通常**但不总是指自己,所以是 ask。 */
const ASK_EXTS = new Set([
  '.json',
  '.jsonc',
  '.jsonl',
  '.yml',
  '.yaml',
  '.toml',
  '.ini',
  '.cfg',
  '.conf',
  '.properties',
  '.xml',
  '.plist',
  '.txt',
  '.sh',
  '.bash',
  '.zsh',
  '.fish',
  '.env'
])
/** 没有扩展名、但就是配置/脚本的那几个。 */
const ASK_NAMES = new Set(['Makefile', 'makefile', 'Dockerfile', 'Procfile', '.env', '.envrc', '.gitignore'])
/** 一眼就是生成物/锁文件的:改它没意义,下次生成又回去了。 */
const SKIP_NAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'Cargo.lock',
  'poetry.lock',
  'composer.lock',
  'go.sum'
])

function extOf(name: string): string {
  const i = name.lastIndexOf('.')
  return i > 0 ? name.slice(i).toLowerCase() : ''
}

export function classifyForRewrite(rel: string): RewriteClass {
  const segs = rel.split('/')
  const name = segs[segs.length - 1] ?? ''
  // `.git` 里的路径引用(index / reflog / hooks / worktrees)绝不能被文本替换碰到 —— 那不是
  // "配置写错了",那是仓库坏了。搜索层已经把它挡在外面(`IGNORED`),这里再挡一次:分类是
  // 改写的最后一道闸,而它不该依赖上游恰好也过滤了。
  if (segs.includes('.git') || segs.includes('node_modules')) return 'skip'
  if (SKIP_NAMES.has(name)) return 'skip'
  const ext = extOf(name)
  // ── auto ──
  if (ext === '.md' || ext === '.mdx') return 'auto'
  // 编辑器/工具自己的配置目录:里面的绝对路径按定义就是"这个项目在哪"。
  if (segs[0] === '.claude' || segs[0] === '.vscode' || segs[0] === '.idea') return 'auto'
  // ── ask ──
  if (ASK_EXTS.has(ext) || ASK_NAMES.has(name)) return 'ask'
  // ── 其它一切(源码)──
  return 'manual'
}

// ── io 接缝 ────────────────────────────────────────────────────────────────────

/**
 * 扫描/改写只需要这三件事。本机和远端各给一份实现(`fs-ipc.ts:rewriteIoFor`)。
 *
 * `read` 回 `null` 的意思是「**读不到**」(路径越界、隧道断了、文件消失),和「读到了但用不了」
 * (二进制 / 超上限,那是 `truncated`)是两回事 —— 合成一个值就必然有一半时候在说假话。
 */
export interface RewriteIo {
  search(query: string, flags: SearchFlags): Promise<SearchResult>
  read(rel: string): Promise<FsReadResult | null>
  write(rel: string, content: string, expectMtime: number): Promise<FsWriteResult>
}

/**
 * 最多读几个候选文件。搜索本身已经有 300 命中 / 4000 文件的上限,这一层是**读**的上限:
 * 一个 300 命中的结果最坏落在 300 个不同文件上,那就是 300 次 io.read —— 远端每次是一趟 RPC。
 * 撞上了就 `truncated: true`,**绝不静默截断**。
 */
const SCAN_MAX_FILES = 120
/** 每个文件给几条证据行。给全部没有意义(一个 settings.local.json 能有几十条同样的 allow)。 */
const PREVIEW_LINES = 3
/** 单行证据掐到这么长 —— 一条 minified 的行能把整个界面顶开。 */
const PREVIEW_CHARS = 240

/**
 * 扫一遍:项目里还有谁在提旧路径。**只看不改。**
 *
 * 两段式:① `fs.search` 拿**候选文件名单**(它的遍历是有界的,而且远端整个跑在 VM 里);
 * ② 逐个真读一遍,用改写判据数命中数。为什么不直接用搜索返回的行数当命中数:搜索的
 * `preview` 是 `trim().slice(0, 200)` 之后的,一条长行会被切掉尾巴,而边界判断恰好要看
 * `from` **后面那一个字符** —— 拿被切过的预览做边界判断,长行上会得出反的结论。
 */
export async function scanPathRefs(io: RewriteIo, from: string, to: string): Promise<PathRefScan> {
  const empty: PathRefScan = { from, to, files: [], truncated: false }
  if (!usable(from, to)) return empty
  // caseSensitive: **true**。macOS 的文件系统默认不区分大小写,所以搜索大小写不敏感时会多找出
  // `/users/me/...` 这种;但改写用的正则是区分大小写的 —— 于是界面说"命中 5 处"、点下去改了 3 处。
  // 宁可少找(那只是漏一条提示),不能让扫描和改写对不上(那是句假话)。
  const found = await io.search(from, { caseSensitive: true, wholeWord: false, regex: false, hidden: true })
  if (found.error) return { ...empty, error: found.error }

  // 按首次出现的顺序去重(搜索已经是按目录序走的,保持它)。
  const cands: string[] = []
  const seen = new Set<string>()
  for (const h of found.hits) {
    if (seen.has(h.path)) continue
    seen.add(h.path)
    if (classifyForRewrite(h.path) === 'skip') continue
    cands.push(h.path)
  }
  let truncated = found.truncated
  const take = cands.slice(0, SCAN_MAX_FILES)
  if (take.length < cands.length) truncated = true

  const files: PathRefFile[] = []
  for (const rel of take) {
    const r = await io.read(rel)
    // 二进制 / 超上限:搜索本来就不该给出这种命中(它自己也有 512KB 和 looksBinary 两道闸),
    // 但 `read` 的上限是 1MB、两边不一样。读不成就**跳过**而不是记成 0 命中 —— 后者会让
    // "读不了"伪装成"没有引用"。
    if (!r || r.truncated || !r.content) continue
    const hits = countPathRefs(r.content, from)
    // 0 命中不是异常:搜索是**无边界**的子串匹配,`/w/proj` 会命中一行 `/w/proj2/x`。
    // 那种文件本来就不该动,静静地不列出来是对的。
    if (hits === 0) continue
    const lines: PathRefFile['lines'] = []
    const all = r.content.split('\n')
    const re = pathRefRegex(from)
    for (let i = 0; i < all.length && lines.length < PREVIEW_LINES; i++) {
      re.lastIndex = 0
      if (re.test(all[i])) lines.push({ line: i + 1, text: all[i].trim().slice(0, PREVIEW_CHARS) })
    }
    files.push({ path: rel, cls: classifyForRewrite(rel) as PathRefFile['cls'], hits, lines })
  }
  // auto → ask → manual,组内按路径。人先看到的应该是"这些我建议改",最后才是"这些你自己看"。
  const rank: Record<PathRefFile['cls'], number> = { auto: 0, ask: 1, manual: 2 }
  files.sort((a, b) => rank[a.cls] - rank[b.cls] || a.path.localeCompare(b.path))
  return { from, to, files, truncated }
}

/**
 * 真改。**逐个文件独立**:一个失败不影响其余,每个都回一条结果 —— 半路失败时用户必须能看出
 * 到底哪几个改了、哪几个没改,而不是一个红叉让人猜。
 *
 * `manual` 和 `skip` 在这里**再拦一次**。渲染层的复选框已经不给源码打勾了,但一道只长在界面上
 * 的闸不算闸:这个函数是唯一真的动文件的地方,它自己得知道什么不能动。
 */
export async function applyPathRewrites(
  io: RewriteIo,
  from: string,
  to: string,
  paths: string[]
): Promise<PathRewriteDone[]> {
  const out: PathRewriteDone[] = []
  if (!usable(from, to)) return paths.map((p) => ({ path: p, ok: false, replaced: 0, reason: '旧路径不能拿来做替换。' }))
  for (const rel of paths) {
    const cls = classifyForRewrite(rel)
    if (cls === 'skip' || cls === 'manual') {
      out.push({ path: rel, ok: false, replaced: 0, reason: '这类文件不做自动改写,请自己看着改。' })
      continue
    }
    const r = await io.read(rel)
    if (!r) {
      out.push({ path: rel, ok: false, replaced: 0, reason: '读不到这个文件了。' })
      continue
    }
    if (r.truncated) {
      out.push({ path: rel, ok: false, replaced: 0, reason: r.binary ? '这是二进制文件。' : '文件超过读取上限。' })
      continue
    }
    const hits = countPathRefs(r.content, from)
    if (hits === 0) {
      // 不是失败:扫描到现在之间文件被改过,或者引用已经不在了。据实说 0。
      out.push({ path: rel, ok: true, replaced: 0 })
      continue
    }
    const w = await io.write(rel, rewritePaths(r.content, from, to), r.mtime)
    if (!w.ok) {
      out.push({
        path: rel,
        ok: false,
        replaced: 0,
        // `conflict` 是"扫完之后有人(通常是 AI)又写了这个文件",此时**必须不写** —— 拿一份旧
        // 快照做替换再整份覆盖回去,会把中间那次修改整个抹掉。
        reason: w.conflict ? '这个文件在扫描之后又被改过了,没有覆盖它。' : '写不进去。'
      })
      continue
    }
    out.push({ path: rel, ok: true, replaced: hits })
  }
  return out
}
