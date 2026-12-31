// 用量账本的端到端测试:造真的 jsonl 目录树,真扫,验数字。
//
// 为什么不桩掉文件读取:这个模块的全部风险都在「日志长什么样、哪些行要跳过、重复怎么去」——
// 桩掉 fs 等于把要测的东西换成假的。造几个小文件很便宜。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

let userData = ''
vi.mock('electron', () => ({ app: { getPath: () => userData } }))

/** Selena 的项目注册表。真表是模块级缓存、一个进程只 load 一次,桩掉才能每个用例各摆各的。 */
let registered: Array<{ id: string; name: string; kind: string; dir: string; harnessId?: string }> = []
/** 某个项目目录在哪台引擎上。默认全在本机 —— 跨引擎那一组各自改它。 */
let remoteOf: (dir: string) => string | null = () => null
// `remoteHarnessForPath` 是本机项目那一支。少了这一格,任何走到 git-run/terminal 的路径会在
// **全量跑**时抛 "No export is defined on the mock"(单跑不一定复现)。
vi.mock('./projects', () => ({
  // B9:「是哪一台」改成读项目记录上的 harnessId 了,所以桩里的项目得带上它(自己写了的听自己的)。
  listProjects: () => ({
    projects: registered.map((p) => ({ ...(remoteOf(p.dir) ? { harnessId: remoteOf(p.dir) } : {}), ...p })),
    currentProjectId: ''
  }),
  isRemoteProjectPath: (dir: string) => !!remoteOf(dir),
  remoteHarnessForPath: (dir: string) => remoteOf(dir)
}))

/** 每台引擎被问到用量时回什么。默认「这台连不上」—— 有引擎的用例必须自己摆。 */
let scanReply: (h: string, req: Record<string, unknown>) => unknown = () => ({ ok: false })
/** 发出去的每一条用量请求(验 `known` 是从缓存算出来的、而且摘掉了机器前缀)。 */
const asked: Array<{ h: string; req: Record<string, unknown> }> = []
vi.mock('./harness/remote-fs', () => ({
  remoteFsTry: async (h: string, req: Record<string, unknown>) => {
    asked.push({ h, req })
    return scanReply(h, req)
  }
}))

import { computeUsageDetail, resetLedgerCacheForTests } from './usage-ledger'
// `scanTranscript` 搬去了零-Electron 的 `./usage-scan`(节点侧要在 VM 里跑同一份)。这里直接从
// 新家 import,**不**在 usage-ledger 里做 re-export —— 同一个函数两个公共出口只会让人猜。
import { scanCodexRollout, scanCursorLog, scanTranscript } from './usage-scan'
import * as hs from './harness-store'
import { ENGINES } from '../shared/engines'

/** 种子表里的 `colima` 同一台 VM 上再登记一条 Codex。引擎表是真的,用完要删。 */
const CX_VM = 'cx-vm'
function registerCodexOnVm(): void {
  const r = hs.createHarness({ id: CX_VM, name: 'VM 上的 Codex', runtime: 'codex', location: 'remote', transport: { ...hs.harnessRecord('colima')!.transport! } })
  if (!r.ok) throw new Error(r.error)
}

let base = ''

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'selena-ledger-'))
  userData = mkdtempSync(join(tmpdir(), 'selena-ledger-ud-'))
  registered = []
  remoteOf = () => null
  scanReply = () => ({ ok: false })
  asked.length = 0
  resetLedgerCacheForTests()
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
  rmSync(userData, { recursive: true, force: true })
})

/** 一条 assistant 行,长得和真实日志一样(字段名照抄实测样本)。 */
function row(over: {
  id?: string
  ts: string
  model?: string
  input?: number
  output?: number
  cacheRead?: number
  w1h?: number
  w5m?: number
}): string {
  return JSON.stringify({
    type: 'assistant',
    timestamp: over.ts,
    message: {
      id: over.id ?? `msg_${Math.random().toString(36).slice(2)}`,
      model: over.model ?? 'claude-opus-5',
      usage: {
        input_tokens: over.input ?? 0,
        output_tokens: over.output ?? 0,
        cache_read_input_tokens: over.cacheRead ?? 0,
        cache_creation_input_tokens: (over.w1h ?? 0) + (over.w5m ?? 0),
        cache_creation: {
          ephemeral_1h_input_tokens: over.w1h ?? 0,
          ephemeral_5m_input_tokens: over.w5m ?? 0
        }
      }
    }
  })
}

function writeSession(slug: string, id: string, lines: string[]): void {
  mkdirSync(join(base, slug), { recursive: true })
  writeFileSync(join(base, slug, `${id}.jsonl`), lines.join('\n') + '\n', 'utf8')
}

/** 一条带 `cwd` 的普通行 —— 真实日志里每条 user/assistant 都有,项目归属就是从它来的。 */
function cwdLine(cwd: string): string {
  return JSON.stringify({ type: 'user', cwd, timestamp: todayAt(), message: { role: 'user', content: 'hi' } })
}

/** 一个会话:先落一条 cwd 行,再是若干条计费行。 */
function writeSessionAt(slug: string, id: string, cwd: string, lines: string[]): void {
  writeSession(slug, id, [cwdLine(cwd), ...lines])
}

/** 今天本地时间正午的 ISO —— 落在窗口里,且不会被时区推到隔壁那天。 */
function todayAt(hour = 12): string {
  const d = new Date()
  d.setHours(hour, 0, 0, 0)
  return d.toISOString()
}

function daysAgo(n: number, hour = 12): string {
  const d = new Date()
  d.setDate(d.getDate() - n)
  d.setHours(hour, 0, 0, 0)
  return d.toISOString()
}

describe('scanTranscript', () => {
  // ★ 实测:3.2 万条带 usage 的消息里 1.46 万条是重复的(流式和最终态各写一次)。
  //   不去重,所有数字直接翻倍。
  it('同一个 message.id 只算一次', () => {
    const { rows } = scanTranscript(
      [row({ id: 'msg_a', ts: todayAt(), output: 100 }), row({ id: 'msg_a', ts: todayAt(), output: 100 })].join('\n')
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]!.output).toBe(100)
    expect(rows[0]!.requests).toBe(1)
  })

  it('没有 id 的行照常计(别因为缺个字段就丢数据)', () => {
    const bare = JSON.stringify({
      timestamp: todayAt(),
      message: { model: 'claude-opus-5', usage: { output_tokens: 7 } }
    })
    const { rows } = scanTranscript([bare, bare].join('\n'))
    expect(rows[0]!.requests).toBe(2)
    expect(rows[0]!.output).toBe(14)
  })

  // ★ 这些文件是别的进程正在追加写的,读到半行是常态 —— 解析不了就跳过,绝不能抛。
  it('坏行、空行、没有 usage 的行统统跳过而不抛', () => {
    const { rows } = scanTranscript(
      [
        '{ 这不是 json',
        '',
        JSON.stringify({ type: 'user', timestamp: todayAt(), message: { role: 'user', content: 'hi' } }),
        JSON.stringify({ timestamp: todayAt() }),
        row({ ts: todayAt(), output: 5 })
      ].join('\n')
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]!.output).toBe(5)
  })

  it('没有时间戳的行跳过 —— 归不到哪一天就不该进图', () => {
    const noTs = JSON.stringify({ message: { model: 'claude-opus-5', usage: { output_tokens: 9 } } })
    expect(scanTranscript(noTs).rows).toHaveLength(0)
  })

  // `<synthetic>` 是 CLI 自己造的占位消息,usage 全 0 —— 计进去只会让请求数虚高。
  it('跳过 <synthetic> 占位消息', () => {
    const { rows } = scanTranscript(row({ ts: todayAt(), model: '<synthetic>', output: 0 }))
    expect(rows).toHaveLength(0)
  })

  // ★ 老格式没有 ephemeral_* 分档明细 —— 归到便宜的 5m 档,宁可低估这一段。
  it('缺分档明细时把缓存写归到 5m 档', () => {
    const legacy = JSON.stringify({
      timestamp: todayAt(),
      message: {
        id: 'legacy',
        model: 'claude-opus-5',
        usage: { input_tokens: 1, cache_creation_input_tokens: 5000, cache_read_input_tokens: 0, output_tokens: 2 }
      }
    })
    const { rows } = scanTranscript(legacy)
    expect(rows[0]!.cacheWrite5m).toBe(5000)
    expect(rows[0]!.cacheWrite1h).toBe(0)
  })

  it('同一天同一个模型合并成一行,不同模型分开', () => {
    const { rows } = scanTranscript(
      [
        row({ ts: todayAt(), output: 10 }),
        row({ ts: todayAt(), output: 20 }),
        row({ ts: todayAt(), model: 'claude-haiku-4-5', output: 5 })
      ].join('\n')
    )
    expect(rows).toHaveLength(2)
    expect(rows.find((r) => r.model === 'claude-opus-5')!.output).toBe(30)
    expect(rows.find((r) => r.model === 'claude-haiku-4-5')!.output).toBe(5)
  })
})

describe('scanTranscript 的习惯采集', () => {
  const assistantWithTools = (id: string, blocks: unknown[]): string =>
    JSON.stringify({ type: 'assistant', timestamp: todayAt(), message: { id, model: 'claude-opus-5', content: blocks } })
  const bash = (tid: string, command: string): unknown => ({ type: 'tool_use', id: tid, name: 'Bash', input: { command } })

  // ★ 同一条助手消息在流式和最终态各写一次(实测 45% 的行是重复的)。工具调用不去重的话,
  //   调用数和并行度全部翻倍 —— 而这两个数正是要拿来下结论的。
  it('同一条消息写两次,工具只算一次', () => {
    const blocks = [bash('t1', 'ls'), bash('t2', 'pwd')]
    const { habit } = scanTranscript([assistantWithTools('m1', blocks), assistantWithTools('m1', blocks)].join('\n'))
    expect(habit.toolUses).toBe(2)
    expect(habit.toolBatches).toBe(1)
    expect(habit.toolsInBatches).toBe(2)
  })

  // ★ 工具结果是以 user 消息回灌的 —— 那些不是「用户说了一句话」。
  it('轮数只算用户真正发的话,不算工具结果回灌', () => {
    const said = JSON.stringify({ type: 'user', timestamp: todayAt(), message: { content: '帮我改一下' } })
    const result = JSON.stringify({
      type: 'user',
      timestamp: todayAt(),
      message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] }
    })
    expect(scanTranscript([said, result, result].join('\n')).habit.turns).toBe(1)
  })

  // ★★ 这几条正则宁可漏判也不能错判 —— 数字会变成一句「你有 N 次…」,冤枉一次这块就再没人信。
  it('只把整条命令就是搜索的算进来,管道里的 grep 不算', () => {
    const h = (cmd: string): number => scanTranscript(assistantWithTools('m', [bash('t', cmd)])).habit.shellGrep
    expect(h('grep -rn foo src/')).toBe(1)
    expect(h('rg --files | head')).toBe(1) // 整条命令就是在找东西(该走 Glob),后面接管道不改变这点
    expect(h('ls -la | grep foo')).toBe(0) // grep 只是管道里的一环 —— 不算
    expect(h('npm test')).toBe(0)
  })

  it('只把确凿的改文件算进来,heredoc 和只读的 sed 不算', () => {
    const h = (cmd: string): number => scanTranscript(assistantWithTools('m', [bash('t', cmd)])).habit.shellEditSrc
    expect(h("sed -i '' 's/a/b/' src/x.ts")).toBe(1)
    expect(h("perl -pi -e 's/a/b/' src/x.ts")).toBe(1)
    expect(h('echo "hi" > src/x.ts')).toBe(1)
    // 只是读一读的 sed / 跑段临时脚本的 heredoc —— 都不是在改文件。
    expect(h("sed -n '1,20p' src/x.ts")).toBe(0)
    expect(h('python3 <<EOF\nprint(1)\nEOF')).toBe(0)
    expect(h('cat src/x.ts | head')).toBe(0)
  })

  it('数同一个文件被重复读的多余次数', () => {
    const read = (tid: string, p: string): unknown => ({ type: 'tool_use', id: tid, name: 'Read', input: { file_path: p } })
    const { habit } = scanTranscript(
      [
        assistantWithTools('m1', [read('r1', '/a.ts')]),
        assistantWithTools('m2', [read('r2', '/a.ts')]),
        assistantWithTools('m3', [read('r3', '/a.ts')]),
        assistantWithTools('m4', [read('r4', '/b.ts')])
      ].join('\n')
    )
    expect(habit.readTool).toBe(4)
    expect(habit.rereads).toBe(2) // a.ts 读了 3 次 = 多余 2 次;b.ts 读 1 次不算
  })

  it('工具报错能归到是哪个工具错的', () => {
    const edit = { type: 'tool_use', id: 'e1', name: 'Edit', input: {} }
    const err = JSON.stringify({
      type: 'user',
      timestamp: todayAt(),
      message: { content: [{ type: 'tool_result', tool_use_id: 'e1', is_error: true }] }
    })
    const { habit } = scanTranscript([assistantWithTools('m1', [edit]), err].join('\n'))
    expect(habit.toolErrors).toBe(1)
    expect(habit.errEdit).toBe(1)
    expect(habit.errBash).toBe(0)
  })

  it('认出 compact 和 api_error(靠结构化标记,不猜文本)', () => {
    const lines = [
      JSON.stringify({ type: 'system', subtype: 'compact_boundary', timestamp: todayAt() }),
      JSON.stringify({ type: 'system', subtype: 'api_error', timestamp: todayAt() }),
      JSON.stringify({ type: 'system', subtype: 'api_error', timestamp: todayAt() }),
      // 用户嘴上说 compact ≠ 真的 compact 过。
      JSON.stringify({ type: 'user', timestamp: todayAt(), message: { content: '要不要 compact 一下' } })
    ]
    const { habit } = scanTranscript(lines.join('\n'))
    expect(habit.compacted).toBe(true)
    expect(habit.apiErrors).toBe(2)
  })
})

describe('computeUsageDetail', () => {
  // ★ 读不到就说读不到 —— 空图和「你没用过」在界面上长得一模一样,这个坑本仓踩过两次。
  it('目录不存在时报 available:false 并给出原因,而不是一份全 0 的数据', async () => {
    const d = await computeUsageDetail('claude-code', join(base, '压根没有这个目录'))
    expect(d.available).toBe(false)
    expect(d.detail).toBeTruthy()
    expect(d.days).toHaveLength(0)
  })

  it('窗口里每一天都在,没跑过的那天是 0 而不是从图上消失', async () => {
    writeSession('-Users-x-proj', 's1', [row({ ts: todayAt(), output: 100 })])
    const d = await computeUsageDetail('claude-code', base)
    expect(d.available).toBe(true)
    expect(d.days).toHaveLength(7)
    // 升序,最后一条是今天
    expect(d.days[6]!.output).toBe(100)
    expect(d.days[0]!.output).toBe(0)
    expect([...d.days].sort((a, b) => a.date.localeCompare(b.date)).map((x) => x.date)).toEqual(d.days.map((x) => x.date))
  })

  // ★ 窗口是 7 天 —— 更早的数据不能混进来,否则「这周用了多少」是错的。
  it('窗口外的旧数据不计入', async () => {
    writeSession('-Users-x-proj', 's1', [row({ ts: daysAgo(30), output: 999_999 }), row({ ts: todayAt(), output: 42 })])
    const d = await computeUsageDetail('claude-code', base)
    expect(d.total.output).toBe(42)
  })

  it('按项目和模型分别汇总,都按等效美元降序', async () => {
    writeSession('-Users-x-big', 'a', [row({ ts: todayAt(), output: 1_000_000 })])
    writeSession('-Users-x-small', 'b', [row({ ts: todayAt(), output: 1000 })])
    writeSession('-Users-x-small', 'c', [row({ ts: todayAt(), model: 'claude-haiku-4-5', output: 500 })])
    const d = await computeUsageDetail('claude-code', base)
    expect(d.projects.map((p) => p.key)).toEqual(['-Users-x-big', '-Users-x-small'])
    expect(d.projects[0]!.usd).toBeGreaterThan(d.projects[1]!.usd)
    expect(d.models.map((m) => m.key)).toEqual(['claude-opus-5', 'claude-haiku-4-5'])
  })

  // ★ 实测本机就有两个末段都叫 `selena` 的项目(工作区那个和秘书后台那个)。都显示成
  //   「selena」的话,排行榜上会出现两行一模一样的名字,谁也说不清哪行是哪个。
  it('末段同名的项目自动往前多带一段消歧', async () => {
    writeSessionAt('-Users-x-workspace-selena', 'a', '/Users/x/workspace/selena', [row({ ts: todayAt(), output: 100 })])
    writeSessionAt('-Users-x-Library-Support-selena', 'b', '/Users/x/Library/Support/selena', [
      row({ ts: todayAt(), output: 50 })
    ])
    const d = await computeUsageDetail('claude-code', base)
    const labels = d.projects.map((p) => p.label)
    expect(new Set(labels).size).toBe(2)
    expect(labels).toContain('workspace/selena')
    expect(labels).toContain('Support/selena')
  })

  // ★★ 用户实际看到的那个 bug:设置页「花在哪个项目」里并排两行一模一样的 `selena`。
  //    成因是注册项目直接定名就不再参与撞名检测 —— 真名 `selena` 和从路径取出的 `selena`
  //    分属两拨,谁也没发现对方。**注册真名必须一起进撞名池**。
  it('注册项目的真名撞上从路径取出的名字时,也要消歧', async () => {
    registered = [{ id: 'p1', name: 'selena', kind: 'opened', dir: '/Users/x/workspace/selena' }]
    writeSessionAt('-Users-x-workspace-selena', 'a', '/Users/x/workspace/selena', [row({ ts: todayAt(), output: 100 })])
    writeSessionAt('-Users-x-other-selena', 'b', '/Users/x/other/selena', [row({ ts: todayAt(), output: 50 })])
    const d = await computeUsageDetail('claude-code', base)
    const labels = d.projects.map((p) => p.label)
    expect(new Set(labels).size).toBe(2)
    expect(labels).toContain('selena') // 注册项目保住自己的真名
    expect(labels).toContain('other/selena') // 撞上的那个让路,往前多带一段
  })

  // Selena 自己的后台会话(告警过滤那类)cwd 落在 userData —— 它不是「一个项目」,
  // 而且它的末段恰好也叫 selena,不特判就是上面那个 bug 的现场。
  it('cwd 落在 userData 的后台会话归到「Selena 后台」', async () => {
    writeSessionAt('-ud-selena', 'bg', userData, [row({ ts: todayAt(), output: 10 })])
    const d = await computeUsageDetail('claude-code', base)
    expect(d.projects[0]!.label).toBe('Selena 后台')
  })

  // 主对话也是经 SDK 起的,日志里的 entrypoint 和后台会话一样是 sdk-ts —— 只能靠启动目录分。
  it('习惯统计只排除 userData 里起的后台会话,项目里的 sdk-ts 对话照算', async () => {
    const said = (cwd: string): string =>
      JSON.stringify({ type: 'user', cwd, entrypoint: 'sdk-ts', timestamp: todayAt(), message: { role: 'user', content: '改一下' } })
    writeSession('-ud-selena', 'bg', [said(userData), row({ ts: todayAt(), output: 10 })])
    writeSession('-Users-x-workspace-selena', 'chat', [said('/Users/x/workspace/selena'), row({ ts: todayAt(), output: 10 })])
    const { habits } = await computeUsageDetail('claude-code', base)
    expect(habits?.sessions).toBe(1)
    expect(habits?.turns).toEqual([1])
    expect(habits?.backgroundSessions).toBe(1)
  })

  // ★ slug 把每个非字母数字都压成 `-`,反解 `ops-mcp` 会得到 `sre/mcp`、末段只剩 `mcp`。
  //   日志里每条消息都带 cwd,拿真路径就没这个问题。
  it('名字取自日志里的真实 cwd —— ops-mcp 不会被拆成 mcp', async () => {
    writeSessionAt('-Users-x-workspace-ops-mcp', 'a', '/Users/x/workspace/ops-mcp', [row({ ts: todayAt(), output: 10 })])
    const d = await computeUsageDetail('claude-code', base)
    expect(d.projects[0]!.label).toBe('ops-mcp')
  })

  it('注册过的项目用它在界面上的真名', async () => {
    registered = [{ id: 'p1', name: 'FuncTree', kind: 'opened', dir: '/Users/x/workspace/functree' }]
    writeSessionAt('-Users-x-workspace-functree', 'a', '/Users/x/workspace/functree', [
      row({ ts: todayAt(), output: 10 })
    ])
    const d = await computeUsageDetail('claude-code', base)
    expect(d.projects[0]!.label).toBe('FuncTree')
  })

  // 残缺日志(一条 cwd 都没读到)才走猜 —— 猜得不准也比没有名字强。
  it('日志里没有 cwd 时退回从目录名猜', async () => {
    writeSession('-Users-x-workspace-thing', 'a', [row({ ts: todayAt(), output: 10 })])
    const d = await computeUsageDetail('claude-code', base)
    expect(d.projects[0]!.label).toBe('thing')
    expect(d.projects[0]!.hint).toBe('~/workspace/thing')
  })

  it('每个项目都带一条路径提示,好让人分清是哪个', async () => {
    writeSessionAt('-Users-x-workspace-selena', 'a', '/Users/x/workspace/selena', [row({ ts: todayAt(), output: 100 })])
    const d = await computeUsageDetail('claude-code', base)
    // 家目录在测试里被 mock 成 userData(不是 /Users/x),所以这里给的是原样的绝对路径。
    expect(d.projects[0]!.hint).toBe('/Users/x/workspace/selena')
  })

  it('三段美元加起来等于总额 —— 堆叠图不能和总数对不上', async () => {
    writeSession('-Users-x-p', 's', [
      row({ ts: todayAt(), input: 123, output: 45_678, cacheRead: 9_876_543, w1h: 54_321 }),
      row({ ts: daysAgo(2), model: 'claude-haiku-4-5', output: 1234, cacheRead: 555_555, w5m: 4321 })
    ])
    const d = await computeUsageDetail('claude-code', base)
    const parts = d.total.usdOutput + d.total.usdCacheWrite + d.total.usdCacheRead
    expect(parts).toBeGreaterThan(0)
    expect(d.total.usd).toBeCloseTo(parts, 6)
    // ★ token 那套字段必须原样活着 —— 美元那套和它同住一个对象,重名过一次(见 CostParts 的注释)。
    expect(d.total.output).toBe(45_678 + 1234)
    expect(d.total.cacheRead).toBe(9_876_543 + 555_555)
  })

  it('缓存省下的钱按各模型单价分别算,且大于 0', async () => {
    writeSession('-Users-x-p', 's', [row({ ts: todayAt(), cacheRead: 1_000_000 })])
    const d = await computeUsageDetail('claude-code', base)
    expect(d.savedUsd).toBeCloseTo(4.5, 6)
  })

  // ★ 价目表里没有的模型:token 照计,钱一分不折,单独记请求数 —— 不拿 Opus 档顶。
  it('价格未知的模型不折钱,但请求和 token 照计', async () => {
    writeSession('-Users-x-p', 's', [
      row({ ts: todayAt(), output: 1_000_000 }),
      row({ ts: todayAt(), model: 'tencent/glm-5', output: 1_000_000 }),
      row({ ts: todayAt(), model: 'tencent/glm-5', output: 1_000_000 })
    ])
    const d = await computeUsageDetail('claude-code', base)
    expect(d.total.requests).toBe(3)
    expect(d.total.unpricedRequests).toBe(2)
    expect(d.total.output).toBe(3_000_000)
    expect(d.total.usd).toBeCloseTo(25, 6)
    const glm = d.models.find((m) => m.key === 'tencent/glm-5')!
    expect(glm.usd).toBe(0)
    expect(glm.unpricedRequests).toBe(2)
    // 价格未知的排在后面(usd 都是 0 时按请求数),不能因为插入顺序跑到前面去。
    expect(d.models.map((m) => m.key)).toEqual(['claude-opus-5', 'tencent/glm-5'])
  })

  // ★ Haiku 5.5 按单次 prompt 长度分档:同一天同一模型的长短两档要分开计价,合进一行就分不开了。
  it('Haiku 5.5 超过 100K 的请求整条按高档算', async () => {
    writeSession('-Users-x-p', 's', [
      // prompt = 1 + 99_999 = 100_000 → 不超过,短档
      row({ ts: todayAt(), model: 'claude-haiku-5-5', input: 1, cacheRead: 99_999, output: 1_000_000 }),
      // prompt = 1 + 100_000 → 超过,长档;缓存写也算进 prompt
      row({ ts: todayAt(), model: 'claude-haiku-5-5', input: 1, cacheRead: 50_000, w1h: 50_000, output: 1_000_000 })
    ])
    const d = await computeUsageDetail('claude-code', base)
    const short = (1 * 0.1 + 99_999 * 0.01) / 1e6 + 0.5
    const long = (1 * 0.5 + 50_000 * 0.05 + 50_000 * 1) / 1e6 + 2.5
    expect(d.total.usd).toBeCloseTo(short + long, 9)
    // 模型排行里两档合成一行(档位是计价细节,不是另一个模型)。
    expect(d.models).toHaveLength(1)
    expect(d.models[0]!.requests).toBe(2)
  })

  it('第二次跑命中缓存,不再重扫任何文件', async () => {
    writeSession('-Users-x-p', 's', [row({ ts: todayAt(), output: 10 })])
    const first = await computeUsageDetail('claude-code', base)
    expect(first.scannedFiles).toBe(1)
    const second = await computeUsageDetail('claude-code', base)
    expect(second.scannedFiles).toBe(0)
    expect(second.total.output).toBe(first.total.output)
  })

  it('文件变了就重扫,数字跟着变', async () => {
    writeSession('-Users-x-p', 's', [row({ ts: todayAt(), output: 10 })])
    await computeUsageDetail('claude-code', base)
    // 改内容 + 推进 mtime(同一毫秒内写两次时 mtime 可能不变,size 变了也足够触发)
    writeSession('-Users-x-p', 's', [row({ ts: todayAt(), output: 10 }), row({ ts: todayAt(), output: 90 })])
    const after = await computeUsageDetail('claude-code', base)
    expect(after.scannedFiles).toBe(1)
    expect(after.total.output).toBe(100)
  })

  it('单个文件读失败不会让整份统计失败', async () => {
    writeSession('-Users-x-ok', 'good', [row({ ts: todayAt(), output: 7 })])
    // 一个名字对但其实是目录的「文件」—— readFile 会失败
    mkdirSync(join(base, '-Users-x-bad', 'broken.jsonl'), { recursive: true })
    const d = await computeUsageDetail('claude-code', base)
    expect(d.available).toBe(true)
    expect(d.total.output).toBe(7)
    // ⚠️ 关键的一条:跳过**必须留下计数**。只断言"没崩"的话,这份账可以少算一半而测试全绿 ——
    // 而界面正是靠这个数才说得出「这份账是偏小的」(见 UsageDetail.unreadableFiles)。
    expect(d.unreadableFiles).toBe(1)
    expect(d.droppedFiles).toBe(0)
  })

  it('一份都不少时两个「少算」计数都是 0 —— 否则界面会白警告一次', async () => {
    writeSession('-Users-x-ok', 'good', [row({ ts: todayAt(), output: 7 })])
    const d = await computeUsageDetail('claude-code', base)
    expect([d.unreadableFiles, d.droppedFiles]).toEqual([0, 0])
  })

  it('上下文分位数有值且单调不减', async () => {
    writeSession('-Users-x-p', 's', [
      row({ ts: todayAt(), cacheRead: 10_000 }),
      row({ ts: todayAt(), cacheRead: 200_000 }),
      row({ ts: todayAt(), cacheRead: 900_000 })
    ])
    const d = await computeUsageDetail('claude-code', base)
    expect(d.context.p50).toBeGreaterThan(0)
    expect(d.context.p50).toBeLessThanOrEqual(d.context.p90)
    expect(d.context.p90).toBeLessThanOrEqual(d.context.p99)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 跨引擎汇总(#13b)
// ─────────────────────────────────────────────────────────────────────────────
//
// 远程项目的 jsonl 在 VM 里,本机 `~/.claude/projects` 下**没有它们任何痕迹**。所以这一组
// 每一条被破掉的表现都一样:一个看起来完全正常、但少了一台机器的数字。
//
// 尤其是「整台引擎读不到」那条:那台机器上每个项目的每一分钱都不在账里,而屏幕上和
// 「那台机器上没花钱」一模一样 —— 它必须变成 `unreachableEngines`,不能只落在日志里。

describe('跨引擎汇总', () => {
  /** 登记一个远程项目,并让它所在的引擎回一份现成的摘要。 */
  const vmProject = (harness: string, dir: string): void => {
    registered.push({ id: `p-${dir}`, name: dir.split('/').pop()!, kind: 'local', dir })
    remoteOf = (d) => (d === dir ? harness : null)
  }
  /** VM 里那份 jsonl 的绝对路径(控制面只把它当缓存键,不拿去读文件)。 */
  const vmPath = (dir: string, id: string): string =>
    `/home/selena/.claude/projects/${dir.replace(/[^a-zA-Z0-9]/g, '-')}/${id}.jsonl`
  /** 节点侧真算一遍(和线上同一份 `scanTranscript`),再包成 `usage.scan` 的回包。 */
  const digestOf = (cwd: string, lines: string[]): unknown => scanTranscript([cwdLine(cwd), ...lines].join('\n'))

  it('★ 远程引擎报回来的摘要直接入账,项目行上写明是哪台引擎', async () => {
    vmProject('colima', '/home/selena/work/dune')
    scanReply = () => ({
      ok: true,
      value: {
        files: [
          {
            path: vmPath('/home/selena/work/dune', 's-1'),
            mtimeMs: Date.now(),
            size: 100,
            digest: digestOf('/home/selena/work/dune', [row({ ts: todayAt(), output: 100 })])
          }
        ],
        dropped: 0,
        unreadable: 0
      }
    })
    const d = await computeUsageDetail('claude-code', base)
    expect(d.available).toBe(true)
    expect(d.total.output).toBe(100)
    expect(d.scannedFiles).toBe(1)
    expect(d.projects).toHaveLength(1)
    // 不写引擎名的话,排行榜上会有一行指着一个本机根本不存在的目录(而 `~` 缩写还让它像本机的)。
    expect(d.projects[0]!.hint).toContain('节点 colima')
    expect(d.unreachableEngines).toBeUndefined()
    expect(d.habits).toMatchObject({ sessions: 1, backgroundSessions: 0 }) // 虚拟机里的对话也是人在聊
  })

  it('★ 本机和远程有同名 slug 时算两行 —— 缓存键和分组键都得带引擎前缀', async () => {
    // 不带前缀的表现最阴:两边互相覆盖,"两台引擎的账加起来只有一台的量",少的那半没有痕迹。
    const dir = '/home/selena/work/dune'
    const slug = dir.replace(/[^a-zA-Z0-9]/g, '-')
    writeSessionAt(slug, 'local-1', dir, [row({ ts: todayAt(), output: 7 })])
    vmProject('colima', dir)
    scanReply = () => ({
      ok: true,
      value: {
        files: [
          {
            path: vmPath(dir, 's-1'),
            mtimeMs: Date.now(),
            size: 100,
            digest: digestOf(dir, [row({ ts: todayAt(), output: 100 })])
          }
        ],
        dropped: 0,
        unreadable: 0
      }
    })
    const d = await computeUsageDetail('claude-code', base)
    expect(d.total.output).toBe(107)
    expect(d.projects).toHaveLength(2)
    expect(d.projects.filter((p) => p.hint?.includes('节点 colima'))).toHaveLength(1)
    // 界面上不许出现 `colima:-home-selena-work-dune` 这种东西(前缀是内部键,不是名字)。
    expect(d.projects.every((p) => !p.label.includes('colima:'))).toBe(true)
  })

  it('★ 整台引擎读不到 ⇒ 进 unreachableEngines,而本机那半照样出账', async () => {
    writeSessionAt('-Users-x-p', 'local-1', '/Users/x/p', [row({ ts: todayAt(), output: 7 })])
    vmProject('colima', '/home/selena/work/dune')
    scanReply = () => ({ ok: false }) // 不通 / 节点旧 / 被拒 / 形状不对,对这份账是同一件事
    const d = await computeUsageDetail('claude-code', base)
    expect(d.available).toBe(true)
    expect(d.total.output).toBe(7)
    // 只在日志里说一声是不够的:界面必须亮出来,否则"少了一整台"和"那台没花钱"没法区分。
    expect(d.unreachableEngines).toEqual(['colima'])
  })

  it('同一台引擎上两个项目都读不到,引擎名只报一次', async () => {
    registered.push({ id: 'a', name: 'a', kind: 'local', dir: '/home/selena/a' })
    registered.push({ id: 'b', name: 'b', kind: 'local', dir: '/home/selena/b' })
    remoteOf = () => 'colima'
    const d = await computeUsageDetail('claude-code', base)
    expect(d.unreachableEngines).toEqual(['colima'])
  })

  it('★ 本机一份都没有 + 引擎也读不到 ⇒ 两句话分开说,别让人去找一个不存在的本机目录', async () => {
    vmProject('colima', '/home/selena/work/dune')
    const d = await computeUsageDetail('claude-code', join(base, '压根没有这个目录'))
    expect(d.available).toBe(false)
    expect(d.detail).toContain('节点「colima」')
    expect(d.unreachableEngines).toEqual(['colima'])
  })

  it('★ 节点侧那两种偏小(超上限、读不了)并进本机同两个计数', async () => {
    writeSessionAt('-Users-x-p', 'local-1', '/Users/x/p', [row({ ts: todayAt(), output: 7 })])
    vmProject('colima', '/home/selena/work/dune')
    scanReply = () => ({ ok: true, value: { files: [], dropped: 3, unreadable: 2 } })
    const d = await computeUsageDetail('claude-code', base)
    // 屏幕上只该有一句「这份账偏小了多少」,不该分本机/远程两套说法。
    expect(d.droppedFiles).toBe(3)
    expect(d.unreadableFiles).toBe(2)
  })

  it('★ 节点说「这份没变」但本机缓存里没有它 ⇒ 算读不到,不静默跳过', async () => {
    // 只可能是节点没照 `known` 说的办(或两边缓存不同步)。静默跳过的话那一份的钱凭空消失。
    vmProject('colima', '/home/selena/work/dune')
    scanReply = () => ({
      ok: true,
      value: {
        files: [{ path: vmPath('/home/selena/work/dune', 's-1'), mtimeMs: Date.now(), size: 100, digest: null }],
        dropped: 0,
        unreadable: 0
      }
    })
    const warned: string[] = []
    vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => {
      warned.push(a.map(String).join(' '))
    })
    const d = await computeUsageDetail('claude-code', base)
    expect(d.unreadableFiles).toBe(1)
    expect(warned.join('\n')).toContain('节点说这份没变')
    vi.restoreAllMocks()
  })

  it('★ 第二轮的 known 是从缓存算的,而且**摘掉了引擎前缀**(VM 里那侧只认它自己的路径)', async () => {
    const dir = '/home/selena/work/dune'
    const p = vmPath(dir, 's-1')
    // mtime 必须落在窗口内 —— 窗口外的那份连缓存都不进(见上一条),第二轮自然也不会出现在 known 里。
    const mt = Date.now()
    scanReply = () => ({
      ok: true,
      value: {
        files: [{ path: p, mtimeMs: mt, size: 100, digest: digestOf(dir, [row({ ts: todayAt(), output: 100 })]) }],
        dropped: 0,
        unreadable: 0
      }
    })
    vmProject('colima', dir)
    await computeUsageDetail('claude-code', base)
    expect(asked[0]!.req.known).toEqual({}) // 第一轮:缓存里什么都没有
    await computeUsageDetail('claude-code', base)
    // 前缀带过去的话那侧一条都匹配不上 ⇒ 每次刷新都重扫,界面上只是"慢一点",没人看得出来。
    expect(asked[1]!.req.known).toEqual({ [p]: `${mt}:100` })
    expect(asked[1]!.h).toBe('colima')
  })

  it('★ 远程日志里一条 cwd 都没有时,退回猜名字 —— 但不许把内部前缀 `colima:` 露到界面上', async () => {
    const dir = '/home/selena/work/dune'
    vmProject('colima', dir)
    scanReply = () => ({
      ok: true,
      value: {
        // 没有 cwdLine —— 真实世界里是一份被截断/只剩计费行的残缺日志。
        files: [
          {
            path: vmPath(dir, 's-1'),
            mtimeMs: Date.now(),
            size: 100,
            digest: scanTranscript(row({ ts: todayAt(), output: 100 }))
          }
        ],
        dropped: 0,
        unreadable: 0
      }
    })
    const d = await computeUsageDetail('claude-code', base)
    expect(d.projects).toHaveLength(1)
    // `colima:-home-selena-work-dune` 这种东西一旦出现在名字或路径提示里,用户看到的是一条
    // 既不像项目名也不像路径的字符串 —— 而它是内部缓存键。
    expect(d.projects[0]!.label).not.toContain('colima:')
    expect(d.projects[0]!.hint).not.toContain('colima:')
    expect(d.projects[0]!.hint).toContain('节点 colima')
  })

  it('远程那批也吃 7 天窗口(mtime 太老的一份连缓存都不进)', async () => {
    const dir = '/home/selena/work/dune'
    vmProject('colima', dir)
    scanReply = () => ({
      ok: true,
      value: {
        files: [
          {
            path: vmPath(dir, 'old'),
            mtimeMs: Date.now() - 40 * 86_400_000,
            size: 100,
            digest: digestOf(dir, [row({ ts: daysAgo(40), output: 999_999 })])
          },
          {
            path: vmPath(dir, 'new'),
            mtimeMs: Date.now(),
            size: 100,
            digest: digestOf(dir, [row({ ts: todayAt(), output: 42 })])
          }
        ],
        dropped: 0,
        unreadable: 0
      }
    })
    const d = await computeUsageDetail('claude-code', base)
    expect(d.total.output).toBe(42)
    expect(d.scannedFiles).toBe(1)
  })

  describe('同一台 VM 上还有一条 Codex 记录', () => {
    const dir = '/home/selena/work/dune'
    const mt = Date.now()
    const oneFile = (): void => {
      scanReply = (_h, req) => {
        const p = vmPath(dir, 's-1')
        const fresh = (req.known as Record<string, string>)[p] === `${mt}:100`
        const digest = fresh ? null : digestOf(dir, [row({ ts: todayAt(), output: 100 })])
        return { ok: true, value: { files: [{ path: p, mtimeMs: mt, size: 100, digest }], dropped: 0, unreadable: 0 } }
      }
    }
    beforeEach(() => registerCodexOnVm())
    afterEach(() => hs.deleteHarness(CX_VM))

    it('★ 同一个目录在两条记录下各登记过:只问一遍、只算一遍', async () => {
      registered = ['colima', CX_VM].map((harnessId) => ({ id: harnessId, name: 'dune', kind: 'opened', dir, harnessId }))
      remoteOf = () => 'colima'
      oneFile()
      const d = await computeUsageDetail('claude-code', base)
      expect(asked).toHaveLength(1)
      expect(d.total.output).toBe(100)
      expect(d.projects).toHaveLength(1)
    })

    it('★ 项目换到同机的 Codex 之后:之前 Claude Code 花的还在账里,缓存照样命中,仍拿 Claude Code 那条去问', async () => {
      registered = [{ id: 'a', name: 'dune', kind: 'opened', dir, harnessId: 'colima' }]
      remoteOf = () => 'colima'
      oneFile()
      await computeUsageDetail('claude-code', base)
      registered = [{ id: 'a', name: 'dune', kind: 'opened', dir, harnessId: CX_VM }]
      const d = await computeUsageDetail('claude-code', base)
      expect(d.total.output).toBe(100)
      expect(d.scannedFiles).toBe(0)
      expect(asked.map((a) => a.h)).toEqual(['colima', 'colima'])
      expect(d.projects[0]!.hint).toContain('节点 colima')
    })
  })

  it('全在本机时一条 RPC 都不发(别让本机用户为这个功能付一次超时)', async () => {
    registered.push({ id: 'a', name: 'a', kind: 'local', dir: '/Users/x/p' })
    writeSessionAt('-Users-x-p', 'local-1', '/Users/x/p', [row({ ts: todayAt(), output: 7 })])
    const d = await computeUsageDetail('claude-code', base)
    expect(asked).toEqual([])
    expect(d.unreachableEngines).toBeUndefined()
  })
})

// ── Codex ─────────────────────────────────────────────────────────────────────
// 行的形状照抄 12-23 的真实 rollout(codex 0.180)。
const cx = {
  record: () => JSON.stringify({ timestamp: todayAt(), type: 'token_usage_record', payload: { response_id: 'r', model: 'gpt-6-sol', usage: {} } }),
  meta: (cwd: string) => JSON.stringify({ timestamp: todayAt(), type: 'session_meta', payload: { id: 't', cwd, originator: 'selena', model_provider: 'openai' } }),
  turn: (model: string, cwd = '/Users/x/p') => JSON.stringify({ timestamp: todayAt(), type: 'turn_context', payload: { cwd, model, effort: 'high' } }),
  tokens: (last: { input: number; cached?: number; write?: number; output: number; reasoning?: number }, total: number = last.input + last.output, ts = todayAt()) =>
    JSON.stringify({
      timestamp: ts,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { total_tokens: total },
          last_token_usage: {
            input_tokens: last.input,
            cached_input_tokens: last.cached ?? 0,
            cache_write_input_tokens: last.write ?? 0,
            output_tokens: last.output,
            reasoning_output_tokens: last.reasoning ?? 0,
            total_tokens: last.input + last.output
          }
        },
        rate_limits: null
      }
    })
}

describe('scanCodexRollout', () => {
  it('输入要减掉缓存命中和缓存写;推理已经在输出里,不再加一遍', () => {
    const d = scanCodexRollout([cx.meta('/Users/x/p'), cx.turn('gpt-6.2-sol'), cx.tokens({ input: 1000, cached: 700, write: 200, output: 50, reasoning: 30 })].join('\n'))
    expect(d.cwd).toBe('/Users/x/p')
    expect(d.rows).toHaveLength(1)
    expect(d.rows[0]).toMatchObject({ model: 'gpt-6.2-sol', input: 100, cacheRead: 700, cacheWrite5m: 200, cacheWrite1h: 0, output: 50, requests: 1 })
  })

  it('累计没变的那条是重复播报,只算一次;info 为 null 的只报限额,不算请求', () => {
    const one = cx.tokens({ input: 10, output: 5 }, 15)
    const nullInfo = JSON.stringify({ timestamp: todayAt(), type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: {} } })
    const d = scanCodexRollout([cx.turn('gpt-6-sol'), nullInfo, one, one, cx.tokens({ input: 10, output: 5 }, 30)].join('\n'))
    expect(d.rows[0]).toMatchObject({ input: 20, output: 10, requests: 2 })
  })

  it('回退后立刻被打断的那份文件:开头原样重播的上一次用量不算请求,之后真发的照算', () => {
    const replay = cx.tokens({ input: 9000, output: 207 }, 18_307)
    expect(scanCodexRollout([cx.meta('/p'), cx.turn('gpt-6-sol'), replay].join('\n')).rows).toEqual([])
    const d = scanCodexRollout([cx.turn('gpt-6-sol'), replay, cx.record(), cx.tokens({ input: 100, output: 1 }, 18_408)].join('\n'))
    expect(d.rows[0]).toMatchObject({ input: 100, output: 1, requests: 1 })
  })

  it('回退 / 分叉后真发了请求:累计虽是接着旧的算,有 token_usage_record 就是真的', () => {
    const d = scanCodexRollout([cx.turn('gpt-6-sol'), cx.record(), cx.tokens({ input: 100, output: 1 }, 18_408)].join('\n'))
    expect(d.rows[0]).toMatchObject({ input: 100, requests: 1 })
  })

  it('中途换模型,后面的请求记在新模型头上;一条 turn_context 都没有时不留空名字', () => {
    const d = scanCodexRollout([cx.tokens({ input: 1, output: 1 }, 2), cx.turn('gpt-6-sol'), cx.tokens({ input: 1, output: 1 }, 4), cx.turn('gpt-6-luna'), cx.tokens({ input: 1, output: 1 }, 6)].join('\n'))
    expect(d.rows.map((r) => r.model)).toEqual(['未记录模型', 'gpt-6-sol', 'gpt-6-luna'])
  })

  it('分叉会话开头抄了父会话的 session_meta:归属取第一条(自己的)', () => {
    expect(scanCodexRollout([cx.meta('/mine'), cx.meta('/parent')].join('\n')).cwd).toBe('/mine')
  })

  it('超过 272,000 的那次请求单独成一行(整条按长档计价),正好 272,000 不算超', () => {
    const d = scanCodexRollout([cx.turn('gpt-6.2-sol'), cx.tokens({ input: 272_000, cached: 271_000, output: 1 }), cx.tokens({ input: 272_001, cached: 271_000, output: 1 }, 544_003)].join('\n'))
    expect(d.rows.map((r) => r.longPrompt === true)).toEqual([false, true])
  })

  it('正文里出现 token_count 字样、半截行、形状不对的行都不会算进来', () => {
    const talk = JSON.stringify({ timestamp: todayAt(), type: 'response_item', payload: { type: 'message', content: 'grep "token_count" 和 "turn_context"' } })
    expect(scanCodexRollout([talk, '{"type":"event_msg","payload":{"type":"token_count"', 'null "token_count"', cx.turn('gpt-6-sol')].join('\n')).rows).toEqual([])
  })
})

describe('computeUsageDetail(codex)', () => {
  const write = (rel: string, lines: string[]): void => {
    mkdirSync(join(base, rel, '..'), { recursive: true })
    writeFileSync(join(base, rel), lines.join('\n'))
  }

  it('按日期分层的 sessions 和 archived_sessions 都读到;按启动目录分组;不给习惯统计', async () => {
    registered = [{ id: 'p', name: '我的项目', kind: 'workspace', dir: '/Users/x/p' }]
    write('sessions/2026/12/23/rollout-a.jsonl', [cx.meta('/Users/x/p'), cx.turn('gpt-6.2-sol'), cx.tokens({ input: 1_000_000, output: 0 })])
    write('archived_sessions/rollout-b.jsonl', [cx.meta('/Users/x/other'), cx.turn('gpt-6.2-sol'), cx.tokens({ input: 100, output: 0 })])
    write('sessions/2026/12/23/rollout-c.jsonl', [cx.turn('gpt-6.2-sol'), cx.tokens({ input: 10, output: 0 })])
    const d = await computeUsageDetail('codex', base)
    expect(d.source).toBe('codex')
    expect(d.logsDir).toBe(base)
    expect(d.projects.map((p) => p.label)).toEqual(['我的项目', 'other', '未记录目录'])
    expect(d.projects[2]!.hint).toBe('日志里没记启动目录')
    // 1M 输入过了长档门槛:$4/M。
    expect(d.projects[0]!.usd).toBeCloseTo(4, 9)
    expect(d.habits).toBeUndefined()
  })

  it('两个来源各有各的缓存:轮流算不会互相清掉', async () => {
    writeSession('-Users-x-p', 's', [row({ ts: todayAt(), output: 10 })])
    write('sessions/2026/12/23/rollout-a.jsonl', [cx.meta('/Users/x/p'), cx.turn('gpt-6-sol'), cx.tokens({ input: 1, output: 1 }, 2)])
    await computeUsageDetail('claude-code', base)
    await computeUsageDetail('codex', base)
    resetLedgerCacheForTests() // 只剩盘上那两份
    expect((await computeUsageDetail('claude-code', base)).scannedFiles).toBe(0)
    expect((await computeUsageDetail('codex', base)).scannedFiles).toBe(0)
  })

  it('没有日志时说的是 Codex 和它自己的目录;那台 VM 上没登记过 Codex 就不去问', async () => {
    registered = [{ id: 'v', name: 'vm', kind: 'workspace', dir: '/home/selena/work/dune' }]
    remoteOf = () => 'colima'
    const d = await computeUsageDetail('codex', base)
    expect(d.available).toBe(false)
    expect(d.detail).toContain('Codex')
    expect(d.detail).toContain(base)
    expect(d.unreachableEngines).toBeUndefined()
    expect(asked).toHaveLength(0)
  })

  describe('VM 上的 Codex', () => {
    const DUNE = '/home/selena/work/dune'
    const SAND = '/home/selena/work/sand'
    const mt = Date.now()
    const rollout = (name: string): string => `/home/selena/.codex/sessions/2026/12/23/${name}.jsonl`
    const digestOfCodex = (cwd: string, input: number): unknown =>
      scanCodexRollout([cx.meta(cwd), cx.turn('gpt-6-sol'), cx.tokens({ input, output: 0 })].join('\n'))
    /** 节点上的两份日志,各在一个项目里。照 `known` 说的办:对得上的回 null。 */
    const twoFiles = (): void => {
      const all = [
        { path: rollout('a'), size: 1, cwd: DUNE, input: 100 },
        { path: rollout('b'), size: 2, cwd: SAND, input: 30 }
      ]
      scanReply = (_h, req) => ({
        ok: true,
        value: {
          files: all.map((f) => ({
            path: f.path,
            mtimeMs: mt,
            size: f.size,
            digest: (req.known as Record<string, string>)[f.path] === `${mt}:${f.size}` ? null : digestOfCodex(f.cwd, f.input)
          })),
          dropped: 0,
          unreadable: 0
        }
      })
    }

    beforeEach(() => {
      registerCodexOnVm()
      // 两个项目绑在同机的两条记录上:一个已经换到 Codex,一个还在用 Claude Code。
      registered = [
        { id: 'd', name: '沙丘', kind: 'opened', dir: DUNE, harnessId: CX_VM },
        { id: 's', name: '沙子', kind: 'opened', dir: SAND, harnessId: 'colima' }
      ]
      remoteOf = () => 'colima'
    })
    afterEach(() => hs.deleteHarness(CX_VM))

    it('★★ 计入总数,按日志里的启动目录归到项目;一台机器只问一次', async () => {
      write('sessions/2026/12/23/rollout-l.jsonl', [cx.meta('/Users/x/p'), cx.turn('gpt-6-sol'), cx.tokens({ input: 7, output: 0 })])
      twoFiles()
      const d = await computeUsageDetail('codex', base)
      expect(asked).toHaveLength(1)
      expect(asked[0]).toMatchObject({ h: CX_VM, req: { op: 'usage.scanCodex', known: {} } })
      expect(d.total.input).toBe(137)
      expect(d.projects.map((p) => `${p.label} ${p.input}`)).toEqual(['沙丘 100', '沙子 30', 'p 7'])
      expect(d.projects[0]!.hint).toContain(`节点 ${CX_VM}`)
      expect(d.projects[2]!.hint).not.toContain('节点')
      expect(d.unreachableEngines).toBeUndefined()
    })

    it('★ 第二次:带上 VM 里的裸路径说「我有这些」,节点不重扫,数字和归属都不变', async () => {
      twoFiles()
      const first = await computeUsageDetail('codex', base)
      const again = await computeUsageDetail('codex', base)
      expect(asked[1]!.req.known).toEqual({ [rollout('a')]: `${mt}:1`, [rollout('b')]: `${mt}:2` })
      expect(again.scannedFiles).toBe(0)
      expect(again.unreadableFiles).toBe(0)
      expect(again.projects.map((p) => [p.label, p.input])).toEqual(first.projects.map((p) => [p.label, p.input]))
    })

    it('★★ 节点太旧、不认识这个 op:报成读不到,本机那半照样出账 —— 不能看着像「VM 上没花钱」', async () => {
      write('sessions/2026/12/23/rollout-l.jsonl', [cx.meta('/Users/x/p'), cx.turn('gpt-6-sol'), cx.tokens({ input: 7, output: 0 })])
      scanReply = () => ({ ok: false, failure: { kind: 'stale-node', reason: '不认识的 op:usage.scanCodex' } })
      const d = await computeUsageDetail('codex', base)
      expect(d.total.input).toBe(7)
      expect(d.unreachableEngines).toEqual([CX_VM])
    })

    it('节点那侧少算的份数也并进来', async () => {
      scanReply = () => ({ ok: true, value: { files: [], dropped: 3, unreadable: 2 } })
      write('sessions/2026/12/23/rollout-l.jsonl', [cx.meta('/Users/x/p'), cx.turn('gpt-6-sol'), cx.tokens({ input: 7, output: 0 })])
      const d = await computeUsageDetail('codex', base)
      expect([d.droppedFiles, d.unreadableFiles]).toEqual([3, 2])
    })
  })
})

describe('computeUsageDetail(cursor)', () => {
  const log = (model: string, input: number): string =>
    [{ t: 'user', turn: 't', at: Date.now(), text: 'x', model }, { t: 'up', turn: 't', at: Date.now(), u: { type: 'model-call-completed', usage: { inputTokens: input, outputTokens: 1 } } }].map((l) => JSON.stringify(l)).join('\n')
  const write = (id: string, cwd: string | null, text: string): void => {
    mkdirSync(join(base, id), { recursive: true })
    writeFileSync(join(base, id, 'log.ndjson'), text)
    if (cwd) writeFileSync(join(base, id, 'meta.json'), JSON.stringify({ cwd }))
  }

  it('★ 读 Selena 自己记的那份,按旁边记的目录归到项目;第二次走缓存,归属不丢', async () => {
    registered = [{ id: 'p', name: '我的项目', kind: 'workspace', dir: '/Users/x/p' }]
    write('agent-a', '/Users/x/p', log('gpt-6-sol', 1000))
    write('agent-b', null, log('composer-2', 5))
    mkdirSync(join(base, 'agent-empty')) // 开了会话还没说过话
    const first = await computeUsageDetail('cursor', base)
    expect(first).toMatchObject({ source: 'cursor', logsDir: base, scannedFiles: 2, unreadableFiles: 0 })
    expect(first.projects.map((p) => [p.label, p.input])).toEqual([['我的项目', 1000], ['未记录目录', 5]])
    expect(first.habits).toBeUndefined()
    resetLedgerCacheForTests()
    const again = await computeUsageDetail('cursor', base)
    expect(again.scannedFiles).toBe(0)
    expect(again.projects.map((p) => [p.label, p.input])).toEqual([['我的项目', 1000], ['未记录目录', 5]])
  })

  it('认得的模型照官方单价算,Grok Build 自己的模型说价格未知,不估', async () => {
    write('agent-a', '/p', log('gpt-6-sol', 1000))
    write('agent-b', '/p', log('composer-2', 1000))
    const by = new Map((await computeUsageDetail('cursor', base)).models.map((m) => [m.key, m]))
    expect(by.get('gpt-6-sol')!.usd).toBeGreaterThan(0)
    expect(by.get('composer-2')).toMatchObject({ usd: 0, unpricedRequests: 1 })
  })

  it('一份日志都没有:说清读的是哪儿;没登记过 Grok Build 的机器不去问', async () => {
    registered = [{ id: 'v', name: 'vm', kind: 'workspace', dir: '/home/selena/work/dune' }]
    remoteOf = () => 'colima'
    const d = await computeUsageDetail('cursor', base)
    expect(d.available).toBe(false)
    expect(d.detail).toContain(base)
    expect(asked).toEqual([])
  })

  it('★ VM 上登记过 Grok Build 就去问一次,问的是 usage.scanCursor', async () => {
    const vm = 'cu-vm'
    // 引擎表还没翻开时登记不了;这里要验的是登记之后。
    const real = { ...ENGINES.cursor }
    Object.assign(ENGINES.cursor, { implemented: true, remote: true })
    expect(hs.createHarness({ id: vm, name: 'VM 上的 Grok Build', runtime: 'cursor', location: 'remote', transport: { ...hs.harnessRecord('colima')!.transport! } })).toMatchObject({ ok: true })
    try {
      const dir = '/home/selena/work/dune'
      registered = [{ id: 'd', name: '沙丘', kind: 'opened', dir, harnessId: vm }]
      remoteOf = () => 'colima'
      scanReply = () => ({ ok: true, value: { files: [{ path: '/home/selena/.selena/cursor/store/agent-1/log.ndjson', mtimeMs: Date.now(), size: 1, digest: { ...scanCursorLog(log('gpt-6-sol', 70)), cwd: dir } }], dropped: 0, unreadable: 0 } })
      const d = await computeUsageDetail('cursor', base)
      expect(asked.map((a) => a.req['op'])).toEqual(['usage.scanCursor'])
      expect(d.projects.map((p) => [p.label, p.input])).toEqual([['沙丘', 70]])
    } finally {
      hs.deleteHarness(vm)
      Object.assign(ENGINES.cursor, real)
    }
  })
})
