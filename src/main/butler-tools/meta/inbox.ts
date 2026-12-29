import { LOCAL_READ, TASKS_WRITE, type SelenaToolMetaTable } from './types'

export const INBOX_TOOL_META = {
  list_inbox: { class: 'read', label: '看待裁决', effect: LOCAL_READ },
  accept_inbox_item: { class: 'write', label: '把候选加进清单', effect: TASKS_WRITE },
  propose_to_inbox: { class: 'write', label: '放进待裁决', effect: '会往本机的「待裁决」里放一条候选,等你决定要不要' }
} as const satisfies SelenaToolMetaTable
