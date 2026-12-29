// ─────────────────────────────────────────────────────────────────────────────
// 「设置里那个压缩窗口在 VM 里也算数」—— 节点侧的**执行**证明。
// ─────────────────────────────────────────────────────────────────────────────
//
// shared/model-config 那边证的是「设定值怎么夹、触发点怎么换算」;这一份证的是**唯一真正重要的
// 那件事**:那个数已经变成跑在 colima VM 里那段会话的 `Options.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW`。
//
// 为什么必须有这一层:2026-08-26 之前它**根本没过 wire** —— 用户把滑杆拖到 150K,mac 上的会话
// 压在 117K,而远程引擎上的会话压在 ~167K。屏幕上不会有任何异常:设置页显示 150K、记忆条按
// 117K 画分母,只有账单知道真相。这类「静默不生效」抓不到就永远抓不到。
//
// 打法照抄 headless-perms.test.ts:mock 掉 SDK 的 `query`,把它收到的 `options` 扣下来。
// 那是这个 env 在真实运行时被使用的唯一入口,所以断言它等于断言真行为。

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { COMPACT_WINDOW_MIN, DEFAULT_COMPACT_WINDOW } from '../../../shared/model-config'

/** query() 收到的 options 落在这里。vi.hoisted 是为了让 mock 工厂能安全引用它(TDZ)。 */
const box = vi.hoisted(() => ({ options: null as unknown }))

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const real = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()
  return {
    ...real,
    query: ({ options }: { options: unknown }) => {
      box.options = options
      return {
        [Symbol.asyncIterator]: async function* () {},
        interrupt: async () => {},
        setModel: async () => {},
        setPermissionMode: async () => {},
        applyFlagSettings: async () => {},
        supportedModels: async () => []
      }
    }
  }
})

import { createHeadlessSession } from './headless-query-driver'

let CWD = ''
beforeAll(() => {
  CWD = mkdtempSync(join(tmpdir(), 'selena-headless-compact-'))
})
afterAll(() => {
  rmSync(CWD, { recursive: true, force: true })
})

/** 起一段节点会话,回它交给 query() 的 env(没传就是 undefined)。`compactWindow` 收 unknown —— 要能塞垃圾。 */
function envFor(compactWindow?: unknown): NodeJS.ProcessEnv | undefined {
  box.options = null
  const session = createHeadlessSession(
    { cwd: CWD, runId: 'run-1', compactWindow: compactWindow as number | undefined },
    { onEvent: () => {}, requestPermission: async () => ({ behavior: 'deny' }), requestAnswer: async () => ({ kind: 'cancel' }) }
  )
  try {
    return (box.options as Options).env
  } finally {
    session.end()
  }
}

const KEY = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW'

describe('节点侧的 auto-compact 窗口', () => {
  it('控制面给的值 → 变成 env 里的**纯整数**', () => {
    // 纯整数是硬要求:CLI 用 parseInt,'150k' 会变成 150 再被静默抬成 100K
    // (表现为「我明明设了 150K 却在 67K 就压」)。所以断言的是字符串本身,不是数值相等。
    expect(envFor(DEFAULT_COMPACT_WINDOW)?.[KEY]).toBe('150000')
    expect(envFor(300_000)?.[KEY]).toBe('300000')
  })

  it('⚠️ 把 process.env 整份带上 —— 少了它,VM 里的 CLAUDE_CODE_OAUTH_TOKEN / PATH 会被 env 的**替换**语义吃掉', () => {
    // 这条是整个改动里唯一能把一台引擎彻底弄哑的失效模式:SDK 的 env 不是叠加而是替换,而 VM 里
    // 那个 token 和补出来的 PATH 都只存在于节点进程的 env(colima-node.ts 的 buildRemoteNodeCommand)。
    // 症状还会**只在用户把滑杆从 0 拖开之后**出现 —— 归因极难。判据用一个真实存在的键。
    const probe = 'SELENA_COMPACT_ENV_PROBE'
    process.env[probe] = 'kept'
    try {
      const env = envFor(DEFAULT_COMPACT_WINDOW)
      expect(env?.[probe]).toBe('kept')
      expect(env?.['PATH']).toBe(process.env['PATH'])
    } finally {
      delete process.env[probe]
    }
  })

  it('0(滑杆拖到最左)→ **整个 env 键都不出现**,行为逐字节等于这个字段存在之前', () => {
    expect(envFor(0)).toBeUndefined()
  })

  it('字段缺席 / 不是数字 → 不注入,**不是**回落到 150K', () => {
    // coerceCompactWindow(undefined) 是 150K —— 那条默认给的是 mac 上的老存档(升级后该开着功能)。
    // 在 wire 这一侧同一条语义是反的:缺席 = 控制面没表态(老 mac 版本 / 中间层吃掉),此时替用户
    // 拍一个 150K 等于凭空把压缩点提前 50K,而那是会改账单的动作。所以只认 number。
    expect(envFor(undefined)).toBeUndefined()
    expect(envFor('150000')).toBeUndefined()
    expect(envFor(null)).toBeUndefined()
    expect(envFor(Number.NaN)).toBeUndefined()
  })

  it('数字照旧过 coerceCompactWindow 夹取 —— 夹取口径不在节点侧抄第二遍', () => {
    // 低于下限被抬上来(CLI 自己也会抬,但那是静默的;在这儿夹掉才能让设置页的数字 = 实际生效的数字)。
    expect(envFor(1000)?.[KEY]).toBe(String(COMPACT_WINDOW_MIN))
    // 负数不是「小值」而是「关闭」—— 必须落到不注入,不能被夹成下限。
    expect(envFor(-5)).toBeUndefined()
  })
})

// ── 控制面这半 ────────────────────────────────────────────────────────────────
//
// 上面证的是「节点收到了会用」,这一条证的是「控制面会发」。两半都必须在:少了发的那半,
// 上面五条测试全绿而功能整个不存在(2026-08-26 之前就是这个状态)。
//
// 为什么是**源码断言**而不是行为断言:`makeSession` 是 ipc-context 的内部函数,它那侧唯一的
// 现成测试落点(agent-ipc.test.ts)把整个 makeSession 桩掉了 —— 在那儿断言只会断言到桩。
// 要行为断言就得把 electron / model-config / registry 全 mock 一遍,而那套 mock 本身就是
// 下一个会和真代码分叉的东西。打法与 background-window.test.ts 一致(对 src/main 正则点名)。
describe('控制面把这一格填进 SessionConfig', () => {
  const SRC = readFileSync(new URL('../../ipc-context.ts', import.meta.url), 'utf8')

  it('makeSession 里有 compactWindow 那一行,且值来自 resolvedFor({projectId, harnessId})', () => {
    // 判据要点在 `harnessId`/`projectId` 上:写成 `getModelConfig().compactWindow` 也能跑、
    // 今天甚至等价(远程引擎不给节点层编辑器 ⇒ 覆盖恒空),但哪天那个编辑器开了,它就会静默地
    // 只对本机生效 —— 又一次「界面一个数、实际另一个数」。
    // 判据只锁 projectId/harnessId 那两个(理由见上面的注释),后面跟不跟别的字段不是这条要盯的事。
    expect(SRC).toMatch(/const resolved = resolvedFor\(\{ projectId, harnessId\b/)
    expect(SRC).toMatch(/compactWindow:\s*resolved\.compactWindow/)
  })

  it('用的是静态 import,不是 require —— 主进程是 CJS bundle 而 rollup 不解析 require()', () => {
    // 设计文档 记着这个:动态 require 会原样留在产物里指向一个不存在的文件,症状是
    // **主对话第一次提问就闪退**(秘书全程正常,因为它走静态 import)。
    //
    // 判据刻意只有**正面**这一条。反面("整个文件里不许出现 require('./model-config')")试过,
    // 它会被那行**叮嘱不要这么写的注释**自己命中 —— 一条会因为注释措辞而红的守卫,下一个人只会
    // 把它删掉。真正的反面防线在 electron.vite.config.ts 的 noDanglingRequires(核产物,不核源码)。
    expect(SRC).toMatch(/^import \{[^}]*resolvedFor[^}]*\} from '\.\/model-config'$/m)
  })
})
