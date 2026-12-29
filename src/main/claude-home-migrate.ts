// ─────────────────────────────────────────────────────────────────────────────
// 把系统那份 `~/.claude` 里的**会话数据**接进 Selena 自己的 `claude-home`。
// ─────────────────────────────────────────────────────────────────────────────
//
// 设计文档 §3.P2 收尾时留下的那个**已知缺口**(那份文档第 449-453 行原话:
// 「迁移(老用户 `~/.claude` 下已有的会话记录):暂未做 …… 当前效果是:老用户升级到这版之后,
// 新目录是空的,旧历史还在 `~/.claude` 里但读不到」)。这个文件就是补上它。
//
// ── 病灶长什么样(2026-09-03 实地抓到的那次)────────────────────────────────────────
// P2 把 `CLAUDE_CONFIG_DIR` 钉死成 `<userData>/claude-home`(`claude-auth.ts` 的
// `initClaudeConfigDir`),而会话记录的落点是 `claudeHomeDir()/projects/<slug(cwd)>`
// (`transcript-dir.ts`)。**根一换,历史侧栏就只看得见新根里的那几段**:
//   · 那台机器上实测 `~/.claude/projects` 有 20 个项目 / 3740 段,新根里只有 1 段;
//   · 屏幕上没有任何报错 —— `listSessions({dir})` 如实回了"新根里就这一段"。
// 而它被**误诊成"换成网关账号把历史弄丢了"**:新根里没有凭据,所以人必须重新认证一次,
// 而配网关账号(填地址+令牌)恰好是不用登录的那条路 —— 于是那段网关对话成了新根里的第一段,
// 时间上紧挨着,看起来像是它的因果。**这类"根搬了家"的失效永远长得像别的原因**,所以修法
// 必须是一个说得出账的显式动作,而不是再加一条静默的兜底读取路径。
//
// ── 为什么是「搬」而不是「symlink 回去」或「读时并集」──────────────────────────────
// 三条都能让侧栏立刻有内容,用户 2026-09-03 拍板选了**搬**:
//   · symlink(`claude-home/projects` → `~/.claude/projects`):零拷贝、双向共享,但 e2e 的
//     临时 profile 会顺着链接动到**真实**历史 —— 那正是 设计文档 第 6 条抱怨过、而
//     P2 刚好修掉的问题,不能退回去。
//   · 读时并集(列表层扫两个根):`--resume` 只认 `CLAUDE_CONFIG_DIR`,列得出来却续不上,
//     等于把"看得见"和"点得开"拆成两件事。设计文档 §3.P2 已按同一条理由
//     否掉过并集式的凭据解析。
//   · 搬:一次性、之后只有一个根,代价是他在终端里直接跑 `claude` 的那些历史一并进了
//     Selena(`~/.claude/projects` 会被 CLI 下次使用时重建成空的)。**这一条代价是他知情后
//     选的**,不是这里替他判的。
//
// ── 搬什么、不搬什么(这条界线是这个文件最重要的部分)─────────────────────────────
// 判据一句话:**Selena 读它吗**。读的才搬,不读的一个字节都不碰。
//   搬:`projects/`(历史侧栏 / 手机端会话列表 / episodic 索引全读它)
//       `file-history/`(CLI 的文件检查点备份 —— 历史标签上那颗 ↩「回退」要它)
//       `history.jsonl`(命令历史,按绝对路径记着每条命令属于哪个项目)
//   不搬:`settings*.json`(那台机器上有 7 个变体!)、`CLAUDE.md`、`hooks/`、`commands/`、
//       `skills/`、`plugins/`、`mcp*.json` —— 那些是**他终端 CLI 的配置**,而 Selena 恒
//       `settingSources: []`(压根不读),搬走只会把他的终端弄坏,换不来任何东西。
//       `cache/`、`telemetry/`、`backups/`、`tasks/`、`plans/`、`ide/`、`daemon/`、
//       `sessions/`、`shell-snapshots/` 同理:Selena 不读,而新根自己已经在生成后两个。
// 凭据**不在这棵树里**(macOS 上 `.credentials.json` 走 Keychain;`.claude.json` 在 home 下、
// 不在 `~/.claude/` 里),所以这次搬家碰不到认证 —— 这一点是实地 `ls` 过才敢写的。
//
// ── 为什么不复用 `transcript-migrate.ts` 的 `migrateSessions` ──────────────────────
// 手上确实有那把锤子,但两者形状**不同**,合并会把两边都弄糟:
//   · 那边换的是**项目的 cwd**(换引擎),所以每份 jsonl 里的 `cwd` 字段都指向了旧路径,
//     **必须逐文件读出来改写**;
//   · 这边换的是**配置根**,cwd 一个字符都没变 ⇒ **一个字节都不用改写**。于是这边能做那边
//     做不到的优化:目标侧不存在时**整目录一次 `renameSync`**。实测那台机器上 20 个项目目录
//     里 18 个在目标侧不存在、`file-history/` 整个不存在 —— 也就是 770MB 里的绝大部分是
//     几次 rename 的事,不是三万次。撞名的才下钻到文件级。
// 所以两个文件各留一份 walk。这不违反"同一个算法别抄两份"那条纪律:它们不是同一个算法,
// 判据(要不要改写内容)从一开始就不同。
//
// 全程 best-effort、逐条计数、**从不抛**(同 `transcript-migrate.ts` 的纪律):这条操作跑在
// 人点了「确定」之后,半路失败也得说清搬了多少、剩了多少,而不是留一个红叉让人猜。
//
// ⚠️ **纯 fs,不 import electron。** 源/目标一律由调用方传进来(IPC 层给
//    `homedir()/.claude` 和 `claudeHomeDir()`)。这样单测能直接在 tmpdir 上跑真实的
//    rename/EXDEV 分支,不用 mock `app.getPath` —— 而这个文件干的事全是"真的动盘",
//    正是最不该靠桩来验的那一类。

import type { Dirent } from 'node:fs'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { writeFileAtomic } from './store-file'
import { SAFE_SESSION_ID } from './transcript-dir'
// 形状住在 shared —— 它要过桥给设置页画那张账(理由见那个文件的顶注)。这里只 import 类型,
// 运行时零依赖,所以本文件仍然是"纯 fs、不碰 electron"。
import type { ClaudeHomeItemPlan, ClaudeHomeMigrationPlan, ClaudeHomeMigrationReport } from '../shared/claude-home'

export type { ClaudeHomeItemPlan, ClaudeHomeMigrationPlan, ClaudeHomeMigrationReport }

/** 递归深度上限 —— 防跑飞的闸,不是功能参数(`projects/<slug>/<uuid>/tool-results/` 是最深的三层,
 *  `file-history/` 实测两层)。同 `transcript-migrate.ts` 的 MAX_DEPTH,给足余量。 */
const MAX_DEPTH = 6

/**
 * 要搬的那几项,**写死在这里**。
 *
 * 刻意不做成"让用户勾选哪些搬" —— 三项里少搬任何一项都会留下一种**没有报错的半好状态**:
 * 少 `projects/` = 侧栏还是空的(那就是这次要修的病);少 `file-history/` = 侧栏有历史、
 * 点开某条老会话的 ↩ 却说"没有可回退的进度点"(那句话是假的);少 `history.jsonl` = 命令
 * 历史的项目归属永久错位。三项是同一件事的三个面,一起搬才是一个完整的状态。
 */
const MIGRATE_ENTRIES: ReadonlyArray<{ name: string; what: string }> = [
  { name: 'projects', what: '会话记录 —— 历史侧栏、手机端的会话列表、episodic 索引都读它' },
  { name: 'file-history', what: '文件检查点备份 —— 历史标签上那颗 ↩「回退」要它才找得到进度点' },
  { name: 'history.jsonl', what: '命令历史 —— 按绝对路径记着每条命令属于哪个项目' }
]

// ── 看(不动盘)──────────────────────────────────────────────────────────────────

/** 一棵子树有多少文件 / 多少字节 / 顶层几段会话。读不了的目录当空的(best-effort)。 */
function countTree(path: string, depth: number, out: { files: number; bytes: number }): void {
  if (depth > MAX_DEPTH) return
  let entries: Dirent[]
  try {
    entries = readdirSync(path, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const p = join(path, e.name)
    if (e.isDirectory()) countTree(p, depth + 1, out)
    else if (e.isFile()) {
      out.files++
      try {
        out.bytes += statSync(p).size
      } catch {
        /* 读不到大小不影响"这个文件在" */
      }
    }
  }
}

/**
 * `projects/` 下一共多少段会话 —— 数的是**每个项目目录顶层**的 `<uuid>.jsonl`。
 *
 * 判据和 `transcript-dir.ts:countProjectSessions` 逐字一致(同一个 `SAFE_SESSION_ID`),
 * 这样界面上说的「3740 段」和历史侧栏数出来的是同一个口径 —— 两处分叉的话,人搬完会发现
 * 数字对不上,而那种对不上没法自查。
 */
function countSessions(projectsDir: string): number {
  let n = 0
  let dirs: Dirent[]
  try {
    dirs = readdirSync(projectsDir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue
    try {
      n += readdirSync(join(projectsDir, d.name)).filter((f) => f.endsWith('.jsonl') && SAFE_SESSION_ID.test(f.slice(0, -6))).length
    } catch {
      /* 某个项目目录读不了:跳过它,别让整个账变成 0 */
    }
  }
  return n
}

/**
 * 「点下去会搬什么」—— **只看不动**。
 *
 * `sameRoot` 为 true 时其余字段全归零:那种情况下没有任何东西需要搬,而去数一遍再显示出来
 * 会让界面上出现一颗「把 3740 段搬到它已经在的地方」的按钮。
 */
export function planClaudeHomeMigration(from: string, to: string): ClaudeHomeMigrationPlan {
  const sameRoot = resolve(from) === resolve(to)
  const plan: ClaudeHomeMigrationPlan = { from, to, sameRoot, items: [], sessions: 0, files: 0, bytes: 0 }
  if (sameRoot) return plan
  for (const { name, what } of MIGRATE_ENTRIES) {
    const src = join(from, name)
    const item: ClaudeHomeItemPlan = { name, what, exists: existsSync(src), files: 0, bytes: 0, sessions: 0, collides: existsSync(join(to, name)) }
    if (item.exists) {
      const acc = { files: 0, bytes: 0 }
      let isDir = false
      try {
        isDir = statSync(src).isDirectory()
      } catch {
        /* stat 不了就当文件处理,下面 countTree 也会如实回 0 */
      }
      if (isDir) countTree(src, 0, acc)
      else {
        acc.files = 1
        try {
          acc.bytes = statSync(src).size
        } catch {
          /* 同上 */
        }
      }
      item.files = acc.files
      item.bytes = acc.bytes
      if (name === 'projects') item.sessions = countSessions(src)
    }
    plan.items.push(item)
    plan.files += item.files
    plan.bytes += item.bytes
    plan.sessions += item.sessions
  }
  return plan
}

// ── 动手 ─────────────────────────────────────────────────────────────────────────

/**
 * 真的搬 —— 三项,整目录能一次 rename 就一次,撞名才下钻,**同名一律不覆盖**。
 *
 * 同名不覆盖的理由同 `transcript-migrate.ts`:目标那边的同名文件只可能是"新根里已经产生过
 * 的那一份"(比如他刚建的那段网关对话),覆盖就是拿旧的盖掉新的。留在原处 + 计入 `kept`。
 *
 * ⚠️ **不要在终端里正跑着 `claude` 的时候调它。** rename 走的是 inode,那个进程手里的写句柄
 *    不会断(数据不丢),但它接着写的内容会落到**新根**里 —— 对人来说就是"我那边的会话中途
 *    换了个目录"。界面上有一句提示说这件事(见设置页那一格)。
 */
export function migrateClaudeHome(from: string, to: string): ClaudeHomeMigrationReport {
  const report: ClaudeHomeMigrationReport = { moved: 0, fast: 0, kept: 0, failed: 0, skipped: 0, bytes: 0 }
  if (resolve(from) === resolve(to)) {
    report.note = '两个目录本来就是同一个,什么都不用搬。'
    return report
  }
  if (!existsSync(from)) {
    report.note = `系统那份 ${from} 不存在 —— 没有旧记录要接。`
    return report
  }
  try {
    mkdirSync(to, { recursive: true })
  } catch {
    report.failed++
    report.note = `建不出目标目录 ${to}。`
    return report
  }
  for (const { name } of MIGRATE_ENTRIES) {
    moveInto(join(from, name), join(to, name), 0, report)
  }
  return report
}

/**
 * 把 `src` 搬到 `dst`。三条路,按目标侧的状态分流:
 *  ① 目标不存在 ⇒ **整个一次 `renameSync`**(这就是快路;先数一遍子树好记账)。
 *  ② 两边都是目录 ⇒ 逐项递归(唯一会下钻的情形:两侧有同名项目目录)。
 *  ③ 两边形状不一样(一边文件一边目录)⇒ **不猜**,`skipped++` 原样留着。
 */
function moveInto(src: string, dst: string, depth: number, report: ClaudeHomeMigrationReport): void {
  if (depth > MAX_DEPTH) return
  let srcIsDir: boolean
  let srcIsFile: boolean
  try {
    const st = statSync(src)
    srcIsDir = st.isDirectory()
    srcIsFile = st.isFile()
  } catch {
    return // 源不存在 = 这一项没有东西要搬,不是错误
  }
  // 符号链接、socket、fifo…… 一概不碰(statSync 跟随链接,所以这里判的是"链接指向的不是
  // 普通文件也不是目录";指向普通文件的链接会被当普通文件搬,那是想要的行为)。
  if (!srcIsDir && !srcIsFile) {
    report.skipped++
    return
  }
  const dstExists = existsSync(dst)

  // ① 快路:目标侧没有这个名字 ⇒ 整棵子树一次 rename。
  if (!dstExists) {
    const acc = { files: 0, bytes: 0 }
    if (srcIsDir) countTree(src, 0, acc)
    else {
      acc.files = 1
      try {
        acc.bytes = statSync(src).size
      } catch {
        /* 大小读不到不影响搬 */
      }
    }
    try {
      renameSync(src, dst)
      report.moved += acc.files
      report.fast += acc.files
      report.bytes += acc.bytes
      return
    } catch {
      // 跨设备(EXDEV)/权限:退回逐个搬。**不能**在这儿就记 failed —— 慢路多半能成
      // (`~/.claude` 和 userData 通常同卷,但打包版被装到别的卷、或 userData 被指到外置盘
      // 时就是 EXDEV,那时静默失败等于"点了没反应")。
    }
  }

  // ③ 形状冲突:一边是文件、另一边是目录 —— 没有一种合并语义是显然对的,不猜。
  if (dstExists) {
    let dstIsDir = false
    try {
      dstIsDir = statSync(dst).isDirectory()
    } catch {
      /* 读不到就按"不是目录"处理,下面那条判断会把它算进 kept/skipped */
    }
    if (srcIsDir !== dstIsDir) {
      report.skipped++
      return
    }
    // 目标已有同名**文件** ⇒ 不覆盖。
    if (srcIsFile) {
      report.kept++
      return
    }
  }

  // ② 慢路:两边都是目录,逐项递归;`mkdirSync` 兜住"目标不存在但上面 rename 失败了"那一支。
  try {
    mkdirSync(dst, { recursive: true })
  } catch {
    report.failed++
    return
  }
  let entries: Dirent[]
  try {
    entries = readdirSync(src, { withFileTypes: true })
  } catch {
    report.failed++
    return
  }
  for (const e of entries) {
    const s = join(src, e.name)
    const d = join(dst, e.name)
    if (e.isDirectory()) {
      moveInto(s, d, depth + 1, report)
      continue
    }
    if (!e.isFile()) {
      report.skipped++
      continue
    }
    if (existsSync(d)) {
      report.kept++
      continue
    }
    let size = 0
    try {
      size = statSync(s).size
    } catch {
      /* 同上 */
    }
    if (!moveFile(s, d, report)) continue
    report.moved++
    report.bytes += size
  }
  // 搬空了就把空壳收掉 —— 留一堆空目录在 `~/.claude/projects/` 下面,下次看那棵树的人会
  // 以为那些项目还有历史。非空(有 kept 的文件)时 rmdir 会失败,正好也就不该删。
  try {
    rmdirSync(src)
  } catch {
    /* 还有东西 / 删不掉:不是错误 */
  }
}

/**
 * 搬一个文件。rename 优先;EXDEV / 权限时退回**原子写**复制 + 删源。
 *
 * 复制必须走 `writeFileAtomic`(tmp→rename):裸 `writeFileSync` 先截断再写,进程中途死掉就
 * 在新位置留下半截的会话记录 —— 而源那份此刻可能已经被删了,那是真丢数据。
 * 复制成功但删不掉源时**算搬到了**:数据在新位置是完整的,源那份是垃圾,报 failed 只会让人
 * 以为丢了东西。(整段判据同 `transcript-migrate.ts:walk`。)
 */
function moveFile(src: string, dst: string, report: ClaudeHomeMigrationReport): boolean {
  try {
    renameSync(src, dst)
    return true
  } catch {
    /* 落到下面的复制 */
  }
  let copied: boolean
  try {
    copied = writeFileAtomic(dst, readFileSync(src))
  } catch {
    copied = false // 源读不出来(权限/坏块)
  }
  if (!copied) {
    report.failed++
    return false
  }
  try {
    unlinkSync(src)
  } catch {
    /* 源删不掉:数据已在新位置,不算失败 */
  }
  return true
}
