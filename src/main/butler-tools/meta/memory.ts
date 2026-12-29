import { LOCAL_READ, type SelenaToolMetaTable } from './types'

// 长期记忆:查是读。**remember / forget 归写**(它们会改她之后每一次对话的系统提示 ——
// 「只看不动」档下如实拒掉,提示里也会跟着改口,见 buildButlerToolGuide)。
export const MEMORY_TOOL_META = {
  remember: { class: 'write', label: '记住一件事', effect: '会改她的长期记忆(存在本机),之后每段对话都会带上' },
  recall: { class: 'read', label: '查记忆', effect: LOCAL_READ },
  forget: { class: 'write', label: '忘掉一件事', effect: '会从她的长期记忆(存在本机)里删掉一条' },
  // 查历史对话:纯本机只读(读 ~/.claude 下的 JSONL 索引),不联网、不改任何东西。
  search_history: { class: 'read', label: '翻以前的对话', effect: '只读本机的对话历史,不改任何东西' }
} as const satisfies SelenaToolMetaTable
