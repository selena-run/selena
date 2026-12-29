// ✎「改写重发」的切点 —— 真跑 SDK 的 forkSession / getSessionMessages,**不 mock**。
//
// 为什么不 mock:这件事的全部风险就在 SDK 那一头 —— `upToMessageId` 是含还是不含、
// `getSessionMessages` 的 uuid 和 jsonl 里写的是不是同一个。mock 掉等于把要验的东西假设成立。
//
// 判据的分辨力(手动量过):
//   把 fork-point.ts 里 `upTo = msgs[i - 1].uuid` 那句删掉(= 退回改之前的"含原提问")
//     → 「切到 A2 之前」那条红(新会话最后一条变成 A2)
//   把 `if (i === 0) return { ok: true, fresh: true }` 删掉 → 「第一条」那条红(msgs[-1] 抛)

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { forkSession, getSessionMessages } from '@anthropic-ai/claude-agent-sdk'
import { forkAtPoint } from './fork-point'

const SID = '11111111-2222-4333-8444-555555555555'
const fns = { forkSession, getSessionMessages }
let root = ''
let dir = ''
let prevEnv: string | undefined

function line(o: Record<string, unknown>): string {
  return JSON.stringify({ sessionId: SID, cwd: dir, version: '2.1.0', userType: 'external', isSidechain: false, ...o })
}
const user = (uuid: string, parentUuid: string | null, text: string, ts: number): string =>
  line({ type: 'user', uuid, parentUuid, timestamp: new Date(ts).toISOString(), message: { role: 'user', content: text } })
const asst = (uuid: string, parentUuid: string, text: string, ts: number): string =>
  line({
    type: 'assistant',
    uuid,
    parentUuid,
    timestamp: new Date(ts).toISOString(),
    message: { role: 'assistant', id: `msg-${uuid}`, type: 'message', model: 'x', content: [{ type: 'text', text }] }
  })

/** 一条会话里的提问正文,按顺序。 */
async function prompts(sid: string): Promise<string[]> {
  const ms = await getSessionMessages(sid, { dir, includeSystemMessages: true })
  return ms.map((m) => {
    const c = (m.message as { content?: unknown }).content
    return typeof c === 'string' ? `U:${c}` : 'A'
  })
}

beforeAll(() => {
  // realpath:macOS 的 tmpdir 是 /var/folders/…,而 /var 是指向 /private/var 的软链。SDK 先把
  // `dir` 解析成真路径再算 projects/<slug>,夹具按软链路径算的 slug 它就找不到(Mac 上 4 条全红)。
  root = realpathSync(mkdtempSync(join(tmpdir(), 'fork-point-')))
  dir = join(root, 'proj')
  mkdirSync(dir)
  prevEnv = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude')
  const slug = dir.replace(/[^a-zA-Z0-9]/g, '-')
  mkdirSync(join(root, 'claude', 'projects', slug), { recursive: true })
  const t0 = Date.parse('2026-11-10T00:00:00Z')
  writeFileSync(
    join(root, 'claude', 'projects', slug, `${SID}.jsonl`),
    [
      user('u1', null, 'A1', t0),
      asst('a1', 'u1', 'ans1', t0 + 1000),
      user('u2', 'a1', 'A2', t0 + 2000),
      asst('a2', 'u2', 'ans2', t0 + 3000)
    ].join('\n') + '\n'
  )
})

afterAll(() => {
  if (prevEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = prevEnv
  rmSync(root, { recursive: true, force: true })
})

describe('forkAtPoint', () => {
  it('夹具本身读得出来(不然下面全是空跑)', async () => {
    expect(await prompts(SID)).toEqual(['U:A1', 'A', 'U:A2', 'A'])
  })

  it('不带 before = SDK 原语义,含那一条(↩ 分叉用的就是这个)', async () => {
    const r = await forkAtPoint(fns, SID, { dir, upToMessageId: 'u2' })
    expect(r.ok).toBe(true)
    expect(await prompts(String(r.sessionId))).toEqual(['U:A1', 'A', 'U:A2'])
  })

  it('★ before:切到 A2 之前 —— 新会话里没有原提问', async () => {
    const r = await forkAtPoint(fns, SID, { dir, upToMessageId: 'u2', before: true })
    expect(r).toMatchObject({ ok: true })
    expect(r.fresh).toBeUndefined()
    expect(await prompts(String(r.sessionId))).toEqual(['U:A1', 'A'])
  })

  it('★ before 且改写的是第一条 → fresh,不分叉', async () => {
    expect(await forkAtPoint(fns, SID, { dir, upToMessageId: 'u1', before: true })).toEqual({ ok: true, fresh: true })
  })

  it('before 但找不到那条 → 抛,不许退回"含原提问"', async () => {
    await expect(forkAtPoint(fns, SID, { dir, upToMessageId: 'nope', before: true })).rejects.toThrow(/没找到/)
  })
})
