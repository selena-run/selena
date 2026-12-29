// ─────────────────────────────────────────────────────────────────────────────
// 换引擎时**真搬项目文件** —— MAIN PROCESS ONLY。(方案 §5.2 / B5)
// ─────────────────────────────────────────────────────────────────────────────
//
// B5 之前,「换引擎」只改登记项:`harnessId` 换了、`dir` 换成那台引擎沙箱根下的路径,而**文件一个
// 字节都没动**。UI 上那句话原话是「注意文件不会跟着搬,原来目录里的东西还在原处」—— 这个文件就是
// 为了把那句话删掉。
//
// ── 为什么是 tar over ssh,而不是现成的 `remote-fs` write RPC ─────────────────────────
// 后者一个文件一条 RPC。一个中型仓库几千到几万个文件,往返开销直接不可用。tar 是**一条流**:
// 不吃小文件往返、保留权限位和符号链接、能带排除规则。代价是它只对「ssh 够得着的引擎」成立 ——
// 所以搬这件事**不进 `HarnessDriver`**(见下),而是和 `listRemoteDir`/`remoteRpc` 一样,在
// `registry.ts` 上开一个按位置轴分发的口子,由 `colima-node.ts` 实现。
//
// ── 为什么不加 `driver.moveTree?`(方案 §5.2 的草案写的是那个)──────────────────────
// 三条,和 §5.6/B4.5 那次翻案同一条理由线:
//  ① `driver.ts` 的文件头把那两个接口定义成**会话契约**(一个 SDK 类型都不许漏)。文件面、Git 面、
//     目录面今天全部走 registry 的 `remoteRpc`/`listRemoteDir`/`remoteCwdRoot`,**没有一条经过
//     driver** —— `moveTree?` 会是 driver 上第一个和会话无关的方法。
//  ② `driverForHarness()` 对远程引擎会**立刻拨一条 ws**(`connectRemoteHarness` 的 connect 是立即
//     调用的)。为了跑一条 tar 去建一条 WebSocket + 缓存一个 driver 实例,是纯浪费。
//  ③ 「这台引擎不支持搬文件」要说给人听。`driver.moveTree === undefined` 在调用点只是一个
//     undefined,拒绝理由得另外编;registry 那一层能直接回一句人话(见 `moveRemoteTree`)。
//
// ── 两条硬约束(§5.2.1 实测,别改)────────────────────────────────────────────────────
//  · **绝不在宿主上落中间 `.tar.gz`**。归档文件一落盘,宿主上的文件扫描
//    就会反复打开它、甚至解压再扫,是所有文件类型里开销最大的一种。
//    所以全程管道:`tar -cf - … | ssh … 'tar -xf -'`,一个临时文件都不落。
//  · **主成本是文件数,不是字节数**(宿主上每 open 一次 ≈ 420µs,VM 内 1.6µs,260 倍)。这就是
//    「默认排除 node_modules」的量化理由:5 万文件的 node_modules,光过路费就 21 秒,而它本来就该
//    在目标机重装。
//
// ── `.git` 必须带 ────────────────────────────────────────────────────────────────────
// 排除规则里**永远不含 `.git`**(`DEFAULT_TREE_EXCLUDES` 里没有它,`sanitizeExcludes` 还会把它剔
// 出去)。丢了 `.git` 等于丢了全部历史,而 Git 面板会当场变成「这不是一个仓库」。
//
// ── 源目录默认不删 ───────────────────────────────────────────────────────────────────
// 跨机器**没有原子移动原语**:tar over ssh 是复制,删源是第二个独立动作。搬 20GB 中途断网而源没了
// 就是灾难。所以这个文件只**记住**上一次搬的源路径(`rememberMovedSource`),删不删由人按那颗独立
// 的按钮决定(二次确认 + 完整路径写在旁边)。渲染层**不能**指定要删哪个路径 —— 只能说「删掉刚才
// 那次的源」,路径由 main 从这份记忆里取。

import { spawn } from 'node:child_process'
import { existsSync, readdirSync, renameSync, type Dirent } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'

/**
 * 默认排除的目录名(方案 §5.2)。**都是"目标机重装一次就有"的东西** —— 这条是选取标准:
 * 装回来的成本远低于搬过去的过路费,而且搬过去的那份往往还是错的架构(mac 的
 * `node_modules/.bin` 里全是 darwin-arm64 的原生模块,在 Linux VM 里跑不了)。
 *
 * ⚠️ 里面**没有 `.git`**,而且永远不许加(见文件头)。
 */
export const DEFAULT_TREE_EXCLUDES = ['node_modules', '.venv', 'dist', 'build', 'target', '.next', '__pycache__']

/**
 * 扫描深度上限。真实仓库很少超过 15 层,给 32 是防跑飞(符号链接环:`readdir` 的
 * `isDirectory()` 对链接是 false,所以顺着链接走不进去,但深度闸仍然留着)。
 */
const MAX_DEPTH = 32
/** 扫描文件数上限。撞上就置 `truncated`,数字变成**下限** —— 账单上必须说出来。 */
const MAX_FILES = 400_000

/**
 * 一棵树的账 —— 「搬之前给人看的那几个数」。
 *
 * `exists`/`empty` 和统计放在一起,是因为调用方要的其实是同一个问题的两面:源那边**有什么**、
 * 目标那边**空不空**。分成两次往返(远程要走 ssh)只是白花一趟。
 */
export interface TreeStat {
  /** 这个路径存在吗。 */
  exists: boolean
  /** 存在、且里面**什么都没有**(隐藏文件也算"有东西")。不存在时也是 true —— 两者对"能不能往里搬"是同一个答案。 */
  empty: boolean
  /** 会被搬走的普通文件数。 */
  files: number
  /** 会被搬走的字节数(只算普通文件)。 */
  bytes: number
  /** 被排除规则挡掉的文件数。 */
  exFiles: number
  /** 被排除规则挡掉的字节数 —— 「省了 X GB」那个数。 */
  exBytes: number
  /** 真的命中了的排除目录名(去重)。规则里写了但树里没有的**不列** —— 账单上列一个不存在的目录只是噪声。 */
  exDirs: string[]
  /** 符号链接数。tar 会**原样**把链接带过去(不跟随),所以它们不计字节,但值得单独说一句。 */
  links: number
  /** 撞到深度/条目上限了 —— 上面那些数字是**下限**。 */
  truncated: boolean
}

/** 一次真搬完之后的账。`ok` 为 false 时 `error` 是人话(直接显示)。 */
export interface TreeMoveReport {
  ok: boolean
  /** 落地之后**重新数**的文件数(不是 tar 自己报的)—— 见 `moveLocalTree` 那段注释。 */
  files: number
  bytes: number
  /** 失败原因(人话)。 */
  error?: string
  /** tar/ssh 的原始 stderr(截断)。失败时是唯一线索,成功时也可能有警告。 */
  stderr?: string
}

/** 空账(路径不存在时的忠实答案)。 */
export function emptyTreeStat(exists = false): TreeStat {
  return { exists, empty: true, files: 0, bytes: 0, exFiles: 0, exBytes: 0, exDirs: [], links: 0, truncated: false }
}

/**
 * 洗一遍排除规则:只留**单段目录名**,去掉空白/重复,并且**强行剔掉 `.git`**。
 *
 * 为什么要限制成单段名字:这些字符串会进 `tar --exclude=` 和远端的 `find -name`,而两边的通配
 * 语义**不一样**(bsdtar 的 fnmatch 不带 FNM_PATHNAME,GNU tar 默认 `--no-anchored`)。放开成
 * 任意 glob 的下场是「我在设置里写了 `src/**`,mac 上排掉了、VM 上没排掉」—— 一个静默的不一致。
 * 单段名字在两边的行为**实测一致**(见文件末尾那段实测记录)。
 */
export function sanitizeExcludes(raw: readonly unknown[] | undefined): string[] {
  const out: string[] = []
  for (const r of raw ?? []) {
    if (typeof r !== 'string') continue
    const name = r.trim()
    if (!name || name === '.git' || name === '.' || name === '..') continue
    if (/[/\\*?[\]'"$`;\s]/.test(name)) continue // 带路径分隔符/通配/shell 元字符的一律不认
    if (!out.includes(name)) out.push(name)
  }
  return out
}

// ── 命令构造(纯函数;两侧的 tar 参数必须**成对**正确,所以都放在这一个文件里)─────────────
//
// 分在两个文件里就会漂:创建端排除了什么、解压端落在哪,是同一次操作的两半。

/**
 * 一个排除名对应的 tar 模式。**两条**:
 *  · `./NAME`  —— 顶层那个(tar 的成员名都以 `./` 开头,因为我们 `-C <dir>` 后打包 `.`);
 *  · `*\/NAME` —— 任意层级下的那些(反斜杠只是为了不在注释里提前收尾;两边的 `*` 都能跨 `/`,实测)。
 *
 * 裸名字 `NAME` 在 bsdtar 上实测也能排掉嵌套的那些,但那依赖 libarchive 的"尾部匹配"细节;
 * 写成这两条就不依赖任何一方的冷知识。
 */
export function tarExcludePatterns(name: string): string[] {
  return [`./${name}`, `*/${name}`]
}

/**
 * 打包端的 tar argv(`-C <dir> … -cf - .`)。
 *
 * `bsd` = 这一端是 mac 的 bsdtar(方向 `in` 的打包端)。`--no-mac-metadata` 只有它认得 ——
 * 传给 GNU tar 会当场报「unrecognized option」,所以这一位不能省。
 * `--no-xattrs --no-acls` 两边都认(实测 bsdtar 3.5.3 / GNU tar 1.35),一起关掉是为了让
 * 归档流里只剩文件本身:xattr/ACL 在另一种内核上没有对应语义,带过去只会换出一串警告。
 */
export function buildTarCreateArgs(opts: { dir: string; exclude: readonly string[]; bsd: boolean }): string[] {
  const args = ['-C', opts.dir, '--no-xattrs', '--no-acls']
  if (opts.bsd) args.push('--no-mac-metadata')
  for (const name of opts.exclude) for (const p of tarExcludePatterns(name)) args.push(`--exclude=${p}`)
  args.push('-cf', '-', '.')
  return args
}

/** 解压端的 tar argv(`-C <dir> -xf -`)。目录得先在 —— 远端那条由 shell 里的 `mkdir -p` 保证。 */
export function buildTarExtractArgs(dir: string): string[] {
  return ['-C', dir, '-xf', '-']
}

/**
 * 单引号包一段路径,安全地拼进远端 shell。
 *
 * 这些路径来自 `projects.json`(人自己挑的目录)和引擎的沙箱根,不是可信输入 —— 一个
 * `; rm -rf ~` 就是一次远程命令执行。POSIX 单引号里唯一有意义的字符是 `'` 本身,所以
 * `'` → `'\''` 是完备的转义。
 */
export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`
}

/** 远端解压那一条完整命令:先 `mkdir -p`(不存在就建),再从 stdin 解。 */
export function buildRemoteExtractCommand(dir: string): string {
  const q = shQuote(dir)
  return `mkdir -p ${q} && tar -C ${q} -xf -`
}

/** 远端打包那一条完整命令(方向 `out` 用;GNU tar,所以**不带** `--no-mac-metadata`)。 */
export function buildRemoteCreateCommand(dir: string, exclude: readonly string[]): string {
  const ex = exclude.flatMap((n) => tarExcludePatterns(n).map((p) => `--exclude=${shQuote(p)}`))
  return ['tar', '-C', shQuote(dir), '--no-xattrs', '--no-acls', ...ex, '-cf', '-', '.'].join(' ')
}

/**
 * 远端数一棵树的那条命令。输出**五行定长**,由 {@link parseTreeStat} 解析:
 *
 * ```
 * STATE <exists 0|1> <empty 0|1>
 * TOTAL <文件数> <字节数>        # 整棵树
 * KEEP  <文件数> <字节数>        # 排除之后真会搬的
 * LINKS <符号链接数>
 * EXDIRS <命中的排除目录名,空格分隔>
 * ```
 *
 * 为什么是 `TOTAL - KEEP` 而不是直接数被排掉的那些:`find … -prune -exec find {} …` 那种嵌套写法
 * 在两种 find 上的行为差异远大于减法出错的风险,而减法只要两遍扫的是同一棵树就恒等。
 *
 * ⚠️ `-printf` 是 **GNU findutils** 才有的(mac 的 BSD find 没有)。这条命令只在**远端**跑 ——
 * 本机那一半走 `statLocalTree`(Node 的 readdir/stat),不共用。
 */
export function buildRemoteStatCommand(dir: string, exclude: readonly string[]): string {
  const q = shQuote(dir)
  // `\( -name a -o -name b \)`;规则为空时整段省掉(`find . -type d \( \) -prune` 是语法错)
  const nameTest = exclude.length > 0 ? `\\( ${exclude.map((n) => `-name ${shQuote(n)}`).join(' -o ')} \\)` : ''
  const prune = nameTest ? `\\( -type d ${nameTest} -prune -false \\) -o` : ''
  const sum = `awk '{n++;b+=$1} END{printf "%d %d\\n", n+0, b+0}'`
  return [
    `if [ ! -d ${q} ]; then echo "STATE 0 1"; echo "TOTAL 0 0"; echo "KEEP 0 0"; echo "LINKS 0"; echo "EXDIRS"; exit 0; fi`,
    `cd ${q} || exit 1`,
    `if [ -z "$(ls -A .)" ]; then echo "STATE 1 1"; else echo "STATE 1 0"; fi`,
    `echo "TOTAL $(find . -type f -printf '%s\\n' | ${sum})"`,
    `echo "KEEP $(find . ${prune} -type f -printf '%s\\n' | ${sum})"`,
    `echo "LINKS $(find . -type l | wc -l | tr -d ' ')"`,
    nameTest
      ? `echo "EXDIRS $(find . -type d ${nameTest} -prune -print | sed 's|.*/||' | sort -u | tr '\\n' ' ')"`
      : `echo "EXDIRS"`
  ].join('\n')
}

/** 解析 {@link buildRemoteStatCommand} 的输出。形状不对就回 null —— **不猜**(一个猜出来的 0 会在账单上写「0 个文件」)。 */
export function parseTreeStat(out: string): TreeStat | null {
  const rows = new Map<string, string[]>()
  for (const line of out.split('\n')) {
    const parts = line.trim().split(/\s+/)
    const key = parts.shift()
    if (key) rows.set(key, parts)
  }
  const state = rows.get('STATE')
  const total = rows.get('TOTAL')
  const keep = rows.get('KEEP')
  const links = rows.get('LINKS')
  if (!state || !total || !keep || !links) return null
  const n = (s: string | undefined): number => {
    const v = Number(s)
    return Number.isFinite(v) && v >= 0 ? v : NaN
  }
  const [exists, empty] = [n(state[0]), n(state[1])]
  const [tf, tb, kf, kb, lk] = [n(total[0]), n(total[1]), n(keep[0]), n(keep[1]), n(links[0])]
  if ([exists, empty, tf, tb, kf, kb, lk].some(Number.isNaN)) return null
  return {
    exists: exists === 1,
    empty: empty === 1,
    files: kf,
    bytes: kb,
    // 两遍扫之间树被人改了的话减法可能变负 —— 钳到 0,而不是让账单上出现「排除了 -3 个文件」。
    exFiles: Math.max(0, tf - kf),
    exBytes: Math.max(0, tb - kb),
    exDirs: (rows.get('EXDIRS') ?? []).filter((s) => s.length > 0),
    links: lk,
    truncated: false // 远端那条 find 不设上限:VM 内每文件 1.6µs,几十万个也就是零点几秒
  }
}

// ── 本机那一半 ────────────────────────────────────────────────────────────────────

/**
 * 数本机的一棵树 —— 和 {@link buildRemoteStatCommand} 的账**逐字段对齐**。
 *
 * 用 `readdir(withFileTypes)` + 只对普通文件 `stat`:Dirent 已经告诉了类型,再 `stat` 一次目录纯属
 * 白交过路费。符号链接**只数不跟随**(`isDirectory()` 对链接是 false ⇒ 不会顺着走进环)。
 *
 * 全程 best-effort、**从不抛**:读不动的子目录跳过(算进 `truncated`)。这条跑在「给人看账单」
 * 的路上,一个 EACCES 不该把整次换引擎变成一句红字。
 */
export async function statLocalTree(root: string, exclude: readonly string[]): Promise<TreeStat> {
  if (!existsSync(root)) return emptyTreeStat(false)
  const st = emptyTreeStat(true)
  try {
    st.empty = readdirSync(root).length === 0
  } catch {
    st.empty = false // 读不动:不能说它是空的
  }
  const ex = new Set(exclude)
  const stack: Array<{ dir: string; depth: number; skipped: boolean }> = [{ dir: root, depth: 0, skipped: false }]
  while (stack.length > 0) {
    const cur = stack.pop() as { dir: string; depth: number; skipped: boolean }
    if (cur.depth > MAX_DEPTH || st.files + st.exFiles > MAX_FILES) {
      st.truncated = true
      continue
    }
    // 显式写 `Dirent[]`:`Awaited<ReturnType<typeof readdir>>` 会挑中 Buffer 那个重载(它的
    // 名字是 Buffer,后面每一处 join 都会红)。
    let entries: Dirent[]
    try {
      entries = await readdir(cur.dir, { withFileTypes: true })
    } catch {
      st.truncated = true // 读不动这一层:后面的数字就是下限
      continue
    }
    for (const e of entries) {
      const p = join(cur.dir, e.name)
      if (e.isDirectory()) {
        const hit = ex.has(e.name)
        if (hit && !st.exDirs.includes(e.name)) st.exDirs.push(e.name)
        stack.push({ dir: p, depth: cur.depth + 1, skipped: cur.skipped || hit })
      } else if (e.isSymbolicLink()) {
        if (!cur.skipped) st.links++
      } else if (e.isFile()) {
        let size: number
        try {
          size = (await stat(p)).size
        } catch {
          size = 0 // 数不出大小不等于不存在;字节数是给人看的量级,不是账
        }
        if (cur.skipped) {
          st.exFiles++
          st.exBytes += size
        } else {
          st.files++
          st.bytes += size
        }
      }
    }
  }
  return st
}

/**
 * 同机搬一棵树(方向 ④:换目录 / managed 项目在本机内挪位置)。
 *
 * `renameSync` 优先:同一个文件系统内它是**一步原子**的,而且不碰任何文件内容 —— 那正是宿主上
 * 最贵的东西(每 open 一次 420µs)。跨卷(EXDEV)才退回 tar 管道:`userData/projects/` 和用户自己
 * 的仓库完全可能在不同卷上,而那时 rename 会直接失败。
 *
 * ⚠️ 目标必须**空或不存在**(调用方用 `statLocalTree().empty` 判过)。POSIX 的 rename 能把一个空
 *    目录顶掉,但非空的会 ENOTEMPTY —— 我们不去覆盖任何东西(同 transcript-migrate 那条纪律)。
 */
export async function moveLocalTree(from: string, to: string, exclude: readonly string[]): Promise<TreeMoveReport> {
  if (!existsSync(from)) return { ok: false, files: 0, bytes: 0, error: `源目录不在:${from}` }
  // 有排除规则时不能 rename —— rename 是整棵树一起走,排除规则一个都落实不了。
  const canRename = exclude.length === 0
  if (canRename) {
    try {
      renameSync(from, to)
      const after = await statLocalTree(to, [])
      return { ok: true, files: after.files, bytes: after.bytes }
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code !== 'EXDEV') {
        return { ok: false, files: 0, bytes: 0, error: `搬不动(${code ?? 'unknown'}):${from} → ${to}` }
      }
      // EXDEV:跨卷,落到下面那条 tar 管道
    }
  }
  const r = await spawnPipe(
    { cmd: 'tar', args: buildTarCreateArgs({ dir: from, exclude, bsd: process.platform === 'darwin' }) },
    { cmd: 'tar', args: buildTarExtractArgs(to) },
    { mkdir: to }
  )
  if (!r.ok) return { ok: false, files: 0, bytes: 0, error: `本机搬树失败:${r.error}`, stderr: r.stderr }
  const after = await statLocalTree(to, [])
  return { ok: true, files: after.files, bytes: after.bytes, ...(r.stderr ? { stderr: r.stderr } : {}) }
}

// ── 管道(两个子进程,stdout → stdin)───────────────────────────────────────────────

/** stderr 收多少就够看清原因了(tar 一行一个文件,失败时那几行才是线索)。 */
const STDERR_CAP = 8 * 1024

/**
 * 跑 `a | b`,两个都退 0 才算成功。**全程管道,不落中间文件**(文件头那条硬约束)。
 *
 * 四处不能省:
 *  · `b.stdin.on('error')` —— 下游提前收摊(ssh 断了、远端 tar 死了)时 pipe 会 EPIPE,没有这个
 *    监听就是 Unhandled 'error' event ⇒ **打死 Selena 主进程**。同 git-run.ts / colima-node 的纪律。
 *  · 两边的 stderr 都要收 —— 失败可能在任一端(本地 tar 读不动 / 远端磁盘满),只收一边就会出现
 *    「失败了但没有任何线索」。
 *  · 等**两个**都退出再判。上游退 0 下游非 0 是最常见的真失败(传完了但没落盘)。
 *  · 下游一走就**主动杀上游**(`cutShort`)。吃掉 EPIPE 只是不让主进程炸,上游那个 tar 仍然会
 *    卡在一根没人读的管子上 `write()` 到天荒地老 —— 那时这个 Promise **永不 resolve**,界面上是
 *    「搬运中…」转到关机,连一句错误都没有。单测「下游提前收摊、上游还在猛写」钉的就是这一条
 *    (原来那版真的会超时挂死)。
 */
export async function spawnPipe(
  a: { cmd: string; args: string[] },
  b: { cmd: string; args: string[] },
  opts?: { mkdir?: string }
): Promise<{ ok: boolean; error?: string; stderr?: string }> {
  if (opts?.mkdir) {
    const { mkdirSync } = await import('node:fs')
    try {
      mkdirSync(opts.mkdir, { recursive: true })
    } catch (e) {
      return { ok: false, error: `建不出目标目录 ${opts.mkdir}:${(e as Error).message}` }
    }
  }
  return new Promise((resolve) => {
    let err = ''
    const up = spawn(a.cmd, a.args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const down = spawn(b.cmd, b.args, { stdio: ['pipe', 'ignore', 'pipe'] })
    const grab = (s: NodeJS.ReadableStream | null, tag: string): void => {
      s?.on('data', (d: Buffer) => {
        if (err.length < STDERR_CAP) err += `${tag}: ${String(d)}`
      })
    }
    grab(up.stderr, a.cmd)
    grab(down.stderr, b.cmd)
    // 上游进程本身起不来(tar 不在 PATH 里)也要收 —— 否则只剩一个永不 resolve 的 Promise。
    let codes = 0
    let fail = ''
    /** 下游先走了、上游被我们掐掉 —— 那时上游的非 0 退出码是**我们造成的**,别当成真原因报出去。 */
    let cutShort = false
    const done = (): void => {
      if (++codes < 2) return
      resolve(fail ? { ok: false, error: fail, stderr: err.slice(0, STDERR_CAP) } : { ok: true, stderr: err.slice(0, STDERR_CAP) })
    }
    up.on('error', (e) => {
      fail = fail || `起不来 ${a.cmd}:${e.message}`
      done()
    })
    down.on('error', (e) => {
      fail = fail || `起不来 ${b.cmd}:${e.message}`
      done()
    })
    up.on('close', (code) => {
      if (cutShort) fail = fail || `${b.cmd} 提前退出,${a.cmd} 的数据没人接了(已中止)`
      else if (code !== 0) fail = fail || `${a.cmd} 退出码 ${String(code)}`
      done()
    })
    down.on('close', (code) => {
      if (code !== 0) fail = fail || `${b.cmd} 退出码 ${String(code)}`
      // 下游没了就没人消费上游了。**必须主动掐掉上游**:光吃掉 EPIPE 只保住主进程不炸,上游那个
      // tar 会一直阻塞在 write() 上,`codes` 永远到不了 2 ⇒ 这个 Promise 永不 resolve。
      // 正常成功路径走不到这里:下游的 stdin EOF 要等上游先退出,那时 exitCode 已经不是 null 了。
      if (up.exitCode === null && !up.killed) {
        cutShort = true
        up.stdout?.destroy() // 关掉读端,让还在写的上游立刻拿到 EPIPE/SIGPIPE
        try {
          up.kill('SIGTERM')
        } catch {
          // 它可能刚好自己死了;kill 失败不影响下面的 done()
        }
      }
      done()
    })
    down.stdin?.on('error', () => {
      /* 下游先收摊:EPIPE 在这儿吃掉,真正的原因由退出码说 */
    })
    up.stdout?.on('error', () => {})
    up.stdout?.pipe(down.stdin as NodeJS.WritableStream)
  })
}

// ── 「刚才那次搬的源在哪」(给那颗独立的删除按钮)───────────────────────────────────

/** 一次搬完之后留下的源目录 —— 删它是**第二个**独立动作(见文件头「源目录默认不删」)。 */
export interface MovedSource {
  /** 源目录的完整路径(**按钮旁边就写它**,不许省略成「原目录」)。 */
  path: string
  /** 它在哪台引擎上(null = 这台 Mac)。删远程那份要走 ssh。 */
  harnessId: string | null
  /** 项目名(按钮上的文案要说清是哪个项目的源)。 */
  projectName: string
}

/**
 * projectId → 上一次搬完留下的源。**只在内存里**,重启就没了 —— 这是刻意的:
 * 一颗 `rm -rf` 按钮不该在应用重启之后还挂在那儿(那时人早忘了它指的是哪次操作),
 * 而"忘了删"的代价只是一份多余的拷贝,"记太久"的代价是删掉一个自己以为早就不在的目录。
 */
const movedSources = new Map<string, MovedSource>()

export function rememberMovedSource(projectId: string, src: MovedSource): void {
  movedSources.set(projectId, src)
}

/** 这个项目有没有一份待删的源。**渲染层只能问这个**,不能自己指定要删哪个路径。 */
export function movedSourceFor(projectId: string): MovedSource | null {
  return movedSources.get(projectId) ?? null
}

/** 取出并忘掉(删之前调 —— 删成功或失败都不该再留着那颗按钮指向同一个路径)。 */
export function takeMovedSource(projectId: string): MovedSource | null {
  const s = movedSources.get(projectId) ?? null
  movedSources.delete(projectId)
  return s
}

/** 测试用:清空这份记忆。 */
export function resetMovedSources(): void {
  movedSources.clear()
}

// ── 「刚才那次搬是从哪搬到哪」(给 B5b 的路径引用改写)──────────────────────────────

/** 上一次搬动的两头。**渲染层只能问这个**,不能自己指定要把哪条路径改成哪条。 */
export interface MovedPaths {
  from: string
  to: string
}

/**
 * projectId → 上一次搬动的 from/to。和 `movedSources` 同一条纪律:**只在内存里**,重启就没了。
 *
 * 为什么必须是主进程记着、而不是渲染层把 from/to 传上来:改写会**批量重写项目里的文件**。
 * 让渲染层指定 from/to 就等于开了一个"把这个项目里所有 X 换成 Y"的通用接口 —— 那比它要解决的
 * 问题危险得多。这里记的是**这台主进程刚刚真的做过的那一次搬动**,别的什么都改不了。
 *
 * 和 `movedSources` 分成两个 Map 而不是加个字段:那颗删除按钮按完就该忘(`takeMovedSource`),
 * 而路径改写在删完源之后仍然该能做 —— 两者的生命周期本来就不一样。
 */
const movedPaths = new Map<string, MovedPaths>()

export function rememberMovedPaths(projectId: string, paths: MovedPaths): void {
  if (paths.from === paths.to) return // 没搬 = 没什么可改写的
  movedPaths.set(projectId, paths)
}

/** 这个项目上一次搬动的两头;没搬过给 null。 */
export function movedPathsFor(projectId: string): MovedPaths | null {
  return movedPaths.get(projectId) ?? null
}

/** 测试用:清空这份记忆。 */
export function resetMovedPaths(): void {
  movedPaths.clear()
}

/** 目录名(给「搬到哪」拼落点用;`basename` 在 POSIX 路径上对两侧都成立)。 */
export function treeName(dir: string): string {
  return basename(dir.replace(/\/+$/, '')) || ''
}
