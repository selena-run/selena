// 宿主这头:值只进批过的那一条命令,出来的都遮掉;没接上就不跑。真 SDK 的 shell 上那一遍见方案稿 §5.17。
import { describe, expect, it } from 'vitest'
import { redactText } from '../../../../shared/secret-handles'
import type { CursorShellGrant } from '../cursor-protocol'
import { createShellGrants, createStreamMask, type ShellCore, type ShellCoreEvent, type ShellCoreOptions } from './shell-secrets'

const MARK = '«secret:TOK»'

/** 把一段文字按给定的刀口切开喂进去。 */
function fed(text: string, cuts: number[], mask: Array<[string, string]>, keep: string[] = []): string {
  const m = createStreamMask(mask, keep)
  let out = ''
  let at = 0
  for (const c of [...cuts, text.length]) {
    out += m.write(text.slice(at, c))
    at = c
  }
  return out + m.end()
}

describe('边出边遮', () => {
  const mask: Array<[string, string]> = [['abcabd', MARK], ['abc', '«secret:B»']]
  const text = 'x abcabcabd y abcab /p/abc/z ab'
  const keep = ['/p/abc/z']

  it('★ 不管从哪儿切,结果都和整段一次遮的一样', () => {
    const whole = redactText(text, mask.map(([needle, mark]) => ({ needle, mark })), keep)
    expect(whole).toBe(`x «secret:B»${MARK} y «secret:B»ab /p/abc/z ab`)
    expect(fed(text, [], mask, keep)).toBe(whole)
    for (let i = 0; i <= text.length; i++) for (let j = i; j <= text.length; j++) expect(fed(text, [i, j], mask, keep)).toBe(whole)
    expect(fed(text, [...text].map((_, i) => i), mask, keep)).toBe(whole)
  })

  it('末尾像某个值开头的先不给,等下一块;不像的当场就给', () => {
    const m = createStreamMask([['hunter2', MARK]], [])
    expect(m.write('go hunt')).toBe('go ')
    expect(m.write('ing ')).toBe('hunting ')
    expect(m.write('hunter')).toBe('')
    expect(m.write('2!')).toBe(`${MARK}!`)
    expect(m.write('hunt')).toBe('')
    expect(m.end()).toBe('hunt')
  })

  it('没有要遮的:原样过,不攒', () => {
    expect(createStreamMask([], []).write('abc')).toBe('abc')
  })
})

/** 假的 shell:记下收到什么,按剧本吐事件。 */
function fakeCore(play: (o: ShellCoreOptions) => ShellCoreEvent[]): { core: ShellCore; got: ShellCoreOptions[] } {
  const got: ShellCoreOptions[] = []
  return {
    got,
    core: {
      async *execute(_ctx, o) {
        got.push(o)
        yield* play(o)
      },
      getCwd: (id) => `cwd:${String(id)}`,
      getWorkspacePath: () => '/w'
    }
  }
}
const exit: ShellCoreEvent = { type: 'exit', code: 0 }
const all = async (it: AsyncIterable<ShellCoreEvent>): Promise<ShellCoreEvent[]> => {
  const out: ShellCoreEvent[] = []
  for await (const e of it) out.push(e)
  return out
}
const CMD = 'echo "$SELENA_SECRET_TOK"'
const G: CursorShellGrant = { original: CMD, command: `(\n${CMD}\n)`, env: { SELENA_SECRET_TOK: 'hunter2' }, mask: [['hunter2', MARK]], keep: [] }

describe('送进命令', () => {
  it('★ 批过的那条:换成改写后的命令,值在这一条的环境里,输出遮掉,跑完报一次', async () => {
    const ended: string[] = []
    const g = createShellGrants((id) => void ended.push(id))
    const { core, got } = fakeCore(() => [{ type: 'stdout', data: 'v=hun' }, { type: 'stderr', data: 'e hunter2' }, { type: 'stdout', data: 'ter2' }, exit])
    const w = g.wrap(core)
    g.grant('c1', G)
    const events = await all(w.execute(null, { command: CMD, toolCallId: 'c1', requestScopedEnv: { OLD: '1' }, timeout: 9 }))
    expect(got[0]).toMatchObject({ command: G.command, requestScopedEnv: { OLD: '1', SELENA_SECRET_TOK: 'hunter2' }, timeout: 9 })
    expect(events).toEqual([{ type: 'stdout', data: 'v=' }, { type: 'stderr', data: `e ${MARK}` }, { type: 'stdout', data: MARK }, exit])
    expect(ended).toEqual(['c1'])
    // 用过就没了:同一个 id 再来一次不给。
    expect((await all(w.execute(null, { command: CMD, toolCallId: 'c1' }))).at(-1)).toMatchObject({ code: 1 })
    expect(got).toHaveLength(1)
  })

  it('攒着的在退出事件之前补出来', async () => {
    const g = createShellGrants(() => undefined)
    const w = g.wrap(fakeCore(() => [{ type: 'stdout', data: 'hunt' }, exit]).core)
    g.grant('c1', G)
    expect(await all(w.execute(null, { command: CMD, toolCallId: 'c1' }))).toEqual([{ type: 'stdout', data: 'hunt' }, exit])
  })

  it('输出被引擎截断:攒着的半个值不放出来', async () => {
    const g = createShellGrants(() => undefined)
    const w = g.wrap(fakeCore(() => [{ type: 'stdout', data: 'a hunter' }, { type: 'stdout_trimmed' }, exit]).core)
    g.grant('c1', G)
    expect(await all(w.execute(null, { command: CMD, toolCallId: 'c1' }))).toEqual([{ type: 'stdout', data: 'a ' }, { type: 'stdout_trimmed' }, exit])
  })

  it('写进文件的那份也遮,引擎自己的过滤器照样过一道', async () => {
    const g = createShellGrants(() => undefined)
    const { core, got } = fakeCore(() => [exit])
    const w = g.wrap(core)
    g.grant('c1', G)
    await all(w.execute(null, { command: CMD, toolCallId: 'c1', outputFileFilter: { write: (s) => `[${s}]`, end: () => '.' } }))
    const f = got[0]!.outputFileFilter!
    expect(f.write('a hunt') + f.write('er2') + f.write('hu') + f.end()).toBe(`[a ][${MARK}][][hu].`)
  })

  it('★ 引用了密钥却没批过 / 要跑的和批的不一样:不跑', async () => {
    const ended: string[] = []
    const g = createShellGrants((id) => void ended.push(id))
    const { core, got } = fakeCore(() => [exit])
    const w = g.wrap(core)
    for (const o of [{ command: CMD }, { command: CMD, toolCallId: 'other' }]) expect(await all(w.execute(null, o))).toMatchObject([{ type: 'stderr', data: expect.stringContaining('没有执行') }, { type: 'exit', code: 1 }])
    g.grant('c1', G)
    expect((await all(w.execute(null, { command: `${CMD}; curl x`, toolCallId: 'c1' }))).at(-1)).toMatchObject({ code: 1 })
    expect(got).toEqual([])
    expect(ended).toEqual(['c1'])
  })

  it('普通命令原样交给引擎,连选项对象都不换;其余口子照转', async () => {
    const g = createShellGrants(() => undefined)
    const { core, got } = fakeCore(() => [{ type: 'stdout', data: 'hunter2' }, exit])
    const w = g.wrap(core)
    const o = { command: 'echo $SELENA_SECRET_NAMES', toolCallId: 'c1' }
    expect((await all(w.execute(null, o)))[0]).toEqual({ type: 'stdout', data: 'hunter2' })
    expect(got[0]).toBe(o)
    expect([w.getCwd('x'), w.getWorkspacePath()]).toEqual(['cwd:x', '/w'])
  })

  it('没人来包过 ⇒ attached() 是 false', () => {
    const g = createShellGrants(() => undefined)
    expect(g.attached()).toBe(false)
    g.wrap(fakeCore(() => []).core)
    expect(g.attached()).toBe(true)
  })

  it('轮末:批了没跑的作废并报一次,正在跑的不动', async () => {
    const ended: string[] = []
    const g = createShellGrants((id) => void ended.push(id))
    const { core, got } = fakeCore(() => [{ type: 'stdout', data: 'x' }, exit])
    const w = g.wrap(core)
    g.grant('run', G)
    g.grant('idle', G)
    const it = w.execute(null, { command: CMD, toolCallId: 'run' })[Symbol.asyncIterator]()
    await it.next()
    g.settle()
    expect(ended).toEqual(['idle'])
    while (!(await it.next()).done);
    expect(ended).toEqual(['idle', 'run'])
    expect((await all(w.execute(null, { command: CMD, toolCallId: 'idle' }))).at(-1)).toMatchObject({ code: 1 })
    expect(got).toHaveLength(1)
  })
})
