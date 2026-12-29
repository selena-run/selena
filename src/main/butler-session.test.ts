import { describe, it, expect, vi } from 'vitest'
import type { ButlerPermissions } from '../shared/butler'

// ─────────────────────────────────────────────────────────────────────────────
// 系统提示里「你手上有哪些工具」那几行,必须和权限判定层说同一件事。
// ─────────────────────────────────────────────────────────────────────────────
//
// 这不是文案测试。她只按提示行事:提示说她能改清单、判定层却拒,她就会去试一个必被拒的工具 ——
// 白烧一个回合,用户看到一串红色失败卡,还得听她解释。反过来(能做却说不能)更糟:她会直接
// 告诉用户"我做不到"。所以两侧的口径由 decideButlerTool 一处决定,这里守住这个对齐。

// P3-4(设计文档):`createButlerLocalSession` 需要能真的
// 建起来一次才能测「AgentSession 契约里那些纯类型桩」,所以下面比原来多了几个 mock ——
// 都是让 `buildButlerSystemAppend` 那条构建链跑通(memory/规矩/tasks 的真实实现会碰文件系统 /
// electron,不适合单测),不影响上面几个 describe 只测纯函数的用例。
const query = vi.fn(() => ({ [Symbol.asyncIterator]: () => (async function* () {})(), interrupt: vi.fn(), reloadSkills: vi.fn() }))
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: () => query() }))
vi.mock('electron', () => ({ app: { getPath: () => '/tmp/selena-test' } }))
vi.mock('./mcp', () => ({
  buildMcpServers: () => ({}),
  getMcpServerMeta: () => undefined,
  opsModeEnabled: () => false,
  sessionPlugins: () => [],
  sessionSkills: () => []
}))
let butlerBaseUrl = ''
vi.mock('./model-config', () => ({ modelFor: () => 'test-model', sdkEnvOptions: () => ({}), effectiveBaseUrl: () => butlerBaseUrl }))
vi.mock('./butler', () => ({
  getPermissions: () => perms('full'),
  getSnapshot: () => ({}),
  listReplyDrafts: () => [],
  takeDraftEchoes: () => []
}))
vi.mock('./memory', () => ({ memoryBlockFor: () => '' }))
vi.mock('./rules-plan', () => ({ rulesBlock: () => '' }))
vi.mock('./tasks', () => ({ getSnapshot: () => ({ tasks: [], clocks: [] }) }))
const inputPush = vi.fn()
const inputClose = vi.fn()
vi.mock('./agent', () => ({
  createInputQueue: () => ({ stream: (async function* () {})(), push: (...args: unknown[]) => inputPush(...args), close: () => inputClose() })
}))

import { buildButlerToolGuide, createButlerLocalSession, panelLines } from './butler-session'
import { registerPromptFragment, resetPromptFragmentsForTest } from './butler-prompt-fragments'
import { butlerMcpControl, registerButlerMcpControl } from './butler-live'
import { decideButlerTool } from './butler-permissions'
import type { DraftEcho } from './butler'
import type { ReplyDraft } from '../shared/butler'
import type { SessionConfig, SessionHandlers } from './harness/driver'

function perms(level: ButlerPermissions['level'], extra: Partial<ButlerPermissions> = {}): ButlerPermissions {
  return { level, allow: [], deny: [], redlines: true, ...extra }
}

// 外部来源的行生产里由插件经片段登记表插进来(核心不认厂商)。这里每个槽位登记一段假的,
// 测的是槽位排在哪、只读档下怎么收 —— 来源自己的文字归各插件的测试。
const FAKE_TASKS = '  清单里标着「外部会议」的那些是同步来的:时间改不了。'
const FAKE_INBOX = '- 外部来源的待办:扫一遍放进待裁决。'
const FAKE_SOURCES = '- 外部来源查看:列会话、读消息。'
function registerFakeSources(): void {
  registerPromptFragment('fake.tasks', 'tasks', () => [FAKE_TASKS])
  registerPromptFragment('fake.inbox', 'inbox', () => [FAKE_INBOX])
  registerPromptFragment('fake.sources', 'sources', () => [FAKE_SOURCES])
}
registerFakeSources()

const guide = (p: ButlerPermissions): string => buildButlerToolGuide(p).join('\n')

describe('buildButlerToolGuide — 提示与判定层同源', () => {
  it.each([['full'], ['minimal'], ['readonly']] as const)('never promises a tool that would be denied (%s)', (level) => {
    const p = perms(level)
    // 提示里点名的每个 selena 工具都必须真能调 —— 例外只有"这一档下它会被拒"那种交代句
    // (按行判:同一行里既点了名又写明会被拒,就是在如实交代,不是在许诺)。
    for (const line of buildButlerToolGuide(p)) {
      const disclaimer = /会被拒|不能/.test(line)
      for (const name of new Set(line.match(/mcp__selena__\w+/g) ?? [])) {
        const denied = !decideButlerTool(name, undefined, p).allow
        expect(denied && !disclaimer, `${level}: 提示许诺了 ${name},但这一档下它会被拒 —— 「${line}」`).toBe(false)
      }
    }
  })

  it('tells her the way out when 只看不动 blocks writing (a bare "被拒" leaves the user stuck)', () => {
    const text = guide(perms('readonly'))
    expect(text).toContain('add_task、propose_to_inbox 都会被拒')
    expect(text).toContain('mcp__selena__list_inbox') // 只读那档她仍能看已有候选
    expect(text).toContain('权限调成') // 想记要怎么办,得写在她能说出口的地方
  })

  it('reads the 名单 rather than the level name (extra allow on a readonly butler)', () => {
    // 「只看不动」+ 额外放行写清单 —— 档位名会骗人,判定层不会。
    const text = guide(perms('readonly', { allow: ['mcp__selena__complete_task', 'mcp__selena__add_task', 'mcp__selena__propose_to_inbox'] }))
    expect(text).not.toContain('add_task、propose_to_inbox 都会被拒')
    expect(text).toContain('mcp__selena__add_task')
  })

  it('switches the 待办 lines to read-only when she cannot change the list', () => {
    const ro = guide(perms('readonly'))
    expect(ro).toContain('只能查、不能改')
    expect(ro).not.toContain('拿到真实 id') // 改不了就不用讲改的规矩,省 token 也少一次误试
    const full = guide(perms('full'))
    expect(full).toContain('complete_task 打勾')
    expect(full).toContain('拿到真实 id')
  })

  // 用户 2026-08-17 报的:她说「计时还挂在「ops-mcp 接入 pagerbell」上,要不要切到这次排查?」——
  // 那条钟两个半小时前就被会议自动计时切走、收掉了,她照的是自己 18:27 调 clock_in 时那句工具返回。
  // 和上面草稿那条同形(把动作当成状态),所以两道都要有:每回合的 [计时:…] + 提示里这句规矩。
  it('立规矩:他此刻在做什么只看 [计时:…] / current_task,不许照 clock_in 的记忆说', () => {
    const text = guide(perms('full'))
    expect(text).toContain('[计时:…]')
    expect(text).toContain('mcp__selena__current_task')
    expect(text).toContain('你调过 clock_in 只说明你**当时**做了那个动作')
    // 反向的谎话也要挡:"没在计时"不等于他闲着(他可能正干着活、只是没点 ⏱)。
    expect(text).toContain('只是没点 ⏱')
  })

  it('「只看不动」档也得守这条 —— 那档下她照样会开口说他在忙什么(current_task 是只读的)', () => {
    const ro = guide(perms('readonly'))
    expect(ro).toContain('mcp__selena__current_task')
    expect(ro).toContain('[计时:…]')
  })

  // ⚠️ 用户碰到的那个 bug 就在记忆与规矩的分界上:他说「工作时间连续 5 分钟没有进行中的待办就
  //    提醒我」,她调了 remember 记下来,然后**永远不会提醒他**。工具说明里挡了一道,提示里这一行
  //    是第二道 —— 两处都得有,因为她读提示的次数远多于读某个具体工具的说明。
  it('立规矩:「到点提醒我」要用 watch_for,不许拿 remember 顶替', () => {
    const text = guide(perms('full'))
    expect(text).toContain('mcp__selena__watch_for')
    expect(text).toContain('不要用 remember')
    expect(text).toContain('永远不会响')
    // 能盯的量是固定的几个 —— 提示里必须说"清单之外别硬套",否则她会把"没开会"映射到"没在计时"。
    expect(text).toContain('清单之外的绝不硬套')
  })

  it('「只看不动」档:立不了规矩,但看得见现有的 —— 而且照样不许拿 remember 顶替', () => {
    const ro = guide(perms('readonly'))
    expect(ro).toContain('watch_for / stop_watch 会被拒')
    expect(ro).toContain('mcp__selena__list_watches') // 查是只读,那档下仍可用
    expect(ro).toContain('别拿 remember 顶替')
  })

})

// ─────────────────────────────────────────────────────────────────────────────
// 每回合前缀里那几行 [面板:…] —— 面板的**权威状态**
// ─────────────────────────────────────────────────────────────────────────────

const mkDraft = (chatName: string, text = '好的'): ReplyDraft => ({
  id: `r-${chatName}`,
  chatId: 'oc_1',
  messageId: 'om_1',
  chatName,
  quote: '',
  text,
  createdAt: ''
})

describe('panelLines — 草稿状态的唯一真相', () => {
  it('什么都没有时**一行都不出** —— 沉默本身就是"面板里没有草稿"', () => {
    // 这条是刻意的:提示里写了"没有 [面板:…] 就是一条都没有"。改成"总是输出一行"会让那句话失效。
    expect(panelLines([], [])).toEqual([])
  })

  it('发出去了要说成发出去了,并带上真正发出去的那版正文', () => {
    const echo: DraftEcho = { verb: 'sent', chatName: '李雪', text: '好的,我下午三点前给你。' }
    const [line] = panelLines([], [echo])
    expect(line).toContain('已经发出去了')
    expect(line).toContain('李雪')
    expect(line).toContain('好的,我下午三点前给你。')
    expect(line).not.toContain('丢掉')
  })

  it('丢掉了要说成丢掉了 —— 和"已发出"说反就是另一种谎报', () => {
    const [line] = panelLines([], [{ verb: 'discarded', chatName: '赵磊', text: '草稿正文' }])
    expect(line).toContain('没发就丢掉了')
    expect(line).not.toContain('已经发出去了')
  })

  it('还挂着的草稿每回合都报一遍(它才是她被问到时该说的话)', () => {
    const [line] = panelLines([mkDraft('李雪'), mkDraft('赵磊')], [])
    expect(line).toContain('还有 2 条')
    expect(line).toContain('「李雪」')
    expect(line).toContain('「赵磊」')
    expect(line).toContain('还没发出去')
  })

  it('会话名多了只点前几个 —— 前缀不是列表', () => {
    const [line] = panelLines([mkDraft('a'), mkDraft('b'), mkDraft('c'), mkDraft('d')], [])
    expect(line).toContain('还有 4 条')
    expect(line).toContain('等')
    expect(line).not.toContain('「d」')
  })

  it('没有会话名时说"对方",不是空的书名号', () => {
    expect(panelLines([mkDraft('')], [])[0]).toContain('对方')
    expect(panelLines([], [{ verb: 'sent', chatName: '', text: 'x' }])[0]).not.toContain('「」')
  })

  it('长正文压成一行截断(前缀里塞不下一整篇)', () => {
    const [line] = panelLines([], [{ verb: 'sent', chatName: 'x', text: `第一行\n第二行${'长'.repeat(200)}` }])
    expect(line).toContain('第一行 第二行') // 换行压成空格,否则一条动态会被读成好几行
    expect(line).toContain('…')
    expect(line.length).toBeLessThan(160)
  })

  // 「他好像已经自己回过了」必须**单独一行**:和真在等他过目的混成一句,她只会照第一句
  // 转述"还有 2 条等你发" —— 其中一条其实早办完了,那就是催他做已经做过的事。
  it('已经自己回过的那些单独说,不混进"等你过目"的计数', () => {
    const answered: ReplyDraft = { ...mkDraft('赵磊'), answeredAt: '2026-08-03T10:00:00.000Z' }
    const lines = panelLines([mkDraft('李雪'), answered], [])
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('还有 1 条') // 不是 2
    expect(lines[0]).toContain('「李雪」')
    expect(lines[0]).not.toContain('「赵磊」')
    expect(lines[1]).toContain('「赵磊」')
    expect(lines[1]).toContain('好像已经自己回过')
    expect(lines[1]).toContain('别催他发')
  })

  it('全都已经回过了 → 没有"等你过目"那行(一条都不在等)', () => {
    const lines = panelLines([{ ...mkDraft('赵磊'), answeredAt: '2026-08-03T10:00:00.000Z' }], [])
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('好像已经自己回过')
  })

  it('动态和"还挂着的"可以同时出现(发了一条、还剩一条)', () => {
    const lines = panelLines([mkDraft('赵磊')], [{ verb: 'sent', chatName: '李雪', text: '好的' }])
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('已经发出去了')
    expect(lines[1]).toContain('还有 1 条')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// createButlerLocalSession —— P3-4:秘书的会话构建函数逐字实现 AgentSession 契约
// ─────────────────────────────────────────────────────────────────────────────
//
// 这里不测「query() 真跑起来之后的消息翻译」(那条链本来就没有单测,是 e2e 的职责),只钉住
// 这次改动**新写**的那部分:sessionId 捕获、以及 AgentSession 契约里那批秒书用不上的纯类型桩
// (setModel/setEffort/…/fork)——按文件头注,它们没有 capabilities() 能声明"不支持",
// 只能靠这些测试钉住"调了不炸、回的形状对得上 RewindResult/ForkResult 等类型"。

describe('createButlerLocalSession — AgentSession 契约', () => {
  const handlers = (): SessionHandlers & { events: unknown[] } => {
    const events: unknown[] = []
    return {
      events,
      onEvent: (e) => events.push(e),
      requestPermission: async () => ({ behavior: 'deny' }),
      requestAnswer: async () => ({ kind: 'cancel' })
    }
  }
  const config: SessionConfig = { cwd: '/tmp/selena-test', runId: 'butler' }

  it('setModel/setEffort/setMode 是空操作桩 —— 调了不抛(没有对应的选择器 UI)', async () => {
    const session = createButlerLocalSession(config, handlers())
    await expect(session.setModel('opus')).resolves.toBeUndefined()
    await expect(session.setEffort('high', false)).resolves.toBeUndefined()
    await expect(session.setMode('edit')).resolves.toBeUndefined()
  })

  it('currentEffort/currentUltra/sessionId 在没有任何消息之前是"没有"的默认值', () => {
    const session = createButlerLocalSession(config, handlers())
    expect(session.currentEffort()).toBeUndefined()
    expect(session.currentUltra()).toBe(false)
    expect(session.sessionId()).toBeNull()
    expect(session.rawLog()).toEqual([])
  })

  it('getUsage/supportedModels 回 null —— 秒书没有用量面板/模型选择器可读这些', async () => {
    const session = createButlerLocalSession(config, handlers())
    await expect(session.getUsage()).resolves.toBeNull()
    await expect(session.supportedModels()).resolves.toBeNull()
  })

  it('rewind/rewindPreview/fork 如实回「不支持」,不假装成功', async () => {
    const session = createButlerLocalSession(config, handlers())
    await expect(session.rewind('u1')).resolves.toMatchObject({ ok: false, filesChanged: 0 })
    await expect(session.rewindPreview('u1')).resolves.toMatchObject({ canRewind: false, filesChanged: [] })
    await expect(session.fork('u1')).resolves.toMatchObject({ ok: false })
  })

  it('send() 把提示词推进输入队列,并且先发一条 busy:true', () => {
    const h = handlers()
    const session = createButlerLocalSession(config, h)
    inputPush.mockClear()
    session.send('你好', [])
    expect(h.events).toContainEqual({ kind: 'busy', runId: 'butler', busy: true })
    expect(inputPush).toHaveBeenCalledTimes(1)
    const pushed = inputPush.mock.calls[0][0] as { message: { content: string } }
    expect(pushed.message.content).toContain('你好')
  })

  it('send() 对空输入不推队列,只提醒说句话', () => {
    const h = handlers()
    const session = createButlerLocalSession(config, h)
    inputPush.mockClear()
    session.send('', [])
    expect(inputPush).not.toHaveBeenCalled()
    expect(h.events).toContainEqual({ kind: 'notice', runId: 'butler', level: 'warn', text: '想让我做点什么?说一句吧。' })
  })

  it('interrupt() 转调 q.interrupt();end() 关输入流', async () => {
    const qInterrupt = vi.fn()
    query.mockReturnValueOnce({ [Symbol.asyncIterator]: () => (async function* () {})(), interrupt: qInterrupt, reloadSkills: vi.fn() })
    const session = createButlerLocalSession(config, handlers())
    await session.interrupt()
    expect(qInterrupt).toHaveBeenCalledTimes(1)
    inputClose.mockClear()
    session.end()
    expect(inputClose).toHaveBeenCalledTimes(1)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 「工具没就绪」那条路(2026-09-15)—— 提示 + 把手登记
// ─────────────────────────────────────────────────────────────────────────────
describe('buildButlerToolGuide — 工具没接上时她知道第三步', () => {
  it.each([['full'], ['minimal'], ['readonly']] as const)('三档都有这条(reconnect_tools 归读) — %s', (level) => {
    const g = guide(perms(level))
    expect(g).toContain('mcp__selena__reconnect_tools')
    // ★ 落点:她必须知道"当场就能调",而不是把用户支去点「新会话」。
    expect(g).toContain('当场就能调')
    expect(g).toContain('不用重开对话')
  })

  it('全权档:把「先拉起容器、再重连」的顺序写死', () => {
    const g = guide(perms('full'))
    expect(g).toMatch(/先用 Bash 确认\/拉起/)
    expect(g).toMatch(/顺序不能反/)
  })

  it('★ 没有 Bash 的档位下不许让她"先拉起容器" —— 那是句空话,只会让她去撞一个必被拒的工具', () => {
    const g = guide(perms('readonly'))
    expect(g).not.toContain('先用 Bash 确认/拉起')
    expect(g).toContain('拉不起那个进程')
  })

  it('deny 名单单独关掉它 → 提示里整条消失(别许诺一个会被拒的工具)', () => {
    const g = guide(perms('full', { deny: ['mcp__selena__reconnect_tools'] }))
    expect(g).not.toContain('reconnect_tools')
  })
})

describe('createButlerLocalSession — MCP 把手的登记与注销', () => {
  const config: SessionConfig = { cwd: '/tmp/selena-test', runId: 'butler' }
  const handlers = (): SessionHandlers => ({
    onEvent: () => {},
    requestPermission: async () => ({ behavior: 'deny' }),
    requestAnswer: async () => ({ kind: 'cancel' })
  })
  // 上面那个 `query` 桩的返回类型是从它自己的实现推出来的(只有 asyncIterator/interrupt/
  // reloadSkills 三样),而这几条用例要往里塞 mcpServerStatus/toggleMcpServer —— 强转一次,
  // 别为了让类型好看去改那个桩的形状(会牵动上面所有用例)。
  const qStub = (extra: Record<string, unknown> = {}): ReturnType<typeof query> =>
    ({
      [Symbol.asyncIterator]: () => (async function* () {})(),
      interrupt: vi.fn(),
      reloadSkills: vi.fn(),
      ...extra
    }) as unknown as ReturnType<typeof query>

  it('建会话就登记;end() 注销', () => {
    registerButlerMcpControl(null)
    const s = createButlerLocalSession(config, handlers())
    expect(butlerMcpControl()).not.toBeNull()
    s.end()
    expect(butlerMcpControl()).toBeNull()
  })

  it('★ 旧会话的 end() 晚到一步,不许把新会话的把手清掉', () => {
    registerButlerMcpControl(null)
    const older = createButlerLocalSession(config, handlers())
    const newer = createButlerLocalSession(config, handlers())
    const live = butlerMcpControl()
    older.end() // 晚到的那一下
    expect(butlerMcpControl()).toBe(live) // 仍然是新会话那份
    newer.end()
    expect(butlerMcpControl()).toBeNull()
  })

  it('reconnect 用的是实测过的配方:toggle(false) → toggle(true),不碰 setMcpServers', async () => {
    const toggle = vi.fn(async () => {})
    const setServers = vi.fn(async () => ({ added: [], removed: [], errors: {} }))
    query.mockReturnValueOnce(qStub({ toggleMcpServer: toggle, setMcpServers: setServers }))
    const s = createButlerLocalSession(config, handlers())
    await butlerMcpControl()!.reconnect('sre')
    expect(toggle.mock.calls).toEqual([
      ['sre', false],
      ['sre', true]
    ])
    expect(setServers).not.toHaveBeenCalled()
    s.end()
  })

  it('status() 把 id/显示名/错误原文带出来,没连上的不填 toolCount', async () => {
    query.mockReturnValueOnce(
      qStub({
        mcpServerStatus: async () => [
          { name: 'sre', status: 'failed', error: 'Connection closed' },
          { name: 'gl', status: 'connected', tools: [{ name: 'a' }, { name: 'b' }] }
        ]
      })
    )
    const s = createButlerLocalSession(config, handlers())
    const list = await butlerMcpControl()!.status()
    expect(list[0]).toEqual({ id: 'sre', label: 'sre', status: 'failed', error: 'Connection closed' })
    expect(list[0]).not.toHaveProperty('toolCount') // 读不到 ≠ 0 个工具
    expect(list[1]).toMatchObject({ id: 'gl', status: 'connected', toolCount: 2 })
    s.end()
  })
})

// 插件化 1b:核心指引不认厂商 —— 外部来源的行全经片段登记表插进来。
describe('buildButlerToolGuide — 核心不提厂商', () => {
  const VENDOR = /lark|feishu|飞书|gitlab|grafana|prometheus|slack/i
  it('一个片段都没登记时,指引里没有任何厂商词', () => {
    resetPromptFragmentsForTest()
    try {
      for (const level of ['full', 'minimal', 'readonly'] as const) {
        const hits = buildButlerToolGuide(perms(level)).filter((l) => VENDOR.test(l))
        expect(hits, level).toEqual([])
      }
    } finally {
      registerFakeSources()
    }
  })

  it('各槽位落在固定位置(待办规矩里 / 记待办之后 / 记忆之后)', () => {
    const lines = buildButlerToolGuide(perms('full'))
    const at = (s: string | RegExp): number => lines.findIndex((l) => (typeof s === 'string' ? l === s : s.test(l)))
    expect(at(FAKE_TASKS)).toBeGreaterThan(at(/时间一律用带时区的 ISO 8601/))
    expect(at(FAKE_TASKS)).toBeLessThan(at(/没有删除待办的工具/))
    expect(at(FAKE_INBOX)).toBeGreaterThan(at(/^- 记待办/))
    expect(at(FAKE_INBOX)).toBeLessThan(at(/^- 「待裁决」/))
    expect(at(FAKE_SOURCES)).toBeGreaterThan(at(/^- \*\*以前的事查得到/))
    expect(at(/^- \*\*某个工具"不存在"时/)).toBeGreaterThan(at(FAKE_SOURCES))
  })

  it('只读档下待办规矩那一槽整段不出(同步会议那条只在能改清单时才说)', () => {
    const ro = guide(perms('readonly'))
    expect(ro).not.toContain(FAKE_TASKS)
    expect(ro).toContain(FAKE_INBOX) // 别的槽照出 —— 不是整份片段都被吞了
  })

  it('一个片段抛错 ⇒ 跳过它,其余照常', async () => {
    const { registerPromptFragment } = await import('./butler-prompt-fragments')
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const off = registerPromptFragment('boom', 'sources', () => {
      throw new Error('x')
    })
    try {
      expect(guide(perms('full'))).toContain(FAKE_SOURCES)
    } finally {
      off()
      spy.mockRestore()
    }
  })
})

describe('认证失败把整条流抛断时,说的是哪个账号', () => {
  const run = async (): Promise<Array<{ kind: string; text?: string }>> => {
    query.mockImplementationOnce(
      () =>
        ({
          [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error('HTTP 401 unauthorized')) }),
          interrupt: vi.fn(),
          reloadSkills: vi.fn()
        }) as never
    )
    const events: Array<{ kind: string; text?: string }> = []
    createButlerLocalSession({ cwd: '/tmp', runId: 'auth' } as SessionConfig, { onEvent: (e: never) => events.push(e) } as unknown as SessionHandlers)
    await vi.waitFor(() => expect(events.some((e) => e.kind === 'notice')).toBe(true))
    return events
  }

  it('Claude 登录:说登录过期,并发 auth-required 弹登录框', async () => {
    butlerBaseUrl = ''
    const ev = await run()
    expect(ev.find((e) => e.kind === 'notice')?.text).toContain('Claude 登录过期')
    expect(ev.some((e) => e.kind === 'auth-required')).toBe(true)
  })

  it('网关账号:指向那把密钥,不弹 Claude 登录框', async () => {
    butlerBaseUrl = 'https://gw.example/v1'
    const ev = await run()
    butlerBaseUrl = ''
    const said = ev.find((e) => e.kind === 'notice')?.text ?? ''
    expect(said).toContain('https://gw.example/v1')
    expect(said).not.toContain('Claude')
    expect(ev.some((e) => e.kind === 'auth-required')).toBe(false)
  })
})
