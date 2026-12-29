import { CLOCK_WRITE, LOCAL_READ, TASKS_WRITE, type SelenaToolMetaTable } from './types'

export const TASKS_TOOL_META = {
  add_task: { class: 'write', label: '记一条待办', effect: TASKS_WRITE },
  list_tasks: { class: 'read', label: '查待办清单', effect: LOCAL_READ },
  // 「他此刻在做什么」(哪件待办在计时):纯读快照。**三档都要放行** —— 它存在的意义就是
  // 不让她凭记忆断言计时状态,而「只看不动」档下她照样会开这个口。
  current_task: { class: 'read', label: '看此刻在做什么', effect: LOCAL_READ },
  complete_task: { class: 'write', label: '把待办打勾', effect: TASKS_WRITE },
  reschedule_task: { class: 'write', label: '改待办时间', effect: TASKS_WRITE },
  set_task_state: { class: 'write', label: '改待办状态', effect: TASKS_WRITE },
  delete_task: { class: 'write', label: '删掉一条待办', effect: '会把本机的一条待办移进回收站(能恢复,工时不丢)' },
  clock_in: { class: 'write', label: '开始计时', effect: CLOCK_WRITE },
  clock_out: { class: 'write', label: '停止计时', effect: CLOCK_WRITE },
  add_time_entry: { class: 'write', label: '补记一段工时', effect: CLOCK_WRITE },
  reassign_clock_entries: { class: 'write', label: '把工时挪到另一条待办', effect: CLOCK_WRITE }
} as const satisfies SelenaToolMetaTable
