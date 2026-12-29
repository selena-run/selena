// 节假日表的落盘 / 刷新 / 合并。真 fs(临时目录)+ 假 fetch;种子用仓库里打包的那几份真文件。
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHECK_EVERY_MS, RETRY_AFTER_FAIL_MS, createHolidayStore, makeFetchYear, type FetchYear } from './holidays'
import { coverage, dayInfo, setWorkcal } from '../shared/workcal'

const SEED = join(__dirname, '../../resources/holidays-cn')
const d = (s: string): number => new Date(`${s}T00:00:00`).getTime()

let root = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'holidays-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  setWorkcal({ years: [], overrides: {}, changes: [] })
})

const yearJson = (year: number, days: Array<[string, boolean, string?]>) => ({
  year,
  papers: [`https://example/${year}`],
  days: days.map(([date, isOffDay, name]) => ({ name: name ?? 'n', date, isOffDay }))
})

function mk(fetchYear: FetchYear, opts: { now?: number; bundle?: string | null } = {}) {
  const t = { v: opts.now ?? d('2026-11-20') }
  const changes: number[] = []
  const s = createHolidayStore({
    dir: join(root, 'holidays-cn'),
    overridesPath: join(root, 'holidays-overrides.json'),
    bundleDir: opts.bundle === undefined ? SEED : opts.bundle,
    fetchYear,
    now: () => t.v,
    onChange: () => changes.push(1)
  })
  return { s, t, changes }
}

const never: FetchYear = async () => ({ ok: false, notFound: false, error: 'offline' })

describe('load', () => {
  it('种子里的年份拷进 userData,并设进 workcal', () => {
    const { s } = mk(never)
    const snap = s.load()
    expect(snap.years.map((y) => y.year)).toEqual([2025, 2026, 2027])
    expect(readdirSync(join(root, 'holidays-cn')).sort()).toEqual(['2025.json', '2026.json', '2027.json'])
    expect(dayInfo(d('2026-10-01')).kind).toBe('holiday')
  })

  it('userData 已有的年份不被种子盖掉', () => {
    mkdirSync(join(root, 'holidays-cn'), { recursive: true })
    writeFileSync(join(root, 'holidays-cn', '2026.json'), JSON.stringify(yearJson(2026, [['2026-03-03', true, '自定']])))
    const { s } = mk(never)
    s.load()
    expect(dayInfo(d('2026-03-03'))).toMatchObject({ kind: 'holiday', name: '自定' })
    expect(dayInfo(d('2026-10-01')).kind).toBe('work') // 2026 用的是 userData 那份,不含国庆
  })

  it('坏文件 / 文件名和年份对不上的跳过', () => {
    mkdirSync(join(root, 'holidays-cn'), { recursive: true })
    writeFileSync(join(root, 'holidays-cn', '2030.json'), '{坏的')
    writeFileSync(join(root, 'holidays-cn', '2031.json'), JSON.stringify(yearJson(2032, [['2032-01-01', true]])))
    const { s } = mk(never, { bundle: null })
    expect(s.load().years).toEqual([])
    expect(coverage(2030)).toBe('none')
  })
})

describe('refresh(按年合并)', () => {
  it('远端新增年份 → 写盘 + 记 added;已有且没变的不动', async () => {
    const fetchYear: FetchYear = async (y) =>
      y === 2028
        ? { ok: true, json: yearJson(2028, [['2028-01-01', true, '元旦']]) }
        : { ok: true, json: JSON.parse(readFileSync(join(SEED, `${y}.json`), 'utf8')) }
    const { s } = mk(fetchYear)
    s.load()
    const snap = await s.refresh([2026, 2027, 2028])
    expect(snap.changes.map((c) => [c.year, c.kind])).toEqual([[2028, 'added']])
    expect(existsSync(join(root, 'holidays-cn', '2028.json'))).toBe(true)
    expect(dayInfo(d('2028-01-01'))).toMatchObject({ kind: 'holiday', name: '元旦' })
    expect(snap.checkError).toBeUndefined()
  })

  it('同一年变了 → 整年替换,盘上也换了', async () => {
    const fetchYear: FetchYear = async (y) => ({ ok: true, json: yearJson(y, [[`${y}-01-01`, true, '元旦']]) })
    const { s } = mk(fetchYear)
    s.load()
    const snap = await s.refresh([2027])
    expect(snap.changes[0]).toMatchObject({ year: 2027, kind: 'updated' })
    expect(dayInfo(d('2027-01-31')).kind).toBe('weekend') // 原来的春节补班被整年替换掉了
    const onDisk = JSON.parse(readFileSync(join(root, 'holidays-cn', '2027.json'), 'utf8'))
    expect(onDisk.days).toHaveLength(1)
  })

  it('404(还没发布)不是错误;网络失败记 checkError、不动已有数据', async () => {
    const fetchYear: FetchYear = async (y) => (y === 2028 ? { ok: false, notFound: true, error: '' } : { ok: false, notFound: false, error: 'ETIMEDOUT' })
    const { s } = mk(fetchYear)
    s.load()
    const a = await s.refresh([2028])
    expect(a.checkError).toBeUndefined()
    const b = await s.refresh([2027])
    expect(b.checkError).toContain('ETIMEDOUT')
    expect(b.years.map((y) => y.year)).toEqual([2025, 2026, 2027])
  })

  it('远端给了别的年份 / 空 days → 不覆盖', async () => {
    const fetchYear: FetchYear = async (y) => (y === 2026 ? { ok: true, json: yearJson(2025, [['2025-01-01', true]]) } : { ok: true, json: yearJson(y, []) })
    const { s } = mk(fetchYear)
    s.load()
    const snap = await s.refresh([2026, 2027])
    expect(snap.changes).toEqual([])
    expect(snap.checkError).toContain('2026')
    expect(dayInfo(d('2027-01-01')).kind).toBe('holiday')
  })
})

describe('到期判断', () => {
  it('从没检查过 → 到期;成功后 7 天内不到期;失败后 1 天重试', async () => {
    let ok = true
    // 「成功」用 404 表示:检查本身成功了,只是没有新东西。
    const fetchYear: FetchYear = async () => (ok ? { ok: false, notFound: true, error: '' } : { ok: false, notFound: false, error: 'x' })
    const { s, t } = mk(fetchYear)
    s.load()
    expect(s.due()).toBe(true)
    await s.refreshIfDue()
    expect(s.due()).toBe(false)
    t.v += CHECK_EVERY_MS - 1
    expect(s.due()).toBe(false)
    t.v += 1
    expect(s.due()).toBe(true)
    ok = false
    await s.refreshIfDue()
    expect(s.due()).toBe(false)
    t.v += RETRY_AFTER_FAIL_MS
    expect(s.due()).toBe(true)
  })

  it('meta 落盘,重启后还认得上次检查时间', async () => {
    const { s } = mk(async () => ({ ok: false, notFound: true, error: '' }))
    s.load()
    await s.refresh([2028])
    const { s: s2 } = mk(never)
    s2.load()
    expect(s2.due()).toBe(false)
  })
})

describe('ensureYear(看板翻到没收录的年份)', () => {
  it('已收录的不拉;没收录的同一年一天最多一次', async () => {
    const fetchYear = vi.fn<FetchYear>(async () => ({ ok: false, notFound: true, error: '' }))
    const { s, t } = mk(fetchYear)
    s.load()
    await s.ensureYear(2027)
    expect(fetchYear).not.toHaveBeenCalled()
    await s.ensureYear(2029)
    expect(fetchYear.mock.calls.map((c) => c[0])).toEqual([2026, 2027, 2029])
    fetchYear.mockClear()
    await s.ensureYear(2029)
    expect(fetchYear).not.toHaveBeenCalled()
    t.v += 86_400_000
    await s.ensureYear(2029)
    expect(fetchYear).toHaveBeenCalled()
  })
})

describe('setOverride', () => {
  it('写独立文件,刷新不碰;null 去掉', async () => {
    const { s } = mk(async (y) => ({ ok: true, json: yearJson(y, [[`${y}-01-01`, true]]) }))
    s.load()
    s.setOverride('2026-11-23', { off: true, name: '年假' })
    expect(dayInfo(d('2026-11-23'))).toMatchObject({ kind: 'holiday', name: '年假', source: 'manual' })
    await s.refresh([2026])
    expect(dayInfo(d('2026-11-23')).kind).toBe('holiday')
    expect(JSON.parse(readFileSync(join(root, 'holidays-overrides.json'), 'utf8'))).toEqual({ '2026-11-23': { off: true, name: '年假' } })
    s.setOverride('2026-11-23', null)
    expect(dayInfo(d('2026-11-23')).kind).toBe('work')
    s.setOverride('bad', { off: true })
    expect(Object.keys(s.snapshot().overrides)).toEqual([])
  })
})

describe('makeFetchYear', () => {
  const res = (status: number, body: unknown = {}) => ({ status, ok: status >= 200 && status < 300, json: async () => body }) as Response

  it('第一个源失败换第二个', async () => {
    const f = vi.fn().mockRejectedValueOnce(new Error('blocked')).mockResolvedValueOnce(res(200, { year: 2027 }))
    expect(await makeFetchYear(f as unknown as typeof fetch)(2027)).toEqual({ ok: true, json: { year: 2027 } })
    expect(f.mock.calls[0]?.[0]).toContain('cdn.jsdelivr.net')
    expect(f.mock.calls[1]?.[0]).toContain('raw.githubusercontent.com')
  })

  it('有源说 404 = 没发布;全挂 = 错误带原因', async () => {
    const f404 = vi.fn().mockResolvedValueOnce(res(404)).mockRejectedValueOnce(new Error('x'))
    expect(await makeFetchYear(f404 as unknown as typeof fetch)(2030)).toEqual({ ok: false, notFound: true, error: '' })
    const fail = vi.fn().mockResolvedValueOnce(res(503)).mockRejectedValueOnce(new Error('ECONNRESET'))
    expect(await makeFetchYear(fail as unknown as typeof fetch)(2030)).toEqual({ ok: false, notFound: false, error: 'ECONNRESET' })
  })
})
