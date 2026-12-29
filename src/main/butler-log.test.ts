import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { BUTLER_RUN_ID } from '../shared/butler'

// ─────────────────────────────────────────────────────────────────────────────
// 秘书对话的权威日志 —— 折叠 / 接缝序号 / 落盘节奏 / 读回来的兜底。
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么值得单测:这份日志是「手机上看得见秘书历史」的唯一来源,而它的三种失效**全是静默的** ——
// 少折一类事件、接缝序号记错、读回来带着 `running: true`,界面上都不报错,只是显示成
// "她那一轮什么都没做" / "她现在说的话一个字都不出来" / "一颗永远脉冲的点"。本仓在
// "静默的空"上栽过三次,所以这几条各钉一个判据。
//
// 落盘走 store-file.ts 的原子写(tmp→fsync→rename),fs 桩**忠实模拟那条路径**而不是只桩
// writeFileSync —— 于是 `written` 只在 rename 那一刻收到内容,顺带把原子性也验了。
// (和 butler.test.ts 同一套桩,理由那儿写着。)

let diskState: unknown = null
const written: string[] = []
const fdPath = new Map<number, string>()
const scratch = new Map<string, string>()
let nextFd = 1
vi.mock('fs', () => ({
  mkdirSync: () => undefined,
  openSync: (p: string) => {
    const fd = nextFd++
    fdPath.set(fd, p)
    scratch.set(p, '')
    return fd
  },
  writeSync: (fd: number, data: string) => {
    scratch.set(fdPath.get(fd) ?? '', String(data))
    return String(data).length
  },
  fsyncSync: () => undefined,
  closeSync: () => undefined,
  renameSync: (from: string) => {
    written.push(scratch.get(from) ?? '')
    scratch.delete(from)
  },
  rmSync: () => undefined,
  existsSync: () => false,
  unlinkSync: () => undefined,
  copyFileSync: () => undefined,
  readFileSync: () => {
    if (diskState === null) throw new Error('ENOENT') // 首次启动:没有日志文件
    return JSON.stringify(diskState)
  }
}))
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/selena-test' }
}))

const { butlerHistory, noteButlerBroadcast, lastButlerSessionId, __resetButlerLogForTest } =
  await import('./butler-log')

/** 一条秘书广播。序号由调用方给 —— 生产里它来自 `fanout` 的事件环。 */
const say = (ev: Record<string, unknown>, seq: number): void =>
  noteButlerBroadcast('agent:event', { runId: BUTLER_RUN_ID, ...ev }, seq)

/** 把去抖窗口走完,拿到真正落盘的那份。没落盘就是 null。 */
function flushed(): { lines?: unknown; seq?: unknown } | null {
  vi.advanceTimersByTime(400)
  const last = written[written.length - 1]
  return last === undefined ? null : (JSON.parse(last) as { lines?: unknown; seq?: unknown })
}

beforeEach(() => {
  diskState = null
  written.length = 0
  scratch.clear()
  fdPath.clear()
  __resetButlerLogForTest()
  vi.useFakeTimers()
})
afterEach(() => {
  // ⚠️ **必须把去抖的那次写走完再切回真时钟。** `createWriter` 内部记着一个 `timer`,而
  //    `schedule()` 见它非空就直接返回(合并);切回真时钟只是丢掉待定的 fake timer、
  //    **不会**让它跑,于是那个 `timer` 永远留在非空 —— 之后**每一个**用例里的 schedule()
  //    都会被它吃掉,落盘那几条断言就成了空对空地绿着。(第一版就是这么挂的。)
  vi.advanceTimersByTime(400)
  vi.useRealTimers()
})

describe('只认秘书那一段', () => {
  it('别的 runId / 别的通道一条都不进日志', () => {
    noteButlerBroadcast('agent:event', { runId: 'tab-7', kind: 'assistant-text', text: '主对话说的' }, 1)
    noteButlerBroadcast('tasks:event', { runId: BUTLER_RUN_ID, kind: 'assistant-text', text: '别的通道' }, 2)
    // ★ 这条是**真的会踩**:秘书事件走的是 `agent:event`(和主对话同一个通道),只按通道认
    //   就会把整个主对话折进秘书的历史里。
    expect(butlerHistory()).toEqual({ lines: [], seq: 0 })
  })

  it('payload 不是对象 / 没有 runId ⇒ 安静放过,不崩', () => {
    noteButlerBroadcast('agent:event', null, 1)
    noteButlerBroadcast('agent:event', 'nonsense', 2)
    noteButlerBroadcast('agent:event', { kind: 'assistant-text', text: '没说是谁的' }, 3)
    expect(butlerHistory().lines).toEqual([])
  })
})

describe('折叠 + 接缝序号', () => {
  it('流式的几条 delta 由 assistant-text 定稿成一条,seq 记最后一条', () => {
    say({ kind: 'user', text: '今天有什么' }, 10)
    say({ kind: 'assistant-delta', text: '今天' }, 11)
    say({ kind: 'assistant-delta', text: '有三件事' }, 12)
    say({ kind: 'assistant-text', text: '今天有三件事' }, 13)
    const h = butlerHistory()
    expect(h.lines).toEqual([
      { who: 'me', text: '今天有什么' },
      { who: 'her', text: '今天有三件事' }
    ])
    // ★ 接缝:手机丢掉 `seq <= 13` 的实时事件。记错(比如记成第一条的 10)就会让 11~13
    //   被折第二遍 —— 屏幕上多出一句重复的话。
    expect(h.seq).toBe(13)
  })

  it('工具 start/done 折成同一张卡(不是两行),done 之后不再 running', () => {
    say({ kind: 'tool', toolUseId: 't1', tool: 'Bash', status: 'start', label: '跑一条命令', detail: 'ls -la' }, 20)
    say({ kind: 'tool', toolUseId: 't1', tool: 'Bash', status: 'done', label: '跑一条命令', output: 'a\nb' }, 21)
    const { lines, seq } = butlerHistory()
    expect(lines).toHaveLength(1)
    expect(lines[0]!.tool).toMatchObject({ id: 't1', name: 'Bash', command: 'ls -la', output: 'a\nb', running: false })
    expect(seq).toBe(21)
  })

  it('busy 不加行,但要推进 seq —— 它是一轮的收尾', () => {
    say({ kind: 'assistant-text', text: '好了' }, 30)
    say({ kind: 'busy', busy: false }, 31)
    const { lines, seq } = butlerHistory()
    expect(lines).toHaveLength(1)
    // ★ seq 必须跟到 31。停在 30 的话,那条 busy 会被手机当成"还没见过"再处理一遍 ——
    //   本身无害,但它说明接缝的语义(= 日志见过的最后一条)已经不成立了。
    expect(seq).toBe(31)
  })
})

describe('落盘节奏', () => {
  it('delta 不安排落盘 —— 一轮几百条,每条都写等于把文件写上百遍', () => {
    say({ kind: 'assistant-delta', text: '一' }, 40)
    say({ kind: 'assistant-delta', text: '二' }, 41)
    say({ kind: 'thinking-delta', text: '嗯' }, 42)
    expect(flushed()).toBeNull()
  })

  it('紧跟的那条非 delta 把 delta 折出来的东西一起带上盘', () => {
    say({ kind: 'assistant-delta', text: '半句' }, 50)
    say({ kind: 'busy', busy: false }, 51)
    const disk = flushed()
    // ★ 这一条钉的正是"跳过 delta 不会少存内容":那半句话是被 delta 折出来的,
    //   而它跟着下一条非 delta 事件一起落了盘。
    expect(disk?.lines).toEqual([{ who: 'her', text: '半句', live: true }])
    expect(disk?.seq).toBe(51)
  })
})

describe('读回来(盘上的东西一律 UNTRUSTED)', () => {
  it('认不出的行整行扔掉,不补默认值', () => {
    diskState = {
      version: 1,
      lines: [
        { who: 'her', text: '这条是好的' },
        { who: '外星人', text: '这条 who 不认识' },
        null,
        'nonsense',
        { text: '这条没有 who' },
        { who: 'tool', text: '', tool: { name: 'Bash' } }, // 缺 id ⇒ 永远画不完的脉冲
        { who: 'tool', text: '' }, // 工具行没了 tool 就是一行空白
        { who: 'todos', text: '', todos: [] } // 空清单会被读成"清单被清空了"
      ]
    }
    __resetButlerLogForTest()
    expect(butlerHistory().lines).toEqual([{ who: 'her', text: '这条是好的' }])
  })

  it('running 清成 false、live 不读回来 —— 那两个标记说的都是"此刻还在动"', () => {
    diskState = {
      version: 1,
      lines: [
        { who: 'her', text: '上一次运行的半句话', live: true },
        { who: 'tool', text: '', tool: { id: 't9', name: 'Bash', label: '跑命令', running: true } }
      ]
    }
    __resetButlerLogForTest()
    const lines = butlerHistory().lines
    // ★ live 留着的话,下一条 delta 会往这句话后面接着写 —— 把上一次运行的半句和这次的新话
    //   粘成一句。running 留着的话就是一颗永远脉冲的点,读作"她还在做这件事"。
    expect(lines[0]).toEqual({ who: 'her', text: '上一次运行的半句话' })
    expect(lines[1]!.tool!.running).toBe(false)
  })

  it('seq 一律清 0 —— 序号是进程内计数器,跨启动没有意义', () => {
    diskState = { version: 1, lines: [{ who: 'her', text: '上次说的' }], seq: 8000 }
    __resetButlerLogForTest()
    // ★ 这条是**最坏的那个失效**:留着 8000 的话,重启后环从 1 开始数,手机会把之后
    //   **每一条**实时事件都当成"已经在历史里"而丢掉 —— 表现是「历史看得见,但她现在
    //   说的话一个字都不出来」。
    expect(butlerHistory().seq).toBe(0)
    expect(butlerHistory().lines).toHaveLength(1)
  })

  it('文件不在(首次启动)⇒ 空历史,不报错', () => {
    diskState = null
    __resetButlerLogForTest()
    expect(butlerHistory()).toEqual({ lines: [], seq: 0 })
  })

  it('分隔线的 boundary 字段读得回来 —— 漏掉它是静默降级(线退化成一行状态字)', () => {
    diskState = { version: 1, lines: [{ who: 'meta', text: '新会话', boundary: 'new' }], seq: 0 }
    __resetButlerLogForTest()
    expect(butlerHistory().lines[0]).toEqual({ who: 'meta', text: '新会话', boundary: 'new' })
  })

  it('野 boundary 值不进来(它是个二选一的联合,不是自由文本)', () => {
    diskState = { version: 1, lines: [{ who: 'meta', text: 'x', boundary: '乱写的' }], seq: 0 }
    __resetButlerLogForTest()
    expect(butlerHistory().lines[0]).toEqual({ who: 'meta', text: 'x' })
  })
})

// ── 「继续」要接的那一段 ──────────────────────────────────────────────────────
//
// 和 `seq` 刚好相反:sessionId **跨进程有意义**(CLI 那边的记录以它为名活在磁盘上),所以
// 它必须读得回来 —— 清掉的话「继续」在重启后永远回一句"还没有可以接着说的那一段"。
describe('记住最近那一段会话', () => {
  it('从广播里接住 session 事件,并落盘', () => {
    say({ kind: 'session', sessionId: 'sess-abc' }, 1)
    expect(lastButlerSessionId()).toBe('sess-abc')
    expect((flushed() as { lastSessionId?: string }).lastSessionId).toBe('sess-abc')
  })

  it('重启之后还在(这一条正是「继续」在盘上的全部依据)', () => {
    diskState = { version: 1, lines: [], seq: 9, lastSessionId: 'sess-old' }
    __resetButlerLogForTest()
    expect(lastButlerSessionId()).toBe('sess-old')
  })

  it('从没说过话 ⇒ null,而不是空串', () => {
    diskState = null
    __resetButlerLogForTest()
    expect(lastButlerSessionId()).toBeNull()
  })
})
