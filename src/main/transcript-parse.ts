// ─────────────────────────────────────────────────────────────────────────────
// 把一份 CLI 的会话 JSONL 摊成可读的 `TranscriptItem[]` —— 控制面和执行节点**共用同一份**。
// ─────────────────────────────────────────────────────────────────────────────
//
// 这段代码本来长在 `transcript.ts` 里。搬出来的唯一理由和 `transcript-dir.ts` 一样:
// **节点侧也要用它**。一段会话的 JSONL 落在跑它的那台机器上,所以远程项目的历史正文
// 只能在 VM 里读、在 VM 里 parse,再把结果经隧道送回来(`sessions.transcript`)。
// 而 `transcript.ts` 一路 import 到 `./images`(Electron 的 `app.getPath`),那个进不了节点 bundle。
//
// ── 为什么图片是**注入**进来的 ────────────────────────────────────────────────
// `saveImageBytes` 是 Electron 侧的东西(边车库在 userData 下),它不能进这个文件。于是
// 「把内联 base64 落成边车引用」变成一个可选回调:
//   · 控制面调用时传它 ⇒ 历史里的图和实时会话走**同一条**路(缩略图/灯箱现成);
//   · 节点侧不传 ⇒ 那些图退回「🖼 ×N」占位(`images: N`)。
// 后者是**看得见的**降级(屏幕上少了图,眼睛立刻发现),而不是静默少几轮对话 —— 这个取舍
// 是刻意的:remote 那条路上真正不能丢的是**文本**。
//
// 本文件只许依赖类型 + `./agent-translate`(它自己也在节点 bundle 里,见那份文件顶注)
// + `../shared/bg-note`(纯字符串函数,零依赖)。
// ⚠️ 一行 `node:fs` 都不许有:读文件是调用方的事,parse 只吃字符串。

import type { ImageRef, TodoItem, TranscriptItem } from '../shared/agent'
import type { BgNotePlace } from '../shared/agent-events'
import { type BgNote, isTaskNotificationText, parseTaskNotification } from '../shared/bg-note'
import { isBlankText } from './agent-helpers'
import { fileChangeFor, foldTaskResult, foldTaskUse, isTaskTool, taskAccumToTodos, type TaskFoldState } from './agent-translate'

/** 一条工具输出最多留多少字 —— 一次 `cat` 出来的 300KB 不该整份进 IPC/隧道。 */
const MAX_OUTPUT = 4000

/**
 * 「把这张内联图存下来」的注入口。回 `null` = 存不下(格式不认 / 太大),调用方据此退回占位。
 * 控制面传的是 `saveImageBytes`;节点侧不传。
 */
export type SaveImage = (bytes: Buffer, mediaType: string) => ImageRef | null

/** Slash-command echoes / local-command stdout are CLI plumbing, not real user turns. */
function isCommandNoise(text: string): boolean {
  const t = text.trimStart()
  return t.startsWith('<command-') || t.startsWith('<local-command')
}

/** tool_result.content is a string or an array of text/other blocks — pull readable text. */
function extractResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === 'object' && (b as { type?: string }).type === 'text' ? String((b as { text?: string }).text ?? '') : ''))
      .join('')
  }
  return ''
}

/** Push a checklist snapshot, collapsing into the previous one if it's still the tail item
 *  (mirrors the live view's consecutive-todos collapse — one updating panel, not a stack
 *  of near-duplicates). */
function pushTodos(items: TranscriptItem[], todos: TodoItem[]): void {
  const last = items[items.length - 1]
  if (last && last.kind === 'todos') last.todos = todos
  else items.push({ kind: 'todos', todos })
}

/** A short VS Code-style arg digest after the tool name (best-effort, mirrors the live view). */
function summarizeArgs(name: string, input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined
  const o = input as Record<string, unknown>
  const base = (p: unknown): string => (typeof p === 'string' ? p.split('/').pop() || p : '')
  if (name === 'Bash' && typeof o['command'] === 'string') return (o['command'] as string).replace(/\s+/g, ' ').slice(0, 80)
  if (typeof o['file_path'] === 'string') return base(o['file_path'])
  if (typeof o['path'] === 'string') return base(o['path'])
  if (typeof o['pattern'] === 'string') return String(o['pattern']).slice(0, 60)
  if (typeof o['url'] === 'string') return String(o['url']).slice(0, 60)
  return undefined
}

/**
 * 一条 user 行带的图 → 内容寻址边车库里的引用。
 *
 * JSONL 里的 image 块是**内联 base64**(实测:`source.type='base64'` + `media_type` +
 * `data`),所以这里能拿到真图,不用去猜。走注入进来的 `saveImage` 是为了和实时会话持久化
 * 之后走的是**同一条**路:渲染层拿 `{mediaType,id}` 经 `selena-img://` 取图,现成的缩略图和
 * 灯箱直接就有。内容寻址 ⇒ 同一张图恢复十次也只落一份盘;`gcImages` 事后清掉没人引用的
 * 那些,下次恢复会照原样写回来(id 是内容的 sha256)。
 *
 * ⚠️ 刻意**不**把 base64 回传给渲染层:一条会话的图加起来能有好几 MB,那要整份过一次
 *    IPC 结构化克隆、再常驻在 React state 里。
 */
function imageRefsFrom(blocks: ReadonlyArray<Record<string, unknown>>, saveImage: SaveImage): ImageRef[] {
  const out: ImageRef[] = []
  for (const b of blocks) {
    if (b['type'] !== 'image') continue
    const src = b['source']
    if (!src || typeof src !== 'object') continue
    const { media_type: mediaType, data } = src as { media_type?: unknown; data?: unknown }
    if (typeof mediaType !== 'string' || typeof data !== 'string' || !data) continue
    let buf: Buffer
    try {
      buf = Buffer.from(data, 'base64')
    } catch {
      continue
    }
    // saveImage 自己把关格式与大小;存不下就跳过这一张(调用方据此退回「🖼 ×N」占位)。
    const ref = saveImage(buf, mediaType)
    if (ref) out.push(ref)
  }
  return out
}

/**
 * 哪些 user uuid 是**真的**能回退到的检查点。
 *
 * 地面真相是 `file-history-snapshot` 行:它的 `messageId` 就是那条 user 行的 `uuid`
 * (实测对得上),CLI 正是按它建文件备份的。而一条会话里的 user 行远不止真提问 ——
 * 还有 task-notification、compact 续接的那一大段、`[Request interrupted by user]`,
 * 那些没有快照、`rewindFiles` 也认不了。
 *
 * ⚠️ 快照行出现在对应的 user 行**之后**,所以这份集合只能先单独扫一遍再回头用 ——
 *    别想着在主循环里边走边判。
 */
function checkpointUuids(lines: readonly string[]): Set<string> {
  const out = new Set<string>()
  for (const line of lines) {
    // 便宜的预筛:2MB 的 jsonl 里这种行只有个位数,不值得每行都 JSON.parse 一遍。
    if (!line.includes('"file-history-snapshot"')) continue
    try {
      const o = JSON.parse(line) as { type?: unknown; messageId?: unknown }
      if (o.type === 'file-history-snapshot' && typeof o.messageId === 'string') out.add(o.messageId)
    } catch {
      /* 坏行照旧跳过 */
    }
  }
  return out
}

/**
 * 一份 JSONL 原文 → 截至文件末尾的**步骤清单累加态**(TaskCreate / TaskUpdate 折叠完的结果)。
 *
 * 给 resume 用:CLI 自己的任务表跨 resume 活着(ids 接着用),而我们实时那份累加器
 * (agent.ts / headless-query-driver.ts 的 `tasks`)是跟着会话对象新建的空数组。不拿历史垫底,
 * 恢复后第一条 `TaskUpdate {taskId:'1'}` 就找不到人,只能合成一条「任务 1」占位 ——
 * 用户 2026-11-11 截图里整张清单变成「任务 1 / 任务 2 / 任务 3」就是这个。
 *
 * 只认主线上的消息:`isSidechain`(子代理)那几行跳过,和实时那边丢掉带 `parent_tool_use_id`
 * 的消息同一个口径。结果没回来的 TaskCreate(进程正好死在那一刻)留在 `pendingCreates` 里不要 ——
 * 它的 id 永远等不到了,带进新会话只是一条永不兑现的挂账。
 *
 * ⚠️ **分叉出来的那段历史不算**(带 `forkedFrom` 的行)。CLI 的任务表按会话 id 分目录
 *    (`~/.claude/tasks/<sessionId>/`),而 SDK 的 `forkSession` 只抄 JSONL、不抄任务表
 *    (2026-11-11 读 sdk.mjs 核实:抄过来的每一行换上新 sessionId 并打 `forkedFrom`)——
 *    分叉后 CLI 那边是一张空表,编号从 #1 重来。拿抄过来的 TaskCreate 垫底,新会话第一条
 *    「Task #1 created」就会和旧的 #1 撞号,之后的 TaskUpdate 全落在旧任务上。
 */
export function replayTaskState(raw: string): TaskFoldState {
  const state: TaskFoldState = { tasks: [], pendingCreates: new Map() }
  for (const line of raw.split('\n')) {
    // 便宜的预筛:绝大多数行和任务工具无关,不值得 JSON.parse。TaskCreate 的结果行里
    // 没有工具名,只有 tool_use_id —— 所以有挂账时 tool_result 行也得进来。
    if (!line.includes('"Task') && !(state.pendingCreates.size && line.includes('tool_result'))) continue
    let o: Record<string, unknown>
    try {
      o = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    if (o['isSidechain'] || o['forkedFrom']) continue
    const content = (o['message'] as { content?: unknown } | undefined)?.content
    if (!Array.isArray(content)) continue
    for (const b of content as Array<Record<string, unknown>>) {
      if (!b || typeof b !== 'object') continue
      if (o['type'] === 'assistant' && b['type'] === 'tool_use') {
        const name = String(b['name'] ?? '')
        if (!isTaskTool(name)) continue
        const input = (b['input'] && typeof b['input'] === 'object' ? b['input'] : {}) as Record<string, unknown>
        foldTaskUse(state, String(b['id'] ?? ''), name, input)
      } else if (o['type'] === 'user' && b['type'] === 'tool_result') {
        const id = String(b['tool_use_id'] ?? '')
        if (state.pendingCreates.has(id)) foldTaskResult(state, id, extractResultText(b['content']))
      }
    }
  }
  state.pendingCreates.clear()
  return state
}

/**
 * 一份 JSONL 原文 → 可读的 `TranscriptItem[]`。
 *
 * 尽力而为的防御式 parser:任何一行不认识就跳过,**永不抛** —— 目标是"够读的复现",不是
 * 字节级重放。传 `saveImage` 才会把提问里的图真取出来(见文件头那段取舍)。
 */
export function parseTranscript(raw: string, opts: { saveImage?: SaveImage } = {}): TranscriptItem[] {
  const items: TranscriptItem[] = []
  const toolIndex = new Map<string, number>() // tool_use_id → items[] index (to attach output)
  // Q1 (task family): accumulated across the whole replay so a TaskUpdate anywhere in the
  // file can find the TaskCreate it refers to, same as the live `ctx` in agent-translate.ts.
  const taskState: TaskFoldState = { tasks: [], pendingCreates: new Map() }
  const lines = raw.split('\n')
  const rewindable = checkpointUuids(lines)

  // 每行自带 `timestamp`(ISO)。这一行新推进 items 的条目盖上它 —— 在**下一行开始时**结算,
  // 因为下面每个分支都是 `continue` 出去的,没有一个统一的行尾。已有 `at` 的不动。
  let stampFrom = 0
  let stampAt: number | undefined
  const flushStamp = (): void => {
    if (stampAt != null) for (let k = stampFrom; k < items.length; k++) if (items[k].at == null) items[k].at = stampAt
    stampFrom = items.length
    stampAt = undefined
  }

  for (const line of lines) {
    flushStamp()
    if (!line.trim()) continue
    let o: Record<string, unknown>
    try {
      o = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    stampAt = lineTime(o['timestamp'])
    const type = o['type']
    const msg = o['message'] as { content?: unknown } | undefined

    if (type === 'user') {
      if (o['isMeta'] || o['isSidechain']) continue // meta prompts / subagent chatter
      // S6 的回退目标。只给**有快照**的那些提问(见 checkpointUuids)—— 会话导航条上的
      // ↩ 和 ✎ 两颗都以它为门槛,给错等于摆两颗点下去必失败的按钮。
      const uuid = o['uuid']
      const rw = typeof uuid === 'string' && rewindable.has(uuid) ? { rewindUuid: uuid } : {}
      const content = msg?.content
      // 唤醒型后台回报:不是她的提问,是叫醒她的那段 XML(见 shared/bg-note.ts)。认 `origin` 为主,
      // 老 CLI 写的行没有它,退回认正文开头。一块都解析不出来就照旧当提问 —— 不吞内容。
      const ntext = notificationText(o, content)
      if (ntext != null) {
        const notes = parseTaskNotification(ntext, stampAt)
        if (notes.length) {
          pushBgNote(items, 'wake', notes)
          continue
        }
      }
      if (typeof content === 'string') {
        if (content.trim() && !isCommandNoise(content)) items.push({ kind: 'user', text: content.trim(), ...rw })
        continue
      }
      if (!Array.isArray(content)) continue
      // A user line carrying tool_result blocks is a tool OUTPUT, not a user turn.
      const results = content.filter((b) => b && typeof b === 'object' && (b as { type?: string }).type === 'tool_result')
      if (results.length) {
        for (const r of results as Array<Record<string, unknown>>) {
          const toolUseId = String(r['tool_use_id'])
          // Q1 (task family): a TaskCreate resolved — claim its result before the
          // toolIndex fallback (task-family tool_use never registers there).
          if (taskState.pendingCreates.has(toolUseId)) {
            if (foldTaskResult(taskState, toolUseId, extractResultText(r['content']))) pushTodos(items, taskAccumToTodos(taskState.tasks))
            continue
          }
          const idx = toolIndex.get(toolUseId)
          if (idx == null) continue
          const it = items[idx]
          if (it && it.kind === 'tool') {
            const text = extractResultText(r['content']).trim()
            if (text) it.output = text.slice(0, MAX_OUTPUT)
            if (r['is_error']) it.isError = true
          }
        }
        continue
      }
      let text = ''
      let images = 0
      for (const b of content as Array<Record<string, unknown>>) {
        if (b['type'] === 'text') text += String(b['text'] ?? '')
        else if (b['type'] === 'image') images++
      }
      if (!(text.trim() && !isCommandNoise(text)) && !images) continue
      // 图取到了就给引用,渲染层画真的缩略图;一张都没取到(没传 saveImage、或格式/大小
      // 被它拒了)才退回「🖼 ×N」占位 —— 两个字段刻意不同时给。
      const refs = images && opts.saveImage ? imageRefsFrom(content as Array<Record<string, unknown>>, opts.saveImage) : []
      items.push({
        kind: 'user',
        text: text.trim(),
        ...rw,
        ...(refs.length ? { imageData: refs } : images ? { images } : {})
      })
      continue
    }

    if (type === 'assistant') {
      const content = msg?.content
      if (typeof content === 'string') {
        if (!isBlankText(content)) items.push({ kind: 'assistant', text: content.trim() })
        continue
      }
      if (!Array.isArray(content)) continue
      for (const b of content as Array<Record<string, unknown>>) {
        const bt = b['type']
        if (bt === 'text' && !isBlankText(String(b['text'] ?? ''))) items.push({ kind: 'assistant', text: String(b['text']) })
        else if (bt === 'thinking' && String(b['thinking'] ?? '').trim()) items.push({ kind: 'thinking', text: String(b['thinking']) })
        else if (bt === 'tool_use') {
          const name = String(b['name'] ?? 'tool')
          const id = String(b['id'] ?? '')
          const input = (b['input'] && typeof b['input'] === 'object' ? b['input'] : {}) as Record<string, unknown>
          if (name === 'TodoWrite') {
            // Legacy single-shot checklist tool — superseded by TaskCreate/TaskUpdate/
            // TaskList (below) in the current SDK, kept so older transcripts still replay.
            const rawTodos = input['todos']
            const todos: TodoItem[] = Array.isArray(rawTodos)
              ? (rawTodos as Array<Record<string, unknown>>).map((t) => ({
                  content: String(t['content'] ?? t['text'] ?? ''),
                  status: (t['status'] as TodoItem['status']) ?? 'pending',
                  ...(typeof t['activeForm'] === 'string' ? { activeForm: t['activeForm'] as string } : {})
                }))
              : []
            pushTodos(items, todos)
          } else if (isTaskTool(name)) {
            // Q1 (task family): fold into the same accumulated checklist as the live view
            // (`foldTaskUse` in agent-translate.ts) instead of falling into the generic
            // `else` branch below as a flat per-call tool card.
            if (foldTaskUse(taskState, id, name, input)) pushTodos(items, taskAccumToTodos(taskState.tasks))
          } else {
            // Edit/Write/MultiEdit 的 old→new。**同实时会话用的是同一个函数** —— 于是
            // 历史里也有 diff 卡,而会话导航条上那格 ⛁「这一轮改了什么」才算得出来
            // (`turnChanges` 只认 `tool.change` 和 `checkpoint.files`,而恢复出来的
            // 历史没有后者:见下面那段关于 file-history-snapshot 的账)。
            const change = fileChangeFor(name, input)
            toolIndex.set(id, items.length)
            items.push({
              kind: 'tool',
              toolUseId: id,
              tool: name,
              ...(summarizeArgs(name, input) ? { argSummary: summarizeArgs(name, input) } : {}),
              ...(change ? { change } : {})
            })
          }
        }
      }
      continue
    }

    // 插队型后台回报:她正忙时到的那条,CLI 记成 attachment(`queued_command` + `commandMode:
    // 'task-notification'`),落在当时那次工具结果之后。实测本机 239 条 `prompt` 全是字符串、
    // 没有一条 sidechain。实时那边是同一段 XML 的 replay(agent-translate),两边落点一致。
    if (type === 'attachment') {
      const a = o['attachment'] as { type?: unknown; commandMode?: unknown; prompt?: unknown } | undefined
      if (!o['isSidechain'] && a?.type === 'queued_command' && a.commandMode === 'task-notification' && typeof a.prompt === 'string') {
        const notes = parseTaskNotification(a.prompt, stampAt)
        if (notes.length) pushBgNote(items, 'mid', notes)
      }
      continue
    }
    // Skipped line types: queue-operation, other attachments, system, summary.
    // ⚠️ `queued_command` 的 `commandMode:'prompt'`(她忙时用户又打的那句)目前也在这里被跳过,
    //    而它**多半没有**另一条 user 行承载(2026-12-10 本机统计 256 条里 249 条没有)—— 历史里
    //    这些插话是看不见的。已知缺口,未处理。
    //
    // `file-history-snapshot` 也**不产 item**,只在上面预扫一遍拿 messageId 当"哪条提问
    // 回退得了"的白名单(见 checkpointUuids)。为什么不拿它当实时那样的 `checkpoint` item:
    // 它的 `trackedFileBackups` 是**从会话开头累积到建快照那一刻**的备份集,而且按文件去重
    // (同一个文件在整段会话里只备份最早那一版)。实测同一条会话的四个快照是 0 → 10 → 11 → 12
    // 个文件 —— 那一轮明明改了十几处。所以它既不是「这一轮改了哪些文件」,做差也补不出来
    // (第二次改同一个文件时集合根本不涨)。拿它填 `checkpoint.fileCount` 的话,头几轮的
    // ⛁ 会显示整段会话的文件数 —— 一个看着很确定的假数字,比没有更坏。
    // 这一格的地面真相因此只有工具卡上的 `change`(见上面 fileChangeFor 那段)。
  }
  flushStamp()
  return items
}

/**
 * 这条 user 行是不是一段后台回报 —— 是就回它的正文,不是回 null。
 * 认 `origin.kind`(新 CLI 都带);没有 `origin` 的老行退回认正文开头。
 */
function notificationText(o: Record<string, unknown>, content: unknown): string | null {
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? (content as Array<Record<string, unknown>>).map((b) => (b && b['type'] === 'text' ? String(b['text'] ?? '') : '')).join('')
        : ''
  const origin = o['origin'] as { kind?: unknown } | undefined
  if (origin?.kind === 'task-notification') return text
  return isTaskNotificationText(text) ? text : null
}

/**
 * 推一条后台回报。紧挨着的上一条也是**同一处**的回报 ⇒ 并进去(一枚铃铛 ×N),
 * 实时那边的 reducer 是同一个口径(chat-log.ts)。中间隔了任何东西就不并。
 */
function pushBgNote(items: TranscriptItem[], place: BgNotePlace, notes: BgNote[]): void {
  const last = items[items.length - 1]
  if (last && last.kind === 'bgnote' && last.place === place) last.notes = [...last.notes, ...notes]
  // 时刻取第一条回报那行的 timestamp —— 唤醒那一轮「Selena · 时间」挂在铃铛上,就读它。
  else items.push(notes[0]?.at != null ? { kind: 'bgnote', place, notes, at: notes[0].at } : { kind: 'bgnote', place, notes })
}

/** jsonl 行上的 `timestamp`(ISO 字符串)→ epoch ms;缺席 / 解析不了 ⇒ undefined(不瞎填)。 */
function lineTime(v: unknown): number | undefined {
  if (typeof v !== 'string') return undefined
  const t = Date.parse(v)
  return Number.isFinite(t) ? t : undefined
}
