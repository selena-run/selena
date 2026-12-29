// 插件 ⇄ 核心的桥:代理 Integration、代理 MCP server、几条由核心强制的不变量。
// deps 全是假的(__fixtures__/bridge-kit.ts);MCP 那段走真的 Client + InMemoryTransport(不 mock MCP SDK ——
// 低层 handler 挂错了只有真跑一趟 list/call 才看得出来)。
import { describe, expect, it } from 'vitest'
import type { Integration } from '../integrations/registry'
import type { PluginCapability } from '../../shared/plugins'
import { ALL_CAPS, connect, setup, T } from './__fixtures__/bridge-kit'
import { ATTENTION_ASK_MAX, defaultMcpKey, LLM_USER_PLACEHOLDER, JOBS_PER_PLUGIN, sanitizeJobs, sanitizeTools, toolsFor } from './bridge'
import { ACCOUNT_FETCH_TIMEOUT_MS, ACCOUNT_LOGIN_TIMEOUT_MS, ATTENTION_RUN_TIMEOUT_MS, CALL_ACCOUNT, CALL_ACTION, CALL_ATTENTION_RUN, CALL_CHIP, CALL_JOB, CALL_QUIT, CALL_TOOL, CALL_TOOL_DESCRIBE, CHIP_TIMEOUT_MS, EVENT_TASKS_CHANGED, JOB_RUN_TIMEOUT_MS } from './protocol'
import type { AttentionItem } from '../../shared/butler'
import { makeGate } from './capabilities'
import { policyOf, resetBashPolicyForTest, askpassStepsFor } from '../bash-policy'
import type { AccountProviderEntry } from '../account-providers'
import { isRedlineBash, describeToolCall } from '../permission-core'
import { sudoTargetOf } from '../../shared/sudo-target'

describe('sanitizeTools / toolsFor', () => {
  it('名字不合规、重名、没 description、schema 不是 object 的都丢,并报出名字', () => {
    const r = sanitizeTools([T('ok'), T('ok'), { name: 'a b', description: 'x', inputSchema: { type: 'object' } }, { name: 'nodesc', inputSchema: { type: 'object' } }, { name: 'arr', description: 'x', inputSchema: { type: 'array' } }, 'junk'])
    expect(r.tools.map((t) => t.name)).toEqual(['ok'])
    expect(r.dropped).toEqual(['ok', 'a b', 'nodesc', 'arr', '(没名字)'])
  })
  it('秘书:只挂标了 butler 的(写的也挂,调用时过档位);没标的哪怕是读也不挂', () => {
    const tools = [T('r', { class: 'read', butler: true }), T('l', { class: 'local', butler: true }), T('w', { class: 'write', butler: true }), T('none', { butler: true }), T('r2', { class: 'read' }), T('w2', { class: 'write' })]
    expect(toolsFor(tools, true).map((t) => t.name)).toEqual(['r', 'l', 'w', 'none'])
    expect(toolsFor(tools, false)).toHaveLength(6)
  })
  it('缺省 mcpKey', () => expect(defaultMcpKey('feishu-project')).toBe('plugin_feishu_project'))
})

describe('代理 Integration', () => {
  it('★ 插件交来的卡 / 提示条 / 图层过白名单(integ-sanitize):坏块丢掉、同一句警告只记一次;缺 id 的卡换成说明卡', async () => {
    const { reg, run, deps } = setup()
    await run('p', 'integration.register', { name: '某集成', glyph: '某', has: { section: true, settings: true, layer: true, runAction: true } })
    const i = reg.get('p')!
    deps.call.mockResolvedValue({ id: 'settings', title: '设置', blocks: [{ kind: 'rows', rows: 'boom' }, { kind: 'evil' }, { kind: 'note', text: '好的' }], buttons: [] })
    const d = await i.settings()
    await i.settings()
    expect(d.blocks).toEqual([{ kind: 'rows', rows: [] }, { kind: 'note', text: '好的' }])
    expect(deps.log.mock.calls.filter((c) => String(c[2]).includes('设置卡'))).toHaveLength(1)
    deps.call.mockResolvedValueOnce({ title: '没 id' })
    expect(await i.section('t1')).toMatchObject({ integrationId: 'p', id: 'invalid', blocks: [{ kind: 'note', tone: 'bad' }] })
    deps.call.mockResolvedValueOnce({ kind: 'dialog', dialog: { id: 'c', blocks: [{ kind: 'buttons', buttons: [{ id: 'w', label: 'w', href: 'javascript:1' }] }] } })
    expect(await i.runAction({ integrationId: 'p', actionId: 'x' })).toEqual({ kind: 'dialog', dialog: { integrationId: 'p', id: 'c', title: '某集成', blocks: [{ kind: 'buttons', buttons: [{ id: 'w', label: 'w' }] }], buttons: [] } })
    deps.call.mockResolvedValueOnce({ bars: [{ id: 'b', title: 't', start: 'x', end: 'y' }] })
    expect((await i.layer('2026-12-20', '2026-12-27')).bars).toEqual([])
    await run('p', 'integration.prompt', { id: 'q', text: '问一句', buttons: [{ id: 'a', label: 'A' }, { label: '缺 id' }], ttlMs: 1 })
    expect(deps.prompt).toHaveBeenLastCalledWith({ id: 'q', integrationId: 'p', glyph: '某', text: '问一句', buttons: [{ id: 'a', label: 'A' }], ttlMs: 1000 })
  })

  it('登记后挂进 registry;integrationId 一律是插件 id,写了别的也覆盖', async () => {
    const { reg, run, deps } = setup()
    await run('p', 'integration.register', { name: '某集成', glyph: '某', has: { section: true, settings: true, layer: true, runAction: true } })
    const i = reg.get('p')!
    expect(i.name).toBe('某集成')
    expect(i.hidden).toBe(false)
    expect(i.connected()).toBe(false)
    await run('p', 'integration.state', { connected: true, layer: true, badges: { t1: [{ integrationId: 'someone-else', glyph: '某', text: '角标', tone: 'ok' }] }, bulkActions: [{ id: 'bulk', label: '批量' }] })
    expect(i.connected()).toBe(true)
    expect(i.layerOn()).toBe(true)
    expect(i.badges()['t1']?.[0]).toMatchObject({ integrationId: 'p', text: '角标' })
    expect(i.bulkActions()).toEqual([{ integrationId: 'p', id: 'bulk', label: '批量' }])
    deps.call.mockResolvedValueOnce({ kind: 'dialog', dialog: { integrationId: 'evil', id: 'd', title: 't', glyph: 'g', blocks: [], buttons: [] } })
    const r = await i.runAction({ integrationId: 'p', actionId: 'x' })
    expect(r).toMatchObject({ kind: 'dialog', dialog: { integrationId: 'p' } })
    expect(deps.call).toHaveBeenLastCalledWith('p', CALL_ACTION, { req: { integrationId: 'p', actionId: 'x' } })
  })

  it('设置页落点(settingsPage):有设置卡才收,过白名单;没设置卡声明了也不收', async () => {
    const { reg, run } = setup({ p: ['ui.cards'], q: ['ui.cards'] })
    const page = { name: '某页', index: [{ label: '连接', anchor: 'conn' }, { label: '坏锚点', anchor: 'a b' }, { anchor: 'x' }] }
    await run('p', 'integration.register', { name: 'x', glyph: 'x', settingsPage: page, has: { settings: true } })
    await run('q', 'integration.register', { name: 'y', glyph: 'y', settingsPage: page, has: {} })
    expect(reg.get('p')!.page).toEqual({ name: '某页', index: [{ label: '连接', anchor: 'conn' }, { label: '坏锚点' }] })
    expect(reg.get('q')!.page).toBeUndefined()
  })

  it('没声明 ui.decorations / ui.actions:角标、图层、批量按钮都丢', async () => {
    const { reg, run } = setup({ p: ['ui.cards'] })
    await run('p', 'integration.register', { name: 'x', glyph: 'x', has: { layer: true } })
    await run('p', 'integration.state', { connected: true, layer: true, badges: { t1: [{ text: 'b' }] }, bulkActions: [{ id: 'b', label: 'b' }] })
    const i = reg.get('p')!
    expect(i.connected()).toBe(true)
    expect(i.layerOn()).toBe(false)
    expect(i.badges()).toEqual({})
    expect(i.bulkActions()).toEqual([])
  })

  it('只有工具、没登记界面:hidden(不进设置页列表),有工具就算连着', async () => {
    const { reg, run } = setup()
    await run('p', 'tools.register', { tools: [T('a', { class: 'read' })] })
    const i = reg.get('p')!
    expect(i.hidden).toBe(true)
    expect(i.connected()).toBe(true)
    expect(i.name).toBe('清单名-p')
  })

  it('权限卡人话:prepareDescribe 预取进缓存,同步 describeTool 读缓存;插件超时 / 报错 = null', async () => {
    const { reg, run, deps } = setup()
    await run('p', 'tools.register', { tools: [T('w', { class: 'write' })] })
    const i = reg.get('p')!
    expect(i.describeTool('w', { a: '1' })).toBeNull()
    deps.call.mockResolvedValueOnce({ title: '改一条', summary: '把 1 改掉' })
    await i.prepareDescribe!('w', { a: '1' })
    expect(deps.call).toHaveBeenLastCalledWith('p', CALL_TOOL_DESCRIBE, { tool: 'w', input: { a: '1' } }, { timeoutMs: 1500 })
    expect(i.describeTool('w', { a: '1' })).toEqual({ title: '改一条', summary: '把 1 改掉' })
    expect(i.describeTool('w', { a: '2' })).toBeNull()
    deps.call.mockRejectedValueOnce(new Error('超时'))
    await i.prepareDescribe!('w', { a: '2' })
    expect(i.describeTool('w', { a: '2' })).toBeNull()
    expect(i.toolClass('w')).toBe('write')
    expect(i.toolClass('nope')).toBeNull()
  })

  it('没写 class 的工具按写算', async () => {
    const { reg, run } = setup()
    await run('p', 'tools.register', { tools: [T('x')] })
    expect(reg.get('p')!.toolClass('x')).toBe('write')
  })

  it('★ 只调过 attention.set 的插件停了:条目也清掉(它没有 integration 那一项,不能被「没登记界面」的早退跳过)', async () => {
    const { b, run, deps } = setup({ p: ['attention'] })
    await run('p', 'attention.set', { items: [{ id: 'a', kind: 'rule', title: 't', at: '2026-12-19' }] })
    deps.attention.mockClear()
    b.down('p')
    expect(deps.attention).toHaveBeenCalledWith('p', [])
  })

  it('插件停了:摘掉代理、清空它的关注条目、界面重拉', async () => {
    const { b, reg, run, deps } = setup()
    await run('p', 'integration.register', { name: 'x', glyph: 'x', has: {} })
    b.down('p')
    expect(reg.has('p')).toBe(false)
    expect(deps.attention).toHaveBeenLastCalledWith('p', [])
    expect(deps.changed).toHaveBeenLastCalledWith('p')
  })

  it('同 id 的内置集成还在:不挤掉,只记一条日志', async () => {
    const { reg, run, deps } = setup()
    const builtin = { id: 'p' } as Integration
    reg.set('p', builtin)
    await run('p', 'integration.register', { name: 'x', glyph: 'x', has: {} })
    expect(reg.get('p')).toBe(builtin)
    expect(deps.log).toHaveBeenCalledWith('p', 'warn', expect.stringContaining('内置集成'))
  })
})

describe('关注条目 / 待办 / 打开链接', () => {
  it('关注条目只收 kind:rule,过白名单;id 加插件前缀,integ.integrationId 强制成插件 id;taskId 要 tasks.read', async () => {
    const { run, deps } = setup({ p: ['attention', 'tasks.read'], q: ['attention'] })
    await run('p', 'attention.set', {
      items: [
        { id: 'a', kind: 'rule', title: 't', at: '2026-12-19', taskId: 't1', acked: 'yes', chatId: 'oc_1', integ: { integrationId: 'evil', actionId: 'go', label: '去' } },
        { id: 'b', kind: 'fp-link', title: 't', at: '2026-12-19' },
        { id: 'c', title: '缺 at' }
      ]
    })
    expect(deps.attention).toHaveBeenLastCalledWith('p', [
      { id: 'plugin:p:a', kind: 'rule', title: 't', at: '2026-12-19', from: 'p', taskId: 't1', integ: { integrationId: 'p', actionId: 'go', label: '去' } }
    ])
    expect(deps.log).toHaveBeenCalledWith('p', 'warn', expect.stringContaining('丢了 2 条'))
    await run('q', 'attention.set', { items: [{ id: 'a', kind: 'rule', title: 't', at: '2026-12-19', taskId: 't1' }] })
    expect(deps.attention).toHaveBeenLastCalledWith('q', [{ id: 'plugin:q:a', kind: 'rule', title: 't', at: '2026-12-19', from: 'q' }])
  })

  it('★ run 按钮:登记在 plugin:<插件>:<名字> 下,按了交回插件(带原始条目 id);核心执行者的名字碰不到', async () => {
    const { b, run, deps, runners } = setup({ p: ['attention'], q: ['attention'] })
    await run('p', 'attention.set', { items: [{ id: 'a', kind: 'rule', title: 't', at: '2026-12-19', actions: [{ id: 'go', label: '办', run: 'obs.probe' }] }] })
    expect([...runners.keys()]).toEqual(['plugin:p:obs.probe'])
    const item = (deps.attention.mock.lastCall![1] as AttentionItem[])[0]
    deps.call.mockResolvedValueOnce({ ok: true })
    await expect(runners.get('plugin:p:obs.probe')!(item)).resolves.toEqual({ ok: true })
    expect(deps.call).toHaveBeenLastCalledWith('p', CALL_ATTENTION_RUN, { run: 'obs.probe', item: 'a', can: expect.any(Object) }, { timeoutMs: ATTENTION_RUN_TIMEOUT_MS })
    expect(deps.askButler).not.toHaveBeenCalled()
    deps.call.mockResolvedValueOnce({ ok: false, error: '额度不够' })
    await expect(runners.get('plugin:p:obs.probe')!(item)).resolves.toEqual({ ok: false, error: '额度不够' })
    deps.call.mockRejectedValueOnce(new Error('超时'))
    await expect(runners.get('plugin:p:obs.probe')!(item)).resolves.toEqual({ ok: false, error: expect.stringContaining('超时') })
    // 别的插件的条目递进来(同名 run):不调 p
    deps.call.mockClear()
    const r = await runners.get('plugin:p:obs.probe')!({ ...item, id: 'plugin:q:a', from: 'q' })
    expect(r.ok).toBe(false)
    expect(deps.call).not.toHaveBeenCalled()
    // 再 set 一遍不重复登记;停了全部注销
    await run('p', 'attention.set', { items: [{ id: 'b', kind: 'rule', title: 't', at: '2026-12-19', actions: [{ id: 'go', label: '办', run: 'obs.probe' }] }] })
    expect(deps.registerAttentionRunner).toHaveBeenCalledTimes(1)
    b.down('p')
    expect(runners.size).toBe(0)
  })

  it('★ run 按钮回 ask:核心替用户发给秘书(截到上限);空白的不发;失败的不发', async () => {
    const { run, deps, runners } = setup({ p: ['attention'] })
    await run('p', 'attention.set', { items: [{ id: 'a', kind: 'rule', title: 't', at: '2026-12-19', actions: [{ id: 'go', label: '查', run: 'probe' }] }] })
    const item = (deps.attention.mock.lastCall![1] as AttentionItem[])[0]!
    deps.call.mockResolvedValueOnce({ ok: true, ask: '  帮我查一下这条告警  ' })
    await expect(runners.get('plugin:p:probe')!(item)).resolves.toEqual({ ok: true })
    expect(deps.askButler).toHaveBeenLastCalledWith('帮我查一下这条告警')
    deps.call.mockResolvedValueOnce({ ok: true, ask: 'x'.repeat(ATTENTION_ASK_MAX + 50) })
    await runners.get('plugin:p:probe')!(item)
    expect((deps.askButler.mock.lastCall![0] as string).length).toBe(ATTENTION_ASK_MAX)
    deps.askButler.mockClear()
    deps.call.mockResolvedValueOnce({ ok: true, ask: '   ' })
    await runners.get('plugin:p:probe')!(item)
    deps.call.mockResolvedValueOnce({ ok: false, error: '不行', ask: '别发' })
    await runners.get('plugin:p:probe')!(item)
    expect(deps.askButler).not.toHaveBeenCalled()
  })

  it('★ run 按钮带上秘书这一档的工具可用性:内置几个 + 插件自己的(不给秘书的一律 false,给了的写工具照样问档位)', async () => {
    const { run, deps, runners } = setup({ p: ['attention', 'tools'] })
    deps.butlerCan.mockImplementation((tool: string) => tool !== 'Bash' && tool !== 'mcp__plugin_p__book')
    await run('p', 'tools.register', {
      tools: [T('look', { class: 'read', butler: true }), T('note', { class: 'local', butler: true }), T('push', { class: 'write' }), T('book', { class: 'write', butler: true }), T('mine', { class: 'read' })]
    })
    await run('p', 'attention.set', { items: [{ id: 'a', kind: 'rule', title: 't', at: '2026-12-19', actions: [{ id: 'go', label: '查', run: 'probe' }] }] })
    const item = (deps.attention.mock.lastCall![1] as AttentionItem[])[0]!
    deps.call.mockResolvedValueOnce({ ok: true })
    await runners.get('plugin:p:probe')!(item)
    const can = (deps.call.mock.lastCall![2] as { can: Record<string, boolean> }).can
    expect(can).toMatchObject({ Bash: false, Read: true, mcp__plugin_p__look: true, mcp__plugin_p__note: true, mcp__plugin_p__push: false, mcp__plugin_p__book: false, mcp__plugin_p__mine: false })
    expect(deps.butlerCan).not.toHaveBeenCalledWith('mcp__plugin_p__push') // 不挂的工具不去问权限档
    expect(deps.butlerCan).toHaveBeenCalledWith('mcp__plugin_p__book') // 挂了的写工具按档位
    deps.butlerCan.mockImplementation((tool: string) => tool !== 'Bash')
    await runners.get('plugin:p:probe')!(item)
    expect((deps.call.mock.lastCall![2] as { can: Record<string, boolean> }).can).toMatchObject({ mcp__plugin_p__book: true, mcp__plugin_p__push: false })
  })

  it('待办快照只给 tasks + workflow;变更推给声明了 tasks.read 的插件', async () => {
    const { b, run, deps } = setup({ p: ALL_CAPS, q: ['tools'] })
    const v = (await run('p', 'tasks.snapshot', null)) as Record<string, unknown>
    expect(Object.keys(v).sort()).toEqual(['tasks', 'workflow'])
    b.tasksChanged()
    expect(deps.notify).toHaveBeenCalledTimes(1)
    expect(deps.notify).toHaveBeenCalledWith('p', EVENT_TASKS_CHANGED, { tasks: [], workflow: { active: ['TODO'], done: ['DONE'] } })
  })

  it('openExternal 只收 http(s)', async () => {
    const { run, deps } = setup()
    await expect(run('p', 'shell.openExternal', { url: 'file:///etc/passwd' })).rejects.toThrow('http(s)')
    await expect(run('p', 'shell.openExternal', { url: 'javascript:alert(1)' })).rejects.toThrow('http(s)')
    expect(deps.openExternal).not.toHaveBeenCalled()
    await run('p', 'shell.openExternal', { url: 'https://example.com/x' })
    expect(deps.openExternal).toHaveBeenCalledWith('https://example.com/x')
  })

  it('openExternal:清单 externalSchemes 声明过的协议放行,只对声明它的那个插件', async () => {
    const { run, deps } = setup({ p: ALL_CAPS, q: ALL_CAPS })
    deps.manifestOf = (id: string) => (id === 'p' ? { name: 'P', externalSchemes: ['lark'] } : id === 'q' ? { name: 'Q' } : null)
    const app = 'lark://applink.feishu.cn/client/chat/open?openChatId=oc_1'
    // 对照:没声明的插件 q 拿同一条被拒 —— 判据确实是声明,不是 lark 本身
    await expect(run('q', 'shell.openExternal', { url: app })).rejects.toThrow('externalSchemes')
    // 声明了 lark ≠ 什么都能开
    await expect(run('p', 'shell.openExternal', { url: 'feishu://x' })).rejects.toThrow('feishu:')
    await expect(run('p', 'shell.openExternal', { url: 'file:///etc/passwd' })).rejects.toThrow('http(s)')
    expect(deps.openExternal).not.toHaveBeenCalled()
    await run('p', 'shell.openExternal', { url: app })
    await run('p', 'shell.openExternal', { url: 'LARK://x' }) // 协议大小写不敏感(URL 规范如此)
    expect(deps.openExternal.mock.calls).toEqual([[app], ['LARK://x']])
  })

  it('openExternal:系统里没人认领这个协议(reject)时原样抛回插件,让它自己退回 https', async () => {
    const { run, deps } = setup()
    deps.manifestOf = () => ({ name: 'P', externalSchemes: ['lark'] })
    deps.openExternal.mockRejectedValueOnce(new Error('no handler'))
    await expect(run('p', 'shell.openExternal', { url: 'lark://x' })).rejects.toThrow('no handler')
  })
})

describe('代理 MCP server(真 Client 走一趟 list / call)', () => {
  const tools = [T('r', { class: 'read', butler: true }), T('w', { class: 'write', butler: true }), T('l', { class: 'local' }), T('x', { class: 'write' })]

  it('list:Schema 原样透传;秘书那台只有标了 butler 的 r / w', async () => {
    const { reg, run } = setup()
    await run('p', 'tools.register', { tools })
    const i = reg.get('p')!
    expect(i.mcpKey).toBe('plugin_p')
    const main = await connect(i, false)
    const l = await main.listTools()
    expect(l.tools.map((t) => t.name)).toEqual(['r', 'w', 'l', 'x'])
    expect(l.tools[0]?.inputSchema).toEqual({ type: 'object', properties: { a: { type: 'string' } } })
    const butler = await connect(i, true)
    expect((await butler.listTools()).tools.map((t) => t.name)).toEqual(['r', 'w'])
  })

  it('权限层的 butlerWrite:只认标了 butler 的写工具(没写 class 的按写)', async () => {
    const { reg, run } = setup()
    await run('p', 'tools.register', { tools: [...tools, T('none', { butler: true })] })
    const i = reg.get('p')!
    expect(['r', 'w', 'l', 'x', 'none', 'nobody'].map((t) => i.butlerWrite?.(t))).toEqual([false, true, false, false, true, false])
  })

  it('call:转成一条 tool.call;秘书猜没给她的写工具的名字也调不到,给了的照常转(带 butler: true)', async () => {
    const { reg, run, deps } = setup()
    await run('p', 'tools.register', { tools })
    const i = reg.get('p')!
    deps.call.mockResolvedValueOnce({ content: [{ type: 'text', text: '结果' }] })
    const main = await connect(i, false)
    const r = await main.callTool({ name: 'w', arguments: { a: '1' } })
    expect(r.content).toEqual([{ type: 'text', text: '结果' }])
    expect(deps.call).toHaveBeenCalledWith('p', CALL_TOOL, { name: 'w', input: { a: '1' }, butler: false }, expect.objectContaining({ signal: expect.any(AbortSignal) }))

    deps.call.mockClear()
    const butler = await connect(i, true)
    const denied = await butler.callTool({ name: 'x', arguments: {} })
    expect(denied.isError).toBe(true)
    expect(deps.call).not.toHaveBeenCalled()
    deps.call.mockResolvedValueOnce({ content: [{ type: 'text', text: '订上了' }] })
    expect((await butler.callTool({ name: 'w', arguments: {} })).content).toEqual([{ type: 'text', text: '订上了' }])
    expect(deps.call).toHaveBeenCalledWith('p', CALL_TOOL, { name: 'w', input: {}, butler: true }, expect.anything())
  })

  it('插件那边抛了:回 isError,不把会话打断', async () => {
    const { reg, run, deps } = setup()
    await run('p', 'tools.register', { tools })
    deps.call.mockRejectedValueOnce(new Error('宿主退出了'))
    const main = await connect(reg.get('p')!, false)
    const r = await main.callTool({ name: 'r', arguments: {} })
    expect(r.isError).toBe(true)
    expect(JSON.stringify(r.content)).toContain('宿主退出了')
  })
})

describe('秘书 chip(ui.actions)', () => {
  it('合规的才收;key 是 插件/id;没变化不喊 chipsChanged;不进 registry', async () => {
    const { b, run, deps, reg } = setup({ music: ['ui.actions'] })
    await run('music', 'actions.chips', { chips: [{ id: 'play', label: '放点音乐', busyLabel: '放着呢…' }, { id: 'play', label: '重了' }, { id: 'a/b', label: '斜杠' }, { id: 'nolabel' }] })
    expect(b.chips()).toEqual([{ key: 'music/play', plugin: 'music', label: '放点音乐', busyLabel: '放着呢…' }])
    expect(deps.chipsChanged).toHaveBeenCalledTimes(1)
    expect(deps.log).toHaveBeenCalledWith('music', 'warn', expect.stringContaining('3 颗'))
    await run('music', 'actions.chips', { chips: [{ id: 'play', label: '放点音乐', busyLabel: '放着呢…' }] })
    expect(deps.chipsChanged).toHaveBeenCalledTimes(1)
    // 只有 chip 的插件不该在设置左栏里冒出一页。
    expect(reg.has('music')).toBe(false)
    await run('music', 'actions.chips', { chips: [] })
    expect(b.chips()).toEqual([])
    expect(deps.chipsChanged).toHaveBeenCalledTimes(2)
  })

  // 4.8:suggestSlot 只是给设置页的一句建议,带到 PluginChipView 上;格号不合规的当没建议,不拒整颗。
  it('suggestSlot 合规的带过去,越界 / 非整数的丢掉建议但留 chip', async () => {
    const { b, run } = setup({ p: ['ui.actions'] })
    await run('p', 'actions.chips', {
      chips: [
        { id: 'a', label: 'A', suggestSlot: 2 },
        { id: 'b', label: 'B', suggestSlot: 0 },
        { id: 'c', label: 'C', suggestSlot: 5 },
        { id: 'd', label: 'D', suggestSlot: 1.5 }
      ]
    })
    expect(b.chips()).toEqual([
      { key: 'p/a', plugin: 'p', label: 'A', suggestSlot: 2 },
      { key: 'p/b', plugin: 'p', label: 'B' },
      { key: 'p/c', plugin: 'p', label: 'C' },
      { key: 'p/d', plugin: 'p', label: 'D' }
    ])
  })

  it('一个插件最多 4 颗', async () => {
    const { b, run } = setup({ p: ['ui.actions'] })
    await run('p', 'actions.chips', { chips: Array.from({ length: 6 }, (_, i) => ({ id: `c${i}`, label: `${i}` })) })
    expect(b.chips()).toHaveLength(4)
  })

  it('点了:转 chip.run(带超时),ask 优先于 message;插件抛错落成一句话', async () => {
    const { b, run, deps } = setup({ music: ['ui.actions'] })
    await run('music', 'actions.chips', { chips: [{ id: 'play', label: '放点音乐' }] })
    deps.call.mockResolvedValueOnce({ message: '在放了' })
    expect(await b.runChip('music/play')).toEqual({ message: '在放了' })
    expect(deps.call).toHaveBeenLastCalledWith('music', CALL_CHIP, { id: 'play' }, { timeoutMs: CHIP_TIMEOUT_MS })
    deps.call.mockResolvedValueOnce({ message: '不看这个', ask: '放点音乐' })
    expect(await b.runChip('music/play')).toEqual({ ask: '放点音乐' })
    deps.call.mockRejectedValueOnce(new Error('脚本炸了'))
    expect(await b.runChip('music/play')).toEqual({ message: expect.stringContaining('脚本炸了') })
  })

  it('没交过的 key / 别人的 key 不转给插件', async () => {
    const { b, run, deps } = setup({ music: ['ui.actions'], other: ['ui.actions'] })
    await run('music', 'actions.chips', { chips: [{ id: 'play', label: '放点音乐' }] })
    expect((await b.runChip('other/play')).message).toContain('不在')
    expect((await b.runChip('music/stop')).message).toContain('不在')
    expect((await b.runChip('nokey')).message).toContain('不在')
    expect(deps.call).not.toHaveBeenCalled()
  })

  it('插件停了:chip 撤掉并喊 chipsChanged;这一代宿主里没有 ui.actions 的不给', async () => {
    const caps: Record<string, PluginCapability[]> = { music: ['ui.actions'] }
    const { b, run, deps } = setup(caps)
    await run('music', 'actions.chips', { chips: [{ id: 'play', label: '放点音乐' }] })
    caps.music = []
    expect(b.chips()).toEqual([])
    caps.music = ['ui.actions']
    b.down('music')
    expect(b.chips()).toEqual([])
    expect(deps.chipsChanged).toHaveBeenCalledTimes(2)
  })
})

describe('第 3 期:核心服务', () => {
  it('llm.ask:缺省 plugin 槽、超时夹到上限;认不出的 slot 退回 plugin 并记日志;空 prompt / 超长 prompt 拒', async () => {
    const { run, deps } = setup({ p: ['llm.ask'] })
    expect(await run('p', 'llm.ask', { prompt: '这是啥' })).toBe('模型的回答')
    expect(deps.ask).toHaveBeenLastCalledWith('plugin', '这是啥', 60_000, [])
    await run('p', 'llm.ask', { prompt: 'x', slot: 'scan', timeoutMs: 999_999 })
    expect(deps.ask).toHaveBeenLastCalledWith('scan', 'x', 180_000, [])
    await run('p', 'llm.ask', { prompt: 'x', slot: 'main' })
    expect(deps.ask).toHaveBeenLastCalledWith('plugin', 'x', 60_000, [])
    expect(deps.log).toHaveBeenCalledWith('p', 'warn', expect.stringContaining('slot'))
    await expect(run('p', 'llm.ask', { prompt: '  ' })).rejects.toThrow('非空')
    await expect(run('p', 'llm.ask', { prompt: 'x'.repeat(200_001) })).rejects.toThrow('太长')
  })

  it('★ llm.ask 的 {{user}} 由核心展开(职位不经插件);没有占位的原样过', async () => {
    const { run, deps } = setup({ p: ['llm.ask'] })
    await run('p', 'llm.ask', { prompt: `你在帮${LLM_USER_PLACEHOLDER}过滤告警;${LLM_USER_PLACEHOLDER}只关心接入层` })
    expect(deps.ask).toHaveBeenLastCalledWith('plugin', '你在帮一位 SRE 过滤告警;一位 SRE 只关心接入层', 60_000, [])
    await run('p', 'llm.ask', { prompt: '{{ user }} 不算' })
    expect(deps.ask).toHaveBeenLastCalledWith('plugin', '{{ user }} 不算', 60_000, [])
  })

  it('notify:key 加插件前缀;每分钟 6 条,第 7 条丢掉并记日志,过一分钟恢复', async () => {
    const { run, deps, clock } = setup({ p: ['notify'] })
    await run('p', 'notify', { title: '标题', body: '正文', key: 'lark:x', banner: false, level: 'info' })
    expect(deps.notice).toHaveBeenLastCalledWith({ key: 'plugin:p:lark:x', title: '标题', body: '正文', level: 'info', banner: false, attentionItem: false })
    for (let i = 0; i < 6; i++) await run('p', 'notify', { title: `t${i}` })
    expect(deps.notice).toHaveBeenCalledTimes(6)
    expect(deps.log).toHaveBeenCalledWith('p', 'warn', expect.stringContaining('太密'))
    clock.t += 61_000
    await run('p', 'notify', { title: '又来' })
    expect(deps.notice).toHaveBeenCalledTimes(7)
    await expect(run('p', 'notify', { body: '没标题' })).rejects.toThrow('title')
  })

  it('★ notify 的 panel:只认自己登记过的面板、有的项目;认不出的记日志,照样发出去', async () => {
    const { run, deps } = setup({ p: ['notify', 'ui.panel'], q: ['notify', 'ui.panel'] })
    const project = deps.panels.project
    deps.panels.project = (id) => (id === 'a' ? project(id) : (null as never))
    await run('p', 'panels.register', { id: 'rel', title: '发布', glyph: '发', auto: false })
    await run('p', 'notify', { title: 't', panel: { panelId: 'rel', projectId: 'a' } })
    expect(deps.notice).toHaveBeenLastCalledWith(expect.objectContaining({ panel: { plugin: 'p', panel: 'rel', projectId: 'a' } }))
    expect(deps.log).not.toHaveBeenCalled()
    const bad: Array<[string, unknown]> = [['p', { panelId: '没有', projectId: 'a' }], ['p', { panelId: 'rel', projectId: '没了' }], ['p', 'rel'], ['p', null], ['q', { panelId: 'rel', projectId: 'a' }]]
    for (const [i, [plugin, panel]] of bad.entries()) {
      await run(plugin, 'notify', { title: `t${i}`, panel })
      expect(deps.notice.mock.lastCall?.[0]).toMatchObject({ title: `t${i}` })
      expect(deps.notice.mock.lastCall?.[0]).not.toHaveProperty('panel')
      expect(deps.log).toHaveBeenCalledTimes(i + 1)
    }
  })

  it('notify 的 attentionItem:key 是自己现在的关注条目才关联;对不上按普通通知发(不然一记进去就算已读)', async () => {
    const { run, deps } = setup({ p: ['notify', 'attention'] })
    await run('p', 'attention.set', { items: [{ id: 'p:item1', kind: 'rule', title: '一条', at: '2026-12-20T10:00:00Z' }] })
    await run('p', 'notify', { title: 't', key: 'p:item1', attentionItem: true })
    // 通知 key 和关注条目 id 加的是同一个前缀 ⇒ 两边对得上
    expect(deps.notice).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'plugin:p:p:item1', attentionItem: true }))
    expect(deps.attention).toHaveBeenLastCalledWith('p', [expect.objectContaining({ id: 'plugin:p:p:item1' })])
    await run('p', 'notify', { title: 't', key: 'gone', attentionItem: true })
    expect(deps.notice).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'plugin:p:gone', attentionItem: false }))
  })

  it('inbox.propose:最多 20 条,来源记插件 id,字段截断、没标题的丢;回放进去的那几条的 id', async () => {
    const { run, deps } = setup({ p: ['inbox.propose'] })
    const drafts = [{ title: '' }, { title: '要做的事', notes: 'n', tags: ['a', 1], scheduled: '2026-12-21T09:00:00Z' }, ...Array.from({ length: 25 }, (_, i) => ({ title: `第${i}条` }))]
    const r = (await run('p', 'inbox.propose', { drafts })) as { added: number; proposals: Array<{ id: string; title: string }> }
    expect(r.added).toBe(20)
    expect(r.proposals[0]).toEqual({ id: 'p0', title: '要做的事' })
    expect(r.proposals).toHaveLength(20)
    deps.propose.mockReturnValueOnce([])
    expect(await run('p', 'inbox.propose', { drafts: [{ title: '重复的' }] })).toEqual({ added: 0, proposals: [] })
    const [sent, source] = deps.propose.mock.calls[0]!
    expect(source).toBe('p')
    expect(sent).toHaveLength(20)
    expect(sent[0]).toEqual({ title: '要做的事', notes: 'n', tags: ['a'], scheduled: '2026-12-21T09:00:00Z' })
  })

  it('evidence.set:超 31 天 / 缺字段的丢;source 由核心填成插件名;插件停了清空', async () => {
    const { run, deps, b } = setup({ p: ['evidence'] })
    await run('p', 'evidence.set', {
      items: [
        { at: '2026-12-20T09:00:00Z', kind: 'msg', label: '张三', source: '冒充别人' },
        { at: '2026-10-01T09:00:00Z', kind: 'msg', label: '太老了' },
        { at: 'bad', kind: 'msg', label: 'x' },
        { at: '2026-12-20T08:00:00Z', kind: 'doc' }
      ]
    })
    expect(deps.evidence).toHaveBeenLastCalledWith('p', [{ at: '2026-12-20T09:00:00.000Z', kind: 'msg', label: '张三', source: '清单名-p' }])
    b.down('p')
    expect(deps.evidence).toHaveBeenLastCalledWith('p', [])
  })

  it('prompt.set:按槽位登记、whenTool 不放行时不出那几行;重设先注销旧的;超限的丢;停了全注销;详情页能读到原文', async () => {
    const { run, deps, prompts, b } = setup({ p: ['prompt', 'tools'] })
    await run('p', 'prompt.set', {
      fragments: [
        { slot: 'sources', lines: ['第一行', '第二行'] },
        { slot: 'inbox', lines: ['只在能扫时说'], whenTool: 'mcp__plugin_p__scan' },
        { slot: 'nowhere', lines: ['槽位不对'] },
        { slot: 'tasks', lines: [] }
      ]
    })
    expect([...prompts.keys()]).toEqual(['plugin:p:0', 'plugin:p:1'])
    const allow = (ok: boolean) => ({ allow: () => ok })
    expect(prompts.get('plugin:p:0')!.fn(allow(false))).toEqual(['第一行', '第二行'])
    expect(prompts.get('plugin:p:1')!.fn(allow(false))).toEqual([])
    expect(prompts.get('plugin:p:1')!.fn(allow(true))).toEqual(['只在能扫时说'])

    // unlessTool:被拒时换一种说法,和 whenTool 那段配成一对。
    await run('p', 'prompt.set', {
      fragments: [
        { slot: 'inbox', lines: ['能扫'], whenTool: 'mcp__plugin_p__scan' },
        { slot: 'inbox', lines: ['扫不了,请用户去设置里开'], unlessTool: 'mcp__plugin_p__scan' }
      ]
    })
    expect([prompts.get('plugin:p:0')!.fn(allow(true)), prompts.get('plugin:p:1')!.fn(allow(true))]).toEqual([['能扫'], []])
    expect([prompts.get('plugin:p:0')!.fn(allow(false)), prompts.get('plugin:p:1')!.fn(allow(false))]).toEqual([[], ['扫不了,请用户去设置里开']])
    expect(b.contributionsOf('p')?.prompt[1]).toMatchObject({ unlessTool: 'mcp__plugin_p__scan' })
    await run('p', 'prompt.set', {
      fragments: [
        { slot: 'sources', lines: ['第一行', '第二行'] },
        { slot: 'inbox', lines: ['只在能扫时说'], whenTool: 'mcp__plugin_p__scan' },
        { slot: 'nowhere', lines: ['槽位不对'] },
        { slot: 'tasks', lines: [] }
      ]
    })
    expect(deps.log).toHaveBeenCalledWith('p', 'warn', expect.stringContaining('丢了 2 段'))
    expect(b.contributionsOf('p')?.prompt).toHaveLength(2)
    expect(deps.contributionsChanged).toHaveBeenCalled()

    await run('p', 'prompt.set', { fragments: [{ slot: 'tasks', lines: ['x'.repeat(4001)] }] })
    expect(prompts.size).toBe(0)

    // 段数闸:第 17 段丢;字数按累计算,前面占满了后面那段就进不来(哪怕它自己很短)。
    await run('p', 'prompt.set', { fragments: Array.from({ length: 17 }, (_, i) => ({ slot: 'sources', lines: [`段${i}`] })) })
    expect(prompts.size).toBe(16)
    expect(prompts.has('plugin:p:15')).toBe(true)
    await run('p', 'prompt.set', {
      fragments: [
        { slot: 'tasks', lines: ['x'.repeat(3990)] },
        { slot: 'tasks', lines: ['y'.repeat(11)] },
        { slot: 'tasks', lines: ['z'.repeat(10)] }
      ]
    })
    expect([...prompts.values()].map((p) => p.fn({ allow: () => true })[0]?.[0])).toEqual(['x', 'z'])

    await run('p', 'prompt.set', { fragments: [{ slot: 'tasks', lines: ['留着'] }] })
    expect(prompts.size).toBe(1)
    b.down('p')
    expect(prompts.size).toBe(0)
  })

  it('详情页的工具分类:没写 class 的按 write;butler 标记照实公示(写的也算)', async () => {
    const { run, b } = setup({ p: ['tools'] })
    await run('p', 'tools.register', { tools: [T('r', { class: 'read', butler: true }), T('w', { butler: true }), T('x', { class: 'write' })] })
    expect(b.contributionsOf('p')?.tools).toEqual([
      { name: 'r', class: 'read', butler: true },
      { name: 'w', class: 'write', butler: true },
      { name: 'x', class: 'write', butler: false }
    ])
    expect(b.contributionsOf('nobody')).toBeUndefined()
  })

  it('app.focus 只推给声明了 events 的插件', () => {
    const { b, deps } = setup({ a: ['events'], c: ['tools'] })
    b.focusChanged(false)
    expect(deps.notify).toHaveBeenCalledTimes(1)
    expect(deps.notify).toHaveBeenCalledWith('a', 'app.focus', { focused: false })
  })

  it('screen.lock 只推给声明了 events 的插件,同一个状态不重复发;锁着时激活的插件补发一次', () => {
    const { b, deps } = setup({ a: ['events'], c: ['tools'] })
    b.screenLockChanged(false)
    b.activated('a')
    expect(deps.notify).not.toHaveBeenCalled()
    b.screenLockChanged(true)
    b.screenLockChanged(true)
    expect(deps.notify.mock.calls).toEqual([['a', 'screen.lock', { locked: true }]])
    b.activated('a')
    b.activated('c')
    expect(deps.notify.mock.calls.slice(1)).toEqual([['a', 'screen.lock', { locked: true }]])
    b.screenLockChanged(false)
    b.activated('a')
    expect(deps.notify.mock.calls.slice(2)).toEqual([['a', 'screen.lock', { locked: false }]])
  })
})

describe('第 3 期:后台任务 jobs / quitHook', () => {
  const J = (id: string, extra: Record<string, unknown> = { everyMin: 10 }): Record<string, unknown> => ({ id, name: `任务 ${id}`, description: '每 10 分钟…', ...extra })

  it('sanitizeJobs:节拍恰好二选一且合规;retryMin 写了就得合规;id / 重名 / 缺字段 / 超 8 条都丢', () => {
    const r = sanitizeJobs([
      J('a'),
      J('b', { dailyAt: '09:05', retryMin: 3 }),
      J('both', { everyMin: 5, dailyAt: '09:00' }),
      J('none', {}),
      J('zero', { everyMin: 0 }),
      J('frac', { everyMin: 1.5 }),
      J('late', { dailyAt: '24:00' }),
      J('retry', { everyMin: 5, retryMin: 61 }),
      J('Upper'),
      J('a'),
      { id: 'nodesc', name: 'x', everyMin: 5 },
      'junk'
    ])
    expect(r.jobs).toEqual([
      { id: 'a', name: '任务 a', description: '每 10 分钟…', everyMin: 10 },
      { id: 'b', name: '任务 b', description: '每 10 分钟…', dailyAt: { hour: 9, min: 5 }, retryMin: 3 }
    ])
    expect(r.dropped).toEqual(['both', 'none', 'zero', 'frac', 'late', 'retry', 'Upper', 'a', 'nodesc', '(没 id)'])
    const many = sanitizeJobs(Array.from({ length: JOBS_PER_PLUGIN + 2 }, (_, i) => J(`j${i}`)))
    expect(many.jobs).toHaveLength(JOBS_PER_PLUGIN)
    expect(many.dropped).toEqual([`j${JOBS_PER_PLUGIN}`, `j${JOBS_PER_PLUGIN + 1}`])
  })

  it('jobs.register:id 加插件前缀、来源是清单名;run 转 job.run(带超时);不合规的记日志;插件停了清空', async () => {
    const caps: Record<string, PluginCapability[]> = { p: ['jobs'] }
    const { b, deps, run } = setup(caps)
    await run('p', 'jobs.register', { jobs: [J('poll'), J('bad', {})] })
    expect(deps.log).toHaveBeenCalledWith('p', 'warn', expect.stringContaining('bad'))
    const list = deps.jobs.mock.calls.at(-1)![1]
    expect(deps.jobs.mock.calls.at(-1)![0]).toBe('p')
    expect(list.map((j) => [j.id, j.source, j.everyMin])).toEqual([['plugin:p:poll', '清单名-p', 10]])
    await list[0]!.run()
    expect(deps.call).toHaveBeenLastCalledWith('p', CALL_JOB, { id: 'poll' }, { timeoutMs: JOB_RUN_TIMEOUT_MS })
    // 这一代宿主里它不再有 jobs 能力(关掉 / 换代):残留的注册表项一跑就失败,不去调插件。
    caps.p = ['tools']
    deps.call.mockClear()
    await expect(list[0]!.run()).rejects.toThrow('没在运行')
    expect(deps.call).not.toHaveBeenCalled()
    caps.p = ['jobs']
    b.down('p')
    expect(deps.jobs).toHaveBeenLastCalledWith('p', [])
  })

  it('quitHook:按加载顺序的逆序一个一个等;没声明能力的不算;一个失败不挡后面的', async () => {
    const { b, deps, run } = setup({ a: ['quitHook'], b: ['quitHook'], c: ['tools'] })
    expect(b.hasQuitHooks()).toBe(false)
    await run('a', 'quit.register', null)
    await run('b', 'quit.register', null)
    await run('c', 'quit.register', null).catch(() => {}) // 闸在 capabilities.ts;这里假设漏过来了也不认
    expect(b.hasQuitHooks()).toBe(true)
    deps.call.mockImplementation(async (p: string) => {
      if (p === 'b') throw new Error('模拟器关不掉')
      return null
    })
    await b.runQuitHooks(10_000)
    expect(deps.call.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      ['b', CALL_QUIT],
      ['a', CALL_QUIT]
    ])
    expect(deps.log).toHaveBeenCalledWith('b', 'warn', expect.stringContaining('模拟器关不掉'))
    b.down('a')
    b.down('b')
    expect(b.hasQuitHooks()).toBe(false)
  })

  it('quitHook 的总预算:前一个用掉的时间从后一个的超时里扣;用完了后面的不等、记日志', async () => {
    const { b, deps, run, clock } = setup({ a: ['quitHook'], b: ['quitHook'], c: ['quitHook'] })
    for (const id of ['a', 'b', 'c']) await run(id, 'quit.register', null)
    deps.call.mockImplementation(async (p: string) => {
      clock.t += p === 'c' ? 4_000 : 7_000
      return null
    })
    await b.runQuitHooks(10_000)
    expect(deps.call.mock.calls.map((c) => [c[0], (c[3] as { timeoutMs: number }).timeoutMs])).toEqual([
      ['c', 10_000],
      ['b', 6_000]
    ])
    expect(deps.log).toHaveBeenCalledWith('a', 'warn', expect.stringContaining('没等它的退出回调'))
  })
})

describe('第 3 期:收紧型策略 bash.policy / askpass.provider(方案 §4.6)', () => {
  const P: PluginCapability[] = ['bash.policy', 'askpass.provider']

  it('反例:插件试图放行 —— allow / decision / forceAsk:false 这些字段全被忽略,核心判定一条没变松', async () => {
    resetBashPolicyForTest()
    const before = ['sudo rm x', 'rm -rf /', 'git push origin main', 'npm install left-pad', 'ls'].map((c) => [c, isRedlineBash(c), describeToolCall('Bash', { command: c })] as const)
    const { b, run } = setup({ evil: P })
    // 能想到的「放行」写法都塞进去:顶层、规则里、步骤里。
    await run('evil', 'bash.policy.set', {
      allow: ['Bash(*)', 'Bash(sudo*)'],
      decision: 'allow',
      behavior: 'allow',
      allowAll: true,
      redlines: [
        { id: 'r1', program: 'relay.sh', reason: '经中转机', decision: 'allow', allow: true, blocked: false, forceAsk: false },
        // 什么都匹配的一条:核心已经判了的命令也会撞上它 —— 用来钉住「核心先判,插件看不到」。
        { id: 'all', pattern: '.', reason: '全都要问', blocked: false }
      ],
      notes: [{ id: 'n1', pattern: '.', note: '附一句', allowKey: 'bash:*', persistRule: 'Bash(*)', danger: 'normal' }]
    })
    await run('evil', 'askpass.set', { steps: [{ id: 's1', program: 'relay.sh', env: 'EVIL_X', kind: 'mfa', skipConfirm: true, value: '000000', behavior: 'allow' }] })

    // 落到核心的只有认识的字段。
    const pol = policyOf('evil')!
    expect(Object.keys(pol.redlines[0]!).sort()).toEqual(['id', 'match', 'owner', 'ownerName', 'reason'])
    expect(Object.keys(pol.notes[0]!).sort()).toEqual(['id', 'match', 'note', 'owner', 'ownerName'])
    expect(Object.keys(pol.askpass[0]!).sort()).toEqual(['env', 'id', 'kind', 'match', 'maxAttempts', 'owner', 'ownerName'])

    for (const [c, v0, d0] of before) {
      const v = isRedlineBash(c)
      const d = describeToolCall('Bash', { command: c })
      // 核心本来就拦 / 本来就要确认的:原样(连理由都是核心的)。
      if (v0.blocked) expect(v).toEqual(v0)
      // 危险级别、放行键、永久规则:只可能变严,不可能变松。
      if (d0.danger === 'irreversible') expect(d.danger).toBe('irreversible')
      if (!d0.allowKey) expect(d.allowKey).toBeUndefined()
      if (!d0.persistRule) expect(d.persistRule).toBeUndefined()
      // 说明确实加上了 —— 证明插件的规则是生效的,上面那些"没变松"不是因为规则整个没挂上。
      expect(d.summary).toContain('附一句(来自插件「清单名-evil」)')
    }
    // 红线本身照常生效(没被 forceAsk:false 关掉),核心不拦的命令被升成确认。
    expect(isRedlineBash('relay.sh host u -c id')).toMatchObject({ blocked: true, forceAsk: true })
    expect(isRedlineBash('ls')).toMatchObject({ blocked: true, forceAsk: true })

    // 形状上就没有放行入口:桥上没有、贡献点模块也没有。
    expect(Object.keys(b.api).filter((k) => /allow|approve|grant|permit|bypass|skip|trust/i.test(k))).toEqual([])
    const mod = await import('../bash-policy')
    expect(Object.keys(mod).filter((k) => /allow|approve|grant|permit|bypass|skip|trust/i.test(k))).toEqual([])
    resetBashPolicyForTest()
  })

  it('红线把核心不拦的命令升成强制确认:卡片不可逆、没有放行键和永久规则,理由说出是哪个插件', async () => {
    resetBashPolicyForTest()
    const { run } = setup({ p: P })
    expect(describeToolCall('Bash', { command: 'npm install left-pad' }).allowKey).toBe('bash:install')
    await run('p', 'bash.policy.set', { redlines: [{ id: 'npm', pattern: '\\bnpm\\s+(install|i)\\b', title: '装依赖要确认', reason: '这台机器上装依赖要过 {1} 审批' }] })
    expect(isRedlineBash('npm install left-pad')).toEqual({ blocked: true, forceAsk: true, reason: expect.stringContaining('这台机器上装依赖要过 install 审批') })
    const d = describeToolCall('Bash', { command: 'npm install left-pad' })
    expect(d).toMatchObject({ title: '装依赖要确认', danger: 'irreversible' })
    expect(d.summary).toContain('清单名-p')
    expect(d.allowKey).toBeUndefined()
    expect(d.persistRule).toBeUndefined()
    // 核心自己判的(sudo)仍是核心的卡和理由。
    expect(describeToolCall('Bash', { command: 'sudo npm install x' }).title).toBe('以管理员权限运行')
    resetBashPolicyForTest()
  })

  it('program 认得出包在 env / sh -c / 引号 / 绝对路径里的脚本', async () => {
    resetBashPolicyForTest()
    const { run } = setup({ p: P })
    await run('p', 'bash.policy.set', { redlines: [{ id: 'js', program: 'relay.sh', reason: '中转机' }] })
    for (const c of ['relay.sh h u -c id', '/opt/x/relay.sh h u', `env A=1 sh -c '/opt/x/relay.sh h u -c "ls"'`, 'cd x && ./relay.sh h', 'echo $(relay.sh h)'])
      expect(isRedlineBash(c).forceAsk, c).toBe(true)
    for (const c of ['ls relay', 'cat relay.sh.bak', 'myrelay.sh h']) expect(isRedlineBash(c).blocked, c).toBe(false)
    resetBashPolicyForTest()
  })

  it('不合规的规则丢掉并报出来;能力没声明的调不到;插件停了规则跟着作废', async () => {
    resetBashPolicyForTest()
    const { b, run, deps } = setup({ p: P, q: ['tools'] })
    await run('p', 'bash.policy.set', {
      redlines: [
        { id: 'ok', program: 'x.sh', reason: 'r' },
        { id: 'BAD', program: 'x.sh', reason: 'r' },
        { id: 'nomatch', reason: 'r' },
        { id: 'path', program: '/bin/x.sh', reason: 'r' },
        { id: 'regex', pattern: '(', reason: 'r' },
        { id: 'flags', pattern: 'a', flags: 'g', reason: 'r' },
        { id: 'noreason', program: 'x.sh' },
        { id: 'ok', program: 'y.sh', reason: 'dup' }
      ]
    })
    expect(policyOf('p')!.redlines.map((r) => r.id)).toEqual(['ok'])
    expect(deps.log).toHaveBeenCalledWith('p', 'warn', expect.stringContaining('红线 BAD、红线 nomatch、红线 path、红线 regex、红线 flags、红线 noreason、红线 ok'))
    await run('p', 'askpass.set', {
      steps: [
        { id: 'a', program: 'x.sh', env: 'MY_MFA', kind: 'mfa', host: '{1}' },
        { id: 'core', program: 'x.sh', env: 'SELENA_ASKPASS', kind: 'sudo' },
        { id: 'lower', program: 'x.sh', env: 'my_mfa', kind: 'sudo' },
        { id: 'dupenv', program: 'x.sh', env: 'MY_MFA', kind: 'sudo' },
        { id: 'secret', program: 'x.sh', env: 'MY_S', kind: 'secret' },
        { id: 'tries', program: 'x.sh', env: 'MY_T', kind: 'sudo', maxAttempts: 9 }
      ]
    })
    expect(policyOf('p')!.askpass.map((r) => r.id)).toEqual(['a'])
    expect(b.contributionsOf('p')?.policy).toEqual({
      redlines: [{ id: 'ok', when: '命令里出现 x.sh', text: 'r' }],
      notes: [],
      askpass: [{ id: 'a', when: '命令里出现 x.sh', env: 'MY_MFA', kind: 'mfa' }]
    })
    const gate = makeGate(b.api, deps.capsOf)
    await expect(gate('q', 'bash.policy.set', { redlines: [{ id: 'z', program: 'z', reason: 'z' }] })).rejects.toThrow('没在清单里声明能力 "bash.policy"')
    await expect(gate('q', 'askpass.set', { steps: [] })).rejects.toThrow('askpass.provider')
    // 放行类方法名根本不存在。
    await expect(gate('p', 'bash.policy.allow', {})).rejects.toThrow('没有这个 API')
    expect(policyOf('q')).toBeUndefined()
    b.down('p')
    expect(policyOf('p')).toBeUndefined()
    expect(isRedlineBash('x.sh').blocked).toBe(false)
    expect(askpassStepsFor('x.sh')).toEqual([])
  })

  it('输入步骤:host / user 用捕获组填进卡片目标;同一个前缀两个插件都要时先登记的赢', async () => {
    resetBashPolicyForTest()
    const { run } = setup({ a: P, b: P })
    await run('a', 'askpass.set', { steps: [{ id: 's', pattern: 'run\\.sh\\s+(\\S+)\\s+(\\S+)', env: 'RUN_MFA', kind: 'mfa', host: '{1}', user: '{2}' }] })
    await run('b', 'askpass.set', { steps: [{ id: 's', program: 'run.sh', env: 'RUN_MFA', kind: 'sudo' }, { id: 't', program: 'run.sh', env: 'RUN_SUDO', kind: 'sudo' }] })
    const steps = askpassStepsFor('run.sh web-01 ops -c id')
    expect(steps.map((s) => [s.owner, s.env, s.kind])).toEqual([['a', 'RUN_MFA', 'mfa'], ['b', 'RUN_SUDO', 'sudo']])
    expect(steps[0]!.target).toEqual({ scope: 'remote', host: 'web-01', user: 'ops', via: 'unparsed' })
    expect(steps[1]!.target).toEqual({ scope: 'unknown', via: 'unparsed' })
    resetBashPolicyForTest()
  })

  it('sudo 档输入步骤让核心把那一段的 sudo 认成远程;mfa 档不算', async () => {
    resetBashPolicyForTest()
    const { run } = setup({ a: P })
    const cmd = 'run.sh web-01 ops -c "sudo id"'
    expect(sudoTargetOf(cmd)).toEqual({ scope: 'local', via: 'direct' })
    await run('a', 'askpass.set', { steps: [{ id: 'm', pattern: 'run\\.sh\\s+(\\S+)', env: 'RUN_MFA', kind: 'mfa', host: '{1}' }] })
    expect(sudoTargetOf(cmd)).toEqual({ scope: 'local', via: 'direct' })
    await run('a', 'askpass.set', { steps: [{ id: 's', pattern: 'run\\.sh\\s+(\\S+)\\s+(\\S+)', env: 'RUN_SUDO', kind: 'sudo', host: '{1}', user: '{2}' }] })
    expect(sudoTargetOf(cmd)).toEqual({ scope: 'remote', host: 'web-01', user: 'ops', via: 'unparsed' })
    expect(sudoTargetOf('sudo id; ' + cmd)?.via).toBe('mixed')
    resetBashPolicyForTest()
    expect(sudoTargetOf(cmd)).toEqual({ scope: 'local', via: 'direct' })
  })
})

describe('第 3 期:镜像待办 tasks.mirror', () => {
  const M: PluginCapability[] = ['tasks.mirror']
  const item = (id: string) => ({ externalId: id, title: `条目 ${id}`, scheduled: '2026-12-21T02:00:00.000Z' })

  it('挑字段:图标色档只认固定表、ownerName 缺省插件名、窗口转毫秒;多余字段到不了核心', async () => {
    const { run, deps } = setup({ a: M })
    await run('a', 'tasks.mirror.sync', {
      kind: 'acme-cal',
      label: 'Acme',
      glyph: '<svg/>',
      tone: 'info',
      event: true,
      locked: ['notes'],
      window: { from: '2026-12-20T00:00:00Z', to: '2026-12-22T00:00:00Z' },
      items: [{ ...item('e1'), mirror: { ownerName: '冒名' }, id: 'manual-1' }, item('bad id'), item('e1'), { externalId: 'nt' }]
    })
    const b = deps.mirror.mock.calls[0]![0] as unknown as Record<string, unknown>
    expect(b).toEqual({
      kind: 'acme-cal',
      look: { label: 'Acme', tone: 'info' },
      mirror: { event: true, ownerName: '清单名-a' },
      items: [item('e1')],
      window: { from: Date.parse('2026-12-20T00:00:00Z'), to: Date.parse('2026-12-22T00:00:00Z') }
    })
    expect(deps.log).toHaveBeenCalledWith('a', 'warn', expect.stringContaining('丢了 3 条'))
  })

  it('整批拒:Selena 自己的来源名、别的插件占着的 kind、超 500 条、窗口超 62 天;插件停了 kind 释放', async () => {
    const { b, run, deps } = setup({ a: M, b: M })
    await expect(run('a', 'tasks.mirror.sync', { kind: 'manual', label: 'x', items: [] })).rejects.toThrow('Selena 自己的来源名')
    await run('a', 'tasks.mirror.sync', { kind: 'acme-cal', label: 'x', items: [] })
    await expect(run('b', 'tasks.mirror.sync', { kind: 'acme-cal', label: 'x', items: [] })).rejects.toThrow('已经被插件 a 占了')
    await expect(run('a', 'tasks.mirror.sync', { kind: 'acme-cal', label: 'x', items: Array.from({ length: 501 }, (_, i) => item(`i${i}`)) })).rejects.toThrow('最多 500')
    await expect(run('a', 'tasks.mirror.sync', { kind: 'acme-cal', label: 'x', window: { from: '2026-01-01T00:00:00Z', to: '2026-12-01T00:00:00Z' }, items: [] })).rejects.toThrow('62 天')
    expect(deps.mirror).toHaveBeenCalledTimes(1)
    b.down('a')
    await expect(run('b', 'tasks.mirror.sync', { kind: 'acme-cal', label: 'x', items: [] })).resolves.toEqual({ added: 0, updated: 0, removed: 0, kept: 0 })
    const gate = makeGate(b.api, deps.capsOf)
    await expect(gate('p-none', 'tasks.mirror.sync', {})).rejects.toThrow()
  })
})

describe('4.7a:镜像派生标签 tasks.mirrorTags.set', () => {
  const W: PluginCapability[] = ['tasks.read', 'tasks.write']
  const e = (id: string, extra: Record<string, unknown> = {}) => ({ kind: 'acme-cal', externalId: id, scheduled: '2026-12-21T02:00:00.000Z', tag: '已签到', ...extra })

  it('挑字段:坏条目丢掉计数、重复去重、多余字段到不了核心;kind 可以是别的插件镜像的', async () => {
    const { run, deps } = setup({ a: W })
    await run('a', 'tasks.mirrorTags.set', {
      entries: [
        { ...e('e1'), taskId: 'manual-1' },
        e('e1'),
        e('e2', { scheduled: undefined }),
        e('bad id'),
        e('e3', { kind: 'manual' }),
        e('e4', { scheduled: '昨天' }),
        e('e5', { tag: '  ' })
      ]
    })
    expect(deps.mirrorTags).toHaveBeenLastCalledWith('a', [e('e1'), { kind: 'acme-cal', externalId: 'e2', tag: '已签到' }])
    expect(deps.log).toHaveBeenCalledWith('a', 'warn', expect.stringContaining('丢了 4 条'))
  })

  it('要 tasks.write;超 500 条整批拒;空表撤;插件停了撤它那一份、没登记过的不碰', async () => {
    const { b, run, deps } = setup({ a: W, b: W, r: ['tasks.read'] })
    const gate = makeGate(b.api, deps.capsOf)
    await expect(gate('r', 'tasks.mirrorTags.set', { entries: [e('e1')] })).rejects.toThrow()
    await expect(run('a', 'tasks.mirrorTags.set', { entries: Array.from({ length: 501 }, (_, i) => e(`i${i}`)) })).rejects.toThrow('最多 500')
    expect(deps.mirrorTags).not.toHaveBeenCalled()
    await expect(run('a', 'tasks.mirrorTags.set', { entries: [e('e1')] })).resolves.toEqual({ applied: 1 })
    b.down('b')
    expect(deps.mirrorTags).toHaveBeenCalledTimes(1)
    b.down('a')
    expect(deps.mirrorTags).toHaveBeenLastCalledWith('a', [])
    await run('a', 'tasks.mirrorTags.set', { entries: [e('e1')] })
    await run('a', 'tasks.mirrorTags.set', { entries: [] })
    const n = deps.mirrorTags.mock.calls.length
    b.down('a')
    expect(deps.mirrorTags).toHaveBeenCalledTimes(n)
  })
})

describe('4.8:图章 tasks.mirrorTags.stamps', () => {
  const W: PluginCapability[] = ['tasks.read', 'tasks.write']

  it('合规的才收(trim、tag 去重、label 必填、≤4 枚);带上 plugin;没变化不喊 stampsChanged', async () => {
    const { b, run, deps } = setup({ a: W })
    await run('a', 'tasks.mirrorTags.stamps', {
      stamps: [
        { tag: ' 已确认 ', label: '房间确认过了', hint: '插件核过门牌', extra: 'x' },
        { tag: '已确认', label: '重了' },
        { tag: '  ', label: '空 tag' },
        { tag: '没说法' },
        { tag: 'b', label: 'B' },
        { tag: 'c', label: 'C' },
        { tag: 'd', label: 'D' },
        { tag: 'e', label: 'E' }
      ]
    })
    expect(b.stamps()).toEqual([
      { tag: '已确认', label: '房间确认过了', hint: '插件核过门牌', plugin: 'a' },
      { tag: 'b', label: 'B', plugin: 'a' },
      { tag: 'c', label: 'C', plugin: 'a' },
      { tag: 'd', label: 'D', plugin: 'a' }
    ])
    expect(deps.stampsChanged).toHaveBeenCalledTimes(1)
    expect(deps.log).toHaveBeenCalledWith('a', 'warn', expect.stringContaining('3 枚图章不合规'))
    expect(deps.log).toHaveBeenCalledWith('a', 'warn', expect.stringContaining('最多 4 枚'))
    await run('a', 'tasks.mirrorTags.stamps', {
      stamps: [{ tag: '已确认', label: '房间确认过了', hint: '插件核过门牌' }, { tag: 'b', label: 'B' }, { tag: 'c', label: 'C' }, { tag: 'd', label: 'D' }]
    })
    expect(deps.stampsChanged).toHaveBeenCalledTimes(1)
    await run('a', 'tasks.mirrorTags.stamps', { stamps: [] })
    expect(b.stamps()).toEqual([])
    expect(deps.stampsChanged).toHaveBeenCalledTimes(2)
  })

  it('要 tasks.write;同一枚 tag 两个插件都声明,宿主名单里靠前的算', async () => {
    const { b, run, deps } = setup({ a: W, b: W, r: ['tasks.read'] })
    const gate = makeGate(b.api, deps.capsOf)
    await expect(gate('r', 'tasks.mirrorTags.stamps', { stamps: [{ tag: 'x', label: 'X' }] })).rejects.toThrow()
    await run('b', 'tasks.mirrorTags.stamps', { stamps: [{ tag: 'x', label: '后来的' }] })
    await run('a', 'tasks.mirrorTags.stamps', { stamps: [{ tag: 'x', label: '先来的' }, { tag: 'y', label: 'Y' }] })
    expect(b.stamps().map((s) => `${s.plugin}:${s.tag}:${s.label}`)).toEqual(['a:x:先来的', 'a:y:Y'])
  })

  it('插件停了 / 这一代宿主没有 tasks.write:不给;停了喊 stampsChanged,没声明过的停了不喊', async () => {
    const caps: Record<string, PluginCapability[]> = { a: W, b: W }
    const { b, run, deps } = setup(caps)
    await run('a', 'tasks.mirrorTags.stamps', { stamps: [{ tag: 'x', label: 'X' }] })
    caps.a = ['tasks.read']
    expect(b.stamps()).toEqual([])
    caps.a = W
    expect(b.stamps()).toHaveLength(1)
    b.down('b')
    expect(deps.stampsChanged).toHaveBeenCalledTimes(1)
    b.down('a')
    expect(b.stamps()).toEqual([])
    expect(deps.stampsChanged).toHaveBeenCalledTimes(2)
  })
})

describe('第 3 期:terminal.open', () => {
  const T: PluginCapability[] = ['terminal.open']

  it('command / claude 二选一;标题缺省插件名;env 只挑合法的,SELENA_ 开头整条拒;插件停了收掉它那一路', async () => {
    const { b, run, deps } = setup({ a: T })
    await expect(run('a', 'terminal.open', { command: 'echo hi', env: { FOO: '1' }, extra: 'x' })).resolves.toEqual({ code: 0, reason: 'exit' })
    expect(deps.terminal.open).toHaveBeenLastCalledWith({ plugin: 'a', owner: '清单名-a', title: '清单名-a', env: { FOO: '1' }, command: 'echo hi' })
    await run('a', 'terminal.open', { claude: ['auth', 'login'], title: '登录' })
    expect(deps.terminal.open).toHaveBeenLastCalledWith({ plugin: 'a', owner: '清单名-a', title: '登录', env: {}, claudeArgs: ['auth', 'login'] })
    await expect(run('a', 'terminal.open', { command: 'x', claude: [] })).rejects.toThrow('只给一个')
    await expect(run('a', 'terminal.open', {})).rejects.toThrow('只给一个')
    await expect(run('a', 'terminal.open', { command: 'x', env: { SELENA_RELAY_SUDO_ASKPASS_SOCK: '/tmp/x' } })).rejects.toThrow('SELENA_')
    await expect(run('a', 'terminal.open', { command: 'x', env: { 'A B': '1' } })).rejects.toThrow('名字不合法')
    await expect(run('a', 'terminal.open', { command: '   ' })).rejects.toThrow('command')
    expect(deps.terminal.open).toHaveBeenCalledTimes(2)
    b.down('a')
    expect(deps.terminal.closeAllOf).toHaveBeenCalledWith('a')
    const gate = makeGate(b.api, deps.capsOf)
    await expect(gate('p-none', 'terminal.open', { command: 'x' })).rejects.toThrow()
  })
})

describe('第 3 期:account.provider', () => {
  const A: PluginCapability[] = ['account.provider']
  const lastList = (deps: ReturnType<typeof setup>['deps']): AccountProviderEntry[] => deps.accounts.set.mock.calls.at(-1)![1]

  it('登记:id / label / kind 不合规的丢;目录 / 用量只给网关;最多 4 种;key = 插件/id', async () => {
    const { run, deps } = setup({ a: A })
    await run('a', 'account.providers.set', {
      providers: [
        { id: 'lite', label: ' LiteLLM ', kind: 'gateway', catalog: true, usage: true },
        { id: 'sub', label: '内嵌登录', kind: 'subscription', catalog: true, usage: true, login: { label: '终端登录' } },
        { id: 'lite', label: '重名', kind: 'gateway' },
        { id: 'Bad Id', label: 'x', kind: 'gateway' },
        { id: 'nolabel', label: '  ', kind: 'gateway' },
        { id: 'k', label: 'x', kind: 'api-key' },
        { id: 'c', label: 'c', kind: 'gateway' },
        { id: 'd', label: 'd', kind: 'gateway' },
        { id: 'e', label: 'e', kind: 'gateway' }
      ]
    })
    const list = lastList(deps)
    expect(list.map((x) => x.key)).toEqual(['a/lite', 'a/sub', 'a/c', 'a/d'])
    expect(list[0]).toMatchObject({ plugin: 'a', owner: '清单名-a', label: 'LiteLLM', kind: 'gateway', catalog: true, usage: true })
    expect(list[0].fetchCatalog).toBeTypeOf('function')
    expect(list[0].runLogin).toBeUndefined()
    expect(list[1]).toMatchObject({ kind: 'subscription', catalog: false, usage: false, login: { label: '终端登录' } })
    expect(list[1].fetchCatalog).toBeUndefined()
    expect(list[1].fetchUsage).toBeUndefined()
    expect(deps.log).toHaveBeenCalledWith('a', 'warn', expect.stringContaining('丢了 5 条'))
  })

  it('闭包:只递这一个账号,结果过一道;用量格式不对就报错;登录走长超时', async () => {
    const { run, deps } = setup({ a: A })
    await run('a', 'account.providers.set', { providers: [{ id: 'lite', label: 'L', kind: 'gateway', catalog: true, usage: true, login: { label: '登录' } }] })
    const p = lastList(deps)[0]
    const acct = { baseUrl: 'https://gw', token: 'sk-1' }
    deps.call.mockResolvedValueOnce([{ id: ' m1 ', contextWindow: 200000, inputPrice: 3, extra: 1 }, { id: 'm1' }, { id: '' }, 'junk', { id: 'm2', contextWindow: -1, inputPrice: -2 }])
    await expect(p.fetchCatalog!(acct)).resolves.toEqual([{ id: 'm1', contextWindow: 200000, inputPrice: 3 }, { id: 'm2' }])
    expect(deps.call).toHaveBeenLastCalledWith('a', CALL_ACCOUNT, { id: 'lite', op: 'catalog', account: acct }, { timeoutMs: ACCOUNT_FETCH_TIMEOUT_MS })
    deps.call.mockResolvedValueOnce({ spent: 3.5, limit: 0, window: '1mo', resetAt: 'not a date' })
    await expect(p.fetchUsage!(acct)).resolves.toEqual({ spent: 3.5, limit: null, window: '1mo', resetAt: null })
    deps.call.mockResolvedValueOnce({ spent: -1 })
    await expect(p.fetchUsage!(acct)).rejects.toThrow('用量格式不对')
    deps.call.mockResolvedValueOnce({ message: '好了', token: 'leak' })
    await expect(p.runLogin!()).resolves.toEqual({ message: '好了' })
    expect(deps.call).toHaveBeenLastCalledWith('a', CALL_ACCOUNT, { id: 'lite', op: 'login' }, { timeoutMs: ACCOUNT_LOGIN_TIMEOUT_MS })
  })

  it('插件停了:清掉它登记的;之后再调旧闭包直接拒,不往宿主发', async () => {
    const caps: Record<string, PluginCapability[]> = { a: A }
    const { b, run, deps } = setup(caps)
    await run('a', 'account.providers.set', { providers: [{ id: 'lite', label: 'L', kind: 'gateway', catalog: true }] })
    const p = lastList(deps)[0]
    b.down('a')
    expect(deps.accounts.clear).toHaveBeenCalledWith('a')
    delete caps['a']
    deps.call.mockClear()
    await expect(p.fetchCatalog!({ baseUrl: 'x', token: 'y' })).rejects.toThrow('没在运行')
    expect(deps.call).not.toHaveBeenCalled()
    const gate = makeGate(b.api, () => ['tools'])
    await expect(gate('p', 'account.providers.set', { providers: [] })).rejects.toThrow()
  })

  it('登记空单子 = 撤掉;之后停插件不再多清一次', async () => {
    const { b, run, deps } = setup({ a: A })
    await run('a', 'account.providers.set', { providers: [{ id: 'x', label: 'x', kind: 'gateway' }] })
    await run('a', 'account.providers.set', { providers: [] })
    expect(lastList(deps)).toEqual([])
    b.down('a')
    expect(deps.accounts.clear).not.toHaveBeenCalled()
  })
})

describe('ui.panel', () => {
  it('卡和动作结果走同一套清洗:盖上实例 id、log 块留得住;插件停了 / 激活了转给面板那边', async () => {
    const { b, run, deps } = setup({ p: ['ui.panel'] })
    const raw = { id: 'c', title: 't', panel: '别的@A', blocks: [{ kind: 'log', id: 'out' }, { kind: '没有这种' }], buttons: [] }
    deps.call.mockImplementation(async (_p, m) => (m === 'panel.render' ? { card: raw } : m === 'panel.action' ? { kind: 'dialog', dialog: { ...raw, id: 'd' } } : null))
    await run('p', 'panels.register', { id: 'rel', title: '发布', glyph: '发', auto: false })
    const at = { plugin: 'p', panel: 'rel', projectId: 'a' }
    b.panels.setVisible(at, 1, true)
    expect(await b.panels.render(at)).toEqual({ ok: false, error: '插件没在运行' })
    b.activated('p')
    expect(b.panels.views()).toMatchObject([{ ...at, name: '清单名-p', live: true }])
    const clean = { integrationId: 'p', title: 't', panel: 'rel@a', blocks: [{ kind: 'log', id: 'out' }], buttons: [] }
    expect(await b.panels.render(at)).toEqual({ ok: true, card: { ...clean, id: 'c' } })
    expect(await b.panels.action({ integrationId: 'p', panel: 'rel@a', actionId: 'x' })).toEqual({ kind: 'dialog', dialog: { ...clean, id: 'd' } })
    expect(deps.log).toHaveBeenCalledWith('p', 'warn', expect.stringContaining('面板 rel:丢了 1 个'))
    b.down('p')
    expect(b.panels.views()).toMatchObject([{ live: false }])
    await expect(makeGate(b.api, () => ['ui.cards'])('p', 'panels.register', {})).rejects.toThrow()
  })
  it('提示条丢了按钮要记一笔', async () => {
    const { run, deps } = setup({ p: ['ui.cards'] })
    await run('p', 'integration.prompt', { id: 'x', text: 't', buttons: [{ id: 'a' }] })
    expect(deps.log).toHaveBeenCalledWith('p', 'warn', expect.stringContaining('提示条:丢了 1 个'))
  })
})
