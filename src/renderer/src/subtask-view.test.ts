import { describe, expect, it } from 'vitest'
import { bgTabHint, bgTabSummary, subtaskRows, subtaskSummaryPreview } from './subtask-view'
import type { SubtaskView } from './chat-types'

const fmt = (n: number): string => String(n)
const task = (over: Partial<SubtaskView>): SubtaskView => ({ taskId: 't1', status: 'running', ...over })

describe('subtaskRows', () => {
  it('没有 subagentType 时标题退回 description,底下不再把同一句话画第二遍', () => {
    const { title, lines } = subtaskRows(task({ description: 'Run typecheck', taskType: 'local_bash' }), fmt)
    expect(title).toBe('Run typecheck')
    expect(lines).toEqual(['后台命令'])
  })

  it('summary 和 description/标题重复时也不再出一行(截图里那三行重复的回归)', () => {
    const { title, lines } = subtaskRows(
      task({ description: 'List outdated deps', summary: 'List outdated deps', status: 'completed' }),
      fmt
    )
    expect(title).toBe('List outdated deps')
    expect(lines).toEqual([])
  })

  it('真子代理:标题是 subagentType,描述与摘要都不同 → summary 单独一个字段,统计行不重复标"子代理"', () => {
    const { title, lines, summary } = subtaskRows(
      task({
        subagentType: 'Explore',
        taskType: 'local_agent',
        description: '查一下依赖',
        summary: '找到 3 处',
        lastToolName: 'Grep',
        toolUses: 3,
        totalTokens: 500,
        durationMs: 2000
      }),
      fmt
    )
    expect(title).toBe('Explore')
    expect(lines).toEqual(['查一下依赖', '最近调用:Grep · 3 次工具调用 · 500 tokens · 2s'])
    expect(summary).toBe('找到 3 处')
  })

  it('workflow 用 meta.name 当标题,未知 task_type 原样透出而不是吞掉', () => {
    expect(subtaskRows(task({ workflowName: 'spec', taskType: 'local_workflow', description: '写规格' }), fmt)).toEqual({
      title: 'spec',
      lines: ['写规格', '工作流']
    })
    expect(subtaskRows(task({ description: '干活', taskType: 'some_new_kind' }), fmt).lines).toEqual(['some_new_kind'])
  })

  it('error 永远单独成行(即使和描述撞了也要标出来)', () => {
    const { lines } = subtaskRows(task({ description: '炸了', error: '炸了', status: 'failed' }), fmt)
    expect(lines).toEqual(['⚠️ 炸了'])
  })
})

describe('subtaskSummaryPreview', () => {
  it('洗掉标题/加粗/行内代码的标记,折叠换行,代码块整块吞掉', () => {
    const raw = '## 结论\n\n**要点**是 `foo()`\n\n```ts\nconst x = 1\n```\n\n完了'
    expect(subtaskSummaryPreview(raw)).toBe('结论 要点是 foo() 完了')
  })
})

describe('bgTabHint', () => {
  const task = (taskId: string, taskType: string, description: string) => ({ taskId, taskType, description })

  it('没有后台活 ⇒ 空串,不给一句「0 件」占着', () => {
    expect(bgTabHint({})).toBe('')
    expect(bgTabHint({ bgTasks: [] })).toBe('')
  })

  // ★ 2026-11-20 真机:点亮着、tooltip 只说「1 件」,结果去杀了两个不相干的 OS 进程。
  //   列出 taskId 才能一句 TaskStop 结掉它。
  it('★ 逐件列出「类型 taskId · 描述」,首行的后果提示原样保留', () => {
    const s = bgTabHint({
      bgTasks: [task('b0vfrtbt6', 'local_bash', 'rg -n ICounter'), task('a2fc96ec', 'local_agent', 'T17 residuals')]
    })
    expect(s).toBe(
      '\n后台还有 2 件活在跑 —— 关掉这条会话会把它们一起掐掉' +
        '\n  · 后台命令 b0vfrtbt6 · rg -n ICounter' +
        '\n  · 子代理 a2fc96ec · T17 residuals'
    )
  })

  it('不认识的类型原样透出;描述折成一行并截到 60 字', () => {
    const long = 'x'.repeat(70)
    const s = bgTabHint({ bgTasks: [task('m1', 'monitor_x', `line1\n  ${long}`)] })
    expect(s).toContain('· monitor_x m1 · line1 ')
    expect(s).toContain('…')
    expect(s.split('\n')).toHaveLength(3)
  })

  it('超过 8 件 ⇒ 列 8 件,再明说另外还有几件 —— 不默默截掉', () => {
    const list = Array.from({ length: 11 }, (_, i) => task(`t${i}`, 'local_bash', `cmd ${i}`))
    const s = bgTabHint({ bgTasks: list })
    expect(s).toContain('后台还有 11 件')
    expect(s).toContain('t7')
    expect(s).not.toContain('t8 ')
    expect(s).toContain('另外还有 3 件没列出')
  })
})

describe('bgTabSummary', () => {
  const task = (taskId: string, taskType: string, description: string) => ({ taskId, taskType, description })

  it('没有后台活 ⇒ null(浮层整段不画)', () => {
    expect(bgTabSummary({})).toBeNull()
    expect(bgTabSummary({ bgTasks: [] })).toBeNull()
  })

  it('结构化字段和字符串版逐项同源:类型翻译、描述截断、余数', () => {
    const list = Array.from({ length: 10 }, (_, i) => task(`t${i}`, i ? 'local_bash' : '', `cmd\n${i}`))
    const s = bgTabSummary({ bgTasks: list })!
    expect(s.head).toBe('后台还有 10 件活在跑 —— 关掉这条会话会把它们一起掐掉')
    expect(s.rows).toHaveLength(8)
    expect(s.rows[0]).toEqual({ kind: null, taskId: 't0', desc: 'cmd 0' })
    expect(s.rows[1]).toEqual({ kind: '后台命令', taskId: 't1', desc: 'cmd 1' })
    expect(s.rest).toBe(2)
  })
})
