import { describe, expect, it } from 'vitest'
import { compactTriggerAt } from '../../../shared/model-config'
import { codexAgentToml, codexToolSetup, codexUserSetup, type CodexUserAgent, type CodexUserSetupInput } from './codex-user-setup'

const agent = (over: Partial<CodexUserAgent> = {}): CodexUserAgent => ({ name: 'checker', description: '查一遍', prompt: '只看不改', ...over })

describe('工具开关', () => {
  it('没设:只打开待办,不拦任何东西', () => {
    expect(codexToolSetup({})).toEqual({ config: { tools: { update_plan: { enabled: true } } }, deny: [], noAsk: false, noAgents: false })
  })

  it('黑名单:能拿走的拿走,拿不走的进名单;带括号的规则和 MCP 工具原样进名单', () => {
    const t = codexToolSetup({ disallowedTools: ['WebSearch', 'Agent', 'AskUserQuestion', 'TodoWrite', 'Edit', 'Bash(rm:*)', 'mcp__x__y'] })
    expect(t.config).toEqual({ tools: { update_plan: { enabled: false } }, web_search: 'disabled', features: { multi_agent: false } })
    expect(new Set(t.deny)).toEqual(new Set(['Edit', 'Bash(rm:*)', 'mcp__x__y']))
    expect([t.noAsk, t.noAgents]).toEqual([true, true])
  })

  it('禁 Bash 但还能读:shell 留着、命令走名单拒;读也不许了才把 shell 拿走', () => {
    const ro = codexToolSetup({ tools: ['Read', 'Grep'] })
    expect(ro.config).not.toHaveProperty('features.shell_tool')
    expect(ro.deny).toEqual(expect.arrayContaining(['Bash', 'Edit', 'Write']))
    expect(codexToolSetup({ tools: ['WebSearch'] }).config).toMatchObject({ features: { shell_tool: false } })
  })
})

describe('子代理的角色文件', () => {
  it('引号、换行、反斜杠都转义;Claude 的模型名不写,别的照写', () => {
    const t = codexAgentToml(agent({ prompt: 'a "b"\nc\\d', model: 'sonnet' }))
    expect(t).toContain('developer_instructions = "a \\"b\\"\\nc\\\\d"')
    expect(t).not.toContain('model =')
    expect(codexAgentToml(agent({ model: 'gpt-6.3-astra' }))).toContain('model = "gpt-6.3-astra"')
    for (const m of ['inherit', 'claude-opus-5-6', 'haiku', 'us.anthropic.claude-x']) expect(codexAgentToml(agent({ model: m }))).not.toContain('model =')
  })

  it('关掉的工具:上网和 shell 真拿走;改文件拿不走,写进说明', () => {
    const t = codexAgentToml(agent({ tools: ['Read'] }))
    expect(t).toContain('web_search = "disabled"')
    expect(t).toContain('不要新建、修改或删除任何文件')
    expect(t).toContain('只运行读取类的命令')
    // [features] 是 TOML 的表:它后面不能再有顶层键
    expect(t.trim().split('[features]')[1]).not.toMatch(/^(model|web_search|name) =/m)
    expect(codexAgentToml(agent())).not.toContain('[features]')
  })
})

describe('codexUserSetup', () => {
  const setup = (over: Partial<CodexUserSetupInput> = {}) => codexUserSetup({ policy: {}, agents: [], writeAgentFile: (n) => `/ud/${n}.toml`, shell: null, ...over })

  it('子代理:config 里带绝对路径,说明里点名;写不进盘的那个不带', () => {
    const s = setup({ agents: [agent(), agent({ name: 'bad' })], writeAgentFile: (n) => (n === 'bad' ? null : `/ud/${n}.toml`) })
    expect(s.config['agents']).toEqual({ checker: { description: '查一遍', config_file: '/ud/checker.toml' } })
    expect(s.instructions).toContain('`checker`')
    expect(s.instructions).not.toContain('`bad`')
  })

  it('子代理工具关了:不写文件、不提', () => {
    const wrote: string[] = []
    const s = setup({ agents: [agent()], policy: { disallowedTools: ['Agent'] }, writeAgentFile: (n) => (wrote.push(n), n) })
    expect([s.config['agents'], wrote]).toEqual([undefined, []])
  })

  it('整理窗口:和 Claude 同一个触发点;0 / 缺席不带', () => {
    expect(setup({ compactWindow: 150_000 }).config['model_auto_compact_token_limit']).toBe(compactTriggerAt(150_000))
    for (const w of [undefined, 0, 1000]) expect(setup(w === undefined ? {} : { compactWindow: w }).config).not.toHaveProperty('model_auto_compact_token_limit')
  })

  it('shell:审批认得的位置才提,认不得的不提', () => {
    expect(setup({ shell: '/opt/homebrew/bin/bash' }).instructions).toContain('/opt/homebrew/bin/bash')
    expect(setup({ shell: '/nix/store/x/bin/bash' }).instructions).not.toContain('/nix')
  })
})
