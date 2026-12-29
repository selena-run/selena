// ─────────────────────────────────────────────────────────────────────────────
// 运行日志的形状 —— main 与渲染层共用(纯函数,可单测)。
// ─────────────────────────────────────────────────────────────────────────────
//
// ## 为什么要有这一层
//
// 在这之前,主进程的运行痕迹只有一个去处:`npm run dev` 那个终端。它有三个问题,
// 而第三个是致命的 ——
//  ① 打包之后**根本没有终端**,同样一段代码在 dev 里看得见、在 .app 里查无此事;
//  ② 终端是一条平坦的滚动条:`[butler:scan]` 和 `[sdk:stderr]` 混在一起,想只看消息
//     扫描那几行只能自己 `| grep`,而 grep 走的是"这一行长什么样",不是"这属于哪一类";
//  ③ 它**只有正文,没有结构**。级别(是错还是只是进度)、时刻、归属模块全在那串
//     `[xxx]` 前缀里靠肉眼认。
//
// 所以这里做的事就一件:**把已经存在的那套 `[类别]` 前缀约定,从"一种写法"提升成
// "一种数据"**。全仓 59 处 console 调用早就自发地在写 `[butler:scan]`/`[lark:auth]`,
// 这个文件只是把它解析出来,让界面能按类别、按级别筛。
//
// ⚠️ **不改造调用点。** 刻意不引入 `log.info('butler:scan', …)` 这种新 API 去替换那 59 处:
// 那是一次全仓改写,而收益(结构化)在这里靠解析前缀就已经拿到了。新代码继续写
// `console.log('[cat:sub] …')` 就行 —— 约定不变,工具认得。

import { matchesPinyin } from './pinyin'

/**
 * 级别。**直接从 console 的方法名映射**,不额外发明一套:
 * `error`→error、`warn`→warn、`log`/`info`→info、`debug`→debug。
 *
 * 为什么不搞 fatal/trace:多一档就要求调用点做一次选择,而现有那 59 处调用点根本没
 * 做过这个选择 —— 凭空多出来的档位只会是空的,界面上就是一个永远筛不出东西的按钮。
 */
export type LogLevel = 'error' | 'warn' | 'info' | 'debug'

export const LOG_LEVELS: readonly LogLevel[] = ['error', 'warn', 'info', 'debug']

/** 级别的中文名 + 一个颜色档(界面用 `--log-<tone>` 取色)。 */
export const LEVEL_META: Record<LogLevel, { name: string; tone: string }> = {
  error: { name: '错误', tone: 'error' },
  warn: { name: '警告', tone: 'warn' },
  info: { name: '信息', tone: 'info' },
  debug: { name: '调试', tone: 'debug' }
}

export interface LogEntry {
  /**
   * 全局单调序号。**跨重启也单调** —— 进程启动时从盘上最后一条接着数(见 log-bus 的
   * `seedSeq`)。界面拿它做增量拉取(`since`),重启后不会因为序号回退而把旧行当新行再画一遍。
   */
  seq: number
  /** epoch ms。存数字不存 ISO 串:一条日志一行,少 16 个字节 × 几万行是真的。 */
  ts: number
  level: LogLevel
  /**
   * 顶层类别,来自 `[cat]` 或 `[cat:sub]` 前缀里的 `cat`。
   * 认不出前缀的一律归到 {@link UNCAT} —— **不猜**,归到"未分类"至少是真话。
   */
  cat: string
  /** 二级类别(`[butler:scan]` 里的 `scan`)。没有就没有。 */
  sub?: string
  /** 正文(已去掉 `[cat:sub]` 前缀)。 */
  text: string
}

/** 认不出类别时的归属。刻意用一个不可能与真类别撞车的名字。 */
export const UNCAT = '_'

/** 单条正文的长度上限。超了截断并在末尾标注 —— 一条日志把界面撑爆是真会发生的
 *  (`[sdk:stderr]` 转发的是子进程的原始 stderr,一次可能好几 KB)。 */
export const MAX_TEXT = 4000

/**
 * 已知类别 → 中文名 / 分组 / 一句"它记的是什么"。
 *
 * ⚠️ 这张表是**装饰,不是白名单**:没登记的类别照样出现在界面上(用它的原名 + 归到
 * 「其他」)。理由和设置页那张搜索索引表相反 —— 那张表漏一条就搜不到,而这张表漏一条
 * 只是少一个中文名。要求每加一个新类别都回来登记,迟早会有人忘;而忘了的后果必须是
 * "少一句说明",不能是"这类日志看不见了"。
 */
export const LOG_CATS: Record<string, { name: string; group: string; hint?: string }> = {
  // ── 对话 ──
  sdk: {
    name: '模型会话',
    group: '对话',
    hint: '建会话、认证来源、能力/用量探测、热切换失败。子进程原始 stderr 仍只在 SELENA_DEBUG=1 时才有(量太大)'
  },
  usage: { name: '用量', group: '对话', hint: '扫会话日志算账;这里出现 warn = 那份账偏小了' },
  // ── 秘书 ──
  butler: { name: '助理', group: '助理', hint: '每日扫描、常驻规矩、告警巡视' },
  attention: { name: '需要关注', group: '助理', hint: '哪条消息值得打断你' },
  alarm: { name: '告警判定', group: '助理', hint: '监控告警要不要报给你' },
  tasks: { name: '待办', group: '助理', hint: '状态流转、自动清理时的拒绝理由' },
  calendar: { name: '日程', group: '助理', hint: '日程同步、开会自动计时' },
  episodic: { name: '历史索引', group: '助理', hint: '往期会话的本机索引' },
  // ── 连接 ──
  lark: { name: '飞书', group: '连接', hint: '授权、scope、lark-cli 调用' },
  remote: { name: '手机远程', group: '连接', hint: '服务端启停、钥匙串、配对' },
  stt: { name: '语音输入', group: '连接' },
  // ── 系统 ──
  main: { name: '主进程', group: '系统', hint: '启动、窗口、协议注册' },
  crash: { name: '崩溃与异常', group: '系统', hint: '未捕获异常、渲染层报错、落盘失败(同时写进 crash.log)' },
  ui: { name: '界面', group: '系统', hint: '渲染进程的 console —— 平时只在 DevTools 里,这里是它唯一的留痕' },
  [UNCAT]: { name: '未分类', group: '其他', hint: '正文没带 [类别] 前缀,认不出归属' }
}

/** 类别的显示名。没登记的就用原名(见 {@link LOG_CATS} 上那条 ⚠️)。 */
export function catName(cat: string): string {
  return LOG_CATS[cat]?.name ?? cat
}

/** 类别的分组名。没登记的一律「其他」。 */
export function catGroup(cat: string): string {
  return LOG_CATS[cat]?.group ?? '其他'
}

/** `[a:b] 正文` → `{cat:'a', sub:'b', text:'正文'}`。认不出前缀 → `cat = UNCAT`,正文原样。 */
export function parsePrefix(raw: string): { cat: string; sub?: string; text: string } {
  const text = raw.trimStart()
  // 只认 `[小写字母/数字/连字符]`,最多两级。刻意收得很窄:正文里 `[2026-08-09]`、
  // `[ERROR]`、`[上一条重复了 3 次]` 都不该被当成类别,而放宽一点点就全中招了。
  const m = /^\[([a-z][a-z0-9-]*)(?::([a-z][a-z0-9-]*))?\]\s*/.exec(text)
  if (!m) return { cat: UNCAT, text }
  return { cat: m[1], ...(m[2] ? { sub: m[2] } : {}), text: text.slice(m[0].length) }
}

/** 完整类别名,给界面当徽章:有 sub 时是 `cat:sub`。 */
export function fullCat(e: Pick<LogEntry, 'cat' | 'sub'>): string {
  return e.sub ? `${e.cat}:${e.sub}` : e.cat
}

export interface LogFilter {
  /** 要看哪些级别。空数组/不给 = 全都要。 */
  levels?: LogLevel[]
  /** 要看哪些**顶层**类别。空数组/不给 = 全都要。按顶层筛 —— 二级类别太碎(sdk 底下就有四个)。 */
  cats?: string[]
  /** 关键词,大小写不敏感,同时匹配正文与类别名。空串 = 不筛。 */
  q?: string
}

/** 一条命中筛选条件吗。纯函数 —— main 和渲染层用的是同一份判据。 */
export function matchLog(e: LogEntry, f: LogFilter): boolean {
  if (f.levels && f.levels.length > 0 && !f.levels.includes(e.level)) return false
  if (f.cats && f.cats.length > 0 && !f.cats.includes(e.cat)) return false
  const q = (f.q ?? '').trim().toLowerCase()
  if (!q) return true
  // 类别也参与匹配:搜中文类别名要能命中 `[lark:auth]` 那些行,而它们的正文可能一个中文都没有。
  if (e.text.toLowerCase().includes(q) || fullCat(e).toLowerCase().includes(q) || catName(e.cat).toLowerCase().includes(q))
    return true
  // 拼音兜底(见 shared/pinyin.ts)——中文类别名打拼音缩写就能筛出那一片。
  // `fullCat` 不进这一档:它是 `lark:auth` 这样的英文 id,里头没有汉字,过不了 CJK 那道闸,
  // 白跑一趟。
  return matchesPinyin(e.text, q) || matchesPinyin(catName(e.cat), q)
}

/** {@link collapseRuns} 的一项:一条日志 + 它连着重复了几次。 */
export interface LogRun {
  entry: LogEntry
  /** 含自己。1 = 没重复。 */
  count: number
  /** 这一串里最后一条的时刻 —— 界面显示时间跨度用(`count === 1` 时等于 `entry.ts`)。 */
  lastTs: number
}

/**
 * **相邻**的重复行折成一条。
 *
 * 为什么非有它不可:实测一次运行里 949 条错误中 944 条是同一句 React 的 duplicate-key 警告,
 * 一屏能刷过去几十遍。不折叠的话这一页就只剩这一句话 —— 剩下那 5 条真正要看的东西被埋掉了,
 * 而"埋掉"和"没有"在界面上是一样的。
 *
 * 三条边界:
 *  · **只折相邻的**,不做全局去重 —— 中间隔了别的事件就是两段不同的事实(同 audit.ts 那条
 *    「同一条命令被批准两次就是两个事实」);
 *  · 判据是 `level + 完整类别 + 正文`,时间不参与(时间必然不同,带上等于永不折叠);
 *  · **折叠是显示层的事**,盘上那份一条不少 —— 复制导出时给的也是原始条数。
 */
export function collapseRuns(entries: readonly LogEntry[]): LogRun[] {
  const out: LogRun[] = []
  for (const e of entries) {
    const last = out[out.length - 1]
    if (last && last.entry.level === e.level && fullCat(last.entry) === fullCat(e) && last.entry.text === e.text) {
      last.count++
      last.lastTs = e.ts
      continue
    }
    out.push({ entry: e, count: 1, lastTs: e.ts })
  }
  return out
}

/** 每个顶层类别各几条(给界面上的类别筛选按钮标数)。 */
export function countByCat(entries: readonly LogEntry[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const e of entries) out[e.cat] = (out[e.cat] ?? 0) + 1
  return out
}

/** 每个级别各几条。 */
export function countByLevel(entries: readonly LogEntry[]): Record<LogLevel, number> {
  const out: Record<LogLevel, number> = { error: 0, warn: 0, info: 0, debug: 0 }
  for (const e of entries) out[e.level]++
  return out
}

/**
 * 盘上那一行 → {@link LogEntry}。认不出的返回 null(**整行扔掉**,不补默认值)。
 *
 * 判据同 butler-log 的 `coerceLines`:盘上的东西一律 UNTRUSTED(旧版本、写了一半、
 * 手工改过)。一条缺了 `level` 的日志没有"合理的默认" —— 补成 info 就是在编造事实。
 */
export function coerceEntry(raw: unknown): LogEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const seq = o['seq']
  const ts = o['ts']
  const level = o['level']
  const cat = o['cat']
  const text = o['text']
  if (typeof seq !== 'number' || !Number.isFinite(seq)) return null
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return null
  if (typeof level !== 'string' || !LOG_LEVELS.includes(level as LogLevel)) return null
  if (typeof cat !== 'string' || !cat) return null
  if (typeof text !== 'string') return null
  return {
    seq,
    ts,
    level: level as LogLevel,
    cat,
    ...(typeof o['sub'] === 'string' && o['sub'] ? { sub: o['sub'] } : {}),
    text
  }
}

/**
 * console 的实参 → 一行正文。
 *
 * 三条:①字符串原样(绝大多数调用点就是一句拼好的话);②Error 给 `name: message` 加栈
 * (**栈要留** —— 它正是终端里唯一有用的那部分);③别的走 JSON,循环引用/BigInt 之类
 * 序列化不了的退到 `String()`,**绝不因为格式化失败而丢掉这一条**。
 */
export function formatArgs(args: readonly unknown[]): string {
  const parts = args.map((a) => {
    if (typeof a === 'string') return a
    if (a instanceof Error) return a.stack ?? `${a.name}: ${a.message}`
    if (a === null) return 'null'
    if (a === undefined) return 'undefined'
    if (typeof a === 'object') {
      try {
        return JSON.stringify(a)
      } catch {
        return String(a)
      }
    }
    return String(a)
  })
  const s = parts.join(' ')
  return s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}…(还有 ${s.length - MAX_TEXT} 字被截断)` : s
}
