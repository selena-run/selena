import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RestorePlanResult, UndoPoint } from '../turn-restore'
import { createCodexCheckpoints, KEEP_MS, NO_CHECKPOINT_TEXT, NO_UNDO_TEXT } from './codex-checkpoints'

let dir = ''
let file = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'selena-cxcp-'))
  file = join(dir, 'sub', 'cp.json')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const planOf = (files: string[]): RestorePlanResult => ({ ok: true, plan: { files, insertions: 2, deletions: 1, restore: files, remove: [], nested: [], kept: [] } })

describe('codex-checkpoints', () => {
  it('记下的回退点落盘,换一个实例(重启)照样找得到;预览走 plan、回退走 restore', async () => {
    const calls: string[] = []
    const mk = () =>
      createCodexCheckpoints({
        file,
        plan: async (d, s) => (calls.push(`plan ${d} ${s}`), planOf(['a'])),
        restore: async (d, s) => (calls.push(`restore ${d} ${s}`), planOf(['a', 'b']))
      })
    mk().note('T1', { sha: 'abc1234' }, '/w')
    const b = mk()
    expect(await b.rewind('T1', true)).toEqual({ canRewind: true, filesChanged: ['a'], insertions: 2, deletions: 1, wholeTree: true })
    expect(await b.rewind('T1', false)).toEqual({ canRewind: true, filesChanged: ['a', 'b'], insertions: 2, deletions: 1, wholeTree: true })
    expect(calls).toEqual(['plan /w abc1234', 'restore /w abc1234'])
  })

  it('没有这一轮 ⇒ 照实说没有回退点;拍失败的那一轮 ⇒ 说当时失败的原因,不去还原', async () => {
    let touched = false
    const cp = createCodexCheckpoints({ file, plan: async () => ((touched = true), planOf([])), restore: async () => ((touched = true), planOf([])) })
    expect(await cp.rewind('nope', true)).toMatchObject({ canRewind: false, error: NO_CHECKPOINT_TEXT })
    cp.note('T2', { error: '这个项目不是 git 仓库' }, '/w')
    expect(await cp.rewind('T2', false)).toMatchObject({ canRewind: false, error: '这个项目不是 git 仓库' })
    expect(touched).toBe(false)
  })

  it('还原那一步失败 ⇒ canRewind:false 带原话', async () => {
    const cp = createCodexCheckpoints({ file, restore: async () => ({ ok: false, gone: true, error: '快照不在了' }) })
    cp.note('T', { sha: 'abc1234' }, '/w')
    expect(await cp.rewind('T', false)).toEqual({ canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: '快照不在了' })
  })

  it('写盘时剪掉过期的', () => {
    let t = 1_000_000_000_000
    const cp = createCodexCheckpoints({ file, now: () => t })
    cp.note('old', { sha: 'aaaaaaa' }, '/w')
    t += KEEP_MS + 1
    cp.note('new', { sha: 'bbbbbbb' }, '/w')
    expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')).turns)).toEqual(['new'])
  })

  it('文件坏了 ⇒ 从空表起,不抛', async () => {
    writeFileSync(join(dir, 'bad.json'), '{not json')
    const cp = createCodexCheckpoints({ file: join(dir, 'bad.json') })
    expect(await cp.rewind('x', true)).toMatchObject({ canRewind: false })
  })

  it('snap:拍成回 sha;不是 git 仓库回 error(原因写人话)', async () => {
    const ok = createCodexCheckpoints({ file, snapshot: async () => ({ ok: true, sha: 'abc', skipped: 0 }) })
    expect(await ok.snap('/w')).toEqual({ sha: 'abc' })
    const ng = createCodexCheckpoints({ file, snapshot: async () => ({ ok: false, notGit: true, error: 'x' }) })
    expect(await ng.snap('/w')).toEqual({ error: expect.stringContaining('不是 git 仓库') })
    const boom = createCodexCheckpoints({ file, snapshot: async () => Promise.reject(new Error('boom')) })
    expect(await boom.snap('/w')).toEqual({ error: expect.stringContaining('boom') })
  })
})

describe('codex-checkpoints · 撤销一次回退', () => {
  const U: UndoPoint = { before: 'be4be4b', to: 'abc1234', after: 'af7e4', perms: { 'k.pem': 0o600 } }
  const undoCalls: unknown[][] = []
  const mk = (over: Partial<Parameters<typeof createCodexCheckpoints>[0]> = {}) =>
    createCodexCheckpoints({
      file,
      plan: async () => planOf(['a']),
      restore: async () => ({ ...planOf(['a', 'b']), undo: U }),
      undo: async (...a) => (undoCalls.push(a), planOf(['a', 'b'])),
      ...over
    })
  beforeEach(() => {
    undoCalls.length = 0
  })

  it('★ 真回退交出凭据,拿它再调一次就是撤销;重启后还认得;只能用一次', async () => {
    const a = mk()
    a.note('T1', { sha: 'abc1234' }, '/w')
    const { undo } = await a.rewind('T1', false)
    expect(undo).toBeTruthy()
    const b = mk()
    expect(await b.rewind(undo!, false)).toEqual({ canRewind: true, filesChanged: ['a', 'b'], insertions: 2, deletions: 1, wholeTree: true })
    expect(undoCalls.map((c) => c.slice(0, 3))).toEqual([['/w', U, false]])
    for (const cp of [b, mk()]) expect(await cp.rewind(undo!, false)).toMatchObject({ canRewind: false, error: NO_UNDO_TEXT, undoGone: true })
    expect(undoCalls).toHaveLength(1)
    // 回退点自己还在
    expect(await mk().rewind('T1', true)).toMatchObject({ canRewind: true })
  })

  it('★ 预览 / 回退 / 撤销都用注入的那个拍法(节点有自己那份私有索引,不许落回默认的)', async () => {
    const snapshot = async () => ({ ok: true as const, sha: 'abc', skipped: 0 })
    const used: unknown[] = []
    const a = createCodexCheckpoints({
      file,
      snapshot,
      plan: async (_d, _s, s) => (used.push(s), planOf(['a'])),
      restore: async (_d, _s, s) => (used.push(s), { ...planOf(['a']), undo: U }),
      undo: async (_d, _u, _dry, s) => (used.push(s), planOf(['a']))
    })
    a.note('T1', { sha: 'abc1234' }, '/w')
    await a.rewind('T1', true)
    await a.rewind((await a.rewind('T1', false)).undo!, false)
    expect(used).toEqual([snapshot, snapshot, snapshot])
  })

  it('预览不给凭据;什么都没动的回退也不给', async () => {
    const a = mk({ restore: async () => planOf([]) })
    a.note('T1', { sha: 'abc1234' }, '/w')
    expect(await a.rewind('T1', true)).not.toHaveProperty('undo')
    expect(await a.rewind('T1', false)).not.toHaveProperty('undo')
  })

  it('★ 凭据的回包丢了(标签关了、VM 断线):再看同一条的预览,文件已是那时的样子 ⇒ 把它补给他;撤过 / 别的回退点 / 别的目录都不给', async () => {
    let t = 1_000
    let files = ['a']
    let undo = U
    const a = mk({ now: () => (t += 1), plan: async () => planOf(files), restore: async () => ({ ...planOf(['a']), undo }) })
    a.note('T1', { sha: 'abc1234' }, '/w')
    a.note('T2', { sha: 'fff0000' }, '/w')
    a.note('T3', { sha: 'abc1234' }, '/other')
    const first = (await a.rewind('T1', false)).undo
    undo = { ...U, before: 'be4be4c' }
    const last = (await a.rewind('T1', false)).undo
    expect(last).not.toBe(first)
    // 还有文件要退:给的是「要退哪些」,不掺旧凭据
    expect(await a.rewind('T1', true)).not.toHaveProperty('undo')
    files = []
    expect(await mk({ plan: async () => planOf([]) }).rewind('T1', true)).toMatchObject({ canRewind: true, filesChanged: [], undo: last })
    for (const id of ['T2', 'T3']) expect(await a.rewind(id, true)).not.toHaveProperty('undo')
    await a.rewind(last!, false)
    expect(await a.rewind('T1', true)).toMatchObject({ undo: first })
    await a.rewind(first!, false)
    expect(await a.rewind('T1', true)).not.toHaveProperty('undo')
  })

  it('★ 做了一半又没能放回去:原话 + 凭据都给;没动过盘的失败不给', async () => {
    const a = mk({ restore: async () => ({ ok: false, error: '写不进去', undo: U }) })
    a.note('T1', { sha: 'abc1234' }, '/w')
    const r = await a.rewind('T1', false)
    expect(r).toMatchObject({ canRewind: false, error: '写不进去' })
    expect(await a.rewind(r.undo!, false)).toMatchObject({ canRewind: true })
    const b = mk({ restore: async () => ({ ok: false, error: '比对失败' }) })
    b.note('T1', { sha: 'abc1234' }, '/w')
    expect(await b.rewind('T1', false)).not.toHaveProperty('undo')
  })

  it('★ 动手之前凭据就落盘:做到一半进程没了,重启后同一条的预览里拿得到;放回原样了就划掉', async () => {
    const { after: _, ...T } = U
    const a = mk({
      restore: async (_d, _s, _snap, begin) => {
        begin?.(T)
        // 此刻「进程没了」:换一个实例读盘。退到一半,所以多半还有文件要改
        for (const files of [[], ['b']]) {
          const b = mk({ plan: async () => planOf(files) })
          const seen = await b.rewind('T1', true)
          expect(seen).toMatchObject({ canRewind: true, filesChanged: files, undo: expect.any(String) })
          expect(await b.rewind(seen.undo!, true)).toMatchObject({ canRewind: true })
        }
        // 之后又改过、撤不了了:不给一颗点了没用的按钮
        const c = mk({ plan: async () => planOf(['b']), undo: async () => ({ ok: false, error: '又改过' }) })
        expect(await c.rewind('T1', true)).not.toHaveProperty('undo')
        return { ok: false, error: '写不进去(已经放回原来的样子)' }
      }
    })
    a.note('T1', { sha: 'abc1234' }, '/w')
    expect(await a.rewind('T1', false)).not.toHaveProperty('undo')
    expect(await mk({ plan: async () => planOf([]) }).rewind('T1', true)).not.toHaveProperty('undo')
  })

  it('★ 撤销停在半路:下次拿换过的那份来撤', async () => {
    const got: UndoPoint[] = []
    const left: UndoPoint = { ...U, left: { a: '' } }
    const a = mk({ undo: async (_d, u) => (got.push(u), got.length === 1 ? { ok: false, error: '没能全部放回去', undo: left } : planOf(['a'])) })
    a.note('T1', { sha: 'abc1234' }, '/w')
    const { undo } = await a.rewind('T1', false)
    expect(await a.rewind(undo!, false)).toMatchObject({ canRewind: false, error: '没能全部放回去' })
    expect(await a.rewind(undo!, false)).toMatchObject({ canRewind: true })
    expect(got).toEqual([U, left])
  })

  it('★ 撤销没做成(又改过):原话回去,凭据留着,处理完可以再来', async () => {
    let bad = true
    const a = mk({ undo: async () => (bad ? { ok: false, error: '又改过' } : planOf(['a'])) })
    a.note('T1', { sha: 'abc1234' }, '/w')
    const { undo } = await a.rewind('T1', false)
    const no = await a.rewind(undo!, false)
    expect(no).toMatchObject({ canRewind: false, error: '又改过' })
    expect(no).not.toHaveProperty('undoGone')
    bad = false
    expect(await a.rewind(undo!, true)).toMatchObject({ canRewind: true })
    expect(await a.rewind(undo!, false)).toMatchObject({ canRewind: true })
    expect(await a.rewind(undo!, false)).toMatchObject({ canRewind: false, error: NO_UNDO_TEXT })
  })

  it('★ 快照被回收了:说清楚,凭据作废(再点也没用,预览也算)', async () => {
    const a = mk({ undo: async () => ({ ok: false, gone: true, error: '快照不在了' }) })
    a.note('T1', { sha: 'abc1234' }, '/w')
    const { undo } = await a.rewind('T1', false)
    expect(await a.rewind(undo!, true)).toMatchObject({ canRewind: false, error: '快照不在了', undoGone: true })
    expect(await a.rewind(undo!, false)).toMatchObject({ error: NO_UNDO_TEXT, undoGone: true })
  })

  it('不跟着回退的那些目录报出去;没有就不带这一格', async () => {
    const r = planOf(['a'])
    if (!r.ok) throw new Error('x')
    const a = mk({ plan: async () => ({ ok: true, plan: { ...r.plan, nested: ['lib'], kept: ['.env'] } }) })
    a.note('T1', { sha: 'abc1234' }, '/w')
    expect(await a.rewind('T1', true)).toMatchObject({ nested: ['lib'], kept: ['.env'] })
    expect(await a.rewind('T1', false)).not.toHaveProperty('nested')
  })
})
