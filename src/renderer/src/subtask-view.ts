import type { SubtaskView, Tab } from './chat-types'

/**
 * 「子代理进度」面板里一行的**取值 + 去重**(App.tsx 的 `SubtaskList` 只负责把这里算出来的
 * 字符串塞进 `.skill*` 那套结构)。
 *
 * 抽出来是因为原来那版把同一句话画了三遍:标题行写的是 `subagentType || description`,
 * 而 `subagentType` 只有 `Task` 工具派出去的**真子代理**才有(SDK 的 `task_started` 上
 * 明写「Subagent type for Task tool subagents」)——`local_bash` / `local_workflow` 这些
 * 任务没有它,标题就掉到 `description`,底下再原样画一遍 `description`;`task_notification`
 * 的 `summary` 对这类任务又常常就是描述原文,于是第三遍。这里统一按「和已经出现过的行
 * 相同就不再出一行」收口。
 */
export function subtaskRows(
  t: SubtaskView,
  formatTokens: (n: number) => string
): { title: string; lines: string[]; summary?: string } {
  // 标题优先取"这是个什么东西"(子代理类型 / workflow 名),都没有才退回描述——
  // 退回描述时下面那行就不再重复它。`taskId` 是最后的兜底,不该正常出现。
  const title = t.subagentType || t.workflowName || t.description || t.taskId

  const stats = [
    // 标题已经是子代理类型时不再重复标一次"子代理";其余情况(后台命令 / workflow / MCP)
    // 这个标签是这一行唯一能说明"它不是子代理"的信息,值得占一个位置。
    t.subagentType ? null : taskTypeLabel(t.taskType),
    t.lastToolName ? `最近调用:${t.lastToolName}` : null,
    typeof t.toolUses === 'number' ? `${t.toolUses} 次工具调用` : null,
    typeof t.totalTokens === 'number' ? `${formatTokens(t.totalTokens)} tokens` : null,
    typeof t.durationMs === 'number' ? `${Math.round(t.durationMs / 1000)}s` : null
  ]
    .filter(Boolean)
    .join(' · ')

  const lines: string[] = []
  const seen = new Set<string>([title])
  const push = (s: string | undefined | null): void => {
    if (!s || seen.has(s)) return
    seen.add(s)
    lines.push(s)
  }
  push(t.description)
  if (stats) {
    lines.push(stats)
    seen.add(stats)
  }
  // `summary` 单独拎出来,不塞进 `lines`:这是子代理自己写的自由文本,真子代理(Explore 那类)
  // 报回来的常是几百字的 markdown 总结(标题/加粗/代码块都有)——上面几行是我们自己拼的定长
  // 统计行,原样当纯文本摆没问题;这行要单独走 markdown 渲染 + 折叠预览,混在一起处理不了。
  const summary = t.summary && !seen.has(t.summary) ? t.summary : undefined
  if (t.error) lines.push(`⚠️ ${t.error}`)
  return { title, lines, summary }
}

/**
 * `summary` 折叠时的预览行——原样两行裁切的话,开头一串 `##`/`**`/反引号很扎眼(截图里那种
 * 效果)。这里只做粗略清洗,不追求还原语义:代码块整块吞掉(预览一两行放不下),标题/加粗/
 * 行内代码的标记去掉,换行折成空格。展开后走 ReactMarkdown 走完整渲染,这个函数不管那条路。
 */
export function subtaskSummaryPreview(summary: string): string {
  return summary
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s*\n\s*/g, ' ')
    .trim()
}

/** 悬停浮层里最多列几件。再多的给一句"另外还有 N 件没列出",不默默截掉。 */
const BG_HINT_MAX_ROWS = 8
/** 单件描述的字数上限(后台命令的描述常常就是整条命令,原样塞进浮层会撑成一大坨)。 */
const BG_HINT_MAX_DESC = 60

/** 标签悬停浮层里「后台还有几件活」那一段的结构化形态 —— 浮层按它排版,`bgTabHint` 拼成一句给读屏。 */
export interface BgTabSummary {
  /** 首行:件数 + 后果。后半句(会把它们一起掐掉)是这个标记存在的全部理由,不能省成「后台任务:2」。 */
  head: string
  rows: readonly { kind: string | null; taskId: string; desc: string }[]
  /** 没列出来的件数(> 0 时必须明说,不默默截掉)。 */
  rest: number
}

/**
 * 标签上「后台还有几件活」—— 没有就是 null(别给一句"0 件"占着)。
 *
 * 为什么落在**整枚标签**的悬停上而不只是那枚 14px 图标上:图标槽 `.tab__fav` 挂着
 * `aria-hidden`,读屏拿不到;而且鼠标扫过标签时多半落在标题文字上,不会正好停在那颗点上。
 *
 * 逐件列出 `类型 taskId · 描述`(2026-11-20 起)。只给个数的时候,点卡着不灭,人和 agent
 * 都只能去猜是哪件,理由见 chat-types 的 `bgTasks`。taskId 原样给出,是为了能直接拿去
 * `TaskStop`。
 */
export function bgTabSummary(t: Pick<Tab, 'bgTasks'>): BgTabSummary | null {
  const list = t.bgTasks ?? []
  if (!list.length) return null
  const rows = list.slice(0, BG_HINT_MAX_ROWS).map((x) => {
    const desc = x.description.replace(/\s+/g, ' ').trim()
    return {
      kind: taskTypeLabel(x.taskType),
      taskId: x.taskId,
      desc: desc.length > BG_HINT_MAX_DESC ? `${desc.slice(0, BG_HINT_MAX_DESC)}…` : desc
    }
  })
  return {
    head: `后台还有 ${list.length} 件活在跑 —— 关掉这条会话会把它们一起掐掉`,
    rows,
    rest: list.length - rows.length
  }
}

/** 同一段内容拼成纯文本(每行前带 `\n`),给标签的 `aria-description` 用;没有后台活就是空串。 */
export function bgTabHint(t: Pick<Tab, 'bgTasks'>): string {
  const s = bgTabSummary(t)
  if (!s) return ''
  const rows = s.rows.map((r) => `\n  · ${r.kind ? `${r.kind} ` : ''}${r.taskId}${r.desc ? ` · ${r.desc}` : ''}`)
  return `\n${s.head}${rows.join('')}${s.rest > 0 ? `\n  · 另外还有 ${s.rest} 件没列出` : ''}`
}

/** SDK 的 `task_type` 是开放字符串,认识的翻成人话,不认识的原样透出(总比吞掉强)。 */
function taskTypeLabel(taskType: string | undefined): string | null {
  switch (taskType) {
    case undefined:
    case '':
      return null
    case 'local_agent':
      return '子代理'
    case 'local_bash':
      return '后台命令'
    case 'local_workflow':
      return '工作流'
    case 'mcp_task':
      return 'MCP 任务'
    default:
      return taskType
  }
}
