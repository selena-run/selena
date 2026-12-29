// 压实的**端到端**测试:真起子进程、真跑 VACUUM INTO、真换文件。
//
// 为什么不桩掉子进程:这条路上全部的风险都在进程边界和文件换名那几步 ——「产物是不是完整的」
// 「源库在失败时有没有被动过」「换完还打不打得开」。把 execFile 桩掉,剩下能测的只有我自己
// 写的那几行 if。
//
// 测试进程里 `process.execPath` 就是 node 本体(生产里是 Electron 带 ELECTRON_RUN_AS_NODE),
// 跑的是同一份 COMPACT_SCRIPT 字符串 —— 不存在「测的是另一份拷贝」。
//
// 变异验证(都真跑过确认变红):去掉开头那句清残骸的 `rmSync(dst)`、把换名前的 `closeIndex()`
// 删掉、把 `closeIndex()` 里的 `openFailed = ''` 删掉 —— 各杀一条。
//
// **没盖住的一条**:换名后清 `${src}-journal` 那行,去掉之后 8 条全绿。真造过热日志(子进程
// 开着事务被 SIGKILL)量了一遍:SQLite 自己认得出日志跟库对不上,不会往新库上回滚。那行是
// 第二道保险,这里测不出来 —— 不是忘了测。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type { TranscriptItem } from '../shared/agent'

let userData = ''
vi.mock('electron', () => ({ app: { getPath: () => userData } }))

let fakeSessions: Array<{ sessionId: string; mtimeMs: number; items: TranscriptItem[] }> = []
vi.mock('./session-repo', () => ({
  recentSessionsEverywhere: (sinceMs: number) =>
    Promise.resolve({
      items: fakeSessions.filter((s) => s.mtimeMs >= sinceMs).map((s) => ({ sessionId: s.sessionId, mtimeMs: s.mtimeMs, cwd: '' })),
      unreachable: []
    }),
  transcriptAt: (_cwd: string, id: string) => Promise.resolve(fakeSessions.find((s) => s.sessionId === id)?.items ?? null)
}))

const T0 = Date.parse('2026-10-01T10:00:00.000Z')

beforeEach(() => {
  if (userData) rmSync(userData, { recursive: true, force: true })
  userData = mkdtempSync(join(tmpdir(), 'selena-compact-'))
  fakeSessions = []
  vi.resetModules()
})

async function mods(): Promise<{ epi: typeof import('./episodic'); compact: typeof import('./episodic-compact') }> {
  return { epi: await import('./episodic'), compact: await import('./episodic-compact') }
}

const dbPath = (): string => join(userData, 'episodic.db')
const sizeOf = (p: string): number => (existsSync(p) ? statSync(p).size : 0)

/** 建一个「塞满了又删掉一半」的库 —— 这才是压实真正要对付的形状(freelist 很大)。 */
async function seedAndPrune(epi: typeof import('./episodic')): Promise<void> {
  fakeSessions = Array.from({ length: 12 }, (_, i) => ({
    sessionId: `s${i}`,
    // 每段差一天,保证「最老的」有确定顺序。
    mtimeMs: T0 - (12 - i) * 24 * 3600_000,
    items: [{ kind: 'user' as const, text: `第 ${i} 段会话,内容是飞书授权又坏了读不到聊天记录 ${'填充词'.repeat(40)}${i}` }]
  }))
  await epi.indexRecent(T0 - 400 * 24 * 3600_000)
  // 直接删一半的 docs,制造一大片 freelist(走 pruneIndex 也行,但这里要的是"空洞",
  // 不是"清理策略对不对" —— 那条在 episodic.test.ts 里钉)。
  const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (p: string) => { exec: (s: string) => void; close: () => void } }
  const c = new DatabaseSync(dbPath())
  c.exec(`DELETE FROM tokens WHERE doc_id IN (SELECT id FROM docs WHERE session_id < 's6')`)
  c.exec(`DELETE FROM docs WHERE session_id < 's6'`)
  c.exec(`DELETE FROM sessions WHERE session_id < 's6'`)
  c.close()
}

describe('压实索引', () => {
  it('删完再压实:文件真的变小,留下的内容还查得到', async () => {
    const { epi, compact } = await mods()
    await seedAndPrune(epi)
    const before = await epi.indexState()
    // 前提:删完之后文件一个字节都没少,空洞全在 freelist 里。这正是压实存在的理由。
    expect(before.bytes!).toBeGreaterThan(before.liveBytes!)

    const r = await compact.compactIndex()
    expect(r.ok).toBe(true)
    expect(r.afterBytes).toBeLessThan(r.beforeBytes)
    expect(sizeOf(dbPath())).toBe(r.afterBytes)

    const after = await epi.indexState()
    expect(after.available).toBe(true)
    expect(after.sessions).toBe(before.sessions) // 一段都没丢
    expect(after.messages).toBe(before.messages)
    // 压实之后磁盘占用 ≈ 实际用量(这就是"压实"的定义),差的那点是对齐到页。
    expect(after.bytes! - after.liveBytes!).toBeLessThan(64 * 1024)
    expect((await epi.searchHistory('飞书')).hits.length).toBeGreaterThan(0)
  })

  it('压实之后库还能继续写 —— 换过文件不等于句柄换过了', async () => {
    const { epi, compact } = await mods()
    await seedAndPrune(epi)
    expect((await compact.compactIndex()).ok).toBe(true)

    fakeSessions.push({ sessionId: 'later', mtimeMs: T0 + 3600_000, items: [{ kind: 'user', text: '压实之后新来的一段 zorblax' }] })
    expect((await epi.indexRecent(T0 - 400 * 24 * 3600_000)).sessions).toBeGreaterThan(0)
    expect((await epi.searchHistory('zorblax')).hits).toHaveLength(1)
  })

  it('压实顺手把「这个库打不开」那条陈年旧账也清掉', async () => {
    const { epi, compact } = await mods()
    await seedAndPrune(epi)
    const good = join(userData, 'good.db')
    copyFileSync(dbPath(), good)

    // 造一次真实的打不开:库文件的位置上放个目录。`open()` 把失败原因记在模块里,
    // 之后**每一次**调用都凭这条旧账直接回 null —— 它是故意不自愈的(免得每跳都去撞同一堵墙)。
    epi.closeIndex()
    rmSync(dbPath())
    mkdirSync(dbPath())
    expect((await epi.indexState()).available).toBe(false)

    // 墙拆了,换上一个好库。能不能恢复,全看 closeIndex() 有没有把那条旧账一起清掉 ——
    // 不清的话压实会"成功",而索引从此永远打不开,并且一声不吭。
    rmSync(dbPath(), { recursive: true })
    copyFileSync(good, dbPath())
    const r = await compact.compactIndex()
    expect(r.ok).toBe(true)
    expect((await epi.indexState()).available).toBe(true)
    expect((await epi.searchHistory('飞书')).hits.length).toBeGreaterThan(0)
  })

  it('索引正在跑就不动手(两边抢同一个文件会把写入无声吃掉)', async () => {
    const { epi, compact } = await mods()
    await seedAndPrune(epi)
    const before = sizeOf(dbPath())

    expect(epi.acquireIndexLock()).toBe(true)
    try {
      const r = await compact.compactIndex()
      expect(r.ok).toBe(false)
      expect(r.detail).toContain('索引正在更新')
    } finally {
      epi.releaseIndexLock()
    }
    expect(sizeOf(dbPath())).toBe(before) // 源库一个字节都没动
  })

  it('还没有索引文件时如实回「没什么可压实的」,不报错', async () => {
    const { compact } = await mods()
    const r = await compact.compactIndex()
    expect(r.ok).toBe(false)
    expect(r.detail).toContain('没什么可压实')
  })

  it('子进程挂了源库保持原样,可以直接重试', async () => {
    const { compact } = await mods()
    // 一个不是 sqlite 的文件 —— 子进程开它就会抛。
    writeFileSync(dbPath(), 'this is not a database at all')
    const r = await compact.compactIndex()
    expect(r.ok).toBe(false)
    expect(r.detail ?? '').not.toBe('')
    expect(r.afterBytes).toBe(r.beforeBytes)
    // 源库和中间产物都留在原来的状态:没有半截文件,也没有被换掉。
    expect(sizeOf(dbPath())).toBe('this is not a database at all'.length)
    expect(existsSync(`${dbPath()}.compacting`)).toBe(false)
  })

  it('上一次被硬杀留下的残骸不挡路(VACUUM INTO 遇到已存在的目标会直接报错)', async () => {
    const { epi, compact } = await mods()
    await seedAndPrune(epi)
    writeFileSync(`${dbPath()}.compacting`, '上一次压实到一半被杀掉留下的')
    expect((await compact.compactIndex()).ok).toBe(true)
  })

  it('跑完不在用户目录里留临时文件(脚本和中间产物都要收走)', async () => {
    const { epi, compact } = await mods()
    await seedAndPrune(epi)
    expect((await compact.compactIndex()).ok).toBe(true)
    const left = readdirSync(userData).filter((f) => f.includes('compact'))
    expect(left).toEqual([])
  })
})
