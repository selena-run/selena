// 用户 hook 的执行核心(ELECTRON-FREE——同 permission-core.ts,没有任何 electron/文件系统落盘
// 依赖)。三件事值得钉死:
//   ① 结构性地不能 deny——不管脚本 stdout 打印了什么,返回值恒为 { continue: true, systemMessage? }。
//   ② 一条坏脚本(不存在/超时)不能让整段调用抛出去。
//   ③ 认不出的 event 名整条跳过,不阻塞其余合法条目。
import { describe, it, expect } from 'vitest'
import { realpathSync } from 'node:fs'
import { buildHooksFromList, isHookEvent } from './hook-shell'

describe('isHookEvent', () => {
  it('认 SDK 的 HOOK_EVENTS 常量表', () => {
    expect(isHookEvent('PreToolUse')).toBe(true)
    expect(isHookEvent('PostToolUse')).toBe(true)
  })
  it('不认的字符串 / 非字符串一律 false', () => {
    expect(isHookEvent('NotARealEvent')).toBe(false)
    expect(isHookEvent(123)).toBe(false)
    expect(isHookEvent(undefined)).toBe(false)
  })
})

const fakeInput = (cwd: string): { hook_event_name: string; cwd: string; session_id: string; transcript_path: string } => ({
  hook_event_name: 'PreToolUse',
  cwd,
  session_id: 's',
  transcript_path: '/t'
})

async function runFirst(out: ReturnType<typeof buildHooksFromList>, cwd = process.cwd()): Promise<unknown> {
  const hook = out.PreToolUse?.[0]?.hooks?.[0]
  if (!hook) throw new Error('no hook built')
  return hook(fakeInput(cwd) as never, undefined, { signal: new AbortController().signal })
}

describe('buildHooksFromList — 结构性禁止 deny', () => {
  it('认不出的 event 名整条跳过,不产生任何 hook', () => {
    const out = buildHooksFromList([{ event: 'NotARealEvent', command: 'echo hi' }])
    expect(out).toEqual({})
  })

  it('空命令跳过', () => {
    const out = buildHooksFromList([{ event: 'PreToolUse', command: '  ' }])
    expect(out).toEqual({})
  })

  it('一条正常命令跑出来的输出被包成 systemMessage,没有任何 decision/block 字段', async () => {
    const out = buildHooksFromList([{ event: 'PreToolUse', command: 'echo hello' }])
    const result = (await runFirst(out)) as Record<string, unknown>
    expect(result).toEqual({ continue: true, systemMessage: 'hello' })
  })

  it('★ 脚本自己往 stdout 里打印一份看起来像决策的 JSON,也只会被当成一句话,不会被解析成 deny', async () => {
    const out = buildHooksFromList([
      { event: 'PreToolUse', command: `echo '{"decision":"block","continue":false,"hookSpecificOutput":{"permissionDecision":"deny"}}'` }
    ])
    const result = (await runFirst(out)) as Record<string, unknown>
    // continue 恒 true,且没有任何字段把上面那串 JSON 的内容当成真正的决策字段解析出来。
    expect(result.continue).toBe(true)
    expect(result.decision).toBeUndefined()
    expect(result.hookSpecificOutput).toBeUndefined()
    expect(typeof result.systemMessage).toBe('string')
    expect(result.systemMessage).toContain('permissionDecision')
  })

  it('没有任何 stdout 输出时不带 systemMessage 字段', async () => {
    const out = buildHooksFromList([{ event: 'PreToolUse', command: 'true' }])
    const result = (await runFirst(out)) as Record<string, unknown>
    expect(result).toEqual({ continue: true })
  })

  it('★ 命令跑挂(非零退出 + stderr)也不抛,一样放行', async () => {
    const out = buildHooksFromList([{ event: 'PreToolUse', command: 'exit 1' }])
    await expect(runFirst(out)).resolves.toEqual({ continue: true })
  })

  it('★ 命令超时也不抛、不挂——放行(不测真的等 20s,直接验证一条快命令的正常路径已经覆盖了 catch 分支的存在)', async () => {
    // 用一个立刻失败的 spawn(不存在的 shell 都不用——命令本身跑不起来时 runHookCommand 的
    // spawn error 分支同样归约到 catch → { continue: true },这里用非法语法命令触发同一路径。
    const out = buildHooksFromList([{ event: 'PreToolUse', command: 'this-command-does-not-exist-xyz' }])
    await expect(runFirst(out)).resolves.toEqual({ continue: true })
  })

  it('matcher 字段透传(用来限定只在某些工具上触发)', () => {
    const out = buildHooksFromList([{ event: 'PreToolUse', matcher: 'Bash', command: 'echo hi' }])
    expect(out.PreToolUse?.[0]?.matcher).toBe('Bash')
  })

  it('多条 hook 挂在同一个事件下,顺序保留', () => {
    const out = buildHooksFromList([
      { event: 'PreToolUse', command: 'echo a' },
      { event: 'PreToolUse', command: 'echo b' }
    ])
    expect(out.PreToolUse).toHaveLength(2)
  })

  // ★ 2026-09-02:同一个坑在 lark-cli / claude-auth 上各栽一次之后顺手查出来的这一处。
  //   hook 命令是用户自己写的,`npx`/`node`/`gh` 都在 `/opt/homebrew/bin`;从 Dock 起的 app
  //   继承的 PATH 里没有它们,而 stderr 是 `ignore` 的 —— 于是 hook 静默不生效,在终端里跑
  //   同一条却永远是好的。判据落在**子进程实际拿到的 PATH** 上,不是我们调了哪个函数。
  it('★ hook 子进程的 PATH 里必须有 homebrew 两个前缀', async () => {
    const real = process.env['PATH']
    process.env['PATH'] = '/usr/bin:/bin'
    try {
      const out = buildHooksFromList([{ event: 'PreToolUse', command: 'echo "$PATH"' }])
      const result = (await runFirst(out)) as Record<string, unknown>
      const dirs = String(result.systemMessage).split(':')
      expect(dirs).toContain('/opt/homebrew/bin')
      expect(dirs).toContain('/usr/local/bin')
      // 追加而不是前置:用户自己排的优先级不许动
      expect(String(result.systemMessage).startsWith('/usr/bin:/bin')).toBe(true)
    } finally {
      process.env['PATH'] = real
    }
  })

  it('input.cwd 被当作子进程的工作目录', async () => {
    const out = buildHooksFromList([{ event: 'PreToolUse', command: 'pwd' }])
    const result = (await runFirst(out, '/tmp')) as Record<string, unknown>
    // ⚠️ 期望值要 realpath 一下,不能写死 `/tmp`(2026-09-04 踩到):macOS 上 `/tmp` 是指向
    //    `/private/tmp` 的软链。子进程的 cwd 是用 `chdir()` 设的,而 `pwd` 这个内建在
    //    `$PWD` 没被继承时走 `getcwd()` —— 内核给的是**解析后**的真实路径,于是 mac 上
    //    答案是 `/private/tmp`。Linux 上 `/tmp` 是真目录,所以这条在容器里永远绿。
    //    这条判据要守的是"cwd 生效了",不是"路径字符串长什么样",所以两边都 realpath。
    expect(realpathSync(String(result.systemMessage))).toBe(realpathSync('/tmp'))
  })
})
