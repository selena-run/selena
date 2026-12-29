// `Line[]` 落盘的共用底座 —— MAIN PROCESS ONLY.
//
// 从 `butler-log.ts` 抽出来(设计文档 §5.1):
// 秘书日志(单例)和主对话日志(按 tabId 一文件,见 `tab-log.ts`)都要把盘上的 `Line[]`
// coerce 回可信的形状,这部分逻辑**和落哪个文件无关**,抽出来是唯一真正重复的那一半。
//
// ⚠️ **不要顺手做 `defineStore` 式的全托管。** `store-file.ts` 文件头写过为什么不做
// (12 个 sidecar 的 mutate 语义差别很大)。这里抽的只是「盘上的东西 → `Line[]`」这一步。

import { diffFromHunks, diffFullFromHunks, type Line, type TodoLine, type ToolLine } from '../shared/chat-lines'

export const WHO = new Set<Line['who']>(['me', 'her', 'note', 'tool', 'think', 'todos', 'result', 'meta'])

export const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/** 盘上 `rawHunks` 的原始形状 → 校验过的 `{oldText,newText}[]`,空/野数据一律 `[]`。 */
function rawHunksOf(raw: unknown): Array<{ oldText: string; newText: string }> {
  if (!Array.isArray(raw)) return []
  const out: Array<{ oldText: string; newText: string }> = []
  for (const h of raw) {
    if (!h || typeof h !== 'object') continue
    const o = h as Record<string, unknown>
    out.push({ oldText: str(o['oldText']), newText: str(o['newText']) })
  }
  return out
}

export function coerceTool(raw: unknown): ToolLine | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  // `id` 缺了就不认:done 事件靠它找回 start 那一行,一个没有 id 的工具卡是永远画不完的脉冲。
  const id = str(o['id'])
  if (!id) return null
  const files = Array.isArray(o['files'])
    ? o['files']
        .filter((f): f is Record<string, unknown> => !!f && typeof f === 'object')
        .map((f) => ({
          path: str(f['path']),
          ...(f['created'] === true ? { created: true } : {}),
          ...(typeof f['hunks'] === 'number' ? { hunks: f['hunks'] } : {})
        }))
        .filter((f) => f.path)
    : []
  // ⚠️ **原文在,就从原文现算 `diff`/`diffFull`,不信盘上那两个字符串**(2026-10-18 根因修复,
  //    见 `ToolLine.rawHunks` 的注释)——盘上的字符串是写盘那一刻用当时的算法冻出来的,`diffLines`
  //    哪天改对了,只有重新跑一遍原文才能让这张历史卡跟着变对。没有原文(这次改动之前写的旧日志)
  //    才退回去读盘上冻结的字符串,聊胜于无。
  const rawHunks = rawHunksOf(o['rawHunks'])
  const diff = rawHunks.length ? diffFromHunks(rawHunks) : str(o['diff'])
  const diffFull = rawHunks.length ? diffFullFromHunks(rawHunks) : str(o['diffFull'])
  return {
    id,
    name: str(o['name']),
    label: str(o['label']),
    ...(str(o['brief']) ? { brief: str(o['brief']) } : {}),
    ...(str(o['argSummary']) ? { argSummary: str(o['argSummary']) } : {}),
    ...(str(o['command']) ? { command: str(o['command']) } : {}),
    ...(files.length ? { files } : {}),
    ...(diff ? { diff } : {}),
    ...(diffFull ? { diffFull } : {}),
    // 原文跟着这张卡一起继续往下传 —— 不然它只活过这一次 coerce:下一次落盘(比如这条 tab
    // 又来了新事件,整份 `lines` 要重写一遍)原文就从返回值里消失了,这张卡又变回只剩冻结字符串。
    ...(rawHunks.length ? { rawHunks } : {}),
    ...(str(o['output']) ? { output: str(o['output']) } : {}),
    ...(o['isError'] === true ? { isError: true } : {}),
    // ⚠️ **读回来一律不 running**。盘上那张卡如果是在"还在跑"的时候落的,进程早就没了 ——
    //    留着 true 就是一颗永远脉冲的点,读作"她还在做这件事",而那件事在上一次运行里就结束了。
    running: false
  }
}

export function coerceTodos(raw: unknown): TodoLine[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((t): t is Record<string, unknown> => !!t && typeof t === 'object')
    .map((t) => ({ text: str(t['text']), status: str(t['status']) }))
    .filter((t) => t.text)
}

/**
 * 盘上那份 → 行。认不出的**整行扔掉**(盘上的东西一律 UNTRUSTED:一行对话缺了 `who` 就
 * 没有"合理的默认"可言,而 `msgHtml` 拿到一个野 `who` 会画出一个谁都不认识的气泡)。
 *
 * `cap`:秘书用 `MAX_LINES`(800),主对话用 `LOG_MAX_LINES`(2000)—— 两边截断上限不同,
 * 所以这是参数而不是写死的常量(见方案 §5.1)。
 */
export function coerceLines(raw: unknown, cap: number): Line[] {
  if (!Array.isArray(raw)) return []
  const out: Line[] = []
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue
    const o = r as Record<string, unknown>
    const who = o['who']
    if (typeof who !== 'string' || !WHO.has(who as Line['who'])) continue
    const tool = who === 'tool' ? coerceTool(o['tool']) : null
    // 工具行没了 `tool` 就是一行空白(它的 `text` 恒为空)—— 扔掉,别在时间线上留个哑节点。
    if (who === 'tool' && !tool) continue
    const todos = who === 'todos' ? coerceTodos(o['todos']) : []
    if (who === 'todos' && todos.length === 0) continue
    const images = Array.isArray(o['images']) ? o['images'].filter((x): x is string => typeof x === 'string' && !!x) : []
    const line: Line = {
      who: who as Line['who'],
      text: str(o['text']),
      ...(images.length ? { images } : {}),
      ...(tool ? { tool } : {}),
      ...(todos.length ? { todos } : {}),
      ...(who === 'result' ? { ok: o['ok'] !== false } : {}),
      // 会话分隔线的判据。⚠️ 漏掉这一句的后果是**静默降级**:盘上那条线读回来变成一行普通
      // 状态字,历史里"她从哪儿开始不记得了"这个信息就没了,而没有任何地方会报错。
      ...(o['boundary'] === 'new' || o['boundary'] === 'resumed' ? { boundary: o['boundary'] } : {}),
      // 状态行背后的原始报错(chat-lines 的 `Line.detail`)。漏读的后果同上:写进了盘,重开
      // 会话就静默没了 —— 而手机上的报错恰恰多半是事后才看的。
      ...(who === 'note' && typeof o['detail'] === 'string' && o['detail'].trim() ? { detail: o['detail'] } : {})
    }
    // ⚠️ `live` 刻意**不读回来**:那是"还在流"的标记,而流早就断了(进程都换了一个)。
    //    留着它,下一条 `assistant-delta` 会往这句话后面接着写 —— 把上一次运行的半句话和
    //    这一次的新话粘成一句。
    //
    // 空行筛掉,判据和 `linesFromLog` 末尾那条**必须一致**:工具/清单行的 `text` 恒为空,
    // 不把它们列进来会被整批筛掉(那条注释里记着这个坑)。
    if (line.text || line.images?.length || line.tool || line.todos?.length) out.push(line)
  }
  return out.length > cap ? out.slice(out.length - cap) : out
}
