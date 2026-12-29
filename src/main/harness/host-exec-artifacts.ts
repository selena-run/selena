// 产出文件:跑完之后把证据也带回去。
//
// 补的是 host-exec 通道原来的一个洞:`tail` 只有命令的**标准输出**,而验证的证据常常在文件里
// (e2e 的截图、playwright 的报告、一个 CSV)。原来她只能再发一条 `cat`,而那条路有三个
// **静默**的缺陷 —— 全文在 `shared/host-exec.ts` 的 `HostArtifact` 头注(表头被尾部截断吃掉 /
// 有损 UTF-8 解码 / 和命令输出抢同一份字符预算)。
//
// ⚠️ **安全性质靠"从镜像根往下走"这个结构,不靠字符串里查 `..`。** 我们只 walk 镜像内部,
//    拿到的相对路径天然不含 `..`;软链接在 walk 时直接跳过(**不跟随**),所以一条指向
//    `~/.ssh` 的软链接也带不出任何东西。`resolve` 那道检查是第二层,留着是为了让
//    「agent 在这台 mac 上只能碰那一个派生目录」这条前提在代码里读得出来,而不是靠人记得。
//
// ⓘ 说清楚:这**不是新开的洞**。她今天直接 `cat ~/.ssh/id_rsa` 一样能从 tail 里拿到 ——
//    唯一真正的边界从来是那张显示命令全文的权限卡(§6.3),这一节没有动它。
//
// ⚠️ 为什么单独一个文件,而不是留在 `host-exec.ts` 里:那边加上这 340 行会越过 800 行的
//    `max-lines` 线。那条规则的注释写明了它是**防新文件长成巨石**用的,挂 disable 混过去
//    就等于把它废掉。这一块本来也自洽 —— 对外只有 `collectArtifacts` 一个入口。

import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
  type Dirent
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import {
  headTailOf,
  HOST_ARTIFACT_IMAGE_MAX_BYTES,
  HOST_ARTIFACT_IMAGE_MAX_EDGE,
  HOST_ARTIFACT_MAX_FILES,
  HOST_ARTIFACT_SNIFF_BYTES,
  HOST_ARTIFACT_TOTAL_BYTES,
  type HostArtifact,
  type HostArtifactKind
} from '../../shared/host-exec'

/**
 * 起一个子进程的能力,**由调用方注入**。
 *
 * ⚠️ 不从 `host-exec.ts` import `runProc`:那边要 import 这个文件的 `collectArtifacts`,
 *    直接引回去就是一个环(`src/main/import-cycles.test.ts` 会红)。顺带的好处是压图那条路
 *    在单测里终于可控了 —— 沙盒里没有 `sips`,不注入的话"压不动→降级"这条分支只能靠
 *    "这台机器碰巧没有 sips"来触发,那种绿换台机器就没了。
 */
export type ArtifactProcRunner = (o: {
  file: string
  args: string[]
  cwd: string
  timeoutMs: number
  signal: AbortSignal
}) => Promise<{ code: number | null }>

/** walk 时整个跳过的目录。`node_modules` 必须在里面:它**在镜像里真实存在**(`npm ci` 装的,
 *  不是 rsync 传的),十万个文件扫一遍会让每次收尾卡住好几秒。 */
const WALK_SKIP_DIRS: ReadonlySet<string> = new Set(['node_modules', '.git', 'out', 'dist', '.cache'])
/** walk 最多看几个条目(所有 glob 共享)。防的是有人写一条从根起的递归 glob 配上一棵深树。 */
const WALK_MAX_ENTRIES = 20_000
/** walk 最深几层。 */
const WALK_MAX_DEPTH = 12
/** 文本档:整份读进来的上限。再大就只读头尾两块(见 {@link readTextWindow})。 */
const TEXT_READ_WHOLE_MAX = 4 * 1024 * 1024
/** 文本档:超大文件时头尾各读多少。 */
const TEXT_READ_CHUNK = 512 * 1024

/**
 * glob → 正则。`**` 跨目录,`*` / `?` 不跨,其余一律**字面量**(`.`、`[`、`(` 都得转义 ——
 * 不转的话 `report.json` 里那个 `.` 会匹配任意字符,`reportXjson` 也算命中)。
 */
export function globToRegExp(glob: string): RegExp {
  let re = ''
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i] as string
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i += 1
        // `**/` 要能匹配**零层**目录:`.selena-out/**/*.json` 得命中 `.selena-out/a.json`。
        if (glob[i + 1] === '/') {
          i += 1
          re += '(?:.*/)?'
        } else re += '.*'
      } else re += '[^/]*'
    } else if (c === '?') re += '[^/]'
    else re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}

/**
 * glob 里不含通配符的那段目录前缀。**walk 从那儿起步,不从镜像根** —— `e2e/shots/*.png`
 * 没理由把整棵树翻一遍。最后一段永远算进 `rest`(它是文件名的模式)。
 */
export function globStaticPrefix(glob: string): { dir: string; rest: string } {
  const parts = glob.split('/')
  const dirs: string[] = []
  let i = 0
  for (; i < parts.length - 1; i += 1) {
    if (/[*?]/.test(parts[i] as string)) break
    dirs.push(parts[i] as string)
  }
  return { dir: dirs.join('/'), rest: parts.slice(i).join('/') }
}

/** 图片的魔数。**按内容判,不按扩展名** —— 一个叫 `.png` 的 JPEG 塞成 `image/png` 会让整条
 *  消息被 API 退回,而那次失败落在她**下一次**调用上,没人会想到是一张图的锅。 */
const IMAGE_MAGIC: readonly { mime: string; test: (b: Buffer) => boolean }[] = [
  { mime: 'image/png', test: (b) => b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { mime: 'image/jpeg', test: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/gif', test: (b) => b.length >= 6 && b.subarray(0, 4).toString('latin1') === 'GIF8' },
  {
    mime: 'image/webp',
    test: (b) => b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP'
  }
]

/**
 * 这 8 KiB 能当 UTF-8 文本解开吗。
 *
 * ⚠️ 末尾可能正好把一个多字节字符切成两半 —— 那是**我们只读了前 8 KiB** 造成的,不是文件的
 *    问题。所以最多回退 3 个字节再试(UTF-8 单字符最长 4 字节)。少了这一步,一个开头 8 KiB
 *    处恰好有个汉字的纯文本 CSV 会被判成二进制,而那种误判一年也不一定复现一次。
 */
function decodesAsUtf8(head: Buffer): boolean {
  for (let drop = 0; drop <= 3 && drop <= head.length; drop += 1) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(head.subarray(0, head.length - drop))
      return true
    } catch {
      // 再退一个字节试试
    }
  }
  return false
}

/**
 * 嗅探分档。**顺序有讲究**:先认图片魔数(PNG 里必然有 NUL,先判 NUL 会把所有图片判成二进制),
 * 再判 NUL,最后试 UTF-8。认不出一律 `binary` —— 兜底方向见 `HostArtifactKind` 的头注。
 */
export function sniffArtifactKind(head: Buffer): { kind: HostArtifactKind; mimeType?: string } {
  for (const m of IMAGE_MAGIC) if (m.test(head)) return { kind: 'image', mimeType: m.mime }
  if (head.includes(0)) return { kind: 'binary' }
  return decodesAsUtf8(head) ? { kind: 'text' } : { kind: 'binary' }
}

interface ArtifactHit {
  /** 相对镜像根 —— 回给她的就是这个,绝对路径会把镜像位置泄进上下文且没有用处。 */
  rel: string
  abs: string
  bytes: number
  mtimeMs: number
}

/** 读文件开头 N 字节。**不把整个文件读进来**:一份 2 GB 的 core dump 只是为了判个型。 */
function readHead(abs: string, n: number): Buffer {
  let fd: number | undefined
  try {
    fd = openSync(abs, 'r')
    const buf = Buffer.alloc(n)
    const read = readSync(fd, buf, 0, n, 0)
    return buf.subarray(0, read)
  } catch {
    return Buffer.alloc(0)
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // 已经关了
      }
    }
  }
}

/** 一条 glob 在镜像里命中的文件。`budget` 跨 glob 共享(一次收尾总共只肯看这么多条目)。 */
function walkForGlob(verifyDir: string, glob: string, budget: { n: number }): ArtifactHit[] {
  const root0 = resolve(verifyDir)
  const { dir, rest } = globStaticPrefix(glob)
  const root = resolve(root0, dir)
  // 静态前缀自己就不许逃出镜像(`../../x/*.png` 在这一步就被挡住,连 readdir 都不发)。
  if (root !== root0 && !root.startsWith(root0 + sep)) return []
  const re = globToRegExp(rest)
  const hits: ArtifactHit[] = []
  const stack: { d: string; depth: number }[] = [{ d: root, depth: 0 }]
  while (stack.length > 0 && budget.n < WALK_MAX_ENTRIES) {
    const cur = stack.pop() as { d: string; depth: number }
    let entries: Dirent[]
    try {
      entries = readdirSync(cur.d, { withFileTypes: true })
    } catch {
      continue // 目录没了 / 没权限:不是失败,跳过
    }
    for (const e of entries) {
      budget.n += 1
      if (budget.n > WALK_MAX_ENTRIES) break
      // 软链接一律不跟。⚠️ **这一行今天是冗余的,如实写在这儿免得下一个人以为它在干活**:
      // `withFileTypes` 的 Dirent 走的是 lstat 语义,一条软链接的 `isFile()` 和 `isDirectory()`
      // **都是 false**(2026-10-09 实测),所以下面那两道已经把它挡在外面了。留着是因为它写明了
      // 意图 —— 哪天有人把 Dirent 换成 `statSync`(跟随语义),冗余的这一行就是仅存的那道。
      // 变异测试的结论配套记在这儿:只删这一行**不会**让任何测试变红,连同下面两道一起删才红。
      if (e.isSymbolicLink()) continue
      const abs = join(cur.d, e.name)
      if (e.isDirectory()) {
        if (!WALK_SKIP_DIRS.has(e.name) && cur.depth + 1 <= WALK_MAX_DEPTH) stack.push({ d: abs, depth: cur.depth + 1 })
        continue
      }
      if (!e.isFile()) continue
      if (!re.test(relative(root, abs))) continue
      // 第二层包含性检查(见本节头注:它是可读性,不是唯一防线)。
      if (!abs.startsWith(root0 + sep)) continue
      try {
        const st = statSync(abs)
        hits.push({ rel: relative(root0, abs), abs, bytes: st.size, mtimeMs: st.mtimeMs })
      } catch {
        // 刚被删掉:跳过
      }
    }
  }
  return hits
}

/**
 * 文本档的读法。小文件整份读;**超大文件头尾各读一块**,中间照实说省了多少字节。
 *
 * ⚠️ 不要图省事只读开头 N MiB:那样 {@link headTailOf} 取到的"末尾 40 行"其实是文件
 *    4 MiB 处的 40 行,而输出里**看不出来**。一份跑了半小时的日志,结论恰恰在真正的末尾。
 */
function readTextWindow(abs: string, bytes: number): { text: string; note?: string } {
  if (bytes <= TEXT_READ_WHOLE_MAX) {
    try {
      return { text: readFileSync(abs, 'utf8') }
    } catch (err) {
      return { text: '', note: `读不出来:${err instanceof Error ? err.message : String(err)}` }
    }
  }
  let fd: number | undefined
  try {
    fd = openSync(abs, 'r')
    const head = Buffer.alloc(TEXT_READ_CHUNK)
    const tail = Buffer.alloc(TEXT_READ_CHUNK)
    const nh = readSync(fd, head, 0, TEXT_READ_CHUNK, 0)
    const nt = readSync(fd, tail, 0, TEXT_READ_CHUNK, Math.max(0, bytes - TEXT_READ_CHUNK))
    return {
      text: `${head.subarray(0, nh).toString('utf8')}\n…… 中间省略 ${bytes - nh - nt} 字节 ……\n${tail.subarray(0, nt).toString('utf8')}`,
      note: `文件 ${bytes} 字节,只读了头尾各 ${TEXT_READ_CHUNK} 字节`
    }
  } catch (err) {
    return { text: '', note: `读不出来:${err instanceof Error ? err.message : String(err)}` }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // 已经关了
      }
    }
  }
}

/**
 * 图片太大时在 mac 上压一道(`sips` 是系统自带的,不引新依赖)。压不动就回 null,调用方
 * 降级成元数据 —— **绝不把一张超标的图硬塞进去**。
 *
 * ⓘ 只有**超了上限**的图片才走这儿。这仓库 `e2e/shots` 是 48 MB / 285 张(均值约 170 KB),
 *   也就是说绝大多数截图原样就在上限内,根本不进这条路。
 */
async function shrinkImage(
  abs: string,
  run: ArtifactProcRunner,
  signal: AbortSignal
): Promise<{ data: string; mimeType: string; note: string } | null> {
  let dir: string | undefined
  try {
    dir = mkdtempSync(join(tmpdir(), 'selena-artifact-'))
    const out = join(dir, 'out.jpg')
    const r = await run({
      file: 'sips',
      args: ['-Z', String(HOST_ARTIFACT_IMAGE_MAX_EDGE), '-s', 'format', 'jpeg', abs, '--out', out],
      cwd: dir,
      timeoutMs: 30_000,
      signal
    })
    if (r.code !== 0 || !existsSync(out)) return null
    const buf = readFileSync(out)
    if (buf.byteLength > HOST_ARTIFACT_IMAGE_MAX_BYTES) return null
    return {
      data: buf.toString('base64'),
      mimeType: 'image/jpeg',
      note: `原图超过 ${HOST_ARTIFACT_IMAGE_MAX_BYTES} 字节,已压到长边 ${HOST_ARTIFACT_IMAGE_MAX_EDGE}px 的 jpeg`
    }
  } catch {
    return null
  } finally {
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // 临时目录删不掉,不值得让整次执行失败
      }
    }
  }
}

/** 二进制档的那句话:大小 + 开头 16 字节的 hex。够她认出类型、也够她决定派哪个转换器过去。 */
function binaryNote(head: Buffer, bytes: number, why?: string): string {
  const hex = head.subarray(0, 16).toString('hex').replace(/(..)/g, '$1 ').trim()
  return `${why ? `${why};` : ''}${bytes} 字节,开头 16 字节:${hex || '(空文件)'}。要看内容请在 mac 上转成文本或图片再取。`
}

/** 一个命中 → 一条附件。`remaining` 是这一趟**还剩**多少字节预算。 */
async function readArtifact(h: ArtifactHit, remaining: number, run: ArtifactProcRunner, signal: AbortSignal): Promise<HostArtifact> {
  const head = readHead(h.abs, HOST_ARTIFACT_SNIFF_BYTES)
  const sniff = sniffArtifactKind(head)
  const base = { path: h.rel, bytes: h.bytes }
  if (sniff.kind === 'image') {
    const mimeType = sniff.mimeType as string
    // base64 比原始字节大 1/3 —— 预算按**编码后**算,不然一帧还是会越线。
    const encoded = Math.ceil(h.bytes / 3) * 4
    if (h.bytes <= HOST_ARTIFACT_IMAGE_MAX_BYTES && encoded <= remaining) {
      try {
        return { ...base, kind: 'image', data: readFileSync(h.abs).toString('base64'), mimeType }
      } catch {
        return { ...base, kind: 'binary', note: binaryNote(head, h.bytes, '图片读不出来') }
      }
    }
    const small = await shrinkImage(h.abs, run, signal)
    if (small && small.data.length <= remaining) {
      return { ...base, kind: 'image', data: small.data, mimeType: small.mimeType, note: small.note }
    }
    return { ...base, kind: 'binary', note: binaryNote(head, h.bytes, small ? '压完仍超出本次预算' : '图片太大且压不动') }
  }
  if (sniff.kind === 'text') {
    const raw = readTextWindow(h.abs, h.bytes)
    const win = headTailOf(raw.text)
    if (win.text.length > remaining) {
      return { ...base, kind: 'binary', note: binaryNote(head, h.bytes, '文本内容超出本次剩余预算') }
    }
    const notes = [raw.note, win.elided ? '内容已按头尾截窗' : ''].filter(Boolean).join(';')
    return { ...base, kind: 'text', text: win.text, ...(notes ? { note: notes } : {}) }
  }
  return { ...base, kind: 'binary', note: binaryNote(head, h.bytes) }
}

/**
 * 跑完之后按 glob 把产出文件捞回来。
 *
 * **按 mtime 倒序取前 N 个** —— 刚产出的那批才是这一趟的证据;一个躺了三周的旧报告挤掉
 * 刚写出来的截图,是这类功能最容易犯的错。
 *
 * ⚠️ 命中 0 个时**也要回一句话**(走 `note`,不走 `artifacts`)。缺席和"找过了但没有"在
 *    她那边长得一模一样,而后者才是她该知道的 —— 多半是产出物没写到她以为的地方。
 */
export async function collectArtifacts(o: {
  verifyDir: string
  globs: string[]
  signal: AbortSignal
  /** 压图用。见 {@link ArtifactProcRunner} —— 控制面传 `runProc`,单测传假的。 */
  run: ArtifactProcRunner
}): Promise<{ artifacts?: HostArtifact[]; note?: string }> {
  const budget = { n: 0 }
  const seen = new Set<string>()
  const all: ArtifactHit[] = []
  for (const g of o.globs) {
    for (const h of walkForGlob(o.verifyDir, g, budget)) {
      if (seen.has(h.abs)) continue
      seen.add(h.abs)
      all.push(h)
    }
  }
  if (all.length === 0) return { note: `附件:${o.globs.join('、')} 在镜像里一个文件都没匹配上。` }
  all.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const picked = all.slice(0, HOST_ARTIFACT_MAX_FILES)
  const artifacts: HostArtifact[] = []
  let spent = 0
  for (const h of picked) {
    if (o.signal.aborted) break
    const a = await readArtifact(h, HOST_ARTIFACT_TOTAL_BYTES - spent, o.run, o.signal)
    spent += (a.data?.length ?? 0) + (a.text?.length ?? 0)
    artifacts.push(a)
  }
  // 少给了就说清楚少在哪 —— 一份"只附了 6 个"的结果看起来和"总共就 6 个"一模一样,
  // 而她会据此得出"另外那些没生成"的结论。低报的清单比没有清单更坏。
  const bits = [`附件:命中 ${all.length} 个,带回 ${artifacts.length} 个(按最近修改排序)`]
  if (all.length > picked.length) bits.push(`超出 ${HOST_ARTIFACT_MAX_FILES} 个上限,其余没带`)
  const degraded = artifacts.filter((a) => a.kind === 'binary' && a.note?.includes('预算')).length
  if (degraded > 0) bits.push(`其中 ${degraded} 个因总量预算只给了元数据`)
  return { artifacts, note: `${bits.join(';')}。` }
}
