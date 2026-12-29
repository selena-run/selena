// 日志总线 —— 接管 console / 增量游标 / 跨重启续号 / 清空。
//
// 为什么这几条值得单测:它们的坏法**全是静默的**,界面上都不报错 ——
//  · 接管把原方法弄丢 → 终端一个字都不打了(dev 时最要命,而日志页里"看着有"),
//  · 游标语义错 → 「日志页停住,新的一行都不来」,
//  · 重启后序号从 0 重来 → 同上,但只在重启后复现(最难查的那一类),
//  · 清空没删滚存的 .1 → 点了清空,一刷新又冒出一半来。
//
// 走**真 fs + 真临时目录**,不桩 fs:被测的正是"落盘之后还读得回来"这件事,桩掉就等于
// 把要验的东西换掉了(observability.test 里那条纪律:判据不能是自己编的)。

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const dir = mkdtempSync(join(tmpdir(), 'selena-logbus-'))
vi.mock('electron', () => ({ app: { getPath: () => dirRef.value } }))
const dirRef = { value: dir }

const { installLogBus, listLogs, clearLogs, logsFilePath, noteExternalLog, __resetLogBusForTest } = await import('./log-bus')
const { resetFolds } = await import('./logfile')

/** 真实调用点长什么样,就照着打 —— 前缀是这套东西的全部输入。 */
const say = (): void => {
  console.log('[butler:scan] judge took 3.2s')
  console.warn('[remote] 启动失败:', 'EADDRINUSE')
  console.error(new Error('boom'))
}

beforeEach(() => {
  __resetLogBusForTest()
  resetFolds()
  rmSync(logsFilePath(), { force: true })
  rmSync(`${logsFilePath()}.1`, { force: true })
})
afterEach(() => {
  vi.restoreAllMocks()
})
afterAll(() => {
  __resetLogBusForTest()
  rmSync(dir, { recursive: true, force: true })
})

describe('接管 console', () => {
  it('原样那一行照样打进终端 —— 这里是分流不是改道', () => {
    // 先把"原方法"换成 spy,再接管:接管拿到的 original 就是它。之后调 console.log 时
    // spy 收到了 ⇒ 原方法被如实转调了。(不能去盯 process.stdout —— vitest 自己也接管了 console。)
    const spy = vi.fn()
    const before = console.log
    console.log = spy as unknown as typeof console.log
    installLogBus()
    console.log('[main] hello')
    expect(spy).toHaveBeenCalledWith('[main] hello')
    expect(listLogs().entries.map((e) => e.text)).toEqual(['hello'])
    __resetLogBusForTest() // 先摘掉接管(它会把 spy 还回去),再把真的 console.log 装回来
    console.log = before
  })

  it('按方法名分级、按前缀分类,正文里前缀被摘掉', () => {
    vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    installLogBus()
    say()
    const { entries } = listLogs()
    expect(entries.map((e) => [e.level, e.cat, e.sub])).toEqual([
      ['info', 'butler', 'scan'],
      ['warn', 'remote', undefined],
      ['error', '_', undefined] // 裸 Error 没有前缀 ⇒ 未分类,如实说
    ])
    expect(entries[0].text).toBe('judge took 3.2s')
    expect(entries[1].text).toBe('启动失败: EADDRINUSE')
    expect(entries[2].text).toContain('boom')
  })

  it('装两次不会把日志记成两份', () => {
    vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    installLogBus()
    installLogBus()
    console.log('[main] once')
    expect(listLogs().entries.filter((e) => e.text === 'once')).toHaveLength(1)
  })
})

describe('外部来源', () => {
  it('自己没带前缀的才套 fallback,带了的照原样归类', () => {
    installLogBus()
    noteExternalLog('error', 'ReferenceError: x is not defined', 'ui')
    noteExternalLog('info', '[remote] 从渲染层打的', 'ui')
    const { entries } = listLogs()
    expect(entries.map((e) => e.cat)).toEqual(['ui', 'remote'])
  })
})

describe('增量游标', () => {
  it('给了 since 只回更新的那些', () => {
    installLogBus()
    noteExternalLog('info', '[main] a', 'main')
    const first = listLogs()
    noteExternalLog('info', '[main] b', 'main')
    const next = listLogs({ since: first.latest })
    expect(next.entries.map((e) => e.text)).toEqual(['b'])
    expect(next.latest).toBe(first.latest + 1)
  })

  it('游标已经追平时回空,但 latest 照给(界面靠它续游标)', () => {
    installLogBus()
    noteExternalLog('info', '[main] a', 'main')
    const p = listLogs()
    expect(listLogs({ since: p.latest })).toMatchObject({ entries: [], latest: p.latest, truncated: false })
  })

  it('limit 截掉了头就必须说出来 ——「只显示最近 N 条」和「一共就这么多」长得一样', () => {
    installLogBus()
    for (let i = 0; i < 5; i++) noteExternalLog('info', `[main] ${i}`, 'main')
    const page = listLogs({ limit: 2 })
    expect(page.entries.map((e) => e.text)).toEqual(['3', '4']) // 留最新的
    expect(page.truncated).toBe(true)
    expect(listLogs({ limit: 50 }).truncated).toBe(false)
  })
})

describe('跨重启', () => {
  it('首次加载读盘 —— 上一次运行的日志还在', () => {
    installLogBus()
    noteExternalLog('info', '[main] 上一次运行留下的', 'main')
    __resetLogBusForTest() // ← 相当于重启进程:内存环没了,盘上那份还在
    installLogBus()
    expect(listLogs().entries.map((e) => e.text)).toEqual(['上一次运行留下的'])
  })

  it('序号接着盘上最后一条数,不从 0 重来', () => {
    installLogBus()
    for (let i = 0; i < 3; i++) noteExternalLog('info', `[main] ${i}`, 'main')
    const before = listLogs().latest
    __resetLogBusForTest()
    installLogBus()
    noteExternalLog('info', '[main] 重启之后的第一条', 'main')
    const after = listLogs()
    expect(after.latest).toBe(before + 1)
    // 拿着重启前的游标问,必须能拿到重启后那一条 —— 这正是序号回退时会丢掉的东西。
    expect(listLogs({ since: before }).entries.map((e) => e.text)).toEqual(['重启之后的第一条'])
  })

  // 这一条守的是日志页的默认行为:打开它第一眼该是"刚才发生了什么",而不是上一次运行的尾巴。
  it('scope=boot 只回这次启动之后的,上一次运行的不带进来', () => {
    installLogBus()
    noteExternalLog('info', '[main] 上一次运行的', 'main')
    __resetLogBusForTest() // ← 相当于重启
    installLogBus()
    noteExternalLog('info', '[main] 这次的第一条', 'main')
    const boot = listLogs({ scope: 'boot' })
    expect(boot.entries.map((e) => e.text)).toEqual(['这次的第一条'])
    // 同一时刻问全量,上一次那条必须还在 —— 「默认不看」不等于「弄丢了」。
    expect(listLogs({ scope: 'all' }).entries.map((e) => e.text)).toEqual(['上一次运行的', '这次的第一条'])
    // bootSeq 要真的落在两次运行的接缝上,界面才能拿它当判据。
    expect(boot.bootSeq).toBe(1)
    expect(boot.bootAt).toBeGreaterThan(0)
  })

  it('since 优先于 scope —— 跟随轮询不该被范围选择器影响', () => {
    installLogBus()
    noteExternalLog('info', '[main] a', 'main')
    const p = listLogs({ scope: 'boot' })
    noteExternalLog('info', '[main] b', 'main')
    expect(listLogs({ since: p.latest, scope: 'all' }).entries.map((e) => e.text)).toEqual(['b'])
  })

  it('盘上的坏行整行扔掉,不带崩其余的', () => {
    installLogBus()
    noteExternalLog('info', '[main] 好行', 'main')
    writeFileSync(logsFilePath(), '这不是 JSON\n{"seq":9,"ts":1}\n', { flag: 'a' })
    noteExternalLog('info', '[main] 又一条好行', 'main')
    expect(listLogs().entries.map((e) => e.text)).toEqual(['好行', '又一条好行'])
  })
})

describe('清空', () => {
  it('连滚存的 .1 一起删,且序号不回退', () => {
    installLogBus()
    noteExternalLog('info', '[main] a', 'main')
    writeFileSync(`${logsFilePath()}.1`, '{"seq":1,"ts":1,"level":"info","cat":"main","text":"老的"}\n')
    const before = listLogs().latest
    expect(clearLogs()).toEqual({ ok: true })
    expect(existsSync(logsFilePath())).toBe(false)
    expect(existsSync(`${logsFilePath()}.1`)).toBe(false)
    expect(listLogs().entries).toEqual([])
    // 序号继续往下数 —— 界面手上那个旧游标不能因为清空而把新行当旧行丢掉。
    noteExternalLog('info', '[main] 清空之后', 'main')
    expect(listLogs().latest).toBe(before + 1)
  })
})
