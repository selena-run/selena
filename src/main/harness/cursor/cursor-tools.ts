// ─────────────────────────────────────────────────────────────────────────────
// Cursor 的工具 → Claude 规范名(审批和显示共用一处)
// ─────────────────────────────────────────────────────────────────────────────
//
// 审批请求(onToolApproval 的 request)是权威:闸只看它。工具事件(ToolCall)只用来画。
//
// 两边都 fail-closed:审批请求认不出来 → null = 拒;工具事件认不出来 → `cursor:<类型>` 通用行,照样看得见它做了什么。
//
// R7:零 electron、零 IO。

import type { TodoItem, ToolFileChange } from '../../../shared/agent'
import type { CanonToolCall } from '../../permission-core'
import { parseUnifiedHunks } from '../codex/codex-translate'
import type { CursorApprovalRequest, CursorToolCall } from './cursor-protocol'

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
export const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

export function shQuote(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`
}

/** 改一个已有的文件:unified diff 拆成一块一块的 old/new。没有 diff 时是空改动 —— 闸只看路径,卡上不画内容。 */
export function editCall(path: string, diff: string): CanonToolCall {
  if (!diff.trim()) return { tool: 'Edit', input: { file_path: path, old_string: '', new_string: '' } }
  const edits = (parseMarkedDiff(diff) ?? parseUnifiedHunks(diff)).map((h) => ({ old_string: h.oldText, new_string: h.newText }))
  return edits.length === 1 ? { tool: 'Edit', input: { file_path: path, ...edits[0] } } : { tool: 'MultiEdit', input: { file_path: path, edits } }
}

/**
 * SDK 审批里给的 diff:没有 `@@` 头,每行是「标记 + 空格 + 正文」,两块之间夹一行 `...`。
 * 不是这种格式 → null,交给认 `@@` 的那个。
 */
function parseMarkedDiff(diff: string): Array<{ oldText: string; newText: string }> | null {
  const lines = diff.split('\n')
  if (lines.at(-1) === '') lines.pop()
  if (!lines.every((l) => l === '' || l === '...' || /^[+\- \\] /.test(l))) return null
  const out = [{ oldText: '', newText: '' }]
  for (const l of lines) {
    if (l === '...') out.push({ oldText: '', newText: '' })
    if (l === '...' || l.startsWith('\\')) continue // 后者是「文件末尾没有换行」
    const h = out[out.length - 1]
    const body = `${l.slice(2)}\n`
    if (l[0] !== '+') h.oldText += body
    if (l[0] !== '-') h.newText += body
  }
  return out
}

/** 审批请求 → 交给闸的调用。null = 有副作用但看不出要做什么 ⇒ 拒。 */
export function approvalCallOf(r: CursorApprovalRequest): CanonToolCall | null {
  switch (r.kind) {
    case 'shell':
      return str(r.command).trim() ? { tool: 'Bash', input: { command: r.command, ...(r.reason ? { description: r.reason } : {}) } } : null
    case 'write':
      if (!str(r.path)) return null
      return r.isNewFile ? { tool: 'Write', input: { file_path: r.path, content: str(r.diff) } } : editCall(r.path, str(r.diff))
    case 'delete':
      // Claude 没有删除工具,删文件走 rm;闸对 rm 会要求确认。
      return str(r.path) ? { tool: 'Bash', input: { command: `rm -- ${shQuote(r.path)}` } } : null
    case 'read':
      return str(r.path) ? { tool: 'Read', input: { file_path: r.path } } : null
    case 'mcp':
      return str(r.serverName) && str(r.toolName) ? { tool: `mcp__${r.serverName}__${r.toolName}`, input: asRecord(r.args) } : null
    default:
      return null
  }
}

/** 要画的一行。`title` / `detail` 给了就盖过 describeToolCall 的说法。 */
export interface CursorDisplay extends CanonToolCall {
  title?: string
  detail?: string
}

/** 没有对应 Claude 工具的那几个。 */
const OWN_TITLES: Record<string, string> = {
  readLints: '查看代码检查结果',
  generateImage: '生成图片',
  recordScreen: '录制屏幕',
  computerUse: '操作电脑',
  readTodos: '查看待办清单',
  await: '等待后台任务',
  applyAgentDiff: '应用子代理的改动'
}

/** 工具事件 → 要画的一行。 */
export function displayCallOf(tc: CursorToolCall): CursorDisplay {
  const a = asRecord(tc.args)
  switch (tc.type) {
    case 'shell':
      return { tool: 'Bash', input: { command: str(a['command']) } }
    case 'write':
      return { tool: 'Write', input: { file_path: str(a['path']), content: str(a['fileText']) } }
    case 'edit':
      return editCall(str(a['path']), diffOf(tc))
    case 'delete':
      return { tool: 'Bash', input: { command: `rm -- ${shQuote(str(a['path']))}` }, title: '删除文件' }
    case 'read':
      return { tool: 'Read', input: { file_path: str(a['path']), ...num(a, 'offset'), ...num(a, 'limit') } }
    case 'glob':
      return { tool: 'Glob', input: { pattern: str(a['globPattern']), ...(str(a['targetDirectory']) ? { path: a['targetDirectory'] } : {}) } }
    case 'grep':
      return { tool: 'Grep', input: { pattern: str(a['pattern']), ...(str(a['path']) ? { path: a['path'] } : {}), ...(str(a['glob']) ? { glob: a['glob'] } : {}) } }
    case 'ls':
      return { tool: 'LS', input: { path: str(a['path']) }, title: '查看目录', detail: str(a['path']) }
    case 'semSearch':
      return { tool: 'Grep', input: { pattern: str(a['query']) }, title: '按意思搜代码', detail: str(a['query']) }
    case 'mcp':
      return { tool: `mcp__${str(a['providerIdentifier']) || 'unknown'}__${str(a['toolName']) || 'unknown'}`, input: asRecord(a['args']) }
    case 'task': {
      const kind = asRecord(a['subagentType'])
      return { tool: 'Task', input: { description: str(a['description']), prompt: str(a['prompt']), subagent_type: str(kind['name']) || str(kind['kind']) } }
    }
    // SDK 1.7.0 不报这两样(连 callId 都不给),现在走不到这里。以后报了:.d.ts 里没有形状,字段名按常见写法认。
    case 'webSearch':
      return { tool: 'WebSearch', input: { query: str(a['query']) || str(a['searchTerm']) || str(a['search_term']) } }
    case 'webFetch':
      return { tool: 'WebFetch', input: { url: str(a['url']) } }
    default:
      return { tool: `cursor:${tc.type}`, input: a, title: OWN_TITLES[tc.type] ?? tc.type, detail: preview(tc.args) }
  }
}

/** edit 做完之后 result 里带的 diff。 */
export function diffOf(tc: CursorToolCall): string {
  const r = tc.result
  return r?.status === 'success' ? str(asRecord(r.value)['diffString']) : ''
}

export interface CursorToolOutcome {
  isError: boolean
  /** 工具的输出原文(命令输出、MCP 回的文字、报错)。 */
  output: string
}

export function outcomeOf(tc: CursorToolCall): CursorToolOutcome {
  const r = tc.result
  if (!r) return { isError: false, output: '' }
  if (r.status === 'error') {
    const e = r.error
    const rec = asRecord(e)
    return { isError: true, output: typeof e === 'string' ? e : str(rec['message']) || str(rec['error']) || '没有执行成功。' }
  }
  const v = asRecord(r.value)
  if (tc.type === 'shell') {
    const text = [str(v['stdout']), str(v['stderr'])].filter((s) => s.trim()).join('\n')
    const code = v['exitCode']
    const signal = str(v['signal'])
    const bad = (typeof code === 'number' && code !== 0) || signal !== ''
    return { isError: bad, output: text || (bad ? (signal ? `被信号 ${signal} 终止` : `退出码 ${code}`) : '') }
  }
  if (tc.type === 'mcp') {
    const text = (Array.isArray(v['content']) ? v['content'] : [])
      .map((c) => {
        const item = asRecord(c)
        const t = item['text']
        return typeof t === 'string' ? t : str(asRecord(t)['text']) || (item['image'] ? '[图片]' : '')
      })
      .filter(Boolean)
      .join('\n')
    return { isError: v['isError'] === true, output: text }
  }
  return { isError: false, output: '' }
}

const TODO_STATUS: Record<string, TodoItem['status']> = { pending: 'pending', inProgress: 'in_progress', completed: 'completed' }

/** updateTodos → 待办清单。结果里那份是合并后的全量,有就用它;取消了的不列。 */
export function todosOf(tc: CursorToolCall): TodoItem[] | null {
  const value = tc.result?.status === 'success' ? asRecord(tc.result.value)['todos'] : undefined
  const list = Array.isArray(value) ? value : asRecord(tc.args)['todos']
  if (!Array.isArray(list)) return null
  return list.map(asRecord).flatMap((t): TodoItem[] => {
    const content = str(t['content'])
    if (!content || t['status'] === 'cancelled') return []
    return [{ content, status: TODO_STATUS[str(t['status'])] ?? 'pending' }]
  })
}

/** 归一后的调用是不是带着看得见的改动(空改动不画 diff)。 */
export const hasHunks = (c: ToolFileChange): boolean => c.hunks.some((h) => h.oldText || h.newText)

function num(a: Record<string, unknown>, key: string): Record<string, number> {
  return typeof a[key] === 'number' ? { [key]: a[key] as number } : {}
}

function preview(v: unknown): string {
  try {
    const s = JSON.stringify(v, null, 2) ?? ''
    return s.length > 500 ? `${s.slice(0, 500)}…` : s
  } catch {
    return ''
  }
}
