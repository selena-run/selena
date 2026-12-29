import { LOCAL_READ, type SelenaToolMetaTable } from './types'

// 常驻规矩:查是读。**watch_for / stop_watch 归写** —— 它们改的是"**之后会自己发生的事**",
// 比改一条待办更该在「只看不动」档下拒掉(立一条规矩等于给自己安排了未来的打扰)。
export const RULES_TOOL_META = {
  watch_for: { class: 'write', label: '盯着一件事', effect: '会在本机立一条常驻规矩:到点或情况出现时,她会自己去做' },
  list_watches: { class: 'read', label: '看她在盯什么', effect: LOCAL_READ },
  stop_watch: { class: 'write', label: '不用盯了', effect: '会撤掉本机的一条常驻规矩' }
} as const satisfies SelenaToolMetaTable
