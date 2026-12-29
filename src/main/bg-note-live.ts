// ─────────────────────────────────────────────────────────────────────────────
// 实时会话里的「唤醒型」后台回报 —— 消息流里没有,只能回头读 jsonl。
// ─────────────────────────────────────────────────────────────────────────────
//
// 后台命令 / 子代理 / Monitor 在她**闲着**时有了结果,CLI 往会话里塞一条 `<task-notification>`
// 的 user 消息、自己起一轮。这条 user 消息**一般不出现在 SDK 的消息流里**(replay-user-messages
// 通常也不 replay 它 —— 但**有时会**,见 WakeWatcher 那段注释;Monitor 事件连
// `system/task_notification` 都不发),只落进 jsonl。于是实时
// 那边能看见的只有"她莫名其妙自己说起话来了"—— 而历史回放里同一处是一枚铃铛(transcript-parse)。
//
// 2026-12-10 用真 SDK 量过(.selena-out/tn/sdkprobe3.mjs,后台 Bash 与 Monitor 两种):
//   · 自发的一轮以 `system/init` 开头,紧跟着 `stream_event:message_start`;
//   · 到 `message_start` 那一刻,唤醒行**已经在盘上**(两种各量了一遍,都在)。
// 所以判据是「我们没发话、上一轮已经收了,却来了一条正文类消息」⇒ 去读 jsonl 的尾巴。
//
// ── 为什么从尾巴往回走,而不是记一个字节偏移 ─────────────────────────────────────
// 新一轮的 assistant 行要等整条消息写完才落盘,而我们在 `message_start` 就去读 —— 那一刻文件
// 末尾那一串「唤醒 user 行(+ 夹在中间的 attachment / system 杂行)」正好就是这一轮的回报,往回
// 走到第一条 assistant / 真提问 / 工具结果就停。不用跟 CLI 的写盘节奏对账(结果到了不等于上一轮
// 的行全写完了),也不怕会话开头偏移量还不知道。同一行不发两次靠 uuid 去重(某一轮 API 报错、
// 一个 assistant 行都没写时,下一次往回走会再路过它)。
//
// 本文件只依赖 node:fs —— 节点侧(headless-query-driver)也用它。

import { closeSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { type BgNote, isTaskNotificationText, parseTaskNotification } from '../shared/bg-note'
import { transcriptDirFor } from './transcript-dir'

/** 只读尾巴这么多。一轮回报连同夹在中间的杂行远小于它;一行 `api-request-blob` 能有几十 K,留足余量。 */
const TAIL_BYTES = 512 * 1024

/** 读文件最后 `max` 字节(不足就整份)。读不了 ⇒ null。第一行可能是半行,调用方自己丢。 */
export function readTail(path: string, max = TAIL_BYTES): { text: string; partialHead: boolean } | null {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const size = fstatSync(fd).size
    const len = Math.min(size, max)
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, size - len)
    return { text: buf.toString('utf8'), partialHead: size > len }
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/**
 * jsonl 原文的尾巴 → 末尾那一串唤醒行解析出的回报(按时间先后)。纯函数,单测直接喂字符串。
 * 往回走:唤醒行收下、杂行(attachment / system / queue-operation …)跳过,碰到 assistant 行或
 * 别的 user 行(真提问、工具结果)就停 —— 那之前的属于上一轮。
 */
export function trailingWakeNotes(tail: string, seen: Set<string>, partialHead = false): BgNote[] {
  const lines = tail.split('\n')
  if (partialHead) lines.shift()
  const found: BgNote[][] = []
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line.trim()) continue
    let o: Record<string, unknown>
    try {
      o = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue // 正在写的最后一行可能还不完整
    }
    if (o['isSidechain']) continue
    if (o['type'] === 'assistant') break
    if (o['type'] !== 'user') continue
    const content = (o['message'] as { content?: unknown } | undefined)?.content
    const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map((b) => (b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' ? String((b as { text?: unknown }).text ?? '') : '')).join('') : ''
    const origin = o['origin'] as { kind?: unknown } | undefined
    if (origin?.kind !== 'task-notification' && !isTaskNotificationText(text)) break // 真提问 / 工具结果:上一轮的边
    const uuid = typeof o['uuid'] === 'string' ? o['uuid'] : ''
    if (uuid && seen.has(uuid)) break // 已经发过的 ⇒ 再往前的也都发过了
    if (uuid) seen.add(uuid)
    const t = typeof o['timestamp'] === 'string' ? Date.parse(o['timestamp']) : NaN
    const notes = parseTaskNotification(text, Number.isFinite(t) ? t : undefined)
    if (notes.length) found.push(notes)
  }
  return found.reverse().flat()
}

/** 本机会话的 jsonl 路径(和 CLI 的落盘规则一致,见 transcript-dir)。cwd 不在了就用原样。 */
export function localTranscriptPath(cwd: string, sessionId: string): string | null {
  if (!cwd || !sessionId) return null
  let real = cwd
  try {
    real = realpathSync(cwd)
  } catch {
    /* 目录不在了 —— 用原样 cwd */
  }
  return join(transcriptDirFor(real), `${sessionId}.jsonl`)
}

/**
 * 这条 SDK 消息是不是 CLI 把一段 `<task-notification>` 当 user replay 送回来的 —— 是就回它的
 * uuid / 正文 / 时刻,不是回 null。认法和 agent-translate 的插队分支一致(`origin` 为主、正文开头兜底)。
 */
function notificationReplay(msg: Record<string, unknown>): { uuid: string; text: string; at?: number } | null {
  if (msg['type'] !== 'user' || msg['isReplay'] !== true) return null
  const raw = (msg['message'] as { content?: unknown } | undefined)?.content
  const text = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.map((b) => (b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' ? String((b as { text?: unknown }).text ?? '') : '')).join('') : ''
  const origin = msg['origin'] as { kind?: unknown } | undefined
  if (origin?.kind !== 'task-notification' && !isTaskNotificationText(text)) return null
  const at = typeof msg['timestamp'] === 'string' ? Date.parse(msg['timestamp']) : NaN
  return { uuid: typeof msg['uuid'] === 'string' ? msg['uuid'] : '', text, ...(Number.isFinite(at) ? { at } : {}) }
}

/** 「同一条回报」的内容指纹。uuid 对不上时(replay 的 uuid 未必等于 jsonl 那行的)靠它认。 */
const noteKey = (n: BgNote): string => [n.taskId, n.toolUseId ?? '', n.status ?? '', n.summary, n.event ?? ''].join('\u0000')

/**
 * 每段会话一个。三个口子,两条驱动(agent.ts 本机、headless-query-driver 节点)接法一样:
 *  · `noteSent()` —— 我们往输入流里推了一句话:接下来那一轮是我们起的,不是她被叫醒。
 *  · `before(msg)` —— 每条 SDK 消息**翻译之前**问一次:
 *      - `notes` 非空 ⇒ 这是自发一轮的开场,先发 `place:'wake'` 的 `bg-note`、再发这条消息翻出来的
 *        东西,铃铛就落在她开口之前;
 *      - `swallow` ⇒ 这条消息**别交给翻译层**(它是一段回报的 replay,已经/将要以 wake 铃铛出现)。
 *  · `after(msg)` —— 翻译之后;`result` 收掉这一轮。
 *
 * ── 为什么要管 replay(2026-12-10 截图:同一条「后台命令完成」画了两枚)────────────────
 * 叫醒的那段回报,CLI **有时**也会当 `isReplay` 的 user 消息送回来(二进制里至少 `replayMerged`、
 * `replayOwnTaskNotifications`、queued_command attachment 的 `Bfr` 三条路;简单的后台 Bash 实测两台
 * 机器都**没有**,Orbit 那一轮有)。翻译层看见 replay 只会当插队型发 `place:'mid'`,而这边读 jsonl
 * 又发一枚 `wake` —— 同一条回报两枚铃铛。所以闲着时到的回报 replay 一律吞掉、记下来,开轮那一刻和
 * jsonl 尾巴按 uuid / 内容并成一份;开着的轮里再来的重复 replay 也吞。真正的插队型(轮里头第一次见)
 * 照旧放给翻译层。
 */
export interface WakeWatcher {
  noteSent(): void
  before(msg: { type?: unknown; subtype?: unknown }): { notes: BgNote[]; swallow: boolean }
  after(msg: { type?: unknown }): void
}

export function createWakeWatcher(pathFor: () => string | null, read: typeof readTail = readTail): WakeWatcher {
  // 会话一开始"这一轮"算开着:开场那条 init 之前不会有自发的轮(没有后台任务可回报)。
  // 真正的第一轮总是我们发的话起的,`noteSent` 会再把它置一遍。
  let open = true
  const seen = new Set<string>()
  // 这一轮已经画出来的回报(内容指纹)—— 只管本轮:Monitor 同一个 task 每轮都可能报一模一样的事件。
  let shown = new Set<string>()
  // 闲着时 replay 过来、还没开轮的回报。开轮时 jsonl 读不到它们就用这份兜底。
  let pending: Array<{ uuid: string; notes: BgNote[] }> = []
  const none = { notes: [] as BgNote[], swallow: false }
  const newTurn = (): void => {
    open = true
    shown = new Set()
    pending = []
  }
  return {
    noteSent() {
      newTurn()
    },
    before(msg) {
      const rep = notificationReplay(msg as Record<string, unknown>)
      if (rep) {
        const notes = parseTaskNotification(rep.text, rep.at)
        if (!notes.length) return none // 解析不出来:照旧交给翻译层(它也会解析失败,不吞内容)
        if (!open) {
          // 闲着时来的 ⇒ 是叫醒这一轮的那段,不是插队:留到开轮那一刻和 jsonl 并成一枚 wake
          pending.push({ uuid: rep.uuid, notes })
          return { notes: [], swallow: true }
        }
        if ((rep.uuid && seen.has(rep.uuid)) || notes.every((n) => shown.has(noteKey(n)))) return { notes: [], swallow: true }
        if (rep.uuid) seen.add(rep.uuid)
        for (const n of notes) shown.add(noteKey(n))
        return none // 轮里头第一次见:插队型,翻译层发 mid
      }
      if (open) return none
      const t = msg.type
      // 自发一轮的开场是 `system/init` + `system/status`(那时唤醒行还未必落盘),第一条**正文类**
      // 消息才是实测"已在盘上"的那一刻。轮与轮之间还会有 task_updated / background_tasks_changed /
      // rate_limit_event 这些,它们不算开轮。
      if (!(t === 'stream_event' || t === 'assistant' || (t === 'system' && msg.subtype === 'thinking_tokens'))) return none
      const early = pending
      newTurn()
      const p = pathFor()
      const tail = p ? read(p) : null
      const fromDisk = tail ? trailingWakeNotes(tail.text, seen, tail.partialHead) : []
      const out: BgNote[] = []
      const take = (n: BgNote): void => {
        const k = noteKey(n)
        if (shown.has(k)) return
        shown.add(k)
        out.push(n)
      }
      // jsonl 为主(时刻、顺序都以盘上为准),replay 只补盘上没读到的
      fromDisk.forEach(take)
      for (const r of early) {
        if (r.uuid && seen.has(r.uuid)) continue // jsonl 那行就是它(或更早已经画过)
        if (r.uuid) seen.add(r.uuid)
        r.notes.forEach(take)
      }
      return { notes: out, swallow: false }
    },
    after(msg) {
      if (msg.type === 'result') open = false
    }
  }
}
