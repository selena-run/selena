import { describe, expect, it } from 'vitest'
import type { SkillMetadata, ThreadGoal } from './codex-protocol.gen'
import { codexCommandList, codexSkillsOf, codexTextInput, codexUserTextOf, collapseUserCommand, expandUserCommand, usableUserCommands, goalStatusText, goalStoppedText, parseCodexCommand } from './codex-commands'

const skill = (name: string, over: Record<string, unknown> = {}): SkillMetadata => ({ name, description: `${name} 的说明`, path: `/s/${name}/SKILL.md`, enabled: true, scope: 'user', ...over }) as unknown as SkillMetadata

describe('parseCodexCommand', () => {
  it.each([
    ['/compact', { kind: 'compact', extra: false }],
    ['/compact 留下接口', { kind: 'compact', extra: true }],
    ['/review', { kind: 'review', target: { type: 'uncommittedChanges' } }],
    ['/review 只看\n并发', { kind: 'review', target: { type: 'custom', instructions: '只看\n并发' } }],
    ['/goal', { kind: 'goal', op: 'show' }],
    ['/goal Pause', { kind: 'goal', op: 'pause' }],
    ['/goal 继续', { kind: 'goal', op: 'resume' }],
    ['/goal clear', { kind: 'goal', op: 'clear' }],
    ['/goal clear 掉旧缓存', { kind: 'goal', op: 'set', objective: 'clear 掉旧缓存' }]
  ])('%s', (text, want) => expect(parseCodexCommand(text)).toEqual(want))

  it.each(['/reviewer', '/usr/bin/env 是什么', '看看 /review', '/tidy', 'review'])('不是命令,照正文走:%s', (text) => expect(parseCodexCommand(text)).toBeNull())
})

describe('技能', () => {
  it('停用的不列;和内置命令重名、自己重名的只留一条', () => {
    const skills = codexSkillsOf({ data: [{ cwd: '/w', errors: [], skills: [skill('tidy'), skill('off', { enabled: false }), skill('review'), skill('tidy')] }] } as never)
    expect(codexCommandList(skills).map((c) => c.name)).toEqual(['compact', 'review', 'goal', 'tidy'])
    expect(codexCommandList(skills)[1]?.source).toBeUndefined()
  })

  it('`/技能 参数` → 技能输入 + `$技能 参数`;历史里再写回去;不认识的原样', () => {
    const input = codexTextInput('/tidy 一下\n再说', [skill('tidy')])
    expect(input).toEqual([
      { type: 'skill', name: 'tidy', path: '/s/tidy/SKILL.md' },
      { type: 'text', text: '$tidy 一下\n再说', text_elements: [] }
    ])
    expect(codexUserTextOf(input as never)).toBe('/tidy 一下\n再说')
    expect(codexTextInput('/tidyup', [skill('tidy')])).toEqual([{ type: 'text', text: '/tidyup', text_elements: [] }])
  })
})

describe('目标的说法', () => {
  const goal = (status: ThreadGoal['status'], timeUsedSeconds = 7): ThreadGoal => ({ threadId: 'T1', objective: '修好测试', status, tokenBudget: null, tokensUsed: 4641, timeUsedSeconds, createdAt: 1, updatedAt: 2 }) as ThreadGoal

  it('看进度', () => {
    expect(goalStatusText(null)).toContain('现在没有目标')
    expect(goalStatusText(goal('active'))).toBe('目标(进行中):修好测试 —— 用了 4,641 token、7 秒。')
    expect(goalStatusText(goal('paused', 600))).toContain('10 分钟')
  })

  it('自己停下来的各说一句;进行中 / 暂停不说', () => {
    expect(goalStoppedText(goal('complete'))?.level).toBe('info')
    for (const s of ['blocked', 'usageLimited', 'budgetLimited'] as const) expect(goalStoppedText(goal(s))?.level).toBe('warn')
    expect(goalStoppedText(goal('active'))).toBeNull()
    expect(goalStoppedText(goal('paused'))).toBeNull()
  })
})

describe('自定义斜杠命令', () => {
  const ship = { slug: 'ship', description: '发版', body: '发 $ARGUMENTS 版,再说一遍 $ARGUMENTS' }
  const plain = { slug: 'notes', description: '写说明', body: '写更新说明' }

  it('展开:有 $ARGUMENTS 就地换,没有就接在末尾;不认识的原样;能还原成他打的那句', () => {
    const textOf = (t: string): string => (codexTextInput(t, [], [ship, plain])[0] as { text: string }).text
    expect(textOf('/ship 1.2')).toContain('发 1.2 版,再说一遍 1.2')
    expect(textOf('/notes 简短\n两段')).toContain('写更新说明')
    expect(textOf('/notes 简短\n两段')).toContain('ARGUMENTS: 简短\n两段')
    expect(textOf('/notes')).not.toContain('ARGUMENTS')
    expect(textOf('/shipping 1')).toBe('/shipping 1')
    for (const t of ['/ship 1.2', '/notes 简短\n两段', '/notes']) {
      expect(collapseUserCommand(textOf(t))).toBe(t)
      expect(codexUserTextOf(codexTextInput(t, [], [ship, plain]) as never)).toBe(t)
    }
  })

  it('参数里的 `$&` 这类替换记号原样进正文', () => {
    expect(expandUserCommand(ship, '$& $1')).toContain('发 $& $1 版')
  })

  it('他自己写的普通消息不会被当成命令收起来', () => {
    expect(collapseUserCommand('讲讲 <command-name>/x</command-name>')).toBe('讲讲 <command-name>/x</command-name>')
  })

  it('列表:内置 > 自定义 > 技能,重名只留前面那条', () => {
    const list = codexCommandList([skill('ship'), skill('tidy')], [ship, { ...plain, slug: 'review' }])
    expect(list.map((c) => c.name)).toEqual(['compact', 'review', 'goal', 'ship', 'tidy'])
    expect(list.find((c) => c.name === 'ship')?.description).toContain('发版')
    expect(usableUserCommands([ship, { ...plain, slug: 'review' }]).map((c) => c.slug)).toEqual(['ship'])
  })
})
