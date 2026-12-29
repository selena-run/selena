import { describe, it, expect, beforeEach } from 'vitest'
import { listGitProc, noteGitProc, __resetGitProcForTest } from './git-proc-log'

const base = {
  channel: 'git:status',
  opId: 'op1',
  projectId: 'pA',
  cwd: '/tmp/repo',
  argv: ['status', '--porcelain=v2'],
  envKind: 'plain',
  timeoutMs: 10_000,
  ms: 12,
  code: 0 as number | null,
  signal: null as string | null,
  timedOut: false,
  bufferOverflow: false,
  stdout: '',
  stderr: ''
}
const note = (over: Partial<typeof base> & { stdin?: string } = {}): void => noteGitProc({ ...base, ...over })

beforeEach(() => __resetGitProcForTest())

describe('git-proc-log 的环', () => {
  it('记下来的就是真正跑的那条 —— argv 逐字、退出码、耗时、这次真用的上限', () => {
    note({ argv: ['push', '--force-with-lease', 'origin', 'main'], timeoutMs: 300_000, ms: 94_000, code: 0 })
    const [e] = listGitProc().entries
    expect(e.argv).toEqual(['push', '--force-with-lease', 'origin', 'main'])
    // ⚠️ 记的是**这次真用的**那个上限,不是 RUN_TIMEOUTS 里的常量:推送探到 pre-push 钩子时
    // 是 300s 不是 25s,而 classifyNet 已经为「两处各写一遍」栽过一次。
    expect(e.timeoutMs).toBe(300_000)
    expect(e.ms).toBe(94_000)
    expect(e.code).toBe(0)
  })

  it('seq 单调递增,latest 是下一次的游标', () => {
    note()
    note()
    note()
    const p = listGitProc()
    expect(p.entries.map((e) => e.seq)).toEqual([1, 2, 3])
    expect(p.latest).toBe(3)
  })

  it('since 增量:只回比游标新的', () => {
    note()
    note()
    const first = listGitProc()
    note()
    const inc = listGitProc({ since: first.latest })
    expect(inc.entries.map((e) => e.seq)).toEqual([3])
  })

  it('按 projectId 过滤 —— 四个常驻面板混在一条流里等于看不了', () => {
    note({ projectId: 'pA' })
    note({ projectId: 'pB' })
    note({ projectId: 'pA' })
    expect(listGitProc({ projectId: 'pA' }).entries).toHaveLength(2)
    expect(listGitProc({ projectId: 'pB' }).entries).toHaveLength(1)
  })

  // ★ 「只显示最近 N 条」和「一共就这么多」长得一模一样,而把后者读成前者是这里唯一会骗人
  // 的地方。契约逐字照抄 log-bus 的 LogPage.truncated。
  it('★ 被 limit 截了头必须说出来', () => {
    for (let i = 0; i < 10; i++) note()
    const p = listGitProc({ limit: 3 })
    expect(p.entries).toHaveLength(3)
    expect(p.truncated).toBe(true)
    expect(p.entries.map((e) => e.seq)).toEqual([8, 9, 10]) // 留的是**最近**的
    expect(listGitProc({ limit: 100 }).truncated).toBe(false)
  })

  it('条数上限:逐出最旧的', () => {
    for (let i = 0; i < 700; i++) note()
    const p = listGitProc({ limit: 2000 })
    expect(p.entries.length).toBeLessThanOrEqual(500)
    expect(p.latest).toBe(700) // 计数器不因逐出而回退
  })

  // ★ 只有条数上限挡不住。环里存的是**截断后**的头部,所以单条最大 ≈ 4K(stdout) + 4K(stderr)
  // + 8K(stdin) ≈ 16 KB —— 500 条全是那种就是常驻 8 MB。2 MB 那道闸会在 ~130 条时先响。
  //
  // ⚠️ 这条测试第一版是错的:拿 30 条 × 200 KB stdout 去撞,以为会触发 —— 但那 200 KB 在进环
  // 之前就被截成 4 KB 了,30 条总共才 126 KB。**是测试的假设错了,不是闸没生效**。记在这儿是
  // 因为下一个人很容易再犯:`sizeOf` 数的必须是"真正占的内存"(截断后),不是原始输出的长度。
  it('★ 字节上限独立生效:满头部的条目在远不到 500 条时就被逐出', () => {
    const head = 'x'.repeat(9000) // 比任何一个 *_HEAD 上限都长,保证每格都填满
    for (let i = 0; i < 300; i++) note({ stdout: head, stderr: head, stdin: head })
    const p = listGitProc({ limit: 2000 })
    expect(p.entries.length).toBeLessThan(300) // 字节闸先于条数闸响了
    expect(p.entries.length).toBeGreaterThan(0)
    expect(p.latest).toBe(300) // 计数器不因逐出而回退
  })
})

describe('正文只留头部,但字节数是完整的', () => {
  // ⚠️ 「输出有 3 MB 但我只给你看前 4 KB」和「输出就这么点」必须分得开。
  it('★ stdoutBytes 是完整长度,stdoutHead 是截断后的', () => {
    const huge = 'y'.repeat(50_000)
    note({ stdout: huge })
    const [e] = listGitProc().entries
    expect(e.stdoutBytes).toBe(50_000)
    expect(e.stdoutHead.length).toBeLessThan(50_000)
    expect(e.stdoutHead.length).toBeGreaterThan(0)
  })

  it('stdin 记下来了 —— 排查 hunk 暂存唯一有用的物证', () => {
    note({ channel: 'git:apply-selection', stdin: '@@ -1,3 +1,4 @@\n+added\n' })
    const [e] = listGitProc().entries
    expect(e.stdinHead).toContain('@@ -1,3 +1,4 @@')
    expect(e.stdinBytes).toBeGreaterThan(0)
  })

  it('没有 stdin 的命令不带那两格(而不是留一个空串占位)', () => {
    note()
    const [e] = listGitProc().entries
    expect(e.stdinBytes).toBeUndefined()
    expect(e.stdinHead).toBeUndefined()
  })
})

describe('脱敏接进来了', () => {
  it('argv 里的凭据不许原样落进环', () => {
    note({ argv: ['push', 'https://u:pw123456@h/x.git'] })
    const [e] = listGitProc().entries
    expect(JSON.stringify(e)).not.toContain('pw123456')
    expect(e.redacted).toBe(true)
  })

  it('stderr 里 git 回显的 URL 同样要抹', () => {
    note({ code: 128, stderr: "fatal: unable to access 'https://u:ghp_aaaaaaaaaaaaaaaaaaaa@github.com/o/r/'" })
    const [e] = listGitProc().entries
    expect(e.stderrHead).not.toContain('ghp_aaaaaaaaaaaaaaaaaaaa')
    expect(e.redacted).toBe(true)
  })

  it('干净的命令不置 redacted', () => {
    note()
    expect(listGitProc().entries[0].redacted).toBe(false)
  })

  // 本地路径正是要给他看的东西(纪律②:给命令、路径、行号)。
  it('cwd 不脱敏', () => {
    note({ cwd: '/Users/zhangsan/workspace/selena' })
    expect(listGitProc().entries[0].cwd).toBe('/Users/zhangsan/workspace/selena')
  })
})

describe('永不抛', () => {
  it('喂进畸形数据也不炸 —— 日志器不该有能力让它记录的操作失败', () => {
    expect(() =>
      noteGitProc({ ...base, argv: null as unknown as string[], stdout: null as unknown as string })
    ).not.toThrow()
  })
})
