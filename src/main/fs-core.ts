// ─────────────────────────────────────────────────────────────────────────────
// fs-core —— 「给定一个项目根,对它的文件能做什么」。**零 electron**,两侧共用。  (S5 / §8.2)
// ─────────────────────────────────────────────────────────────────────────────
//
// 这一整份原本就住在 `fs-ipc.ts` 里,现在原样抽出来,只做一件事:把「根从哪来」和「拿到根之后
// 怎么办」拆开。
//  · 根从哪来 —— 留在 fs-ipc(`rootFor(pid)`:本机项目 realpath、远程项目分流)。
//  · 拿到根之后 —— 就是本文件,`root` 是入参。
//
// ★ 为什么非抽不可:colima 上的项目,文件在 VM 里,这些活只能**在 VM 内**干(经隧道逐个
//   readdir 是几千次往返,搜索更是直接不可用)。于是节点侧要有一份同样的实现 —— 而「同一件事
//   两处各算一遍」正是这一层反复在躲的(见 fs-ipc 顶注里 repoLayout 那条)。两份实现一旦分叉,
//   表现是「同一个项目,电脑上看到的树和 VM 里的不一样」,而没有任何报错。所以:一份代码,
//   本机直接调,远端由节点 import 同一个文件后调。
//
// ★ 不许往这里加的东西:`electron`(shell.trashItem / showItemInFolder)、`./projects`、
//   任何认识「当前是哪个项目」的东西。节点侧的打包体检会对 `require('electron')` **硬失败**
//   (scripts/build-harness-node.mjs),那道红线就是这条纪律的执行者。
//
// 沙箱语义原样保留:每个路径都当作**相对某一个根**并被关在里面(realpath + 前缀),`../`
// 和软链都出不去;读有上限;写只在根内建父目录。

import {
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync
} from 'fs'
import { execFile, execFileSync } from 'child_process'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import {
  READ_CAP,
  type FileIndexStatus,
  type FsCopyResult,
  type FsEntry,
  type FsImage,
  type FsOpResult,
  type FsReadResult,
  type FsWriteResult,
  type SearchFlags,
  type SearchHit,
  type SearchResult
} from '../shared/fs'
import { preparePaths, rankIndex, type PathIndex } from '../shared/path-match'
import { GIT_SAFE_CONFIG } from './git-safe-config'

export const IGNORED = new Set(['node_modules', '.git', 'dist', '.next', '.DS_Store', '.cache', 'out'])

/**
 * Resolve a renderer-supplied relative path inside `realRoot` (already realpath'd by the
 * caller), or null if it escapes. `mustExist` realpaths the target (catches in-project
 * symlinks pointing out); for writes the target may be new, so see {@link writeLandsIn}:
 * nearest existing ancestor realpath'd, plus a leaf symlink followed to where the write
 * would actually land.
 */
export function safeResolve(rel: string, mustExist: boolean, realRoot: string): string | null {
  if (typeof rel !== 'string') return null
  const abs = resolve(realRoot, rel.replace(/^[/\\]+/, '')) // strip leading slashes → always relative
  if (abs !== realRoot && !abs.startsWith(realRoot + sep)) return null // `..` traversal guard (post-normalize)
  if (mustExist) {
    try {
      const real = realpathSync(abs)
      return real === realRoot || real.startsWith(realRoot + sep) ? real : null
    } catch {
      return null
    }
  }
  // 放行时回的仍是**词法路径**(链接本身),不是解析后的目标 —— 调用方(写 / 新建 / 改名的
  // 目标 / 节点 LSP 的文档路径)拿到的东西和修 B3 之前一样,这里只多了一种「拒」。
  return writeLandsIn(abs, realRoot) ? abs : null
}

/** 和内核自己的上限同档(Linux 解析一条路径最多跟 40 次链接,再多是 ELOOP);链再长也写不成。 */
const MAX_LINK_HOPS = 40

/**
 * 往 `abs` 写的时候,字节**真正落在哪儿** —— 必须在 `realRoot` 里面。safeResolve 写分支的全部判据。
 *
 *  ① 最近的存在祖先 realpath 后在根内(原有那道:中间某段是指出去的目录软链,挡在这儿)。
 *  ② **最后一段本身是软链**时跟过去(B3,2026-11-07)。原先只有 ①,于是 `link.txt → 项目外`
 *     读被拒(mustExist 那支 realpath 整条)、写却放行 —— writeFileSync 顺着链接写到项目外;
 *     悬空链接更糟,O_CREAT 会在项目外**新建**那个文件。expectMtime 那道闸拦不住(它比的是
 *     目标的 mtime,不管目标在哪)。
 *     · 目标存在 → realpath 就是最终答案(多跳的链已经跟到底了);
 *     · 悬空 → 照内核的走法自己跟一跳:链接文本接在**链接所在目录**后面,除最后一段外整条
 *       realpath(必须存在 —— O_CREAT 只建最后一段),判这个目录在根内,再看最后一段是不是又
 *       一条链接,是就接着跟。链可以先跳到项目内另一条悬空链接再出去,只跟一跳会在中间那站
 *       判成"在项目内"。
 *     指到项目内的链接(`CLAUDE.md → AGENTS.md` 这类)照常写。
 *
 * ⚠️ 这里的 realpath 一律是 `realpathSync.native`(libc realpath,和内核同一种走法),**不是**
 *    JS 版 `realpathSync`。实测(Node 22.23 / Electron 44 的 Node 24.19,Linux):JS 版遇到链接
 *    文本是先 `path.resolve` 再接着走,于是 `..` 被**按字面**消掉 —— `link.txt → sublink/../x`
 *    (`sublink` 是指到项目外的目录链接)JS 版算成「项目内的 x」,内核却是先跟 `sublink` 再退一级,
 *    落在项目外。① 原来用 JS 版,目录链接 `d → sublink/../deep2` 那一格同样被判成项目内;这次
 *    一并换掉。同理,悬空那支拼链接文本时**只拼接、不 path.resolve**。
 *    根也要过同一个函数再比前缀:mac 上 libc realpath 会把大小写改成盘上那份,JS 版不改 ——
 *    两头用不同的函数,同一个项目会因为注册时大小写不同而被整个判出去(推断,mac 上没测;证伪:
 *    在 mac 上用不同大小写注册项目,看这里放不放行)。
 *    mustExist 那支(读)仍是 JS 版,刻意不动:它回的是 realpath **之后**的路径、调用方读的就是
 *    判过的那条,不会出界;代价是那种 `..` 链接读到的是项目内的另一个文件,而写被这里拒掉。
 *    另有一个实测的坑**留在读那支**:自指的 `x → sublink/../x`(sublink 指出去、外面恰有一个 x),
 *    JS 版 realpathSync 不返回(Node 22.23 和 Electron 44 的 Node 24.19 上都是 10 秒超时被杀),
 *    native 版立刻回项目外那条。
 *    读那支要换 native 得连返回值一起考虑(大小写会变,调用方拿它拼相对路径),不在 B3 这一刀里。
 *
 * ⚠️ 没走的路:O_NOFOLLOW —— 它连项目内的链接也一起拒;写到解析后的目标路径(而不是链接)——
 *    能把下面那个窗口再收窄一点,但会改掉 safeResolve 的返回值,牵动改名 / 节点 LSP 两个调用方。
 *
 * ⚠️ TOCTOU 没做到完美,也不打算:判完到 writeFileSync 之间链接被换掉照样能写出去。最后一次判
 *    到真正写之间隔的还是原来那几步(mtime 闸 / mkdir / existsSync),窗口没有变宽。
 *
 * ⚠️ 这一刀**只堵了「相对路径经软链写出项目」这一条**,是补不变量(顶注「软链都出不去」),
 *    不是封越权。同一信任边界上还有更宽的写原语,本轮刻意不收:
 *      · 本机 `fs:write` 收到**绝对路径**直接写已有文件(fs-ipc.ts 的 writeFile → resolveExternalFile,
 *        给「编辑会话里点开的项目外文件」用的);
 *      · 节点 RPC 的 `raw.write` 只做词法判断(root-guard 的 absWithin),同样跟随链接;
 *      · 节点 RPC 的 `git.run` 接受任意 argv。
 *
 * 同一写分支的其它调用方本来就写不出去,这一刀对它们只多了一种「拒」(提示从「已存在 / 已被
 * 占用」变成通用的「路径无效」):新建用 `wx`,O_EXCL 碰到任何链接都 EEXIST;建目录的 mkdir
 * 不跟最后一段;rename 换掉的是链接这个目录项本身;节点 LSP 的文档路径读那条本来就打不开。
 */
function writeLandsIn(abs: string, realRoot: string): boolean {
  let root: string
  try {
    root = realpathSync.native(realRoot)
  } catch {
    return false
  }
  const inside = (p: string): boolean => p === root || p.startsWith(root + sep)
  // ① Nearest existing ancestor must resolve inside root (directory-symlink guard).
  let anc = abs
  for (;;) {
    const parent = dirname(anc)
    try {
      if (!inside(realpathSync.native(parent))) return false
      break
    } catch {
      if (parent === anc) break
      anc = parent
    }
  }
  // ② The leaf itself — and, while it's a dangling link, wherever it would create.
  let leaf = abs
  for (let hops = 0; ; hops++) {
    let isLink: boolean
    try {
      isLink = lstatSync(leaf).isSymbolicLink()
    } catch {
      // 那儿什么都没有:O_CREAT 就地新建,父目录(或最近的存在祖先)上一步刚判过在根内。中间若
      // 隔着一条悬空的目录链接,lstat 也走到这儿 —— 那种 mkdir / open 都过不去(只建最后一段),
      // 实测 ENOENT,项目外什么都不会多出来。
      return true
    }
    if (!isLink) return true // 普通文件 / 目录:写就落在这儿
    try {
      return inside(realpathSync.native(leaf)) // 目标存在:跟到底的答案
    } catch {
      /* 悬空(或成环 / 中间一段没权限)—— 自己跟一跳 */
    }
    if (hops >= MAX_LINK_HOPS) return false
    try {
      const text = readlinkSync(leaf)
      const target = isAbsolute(text) ? text : dirname(leaf) + sep + text // 拼接,不 resolve(见上)
      const name = basename(target)
      // 最后一段是 `.` / `..` / 以 `/` 结尾:那是个目录,O_CREAT 建不出文件,内核也是报错。
      if (!name || name === '.' || name === '..' || target.endsWith(sep)) return false
      const dir = realpathSync.native(dirname(target))
      if (!inside(dir)) return false
      leaf = join(dir, name)
    } catch {
      return false // 链接读不出来 / 目标的父目录不存在:内核也建不出来
    }
  }
}

/** 这个目录是不是一份 git 仓库的内部目录(`.bare`、`--separate-git-dir` 摆在项目里的那种,名字不叫 `.git`)。 */
const isGitDir = (dir: string): boolean => ['HEAD', 'objects', 'refs'].every((n) => existsSync(join(dir, n)))

/**
 * AI 往 `filePath` 写(编辑模式不弹卡的那一步),字面上的路径是不是就是真正落的地方:`cwd` 往下一路没有软链、
 * 不在 `refuse` 不让的目录里(permission-core 的 `isProtectedPath`),也不在 git 的内部目录里。
 *
 * **碰到软链就不放,不去算它指到哪**(仓库可以自带 `g → .git`,克隆下来就在)。算得出的只是此刻:同一条命令 /
 * 同一批补丁里前面几步能让它换个地方指 —— `d → e/../.git` 现在悬空,`mkdir e && cp x d/config` 就写进 .git;
 * 不悬空的也能换(`rm s && mkdir s`)。这些命令都建不出软链,所以一路没有软链时,判完到写完路径不会变。
 * 代价:改项目里链接过来的文件多弹一张卡。带 `..` 的同样不放(字面消掉和内核走出来的可以是两个地方)。
 */
export function editLandsClear(filePath: string, cwd: string, refuse: (path: string, root: string) => boolean): boolean {
  const root = resolve(cwd)
  const rel = !isAbsolute(filePath) ? filePath : filePath === root ? '.' : filePath.startsWith(root + sep) ? filePath.slice(root.length + 1) : null
  if (rel === null || rel.split(sep).includes('..') || refuse(join(root, rel), root)) return false
  try {
    let at = root
    for (const name of ['', ...rel.split(sep).filter((s) => s !== '' && s !== '.')]) {
      if (name) {
        at = join(at, name)
        const st = lstatSync(at, { throwIfNoEntry: false })
        if (!st) return true
        if (st.isSymbolicLink()) return false
      }
      if (isGitDir(at)) return false
    }
    return true
  } catch {
    return false
  }
}

/**
 * An ABSOLUTE path is a deliberate, user-authorized escape from the project sandbox:
 * it opens a file the agent surfaced in the conversation that lives OUTSIDE the project
 * (e.g. a plan under ~/.claude). We still require a real, existing FILE (never a dir),
 * and realpathSync resolves any symlinks. Relative paths keep going through safeResolve —
 * the tree/search/write-creation sandbox is unchanged; only on-demand read/write of an
 * explicit absolute path is allowed through here.
 */
export function resolveExternalFile(abs: string): string | null {
  try {
    const real = realpathSync(abs)
    return statSync(real).isFile() ? real : null
  } catch {
    return null
  }
}

/** Best-effort binary sniff: NUL byte in the first 8 KB. */
export function looksBinary(path: string): boolean {
  let fd = -1
  try {
    fd = openSync(path, 'r')
    const buf = Buffer.alloc(8192)
    const n = readSync(fd, buf, 0, buf.length, 0)
    return buf.subarray(0, n).includes(0)
  } catch {
    return false
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd)
      } catch {
        /* ignore */
      }
    }
  }
}

/** A file's mtime in ms, or 0 when it can't be stat'd (missing / no permission). */
export function mtimeOf(file: string): number {
  try {
    return statSync(file).mtimeMs
  } catch {
    return 0
  }
}

export function listDirIn(root: string, rel: string): FsEntry[] {
  const dir = safeResolve(rel || '.', true, root)
  if (!dir) return []
  let out: FsEntry[] = []
  try {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      if (IGNORED.has(d.name)) continue
      if (d.isDirectory()) out.push({ name: d.name, type: 'dir' })
      else if (d.isFile()) {
        let size = 0
        try {
          size = statSync(join(dir, d.name)).size
        } catch {
          /* ignore */
        }
        out.push({ name: d.name, type: 'file', size })
      }
    }
  } catch {
    return []
  }
  // Dirs first, then files, each alphabetical.
  out = out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1))
  return out
}

/** `rel` 绝对 ⇒ 走项目外那道闸(root 传 '');否则关在 root 里。 */
export function readFileIn(root: string, rel: string): FsReadResult | null {
  const file = isAbsolute(rel) ? resolveExternalFile(rel) : safeResolve(rel, true, root)
  if (!file) return null
  try {
    const st = statSync(file)
    // 两个判据**分开**报(见 FsReadResult.binary):编辑器只看 truncated,但 git 对比视图要说清
    // 到底是哪一种,而"太大或是二进制"那种和稀泥的说法对二者都不成立。
    const base = { content: '', truncated: true, bytes: st.size, mtime: st.mtimeMs }
    if (st.size > READ_CAP) return { ...base, binary: false }
    if (looksBinary(file)) return { ...base, binary: true }
    return { content: readFileSync(file, 'utf8'), truncated: false, binary: false, bytes: st.size, mtime: st.mtimeMs }
  } catch {
    return null
  }
}

/**
 * 读一个**绝对路径**的文件,给手机端用(`files.open`)。
 *
 * 和上面的 `readFileIn` 走的是同一道闸门(`resolveExternalFile` → realpath + 必须是普通文件)
 * 和同一个上限 —— 刻意**不在 remote 那边另写一份**:两条路一旦分叉,就会出现"电脑上打开是
 * 这样、手机上打开是那样",而没人说得清哪个对(phone-ops.ts 的纪律②)。
 *
 * 只有出参形状不一样:`readFileIn` 把「太大」和「是二进制」合并成一个 `truncated`(编辑器只需要
 * 知道"别渲染"),而手机上那一屏要把这两句话分开说 —— 合成一个布尔的话,那行字必然有一半
 * 时候是假话。
 *
 * ⚠️ **这里不判授权**。谁能读哪个文件由调用方定(远程那条走 session-files 的会话集合)。
 */
export function readAbsoluteFile(
  abs: string
): { content: string; truncated: boolean; binary: boolean; bytes: number } | null {
  if (typeof abs !== 'string' || !isAbsolute(abs)) return null
  const file = resolveExternalFile(abs)
  if (!file) return null
  try {
    const bytes = statSync(file).size
    if (bytes > READ_CAP) return { content: '', truncated: true, binary: false, bytes }
    if (looksBinary(file)) return { content: '', truncated: false, binary: true, bytes }
    return { content: readFileSync(file, 'utf8'), truncated: false, binary: false, bytes }
  } catch {
    return null
  }
}

export const WRITE_FAIL: FsWriteResult = { ok: false, conflict: false, mtime: 0 }

/**
 * Write a file. `expectMtime` (> 0) is the mtime the caller last read: if the file on
 * disk is newer, someone else (the agent) rewrote it meanwhile — refuse and report the
 * conflict rather than silently clobbering their work. Pass 0 to force the overwrite.
 */
export function writeFileIn(root: string, rel: string, content: string, expectMtime: number): FsWriteResult {
  // External (absolute) files are edited in place only — never created — so a save can
  // never spray a new file tree somewhere outside the project. In-project writes keep
  // creating parent dirs as before.
  const external = isAbsolute(rel)
  const file = external ? resolveExternalFile(rel) : safeResolve(rel, false, root)
  if (!file || typeof content !== 'string') return WRITE_FAIL
  try {
    if (expectMtime > 0) {
      const cur = mtimeOf(file) // 0 = file is gone/new → nothing to clobber, let the write through
      // Compared EXACTLY, no slack: two stats of an untouched file return bit-identical
      // mtimeMs, while a real rewrite can move it by as little as 0.1 ms (measured on
      // APFS) — any tolerance here would swallow exactly the conflicts we're hunting.
      if (cur > expectMtime) return { ok: false, conflict: true, mtime: cur }
    }
    if (!external) mkdirSync(dirname(file), { recursive: true })
    // 只有"写出了一个新文件"才动索引 —— 自动保存每几秒一次,内容变化不改变文件列表,
    // 每次都标脏等于白扔掉缓存(见 indexFiles 的注释)。
    const isNew = !external && !existsSync(file)
    writeFileSync(file, content, 'utf8')
    if (isNew) invalidateFileIndex(root)
    return { ok: true, conflict: false, mtime: mtimeOf(file) }
  } catch {
    return WRITE_FAIL
  }
}

// ── File operations (tree context menu). All targets confined like read/write. ──

export const FS_FAIL: FsOpResult = { ok: false, error: '操作失败(路径无效或没有权限)' }

/** Create an empty file or a folder. Refuses to overwrite. */
export function createEntryIn(root: string, rel: string, isDir: boolean): FsOpResult {
  const abs = safeResolve(rel, false, root)
  if (!abs) return FS_FAIL
  if (existsSync(abs)) return { ok: false, error: '同名文件或文件夹已存在' }
  try {
    if (isDir) {
      mkdirSync(abs, { recursive: true })
    } else {
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, '', { encoding: 'utf8', flag: 'wx' })
    }
    invalidateFileIndex(root)
    return { ok: true, error: '' }
  } catch {
    return FS_FAIL
  }
}

/** Rename/move within the project. Refuses to overwrite an existing target. */
export function renameEntryIn(root: string, from: string, to: string): FsOpResult {
  const absFrom = safeResolve(from, true, root)
  const absTo = safeResolve(to, false, root)
  if (!absFrom || !absTo) return FS_FAIL
  // Moving a folder into itself / its own descendant (剪切 a → 粘贴到 a/b). renameSync
  // just throws EINVAL, which would surface as the generic "路径无效或没有权限".
  if (absTo === absFrom || absTo.startsWith(absFrom + sep)) return { ok: false, error: '不能把文件夹移动到它自己里面' }
  if (existsSync(absTo)) return { ok: false, error: '目标名字已被占用' }
  try {
    renameSync(absFrom, absTo)
    invalidateFileIndex(root)
    return { ok: true, error: '' }
  } catch {
    return FS_FAIL
  }
}

export const COPY_FAIL: FsCopyResult = { ...FS_FAIL, path: '' }

/** `a.txt` → `a 副本.txt` → `a 副本 2.txt` … Returns `name` itself when it's free, or
 *  null if even the suffixed names are all taken. Splits on the LAST dot, so `a.tar.gz`
 *  becomes `a.tar 副本.gz` — same simplification VSCode makes. */
function uniqueName(dir: string, name: string): string | null {
  if (!existsSync(join(dir, name))) return name
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  for (let i = 1; i <= 100; i++) {
    const candidate = i === 1 ? `${stem} 副本${ext}` : `${stem} 副本 ${i}${ext}`
    if (!existsSync(join(dir, candidate))) return candidate
  }
  return null
}

/**
 * Copy a file/folder INTO the folder `toDir` (both confined to the project).
 *
 * A name clash is auto-uniquified rather than refused, because pasting into the SAME
 * folder is how you duplicate something — 复制→粘贴 must not dead-end. A cut/paste clash
 * still fails loudly (see renameEntryIn): silently renaming a MOVE would leave the user
 * with a differently-named file and no idea why.
 */
export function copyEntryIn(root: string, from: string, toDir: string): FsCopyResult {
  const absFrom = safeResolve(from, true, root)
  const absDir = safeResolve(toDir || '.', true, root)
  if (!absFrom || !absDir) return COPY_FAIL
  try {
    if (!statSync(absDir).isDirectory()) return COPY_FAIL
  } catch {
    return COPY_FAIL
  }
  // Into itself / its own descendant would recurse forever. (This also covers "copy the
  // project root somewhere", since every legal destination is root or below it.)
  if (absDir === absFrom || absDir.startsWith(absFrom + sep))
    return { ok: false, error: '不能把文件夹复制到它自己里面', path: '' }
  const name = uniqueName(absDir, basename(absFrom))
  if (!name) return { ok: false, error: '同名副本太多了,先清理一下', path: '' }
  const absTo = join(absDir, name)
  try {
    cpSync(absFrom, absTo, { recursive: true, errorOnExist: true, force: false })
  } catch {
    return COPY_FAIL
  }
  invalidateFileIndex(root)
  return { ok: true, error: '', path: relative(root, absTo).split(sep).join('/') }
}

/**
 * 删除 = 移进**项目根下的回收站**(`.selena-trash/<时间戳>/…`),不是 `rm`。
 *
 * 这一份是给**没有系统回收站的地方**用的(Linux 执行节点里没有 `shell.trashItem`)。桌面那条
 * 仍旧走系统回收站 —— 那是 mac 上人们知道去哪儿找回来的地方。
 *
 * 「移进一个目录」而不是硬删,理由和桌面那条一字不差(fs-ipc:「NEVER a hard rm」):删错一个
 * 目录的代价没有上限,而多占一份磁盘的代价是有限的、可见的、可以自己清的。
 *
 * ⚠️ 回收站落在**项目根之内**是刻意的:它必须仍在沙箱里(节点的硬闸不认根之外的路径),而且
 *    跟着项目走。它以点开头:文件树和索引照样收(2026-09-27 起隐藏文件可见),但索引里点开头
 *    的目录排在最后才走(见 indexSteps 上面那段),不会挤掉源码;git 那边由 .gitignore 或用户自己决定。
 */
export function trashIntoDir(root: string, rel: string): FsOpResult {
  const abs = safeResolve(rel, true, root)
  if (!abs || abs === root) return FS_FAIL // never trash the project root itself
  // 时间戳一层:同名文件删两次不能互相覆盖(覆盖 = 第一次那份真没了,又是一次无上限损失)。
  const bin = join(root, '.selena-trash', `${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
  try {
    mkdirSync(bin, { recursive: true })
    renameSync(abs, join(bin, basename(abs)))
    invalidateFileIndex(root)
    return { ok: true, error: '' }
  } catch {
    return { ok: false, error: '移到回收站失败' }
  }
}

/**
 * 递归 watcher 报上来的一条相对路径 → 该叫醒谁。
 *
 * ⚠️ **`.git` 不能再跟着 IGNORED 一起整条丢掉**:一次 commit **只动 `.git`**,工作区一个字节都
 * 不变 —— 于是提交完没有任何 fs 事件,Git 面板还挂着刚提交掉的那些改动,只能手点 ↻。从终端/AI
 * 那边 add、checkout、stash 也全是这一类。
 *
 * 但 `.git` 也**不能**并进 `fs:changed`:那条会重读整棵树 + 重读打开的文件,而 git 的动静和
 * 它们无关;而且 objects 那一堆会把它冲垮。所以分成两条,并在这里挡掉两类纯噪声:
 *  · `objects/**` —— 一次 fetch/gc 成百上千个对象文件,面板上没有一个字和它们有关;
 *  · `*.lock` —— 那是"操作刚开始"的动静,真正的写(index / HEAD / refs)紧跟其后;此刻去
 *    读还会读到一个做了一半的仓库。
 *
 * ⚠️ **导出只为了能被单测直接钉住**:这一条 if 决定了"提交完面板会不会自己刷新",而它失效是
 * 静默的 —— 面板照常显示旧数据,看起来只是"有点慢",没有任何报错。
 *
 * ⚠️ 这一条只看**被监视的那棵树里**的路径。`.git` 不在树里的四种情形由第二个 watcher 补
 * (见 fs-ipc 的 `startGitDirWatch` 与 {@link classifyGitDirPath})。
 */
export function classifyWatchPath(name: string): 'fs' | 'git' | 'skip' {
  // 拿不到文件名(某些平台会给 null)时按 fs 走:宁可多刷一次树,也别把改动漏掉。
  if (!name) return 'fs'
  if (name === '.git' || name.startsWith('.git' + sep)) {
    const inside = name.slice(5)
    if (inside.startsWith('objects' + sep) || inside.endsWith('.lock')) return 'skip'
    // 同 classifyGitDirPath 的那条:`index.stash.<pid>` 一类是 git 自己的中间态 index,
    // 和 `.lock` 同一种东西,只是不叫 .lock。**两份判据要一起改** —— 它们看的是同一批
    // 文件,只差一层 `.git/` 前缀,漏掉一边的表现是"换个仓库布局就又开始多刷"。
    if (inside.startsWith('index.')) return 'skip'
    return 'git'
  }
  if ([...IGNORED].some((ig) => name === ig || name.startsWith(ig + sep) || name.includes(sep + ig + sep)))
    return 'skip'
  return 'fs'
}

/**
 * 同 {@link classifyWatchPath},但路径是**相对 gitdir** 的(所以没有 `.git/` 前缀)。
 *
 * 多挡两类,理由和 objects 那条一样 —— 它们是**别人的**动静,由别人自己那个 watcher 管:
 *  · `modules/**`   超级仓 gitdir 里的子模块内部;
 *  · `worktrees/**` 主仓 gitdir 里各 linked worktree 的私有状态。
 *
 * ⚠️ **导出只为了能被单测直接钉住** —— 同 classifyWatchPath:它失效是静默的,面板照常
 * 显示旧数据,看起来只是"有点慢"。
 */
export function classifyGitDirPath(name: string): 'git' | 'skip' {
  if (!name) return 'git' // 拿不到文件名时宁可多刷一次
  if (name.startsWith('objects' + sep) || name.endsWith('.lock')) return 'skip'
  if (name.startsWith('modules' + sep) || name.startsWith('worktrees' + sep)) return 'skip'
  // `index.stash.<pid>` / `index.tmp-*` 一类:git 自己的**中间态 index**,和 `*.lock` 同一种
  // 东西(操作做到一半),只是不叫 .lock。挡的是 `index.<后缀>`,**不是** `index` 本身 ——
  // 后者正是要盯的那一个。2026-09-21 顶层 watcher 落地后一次 magit 全量探针里,单是
  // `index.stash.*` 就多刷了 27 次,每一次都让面板重建一遍(表现是行被 detach、点不中)。
  if (name.startsWith('index.')) return 'skip'
  return 'git'
}

const IMG_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  avif: 'image/avif',
  svg: 'image/svg+xml'
}
const IMG_CAP = 10 * 1024 * 1024

/** An image file as base64 (editor preview). Null when missing/too big/not an image. */
export function readImageIn(root: string, rel: string): FsImage | null {
  const abs = isAbsolute(rel) ? resolveExternalFile(rel) : safeResolve(rel, true, root)
  if (!abs) return null
  const ext = (/\.([a-z0-9]+)$/i.exec(abs)?.[1] ?? '').toLowerCase()
  const mime = IMG_MIME[ext]
  if (!mime) return null
  try {
    const size = statSync(abs).size
    if (size > IMG_CAP) return null
    return { dataBase64: readFileSync(abs).toString('base64'), mime, size }
  } catch {
    return null
  }
}

// Project-wide plain-text search (case-insensitive substring). Bounded: skips
// ignored/hidden dirs, binary/large files, and caps files scanned + hits returned.
const SEARCH_MAX_HITS = 300
const SEARCH_MAX_FILES = 4000
const SEARCH_FILE_CAP = 512 * 1024

// ── 不堵事件循环(2026-10-30)──────────────────────────────────────────────────
//
// 搜索和建索引原先是一口气同步递归到底:最坏 4000 个文件、每个最多 512KB `readFileSync`,
// 全程占着主进程那一根线程 —— IPC、窗口事件、流式 delta 的广播都得排在它后面。
//
// 做法:遍历本身写成**生成器**,每读一个目录 / 每处理一个文件 `yield` 一次(只是一个
// "可以在这儿停"的点,不带值)。两个驱动器共用这一份遍历:
//   · 同步驱动(`searchIn` / `indexFiles`)一路 `next()` 到底 —— 原有调用方(B5b 的直接
//     调用、节点侧、单测)一个字不用改;
//   · 异步驱动(`searchInAsync` / `warmFileIndex`)每 {@link YIELD_EVERY} 步 `await` 一次
//     `setImmediate`,把线程让出去。
// **只有一份遍历**是刻意的:忽略规则、上限、二进制判断、结果顺序要是两份代码各写一遍,迟早
// 分叉,而分叉的表现是"同一个词,两条路搜出来不一样",没有任何报错。
//
// 没选的两条路:ripgrep 子进程(得随包带一个二进制,忽略规则也要翻译成 rg 的参数,两套规则
// 对不齐就是上面那种静默分叉);utilityProcess / worker(fs-core 两侧共用、节点侧没有
// electron,而 worker 要单独打一个入口)。单个文件的 `readFileSync` 仍是同步的 —— 512KB 封顶,
// 一步的最坏代价是毫秒级,要的只是"别一口气做 4000 步"。

/** 异步驱动每走多少步(一个目录或一个文件算一步)让出一次事件循环。 */
const YIELD_EVERY = 32

/** 把一个"遍历生成器"一路跑到底(同步版)。 */
function drain<T>(it: Generator<void, T, void>): T {
  for (;;) {
    const r = it.next()
    if (r.done) return r.value
  }
}

/** 同上,但每 {@link YIELD_EVERY} 步让出一次事件循环(异步版)。 */
async function drainYielding<T>(it: Generator<void, T, void>): Promise<T> {
  let steps = 0
  for (;;) {
    const r = it.next()
    if (r.done) return r.value
    if (++steps % YIELD_EVERY === 0) await new Promise<void>((res) => setImmediate(res))
  }
}

/**
 * 全词匹配里算「词的一部分」的字符(正则字符类的内容,不含方括号)。
 *
 * ⚠️ 不能用 `\b`:JS 的 `\b` 只认 ASCII 的 `[A-Za-z0-9_]`,汉字在它眼里是"非词字符",
 *    于是开着「词」搜任何中文都是 0 —— 连整行只有「会议」两个字也搜不到(2026-12-04 实测;
 *    `\b` 要求两侧一边词一边非词,而汉字两侧都是"非词")。
 *    也不能用 `\p{L}`:那要 `u` 标志,而正则模式下用户手打的 `\:`、`\-` 这类多余转义在 `u`
 *    下是语法错误 —— 开个「词」就把原本能跑的正则搞挂。所以手写一张不依赖 `u` 的表。
 *
 * 语义对齐 `rg -w` / VSCode:汉字、假名、谚文**都算词字符**,所以「今天的会议纪要」里按全词搜
 * 「会议」**不**命中(整串是一个词),「会议」单独成行、「开 会议 了」、「（会议）」命中。
 */
const WORD_CHARS =
  '0-9A-Za-z_\\u00C0-\\u024F\\u0370-\\u03FF\\u0400-\\u04FF\\u3040-\\u30FF\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uAC00-\\uD7AF\\uF900-\\uFAFF'

function* searchSteps(root: string, rawQuery: string, flags: SearchFlags): Generator<void, SearchResult, void> {
  const query = rawQuery.trim()
  if (!query) return { hits: [], truncated: false }
  // One matcher covers all modes: plain text is regex-escaped; wholeWord wraps in word-boundary
  // lookarounds (not `\b` — see WORD_CHARS).
  let re: RegExp
  try {
    const src = flags.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // `m`:`^`/`$` 是**行**首行尾(ag / rg / VSCode 都是这个意思)。下面先拿整份文件快拒、
    // 再逐行跑 —— 没有 `m` 的话 `^import` 在整份文件上只认第一行,第二行起的命中全被
    // 快拒那一步静默丢掉(2026-11-11 helm-ag 改按词搜时一起修的)。逐行那一步不受影响。
    re = new RegExp(
      flags.wholeWord ? `(?<![${WORD_CHARS}])(?:${src})(?![${WORD_CHARS}])` : src,
      flags.caseSensitive ? 'm' : 'im'
    )
  } catch {
    return { hits: [], truncated: false, error: '正则表达式无效' }
  }
  const hits: SearchHit[] = []
  let truncated = false
  /** 一个文件里的命中收进 `hits`;收满了就此打住。读不了的、二进制的、太大的跳过。 */
  const scan = (abs: string, rel: string): void => {
    try {
      const st = statSync(abs)
      if (!st.isFile() || st.size > SEARCH_FILE_CAP || looksBinary(abs)) return
      const text = readFileSync(abs, 'utf8')
      if (!re.test(text)) return // fast reject before splitting lines
      const lines = text.split('\n')
      for (let i = 0; i < lines.length; i++) {
        if (!re.test(lines[i])) continue
        hits.push({ path: rel, line: i + 1, preview: lines[i].trim().slice(0, 200) })
        if (hits.length >= SEARCH_MAX_HITS) {
          truncated = true
          return
        }
      }
    } catch {
      /* skip unreadable files */
    }
  }

  if (flags.files) {
    for (const rel of flags.files) {
      const abs = safeResolve(rel, true, root)
      if (abs) scan(abs, rel)
      if (truncated) break
      yield
    }
    return { hits, truncated }
  }

  // Optional sub-directory scope (树右键「在此文件夹中搜索」). A bad scope reports an error
  // rather than silently returning 0 hits — "搜不了" and "搜遍了没有" must never look alike.
  const scoped = flags.dir && flags.dir !== '.'
  const base = scoped ? safeResolve(flags.dir as string, true, root) : root
  if (!base) return { hits: [], truncated: false, error: '要搜的文件夹找不到了' }
  try {
    if (!statSync(base).isDirectory()) return { hits: [], truncated: false, error: '搜索范围不是一个文件夹' }
  } catch {
    return { hits: [], truncated: false, error: '要搜的文件夹找不到了' }
  }
  let filesSeen = 0

  const walk = function* (dir: string, rel: string): Generator<void, void, void> {
    if (truncated) return
    let entries: import('fs').Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    yield
    for (const d of entries) {
      if (truncated) return
      // `IGNORED` 先判、且**不受 hidden 影响** —— 里面有 `.git`,那片东西永远不进搜索结果
      // (B5b 会拿命中行去做文本替换,改到 `.git` 里的路径就是毁仓库)。
      if (IGNORED.has(d.name)) continue
      if (!flags.hidden && d.name.startsWith('.')) continue
      const abs = join(dir, d.name)
      const childRel = rel ? `${rel}/${d.name}` : d.name
      if (d.isDirectory()) {
        yield* walk(abs, childRel)
      } else if (d.isFile()) {
        if (++filesSeen > SEARCH_MAX_FILES) {
          truncated = true
          return
        }
        scan(abs, childRel)
        // 跳过的也算走了一步(stat / 嗅二进制本身就是 IO)。
        yield
      }
    }
  }
  // Hits keep PROJECT-relative paths even when scoped, so clicking one still opens the
  // right file (the renderer only ever knows project-relative paths).
  yield* walk(base, base === root ? '' : relative(root, base).split(sep).join('/'))
  return { hits, truncated }
}

/** 同步版 —— 一口气搜完。B5b 的直接调用、节点侧、单测用;主进程的界面搜索走 {@link searchInAsync}。 */
export function searchIn(root: string, rawQuery: string, flags: SearchFlags): SearchResult {
  return drain(searchSteps(root, rawQuery, flags))
}

/** 结果与 {@link searchIn} 逐条一致(同一个生成器),只是途中会让出事件循环。 */
export function searchInAsync(root: string, rawQuery: string, flags: SearchFlags): Promise<SearchResult> {
  return drainYielding(searchSteps(root, rawQuery, flags))
}

// Project FILE finder (composer 附件 / @ 引用, ⌘P 快速打开, 文件树过滤框). Matches on the
// relative PATH (not content, unlike searchIn). Bounded: caps files indexed + results returned.
/**
 * 索引最多收这么多条。
 *
 * 8000 → 5 万(2026-12-11):索引改成 git ls-files 之后,普通项目只有几千条,封顶基本碰不到;
 * 碰得到的是 Orbit 那种把几百个仓库 clone 进来的特例(嵌套仓库合计 35 万条)。用户在
 * "封顶 5 万 + 提示 / 嵌套仓库不收 / 全收"里选了第一个 —— 5 万条时打分每键几毫秒(新引擎,
 * 见 shared/path-match 的 rankIndex),⌘P 一次拿全量约 5MB。满了必须**看得出来**:
 * {@link fileIndexStatus} 把 capped 交给面板画提示,不许默默截断。
 */
const FIND_MAX_FILES = 50_000
let indexCap = FIND_MAX_FILES
/** 单测用:把封顶临时调小(造 5 万个文件太慢)。不给参数 = 恢复默认。 */
export function _setIndexCapForTest(n?: number): void {
  indexCap = n ?? FIND_MAX_FILES
}
const FIND_MAX_RESULTS = 50
// The ceiling a caller may raise its own cap to. The tree filter and ⌘P want more than a
// popover list does (a filtered tree showing 50 of 300 matches reads as "that's all of
// them"), but nothing may ask for an unbounded list — this walks the whole project.
const FIND_HARD_MAX_RESULTS = 500

// ── 文件名索引(缓存)─────────────────────────────────────────────────────────
//
// 每次按键重走一遍整棵树是原来的做法,实测:selena 1783 个文件 3ms,xiaoai 994 个文件却要
// 19–42ms(voice-bridge 那棵树 7.6G、目录极多,成本在 readdir 的次数上而不在文件数上)。这
// 段遍历跑在**主进程**上,和 IPC、窗口事件抢同一根线程 —— 打字时的卡顿就是它。
//
// 索引缓存一份:第一次遍历建表,之后只在内存里打分。失效有三条路,少一条都会给出过期列表:
//   ① TTL —— 兜底外部改动(git checkout / 命令行 mv,拿不到通知的那些)
//   ② 本进程的写操作(新建/改名/删除/写入)—— 立刻失效,否则刚 new 出来的文件搜不到
//   ③ 递归 watcher 的那一跳 —— 编辑器已经在用它刷新树了,顺手把索引也标脏
const INDEX_TTL_MS = 5000

export type { FileIndexStatus }

interface IndexEntry {
  paths: string[]
  status: FileIndexStatus
  at: number
  /** 打分用的预算索引,第一次查询时才建(只要 paths 不要打分的调用方不付这笔)。 */
  prepared?: PathIndex
}

const fileIndex = new Map<string, IndexEntry>()
/**
 * 每个 root 的"代"。标脏时 +1。异步建索引途中让出过线程,期间可能有人标脏(刚 new 了文件)——
 * 建完时代号变了就**不写缓存**(结果照样回给调用方,但不能让一份建到一半就过期的表冒充新的)。
 */
const indexGen = new Map<string, number>()
/** 同一个 root 正在异步建的那一趟 —— 并发的几次请求共用它,不各走一遍树。 */
const indexInflight = new Map<string, { gen: number; p: Promise<IndexEntry> }>()

/** 标脏:root 省略 = 全部项目(项目被移除、或拿不准是哪个 root 时)。 */
export function invalidateFileIndex(root?: string | null): void {
  if (root) {
    fileIndex.delete(root)
    indexGen.set(root, (indexGen.get(root) ?? 0) + 1)
    indexInflight.delete(root)
  } else {
    fileIndex.clear()
    for (const k of new Set([...indexGen.keys(), ...indexInflight.keys()])) indexGen.set(k, (indexGen.get(k) ?? 0) + 1)
    indexInflight.clear()
    // 嵌套仓库那两份缓存有自己的失效键(见下),单个 root 标脏时**不清** —— 项目里每存一次
    // 文件都会标脏,清了就是每次都重新发现 478 个仓库。全部清空只在"拿不准"时发生。
    nestedDiscovery.clear()
    repoListing.clear()
  }
}

// ── 建索引的两种驱动 ─────────────────────────────────────────────────────────
//
// 同 searchSteps 的做法:**一份**生成器描述"怎么建",两个驱动器决定"怎么跑"。这里多一种
// 步子 —— 生成器要跑 git 时 `yield { git: [...] }`,驱动器把每条命令的 stdout 按顺序送回来
// (失败给 null):同步驱动 execFileSync 一条条跑(节点侧、单测);异步驱动 execFile 并发跑、
// 途中让出线程(主进程)。生成器里没有一行代码知道自己是同步还是异步跑的 —— 两条路的结果
// 必然逐条一致。

interface GitCall {
  cwd: string
  args: string[]
}
type IndexStep = void | { git: GitCall[] }
type IndexGen<T> = Generator<IndexStep, T, unknown>

/** 外层/嵌套仓库都用这一条:已跟踪 + 未跟踪未忽略,带状态标记(-t)和 mode(-s)。 */
const LS_ARGS = ['ls-files', '-z', '-c', '-o', '-d', '-t', '-s', '--exclude-standard']
/** 被忽略的东西,目录折叠成一条(`repos/`)。用来补回被忽略的点文件、找被忽略目录里的仓库。 */
const LS_IGNORED_ARGS = ['ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory']
/** 异步驱动同时跑几条 git。Orbit 实测:478 个仓库串行 7.1s,并发 8 条 3.1s。 */
const GIT_CONCURRENCY = 8
const GIT_TIMEOUT_MS = 30_000
const GIT_MAX_BUFFER = 256 * 1024 * 1024

/**
 * 跑 git 用的环境:去掉会把 git 指到**别的仓库**的那几个变量。Selena 自己若是从某个 git
 * hook / `git rebase -x` 里被拉起来的,继承下来的 GIT_DIR 会让每个项目都列出同一个仓库。
 * GIT_OPTIONAL_LOCKS=0:ls-files 不该碰 index.lock(watcher 看见 .git 里的动静会再刷一轮)。
 */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' }
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_NAMESPACE']) delete env[k]
  return env
}

function gitSync(c: GitCall): string | null {
  try {
    return execFileSync('git', [...GIT_SAFE_CONFIG, ...c.args], {
      cwd: c.cwd,
      encoding: 'utf8',
      env: gitEnv(),
      maxBuffer: GIT_MAX_BUFFER,
      timeout: GIT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore']
    })
  } catch {
    return null // 不是仓库 / 没装 git / dubious ownership / 超时 —— 一律"这条没结果"
  }
}

function gitAsync(c: GitCall): Promise<string | null> {
  return new Promise((res) => {
    execFile(
      'git',
      [...GIT_SAFE_CONFIG, ...c.args],
      { cwd: c.cwd, encoding: 'utf8', env: gitEnv(), maxBuffer: GIT_MAX_BUFFER, timeout: GIT_TIMEOUT_MS },
      (err, stdout) => res(err ? null : stdout)
    )
  })
}

async function gitBatchAsync(calls: GitCall[]): Promise<(string | null)[]> {
  const out = new Array<string | null>(calls.length).fill(null)
  let next = 0
  const lane = async (): Promise<void> => {
    while (next < calls.length) {
      const i = next++
      out[i] = await gitAsync(calls[i] as GitCall)
    }
  }
  await Promise.all(Array.from({ length: Math.min(GIT_CONCURRENCY, calls.length) }, lane))
  return out
}

function runIndexSync<T>(it: IndexGen<T>): T {
  let input: unknown
  for (;;) {
    const r = it.next(input)
    input = undefined
    if (r.done) return r.value
    if (r.value) input = r.value.git.map(gitSync)
  }
}

async function runIndexAsync<T>(it: IndexGen<T>): Promise<T> {
  let input: unknown
  let steps = 0
  for (;;) {
    const r = it.next(input)
    input = undefined
    if (r.done) return r.value
    if (r.value) input = await gitBatchAsync(r.value.git)
    else if (++steps % YIELD_EVERY === 0) await new Promise<void>((res) => setImmediate(res))
  }
}

// ── git ls-files 那条路(2026-12-11)─────────────────────────────────────────
//
// 用户报:在 Orbit 里「找文件」搜 `docs/impl/context-budget.md`,只列出 `.claude/worktrees/`
// 下 7 份副本,根目录那份没有。量下来是 8000 条封顶被 worktree 吃光 —— Node 的 readdir 底下
// 是 libuv scandir,**按 strcmp 排序**,`.claude` 排在 `docs` 前面,深度优先钻进去就没出来。
// 当天的"点目录延后"(2c411ca1)修好了这一条,但 Orbit 不算忽略项有 44 万文件,延后之后
// 封顶停在 `repos/`,`knowledge/ packages/ scripts/ services/ tools/` 照样整片失明。
//
// 根因是索引不认 .gitignore:那 44 万里 `git ls-files` 只认 2637 条,其余是被忽略的 clone、
// 数据、worktree。改成:
//   ① 外层 `git ls-files -co --exclude-standard` 全收(已删文件滤掉,子模块/嵌套仓库单拎);
//   ② 被忽略的**点文件**补回来(`.env` 这类 —— c9d8f54 用户要看得见隐藏文件);
//   ③ 嵌套仓库也要搜得到(用户明确要求):未跟踪的嵌套仓库(`? vendor/x/`)、子模块(mode
//      160000)、以及**被外层忽略的目录里**的仓库(Orbit 的 `repos/.gitignore` 是 `*`,
//      478 个 clone 全在里面,git 不会主动列)。最后这类得自己找,见 discoverNested;
//   ④ 嵌套仓库按路径排序逐个收,收到封顶就停(剩下的仓库连 git 都不跑)。外层永远先收全。
//
// 不是 git 仓库、git 不可用、或外层一条都没列出来(比如项目躺在一个忽略了 `*` 的家目录仓库
// 里)→ 退回走树。

/** 发现嵌套仓库时往被忽略目录里看几层。Orbit 是 `repos/<组>/<仓库>`,2 层。 */
const NESTED_SCAN_DEPTH = 4
/** 发现结果 / 嵌套仓库清单的缓存寿命。新 clone 进来的仓库最多晚这么久出现在索引里。 */
const NESTED_TTL_MS = 60_000
/** 找嵌套仓库时不进的目录 —— 除了 IGNORED,还有这些"几千个子目录、不可能有仓库"的。 */
const DISCOVER_SKIP = new Set(['.venv', 'venv', '__pycache__', '.tox', '.mypy_cache', '.pytest_cache', '.ruff_cache', '.gradle', 'Pods', 'DerivedData', 'target', 'build'])

/** root → 被忽略目录里发现的仓库(相对 root)。键里带着那批忽略目录,忽略规则变了就重找。 */
const nestedDiscovery = new Map<string, { key: string; at: number; repos: string[] }>()
/**
 * 嵌套仓库的 ls-files 结果(绝对路径为键)。失效键是 `<仓库>/.git/index` 的 mtime+size:
 * 仓库里有提交/暂存/checkout 才重跑;只多了未跟踪文件的话,最多晚 NESTED_TTL_MS。
 * ⚠️ 外层仓库**不进**这份缓存 —— 它每次都重跑(Orbit 20ms),新建的文件要立刻搜得到。
 */
const repoListing = new Map<string, { key: string; at: number; files: string[]; nested: string[] }>()

/** 路径里有没有一段落在 IGNORED 里 —— 和走树那条路、文件树(listDirIn)同一套忽略规则。 */
function hasIgnoredSegment(p: string): boolean {
  let s = 0
  for (;;) {
    const e = p.indexOf('/', s)
    if (IGNORED.has(e < 0 ? p.slice(s) : p.slice(s, e))) return true
    if (e < 0) return false
    s = e + 1
  }
}

/**
 * 解析 `git ls-files -z -c -o -d -t -s` 的输出。每条记录是 `<标记> <正文>`:
 *  · `? path` / `? dir/`  —— 未跟踪;结尾带 `/` 的是**嵌套仓库**(git 只对仓库这么列);
 *  · `H 100644 <sha> 0\tpath` —— 已跟踪;mode 160000 是子模块(目录,不是文件);
 *  · `R ...\tpath` —— 工作区里已删掉(它同时还会以 `H` 出现一次,要减掉);
 *  · `S ...` —— sparse checkout 不在工作区,打不开,不收;`M` 是冲突的多个 stage,去重。
 * 导出只为单测。
 */
export function parseLsFiles(out: string): { files: string[]; nested: string[] } {
  const files: string[] = []
  const nested: string[] = []
  const seen = new Set<string>()
  const deleted = new Set<string>()
  for (const rec of out.split('\0')) {
    if (rec.length < 3) continue
    const tag = rec[0]
    const body = rec.slice(2)
    if (tag === '?') {
      if (body.endsWith('/')) nested.push(body.slice(0, -1))
      else if (!seen.has(body)) {
        seen.add(body)
        files.push(body)
      }
      continue
    }
    const tab = body.indexOf('\t')
    if (tab < 0) continue
    const path = body.slice(tab + 1)
    if (tag === 'R') deleted.add(path)
    else if (tag === 'S') continue
    else if (body.startsWith('160000 ')) {
      if (!seen.has(path)) {
        seen.add(path)
        nested.push(path)
      }
    } else if (!seen.has(path)) {
      seen.add(path)
      files.push(path)
    }
  }
  return { files: deleted.size ? files.filter((p) => !deleted.has(p)) : files, nested }
}

/** 嵌套仓库清单缓存的失效键。`.git` 是文件(子模块)时拿不到 index,只靠 TTL。 */
function repoKey(abs: string): string {
  try {
    const st = statSync(join(abs, '.git', 'index'))
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return 'none'
  }
}

/**
 * 在被外层忽略的目录里找仓库:只认 `.git` **目录**。碰到 `.git` 就停 —— 不管它是目录还是
 * 文件(文件 = linked worktree 或子模块:Orbit 的 `.claude/worktrees/*` 就是外层自己的
 * worktree,收进来就是那 7 份重复)。只读目录项、不读文件,深度封顶 NESTED_SCAN_DEPTH。
 */
function* discoverNested(root: string, ignoredDirs: string[]): IndexGen<string[]> {
  const key = ignoredDirs.join('\0')
  const hit = nestedDiscovery.get(root)
  if (hit && hit.key === key && Date.now() - hit.at < NESTED_TTL_MS) return hit.repos
  const repos = new Set<string>()
  const walk = function* (rel: string, depth: number): IndexGen<void> {
    let entries: import('fs').Dirent[]
    try {
      entries = readdirSync(join(root, rel), { withFileTypes: true })
    } catch {
      return
    }
    yield
    const dotGit = entries.find((d) => d.name === '.git')
    if (dotGit) {
      if (dotGit.isDirectory()) repos.add(rel)
      return
    }
    if (depth >= NESTED_SCAN_DEPTH) return
    for (const d of entries) {
      if (!d.isDirectory() || IGNORED.has(d.name) || DISCOVER_SKIP.has(d.name)) continue
      yield* walk(`${rel}/${d.name}`, depth + 1)
    }
  }
  for (const d of ignoredDirs) {
    if (hasIgnoredSegment(d) || d.split('/').some((s) => DISCOVER_SKIP.has(s))) continue
    yield* walk(d, 0)
  }
  const list = [...repos].sort()
  nestedDiscovery.set(root, { key, at: Date.now(), repos: list })
  return list
}

interface BuiltIndex {
  paths: string[]
  status: FileIndexStatus
}

function* gitIndexSteps(root: string): IndexGen<BuiltIndex | null> {
  const [top, ign] = (yield { git: [{ cwd: root, args: LS_ARGS }, { cwd: root, args: LS_IGNORED_ARGS }] }) as (string | null)[]
  if (top == null) return null
  const outer = parseLsFiles(top)
  if (outer.files.length === 0 && outer.nested.length === 0) return null

  const cap = indexCap
  const paths: string[] = []
  let capped = false
  const add = (p: string): void => {
    if (capped || hasIgnoredSegment(p)) return
    if (paths.length >= cap) {
      capped = true
      return
    }
    paths.push(p)
  }
  for (const p of outer.files) add(p)

  // 被忽略的:点文件补回来;目录留给 discoverNested 去找仓库。
  const ignoredDirs: string[] = []
  for (const e of (ign ?? '').split('\0')) {
    if (!e) continue
    if (e.endsWith('/')) ignoredDirs.push(e.slice(0, -1))
    else if (basename(e).startsWith('.')) add(e)
  }

  const discovered = capped ? [] : yield* discoverNested(root, ignoredDirs)
  const queue = [...new Set([...outer.nested, ...discovered])].sort()
  let listed = 0
  for (let i = 0; i < queue.length && !capped; ) {
    const batch = queue.slice(i, i + GIT_CONCURRENCY)
    i += batch.length
    const now = Date.now()
    const stale = batch.filter((rel) => {
      const c = repoListing.get(join(root, rel))
      return !c || now - c.at >= NESTED_TTL_MS || c.key !== repoKey(join(root, rel))
    })
    if (stale.length) {
      const outs = (yield { git: stale.map((rel) => ({ cwd: join(root, rel), args: LS_ARGS })) }) as (string | null)[]
      stale.forEach((rel, k) => {
        const abs = join(root, rel)
        const o = outs[k]
        if (o == null) repoListing.delete(abs)
        else repoListing.set(abs, { key: repoKey(abs), at: Date.now(), ...parseLsFiles(o) })
      })
    }
    for (const rel of batch) {
      const l = repoListing.get(join(root, rel))
      if (!l) continue
      for (const f of l.files) add(`${rel}/${f}`)
      if (capped) break
      listed++
      // 嵌套仓库自己的子模块 / 嵌套仓库排到队尾(不在它的被忽略目录里再找 —— 那是第三层了)。
      for (const n of l.nested) queue.push(`${rel}/${n}`)
    }
  }
  return {
    paths,
    status: { source: 'git', capped, cap, nestedRepos: queue.length, nestedListed: listed }
  }
}

// ── 走树那条路(不是 git 仓库时)────────────────────────────────────────────
//
// ── 点开头的目录**最后**才走 ─────────────────────────────────────────────────
//
// 2026-12-11 用户报的:正文里 `e2e/shots/szfocus-real-{light,dark}-NN-*.png` 点下去,「找文件」
// 预填 `e2e/shots/szfocus-real-` 却「没有匹配的」—— 那 46 张图明明就在盘上。量了一下,这个
// 仓库的索引里 `src/` 0 条、`e2e/shots/` 0 条:8000 条的封顶**全被 `.selena-out/` 吃掉了**
// (探针/镜像/解包的 scratch 目录,2.4 万个文件)。readdir 顺序里点开头的排在前面,深度优先
// 一头扎进去就再没出来。⌘P、`@`、正文链接三条路同时失明,只是写全路径的链接靠
// chooseMentionTarget ⑤「按原样开」还能点动,所以一直没被发现。
// (同一天改成 git 仓库走 ls-files 之后,这条只剩非 git 项目在用。)
//
// 2026-09-27(c9d8f54)用户要求**看得见**隐藏文件,所以不能回到"点开头一律不要"。折中是
// 顺序:点开头的**目录**先记下来,非隐藏的整棵树走完再补走它们(嵌套的点目录同理排到队尾)。
// 封顶够用时结果集合和原来完全一样;不够用时砍掉的是 scratch,不是源码。点开头的**文件**
// (`.gitignore`、`.env.local`)不延后 —— 它们就一条,不会把谁挤出去。
function* walkIndexSteps(root: string): IndexGen<BuiltIndex> {
  const cap = indexCap
  const all: string[] = []
  let seen = 0
  let capped = false
  const deferred: { dir: string; rel: string }[] = []
  const walk = function* (dir: string, rel: string): IndexGen<void> {
    if (capped) return
    let entries: import('fs').Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    // 只在读目录处让步:这一遍的成本在 readdir 的次数上(见上面那段实测),逐文件只是 push。
    yield
    for (const d of entries) {
      if (capped) return
      if (IGNORED.has(d.name)) continue
      const childRel = rel ? `${rel}/${d.name}` : d.name
      if (d.isDirectory()) {
        if (d.name.startsWith('.')) deferred.push({ dir: join(dir, d.name), rel: childRel })
        else yield* walk(join(dir, d.name), childRel)
      } else if (d.isFile()) {
        if (++seen > cap) {
          capped = true
          return
        }
        all.push(childRel)
      }
    }
  }
  yield* walk(root, '')
  // 队列边走边长(点目录里还有点目录),所以按下标走,不用 for…of 的快照。
  for (let i = 0; i < deferred.length && !capped; i++) {
    const d = deferred[i] as { dir: string; rel: string }
    yield* walk(d.dir, d.rel)
  }
  return { paths: all, status: { source: 'walk', capped, cap, nestedRepos: 0, nestedListed: 0 } }
}

function* indexSteps(root: string): IndexGen<BuiltIndex> {
  return (yield* gitIndexSteps(root)) ?? (yield* walkIndexSteps(root))
}

function freshEntry(root: string): IndexEntry | null {
  const hit = fileIndex.get(root)
  return hit && Date.now() - hit.at < INDEX_TTL_MS ? hit : null
}

function syncEntry(root: string): IndexEntry {
  const hit = freshEntry(root)
  if (hit) return hit
  const e: IndexEntry = { ...runIndexSync(indexSteps(root)), at: Date.now() }
  fileIndex.set(root, e)
  return e
}

/** 一个项目里所有(未被忽略的)文件的项目相对路径。走缓存;capped 到 FIND_MAX_FILES。 */
export function indexFiles(root: string): string[] {
  return syncEntry(root).paths
}

/**
 * 最近一次建索引的说明(git 还是走树、满没满、嵌套仓库收了几个)。还没建过 = null。
 * 面板拿全量索引之后紧跟着问这一句,满了就画提示 —— 「宁可不给,也别给一个会被误读的」。
 */
export function fileIndexStatus(root: string): FileIndexStatus | null {
  return fileIndex.get(root)?.status ?? null
}

/**
 * {@link indexFiles} 的异步版:缓存没过期就直接回,否则边建边让出线程(git 并发跑),建完写回缓存。
 *
 * 主进程的 `@` / ⌘P / 树过滤框先 `await` 它,再调同步的 `findFilesIn` / `findDirsIn` ——
 * 后者那时命中的就是刚建好的缓存(`at` 记的是**建完**那一刻,建多久都不会让它刚建好
 * 就过期)。建的途中被标脏过 ⇒ 不写缓存,后面那次同步调用会老老实实重建一遍(少见,但对)。
 */
export function warmFileIndex(root: string): Promise<string[]> {
  return warmEntry(root).then((e) => e.paths)
}

/** ⌘P 在 `listAllFiles` 之后紧跟着问这一句 —— 5s 的缓存里命中的是同一次建出来的那份。 */
export function warmFileIndexStatus(root: string): Promise<FileIndexStatus> {
  return warmEntry(root).then((e) => e.status)
}

function warmEntry(root: string): Promise<IndexEntry> {
  const hit = freshEntry(root)
  if (hit) return Promise.resolve(hit)
  const gen = indexGen.get(root) ?? 0
  const running = indexInflight.get(root)
  if (running && running.gen === gen) return running.p
  const p = runIndexAsync(indexSteps(root)).then((built) => {
    const e: IndexEntry = { ...built, at: Date.now() }
    if ((indexGen.get(root) ?? 0) === gen) fileIndex.set(root, e)
    if (indexInflight.get(root)?.p === p) indexInflight.delete(root)
    return e
  })
  indexInflight.set(root, { gen, p })
  return p
}

// ── 目录索引 ─────────────────────────────────────────────────────────────────
//
// `indexFiles` 只收**文件** —— 目录今天压根不在索引里,`@` 想引用
// 一个文件夹就没有候选可给。这里不再走一遍树,而是从文件索引**派生**:每条路径的每一段
// 前缀就是一个目录。理由有两条:① 再走一遍树是那段注释里刚量过的 19–42ms/次,而它跑在
// 主进程上;② 派生出来的目录天然继承了同一套忽略规则(.git / node_modules 那些),不会
// 出现"文件搜不到、目录却搜得到"的不对称。
//
// ⚠️ 代价说清楚:**空目录进不来**(它下面一条文件都没有,前缀里就不会出现)。`@` 是"指给
//    AI 看的一块内容",指一个空目录没有意义,所以这个缺口是可接受的;但它是缺口不是特性。
//
// 缓存用的是**同一性**而不是另一份 TTL:`indexFiles` 命中缓存时回的是同一个数组对象,
// 对象没换 = 文件索引这一轮没重建 = 目录表也不用重算。于是上面那三条失效路(TTL / 本进程
// 写操作 / watcher)一条都不用在这儿重写,也就不可能和文件那边失配。
const dirIndex = new Map<string, { from: readonly string[]; dirs: string[]; prepared?: PathIndex }>()

function dirEntry(root: string): { from: readonly string[]; dirs: string[]; prepared?: PathIndex } {
  const files = indexFiles(root)
  const hit = dirIndex.get(root)
  if (hit && hit.from === files) return hit
  const set = new Set<string>()
  for (const p of files) {
    for (let i = p.indexOf('/'); i >= 0; i = p.indexOf('/', i + 1)) set.add(p.slice(0, i))
  }
  const e = { from: files, dirs: [...set].sort() }
  dirIndex.set(root, e)
  return e
}

/** 一个项目里所有(至少含一个文件的)目录,项目相对路径,不带结尾斜杠。 */
export function indexDirs(root: string): string[] {
  return dirEntry(root).dirs
}

function clampLimit(rawLimit: unknown): number {
  return typeof rawLimit === 'number' && rawLimit > 0
    ? Math.min(Math.floor(rawLimit), FIND_HARD_MAX_RESULTS)
    : FIND_MAX_RESULTS
}

/** 同 findFilesIn,只是候选池换成目录(`@` 的文件夹源)。 */
export function findDirsIn(root: string, rawQuery: string, rawLimit?: unknown): string[] {
  const e = dirEntry(root)
  e.prepared ??= preparePaths(e.dirs)
  return rankIndex(rawQuery, e.prepared, clampLimit(rawLimit)).hits
}

export function findFilesIn(root: string, rawQuery: string, rawLimit?: unknown): string[] {
  // 筛选/排序规则住在 shared/path-match —— ⌘P 在渲染进程里跑的是同一套规则(它自己拿
  // 全量索引本地打分,不再每按一个键就来一趟),所以两边的结果顺序必然一致。
  // 预算索引挂在缓存条目上:条目一重建就是新对象,边打字边收窄的状态跟着作废。
  const e = syncEntry(root)
  e.prepared ??= preparePaths(e.paths)
  return rankIndex(rawQuery, e.prepared, clampLimit(rawLimit)).hits
}
