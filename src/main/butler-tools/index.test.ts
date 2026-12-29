/* eslint-disable max-lines -- P2-1 拆了 butler-tools.ts 源码,但**没有**照计划把这个测试文件也
   拆成 7 个对应文件:桩掉的是 SDK 的 tool(),`handlers`/`descriptions`/`fieldDescs` 是三个全局
   共享的 Map,~30 个模块级 fixture 变量(inbox/taskList/clocks/…)在各 describe 里直接
   `x = {...}` 重新赋值 —— ESM 的 `export let` 到了别的文件只能读、不能这样重新赋值,要拆就得先把
   这些变量全改成一个可变对象上的字段,等于重写这份文件的每一行,换不来任何真实收益(不涉及循环
   依赖、不影响构建性能,纯粹是行数好看)。所以只做了零风险的那一半:挪进这个目录、改好相对路径、
   补上 vi.hoisted()(见下面 handlers 声明处的注释)。一千多行留在一个文件里,如实记账。 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import type { Proposal } from '../../shared/butler'
// butler-live 是零依赖叶子模块(见它的文件头),**故意不 vi.mock** —— 这组用例要连它那条
// "旧会话的 end() 不许清掉新会话把手"的登记语义一起跑真的。
import { registerButlerMcpControl, type ButlerMcpAddResult, type ButlerMcpServerLive } from '../butler-live'
import type { ScheduleRule } from '../../shared/rules'
import type { TranscriptItem } from '../../shared/agent'
import { coerceRule, ruleKey } from '../../shared/rules'

// ─────────────────────────────────────────────────────────────────────────────
// 秘书自有工具(mcp__selena__*)的回话契约。
// ─────────────────────────────────────────────────────────────────────────────
//
// 这里测的不是"工具能不能跑",而是**她读到的那段文字**:秘书唯一的输入就是工具的返回文本,
// 里头没有 id 她就只能猜 id、没写清下一步她就会把一句拒绝原样甩给用户。所以断言全落在
// 返回文本上(id 在不在、条数对不对、拒绝理由说没说清下一步)。
//
// 拿到 handler 的办法:桩掉 SDK 的 `tool()`,把 (name, handler) 记下来 —— createButlerToolsServer()
// 返回的是 McpServerConfig,外部拿不到里面的闭包。

type ToolBlock = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
type ToolReply = { content: ToolBlock[] }
type Handler = (args: Record<string, unknown>) => Promise<ToolReply>

// P2-1(2026-09-05)拆域之后,7 个域文件在模块顶层就把各自的工具数组建好了(`export const xTools =
// [tool(...), ...]`),不再像原来单文件那样全挤在 `createButlerToolsServer()` 函数体里、等这个测试
// 文件显式调用它才执行。于是桩掉的 `tool()` 会在 **import 链接阶段**(这个文件自己的 import 语句
// 解析完、body 还没开始跑)就被调用 —— 比下面 `const handlers = new Map()` 这类普通语句的执行还早,
// 直接量的 `const` 在这个时间点访问会是 TDZ 报错。用 `vi.hoisted()` 把这三个 Map 提到最早的阶段,
// 行为跟原来完全一样(还是全局共享的三个 Map),只是初始化时机不再依赖 body 语句顺序。
const { handlers, descriptions, fieldDescs } = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  /**
   * 工具**说明**也存下来 —— 它和返回文本一样是"她读到的文字",而且有些行为**只**由说明决定:
   * 「到点提醒我该用 watch_for 而不是 remember」这条判据没有任何代码在守,只写在 remember 的
   * 说明里。所以那句话得有断言钉着(见文件末尾那一组)。
   */
  descriptions: new Map<string, string>(),
  /**
   * 每个字段的 zod `.describe()` 也存下来。
   *
   * 有些约定**只**写在字段说明里、工具说明里一个字都没有 —— 比如 `watch_for` 的 `text` 该用第几
   * 人称(它直接显示在用户的设置页里,写成"提醒他…"就是在说别人)。那种约定没有任何代码在守。
   */
  fieldDescs: new Map<string, Record<string, { description?: string }>>()
}))

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  createSdkMcpServer: (cfg: unknown) => cfg,
  tool: (name: string, desc: string, schema: unknown, handler: Handler) => {
    handlers.set(name, handler)
    descriptions.set(name, desc)
    fieldDescs.set(name, (schema ?? {}) as Record<string, { description?: string }>)
    return { name }
  }
}))
vi.mock('electron', () => ({
  Notification: class {
    static isSupported(): boolean {
      return false
    }
  },
  app: { getPath: () => '/tmp/selena-test' }
}))

// 待裁决状态由测试摆:proposals 是 getSnapshot() 的返回,acceptProposal 按 id 从里面挪走。
let inbox: Proposal[] = []
const accepted: string[] = []
vi.mock('../butler', () => ({
  getSnapshot: () => ({ proposals: inbox }),
  acceptProposal: (id: string) => {
    const i = inbox.findIndex((p) => p.id === id)
    if (i === -1) return { ok: false }
    inbox.splice(i, 1)
    accepted.push(id)
    return { ok: true }
  },
  addProposal: (input: { title: string }) => ({ ...prop('p-new', input.title) }),
  addButlerTask: (input: { title: string }) => ({ id: 't-1', title: input.title }),
  // 常驻规矩:store 侧(去重、封顶、更新语义、记账)在 butler.test.ts 里测,这儿只看**她读到的
  // 那段文字**。用真实的 coerceRule / ruleKey,好让"读不懂就回 null"和"撞上算同一条"这两条路在
  // 工具层也走一遍真实逻辑;撞上之后**改哪些字段**那部分是 store 的事,这儿只按 cooldown 简化模拟
  // (工具层只关心它拿到的 created/updated/changes 会被转述成哪句话)。
  addRule: (input: unknown) => {
    const r = coerceRule({ ...(input as object), id: `rl-${ruleStore.length + 1}`, createdAt: '2026-08-06T03:00:00.000Z' })
    if (!r) return null
    const i = ruleStore.findIndex((x) => ruleKey(x) === ruleKey(r))
    if (i >= 0) {
      const hit = ruleStore[i]
      const changes: string[] = []
      if (r.cooldownMin !== hit.cooldownMin) changes.push(`间隔 ${hit.cooldownMin} 分钟 → ${r.cooldownMin} 分钟`)
      if (changes.length === 0) return { rule: hit, created: false, updated: false, changes: [] }
      const next = { ...hit, cooldownMin: r.cooldownMin }
      ruleStore[i] = next
      return { rule: next, created: false, updated: true, changes }
    }
    ruleStore.push(r)
    return { rule: r, created: true, updated: false, changes: [] }
  },
  getRules: () => ruleStore,
  getRuleState: (id: string) => ruleStates[id] ?? {},
  setRuleEnabled: (id: string, enabled: boolean) => {
    const i = ruleStore.findIndex((r) => r.id === id)
    if (i >= 0) ruleStore[i] = { ...ruleStore[i], enabled }
    return {}
  }
}))
/** 规矩的可摆布 store(工具层只需要"存了什么/读到什么")。 */
let ruleStore: ScheduleRule[] = []
let ruleStates: Record<string, { fires?: number }> = {}
// 清单是可变的:reschedule_task 要先按 id 找到那条才知道它是不是同步来的会议。引擎侧的护栏
// (改会议时间被拒)在 tasks.test.ts 里,这里只看**她读到的那段文字**说得对不对。
let taskList: Array<Record<string, unknown>> = []
const updateCalls: Array<{ id: unknown; patch: unknown }> = []
// 计时:引擎的夹取逻辑在 tasks.test.ts,这里只看**她读到的那段文字** —— 所以 clockIn 的返回
// (夹取之后的真实 start)和"调用前谁在跑"都要能摆布。
let clocks: Array<Record<string, unknown>> = []
const clockInCalls: Array<{ id: unknown; opts: unknown }> = []
let clockInResult: Record<string, unknown> | null = { id: 'c-1', taskId: 't-1', start: '', end: null }
// delete_task / reassign_clock_entries / add_time_entry:引擎侧的校验/算术在 tasks.test.ts,
// 这里同样只看**她读到的那段文字** —— 三个引擎函数不吃 taskList/clocks 真做事,靠这几个可摆布
// 的返回值桩代表"引擎说了什么",再手动摆 taskList/clocks 代表"摆出来的场面"。
const removeTaskCalls: unknown[] = []
let reassignResult: Record<string, unknown> = { ok: true, moved: [], totalMinutes: 0 }
const reassignCalls: Array<{ from: unknown; to: unknown; ids: unknown }> = []
let addTimeEntryResult: Record<string, unknown> = { ok: true, entry: { id: 'c-9', taskId: 't-1', start: '', end: '' } }
const addTimeEntryCalls: Array<{ taskId: unknown; start: unknown; end: unknown }> = []
vi.mock('../tasks', () => ({
  MAX_BACKDATE_MINUTES: 720,
  getSnapshot: () => ({ tasks: taskList, clocks, workflow: { active: ['TODO'], done: ['DONE'] }, running: null }),
  completeTask: () => null,
  updateTask: (id: unknown, patch: unknown) => {
    updateCalls.push({ id, patch })
    return null
  },
  setTaskState: () => null,
  clockIn: (id: unknown, opts: unknown) => {
    clockInCalls.push({ id, opts })
    return clockInResult
  },
  clockOut: () => ({ taskId: 't-1', start: '', end: '' }),
  // 形状照真引擎:回收站里的再删一次回 reason:'trashed'(不重盖 deletedAt —— 那半在 tasks-trash.test.ts 真跑)。
  removeTask: (id: unknown) => {
    removeTaskCalls.push(id)
    const t = taskList.find((x) => x.id === id) as { deletedAt?: string } | undefined
    if (!t) return { ok: false, reason: 'not-found' }
    return t.deletedAt ? { ok: false, reason: 'trashed' } : { ok: true }
  },
  // 这份桩里的 completeTask/updateTask/setTaskState 一律回 null(= 引擎拒了),工具接着拿它分辨
  // "在回收站里"还是"找不到"。按 taskList 现场判,和真引擎同一个判据。
  trashedTask: (id: unknown) => taskList.find((x) => x.id === id && (x as { deletedAt?: string }).deletedAt),
  reassignClockEntries: (from: unknown, to: unknown, ids: unknown) => {
    reassignCalls.push({ from, to, ids })
    return reassignResult
  },
  addTimeEntry: (taskId: unknown, start: unknown, end: unknown) => {
    addTimeEntryCalls.push({ taskId, start, end })
    return addTimeEntryResult
  }
}))
// 「最近聊过什么」整面归 `session-repo`(B4.5/§5.6:读哪台机器由项目引擎决定)。桩在这一层,
// 因为 `list_recent_sessions` 要验的正是「有一台引擎读不到时她有没有把话说出口」。
let recentSweep: { items: Array<{ sessionId: string; mtimeMs: number; cwd: string }>; unreachable: string[] } = {
  items: [],
  unreachable: []
}
/** sessionId → 那一段的正文;值是 `null` ⇒ 那台机器上没这个 id;缺席 ⇒ `transcriptAt` 抛。 */
let recentBodies = new Map<string, TranscriptItem[] | null>()
vi.mock('../session-repo', () => ({
  recentSessionsEverywhere: () => Promise.resolve(recentSweep),
  transcriptAt: (cwd: string, id: string) =>
    recentBodies.has(id)
      ? Promise.resolve(recentBodies.get(id) ?? null)
      : Promise.reject(new Error(`读不到节点上的会话记录(${cwd})`))
}))

// 记忆 / 技能 / 历史索引:这里只关心"工具把什么交给了 store"和"她读到什么",落盘本身在各自的
// 单测里(memory-view / learned-skills / episodic)。
type MemDraft = { text: string; source?: string; scope?: string; kind?: string; origin?: { note?: string } }
let memAdds: Array<{ draft: MemDraft; pending: boolean; supersedes?: string[] }> = []
let memAddResult: { ok: boolean; item?: { id: string; text: string; scope: string }; reason?: string } = { ok: true }
let memFound: Array<{ id: string; text: string; scope: string }> = []
let memStatus: Array<{ id: unknown; status: string }> = []
let memStatusOk = true
vi.mock('../memory', () => ({
  addMemory: (draft: MemDraft, pending: boolean, supersedes: string[] = []) => {
    memAdds.push({ draft, pending, supersedes })
    return memAddResult.ok && !memAddResult.item
      ? { ok: true, item: { id: 'm-1', text: draft.text, scope: draft.scope ?? 'global' }, ...(supersedes.length ? { superseded: supersedes.map((id) => `旧:${id}`) } : {}) }
      : memAddResult
  },
  findMemories: () => memFound,
  setMemoryStatus: (id: unknown, status: string) => {
    memStatus.push({ id, status })
    return { ok: memStatusOk }
  }
}))

let skillSaves: Array<{ slug: unknown; description: unknown; body: unknown }> = []
let skillSaveResult: { ok: boolean; reason?: string } = { ok: true }
vi.mock('../learned-skills', () => ({
  MAX_LEARNED_SKILLS: 50,
  saveSkillDraft: (slug: unknown, description: unknown, body: unknown) => {
    skillSaves.push({ slug, description, body })
    return skillSaveResult
  }
}))

let historyResult: { state: { available: boolean; sessions: number; messages: number; detail?: string }; hits: Array<{ sessionId: string; when: string; role: string; snippet: string }> } = {
  state: { available: true, sessions: 3, messages: 20 },
  hits: []
}
vi.mock('../episodic', () => ({ searchHistory: () => historyResult }))

import { createButlerToolsServer } from './index'
import { DEFAULT_TASK_LIMIT } from '../butler-task-view'

const CALENDAR_SOURCE_KIND = 'feishu-calendar'
const MEETING_MIRROR = { event: true, noun: '会议', ownerName: '飞书' }

function prop(id: string, title: string, extra: Partial<Proposal> = {}): Proposal {
  return { id, title, source: 'manual', createdAt: '2026-07-28T00:00:00.000Z', ...extra }
}

/** 跑一个工具,回它给秘书看的那段文字(图片块另走 {@link callBlocks})。 */
async function call(name: string, args: Record<string, unknown> = {}): Promise<string> {
  return (await callBlocks(name, args))
    .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
    .map((c) => c.text)
    .join('\n')
}

/** 跑一个工具,回完整的 content —— 要看"真图有没有作为 image 块发出去"时用这个。 */
async function callBlocks(name: string, args: Record<string, unknown> = {}): Promise<ToolBlock[]> {
  const h = handlers.get(name)
  if (!h) throw new Error(`tool ${name} not registered`)
  return (await h(args)).content
}

createButlerToolsServer() // 注册期只建 schema/闭包,跑一次就拿到全部 handler

/**
 * 带项目上下文的那一份 handler(主对话的会话就是这样建的)。
 *
 * `handlers` 是模块级 Map、按工具名索引,所以第二次注册会**覆盖**同名 handler —— 因此这里
 * 只在需要"项目会话"的用例里现注册、用完立刻把无项目的那份注册回去(见 withProject)。
 */
async function withProject(projectId: string, fn: (call: typeof callTool) => Promise<void>): Promise<void> {
  createButlerToolsServer({ projectId })
  try {
    await fn(callTool)
  } finally {
    createButlerToolsServer() // 还原成"没有项目"的那份,别污染后面的用例
  }
}
const callTool = call

beforeEach(() => {
  inbox = []
  ruleStore = []
  ruleStates = {}
  accepted.length = 0
  memAdds = []
  memAddResult = { ok: true }
  memFound = []
  memStatus = []
  memStatusOk = true
  skillSaves = []
  skillSaveResult = { ok: true }
  historyResult = { state: { available: true, sessions: 3, messages: 20 }, hits: [] }
  taskList = []
  updateCalls.length = 0
  clocks = []
  clockInCalls.length = 0
  clockInResult = { id: 'c-1', taskId: 't-1', start: '', end: null }
  removeTaskCalls.length = 0
  reassignResult = { ok: true, moved: [], totalMinutes: 0 }
  reassignCalls.length = 0
  addTimeEntryResult = { ok: true, entry: { id: 'c-9', taskId: 't-1', start: '', end: '' } }
  addTimeEntryCalls.length = 0
  recentSweep = { items: [], unreachable: [] }
  recentBodies = new Map()
})

describe('工具注册', () => {
  // 漏注册一个就是"她压根没有这件能力",而权限档的单测只认工具名、发现不了这种漏。
  it('registers the inbox tools', () => {
    for (const n of ['list_inbox', 'accept_inbox_item', 'propose_to_inbox', 'add_task'])
      expect(handlers.has(n), n).toBe(true)
  })
  // delete_task 是软删除(见文件头 2026-09-29 补的那段),reassign/add_time_entry 是纯写操作,
  // 三个都得注册上,别在拆域文件时漏掉。
  it('registers delete_task / reassign_clock_entries / add_time_entry', () => {
    for (const n of ['delete_task', 'reassign_clock_entries', 'add_time_entry']) expect(handlers.has(n), n).toBe(true)
  })
  // 刻意没有的:忽略候选、清空回收站 —— 她这条路上的每个动作都要可逆(见 butler-tools.ts 文件头)。
  it('deliberately has no remove/dismiss tool', () => {
    for (const n of ['remove_task', 'clear_tasks', 'dismiss_inbox_item']) expect(handlers.has(n), n).toBe(false)
  })
  // 每个工具自带 class / label / effect(meta/<域>.ts):秘书「只看不动」档按 class 放行,主对话的权限卡
  // 标题和「这一步会动到什么」出自 label / effect。没登记不会错放(按写算、卡上只剩英文工具名 +
  // "看技术细节"),但新工具上线就该带着这三样。反过来,登记了却没注册的是删工具时漏删的残行。
  it('注册了的工具都在 meta 里登记过,登记过的都注册了', async () => {
    const { selenaToolMeta, selenaToolNames } = await import('./meta')
    const registered = [...handlers.keys(), 'request_secret']
    expect(registered.filter((n) => !selenaToolMeta(n))).toEqual([])
    expect(selenaToolNames().filter((n) => !registered.includes(n))).toEqual([])
  })
})

describe('list_inbox', () => {
  it('空的时候说空,扫描的事指回送候选的那一家(核心不认任何扫描)', async () => {
    const out = await call('list_inbox', {})
    expect(out).toContain('空')
    expect(out).toContain('送候选')
    expect(out).not.toMatch(/scan_|上次扫描/)
  })

  it('lists id · title (— notes)', async () => {
    inbox = [prop('p-1', '交周报', { notes: '周五前', source: 'plugin:x' }), prop('p-2', '手写的一条')]
    const out = await call('list_inbox', {})
    expect(out).toContain('p-1 · 交周报 —— 周五前')
    expect(out).toContain('p-2 · 手写的一条')
  })

  it('truncates to the limit and says so (a 200-item inbox must not blow up the turn)', async () => {
    inbox = Array.from({ length: 30 }, (_, i) => prop(`p-${i}`, `事 ${i}`))
    const out = await call('list_inbox', {})
    expect(out.match(/^p-\d+ ·/gm)).toHaveLength(DEFAULT_TASK_LIMIT)
    expect(out).toContain(`共 30 条`)
    // 上限压过她要的数字;非法/超界回默认。
    expect((await call('list_inbox', { limit: 999 })).match(/^p-\d+ ·/gm)).toHaveLength(30 > 50 ? 50 : 30)
    expect((await call('list_inbox', { limit: 3 })).match(/^p-\d+ ·/gm)).toHaveLength(3)
    for (const bad of [0, -1, 2.7]) {
      const n = (await call('list_inbox', { limit: bad })).match(/^p-\d+ ·/gm)?.length
      expect(n, `limit=${bad}`).toBe(bad === 2.7 ? 2 : DEFAULT_TASK_LIMIT)
    }
  })

  it('does not truncate silently when everything fits', async () => {
    inbox = [prop('p-1', '一件事')]
    expect(await call('list_inbox', {})).not.toContain('只显示了')
  })
})

describe('accept_inbox_item', () => {
  it('accepts several at once and names them (titles are read BEFORE the accept removes them)', async () => {
    inbox = [prop('p-1', '交周报'), prop('p-2', '回复张三'), prop('p-3', '别动我')]
    const out = await call('accept_inbox_item', { ids: ['p-1', 'p-2'] })
    expect(accepted).toEqual(['p-1', 'p-2'])
    expect(out).toContain('2 条')
    expect(out).toContain('「交周报」') // 拿不到标题就会退化成回一串 id,用户听不懂
    expect(out).toContain('「回复张三」')
    expect(inbox.map((p) => p.id)).toEqual(['p-3'])
  })

  it('sends her back to list_inbox for ids that are not there (probably guessed)', async () => {
    inbox = [prop('p-1', '交周报')]
    const out = await call('accept_inbox_item', { ids: ['p-1', 'p-nope'] })
    expect(accepted).toEqual(['p-1'])
    expect(out).toContain('1 条')
    expect(out).toContain('p-nope')
    expect(out).toContain('list_inbox')
  })

  it('asks for ids instead of guessing when given none', async () => {
    for (const ids of [[], undefined, ['', '   '], 'p-1' as unknown]) {
      const out = await call('accept_inbox_item', { ids })
      expect(out, JSON.stringify(ids)).toContain('list_inbox')
      expect(accepted).toEqual([])
    }
  })

  it('caps a single call at 20 ids (a "接受全部 200 条" is not a real intent)', async () => {
    inbox = Array.from({ length: 30 }, (_, i) => prop(`p-${i}`, `事 ${i}`))
    await call('accept_inbox_item', { ids: inbox.map((p) => p.id) })
    expect(accepted).toHaveLength(20)
    expect(inbox).toHaveLength(10)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// list_tasks 的 title —— 输入框 `@` 选一条待办,正文里只剩标题那一个词(2026-09-18)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 排序与匹配的算术在 butler-task-view.test.ts;这里守的是**她读到的那段文字**和那个
// 默认值:给了 title 却按默认 scope='today' 搜,一条排在下周的待办回的是「今天没有待办」,
// 她照着这句话就会告诉用户"没有这条待办"。
describe('list_tasks 按标题回查那一条', () => {
  const t = (id: string, title: string, over: Record<string, unknown> = {}) => ({
    id,
    title,
    state: 'TODO',
    tags: [],
    createdAt: '2026-09-01T09:00:00.000Z',
    source: { kind: 'butler' },
    ...over
  })

  it('★ 给了 title 就在全部未完成里搜 —— 不受默认 scope=today 拖累', async () => {
    // 这条待办没有任何时间字段:scope='today' 下它一定落不进来。
    taskList = [t('t-1', '写完 P2 文档'), t('t-2', '约牙医')]
    const out = await call('list_tasks', { title: 'P2 文档' })
    expect(out).toContain('t-1')
    expect(out).toContain('写完 P2 文档')
    expect(out).not.toContain('t-2')
  })

  it('显式给了 scope 就照它来(title 只是多一把筛子,不夺 scope 的权)', async () => {
    taskList = [t('t-1', '写完 P2 文档')]
    expect(await call('list_tasks', { title: 'P2 文档', scope: 'today' })).toContain('今天')
  })

  it('★ 搜不到时说清"是这个词没搜到",不许读成"你没有待办"', async () => {
    taskList = [t('t-1', '约牙医')]
    const out = await call('list_tasks', { title: 'P2 文档' })
    expect(out).toContain('P2 文档')
    expect(out).toContain('不等于')
    expect(out).toContain('DONE') // 得告诉她还有"已完成"这条路
    expect(out).not.toMatch(/^没有待办|^全部未完成没有待办/)
  })

  it('抬头说明这一份是按标题筛过的(否则她会把 1 条读成"你只有 1 件事")', async () => {
    taskList = [t('t-1', '写完 P2 文档'), t('t-2', '约牙医')]
    const out = await call('list_tasks', { title: 'P2 文档' })
    expect(out).toContain('标题像「P2 文档」')
  })

  it('字段说明里写了"抄用户说的那几个字就行" —— 没有代码守这条,只有这句话', async () => {
    expect(fieldDescs.get('list_tasks')?.title?.description).toContain('模糊')
    expect(descriptions.get('list_tasks')).toContain('title')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// reschedule_task 遇到飞书会议:用户报的是"顺延按钮对会议不合适"。同一个根因也在她这条路上 ——
// 会议的时间是同步来的,改这边下一次同步就覆盖回去。最坏的失效不是"改不了",而是**她说改好了**。
// ─────────────────────────────────────────────────────────────────────────────
describe('reschedule_task 遇到飞书会议', () => {
  const MEETING_ID = `imp:${CALENDAR_SOURCE_KIND}:ev-1`
  const meeting = { id: MEETING_ID, title: '架构评审', state: 'TODO', source: { kind: CALENDAR_SOURCE_KIND, externalId: 'ev-1' }, mirror: MEETING_MIRROR }
  const normal = { id: 't-7', title: '交周报', state: 'TODO', source: { kind: 'butler' } }

  it('如实拒掉,并说清去哪儿改 —— 而不是回一句"已改时间"', async () => {
    taskList = [meeting]
    const out = await call('reschedule_task', { id: MEETING_ID, scheduled: '2026-08-01T10:00:00+08:00' })
    expect(out).toContain('架构评审')
    expect(out).toContain('去飞书改')
    expect(out).not.toContain('已改时间')
  })

  it('连引擎都不去碰(白调一次没有意义,而且返回的 null 分不出是哪种失败)', async () => {
    taskList = [meeting]
    await call('reschedule_task', { id: MEETING_ID, scheduled: '2026-08-01T10:00:00+08:00' })
    expect(updateCalls).toHaveLength(0)
  })

  it('拒绝理由不能读成"没这条待办" —— 那是另一种撒谎', async () => {
    taskList = [meeting]
    const out = await call('reschedule_task', { id: MEETING_ID, deadline: '2026-08-01T10:00:00+08:00' })
    expect(out).not.toContain('找不到')
  })

  it('普通待办照旧走引擎(护栏只针对会议)', async () => {
    taskList = [normal]
    await call('reschedule_task', { id: 't-7', scheduled: '2026-08-01T10:00:00+08:00' })
    expect(updateCalls).toHaveLength(1)
    expect(updateCalls[0].id).toBe('t-7')
  })

  it('真找不到那条时仍然说"找不到"(别把两种失败混成一句)', async () => {
    taskList = []
    const out = await call('reschedule_task', { id: 't-nope', scheduled: '2026-08-01T10:00:00+08:00' })
    expect(out).toContain('找不到')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// clock_in 的回填:场景是"秘书提醒了我才发现这事已经干了 20 分钟"。
// 这几条守的是**她复述得对不对** —— 引擎会静默夹取(不让两段计时交叠),她若照着用户说的
// "20 分钟"回话、实际只记进去 12 分钟,那份工时报表就成了假的,而且没人看得出来。
// 夹取本身的算术在 tasks.test.ts。
// ─────────────────────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────────────────
// current_task —— 「他此刻在做什么」的唯一真相(修 2026-08-17 那次凭记忆撒谎)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 她那次说「计时还挂在「ops-mcp 接入 pagerbell」上」,而钟两个半小时前就被会议自动计时切走、
// 收掉了。断言全落在**她读到的那段文字**上:空状态说没说出口、有没有点名刚收掉的那一段、
// 以及"没在计时 ≠ 他闲着"那半句在不在(缺了就是反向的谎话)。
describe('current_task', () => {
  const t = (id: string, title: string, over: Record<string, unknown> = {}) => ({
    id,
    title,
    state: 'TODO',
    tags: [],
    source: { kind: 'butler' },
    ...over
  })
  const agoIso = (min: number) => new Date(Date.now() - min * 60_000).toISOString()

  it('正在计时:点名那件事、给出 id 和已用分钟', async () => {
    taskList = [t('t-1', 'ops-mcp 接入 pagerbell')]
    clocks = [{ id: 'c-1', taskId: 't-1', start: agoIso(42), end: null }]
    const out = await call('current_task')
    expect(out).toContain('ops-mcp 接入 pagerbell')
    expect(out).toContain('t-1')
    expect(out).toContain('42 分钟')
  })

  it('钟收了 → 明说没有在计时,并点出刚收掉的是哪一段(她记混的正是这里)', async () => {
    taskList = [t('t-1', 'ops-mcp 接入 pagerbell'), t('t-2', '巡检(晚)')]
    clocks = [
      { id: 'c-1', taskId: 't-1', start: agoIso(150), end: agoIso(129) },
      { id: 'c-2', taskId: 't-2', start: agoIso(129), end: agoIso(110) }
    ]
    const out = await call('current_task')
    expect(out).toContain('没有任何待办在计时')
    expect(out).toContain('巡检(晚)')
    expect(out).toContain('19 分钟')
  })

  it('空状态要挡住反向的谎话:"没在计时"不等于他闲着', async () => {
    taskList = [t('t-1', '写方案')]
    clocks = []
    const out = await call('current_task')
    expect(out).toContain('没在计时不等于他没在做事')
    expect(out).toContain('还没有任何计时记录')
  })

  it('在开会 → 说清是自动计时的会议(他人在会里,会议结束会自动收钟)', async () => {
    const id = `imp:${CALENDAR_SOURCE_KIND}:e1`
    taskList = [t(id, '关键项目对齐会', { source: { kind: CALENDAR_SOURCE_KIND, externalId: 'e1' }, mirror: MEETING_MIRROR })]
    clocks = [{ id: 'c-1', taskId: id, start: agoIso(10), end: null }]
    const out = await call('current_task')
    expect(out).toContain('飞书会议')
    expect(out).toContain('自动计时')
  })

  // 她不会去调一个自己不知道该调的工具 —— 说明里必须把"你的记忆不算数"写死。
  it('说明里把"clock_in 的记忆不算数"写死', () => {
    const d = descriptions.get('current_task') ?? ''
    expect(d).toContain('你自己调过 clock_in 不算')
    expect(d).toContain('[计时:…]')
  })
})

describe('clock_in 回填', () => {
  const t = (id: string, title: string) => ({ id, title, state: 'TODO', source: { kind: 'butler' } })
  const agoIso = (min: number) => new Date(Date.now() - min * 60_000).toISOString()

  it('不带 minutes_ago 时一个字都不多说(老行为)', async () => {
    taskList = [t('t-1', '写方案')]
    clockInResult = { id: 'c-1', taskId: 't-1', start: agoIso(0), end: null }
    expect(await call('clock_in', { id: 't-1' })).toBe('开始计时:「写方案」。')
    expect(clockInCalls[0].opts).toEqual({ minutesAgo: undefined })
  })

  it('把分钟数原样交给引擎 —— 不自己换算成时刻(模型算 ISO 会错)', async () => {
    taskList = [t('t-1', '写方案')]
    clockInResult = { id: 'c-1', taskId: 't-1', start: agoIso(20), end: null }
    const out = await call('clock_in', { id: 't-1', minutes_ago: 20 })
    expect(clockInCalls[0]).toEqual({ id: 't-1', opts: { minutesAgo: 20 } })
    expect(out).toContain('20 分钟前')
    expect(out).toContain('写方案')
  })

  it('被夹取了就说实话:说的是 30 分钟,实际只回填了 12', async () => {
    taskList = [t('t-1', '写方案'), t('t-2', '看 MR')]
    clocks = [{ id: 'c-0', taskId: 't-2', start: agoIso(40), end: null }]
    clockInResult = { id: 'c-1', taskId: 't-1', start: agoIso(12), end: null }
    const out = await call('clock_in', { id: 't-1', minutes_ago: 30 })
    expect(out).toContain('12 分钟前')
    expect(out).toContain('你说的是 30 分钟')
    expect(out).toContain('看 MR') // 挡住它的是哪件事,得指名道姓
  })

  it('顺带结掉上一件事要讲出来 —— 那件事被削掉的时间是用户的账', async () => {
    taskList = [t('t-1', '写方案'), t('t-2', '看 MR')]
    clocks = [{ id: 'c-0', taskId: 't-2', start: agoIso(40), end: null }]
    clockInResult = { id: 'c-1', taskId: 't-1', start: agoIso(20), end: null }
    const out = await call('clock_in', { id: 't-1', minutes_ago: 20 })
    expect(out).toContain('顺带把「看 MR」的计时')
    expect(out).not.toContain('你说的是') // 没被夹取,别无中生有
  })

  it('已经在给这件事计时 → 说的是"往前挪",不是"开始计时"', async () => {
    taskList = [t('t-1', '写方案')]
    clocks = [{ id: 'c-1', taskId: 't-1', start: agoIso(5), end: null }]
    clockInResult = { id: 'c-1', taskId: 't-1', start: agoIso(20), end: null }
    const out = await call('clock_in', { id: 't-1', minutes_ago: 20 })
    expect(out).toContain('往前挪')
    expect(out).toContain('20 分钟前')
    expect(out).not.toContain('顺带把')
  })

  it('引擎说找不到就转述找不到(别回一句"已开始计时")', async () => {
    taskList = []
    clockInResult = null
    const out = await call('clock_in', { id: 't-nope', minutes_ago: 20 })
    expect(out).toContain('找不到')
    expect(out).not.toContain('开始计时')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// delete_task / reassign_clock_entries / add_time_entry —— docs/task-mcp-tools-proposal.md。
// 引擎侧的校验/夹取算术在 tasks.test.ts;这里只看**她读到的那段文字**:delete_task 现在是
// 软删除(进回收站),reassign/add_time_entry 的每条拒绝理由都得让她能如实转告用户下一步该干嘛,
// 而不是把"挪了 0 条"说成"挪成功了"。
// ─────────────────────────────────────────────────────────────────────────────
describe('delete_task', () => {
  const t = (id: string, title: string) => ({ id, title, state: 'TODO', source: { kind: 'butler' } })

  it('待办不存在 → 转述找不到,不调 removeTask', async () => {
    taskList = []
    const out = await call('delete_task', { task_id: 't-nope' })
    expect(out).toContain('找不到')
    expect(removeTaskCalls).toEqual([])
  })

  it('删掉一条没有历史工时的待办 → 只说进了回收站,不提历史工时', async () => {
    taskList = [t('t-1', '重复待办')]
    clocks = []
    const out = await call('delete_task', { task_id: 't-1' })
    expect(removeTaskCalls).toEqual(['t-1'])
    expect(out).toContain('重复待办')
    expect(out).toContain('回收站')
    expect(out).not.toContain('历史工时')
  })

  it('带着历史工时也照删,但要如实说清工时还在、没有一起丢', async () => {
    taskList = [t('t-1', '重复待办')]
    clocks = [{ id: 'c-1', taskId: 't-1', start: '2026-09-28T14:00:00.000Z', end: '2026-09-28T14:47:00.000Z' }]
    const out = await call('delete_task', { task_id: 't-1' })
    expect(out).toContain('1 段历史工时')
    expect(out).toContain('47 分钟')
    expect(out).toContain('没有一起丢')
  })

  // B4 ③:回收站里的那条 id 还查得到(软删除),原来会再删一次 —— 改写 deletedAt、
  // 再回一句"已把它移进回收站",像是她刚做了一件事。和上面"删掉一条…"那条只差 deletedAt。
  // 2026-11-07 起"不再删一次"这道门收进了引擎(removeTask 回 reason:'trashed'、不重盖 deletedAt),
  // 工具不再自己先判 —— 这里只看她读到的那句话。
  it('已经在回收站里 → 引擎回 trashed,如实说它本来就在回收站', async () => {
    taskList = [{ ...t('t-1', '重复待办'), deletedAt: '2026-11-07T01:00:00.000Z' }]
    clocks = []
    const out = await call('delete_task', { task_id: 't-1' })
    expect(out).toContain('重复待办')
    expect(out).toContain('已经在回收站')
    expect(out).not.toContain('已把')
  })
})

// B4:回收站里的待办 state 还是 TODO,list_tasks 原来照样念给她 —— 她会去催一件用户删掉的事。
describe('list_tasks 不念回收站里的', () => {
  const t = (id: string, title: string, over: Record<string, unknown> = {}) => ({
    id,
    title,
    state: 'TODO',
    tags: [],
    createdAt: '2026-09-01T09:00:00.000Z',
    source: { kind: 'butler' },
    ...over
  })

  it('按标题、按 scope=all 都不出现(对照:同一批里活的那条在)', async () => {
    taskList = [t('t-live', '写完周报'), t('t-gone', '写完周报草稿', { deletedAt: '2026-11-07T01:00:00.000Z' })]
    for (const args of [{ title: '写完周报' }, { scope: 'all' }]) {
      const out = await call('list_tasks', args)
      expect(out).toContain('t-live')
      expect(out).not.toContain('t-gone')
      expect(out).not.toContain('草稿')
    }
  })

  it('按标题搜空了:条数不算回收站,并提醒她回收站她搜不到', async () => {
    taskList = [t('t-1', '约牙医'), t('t-gone', '写完 P2 文档', { deletedAt: '2026-11-07T01:00:00.000Z' })]
    const out = await call('list_tasks', { title: 'P2 文档' })
    expect(out).toContain('一共 1 条')
    expect(out).toContain('回收站')
    expect(out).not.toContain('t-gone')
  })
})

describe('reassign_clock_entries', () => {
  const t = (id: string, title: string) => ({ id, title, state: 'TODO', source: { kind: 'butler' } })

  it('引擎说 from 找不到 → 转述找不到', async () => {
    reassignResult = { ok: false, reason: 'from-not-found' }
    const out = await call('reassign_clock_entries', { from_task_id: 't-x', to_task_id: 't-y' })
    expect(out).toContain('找不到')
  })

  it('引擎说 to 找不到 → 转述找不到', async () => {
    reassignResult = { ok: false, reason: 'to-not-found' }
    const out = await call('reassign_clock_entries', { from_task_id: 't-x', to_task_id: 't-y' })
    expect(out).toContain('找不到')
  })

  it('同一条待办 → 如实说没什么可挪的,不假装挪成功', async () => {
    reassignResult = { ok: false, reason: 'same-task' }
    const out = await call('reassign_clock_entries', { from_task_id: 't-x', to_task_id: 't-x' })
    expect(out).toContain('同一条待办')
  })

  it('点名的那条正在计时 → 拒绝并报出是哪条,提示先 clock_out', async () => {
    reassignResult = { ok: false, reason: 'active-clock', activeClockIds: ['c-1', 'c-2'] }
    const out = await call('reassign_clock_entries', { from_task_id: 't-x', to_task_id: 't-y', clock_ids: ['c-1', 'c-2'] })
    expect(out).toContain('c-1')
    expect(out).toContain('c-2')
    expect(out).toContain('clock_out')
  })

  it('没找到匹配的历史工时 → 说清没找到,不是"挪了 0 条"', async () => {
    reassignResult = { ok: false, reason: 'no-match' }
    const out = await call('reassign_clock_entries', { from_task_id: 't-x', to_task_id: 't-y' })
    expect(out).toContain('没找到')
  })

  it('挪成功 → 报出条数、分钟数和两边标题(验收场景 1:合并重复待办的 47 分钟)', async () => {
    taskList = [t('t-dup', '重复待办'), t('t-orig', '原始待办')]
    reassignResult = { ok: true, moved: [{ id: 'c-1', taskId: 't-orig', start: '', end: '' }], totalMinutes: 47 }
    const out = await call('reassign_clock_entries', { from_task_id: 't-dup', to_task_id: 't-orig' })
    expect(out).toContain('47 分钟')
    expect(out).toContain('重复待办')
    expect(out).toContain('原始待办')
    expect(reassignCalls[0]).toEqual({ from: 't-dup', to: 't-orig', ids: undefined })
  })
})

describe('add_time_entry', () => {
  const t = (id: string, title: string) => ({ id, title, state: 'TODO', source: { kind: 'butler' } })

  it('待办不存在 → 转述找不到', async () => {
    addTimeEntryResult = { ok: false, reason: 'not-found' }
    const out = await call('add_time_entry', { task_id: 't-nope', start: 's', end: 'e' })
    expect(out).toContain('找不到')
  })

  it('时间不合法 → 说清 end 必须晚于 start', async () => {
    addTimeEntryResult = { ok: false, reason: 'invalid-range' }
    const out = await call('add_time_entry', { task_id: 't-1', start: 's', end: 'e' })
    expect(out).toContain('ISO 8601')
    expect(out).toContain('晚于')
  })

  it('超过 12 小时上限 → 说清是拒绝,不是静默夹取', async () => {
    addTimeEntryResult = { ok: false, reason: 'too-long' }
    const out = await call('add_time_entry', { task_id: 't-1', start: 's', end: 'e' })
    expect(out).toContain('12 小时')
    expect(out).toContain('拒绝')
  })

  it('和别的待办已有区间重叠 → 点名撞上了谁', async () => {
    taskList = [t('t-other', '别的待办')]
    addTimeEntryResult = {
      ok: false,
      reason: 'overlap',
      overlapWith: { taskId: 't-other', start: '2026-09-28T14:00:00.000Z', end: '2026-09-28T15:00:00.000Z' }
    }
    const out = await call('add_time_entry', { task_id: 't-1', start: 's', end: 'e' })
    expect(out).toContain('别的待办')
    expect(out).toContain('重叠')
  })

  it('和全局当前活跃计时重叠 → 说"进行中",不是把 end=null 打印成字面量', async () => {
    addTimeEntryResult = {
      ok: false,
      reason: 'overlap',
      overlapWith: { taskId: 't-1', start: '2026-09-28T14:00:00.000Z', end: null }
    }
    const out = await call('add_time_entry', { task_id: 't-1', start: 's', end: 'e' })
    expect(out).toContain('这条待办自己')
    expect(out).toContain('进行中')
  })

  it('补记成功(验收场景 2:昨天下午 2 点到 3 点半)', async () => {
    taskList = [t('t-1', '写方案')]
    const start = '2026-09-28T14:00:00+08:00'
    const end = '2026-09-28T15:30:00+08:00'
    addTimeEntryResult = { ok: true, entry: { id: 'c-9', taskId: 't-1', start, end } }
    const out = await call('add_time_entry', { task_id: 't-1', start, end })
    expect(out).toContain('写方案')
    expect(out).toContain('90 分钟')
    expect(addTimeEntryCalls[0]).toEqual({ taskId: 't-1', start, end })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 长期记忆 / 沉淀技能 / 历史检索
// ─────────────────────────────────────────────────────────────────────────────

describe('remember', () => {
  // 这条是**用户报的真 bug**:`basis` 原来只用来决定要不要过目,`source` 写死 'butler',
  // 于是"你让我记的"在 设置→记忆 里也标成「她推断的」。回头审一条可疑记忆时,
  // 「我说过这句」和「她自己猜的」恰恰是最需要分开的两件事。
  it('用户明说的 → source:user 且直接生效', async () => {
    const out = await call('remember', { text: '周三下午不排会', basis: 'user-said' })
    expect(memAdds).toHaveLength(1)
    expect(memAdds[0].draft.source).toBe('user')
    expect(memAdds[0].pending).toBe(false)
    expect(out).toContain('记住了')
    expect(out).not.toContain('还没生效')
  })

  it('她自己推断的 → source:butler 且进过目区', async () => {
    const out = await call('remember', { text: '他好像在忙 OKR', basis: 'inferred' })
    expect(memAdds[0].draft.source).toBe('butler')
    expect(memAdds[0].pending).toBe(true)
    expect(out).toContain('还没生效')
    expect(out).toContain('她想记住的')
  })

  // basis 缺失/乱填时按 inferred 走 —— 过目那一侧才是安全方向。
  it('basis 不是 user-said 时一律按"要过目"处理', async () => {
    for (const basis of [undefined, '', 'USER-SAID', 'whatever']) {
      memAdds = []
      await call('remember', { text: 'x', basis })
      expect(memAdds[0].pending, String(basis)).toBe(true)
      expect(memAdds[0].draft.source, String(basis)).toBe('butler')
    }
  })

  it('可选字段只在给了的时候才传下去(别把空串当值)', async () => {
    await call('remember', { text: 'x', basis: 'user-said' })
    expect(memAdds[0].draft).not.toHaveProperty('kind')
    expect(memAdds[0].draft).not.toHaveProperty('scope')
    expect(memAdds[0].draft).not.toHaveProperty('origin')
    memAdds = []
    await call('remember', { text: 'x', basis: 'user-said', kind: 'person', scope: 'butler', note: '排会时说的' })
    expect(memAdds[0].draft.kind).toBe('person')
    expect(memAdds[0].draft.scope).toBe('butler')
    expect(memAdds[0].draft.origin).toEqual({ note: '排会时说的' })
  })

  it('满了 / 非法 时告诉她能照着做的下一步', async () => {
    memAddResult = { ok: false, reason: 'full' }
    expect(await call('remember', { text: 'x', basis: 'user-said' })).toContain('设置')
    memAddResult = { ok: false, reason: 'empty' }
    expect(await call('remember', { text: '  ', basis: 'user-said' })).toContain('没记下来')
  })
})

describe('recall / forget', () => {
  it('列表带 id(没有 id 她就只能猜 id 去 forget)', async () => {
    memFound = [{ id: 'm-7', text: '不喝咖啡', scope: 'global' }]
    const out = await call('recall', { query: '咖啡' })
    expect(out).toContain('m-7')
    expect(out).toContain('不喝咖啡')
  })

  it('查不到时说清是"没记过",不是坏了', async () => {
    expect(await call('recall', { query: '咖啡' })).toContain('没有记过')
    expect(await call('recall', {})).toContain('还没有记住任何事')
  })

  it('forget 走归档,不是删除', async () => {
    const out = await call('forget', { id: 'm-7' })
    expect(memStatus).toEqual([{ id: 'm-7', status: 'archived' }])
    expect(out).toContain('归档')
  })

  it('id 不存在时让她**重新 list**,而不是继续猜下一个', async () => {
    memStatusOk = false
    const out = await call('forget', { id: '瞎猜的' })
    expect(out).toContain('recall')
    expect(out).toMatch(/不要凭记忆|别猜|真实 id/)
  })
})

describe('save_skill', () => {
  it('存下来的是草稿,回话必须说明"还没生效"', async () => {
    const out = await call('save_skill', { slug: 'book-room', description: '订会议室时用', body: '先 find_room' })
    expect(skillSaves).toHaveLength(1)
    expect(out).toContain('还没生效')
    expect(out).toContain('用起来')
  })

  it('每种失败都给能照着做的原因(不是一句"失败了")', async () => {
    const cases: Array<[string, RegExp]> = [
      ['slug', /小写字母/],
      ['desc', /description/],
      ['full', /上限|删掉/],
      ['io', /失败/]
    ]
    for (const [reason, re] of cases) {
      skillSaveResult = { ok: false, reason }
      expect(await call('save_skill', { slug: 'x', description: 'd', body: 'b' }), reason).toMatch(re)
    }
  })
})

describe('search_history', () => {
  it('有命中就带上时间和片段', async () => {
    historyResult = {
      state: { available: true, sessions: 3, messages: 20 },
      hits: [{ sessionId: 's1', when: '2026-07-20T10:00:00.000Z', role: 'user', snippet: '飞书授权坏了' }]
    }
    const out = await call('search_history', { query: '授权' })
    expect(out).toContain('飞书授权坏了')
    expect(out).toContain('2026-07-20')
  })

  // 本仓踩过两次的那个坑(飞书扫描的 lark-error、日程同步的 hasPayload):
  // 「查不了」和「没有这回事」在界面上长得一样,必须由工具的回话把它们分开。
  it('索引用不了时**绝不能**说成"没找到"', async () => {
    historyResult = { state: { available: false, sessions: 0, messages: 0, detail: 'sqlite 打不开' }, hits: [] }
    const out = await call('search_history', { query: '授权' })
    expect(out).toContain('查不了')
    expect(out).toContain('sqlite 打不开')
    expect(out).toContain('不等于')
    expect(out).not.toMatch(/没搜到|没有跟/)
  })

  it('真的没搜到时,顺带报出索引规模(好让她知道这个结论有多可信)', async () => {
    const out = await call('search_history', { query: '量子计算' })
    expect(out).toContain('没搜到')
    expect(out).toContain('3')
    expect(out).toContain('20')
  })

  it('索引还是空的时候如实说明(而不是让她下"你没提过"的结论)', async () => {
    historyResult = { state: { available: true, sessions: 0, messages: 0 }, hits: [] }
    expect(await call('search_history', { query: 'x' })).toContain('还是空的')
  })
})

describe('list_recent_sessions', () => {
  const user = (text: string): TranscriptItem[] => [{ kind: 'user', text }]

  it('列出时间 + 首问摘要', async () => {
    recentSweep = { items: [{ sessionId: 's1', mtimeMs: Date.parse('2026-07-20T10:00:00.000Z'), cwd: '' }], unreachable: [] }
    recentBodies.set('s1', user('飞书授权又坏了'))
    const out = await call('list_recent_sessions', {})
    expect(out).toContain('飞书授权又坏了')
    expect(out).toContain('共 1 个')
    expect(out).not.toContain('不完整')
  })

  // 这一条是这个任务的核心:一份少了一台引擎的列表,和一份完整的列表在她嘴里长得一模一样。
  it('有引擎读不到时**必须**说出口,而且说在最前面', async () => {
    recentSweep = {
      items: [{ sessionId: 's1', mtimeMs: Date.parse('2026-07-20T10:00:00.000Z'), cwd: '' }],
      unreachable: ['读不到节点「colima」上的会话记录(sessions.recent)。']
    }
    recentBodies.set('s1', user('本机这段还在'))
    const out = await call('list_recent_sessions', {})
    expect(out).toContain('colima')
    expect(out).toContain('不完整')
    expect(out.indexOf('不完整')).toBeLessThan(out.indexOf('本机这段还在'))
  })

  // 一台引擎全挂 ⇒ items 是空的,但**不能**就说"最近没聊过"。
  it('一条都没有、且有引擎读不到 ⇒ 那句话仍然要在', async () => {
    recentSweep = { items: [], unreachable: ['读不到节点「colima」上的会话记录(sessions.recent)。'] }
    const out = await call('list_recent_sessions', {})
    expect(out).toContain('不完整')
    expect(out).toContain('没有会话记录')
  })

  it('真的什么都没有时不带那句警告', async () => {
    expect(await call('list_recent_sessions', {})).toBe('最近 24 小时没有会话记录。')
  })

  it('单段正文读不到 ⇒ 只有这一行退成「读不到正文」,时间照给', async () => {
    recentSweep = {
      items: [
        { sessionId: 'gone', mtimeMs: Date.parse('2026-07-20T11:00:00.000Z'), cwd: '/vm/dune' },
        { sessionId: 's1', mtimeMs: Date.parse('2026-07-20T10:00:00.000Z'), cwd: '' }
      ],
      unreachable: []
    }
    recentBodies.set('s1', user('这一段读到了'))
    const out = await call('list_recent_sessions', {})
    expect(out).toContain('读不到正文')
    expect(out).toContain('这一段读到了')
    expect(out).toContain('共 2 个')
  })

  it('有记录但没有文本 ⇒ 「无文本」,和「读不到正文」是两句话', async () => {
    recentSweep = { items: [{ sessionId: 's1', mtimeMs: Date.parse('2026-07-20T10:00:00.000Z'), cwd: '' }], unreachable: [] }
    recentBodies.set('s1', [])
    const out = await call('list_recent_sessions', {})
    expect(out).toContain('(无文本)')
    expect(out).not.toContain('读不到正文')
  })

  it('limit 收口(她给 999 也只取 20)', async () => {
    recentSweep = {
      items: Array.from({ length: 30 }, (_, i) => ({ sessionId: `s${i}`, mtimeMs: 1_000_000 + i, cwd: '' })),
      unreachable: []
    }
    for (let i = 0; i < 30; i++) recentBodies.set(`s${i}`, user(`第 ${i} 段`))
    expect(await call('list_recent_sessions', { limit: 999 })).toContain('共 20 个')
  })

  // ── 会话 id(2026-09-18)──────────────────────────────────────────────────
  // 输入框 `@` 引一段会话,正文里那句是「之前那段会话「标题」(会话 id xxx)」。那个 id 得在
  // 这儿有个读的人,否则它只是装饰:这里给的摘要是**首条消息**,跟界面上那个 CLI 改写过的
  // 标题不是同一个字符串,靠标题比对是在赌。
  it('★ 每行带 sessionId —— 正文里那个 id 在这儿认得出人', async () => {
    recentSweep = {
      items: [{ sessionId: '11111111-1111-4111-8111-111111111111', mtimeMs: Date.parse('2026-07-20T10:00:00.000Z'), cwd: '' }],
      unreachable: []
    }
    recentBodies.set('11111111-1111-4111-8111-111111111111', user('把皮肤那块的对比度调一下'))
    const out = await call('list_recent_sessions', {})
    expect(out).toContain('- 11111111-1111-4111-8111-111111111111 · ')
  })

  it('★ 工具说明里点明"按 id 认人,别拿标题比对" + 七天这道墙', async () => {
    const desc = descriptions.get('list_recent_sessions') ?? ''
    expect(desc).toContain('会话 id')
    expect(desc).toContain('168')
    expect(desc).toContain('search_history') // 更早的得换工具 —— 不说她就会回"没这回事"
    expect(fieldDescs.get('list_recent_sessions')?.hours?.description).toContain('168')
  })

  it('hours 超过七天被夹到 168,而且回话里说的是夹取后的数', async () => {
    recentSweep = { items: [], unreachable: [] }
    expect(await call('list_recent_sessions', { hours: 99999 })).toBe('最近 168 小时没有会话记录。')
  })
})

describe('remember 的项目作用域', () => {
  // `project:<id>` 这个作用域是这一轮加的:systemAppend 会注入它,但在补上这条之前**没有任何
  // 写入方** —— 建了、注入了、没人能写,等于死代码。
  it('主对话会话里 scope:project → 落成 project:<该会话自己的项目>', async () => {
    await withProject('pA', async (c) => {
      const out = await c('remember', { text: '这个项目用 pnpm', basis: 'user-said', scope: 'project' })
      expect(memAdds[0].draft.scope).toBe('project:pA')
      // 落点必须说出来:记错了项目,用户得看得见才改得了。
      expect(out).toContain('项目')
    })
  })

  // 秘书会话不带项目上下文。**静默退回 global 是不行的** —— "只给这个项目"的意图会变成全局
  // 记忆,而没人看得出来。
  it('没有项目上下文时如实拒,不偷偷退回 global', async () => {
    const out = await call('remember', { text: '这个项目用 pnpm', basis: 'user-said', scope: 'project' })
    expect(memAdds).toHaveLength(0)
    expect(out).toContain('不属于某个项目')
    expect(out).toContain('global')
  })

  it('global / butler 不受影响', async () => {
    await call('remember', { text: '不喝咖啡', basis: 'user-said', scope: 'global' })
    expect(memAdds[0].draft.scope).toBe('global')
    memAdds = []
    await call('remember', { text: '只有你要知道的', basis: 'user-said', scope: 'butler' })
    expect(memAdds[0].draft.scope).toBe('butler')
  })
})

describe('remember 的冲突消解(supersedes)', () => {
  // 用户改主意时(以前说 A、现在说 B),不声明取代就会**两条同时进提示、互相矛盾** ——
  // 而这种矛盾没人看得见。这是这套记忆里最容易悄悄变坏的一条。
  it('supersedes 透传给 store,并在回话里说出撤下了什么', async () => {
    const out = await call('remember', {
      text: '这个项目改用 yarn 了',
      basis: 'user-said',
      supersedes: ['m-old-1']
    })
    expect(memAdds[0].supersedes).toEqual(['m-old-1'])
    expect(out).toContain('撤下')
    expect(out).toContain('m-old-1')
  })

  it('没传 supersedes 时不提"撤下"(别无端暗示动过旧记忆)', async () => {
    const out = await call('remember', { text: '新的一条', basis: 'user-said' })
    expect(memAdds[0].supersedes).toEqual([])
    expect(out).not.toContain('撤下')
  })

  // 还在等过目的猜测不该先把已生效的事实撤掉 —— 顺序反了就会出现"旧的没了、新的还没生效"。
  it('inferred(要过目)时说明"旧的等生效后才撤"', async () => {
    const out = await call('remember', { text: '也许改用 yarn 了', basis: 'inferred', supersedes: ['m-old-1'] })
    expect(out).toContain('还没生效')
    expect(out).toContain('等这条生效后才会撤下')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 常驻规矩:watch_for / list_watches / stop_watch
// ─────────────────────────────────────────────────────────────────────────────
//
// 这三个工具填的是用户真碰到的那个 bug:他说「工作时间内连续 5 分钟没有进行中的待办就提醒我」,
// 她调了 `remember` 记下来,然后**永远不会提醒他** —— 记忆只在她开口时被想起,没有任何东西会在
// 那个时刻去看它。所以这一组的头号断言是 remember 的说明里那句"要提醒就用 watch_for"。
//
// 其余几条守的都是**她读到的那段文字**:回执里有没有把编译结果念回去(那是用户唯一能发现她
// 理解错了的机会)、有没有说清"还没生效"、有没有把那个有损翻译摊开说。

/** 用户那句话编译成的入参。 */
const watchArgs = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  text: '工作时间里连续 5 分钟没有在计时的活,提醒我一声',
  trigger: { kind: 'when', signal: 'task_running', test: { op: 'off' }, forMin: 5 },
  window: { workHours: true },
  action: { kind: 'attention', title: '现在没有在做的事' },
  cooldownMin: 60,
  basis: 'user-said',
  ...over
})

describe('watch_for', () => {
  it('把用户那句话编译成一条规矩', async () => {
    const said = await call('watch_for', watchArgs())
    expect(ruleStore).toHaveLength(1)
    expect(ruleStore[0].trigger).toEqual({ kind: 'when', signal: 'task_running', test: { op: 'off' }, forMin: 5 })
    expect(ruleStore[0].window).toEqual({ workHours: true })
    expect(ruleStore[0].enabled).toBe(true)
    expect(ruleStore[0].source).toBe('user')
    expect(said).toContain('从现在开始盯着')
  })

  // 回执里那句中文是用户唯一能发现"她理解错了"的时机(成本一行)。
  it('把编译结果念回去,连窗口和节流一起', async () => {
    const said = await call('watch_for', watchArgs())
    expect(said).toContain('工作日 10:00–19:00')
    expect(said).toContain('没有待办在计时连续满 5 分钟')
    expect(said).toContain('每 60 分钟一次')
  })

  // 待办工作流里没有"进行中"这个状态,唯一能表达"正在做"的是一条开着的计时 —— 这是个**有损
  // 翻译**,用户看得见才纠正得了"我在写代码但没点计时,她也会提醒"。
  it('task_running 那条要把有损翻译摊开说', async () => {
    const said = await call('watch_for', watchArgs())
    expect(said).toContain('有没有待办在计时')
    expect(said).toContain('没点 ⏱')
  })

  it('别的信号不用念那句', async () => {
    const said = await call(
      'watch_for',
      watchArgs({ trigger: { kind: 'when', signal: 'overdue', test: { op: 'atLeast', n: 3 }, forMin: 10 } })
    )
    expect(said).not.toContain('没点 ⏱')
  })

  // basis 同时决定两件事:要不要过目 + **这条内容是谁的判断**(同 remember 那条纪律)。
  it("basis:'inferred' → 建成关着的,而且明说还没生效 + 去哪儿打开", async () => {
    const said = await call('watch_for', watchArgs({ basis: 'inferred' }))
    expect(ruleStore[0].enabled).toBe(false)
    expect(ruleStore[0].source).toBe('butler')
    expect(said).toContain('还没生效')
    expect(said).toContain('设置 → 助理')
  })

  it('一模一样再说一遍 → 不重复添加,而且如实说"已经在盯了"', async () => {
    await call('watch_for', watchArgs())
    const again = await call('watch_for', watchArgs())
    expect(ruleStore).toHaveLength(1)
    expect(again).toContain('已经在盯了')
    expect(again).toContain('没有重复添加')
  })

  // ⚠️ 三种结局要用**三句不同的话**转述。合成一句的话,"我改了"和"我没改"在他耳朵里长得一模
  //    一样 —— 而那正是他刚说的那句话到底生效了没有。
  it('改提醒间隔 → 说清改了什么 + 念改完之后的样子', async () => {
    await call('watch_for', watchArgs({ cooldownMin: 30 }))
    const said = await call('watch_for', watchArgs({ cooldownMin: 120 }))
    expect(ruleStore).toHaveLength(1)
    expect(ruleStore[0].cooldownMin).toBe(120)
    expect(said).toContain('本来就在盯')
    expect(said).toContain('间隔 30 分钟 → 120 分钟')
    expect(said).toContain('每 120 分钟一次') // describeRule 念的是改完之后的样子
    // 触发次数没清零这件事要说出来 —— 否则他会以为"改一下等于重新开始数"。
    expect(said).toContain('触发次数没有清零')
    expect(said).not.toContain('没有重复添加') // 别和"一字未动"那句混了
  })

  // 她想不到"改也用这个工具"的话,就会去 stop_watch + 重立 —— 而那条路走不通(关掉的规矩仍在
  // 表里,重立会撞上它)。所以这句得写在工具说明里。
  it('说明里写清了「要改也用这个工具,不要先 stop_watch」', () => {
    const desc = descriptions.get('watch_for') ?? ''
    expect(desc).toContain('要改一条已有的规矩')
    expect(desc).toContain('触发次数不会清零')
    expect(desc).toContain('先 stop_watch 再重立')
  })

  // 这句话直接显示在他的设置页里 —— 她写成"提醒他…"的话,用户读到的就是在说别人
  // (2026-08-06 的截图逮到的:「提醒他在忙什么、是不是忘了 clock_in」)。
  it('text 的说明讲清了它是给用户看的、要用第二人称', () => {
    const d = fieldDescs.get('watch_for')?.['text']?.description ?? ''
    expect(d).toContain('这句话是给用户看的')
    expect(d).toContain('提醒我一声') // 照着写的正面例子
    expect(d).toContain('提醒他') // 点名了那个反例
  })

  // 读不懂就如实说 + 给下一步,而不是猜一个近似的(那会给他一条看起来在工作、其实在判别的量的规矩)。
  it('读不懂时说清楚该补什么', async () => {
    const said = await call('watch_for', watchArgs({ trigger: { kind: 'at', at: '傍晚' } }))
    expect(ruleStore).toHaveLength(0)
    expect(said).toContain('没立起来')
    expect(said).toContain('分别说清楚')
  })

  it("'at' 型的回执说「一天最多一次」", async () => {
    const said = await call(
      'watch_for',
      watchArgs({ trigger: { kind: 'at', at: '18:30' }, window: { days: [5] }, action: { kind: 'notify', title: '写周报' } })
    )
    expect(said).toContain('周五,到 18:30')
    expect(said).toContain('一天最多一次')
  })
})

describe('list_watches', () => {
  it('空的时候指路 watch_for', async () => {
    const said = await call('list_watches')
    expect(said).toContain('没有在盯任何规矩')
    expect(said).toContain('watch_for')
  })

  // 没有 id 她就只能猜 id —— 这份文件头那条纪律。
  it('带上真实 id、触发次数、和那句中文', async () => {
    await call('watch_for', watchArgs())
    ruleStates['rl-1'] = { fires: 3 }
    const said = await call('list_watches')
    expect(said).toContain('[rl-1]')
    expect(said).toContain('已触发 3 次')
    expect(said).toContain('没有待办在计时连续满 5 分钟')
  })

  it('关着的标出来 —— 否则她会以为它在跑', async () => {
    await call('watch_for', watchArgs({ basis: 'inferred' }))
    expect(await call('list_watches')).toContain('**未启用**')
  })
})

describe('stop_watch', () => {
  it('关掉而不是删掉,并说清怎么恢复', async () => {
    await call('watch_for', watchArgs())
    const said = await call('stop_watch', { id: 'rl-1' })
    expect(ruleStore).toHaveLength(1) // ← 还在
    expect(ruleStore[0].enabled).toBe(false)
    expect(said).toContain('不盯了')
    expect(said).toContain('勾上')
  })

  // 找不到 id 时让她**重新 list 拿 id**,而不是继续猜下一个(同 NO_SUCH_TASK 那条纪律)。
  it('假 id → 要求她重新 list_watches', async () => {
    const said = await call('stop_watch', { id: 'rl-999' })
    expect(said).toContain('list_watches')
    expect(said).toContain('不要凭记忆填 id')
  })

  it('已经关着的就说本来就没生效', async () => {
    await call('watch_for', watchArgs({ basis: 'inferred' }))
    expect(await call('stop_watch', { id: 'rl-1' })).toContain('本来就没在生效')
  })
})

// ⚠️ 这是整套东西的**根**:用户碰到的 bug 就是她把「到点提醒我」记成了记忆。工具说明是她唯一
//    的判据来源,所以这条断言直接盯着那段文字 —— 说明里少了这句,整个功能就白做了。
describe('remember 的说明必须把提醒挡出去', () => {
  it('点名 watch_for,并说清"记下来永远不会响"', () => {
    const desc = descriptions.get('remember') ?? ''
    expect(desc).toContain('watch_for')
    expect(desc).toContain('永远不会响')
    expect(desc).toContain('需要有人在某个时刻叫他一声')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// reconnect_tools —— 把这段对话里没接上的 MCP 重新接上
// ─────────────────────────────────────────────────────────────────────────────
//
// 这组用例守的是**同一条纪律的三个面**:「读不到 ≠ 没有」。这个工具每一条失败路径的转述都
// 可能被她说成"没有这个工具/这件事做不了",而那句话会让用户去做完全错误的补救(重开对话、
// 以为配置错了),所以每条路径都单独钉一次。
describe('reconnect_tools', () => {
  const srv = (id: string, status: string, extra: Partial<ButlerMcpServerLive> = {}): ButlerMcpServerLive => ({
    id,
    label: id,
    status,
    ...extra
  })

  /** 装一个假的会话把手。`script` 按调用顺序依次返回 status() 的结果。 */
  function install(opts: {
    status: ButlerMcpServerLive[][] | (() => never)
    onReconnect?: (id: string) => void | Promise<void>
    addMissing?: () => Promise<ButlerMcpAddResult>
  }): { reconnected: string[]; addMissingCalls: number } {
    const reconnected: string[] = []
    const box = { reconnected, addMissingCalls: 0 }
    let n = 0
    registerButlerMcpControl({
      status: async () => {
        if (typeof opts.status === 'function') return opts.status()
        return opts.status[Math.min(n++, opts.status.length - 1)]!
      },
      reconnect: async (id) => {
        reconnected.push(id)
        await opts.onReconnect?.(id)
      },
      addMissing: async () => {
        box.addMissingCalls++
        return (await opts.addMissing?.()) ?? { added: [], removed: [], errors: {} }
      }
    })
    return box
  }

  afterEach(() => registerButlerMcpControl(null))

  it('没有活着的会话 → 如实说读不到,并给出"点新会话"这条退路', async () => {
    registerButlerMcpControl(null)
    const out = await call('reconnect_tools', {})
    expect(out).toContain('读不到')
    expect(out).toContain('新会话')
  })

  it('★ 不传 server:把所有没连上的都重连一遍,连着的一台都不碰', async () => {
    const box = install({
      status: [
        [srv('sre', 'failed', { error: 'Connection closed' }), srv('gitlab', 'connected', { toolCount: 4 })],
        [srv('sre', 'connected', { toolCount: 12 }), srv('gitlab', 'connected', { toolCount: 4 })]
      ]
    })
    const out = await call('reconnect_tools', {})
    expect(box.reconnected).toEqual(['sre'])
    expect(out).toContain('接上了')
    expect(out).toContain('sre')
    // ★ 这句是整个功能的落点:她必须知道**当场就能调**,而不是去让用户重开对话。
    expect(out).toContain('现在就能直接调')
    expect(out).toContain('mcp__sre__')
    expect(out).not.toContain('新会话')
  })

  it('读不到工具数(Codex 不报)就不写那半句,不出「? 个工具」', async () => {
    install({ status: [[srv('sre', 'failed', { error: 'x' })], [srv('sre', 'connected')]] })
    const out = await call('reconnect_tools', {})
    expect(out).toContain('sre = connected → 现在可以直接调 mcp__sre__*')
    expect(out).not.toContain('个工具')
  })

  it('★ 重连之后仍然没接上:给失败原因原文,并明确禁止说成"没有这个工具"', async () => {
    install({
      status: [
        [srv('sre', 'failed', { error: 'spawn docker ENOENT' })],
        [srv('sre', 'failed', { error: 'spawn docker ENOENT' })]
      ]
    })
    const out = await call('reconnect_tools', {})
    expect(out).toContain('一台都没接上')
    expect(out).toContain('spawn docker ENOENT') // 原文,不是"连接失败"这种转述
    expect(out).toContain('没有这个工具')        // 出现在那句「不要把…说成…」的禁令里
    expect(out).toMatch(/不要把.*说成/)
  })

  it('全都连着 → 什么都不动,当成一次体检', async () => {
    const box = install({ status: [[srv('sre', 'connected', { toolCount: 12 })]] })
    const out = await call('reconnect_tools', {})
    expect(box.reconnected).toEqual([])
    expect(out).toContain('本来就都连着')
    expect(out).toContain('12 个工具')
  })

  it('指名一台会话里没有的 → 走"补全集",而不是去 toggle 一个没见过的 id', async () => {
    const box = install({
      status: [[srv('sre', 'connected', { toolCount: 1 })], [srv('sre', 'connected', { toolCount: 1 }), srv('newbie', 'connected', { toolCount: 3 })]],
      addMissing: async () => ({ added: ['newbie'], removed: [], errors: {} })
    })
    const out = await call('reconnect_tools', { server: 'newbie' })
    expect(box.reconnected).toEqual([]) // ⛔ 绝不能 toggle 一个建会话时没注入过的 id(会抛 Server not found)
    expect(box.addMissingCalls).toBe(1)
    expect(out).toContain('补进来了')
  })

  it('指名的那台按显示名也找得到(大小写不敏感),走 toggle 那条路', async () => {
    const box = install({
      status: [[{ id: 'mcp-1757', label: 'OPS-MCP', status: 'failed', error: 'x' }], [{ id: 'mcp-1757', label: 'OPS-MCP', status: 'connected', toolCount: 9 }]]
    })
    const out = await call('reconnect_tools', { server: 'ops-mcp' })
    expect(box.reconnected).toEqual(['mcp-1757'])
    expect(box.addMissingCalls).toBe(0)
    expect(out).toContain('mcp__mcp-1757__')
  })

  it('★ 照着 Claude Code 报错里的写法指名(`cc_sre`)也认得 `cc:sre`;有同名的那台就是它自己', async () => {
    const box = install({
      status: [[srv('cc:sre', 'failed', { error: 'x' })], [srv('cc:sre', 'connected', { toolCount: 9 })]]
    })
    await call('reconnect_tools', { server: 'cc_sre' })
    expect(box.reconnected).toEqual(['cc:sre'])
    expect(box.addMissingCalls).toBe(0)

    const two = [srv('cc:sre', 'failed', { error: 'x' }), srv('cc_sre', 'failed', { error: 'x' })]
    const exact = install({ status: [two, two] })
    await call('reconnect_tools', { server: 'cc_sre' })
    expect(exact.reconnected).toEqual(['cc_sre'])
  })

  it('★ 问不到状态时说"读不到",绝不说成"没有工具"', async () => {
    install({
      status: () => {
        throw new Error('control channel gone')
      }
    })
    const out = await call('reconnect_tools', {})
    expect(out).toContain('control channel gone')
    expect(out).toContain('读不到')
    expect(out).toMatch(/不是|别据此/)
  })

  it('没连上的那台不许把工具数写成 0(读不到 ≠ 一个都没有)', async () => {
    install({ status: [[srv('sre', 'failed', { error: 'boom' })], [srv('sre', 'failed', { error: 'boom' })]] })
    const out = await call('reconnect_tools', {})
    expect(out).not.toContain('0 个工具')
  })

  it('工具说明必须把"先拉起容器、再重连"的顺序写死', () => {
    const desc = descriptions.get('reconnect_tools') ?? ''
    expect(desc).toContain('先把那个进程/容器真的拉起来')
    expect(desc).toMatch(/反过来调只会再失败/)
    expect(desc).toContain('不会丢掉刚才聊的内容')
  })
})
