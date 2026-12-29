import { describe, expect, it, vi } from 'vitest'
import type { AgentMode, PermissionDecision } from '../shared/agent'
import { createApprovalBroker, type BrokerCard, type BrokerConfig, type BrokerDeps } from './approval-broker'
import { STRICT_GATE, type McpGate } from './permission-core'

const CWD = '/proj'

/** Claude 本机的配置(P1a-2 绑定的就是这一份)。 */
const LOCAL: BrokerConfig = {
  cwd: CWD,
  runGate: false,
  simulateModes: false,
  extraFastAllow: new Set(['mcp__selena__request_secret']),
  integrationRead: true,
  cardCarriesAllowKey: false
}
/** Codex / Cursor 的配置。 */
const SIM: BrokerConfig = { cwd: CWD, runGate: true, simulateModes: true, integrationRead: true, cardCarriesAllowKey: false }

/** 认得一个集成 `jira`:get_issue 读、create_issue 写。 */
const INTEG_GATE: McpGate = {
  ...STRICT_GATE,
  toolClass: (server, tool) => (server === 'jira' ? (tool.startsWith('get') ? 'read' : 'write') : undefined)
}

function setup(cfg: BrokerConfig, over: Partial<BrokerDeps> & { allow?: string[]; deny?: string[]; answer?: PermissionDecision } = {}) {
  let perms = { allow: over.allow ?? [], deny: over.deny ?? [] }
  const table = new Set<string>()
  const audits: string[] = []
  const requestCard = vi.fn(async (_card: BrokerCard, _signal: AbortSignal): Promise<PermissionDecision> => over.answer ?? { behavior: 'allow' })
  const persistRules = vi.fn()
  const deps: BrokerDeps = {
    getPerms: () => perms,
    gate: over.gate ?? INTEG_GATE,
    requestCard: over.requestCard ?? requestCard,
    audit: (e) => audits.push(e.decision),
    alwaysAllowed: 'alwaysAllowed' in over ? over.alwaysAllowed : { has: (k) => table.has(k), add: (k) => void table.add(k) },
    persistRules,
    ...(over.intercept ? { intercept: over.intercept } : {}),
    ...(over.prepareDescribe ? { prepareDescribe: over.prepareDescribe } : {}),
    ...(over.editLands ? { editLands: over.editLands } : {})
  }
  const broker = createApprovalBroker(cfg, deps)
  const run = (tool: string, input: Record<string, unknown>, mode: AgentMode = 'edit', signal = new AbortController().signal) =>
    broker.decide({ tool, input, mode, signal })
  /** 换一份新对象(设置页存盘就是这样),不是原地改 —— 原地改的话快照也看得见,测不出"现读"。 */
  const setPerms = (next: { allow: string[]; deny: string[] }): void => {
    perms = next
  }
  return { broker, run, requestCard, persistRules, audits, table, setPerms }
}

const inProj = { file_path: '/proj/a.ts', content: 'x' }
const outProj = { file_path: '/etc/a.ts', content: 'x' }

describe('ApprovalBroker 判定顺序', () => {
  it('0 已中断 → 拒,不弹卡', async () => {
    const t = setup(LOCAL)
    const ac = new AbortController()
    ac.abort()
    const r = await t.run('Write', inProj, 'edit', ac.signal)
    expect(r).toMatchObject({ behavior: 'deny', message: '已停止。', via: 'stopped' })
    expect(t.requestCard).not.toHaveBeenCalled()
  })

  it('1 永不允许压过零副作用快放和额外放行', async () => {
    const t = setup(LOCAL, { deny: ['TodoWrite', 'Write'], allow: ['Write'] })
    expect(await t.run('TodoWrite', {})).toMatchObject({ behavior: 'deny', via: 'deny-list' })
    expect(await t.run('Write', inProj)).toMatchObject({ behavior: 'deny', via: 'deny-list' })
    expect(t.audits).toEqual(['deny-list', 'deny-list'])
  })

  it('1 永不允许压过 intercept(名单里写了 AskUserQuestion 就不问)', async () => {
    const intercept = vi.fn(async () => ({ behavior: 'allow' as const, updatedInput: {} }))
    const t = setup(LOCAL, { deny: ['AskUserQuestion'], intercept })
    expect(await t.run('AskUserQuestion', {})).toMatchObject({ behavior: 'deny', via: 'deny-list' })
    expect(intercept).not.toHaveBeenCalled()
  })

  it("1′ runGate:gate 的 deny 在 Broker 里生效(Codex 没有 hook)", async () => {
    const t = setup(SIM)
    // 运维档 MCP 默认关闭 → gate deny。不在任何名单里,也不是 Bash,只有 gate 认得。
    const r = await t.run('mcp__k8s__delete_pod', {})
    expect(r).toMatchObject({ behavior: 'deny', via: 'gate-deny' })
    expect(t.requestCard).not.toHaveBeenCalled()
  })

  it('1′ runGate=false(Claude):gate 的 deny 不在这儿判,交给 hook', async () => {
    const t = setup(LOCAL)
    await t.run('mcp__k8s__delete_pod', {})
    expect(t.requestCard).toHaveBeenCalledTimes(1)
  })

  it('2 零副作用工具和 extraFastAllow 直接放', async () => {
    const t = setup(LOCAL)
    for (const tool of ['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'mcp__selena__request_secret']) {
      expect(await t.run(tool, {})).toMatchObject({ behavior: 'allow', via: 'fast' })
    }
    expect(t.requestCard).not.toHaveBeenCalled()
    // extraFastAllow 是配置,不是全局:不配就弹卡。
    const t2 = setup({ ...LOCAL, extraFastAllow: undefined })
    await t2.run('mcp__selena__request_secret', {})
    expect(t2.requestCard).toHaveBeenCalledTimes(1)
  })

  it("2′ intercept 回 undefined 就接着判,回结论就用它的", async () => {
    const intercept = vi.fn(async (c: { tool: string }) =>
      c.tool === 'AskUserQuestion' ? { behavior: 'allow' as const, updatedInput: { answers: { q: 'a' } } } : undefined
    )
    const t = setup(LOCAL, { intercept })
    expect(await t.run('AskUserQuestion', {})).toMatchObject({ behavior: 'allow', via: 'intercept', updatedInput: { answers: { q: 'a' } } })
    await t.run('Write', inProj)
    expect(t.requestCard).toHaveBeenCalledTimes(1)
  })

  it('3 集成只读:integrationRead 开就放,关了弹卡', async () => {
    const t = setup(LOCAL)
    expect(await t.run('mcp__jira__get_issue', {})).toMatchObject({ behavior: 'allow', via: 'integration-read' })
    const t2 = setup({ ...LOCAL, integrationRead: false })
    await t2.run('mcp__jira__get_issue', {})
    expect(t2.requestCard).toHaveBeenCalledTimes(1)
  })

  it('4 红线硬拒压过额外放行', async () => {
    const t = setup(LOCAL, { allow: ['Bash'] })
    const r = await t.run('Bash', { command: 'rm -rf /' })
    expect(r).toMatchObject({ behavior: 'deny', via: 'redline' })
    expect(t.audits).toEqual(['redline-deny'])
  })

  it('4/5 裸 sudo:额外放行不认它,弹卡,结论带 forceAsk', async () => {
    const t = setup(LOCAL, { allow: ['Bash(sudo*)', 'Bash'] })
    const r = await t.run('Bash', { command: 'sudo ls' })
    expect(t.requestCard).toHaveBeenCalledTimes(1)
    expect(r).toMatchObject({ behavior: 'allow', via: 'card', forceAsk: true, card: { behavior: 'allow' } })
  })

  it('5 额外放行名单放行;集成写工具不认名单', async () => {
    const t = setup(LOCAL, { allow: ['WebSearch', 'mcp__jira__create_issue'] })
    expect(await t.run('WebSearch', { query: 'x' })).toMatchObject({ behavior: 'allow', via: 'allow-list' })
    await t.run('mcp__jira__create_issue', {})
    expect(t.requestCard).toHaveBeenCalledTimes(1)
  })

  it('6 edit 模拟:项目内改文件放,项目外照样弹卡', async () => {
    const t = setup(SIM)
    for (const tool of ['Write', 'Edit', 'MultiEdit']) {
      expect(await t.run(tool, inProj, 'edit')).toMatchObject({ behavior: 'allow', via: 'mode-edit' })
    }
    expect(t.requestCard).not.toHaveBeenCalled()
    await t.run('Write', outProj, 'edit')
    expect(t.requestCard).toHaveBeenCalledTimes(1)
  })

  it('6 edit 模拟只放项目内的文件系统命令子集,别的命令照样弹卡', async () => {
    const t = setup(SIM)
    expect(await t.run('Bash', { command: 'mkdir -p src/x && touch src/x/a.ts' }, 'edit')).toMatchObject({
      behavior: 'allow',
      via: 'mode-edit'
    })
    expect(t.audits).toEqual(['auto-allow-mode'])
    await t.run('Bash', { command: 'npm test' }, 'edit')
    await t.run('Bash', { command: 'mkdir /tmp/x' }, 'edit')
    expect(t.requestCard).toHaveBeenCalledTimes(2)
  })

  it('6 edit 模拟的命令子集同样只在 edit 下、只在 simulateModes 时', async () => {
    const t = setup(SIM)
    await t.run('Bash', { command: 'mkdir a' }, 'manual')
    expect(t.requestCard).toHaveBeenCalledTimes(1)
    const t2 = setup({ ...LOCAL, runGate: true })
    await t2.run('Bash', { command: 'mkdir a' }, 'edit')
    expect(t2.requestCard).toHaveBeenCalledTimes(1)
  })

  it('1 永不允许压过 edit 模拟的命令子集', async () => {
    const t = setup(SIM, { deny: ['Bash(rm*)'] })
    expect(await t.run('Bash', { command: 'rm a.ts' }, 'edit')).toMatchObject({ behavior: 'deny', via: 'deny-list' })
    expect(await t.run('Bash', { command: 'touch a.ts' }, 'edit')).toMatchObject({ behavior: 'allow', via: 'mode-edit' })
  })

  it('★ 6 edit 模拟不含 .git / .codex / .cursor / .claude:改文件、命令都弹卡,改文件的卡上说清为什么', async () => {
    const t = setup(SIM)
    for (const file_path of [
      '/proj/.git/config',
      '/proj/.GIT/hooks/pre-commit',
      '/proj/pkg/.git/config',
      '/proj/.git',
      '/proj/.codex/config.toml',
      '/proj/.cursor/hooks.json',
      '/proj/.claude/settings.json'
    ]) {
      expect(await t.run('Write', { file_path, content: 'x' }, 'edit'), file_path).toMatchObject({ via: 'card' })
      expect(t.requestCard.mock.lastCall![0].summary).toContain('所以编辑模式下也要问你')
    }
    expect((await t.run('Bash', { command: 'cp evil .git/config' }, 'edit')).via).toBe('card')
    expect(t.audits).not.toContain('auto-allow-mode')
    // 对照:名字只是像的照放;别的模式下本来就要问,不加那句
    expect(await t.run('Write', { file_path: '/proj/.gitignore', content: 'x' }, 'edit')).toMatchObject({ via: 'mode-edit' })
    await t.run('Write', outProj, 'edit')
    expect(t.requestCard.mock.lastCall![0].summary).not.toContain('所以编辑模式下也要问你')
  })

  it('★ 6 字面上在项目里、盘上落到别处的(软链)也弹卡;绑定方没给核对的口就只按字面判', async () => {
    const asked: string[] = []
    const t = setup(SIM, { editLands: (p) => (asked.push(p), !p.includes('g/')) })
    expect((await t.run('Write', { file_path: '/proj/g/config', content: 'x' }, 'edit')).via).toBe('card')
    expect((await t.run('Bash', { command: 'touch g/x' }, 'edit')).via).toBe('card')
    expect(asked).toEqual(['/proj/g/config', 'g/x'])
    expect((await t.run('Write', inProj, 'edit')).via).toBe('mode-edit')
    expect((await setup(SIM).run('Write', { file_path: '/proj/g/config', content: 'x' }, 'edit')).via).toBe('mode-edit')
  })

  it('5 / 7 / 8 人自己点过「以后都放」的,.git 里的照放', async () => {
    const git = { file_path: '/proj/.git/config', content: 'x' }
    expect(await setup(SIM, { allow: ['Write'] }).run('Write', git, 'edit')).toMatchObject({ via: 'allow-list' })
    const t = setup(SIM, { answer: { behavior: 'allow-always' } as PermissionDecision })
    expect((await t.run('Write', git, 'edit')).via).toBe('card')
    expect((await t.run('Write', git, 'edit')).via).not.toBe('card')
    const all = setup(SIM, { answer: { behavior: 'allow-all' } as PermissionDecision })
    expect((await all.run('Bash', { command: 'npm test' }, 'edit')).via).toBe('card')
    expect((await all.run('Write', git, 'edit')).via).not.toBe('card')
  })

  it('6 manual 不放改文件', async () => {
    const t = setup(SIM)
    await t.run('Write', inProj, 'manual')
    expect(t.requestCard).toHaveBeenCalledTimes(1)
  })

  it('6 plan:改文件(项目内外都)拒、集成写拒,命令照常弹卡', async () => {
    const t = setup(SIM)
    expect(await t.run('Write', inProj, 'plan')).toMatchObject({ behavior: 'deny', via: 'mode-plan' })
    expect(await t.run('NotebookEdit', { notebook_path: '/proj/a.ipynb' }, 'plan')).toMatchObject({ behavior: 'deny', via: 'mode-plan' })
    expect(await t.run('mcp__jira__create_issue', {}, 'plan')).toMatchObject({ behavior: 'deny', via: 'mode-plan' })
    await t.run('Bash', { command: 'npm test' }, 'plan')
    expect(t.requestCard).toHaveBeenCalledTimes(1)
  })

  it('4″ 只读命令:三种模式都直接放,不弹卡、记审计', async () => {
    const t = setup(SIM)
    for (const mode of ['manual', 'edit', 'plan'] as const) {
      expect(await t.run('Bash', { command: 'cat README.md | head -5' }, mode)).toMatchObject({ behavior: 'allow', via: 'read-only' })
      expect(await t.run('Bash', { command: "grep -rn 'foo' src 2>/dev/null && ls -la" }, mode)).toMatchObject({ behavior: 'allow', via: 'read-only' })
    }
    expect(t.requestCard).not.toHaveBeenCalled()
    expect(t.audits).toEqual(Array(6).fill('auto-allow-read-only'))
  })

  it('4″ 只读快放的边界:项目外 / 写文件 / 非只读命令照样弹卡', async () => {
    const t = setup(SIM)
    for (const command of ['cat /etc/passwd', 'cat ../x', 'ls ~', 'cat a > b', 'find . -delete', 'sort -o out a', 'git status', 'npm test']) {
      expect((await t.run('Bash', { command }, 'manual')).via).toBe('card')
    }
    expect(t.requestCard).toHaveBeenCalledTimes(8)
  })

  it('4″ 只读快放只在 simulateModes 时有(Claude 的只读命令 CLI 自己放,不进来)', async () => {
    const t = setup({ ...LOCAL, runGate: true })
    await t.run('Bash', { command: 'cat a' }, 'manual')
    expect(t.requestCard).toHaveBeenCalledTimes(1)
  })

  it('4″ 永不允许 / 裸 sudo 压过只读快放', async () => {
    const t = setup(SIM, { deny: ['Bash(cat*)'] })
    expect(await t.run('Bash', { command: 'cat a' }, 'manual')).toMatchObject({ behavior: 'deny', via: 'deny-list' })
    expect(await t.run('Bash', { command: 'sudo cat a' }, 'manual')).toMatchObject({ via: 'card', forceAsk: true })
  })

  it('4″/6 命令不在会话目录里跑(foreignCwd):只读快放和 edit 子集都不放', async () => {
    const t = setup(SIM)
    const run = (command: string, foreignCwd: boolean) =>
      t.broker.decide({ tool: 'Bash', input: { command }, mode: 'edit', signal: new AbortController().signal, foreignCwd })
    expect(await run('cat a', false)).toMatchObject({ via: 'read-only' })
    expect(await run('touch a', false)).toMatchObject({ via: 'mode-edit' })
    expect(await run('cat a', true)).toMatchObject({ via: 'card' })
    expect(await run('touch a', true)).toMatchObject({ via: 'card' })
  })

  it('4′ plan 的拒压过额外放行名单,项目外的写也拒(不看 gate 的 ask)', async () => {
    const t = setup(SIM, { allow: ['Write'] })
    expect(await t.run('Write', inProj, 'plan')).toMatchObject({ behavior: 'deny', via: 'mode-plan' })
    expect(await t.run('Write', outProj, 'plan')).toMatchObject({ behavior: 'deny', via: 'mode-plan' })
    // 同一份名单在 edit 下照常放(证明上面拒的是模式,不是名单没生效)。
    expect(await t.run('Write', outProj, 'edit')).toMatchObject({ behavior: 'allow', via: 'allow-list' })
  })

  it('4′ plan 的拒只在 simulateModes 时有(Claude 的 plan 由 SDK 管)', async () => {
    const t = setup({ ...LOCAL, runGate: true })
    await t.run('Write', inProj, 'plan')
    expect(t.requestCard).toHaveBeenCalledTimes(1)
  })

  it('6 simulateModes=false(Claude):edit 下改文件也弹卡(SDK 自己的 acceptEdits 管)', async () => {
    const t = setup({ ...LOCAL, runGate: true })
    await t.run('Write', inProj, 'edit')
    expect(t.requestCard).toHaveBeenCalledTimes(1)
  })

  it('6 runGate=false 时模式模拟什么也不放(没有 gate 结论)', async () => {
    const t = setup({ ...SIM, runGate: false })
    await t.run('Write', inProj, 'edit')
    expect(t.requestCard).toHaveBeenCalledTimes(1)
  })

  it('7 本次运行始终允许:点过之后同键不再弹;表由注入方持有', async () => {
    const t = setup(LOCAL, { answer: { behavior: 'allow-always' } })
    await t.run('Write', inProj)
    expect(t.table.has('write')).toBe(true)
    expect(await t.run('Write', { file_path: '/proj/b.ts', content: '' })).toMatchObject({ behavior: 'allow', via: 'always' })
    expect(t.requestCard).toHaveBeenCalledTimes(1)
  })

  it('7 不注入表(节点):每次都弹,卡上带 allowKey 让控制面记', async () => {
    const t = setup({ ...LOCAL, cardCarriesAllowKey: true }, { alwaysAllowed: undefined, answer: { behavior: 'allow-always' } })
    await t.run('Write', inProj)
    await t.run('Write', inProj)
    expect(t.requestCard).toHaveBeenCalledTimes(2)
    expect(t.requestCard.mock.calls[0][0]).toMatchObject({ allowAlways: true, allowKey: 'write' })
  })

  it('卡上的 allowKey 只在 cardCarriesAllowKey 时带', async () => {
    const t = setup(LOCAL)
    await t.run('Write', inProj)
    const card: Record<string, unknown> = { ...t.requestCard.mock.calls[0][0] }
    expect(card['allowAlways']).toBe(true)
    expect('allowKey' in card).toBe(false)
    expect(card['change']).toBeDefined()
  })

  it('8 允许所有可撤销:之后可撤销的放,不可逆的照样弹', async () => {
    const answers: PermissionDecision[] = [{ behavior: 'allow-all' }, { behavior: 'allow' }]
    const requestCard = vi.fn(async () => answers.shift() ?? ({ behavior: 'deny' } as PermissionDecision))
    const t = setup(LOCAL, { requestCard })
    await t.run('Write', inProj)
    expect(t.broker.allowAllReversible).toBe(true)
    expect(await t.run('Edit', { file_path: '/proj/a.ts', old_string: 'a', new_string: 'b' })).toMatchObject({ via: 'allow-all' })
    await t.run('Bash', { command: 'git push' })
    expect(requestCard).toHaveBeenCalledTimes(2)
  })

  it('8 allow-all 是每个 Broker 实例自己的状态', async () => {
    const t = setup(LOCAL, { answer: { behavior: 'allow-all' } })
    await t.run('Write', inProj)
    const other = createApprovalBroker(LOCAL, {
      getPerms: () => ({ allow: [], deny: [] }),
      gate: STRICT_GATE,
      requestCard: async () => ({ behavior: 'deny' })
    })
    expect(other.allowAllReversible).toBe(false)
  })

  it('9 allow-persist 写 desc 算出来的规则', async () => {
    const t = setup(LOCAL, { answer: { behavior: 'allow-persist' } })
    await t.run('WebSearch', { query: 'x' })
    expect(t.persistRules).toHaveBeenCalledWith(['WebSearch'])
    expect(t.audits).toEqual(['allow-persist'])
  })

  it('9 拒:带回人写的话,空的用缺省', async () => {
    const t = setup(LOCAL, { answer: { behavior: 'deny', message: '  换个办法  ' } })
    expect(await t.run('Write', inProj)).toMatchObject({ behavior: 'deny', message: '换个办法', via: 'card' })
    const t2 = setup(LOCAL, { answer: { behavior: 'deny' } })
    expect(await t2.run('Write', inProj)).toMatchObject({ behavior: 'deny', message: '用户暂时不允许这个操作。' })
  })

  it('9 全放行开关批的单独记审计', async () => {
    const t = setup(LOCAL, { answer: { behavior: 'allow', via: 'session-allow-all' } })
    await t.run('Write', inProj)
    expect(t.audits).toEqual(['auto-allow-session'])
  })

  it('prepareDescribe 只对集成工具调,而且在弹卡之前', async () => {
    const order: string[] = []
    const prepareDescribe = vi.fn(async () => void order.push('prep'))
    const requestCard = vi.fn(async () => {
      order.push('card')
      return { behavior: 'deny' } as PermissionDecision
    })
    const t = setup(LOCAL, { prepareDescribe, requestCard })
    await t.run('mcp__jira__create_issue', {})
    await t.run('Write', inProj)
    expect(prepareDescribe).toHaveBeenCalledTimes(1)
    expect(order).toEqual(['prep', 'card', 'card'])
  })

  it('每次调用现读名单(改设置对开着的会话立即生效)', async () => {
    const t = setup(LOCAL)
    await t.run('WebSearch', { query: 'x' })
    expect(t.requestCard).toHaveBeenCalledTimes(1)
    t.setPerms({ allow: ['WebSearch'], deny: [] })
    expect(await t.run('WebSearch', { query: 'x' })).toMatchObject({ via: 'allow-list' })
  })
})
