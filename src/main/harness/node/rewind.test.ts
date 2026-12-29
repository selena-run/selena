// ─────────────────────────────────────────────────────────────────────────────
// 「历史标签里点回退,VM 上的文件真的被还原」—— 节点侧那条瘦 query 的钉子。
// ─────────────────────────────────────────────────────────────────────────────
//
// 被测的是 `node/rewind.ts:rewindDetached`,它是 mac 侧 `agent.ts:rewindResumed` 的第二份实现
// (为什么必须有第二份、为什么不能 import 复用,那份文件的顶注有整段)。这份测的存在理由就是
// **两份实现会漂**:mac 那侧的行为有它自己的测,这侧一行都不被它覆盖。
//
// 三件真正要钉的事,按后果从重到轻:
//
//   ① `dryRun` 原样过去。预览和真回退共用这一个函数、共用一条 RPC op,唯一的区别就是这个布尔
//      有没有变成 `{dryRun:true}` 交给 `rewindFiles`。丢了它 = 用户点"预览一下",VM 上的文件
//      **已经被改回去了**,而界面上只弹出一份"将会改动"的清单。没有任何报错、没有任何区别。
//   ② 永不抛。它的调用点是 `rpc.ts` 的 `case 'sessions.rewind'`,那里直接 `ok(await …)`;一抛
//      异常就变成 `serve.ts` 眼里的"这台引擎连不上",于是"这次回退没成"被说成"引擎挂了"。
//   ③ 检查点那两行在这条路上也必须在。`resume` 出来的会话如果不开
//      `enableFileCheckpointing`,CLI 不认那些 uuid —— 回的是"找不到那个版本",而屏幕上跟
//      "这个版本真的没有快照"长得一模一样。(另一半钉子在 headless-checkpoint.test.ts。)
//
// 打法同这一目录里其余几份:mock 掉 SDK 的 `query`,把它收到的 `options` 和后续 `rewindFiles`
// 的实参扣下来 —— 那是这些字段在真实运行时被使用的唯一入口。
//
// 变异验证(要真跑一遍确认变红):
//   ① `dryRun ? {dryRun:true} : undefined` → 恒 `undefined`(总是真回退)   → 1 红
//   ② 同上 → 恒 `{dryRun:true}`(永远不真回退)                            → 1 红
//   ③ 删掉 `enableFileCheckpointing: true`                                → 1 红
//   ④ 删掉 `extraArgs` 那行                                               → 1 红
//   ⑤ 把 catch 那支改成 `throw err`                                        → 1 红
//   ⑥ `r.error ?? '无法回退到该版本。'` → 只留 `r.error`                     → 1 红
//   ⑦ 删掉 finally 里的 `abortController.abort()`                          → 1 红
//   ⑧ 删掉 `if (!dryRun) return rewindWithFileList(…)` 那一支(B7)          → 1 红

import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Options } from '@anthropic-ai/claude-agent-sdk'

/** query() 收到的 options、rewindFiles 收到的实参、要让 rewindFiles 干什么,都走这一个盒子。 */
const box = vi.hoisted(() => ({
  options: null as unknown,
  args: null as unknown[] | null,
  /** 每一次 rewindFiles 的实参。真回退那一支现在是**两次**:先干跑拿清单、再真回退(B7)。 */
  calls: [] as unknown[][],
  /** 下一次 rewindFiles 的行为:回一份结果(或一个按实参分支的函数),或者抛。 */
  reply: null as unknown,
  throws: null as Error | null
}))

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
        supportedModels: async () => [],
        rewindFiles: async (...args: unknown[]) => {
          box.args = args
          box.calls.push(args)
          if (box.throws) throw box.throws
          return typeof box.reply === 'function' ? (box.reply as (...a: unknown[]) => unknown)(...args) : box.reply
        }
      }
    }
  }
})

import { rewindDetached } from './rewind'

/** 一次调用。`reply` 是让 mock 的 rewindFiles 回的东西(收 unknown —— 要能塞缺字段的形状)。 */
async function run(dryRun: boolean, reply: unknown, throws: Error | null = null) {
  box.options = null
  box.args = null
  box.calls = []
  box.reply = reply
  box.throws = throws
  const out = await rewindDetached({ cwd: '/home/lima/proj', sessionId: 'sess-1', userMessageId: 'msg-7', dryRun })
  return { out, options: box.options as Options, args: box.args }
}

const OK = { canRewind: true, filesChanged: ['a.ts', 'b.ts'], insertions: 3, deletions: 1 }

beforeEach(() => {
  box.throws = null
})

describe('节点侧 rewindDetached —— dryRun 那一格', () => {
  it('★ dryRun:true → rewindFiles 收到 `{dryRun:true}`(预览不许碰文件)', async () => {
    const { args } = await run(true, OK)
    expect(args).toEqual(['msg-7', { dryRun: true }])
  })

  it('★ dryRun:false → 第二个参数**不是** dryRun 的形状(这一支才是真的改文件)', async () => {
    const { args } = await run(false, OK)
    // 断"不含 dryRun:true"而不是死等 `undefined`:将来这里要塞别的 option 也不该让这条假绿。
    expect(args?.[0]).toBe('msg-7')
    expect((args?.[1] as { dryRun?: unknown } | undefined)?.dryRun).not.toBe(true)
  })

  it('两支回的形状一样(RewindPreview),控制面不必按 dryRun 分两种解析', async () => {
    const a = await run(true, OK)
    const b = await run(false, OK)
    expect(a.out).toEqual(b.out)
    expect(a.out).toEqual({ canRewind: true, filesChanged: ['a.ts', 'b.ts'], insertions: 3, deletions: 1 })
  })
})

describe('节点侧 rewindDetached —— 真回退也要回得出清单(B7)', () => {
  it('★ 非 dryRun:**先干跑拿清单、再真回退** —— 顺序反了就永远回「还原了 0 个文件」', async () => {
    // SDK 实测:非 dryRun 的回包里没有 filesChanged,只有 `{dryRun:true}` 那一支有。
    const { out } = await run(false, (_id: string, opt?: { dryRun?: boolean }) =>
      opt?.dryRun ? { canRewind: true, filesChanged: ['a.ts', 'b.ts'], insertions: 3, deletions: 1 } : { canRewind: true }
    )
    expect(box.calls.map((c) => (c[1] as { dryRun?: boolean } | undefined)?.dryRun === true)).toEqual([true, false])
    expect(out).toEqual({ canRewind: true, filesChanged: ['a.ts', 'b.ts'], insertions: 3, deletions: 1 })
  })

  it('dryRun 那一支仍然只打一次请求(预览别白算两遍 diff)', async () => {
    await run(true, OK)
    expect(box.calls.length).toBe(1)
  })
})

describe('节点侧 rewindDetached —— 那条瘦 query 的 options', () => {
  it('cwd / resume 原样交给 SDK —— CLI 靠 cwd 算项目 slug 去找那份 jsonl', async () => {
    const { options } = await run(true, OK)
    expect({ cwd: options.cwd, resume: options.resume }).toEqual({ cwd: '/home/lima/proj', resume: 'sess-1' })
  })

  it('★ 检查点那两行在 —— 少了 CLI 不认 rewindUuid,回的是"找不到那个版本"', async () => {
    const { options } = await run(true, OK)
    expect({
      checkpointing: options.enableFileCheckpointing,
      replay: Object.prototype.hasOwnProperty.call(options.extraArgs ?? {}, 'replay-user-messages')
    }).toEqual({ checkpointing: true, replay: true })
  })

  it('盘上的设置和 MCP 配置一律不吃(settingSources 空 + strictMcpConfig)', async () => {
    const { options } = await run(true, OK)
    expect({ sources: options.settingSources, strict: options.strictMcpConfig }).toEqual({ sources: [], strict: true })
  })

  it('用完就 abort —— 这个 CLI 子进程不该活过这一次调用', async () => {
    const { options } = await run(true, OK)
    expect(options.abortController?.signal.aborted).toBe(true)
  })
})

describe('节点侧 rewindDetached —— 失败一律变成返回值,永不抛', () => {
  it('★ rewindFiles 抛了 → 回 canRewind:false + 一句人话(不是把异常扔给 rpc.ts)', async () => {
    const { out } = await run(false, null, new Error('spawn ENOENT'))
    expect(out.canRewind).toBe(false)
    expect(typeof out.error).toBe('string')
    expect(out.error).toBeTruthy()
    expect(out).toMatchObject({ filesChanged: [], insertions: 0, deletions: 0 })
  })

  it('★ CLI 说不能回退但没给理由 → 补一句兜底文案(不能让界面显示 undefined)', async () => {
    const { out } = await run(false, { canRewind: false })
    expect(out).toEqual({ canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: '无法回退到该版本。' })
  })

  it('CLI 给了理由就用它的', async () => {
    const { out } = await run(false, { canRewind: false, error: '该消息之前没有文件快照。' })
    expect(out.error).toBe('该消息之前没有文件快照。')
  })

  it('成功那一支**不带** error 键 —— 控制面用它有没有来判成败的话不能被污染', async () => {
    const { out } = await run(false, OK)
    expect('error' in out).toBe(false)
  })

  it('缺字段的回包补成 0 / [](SDK 那几个字段都是 optional)', async () => {
    const { out } = await run(true, { canRewind: true })
    expect(out).toEqual({ canRewind: true, filesChanged: [], insertions: 0, deletions: 0 })
  })
})
