import { describe, it, expect, vi } from 'vitest'

// translateSdkMessage → permission (describeToolCall) → mcp → electron. Stub mcp.
vi.mock('./mcp', () => ({
  getMcpServerMeta: () => undefined,
  opsModeEnabled: () => false
}))

import {
  contextCeilingFromQuery,
  isWritesLostNotice,
  newSlashState,
  PROMPT_SUGGESTION_MAX,
  rateLimitWindowName,
  salvageParamLeak,
  taskChangeFor,
  translateSdkMessage,
  toContextCeiling,
  type TranslateCtx
} from './agent-translate'
import { AUTH_EXPIRED_TEXT, CONNECT_FAILED_TEXT, LOGIN_GUIDANCE } from './agent-helpers'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'

function makeCtx(): TranslateCtx {
  return {
    runId: 'r1',
    toolLabels: new Map(),
    usage: { session: 0, costUsd: 0, costCum: 0, tokCum: 0, liveOutputDone: 0, liveOutput: 0, thinkingDone: 0, thinkingLive: 0 },
    suppressed: new Set(),
    tasks: [],
    pendingCreates: new Map(),
    stream: { thinkingOpen: false },
    slash: newSlashState()
  }
}

const msg = (o: unknown): SDKMessage => o as SDKMessage
const tr = (o: unknown, ctx = makeCtx()): ReturnType<typeof translateSdkMessage> => translateSdkMessage(msg(o), ctx)

describe('system messages', () => {
  it('init → a session event carrying the resumable id + init meta', () => {
    const out = tr({
      type: 'system',
      subtype: 'init',
      session_id: 's1',
      apiKeySource: 'none',
      model: 'claude-opus-4-8',
      cwd: '/proj',
      claude_code_version: '1.2.3',
      permissionMode: 'acceptEdits'
    })
    expect(out).toEqual([
      {
        kind: 'session',
        runId: 'r1',
        sessionId: 's1',
        meta: { apiKeySource: 'none', model: 'claude-opus-4-8', cwd: '/proj', claudeCodeVersion: '1.2.3', permissionMode: 'acceptEdits' },
        procStart: true
      }
    ])
  })

  // ★★ init 是**每一轮**都发的(sdk.d.ts SDKSystemMessage:"at the start of each turn")。
  //     消费方拿 `session` 给后台电平清零,只有进程第一条才配叫"进程起来了" —— 第二轮的 init
  //     也标成 procStart 的话,后台子代理跑着时用户追问一句,标签那圈慢转就灭了(2026-10-30)。
  it('★★ 同一个进程第二轮的 init ⇒ procStart:false', () => {
    const ctx = makeCtx()
    const init = { type: 'system', subtype: 'init', session_id: 's1', apiKeySource: 'none', model: 'm', cwd: '/p', permissionMode: 'default' }
    const first = tr(init, ctx).find((e) => e.kind === 'session')
    const second = tr(init, ctx).find((e) => e.kind === 'session')
    expect(first).toMatchObject({ procStart: true })
    expect(second).toMatchObject({ procStart: false })
  })

  // ── `/` 菜单的数据源(方案稿 composer-slash-commands-2026-09-17 §3.2)────────────
  //
  // 这一组钉的是三件在界面上**看不出错**的事:
  //  · init 那份只有名字(SDK 的 `slash_commands` 是 string[],不是 SlashCommand[]);
  //  · `commands_changed` 不带 terminal 标,所以那个标必须是**会话级记忆**;
  //  · 一条都没有时不发事件 —— 空清单会把冷启动兜底那一路关掉。
  describe('斜杠命令清单', () => {
    const init = (extra: Record<string, unknown>): Record<string, unknown> => ({
      type: 'system',
      subtype: 'init',
      session_id: 's1',
      apiKeySource: 'none',
      model: 'm',
      cwd: '/p',
      claude_code_version: '1',
      permissionMode: 'default',
      ...extra
    })

    it('init 只有名字 —— 描述和参数提示是空串,不是 undefined', () => {
      const out = tr(init({ slash_commands: ['compact', 'usage'] }))
      expect(out[1]).toEqual({
        kind: 'commands',
        runId: 'r1',
        commands: [
          { name: 'compact', description: '', argumentHint: '' },
          { name: 'usage', description: '', argumentHint: '' }
        ]
      })
    })

    it('terminal_slash_commands 的那几条**标记**而不是丢掉', () => {
      const out = tr(init({ slash_commands: ['compact', 'exit'], terminal_slash_commands: ['exit'] }))
      const ev = out[1] as { commands: { name: string; terminal?: true }[] }
      // 丢掉会让「能力总览」和输入框菜单对不上账,而对不上的那一刻没有任何症状。
      expect(ev.commands.map((c) => [c.name, c.terminal ?? false])).toEqual([
        ['compact', false],
        ['exit', true]
      ])
    })

    it('一条命令都没有 → 不发这条事件(空清单会把冷启动兜底关掉)', () => {
      expect(tr(init({})).map((e) => e.kind)).toEqual(['session'])
      expect(tr(init({ slash_commands: [] })).map((e) => e.kind)).toEqual(['session'])
    })

    it('commands_changed 整体替换,并且**沿用 init 记下的 terminal 标**', () => {
      const ctx = makeCtx()
      tr(init({ slash_commands: ['compact', 'exit'], terminal_slash_commands: ['exit'] }), ctx)
      // 这条推送自己不带 terminal_slash_commands(sdk.d.ts:3385 只有 commands)——
      // 不靠会话记忆的话,`/exit` 会从这一刻起重新出现在输入框菜单里。
      const out = tr(
        {
          type: 'system',
          subtype: 'commands_changed',
          commands: [
            { name: 'exit', description: '退出', argumentHint: '' },
            { name: 'archify', description: '画架构图', argumentHint: '<目标>' }
          ]
        },
        ctx
      )
      expect(out).toEqual([
        {
          kind: 'commands',
          runId: 'r1',
          commands: [
            { name: 'exit', description: '退出', argumentHint: '', terminal: true },
            { name: 'archify', description: '画架构图', argumentHint: '<目标>' }
          ]
        }
      ])
    })

    it('同义名撞上 terminal 清单也算 —— 否则它从另一个名字漏进菜单', () => {
      const ctx = makeCtx()
      tr(init({ slash_commands: ['statusline'], terminal_slash_commands: ['statusline'] }), ctx)
      const out = tr(
        {
          type: 'system',
          subtype: 'commands_changed',
          commands: [{ name: 'status', description: '', argumentHint: '', aliases: ['statusline'] }]
        },
        ctx
      )
      expect((out[0] as { commands: { terminal?: true }[] }).commands[0]?.terminal).toBe(true)
    })

    // ★ 用户 2026-09-18 的现场:`/selena-skills:archify` 在菜单里出现四次。SDK 会给重复项
    //   是**已知的**(agent-helpers.ts:305 记着 2026-09-11 那次),而重名在菜单那边是
    //   React 的 key 撞车:列表一变短,旧行就赖在 DOM 里不走(实测 6→2 只掉到 5)——
    //   表现是「⌃N/⌃P 只能在最后两行之间来回」,看上去像导航坏了,其实是清单没去重。
    it('★ 重名的命令只发一条 —— 收口在源头,不留给渲染层去遮', () => {
      const out = tr(init({ slash_commands: ['selena-skills:archify', 'selena-skills:archify', 'compact'] }))
      const ev = out[1] as { commands: { name: string }[] }
      expect(ev.commands.map((c) => c.name)).toEqual(['selena-skills:archify', 'compact'])
    })

    it('★ commands_changed 那份也去重(它是整体替换,不去重等于原样端上去)', () => {
      const ctx = makeCtx()
      tr(init({ slash_commands: ['compact'] }), ctx)
      const out = tr(
        {
          type: 'system',
          subtype: 'commands_changed',
          commands: [
            { name: 'archify', description: '画架构', argumentHint: '' },
            { name: 'archify', description: '画架构', argumentHint: '' }
          ]
        },
        ctx
      )
      expect((out[0] as { commands: unknown[] }).commands).toHaveLength(1)
    })

    // ── 来源标签(菜单每行右边那枚淡字;比稿页 §六③「和 🔥 并存」)────────────────
    // 钉的是**只标证得出来的**:SDK 的 SlashCommand 没有来源字段,能证出来的只有
    // init 的 `skills` 和 `plugins`。内置和用户写在 `.claude/commands` 里的长得一样,
    // 都不给 —— 标错比不标坏(见 SlashCommandInfo.source 头注)。
    describe('来源', () => {
      const srcOf = (evs: ReturnType<typeof tr>, i = 0): unknown =>
        (evs.find((e) => e.kind === 'commands') as { commands: { source?: string }[] }).commands[i]?.source

      it('名字在 init.skills 里 ⇒ 技能;不在的一律**不给**(内置和"我自己写的"分不开)', () => {
        const out = tr(init({ slash_commands: ['compact', 'frame-analysis'], skills: ['frame-analysis'] }))
        expect(srcOf(out, 0)).toBeUndefined()
        expect(srcOf(out, 1)).toBe('skill')
      })

      it('`<插件名>:<命令名>` 且前缀在 init.plugins 里 ⇒ 插件', () => {
        const out = tr(init({ slash_commands: ['acme:deploy', 'other:thing'], plugins: [{ name: 'acme', path: '/p' }] }))
        expect(srcOf(out, 0)).toBe('plugin')
        // 前缀不是已知插件 ⇒ 不猜。带冒号的名字不等于插件命令。
        expect(srcOf(out, 1)).toBeUndefined()
      })

      it('插件带进来的技能两边都命中 ⇒ 认**插件**(更靠外、信息量更大的那一句)', () => {
        const out = tr(init({ slash_commands: ['acme:deploy'], skills: ['acme:deploy'], plugins: [{ name: 'acme', path: '/p' }] }))
        expect(srcOf(out)).toBe('plugin')
      })

      it('同义名在 skills 里也算', () => {
        const ctx = makeCtx()
        tr(init({ slash_commands: ['x'], skills: ['frame-analysis'] }), ctx)
        const out = tr(
          {
            type: 'system',
            subtype: 'commands_changed',
            commands: [{ name: 'frames', description: '', argumentHint: '', aliases: ['frame-analysis'] }]
          },
          ctx
        )
        expect(srcOf(out)).toBe('skill')
      })

      it('★ commands_changed 沿用 init 记下的 skills —— 那条推送不重报,不记就整排标签消失', () => {
        const ctx = makeCtx()
        tr(init({ slash_commands: ['frame-analysis'], skills: ['frame-analysis'] }), ctx)
        const out = tr(
          {
            type: 'system',
            subtype: 'commands_changed',
            commands: [{ name: 'frame-analysis', description: '拆帧', argumentHint: '' }]
          },
          ctx
        )
        expect(srcOf(out)).toBe('skill')
      })
    })
  })

  it('session_state_changed → busy true/false by state', () => {
    expect(tr({ type: 'system', subtype: 'session_state_changed', state: 'busy' })).toEqual([{ kind: 'busy', runId: 'r1', busy: true }])
    expect(tr({ type: 'system', subtype: 'session_state_changed', state: 'idle' })).toEqual([{ kind: 'busy', runId: 'r1', busy: false }])
  })

  // ★ 整理记忆清的那条 busy 必须带 `reason:'compact'`。自动压缩发生在**一轮中间**,而这一下
  //   清 busy 只是为了别把输入框卡住(手动 /compact 没有后续 result);它不是一轮的终点。
  //   不带这个标的话,收的三头(chat-log 的小结卡 + App 的「任务完成」通知、main 的 busy 电平、
  //   手机的品牌流光条)都会把它当成一轮干完了 —— 2026-08-17 用户实测截图里就是这个。
  // ★ 压缩开跑**只有这一条**信号。它同时买两件事:界面上那根条子有了起点,以及 agent.ts 的
  //   首响应看门狗下岗 —— 压缩期间通道全黑,不下岗就会准点弹「等了 40 秒还没开始回」。
  it('status:compacting → 一条 compacting active:true(开跑的唯一信号)', () => {
    expect(tr({ type: 'system', subtype: 'status', status: 'compacting' })).toEqual([
      { kind: 'compacting', runId: 'r1', active: true }
    ])
  })

  it('compact_result → 清 busy,而且标明这是整理记忆的收尾、不是一轮结束', () => {
    // `compacting:false` 必须排在 busy **前面**:agent.ts 收到它会把看门狗重新上弦,而紧随
    // 其后的 busy:false 又把它摘掉。反过来的话,手动整理之后会凭空多一条 20 秒误报。
    expect(tr({ type: 'system', subtype: 'status', compact_result: 'success' })).toEqual([
      { kind: 'compacting', runId: 'r1', active: false },
      { kind: 'busy', runId: 'r1', busy: false, reason: 'compact' }
    ])
    // 失败要出声(那条路没有 boundary,不说就静默了),busy 照样清、照样带标。
    // `ok:false` 只在这一路出现:失败那次的耗时不能记进"压一次要多久"的历史(agent.ts 的
    // emit),渲染层也不会把条子推满 100%(那会是句假话)。
    expect(tr({ type: 'system', subtype: 'status', compact_result: 'failed' })).toEqual([
      { kind: 'notice', runId: 'r1', level: 'warn', text: '这次整理没成功,我们照常继续。' },
      { kind: 'compacting', runId: 'r1', active: false, ok: false },
      { kind: 'busy', runId: 'r1', busy: false, reason: 'compact' }
    ])
  })

  // 排错时唯一有用的那句话在 `compact_error` 里(策略不允许 / 被 PreCompact hook 挡了 /
  // 上下文超限),「这次整理没成功」一个字都用不上。
  it('compact 失败时把 compact_error 原文带出来(掐成一行)', () => {
    const out = tr({
      type: 'system',
      subtype: 'status',
      compact_result: 'failed',
      compact_error: 'Compaction blocked\n  by  PreCompact hook'
    })
    expect(out[0]).toEqual({
      kind: 'notice',
      runId: 'r1',
      level: 'warn',
      text: '这次整理没成功,我们照常继续。(Compaction blocked by PreCompact hook)'
    })
  })

  it('compact_boundary → 一句人话 + 丢掉过期的上下文读数;手动那次自己清 busy(同样带标)', () => {
    // 自动:发生在一轮中间,busy 由上面那条安全网清,这里不碰。
    // 首条是 `compacting:false` —— 自动压缩这一路实测**只有 boundary**,少了它那根条子
    // 就永远卡在 95%。
    expect(tr({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto' } })).toEqual([
      { kind: 'compacting', runId: 'r1', active: false },
      { kind: 'notice', runId: 'r1', level: 'info', text: '这个对话有点长了,我整理了一下记忆(保留了要点),我们继续。' },
      { kind: 'compacted', runId: 'r1' }
    ])
    // 手动:斜杠命令后面没有 result,不在这儿清就永远转圈(「整理记忆」按钮点不动)。
    const manual = tr({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual' } })
    expect(manual[0]).toEqual({ kind: 'compacting', runId: 'r1', active: false })
    expect(manual[1]).toMatchObject({ kind: 'notice', text: '已整理好这个对话的记忆,保留了要点,我们继续。' })
    expect(manual[3]).toEqual({ kind: 'busy', runId: 'r1', busy: false, reason: 'compact' })
  })

  it('files_persisted → a checkpoint event; ignored when uuid/files missing', () => {
    // SDK 的真形状是 `{ filename, file_id }[]`(sdk.d.ts:3868)。D 组只留 filename:
    // file_id 是检查点内部的键,渲染层用不上,而它会跟着聊天记录一路存下去。
    const files = [
      { filename: '/p/a.ts', file_id: 'f1' },
      { filename: '/p/b.ts', file_id: 'f2' }
    ]
    expect(tr({ type: 'system', subtype: 'files_persisted', uuid: 'u1', files })).toEqual([
      { kind: 'checkpoint', runId: 'r1', uuid: 'u1', fileCount: 2, files: ['/p/a.ts', '/p/b.ts'] }
    ])
    // 裸字符串也认 —— 这个字段的形状是 CLI 的实现细节,不认就会静默丢掉整份名单。
    expect(tr({ type: 'system', subtype: 'files_persisted', uuid: 'u1', files: ['a', 'b'] })).toEqual([
      { kind: 'checkpoint', runId: 'r1', uuid: 'u1', fileCount: 2, files: ['a', 'b'] }
    ])
    expect(tr({ type: 'system', subtype: 'files_persisted', files: ['a'] })).toEqual([])
    expect(tr({ type: 'system', subtype: 'files_persisted', uuid: 'u1', files: [] })).toEqual([])
  })
})

describe('session_writes_lost —— 磁盘满时 result 照样是 success', () => {
  // 形状照抄 2026-11-11 的实测(transcript 指向 /dev/full,关 stdin 让 CLI 自己退出)。
  const lost = (o: Record<string, unknown>): Record<string, unknown> => ({
    type: 'system',
    subtype: 'session_writes_lost',
    error_code: 'ENOSPC',
    lost: ['transcript'],
    transcript_session_ids: ['9a6db2bc-2ee0-4ae3-b5e6-ce227ca0342c'],
    uuid: 'u1',
    session_id: '9a6db2bc-2ee0-4ae3-b5e6-ce227ca0342c',
    ...o
  })

  it('transcript 丢行 → error notice,说清丢了什么、后果、下一步;会话 id 进 detail', () => {
    expect(tr(lost({}))).toEqual([
      {
        kind: 'notice',
        runId: 'r1',
        level: 'error',
        text: '运行 Claude Code 的那台机器磁盘满了:这段对话的会话记录有一部分没存下来,之后接着这段对话聊时前面可能缺一截。先腾出磁盘空间,不然后面的对话还会接着丢。',
        detail: 'session_writes_lost error_code=ENOSPC lost=transcript sessions=9a6db2bc-2ee0-4ae3-b5e6-ce227ca0342c'
      }
    ])
  })

  it('配额满 + 两样都丢 → 两件事都说', () => {
    const [n] = tr(lost({ error_code: 'EDQUOT', lost: ['transcript', 'global_config'] })) as { text: string }[]
    expect(n.text).toContain('磁盘配额用完了')
    expect(n.text).toContain('会话记录')
    expect(n.text).toContain('~/.claude.json')
  })

  it('isWritesLostNotice 认得这一支自己的产出,不认别的 error notice', () => {
    // 钉的是"这一支真的用了那个前缀":有人改了 detail 措辞,标签关掉后的通知就静默不发了,
    // 而上面那条 toEqual 会跟着一起被改绿。
    const [n] = tr(lost({}))
    expect(n && isWritesLostNotice(n)).toBe(true)
    const [retry] = tr({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 3, retry_delay_ms: 1000, error_status: 402, error: 'billing_error' })
    expect(retry?.kind).toBe('notice')
    expect(retry && isWritesLostNotice(retry)).toBe(false)
  })

  it('⚠️ 文档说 code / lost 以后会加新值 —— 认不出也不许吞成空话', () => {
    const [n] = tr(lost({ error_code: 'EROFS', lost: ['plugins'], transcript_session_ids: undefined })) as { text: string; detail: string }[]
    expect(n.text).toContain('EROFS')
    expect(n.text).toContain('plugins')
    expect(n.detail).toBe('session_writes_lost error_code=EROFS lost=plugins')
  })
})

describe('api_retry —— 「静默重试」这个立论的反面', () => {
  // 整段背景在 agent-stall.ts 文件头那个 2026-09-10 的框里:此前全项目一处没接 api_retry,
  // 于是**所有**连不上的形态都只能等首响应看门狗那句猜测「可能是网络不通或服务暫时不可用」。
  const retry = (o: Record<string, unknown>): Record<string, unknown> => ({
    type: 'system',
    subtype: 'api_retry',
    attempt: 1,
    max_retries: 10,
    retry_delay_ms: 8_000,
    error_status: 529,
    error: 'overloaded',
    ...o
  })

  it('等就完了的那几种 → warn,话里带上第几次 + 还要等多久', () => {
    // 「第几次 / 还要等多久」回答的正是用户此刻唯一想问的:我该等,还是该点停止。
    expect(tr(retry({}))).toEqual([
      {
        kind: 'notice',
        runId: 'r1',
        level: 'warn',
        text: '服务正忙(过载)。正在自动重试(第 1/10 次,约 8 秒后)。',
        detail: 'api_retry error=overloaded http=529 attempt=1/10 delay=8000ms'
      }
    ])
  })

  it('⚠️ 跟网络无关的那几种不许说成网络问题(误报的原形)', () => {
    // 用户按「可能是网络不通」去查网络,永远查不出东西 —— 账单欠费/账号暂停等下去不会自己好。
    const out = tr(retry({ error: 'account_on_hold', error_status: 402, max_retries: 3, retry_delay_ms: 2_000 }))
    expect(out).toHaveLength(1)
    const n = out[0] as { level: string; text: string }
    expect(n.level, '能动手修的要抓住眼睛').toBe('error')
    expect(n.text).toContain('账号被暂停了')
    expect(n.text, '必须指路到能动手的地方').toContain('账单页')
    expect(n.text, '这跟网络毫无关系').not.toContain('网络不通')
  })

  it('error_status 为 null = 请求没送到服务器 —— 「网络不通」唯一真正成立的场景', () => {
    // SDK 文档原话:error_status is null for connection errors (e.g. timeouts) that had
    // no HTTP response。拿到这一格就能**确定地**说,而不是像以前那样每次都猜。
    const out = tr(retry({ error: 'unknown', error_status: null, max_retries: 5, retry_delay_ms: 1_000 }))
    const n = out[0] as { text: string; detail: string }
    expect(n.text).toBe('请求没送到服务器(连接超时或网络不通)。正在自动重试(第 1/5 次,约 1 秒后)。')
    expect(n.detail).toContain('http=(无响应)')
  })

  it('认证挂了 → 顺带发 auth-required(把登录窗口弹出来)', () => {
    // 这是认证挂了的**第四种**形态。前三种见 isAuthExpiredText / result.errors / 整条流抛。
    for (const error of ['authentication_failed', 'oauth_org_not_allowed']) {
      const out = tr(retry({ error, max_retries: 2, retry_delay_ms: 1_000 }))
      expect(out, error).toHaveLength(2)
      expect(out[1], error).toEqual({ kind: 'auth-required', runId: 'r1' })
    }
  })

  it('⚠️ 同一种错只说一次 —— max_retries 能到 10,不然刷十行一样的话', () => {
    const ctx = makeCtx()
    expect(tr(retry({ attempt: 1 }), ctx)).toHaveLength(1)
    expect(tr(retry({ attempt: 2 }), ctx), '第二次重试不该再说一遍').toEqual([])
    expect(tr(retry({ attempt: 3 }), ctx)).toEqual([])
    // 但错误类型**变了**是新消息:529 一路重试最后变成登录过期,那件事必须说。
    const out = tr(retry({ attempt: 4, error: 'authentication_failed' }), ctx)
    expect(out, '换了一种错却闭嘴 = 用户永远不知道要去重登').toHaveLength(2)
  })

  it('⚠️ message_start(首字节到了)清掉标志 —— 一轮里有好几个请求', () => {
    // 工具循环每迭代一次就是一个新请求。按轮清的话,同一轮里第二次卡住就没人说话了。
    const ctx = makeCtx()
    expect(tr(retry({}), ctx)).toHaveLength(1)
    expect(tr(retry({}), ctx)).toEqual([])
    translateSdkMessage(msg({ type: 'stream_event', event: { type: 'message_start', message: { usage: { output_tokens: 1 } } } }), ctx)
    expect(tr(retry({}), ctx), '这个请求通了,下一个再卡住该重新说').toHaveLength(1)
  })
})

describe('stream_event partial deltas', () => {
  it('text_delta → assistant-delta; thinking_delta → thinking-delta', () => {
    expect(tr({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'he' } } })).toEqual([
      { kind: 'assistant-delta', runId: 'r1', text: 'he' }
    ])
    expect(tr({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm' } } })).toEqual([
      { kind: 'thinking-delta', runId: 'r1', text: 'hmm' }
    ])
  })

  it('empty deltas produce nothing', () => {
    expect(tr({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '' } } })).toEqual([])
  })

  describe('整块只有 U+FFFD 的 text 块不上时间线(模型吐了半个汉字就转去 thinking)', () => {
    const se = (event: unknown): unknown => ({ type: 'stream_event', event })
    const start = (type: string): unknown => se({ type: 'content_block_start', content_block: { type } })
    const delta = (text: string): unknown => se({ type: 'content_block_delta', delta: { type: 'text_delta', text } })
    const stop = se({ type: 'content_block_stop' })
    const assistant = (content: unknown[]): unknown => ({ type: 'assistant', uuid: 'u1', message: { model: 'claude-opus-5-5', content } })

    it('流式:block 0 只有一个 `\\uFFFD` → 一条 delta 都不发,后面的 thinking 照常', () => {
      const ctx = makeCtx()
      const all = [start('text'), delta('\uFFFD'), stop, start('thinking')].flatMap((m) => tr(m, ctx))
      expect(all.filter((e) => e.kind === 'assistant-delta')).toEqual([])
      expect(all.map((e) => e.kind)).toEqual(['thinking-start'])
    })

    it('流式:开头扣住的废字等到第一个有效字,原样连在一起放出去(不吞字)', () => {
      const ctx = makeCtx()
      const all = [start('text'), delta('\n'), delta('\uFFFD'), delta('好的'), delta(' 继续')].flatMap((m) => tr(m, ctx))
      expect(all).toEqual([
        { kind: 'assistant-delta', runId: 'r1', text: '\n\uFFFD好的' },
        { kind: 'assistant-delta', runId: 'r1', text: ' 继续' }
      ])
    })

    it('流式:正文中间的 `\\uFFFD` 不动 —— 那是模型出错的证据', () => {
      const ctx = makeCtx()
      const all = [start('text'), delta('补了测试'), delta('\uFFFD'), delta('covery')].flatMap((m) => tr(m, ctx))
      expect(all.map((e) => (e as { text?: string }).text).join('')).toBe('补了测试\uFFFDcovery')
    })

    it('流式:扣过的块 stop 之后不残留 —— 下一个 text 块从头算', () => {
      const ctx = makeCtx()
      ;[start('text'), delta('\uFFFD'), stop].forEach((m) => tr(m, ctx))
      expect([start('text'), delta('下一段')].flatMap((m) => tr(m, ctx))).toEqual([{ kind: 'assistant-delta', runId: 'r1', text: '下一段' }])
    })

    it('定稿:`{"type":"text","text":"\\ufffd"}` 不发 assistant-text;夹在正文里的照发', () => {
      const out = tr(assistant([{ type: 'text', text: '\uFFFD' }, { type: 'text', text: '| \uFFFDcovered域名 |' }]))
      expect(out.filter((e) => e.kind === 'assistant-text').map((e) => (e as { text: string }).text)).toEqual(['| \uFFFDcovered域名 |'])
    })
  })

  it('message_start / message_delta drive the live output-token counter', () => {
    const ctx = makeCtx()
    const start = translateSdkMessage(msg({ type: 'stream_event', event: { type: 'message_start', message: { usage: { output_tokens: 3 } } } }), ctx)
    expect(start[0]).toMatchObject({ kind: 'usage', turnTokens: 3 })
    const delta = translateSdkMessage(msg({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 7 } } }), ctx)
    expect(delta[0]).toMatchObject({ kind: 'usage', turnTokens: 7 })
  })

  // 回归(2026-12-04):「记忆」条原来只在 result 帧才动,一轮几十次工具往返期间整轮冻住。
  // 实测条子停在 68%(上一轮末 147.6K / 触发点 217K),CLI 在 216.8K 照常自动压缩 ——
  // 看着就是「68% 就压了」。轮中间要跟着每个主线请求的 message_start 走。
  describe('③ 轮中间的上下文读数(live contextTokens)', () => {
    const start = (u: Record<string, number>) => ({ type: 'stream_event', event: { type: 'message_start', message: { usage: u } } })
    const delta = (out: number) => ({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: out } } })
    const ctxOf = (evs: ReturnType<typeof translateSdkMessage>): number | undefined =>
      (evs.find((e) => e.kind === 'usage') as { contextTokens?: number } | undefined)?.contextTokens

    it('每个请求的 message_start 输入侧三项之和就是读数,message_delta 沿用,下一个请求覆盖', () => {
      const ctx = makeCtx()
      expect(ctxOf(tr(start({ input_tokens: 3, cache_creation_input_tokens: 600, cache_read_input_tokens: 147_000, output_tokens: 1 }), ctx))).toBe(147_603)
      expect(ctxOf(tr(delta(50), ctx))).toBe(147_603)
      // 工具往返:下一个请求带着刚才的工具结果,上下文涨了
      expect(ctxOf(tr(start({ input_tokens: 2, cache_creation_input_tokens: 69_000, cache_read_input_tokens: 147_603, output_tokens: 1 }), ctx))).toBe(216_605)
    })

    it('没有输入侧字段 → 不带这个键(不是 0:渲染层 `?? 旧值`,带 0 会把条子清空)', () => {
      const out = tr(start({ output_tokens: 3 }))
      expect(out[0].kind).toBe('usage')
      expect('contextTokens' in out[0]).toBe(false)
    })

    it('result 收尾后清掉:下一轮第一个请求开始前的 live 帧不许把上一轮的中途值带回去', () => {
      const ctx = makeCtx()
      tr(start({ input_tokens: 1, cache_read_input_tokens: 200_000 }), ctx)
      const res = tr({ type: 'result', subtype: 'success', usage: { input_tokens: 1, cache_read_input_tokens: 200_500 }, total_cost_usd: 0 }, ctx)
      expect(ctxOf(res)).toBe(200_501) // result 帧仍是权威读数
      expect('contextTokens' in tr(delta(5), ctx)[0]).toBe(false)
    })

    it('compact_boundary 清掉:压缩后、下一个 message_start 之前不许把压缩前的数带回去', () => {
      const ctx = makeCtx()
      tr(start({ input_tokens: 1, cache_read_input_tokens: 216_000 }), ctx)
      tr({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto' } }, ctx)
      expect('contextTokens' in tr(delta(5), ctx)[0]).toBe(false)
      expect(ctxOf(tr(start({ input_tokens: 1, cache_read_input_tokens: 30_000 }), ctx))).toBe(30_001)
    })
  })

  it('system/status requesting → thinking-start (early node, before first byte)', () => {
    const ctx = makeCtx()
    expect(translateSdkMessage(msg({ type: 'system', subtype: 'status', status: 'requesting' }), ctx)).toEqual([
      { kind: 'thinking-start', runId: 'r1' }
    ])
    // Other statuses stay silent, and requesting must NOT mark a real block open
    // (content_block_stop pairing belongs to actual thinking blocks only).
    expect(ctx.stream.thinkingOpen).toBe(false)
    expect(translateSdkMessage(msg({ type: 'system', subtype: 'status', status: 'idle' }), ctx)).toEqual([])
  })

  it('content_block_start/stop (type=thinking) → thinking-start / thinking-stop', () => {
    const ctx = makeCtx()
    const start = translateSdkMessage(msg({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } } }), ctx)
    expect(start).toEqual([{ kind: 'thinking-start', runId: 'r1' }])
    expect(ctx.stream.thinkingOpen).toBe(true)
    const stop = translateSdkMessage(msg({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }), ctx)
    expect(stop).toEqual([{ kind: 'thinking-stop', runId: 'r1' }])
    expect(ctx.stream.thinkingOpen).toBe(false)
    // A text block's start/stop must NOT be mistaken for thinking.
    const textStart = translateSdkMessage(msg({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'text' } } }), ctx)
    expect(textStart).toEqual([])
    const textStop = translateSdkMessage(msg({ type: 'stream_event', event: { type: 'content_block_stop', index: 1 } }), ctx)
    expect(textStop).toEqual([])
  })

  it('rate_limit_event: silent while allowed, warns/errors on status change, no repeats', () => {
    const ctx = makeCtx()
    const rl = (status: string, resetsAt = 0) =>
      translateSdkMessage(msg({ type: 'rate_limit_event', rate_limit_info: { status, resetsAt } }), ctx)
    expect(rl('allowed')).toEqual([]) // normal — silent
    const warn = rl('allowed_warning')
    expect(warn[0]).toMatchObject({ kind: 'notice', level: 'warn' })
    expect(rl('allowed_warning')).toEqual([]) // same status — no repeat
    const rej = rl('rejected')
    expect(rej[0]).toMatchObject({ kind: 'notice', level: 'error' })
    expect(rl('allowed')).toEqual([]) // back to normal — silent again
  })

  // 2026-12-12 手机截图:Fable 会话里 type=seven_day 那条被说成「本周 Fable 额度」,实际是总的周额度。
  it('★ rate_limit_event:seven_day 不管会话跑什么模型都说「本周」', () => {
    const warnFor = (model: string): { text?: string; detail?: string } => {
      const ctx = makeCtx()
      translateSdkMessage(msg({ type: 'system', subtype: 'init', model, cwd: '/w', apiKeySource: 'none', permissionMode: 'default' }), ctx)
      const info = { status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.78, surpassedThreshold: 0.75, resetsAt: Math.floor(Date.now() / 1000) + 5 * 86400 }
      return translateSdkMessage(msg({ type: 'rate_limit_event', rate_limit_info: info }), ctx)[0] as { text?: string; detail?: string }
    }
    const fable = warnFor('claude-fable-5-2')
    expect(fable.text).toMatch(/^本周用量已用到 78%,约 \d+ 天后重置。$/)
    expect(warnFor('claude-opus-5-5').text).toMatch(/^本周用量已用到 78%/)
    // 原始字段进「详情」,事后对账不用再靠推。
    expect(fable.detail).toContain('type=seven_day')
    expect(fable.detail).toContain('utilization=0.78')
    expect(fable.detail).toContain('surpassedThreshold=0.75')
    expect(fable.detail).toContain('model=claude-fable-5-2')
  })

  // 顶层只描述 CLI 挑出的**一个**窗口(five_hour → seven_day → 7d_oi 顺序取第一个越线的),
  // 全量和 Fable 同时越线时顶层永远是 seven_day —— Fable 那份只在 unifiedWindows 里。
  describe('rate_limit_event:unifiedWindows 里全量和 Fable 两份周额度各说各的', () => {
    const now = Math.floor(Date.now() / 1000)
    const W = (utilization: number, surpassedThreshold?: number, status = 'allowed_warning', resetsAt = now + 7 * 3600) => ({
      utilization,
      resetsAt,
      status: surpassedThreshold === undefined ? 'allowed' : status,
      ...(surpassedThreshold !== undefined ? { surpassedThreshold } : {})
    })
    const ev = (info: Record<string, unknown>, ctx: ReturnType<typeof makeCtx>) =>
      translateSdkMessage(msg({ type: 'rate_limit_event', rate_limit_info: info }), ctx).filter((e) => e.kind === 'notice') as { text: string; detail?: string; level: string }[]
    const top = (u: number, thr: number) => ({ status: 'allowed_warning', rateLimitType: 'seven_day', utilization: u, surpassedThreshold: thr, resetsAt: now + 7 * 3600 })

    it('★ 两份都越线:一句「本周」一句「本周 Fable 额度」,数字各是各的', () => {
      const ctx = makeCtx()
      const n = ev({ ...top(0.92, 0.75), unifiedWindows: { five_hour: W(0.3), seven_day: W(0.92, 0.75), seven_day_overage_included: W(0.81, 0.75) } }, ctx)
      expect(n.map((x) => x.text)).toEqual([
        expect.stringMatching(/^本周用量已用到 92%,约 7 小时后重置。$/),
        expect.stringMatching(/^本周 Fable 额度用量已用到 81%,约 7 小时后重置。$/)
      ])
      expect(n[1].detail).toContain('source=window')
      expect(n[1].detail).toContain('type=seven_day_overage_included')
    })

    it('只有 Fable 越线(顶层就是它):只说一句,不重复', () => {
      const ctx = makeCtx()
      const info = { status: 'allowed_warning', rateLimitType: 'seven_day_overage_included', utilization: 0.8, surpassedThreshold: 0.75, resetsAt: now + 3600 * 30 }
      const n = ev({ ...info, unifiedWindows: { seven_day: W(0.5), seven_day_overage_included: W(0.8, 0.75, 'allowed_warning', now + 3600 * 30) } }, ctx)
      expect(n.map((x) => x.text)).toEqual([expect.stringMatching(/^本周 Fable 额度用量已用到 80%/)])
    })

    it('同一档不重复;用量涨了不说;越过更高一档再说;另一份后越线也说', () => {
      const ctx = makeCtx()
      const base = { five_hour: W(0.1), seven_day: W(0.92, 0.75) }
      expect(ev({ ...top(0.92, 0.75), unifiedWindows: { ...base, seven_day_overage_included: W(0.6) } }, ctx)).toHaveLength(1)
      // 下一轮:什么都没越新线(用量涨了一点)→ 静默
      expect(ev({ ...top(0.93, 0.75), unifiedWindows: { ...base, seven_day: W(0.93, 0.75), seven_day_overage_included: W(0.7) } }, ctx)).toEqual([])
      // Fable 后越线:顶层仍是 seven_day、状态没变,只有窗口这一路能说出来
      const f = ev({ ...top(0.93, 0.75), unifiedWindows: { ...base, seven_day: W(0.93, 0.75), seven_day_overage_included: W(0.76, 0.75) } }, ctx)
      expect(f.map((x) => x.text)).toEqual([expect.stringMatching(/^本周 Fable 额度用量已用到 76%/)])
      // 全量越过 0.9 那一档:顶层边沿键没变(还是 allowed_warning|seven_day),靠窗口签名说出来
      const up = ev({ ...top(0.95, 0.9), unifiedWindows: { ...base, seven_day: W(0.95, 0.9), seven_day_overage_included: W(0.77, 0.75) } }, ctx)
      expect(up.map((x) => x.text)).toEqual([expect.stringMatching(/^本周用量已用到 95%/)])
    })

    it('Fable 那格撞墙但顶层仍放行(Opus 会话照常跑):说「已达到本周 Fable 额度用量上限」,不发停车信号', () => {
      const ctx = makeCtx()
      const out = translateSdkMessage(
        msg({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { seven_day: W(0.6), seven_day_overage_included: W(1, 1, 'rejected') } } }),
        ctx
      )
      expect(out.some((e) => e.kind === 'rate-limited')).toBe(false)
      expect(out.filter((e) => e.kind === 'notice').map((e) => (e as { text: string }).text)).toEqual([expect.stringMatching(/^已达到本周 Fable 额度用量上限,约 7 小时后恢复。$/)])
    })

    it('没有 unifiedWindows 的老形状:照旧只看顶层;类型换了也算新边沿', () => {
      const ctx = makeCtx()
      expect(ev(top(0.8, 0.75), ctx)).toHaveLength(1)
      expect(ev(top(0.8, 0.75), ctx)).toEqual([])
      const fh = ev({ status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.9, resetsAt: now + 3600 }, ctx)
      expect(fh.map((x) => x.text)).toEqual([expect.stringMatching(/^当前 5 小时用量已用到 90%/)])
    })
  })

  it('rateLimitWindowName:各窗口各有各的名字,不再一律「本周」', () => {
    expect(rateLimitWindowName('five_hour')).toBe('当前 5 小时')
    expect(rateLimitWindowName('seven_day')).toBe('本周')
    expect(rateLimitWindowName('seven_day_opus')).toBe('本周 Opus 额度')
    expect(rateLimitWindowName('seven_day_sonnet')).toBe('本周 Sonnet 额度')
    // 这一档 CLI 自己就标 "Fable limit"(主线是 Opus、子代理跑 Fable 时也会收到)。
    expect(rateLimitWindowName('seven_day_overage_included')).toBe('本周 Fable 额度')
    expect(rateLimitWindowName('overage')).toBe('额度包')
    expect(rateLimitWindowName('')).toBe('当前')
  })

  it('thinking_tokens (output_tokens_details) accumulate across the turn’s requests', () => {
    const ctx = makeCtx()
    // Request 1: thinking count arrives at its message_delta.
    translateSdkMessage(msg({ type: 'stream_event', event: { type: 'message_start', message: { usage: { output_tokens: 1 } } } }), ctx)
    const d1 = translateSdkMessage(
      msg({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 40, output_tokens_details: { thinking_tokens: 32 } } } }),
      ctx
    )
    expect(d1[0]).toMatchObject({ kind: 'usage', thinkingTokens: 32 })
    // Request 2 (tool loop): message_start banks req1's thinking; req2 adds more.
    translateSdkMessage(msg({ type: 'stream_event', event: { type: 'message_start', message: { usage: { output_tokens: 1 } } } }), ctx)
    const d2 = translateSdkMessage(
      msg({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 20, output_tokens_details: { thinking_tokens: 8 } } } }),
      ctx
    )
    expect(d2[0]).toMatchObject({ kind: 'usage', thinkingTokens: 40 })
  })

  it('system/thinking_tokens streams a live estimate; message_delta reconciles it exactly', () => {
    const ctx = makeCtx()
    translateSdkMessage(msg({ type: 'stream_event', event: { type: 'message_start', message: { usage: { output_tokens: 1 } } } }), ctx)
    // Estimated counts tick up during thinking (before the exact value exists).
    const e1 = translateSdkMessage(msg({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: 150, estimated_tokens_delta: 150 }), ctx)
    expect(e1[0]).toMatchObject({ kind: 'usage', thinkingTokens: 150 })
    const e2 = translateSdkMessage(msg({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: 400, estimated_tokens_delta: 250 }), ctx)
    expect(e2[0]).toMatchObject({ kind: 'usage', thinkingTokens: 400 })
    // The exact count at message_delta overrides the estimate.
    const d = translateSdkMessage(msg({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 500, output_tokens_details: { thinking_tokens: 423 } } } }), ctx)
    expect(d[0]).toMatchObject({ kind: 'usage', thinkingTokens: 423 })
  })
})

describe('assistant messages', () => {
  it('text block → assistant-text (blank text dropped)', () => {
    expect(tr({ type: 'assistant', message: { content: [{ type: 'text', text: 'hello' }] } })).toEqual([
      { kind: 'assistant-text', runId: 'r1', text: 'hello' }
    ])
    expect(tr({ type: 'assistant', message: { content: [{ type: 'text', text: '   ' }] } })).toEqual([])
  })

  it('tool_use → a tool start event; the label is recorded for the later tool_result', () => {
    const ctx = makeCtx()
    const out = translateSdkMessage(msg({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } }), ctx)
    expect(out[0]).toMatchObject({ kind: 'tool', runId: 'r1', toolUseId: 't1', tool: 'Bash', status: 'start' })
    expect(typeof (out[0] as { label: string }).label).toBe('string')
    expect(ctx.toolLabels.get('t1')?.name).toBe('Bash')
  })

  it('TodoWrite → a todos snapshot, and its tool_result is suppressed', () => {
    const ctx = makeCtx()
    const out = translateSdkMessage(
      msg({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'td1', name: 'TodoWrite', input: { todos: [{ content: 'x', status: 'pending' }] } }] } }),
      ctx
    )
    expect(out).toEqual([{ kind: 'todos', runId: 'r1', todos: [{ content: 'x', status: 'pending', activeForm: undefined }] }])
    expect(ctx.suppressed.has('td1')).toBe(true)
  })

  // ★ 用户 2026-08-24 报的:会话导航条那格里躺着一片 `</subject> <parameter name="description">`。
  //   原始数据在会话 9e455eac 第 36 行 —— 模型把 subject 用 `</subject>` 收尾,CLI 的解析器
  //   一路吞到真正的 `</parameter>`,description/activeForm 整段进了 subject。
  it('TaskCreate 的 subject 吞了后面的参数 → 切干净,并把 activeForm 捞回来', () => {
    const ctx = makeCtx()
    const subject =
      'B1 引擎实例表持久化</subject>\n<parameter name="description">新建 main/harness-store.ts。纯重构。</description>\n<parameter name="activeForm">实施 B1 实例表持久化'
    translateSdkMessage(msg({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tc1', name: 'TaskCreate', input: { subject } }] } }), ctx)
    expect(ctx.pendingCreates.get('tc1')).toEqual({ content: 'B1 引擎实例表持久化', activeForm: '实施 B1 实例表持久化' })
    const out = translateSdkMessage(
      msg({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tc1', content: 'Created task #3' }] } }),
      ctx
    )
    expect(out).toEqual([{ kind: 'todos', runId: 'r1', todos: [{ content: 'B1 引擎实例表持久化', status: 'pending', activeForm: '实施 B1 实例表持久化' }] }])
  })

  // ★ 会话「磁盘问题」2026-10-14 复现的 bug:进程重连后 `ctx.tasks` 是空数组重开的,但
  //   SDK 自己的任务列表照样延续着重连前的 id —— 一条引用旧 id 的 TaskUpdate 过去会被
  //   `if (t)` 悄悄吞掉:不报错、不出面板,之前已经完成的任务永远停在未勾选。
  //   现在应当自愈:找不到就现场补一条占位任务,而不是什么都不做。
  it('TaskUpdate 引用一个累加器里没有的 taskId → 补一条占位任务,而不是静默丢弃', () => {
    const ctx = makeCtx()
    const out = translateSdkMessage(
      msg({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'tu1', name: 'TaskUpdate', input: { taskId: '8', status: 'completed' } }] }
      }),
      ctx
    )
    expect(out).toEqual([{ kind: 'todos', runId: 'r1', todos: [{ content: '任务 8', status: 'completed', activeForm: undefined }] }])
    expect(ctx.tasks).toEqual([{ id: '8', content: '任务 8', status: 'completed' }])
  })

  // 判据是「出现了 `<parameter`」而不是「出现了闭合标签」—— 正经的步骤名里写 </div> 很常见。
  it('步骤名里正常出现的闭合标签不许被切', () => {
    expect(salvageParamLeak('把模板里的 </div> 补上')).toEqual({ text: '把模板里的 </div> 补上' })
    expect(salvageParamLeak('修 ANSI 匹配')).toEqual({ text: '修 ANSI 匹配' })
  })

  it('thinking block → thinking event', () => {
    expect(tr({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'reasoning' }] } })).toEqual([
      { kind: 'thinking', runId: 'r1', text: 'reasoning' }
    ])
  })

  // ★ 用户报的那个 bug:登录过期时 CLI 把报错当**一句普通正文**吐出来,于是这里原样透传 ——
  //   对话里躺着一句英文,而且没有任何东西会去开登录窗口。
  it('登录过期那句 → 换成中文 + 一条 auth-required(而不是原样透传英文)', () => {
    const out = tr({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'Failed to authenticate: OAuth session expired and could not be refreshed' }] }
    })
    expect(out).toEqual([
      { kind: 'assistant-text', runId: 'r1', text: AUTH_EXPIRED_TEXT },
      { kind: 'auth-required', runId: 'r1' }
    ])
    // 英文一个字都不该留下(流式那条路可能已经把它画进气泡了,靠这条权威版本盖掉)
    expect(JSON.stringify(out)).not.toContain('OAuth session expired')
  })

  it('她**谈论**认证时照常透传,不弹登录框', () => {
    const text = '这个报错 "Failed to authenticate" 是 src/auth.ts:42 抛的,我建议把刷新逻辑挪到拦截器里,这样 401 的时候能自动重试一次。'
    const out = tr({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
    expect(out).toEqual([{ kind: 'assistant-text', runId: 'r1', text }])
  })

  // ★ 2026-08-29 用户报的那个:colima 引擎里连不上 api.anthropic.com,CLI 同样把机器串当正文吐,
  //   界面上就只剩一句孤零零的 "Request timed out"(截图里那句),而真正的原因在 stderr 里被丢了。
  it('「连不上服务」那句 → 换成中文(而不是原样透传英文)', () => {
    const out = tr({ type: 'assistant', message: { content: [{ type: 'text', text: 'Request timed out' }] } })
    expect(out).toEqual([{ kind: 'assistant-text', runId: 'r1', text: CONNECT_FAILED_TEXT }])
    expect(JSON.stringify(out)).not.toContain('Request timed out')
  })

  it('她**谈论**超时/连接错误时照常透传', () => {
    const text = '这个 "Request timed out" 是 SDK 的 APIConnectionTimeoutError,默认 10 分钟,我把它调到 30s 再加一层重试。'
    const out = tr({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
    expect(out).toEqual([{ kind: 'assistant-text', runId: 'r1', text }])
  })

  // ★ 2026-09-18 用户报的:一轮说到一半断网,他已经读到的那整段正文从屏幕上消失了,只剩
  //   一行 "API Error: ... The response above may be incomplete."。
  //   原始现场:会话 f540b161 第 129→136 条 —— 那一轮的正文**根本没进 jsonl**(SDK 只在消息
  //   完整时落盘),它只活在渲染层那个还在 streaming 的气泡里;而 SDK 造的这条 `<synthetic>`
  //   占位消息走 `assistant-text`,被 `finalizeStream` 当成"权威版本"把气泡整段盖掉了。
  //   走 notice 才对:渲染层的 'notice' 分支头一件事就是 sealStreaming,正文原样封口留下。
  it('断流占位消息 → notice,不发 assistant-text(否则会盖掉用户已经读到的正文)', () => {
    const out = tr({
      type: 'assistant',
      error: 'server_error',
      message: {
        model: '<synthetic>',
        content: [{ type: 'text', text: 'API Error: The response stopped arriving. The response above may be incomplete.' }]
      }
    })
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ kind: 'notice', runId: 'r1', level: 'error' })
    // 一条 assistant-text 都不许有 —— 有就等于把流式气泡盖掉。
    expect(out.some((e) => e.kind === 'assistant-text')).toBe(false)
    // 人话独占 text,机器串折进 detail(见 agent-events 上 `detail` 那段的分工)。
    const n = out[0] as { text: string; detail?: string }
    expect(n.text).toContain('说到一半断了')
    expect(n.text).toContain('服务端出错了') // RETRY_REASONS['server_error']
    expect(n.text).not.toContain('API Error')
    expect(n.detail).toContain('error=server_error')
  })

  // ★ 2026-11-24 用户报的:出口网络被拦(HTTP 403)被说成「请求本身被判成不合法 …… 这通常是
  //   Selena 这边的 bug」。CLI 的粗分类确实是 invalid_request,细分类 network_edge_blocked 不在
  //   SDK 消息上,只能从原文认。原文取自那次现场的 jsonl(会话 1a21eb5e 第 28 行),一字未改。
  const EDGE_RAW =
    "API Error: Request blocked before it reached Anthropic's API (HTTP 403) · the network this request came from isn't allowed: usually an unsupported region, or a VPN, proxy or hosting network · signing in again won't change this · check your VPN or network and retry · supported regions: https://anthropic.com/supported-countries"
  it('403 出口网络拦截:说网络/VPN/代理,不说是 Selena 的 bug;原文进 detail', () => {
    const out = tr({ type: 'assistant', error: 'invalid_request', message: { model: '<synthetic>', content: [{ type: 'text', text: EDGE_RAW }] } })
    const n = out[0] as { kind: string; text: string; detail?: string }
    expect(n.kind).toBe('notice')
    expect(n.text).toContain('HTTP 403')
    expect(n.text).toContain('VPN')
    expect(n.text).not.toContain('bug')
    expect(out.some((e) => e.kind === 'auth-required')).toBe(false) // 重新登录没用,别弹登录窗
    expect(n.detail).toContain('error=invalid_request')
    expect(n.detail).toContain('Request blocked before it reached')
  })
  // 对照:同样是 invalid_request、原文不是拦截(比如图片过大)—— 不许借用上面那句网络的话,
  // 也不许再甩锅给 Selena。没有这条,EDGE_BLOCKED_RE 写成恒真也能让上一条绿。
  it('别的 invalid_request 走中性那句,不说网络也不说 bug', () => {
    const out = tr({
      type: 'assistant',
      error: 'invalid_request',
      message: { model: '<synthetic>', content: [{ type: 'text', text: 'Image was too large. Try resizing the image or using a different approach.' }] }
    })
    const n = out[0] as { text: string; detail?: string }
    expect(n.text).toContain('请求被服务端拒了')
    expect(n.text).not.toContain('VPN')
    expect(n.text).not.toContain('bug')
    expect(n.detail).toContain('Image was too large')
  })

  // 会话归属的账号对不上:请求没发出去。原文取自 SDK 0.3.356 实测,一字未改。
  const OWNER_RAW =
    "Nothing was sent: this session can't continue on your current sign-in. To continue it here, sign in again with the account or API key it belongs to. To keep your current sign-in, start a new session, or run /fork to continue in a copy. The copy sends this session's earlier messages with your current sign-in."
  it('归属账号对不上:说没发出去 + 指到设置,不说「说到一半断了」,不弹登录框', () => {
    const out = tr({ type: 'assistant', error: 'invalid_request', message: { model: '<synthetic>', content: [{ type: 'text', text: OWNER_RAW }] } })
    expect(out).toHaveLength(1)
    const n = out[0] as { kind: string; text: string; detail?: string }
    expect(n.kind).toBe('notice')
    expect(n.text).toContain('没有发出去')
    expect(n.text).toContain('换账号后接着聊')
    expect(n.text).not.toContain('说到一半断了')
    expect(n.detail).toContain('Nothing was sent')
  })
  // 对照:模型自己在正文里引用这句话(比如正在聊这个报错),照常是正文。
  it('真模型的正文里出现同一句话,不当成拦截', () => {
    const out = tr({ type: 'assistant', message: { model: 'claude-opus-5-6', content: [{ type: 'text', text: OWNER_RAW }] } })
    expect(out.some((e) => e.kind === 'notice')).toBe(false)
    expect(out.some((e) => e.kind === 'assistant-text')).toBe(true)
  })

  // 老字段的那一路(落盘侧给 isApiErrorMessage、没给 typed 的 error),同样认。
  it('只给 isApiErrorMessage 的旧形态也认', () => {
    const out = tr({
      type: 'assistant',
      isApiErrorMessage: true,
      message: { model: '<synthetic>', content: [{ type: 'text', text: 'API Error: The response stopped arriving.' }] }
    })
    expect(out[0]).toMatchObject({ kind: 'notice', level: 'error' })
  })

  // ⚠️ 判据必须是两个条件都成立。这两条守的就是"别把真内容也吞了":
  it('真模型的消息带 error(比如输出截断)时,正文照常透传 —— 那是真内容', () => {
    const out = tr({
      type: 'assistant',
      error: 'max_output_tokens',
      message: { model: 'claude-opus-5', content: [{ type: 'text', text: '写到一半被截断的真正文' }] }
    })
    expect(out).toEqual([{ kind: 'assistant-text', runId: 'r1', text: '写到一半被截断的真正文' }])
  })

  it('<synthetic> 但没有错误标志的占位消息不算断流', () => {
    const out = tr({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: '某种占位正文' }] } })
    expect(out).toEqual([{ kind: 'assistant-text', runId: 'r1', text: '某种占位正文' }])
  })

  // 断流的原因要是认证挂了,登录窗口照样得弹(同 api_retry 那一路的 RETRY_AUTH_ERRORS)。
  it('断流原因是认证失败时,补一条 auth-required', () => {
    const out = tr({
      type: 'assistant',
      error: 'authentication_failed',
      message: { model: '<synthetic>', content: [{ type: 'text', text: 'API Error' }] }
    })
    expect(out.map((e) => e.kind)).toEqual(['notice', 'auth-required'])
  })

  // 设计文档 §2/C 批:message.uuid 贴到它产出的每个聊天项上,给将来的
  // retract 用。缺席就不带这个键(旧会话/SDK 没给)。
  it('消息带 uuid 时,产出的 assistant-text/tool/thinking 都带上同一个 uuid', () => {
    expect(tr({ type: 'assistant', uuid: 'msg-1', message: { content: [{ type: 'text', text: 'hi' }] } })).toEqual([
      { kind: 'assistant-text', runId: 'r1', text: 'hi', uuid: 'msg-1' }
    ])
    const ctx = makeCtx()
    const toolOut = translateSdkMessage(
      msg({ type: 'assistant', uuid: 'msg-2', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } }),
      ctx
    )
    expect(toolOut[0]).toMatchObject({ kind: 'tool', uuid: 'msg-2' })
    expect(tr({ type: 'assistant', uuid: 'msg-3', message: { content: [{ type: 'thinking', thinking: 'reasoning' }] } })).toEqual([
      { kind: 'thinking', runId: 'r1', text: 'reasoning', uuid: 'msg-3' }
    ])
  })

  it('assistant.supersedes → 一条 retract 排在这条消息自己内容的前面', () => {
    expect(
      tr({
        type: 'assistant',
        uuid: 'msg-new',
        supersedes: ['msg-old-1', 'msg-old-2'],
        message: { content: [{ type: 'text', text: '重新答一次' }] }
      })
    ).toEqual([
      { kind: 'retract', runId: 'r1', uuids: ['msg-old-1', 'msg-old-2'] },
      { kind: 'assistant-text', runId: 'r1', text: '重新答一次', uuid: 'msg-new' }
    ])
  })

  it('supersedes 是空数组 / 混进非字符串元素时:空的不发,混进的元素被滤掉', () => {
    expect(tr({ type: 'assistant', supersedes: [], message: { content: [{ type: 'text', text: 'x' }] } })).toEqual([
      { kind: 'assistant-text', runId: 'r1', text: 'x' }
    ])
    expect(tr({ type: 'assistant', supersedes: [1, 'ok', null], message: { content: [{ type: 'text', text: 'x' }] } })).toEqual([
      { kind: 'retract', runId: 'r1', uuids: ['ok'] },
      { kind: 'assistant-text', runId: 'r1', text: 'x' }
    ])
  })
})

describe('model_refusal_fallback — 设计文档 §1.2/C 批', () => {
  it('带 retracted_message_uuids → 一条 retract + 一条说明 notice(带上换成了哪个模型)', () => {
    expect(
      tr({
        type: 'system',
        subtype: 'model_refusal_fallback',
        retracted_message_uuids: ['a', 'b'],
        fallback_model: 'claude-haiku-4-5'
      })
    ).toEqual([
      { kind: 'retract', runId: 'r1', uuids: ['a', 'b'] },
      { kind: 'notice', runId: 'r1', level: 'info', text: '模型拒答了这次请求,已经换成 claude-haiku-4-5 重新问了一次。' }
    ])
  })

  it('没有 retracted_message_uuids(字段缺席/空数组)→ 只发说明 notice,不发 retract', () => {
    expect(tr({ type: 'system', subtype: 'model_refusal_fallback', fallback_model: 'claude-haiku-4-5' })).toEqual([
      { kind: 'notice', runId: 'r1', level: 'info', text: '模型拒答了这次请求,已经换成 claude-haiku-4-5 重新问了一次。' }
    ])
    expect(tr({ type: 'system', subtype: 'model_refusal_fallback', retracted_message_uuids: [] })).toEqual([
      { kind: 'notice', runId: 'r1', level: 'info', text: '模型拒答了这次请求,已经换个模型重新问了一次。' }
    ])
  })

  it('retracted_message_uuids 混进非字符串元素 → 只留字符串的', () => {
    expect(tr({ type: 'system', subtype: 'model_refusal_fallback', retracted_message_uuids: ['a', 42, null] })).toEqual([
      { kind: 'retract', runId: 'r1', uuids: ['a'] },
      { kind: 'notice', runId: 'r1', level: 'info', text: '模型拒答了这次请求,已经换个模型重新问了一次。' }
    ])
  })

  // 明确不在 C 批范围内:没有可降级的目标,也就没有 retracted_message_uuids 这个字段
  // (SDK 类型上压根没有它)——这里钉一下"确实没处理",别让它以后被误当成遗漏去补。
  it('model_refusal_no_fallback 依然不处理(不在 C 批范围内)', () => {
    expect(tr({ type: 'system', subtype: 'model_refusal_no_fallback', original_model: 'x' })).toEqual([])
  })
})

describe('tool_result (user messages)', () => {
  it('closes out a known tool as a done event, carrying Bash output', () => {
    const ctx = makeCtx()
    ctx.toolLabels.set('t1', { title: '运行命令', name: 'Bash' })
    const out = translateSdkMessage(msg({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'done\n', is_error: false }] } }), ctx)
    expect(out[0]).toMatchObject({ kind: 'tool', toolUseId: 't1', status: 'done', tool: 'Bash', output: 'done' })
  })

  it('carries an error flag + output whatever the tool', () => {
    const ctx = makeCtx()
    ctx.toolLabels.set('t2', { title: '查看文件', name: 'Read' })
    const out = translateSdkMessage(msg({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'boom', is_error: true }] } }), ctx)
    expect(out[0]).toMatchObject({ status: 'done', isError: true, output: 'boom' })
  })

  it('a replayed user message → a rewindPoint event carrying the file-rewind uuid', () => {
    const out = tr({ type: 'user', isReplay: true, uuid: 'usr-abc', message: { role: 'user', content: 'hi' } })
    expect(out).toEqual([{ kind: 'rewindPoint', runId: 'r1', uuid: 'usr-abc' }])
  })

  // 形状照抄 2026-12-10 真 SDK 探针:插队型回报是一条带 origin 的 user replay,content 是字符串。
  it('插队型后台回报的 replay ⇒ bg-note(mid),不再当 rewindPoint', () => {
    const xml =
      '<task-notification>\n<task-id>b5pegwoz4</task-id>\n<tool-use-id>toolu_01G</tool-use-id>\n<status>completed</status>\n<summary>Background command "sleep 3" completed (exit code 0)</summary>\n</task-notification>'
    const out = tr({
      type: 'user',
      isReplay: true,
      uuid: 'usr-n',
      timestamp: '2026-12-10T01:00:00.000Z',
      origin: { kind: 'task-notification', producer: 'session-task' },
      message: { role: 'user', content: xml }
    })
    expect(out).toEqual([
      {
        kind: 'bg-note',
        runId: 'r1',
        place: 'mid',
        notes: [expect.objectContaining({ taskId: 'b5pegwoz4', toolUseId: 'toolu_01G', at: Date.parse('2026-12-10T01:00:00.000Z') })]
      }
    ])
    // 没 origin 的老 CLI:认正文开头;解析不出块 ⇒ 什么都不发(也不发 rewindPoint —— 那不是提问)
    expect(tr({ type: 'user', isReplay: true, uuid: 'u2', message: { role: 'user', content: xml } })[0].kind).toBe('bg-note')
    expect(tr({ type: 'user', isReplay: true, uuid: 'u3', origin: { kind: 'task-notification' }, message: { role: 'user', content: '<task-notification>' } })).toEqual([])
  })

  it('a non-replay user message is NOT treated as a rewind point', () => {
    const out = tr({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } })
    expect(out.some((e) => e.kind === 'rewindPoint')).toBe(false)
  })

  it('suppressed tool_results emit nothing', () => {
    const ctx = makeCtx()
    ctx.suppressed.add('td1')
    expect(translateSdkMessage(msg({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'td1', content: 'ok' }] } }), ctx)).toEqual([])
  })
})

describe('result messages', () => {
  it('success → one usage event; tokens sum input+output+cache and accumulate on the session', () => {
    const ctx = makeCtx()
    const out = translateSdkMessage(
      msg({ type: 'result', subtype: 'success', usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 0 }, total_cost_usd: 0.02 }),
      ctx
    )
    // contextTokens 是**只算输入侧**的那个数(input + 两种 cache,不含本回合输出)—— 它是
     // "这段对话占了多满"那根表的读数,和计费用的 turnTokens 刻意不是同一个和。
    expect(out).toEqual([
      {
        kind: 'usage',
        runId: 'r1',
        turnTokens: 35,
        thinkingTokens: 0,
        sessionTokens: 35,
        turnCostUsd: 0.02,
        sessionCostUsd: 0.02,
        contextTokens: 15
      }
    ])
    expect(ctx.usage.session).toBe(35)
  })

  // 回归(2026-08-20):`usage` 顶层的 input_tokens/cache_*_input_tokens 是官方文档写明的
  // "cumulative"口径 —— 一轮里工具往返几次,这几个字段就累加几次,是花钱口径,不是"当前
  // 上下文占多少"。真实上下文要按 `usage.iterations` 的**最后一条**算(官方注释原话:
  // "Calculate the true context window size from the last iteration.")。下面的数字取自
  // 一次真实的新会话第一轮(5 次工具往返):顶层累加读到 904,859,但那一轮结束时真实占用
  // 只有 81,143 —— 旧代码拿顶层字段当分子,新会话一轮就冲到「记忆 100%」。
  it('contextTokens reads the LAST iteration, not the cumulative top-level usage fields', () => {
    const ctx = makeCtx()
    const out = translateSdkMessage(
      msg({
        type: 'result',
        subtype: 'success',
        usage: {
          input_tokens: 28,
          output_tokens: 11361,
          cache_creation_input_tokens: 58124,
          cache_read_input_tokens: 846707,
          iterations: [
            { type: 'message', input_tokens: 2, output_tokens: 747, cache_creation_input_tokens: 933, cache_read_input_tokens: 80208 }
          ]
        },
        total_cost_usd: 0.774
      }),
      ctx
    )
    expect((out[0] as unknown as { contextTokens: number }).contextTokens).toBe(81143) // 不是 904,859
  })

  it('no `usage.iterations` (older SDK / shape drift) → falls back to the cumulative top-level fields', () => {
    const ctx = makeCtx()
    const out = translateSdkMessage(
      msg({ type: 'result', subtype: 'success', usage: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 0 }, total_cost_usd: 0.02 }),
      ctx
    )
    expect((out[0] as unknown as { contextTokens: number }).contextTokens).toBe(15)
  })

  // 回归:SDK 的 total_cost_usd 是**会话累计**,不是本轮 —— 直接 += 会滚成三角级数,
  // 长会话上把金额放大十几倍。下面这三个数是实测抓的(haiku,三轮),每个都等于
  // 上一个加上本轮 usage 按官方价手算出来的花费。
  it('total_cost_usd is session-cumulative: the turn cost is the delta, and only the delta accumulates', () => {
    const ctx = makeCtx()
    const turn = (cum: number): { turnCostUsd: number; sessionCostUsd: number } =>
      translateSdkMessage(
        msg({ type: 'result', subtype: 'success', usage: { input_tokens: 10 }, total_cost_usd: cum }),
        ctx
      )[0] as unknown as { turnCostUsd: number; sessionCostUsd: number }

    expect(turn(0.018668)).toMatchObject({ turnCostUsd: 0.018668, sessionCostUsd: 0.018668 })
    // 本轮真实花费 0.006406,不是 0.025074。
    expect(turn(0.025074).turnCostUsd).toBeCloseTo(0.006406, 9)
    expect(turn(0.030157)).toMatchObject({ sessionCostUsd: 0.030157 })
    // 会话总额 = 最后一个累计值本身;旧代码这里会得到 0.0739(≈2.45×)。
    expect(ctx.usage.costUsd).toBeCloseTo(0.030157, 9)
  })

  it('a restarted subprocess (cumulative resets to 0) never walks the session total backwards', () => {
    const ctx = makeCtx()
    const cost = (cum: number): number =>
      (translateSdkMessage(msg({ type: 'result', subtype: 'success', usage: {}, total_cost_usd: cum }), ctx)[0] as unknown as { turnCostUsd: number })
        .turnCostUsd

    cost(0.5)
    expect(cost(0.01)).toBe(0) // 累计值倒退 → 这一轮记 0,而不是负数
    expect(ctx.usage.costUsd).toBe(0.5)
    expect(cost(0.03)).toBeCloseTo(0.02, 9) // 之后按新进程的增量继续算
    expect(ctx.usage.costUsd).toBeCloseTo(0.52, 9)
  })

  // 回归:result.usage 只有主线,子 agent 的 token 完全不在里面,但它们的钱照样进
  // total_cost_usd —— 只按 usage 记就会让「$/token」凭空虚高。modelUsage 是唯一的全口径,
  // 而且和 total_cost_usd 一样是会话累计。下面的数字取自一次真实的带子 agent 会话。
  it('turn tokens come from modelUsage (the only ledger that counts subagents), by delta', () => {
    const ctx = makeCtx()
    const res = (usage: unknown, cumTok: number, cumCost: number): { turnTokens: number; sessionTokens: number; contextTokens?: number } =>
      translateSdkMessage(
        msg({
          type: 'result',
          subtype: 'success',
          usage,
          total_cost_usd: cumCost,
          modelUsage: { 'claude-haiku-4-5': { inputTokens: cumTok, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: cumCost } }
        }),
        ctx
      )[0] as unknown as { turnTokens: number; sessionTokens: number; contextTokens?: number }

    // 第 1 轮:主线 270,060,但连子 agent 一起是 654,121。
    const t1 = res({ input_tokens: 14, output_tokens: 402, cache_read_input_tokens: 46176, cache_creation_input_tokens: 223468 }, 654121, 0.4535776)
    expect(t1.turnTokens).toBe(654121) // 不是 usage 的 270,060
    // 记忆表盘仍然只看本轮主线的输入侧 —— 子 agent 的 context 不占这个窗口。
    expect(t1.contextTokens).toBe(269658)
    // 第 2 轮:累计没再涨(子 agent 的量上一轮已经结清),本轮就该记 0 而不是再加一遍。
    const t2 = res({ input_tokens: 10, output_tokens: 136, cache_read_input_tokens: 134713, cache_creation_input_tokens: 4275 }, 654121, 0.7694247)
    expect(t2.turnTokens).toBe(0)
    expect(t2.sessionTokens).toBe(654121)
  })

  it('no modelUsage (older SDK / shape drift) → falls back to the per-turn usage sum', () => {
    const ctx = makeCtx()
    const out = translateSdkMessage(
      msg({ type: 'result', subtype: 'success', usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 5 } }),
      ctx
    )
    expect(out[0]).toMatchObject({ turnTokens: 35, sessionTokens: 35 })
    // 空对象 / 垃圾值同样退回 usage,不能把整轮记成 0。
    const ctx2 = makeCtx()
    expect(
      translateSdkMessage(msg({ type: 'result', subtype: 'success', usage: { input_tokens: 7 }, modelUsage: {} }), ctx2)[0]
    ).toMatchObject({ turnTokens: 7 })
  })

  it('a user interrupt (aborted) → a neutral 已停止 notice, not an error', () => {
    const out = tr({ type: 'result', subtype: 'error_during_execution', usage: {}, terminal_reason: 'aborted_by_user' })
    expect(out.some((e) => e.kind === 'notice' && e.text.includes('已停止'))).toBe(true)
    expect(out.some((e) => e.kind === 'result')).toBe(false)
  })

  it('a plain error → a result event with friendly guidance', () => {
    const out = tr({ type: 'result', subtype: 'error_max_turns', usage: {} })
    const res = out.find((e) => e.kind === 'result')
    expect(res).toMatchObject({ ok: false })
  })

  it('an auth error → login guidance in the result summary + 一条 auth-required(去把登录框弹出来)', () => {
    const out = tr({ type: 'result', subtype: 'error_during_execution', usage: {}, errors: ['HTTP 401 unauthorized'] })
    const res = out.find((e) => e.kind === 'result') as { summary: string } | undefined
    expect(res?.summary).toBe(LOGIN_GUIDANCE)
    expect(out.some((e) => e.kind === 'auth-required')).toBe(true)
  })

  // 网关账号被拒的是设置里填的那把密钥:四种形态都不许说成 Claude 登录过期,也不许弹登录框。
  it('★ 网关账号上的认证失败:四种形态都指向那把密钥,不发 auth-required', () => {
    const url = 'https://gw.example/v1'
    const shapes = [
      { type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 5, retry_delay_ms: 1000, error: 'authentication_failed', error_status: 401 },
      { type: 'assistant', error: 'authentication_failed', message: { model: '<synthetic>', content: [{ type: 'text', text: 'API Error' }] } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Failed to authenticate: OAuth session expired and could not be refreshed' }] } },
      { type: 'result', subtype: 'error_during_execution', usage: {}, errors: ['HTTP 401 unauthorized'] }
    ]
    for (const [i, m] of shapes.entries()) {
      const out = tr(m, { ...makeCtx(), gatewayBaseUrl: url })
      const said = JSON.stringify(out.map((e) => ('text' in e ? e.text : 'summary' in e ? e.summary : '')))
      expect(out.some((e) => e.kind === 'auth-required'), `第 ${i} 种`).toBe(false)
      expect(said, `第 ${i} 种`).toContain('密钥')
      expect(said, `第 ${i} 种`).not.toMatch(/Claude|登录窗口|Anthropic/)
    }
  })

  it('普通报错不该弹登录框', () => {
    const out = tr({ type: 'result', subtype: 'error_during_execution', usage: {}, errors: ['ENOENT: no such file'] })
    expect(out.some((e) => e.kind === 'auth-required')).toBe(false)
  })
})

describe('子任务四条消息 —— 后台标记必须两条来路都接', () => {
  // 2026-09-29 真机红:标签上那颗"后台还有活"的点从来不亮。根因是 `is_backgrounded` 只从
  // `task_updated` 取,而 SDK 的语义是 **started 报"一起手就在后台"、updated 只报"后来被挪
  // 到后台"**(sdk.d.ts 的 SDKTaskStartedMessage.is_backgrounded 注释)。子代理默认后台派出
  // ⇒ 走的全是前一条路,于是那一整类任务从头到尾没人报过。
  //
  // 这一档在此之前**一条翻译层测试都没有** —— 洞正是从这儿溜过去的。

  it('★★ task_started 带 is_backgrounded:true ⇒ 原样透出(常态:子代理默认后台派出)', () => {
    const out = tr({
      type: 'system',
      subtype: 'task_started',
      task_id: 'T1',
      description: 'Running Sleep for 20 seconds',
      subagent_type: 'general-purpose',
      task_type: 'local_agent',
      is_backgrounded: true
    })
    expect(out).toEqual([
      expect.objectContaining({ kind: 'subtask', taskId: 'T1', phase: 'started', status: 'running', isBackgrounded: true })
    ])
  })

  it('task_started 带 is_backgrounded:false ⇒ 也要透出 false,不能当缺席', () => {
    // 缺席和 false 在合并层是两回事:缺席保留旧值,false 才是"它在前台、挡着那次工具调用"。
    const [ev] = tr({ type: 'system', subtype: 'task_started', task_id: 'T1', description: 'x', is_backgrounded: false })
    expect(ev).toMatchObject({ isBackgrounded: false })
  })

  it('task_started 不带这个字段 ⇒ 字段缺席(别塞一个 undefined 进去覆盖旧值)', () => {
    const [ev] = tr({ type: 'system', subtype: 'task_started', task_id: 'T1', description: 'x' })
    expect('isBackgrounded' in (ev as object)).toBe(false)
  })

  it('★ ambient 透出来 —— SDK 要求 host 把杂务任务排除在活动指示器之外', () => {
    const [ev] = tr({ type: 'system', subtype: 'task_started', task_id: 'T1', description: 'x', ambient: true })
    expect(ev).toMatchObject({ ambient: true })
  })

  it('★★ background_tasks_changed → bg-tasks 电平,整盘透出(含空集)', () => {
    // 空集**必须**也发出去:它正是"最后一件跑完了"的那一刻,吞掉的话标签上那颗点就灭不了。
    expect(tr({ type: 'system', subtype: 'background_tasks_changed', tasks: [] })).toEqual([
      { kind: 'bg-tasks', runId: 'r1', tasks: [] }
    ])
    expect(
      tr({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [
          { task_id: 'T1', task_type: 'local_agent', description: '跑测试' },
          { task_id: 'T2', task_type: 'local_bash', description: 'sleep 20', ambient: true }
        ]
      })
    ).toEqual([
      {
        kind: 'bg-tasks',
        runId: 'r1',
        tasks: [
          { taskId: 'T1', taskType: 'local_agent', description: '跑测试' },
          { taskId: 'T2', taskType: 'local_bash', description: 'sleep 20', ambient: true }
        ]
      }
    ])
  })

  it('task_updated 那一支照旧(跑着跑着被挪到后台)', () => {
    const [ev] = tr({
      type: 'system',
      subtype: 'task_updated',
      task_id: 'T1',
      patch: { is_backgrounded: true }
    })
    expect(ev).toMatchObject({ kind: 'subtask', phase: 'updated', isBackgrounded: true })
  })
})

describe('taskChangeFor — 待办领域卡的结构化改动(G4)', () => {
  it('ignores anything that is not a selena task tool', () => {
    expect(taskChangeFor('Bash', { command: 'ls' })).toBeUndefined()
    expect(taskChangeFor('mcp__selena__list_tasks', { scope: 'today' })).toBeUndefined()
    expect(taskChangeFor('mcp__lark__calendar_v4_calendarEvent_create', {})).toBeUndefined()
  })
  it('describes a new task, carrying the time and the repeater flag', () => {
    expect(
      taskChangeFor('mcp__selena__add_task', {
        title: ' 交周报 ',
        scheduled: '2026-07-29T10:00:00+08:00',
        recurrence: { every: 1, unit: 'week' }
      })
    ).toEqual({ op: 'add', title: '交周报', scheduled: '2026-07-29T10:00:00+08:00', repeat: true })
  })
  it('needs a title for add (a card with no subject is worse than none)', () => {
    expect(taskChangeFor('mcp__selena__add_task', { scheduled: 'x' })).toBeUndefined()
  })
  it('describes the id-based ops', () => {
    expect(taskChangeFor('mcp__selena__complete_task', { id: 't-1' })).toEqual({ op: 'complete', taskId: 't-1' })
    expect(taskChangeFor('mcp__selena__reschedule_task', { id: 't-1', scheduled: 'iso' })).toEqual({
      op: 'reschedule',
      taskId: 't-1',
      scheduled: 'iso'
    })
    expect(taskChangeFor('mcp__selena__set_task_state', { id: 't-1', state: 'DOING' })).toEqual({
      op: 'state',
      taskId: 't-1',
      state: 'DOING'
    })
    expect(taskChangeFor('mcp__selena__clock_in', { id: 't-1' })).toEqual({ op: 'clock-in', taskId: 't-1' })
    expect(taskChangeFor('mcp__selena__clock_out', {})).toEqual({ op: 'clock-out' })
  })
  it('drops an id-based op with no id (the card could not act on it)', () => {
    expect(taskChangeFor('mcp__selena__complete_task', {})).toBeUndefined()
    expect(taskChangeFor('mcp__selena__set_task_state', { id: 't-1' })).toBeUndefined()
  })
})

// ── 子代理归属(设计文档 §7 A′ 批,forwardSubagentText)────────────────
//
// 判据全部围绕一件事:**带 `parent_tool_use_id` 的消息一条都不许走主线那几条事件**。
// 这个字段在 SDK 上一直都在,而接收侧此前一次都没读过 —— 所以下面几例既是新功能的测试,
// 也是那条既有串味(子代理的工具调用平铺进主时间线)的回归。
describe('subagent attribution (parent_tool_use_id)', () => {
  const sub = (o: Record<string, unknown>): Record<string, unknown> => ({ parent_tool_use_id: 'task-1', ...o })

  it('子代理的正文 → subagent 事件,而不是 assistant-text(否则它说的话会混进主气泡)', () => {
    expect(tr(sub({ type: 'assistant', uuid: 'u1', message: { content: [{ type: 'text', text: '  查完了  ' }] } }))).toEqual([
      { kind: 'subagent', runId: 'r1', parentToolUseId: 'task-1', entry: { kind: 'text', text: '查完了' } }
    ])
  })

  it('子代理的 thinking → subagent 事件,不开主线那个思考节点', () => {
    expect(tr(sub({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: '先看 package.json' }] } }))).toEqual([
      { kind: 'subagent', runId: 'r1', parentToolUseId: 'task-1', entry: { kind: 'thinking', text: '先看 package.json' } }
    ])
  })

  it('子代理调的工具 → 挂在父卡下面,不在主时间线上另起一张工具卡', () => {
    const out = tr(sub({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'c1', name: 'Read', input: { file_path: '/p/a.ts' } }] } }))
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ kind: 'subagent', parentToolUseId: 'task-1', entry: { kind: 'tool', toolUseId: 'c1' } })
    expect(out.some((e) => e.kind === 'tool')).toBe(false)
  })

  it('子代理工具的结果 → done 的 subagent 事件,标签沿用 start 时登记的那个', () => {
    const ctx = makeCtx()
    tr(sub({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'c1', name: 'Read', input: { file_path: '/p/a.ts' } }] } }), ctx)
    const out = tr(sub({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'c1' }] } }), ctx)
    expect(out).toHaveLength(1)
    const entry = (out[0] as { entry: { kind: string; toolUseId?: string; done?: boolean; label?: string } }).entry
    expect(entry).toMatchObject({ kind: 'tool', toolUseId: 'c1', done: true })
    expect(entry.label?.endsWith('✓')).toBe(true)
  })

  it('子代理工具报错 → isError,标签收 ✗', () => {
    const out = tr(sub({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'c9', is_error: true }] } }))
    const entry = (out[0] as { entry: { isError?: boolean; label?: string } }).entry
    expect(entry.isError).toBe(true)
    expect(entry.label?.endsWith('✗')).toBe(true)
  })

  it('★ 子代理的流式帧整条丢掉 —— 三处主线状态一个都不许被它动到', () => {
    const ctx = makeCtx()
    // 1) text/thinking delta 不许变成主线的「往正在流的气泡里追字」
    expect(tr(sub({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '子代理在说话' } } }), ctx)).toEqual([])
    expect(tr(sub({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '嗯' } } }), ctx)).toEqual([])
    // 2) thinkingOpen 是**单个**布尔,被子代理的块开合配对错乱之后主线的思考节点就关不上了
    tr(sub({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } } }), ctx)
    expect(ctx.stream.thinkingOpen).toBe(false)
    // 3) 本轮 live token 计数不许被子代理那一请求冲掉
    ctx.usage.liveOutput = 42
    tr(sub({ type: 'stream_event', event: { type: 'message_start', message: { usage: { output_tokens: 999 } } } }), ctx)
    tr(sub({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 999 } } }), ctx)
    expect(ctx.usage.liveOutput).toBe(42)
    // 4) 「记忆」条的轮中读数也不许被子代理的请求顶掉 —— 子代理跑在自己的窗口里,
    //    它的输入量和主线上下文占多满没关系
    ctx.usage.liveContext = 150_000
    tr(sub({ type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 5, cache_read_input_tokens: 40_000 } } } }), ctx)
    expect(ctx.usage.liveContext).toBe(150_000)
  })

  it('★ 子代理里的 TodoWrite / TaskCreate 不再改写主线那块待办面板', () => {
    const ctx = makeCtx()
    const out = tr(
      sub({
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', id: 'c1', name: 'TodoWrite', input: { todos: [{ content: '子代理自己的清单', status: 'pending' }] } },
            { type: 'tool_use', id: 'c2', name: 'TaskCreate', input: { subject: '子代理自己的任务' } }
          ]
        }
      }),
      ctx
    )
    expect(out.every((e) => e.kind === 'subagent')).toBe(true)
    expect(out.some((e) => e.kind === 'todos')).toBe(false)
    expect(ctx.tasks).toEqual([])
    expect(ctx.pendingCreates.size).toBe(0)
  })

  it('parent_tool_use_id 为 null(主线)时一切照旧 —— 分流不碰主线那条路', () => {
    expect(tr({ type: 'assistant', parent_tool_use_id: null, uuid: 'u1', message: { content: [{ type: 'text', text: '好的' }] } })).toEqual([
      { kind: 'assistant-text', runId: 'r1', text: '好的', uuid: 'u1' }
    ])
    expect(tr({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } } })).toEqual([
      { kind: 'assistant-delta', runId: 'r1', text: 'hi' }
    ])
  })
})

/**
 * 本机引擎和远程/colima 引擎跑的是**两份**消费循环(agent.ts / harness/node/
 * headless-query-driver.ts),中间只靠"都调同一个翻译函数"来保证两边给界面的事件一模一样。
 *
 * 这条约定没有任何编译期约束,而破坏它的后果**在界面上看不出来**:远程那条路少发一种事件,
 * 菜单照弹、命令照发,只是少一行说明 —— 没人会去查那是漏了。所以按源码钉。
 *
 * ⚠️ 钉的是"两边都出现",不是行号/上下文 —— 重构可以随便挪,加第三条驱动时这条会红,
 *    那正是它该红的时候。
 */
describe('约定:两条驱动都走同一个翻译出口', () => {
  const read = (rel: string): string => {
    const { readFileSync } = require('node:fs') as typeof import('node:fs')
    return readFileSync(new URL(rel, import.meta.url), 'utf8')
      .split('\n')
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)) // 注释里提到这几个名字的不算
      .join('\n')
  }
  const DRIVERS: [string, string][] = [
    ['本机(agent.ts)', './agent.ts'],
    ['远程节点(headless-query-driver.ts)', './harness/node/headless-query-driver.ts']
  ]

  it.each(DRIVERS)('%s 调 translateSdkMessage', (_label, rel) => {
    expect(read(rel)).toContain('translateSdkMessage(')
  })

  // init 的 `slash_commands` 只有名字(sdk.d.ts:5100 是 string[]),菜单第二行要的描述
  // 只有 `supportedCommands()` 给得出 —— 这一趟少一边,那条引擎的菜单就只有名字。
  it.each(DRIVERS)('%s 调 commandsFromQuery(补描述那一趟)', (_label, rel) => {
    expect(read(rel)).toContain('commandsFromQuery(')
  })

  // 「记忆」条的分母只有 CLI 报得出 —— 少调一边,那条引擎的条子永远是「—」,而且没有报错。
  it.each(DRIVERS)('%s 调 contextCeilingFromQuery(「记忆」条分母)', (_label, rel) => {
    expect(read(rel)).toContain('contextCeilingFromQuery(')
  })

  // 灰字「猜你下一句」只在 query 选项里开了才会来 —— 少开一边,那条引擎的会话永远没有灰字,
  // 而且没有任何报错(CLI 不发 = 正常态)。
  it.each(DRIVERS)('%s 开了 promptSuggestions', (_label, rel) => {
    expect(read(rel)).toMatch(/promptSuggestions:\s*true/)
  })

  // 侧问两边必须是**同一个** askSideVia:那个方法没进公开类型,判在不在、怎么认取消都在它里面,
  // 哪边自己另写一份,两台机器上就会收成两种形状(同 toContextBreakdown 那条理由)。
  it.each(DRIVERS)('%s 的侧问走 askSideVia', (_label, rel) => {
    expect(read(rel)).toMatch(/askSideVia\(q,/)
  })
})

describe('system/control_request_progress —— 侧问在主消息流里留的那一拍', () => {
  // 每次侧问 CLI 都往**主**消息流里推一条(实测,e2e/labs/_side-question-probe.mjs)。它不是
  // 这段对话的任何东西,翻出任何事件都会在时间线上多一行、或者把 running 点亮。
  it('翻不出任何事件', () => {
    expect(tr({ type: 'system', subtype: 'control_request_progress', request_id: 'r1', status: 'started', uuid: 'u', session_id: 's' })).toEqual([])
    expect(
      tr({ type: 'system', subtype: 'control_request_progress', request_id: 'r1', status: 'api_retry', attempt: 1, max_retries: 3, retry_delay_ms: 500, uuid: 'u', session_id: 's' })
    ).toEqual([])
  })
})

describe('prompt_suggestion —— 输入框灰字', () => {
  it('翻成 prompt-suggestion,去首尾空白', () => {
    expect(tr({ type: 'prompt_suggestion', suggestion: '  跑一下测试看看 \n', uuid: 'u', session_id: 's' })).toEqual([
      { kind: 'prompt-suggestion', runId: 'r1', text: '跑一下测试看看' }
    ])
  })

  it('空的 / 全空白 / 不是字符串 ⇒ 不发事件(而不是发一条空灰字)', () => {
    expect(tr({ type: 'prompt_suggestion', suggestion: '', uuid: 'u', session_id: 's' })).toEqual([])
    expect(tr({ type: 'prompt_suggestion', suggestion: '   ', uuid: 'u', session_id: 's' })).toEqual([])
    expect(tr({ type: 'prompt_suggestion', suggestion: 42, uuid: 'u', session_id: 's' })).toEqual([])
  })

  it('超长的按 PROMPT_SUGGESTION_MAX 截断', () => {
    const [ev] = tr({ type: 'prompt_suggestion', suggestion: '字'.repeat(PROMPT_SUGGESTION_MAX + 50), uuid: 'u', session_id: 's' })
    expect(ev).toMatchObject({ kind: 'prompt-suggestion' })
    expect((ev as { text: string }).text).toHaveLength(PROMPT_SUGGESTION_MAX)
  })
})

// 「记忆」条的分母 = CLI 自己报的天花板。2026-12-13:渲染层按名字把原生 1M 的 opus-5-5 猜成 200K,
// 168.9K 时条子 100%,CLI 说还有 48.1K。回包骨架是当天 0.3.332 上 `getContextUsage({detail:'summary'})`
// 的实测(e2e/labs/_context-usage-timing.mjs,resume 一段 168K 会话、AUTO_COMPACT_WINDOW=250000)。
describe('toContextCeiling / contextCeilingFromQuery', () => {
  const real = {
    model: 'claude-opus-5-5',
    totalTokens: 167944,
    maxTokens: 250000,
    rawMaxTokens: 250000,
    autoCompactThreshold: 217000,
    isAutoCompactEnabled: true,
    categories: [{ name: 'Autocompact buffer', tokens: 33000, color: '', kind: 'buffer' }]
  }

  it('开着压缩 → 天花板是触发点 217K,不是窗口 250K', () => {
    expect(toContextCeiling(real, 'r')).toEqual({ kind: 'context-ceiling', runId: 'r', ceiling: 217000, autoCompact: true })
  })

  it('关着压缩 → 天花板是窗口上限', () => {
    expect(toContextCeiling({ ...real, isAutoCompactEnabled: false }, 'r')).toEqual({
      kind: 'context-ceiling',
      runId: 'r',
      ceiling: 250000,
      autoCompact: false
    })
  })

  it('开着但没有 autoCompactThreshold(老 CLI)→ 不发,不拿 maxTokens 冒充(那会低报)', () => {
    const { autoCompactThreshold: _drop, ...old } = real
    expect(toContextCeiling(old, 'r')).toBeNull()
  })

  it('认不出开没开 / 垃圾值 / 空回包 → 不发', () => {
    const { isAutoCompactEnabled: _drop, ...noFlag } = real
    expect(toContextCeiling(noFlag, 'r')).toBeNull()
    expect(toContextCeiling({ ...real, autoCompactThreshold: 0 }, 'r')).toBeNull()
    expect(toContextCeiling({ ...real, autoCompactThreshold: '217000' }, 'r')).toBeNull()
    expect(toContextCeiling(null, 'r')).toBeNull()
  })

  it('走 summary(30ms)不走 full(3s)', async () => {
    const getContextUsage = vi.fn(async () => real)
    expect(await contextCeilingFromQuery({ getContextUsage }, 'r')).toHaveLength(1)
    expect(getContextUsage).toHaveBeenCalledWith({ detail: 'summary' })
  })

  it('问的时候抛了 → 空数组,不往外抛(fire-and-forget 的调用方没有 catch)', async () => {
    const getContextUsage = vi.fn(async () => {
      throw new Error('CLI 没了')
    })
    await expect(contextCeilingFromQuery({ getContextUsage }, 'r')).resolves.toEqual([])
  })
})
