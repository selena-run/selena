// 节点侧 Cursor 用量:扫的是 Selena 自己记的那份,启动目录在旁边的 meta.json 里。
// 「哪些能报出去、哪些不用重扫」和 Codex 共用一份代码,那些规矩在 usage-scan-codex.test.ts 里守。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { NodeUsageScan } from '../../harness-fs'

const base = realpathSync(mkdtempSync(join(tmpdir(), 'selena-cu-usage-')))
process.env['SELENA_NODE_STATE_DIR'] = join(base, 'state')
const { handleNodeRpc } = await import('./rpc')
const root = join(base, 'work')
const store = join(base, 'state', 'cursor', 'store')

beforeEach(() => {
  rmSync(store, { recursive: true, force: true })
  mkdirSync(root, { recursive: true })
})
afterAll(() => rmSync(base, { recursive: true, force: true }))

function seed(id: string, cwd: string | null, input: number): string {
  mkdirSync(join(store, id), { recursive: true })
  const at = Date.now()
  const lines = [{ t: 'user', turn: 't', at, text: 'x', model: 'm' }, { t: 'up', turn: 't', at, u: { type: 'model-call-completed', usage: { inputTokens: input } } }]
  writeFileSync(join(store, id, 'log.ndjson'), lines.map((l) => JSON.stringify(l)).join('\n'))
  if (cwd) writeFileSync(join(store, id, 'meta.json'), JSON.stringify({ cwd }))
  return join(store, id, 'log.ndjson')
}
const rpc = (req: Record<string, unknown> = {}) => handleNodeRpc({ op: 'usage.scanCursor', sinceMs: 0, known: {}, ...req }, root) as Promise<{ ok: boolean; value: NodeUsageScan }>

describe('usage.scanCursor', () => {
  it('没用过 ⇒ 空结果;参数形状不对拒', async () => {
    expect(await rpc()).toMatchObject({ ok: true, value: { files: [], dropped: 0, unreadable: 0 } })
    expect((await rpc({ known: null })).ok).toBe(false)
  })

  it('★ 只报沙箱根之内的,摘要里带着 meta.json 里的目录', async () => {
    const a = seed('agent-a', join(root, 'app'), 10)
    seed('agent-out', join(base, 'secret'), 20)
    seed('agent-nocwd', null, 30)
    const { value } = await rpc()
    expect(value.files.map((f) => [f.path, f.digest?.cwd, f.digest?.rows[0]?.input])).toEqual([[a, join(root, 'app'), 10]])
    expect(value.unreadable).toBe(0)
  })

  it('控制面有的不重扫', async () => {
    const a = seed('agent-a', root, 10)
    const { mtimeMs, size } = (await rpc()).value.files[0]!
    expect((await rpc({ known: { [a]: `${mtimeMs}:${size}` } })).value.files).toEqual([{ path: a, mtimeMs, size, digest: null }])
  })
})
