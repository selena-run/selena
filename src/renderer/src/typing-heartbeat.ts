// 打字心跳 —— 告诉主进程「这个项目里刚有人在打字」。
//
// 给活动采样器分工时用(主进程 attention-signal.ts;方案稿 activity-autoclock-2026-10-27 §3.1):
// 前台是 Selena 时,采样器按"这一分钟最后在哪个项目上交互过"归时间,而编辑器 / 终端 / 聊天
// 输入框里的打字,主进程自己是看不见的 —— 这是 P1 唯一要动渲染层的地方。
//
// 三条约束,都是刻意的:
//  ① **只报"有输入",不报按键内容。** 上报体只有项目 id;`key` 只在本文件里用来滤掉单按
//     修饰键,不出这个函数。
//  ② **挂一个全局监听,不往每个编辑器里塞。** window 上的捕获阶段 keydown:xterm 在自己处理掉
//     的键上会 stopPropagation,冒泡阶段收不到;捕获阶段在它之前,终端里的打字也算得上。
//  ③ **每个项目最多 15s 报一次。** 采样器 20s 一跳,比它密没有意义;每键一条 IPC 是纯浪费。
//
// 同一个监听顺手记下「最后一次按键是什么时候」,只留在渲染层自己用,见下面「手停了没有」。

import { useEffect, useRef } from 'react'

/** 同一个项目两次心跳之间至少隔多久。采样器 20s 一跳,15s 保证每一跳里至少能落一次。 */
export const TYPING_HEARTBEAT_MS = 15_000

/**
 * 每个项目各自节流的闸。返回的函数回答「这一下要不要报」,报了就记下时间。
 * 空项目 id 一律不报(没有归属的输入对采样器没有意义,主进程那头也会丢掉)。
 */
export function createTypingThrottle(intervalMs = TYPING_HEARTBEAT_MS): (projectId: string, now: number) => boolean {
  const lastSent = new Map<string, number>()
  return (projectId, now) => {
    if (!projectId) return false
    const last = lastSent.get(projectId)
    if (last !== undefined && now - last < intervalMs) return false
    lastSent.set(projectId, now)
    return true
  }
}

/** 单按修饰键不算打字(按住 ⌘ 准备按快捷键,人并没有在写东西)。 */
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Fn'])

/** input 里只认会落字的那几种;checkbox / button 上的按键不是在写东西。 */
const TEXT_INPUT_TYPES = new Set(['', 'text', 'search', 'url', 'email', 'tel', 'password', 'number'])

/**
 * 这一下键盘输入是不是落在「能写字的地方」:textarea(聊天输入框;xterm 和 Monaco 的隐藏
 * 输入框也是它)、文本类 input、contenteditable,以及 Monaco 编辑器内部 —— 开了 EditContext
 * 的 Monaco 拿焦点的是一个普通 div,既不是 textarea 也不是 contenteditable,只能按容器认。
 */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== 'function') return false
  const el = target as HTMLElement
  const tag = el.tagName
  if (tag === 'TEXTAREA') return true
  if (tag === 'INPUT') return TEXT_INPUT_TYPES.has(((el as HTMLInputElement).getAttribute('type') ?? '').toLowerCase())
  if (el.isContentEditable) return true
  return el.closest('.monaco-editor') !== null
}

// ── 手停了没有 ──────────────────────────────────────────────────────────────
//
// 给「自己会拿走焦点、拿走之后单键就算数」的东西用(时间线上的提问卡、权限卡)。人正在连着敲的
// 时候把焦点拿走,下一个字母就成了一次回答。这里数的是**任何地方**的按键,不止能写字的地方:
// 在清单里按着 n 往下走的人,下一记 n 落在权限卡上就是「拒绝」。

/** 停手多久才算没在打字。比连着敲字的间隔长得多,又短到人感觉不出卡片在等。 */
export const TYPING_PAUSE_MS = 1000

let lastKeyAt = -Infinity

/** 刚按过一记键。平时由下面那个全局监听记,单测直接调。 */
export function noteKeystroke(now = Date.now()): void {
  lastKeyAt = now
}

/** 还要再等多久手才算停了(毫秒)。0 = 已经停了。 */
export function typingPauseLeft(now = Date.now()): number {
  return Math.max(0, lastKeyAt + TYPING_PAUSE_MS - now)
}

/**
 * App 级挂一次。`projectId` 是**当前项目**:人在哪个项目的界面上打字,这一下就归哪个项目。
 * 只认 `isTrusted` 的事件 —— 程序合成的按键(探针、我们自己转发的键)不是人。
 */
export function useTypingHeartbeat(projectId: string): void {
  const pidRef = useRef(projectId)
  useEffect(() => {
    pidRef.current = projectId
  }, [projectId])

  useEffect(() => {
    const shouldSend = createTypingThrottle()
    const onKeyDown = (e: KeyboardEvent): void => {
      if (!e.isTrusted || MODIFIER_KEYS.has(e.key)) return
      noteKeystroke()
      if (!isTypingTarget(e.target)) return
      const pid = pidRef.current
      if (!shouldSend(pid, Date.now())) return
      // 心跳丢一次无所谓,但绝不能让它在键盘事件里抛出去打断打字本身。
      try {
        window.api.project.noteTyping(pid)
      } catch {
        /* 忽略 */
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])
}
