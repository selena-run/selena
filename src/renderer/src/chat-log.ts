// Pure chat-log data transforms, extracted from App.tsx:
// the streaming-bubble helpers, the AgentEvent→Tab reducer (applyEvent), persistence
// seal/restore round-trip, and small item/tab mappers. No React, no CSS, no App state —
// so they're unit-testable in a node env (see chat-log.test.ts). `readImageFile` uses the
// DOM FileReader but only inside its body, so the module still imports cleanly under node.

import type { Attachment, ChatAttachment, ChatItem, SubtaskView, Tab, UserChatItem } from './chat-types'
import type { AgentEvent, ImageInput, RewindContext, TodoItem, TranscriptItem } from '../../shared/agent'
import type { NewTabStub } from '../../shared/api/agent'
import type { AgentEventStamp } from '../../shared/agent-events'
import type { Line } from '../../shared/chat-lines'
import type { LoadedTab, PersistedTab, TabLogDelta } from '../../shared/store'
import type { TabOptionsPatch } from '../../shared/remote'
import { claimPendingHostRuns, markHostRunDetachedIfAlive } from './host-run-claim'
import { attachTurnSnap } from './turn-snap'

// —— composer file attachments (「+」菜单 / @ 引用) ——

/** A staged attachment → its persisted metadata (drops any inlined content). */
function attachmentMeta(a: Attachment): ChatAttachment {
  return a.kind === 'upload-text'
    ? { kind: 'upload-text', name: a.name, truncated: a.truncated }
    : { kind: a.kind, path: a.path }
}

/** 一条项目内路径 → 附件。文件夹 → project-dir,其余 → project-file。**只此一处**映射
 *  (@ 补全和 helm 的「@ 进对话」都走它)。 */
function pathAttachment(path: string, isDir: boolean): Attachment {
  return isDir ? { kind: 'project-dir', path } : { kind: 'project-file', path }
}

/** Stable identity for dedup / keys (path for project files/dirs, name for uploads).
 *  ⚠️ 文件和文件夹的前缀必须不同:同名的 `src/main` 和 `src/main` 是两回事,共用一个键的话
 *     后附上的那个会把前一个顶掉(chip 少一枚,而且没有任何提示)。 */
function attachmentKey(a: Attachment): string {
  if (a.kind === 'upload-text') return `u:${a.name}`
  return `${a.kind === 'project-dir' ? 'd' : 'p'}:${a.path}`
}

/**
 * Weave attachments into the OUTGOING (wire) message — kept separate from the text shown
 * in the user bubble. Project files are listed by relative path for the agent to Read on
 * demand; uploaded text (outside the sandbox) is inlined in a fenced block. Returns the
 * user's text unchanged when there are no attachments.
 */
function buildWireText(text: string, atts: Attachment[]): string {
  if (atts.length === 0) return text
  const files = atts.filter((a): a is Extract<Attachment, { kind: 'project-file' }> => a.kind === 'project-file')
  const dirs = atts.filter((a): a is Extract<Attachment, { kind: 'project-dir' }> => a.kind === 'project-dir')
  const uploads = atts.filter((a): a is Extract<Attachment, { kind: 'upload-text' }> => a.kind === 'upload-text')
  let out = text.trim()
  if (files.length) {
    out += `${out ? '\n\n' : ''}参考文件（请查看）：\n${files.map((a) => `- ${a.path}`).join('\n')}`
  }
  // 目录**单列一段**,不混进「参考文件」——「请查看」对一个目录是句错话(它得先 LS/Glob),
  // 而把目录混在文件清单里,引擎多半会直接 Read 它然后拿到一个 EISDIR。
  if (dirs.length) {
    out += `${out ? '\n\n' : ''}参考目录（请自行列出其中的文件）：\n${dirs.map((a) => `- ${a.path}/`).join('\n')}`
  }
  for (const u of uploads) {
    const note = u.truncated ? '(内容较长,以下为节选)' : ''
    out += `${out ? '\n\n' : ''}文件「${u.name}」内容${note}：\n\`\`\`\n${u.content}\n\`\`\``
  }
  return out
}

// Unique-per-window id for right-pane tabs (also the native view's key). Module-scoped
// so ids never collide across conversations, which the main-process view map requires.
let rightTabSeq = 0
function nextRightId(): string {
  return `rt-${(rightTabSeq += 1)}`
}

/**
 * ⚠️ **不预先铸预览标签**(I 组,2026-08-18 用户原话:*「常态下不必常驻一个空的预览 tab」*)。
 *
 * 从前这里每建一条会话就铸一个 `kind:'site'` 的空 tab,于是"右侧挂着一个空预览"是**默认
 * 状态**,跟这个项目有没有网页毫无关系。现在改成按需:探到监听端口(terminal.ts 的 URL 扫描)、
 * 点会话里的 localhost 链接(onLocal)、手点标签条上的「+」——这三条路都已经是
 * `existing ?? nextRightId()`,自己会铸。
 */
function emptyTab(id: string, projectId = '', createdAt = new Date().toISOString()): Tab {
  return {
    id,
    projectId,
    title: null,
    items: [],
    perms: [],
    asks: [],
    running: false,
    model: '',
    effort: 'high',
    mode: 'edit',
    usage: null,
    startedAt: null,
    rightTabs: [],
    activeRightId: '',
    plan: null,
    sessionId: null,
    createdAt,
    todos: [],
    turnActivity: {}
  }
}

/**
 * 手机新开的那段落成一条 tab(`agent:tab-created` 广播 / 开窗时 `adoptTabs` 认领,两条路同一份)。
 *
 * `sessionId` / `title`:两种会带。一种是没窗口时跑过的 —— `session` / `title` 事件那会儿没有
 * 渲染层接,main 记在了存根上(phone-tabs.ts);一种是手机上从历史里接回来的(旧记录另外补,
 * 见 useTabs 的 loadTabPast)。sessionId 不落进来的话,
 * 桌面上再说一句就是一段空会话;标题不落的话标签条上永远是「新对话」。
 */
function tabFromStub(stub: NewTabStub): Tab {
  const t = emptyTab(stub.id, stub.projectId, stub.createdAt)
  return {
    ...t,
    ...(stub.sessionId ? { sessionId: stub.sessionId } : {}),
    ...(stub.title ? { title: stub.title } : {}),
    ...(stub.model ? { model: stub.model } : {})
  }
}

/**
 * 开窗 hydrate 时,把手机在**没有窗口**那段时间里攒下的改动盖到刚载入的 tabs 上:
 * 档位(`adoptTabOptions`)和换上的会话 id / 智能标题(`adoptTabMeta`)。只覆盖带了的字段
 * (缺席 = 别动它);不认识的 id 静默丢掉(那条 tab 已经不在了)。
 *
 * 盖的是 `tabs[]` 载入的那批**加上**同一趟认领的存根(`adoptTabs`)—— 手机新开的那段在没窗口时
 * 改过档位,patch 记在档位那份 sidecar 里,只盖 `tabs[]` 的话它就丢了。
 *
 * sessionId 不落进来的话,桌面上再说一句就是一段空会话 —— 那段在没人看着时已经跑过了
 * (main 那半见 phone-tabs.ts 的 noteRemoteTabMeta)。
 */
function applyPhonePatches<T extends Pick<Tab, 'id' | 'model' | 'effort' | 'mode' | 'sessionId' | 'title'>>(
  tabs: T[],
  options: readonly TabOptionsPatch[],
  meta: ReadonlyArray<{ id: string; sessionId?: string; title?: string }>
): T[] {
  if (!options.length && !meta.length) return tabs
  const opt = new Map(options.map((p) => [p.id, p]))
  const met = new Map(meta.map((m) => [m.id, m]))
  return tabs.map((t) => {
    const p = opt.get(t.id)
    const m = met.get(t.id)
    if (!p && !m) return t
    return {
      ...t,
      ...(p?.model !== undefined ? { model: p.model } : {}),
      ...(p?.effort !== undefined ? { effort: p.effort } : {}),
      ...(p?.mode !== undefined ? { mode: p.mode } : {}),
      ...(m?.sessionId ? { sessionId: m.sessionId } : {}),
      ...(m?.title ? { title: m.title } : {})
    }
  })
}

/**
 * 回退 / 分叉打 IPC 时随手带上的那对 `{resume, projectId}` —— 见 `RewindContext`。
 *
 * **无条件带**(活标签也带):主进程有活会话时会忽略它(撤销回退除外,那条不经活会话),没有(历史标签,还没发过话 ⇒
 * `sessions.get(tabId)` 是空的)时才拿它起一个用完就扔的瘦会话。这样渲染层不用去猜
 * "主进程那边到底有没有会话" —— 猜错的代价是一句「这个对话还没有可回退的进度点」的假话,
 * 而进度点其实就在那段会话的 JSONL 里。
 *
 * `sessionId` 为空(全新标签,一句话都没发过)⇒ undefined,那时候确实无处可退。
 */
function rewindCtxFor(tabs: Tab[], tabId: string): RewindContext | undefined {
  const t = tabs.find((x) => x.id === tabId)
  if (!t?.sessionId) return undefined
  return { resume: t.sessionId, ...(t.projectId ? { projectId: t.projectId } : {}) }
}

/** Map a past session's TranscriptItem[] (parsed in main) into live ChatItems, assigning
 *  ids from the shared counter. Used by「继续」to render the prior conversation. */
function transcriptToChatItems(transcript: TranscriptItem[], idCounter: { current: number }): ChatItem[] {
  return transcript.map((ti): ChatItem => {
    const id = idCounter.current++
    const item = transcriptItemToChat(ti, id)
    // jsonl 那一行的时刻(见 TranscriptItem.at)。正文那行是整条消息写完才落的 ⇒ 同时当 endAt。
    if (ti.at == null) return item
    return item.kind === 'assistant' ? { ...item, at: ti.at, endAt: ti.at } : { ...item, at: ti.at }
  })
}

function transcriptItemToChat(ti: TranscriptItem, id: number): ChatItem {
  switch (ti.kind) {
    case 'user':
      return {
        id,
        kind: 'user',
        text: ti.text,
        // 四格里的两颗按钮(↩ 回退 / ✎ 改写)以它为门槛 —— main 只给真能回退的那些提问
        // (有 file-history-snapshot 的),所以这儿不用再筛。
        ...(ti.rewindUuid ? { rewindUuid: ti.rewindUuid } : {}),
        // 图存在边车库里,只有 `{mediaType,id}` —— 和实时会话持久化之后完全同一个形状,
        // 于是缩略图和灯箱走的是同一段渲染代码,没有第二条分支。
        ...(ti.imageData?.length ? { imageData: ti.imageData } : ti.images ? { images: ti.images } : {})
      }
    case 'assistant':
      return { id, kind: 'assistant', text: ti.text }
    case 'thinking':
      return { id, kind: 'thinking', text: ti.text }
    case 'todos':
      return { id, kind: 'todos', todos: ti.todos }
    case 'tool':
      return {
        id,
        kind: 'tool',
        toolUseId: ti.toolUseId,
        tool: ti.tool,
        label: ti.tool,
        done: true,
        ...(ti.argSummary ? { argSummary: ti.argSummary } : {}),
        ...(ti.output ? { output: ti.output } : {}),
        ...(ti.isError ? { isError: true } : {}),
        // Edit/Write/MultiEdit 的 old→new ⇒ 历史里也画 diff 卡,而且 `turnChanges` 靠它
        // 算出会话导航条上那格 ⛁(恢复出来的会话没有 checkpoint item,它是唯一来源)。
        ...(ti.change ? { change: ti.change } : {})
      }
    case 'bgnote':
      return { id, kind: 'bgnote', place: ti.place, notes: ti.notes }
  }
}

const TODO_STATUS = new Set(['pending', 'in_progress', 'completed'])

/**
 * 秘书**权威日志**里的行 → 桌面时间线的条目。
 *
 * 盘上那份存的是 `shared/chat-lines` 的 `Line[]`(手机和 main 共用的那套折叠),不是桌面的
 * `ChatItem[]` —— 两边的折叠器不同,但折的是同一串事件,所以这里是一次**有损但忠实**的搬运:
 * 说过的话、思考、工具卡、清单、每轮的成败都在,丢的只有几样重建不出来的东西,逐条说明:
 *  · **diff 卡**:`ChatItem.change` 要 old/new 两段原文才画得出来,日志里只有压缩过的几行
 *    `-`/`+`(那是给手机画的)。宁可不画,也别拿半份数据拼一张看着像真的的 diff 卡。
 *  · **状态行的级别**:`Line` 只有一个 `note`,warn/error 在折叠那一步就没了 ⇒ 一律按 info
 *    画。历史里的一句黄字变白字,比在这儿瞎猜一个级别强。
 *  · **图**:日志里只有 content-id,`imageSrc` 恰好只认 id(`selena-img://i/<id>`),所以
 *    缩略图和灯箱照常能开 —— `mediaType` 留空(那条路只有 base64 直发才用得上)。
 *
 * 工具卡一律 `done: true`:那些"还在跑"的卡属于上一次运行,进程都换了(同 `coerceTool` 里
 * 那条 ⚠️ 的理由)。
 */
export function linesToChatItems(lines: Line[], idCounter: { current: number }): ChatItem[] {
  const out: ChatItem[] = []
  for (const ln of lines) {
    const id = idCounter.current++
    switch (ln.who) {
      case 'me':
        out.push({
          id,
          kind: 'user',
          text: ln.text,
          ...(ln.images?.length ? { imageData: ln.images.map((iid): ImageInput => ({ mediaType: '', id: iid })) } : {})
        })
        break
      case 'her':
        out.push({ id, kind: 'assistant', text: ln.text })
        break
      case 'think':
        out.push({ id, kind: 'thinking', text: ln.text })
        break
      case 'todos':
        out.push({
          id,
          kind: 'todos',
          todos: (ln.todos ?? []).map(
            (t): TodoItem => ({
              content: t.text,
              status: (TODO_STATUS.has(t.status) ? t.status : 'pending') as TodoItem['status']
            })
          )
        })
        break
      case 'tool': {
        const t = ln.tool
        if (!t) break
        const f = t.files?.[0]
        out.push({
          id,
          kind: 'tool',
          toolUseId: t.id,
          tool: t.name,
          label: t.label || t.name,
          done: true,
          ...(t.brief ? { brief: t.brief } : {}),
          // 命令原文比入参摘要具体,两个都有时让 argSummary 说命令(桌面卡上那一行就是给它的)。
          ...(t.command || t.argSummary ? { argSummary: t.command || t.argSummary } : {}),
          ...(f ? { fileRef: { filePath: f.path, ...(f.startLine ? { startLine: f.startLine } : {}), ...(f.endLine ? { endLine: f.endLine } : {}) } } : {}),
          ...(t.output ? { output: t.output } : {}),
          ...(t.isError ? { isError: true } : {})
        })
        break
      }
      case 'result':
        out.push({ id, kind: 'result', ok: ln.ok !== false, summary: ln.text })
        break
      case 'note':
        out.push({ id, kind: 'notice', level: 'info', text: ln.text })
        break
      case 'meta':
        // 分隔线走 `boundary` 字段认,**不按 text 认** —— 文案改一个字,所有落盘的历史里
        // 那条线就悄悄退化成一行普通状态字,而没有任何地方会报错。
        if (ln.boundary) out.push({ id, kind: 'boundary', mode: ln.boundary })
        else out.push({ id, kind: 'summary', text: ln.text })
        break
    }
  }
  return out
}

/** Seal a streaming bubble. A thinking node gets its「思考了 Ns」duration; its token
 *  count keeps the live-ticked value, falling back to the turn's thinking-token total
 *  minus the node's opening baseline (`thinkingTokens` = tab.usage.thinkingTokens). */
function sealItem(it: ChatItem & { kind: 'assistant' | 'thinking' }, text?: string, thinkingTokens?: number, sourceUuid?: string): ChatItem {
  if (it.kind === 'thinking') {
    const seconds =
      it.startedAt && !it.seconds ? Math.max(1, Math.round((Date.now() - it.startedAt) / 1000)) : it.seconds
    const tokens =
      it.tokens != null
        ? it.tokens
        : it.tokenStart != null && thinkingTokens != null
          ? Math.max(0, thinkingTokens - it.tokenStart)
          : it.tokens
    // thinkSeq 只活在流式期间(B11):封口就摘,不进存盘、不进手机那份。
    const { thinkSeq: _seq, ...rest } = it
    return { ...rest, ...(text != null ? { text } : {}), ...(sourceUuid ? { sourceUuid } : {}), streaming: false, seconds, tokens }
  }
  // 没拿到权威版本就封口 ⇒ 这段正文**只有流式那一份**:SDK 只在一条消息完整时才写 jsonl,
  // 而下一轮的上下文正是从 jsonl 重建的。所以它留在屏幕上、模型却看不见(见 chat-types 上
  // `orphaned` 那段)。判据就是 `text == null` —— 权威版本走的是 `finalizeStream`,必带 text。
  // 空气泡不标:那是一条还没来得及长出字就被封口的壳,标了只是噪音。
  const orphaned = text == null && it.text.trim() !== ''
  return {
    ...it,
    ...(text != null ? { text } : {}),
    ...(sourceUuid ? { sourceUuid } : {}),
    ...(orphaned ? { orphaned: true } : {}),
    streaming: false
  }
}

/** 撤销到一半标签关了 / 应用退了:回来时当成「还能撤销」,不然那颗按钮一直灰着(主进程那边只认第一次,再点无害)。 */
export function undoSettled(it: ChatItem): ChatItem {
  if (it.kind !== 'notice' || !it.undoing) return it
  const { undoing: _u, ...rest } = it
  return rest
}

/** Drop transient `streaming` flags so a persisted/restored bubble doesn't blink a caret. */
function sealLog(items: readonly ChatItem[]): ChatItem[] {
  return items.map((it) => {
    if ((it.kind === 'assistant' || it.kind === 'thinking') && it.streaming) return sealItem(it)
    // User images: persist only content-id refs, dropping the multi-MB base64 that would
    // bloat the conversation log. A restored session re-renders thumbnails/lightbox via
    // the selena-img:// sidecar store. An image whose id hasn't landed yet (images.save
    // still in flight at save time) falls back to the「🖼️ ×N」chip — the count is kept.
    if (it.kind === 'user' && it.imageData) {
      const refs = it.imageData
        .filter((im): im is ImageInput & { id: string } => !!im.id)
        .map((im) => ({ mediaType: im.mediaType, id: im.id }))
      if (refs.length) return { ...it, imageData: refs }
      const { imageData: _drop, ...rest } = it
      return rest
    }
    // 心跳是瞬时的(同 streaming 那批字段)——存盘/读盘都不该带着它:刷新后一张早就 seal 过的
    // 卡片显示"还在跑"是一句假话,下次真的执行才会有新的心跳。
    //
    // `hostRun` 同一档,理由更硬:那一路 pty 的输出活在主进程的终端表里(`finished` 只留最近
    // 20 条),重开窗口之后那个 termId 多半已经不在 —— 存下来就是一块永远黑着的终端接在一张
    // 早就跑完的卡上。卡上真正留得住的是 tail 文本(工具结果,`output` 字段),那份照常存。
    if (it.kind === 'tool' && (it.heartbeat || it.hostRun)) {
      const { heartbeat: _hb, hostRun: _hr, ...rest } = it
      return rest
    }
    return undoSettled(it)
  })
}

/** Coerce the opaque persisted log back into ChatItem[] (defensive — skip malformed). */
function restoreLog(raw: unknown[]): ChatItem[] {
  const out: ChatItem[] = []
  for (const it of raw) if (isRestorableItem(it)) out.push(it as ChatItem)
  // 读回来的工具卡一律 done(B18,2026-11-07):盘上的 done:false 是上一次运行里那次调用,
  // 进程都换了,永远等不来它的 done 事件 —— 留着就是一颗转到下一轮结束(busy:false 那一下)
  // 才停的圈,而下一轮开始后 currentActivity 还会停在它身上报「运行命令…」。封成**普通的
  // done**、不标 isError:同 busy:false 的封法,也同另外两条恢复路径(linesToChatItems、main
  // 的 coerceTool),工具卡没有「中断」这一档显示态,也不知道那次调用到底成没成。
  // ⚠️ 只在**读盘**这一侧封,不放进 sealLog(存盘也走它):盘上那份同时是手机冷底稿
  //    (phone-chat 的 openChat 回退路),存盘那一刻工具确实还在跑,封了手机就看见一张
  //    "跑完了"的卡;`streaming` 在那条路上踩过同一个坑(见 phone-chat.ts 的 reopenTail)。
  return sealLog(out).map((it) => (it.kind === 'tool' && !it.done ? { ...it, done: true } : it))
}

/** 一条盘上的日志条目过得了 restoreLog 的形状检查吗。 */
function isRestorableItem(it: unknown): boolean {
  return (
    !!it &&
    typeof it === 'object' &&
    typeof (it as { id?: unknown }).id === 'number' &&
    typeof (it as { kind?: unknown }).kind === 'string'
  )
}

/**
 * restoreLog 读回来的东西,**再存一遍会不会和盘上那份不一样**。只有两种会:有过不了形状检查、
 * 被丢掉的条目;有没 done 的工具卡(restoreLog 把它封成 done)。别的(streaming / 图片 base64 /
 * 心跳)盘上那份本来就是 sealLog 存的,再封一遍是同一个结果。
 *
 * 给 hydrate 预填 dirtyTabLogs 的 `sent` 用:**不会变**的才算"盘上已经是这一份",第一次保存不重发;
 * 会变的那几个 tab 第一次保存重写一次。⚠️ 没 done 的那种非重写不可 —— 手机读的是盘
 * (phone-chat 的冷底稿),chat-lines.ts 把 `done!==true` 的工具画成"正在跑",不重写就是一张永远
 * 转圈的卡。拆分之前这件事是被"重启后第一次保存整份重写"顺手修掉的。
 *
 * 一趟线性扫描,不 stringify —— 这一步要对全部 tab 的日志跑一遍(他机器上 15MB)。
 */
function restoreRewritesLog(raw: readonly unknown[]): boolean {
  for (const it of raw) {
    if (!isRestorableItem(it)) return true
    const o = it as { kind: string; done?: unknown }
    if (o.kind === 'tool' && o.done !== true) return true
  }
  return false
}

/** Rebuild a live Tab from persisted metadata + chat log. The SDK session also resumes
 *  (sessionId → resume on the next turn) so continued turns keep full context (S1/S2). */
function tabFromPersisted(pt: LoadedTab): Tab {
  // ⚠️ 老存档没有 `createdAt`(这字段加进来之前建的)—— 落到 `''`,**不能**落到
  //    `emptyTab` 的默认值(`new Date().toISOString()`):那样一份三个月前的存档重开一次
  //    就被盖上"刚刚创建"的章,手机端排序会把它当新对话顶到最前面。
  const base = emptyTab(pt.id, pt.projectId ?? '', pt.createdAt ?? '')
  return {
    ...base,
    title: pt.title,
    model: pt.model,
    effort: pt.effort,
    mode: pt.mode,
    sessionId: pt.sessionId,
    items: restoreLog(pt.log),
    ...(pt.acctId ? { acctId: pt.acctId } : {}),
    ...(pt.runtime ? { runtime: pt.runtime } : {}),
    ...(pt.layer ? { layer: pt.layer } : {}),
    ...(pt.fast ? { fast: true } : {}),
    ...(pt.tint !== undefined ? { tint: pt.tint } : {})
  }
}

/** Compose the「本轮小结」line from a per-turn tool tally, e.g. "安装需要的组件 · 修改文件 ×3"(Q2). */
function summarizeActivity(activity: Record<string, number>): string {
  const parts = Object.entries(activity).map(([label, n]) => (n > 1 ? `${label} ×${n}` : label))
  return parts.join(' · ')
}

/** Map a live tab → its persisted shape (metadata only — the chat log goes separately, see dirtyTabLogs). */
function toPersistedTab(t: Tab): PersistedTab {
  return {
    id: t.id,
    projectId: t.projectId,
    title: t.title,
    model: t.model,
    effort: t.effort,
    mode: t.mode,
    sessionId: t.sessionId,
    createdAt: t.createdAt,
    ...(t.acctId ? { acctId: t.acctId } : {}),
    ...(t.runtime ? { runtime: t.runtime } : {}),
    ...(t.layer ? { layer: t.layer } : {}),
    ...(t.fast ? { fast: true } : {}),
    ...(t.tint !== undefined ? { tint: t.tint } : {})
  }
}

/**
 * `store.save` 的第二个参数:**items 换过引用的那几个 tab** 的日志(sealLog 过)。主进程只重写这几个
 * tab 的文件(main/tab-cold.ts)。
 *
 * 为什么:持久化签名里有 activeId,所以每切一次 tab/项目都存一次 —— 以前每次都把全部 tab 的
 * 完整日志 sealLog 一遍、结构化克隆过 IPC(他机器上 71 个 tab、15MB),主进程整段堵住,鼠标键盘
 * 事件跟着排队。一次切换里换过 items 的 tab 通常是 0 个。
 *
 * 判据用**引用**是成立的:items 一律不可变更新(reduceEvent / appendDelta / finalizeStream /
 * stampNewItems 都是先 slice/map 再换;`Tab.items` 是 ReadonlyArray,原地改编译不过),sealLog
 * 又只读 items —— 引用没换,封出来的日志一定一样。
 *
 * `sent` 是调用方跨次保留的「上次发出去(或确认和盘上一致)的那个 items 数组」表,这里就地更新;
 * 已经不在 `tabs` 里的 id 顺手删掉(否则关掉的 tab 的整段聊天一直被这张表攥着)。hydrate 时由
 * 调用方预填(见 restoreRewritesLog),否则重启后第一次保存会把全部日志重发一遍。
 */
function dirtyTabLogs(tabs: readonly Tab[], sent: Map<string, Tab['items']>): TabLogDelta[] {
  const out: TabLogDelta[] = []
  for (const t of tabs) {
    if (sent.get(t.id) === t.items) continue
    out.push({ id: t.id, log: sealLog(t.items) })
    sent.set(t.id, t.items)
  }
  if (sent.size > tabs.length) {
    const live = new Set(tabs.map((t) => t.id))
    for (const id of sent.keys()) if (!live.has(id)) sent.delete(id)
  }
  return out
}

function summarizeTitle(text: string): string {
  const line = text.trim().split('\n')[0] ?? ''
  return line.length > 18 ? `${line.slice(0, 18)}…` : line
}

/** Build an <img> src for a chat image: inline base64 while live, else the sidecar
 *  protocol (restored images carry only a content-id). '' when neither is present. */
function imageSrc(im: ImageInput): string {
  if (im.dataBase64) return `data:${im.mediaType};base64,${im.dataBase64}`
  if (im.id) return `selena-img://i/${im.id}`
  return ''
}

/** Read an image File into an ImageInput (base64, no data: prefix), or null if unsupported. */
function readImageFile(file: File): Promise<ImageInput | null> {
  const ok = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
  if (!ok.includes(file.type)) return Promise.resolve(null)
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => {
      const s = typeof reader.result === 'string' ? reader.result : ''
      const comma = s.indexOf(',')
      resolve(comma >= 0 ? { mediaType: file.type, dataBase64: s.slice(comma + 1) } : null)
    }
    reader.onerror = () => resolve(null)
    reader.readAsDataURL(file)
  })
}

/** Is `url` a localhost http(s) URL (a server the agent may have started)? */
function isLocalhostUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return (
      (u.protocol === 'http:' || u.protocol === 'https:') &&
      (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]')
    )
  } catch {
    return false
  }
}

// —— streaming bubble helpers (C1) ——
// Deltas of one content block arrive contiguously, so an append only has to look at the
// TAIL of the timeline; the authoritative full message later finalizes (and corrects)
// that bubble.

/**
 * 还开着的那个流式气泡在哪 —— 没有就 -1。
 *
 * ⚠️ **不能只看最后一条**。她说到一半你插话时,App.tsx 会乐观地把你那条 user 气泡直接追加
 *    到 items 末尾(见它 `echoId` 那段),于是末尾不再是她那条正在流的正文。只看末尾的后果
 *    2026-09-21 在 一条长会话上真发生了:后续 delta 另起一条,前一条被 `sealStreaming`
 *    封口成 `orphaned` —— 屏幕上同一段话两份,先那份还挂着「只有你看得见」,而那段话**进了
 *    jsonl**(jsonl 那条消息 stop_reason=end_turn,一个字不缺)。**一句假话**。
 *
 * 所以跨过 user 气泡:插话只是排进了队列,这一轮还在往下写,内容块并没有结束。
 * 别跨别的:工具一开就说明那个 text block 到头了(之后的 delta 是新的一段),而 notice
 * 本来就会把气泡封口 —— 两者都该另起一条。
 */
function openStreamAt(items: readonly ChatItem[], kind: 'assistant' | 'thinking'): number {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (!it || it.kind === 'user') continue
    return (it.kind === 'assistant' || it.kind === 'thinking') && it.kind === kind && it.streaming ? i : -1
  }
  return -1
}

/** 还在流的正文 / 思考节点。 */
function isOpenStream(it: ChatItem | undefined): boolean {
  return !!it && (it.kind === 'assistant' || it.kind === 'thinking') && !!it.streaming
}

function appendDelta(tab: Tab, kind: 'assistant' | 'thinking', text: string, id: { current: number }, thinkSeq?: number): Tab {
  const items = tab.items
  const at = openStreamAt(items, kind)
  const open = at >= 0 ? items[at] : undefined
  if (open && (open.kind === 'assistant' || open.kind === 'thinking')) {
    const updated: ChatItem = { ...open, text: open.text + text }
    return { ...tab, items: [...items.slice(0, at), updated, ...items.slice(at + 1)] }
  }
  // A new content block begins. If answer text is starting, reasoning is over — seal any
  // open thinking node into「思考了 Ns」(a request with no real thinking block never gets
  // a thinking-stop, so its early requesting-opened node must seal here).
  const base = kind === 'assistant' ? sealStreaming(tab) : tab
  const fresh: ChatItem =
    kind === 'thinking'
      ? {
          id: id.current++,
          kind,
          text,
          streaming: true,
          startedAt: Date.now(),
          tokenStart: tab.usage?.thinkingTokens ?? 0,
          // 思考块被 notice 之类中途封口、后半截 delta 另起的这个节点,同样认它那次 start 的戳 ——
          // 不然它自己的 stop 找不到它(B11)。
          ...(thinkSeq != null ? { thinkSeq } : {})
        }
      : { id: id.current++, kind, text, streaming: true }
  return { ...base, items: [...base.items, fresh] }
}

function finalizeStream(
  tab: Tab,
  kind: 'assistant' | 'thinking',
  text: string,
  id: { current: number },
  uuid?: string,
  ts?: number
): Tab {
  const items = tab.items
  // 正文的权威版本到了 = 这一段说完了:盖 `endAt`(见 chat-types 上 assistant 那条)。思考不盖。
  const end = kind === 'assistant' && ts != null ? { endAt: ts } : {}
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind !== kind) continue
    if (it.streaming) {
      return { ...tab, items: [...items.slice(0, i), { ...sealItem(it, text, tab.usage?.thinkingTokens, uuid), ...end }, ...items.slice(i + 1)] }
    }
    // 走到这儿 = **最近的同类气泡已经不是 streaming 了**。正常情况下这就是"上一条早就定稿的
    // 话",权威版本该另起一条。但有一种例外必须认出来:这个气泡是被中途插进来的事件
    // (notice / 新 block 起手)抢先封口的,于是刚被打上 `orphaned` —— 而权威版本这不就来了,
    // 那个标此刻已经不成立。认前缀:流式那份必然是权威那份的开头。
    // 不认的后果是屏幕上同一段话两份,而先那份还挂着「只有你看得见」——**一句假话**。
    if (kind === 'assistant' && it.kind === 'assistant' && it.orphaned && it.text && text.startsWith(it.text)) {
      const { orphaned: _stale, ...rest } = it
      return { ...tab, items: [...items.slice(0, i), { ...rest, text, ...(uuid ? { sourceUuid: uuid } : {}), ...end }, ...items.slice(i + 1)] }
    }
    break // 最近的同类气泡帮不上忙 —— 再往前找只会认错更早的一段话
  }
  return { ...tab, items: [...items, { id: id.current++, kind, text, ...(uuid ? { sourceUuid: uuid } : {}), ...end } as ChatItem] }
}

/**
 * 渲染层自己盖过戳的事件:思考三件套(start / delta / stop)可能多带一个 `thinkSeq` ——「这条
 * 属于哪一次 thinking-start」,由下面的 `thinkStamper` 在 App.tsx 实时那条路上盖。
 *
 * ⚠️ 刻意**不**写进 shared/agent-events.ts 的 `AgentEvent`:主进程从不发它、手机端那份
 *    (shared/chat-lines、main/phone-chat、iOS 镜像)也看不见它,它只活在这个窗口里,封口时就
 *    摘掉(sealItem / thinking-stop),不落盘。放进共享契约会让读契约的人以为线上有这个字段、
 *    该在 Swift 那边镜像一份。✗ 第一版就是加在共享契约上的,复核时挪回来(2026-11-07)。
 * 不带戳的 `AgentEvent` 照样是它的一员(可选字段),所以秘书、补齐那几条直接 reduce 的路不用改。
 */
type StampedAgentEvent = AgentEvent & AgentEventStamp & { thinkSeq?: number }

/** 全窗口单调递增 —— 放模块级而不是每个 stamper 一份:订阅 effect 重跑(StrictMode / HMR)
 *  换了一个新 stamper 时,新戳不会和还开着的旧节点上的戳撞号。 */
let thinkSeqNext = 0

/**
 * 实时那条路给思考三件套(start / delta / stop)盖上「属于哪一次 thinking-start」的戳。
 *
 * **必须在事件到达时盖**(App.tsx 的 onEvent 里、MIN_THINK_MS 把 stop 往后压之前):到达
 * 顺序就是主进程发的顺序,stop 在那一刻跟的一定是它自己那次 start。等 stop 被延后、下一个
 * 请求的 start 已经进了 reducer,再去问"最后一个还开着的是谁"就认错人了(B11)。
 *
 * 只认这个窗口亲眼见过 start 的那几条 run;没见过(补齐 backlog 里的 start、秘书那边直接
 * reduce 的)就原样放过 —— reducer 对没戳的 stop 走老规矩(封最后一个还开着的)。
 */
function thinkStamper(): (ev: AgentEvent) => StampedAgentEvent {
  const last = new Map<string, number>()
  return (ev) => {
    if (ev.kind === 'thinking-start') {
      thinkSeqNext += 1
      last.set(ev.runId, thinkSeqNext)
      return { ...ev, thinkSeq: thinkSeqNext }
    }
    if (ev.kind === 'thinking-delta' || ev.kind === 'thinking-stop') {
      const seq = last.get(ev.runId)
      return seq == null ? ev : { ...ev, thinkSeq: seq }
    }
    return ev
  }
}

function sealStreaming(tab: Tab): Tab {
  let changed = false
  const items = tab.items.map((it) => {
    if ((it.kind === 'assistant' || it.kind === 'thinking') && it.streaming) {
      changed = true
      return sealItem(it, undefined, tab.usage?.thinkingTokens)
    }
    return it
  })
  return changed ? { ...tab, items } : tab
}

/**
 * 这条事件是不是「只有正在产出才会出现」的那种 —— 用来把 `running` 抬回来(见 applyEvent)。
 *
 * 判据要**严**:只收 SDK 正在吐字/正在开工具的那几种。`notice`(看门狗、报错)、`title`
 * (一轮结束后才生成)、`usage`(result 帧也带)都不算 —— 它们在一轮**结束之后**也会来,
 * 收了就会把电平错误地点亮。
 */
/**
 * `lastLiveAt` 多久才值得重盖一次。
 *
 * 纯粹是省重渲染的(见 applyEvent)。上限由消费端的窗口定:那头按分钟算,所以这里取几秒都
 * 安全;别往上调到和那个窗口同一个数量级 —— 那就成了精度问题而不是性能问题了。
 */
const LIVE_STAMP_COALESCE_MS = 2000

function meansRunning(ev: AgentEvent): boolean {
  if (ev.kind === 'assistant-delta' || ev.kind === 'thinking-delta' || ev.kind === 'thinking-start') return true
  return ev.kind === 'tool' && ev.status === 'start'
}

/** 这条事件说明"新一轮已经开始了" —— 上一轮之后的那条 `suggestion` 作废(见 applyEvent)。 */
function clearsSuggestion(ev: AgentEvent): boolean {
  return ev.kind === 'user' || (ev.kind === 'busy' && ev.busy) || meansRunning(ev)
}

/**
 * 事件 → 会话状态。**外面包了一层自愈**,内核是 reduceEvent。
 *
 * ⚠️ `busy` 是边沿:一轮开跑发一条 `busy:true`,之后再没有第二条。而有好几条路径会在**一轮
 *    中途**把它清成 false —— 自动压缩上报的 `compact_result:'success'`(agent-translate.ts
 *    那条"安全网"不分手动/自动,而自动压缩就发生在一轮中间)、SDK 的
 *    `session_state_changed: idle`、以及关项目时那次 `running:false` 兜底(App.tsx)。
 *    清掉之后没有任何东西会把它设回来,于是会话还在跑、标签上那枚却停了(2026-08-13 用户
 *    实测截图:正文停在「思考中…」,标签停成一枚不动的月亮)。
 *    所以这里按事件自愈:看见"正在产出"的事件就把电平抬回 true。
 *    ⓘ 上面那张截图里的月亮**今天已经没有了**:它 2026-09-08 就摘了(958bd71),空闲的
 *      `.tab__fav` 09-14 起整个不占位(38097f2,chat-views 的 TabBar)。所以这个病现在更
 *      隐蔽 —— 电平一塌,标签上**什么都不剩**,和一条真闲着的对话长得一模一样。别拿
 *      "有没有看到停住的转圈"去判断它复现没有。
 */
function applyEvent(tab: Tab, ev: StampedAgentEvent, id: { current: number }): Tab {
  const before = id.current
  const reduced = stampNewItems(reduceEvent(tab, ev, id), before, ev.ts)
  // 输入框灰字只对"上一轮刚结束"那一刻有意义 —— 新一轮一有动静就收掉,不然这一轮结束、新建议
  // 还没到(或者 CLI 这轮干脆不发)的那段时间里,上一轮的旧猜测会重新冒出来。
  const next = reduced.suggestion !== undefined && clearsSuggestion(ev) ? { ...reduced, suggestion: undefined } : reduced
  if (!meansRunning(ev)) return next
  // ① 盖一枚「她这会儿在产出」的时刻。**和上面那个电平是两件事**:电平刻意宁可误清(噪音
  //    好过卡死),而这枚时刻只往前走、只有权威收工(`busy:false` 带 `turnEnd`,或报错的
  //    `result`)清得掉 —— 不可逆的动作(关标签时掐不掐
  //    session)只能拿后者当判据,理由写在 chat-types 的 `lastLiveAt` 上。
  //    合并到 LIVE_STAMP_COALESCE_MS 一跳:流式一轮几千条 delta,每条都换一个新 Tab 对象是白
  //    推一次重渲染,而消费端那头的窗口按分钟算,根本不在乎这两秒。
  const now = Date.now()
  const stamp = now - (next.lastLiveAt ?? 0) >= LIVE_STAMP_COALESCE_MS ? { lastLiveAt: now } : null
  // ② 电平的自愈。
  if (next.running) return stamp ? { ...next, ...stamp } : next
  // 计时从「这一轮真正开跑」算起,所以 startedAt 只在压根没有时才补 —— 中途被清掉的那次
  // 电平并不会重置它。
  // 她又在产出了 ⇒ 上一次那个下降沿(整理记忆的收尾)已经翻篇,标撤掉。
  return { ...next, ...stamp, running: true, startedAt: next.startedAt ?? Date.now(), endedByCompact: false }
}

/**
 * 一批事件按到达顺序逐条落到各自的标签上(applyEvent 不幂等,不能分桶、不能换序)。
 * 没有标签认领、或者认领了却什么都没变 ⇒ 返回**原数组**,setTabs 据此跳过这次重渲染。
 */
function applyBatch(tabs: Tab[], batch: readonly StampedAgentEvent[], id: { current: number }): Tab[] {
  let out = tabs
  for (const e of batch) {
    const i = out.findIndex((t) => t.id === e.runId)
    if (i < 0) continue
    const next = applyEvent(out[i], e, id)
    if (next === out[i]) continue
    if (out === tabs) out = tabs.slice()
    out[i] = next
  }
  return out
}

/**
 * 这一条事件新建出来的条目(id ≥ `from`,只可能在末尾)盖上事件的 `ts`。
 *
 * 统一挂在 reducer 外面而不是逐个 case 里写:建条目的地方有十几处(提问、每段正文/思考的第一条
 * delta、工具卡、清单、状态话……),漏一处的表现只是"那种节点上没时间",不报错。
 * 已经有 `at` 的不动(乐观画的提问气泡在发送那一刻就有了)。
 */
function stampNewItems(tab: Tab, from: number, ts: number | undefined): Tab {
  if (ts == null) return tab
  const items = tab.items
  let i = items.length - 1
  while (i >= 0 && items[i].id >= from) i--
  if (i === items.length - 1) return tab
  let changed = false
  const out = items.slice()
  for (let k = i + 1; k < out.length; k++) {
    if (out[k].at == null) {
      out[k] = { ...out[k], at: ts }
      changed = true
    }
  }
  return changed ? { ...tab, items: out } : tab
}

function reduceEvent(tab: Tab, ev: StampedAgentEvent, id: { current: number }): Tab {
  switch (ev.kind) {
    case 'user': {
      // 用户说的一句话。**发的那一端已经乐观画过了** —— 见到同 `echoId` 就跳过,
      // 否则同一句会出现两遍(而这个 reducer 不幂等,重放什么都会多一份)。
      if (ev.echoId && tab.items.some((it) => it.kind === 'user' && it.echoId === ev.echoId)) return tab
      // 有 imageIds 就画真图(手机发来的图走这条路),拿不到 id 时才退回「🖼 ×N」占位 ——
      // 同 linesToChatItems/pushEvent 那条规矩,别让电脑这屏比手机那屏少看见图。
      return {
        ...tab,
        items: [
          ...tab.items,
          {
            id: id.current++,
            kind: 'user',
            text: ev.text,
            ...(ev.imageIds?.length
              ? { imageData: ev.imageIds.map((iid): ImageInput => ({ mediaType: '', id: iid })) }
              : ev.images
                ? { images: ev.images }
                : {})
          }
        ]
      }
    }
    case 'assistant-delta':
      return appendDelta(tab, 'assistant', ev.text, id)
    case 'thinking-delta':
      return appendDelta(tab, 'thinking', ev.text, id, ev.thinkSeq)
    case 'thinking-start': {
      // Open a live「思考中…」node. Fired at status:requesting (~0.3s after each request
      // starts — covers the 3-6s first-byte wait) AND at a real thinking block's
      // content_block_start; the guard collapses the pair into one node.
      // 同 appendDelta:判"还开着没有"要跨过插话那条 user 气泡,不然插话之后会多出一个点。
      const at = openStreamAt(tab.items, 'thinking')
      if (at >= 0) {
        // 并进去的这一下,节点就归**这次** start 了(B11):requesting 那条开的节点,接下来
        // 封它的是真思考块的那条 stop,而那条 stop 带的是真思考块 start 的戳。
        const open = tab.items[at]
        if (ev.thinkSeq == null || open.kind !== 'thinking' || open.thinkSeq === ev.thinkSeq) return tab
        return { ...tab, items: [...tab.items.slice(0, at), { ...open, thinkSeq: ev.thinkSeq }, ...tab.items.slice(at + 1)] }
      }
      const fresh: ChatItem = {
        id: id.current++,
        kind: 'thinking',
        text: '',
        streaming: true,
        startedAt: Date.now(),
        // Baseline: the turn's thinking-token total when this node opened, so the node
        // displays only ITS OWN thinking (delta), not earlier requests' accumulation.
        tokenStart: tab.usage?.thinkingTokens ?? 0,
        ...(ev.thinkSeq != null ? { thinkSeq: ev.thinkSeq } : {})
      }
      return { ...tab, items: [...tab.items, fresh] }
    }
    case 'thinking-stop': {
      // Seal the open thinking node into「思考了 Ns」(content_block_stop). Duration from
      // startedAt; the token count already frozen at its last live value.
      //
      // ⚠️ 带戳(thinkSeq)的 stop **只封戳对得上的那个**,对不上就什么都不做(B11)。实时那条
      //    路上 stop 会被 MIN_THINK_MS 往后压,压到下一个请求的 start 之后才进来是真会发生的
      //    (思考块短 + 工具快,两样加起来不到 800ms)。原先"从后往前封第一个还开着的"就把
      //    **下一个请求**刚开的「思考中…」封成「思考了 1 秒」,它真正的思考块一来又另起一个点。
      //    对不上就不管:它自己那个节点要么已经被别的东西封过了(思考块后面紧跟的不是正文
      //    delta 就是工具 start,两者都走 sealStreaming),要么被同一 run 后来的 start 并进去
      //    接了手(上面那条),归那次 start 的 stop 去封。万一两样都不是,节点也只是多亮到下
      //    一条正文 / 工具 / result —— 那几条都会 sealStreaming,不会一直挂着。
      //    ✗ 弃用的另一种修法:App.tsx 里新 start 一到就把压着的 stop 提前放出来。能挡住这一
      //      格,但"哪个 stop 封哪个节点"仍然靠到达先后去猜,换一条延迟路径就又认错人。
      //    没戳的 stop(秘书那边直接 reduce、补齐 backlog)照旧封最后一个还开着的 —— 那两条路
      //    不延迟投递,先后就是对的。
      const items = tab.items.slice()
      for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i]
        if (it.kind === 'thinking' && it.streaming) {
          if (ev.thinkSeq != null && it.thinkSeq !== ev.thinkSeq) continue
          const seconds = it.startedAt ? Math.max(1, Math.round((Date.now() - it.startedAt) / 1000)) : it.seconds
          const { thinkSeq: _seq, ...rest } = it
          items[i] = { ...rest, streaming: false, seconds }
          return { ...tab, items }
        }
      }
      return tab
    }
    case 'assistant-text':
      return finalizeStream(tab, 'assistant', ev.text, id, ev.uuid, ev.ts)
    case 'thinking':
      return finalizeStream(tab, 'thinking', ev.text, id, ev.uuid)
    case 'usage': {
      const usage = {
        turnTokens: ev.turnTokens,
        thinkingTokens: ev.thinkingTokens,
        sessionTokens: ev.sessionTokens,
        turnCostUsd: ev.turnCostUsd,
        sessionCostUsd: ev.sessionCostUsd,
        // Live frames carry contextTokens once the turn's first main-line request has started
        // (message_start); before that — and on frames from older nodes — it's absent, so keep
        // the last known value and the memory meter (③) doesn't flicker off during a turn.
        contextTokens: ev.contextTokens ?? tab.usage?.contextTokens
      }
      // VS Code-style live thinking counter: while a thinking node is the open tail, tick
      // its token count with each usage frame (the real thinking-token estimate streamed
      // via system/thinking_tokens), minus the node's opening baseline so it shows this
      // node's own thinking only. The value is frozen on seal (thinking-stop).
      // 「开着的那个」同样要跨过插话的 user 气泡(见 openStreamAt),不然你一插话
      // 计数就静静地停在那儿不动了。
      const at = openStreamAt(tab.items, 'thinking')
      const open = at >= 0 ? tab.items[at] : undefined
      if (open && open.kind === 'thinking') {
        const items = tab.items.slice()
        items[at] = { ...open, tokens: Math.max(0, (ev.thinkingTokens ?? 0) - (open.tokenStart ?? 0)) }
        return { ...tab, usage, items }
      }
      return { ...tab, usage }
    }
    case 'todos': {
      // Update the pinned panel AND drop an inline「更新任务清单」block into the
      // timeline (VS Code CC style). Consecutive TodoWrite updates with nothing in
      // between collapse into one block instead of stacking near-identical lists.
      const s = sealStreaming(tab)
      const last = s.items[s.items.length - 1]
      const items =
        last && last.kind === 'todos'
          ? [...s.items.slice(0, -1), { ...last, todos: ev.todos }]
          : [...s.items, { id: id.current++, kind: 'todos' as const, todos: ev.todos }]
      return { ...s, todos: ev.todos, items }
    }
    case 'subtask': {
      // 找**最后一块**子代理面板去合并——不是"最后一个 item"(那是 todos 那条的写法):
      // 一个子代理常常跑好几分钟,期间主线自己也在吐文本/工具卡,面板不该因为中间插了别的
      // 消息就又开一块新的(那样一次子代理任务的进度会被切成好几张互不相干的小面板)。
      // 找不到就在时间线末尾新起一块——第一次收到 subtask 事件时必然是这种情况。
      let idx = -1
      for (let i = tab.items.length - 1; i >= 0; i--) {
        if (tab.items[i].kind === 'subtasks') {
          idx = i
          break
        }
      }
      const prevTasks = idx >= 0 ? (tab.items[idx] as Extract<ChatItem, { kind: 'subtasks' }>).tasks : {}
      const prev = prevTasks[ev.taskId]
      // 逐字段合并,`ev` 里缺席的字段**保留旧值**——四条消息里同一个 task 分好几次带不同的
      // 字段(started 带 description、progress 带 token 数、notification 带 summary),
      // 覆盖式写法会让面板在收到下一条之前先把已经显示的信息闪没。
      const merged: SubtaskView = {
        taskId: ev.taskId,
        description: ev.description ?? prev?.description,
        subagentType: ev.subagentType ?? prev?.subagentType,
        taskType: ev.taskType ?? prev?.taskType,
        workflowName: ev.workflowName ?? prev?.workflowName,
        status: ev.status ?? prev?.status ?? 'pending',
        totalTokens: ev.totalTokens ?? prev?.totalTokens,
        toolUses: ev.toolUses ?? prev?.toolUses,
        durationMs: ev.durationMs ?? prev?.durationMs,
        lastToolName: ev.lastToolName ?? prev?.lastToolName,
        summary: ev.summary ?? prev?.summary,
        error: ev.error ?? prev?.error,
        isBackgrounded: ev.isBackgrounded ?? prev?.isBackgrounded,
        outputFile: ev.outputFile ?? prev?.outputFile,
        skipTranscript: ev.skipTranscript ?? prev?.skipTranscript,
        ambient: ev.ambient ?? prev?.ambient
      }
      const tasks = { ...prevTasks, [ev.taskId]: merged }
      const items =
        idx >= 0
          ? [...tab.items.slice(0, idx), { ...tab.items[idx], tasks }, ...tab.items.slice(idx + 1)]
          : [...tab.items, { id: id.current++, kind: 'subtasks' as const, tasks }]
      // ⚠️ **这里不碰 bgTasks**。后台计数曾经在这儿按 `isBackgrounded + status` 整表重算 ——
      //    那是拿边沿推电平,少一条收边就永远卡在亮着(2026-09-29 真机复现:子代理跑完了,
      //    它的 task_notification 没到,标签上那颗点再也灭不掉)。SDK 为此专门给了一条电平
      //    信号,见下面的 `bg-tasks`。
      return { ...tab, items }
    }
    case 'bg-tasks': {
      // 电平:**整盘替换**,不和上面那条边沿流做任何对账(SDK 明说两者顺序不保证、载荷里
      // 只有 id)。`ambient` 的不算 —— 它要求 host 把杂务排除在活动指示器之外,不排的话
      // 秘书的后台巡检会让每条对话常年亮着,这颗点也就没信息量了。
      // 空集存成缺席(不存 `[]`),和 emptyTab 的初值同形。个数一律 `bgCountOf` 现算,不另存。
      const live = ev.tasks
        .filter((t) => !t.ambient)
        .map((t) => ({ taskId: t.taskId, taskType: t.taskType, description: t.description }))
      return { ...tab, bgTasks: live.length ? live : undefined }
    }
    case 'subagent': {
      // 子代理说的话 / 它自己调的工具(§7 A′)——挂到**派出它的那张工具卡**下面,不进主时间线。
      // `parentToolUseId` 就是那张卡的 `toolUseId`(SDK 侧同一个 id,不需要映射表)。
      //
      // 找不到父卡就丢弃,同 `tool-heartbeat`:这时候要么那张卡还没画出来(不可能——tool_use
      // 必然先于它内部的消息到),要么这段记录是从别的会话恢复出来的。两种都不该在时间线上
      // 凭空多出一条无主的消息。
      let changed = false
      const items = tab.items.map((it) => {
        if (it.kind !== 'tool' || it.toolUseId !== ev.parentToolUseId) return it
        changed = true
        const prev = it.nested ?? []
        // 工具条目按 toolUseId 合并 start→done(否则同一次调用会占两行:「读取文件…」+
        // 「读取文件 ✓」)。text/thinking 没有 id,一律追加。
        const at = ev.entry.toolUseId ? prev.findIndex((e) => e.kind === 'tool' && e.toolUseId === ev.entry.toolUseId) : -1
        const nested = at >= 0 ? [...prev.slice(0, at), { ...prev[at], ...ev.entry }, ...prev.slice(at + 1)] : [...prev, ev.entry]
        return { ...it, nested }
      })
      return changed ? { ...tab, items } : tab
    }
    case 'tool-heartbeat': {
      // 瞬时——找不到对应的 tool 卡(已经 seal 过 / 这是子代理内部工具、Selena 没画嵌套卡)
      // 就原样丢弃,不报错也不新起一行。
      let changed = false
      const items = tab.items.map((it) => {
        if (it.kind === 'tool' && it.toolUseId === ev.toolUseId) {
          changed = true
          return { ...it, heartbeat: { elapsedSeconds: ev.elapsedSeconds, ...(ev.retry ? { retry: ev.retry } : {}) } }
        }
        return it
      })
      return changed ? { ...tab, items } : tab
    }
    case 'retract': {
      // 设计文档 §1.2/§2 的 C 批:模型拒答重试(assistant.supersedes)或收尾
      // 的 model_refusal_fallback.retracted_message_uuids —— 把当时产出的那些聊天项**整条
      // 移除**,不是留个"已撤回"的占位(那本来就是被拒答之后作废的半句话)。幂等:找不到
      // 匹配项(已经撤过 / 这条会话历史比这个字段还老)是空操作。
      if (ev.uuids.length === 0) return tab
      const dead = new Set(ev.uuids)
      const items = tab.items.filter((it) => {
        const su = (it as { sourceUuid?: string }).sourceUuid
        return !(su && dead.has(su))
      })
      return items.length === tab.items.length ? tab : { ...tab, items }
    }
    case 'checkpoint': {
      const s = sealStreaming(tab)
      return {
        ...s,
        // `files` 只在有的时候才写进去(旧会话、以及 SDK 万一改了形状时它是空的)——
        // 落一个 `files: []` 会让 D 组那枚 ⛁ 分不出"这一轮没改文件"和"这条记录太老"。
        items: [
          ...s.items,
          {
            id: id.current++,
            kind: 'checkpoint',
            uuid: ev.uuid,
            fileCount: ev.fileCount,
            ...(ev.files?.length ? { files: ev.files } : {})
          }
        ]
      }
    }
    case 'boundary': {
      // 一段全新的会话不该以一条线开头 —— 空时间线上面横一条"新会话"读作"上面还有东西,
      // 只是没显示出来"。判据和 `shared/chat-lines.ts` 那半边**必须一致**。
      if (tab.items.length === 0) return tab
      const s = sealStreaming(tab)
      const item: ChatItem = { id: id.current++, kind: 'boundary', mode: ev.mode }
      // main 只在 `send()` 里懒建会话时才发这条线,而懒建**必然紧接着**在同一次调用里把这句
      // 触发它的话作为 `user` 事件广播回来(见 butler-ipc.ts 的 `theSession`)——本端如果就是
      // 发话的那一端,那句话早在 IPC 还没打个来回之前就被乐观画上了(见 send() 里的注释),
      // 于是这条线迟到时永远会排在它后面:分隔线读起来像"这句提问是上一段的尾巴",而不是
      // "这句提问开了新的一段"。末尾如果正是那条还没被回声确认掉的乐观气泡,把线插到它前面
      // 而不是数组末尾——这样"新会话"和它实际开启的那句话才对得上。
      const last = s.items[s.items.length - 1]
      if (last?.kind === 'user') return { ...s, items: [...s.items.slice(0, -1), item, last] }
      return { ...s, items: [...s.items, item] }
    }
    case 'bg-note': {
      // 后台任务回报 —— 一枚铃铛。插在**末尾还开着的那几个节点之前**:自发的一轮里 `system/status`
      // 比 `message_start` 先到,翻译层那时已经开了一个「思考中…」,而回报是到 `message_start`
      // 才从 jsonl 里读出来的(bg-note-live.ts)。不往前插的话铃铛会落在她那个思考节点后面,
      // 读着像是她想完了才收到。不封口:那个思考节点是这一轮的,还在进行。
      // 前一条正好是同一处的铃铛 ⇒ 并进去(×N),和历史那边 pushBgNote 同一个口径。
      let at = tab.items.length
      while (at > 0 && isOpenStream(tab.items[at - 1])) at--
      const prev = tab.items[at - 1]
      const items = tab.items.slice()
      if (prev?.kind === 'bgnote' && prev.place === ev.place) items[at - 1] = { ...prev, notes: [...prev.notes, ...ev.notes] }
      // 时刻自己盖:插在开着的节点前面,stampNewItems 从尾巴往回找新条目,走不到它这儿。
      else items.splice(at, 0, { id: id.current++, kind: 'bgnote', place: ev.place, notes: ev.notes, ...(ev.ts != null ? { at: ev.ts } : {}) })
      return { ...tab, items }
    }
    case 'rewindPoint': {
      // Attach the file-rewind uuid to the most recent user bubble that doesn't have one
      // yet (the just-sent prompt this replay corresponds to). Enables 「恢复到此处」.
      for (let i = tab.items.length - 1; i >= 0; i--) {
        const it = tab.items[i]
        if (it.kind === 'user' && !it.rewindUuid) {
          const items = tab.items.slice()
          items[i] = { ...it, rewindUuid: ev.uuid }
          return { ...tab, items }
        }
      }
      return tab
    }
    case 'tool': {
      const s = sealStreaming(tab)
      if (ev.status === 'start') {
        // Q2: tally the base label (drop the trailing「…」) for the turn summary.
        const base = ev.label.replace(/…+$/, '').trim()
        const turnActivity = base
          ? { ...s.turnActivity, [base]: (s.turnActivity[base] ?? 0) + 1 }
          : s.turnActivity
        // 新卡落地 ⇒ 让等在队里的那一路宿主执行认一次领(广播常常比这张卡先到,见
        // host-run-claim.ts 的头注)。队里空着时它原样返回,不会凭空造对象。
        return claimPendingHostRuns({
          ...s,
          turnActivity,
          items: [
            ...s.items,
            {
              id: id.current++,
              kind: 'tool',
              toolUseId: ev.toolUseId,
              label: ev.label,
              tool: ev.tool,
              detail: ev.detail,
              done: false,
              ...(ev.brief ? { brief: ev.brief } : {}),
              ...(ev.argSummary ? { argSummary: ev.argSummary } : {}),
              ...(ev.change ? { change: ev.change } : {}),
              ...(ev.fileRef ? { fileRef: ev.fileRef } : {}),
              ...(ev.taskChange ? { taskChange: ev.taskChange } : {}),
              ...(ev.uuid ? { sourceUuid: ev.uuid } : {})
            }
          ]
        })
      }
      return {
        ...s,
        items: s.items.map((it) =>
          it.kind === 'tool' && it.toolUseId === ev.toolUseId
            ? // 卡返回了、pty 还活着 = 这一路转后台了(20 秒那条兜底)。输出继续流进同一张卡。
              markHostRunDetachedIfAlive({
                ...it,
                label: ev.label,
                done: true,
                ...(ev.output ? { output: ev.output } : {}),
                ...(ev.isError ? { isError: true } : {})
              })
            : it
        )
      }
    }
    case 'notice': {
      const s = sealStreaming(tab)
      // detail 缺席就**别带这个键**:`detail: undefined` 会让 chat-log.test 里的 toEqual 比较
      // 和落盘的行形状多一格不存在的东西。
      return {
        ...s,
        items: [
          ...s.items,
          {
            id: id.current++,
            kind: 'notice',
            level: ev.level,
            text: ev.text,
            ...(ev.detail ? { detail: ev.detail } : {}),
            // 同上:缺席就别带键。`noticeKind` 缺席**本身就是一档**(普通系统状态话),
            // 所以这里不补默认值 —— 补了的话落盘/比较时凭空多一格。
            ...(ev.noticeKind ? { noticeKind: ev.noticeKind } : {}),
            ...(ev.meta?.length ? { meta: ev.meta } : {})
          }
        ]
      }
    }
    case 'result': {
      const s = sealStreaming(tab)
      // `result` 是「这一轮真的结束了」唯一权威的信号(main 收到它才发那条无 reason 的
      // busy:false,而且**先于**它)。所以在这里把整理记忆的标撤掉 —— 不然万一压缩之后
      // 这一轮没再产出任何流式内容(自愈就抬不回 running),那个标会一直挂着,把这一轮**真正**
      // 完成的通知也一并吞掉。误报只是噪音,吞掉才是查不出来的失效。
      return {
        ...s,
        items: [...s.items, { id: id.current++, kind: 'result', ok: ev.ok, summary: ev.summary }],
        endedByCompact: false,
        // 这一轮**权威地**结束了 ⇒ 把那枚"她还在产出"的时刻清掉。⚠️ 这条只在报错收场时才来
        // (成功那一轮翻译层不发 `result`),主路在下面 busy 分支认 `turnEnd`。别改成跟着任意
        // busy:false 清 —— 那就又退回那个会在一轮中间塌陷的电平,整件事白做。
        lastLiveAt: null,
        // 兜底:一轮都真结束了,不可能还在整理记忆。少了这一句,万一那条收工事件丢了
        // (旧版 CLI 不发 status、或事件在半路被丢),那根条子会永远停在 95% 转下去。
        compactingSince: null
      }
    }
    case 'busy': {
      const s = sealStreaming(tab)
      if (ev.busy) {
        // Turn starting: start the elapsed timer on the false→true edge (keep it on
        // repeated busy:true), and reset the per-turn activity tally (Q2).
        const startedAt = tab.running ? tab.startedAt : Date.now()
        const turnActivity = tab.running ? tab.turnActivity : {}
        // 新一轮开跑 ⇒ 上一次整理早翻篇了(同上,兜底那条收工事件丢掉的情形)。
        // ⚠️ 只在 false→true 的**边沿**上清。`busy:true` 不止一条(SDK 的
        //    session_state_changed 在一轮中间也发),而**自动压缩就发生在一轮中间** ——
        //    不判边沿的话,压到一半来一条重复的 busy:true 就把进度条掐了。
        const compactingSince = tab.running ? tab.compactingSince ?? null : null
        return { ...s, running: true, startedAt, turnActivity, endedByCompact: false, compactingSince }
      }
      let items = s.items.map((it) => {
        // No tool can still be running once the turn is over: seal any whose `done`
        // event we never saw (interrupt / lost result) so its spinner stops and it
        // can't shadow the next turn's status indicator (see currentActivity).
        if (it.kind === 'tool' && !it.done) return { ...it, done: true }
        return it
      })
      // ★ 整理记忆的收尾:running 照常清(输入框得能用,理由见 agent-events 的 busy),但这
      //   **不是一轮的终点** —— 自动压缩就发生在一轮中间。所以:
      //   ① 不落「本轮小结」卡:那张卡说的是"这一轮干了什么",而这一轮还没干完。账
      //      (turnActivity)也留着继续记,等真结束时一次落完整的一张;
      //   ② 置 endedByCompact,让 App.tsx 那头认得出这个下降沿是假的、别报「任务完成」。
      //   (2026-08-17 用户实测截图:小结卡 + 完成通知,紧跟着"思考了 1 秒"。)
      const compactEnd = ev.reason === 'compact'
      // Turn ended → if the agent did tool work this turn, append a「本轮小结」card
      // (Q2). Guarded by tab.running so a repeated busy:false (result + finally +
      // state_changed) can't emit it twice.
      const line = summarizeActivity(s.turnActivity)
      if (tab.running && line && !compactEnd) items = [...items, { id: id.current++, kind: 'summary', text: line }]
      return {
        ...s,
        items,
        running: false,
        startedAt: tab.startedAt,
        turnActivity: compactEnd ? s.turnActivity : {},
        endedByCompact: compactEnd,
        // ★ 压缩的假收尾**也盖一次"她还活着"**:这一轮并没有完(自动压缩发生在一轮中间),
        //   而这正是最容易误判的那一瞬 —— 电平已经落回 false、下一条产出事件还没到,人这时
        //   候按 ⌘W 看到的是一条"闲着的"对话。盖在这儿而不是靠上一条 delta 的时刻:压缩本身
        //   可能跑好几分钟,那枚旧时刻会过期。
        //   ⚠️ 真结束那一路(compactEnd 为假)**不能**盖,而且带 `turnEnd` 的那条要**清** ——
        //      成功收工时翻译层根本不发 `result`,这条 busy:false 才是那一轮唯一的终点信号。
        //      2026-10-30 之前只有 `result` 清它,于是每轮成功收工后时刻都挂着,聊完 5 分钟内
        //      关任何一条对话都被报成「正在跑」、白等一遍宽限期。
        //      没有 `turnEnd` 的普通 busy:false(session_state_changed:idle)照旧不动它 ——
        //      那条会在一轮中间来,正是这枚时刻要扛住的那一下。
        ...(compactEnd ? { lastLiveAt: Date.now() } : ev.turnEnd ? { lastLiveAt: null } : {}),
        // 兜底:不跑了就不可能还在整理。正常收尾时 `compacting active:false` 已经清过了(幂等),
        // 这一下管的是**没有收尾事件**的路 —— 压到一半点停止 / 那一路崩了,否则那根条子会
        // 挂在屏幕上永远爬到 95% 停住,而后台早就什么都不做了。
        compactingSince: null
      }
    }
    case 'session': {
      // Record the resumable SDK session id (persisted per tab for restart resume, S1)
      // and the init facts for the「技术信息」panel (E17).
      //
      // `accountId` 是主进程盖的章:**这段会话绑在哪个账号上**(建会话那一刻解析的,之后账号
      // 没有热切换)。它是 composer 那颗 chip 和「默认」模型行的钉子 —— 会话被改绑重建时
      // (agent-ipc 的账号改绑)这一枚章会换,两处缓存跟着失效,不用另外去猜。
      // 缺席(老节点/老日志)⇒ 不动手上那一枚,退回渲染层自己按配置现算的旧行为。
      // 空串 = 用引擎自己的登录,没有账号可钉:清掉手上那枚(可能是换引擎之前那个账号)。
      const acct = ev.accountId !== undefined && ev.accountId !== (tab.acctId ?? '') ? { acctId: ev.accountId || undefined } : undefined
      // 后台计数归零。`bg-tasks` 那条电平是**按 CLI 进程**的,启动时什么都不发,所以
      // 消费方必须在进程(重)启时自己清零、等下一次成员变化把它填回来(SDK 原话:
      // "nothing is emitted at startup, so consumers must reset to the empty set whenever
      // the session's CLI process (re)starts")。
      // ⚠️ `session` 来自 `system/init`,而 init **每一轮**都发 —— 只有 `procStart` 那条才是
      //    进程起来了。拿每条都清零 = 后台子代理跑着时你追问一句,那圈慢转就灭了(活还在跑,
      //    电平没变就不会再发,2026-10-30)。缺席(老节点)照旧清零,见 agent-events 的注释。
      // ⚠️ 判据**不是**"换了 session id":resume 起来的新进程完全可能沿用同一个 id,那时旧
      //    计数会一直挂着,而新进程并不会主动补一条电平来纠正它。
      const bg = tab.bgTasks && ev.procStart !== false ? { bgTasks: undefined } : undefined
      // 「记忆」条的天花板是**按进程**的(见 Tab.ctxCeiling):换进程就清,等新进程自己的
      // `context-ceiling` 补上(init 之后几十毫秒)。同一进程每轮的 init 不清 —— 那条随后会再报一遍。
      const cw = tab.ctxCeiling && ev.procStart !== false ? { ctxCeiling: undefined } : undefined
      // 灰字闸的章。缺席(老 main / 用量判不了)= 这个进程没表态,清掉手上那枚:旧章描述的是上一个进程。
      // 但只在 procStart 那条上清 —— 同一个进程每轮都会来一条 init,章是同一枚。
      const sgNext = ev.suggestGate ?? (ev.procStart !== false ? undefined : tab.suggestGate)
      const sg = sgNext !== tab.suggestGate ? { suggestGate: sgNext } : undefined
      // 运行时章(多引擎):同账号章,缺席(老 main / 老节点)不动手上那枚。
      const rt = ev.runtime && ev.runtime !== tab.runtime ? { runtime: ev.runtime } : undefined
      if (tab.sessionId === ev.sessionId && (!ev.meta || tab.meta) && !acct && !bg && !cw && !sg && !rt) return tab
      return { ...tab, sessionId: ev.sessionId, ...(ev.meta ? { meta: ev.meta } : {}), ...acct, ...bg, ...cw, ...sg, ...rt }
    }
    case 'commands': {
      // 输入框 `/` 菜单的数据源。**整体替换**,不合并 —— SDK 那条推送的语义就是
      // "Clients should REPLACE their cached command list"(sdk.d.ts:3381)。
      // 合并会让删掉的技能永远留在菜单里,而且删不掉。
      //
      // 开场其实会连来两条:`init` 那份只有名字(sdk.d.ts:5100 是 string[]),随后
      // `supportedCommands()` 那份带描述 —— 后者原样盖掉前者,正是这里要的。
      //
      // ⚠️ 不做"一样就返回原对象"的短路:那要逐条比对象,而这条事件一段会话最多来几次,
      // 省下的那次渲染不值得引一个"比得不够深就静默不更新"的坑。
      return { ...tab, commands: ev.commands }
    }
    case 'turn-snapshot': {
      // 工作区快照挂到用户气泡上(「逐块看这一轮的 diff」用)。挂哪一条见 turn-snap.ts。
      const items = attachTurnSnap(tab.items, ev)
      return items ? { ...tab, items } : tab
    }
    case 'session-allow-all':
      // 全放行开关的镜像(画模型键 / 标签上的摩托)。时间线上的留痕是主进程同时发的那条 notice。
      return !!tab.allowAll === ev.on ? tab : { ...tab, allowAll: ev.on }
    case 'context-ceiling':
      // 「记忆」条的分母。CLI 自己算好的数,原样收;一样就不换对象(每轮 init 都会再报一遍)。
      if (tab.ctxCeiling?.ceiling === ev.ceiling && tab.ctxCeiling.autoCompact === ev.autoCompact) return tab
      return { ...tab, ctxCeiling: { ceiling: ev.ceiling, autoCompact: ev.autoCompact } }
    case 'auto-resume':
      // 撞限后到点续跑的镜像(输入框上方那条倒计时)。留痕同上:主进程同时发的那条 notice。
      if (ev.at === null) return tab.autoResumeAt === undefined ? tab : { ...tab, autoResumeAt: undefined }
      return tab.autoResumeAt === ev.at ? tab : { ...tab, autoResumeAt: ev.at }
    case 'rate-limited':
      // 主进程内部信号,正常不会广播到这儿;万一到了(老主进程 / 别的路)也不是对话内容。
      return tab
    case 'prompt-suggestion':
      // 照收,整条替换。显不显示是输入框的事(框里有字 / 正在跑就不画),这里不预判。
      return { ...tab, suggestion: ev.text }
    case 'title':
      // E15: the CLI's auto-generated session summary — better than the first-message
      // truncation stamped at send time, so it always replaces the current title.
      return tab.title === ev.title ? tab : { ...tab, title: ev.title }
    case 'compacting':
      // 整理记忆的进度条:开跑记下时刻,收工置空。读数怎么算见 shared/compact-progress
      // (压缩期间 SDK 不上报进度,只能按已等时长估)。
      //
      // 开跑这一下**不覆盖已有的时刻**:两条路都可能报开始(status:'compacting' 与兜底),
      // 覆盖了条子就会往回跳一截。
      //
      // 收工时记下 `compactDoneAt`,好让条子走完最后一段(推满 100% 停一下再收,见 App.tsx 的
      // `useCompactBar`)。三个判据:
      //  · 只在**真的在整理**时记(`tab.compactingSince` 为真)—— 收工事件会重复到
      //    (compact_result 与 compact_boundary 各一条),不判就会把停留期一遍遍续上;
      //  · `ok === false`(压缩失败)不记 —— 推满 100% 会是句假话,失败那条 warn 才是正事;
      //  · 开跑时把它清掉 —— 上一次的 100% 不能压在这一次刚起步的条子上。
      if (ev.active) {
        if (tab.compactingSince) return tab
        return {
          ...tab,
          compactingSince: Date.now(),
          compactingEtaMs: ev.etaMs ?? null,
          compactDoneAt: null
        }
      }
      if (!tab.compactingSince) return tab
      return {
        ...tab,
        compactingSince: null,
        compactingEtaMs: null,
        ...(ev.ok === false ? {} : { compactDoneAt: Date.now() })
      }
    case 'compacted':
      // ③ Post-compaction: the last contextTokens reading is the PRE-compact turn's size
      // (compaction read the whole history → huge) and now stale. Drop it so the memory gauge
      // doesn't show a false "still ~full" right after 整理; the next real turn repopulates it.
      //
      // 顺带把 endedByCompact 也置上 —— **兜底**。清 busy 的路不止 compact_result 那一条
      // (还有 SDK 的 session_state_changed:idle),那些路上没有 reason 可打;而这条事件由
      // compact_boundary 发,自动压缩必有。同一批事件 apply 完 App.tsx 的 effect 才跑,读到的
      // 是最终状态,所以哪条先到都拦得住。撤标的活由上面的 `result` 干,不会挂死。
      //
      // `lastLiveAt` 同理兜底:上面 busy 那一路靠 `reason === 'compact'` 认,而没有 reason 的
      // 那几条路(session_state_changed:idle)认不出来 —— 这条事件是自动压缩必有的另一半。
      // 两边都盖是幂等的,盖晚的那次只是把时刻往后挪一点,正是想要的。
      return {
        ...tab,
        endedByCompact: true,
        lastLiveAt: Date.now(),
        ...(tab.usage ? { usage: { ...tab.usage, contextTokens: undefined } } : {})
      }
    default:
      return tab
  }
}

/**
 * Group the flat item list into conversation sections (one per user question).
 * Each section's user bubble is `position: sticky`, so a question pins to the top
 * of the scroll area until the next question scrolls up and takes its place.
 */
function groupSections(items: readonly ChatItem[]): Array<{ key: string; user: UserChatItem | null; body: ChatItem[] }> {
  const sections: Array<{ key: string; user: UserChatItem | null; body: ChatItem[] }> = []
  let cur: { key: string; user: UserChatItem | null; body: ChatItem[] } = { key: 'lead', user: null, body: [] }
  for (const it of items) {
    if (it.kind === 'user') {
      if (cur.user || cur.body.length) sections.push(cur)
      cur = { key: `u${it.id}`, user: it, body: [] }
    } else if (it.kind === 'bgnote' && it.place === 'wake') {
      // 后台回报把她叫醒 = 新的一轮,只是没有人提问:起一段 user 为空的 section,铃铛当这段的
      // 第一行 —— 「Selena · 时间」那行名字(data-turn-first / chatTimeMarks 的 who)就落在它上面。
      // 以前这里是一条 XML 用户气泡,本来就自成一段;不另起的话,这一轮会并进上一问,
      // 上一问的「收尾 / 用时」会被算到这一轮的最后一句上。
      if (cur.user || cur.body.length) sections.push(cur)
      cur = { key: `n${it.id}`, user: null, body: [it] }
    } else {
      cur.body.push(it)
    }
  }
  if (cur.user || cur.body.length) sections.push(cur)
  return sections
}

/**
 * 同一条 item 在一个 section 里出现了两次吗 —— **只在 dev 下调,把 React 那句没头没尾的
 * 警告翻译成"是哪个标签、哪一段、哪两条"**。
 *
 * 为什么值得有:2026-08-09 实测一次启动刷出 509 条
 * `Encountered two children with the same key`,而 React 只肯说那个 key 是 `1096`。
 * 光凭这个数在 6000 行的 App.tsx 里是找不到人的:`key={it.id}`(那句 `sec.body.map`)
 * 底下的 id 来自一个全进程单调的计数器,理论上不可能撞 —— 所以撞了就意味着**同一个对象
 * 被塞进了同一个数组两次**,而这只可能发生在往 `items` 里拼接的某条路上。
 * 这个函数把"哪两条、什么 kind、哪个 section"一次说清,下一次复现就直接定位。
 *
 * 返回人话描述;没重复返回空串(调用方据此决定要不要报)。**纯函数**,可单测。
 */
export function findDupSectionKeys(
  sections: ReadonlyArray<{ key: string; body: ChatItem[] }>
): string {
  const out: string[] = []
  for (const sec of sections) {
    const seen = new Map<number, ChatItem>()
    for (const it of sec.body) {
      const prev = seen.get(it.id)
      if (prev) out.push(`section「${sec.key}」里 id=${it.id} 出现了两次(${prev.kind} / ${it.kind})`)
      else seen.set(it.id, it)
    }
  }
  // 段落自己的 key 也查一遍:两个用户提问撞 key 时 React 报的是 `u123`,同样没有上下文。
  const secSeen = new Set<string>()
  for (const sec of sections) {
    if (secSeen.has(sec.key)) out.push(`section key「${sec.key}」出现了两次`)
    secSeen.add(sec.key)
  }
  return out.slice(0, 5).join(';') + (out.length > 5 ? `;…另有 ${out.length - 5} 处` : '')
}

/**
 * 一条时间线行的节点配色类(绿 = 办事,红 = 失败,金 = 元信息…)。
 *
 * 住在这里而不是 App.tsx,是因为**主对话和秘书抽屉共用同一条时间线语言**(见 styles.css
 * 的 `.tl` 块):同一种事件在两块屏上必须是同一颗点。放在其中一边,另一边就只能抄一份,
 * 抄本第二天就开始漂。返回的是 class 串而不是 JSX,所以放在这个不带 JSX 的模块里正合适。
 */
function tlClassFor(it: ChatItem): string {
  switch (it.kind) {
    case 'tool':
      return it.isError ? 'tl--tool is-err' : it.done ? 'tl--tool' : 'tl--tool is-running'
    case 'todos':
      return 'tl--tool'
    case 'assistant':
      return 'tl--text'
    case 'thinking':
      // Own node class so the dot reads as a solid VS Code-style timeline node,
      // and pulses while thinking is still streaming (live token counter ticking).
      return it.streaming ? 'tl--thinking is-running' : 'tl--thinking'
    case 'notice': {
      // 两个轴,**都要落到 class 上**:`level` 管轻重(点的颜色),`noticeKind` 管类别
      //  (点的形状 / 正文要不要气泡)。一次被拦下的红线是 guard + info,一次同步失败是
      //  guard + error —— 它们的点一红一金,而卡片是同一种(见 agent-events 上那段)。
      const lv = it.level === 'error' ? ' is-err' : it.level === 'warn' ? ' is-warn' : ''
      const kd = it.noticeKind === 'guard' ? ' is-guard' : it.noticeKind === 'progress' ? ' is-progress' : ''
      return `tl--notice${lv}${kd}`
    }
    case 'result':
      return it.ok ? 'tl--result' : 'tl--result is-err'
    case 'summary':
    case 'checkpoint':
      return 'tl--meta'
    case 'boundary':
      return 'tl--boundary'
    case 'bgnote':
      // 后台回报的铃铛(bg-note-chip.tsx)。状态色在铃铛自己身上,轨上这颗点只是淡灰的"这儿有一件事"。
      return it.place === 'wake' ? 'tl--bgnote is-wake' : 'tl--bgnote'
    default:
      return 'tl--text'
  }
}

export {
  nextRightId, emptyTab, tabFromStub, applyPhonePatches, transcriptToChatItems, sealItem, sealLog, restoreLog, tabFromPersisted,
  summarizeActivity, toPersistedTab, dirtyTabLogs, restoreRewritesLog, summarizeTitle, imageSrc, readImageFile, isLocalhostUrl,
  appendDelta, finalizeStream, sealStreaming, applyEvent, applyBatch, thinkStamper, groupSections, tlClassFor,
  attachmentMeta, attachmentKey, pathAttachment, buildWireText, rewindCtxFor
}
export type { StampedAgentEvent }
