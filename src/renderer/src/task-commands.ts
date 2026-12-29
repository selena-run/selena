// 待办那几条 ⌃C 命令(shared/store.ts 的 TASK_COMMANDS)落到哪一条待办上、由谁来做。
//
// 清单上的单键只认「光标停着的那一行」;这几条打着字也按得动,所以还认「正摊开看着的那条」。
//
// ⚠️ 待办面板不登记进 local-command.ts(谁认领一块 DOM,落在里面的命令就全归它答):备注编辑器、标题框、
//    搜索框都在这块面板里,认领了的话 ⌃C ⌃C、⌃K 这些本来归它们的命令就到不了了。

import { useEffect, useRef } from 'react'
import type { TaskCommand } from '../../shared/store'
import type { OrgTask } from '../../shared/tasks'
import { commandFocus } from './local-command'

/** 做成了返回 null,没做成返回为什么。 */
type Run = (id: TaskCommand) => string | null

interface Panel {
  run: Run
  /** 光标说的是哪一条的 id。 */
  at: () => string | undefined
}
let panel: Panel | null = null

/** 待办没开着 = undefined。 */
export const runTaskCommand = (id: TaskCommand): string | null | undefined => panel?.run(id)

/** 待办开着、光标说的是其中一条:它的 id。开始计时那条命令(clock-commands.ts)和 ⌃C 那几条认的是同一条。 */
export const taskAtHand = (): string | undefined => panel?.at()

/** 待办面板开着的时候由它来做。 */
export function useTaskCommands(active: boolean, run: Run, at: Panel['at']): void {
  const latest = useRef({ run, at })
  latest.current = { run, at }
  useEffect(() => {
    if (!active) return
    const mine: Panel = { run: (id) => latest.current.run(id), at: () => latest.current.at() }
    panel = mine
    return () => {
      if (panel === mine) panel = null
    }
  }, [active])
}

export interface TaskPoint {
  task: OrgTask
  /** 光标此刻在哪个元素上 —— 弹层收起之后要还回去的地方。 */
  el: HTMLElement
  /** 弹层贴着谁:清单上是那一行,详情里是「截止」那一行(折着就是标题那一行)。 */
  anchor: HTMLElement
}

/**
 * 说的是哪一条:光标在的那一行(行里的按钮也算)→ 贴着卡弹的那张小卡 → 摊开着的详情。
 *
 * 录入框、搜索框、筛选那些不算:人盯着的是正在写的字,改到一条没看着的待办上去是最坏的结果。
 * 重复待办预告的那几行也不算,理由同 tasks.tsx 的 focusedTask。
 */
export function taskAtPoint(tasks: readonly OrgTask[], shown: OrgTask | null, body: HTMLElement | null): TaskPoint | null {
  const el = commandFocus()
  if (!(el instanceof HTMLElement)) return null
  const on = el.closest<HTMLElement>('[data-tid], .tv-card, .tp-card, [data-qd]')
  if (on) {
    const task = tasks.find((t) => t.id === (on.dataset.tid ?? on.dataset.qd))
    return task ? { task, el, anchor: on } : null
  }
  // 停在面板自己身上(没有哪一行拿着光标)、右边摊着一条:说的就是它。
  const side = body?.querySelector<HTMLElement>('.tv-detail')
  if (!shown || !side || (el !== body && !el.closest('.tv-detail, .tv-side'))) return null
  const at = side.querySelector<HTMLElement>('[data-when="deadline"]') ?? side.querySelector<HTMLElement>('.tv-d-head')
  return { task: shown, el, anchor: at ?? side }
}
