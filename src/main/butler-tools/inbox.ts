// 「待裁决」(GTD inbox):候选待办的提议 / 查看 / 接受。P2-1 从 butler-tools.ts 按域拆出来,
// 见该目录 index.ts 文件头的整体说明。

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { text } from './shared'
import { acceptProposal, addProposal, getSnapshot as getButler } from '../butler'
import { DEFAULT_TASK_LIMIT, MAX_TASK_LIMIT } from '../butler-task-view'

/** 一次 accept_inbox_item 最多接受几条(待裁决本身上限 200,一次全塞进清单不像是真意图)。 */
const MAX_ACCEPT_IDS = 20

export function inboxTools(): Array<SdkMcpToolDefinition<any>> {
  return [
  tool(
    'propose_to_inbox',
    '把一条「候选待办」放进「待裁决」,等用户自己决定要不要正式加入待办清单(GTD inbox)。当你从对话里发现一件"以后可能要做的事",但不确定用户是否真要做时,用这个,而不是直接建待办。',
    {
      title: z.string().describe('待办的简短标题'),
      notes: z.string().optional().describe('补充说明(可选)'),
      scheduled: z.string().optional().describe('建议的计划时间,ISO 8601(可选)'),
      deadline: z.string().optional().describe('建议的截止时间,ISO 8601(可选)'),
      tags: z.array(z.string()).optional().describe('标签(可选)')
    },
    async (args) => {
      const p = addProposal({ ...args, source: 'chat' }, 'chat')
      return text(`已放进「待裁决」:「${p.title}」。用户可在 ✦ 助理里决定是否加入待办清单。`)
    }
  ),
  tool(
    'list_inbox',
    '看「待裁决」里的候选待办(只读)。这些是扫描/你自己提议出来的"可能要做的事",还不在正式清单里。**要把某条转成正式待办之前,先用它拿到真实 id**,不要猜。',
    { limit: z.number().optional().describe(`最多几条,默认 ${DEFAULT_TASK_LIMIT},上限 ${MAX_TASK_LIMIT}`) },
    async (args) => {
      const all = getButler().proposals
      // 空的时候别让她把「空」说成「扫描没落地」:候选是哪一家扫出来的、扫没扫成,各来源有自己的工具查。
      if (all.length === 0) return text('「待裁决」是空的(没有候选待办)。扫描成没成要问送候选的那一家(它们各自的工具)。')
      const limit =
        typeof args.limit === 'number' && args.limit > 0 ? Math.min(Math.floor(args.limit), MAX_TASK_LIMIT) : DEFAULT_TASK_LIMIT
      const shown = all.slice(0, limit)
      const lines = shown.map(
        (p) => `${p.id} · ${p.title}${p.notes ? ` —— ${p.notes}` : ''}`
      )
      const tail = all.length > shown.length ? [`(共 ${all.length} 条,只显示了前 ${shown.length} 条)`] : []
      // ⚠️ 这里的条数曾经被批量改文案的正则吃掉,
      // 于是她读到的是「待裁决」里有  条 —— 一个空洞,她只能自己数或者含糊其辞。
      return text([`「待裁决」里有 ${all.length} 条:`, ...lines, ...tail].join('\n'))
    }
  ),
  tool(
    'accept_inbox_item',
    '把待裁决里的候选**正式加入待办清单**(等于用户在 ✦ 助理里点了「接受」),可以一次多条。id 必须来自 list_inbox(或送候选那个工具)的返回。只在用户明确说要加的时候用;用户说「不用管/忽略」时**什么都不要做** —— 你没有忽略/删除的工具,那由用户自己点。',
    {
      ids: z.array(z.string()).describe('要加进清单的候选 id(来自 list_inbox 或送候选那个工具),可以一次给多条')
    },
    async (args) => {
      const ids = (Array.isArray(args.ids) ? args.ids : []).filter((s) => typeof s === 'string' && s.trim()).slice(0, MAX_ACCEPT_IDS)
      if (ids.length === 0) return text('没给 id。请先用 list_inbox 拿到真实 id 再调。')
      // 标题要在接受**之前**取:acceptProposal 会把 proposal 从待裁决里移走。
      const titles = new Map(getButler().proposals.map((p) => [p.id, p.title]))
      const ok: string[] = []
      const missing: string[] = []
      for (const id of ids) {
        if (acceptProposal(id).ok) ok.push(titles.get(id) ?? id)
        else missing.push(id)
      }
      const parts: string[] = []
      if (ok.length) parts.push(`已加进待办清单 ${ok.length} 条:${ok.map((t) => `「${t}」`).join('、')}。`)
      if (missing.length)
        parts.push(
          `这些 id 在「待裁决」里找不到(可能已经被裁决过,或者 id 是猜的):${missing.join('、')} —— 请重新 list_inbox 拿当前的 id。`
        )
      return text(parts.join('\n'))
    }
  )
  ]
}
