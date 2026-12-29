// ─────────────────────────────────────────────────────────────────────────────
// Codex 会话的斜杠命令:/compact、/review、/goal、用户自定义的命令和技能(12-23)
// ─────────────────────────────────────────────────────────────────────────────
//
// app-server 不解析斜杠命令 —— 那是 Codex 自己的终端界面做的,`/review` 当正文发过去就是一句普通提问。这里把
// 输入框里打的命令换成对应的 RPC(时序在 codex-session.ts),并把能用的列给 `/` 菜单。
//
// 技能:`$名字` 是 Codex 自己的写法;12-23 实测(0.180.0)`[{type:'skill',name,path},{type:'text',text:'$名字 参数'}]`
// 和光发 `$名字 参数` 都生效。带 path 的那种不用 Codex 再去猜是哪一个,用它。
//
// 自定义命令(设置里那份,和 Claude 对话共用):Codex 没有「命令」这个东西,这里自己展开成正文发过去。前面带一段和
// Claude Code 记录里一样的标记(`<command-name>` / `<command-args>`),模型看得出这是哪条命令,历史里也能还原成他打的 `/名字 参数`。
//
// R7:不许 import electron。纯函数。

import type { SlashCommandInfo } from '../../../shared/agent'
import type { ReviewTarget, SkillMetadata, SkillsListResponse, ThreadGoal, UserInput } from './codex-protocol.gen'

export type CodexCommand =
  | { kind: 'compact'; extra: boolean }
  | { kind: 'review'; target: ReviewTarget }
  | { kind: 'goal'; op: 'show' | 'pause' | 'resume' | 'clear' }
  | { kind: 'goal'; op: 'set'; objective: string }

const GOAL_OPS: Record<string, 'pause' | 'resume' | 'clear'> = {
  pause: 'pause',
  暂停: 'pause',
  resume: 'resume',
  继续: 'resume',
  clear: 'clear',
  清除: 'clear'
}

/** 认得的内置命令 → 结构;别的(技能、普通正文、`/usr/bin/…` 这种路径)→ null,照正文走。 */
export function parseCodexCommand(text: string): CodexCommand | null {
  const m = /^\/(compact|review|goal)(?:\s+([\s\S]+))?$/.exec(text.trim())
  if (!m) return null
  const arg = (m[2] ?? '').trim()
  // `/compact` 带了话:app-server 的压缩不收说明,按正文走会变成一句提问 —— 照压,说明丢掉(`extra`,session 里会说一声)。
  if (m[1] === 'compact') return { kind: 'compact', extra: arg !== '' }
  if (m[1] === 'review') return { kind: 'review', target: arg ? { type: 'custom', instructions: arg } : { type: 'uncommittedChanges' } }
  if (!arg) return { kind: 'goal', op: 'show' }
  const op = GOAL_OPS[arg.toLowerCase()]
  return op ? { kind: 'goal', op } : { kind: 'goal', op: 'set', objective: arg }
}

const BUILTIN: readonly SlashCommandInfo[] = [
  { name: 'compact', description: '整理记忆:把前面的对话压缩成摘要,腾出上下文', argumentHint: '' },
  { name: 'review', description: '让 Codex 评审代码,只看不改。不带说明时看还没提交的改动', argumentHint: '[评审什么]' },
  { name: 'goal', description: '定一个目标,Codex 一轮接一轮自己做到完成。不带内容时看进度', argumentHint: '[目标 | pause | resume | clear]' }
]

/** `skills/list` 的回包 → 这个目录下能用的技能(停用的不要)。 */
export function codexSkillsOf(r: SkillsListResponse): SkillMetadata[] {
  return r.data.flatMap((e) => e.skills).filter((s) => s.enabled)
}

/** 用户自定义的一条命令(main/user-commands.ts 的形状)。 */
export interface CodexUserCommand {
  slug: string
  description: string
  body: string
}

/** 和内置命令重名的让位:打出来的是内置那条。 */
export const usableUserCommands = (commands: readonly CodexUserCommand[]): CodexUserCommand[] => commands.filter((c) => !BUILTIN.some((b) => b.name === c.slug))

/** `/` 菜单的单子。重名时的先后:内置 > 自定义 > 技能(和展开时同一个顺序)。 */
export function codexCommandList(skills: readonly SkillMetadata[], commands: readonly CodexUserCommand[] = []): SlashCommandInfo[] {
  const out = [...BUILTIN, ...usableUserCommands(commands).map((c): SlashCommandInfo => ({ name: c.slug, description: c.description, argumentHint: '' }))]
  const seen = new Set(out.map((c) => c.name))
  for (const s of skills) {
    if (seen.has(s.name)) continue
    seen.add(s.name)
    out.push({ name: s.name, description: s.interface?.shortDescription || s.shortDescription || s.description, argumentHint: '', source: s.pluginId ? 'plugin' : 'skill' })
  }
  return out
}

/** 正文里写了 `$ARGUMENTS` 就填进去;没写、又带了参数,接在末尾(和 Claude Code 一样)。 */
export function expandUserCommand(c: CodexUserCommand, args: string): string {
  const body = c.body.includes('$ARGUMENTS') ? c.body.split('$ARGUMENTS').join(args) : args ? `${c.body}\n\nARGUMENTS: ${args}` : c.body
  return `<command-name>/${c.slug}</command-name>\n<command-args>${args}</command-args>\n\n${body}`
}

const EXPANDED_RE = /^<command-name>(\/[^\s<]+)<\/command-name>\s*<command-args>([\s\S]*?)<\/command-args>[\s\S]*$/

/** 展开过的自定义命令 → 他当时打的 `/名字 参数`;别的原样。 */
export function collapseUserCommand(text: string): string {
  const m = EXPANDED_RE.exec(text)
  return m ? (m[2].trim() ? `${m[1]} ${m[2].trim()}` : m[1]) : text
}

/** `/名字 参数` → 自定义命令展开成正文,技能换成 Codex 的技能输入;都不是就原样当正文。 */
export function codexTextInput(text: string, skills: readonly SkillMetadata[], commands: readonly CodexUserCommand[] = []): UserInput[] {
  const m = /^\/(\S+)([\s\S]*)$/.exec(text)
  const c = m ? usableUserCommands(commands).find((x) => x.slug === m[1]) : undefined
  if (m && c) return [{ type: 'text', text: expandUserCommand(c, m[2].trim()), text_elements: [] }]
  const s = m ? skills.find((x) => x.name === m[1]) : undefined
  if (!m || !s) return [{ type: 'text', text, text_elements: [] }]
  return [
    { type: 'skill', name: s.name, path: s.path },
    { type: 'text', text: `$${s.name}${m[2]}`, text_elements: [] }
  ]
}

/** 历史里的一句用户输入:展开过的命令、带技能的那种都写回他打的 `/名字`。 */
export function codexUserTextOf(parts: ReadonlyArray<{ type: string; text?: string; name?: string }>): string {
  const skill = parts.find((p) => p.type === 'skill' && typeof p.name === 'string')?.name
  return parts
    .filter((p) => p.type === 'text' && typeof p.text === 'string')
    .map((p) => (skill && p.text?.startsWith(`$${skill}`) ? `/${(p.text as string).slice(1)}` : collapseUserCommand(p.text as string)))
    .join('\n')
}

const GOAL_STATUS: Record<ThreadGoal['status'], string> = {
  active: '进行中',
  paused: '已暂停',
  blocked: '卡住了',
  usageLimited: '额度用完,停下了',
  budgetLimited: '到了 token 预算,停下了',
  complete: '已完成'
}

const goalCost = (g: ThreadGoal): string => {
  const min = Math.round(g.timeUsedSeconds / 60)
  return `用了 ${g.tokensUsed.toLocaleString('en-US')} token、${min >= 1 ? `${min} 分钟` : `${g.timeUsedSeconds} 秒`}`
}

/** `/goal` 看状态时的那一行。 */
export function goalStatusText(g: ThreadGoal | null): string {
  if (!g) return '现在没有目标。`/goal 要做成的事` 就能定一个,Codex 会一轮接一轮做到完成。'
  return `目标(${GOAL_STATUS[g.status] ?? g.status}):${g.objective} —— ${goalCost(g)}。`
}

/** 目标自己停下来时(做完、卡住、撞上限)说的那一句;进行中 / 暂停不在这里说。 */
export function goalStoppedText(g: ThreadGoal): { level: 'info' | 'warn'; text: string } | null {
  switch (g.status) {
    case 'complete':
      return { level: 'info', text: `目标完成了 —— ${goalCost(g)}。` }
    case 'blocked':
      return { level: 'warn', text: 'Codex 说这个目标卡住了,先停在这里。看完上面的说明,可以直接回复它,或者发 /goal resume 让它接着做。' }
    case 'usageLimited':
      return { level: 'warn', text: '额度用完了,目标先停下。额度恢复后发 /goal resume 接着做。' }
    case 'budgetLimited':
      return { level: 'warn', text: '目标用满了它的 token 预算,先停下了。发 /goal resume 可以接着做。' }
    default:
      return null
  }
}
