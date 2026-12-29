// remote-fs 的闸:**回包一律 UNTRUSTED**。
//
// 这一份钉的是 §8.2 / H7 里最容易被"顺手补一个默认值"破掉的那条不变式:
//
//   形状不对 ⇒ 返回 null(上层说「读不到」),**绝不补默认值**。
//
// 为什么这条值得单独一份测试:回包是穿过 ssh 隧道从另一台机器上来的。版本对不上的旧节点、
// 中间层改写过的 JSON、节点里某段代码回了 undefined —— 这三种在界面上长得**一模一样**:
// 一棵空的文件树、一个 0 命中的搜索、一个"没有改动"的 Git 面板。一旦这里补出
// `{hits: [], truncated: false}`,就是在**替远端说"这儿没有东西"**,而那句话没有任何人验证过。
// 用户会照着它下结论(「搜过了,没这个字符串」),而真相是那条 RPC 根本没回来。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { NodeRpcRequest, NodeRpcResponse } from '../harness-fs'
// `usage.scan` 那一组要按**真的桶数**造 hist —— 写死一个 12 会在改桶的那天变成假绿。
import { CONTEXT_BUCKETS } from '../../shared/usage-detail'

/** 上一条发出去的 RPC、它的超时,以及**原样带下去的 opts**(`ifLive` 那一位靠它钉)。 */
const sent: Array<{ req: NodeRpcRequest; timeoutMs: number; opts: unknown }> = []
/** 下一次 `remoteRpc` 回什么。`null` = 没送到/没回来。 */
let reply: NodeRpcResponse | null = null

vi.mock('./registry', () => ({
  remoteRpc: async (_id: string, req: NodeRpcRequest, timeoutMs: number, opts?: unknown) => {
    sent.push({ req, timeoutMs, opts })
    return reply
  }
}))

const { remoteFs, remoteFsPoll, remoteFsTry, remoteFsUnwatch, remoteFsWatch } = await import('./remote-fs')

/** 节点回了这个值(ok 那一支)。 */
const ok = (value: unknown): void => {
  reply = { ok: true, value } as NodeRpcResponse
}
/** 节点明确拒了。 */
const refuse = (reason: string): void => {
  reply = { ok: false, reason } as NodeRpcResponse
}

/** 搜索参数在这一份里不重要 —— 测的是回包怎么被对待,不是查询怎么拼。 */
const FLAGS = { caseSensitive: false, wholeWord: false, regex: false }

let errors: string[] = []
beforeEach(() => {
  sent.length = 0
  reply = null
  errors = []
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
    errors.push(a.map(String).join(' '))
  })
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('三态:送不到 / 被拒 / 形状不对 —— 全都变成 null', () => {
  it('没送到(节点起不来、隧道断、超时)→ null', async () => {
    reply = null
    expect(await remoteFs('h', { op: 'fs.list', root: '/w', path: '' })).toBeNull()
  })

  it('节点明确拒了 → null,而且**把理由打出来**', async () => {
    refuse('越界:不在沙箱根内')
    expect(await remoteFs('h', { op: 'fs.list', root: '/w', path: '..' })).toBeNull()
    // 没有这一句,一条"被安全闸拦下"的请求和一条"网断了"在日志里也长得一样。
    expect(errors.join('\n')).toContain('越界')
  })

  it('★ 「不认识的 op」单独认出来 —— 那是"节点比控制面旧",修法是推新 bundle 而不是修网络', async () => {
    // 真事:B4.5 改完 sessions.* 的源码,但 dev 不重建 bundle ⇒ VM 里那份不认识 sessions.list。
    // 隧道通、/health 通、就这条 op 不认识 —— 混进"被拒"里就只剩一句笼统的「读不到」。
    refuse('不认识的 op:sessions.list')
    const r = await remoteFsTry('colima', { op: 'sessions.list', cwd: '/vm/p', limit: 5 })
    expect(r).toEqual({ ok: false, failure: { kind: 'stale-node', op: 'sessions.list' } })
    expect(errors.join('\n')).toContain('比控制面旧')
  })

  it('别的拒绝理由**不许**被当成 stale-node(否则会去劝人重连,而病根在别处)', async () => {
    refuse('越界:不在沙箱根内')
    const r = await remoteFsTry('h', { op: 'fs.list', root: '/w', path: '..' })
    expect(r).toEqual({ ok: false, failure: { kind: 'refused', reason: '越界:不在沙箱根内' } })
  })

  it('remoteFsTry 的四种失败各有名字;remoteFs 把它们压成同一个 null', async () => {
    reply = null
    expect(await remoteFsTry('h', { op: 'fs.list', root: '/w', path: '' })).toEqual({
      ok: false,
      failure: { kind: 'unreachable' }
    })
    ok({ hits: 'not-an-array', truncated: false })
    expect(await remoteFsTry('h', { op: 'fs.search', root: '/w', query: 'x', flags: FLAGS })).toEqual({
      ok: false,
      failure: { kind: 'malformed' }
    })
    // 合法值也要能过 ok:true 那一支 —— NULLABLE 那几条的 null 是"文件不存在",不是失败。
    ok(null)
    expect(await remoteFsTry('h', { op: 'fs.read', root: '/w', path: 'x' })).toEqual({
      ok: true,
      value: null
    })
  })

  it('★ 形状不对 → null,**不补默认值**', async () => {
    ok({ hits: 'not-an-array', truncated: false })
    expect(await remoteFs('h', { op: 'fs.search', root: '/w', query: 'x', flags: FLAGS })).toBeNull()
    expect(errors.join('\n')).toContain('形状不对')
  })

  it('★ 一条命中坏了 ⇒ **整条判废**,不是丢掉那一条', async () => {
    // 局部丢弃 = 静默少了几个结果,而屏幕上没有任何征兆 —— 那比整条读不到危险得多。
    ok({ hits: [{ path: 'a.ts', line: 1, preview: 'x' }, { path: 'b.ts', line: '不是数字', preview: 'y' }], truncated: false })
    expect(await remoteFs('h', { op: 'fs.search', root: '/w', query: 'x', flags: FLAGS })).toBeNull()
  })

  it('★ 一个目录项坏了 ⇒ 整棵不认,不是画出剩下那几个', async () => {
    ok([{ name: 'src', type: 'dir' }, { name: 'x.ts', type: '文件' }])
    expect(await remoteFs('h', { op: 'fs.list', root: '/w', path: '' })).toBeNull()
  })

  it('形状对就原样过 —— 本机那条路上界面看到的是同一种东西', async () => {
    ok([{ name: 'src', type: 'dir' }, { name: 'x.ts', type: 'file', size: 12 }])
    expect(await remoteFs('h', { op: 'fs.list', root: '/w', path: '' })).toEqual([
      { name: 'src', type: 'dir' },
      { name: 'x.ts', type: 'file', size: 12 }
    ])
  })

  it('空数组是**合法回答**(那个目录真的是空的),照样过', async () => {
    ok([])
    expect(await remoteFs('h', { op: 'fs.list', root: '/w', path: 'empty' })).toEqual([])
    expect(errors).toEqual([])
  })
})

describe('那几个 null 本身合法的 op', () => {
  it('fs.read 回 null = 「文件不存在」,是正常路径,不该报"形状不对"', async () => {
    ok(null)
    expect(await remoteFs('h', { op: 'fs.read', root: '/w', path: '没有这个' })).toBeNull()
    expect(errors).toEqual([]) // ← 关键:这条不是错误
  })

  it('fs.read 回一个缺字段的对象 = 形状不对(和上面那条**必须**分得开)', async () => {
    ok({ content: 'x', truncated: false }) // 少了 binary / bytes / mtime
    expect(await remoteFs('h', { op: 'fs.read', root: '/w', path: 'a.ts' })).toBeNull()
    expect(errors.join('\n')).toContain('形状不对')
  })

  it('raw.read 的 null 同理:文件不存在 ≠ 回包坏了', async () => {
    ok(null)
    expect(await remoteFs('h', { op: 'raw.read', path: '/w/.git/MERGE_MSG' })).toBeNull()
    expect(errors).toEqual([])
    ok(42)
    expect(await remoteFs('h', { op: 'raw.read', path: '/w/.git/MERGE_MSG' })).toBeNull()
    expect(errors.join('\n')).toContain('形状不对')
  })
})

describe('ext.roots 的回包 —— 下游拿它判「这条路径归哪台机器读」', () => {
  it('一组绝对路径 ⇒ 原样过', async () => {
    ok(['/home/vmuser/selena-node/work', '/home/vmuser/.claude', '/tmp/claude-501'])
    expect(await remoteFs('h', { op: 'ext.roots' })).toEqual([
      '/home/vmuser/selena-node/work',
      '/home/vmuser/.claude',
      '/tmp/claude-501'
    ])
    expect(errors).toEqual([])
  })

  it('★ 空数组判废 —— 节点至少会报一个沙箱根', async () => {
    // 放过它的表现是「这台引擎什么路径都不归它」:一句看起来很正常的错答案,下游据此
    // 退回本机读,屏幕上就是那句"多半是刚才被删掉或改名了"。
    ok([])
    expect(await remoteFs('h', { op: 'ext.roots' })).toBeNull()
    expect(errors.join('\n')).toContain('形状不对')
  })

  it('★ 混进相对路径判废 —— 下游拿它做前缀判定,混一条进去判据就失灵了', async () => {
    ok(['/home/vmuser/.claude', 'projects'])
    expect(await remoteFs('h', { op: 'ext.roots' })).toBeNull()
    expect(errors.join('\n')).toContain('形状不对')
  })
})

describe('git.run 的回包', () => {
  it('code 为 null(被信号打死)是合法的 —— 别把它当形状错', async () => {
    ok({ code: null, signal: 'SIGTERM', stdout: '', stderr: '', timedOut: true, bufferOverflow: false })
    const r = await remoteFs('h', { op: 'git.run', cwd: '/w', argv: ['status'], timeoutMs: 1000, maxBuffer: 1024 })
    expect(r).toEqual({ code: null, signal: 'SIGTERM', stdout: '', stderr: '', timedOut: true, bufferOverflow: false })
  })

  it('★ 少了 timedOut ⇒ 整条判废 —— 补一个 false 等于把"超时了"说成"跑完了"', async () => {
    ok({ code: 0, signal: null, stdout: '', stderr: '', bufferOverflow: false })
    expect(await remoteFs('h', { op: 'git.run', cwd: '/w', argv: ['status'], timeoutMs: 1000, maxBuffer: 1024 })).toBeNull()
  })
})

describe('git.sequencer —— 中间态整帧校验', () => {
  it('kind:none 直接过', async () => {
    ok({ kind: 'none' })
    expect(await remoteFs('h', { op: 'git.sequencer', gitDir: '/w/.git' })).toEqual({ kind: 'none' })
  })

  it('★ rebase 缺 total ⇒ 不认 —— 半帧比没有帧更贵(那三个按钮会出现在错误的时刻)', async () => {
    ok({ kind: 'rebase', onto: 'abc', headName: 'main', step: 1, todo: [] })
    expect(await remoteFs('h', { op: 'git.sequencer', gitDir: '/w/.git' })).toBeNull()
  })

  it('不认识的 kind ⇒ 不认(旧节点报了个新状态,宁可说读不到)', async () => {
    ok({ kind: 'quantum-rebase' })
    expect(await remoteFs('h', { op: 'git.sequencer', gitDir: '/w/.git' })).toBeNull()
  })
})

describe('超时按 op 分档', () => {
  it('搜索/建索引给 60s,列目录给 15s —— 一个常量套住所有 op 两头都错', async () => {
    ok({ hits: [], truncated: false })
    await remoteFs('h', { op: 'fs.search', root: '/w', query: 'x', flags: FLAGS })
    expect(sent.at(-1)?.timeoutMs).toBe(60_000)

    ok([])
    await remoteFs('h', { op: 'fs.list', root: '/w', path: '' })
    expect(sent.at(-1)?.timeoutMs).toBe(15_000)

    ok({ ok: true, conflict: false, mtime: 1 })
    await remoteFs('h', { op: 'fs.write', root: '/w', path: 'a.ts', content: 'x', expectMtime: 0 })
    expect(sent.at(-1)?.timeoutMs).toBe(30_000)
  })

  it('★ git.run 用它自己报的预算 + 5s 隧道余量', async () => {
    // 少了这 5s,一条刚好跑满预算的命令会在**控制面这一侧**先超时:它明明在远端跑完了
    // (提交已经落了),这边却报「读不到」—— 一次看不见的写。
    ok({ code: 0, signal: null, stdout: '', stderr: '', timedOut: false, bufferOverflow: false })
    await remoteFs('h', { op: 'git.run', cwd: '/w', argv: ['status'], timeoutMs: 300_000, maxBuffer: 1024 })
    expect(sent.at(-1)?.timeoutMs).toBe(305_000)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// sessions.rewind 的回包(§3.3 / P2)
// ─────────────────────────────────────────────────────────────────────────────
//
// 这一组比这份文件里其余任何一组都重:别的 op 判错了是"少看见一些东西",这一条判错了是
// **VM 上的文件已经被改回去了,而界面说没有**。所以四格一格不许补:
//   · 少 `canRewind` 补 false ⇒ 一次已经生效的回退被说成"没能回退",用户接着在一份已经被
//     还原过的工作区上继续改。
//   · 少 `filesChanged` 补 `[]` ⇒ 预览弹窗写"0 个文件会变",真按下去变一堆。

describe('sessions.rewind 的回包 —— 一格都不许补', () => {
  const rewind = (dryRun = true): Promise<unknown> =>
    remoteFs('h', { op: 'sessions.rewind', cwd: '/w/dune', sessionId: 's-1', userMessageId: 'm-7', dryRun })

  it('★ 超时给 90s —— 必须比节点自己那道 60s abort 更宽', async () => {
    // 反了的话超时永远先在控制面这一侧发生,而 VM 里那个 CLI 还在跑、还可能真的把文件改回去:
    // 界面报"没等到",磁盘上已经变了。
    ok({ canRewind: true, filesChanged: [], insertions: 0, deletions: 0 })
    await rewind()
    expect(sent.at(-1)?.timeoutMs).toBe(90_000)
  })

  it('形状对的原样过 —— 而且只留协议里那几格(多带的一律丢)', async () => {
    ok({ canRewind: true, filesChanged: ['a.ts', 'b.ts'], insertions: 3, deletions: 1, note: '别带我' })
    expect(await rewind()).toEqual({ canRewind: true, filesChanged: ['a.ts', 'b.ts'], insertions: 3, deletions: 1 })
  })

  it('失败那一支带 error', async () => {
    ok({ canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: '没有快照' })
    expect(await rewind(false)).toEqual({ canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: '没有快照' })
  })

  it('★ 缺 canRewind ⇒ 整条判废(不是补 false)', async () => {
    ok({ filesChanged: [], insertions: 0, deletions: 0 })
    expect(await rewind()).toBeNull()
  })

  it('★ 缺 / 坏 filesChanged ⇒ 整条判废(不是补空数组)', async () => {
    ok({ canRewind: true, insertions: 0, deletions: 0 })
    expect(await rewind()).toBeNull()
    ok({ canRewind: true, filesChanged: ['a.ts', 7], insertions: 0, deletions: 0 })
    expect(await rewind()).toBeNull()
  })

  it('行数不是数(含 NaN)⇒ 判废;error 给了但不是字符串 ⇒ 判废', async () => {
    ok({ canRewind: true, filesChanged: [], insertions: '3', deletions: 0 })
    expect(await rewind()).toBeNull()
    ok({ canRewind: true, filesChanged: [], insertions: Number.NaN, deletions: 0 })
    expect(await rewind()).toBeNull()
    ok({ canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: { msg: 'x' } })
    expect(await rewind()).toBeNull()
  })

  it('★ Codex 那两格(整目录还原 / 撤销凭据)带得过来;形状不对 ⇒ 判废', async () => {
    const base = { canRewind: true, filesChanged: ['a.ts'], insertions: 1, deletions: 0 }
    ok({ ...base, wholeTree: true, undo: 'undo:abc' })
    expect(await rewind(false)).toEqual({ ...base, wholeTree: true, undo: 'undo:abc' })
    ok({ ...base, nested: ['lib'], kept: ['.env'], undoGone: true })
    expect(await rewind(false)).toEqual({ ...base, nested: ['lib'], kept: ['.env'], undoGone: true })
    for (const bad of [{ wholeTree: 'yes' }, { wholeTree: false }, { undo: 7 }, { nested: 'lib' }, { nested: [1] }, { kept: [1] }, { undoGone: 'yes' }, { undoGone: false }]) {
      ok({ ...base, ...bad })
      expect(await rewind()).toBeNull()
    }
  })
})

describe('sessions.* 的回包(§5.6 / B4.5)', () => {
  const list = (limit = 30): Promise<unknown> => remoteFs('h', { op: 'sessions.list', cwd: '/w/dune', limit })
  const info = (id = 'a'): Promise<unknown> => remoteFs('h', { op: 'sessions.info', cwd: '/w/dune', sessionId: id })
  const count = (): Promise<unknown> => remoteFs('h', { op: 'sessions.count', cwd: '/w/dune' })

  it('形状对就原样过(summary/firstPrompt 缺席是合法的 —— 还没生成 ai-title 的会话)', async () => {
    ok([
      { sessionId: 'a', lastModified: 3, summary: '改配色', firstPrompt: '帮我改配色' },
      { sessionId: 'b', lastModified: 2 }
    ])
    expect(await list()).toEqual([
      { sessionId: 'a', lastModified: 3, summary: '改配色', firstPrompt: '帮我改配色' },
      { sessionId: 'b', lastModified: 2 }
    ])
    expect(errors).toEqual([])
  })

  it('★ 一行坏了 ⇒ 整条判废 —— 不是丢掉那一行', async () => {
    // 局部丢弃的表现是「侧栏里少了几段对话」,而少了几段和"就这几段"在屏幕上没法区分。
    ok([{ sessionId: 'a', lastModified: 3 }, { sessionId: 'b', lastModified: '刚刚' }])
    expect(await list()).toBeNull()
  })

  it('主键/排序键缺一个就判废(补假值出来 = 画一条点不开的记录)', async () => {
    for (const bad of [{ lastModified: 1 }, { sessionId: 'a' }, { sessionId: 42, lastModified: 1 }, 'a', 7]) {
      ok([bad])
      expect(await list()).toBeNull()
    }
  })

  it('summary/firstPrompt 类型不对也判废(一个 42 会被 `summary !== firstPrompt` 判成"有真标题")', async () => {
    ok([{ sessionId: 'a', lastModified: 1, summary: 42 }])
    expect(await list()).toBeNull()
    ok([{ sessionId: 'a', lastModified: 1, firstPrompt: { text: 'x' } }])
    expect(await list()).toBeNull()
  })

  it('★ sessions.list 回 null ⇒ 判废并**报错** —— 空历史在节点那侧是正正经经的 `[]`', async () => {
    // 这一条钉的是 `sessions.list` 刻意**不在** NULLABLE 表里。放进去的那天,一次读不到
    // 会变成一个安静的空列表 = 替远端说"这个项目没聊过",而那正是 B4.5 要修的 bug。
    ok(null)
    expect(await list()).toBeNull()
    expect(errors.join('\n')).toContain('形状不对')
  })

  it('空数组是合法回答(这个项目真没聊过)—— 不报错', async () => {
    ok([])
    expect(await list()).toEqual([])
    expect(errors).toEqual([])
  })

  it('★ sessions.info 回 null = 「没有这个 id」,是正常路径,不报错', async () => {
    // 和上一条**必须**分得开:标题轮询在会话刚建、jsonl 还没落盘时天天撞到它。
    ok(null)
    expect(await info()).toBeNull()
    expect(errors).toEqual([])
  })

  it('sessions.info 回一个缺字段的对象 = 形状不对(和上面那条分得开)', async () => {
    ok({ summary: '改配色' })
    expect(await info()).toBeNull()
    expect(errors.join('\n')).toContain('形状不对')
  })

  it('sessions.count:非负整数过,负数/非数判废(一个 -1 会在下拉里显示「-1 段」)', async () => {
    ok(231)
    expect(await count()).toBe(231)
    ok(0)
    expect(await count()).toBe(0)
    for (const bad of [-1, '7', null, undefined, Number.NaN]) {
      ok(bad)
      expect(await count()).toBeNull()
    }
  })

  it('三条都走 15s 那档(读几个文件名/几行 jsonl,不是搜索)', async () => {
    ok([])
    await list()
    expect(sent.at(-1)?.timeoutMs).toBe(15_000)
    ok(null)
    await info()
    expect(sent.at(-1)?.timeoutMs).toBe(15_000)
    ok(1)
    await count()
    expect(sent.at(-1)?.timeoutMs).toBe(15_000)
  })
})

// 正文那一条比上面三条难得多:回包不是几个标量,而是一整棵 `TranscriptItem[]`。所以这一组
// 逐 kind 钉一遍 —— 认不出的 kind **判废**,不做"降级成一条 assistant 文本"(那会让一次协议
// 不匹配长得像"模型说了句奇怪的话",而那种病没人会去查协议)。
describe('sessions.transcript / delete / mtimes 的回包', () => {
  const trans = (id = 'a'): Promise<unknown> =>
    remoteFs('h', { op: 'sessions.transcript', cwd: '/w/dune', sessionId: id })
  const del = (id = 'a'): Promise<unknown> => remoteFs('h', { op: 'sessions.delete', cwd: '/w/dune', sessionId: id })
  const mtimes = (ids = ['a']): Promise<unknown> => remoteFs('h', { op: 'sessions.mtimes', cwd: '/w/dune', ids })

  it('四种 kind 都认,可选字段缺席也认', async () => {
    const items = [
      { kind: 'user', text: '帮我改配色' },
      { kind: 'user', text: '看这张图', images: 2 },
      { kind: 'user', text: '接着这儿', rewindUuid: 'u-1' },
      { kind: 'thinking', text: '先看看 tokens.ts' },
      { kind: 'assistant', text: '改好了' },
      { kind: 'tool', toolUseId: 't1', tool: 'Edit', argSummary: 'a.ts', output: 'ok', isError: false },
      { kind: 'tool', toolUseId: 't2', tool: 'Bash' },
      { kind: 'todos', todos: [{ content: '改配色', status: 'in_progress', activeForm: '正在改配色' }] }
    ]
    ok(items)
    expect(await trans()).toEqual(items)
    expect(errors).toEqual([])
  })

  // 2026-12-17 真事:`bgnote` 和 `at` 加进 TranscriptItem 时这里没跟上,一段带后台回报的会话
  // 整条判废,屏幕上是「读不到引擎「stable」上的会话记录」。这条用例的输入要覆盖**每一种** kind
  // 和每个可选字段 —— 往类型里加东西而这条没跟着加,就是同一个坑。
  it('bgnote 认、每条的 at 原样带回(不被剥掉)', async () => {
    const items = [
      { at: 1, kind: 'user', text: '跑一下', rewindUuid: 'u-1' },
      { at: 2, kind: 'thinking', text: '…' },
      { at: 3, kind: 'tool', toolUseId: 't1', tool: 'Bash', argSummary: 'npm test' },
      { at: 4, kind: 'assistant', text: '在跑了' },
      { at: 5, kind: 'todos', todos: [{ content: 'x', status: 'pending' }] },
      {
        at: 6,
        kind: 'bgnote',
        place: 'mid',
        notes: [
          {
            taskId: 'b1',
            toolUseId: 't1',
            status: 'killed',
            summary: 'Background command "x" was stopped',
            outputFile: '/tmp/o',
            note: 'n',
            result: 'r',
            resultLen: 9,
            event: 'e',
            failures: 'f',
            usage: { tokens: 1, toolUses: 2, durationMs: 3 },
            at: 6
          },
          { taskId: 'm', summary: 'Monitor event: "y"' }
        ]
      },
      { kind: 'bgnote', place: 'wake', notes: [] }
    ]
    ok(items)
    expect(await trans()).toEqual(items)
    expect(errors).toEqual([])
  })

  it.each([
    ['at 不是数', { at: '1', kind: 'assistant', text: 'x' }],
    ['bgnote place 不认识', { kind: 'bgnote', place: 'end', notes: [] }],
    ['bgnote 缺 summary', { kind: 'bgnote', place: 'mid', notes: [{ taskId: 'b' }] }],
    ['bgnote usage 里有非数', { kind: 'bgnote', place: 'mid', notes: [{ taskId: 'b', summary: 's', usage: { tokens: '1' } }] }]
  ])('%s ⇒ 整条判废', async (_, bad) => {
    ok([{ kind: 'assistant', text: '好的' }, bad])
    expect(await trans()).toBeNull()
    expect(errors.join('\n')).toContain('形状不对')
  })

  it('tool 的 change(整个 diff)也过 —— hunks 一条坏就整条废', async () => {
    ok([
      {
        kind: 'tool',
        toolUseId: 't1',
        tool: 'Edit',
        change: { filePath: 'a.ts', created: true, hunks: [{ oldText: 'a', newText: 'b' }] }
      }
    ])
    expect(await trans()).toEqual([
      {
        kind: 'tool',
        toolUseId: 't1',
        tool: 'Edit',
        change: { filePath: 'a.ts', created: true, hunks: [{ oldText: 'a', newText: 'b' }] }
      }
    ])
    ok([{ kind: 'tool', toolUseId: 't1', tool: 'Edit', change: { filePath: 'a.ts', hunks: [{ oldText: 'a' }] } }])
    expect(await trans()).toBeNull()
  })

  it('★ 认不出的 kind ⇒ 整条判废,**不降级**成一条 assistant 文本', async () => {
    ok([{ kind: 'user', text: '第一句' }, { kind: '未来某种新条目', text: '?' }])
    expect(await trans()).toBeNull()
    expect(errors.join('\n')).toContain('形状不对')
  })

  it('★ 一条坏了 ⇒ 整段判废 —— 不是丢掉那一条', async () => {
    // 局部丢弃的表现是「这段历史里少了几轮对话」,而屏幕上和"当时就聊了这几轮"一模一样。
    for (const bad of [
      { kind: 'user' }, // text 没了
      { kind: 'user', text: 'x', images: '两张' },
      { kind: 'user', text: 'x', imageData: [{ mediaType: 'image/png' }] }, // ImageRef 缺 id
      { kind: 'assistant', text: 42 },
      { kind: 'tool', tool: 'Edit' }, // toolUseId 没了
      { kind: 'tool', toolUseId: 't1', tool: 'Edit', isError: '是' },
      { kind: 'todos', todos: [{ content: '改配色', status: '在改' }] }, // status 不是那三个字面量
      { kind: 'todos', todos: '改配色' },
      'user',
      null
    ]) {
      ok([{ kind: 'user', text: '好的' }, bad])
      expect(await trans()).toBeNull()
    }
  })

  it('★ 回 null = 「那台机器上没这个 id」,是正常路径,不报错', async () => {
    // 和"读不到"必须分得开:前者该说「这段记录已经不在了」,后者该说「够不着那台引擎」。
    ok(null)
    expect(await trans()).toBeNull()
    expect(errors).toEqual([])
  })

  it('空数组是合法回答(有这份记录、但没有可读内容)—— 和 null 不是一件事', async () => {
    ok([])
    expect(await trans()).toEqual([])
    expect(errors).toEqual([])
  })

  it('不是数组也不是 null ⇒ 形状不对', async () => {
    ok({ items: [] })
    expect(await trans()).toBeNull()
    expect(errors.join('\n')).toContain('形状不对')
  })

  it('正文走 30s 那档 —— 一段长会话的 jsonl 有几十 MB', async () => {
    ok([])
    await trans()
    expect(sent.at(-1)?.timeoutMs).toBe(30_000)
  })

  it('sessions.delete 认 `{ok}`;缺了或类型不对就判废(一个假的 true = 在说"删过了")', async () => {
    ok({ ok: true })
    expect(await del()).toEqual({ ok: true })
    ok({ ok: false })
    expect(await del()).toEqual({ ok: false })
    for (const bad of [{}, { ok: '删了' }, null, true]) {
      ok(bad)
      expect(await del()).toBeNull()
    }
  })

  it('sessions.mtimes 认 `Record<string,number>`;有一个值不是数就整条判废', async () => {
    ok({ a: 3, b: 4 })
    expect(await mtimes(['a', 'b'])).toEqual({ a: 3, b: 4 })
    ok({})
    expect(await mtimes()).toEqual({})
    for (const bad of [{ a: '刚刚' }, [3, 4], null, 7]) {
      ok(bad)
      expect(await mtimes()).toBeNull()
    }
  })
})

// 这一组比上面几条更凶:`sessions.recent` 的结果是 episodic 建索引的**候选集**,而水位是按
// session_id 记的。所以「悄悄少一行」不是这一次少一条,是那一段**以后每一轮都不会再是候选**
// (下一轮它还是"漏的"),表现是永久性的「明明聊过却查不到」。因此这里坚持整批判废 —— 上层
// 看到 null 会抛 SessionsUnreachable,下一轮原样重试。
describe('sessions.recent 的回包', () => {
  const recent = (sinceMs = 100): Promise<unknown> =>
    remoteFs('h', { op: 'sessions.recent', cwd: '/w/dune', sinceMs })

  it('两格都在才认', async () => {
    const rows = [
      { sessionId: 'a', mtimeMs: 300 },
      { sessionId: 'b', mtimeMs: 200 }
    ]
    ok(rows)
    expect(await recent()).toEqual(rows)
    expect(errors).toEqual([])
  })

  it('一行坏就整批废 —— **不做局部丢弃**(丢掉的那段会永久进不了索引)', async () => {
    ok([{ sessionId: 'a', mtimeMs: 300 }, { sessionId: 'b' }])
    expect(await recent()).toBeNull()
    ok([{ sessionId: 'a', mtimeMs: 300 }, { mtimeMs: 200 }])
    expect(await recent()).toBeNull()
    ok([{ sessionId: 'a', mtimeMs: '刚刚' }])
    expect(await recent()).toBeNull()
    ok([{ sessionId: 3, mtimeMs: 200 }])
    expect(await recent()).toBeNull()
    ok([null])
    expect(await recent()).toBeNull()
  })

  it('空数组是合法回答(这个项目这段时间真没人动过)', async () => {
    ok([])
    expect(await recent()).toEqual([])
    expect(errors).toEqual([])
  })

  it('null 不合法 —— 它不在 NULLABLE 里,判废并喊「形状不对」', async () => {
    ok(null)
    expect(await recent()).toBeNull()
    expect(errors.join('\n')).toContain('形状不对')
  })

  it('不是数组就判废', async () => {
    for (const bad of [{ items: [] }, 7, 'a', true]) {
      ok(bad)
      expect(await recent()).toBeNull()
    }
  })

  it('走 15s 那档 —— 这条是 readdir + N 次 stat,不读正文', async () => {
    ok([])
    await recent()
    expect(sent.at(-1)?.timeoutMs).toBe(15_000)
  })

  it('被拒(旧节点不认这个 op)⇒ null,而且日志里给的是**下一步怎么办**', async () => {
    refuse('不认识的 op:sessions.recent')
    expect(await recent()).toBeNull()
    // 这条 op 是 #13 新加的 —— 装着老 bundle 的节点必然拒它,所以「断开重连」那句话是这里
    // 唯一有用的信息。原样转述 `不认识的 op:` 只会让人去翻代码。
    expect(errors.join('\n')).toContain('断开重连')
  })
})

describe('usage.scan 的回包(#13b)', () => {
  const scan = (): Promise<unknown> =>
    remoteFs('h', { op: 'usage.scan', cwd: '/w/dune', sinceMs: 100, known: {} })
  /** 一份合法的 habit —— 每个计数器都在,少一个就判废(见下)。 */
  const habit = (): Record<string, unknown> => ({
    compacted: false,
    hours: { '12': 3 },
    effort: { high: 2 },
    turns: 4,
    apiErrors: 0,
    toolErrors: 1,
    errBash: 0,
    errEdit: 0,
    toolBatches: 2,
    toolsInBatches: 5,
    toolUses: 7,
    shellGrep: 0,
    shellEditSrc: 0,
    shellCat: 0,
    grepTool: 3,
    readTool: 4,
    rereads: 1
  })
  /** 合法的 hist —— 长度必须正好等于桶数。 */
  const hist = (): number[] => CONTEXT_BUCKETS.map((_, i) => i)
  const digest = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    rows: [
      {
        day: '2026-08-20',
        model: 'claude-opus-5',
        input: 1,
        output: 2,
        cacheRead: 3,
        cacheWrite1h: 4,
        cacheWrite5m: 5,
        requests: 1
      }
    ],
    hist: hist(),
    habit: habit(),
    ...over
  })
  const file = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    path: '/root/.claude/projects/-vm-p/s-1.jsonl',
    mtimeMs: 5000,
    size: 120,
    digest: digest(),
    ...over
  })

  it('形状对就原样过', async () => {
    ok({ files: [file()], dropped: 0, unreadable: 0 })
    const r = (await scan()) as { files: Array<{ digest: { rows: unknown[] } }> }
    expect(r.files).toHaveLength(1)
    expect(r.files[0]!.digest.rows).toEqual([
      {
        day: '2026-08-20',
        model: 'claude-opus-5',
        input: 1,
        output: 2,
        cacheRead: 3,
        cacheWrite1h: 4,
        cacheWrite5m: 5,
        requests: 1
      }
    ])
    expect(errors).toEqual([])
  })

  // ★ 长 prompt 档的标记要穿过 coerce —— 漏抄的话远程那台的 Haiku 5.5 长请求会静默按短档算。
  it('行上的 longPrompt:true 原样带过;别的值整条判废', async () => {
    const r0 = (digest().rows as Array<Record<string, unknown>>)[0]!
    ok({ files: [file({ digest: digest({ rows: [{ ...r0, longPrompt: true }] }) })], dropped: 0, unreadable: 0 })
    const r = (await scan()) as { files: Array<{ digest: { rows: Array<Record<string, unknown>> } }> }
    expect(r.files[0]!.digest.rows[0]!.longPrompt).toBe(true)

    ok({ files: [file({ digest: digest({ rows: [{ ...r0, longPrompt: 'yes' }] }) })], dropped: 0, unreadable: 0 })
    expect(await scan()).toBeNull()
  })

  it('digest:null 合法(节点说「你缓存里那份还新鲜」)', async () => {
    ok({ files: [file({ digest: null })], dropped: 0, unreadable: 0 })
    const r = (await scan()) as { files: Array<{ digest: unknown }> }
    expect(r.files[0]!.digest).toBeNull()
  })

  it('★ `digest` 这个键**缺席**就判废 —— 缺席和 null 是两件事', async () => {
    // `digest:null` 的意思是"用你缓存里那份";一个漏掉这个键的旧节点如果被当成 null 收下,
    // 控制面会去缓存里找一份**根本不存在**的摘要,那份文件的账就凭空消失了。
    const bad = file()
    delete bad.digest
    ok({ files: [bad], dropped: 0, unreadable: 0 })
    expect(await scan()).toBeNull()
  })

  it('★ hist 长度 ≠ 桶数 ⇒ 整条判废,**不补零也不截断**', async () => {
    // 短一截会静默丢掉尾部那几个桶,而那几个桶正是"上下文特别大"的请求 —— 分位数一起往下偏,
    // 屏幕上是一个看起来很正常的数字。
    ok({ files: [file({ digest: digest({ hist: hist().slice(0, -1) }) })], dropped: 0, unreadable: 0 })
    expect(await scan()).toBeNull()
    ok({ files: [file({ digest: digest({ hist: [...hist(), 0] }) })], dropped: 0, unreadable: 0 })
    expect(await scan()).toBeNull()
    ok({ files: [file({ digest: digest({ hist: hist().map(String) }) })], dropped: 0, unreadable: 0 })
    expect(await scan()).toBeNull()
  })

  it('★ habit 少一个计数器就判废 —— 一格缺席会被当成 0(白送一条"没犯过这个毛病")', async () => {
    for (const k of ['turns', 'toolUses', 'rereads', 'apiErrors']) {
      const h = habit()
      delete h[k]
      ok({ files: [file({ digest: digest({ habit: h }) })], dropped: 0, unreadable: 0 })
      expect(await scan()).toBeNull()
    }
    // compacted / hours / effort 这三格类型不对也一样
    for (const over of [{ compacted: 'yes' }, { hours: [1] }, { effort: { high: 'x' } }]) {
      ok({ files: [file({ digest: digest({ habit: { ...habit(), ...over } }) })], dropped: 0, unreadable: 0 })
      expect(await scan()).toBeNull()
    }
  })

  it('rows 里六个数缺一个就判废(补 0 出来就是把那笔钱抹掉)', async () => {
    for (const k of ['input', 'output', 'cacheRead', 'cacheWrite1h', 'cacheWrite5m', 'requests', 'day', 'model']) {
      const r = { ...(digest().rows as Record<string, unknown>[])[0] }
      delete r[k]
      ok({ files: [file({ digest: digest({ rows: [r] }) })], dropped: 0, unreadable: 0 })
      expect(await scan()).toBeNull()
    }
  })

  it('cwd 缺席合法(整份日志里没有一条带 cwd 的行),类型不对判废', async () => {
    ok({ files: [file({ digest: digest({ cwd: '/vm/p' }) })], dropped: 0, unreadable: 0 })
    expect(((await scan()) as { files: Array<{ digest: { cwd?: string } }> }).files[0]!.digest.cwd).toBe('/vm/p')
    ok({ files: [file({ digest: digest({ cwd: 7 }) })], dropped: 0, unreadable: 0 })
    expect(await scan()).toBeNull()
  })

  it('★ dropped / unreadable 不是数就判废 —— 它们是"这份账偏小了多少"的唯一线索', async () => {
    for (const over of [{ dropped: '1' }, { unreadable: null }, { dropped: undefined }]) {
      ok({ files: [], unreadable: 0, dropped: 0, ...over })
      expect(await scan()).toBeNull()
    }
  })

  it('files 每行的三格(path/mtimeMs/size)缺一个就判废', async () => {
    for (const k of ['path', 'mtimeMs', 'size']) {
      const f = file()
      delete f[k]
      ok({ files: [f], dropped: 0, unreadable: 0 })
      expect(await scan()).toBeNull()
    }
  })

  it('回包整体不是那个对象形状就判废(裸数组也不行)', async () => {
    for (const bad of [[file()], null, 7, 'a', { files: {}, dropped: 0, unreadable: 0 }]) {
      ok(bad)
      expect(await scan()).toBeNull()
    }
    expect(errors.join('\n')).toContain('形状不对')
  })

  it('空结果是合法回答(这个项目在那台机器上还没聊过)', async () => {
    ok({ files: [], dropped: 0, unreadable: 0 })
    expect(await scan()).toEqual({ files: [], dropped: 0, unreadable: 0 })
    expect(errors).toEqual([])
  })

  it('★ 走 60s 那档 —— 超时的后果是这台引擎的账**整块**缺席', async () => {
    // 它是所有"偏小"里最大的一种:那台机器上每个项目的每一分钱都不在账里,而屏幕上和
    // "那台机器上没花钱"一模一样。给它 15s 就等于在文件多的机器上必然缺席。
    ok({ files: [], dropped: 0, unreadable: 0 })
    await scan()
    expect(sent.at(-1)?.timeoutMs).toBe(60_000)
  })

  it('被拒(旧节点不认这个 op)⇒ null,日志里给的是「断开重连」', async () => {
    refuse('不认识的 op:usage.scan')
    expect(await scan()).toBeNull()
    expect(errors.join('\n')).toContain('断开重连')
  })

  it('usage.scanCodex 走同一道校验、同一档超时;旧节点不认识它时说得出是「节点太旧」', async () => {
    const scanCodex = (): ReturnType<typeof remoteFsTry<'usage.scanCodex'>> =>
      remoteFsTry('h', { op: 'usage.scanCodex', sinceMs: 100, known: {} })
    const file = { path: '/home/selena/.codex/sessions/2026/12/23/r.jsonl', mtimeMs: 1, size: 2, digest: digest({ cwd: '/w/dune' }) }
    ok({ files: [file], dropped: 0, unreadable: 0 })
    expect(await scanCodex()).toEqual({ ok: true, value: { files: [file], dropped: 0, unreadable: 0 } })
    await scan()
    expect(sent.at(-2)?.timeoutMs).toBe(sent.at(-1)?.timeoutMs)
    ok({ files: [{ ...file, digest: digest({ hist: [1] }) }], dropped: 0, unreadable: 0 })
    expect((await scanCodex()).ok).toBe(false)
    refuse('不认识的 op:usage.scanCodex')
    expect(await scanCodex()).toMatchObject({ ok: false, failure: { kind: 'stale-node' } })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// lsp.install / lsp.installStatus 的回包(§4 + §12.3 ①)
// ─────────────────────────────────────────────────────────────────────────────
//
// 这两条和别的 op 比,挑剔的地方正好拧了个方向:
//   · `phase` 认**白名单**,不是"是个字符串就行"——这里没有主结果可留(不像
//     `lspProblem` 那样认不出 kind 还能丢一条、留住别的),phase 就是全部,放一个
//     认不出的值过去,轮询的转圈/按钮会停在一个它处理不了的状态上,还不报错。
//   · `installStatus` 的 `null` 是**合法答案**(「没有这个任务的记录」= 节点重启过);
//     `install` 的 `null` 不是 —— 它在 `COERCE` 里和 `installStatus` 共用同一份
//     `lspInstallState`,但只有 `installStatus` 进了 `NULLABLE` 那张表。混淆这两者的
//     后果是双向的:把 `installStatus` 的 null 当错误喊,会把"不知道装没装"说成"读不到";
//     把 `install` 的 null 放过,会把一个真坏的回包悄悄说成"正在排队"。
describe('lsp.install / lsp.installStatus 的回包', () => {
  const install = (): Promise<unknown> =>
    remoteFs('h', { op: 'lsp.install', root: '/w', serverId: 'typescript' })
  const installStatus = (): Promise<unknown> => remoteFs('h', { op: 'lsp.installStatus', serverId: 'typescript' })

  it('形状对就逐字段原样过(serverId/phase/note/resolvedPath/error)', async () => {
    ok({ serverId: 'typescript', phase: 'installing', note: 'npm install typescript-language-server' })
    expect(await install()).toEqual({
      serverId: 'typescript',
      phase: 'installing',
      note: 'npm install typescript-language-server'
    })

    ok({ serverId: 'typescript', phase: 'done', resolvedPath: '/managed/bin/tsserver' })
    expect(await install()).toEqual({ serverId: 'typescript', phase: 'done', resolvedPath: '/managed/bin/tsserver' })

    ok({ serverId: 'typescript', phase: 'failed', error: 'npm 退出码 1' })
    expect(await install()).toEqual({ serverId: 'typescript', phase: 'failed', error: 'npm 退出码 1' })
  })

  it('★★ phase 认白名单 —— 一个「装着呢」这种自然语言值整条判废,不是放过去', async () => {
    // 分辨力:挡的是"渲染层的按钮停在一个它处理不了的 phase 上永远灰着"——写成
    // "是字符串就收下"的实现在这两条用例上都会放过去,表现要等到渲染层才炸,而那时候
    // 排查的人只会怀疑按钮逻辑,不会想到是回包的 phase 不在白名单里。
    ok({ serverId: 'typescript', phase: '装着呢' })
    expect(await install()).toBeNull()
    ok({ serverId: 'typescript', phase: '装着呢' })
    expect(await installStatus()).toBeNull()
  })

  it('★★ installStatus 的 null 合法(没有这个任务的记录),install 的 null 不合法', async () => {
    ok(null)
    expect(await installStatus()).toBeNull()
    expect(errors).toEqual([]) // ← 合法答案,不是回包坏了,不该报错

    ok(null)
    expect(await install()).toBeNull()
    expect(errors.join('\n')).toContain('形状不对') // ← 这条的 null 只能是"回包坏了"
  })

  it('★ extraPkgs 形状不对 ⇒ 整个 install 判废(不是丢掉这个字段,留下一条看着能装的 kind/pkg)', async () => {
    // 走 `lsp.definition` 的 `not-installed` problem 这条路:那条的降级策略是"install
    // 坏了就整条丢,留住 kind/serverId/serverName",最容易看清"install 到底剩不剩"。
    ok({
      asked: ['typescript'],
      problems: [
        {
          kind: 'not-installed',
          serverId: 'typescript',
          serverName: 'TypeScript',
          install: { kind: 'npm', pkg: 'typescript-language-server', extraPkgs: [1, 2] }
        }
      ],
      locations: []
    })
    // ⚠️ 这个 cast 不是偷懒:`lsp.definition` 和 references/hover 在 `NodeRpcRequest` 里
    //    **共用一个成员**(op 本身是三选一),于是 `Extract<…, {op:'lsp.definition'}>`
    //    推出来是 `never`,字面量直接传会报 TS2345。产品代码里(lsp-ipc.ts:239)用的是
    //    同一个写法。
    const r = (await remoteFs('h', {
      op: 'lsp.definition',
      root: '/w',
      path: 'a.ts',
      line: 1,
      column: 1,
      text: '',
      gates: {}
    } as Extract<NodeRpcRequest, { op: 'lsp.definition' }>)) as {
      problems: Array<{ install?: unknown }>
    } | null
    expect(r).not.toBeNull()
    // 分辨力的核心:install 必须**整个**消失(连 kind/pkg 都不在),不是只少了
    // extraPkgs —— 留下 `{kind:'npm', pkg:'typescript-language-server'}` 会让设置页
    // 画出一个"能装"的按钮,点了装出来的 server 起得来、回答却全是空的(缺 typescript
    // 这个 peer dep,见 shared/lsp.ts 对这个字段的注释)。
    expect(r!.problems[0]).toMatchObject({ kind: 'not-installed', serverId: 'typescript', serverName: 'TypeScript' })
    expect(r!.problems[0]!.install).toBeUndefined()
  })

  it('★ handshake-rejected 这条 problem 要能完整穿过 coerce —— 认不出的 kind 是**静默丢掉**的', async () => {
    // 分辨力:`lspProblem` 对认不出的 kind 回 undefined,上游把它过滤掉 —— 不报错、
    // 不留痕。于是 shared/lsp.ts 里加了一种 kind 而忘了在这边加 case,后果是
    // **远程项目上那条错误凭空消失**(本地项目完全正常),屏幕上什么都不说。
    // 这条钉住 2026-10-22 新加的那一种。
    ok({
      asked: ['vimscript'],
      problems: [{ kind: 'handshake-rejected', serverId: 'vimscript', code: -32603, message: 'isNeovim' }],
      locations: []
    })
    const r = (await remoteFs('h', {
      op: 'lsp.definition',
      root: '/w',
      path: 'a.vim',
      line: 1,
      column: 1,
      text: '',
      gates: {}
    } as Extract<NodeRpcRequest, { op: 'lsp.definition' }>)) as { problems: unknown[] } | null
    expect(r!.problems).toEqual([
      { kind: 'handshake-rejected', serverId: 'vimscript', code: -32603, message: 'isNeovim' }
    ])
  })

  it('handshake-rejected 的 code 不是数字 ⇒ 这条判废(不能把一条缺字段的 problem 放进去)', async () => {
    ok({
      asked: ['vimscript'],
      problems: [{ kind: 'handshake-rejected', serverId: 'vimscript', code: 'nope', message: 'x' }],
      locations: []
    })
    const r = (await remoteFs('h', {
      op: 'lsp.definition',
      root: '/w',
      path: 'a.vim',
      line: 1,
      column: 1,
      text: '',
      gates: {}
    } as Extract<NodeRpcRequest, { op: 'lsp.definition' }>)) as { problems: unknown[] } | null
    expect(r!.problems).toEqual([])
  })

  it('serverId 类型不对 ⇒ 判废', async () => {
    ok({ serverId: 42, phase: 'done' })
    expect(await install()).toBeNull()
  })

  it('note / resolvedPath / error 类型不对 ⇒ 判废(不是悄悄忽略那一格)', async () => {
    for (const bad of [
      { serverId: 'typescript', phase: 'installing', note: 42 },
      { serverId: 'typescript', phase: 'done', resolvedPath: 42 },
      { serverId: 'typescript', phase: 'failed', error: 42 }
    ]) {
      ok(bad)
      expect(await install()).toBeNull()
    }
  })

  it('走 15s 那档 —— 没有路径闸,只是查/起一张进程内的表,不是慢活', async () => {
    ok({ serverId: 'typescript', phase: 'preparing' })
    await install()
    expect(sent.at(-1)?.timeoutMs).toBe(15_000)
    ok(null)
    await installStatus()
    expect(sent.at(-1)?.timeoutMs).toBe(15_000)
  })
})

// ── lsp.prepareRename / lsp.rename 的回包 —— coerce 三件套整条判废,不补默认值 ──────
//
// `lspTextEdit`/`lspPrepareRenameResult`/`lspRenameResult` 三个函数自己的顶注已经写明
// 为什么这里比别的 lsp.* 回包更不能将就:`lsp.rename` 的回包**会落到磁盘上**(经
// `lsp-ipc.ts` 的 applyRename),一个被默认值补过的字段不是"界面上少显示一点",
// 是真的改错位置 / 真的漏说"这一刀没改全"。
describe('lsp.prepareRename 的回包', () => {
  const prepareRename = (): Promise<unknown> =>
    remoteFs('h', { op: 'lsp.prepareRename', root: '/w', path: 'a.ts', line: 1, column: 1, text: '', gates: {} })

  it('形状对就原样过(range/placeholder/canRename/by 四格都在)', async () => {
    ok({
      asked: ['typescript'],
      problems: [],
      range: { startLine: 1, startColumn: 5, endLine: 1, endColumn: 8 },
      placeholder: 'foo',
      canRename: true,
      by: 'typescript'
    })
    expect(await prepareRename()).toEqual({
      asked: ['typescript'],
      problems: [],
      range: { startLine: 1, startColumn: 5, endLine: 1, endColumn: 8 },
      placeholder: 'foo',
      canRename: true,
      by: 'typescript'
    })
  })

  it('★ canRename 缺席 ⇒ 整条判废 —— 不补 true(会让"没问出来"误读成"能改"),也不补 false', async () => {
    ok({ asked: ['typescript'], problems: [], range: null, placeholder: null, by: null })
    expect(await prepareRename()).toBeNull()
    expect(errors.join('\n')).toContain('形状不对')
  })

  it('canRename 是字符串 "true"(不是布尔)⇒ 判废', async () => {
    ok({ asked: [], problems: [], range: null, placeholder: null, canRename: 'true', by: null })
    expect(await prepareRename()).toBeNull()
  })

  it('★ range 里少一个数字字段(endColumn)⇒ 整条判废,不是"range 当 null 处理"', async () => {
    // 分辨力:如果实现对 range 本身也做"局部丢弃",这里会回一个 range:null 的合法结果,
    // 而不是 null —— 那是在说"server 没给范围",而真相是回包的 range 字段本身是坏的。
    ok({
      asked: ['typescript'],
      problems: [],
      range: { startLine: 1, startColumn: 5, endLine: 1 },
      placeholder: null,
      canRename: true,
      by: 'typescript'
    })
    expect(await prepareRename()).toBeNull()
  })

  it('range: null 是合法值(server 明确说没有范围)', async () => {
    ok({ asked: ['typescript'], problems: [], range: null, placeholder: null, canRename: true, by: 'typescript' })
    const r = (await prepareRename()) as { range: unknown } | null
    expect(r).not.toBeNull()
    expect(r!.range).toBeNull()
  })

  it('placeholder 类型不对(数字)⇒ 判废', async () => {
    ok({ asked: [], problems: [], range: null, placeholder: 42, canRename: true, by: null })
    expect(await prepareRename()).toBeNull()
  })

  it('by 类型不对(数字)⇒ 判废', async () => {
    ok({ asked: [], problems: [], range: null, placeholder: null, canRename: true, by: 42 })
    expect(await prepareRename()).toBeNull()
  })

  it('asked/problems 缺席(lspAsked 判废)⇒ 整条判废', async () => {
    ok({ range: null, placeholder: null, canRename: true, by: null })
    expect(await prepareRename()).toBeNull()
  })
})

describe('lsp.rename 的回包', () => {
  const rename = (): Promise<unknown> =>
    remoteFs('h', {
      op: 'lsp.rename',
      root: '/w',
      path: 'a.ts',
      line: 1,
      column: 1,
      text: '',
      newName: 'bar',
      gates: {}
    })

  const goodEdit = { path: 'a.ts', startLine: 1, startColumn: 1, endLine: 1, endColumn: 4, newText: 'bar' }

  it('形状对就原样过,edits/by/refusedFileOps/refusedOutside 都在', async () => {
    ok({ asked: ['typescript'], problems: [], edits: [goodEdit], by: 'typescript', refusedFileOps: 1, refusedOutside: 2 })
    expect(await rename()).toEqual({
      asked: ['typescript'],
      problems: [],
      edits: [goodEdit],
      by: 'typescript',
      refusedFileOps: 1,
      refusedOutside: 2
    })
  })

  it('★★ 两处 edits,第二处缺 newText ⇒ 整条判废,不是"丢掉那一条、留下第一条"', async () => {
    // 这是三个 coerce 函数里顶注写得最重的一条:局部丢弃的后果不是"单子上少一行"
    // (lspReference 那种),是"一次只改了一半的改名真的写到了磁盘上"。
    ok({
      asked: ['typescript'],
      problems: [],
      edits: [goodEdit, { path: 'b.ts', startLine: 2, startColumn: 1, endLine: 2, endColumn: 4 }],
      by: 'typescript',
      refusedFileOps: 0,
      refusedOutside: 0
    })
    expect(await rename()).toBeNull()
  })

  it('★ refusedFileOps 缺席 ⇒ 判废 —— 不补 0(会把"拒了 3 件文件级操作"悄悄说成"什么都没拒")', async () => {
    ok({ asked: [], problems: [], edits: [], by: null, refusedOutside: 0 })
    expect(await rename()).toBeNull()
    expect(errors.join('\n')).toContain('形状不对')
  })

  it('refusedOutside 是字符串(不是数字)⇒ 判废', async () => {
    ok({ asked: [], problems: [], edits: [], by: null, refusedFileOps: 0, refusedOutside: '0' })
    expect(await rename()).toBeNull()
  })

  it('edits 不是数组 ⇒ 判废', async () => {
    ok({ asked: [], problems: [], edits: 'not-an-array', by: null, refusedFileOps: 0, refusedOutside: 0 })
    expect(await rename()).toBeNull()
  })

  it('edits: [] 是合法值(这个 server 说这儿没有可改的,不是错误)', async () => {
    ok({ asked: ['typescript'], problems: [], edits: [], by: null, refusedFileOps: 0, refusedOutside: 0 })
    expect(await rename()).toEqual({
      asked: ['typescript'],
      problems: [],
      edits: [],
      by: null,
      refusedFileOps: 0,
      refusedOutside: 0
    })
    expect(errors).toEqual([]) // 合法答案,不该报错
  })

  it('by 类型不对(数字)⇒ 判废', async () => {
    ok({ asked: [], problems: [], edits: [], by: 42, refusedFileOps: 0, refusedOutside: 0 })
    expect(await rename()).toBeNull()
  })
})

describe('watch 那三条', () => {
  it('watch / poll 回的是整帧 tick;缺 watching 就不认', async () => {
    ok({ fs: 3, git: 1, watching: true })
    expect(await remoteFsWatch('h', '/w')).toEqual({ fs: 3, git: 1, watching: true })

    ok({ fs: 3, git: 1 })
    expect(await remoteFsPoll('h', '/w')).toBeNull()
  })

  it('★ watching:false 要原样传上去 —— 那是「节点根本没在看着」,不是"没有变化"', async () => {
    // 混掉这两个的后果:控制面继续每 1.2s 问一个恒定不变的数,而用户以为文件树是活的。
    ok({ fs: 0, git: 0, watching: false })
    expect(await remoteFsWatch('h', '/w')).toEqual({ fs: 0, git: 0, watching: false })
  })

  it('unwatch 是"收摊",失败也不抛(节点侧还有 30s 租约兜底)', async () => {
    reply = null
    expect(() => remoteFsUnwatch('h', '/w')).not.toThrow()
    await Promise.resolve()
    expect(sent.at(-1)?.req.op).toBe('fs.unwatch')
  })
})

// ── opts 透传 ─────────────────────────────────────────────────────────────────────
//
// `ifLive` 的判断在 `registry.remoteRpc` 里(它才知道那台引擎有没有活连接),这一层要做的
// 只有一件事:**原样带下去**。漏带不会有任何症状 —— 只是枚举路径又开始去把睡着的引擎叫起来,
// 表现成手机端偶发超时(2026-08-26 那个 bug 正是这条路),而测试全绿。
describe('remoteFs / remoteFsTry:opts 原样交给 remoteRpc', () => {
  it('★ ifLive 带得下去', async () => {
    ok([])
    await remoteFsTry('vm', { op: 'sessions.list', cwd: '/p', limit: 3 }, { ifLive: true })
    expect(sent[0].opts).toEqual({ ifLive: true })
    await remoteFs('vm', { op: 'sessions.list', cwd: '/p', limit: 3 }, { ifLive: true })
    expect(sent[1].opts).toEqual({ ifLive: true })
  })

  it('不传就是不传(默认照旧允许拉起)', async () => {
    ok([])
    await remoteFsTry('vm', { op: 'sessions.list', cwd: '/p', limit: 3 })
    expect(sent[0].opts).toEqual({})
  })
})

// 每一格怎么校在 engine-rpc-coerce.test.ts;这里只管五条 op 各接对了校验、null 算哪一类、等多久。
describe('engine.*:null 合法的四条 / 不合法的一条', () => {
  const RT = 'codex' as const
  const GOOD = {
    'engine.status': { detect: { state: 'missing', hint: '没装' }, login: { state: 'out' }, loginCommand: null, install: null },
    'engine.install': { phase: 'installing' },
    'engine.usage': { usage: null, at: 0, vouchers: null },
    'engine.usageDays': [{ date: '2026-12-23', tokens: 7 }],
    'engine.models': [{ id: 'gpt-6-sol', name: 'Sol', desc: '' }]
  }
  type EngineOp = keyof typeof GOOD
  const OPS = Object.keys(GOOD) as EngineOp[]
  const ask = (op: EngineOp): ReturnType<typeof remoteFsTry> => remoteFsTry('vm', { op, runtime: RT })

  it('★ 五条都原样送过去,形状对的原样回来', async () => {
    for (const op of OPS) {
      ok(GOOD[op])
      expect(await ask(op)).toEqual({ ok: true, value: GOOD[op] })
      expect(sent.at(-1)?.req).toEqual({ op, runtime: RT })
    }
    expect(errors).toEqual([])
  })

  it('★★ null 是「节点不认识这个引擎 / 还没起过」:四条照 ok 走、不喊回包坏了', async () => {
    for (const op of OPS.filter((o) => o !== 'engine.models')) {
      ok(null)
      expect(await ask(op), op).toEqual({ ok: true, value: null })
    }
    expect(errors).toEqual([])
  })

  it('★ 模型单子没有「不知道」这种回答(节点问不出来会直接拒):null 当回包坏了', async () => {
    ok(null)
    expect(await ask('engine.models')).toEqual({ ok: false, failure: { kind: 'malformed' } })
  })

  it('★★ 形状不对 ⇒ malformed,和上面那个合法的 null 分得开(别的 op 的回包也不认)', async () => {
    for (const op of OPS) {
      // 换成另一条 op 的好回包:五条的校验接串了的话,这里会放过去。
      for (const other of OPS.filter((o) => o !== op)) {
        ok(GOOD[other])
        expect(await ask(op), `${op} 收到 ${other} 的回包`).toEqual({ ok: false, failure: { kind: 'malformed' } })
      }
      ok(undefined)
      expect(await ask(op), op).toEqual({ ok: false, failure: { kind: 'malformed' } })
    }
  })

  it('★ 等得比节点自己掐的久:额度那两条节点等 10 秒;模型目录可能要先起引擎,给 30 秒', async () => {
    const waits: Partial<Record<EngineOp, number>> = {}
    for (const op of OPS) {
      ok(GOOD[op])
      await ask(op)
      waits[op] = sent.at(-1)?.timeoutMs
    }
    expect(waits['engine.usage']).toBeGreaterThan(10_000)
    expect(waits['engine.usageDays']).toBeGreaterThan(10_000)
    expect(waits['engine.models']).toBe(30_000)
  })
})
