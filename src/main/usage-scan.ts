// ─────────────────────────────────────────────────────────────────────────────
// 一份会话日志(Claude Code 的 jsonl / Codex 的 rollout / Selena 记的 Cursor 会话记录)→ 用量摘要。**零 Electron**,两边都跑。
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么从 `usage-ledger.ts` 里拆出来:那一份 `import { app } from 'electron'`(缓存文件要
// `userData`),而节点 bundle 里没有 electron —— 它一进去,`npm run build:harness-node` 的
// 体检当场就红。而「扫一份 jsonl 算出摘要」这件事**必须在日志所在的那台机器上做**:远程项目的
// 会话日志躺在 VM 里,把 291 MB 原文拉回控制面只为了算几百字节的合计,是在为一次面板刷新
// 付几十秒的隧道时间(先例见 `transcript-parse.ts` 的顶注,那次是同一个取舍)。
//
// 所以边界是:**这一份只做纯计算**(字符串进、摘要出),缓存、路径、项目归属、跨引擎合并全部
// 留在 `usage-ledger.ts`。节点侧 `usage.scan` 调 `scanTranscript`、`usage.scanCodex` 调
// `scanCodexRollout`、`usage.scanCursor` 调 `scanCursorLog`,回来的就是下面这个 `UsageDigest`,和本机自己扫出来的**同一个形状** ——
// 汇总那一段因此只有一份代码。

// 形状(`LedgerRow` / `FileHabit` / `UsageDigest`)住在 shared —— 它们同时是 `usage.scan*` 的
// 线协议,而 `main/harness-fs.ts` 不能反向 import main。这里只管**怎么算出来**。
import {
  CONTEXT_BUCKETS,
  contextBucketIndex,
  emptyFileHabit,
  type FileHabit,
  type LedgerRow,
  longPromptAbove,
  type UsageDigest
} from '../shared/usage-detail'

// ── 「本该用工具却走了 shell」的判定 ───────────────────────────────────────────
//
// ⚠️ 这几条正则是**保守**的:宁可漏判,不可错判。这块数字会变成一句「你有 N 次…」的话,一旦把
// 管道里的 grep、或者只是读一读的 sed 也算进去,那句话就是在冤枉人,而被冤枉一次之后整块面板
// 就再也不会被信了。所以只认那些明确是「在改文件」或「整条命令就是在搜」的形态。

/**
 * `sed -i` / `perl -pi` / 重定向盖掉源码 —— 三种确凿的「用 shell 改文件」。
 *
 * ⚠️ 这里**故意不认 heredoc**。`python3 <<EOF` 里绝大多数只是跑段临时脚本算个数,并没有写文件;
 * 把它算进来的话这个数会从 244 跳到 1307,而多出来那一千次是冤枉的。静态判断 heredoc 里到底有
 * 没有 `open(...,'w')` 做不可靠,所以宁可漏。
 */
const RE_SHELL_WRITE = [
  /\bsed\s+(-[a-zA-Z]*i|--in-place)/,
  /\bperl\s+[^|]*-[a-zA-Z]*i\b/,
  /(^|\s)(cat|echo|printf)\b[^|<>]*>\s*[^\s>]+\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|rb|css|scss|html|vue|svelte|json|md)\b/m
]
/** 整条命令就是一次搜索(不是管道里的一环)—— 这种该用 Grep 工具,结果在界面里能点开跳转。 */
const RE_SHELL_GREP = /(^|;|&&|\|\|)\s*(grep|rg|ag|ack)\s/
/** `cat 单个文件` —— 该用 Read(带行号、能点开、不占满上下文)。 */
const RE_SHELL_CAT = /(^|;|&&|\|\|)\s*cat\s+[^|<>]+$/m

function countToolUse(h: FileHabit, name: string, input: unknown, readCount: Map<string, number>): void {
  h.toolUses += 1
  if (name === 'Grep') h.grepTool += 1
  if (name === 'Read') {
    h.readTool += 1
    const p = (input as Record<string, unknown> | undefined)?.['file_path']
    if (typeof p === 'string' && p) readCount.set(p, (readCount.get(p) ?? 0) + 1)
  }
  if (name !== 'Bash') return
  const cmd = (input as Record<string, unknown> | undefined)?.['command']
  if (typeof cmd !== 'string' || !cmd) return
  if (RE_SHELL_WRITE.some((re) => re.test(cmd))) h.shellEditSrc += 1
  if (RE_SHELL_GREP.test(cmd)) h.shellGrep += 1
  if (RE_SHELL_CAT.test(cmd)) h.shellCat += 1
}

/** `2026-08-08T13:28:42.063Z` → 本地日期 `2026-08-08`。人是按自己的作息看这张图的。 */
function localDay(iso: string | number): string | null {
  const t = new Date(iso).getTime()
  if (!Number.isFinite(t)) return null
  const d = new Date(t)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function num(o: Record<string, unknown>, k: string): number {
  const v = o[k]
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

/** 一次模型请求记进哪一行 + 直方图。几种日志共用:分档、分行、直方图的口径只有这一份。 */
function addRequest(
  byKey: Map<string, LedgerRow>,
  hist: number[],
  r: { day: string; model: string; input: number; output: number; cacheRead: number; cacheWrite1h: number; cacheWrite5m: number }
): void {
  // 按 prompt 长度分档计价的模型(超过门槛整条按高档)。prompt 长度的官方口径含缓存读写,和直方图
  // 用的是同一个数。分档是逐请求的,汇总后就分不开,所以在这里判。
  const prompt = r.input + r.cacheRead + r.cacheWrite1h + r.cacheWrite5m
  const tierAbove = longPromptAbove(r.model)
  addTokens(byKey, r, 1, tierAbove !== undefined && prompt > tierAbove)
  hist[contextBucketIndex(prompt)]! += 1
}

/** 只记 token 和请求数,不进直方图。 */
function addTokens(byKey: Map<string, LedgerRow>, r: Parameters<typeof addRequest>[2], requests: number, longPrompt = false): void {
  // 分隔符用 \u0000 的**转义写法**,不是把裸 NUL 敲进源码 —— 后者会让 git 把整个文件
  // 判成 binary(`git diff` 只剩一行 `Bin`,没有行级 diff、没有 blame、评审时看不见改了什么)。
  const key = `${r.day}\u0000${r.model}${longPrompt ? '\u0000long' : ''}`
  let row = byKey.get(key)
  if (!row) {
    row = { day: r.day, model: r.model, input: 0, output: 0, cacheRead: 0, cacheWrite1h: 0, cacheWrite5m: 0, requests: 0 }
    if (longPrompt) row.longPrompt = true
    byKey.set(key, row)
  }
  row.input += r.input
  row.output += r.output
  row.cacheRead += r.cacheRead
  row.cacheWrite1h += r.cacheWrite1h
  row.cacheWrite5m += r.cacheWrite5m
  row.requests += requests
}

/**
 * 扫一个 Claude Code 的会话 jsonl,得到它的行 + 直方图。
 *
 * 防御到底:任何一行解析不了就跳过,绝不抛 —— 这些文件是别的进程正在追加写的,读到半行是常态。
 *
 * ⚠️ 「本地日期」和「几点钟」按**跑这段代码的那台机器**的时区算。VM 里的节点和 mac 同区
 *    (colima 默认跟宿主),所以现在两边一致;哪天引擎落在另一个时区的机器上,那台的账会按
 *    它自己的日界切 —— 到时候该在这里把时区一起报上来,而不是在汇总那边猜。
 */
export function scanTranscript(text: string): UsageDigest {
  const byKey = new Map<string, LedgerRow>()
  const hist = new Array<number>(CONTEXT_BUCKETS.length).fill(0)
  const seen = new Set<string>() // 单文件内去重就够,见 usage-ledger.ts 顶注纪律②
  let cwd = ''

  const habit = emptyFileHabit()
  // tool_use 的 id 是全局唯一的,拿它当去重键 —— 同一条助手消息在流式和最终态各写一次,不去重
  // 的话工具调用数和并行度直接翻倍。顺带它也是 tool_result 归因到工具名的唯一途径。
  const toolName = new Map<string, string>()
  /** 助手消息 id → 这条消息里的 tool_use 集合。并行度 = 集合大小的分布。 */
  const batch = new Map<string, Set<string>>()
  /** 这个会话里每个文件被 Read 了几次。 */
  const readCount = new Map<string, number>()

  for (const line of text.split('\n')) {
    if (!line) continue
    let entry: Record<string, unknown>
    try {
      entry = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    // ★ 取**第一条**,不是最后一条:会话过程中 cwd 会跟着 Bash 的 cd 跑(实测同一个会话里出现过
    //   `…/selena`、`…/selena/e2e`、`…/selena/out/renderer/assets`),只有启动目录才是这个会话属于
    //   哪个项目的答案 —— 它也正是日志目录名的来源。
    if (!cwd) {
      const c = entry['cwd']
      if (typeof c === 'string' && c) cwd = c
    }
    if (entry['type'] === 'system') {
      const sub = entry['subtype']
      if (sub === 'compact_boundary') habit.compacted = true
      else if (sub === 'api_error') habit.apiErrors += 1
    }

    const msg = entry['message']
    if (!msg || typeof msg !== 'object') continue
    const m = msg as Record<string, unknown>

    // ── 习惯:要在计费的早退之前做(工具调用所在的消息不一定带 usage)──────────────
    const content = m['content']
    if (entry['type'] === 'user') {
      // 用户真正发的话 —— 工具结果也是以 user 消息的形式回灌的,那些不算「一轮对话」。
      const isToolResult =
        Array.isArray(content) && content.some((b) => (b as Record<string, unknown>)?.['type'] === 'tool_result')
      if (!isToolResult) habit.turns += 1
    }
    if (Array.isArray(content)) {
      const msgId = typeof m['id'] === 'string' ? m['id'] : ''
      for (const raw of content) {
        const b = raw as Record<string, unknown>
        if (!b || typeof b !== 'object') continue
        if (b['type'] === 'tool_use') {
          const bid = typeof b['id'] === 'string' ? b['id'] : ''
          if (msgId && bid) {
            let set = batch.get(msgId)
            if (!set) batch.set(msgId, (set = new Set()))
            set.add(bid)
          }
          if (bid && toolName.has(bid)) continue // 这条消息的重复副本,已经算过了
          const name = typeof b['name'] === 'string' ? b['name'] : ''
          if (bid) toolName.set(bid, name)
          countToolUse(habit, name, b['input'], readCount)
        } else if (b['type'] === 'tool_result' && b['is_error'] === true) {
          habit.toolErrors += 1
          const src = typeof b['tool_use_id'] === 'string' ? toolName.get(b['tool_use_id']) : ''
          if (src === 'Bash') habit.errBash += 1
          else if (src === 'Edit') habit.errEdit += 1
        }
      }
    }

    const usage = m['usage']
    if (!usage || typeof usage !== 'object') continue

    const id = typeof m['id'] === 'string' ? m['id'] : ''
    if (id) {
      if (seen.has(id)) continue
      seen.add(id)
    }
    const ts = entry['timestamp']
    if (typeof ts !== 'string') continue
    const day = localDay(ts)
    if (!day) continue

    const model = typeof m['model'] === 'string' ? m['model'] : ''
    // `<synthetic>` 不是真的请求(CLI 自己造的占位消息,usage 全 0)—— 计进去只会让请求数虚高。
    if (!model || model.startsWith('<')) continue

    const u = usage as Record<string, unknown>
    const cw = u['cache_creation']
    let w1 = 0
    let w5 = 0
    if (cw && typeof cw === 'object') {
      const c = cw as Record<string, unknown>
      w1 = num(c, 'ephemeral_1h_input_tokens')
      w5 = num(c, 'ephemeral_5m_input_tokens')
    }
    const cwTotal = num(u, 'cache_creation_input_tokens')
    // 老格式没有分档明细 —— 归到 5m(便宜的那档),**宁可低估这一段**:高估会让「缓存写好贵」
    // 这句结论建立在一个我们并不知道的事实上。
    if (w1 + w5 === 0 && cwTotal > 0) w5 = cwTotal

    const input = num(u, 'input_tokens')
    const output = num(u, 'output_tokens')
    const cacheRead = num(u, 'cache_read_input_tokens')

    addRequest(byKey, hist, { day, model, input, output, cacheRead, cacheWrite1h: w1, cacheWrite5m: w5 })

    // 时段和 effort 挂在**计费请求**上,和 `requests` 同一个口径(已去重、已滤掉 synthetic)——
    // 挂在原始行上的话,45% 的重复会把夜里那几根柱子直接吹高一倍。
    const hour = new Date(ts).getHours()
    if (Number.isInteger(hour)) habit.hours[hour] = (habit.hours[hour] ?? 0) + 1
    const eff = entry['effort']
    if (typeof eff === 'string' && eff) habit.effort[eff] = (habit.effort[eff] ?? 0) + 1
  }

  for (const set of batch.values()) {
    habit.toolBatches += 1
    habit.toolsInBatches += set.size
  }
  for (const n of readCount.values()) if (n > 1) habit.rereads += n - 1

  return { rows: [...byKey.values()], hist, habit, ...(cwd ? { cwd } : {}) }
}

/** 日志里没说是哪个模型时的占位。不留空:空串在「用了哪些模型」那张表里是一行没名字的行。 */
const UNKNOWN_MODEL = '未记录模型'

/**
 * 扫一份 Codex 的 rollout(`<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-*.jsonl`)。
 *
 * 每次模型请求之后有一条 `event_msg` / `token_count`,这一次的用量在 `info.last_token_usage`,会话累计在
 * `info.total_token_usage`。字段口径(12-23 拿 116 份真实 rollout 核过,差值 0 条不符):
 *  · **累计没变 = 重复播报**,跳过(256 条里 13 条是这种);`info` 为 null 的只报限额,也跳过;
 *  · `input_tokens` **含**缓存命中和缓存写,要减掉才是「没命中缓存的输入」;`output_tokens` 含推理;
 *  · 缓存写没分档,归便宜的 30 分钟档 —— 和 {@link scanTranscript} 对老格式的处理同一个取舍。
 *
 *  · 回退会另开一份文件,累计接着旧的算;新一轮还没拿到用量就被打断时,旧文件最后那条会原样重播到新文件里。
 *    认法:文件里第一条就有「累计 ≠ 这一次」、前面又没有真请求留下的 `token_usage_record` —— 只当基线,不算请求。
 *
 * 分叉出来的会话只多抄一条父会话的 `session_meta`,不抄父会话的 `token_count`,所以逐文件相加不会重复算;
 * 归属取**第一条** `session_meta` 的 cwd(自己的)。
 *
 * 用法习惯不采:工具名和「谁发起的会话」在两家日志里不是一回事,硬套 Claude 那套判据会冤枉人。
 */
export function scanCodexRollout(text: string): UsageDigest {
  const byKey = new Map<string, LedgerRow>()
  const hist = new Array<number>(CONTEXT_BUCKETS.length).fill(0)
  let cwd = ''
  let model = ''
  let lastTotal = -1
  let requested = false

  for (const line of text.split('\n')) {
    // 先按子串粗筛再解析:正文和工具输出占了日志的绝大部分,一条都用不上。
    const wanted = line.includes('"token_count"') || line.includes('"turn_context"') || (!requested && line.includes('"token_usage_record"')) || (!cwd && line.includes('"session_meta"'))
    if (!wanted) continue
    let entry: Record<string, unknown>
    try {
      entry = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    const payload = asObject(entry['payload'])
    if (!payload) continue

    if (entry['type'] === 'session_meta') {
      if (!cwd && typeof payload['cwd'] === 'string') cwd = payload['cwd']
      continue
    }
    if (entry['type'] === 'token_usage_record') {
      requested = true
      continue
    }
    if (entry['type'] === 'turn_context') {
      if (typeof payload['model'] === 'string' && payload['model']) model = payload['model']
      continue
    }
    if (entry['type'] !== 'event_msg' || payload['type'] !== 'token_count') continue

    const info = asObject(payload['info'])
    const last = asObject(info?.['last_token_usage'])
    if (!info || !last) continue
    const total = asObject(info['total_token_usage'])
    if (total) {
      const n = num(total, 'total_tokens')
      if (n === lastTotal) continue
      const replayed = lastTotal === -1 && !requested && n !== num(last, 'total_tokens')
      lastTotal = n
      if (replayed) continue
    }
    const day = typeof entry['timestamp'] === 'string' ? localDay(entry['timestamp']) : null
    if (!day) continue

    const cacheRead = num(last, 'cached_input_tokens')
    const cacheWrite5m = num(last, 'cache_write_input_tokens')
    addRequest(byKey, hist, {
      day,
      model: model || UNKNOWN_MODEL,
      input: Math.max(0, num(last, 'input_tokens') - cacheRead - cacheWrite5m),
      output: num(last, 'output_tokens'),
      cacheRead,
      cacheWrite1h: 0,
      cacheWrite5m
    })
  }
  return { rows: [...byKey.values()], hist, habit: emptyFileHabit(), ...(cwd ? { cwd } : {}) }
}

/** 一次调用的 token,`input` 已经减掉缓存读写。 */
interface CursorCounts {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/**
 * 扫一份 Selena 记的 Cursor 会话记录(`<store>/<会话>/log.ndjson`,每行的形状见 harness/cursor/cursor-log.ts)。启动目录不在里面,由调用方补。
 *
 * 每次模型调用完 SDK 发一条 `model-call-completed`(带用量,`inputTokens` **含**缓存读写),原样记在日志里:一条 = 一次
 * 请求。子代理里的包在 `taskUpdate` 里,一样算。这一轮收尾时还有个合计:比逐次加起来多的那部分(没报用量的失败
 * 调用)补进 token,但不算请求数,也不进上下文分布 —— 那是好几次的和,混进去会让「单次请求多大」偏大。
 * 合计比逐次的少就不管,以逐次的为准。
 *
 * 分叉出来的会话抄过来的那几轮已经摘掉了用量(cursor-store.ts),不会重复算。
 */
export function scanCursorLog(text: string): UsageDigest {
  const byKey = new Map<string, LedgerRow>()
  const hist = new Array<number>(CONTEXT_BUCKETS.length).fill(0)
  let model = ''
  let sum: CursorCounts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  const reset = (): void => void (sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })

  const countsOf = (v: unknown): CursorCounts | null => {
    const u = asObject(v)
    if (!u) return null
    const cacheRead = num(u, 'cacheReadTokens')
    const cacheWrite = num(u, 'cacheWriteTokens')
    return { input: Math.max(0, num(u, 'inputTokens') - cacheRead - cacheWrite), output: num(u, 'outputTokens'), cacheRead, cacheWrite }
  }
  const row = (day: string, c: CursorCounts): Parameters<typeof addRequest>[2] => ({
    day,
    model: model || UNKNOWN_MODEL,
    input: c.input,
    output: c.output,
    cacheRead: c.cacheRead,
    cacheWrite1h: 0,
    cacheWrite5m: c.cacheWrite
  })

  for (const line of text.split('\n')) {
    const call = line.includes('"model-call-completed"')
    if (!call && !line.startsWith('{"t":"user"') && !line.startsWith('{"t":"end"') && !line.startsWith('{"t":"compact"')) continue
    let entry: Record<string, unknown>
    try {
      entry = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    if (entry['t'] === 'user') {
      reset()
      model = typeof entry['model'] === 'string' ? entry['model'] : ''
      continue
    }
    const day = typeof entry['at'] === 'number' ? localDay(entry['at']) : null
    if (!day) continue
    if (entry['t'] === 'up') {
      const u = asObject(entry['u'])
      const nested = asObject(u?.['taskUpdate'])
      const at = u?.['type'] === 'model-call-completed' ? u : nested?.['type'] === 'model-call-completed' ? nested : null
      const c = countsOf(at?.['usage'])
      if (!c) continue
      addRequest(byKey, hist, row(day, c))
      for (const k of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) sum[k] += c[k]
      continue
    }
    if (entry['t'] === 'compact') {
      if (typeof entry['model'] === 'string') model = entry['model']
      reset()
    } else if (entry['t'] !== 'end') continue
    const total = countsOf(entry['t'] === 'compact' ? entry['usage'] : asObject(entry['result'])?.['usage'])
    if (total) {
      const rest: CursorCounts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      for (const k of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) rest[k] = Math.max(0, total[k] - sum[k])
      const calls = sum.input + sum.output + sum.cacheRead + sum.cacheWrite > 0
      if (rest.input + rest.output + rest.cacheRead + rest.cacheWrite > 0) addTokens(byKey, row(day, rest), calls ? 0 : 1)
    }
    reset()
  }
  return { rows: [...byKey.values()], hist, habit: emptyFileHabit() }
}

function asObject(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}
