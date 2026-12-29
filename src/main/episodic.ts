// ─────────────────────────────────────────────────────────────────────────────
// 历史对话索引(episodic memory)—— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 把 ~/.claude/projects/**/<sessionId>.jsonl(Claude Code CLI 自己写的对话日志)建成 FTS 索引,
// 让她能回答"这事我以前是怎么处理的"。取数复用 transcript.ts 现成的两个函数;这里只管索引与查询。
//
// **为什么用 `node:sqlite`**:Electron 39.8.10 自带的 Node 22.22 里就有它(`DatabaseSync`)——
// 不需要新的原生依赖。这一点很关键:本仓打包用 `asar:false` + `npmRebuild`,每加一个主进程
// require 的原生模块都是一串坑(设计文档 记着)。代价是这个 API 还是 experimental(会打一条
// ExperimentalWarning),所以:
//   * 全部 sqlite 调用收在**这一个文件**里,换实现只动这里;
//   * 取不到 / 打不开 → `indexState()` 报 unavailable,查询**如实说用不了**,绝不回空数组 ——
//     "查不到"和"你没说过这事"在界面上长得一模一样,这个坑本仓踩过两次(消息扫描的
//     lark-error、日程同步的 hasPayload)。
//
// **为什么不用 FTS5**:实测同一台机器上 Electron 39 的 SQLite 编译了它、系统 Node v23 的没有
// (`no such module: fts5`)。赌一个编译开关不值得;而且我们本来就得自己分词(FTS5 的分词器
// 对不了中文,见 episodic-index.ts),它剩下能提供的只有倒排索引本身 —— 那就是一张
// `tokens(token, doc_id)` 表 + 一个索引。顺带的好处是这段逻辑在测试环境里跑得起来。
//
// 分词在 episodic-index.ts(纯层,可单测)。改那边的规则要提 SEGMENT_VERSION,这里据此逐段重建索引
// (按会话灰度,不清库 —— 见 sessions.segv)。

import { join } from 'path'
import { statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import { app } from 'electron'
import { indexTokens, snippetAround, queryTerms, prefixUpper, SEGMENT_VERSION } from './episodic-index'
import { recentSessionsEverywhere, transcriptAt } from './session-repo'
import type { TranscriptItem } from '../shared/agent'
import type { EpisodicRetention, EpisodicState } from '../shared/api/memory'

// 形状住在 shared(渲染层也要):这里只 re-export,免得两边各写一份然后悄悄长歪。
export type { EpisodicRetention, EpisodicState }

/** 一条检索结果。 */
export interface EpisodicHit {
  sessionId: string
  /** ISO —— 这条消息所属会话的最后活动时刻(JSONL 没有稳定的逐条时间戳)。 */
  when: string
  /** 'user' | 'assistant' | 'tool' */
  role: string
  snippet: string
}

/** 单条入库文本的上限(工具输出可能几十 KB;索引要的是能认出这件事,不是全文留档)。 */
const MAX_DOC_LEN = 2000
/** 一次增量索引最多处理几个会话。 */
const MAX_SESSIONS_PER_RUN = 60

/**
 * 一次索引最多占用多少墙钟时间。
 *
 * ⚠️ **这个预算是 e2e 逼出来的,不是拍的**:第一版没有它,`indexNow()` 在开发机上跑了 **53 秒**
 * (600+ 个真实 JSONL,单个约 0.9s)。而这条路是**同步**的(DatabaseSync + 同步 fs)——
 * 意味着主进程被独占 53 秒:窗口不刷新、IPC 不响应、看着就是应用卡死。
 *
 * ⚠️⚠️ **但它拦不住单个会话**:预算只在每个会话**开头**判一次,进了循环就管不着了。
 * 2026-10-13 实测到的 2675ms 主进程冻结就是这么漏过来的 —— 一个会话内部跑了 2.6 秒,
 * 预算一次都没机会复查。真正把「最长不可中断块」摁住的是 {@link BREATH_MS},
 * 这个预算只负责「这一跳总共趟多少个会话」。
 */
const RUN_BUDGET_MS = 4_000
/**
 * 每个会话最多入库几条 —— 留的是**最近**的那些。
 *
 * ⚠️ 2026-10-13 之前留的是**最早**的 400 条,那是个实打实的 bug:一个长会话越聊越久,
 * 能被 `search_history` 查到的永远停在最开头那段,后面所有内容**永久查不到**,而界面上
 * 看不出任何异常(索引状态还显示它入库了 400 条)。
 *
 * 换成留尾之后,长会话每追加一条、入库窗口就滑一格 —— 这会让 {@link planSig} 那道整段
 * 指纹从此不再命中(留头时它恒命中,那正是省掉白工的来源)。所以留尾必须和**逐条比对**
 * 一起上:见 indexRecent 里的 `reusable`,滑一格就只插一条、删一条。
 */
const MAX_DOCS_PER_SESSION = 400

/**
 * 「入库窗口怎么选」的版本号。改了它,所有会话会被重新规划一遍(一次一跳 60 个,摊开走)。
 *
 * 为什么不直接清库重建(`SEGMENT_VERSION` 在 2026-12-04 之前就是这么干的,现在也改成了灰度):清掉 `docs`/`sessions` 的那一瞬间到重建完
 * 之间,`search_history` 对**所有**历史都回「没找到」—— 本文件反复强调的最坏情况。这里改的
 * 只是"同一段会话留哪 400 条",旧行仍然是能用的答案,所以走**灰度**:在 sessions 上记一列
 * `planv`,对不上的当成候选重新规划,逐条比对之后只补差额。迁移期间搜索一秒都不会变瞎。
 */
const PLAN_VERSION = 2

/**
 * 两次让出事件循环之间,最多连续干多久(毫秒)。
 *
 * ⚠️ **按时间配速,不能按行数。** 第一版是按行数的(2000 行一喘,标定自真库热态的 ~12µs/行),
 * 在真库上一量就露馅:**冷页缓存下一行要 ~2ms,差了 160 倍**,结果最长的那一块 **4035ms** ——
 * 比没改之前还长。行数和耗时之间根本没有稳定换算:同样一行,页在内存里是 12µs,要从盘上换
 * 进来就是毫秒级,还随机器当时被谁抢着用而变。
 *
 * 时间配速对这些全都免疫:它直接量我们真正在乎的那个量(主进程被连续占住多久)。
 * 20ms 是一帧的量级,偶尔超一点也察觉不到。
 */
const BREATH_MS = 20

/**
 * 清理策略的默认值。
 *
 * **90 天**和 {@link indexRecent} 的扫描窗口对齐 —— 超过 90 天没动过的会话本来就不会再被
 * 刷新,留着只是一份冻住的旧快照。2026-10-13 在真库上体检:8570 段会话**全部**在 90 天
 * 以内,所以这条默认值今天回收 0 字节;它买的是「从此不再涨」(照当时速度约 8.8MB/天,
 * 不封顶一年 3.2GB)。
 *
 * **1024MB** 是兜底闸:时间口径猜不准使用强度会怎么变,体积口径直接对着痛点。
 */
export const DEFAULT_RETENTION: EpisodicRetention = { retainDays: 90, maxMb: 1024 }

/** 一次清理最多占用多少墙钟时间。比 {@link RUN_BUDGET_MS} 小 —— 清理永远可以下一跳再接着做。 */
const PRUNE_BUDGET_MS = 2_000
/** 一次清理最多删几个会话。和预算两道一起拦,防止「第一次开启策略」那一跳想删几千个。 */
const MAX_PRUNE_SESSIONS_PER_RUN = 40

// `node:sqlite` 的最小结构性接口 —— 只声明我们用到的那几个方法,避免把 experimental 的完整
// 类型钉进代码里(它变了我们也只在这一处修)。
interface Stmt {
  run: (...params: unknown[]) => unknown
  all: (...params: unknown[]) => unknown[]
  get: (...params: unknown[]) => unknown
}
interface Db {
  exec: (sql: string) => void
  prepare: (sql: string) => Stmt
  close: () => void
}

let db: Db | null = null
let openFailed = ''
/**
 * 此刻有没有一跳 `indexRecent` 在跑。
 *
 * 整跳共用**一个**事务,而中途要多次让出事件循环 —— 定时任务(每 30 分钟)和设置页的
 * 「立即重建」撞上的话,两个循环会交叉写同一个事务:先跑完的那个 COMMIT 会把另一个只做了
 * 一半的会话一起提交进去,另一个随后的 COMMIT 又会因为「没有活动事务」而炸。
 */
let running = false

function dbPath(): string {
  return join(app.getPath('userData'), 'episodic.db')
}

/** 给已存在的表补一列(sqlite 没有 `ADD COLUMN IF NOT EXISTS`,只能先问 `PRAGMA table_info`)。 */
function addColumn(conn: Db, table: string, col: string, type: string): void {
  const cols = conn.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>
  if (!cols.some((c) => c.name === col)) conn.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`)
}

/**
 * 打开(并按需建表)索引库。失败只记原因,**绝不抛** —— 检索用不了不该让秘书会话崩。
 *
 * 分词版本按**会话**记在 `sessions.segv` 上,对不上的会话由 {@link indexRecent} 当候选逐段重做
 * (和 `planv` 同一套灰度)。`meta.segv` 只是"这个库最后被哪一版打开过"的记录,不再触发清库。
 */
function open(): Db | null {
  if (db) return db
  if (openFailed) return null
  try {
    // 动态 require:`node:sqlite` 在别的 Node 版本里可能压根不存在,顶层 import 会让整个
    // 主进程起不来。

    const sqlite = require('node:sqlite') as { DatabaseSync: new (path: string) => Db }
    const conn = new sqlite.DatabaseSync(dbPath())
    // 搜索在另一个线程里有自己的只读连接(readRows)。它查到一半时这边来提交,默认会当场报
    // 「database is locked」、整跳回滚;等它一下就好。
    conn.exec('PRAGMA busy_timeout = 5000')
    conn.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY, mtime_ms INTEGER, when_iso TEXT, sig TEXT, planv INTEGER
      );
      CREATE TABLE IF NOT EXISTS docs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT, role TEXT, raw TEXT, sig TEXT
      );
      CREATE INDEX IF NOT EXISTS docs_session ON docs(session_id);
      CREATE TABLE IF NOT EXISTS tokens (token TEXT, doc_id INTEGER);
      CREATE INDEX IF NOT EXISTS tokens_token ON tokens(token);
      CREATE INDEX IF NOT EXISTS tokens_doc ON tokens(doc_id);
    `)
    // 2026-10-13 加的三列。`CREATE TABLE IF NOT EXISTS` 不会给**已存在**的表补列,必须显式
    // ALTER。老行这几列都是 NULL,每一列的 NULL 都被下游当成"没有这个信息"、退回完整流程:
    //   · sessions.sig   → P0 的整段指纹对不上,照旧走一次重建,之后就有了
    //   · sessions.planv → 和 PLAN_VERSION 对不上 ⇒ 当候选重新规划(留头换留尾的灰度入口)
    //   · docs.sig       → 逐条比对认不出哪条能留,这一段退回"全删全插"一次
    addColumn(conn, 'sessions', 'sig', 'TEXT')
    addColumn(conn, 'sessions', 'planv', 'INTEGER')
    addColumn(conn, 'docs', 'sig', 'TEXT')
    // 2026-12-04 加的:这段会话是按哪一版分词入的库。老行是 NULL ⇒ 对不上 ⇒ 当候选重做。
    //
    // ⚠️ 换分词版本**不清库**(之前是 `DELETE FROM tokens/docs/sessions` 整个清空):8570 段会话
    // 按一跳 60 段、半小时一跳,要补三天,这三天里 search_history 对绝大多数历史回「没找到」——
    // 本文件反复强调的最坏情况。灰度的前提是查询侧对新旧两版入库格式都成立(见
    // episodic-index.ts 的 queryTerms),没轮到的旧行照旧能查,只是查不出新规则才认得的那部分。
    // 哪天真改出一版和旧格式不兼容的分词,要在这里加回清库,别指望灰度。
    addColumn(conn, 'sessions', 'segv', 'INTEGER')
    conn.prepare("INSERT INTO meta(k, v) VALUES('segv', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(String(SEGMENT_VERSION))
    db = conn
    return db
  } catch (e) {
    openFailed = e instanceof Error ? e.message : String(e)
    console.log('[episodic] cannot open index:', openFailed)
    return null
  }
}

// ── 给「压实」(episodic-compact.ts)开的那道窄缝 ───────────────────────────────────
// 压实要做三件这个文件之外做不了的事:知道库在哪、让主进程松开句柄、换完再接回来。
// 开成四个小函数而不是把整段逻辑搬进来 —— sqlite 调用仍然全在这一个文件里(压实那边
// 真正执行 VACUUM 的是**子进程**,父进程只管 spawn 和改文件名)。

/** 索引库的绝对路径。 */
export function indexDbPath(): string {
  return dbPath()
}

/**
 * 占住「现在有人在写索引」这把锁。拿不到就回 false —— 压实期间绝不能让索引跳插进来,
 * 它会往一个即将被替换掉的文件里写,那些写入在换名的瞬间悄无声息地蒸发。
 *
 * 和 `indexRecent`/`pruneIndex` 共用同一个标志位,就是为了三者互斥。
 */
export function acquireIndexLock(): boolean {
  if (running) return false
  running = true
  return true
}

export function releaseIndexLock(): void {
  running = false
}

/** 松开主进程这边的句柄(换文件之前必须做)。之后任何一次 {@link open} 会自动接回来。 */
export function closeIndex(): void {
  if (db) {
    try {
      db.close()
    } catch {
      /* 已经没了也无所谓,目标只是不再持有它 */
    }
  }
  db = null
  // 上一次的失败原因要一起清掉:不清的话 `open()` 会凭一条陈年旧账直接回 null,
  // 表现是压实"成功"了、索引却从此永远打不开。
  openFailed = ''
}

/** 读一个 `meta` 里的整数设置。缺、坏、负数一律退回默认值 —— 这里的坏值会变成「删多了」。 */
function metaInt(conn: Db, key: string, fallback: number): number {
  const row = conn.prepare('SELECT v FROM meta WHERE k = ?').get(key) as { v?: string } | undefined
  if (row?.v == null) return fallback
  const n = Number(row.v)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}

function setMetaInt(conn: Db, key: string, value: number): void {
  conn.prepare('INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(key, String(value))
}

/** 当前生效的清理策略。库打不开就回默认值 —— 设置页至少得能显示点什么。 */
export function retention(): EpisodicRetention {
  const conn = open()
  if (!conn) return { ...DEFAULT_RETENTION }
  try {
    return {
      retainDays: metaInt(conn, 'retainDays', DEFAULT_RETENTION.retainDays),
      maxMb: metaInt(conn, 'maxMb', DEFAULT_RETENTION.maxMb)
    }
  } catch {
    return { ...DEFAULT_RETENTION }
  }
}

/**
 * 改清理策略。**只落盘,不在这里删任何东西** —— 真正的删在下一跳 {@link pruneIndex} 里,
 * 那条路有墙钟预算、会让出事件循环。在一条 IPC 里顺手删几万行 token,就是把我们刚修掉的
 * 那种主进程冻结原样请回来。
 */
export function setRetention(input: unknown): EpisodicRetention {
  const raw = (input ?? {}) as { retainDays?: unknown; maxMb?: unknown }
  const clamp = (v: unknown, dflt: number): number => {
    const n = Number(v)
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : dflt
  }
  const next: EpisodicRetention = {
    retainDays: clamp(raw.retainDays, DEFAULT_RETENTION.retainDays),
    maxMb: clamp(raw.maxMb, DEFAULT_RETENTION.maxMb)
  }
  const conn = open()
  if (!conn) return next
  try {
    setMetaInt(conn, 'retainDays', next.retainDays)
    setMetaInt(conn, 'maxMb', next.maxMb)
    // 水位清零:它是「这些会话是被体积挤掉的,别再索引回来」的记号,而体积口径刚刚被改了。
    // 放宽了的话,被挤掉的历史会在接下来几跳里慢慢长回来;还是太紧的话,下一跳自己重新记。
    setMetaInt(conn, 'prunedBefore', 0)
  } catch (e) {
    console.log('[episodic] 清理策略没存上:', e instanceof Error ? e.message : e)
  }
  return next
}

/**
 * 索引**真正用掉**多少字节 —— `(page_count - freelist_count) × page_size`。
 *
 * ⚠️ 体积上限必须判这个数,**不能判文件大小**:删完行之后 SQLite 只是把页挂进 freelist,
 * 文件一个字节都不缩。拿文件大小当判据的话,第一轮删完发现"还是超",于是接着删,
 * 一路把整个索引删光 —— 而且每一步看起来都很合理。
 */
function liveBytesOf(conn: Db): number {
  const one = (sql: string): number => {
    const row = conn.prepare(sql).get() as Record<string, unknown> | undefined
    const v = row ? Object.values(row)[0] : 0
    return typeof v === 'number' ? v : Number(v) || 0
  }
  const pageSize = one('PRAGMA page_size')
  return Math.max(0, (one('PRAGMA page_count') - one('PRAGMA freelist_count')) * pageSize)
}

/** 索引文件在磁盘上占多少。取不到(还没建过)就是 0。 */
function diskBytes(): number {
  try {
    return statSync(dbPath()).size
  } catch {
    return 0
  }
}

const cannotOpen = (): EpisodicState => ({
  available: false,
  sessions: 0,
  messages: 0,
  detail: `这台机器上的历史索引用不了(${openFailed || '未知原因'})—— 不是"没有历史",只是查不了。`
})

/** 索引现状要问的那三句,结果按顺序交给 {@link stateFrom}。 */
const STATE_QUERIES: readonly ReadQuery[] = [
  { sql: 'SELECT count(*) AS n FROM sessions' },
  { sql: 'SELECT count(*) AS n FROM docs' },
  { sql: "SELECT v FROM meta WHERE k = 'indexedAt'" }
]

function stateFrom(conn: Db, rows: unknown[][]): EpisodicState {
  const n = (i: number): number => (rows[i]?.[0] as { n?: number } | undefined)?.n ?? 0
  const at = (rows[2]?.[0] as { v?: string } | undefined)?.v
  return {
    available: true,
    sessions: n(0),
    messages: n(1),
    ...(at ? { indexedAt: at } : {}),
    bytes: diskBytes(),
    liveBytes: liveBytesOf(conn),
    retention: retention()
  }
}

/**
 * 索引现状(工具/设置页用)。
 *
 * 数行数也不便宜:1.09GB 的真库冷态 `count(*)` 一次 210ms(2026-12-29),所以和搜索一样走 {@link readRows}。
 */
export async function indexState(): Promise<EpisodicState> {
  const conn = open()
  if (!conn) return cannotOpen()
  try {
    return stateFrom(conn, await readRows(conn, STATE_QUERIES))
  } catch (e) {
    return { available: false, sessions: 0, messages: 0, detail: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * 增量建索引:把自上次以来动过的会话重新入库(整会话删了重插 —— JSONL 是追加写的,增量到
 * 消息级别要另存偏移量,不值得)。
 *
 * `sinceMs` 缺省时看最近 90 天。永不抛;返回**这一趟**处理了多少(受 {@link RUN_BUDGET_MS} 限,
 * 没做完的下一跳继续)。`skipped` 是「是候选、但内容和上次入库的完全一样,一行都没动」的个数。
 *
 * ── 2026-10-13:为什么这里有指纹和让步(别把它们当装饰拆掉)──────────────────────────
 *
 * 症状是用户看见转圈,卡顿监测录到主进程被堵 2675ms。在真库(786MB / 1209 万行 tokens)上
 * 把一个大会话的重建拆开量,钱花在这些地方:
 *
 *   | `DELETE FROM tokens WHERE doc_id IN (SELECT …)` | **2938ms 冷 / 840ms 热**,**一条原子 SQL** |
 *   | 重插 400 条 docs                                 | 5ms                                       |
 *   | 逐条重插 55281 个 token                           | 624ms                                      |
 *
 * 两个反直觉的点,都是量出来的、不是推出来的:
 *  ① **大头是那条 DELETE,不是插入循环**。它是单次 `.run()`,任何粒度的 `setImmediate` 都
 *     插不进去 —— 所以"把插入循环切细"这条路是无效的,必须先把删法换成逐 doc(`doc_id = ?`,
 *     400 次小调用,实测热态 760ms,比子查询版还快一点)才切得动。
 *  ② 查询计划本来就是对的(`SEARCH tokens USING COVERING INDEX tokens_doc`),慢是真慢:
 *     786MB 的库上删 5.5 万行要动 `tokens_token` 和 `tokens_doc` 两棵大 B 树 + 冷缓存随机 I/O。
 *
 * 于是三道:
 *  **P0 整段指纹** —— 真正的病根是这 3.5 秒**绝大多数是白做的**:候选判据只看 mtime,JSONL
 *    被 append 一行就触发,删掉 5.5 万行再插回几乎一样的 5.5 万行,每 30 分钟一次,每天 48 次。
 *    现在先把"打算写什么"物化出来算指纹,和上次一样就只推水位,一行不写(~25ms,只剩读
 *    JSONL + 分词)。短会话走的多半是这一条。
 *  **逐条比对** —— 整段指纹对不上时的第二道。长会话留的是**最近** 400 条
 *    (见 {@link MAX_DOCS_PER_SESSION}),每追加一条窗口就滑一格,整段指纹必然不命中,
 *    但 400 条里有 399 条没变。按每条自己的 `sig` 认人,认出来的连 token 行都不碰 ——
 *    一次追加的代价是「几条」,不是「400 条 + 5 万行」。
 *  **P1 切片** —— 两道都没挡住、真要大改时,把最长不可中断块压到 {@link BREATH_MS} 那一档。
 *
 * 改完在同一个真库上复测(克隆一份、逐块记时长),剩下两笔**切不动**的,都已经量清楚了:
 *   · 热态:循环里最长的块 24~28ms(就是 BREATH_MS 那一档),`COMMIT` 277ms。
 *   · 冷态:循环里会固定冒出**一块 400~600ms**,三轮都落在同一个位置(第 6 条 doc 的某一次
 *     `INSERT`)。那是 SQLite 把写满的页缓存**溢写**到回滚日志 —— 单次 `.run()` 内部的事,
 *     JS 这边插不进去。调 `cache_size` 没用,只是把溢写挪个地方(16MB 反而更糟,819ms);
 *     换 WAL 能消掉它,但 `COMMIT` 从 ~730ms 涨到 ~1140ms,总账只省 15%,不值得换日志模式。
 *   · `COMMIT` 本身冷态 ~700ms,同样是一条原子调用。
 * 也就是说真要把这最后 0.5~1 秒也拿掉,只剩「搬出主线程」(utilityProcess)那条路。
 * 但有 P0 挡着,这条路一天里几乎跑不到几次 —— 先不值得。
 *
 * 顺序是**先插新行、再按 id 删旧行**,不能反。这条路上的让步点让 `searchHistory` 能在中途
 * 读到未提交的中间态(同一个连接),先删的话中间态是「查不到」—— 本文件反复强调的最坏情况,
 * 静默且看不出来;先插的话中间态是「同一段命中两次」,看得见、也无害。
 */
export async function indexRecent(sinceMs?: number): Promise<{ sessions: number; docs: number; skipped: number }> {
  const conn = open()
  if (!conn) return { sessions: 0, docs: 0, skipped: 0 }
  if (running) {
    console.log('[episodic] 上一跳还在跑,这一跳跳过')
    return { sessions: 0, docs: 0, skipped: 0 }
  }
  running = true
  const deadline = Date.now() + RUN_BUDGET_MS
  // 扫描窗口要和清理策略对齐,取三者里**最晚**的那个起点:
  //  · 默认 90 天;
  //  · 留存天数(比 90 天还短时,再往前的会话读进来也是下一跳就删,白读一遍 JSONL);
  //  · `prunedBefore` 水位 —— 被体积上限删掉的那批**不是**因为老才删的,不挡住的话
  //    这一跳刚删完、下一跳又原样索引回来,两边来回拉锯,而且外面只看得见"索引一直在动"。
  const since = typeof sinceMs === 'number' ? sinceMs : defaultSince(conn)
  let sessions = 0
  let docs = 0
  let skipped = 0
  try {
    const known = new Map<string, { mtimeMs: number; sig: string; planv: number; segv: number }>()
    for (const r of conn.prepare('SELECT session_id, mtime_ms, sig, planv, segv FROM sessions').all() as Array<{
      session_id: string
      mtime_ms: number
      sig: string | null
      planv: number | null
      segv: number | null
    }>) {
      known.set(r.session_id, { mtimeMs: r.mtime_ms, sig: r.sig ?? '', planv: r.planv ?? 0, segv: r.segv ?? 0 })
    }
    // ⚠️ 走 `session-repo` 而不是 `transcript.ts`:远程项目的 jsonl 在**那台机器**上,本机扫
    //    `~/.claude/projects/` 一条都看不见 —— 表现是那些会话永远进不了索引,`search_history`
    //    对它们恒回"没找到"。读不到的引擎这里如实记一句日志(不推进任何水位,下一轮自然重试)。
    // ⚠️ `ifLive`:这是**后台**索引跳,没有人在等它。一台睡着的引擎不该被索引器叫起来 ——
    //    那趟 ssh + pollHealth 要 ~12 秒,而这条路是同步独占主进程的(见上面 RUN_BUDGET_MS
    //    那段:超预算就收手)。够不着的引擎照旧进 `unreachable` 记一句日志,水位不推进,
    //    下一轮(等你真的连上那台引擎时)自然把它补进来。
    const sweep = await recentSessionsEverywhere(since, { ifLive: true })
    for (const why of sweep.unreachable) console.log(`[episodic] 这一轮少扫了一台节点:${why}`)
    // 候选 = 动过的 + 规划口径变了的 + 分词版本变了的。后两者是灰度:那些会话 mtime 可能一辈子
    // 不再变(已经聊完了),不当候选就永远停在旧口径上。
    // sweep.items 是按 mtime 新→旧排的,所以灰度也是**最近的会话先换**。
    const pending = sweep.items.filter((t) => {
      const k = known.get(t.sessionId)
      return !k || k.mtimeMs < t.mtimeMs || k.planv !== PLAN_VERSION || k.segv !== SEGMENT_VERSION
    })
    const candidates = pending.slice(0, MAX_SESSIONS_PER_RUN)
    backlog = pending.length
    if (candidates.length === 0) return { sessions: 0, docs: 0, skipped: 0 }

    // 旧行按 **doc id** 删,不按 session_id —— 先插后删的那一瞬间,新旧两批行的 session_id
    // 是一样的,按 session_id 删会把刚写进去的也一起带走。
    const oldDocs = conn.prepare('SELECT id, sig FROM docs WHERE session_id = ? ORDER BY id')
    // ⚠️ token 行必须**先**删(它按 doc_id 关联,docs 行一删就再也找不到该删哪些了 —— 漏删的
    // 结果是查到已经不存在的内容,而且看不出来)。
    const delTokensOf = conn.prepare('DELETE FROM tokens WHERE doc_id = ?')
    const delDocOf = conn.prepare('DELETE FROM docs WHERE id = ?')
    const insDoc = conn.prepare('INSERT INTO docs(session_id, role, raw, sig) VALUES(?, ?, ?, ?)')
    const insToken = conn.prepare('INSERT INTO tokens(token, doc_id) VALUES(?, ?)')
    const lastId = conn.prepare('SELECT last_insert_rowid() AS id')
    const upSession = conn.prepare(
      'INSERT INTO sessions(session_id, mtime_ms, when_iso, sig, planv, segv) VALUES(?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT(session_id) DO UPDATE SET mtime_ms = excluded.mtime_ms, when_iso = excluded.when_iso, ' +
        'sig = excluded.sig, planv = excluded.planv, segv = excluded.segv'
    )

    // ⚠️ 全部写操作包进一个事务:改之前每条 INSERT/DELETE 各自 autocommit —— 一个大会话分词出
    // 几万个 token 就是几万次独立 fsync,实测 25~30 秒的卡顿里 99.8% 的主进程时间就砸在这上面
    // (cpuprofile 可见,分词本身是 O(n) 的正则扫描,CPU 成本可忽略)。批成一次提交后磁盘往返从
    // 几万次降到 1 次。出错必须显式 ROLLBACK——不然这个事务会一直悬着,下一跳的 BEGIN 直接炸,
    // 表现是索引从此彻底停摆。
    conn.exec('BEGIN')
    try {
      let seen = 0
      // 连续干满 BREATH_MS 就让出一次事件循环。`due()` 是同步判断、每行都调得起
      // (Date.now() 几十纳秒,相对一行写入的 µs~ms 可以忽略);真要喘的时候才进 await,
      // 否则 5 万多次无谓的微任务本身就是一笔开销。
      let lastBreath = Date.now()
      const due = (): boolean => Date.now() - lastBreath >= BREATH_MS
      const breathe = async (): Promise<void> => {
        await new Promise((r) => setImmediate(r))
        lastBreath = Date.now()
      }
      for (const t of candidates) {
        if (Date.now() > deadline) {
          // 如实记一笔:静默截断会让"索引好像不动了"变成没法排查的怪事。
          console.log(`[episodic] budget reached; ${candidates.length - seen} session(s) left for the next run`)
          break
        }
        seen += 1
        backlog = pending.length - seen
        // 让出事件循环 —— 同步索引独占主进程就是界面卡死(见 RUN_BUDGET_MS 的注释)。事务开着
        // 跨这一下 await 没问题:同一个连接、同一个线程,这期间不会有别的写入插进来
        // (别的 `indexRecent` 进不来,`running` 挡着)。
        await breathe()
        let items: TranscriptItem[]
        try {
          items = (await transcriptAt(t.cwd, t.sessionId)) ?? []
        } catch (e) {
          // 那台引擎在这一秒读不到了(枚举时还通着)。**跳过它、不动水位** —— 下一轮它还是候选。
          console.log(`[episodic] 读不到 ${t.sessionId} 的正文,跳过:${e instanceof Error ? e.message : e}`)
          continue
        }
        if (items.length === 0) continue
        const plan = planDocs(items)
        const sig = planSig(plan)
        const when = new Date(t.mtimeMs).toISOString()
        if (known.get(t.sessionId)?.sig === sig) {
          // P0:这一段要写的东西和上次一模一样,一行都不动,只推水位
          // (短会话最常走这里:还没到 MAX_DOCS_PER_SESSION,追加之前的内容一字没变)。
          upSession.run(t.sessionId, t.mtimeMs, when, sig, PLAN_VERSION, SEGMENT_VERSION)
          skipped += 1
          continue
        }
        // P0 不命中 ⇒ **逐条**比对,只补差额。
        //
        // 留尾之后长会话每追加一条,入库窗口就滑一格:400 条里有 399 条和上次一模一样。
        // 整段指纹看不出这件事(它只会说"变了"),所以这里按每条 doc 自己的 sig 认人 ——
        // 认出来的原地留着**连 token 行都不碰**,只插真正的新条、删真正掉出窗口的条。
        // 一次追加的代价因此是「几条」而不是「400 条 + 5 万行 token」。
        //
        // 老行的 docs.sig 是 NULL(2026-10-13 之前入的库):认不出人,`reuse()` 恒回 null,
        // 整段自然退回全删全插,跑一次之后就都有 sig 了。
        const reusable = new Map<string, number[]>()
        for (const r of oldDocs.all(t.sessionId) as Array<{ id: number; sig: string | null }>) {
          if (!r.sig) continue
          const bucket = reusable.get(r.sig)
          if (bucket) bucket.push(r.id)
          else reusable.set(r.sig, [r.id])
        }
        const kept = new Set<number>()
        const fresh: PlannedDoc[] = []
        for (const d of plan) {
          // 同一条内容在一个会话里出现多次是常事(重复的工具往返),所以一个 sig 配一串 id,
          // 按 id 升序逐个认领 —— 这样留下来的 id 顺序仍然和 plan 的顺序一致,
          // `searchHistory` 的 `ORDER BY d.id ASC` 不会把会话内的次序打乱。
          const id = reusable.get(d.sig)?.shift()
          if (typeof id === 'number') kept.add(id)
          else fresh.push(d)
        }
        // ① 先写新行(拿到的是全新的 doc id),② 再按 id 删旧行。顺序见函数头注释。
        const stale: number[] = []
        for (const r of oldDocs.all(t.sessionId) as Array<{ id: number }>) {
          if (!kept.has(r.id)) stale.push(r.id)
        }
        for (const d of fresh) {
          insDoc.run(t.sessionId, d.role, d.raw, d.sig)
          const id = (lastId.get() as { id?: number })?.id
          if (typeof id !== 'number') continue
          // ⚠️ 要判到 token 这一层,只在 doc 之间判不够:一条 doc 能分出近 2000 个 token,
          // 冷缓存下就是好几秒一整块 —— 按行数配速那一版正是栽在这儿。
          for (const tok of d.toks) {
            insToken.run(tok, id)
            if (due()) await breathe()
          }
          docs += 1
          if (due()) await breathe()
        }
        for (const id of stale) {
          // 删这边切不了更细:一条 doc 的 token 行是一条 DELETE 删掉的(按 doc_id 走
          // tokens_doc 索引)。好在实测它很规矩 —— 真库冷态单条最多 43ms,受 MAX_DOC_LEN 封顶。
          delTokensOf.run(id)
          delDocOf.run(id)
          if (due()) await breathe()
        }
        upSession.run(t.sessionId, t.mtimeMs, when, sig, PLAN_VERSION, SEGMENT_VERSION)
        sessions += 1
      }
      conn.prepare("INSERT INTO meta(k, v) VALUES('indexedAt', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(new Date().toISOString())
      conn.exec('COMMIT')
    } catch (e) {
      conn.exec('ROLLBACK')
      throw e
    }
  } catch (e) {
    backlog = 0 // 失败了就退回半小时一跳,别每分钟撞同一堵墙
    console.log('[episodic] index run failed:', e instanceof Error ? e.message : e)
  } finally {
    running = false
  }
  if (sessions > 0 || skipped > 0) {
    console.log(`[episodic] indexed ${sessions} session(s), ${docs} message(s); ${skipped} unchanged`)
  }
  return { sessions, docs, skipped }
}

/**
 * 上一跳**连看都没轮到**的候选会话数(受 MAX_SESSIONS_PER_RUN / RUN_BUDGET_MS 截断的那部分)。
 *
 * 调度器据此决定要不要一分钟后接着跑(见 butler-jobs.ts 的 memoryIndex):平时一跳就清空,
 * 半小时一跳足够;刚装好、或者分词 / 规划口径升级(灰度要把每段会话整段重写)时积压成千上万段,
 * 每跳只啃得动几十段,半小时一跳要补好几天。
 *
 * 只在内存里:重启后是 0,等下一个 30 分钟槽位跑完一跳再知道。读不到正文而跳过的会话算"看过了"
 * (下一轮照旧是候选,但不该让它把节拍拖成每分钟一次);一跳整个失败也归零,同理。
 */
let backlog = 0
export function indexBacklog(): number {
  return backlog
}

/** 默认扫描起点 —— 见 {@link indexRecent} 里 `since` 那段注释。 */
function defaultSince(conn: Db): number {
  const now = Date.now()
  const r = retention()
  const floors = [now - 90 * 24 * 3600_000, metaInt(conn, 'prunedBefore', 0)]
  if (r.retainDays > 0) floors.push(now - r.retainDays * 24 * 3600_000)
  return Math.max(...floors)
}

/** 一次清理的账。`byAge`/`bySize` 分开记 —— 日志里要看得出是哪条口径在动手。 */
export interface PruneResult {
  byAge: number
  bySize: number
  docs: number
}

/**
 * 按清理策略删掉过期/超量的会话。{@link indexRecent} 之后紧跟着跑。
 *
 * ── 三件和直觉不一样、但都是量出来的事 ────────────────────────────────────────────
 *
 * **① 体积判的是 {@link liveBytesOf},不是文件大小。** 删完行 SQLite 只把页挂进 freelist,
 *    文件一个字节都不缩。拿文件大小当判据会在第一轮删完之后发现"还是超",于是接着删,
 *    一路把索引删光 —— 每一步看起来都很合理。
 *
 * **② 体积这条要记 `prunedBefore` 水位。** 被体积删掉的会话可能只有几天大,还在
 *    {@link indexRecent} 的扫描窗口里 —— 不挡住的话这一跳删、下一跳索引回来,无限拉锯。
 *    用户改策略时这个水位清零(见 {@link setRetention}),被删过的历史于是能慢慢长回来。
 *
 * **③ 删法和 indexRecent 同一套纪律**:逐 doc 一条 `DELETE … WHERE doc_id = ?`,
 *    **不能**写成 `WHERE doc_id IN (SELECT …)` —— 后者在真库上是一条 2938ms 的原子 SQL,
 *    JS 这边一点都插不进去(这正是 2026-10-13 那次 2675ms 冻结的大头)。
 *
 * 体积那条**不预估**该删几个:按最老排出候选,删一个量一次,回到线下就收手。写过一版
 * 按「每条 doc 平均占多少字节」折算的,它在偏态分布上会错得很离谱 —— 一段特别大的会话
 * 自己就能把均值抬到跟它一样高,于是估出"还得再删一段",把本来留得住的一起带走。
 * 量一遍只要三条 PRAGMA(都是读页头的 O(1)),没有理由去估。
 */
export async function pruneIndex(): Promise<PruneResult> {
  const empty: PruneResult = { byAge: 0, bySize: 0, docs: 0 }
  const conn = open()
  if (!conn) return empty
  const policy = retention()
  if (policy.retainDays === 0 && policy.maxMb === 0) return empty
  if (running) return empty
  running = true
  const deadline = Date.now() + PRUNE_BUDGET_MS
  const out: PruneResult = { byAge: 0, bySize: 0, docs: 0 }
  try {
    const now = Date.now()
    // 两份名单分开算,因为「为什么删」不一样:过期的是真过期了,超量的只是这一刻排在最老。
    const victims: Array<{ id: string; mtime: number; why: 'age' | 'size' }> = []
    const seen = new Set<string>()
    const take = (rows: unknown[], why: 'age' | 'size'): void => {
      for (const r of rows as Array<{ session_id: string; mtime_ms: number }>) {
        if (seen.has(r.session_id) || victims.length >= MAX_PRUNE_SESSIONS_PER_RUN) continue
        seen.add(r.session_id)
        victims.push({ id: r.session_id, mtime: r.mtime_ms, why })
      }
    }

    const cap = policy.maxMb > 0 ? policy.maxMb * 1024 * 1024 : 0

    if (policy.retainDays > 0) {
      const cutoff = now - policy.retainDays * 24 * 3600_000
      take(
        conn
          .prepare('SELECT session_id, mtime_ms FROM sessions WHERE mtime_ms < ? ORDER BY mtime_ms ASC LIMIT ?')
          .all(cutoff, MAX_PRUNE_SESSIONS_PER_RUN),
        'age'
      )
    }

    // 候选排到上限为止,真删几个由下面的循环边删边量决定(多排的那些一个都不会被碰)。
    if (cap > 0 && liveBytesOf(conn) > cap) {
      take(conn.prepare('SELECT session_id, mtime_ms FROM sessions ORDER BY mtime_ms ASC LIMIT ?').all(MAX_PRUNE_SESSIONS_PER_RUN), 'size')
    }

    if (victims.length === 0) return out

    const docIdsOf = conn.prepare('SELECT id FROM docs WHERE session_id = ?')
    const delTokensOf = conn.prepare('DELETE FROM tokens WHERE doc_id = ?')
    const delDocOf = conn.prepare('DELETE FROM docs WHERE id = ?')
    const delSession = conn.prepare('DELETE FROM sessions WHERE session_id = ?')

    conn.exec('BEGIN')
    try {
      let lastBreath = Date.now()
      const due = (): boolean => Date.now() - lastBreath >= BREATH_MS
      const breathe = async (): Promise<void> => {
        await new Promise((r) => setImmediate(r))
        lastBreath = Date.now()
      }
      /**
       * 被体积删掉的那批里**最新**的那个 —— 水位要抬到它之上,否则它下一跳就被索引回来。
       *
       * ⚠️ 存的是 `mtime + 1` 而不是 `mtime`:扫描那边的判据是 `mtimeMs >= since`(闭区间),
       * 存等于值的话刚删掉的那个会话正好卡在边界上、下一跳原样回来 —— 删和建无限对打,
       * 而外面只看得见"索引好像一直在忙"。
       */
      let sizeWatermark = metaInt(conn, 'prunedBefore', 0)
      for (const v of victims) {
        if (Date.now() > deadline) {
          console.log(`[episodic] 清理超预算,还剩 ${victims.length - out.byAge - out.bySize} 个会话留给下一跳`)
          break
        }
        // 体积这条每次动手前重新量:前面删掉的(连同过期那批)可能已经把用量压回线下了。
        // 候选是按最老排的,age 的全排在前面 —— 到这儿一停,后面的候选就都留住了。
        if (v.why === 'size' && liveBytesOf(conn) <= cap) break
        await breathe()
        for (const r of docIdsOf.all(v.id) as Array<{ id: number }>) {
          // token 必须**先**删:docs 行一没,就再也查不到该删哪些 token 了(漏下的 token 会
          // 让搜索命中一段已经不存在的内容,而且完全看不出来)。
          delTokensOf.run(r.id)
          delDocOf.run(r.id)
          out.docs += 1
          if (due()) await breathe()
        }
        delSession.run(v.id)
        if (v.why === 'age') out.byAge += 1
        else {
          out.bySize += 1
          sizeWatermark = Math.max(sizeWatermark, v.mtime + 1)
        }
      }
      if (sizeWatermark > metaInt(conn, 'prunedBefore', 0)) setMetaInt(conn, 'prunedBefore', sizeWatermark)
      conn.exec('COMMIT')
    } catch (e) {
      conn.exec('ROLLBACK')
      throw e
    }
  } catch (e) {
    console.log('[episodic] 清理失败:', e instanceof Error ? e.message : e)
  } finally {
    running = false
  }
  if (out.byAge > 0 || out.bySize > 0) {
    console.log(`[episodic] 清理掉 ${out.byAge} 个过期会话、${out.bySize} 个超量会话,共 ${out.docs} 条消息`)
  }
  return out
}

/** {@link planDocs} 的一行:已经决定要写进去的那条 doc,连它分好的词和它自己的指纹。 */
interface PlannedDoc {
  role: string
  raw: string
  toks: string[]
  /** 这一条的内容指纹 —— 逐条比对就靠它认人,落在 `docs.sig` 列。 */
  sig: string
}

/**
 * 单条 doc 的内容指纹。
 *
 * ⚠️ 用**长度前缀**而不是分隔符:正文里什么字符都可能出现,拿定界符拼会撞 —— 比如
 * `role=user, raw="a"` 和 `role="user<分隔符>a"` 能算出同一个指纹。撞上的后果是
 * **改动被当成没改动**,那一条从此停在旧内容上,而且无声无息。
 *
 * 掺进 `SEGMENT_VERSION`:这条 doc 的 token 行是按哪一版分词切的,也是"这一行还能不能原样
 * 留着"的一部分。不掺的话分词一升级,逐条比对会把每条旧 doc 都认成"没变"、原地留着旧 token,
 * 会话被标成新版却一个新 token 都没写进去 —— 灰度跑完了,单字查询照样查不到。
 */
function docSig(role: string, raw: string): string {
  return createHash('sha1').update(`s${SEGMENT_VERSION}:${role.length}:${role}${raw.length}:${raw}`).digest('hex')
}

/**
 * 把一段 transcript 物化成「这一跳打算写进去的那些行」—— 先算完,再决定要不要写。
 *
 * ⚠️ **从后往前取**,留的是最近的 {@link MAX_DOCS_PER_SESSION} 条(2026-10-13 之前是从前
 * 往后,长会话的新内容因此永远进不了索引)。顺带省了功夫:倒着走意味着只给**真的要入库的**
 * 那 400 条分词,一个几千条的长会话不用整段扫一遍。
 *
 * 分词必须在这里做掉,不能等到写的时候:`MAX_DOCS_PER_SESSION` 数的是**真的入了库**的 doc
 * (分不出词的条目不算),少了分词就没法忠实套这个上限 —— 指纹要是对不上真正的写入集合,
 * P0 的跳过就会漏改动。
 */
function planDocs(items: TranscriptItem[]): PlannedDoc[] {
  const out: PlannedDoc[] = []
  for (let i = items.length - 1; i >= 0 && out.length < MAX_DOCS_PER_SESSION; i--) {
    const it = items[i]
    const raw = textOf(it)
    if (!raw) continue
    const toks = indexTokens(raw)
    if (toks.length === 0) continue
    out.push({ role: it.kind, raw, toks, sig: docSig(it.kind, raw) })
  }
  out.reverse() // 倒着攒的,入库顺序要还原成对话顺序(searchHistory 按 d.id ASC 排会话内的次序)
  return out
}

/**
 * 整段计划的指纹 —— 一样就说明重建会产出逐字节相同的结果,可以整段跳过(P0)。
 *
 * 拼的是每条的 `sig`,它们都是定长 40 位十六进制,直接接起来不会有歧义。
 * `SEGMENT_VERSION` 已经掺在每条的 `sig` 里了(见 {@link docSig}),分词一升级整段指纹自然对不上。
 */
function planSig(plan: readonly PlannedDoc[]): string {
  const h = createHash('sha1')
  for (const d of plan) h.update(d.sig)
  return h.digest('hex')
}

/** 一条 transcript 条目 → 要入库的文本(思考块与步骤清单跳过:噪音,且几乎没人回头查)。 */
function textOf(it: TranscriptItem): string {
  if (it.kind === 'user' || it.kind === 'assistant') return String(it.text ?? '').slice(0, MAX_DOC_LEN)
  if (it.kind === 'tool') {
    const head = [it.tool, it.argSummary].filter(Boolean).join(' ')
    return `${head}\n${it.output ?? ''}`.slice(0, MAX_DOC_LEN)
  }
  return ''
}

/**
 * 查历史。返回命中的片段;查不了时 `state.available` 为假,调用方**必须**如实转述,不能
 * 说成"没找到"。
 */
export async function searchHistory(query: unknown, limit = 8): Promise<{ state: EpisodicState; hits: EpisodicHit[] }> {
  const terms = queryTerms(query)
  if (terms.length === 0) return { state: await indexState(), hits: [] }
  const conn = open()
  if (!conn) return { state: cannotOpen(), hits: [] }
  const n = Math.max(1, Math.min(20, Math.floor(limit) || 8))
  try {
    const got = await readRows(conn, [...STATE_QUERIES, hitsQuery(terms, n)])
    const rows = (got[STATE_QUERIES.length] ?? []) as Array<{ sid: string; role: string; raw: string; when_iso?: string }>
    return {
      state: stateFrom(conn, got),
      hits: rows.map((r) => ({
        sessionId: r.sid,
        when: r.when_iso ?? '',
        role: r.role,
        snippet: snippetAround(r.raw, query)
      }))
    }
  } catch (e) {
    // 查询本身失败(表结构问题 / 超时)也算「用不了」,不是「没有」。
    return {
      state: { available: false, sessions: 0, messages: 0, detail: e instanceof Error ? e.message : String(e) },
      hits: []
    }
  }
}

/**
 * 多 token = AND。token 全走**参数**,只有子查询的**个数和形状**参与 SQL 拼装(来自
 * queryTerms 的结构,不是用户输入)。两种条件:
 *  · 精确词:`token = ?` 子查询,彼此 INTERSECT —— 选择性高,先用它们圈出候选 doc;
 *  · 单个汉字(prefix):`[字, 下一个码点)` 区间。「的」「是」这种字的区间有几万行,把它也
 *    INTERSECT 进去等于每次都把那几万行物化一遍。所以有精确词时它降成**逐个候选 doc 的
 *    EXISTS**(走 tokens_doc),只有整句都是单字时才退回区间 INTERSECT。
 *    2026-12-04 在 270 万行的真语料上量的:「用 <某 CLI> 发」18.9→0.9ms、「git 的 diff」
 *    48→2.7ms、「文件 的」57→28ms,命中完全一致;纯单字「的」两种写法都 ~55ms。
 */
function hitsQuery(terms: ReturnType<typeof queryTerms>, limit: number): ReadQuery {
  const exact = terms.filter((t) => !t.prefix)
  const single = terms.filter((t) => t.prefix)
  const range = 'token >= ? AND token < ?'
  const rangeArgs = (t: { token: string }): string[] => [t.token, prefixUpper(t.token)]
  let where: string
  let params: string[]
  if (exact.length > 0) {
    where = `d.id IN (${exact.map(() => 'SELECT doc_id FROM tokens WHERE token = ?').join(' INTERSECT ')})`
    params = exact.map((t) => t.token)
    for (const t of single) {
      where += ` AND EXISTS (SELECT 1 FROM tokens t WHERE t.doc_id = d.id AND t.${range})`
      params.push(...rangeArgs(t))
    }
  } else {
    where = `d.id IN (${single.map(() => `SELECT doc_id FROM tokens WHERE ${range}`).join(' INTERSECT ')})`
    params = single.flatMap(rangeArgs)
  }
  return {
    sql: `SELECT d.session_id AS sid, d.role AS role, d.raw AS raw, s.when_iso AS when_iso
           FROM docs d LEFT JOIN sessions s ON s.session_id = d.session_id
          WHERE ${where}
          ORDER BY s.mtime_ms DESC, d.id ASC
          LIMIT ?`,
    params: [...params, limit]
  }
}

// ── 只读查询挪出主线程 ────────────────────────────────────────────────────────

interface ReadQuery {
  sql: string
  params?: readonly (string | number)[]
}

/** 一次查询最多等多久。真机录到最慢的一次 1.8s;再久多半是盘卡住了,别让那轮对话一直干等。 */
const READ_TIMEOUT_MS = 20_000

/**
 * worker 里跑的那几行。写成字符串而不是单独一个文件:它只用 `node:sqlite`,不值得多一个打包入口
 * (同 episodic-compact.ts 的 COMPACT_SCRIPT)。单测跑的就是它,没有第二份。
 */
const READ_WORKER = `
const { parentPort, workerData } = require('node:worker_threads')
const { DatabaseSync } = require('node:sqlite')
const db = new DatabaseSync(workerData.path, { readOnly: true })
db.exec('PRAGMA busy_timeout = 5000')
const rows = workerData.queries.map((q) => db.prepare(q.sql).all(...(q.params || [])))
db.close()
parentPort.postMessage(rows)
`

/**
 * 按顺序跑几句只读查询。平时在一次性的 worker 线程里跑:`DatabaseSync` 是同步的,库有 1GB,冷页要
 * 从盘上换进来,在主线程上跑一次搜索实测堵过 603ms 和 1795ms(2026-12-29,看门狗抓到的)。
 *
 * ⚠️ **索引正在写(`running`)的时候照旧在主线程、用写的那条连接查**:那是一个开着的大事务,页缓存
 *    溢写之后它独占整个库,另一条连接要干等到整跳结束;而同一条连接读得到中间态(先插后删,见
 *    indexRecent 头注),不会查成「没有」。
 */
async function readRows(conn: Db, queries: readonly ReadQuery[]): Promise<unknown[][]> {
  if (running) return queries.map((q) => conn.prepare(q.sql).all(...(q.params ?? [])))
  const worker = new Worker(READ_WORKER, { eval: true, workerData: { path: dbPath(), queries } })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise<unknown[][]>((resolve, reject) => {
      worker.once('message', resolve)
      worker.once('error', reject)
      worker.once('exit', (code) => reject(new Error(`查询线程提前退出了(${code})`)))
      timer = setTimeout(() => reject(new Error(`查了 ${READ_TIMEOUT_MS / 1000} 秒还没查完`)), READ_TIMEOUT_MS)
    })
  } finally {
    clearTimeout(timer)
    void worker.terminate()
  }
}
