/**
 * 后台任务回报(`<task-notification>`)—— 解析 + 人话标题。
 *
 * 这是 CLI 在后台命令 / 子代理 / Workflow / Monitor 跑完或有动静时,塞回会话里**叫醒她**的那段 XML。
 * 它有两种到达方式(2026-12-10 用真 SDK 实测,探针见 设计文档 的结论):
 *
 *  - **唤醒型**(她空闲时到):jsonl 里是一条 `type:user` 行,带 `origin.kind === 'task-notification'`。
 *    ⚠️ 实时流里**没有**对应的 user 消息(连 replay 都没有);Monitor 事件甚至连 `system/task_notification`
 *    都不发 —— 所以实时那边只能回头读 jsonl 新增的行(见 main/bg-note-live.ts)。
 *  - **插队型**(她正忙时到):jsonl 里是一条 `attachment`,`type:'queued_command'`、`commandMode:'task-notification'`,
 *    落在当时那次工具结果之后;实时流里是一条 `user` replay,带同样的 `origin`。
 *
 * 两条路(实时 / 历史)都走这里的 `parseTaskNotification`,产出同一个 `BgNote` 形状,渲染只有一份 ——
 * 这是「实时和历史看到的一样」的全部保证。
 *
 * ⚠️ 别拿 `system/task_notification` 当"她收到了回报"的信号:前台跑得久的 Bash 也会发它(summary 是
 *    命令描述本身,没有 `Background command` 前缀),而模型根本没收到任何东西。
 */

/** 一条回报。字段名对着 XML 的标签,缺席就是那段 XML 里没有。 */
export interface BgNote {
  /** `<task-id>`;遗留汇总那种一段里有好几个 id,用 `, ` 拼起来。 */
  taskId: string
  /** `<tool-use-id>`:发起它的那次工具调用 —— 「跳到发起处」靠它找卡。 */
  toolUseId?: string
  /** `<status>`:completed / failed / killed / stopped;Monitor 事件没有。 */
  status?: string
  /** `<summary>` 原文(英文)。标题从它翻,翻不出来就原样显示。 */
  summary: string
  outputFile?: string
  /** `<note>`:CLI 给模型的附言(英文)。 */
  note?: string
  /** `<result>`:子代理 / Workflow 的返回值,可能很长 —— 超过 `BG_NOTE_RESULT_MAX` 截断。 */
  result?: string
  /** 截断前的 `result` 字数(没截就缺席)。 */
  resultLen?: number
  /** `<event>`:Monitor 事件的正文。 */
  event?: string
  /** `<failures>`:Workflow 里失败的那几个子代理。 */
  failures?: string
  usage?: { tokens?: number; toolUses?: number; durationMs?: number }
  /** 这条回报落进会话的时刻(jsonl 那一行的 timestamp / 实时到达的时刻),epoch ms。 */
  at?: number
}

/** `result` 的封顶。它要过 IPC、进持久化的聊天记录,Workflow 的返回值见过几十 K 的。 */
export const BG_NOTE_RESULT_MAX = 4000

const OPEN = '<task-notification>'

/** 这段文字是不是(以)一段 task-notification(开头)—— 给没有 `origin` 字段的老版本 CLI 写的行兜底。 */
export function isTaskNotificationText(text: string): boolean {
  return text.trimStart().startsWith(OPEN)
}

function tag(block: string, name: string): string | undefined {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(block)
  if (!m) return undefined
  const v = m[1].trim()
  return v ? v : undefined
}

function tagAll(block: string, name: string): string[] {
  const out: string[] = []
  const re = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'g')
  for (let m = re.exec(block); m; m = re.exec(block)) if (m[1].trim()) out.push(m[1].trim())
  return out
}

function num(s: string | undefined): number | undefined {
  if (s == null) return undefined
  const n = Number(s)
  return Number.isFinite(n) ? n : undefined
}

/**
 * 一段文字 → 其中每个 `<task-notification>` 块各一条 `BgNote`。认不出任何块 ⇒ `[]`(调用方据此
 * 退回原来的处理,不吞内容)。实测本机 458 条里每条只有一块,这里仍按多块写,不赌。
 */
export function parseTaskNotification(text: string, at?: number): BgNote[] {
  const out: BgNote[] = []
  const re = /<task-notification>([\s\S]*?)<\/task-notification>/g
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const b = m[1]
    // 遗留汇总里有一个 `__orphan_summary__:shell` 的内部扫描标记 —— CLI 自己说了它不是任务。
    const ids = tagAll(b, 'task-id').filter((id) => !id.startsWith('__orphan_summary'))
    const summary = tag(b, 'summary') ?? ''
    if (!ids.length && !summary) continue
    const rawResult = tag(b, 'result')
    const usageBlock = tag(b, 'usage')
    const usage = usageBlock
      ? {
          tokens: num(tag(usageBlock, 'total_tokens') ?? tag(usageBlock, 'subagent_tokens')),
          toolUses: num(tag(usageBlock, 'tool_uses')),
          durationMs: num(tag(usageBlock, 'duration_ms'))
        }
      : undefined
    const note: BgNote = { taskId: ids.join(', '), summary }
    const put = <K extends keyof BgNote>(k: K, v: BgNote[K] | undefined): void => {
      if (v !== undefined) note[k] = v
    }
    put('toolUseId', tag(b, 'tool-use-id'))
    put('status', tag(b, 'status'))
    put('outputFile', tag(b, 'output-file'))
    put('note', tag(b, 'note'))
    if (rawResult) {
      if (rawResult.length > BG_NOTE_RESULT_MAX) {
        note.result = rawResult.slice(0, BG_NOTE_RESULT_MAX)
        note.resultLen = rawResult.length
      } else note.result = rawResult
    }
    put('event', tag(b, 'event'))
    put('failures', tag(b, 'failures'))
    if (usage && (usage.tokens != null || usage.toolUses != null || usage.durationMs != null)) {
      note.usage = Object.fromEntries(Object.entries(usage).filter(([, v]) => v != null)) as BgNote['usage']
    }
    put('at', at)
    out.push(note)
  }
  return out
}

/** 状态色:完成=ok、被停 / 超时=stop、失败=err、Monitor 事件=ev。 */
export type BgTone = 'ok' | 'stop' | 'err' | 'ev'

const TONE_RANK: Record<BgTone, number> = { err: 3, stop: 2, ev: 1, ok: 0 }

/** 合并成一枚标签时,铃铛取最"要紧"的那个颜色(有一件失败就是红的)。 */
export function worstTone(tones: readonly BgTone[]): BgTone {
  let w: BgTone = 'ok'
  for (const t of tones) if (TONE_RANK[t] > TONE_RANK[w]) w = t
  return w
}

export interface BgNoteView {
  tone: BgTone
  /** 「后台命令完成」「子代理失败」「监视器事件」……;认不出句式时按 status 退成「后台任务完成」这类。 */
  title: string
  /** 那件事的描述(summary 里引号括起来的那段);认不出句式时就是 summary 原文。 */
  what: string
  /** 一行小字的各段:exit 码、用量、时长。 */
  meta: string[]
}

type Subject = 'cmd' | 'agent' | 'workflow' | 'monitor' | 'remote'

const SUBJECT_LABEL: Record<Subject, string> = {
  cmd: '后台命令',
  agent: '子代理',
  workflow: '工作流',
  monitor: '监视器',
  remote: '远程任务'
}

// summary 的句式抠自 CLI 二进制(2.1.308):`Background command "X" completed (exit code 0)`、
// `… failed with exit code N`、`… was stopped after reaching its background time limit`、
// `Agent "X" finished`、`Dynamic workflow "X" completed` / `failed: …`、`Monitor "X" stream ended`、
// `Monitor event: "X"`、`Remote task "X" completed successfully`。描述里本身可能带引号,所以描述
// 的结尾认的是「引号 + 空格 + 已知的动词」,不是第一个引号。
const SUBJECT_RE =
  /^(Background command|Background agent|Agent|Dynamic workflow|Monitor|Remote task) "([\s\S]+?)"(?=(?:,| )(?:completed|failed|was|finished|stream|ended|script|stopped|is|could|which)\b|$)/

/** 毫秒 → 「4 分 12 秒」/「38 秒」/「1 小时 15 分」。 */
export function fmtSpan(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 ? `${m} 分 ${s % 60} 秒` : `${m} 分`
  const h = Math.floor(m / 60)
  return m % 60 ? `${h} 小时 ${m % 60} 分` : `${h} 小时`
}

function fmtTok(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`
  return `${(n / 1_000_000).toFixed(1)}M`
}

/** 一条回报 → 标签和浮层上那几段人话。纯函数,实时和历史共用。 */
export function describeBgNote(n: BgNote): BgNoteView {
  const s = n.summary.trim()
  const meta: string[] = []
  const exit = /exit code (\d+)/.exec(s)
  if (exit) meta.push(`exit ${exit[1]}`)
  if (n.usage?.toolUses != null) meta.push(`${n.usage.toolUses} 次工具`)
  if (n.usage?.tokens != null) meta.push(`${fmtTok(n.usage.tokens)} tokens`)
  if (n.usage?.durationMs != null) meta.push(fmtSpan(n.usage.durationMs))

  // 遗留汇总:上一个会话结束时还没跑完的那些,CLI 统一标成 stopped。
  if (/didn't finish before the previous session ended/.test(s)) {
    const many = /^(\d+) background/.exec(s)
    return { tone: 'stop', title: '遗留任务已标记停止', what: many ? `上次会话结束时还有 ${many[1]} 件没跑完` : '上次会话结束时还没跑完', meta }
  }
  const ev = /^Monitor event: "([\s\S]+)"$/.exec(s)
  if (ev) return { tone: 'ev', title: '监视器事件', what: ev[1], meta }

  const m = SUBJECT_RE.exec(s)
  const subject: Subject | null = m
    ? m[1] === 'Background command'
      ? 'cmd'
      : m[1] === 'Dynamic workflow'
        ? 'workflow'
        : m[1] === 'Monitor'
          ? 'monitor'
          : m[1] === 'Remote task'
            ? 'remote'
            : 'agent'
    : null
  const what = m ? m[2] : s
  const label = subject ? SUBJECT_LABEL[subject] : '后台任务'
  const st = n.status
  if (st === 'failed' || (exit && exit[1] !== '0')) return { tone: 'err', title: `${label}失败`, what, meta }
  if (st === 'killed' || st === 'stopped') {
    const why = /background time limit/.test(s) ? '超时被停' : /low on memory/.test(s) ? '因内存不足被停' : '已停止'
    return { tone: 'stop', title: `${label}${why}`, what, meta }
  }
  if (st === 'completed') {
    if (subject === 'monitor') {
      return /without producing output/.test(s)
        ? { tone: 'stop', title: '监视器结束(没有输出)', what, meta }
        : { tone: 'ok', title: '监视器结束', what, meta }
    }
    return { tone: 'ok', title: `${label}完成`, what, meta }
  }
  // 没有 status、又不是认得的句式:不猜,标题只说「有回报」,描述原样给英文。
  return { tone: subject ? 'ok' : 'ev', title: `${label}回报`, what, meta }
}

/**
 * 盘上 / 线上来的 `notes` 一律不可信(旧日志、跨版本、手写种子)—— 只留形状对得上的。
 * 必填的两个字段(`taskId`、`summary`)缺了就整条不要;可选字段类型不对就丢那一格。
 */
export function coerceBgNotes(raw: unknown): BgNote[] {
  if (!Array.isArray(raw)) return []
  const out: BgNote[] = []
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue
    const o = r as Record<string, unknown>
    if (typeof o['taskId'] !== 'string' || typeof o['summary'] !== 'string') continue
    const n: BgNote = { taskId: o['taskId'], summary: o['summary'] }
    for (const k of ['toolUseId', 'status', 'outputFile', 'note', 'result', 'event', 'failures'] as const) {
      if (typeof o[k] === 'string') n[k] = o[k] as string
    }
    if (typeof o['resultLen'] === 'number') n.resultLen = o['resultLen']
    if (typeof o['at'] === 'number') n.at = o['at']
    const u = o['usage']
    if (u && typeof u === 'object') {
      const uu = u as Record<string, unknown>
      const usage: NonNullable<BgNote['usage']> = {}
      if (typeof uu['tokens'] === 'number') usage.tokens = uu['tokens']
      if (typeof uu['toolUses'] === 'number') usage.toolUses = uu['toolUses']
      if (typeof uu['durationMs'] === 'number') usage.durationMs = uu['durationMs']
      if (Object.keys(usage).length) n.usage = usage
    }
    out.push(n)
  }
  return out
}

function titleCounts(views: readonly BgNoteView[]): string {
  const counts = new Map<string, number>()
  for (const v of views) counts.set(v.title, (counts.get(v.title) ?? 0) + 1)
  return [...counts].map(([t, c]) => (c > 1 ? `${t} ×${c}` : t)).join('、')
}

/**
 * 桌面铃铛标签上那一行字 + 铃铛颜色。
 *  · 一条:「后台命令完成 · Poll regression run」
 *  · 几条同一种:「监视器事件 ×2 · layer 7/9 done」(描述取最后一条 —— 最新的进度)
 *  · 混着的:「3 条后台回报 · 后台命令完成 ×2、监视器事件」
 */
export function bgNoteChip(notes: readonly BgNote[]): { tone: BgTone; text: string } {
  const views = notes.map(describeBgNote)
  const tone = worstTone(views.map((v) => v.tone))
  if (views.length <= 1) return { tone, text: views[0] ? `${views[0].title} · ${views[0].what}` : '后台回报' }
  const last = views[views.length - 1]
  if (views.every((v) => v.title === last.title)) return { tone, text: `${last.title} ×${views.length} · ${last.what}` }
  return { tone, text: `${views.length} 条后台回报 · ${titleCounts(views)}` }
}

/**
 * 手机时间线上的那一行(一枚铃铛 = 一行,哪怕合并了好几条 —— chat-lines 的「一条条目最多折
 * 一行」不变式靠它)。`detail` 是逐条展开的明细,折在「详情」里。
 */
export function bgNotePhoneLine(notes: readonly BgNote[]): { text: string; detail: string } | null {
  if (!notes.length) return null
  const views = notes.map(describeBgNote)
  let text: string
  if (views.length === 1) {
    text = `🔔 ${views[0].title} · ${views[0].what}`
  } else {
    // 同标题的数一下:「🔔 3 条后台回报 · 后台命令完成 ×2、监视器事件」
    text = `🔔 ${views.length} 条后台回报 · ${titleCounts(views)}`
  }
  const detail = views.map((v) => [v.title, v.what, ...v.meta].join(' · ')).join('\n')
  return { text, detail }
}
