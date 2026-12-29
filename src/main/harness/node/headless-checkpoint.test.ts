// ─────────────────────────────────────────────────────────────────────────────
// 「VM 项目的对话里,⑃ 分叉那颗按钮真的出现得来」—— 钉的是节点侧那两个 SDK option。
// ─────────────────────────────────────────────────────────────────────────────
//
// 这份测的东西看起来离题(它断言的是两个 Options 字段),但它守的是一条**长得离谱、每一环都
// 静默**的因果链。2026-08-26 落 设计文档 §3.2(远程项目能分叉)时,代码全通、单测全绿、
// 能力矩阵一枚绿勾,而 VM 项目的对话里连那个「⋯」菜单都不出现 —— 就是因为这两行没写:
//
//   enableFileCheckpointing: true            extraArgs: {'replay-user-messages': null}
//            │                                          │
//            │ CLI 往 jsonl 里写                          │ CLI 把每条提问回放成一条
//            │ `file-history-snapshot` 行                 │ 带 uuid 的 user 消息
//            ▼                                          ▼
//   transcript-parse.ts:150                    agent-translate.ts:660 → rewindPoint 事件
//   只给"出现在某条快照行 messageId 上"的            → chat-log.ts:549 挂到最近那条问题气泡上
//   user 行发 rewindUuid(历史标签那条路)              (活标签那条路)
//            └───────────────┬──────────────────────────┘
//                            ▼
//              气泡上有 `rewindUuid`  ←── App.tsx:9272/9737 的门槛
//                            ▼
//                 RewindMenu 出现 = ⑃ / ↩ / ✎ 三颗按钮的**唯一**入口
//
// ⚠️ 两个必须**同时**开:`enableFileCheckpointing` 单开什么都不发(mac 侧 agent.ts:735-741 用真
//    日志验过的结论)。所以下面有一条专门断"两个都在"的用例 —— 少任何一个,链条断在不同的
//    地方、但屏幕上的表现一模一样:按钮没了,没有报错。
//
// ⚠️ 加这两行的时候**不是**为了回退(2026-08-26 那天 `rewind`/`rewindPreview` 在节点侧还直接拒)。
//    ⓘ **2026-08-27 / P2 起回退也真接上了**(那两个方法打 `q.rewindFiles`),于是这两行现在
//      **两条路都撑着**:上面那张图里的"分叉入口",外加回退本身。这份测只钉前者 —— 后者的钉子在
//      `serve.test.ts`(会话方法派发)和 `rewind.test.ts`(历史标签那条 RPC)。
//    如果哪天有人"顺手清理没在用的 option",清掉的是**两格**功能的入口 —— 这份测就是那道闸。
//
// 打法照抄 headless-compact.test.ts:mock 掉 SDK 的 `query`,把它收到的 `options` 扣下来。
// 那是这两个字段在真实运行时被使用的唯一入口,所以断言它等于断言真行为。
//
// 变异验证(要真跑一遍确认变红):
//   ① 删掉 `enableFileCheckpointing: true` → 2 红(它自己那条 + "两个都在"那条)
//   ② 删掉 `extraArgs` 那行 → 3 红(它自己两条 + "两个都在"那条)
//   ③ 把 extraArgs 的值从 `null` 改成 `''` → 1 红("是 null,不是空串")

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options } from '@anthropic-ai/claude-agent-sdk'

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
  CWD = mkdtempSync(join(tmpdir(), 'selena-headless-ckpt-'))
})
afterAll(() => {
  rmSync(CWD, { recursive: true, force: true })
})

/** 起一段节点会话,回它交给 `query()` 的那份 Options。 */
function optionsOnce(): Options {
  box.options = null
  const session = createHeadlessSession(
    { cwd: CWD, runId: 'run-1' },
    { onEvent: () => {}, requestPermission: async () => ({ behavior: 'deny' }), requestAnswer: async () => ({ kind: 'cancel' }) }
  )
  try {
    return box.options as Options
  } finally {
    session.end()
  }
}

describe('节点侧的检查点两行(⑃ 分叉按钮的唯一来路)', () => {
  it('enableFileCheckpointing 开着 —— 历史标签那条路靠它(jsonl 里的快照行)', () => {
    expect(optionsOnce().enableFileCheckpointing).toBe(true)
  })

  it('replay-user-messages 这个裸 flag 在 extraArgs 里 —— 活标签那条路靠它(rewindPoint 事件)', () => {
    // SDK 没有对应的 Options 字段,只能当 CLI flag 从 extraArgs 走(同 mac 侧 agent.ts:741)。
    expect(Object.keys(optionsOnce().extraArgs ?? {})).toContain('replay-user-messages')
  })

  it('那个 flag 的值是 `null`(= 无参开关),不是空串', () => {
    // 形状错了 CLI 会收到 `--replay-user-messages=`,而不是 `--replay-user-messages`。
    expect(optionsOnce().extraArgs?.['replay-user-messages']).toBeNull()
  })

  it('★ 两个**同时**都在 —— 单开 enableFileCheckpointing 什么都不发,这是验过的', () => {
    const o = optionsOnce()
    expect({
      checkpointing: o.enableFileCheckpointing,
      replay: Object.prototype.hasOwnProperty.call(o.extraArgs ?? {}, 'replay-user-messages')
    }).toEqual({ checkpointing: true, replay: true })
  })
})
