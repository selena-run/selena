// ─────────────────────────────────────────────────────────────────────────────
// 换引擎时把这个项目**已有的会话**搬到新目录名下 —— MAIN PROCESS ONLY。
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么必须搬:CLI 的会话仓库是**按 cwd 分目录**的(`~/.claude/projects/<slug(cwd)>`,见
// `transcript.ts:transcriptDirFor`)。而切引擎会连项目的工作目录一起搬(远程引擎有沙箱闸,
// 本机路径在那台机器上不存在 —— 见 `projects.ts:setProjectHarness`)。目录一换,slug 就换,于是:
//   · 历史侧栏整个空掉(`listProjectSessions` 走 `listSessions({dir:cwd})`,只看新 slug);
//   · 手机端的「N 条会话」变 0(`countProjectSessions`);
//   · 「继续」还能靠 id 全盘扫到那份 jsonl(`findTranscriptPath` 扫所有目录),但 CLI 自己
//     `--resume` 时是按 launch cwd 的 slug 找的 —— 找不到就没法续。
// 也就是说:不搬 = 换一次引擎,这个项目过去说的话全部消失在一个没人指向的目录里。
//
// 目录里**不只有 jsonl**(在真实的 `~/.claude/projects/<slug>/` 上数过):
//   `<uuid>.jsonl` × N            会话记录本身
//   `<uuid>/tool-results/*.txt`   大块工具输出的外溢存档
//   `memory/*.md`                 这个项目的长期记忆(!)
// 所以搬的是**整棵子树**,不是「几个 jsonl」——「所有引擎信息全量迁移」就是这个意思。漏掉
// `memory/` 的后果尤其安静:项目还在、会话还在,只是它忘了所有你让它记住的事。
//
// 路径改写只动**两类**文件(见 `REWRITE_EXTS`),这条界线是刻意的:
//  · `.jsonl` —— **必须**改。里面每一行都带 `cwd`,那是 CLI 判断「这条会话属于哪个目录」的
//    依据;不改就是把新目录下的会话指向一条那台机器上不存在的路径。
//  · `.md`(`memory/`)—— **该**改。那是给人和模型读的散文,里面的路径是"去这儿看"的指引;
//    留着旧路径,下次想起这条记忆时指的是一个已经不存在的地方。
//  · `tool-results/*.txt` —— **不动**。那是某个工具**当时真的返回了什么**的存档,改它就是
//    伪造记录;而且没有任何代码拿它做路径解析。
//
// 全程 best-effort、逐条计数、**从不抛**(同 transcript.ts 的纪律):这条操作跑在人点了「确定」
// 之后,半路失败也得说清楚搬了几条、剩了几条,而不是留一个红叉让人猜。
//
// 另外一件事在这个文件的最后:`~/.claude/history.jsonl` 的 `project` 字段(B5.1)。它不在
// `projects/<slug>` 那棵树里,但它按**绝对路径**记着每条命令属于哪个项目 —— 换了目录不改,
// 那些命令历史的归属就永久错了。修法和会话记录**不一样**,见 `fixHistoryProject` 顶注。

import type { Dirent } from 'node:fs'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { rewritePaths } from './path-rewrite'
import { writeFileAtomic } from './store-file'
import { transcriptDirFor } from './transcript'
import { claudeHomeDir } from './transcript-dir'

/** 会被批量改写路径的扩展名(见文件头那条界线)。 */
const REWRITE_EXTS = new Set(['.jsonl', '.md'])

/** 递归深度上限。真实布局只有两层(`<uuid>/tool-results/`),给足余量即可 —— 它是防跑飞的闸,
 *  不是功能参数。(符号链接构不成环:readdir 的 `isDirectory()` 对链接是 false,见 walk。) */
const MAX_DEPTH = 4

/** 一次迁移**动手前**的账 —— 给人看,由人决定要不要动(「用户确定」)。 */
export interface SessionMigrationPlan {
  /** 旧 cwd / 新 cwd(项目的工作目录,不是会话仓库目录)。 */
  from: string
  to: string
  /** 会话仓库里的旧目录 / 新目录(`~/.claude/projects/<slug>`)。 */
  fromDir: string
  toDir: string
  /** 顶层有多少条 `<uuid>.jsonl` —— 人真正关心的那个数(「我这个项目有多少条历史」)。 */
  sessions: number
  /** 连子目录一起数,一共多少个文件(memory / tool-results 都算)。 */
  files: number
  /** 有没有 `memory/` —— 值得单独说一句,它丢了最安静。 */
  hasMemory: boolean
}

/** 迁移**做完之后**的账。`kept`/`failed` 不为 0 时必须让人看见。 */
export interface SessionMigrationReport {
  /** 真的搬过去的文件数。 */
  moved: number
  /** 其中被改写了路径的文件数(`.jsonl` / `.md`)。 */
  rewritten: number
  /** 目标已有同名文件,没敢覆盖,源留在原处的。 */
  kept: number
  /** 搬失败的(权限/磁盘)。 */
  failed: number
  /** 既不是普通文件也不是目录(符号链接等),跳过没动的。 */
  skipped: number
}

/**
 * 「换路径」的判据和实现**搬去了 `path-rewrite.ts`**(B5b),这里只是转出去。
 *
 * 为什么要搬:B5b 要拿同一条边界规则去扫项目文件里的路径引用。规则各写一份的坏法没有任何
 * 报错 —— 界面说「命中 3 处」、点下去改了 0 处,而两边都觉得自己是对的。搬过去那份是**没有
 * fs / electron 依赖**的叶子模块,所以本机和远端(走 RPC)能共用,单测也不用 mock。
 *
 * 本文件仍然从这里出口,是因为「搬会话」和「改项目文件」是两件不同的事,而 `migrateSessions`
 * 用的就是它 —— 调用点和既有测试都不用跟着改。
 */
export { rewritePaths }

/** 一个文件名的扩展名(小写,带点);没有扩展名给空串。 */
function extOf(name: string): string {
  const i = name.lastIndexOf('.')
  return i > 0 ? name.slice(i).toLowerCase() : ''
}

/**
 * 换引擎会把哪些会话搬到哪儿 —— **只看不动**,给「用户确定」那一步用。
 *
 * `fromDir === toDir` 时一切归零:slug 是**有损**的(所有非字母数字都塌成 `-`,见
 * `transcriptDirFor`),所以两条不同的 cwd 完全可能落在同一个目录名下(`/w/a-b` 和 `/w/a/b`)。
 * 那种情况下文件本来就在对的地方,而**去改内容是危险的** —— 那个目录里还混着另一条 cwd 的
 * 会话,批量替换会伤到它们。
 */
export function planSessionMigration(from: string, to: string): SessionMigrationPlan {
  const fromDir = transcriptDirFor(from)
  const toDir = transcriptDirFor(to)
  const plan: SessionMigrationPlan = { from, to, fromDir, toDir, sessions: 0, files: 0, hasMemory: false }
  if (fromDir === toDir) return plan
  count(fromDir, 0, plan, true)
  return plan
}

function count(dir: string, depth: number, plan: SessionMigrationPlan, top: boolean): void {
  if (depth > MAX_DEPTH) return
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return // 目录不存在 = 这个项目还没人在里面说过话
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (top && e.name === 'memory') plan.hasMemory = true
      count(join(dir, e.name), depth + 1, plan, false)
    } else if (e.isFile()) {
      plan.files++
      if (top && e.name.endsWith('.jsonl')) plan.sessions++
    }
  }
}

/**
 * 真的搬 —— 整棵子树,同名不覆盖,`.jsonl`/`.md` 顺手改写路径。
 *
 * 用 `renameSync` 而不是「读出来写过去再删」:同一个文件系统内它是原子的一步,71MB / 2000 个
 * 文件那种真实规模下差别是几秒 vs 几十秒。跨设备时 rename 会 EXDEV,那时才退回复制+删除。
 *
 * 同名**一律不覆盖**:目标那边的同名文件只可能是"以前搬过一次"留下的,覆盖就是拿旧的盖掉新的。
 * 留在原处 + 计入 `kept`,让人自己看。
 */
export function migrateSessions(from: string, to: string): SessionMigrationReport {
  const report: SessionMigrationReport = { moved: 0, rewritten: 0, kept: 0, failed: 0, skipped: 0 }
  const fromDir = transcriptDirFor(from)
  const toDir = transcriptDirFor(to)
  if (fromDir === toDir) return report // 见 planSessionMigration 那段:同名目录不动
  if (!existsSync(fromDir)) return report
  walk(fromDir, toDir, from, to, 0, report)
  return report
}

function walk(
  srcDir: string,
  dstDir: string,
  from: string,
  to: string,
  depth: number,
  report: SessionMigrationReport
): void {
  if (depth > MAX_DEPTH) return
  let entries: Dirent[]
  try {
    entries = readdirSync(srcDir, { withFileTypes: true })
  } catch {
    report.failed++
    return
  }
  try {
    mkdirSync(dstDir, { recursive: true })
  } catch {
    report.failed += entries.length
    return
  }
  for (const e of entries) {
    const src = join(srcDir, e.name)
    const dst = join(dstDir, e.name)
    if (e.isDirectory()) {
      walk(src, dst, from, to, depth + 1, report)
      continue
    }
    // 符号链接、socket、fifo…… 一概不碰(也因此不可能顺着链接走进环)。
    if (!e.isFile()) {
      report.skipped++
      continue
    }
    if (existsSync(dst)) {
      report.kept++
      continue
    }
    try {
      renameSync(src, dst)
    } catch {
      // 跨设备(EXDEV)或权限:退回复制 + 删源。复制成功但删不掉源时**算搬到了** ——
      // 数据在新位置是完整的,源那份是垃圾,报 failed 只会让人以为丢了东西。
      // 复制走**原子写**(tmp→rename):裸 writeFileSync 先截断再写,进程中途死掉就在新位置
      // 留下半截的会话记录 —— 而源那份此刻可能已经被删了,那是真丢数据。
      let copied: boolean
      try {
        copied = writeFileAtomic(dst, readFileSync(src))
      } catch {
        copied = false // 源读不出来(权限/坏块)
      }
      if (!copied) {
        report.failed++
        continue
      }
      try {
        unlinkSync(src)
      } catch {
        /* 源删不掉:数据已在新位置,不算失败 */
      }
    }
    report.moved++
    if (REWRITE_EXTS.has(extOf(e.name)) && rewriteInPlace(dst, from, to)) report.rewritten++
  }
  // 搬空了就把空壳收掉 —— 留一堆空目录在 `~/.claude/projects/` 下面,下次看那棵树的人会
  // 以为那些项目还有历史。非空(有 kept 的文件)时 rmdir 会失败,正好也就不该删。
  try {
    rmdirSync(srcDir)
  } catch {
    /* 还有东西 / 删不掉:不是错误 */
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// B5.1:`~/.claude/history.jsonl` 的 `project` 字段
// ─────────────────────────────────────────────────────────────────────────────

/** 一次 `history.jsonl` 修补的账。全 0 且无 `error` = 这个文件里没有指向旧路径的行。 */
export interface HistoryFixReport {
  /** 一共过了多少行(空行不算)。 */
  lines: number
  /** `project` **严格等于**旧 cwd、被改成新 cwd 的行数。 */
  changed: number
  /** `JSON.parse` 不过的行(原样留着,一个字节没动)。 */
  unparsed: number
  /** 非空 = 这次没改成(读不出来 / 写不下去)。best-effort,从不抛。 */
  error?: string
}

/** `<claudeHomeDir()>/history.jsonl` —— CLI 的命令历史,**全局共享一份**(所有项目混在里面)。 */
function historyPath(): string {
  return join(claudeHomeDir(), 'history.jsonl')
}

/**
 * 项目换了目录之后,把命令历史里指向旧 cwd 的那些行改到新 cwd（B5.1 / §5.5.6）。
 *
 * ⚠️ **不能套 `rewritePaths()`**,尽管手上就有那把锤子。那是**整文件**的字符串替换,而这个文件
 * 是全局共享的(实测 249 行覆盖 9 个项目)—— 整文件替换会把别的项目里"命令正文恰好提到过旧
 * 路径"的那些行一起改掉。而 `display` 是**人当时真的敲了什么**的记录,改它就是伪造。
 * 所以:**逐行 `JSON.parse`,只动 `project` 这一个字段,只动它严格等于旧 cwd 的那些行。**
 *
 * 三条刻意的选择:
 *
 * 1. **严格相等,不做前缀改写。** 真实数据里 `…/workspace/FuncTree` 和
 *    `…/workspace/FuncTree/frontend` 是两条并存的 `project` —— 后者是在子目录里另起的会话,
 *    它自己就是一条独立的 cwd。判据要和**会话树的搬迁范围对齐**:`migrateSessions` 只搬
 *    `slug(from)` 那**一个**目录,不会去搬 `slug(from + '/frontend')`。这边前缀改、那边不搬,
 *    两份记录就对不上了。子目录那些行留在原处,和它们的会话记录待在一起。
 * 2. **没改的行原样保留原始文本,不 parse→stringify 一遍。** 只有 `changed` 的那些行才重新
 *    序列化。`JSON.stringify` 的往返在这份数据上是稳定的(实测:非 ASCII 不转义、时间戳是整数、
 *    键序按插入顺序),但"稳定"和"一个字节都没动"不是一回事 —— 没必要为 178 行不相关的记录
 *    赌那份稳定性。`JSON.parse` 不过的行同理:计数、原样留着,绝不丢掉一行命令历史。
 * 3. **判据是 `from !== to`,和 slug 无关** —— 这里和 `migrateSessions` 刻意不对称。那边
 *    `fromDir === toDir`(slug 有损、两条 cwd 撞到同一个目录名)时整个不动,因为文件本来就在
 *    对的地方;而这个文件记的是**绝对路径**,slug 撞不撞车与它无关,该改还得改。
 *
 * `changed === 0` 时**一个字节都不写** —— 连 mtime 都不碰。
 */
export function fixHistoryProject(from: string, to: string): HistoryFixReport {
  const report: HistoryFixReport = { lines: 0, changed: 0, unparsed: 0 }
  if (!from || !to || from === to) return report

  const path = historyPath()
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (e) {
    // 文件不存在 = CLI 还没在这台机器上写过命令历史,不是错误。其它(权限/坏块)要说出来。
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') report.error = `读不了 ${path}:${String(e)}`
    return report
  }

  // split('\n') 保住原有的行结构:末尾有没有换行、中间有没有空行,都原样还回去。
  const out = raw.split('\n').map((line) => {
    if (!line.trim()) return line
    report.lines++
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      report.unparsed++
      return line
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) return line
    const rec = row as Record<string, unknown>
    if (rec.project !== from) return line
    report.changed++
    return JSON.stringify({ ...rec, project: to })
  })

  if (report.changed === 0) return report
  // 原子写(tmp→rename):这是全局共享的一份文件,裸 writeFileSync 先截断再写,进程在中间死掉
  // 就把**所有项目**的命令历史一起丢了。
  if (!writeFileAtomic(path, out.join('\n'))) report.error = `写不回 ${path}(改了 ${report.changed} 行没落盘)`
  return report
}

/** 就地改写一个文件里的路径;真改了返回 true。读不了/写不了都当"没改"(数据仍在新位置)。 */
function rewriteInPlace(path: string, from: string, to: string): boolean {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    return false
  }
  const next = rewritePaths(raw, from, to)
  if (next === raw) return false
  // 原子写(tmp→rename):这一步改的是**已经搬到新位置的那份**会话记录,裸 writeFileSync 会先把
  // 它截断到 0 —— 进程在这中间死掉,盘上就是一份半截的 jsonl,而源那份已经不在了。
  return writeFileAtomic(path, next)
}
