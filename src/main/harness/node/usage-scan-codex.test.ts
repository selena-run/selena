// 节点侧 Codex 用量:造真的 rollout 目录树,真扫。要守的是「哪些能报出去」和「哪些不用重扫」。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fsp from 'node:fs/promises'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const read: string[] = []
/** 给了它就由它来读(默认走真的)。 */
let readWith: ((p: string) => string) | null = null
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof fsp>()
  return {
    ...real,
    readFile: async (p: string, enc: 'utf8') => {
      read.push(p)
      if (readWith) return readWith(p)
      return await real.readFile(p, enc)
    }
  }
})

/** 起 codex 时用的环境在真的那份之上再改几样。 */
let childEnv: Record<string, string> = {}
vi.mock('./engine-env', async (importOriginal) => {
  const real = await importOriginal<typeof import('./engine-env')>()
  return { ...real, engineEnv: () => ({ ...real.engineEnv(), ...childEnv }) }
})

import { handleNodeRpc } from './rpc'
import type { NodeUsageScan } from '../../harness-fs'

let base = ''
let root = ''
let codexHome = ''
const envBefore = process.env.CODEX_HOME

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'selena-cx-usage-')))
  root = join(base, 'work')
  codexHome = join(base, 'codex')
  mkdirSync(root)
  process.env.CODEX_HOME = codexHome
  read.length = 0
  readWith = null
  childEnv = {}
})
afterEach(() => {
  if (envBefore === undefined) delete process.env.CODEX_HOME
  else process.env.CODEX_HOME = envBefore
  rmSync(base, { recursive: true, force: true })
})

const TS = '2026-12-23T04:00:00.000Z'
const line = (type: string, payload: unknown): string => JSON.stringify({ timestamp: TS, type, payload })
/** 一份 rollout:启动目录、输入 token 数、最后动过的时间。`cwd` 给 null = 日志里没记。 */
function seed(rel: string, cwd: string | null, input: number, mtimeMs = 5000): string {
  const p = join(codexHome, rel)
  mkdirSync(dirname(p), { recursive: true })
  const usage = { input_tokens: input, output_tokens: 0, total_tokens: input }
  const lines = [
    ...(cwd === null ? [] : [line('session_meta', { id: 't', cwd })]),
    line('turn_context', { model: 'gpt-6-sol' }),
    line('event_msg', { type: 'token_count', info: { total_token_usage: usage, last_token_usage: usage } })
  ]
  writeFileSync(p, lines.join('\n') + '\n')
  utimesSync(p, mtimeMs / 1000, mtimeMs / 1000)
  return p
}
const rpc = (req: Record<string, unknown>): Promise<{ ok: boolean; value?: unknown }> =>
  handleNodeRpc({ op: 'usage.scanCodex', sinceMs: 0, known: {}, ...req }, root) as Promise<{ ok: boolean; value?: unknown }>
const scan = async (req: Record<string, unknown> = {}): Promise<NodeUsageScan> => {
  const r = await rpc(req)
  if (!r.ok) throw new Error('被拒了')
  return r.value as NodeUsageScan
}

describe('usage.scanCodex', () => {
  it('形状对的能过(下面那些拒绝不是因为 op 没接上)', async () => {
    expect((await rpc({})).ok).toBe(true)
  })

  it('sinceMs / known 缺了或形状不对都拒,不补默认值(补出来就是把全部历史重扫一遍)', async () => {
    for (const bad of [{ sinceMs: undefined }, { sinceMs: '0' }, { known: undefined }, { known: null }, { known: { a: 1 } }]) {
      expect((await rpc(bad)).ok).toBe(false)
    }
  })

  it('还没用过 codex(目录不存在)⇒ 空结果,不是错', async () => {
    expect(await scan()).toEqual({ files: [], dropped: 0, unreadable: 0 })
  })

  it('★ 从 CODEX_HOME 里读,sessions 和 archived_sessions 都算;新的在前,摘要里带着启动目录', async () => {
    const a = seed('sessions/2026/12/23/rollout-a.jsonl', join(root, 'app'), 10, 5000)
    const b = seed('archived_sessions/rollout-b.jsonl', join(root, 'lib'), 20, 9000)
    const s = await scan()
    expect(s).toMatchObject({ dropped: 0, unreadable: 0 })
    expect(s.files.map((f) => [f.path, f.digest?.cwd, f.digest?.rows[0]?.input])).toEqual([
      [b, join(root, 'lib'), 20],
      [a, join(root, 'app'), 10]
    ])
  })

  it('★ 扫的是起 codex 时那份环境里的 CODEX_HOME,不是节点进程自己的:日志写在前一个里', async () => {
    seed('sessions/2026/12/23/rollout-node.jsonl', root, 1)
    childEnv = { CODEX_HOME: join(base, 'child-codex') }
    codexHome = childEnv.CODEX_HOME!
    const mine = seed('sessions/2026/12/23/rollout-child.jsonl', root, 2)
    expect((await scan()).files.map((f) => f.path)).toEqual([mine])
  })

  it('★★ 只报启动目录在沙箱根之内的:外面的、名字只是前缀相同的、没记目录的都不报,也不算读不了', async () => {
    const mine = seed('sessions/2026/12/23/rollout-in.jsonl', root, 1)
    seed('sessions/2026/12/23/rollout-out.jsonl', join(base, 'secret'), 1)
    seed('sessions/2026/12/23/rollout-sibling.jsonl', `${root}-old/x`, 1)
    seed('sessions/2026/12/23/rollout-escape.jsonl', `${root}/../secret`, 1)
    seed('sessions/2026/12/23/rollout-nocwd.jsonl', null, 1)
    const s = await scan()
    expect(s.files.map((f) => f.path)).toEqual([mine])
    expect(s).toMatchObject({ dropped: 0, unreadable: 0 })
  })

  it('沙箱根是条软链时,日志里记的真实路径也认', async () => {
    const link = join(base, 'link')
    symlinkSync(root, link)
    seed('sessions/2026/12/23/rollout-a.jsonl', join(root, 'app'), 1)
    const r = (await handleNodeRpc({ op: 'usage.scanCodex', sinceMs: 0, known: {} }, link)) as { ok: true; value: NodeUsageScan }
    expect(r.value.files).toHaveLength(1)
  })

  it('★ known 对得上 ⇒ digest:null、不读那份文件;大小或时间变了 ⇒ 重扫', async () => {
    const p = seed('sessions/2026/12/23/rollout-a.jsonl', root, 1, 5000)
    const { size } = (await scan()).files[0]!
    read.length = 0
    expect((await scan({ known: { [p]: `5000:${size}` } })).files).toEqual([{ path: p, mtimeMs: 5000, size, digest: null }])
    expect(read).toEqual([])
    expect((await scan({ known: { [p]: `5000:${size + 1}` } })).files[0]!.digest).not.toBeNull()
    expect((await scan({ known: { [p]: `4000:${size}` } })).files[0]!.digest).not.toBeNull()
  })

  it('★ 不该报的那些只读一次:下一轮没变就不再读,变了才重读', async () => {
    const out = seed('sessions/2026/12/23/rollout-out.jsonl', join(base, 'secret'), 1, 5000)
    await scan()
    expect(read).toEqual([out])
    await scan()
    expect(read).toEqual([out])
    seed('sessions/2026/12/23/rollout-out.jsonl', root, 1, 6000)
    expect((await scan()).files.map((f) => f.path)).toEqual([out])
  })

  it('窗口外的不扫,正好在边界上的算在里面', async () => {
    seed('sessions/2026/12/23/rollout-old.jsonl', root, 1, 1000)
    seed('sessions/2026/12/23/rollout-edge.jsonl', root, 1, 2000)
    expect((await scan({ sinceMs: 2000 })).files.map((f) => f.mtimeMs)).toEqual([2000])
  })

  it('★ 读不了的那份记进 unreadable,不出现在 files 里', async () => {
    seed('sessions/2026/12/23/rollout-a.jsonl', root, 1)
    // 名字像日志的目录:stat 过得去,读会失败。
    mkdirSync(join(codexHome, 'sessions/2026/12/23/broken.jsonl'))
    const s = await scan()
    expect(s.unreadable).toBe(1)
    expect(s.files.map((f) => f.path.endsWith('rollout-a.jsonl'))).toEqual([true])
  })

  it('★ 每扫 8 份让一次事件循环:同一个进程还在送别的会话的输出', async () => {
    for (let i = 0; i < 20; i++) seed(`sessions/2026/12/23/rollout-${i}.jsonl`, root, 1)
    // 真的 readFile 自己就会让,量不出扫描这边让没让 —— 换成不离开微任务的读法。
    let beats = 0
    let timer: NodeJS.Immediate | undefined
    const beat = (): void => {
      beats++
      timer = setImmediate(beat)
    }
    const beatAtRead: number[] = []
    readWith = (p) => {
      timer ??= setImmediate(beat)
      beatAtRead.push(beats)
      return readFileSync(p, 'utf8')
    }
    try {
      expect((await scan()).files).toHaveLength(20)
    } finally {
      clearImmediate(timer)
    }
    const perBeat = [...new Set(beatAtRead)].map((b) => beatAtRead.filter((x) => x === b).length)
    expect(perBeat).toEqual([8, 8, 4])
  })
})
