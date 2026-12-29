// ─────────────────────────────────────────────────────────────────────────────
// 「设置里配的两份名单在 VM 里也算数」—— 节点侧的**执行**证明。
// ─────────────────────────────────────────────────────────────────────────────
//
// perm-rules.test.ts 证的是名单怎么夹(coerce/same),permission-core 那边证的是规则怎么匹配。
// 这一份证的是**唯一真正重要的那件事**:名单已经接到跑在 colima VM 里的那段会话的
// canUseTool 和 PreToolUse hook 上,而且判定顺序和 mac 那侧一致。
//
// 为什么必须单独测这一层:名单从设置页到 VM 要过 wire(create 的 config / set-perms),
// 中间任何一环接歪了,**屏幕上不会有任何异常** —— deny 名单静默失效就是"我以为禁了、其实没禁"。
// transport/serve/remote-client 那三份测的是「消息传没传到」,这份测的是「传到了有没有用」。
//
// 打法:mock 掉 SDK 的 `query`(其余导出保留真的 —— host-exec-tool 要用 createSdkMcpServer/tool),
// 把它收到的 `options` 扣下来,然后**直接调** options.canUseTool 与 options.hooks.PreToolUse[0]
// .hooks[0]。这是这两个闸在真实运行时被调用的唯一方式,所以直调等于跑真路径。

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HookJSONOutput, Options, PermissionResult } from '@anthropic-ai/claude-agent-sdk'
import type { PermissionRequest } from '../../../shared/agent'
import type { PermissionRules } from '../../../shared/perm-rules'

/** query() 收到的 options 落在这里。vi.hoisted 是为了让 mock 工厂能安全引用它(TDZ)。 */
const box = vi.hoisted(() => ({ options: null as unknown }))

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const real = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()
  return {
    ...real,
    query: ({ options }: { options: unknown }) => {
      box.options = options
      // 会话的消费循环 `for await (const message of q)` 必须能立刻走完,不然测试挂着不退。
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
  // driver 会 mkdirSync(cwd) —— 给它一个真目录,免得测的是"建目录失败"这条无关支路。
  CWD = mkdtempSync(join(tmpdir(), 'selena-headless-perms-'))
})
afterAll(() => {
  rmSync(CWD, { recursive: true, force: true })
})

interface Started {
  /** 控制面被问到的工具名(空 = 一次都没弹卡)。 */
  asks: string[]
  /** 控制面收到的完整请求(看 allowKey / persistRules 有没有带上)。 */
  reqs: PermissionRequest[]
  canUseTool: (tool: string, input: Record<string, unknown>) => Promise<PermissionResult | null>
  /** tier-3 的 PreToolUse hook,按真实入参形状调。 */
  hook: (tool: string, input: Record<string, unknown>) => Promise<HookJSONOutput>
  setPermissions: (rules: PermissionRules) => void
  end: () => void
}

/** 起一段节点会话,把它那两个闸包成能直接调的函数。`permissions` 刻意收 unknown —— 要能塞垃圾。 */
function start(permissions?: unknown): Started {
  box.options = null
  const asks: string[] = []
  const reqs: PermissionRequest[] = []
  const session = createHeadlessSession(
    { cwd: CWD, runId: 'run-1', permissions: permissions as PermissionRules | undefined },
    {
      onEvent: () => {},
      requestPermission: async (req: PermissionRequest) => {
        asks.push(req.tool)
        reqs.push(req)
        return { behavior: 'allow' }
      },
      requestAnswer: async () => ({ kind: 'cancel' })
    }
  )
  const options = box.options as Options
  const canUseTool = options.canUseTool
  const hookFn = options.hooks?.PreToolUse?.[0]?.hooks?.[0]
  if (!canUseTool || !hookFn) throw new Error('options 里没有 canUseTool / PreToolUse hook —— 这两个闸掉了')
  const signal = new AbortController().signal
  return {
    asks,
    reqs,
    canUseTool: (tool, input) => canUseTool(tool, input as never, { signal, toolUseID: 'tu-1', requestId: 'rq-1' }),
    hook: (tool, input) =>
      Promise.resolve(
        hookFn({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input } as never, undefined as never, {
          signal
        } as never)
      ),
    setPermissions: (rules) => void session.setPermissions?.(rules),
    end: () => session.end()
  }
}

/** hook 的 deny 判据(denyHook 的形状)。 */
function hookDenied(out: HookJSONOutput): boolean {
  const o = (out as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
  return o?.permissionDecision === 'deny'
}

/** hook 的 ask 判据(askHook 的形状)。 */
function hookAsked(out: HookJSONOutput): boolean {
  const o = (out as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
  return o?.permissionDecision === 'ask'
}

const SCREENSHOT_RULES: PermissionRules = {
  // 用户设置页里真实的那两份名单(截图里就是这些)。
  allow: ['Bash(*)', 'Read(*)', 'Write(*)', 'Edit(*)'],
  deny: ['WebFetch', 'mcp__gitlab__*']
}

describe('节点侧的「永不允许」名单', () => {
  it('落在 PreToolUse hook 里判否 —— 这是唯一在任何 permissionMode(含 bypass)下都成立的位置', async () => {
    const s = start(SCREENSHOT_RULES)
    try {
      expect(hookDenied(await s.hook('WebFetch', { url: 'https://example.com' }))).toBe(true)
      // 通配也要在 hook 里生效(deny 名单里最常见的写法就是 `mcp__xxx__*`)。
      expect(hookDenied(await s.hook('mcp__gitlab__create_merge_request', {}))).toBe(true)
      // 没在名单上的:hook 不该多管(它只判红线/越界/MCP 档位)。
      expect(hookDenied(await s.hook('WebSearch', { query: 'x' }))).toBe(false)
    } finally {
      s.end()
    }
  })

  it('canUseTool 里也判否,而且**不回控制面** —— 已经禁掉的工具不该再弹一张卡问', async () => {
    const s = start(SCREENSHOT_RULES)
    try {
      const r = await s.canUseTool('WebFetch', { url: 'https://example.com' })
      expect(r?.behavior).toBe('deny')
      expect(s.asks).toEqual([])
    } finally {
      s.end()
    }
  })

  it('压过零副作用快放 —— 名单是用户的话,不是建议', async () => {
    const s = start({ allow: [], deny: ['TodoWrite'] })
    try {
      // TodoWrite 在 permissionOptions.allowedTools 和 canUseTool 里都是快放的,deny 必须排在前面。
      expect((await s.canUseTool('TodoWrite', { todos: [] }))?.behavior).toBe('deny')
      expect(s.asks).toEqual([])
    } finally {
      s.end()
    }
  })
})

describe('节点侧的「额外放行」名单', () => {
  it('直接放行,不弹卡(否则这份设置在 VM 里等于没配)', async () => {
    const s = start(SCREENSHOT_RULES)
    try {
      expect((await s.canUseTool('Bash', { command: 'npm install' }))?.behavior).toBe('allow')
      expect((await s.canUseTool('Write', { file_path: join(CWD, 'a.ts'), content: 'x' }))?.behavior).toBe('allow')
      expect(s.asks).toEqual([])
    } finally {
      s.end()
    }
  })

  it('放行 Bash 也开不了 sudo —— allow 刻意排在红线之后', async () => {
    const s = start(SCREENSHOT_RULES)
    try {
      const r = await s.canUseTool('Bash', { command: 'sudo rm -rf /var/log' })
      expect(r?.behavior).toBe('deny')
      // hook 那一侧同样拦住(纵深:上游规则预批准而跳过 canUseTool 时就靠它)。
      expect(hookDenied(await s.hook('Bash', { command: 'sudo rm -rf /var/log' }))).toBe(true)
      expect(s.asks).toEqual([])
    } finally {
      s.end()
    }
  })

  // 2026-10-17:裸 sudo/doas 从硬拒降级成「每次必须确认」—— 这台 VM 节点和 mac 侧 agent.ts
  // 走的是同一条策略(文件头 §7 的那句"逐条对齐"),所以这里也要跟着改,而不只是 mac 侧。
  it('裸 sudo 降级成确认,但「额外放行 Bash」照样开不了这扇门 —— 还是要回控制面问', async () => {
    const s = start(SCREENSHOT_RULES) // allow 里有 Bash(*),如果 forceAsk 被 allow 吃掉就是回归
    try {
      const r = await s.canUseTool('Bash', { command: 'sudo apt install x' })
      expect(r?.behavior).toBe('allow') // canUseTool 不是「拒绝」—— 它落到下面的 requestPermission,我们的 mock 一律应答 allow
      expect(s.asks).toEqual(['Bash']) // 关键断言:确实回控制面问了一次,不是被 allow 名单直接放过
      expect(hookAsked(await s.hook('Bash', { command: 'sudo apt install x' }))).toBe(true)
    } finally {
      s.end()
    }
  })

  it('没在名单上的工具照旧回控制面问', async () => {
    const s = start(SCREENSHOT_RULES)
    try {
      expect((await s.canUseTool('WebSearch', { query: 'x' }))?.behavior).toBe('allow')
      expect(s.asks).toEqual(['WebSearch'])
    } finally {
      s.end()
    }
  })
})

describe('set-perms 的即时生效与入站兜底', () => {
  it('setPermissions 之后**下一次**工具调用就按新名单判(不用重开会话)', async () => {
    const s = start({ allow: [], deny: [] })
    try {
      expect(hookDenied(await s.hook('WebFetch', { url: 'https://example.com' }))).toBe(false)
      s.setPermissions({ allow: ['WebSearch'], deny: ['WebFetch'] })
      expect(hookDenied(await s.hook('WebFetch', { url: 'https://example.com' }))).toBe(true)
      expect((await s.canUseTool('WebSearch', { query: 'x' }))?.behavior).toBe('allow')
      expect(s.asks).toEqual([])
      // 收回来也要立刻生效 —— 单向生效的话,用户删掉一条放行规则会以为已经收权了。
      s.setPermissions({ allow: [], deny: [] })
      expect(hookDenied(await s.hook('WebFetch', { url: 'https://example.com' }))).toBe(false)
      expect((await s.canUseTool('WebSearch', { query: 'x' }))?.behavior).toBe('allow')
      expect(s.asks).toEqual(['WebSearch'])
    } finally {
      s.end()
    }
  })

  it('wire 入站是 UNTRUSTED:形状不对就降级成空名单,绝不抛', async () => {
    for (const junk of [undefined, null, 'nope', 7, { allow: 'Read', deny: null }]) {
      const s = start(junk)
      try {
        // 空名单 = 什么都没放行、什么都没禁 → 该问的还是回控制面问。
        expect((await s.canUseTool('WebSearch', { query: 'x' }))?.behavior).toBe('allow')
        expect(s.asks).toEqual(['WebSearch'])
        expect(hookDenied(await s.hook('WebFetch', { url: 'https://example.com' }))).toBe(false)
        // set-perms 走同一条 wire,同样要夹。
        expect(() => s.setPermissions(junk as unknown as PermissionRules)).not.toThrow()
        expect(hookDenied(await s.hook('WebFetch', { url: 'https://example.com' }))).toBe(false)
      } finally {
        s.end()
      }
    }
  })
})

// 修 1 / 修 2(2026-11-15)。
describe('节点发给控制面的卡带着「记住它」要用的东西', () => {
  it('可记住的一类带 allowKey —— 控制面按它记「本次运行始终允许」(节点自己无状态)', async () => {
    const s = start({ allow: [], deny: [] })
    try {
      await s.canUseTool('Bash', { command: 'npm install' })
      expect(s.reqs[0]).toMatchObject({ allowAlways: true, allowKey: 'bash:install' })
    } finally {
      s.end()
    }
  })

  it('不可逆的不带 allowKey、不给「永久允许」', async () => {
    const s = start({ allow: [], deny: [] })
    try {
      await s.canUseTool('Bash', { command: 'cd /repo && git push --force' })
      expect(s.reqs[0].allowKey).toBeUndefined()
      expect(s.reqs[0].allowAlways).toBeFalsy()
      expect(s.reqs[0].persistRule).toBeUndefined()
    } finally {
      s.end()
    }
  })

  it('多段命令:永久允许的规则一段一条,显示串和规则数组一一对应', async () => {
    const s = start({ allow: [], deny: [] })
    try {
      await s.canUseTool('Bash', { command: 'cd /repo && git add -A && git commit -m x' })
      expect(s.reqs[0].persistRules).toEqual(['Bash(git add*)', 'Bash(git commit*)'])
      expect(s.reqs[0].persistRule).toBe('Bash(git add*)、Bash(git commit*)')
    } finally {
      s.end()
    }
  })
})

describe('节点侧的「额外放行」按段匹配', () => {
  it('`Bash(cd*)` 不再放行 cd 后面跟着的任何东西', async () => {
    const s = start({ allow: ['Bash(cd*)'], deny: [] })
    try {
      await s.canUseTool('Bash', { command: 'cd /repo && npm test' })
      expect(s.asks).toEqual(['Bash'])
    } finally {
      s.end()
    }
  })

  it('永久允许记下的那几条,下一次同样的组合直接放行', async () => {
    const s = start({ allow: ['Bash(git add*)', 'Bash(git commit*)'], deny: [] })
    try {
      expect((await s.canUseTool('Bash', { command: 'cd /other && git add a.ts && git commit -m y' }))?.behavior).toBe('allow')
      expect(s.asks).toEqual([])
    } finally {
      s.end()
    }
  })

  it('「永不允许」命中任何一段都拦(不只第一段)', async () => {
    const s = start({ allow: [], deny: ['Bash(git push*)'] })
    try {
      expect(hookDenied(await s.hook('Bash', { command: 'cd /repo && git push' }))).toBe(true)
      expect((await s.canUseTool('Bash', { command: 'cd /repo && git push' }))?.behavior).toBe('deny')
      expect(s.asks).toEqual([])
    } finally {
      s.end()
    }
  })
})

describe('过 wire 的是几层合好的名单', () => {
  it('★ 全局写满 40 条,排在后面的项目 / 会话那几条照样算数(开会话、中途推都是)', async () => {
    const full = Array.from({ length: 40 }, (_, i) => `mcp__x__t${i}`)
    const READ = (): [string, Record<string, unknown>] => ['Read', { file_path: join(CWD, 'a.ts') }]
    const denied = (o: HookJSONOutput): boolean =>
      (o as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision === 'deny'
    const s = start({ allow: [], deny: [...full, 'Read'] })
    try {
      expect(denied(await s.hook(...READ()))).toBe(true)
      s.setPermissions({ allow: [], deny: full })
      expect(denied(await s.hook(...READ()))).toBe(false)
      s.setPermissions({ allow: [], deny: [...full, 'Read'] })
      expect(denied(await s.hook(...READ()))).toBe(true)
    } finally {
      s.end()
    }
  })
})

describe('mac 上设置文件读不出来(unreadable)也过 wire(0-5 远程那半)', () => {
  const READ = (): [string, Record<string, unknown>] => ['Read', { file_path: join(CWD, 'a.ts') }]

  it('★ create 带 unreadable:本该放行的改成先问;对照组不带就放行;垃圾值不算', async () => {
    const ctl = start({ allow: [], deny: [] })
    try {
      expect(hookAsked(await ctl.hook(...READ()))).toBe(false)
    } finally {
      ctl.end()
    }
    const s = start({ allow: [], deny: [], unreadable: '设置文件读不出来' })
    try {
      expect(hookAsked(await s.hook(...READ()))).toBe(true)
    } finally {
      s.end()
    }
    for (const junk of [42, '', '   ', { x: 1 }]) {
      const j = start({ allow: [], deny: [], unreadable: junk })
      try {
        expect(hookAsked(await j.hook(...READ()))).toBe(false)
      } finally {
        j.end()
      }
    }
  })

  it('set-perms 推过来的也认(修好文件之后推一副不带的就恢复)', async () => {
    const s = start({ allow: [], deny: [] })
    try {
      s.setPermissions({ allow: [], deny: [], unreadable: '坏了' } as PermissionRules)
      expect(hookAsked(await s.hook(...READ()))).toBe(true)
      s.setPermissions({ allow: [], deny: [] })
      expect(hookAsked(await s.hook(...READ()))).toBe(false)
    } finally {
      s.end()
    }
  })
})
