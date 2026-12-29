import { LOCAL_READ, type SelenaToolMetaTable } from './types'

export const MISC_TOOL_META = {
  push_notice: { class: 'write', label: '发一条提醒', effect: '会在本机弹一条通知(进 🔔 通知和系统通知),不往外发' },
  // 沉淀技能归写:改的是她之后每一次对话会加载的东西(同 remember)。
  save_skill: { class: 'write', label: '沉淀一份技能', effect: '会在本机写一份技能文档,以后遇到相似的事会自动加载' },
  list_recent_sessions: { class: 'read', label: '看最近的对话', effect: LOCAL_READ },
  // 把这段对话里没接上的 MCP 重新接上。**归读,而且这条要写清楚为什么** ——
  // 它确实"改"了一样东西(这段会话的工具表),第一眼像写操作:
  //   ① 但它给不出任何用户没批准的能力:接回来的只可能是 `buildMcpServers()` 里的那些,
  //      也就是用户自己在 设置→扩展 里配好并打开的那几台。它**加不出**新东西。
  //   ② 接回来的每个工具照旧一次不落地过 `decideButlerTool` —— 在「只看不动」档下,某台
  //      ops 服务的写工具接回来了也照样被拒。所以不存在提权。
  //   ③ 反过来归写的代价是实打实的:「只看不动」档的意义是**能查**,而她能查的东西有一半
  //      在外部 MCP 上(prom_* 之类)。那台服务恰好在建会话那一刻没起来的话,归写就等于
  //      这一档在这段会话里再也救不回来 —— 一次容器抖动变成一整段对话的能力残废。
  // 不传参数时它更明显是读(只报一遍各台的连接状态,什么都不动)。
  reconnect_tools: { class: 'read', label: '重连工具', effect: '会把这段对话里断开的工具服务重新接上,不改任何数据' }
} as const satisfies SelenaToolMetaTable

export const SECRET_TOOL_META = {
  request_secret: { class: 'write', label: '向你要一个密钥', effect: '会弹一张卡让你粘贴密钥,值不进对话、日志和 AI 看到的内容' }
} as const satisfies SelenaToolMetaTable
