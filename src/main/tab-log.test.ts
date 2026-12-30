import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { dirname, basename, join } from 'path'
import { BUTLER_RUN_ID } from '../shared/butler'
import { MAX_LINE } from '../shared/chat-lines'

// ─────────────────────────────────────────────────────────────────────────────
// 主对话权威日志(按 tabId 一文件)—— 分桶 / 落盘节奏 / 两个坑的防线 / GC。
// ─────────────────────────────────────────────────────────────────────────────
//
// 和 butler-log.test.ts 同一套理由、同一套桩(忠实模拟 store-file.ts 的原子写路径,而不是
// 只桩 writeFileSync),但磁盘是**按路径分文件**的 Map,不是单个 `diskState` —— 这份日志
// 一个 tabId 一个文件,GC/撞号两条坑都要能摆出"目录里有好几个文件"的场面才测得出来。

const USER_DATA = '/tmp/selena-test'

const disk = new Map<string, string>() // 真实路径 -> 落盘内容(rename 之后才有)
const scratch = new Map<string, string>() // tmp 路径 -> 正在写的内容
const fdPath = new Map<number, string>()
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
  renameSync: (from: string, to: string) => {
    disk.set(to, scratch.get(from) ?? '')
    scratch.delete(from)
  },
  rmSync: () => undefined,
  existsSync: (p: string) => disk.has(p),
  unlinkSync: (p: string) => {
    disk.delete(p)
  },
  copyFileSync: () => undefined,
  readFileSync: (p: string) => {
    if (!disk.has(p)) throw new Error('ENOENT')
    return disk.get(p)
  },
  readdirSync: (d: string) =>
    [...disk.keys()].filter((p) => dirname(p) === d).map((p) => basename(p)),
  // 落盘走异步档(tab-log.ts 的 writerFor):写和 fsync 在这儿,rename 仍是上面那个同步的。
  promises: {
    mkdir: async () => undefined,
    open: async (p: string) => ({
      writeFile: async (data: string) => void scratch.set(p, String(data)),
      sync: async () => undefined,
      close: async () => undefined
    })
  }
}))
vi.mock('electron', () => ({
  app: { getPath: () => USER_DATA }
}))

const { noteTabBroadcast, seedTabLog, tabLog, syncTabLogs, __resetTabLogForTest, LOG_MAX_LINES } = await import('./tab-log')
const { COLD_DIR, COLD_VERSION, coldFileName, __resetTabColdForTest } = await import('./tab-cold')

function path(tabId: string): string {
  const safe = tabId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)
  return join(USER_DATA, 'chat-logs', `${safe}.json`)
}

/** 一条主对话广播。序号由调用方给 —— 生产里它来自 `fanout` 的事件环。 */
const say = (tabId: string, ev: Record<string, unknown>, seq: number): void =>
  noteTabBroadcast('agent:event', { runId: tabId, ...ev }, seq)

/** 把去抖窗口走完,拿某个 tab 真正落盘的那份。没落盘就是 null。 */
async function flushed(tabId: string): Promise<Record<'lines' | 'seq' | 'coldLen' | 'maxLine', unknown> | null> {
  await vi.advanceTimersByTimeAsync(400)
  const raw = disk.get(path(tabId))
  return raw === undefined ? null : JSON.parse(raw)
}

beforeEach(() => {
  disk.clear()
  scratch.clear()
  fdPath.clear()
  __resetTabLogForTest()
  __resetTabColdForTest()
  vi.useFakeTimers()
})
afterEach(() => {
  // 理由同 butler-log.test.ts:不把待定的去抖写走完,`timer` 会一直非空,吃掉之后每个用例的
  // schedule()。
  vi.advanceTimersByTime(400)
  vi.useRealTimers()
})

describe('seedTabLog:刚接回来的历史会话先垫上旧内容', () => {
  it('★ 当场读得到、落得了盘(coldLen 0),后面的广播接在它后头', async () => {
    seedTabLog('tab-r-1', [{ who: 'me', text: '上周那句' }] as never)
    expect(tabLog('tab-r-1')).toMatchObject({ lines: [{ who: 'me', text: '上周那句' }], coldLen: 0 })
    say('tab-r-1', { kind: 'user', text: '接着说' }, 7)
    const got = await flushed('tab-r-1')
    expect((got!.lines as Array<{ text: string }>).map((l) => l.text)).toEqual(['上周那句', '接着说'])
    expect(got).toMatchObject({ seq: 7, coldLen: 0 })
  })

  it('只留最后 LOG_MAX_LINES 行', () => {
    seedTabLog('tab-r-1', Array.from({ length: LOG_MAX_LINES + 5 }, (_, i) => ({ who: 'me', text: String(i) })) as never)
    const { lines } = tabLog('tab-r-1')!
    expect(lines).toHaveLength(LOG_MAX_LINES)
    expect(lines[0]!.text).toBe('5')
  })
})

describe('按 tabId 分桶', () => {
  it('两个 tab 的广播各进各的桶,互不混', () => {
    say('tab-1', { kind: 'assistant-text', text: '第一条对话' }, 1)
    say('tab-2', { kind: 'assistant-text', text: '第二条对话' }, 2)
    expect(tabLog('tab-1')?.lines).toEqual([{ who: 'her', text: '第一条对话' }])
    expect(tabLog('tab-2')?.lines).toEqual([{ who: 'her', text: '第二条对话' }])
  })

  it('秘书的 runId 一条都不进来 —— 她那半边已经有 butler-log.ts 管', () => {
    noteTabBroadcast('agent:event', { runId: BUTLER_RUN_ID, kind: 'assistant-text', text: '助理说的' }, 1)
    expect(tabLog(BUTLER_RUN_ID)).toBeNull()
  })

  it('别的通道 / 没有 runId / payload 不是对象 ⇒ 安静放过,不崩', () => {
    noteTabBroadcast('tasks:event', { runId: 'tab-1', kind: 'assistant-text', text: 'x' }, 1)
    noteTabBroadcast('agent:event', null, 2)
    noteTabBroadcast('agent:event', 'nonsense', 3)
    noteTabBroadcast('agent:event', { kind: 'assistant-text', text: '没说是谁的' }, 4)
    expect(tabLog('tab-1')).toBeNull()
  })

  it('从没广播过的 tabId ⇒ null,不是一个空壳', () => {
    // ★ 这条钉的是"空壳"和"不存在"必须分得开:前者会被 openChat 读成"这段对话确实没有
    //   历史",从而放弃走更贵但更对的 fallback 路径。
    expect(tabLog('tab-从没出现过')).toBeNull()
  })
})

describe('接缝序号', () => {
  it('一轮里最后一条的 seq 是接缝', () => {
    say('tab-1', { kind: 'user', text: '在吗' }, 10)
    say('tab-1', { kind: 'assistant-delta', text: '在' }, 11)
    say('tab-1', { kind: 'assistant-text', text: '在的' }, 12)
    expect(tabLog('tab-1')?.seq).toBe(12)
  })

  it('busy 不加行但推进 seq', () => {
    say('tab-1', { kind: 'assistant-text', text: '好了' }, 20)
    say('tab-1', { kind: 'busy', busy: false }, 21)
    const t = tabLog('tab-1')
    expect(t?.lines).toHaveLength(1)
    expect(t?.seq).toBe(21)
  })
})

describe('落盘节奏', () => {
  it('delta 不安排落盘', async () => {
    say('tab-1', { kind: 'assistant-delta', text: '一' }, 1)
    say('tab-1', { kind: 'thinking-delta', text: '嗯' }, 2)
    expect((await flushed('tab-1'))).toBeNull()
  })

  it('紧跟的非 delta 把 delta 折出来的半句一起带上盘', async () => {
    say('tab-1', { kind: 'assistant-delta', text: '半句' }, 1)
    say('tab-1', { kind: 'busy', busy: false }, 2)
    const disked = await flushed('tab-1')
    expect(disked?.lines).toEqual([{ who: 'her', text: '半句', live: true }])
    expect(disked?.seq).toBe(2)
  })
})

describe('坑①:tabId 不是安全的文件名', () => {
  it('不安全字符被消毒成文件名,但原文存进 Persisted.tabId', async () => {
    say('../../etc/evil', { kind: 'assistant-text', text: '企图跑到 userData 外面' }, 1)
    const disked = await flushed('../../etc/evil')
    // ★ 这条钉路径穿越:如果消毒失败,这个断言会在错误的路径上落空(文件写到了别处)。
    expect(disked?.lines).toEqual([{ who: 'her', text: '企图跑到 userData 外面' }])
  })

  it('盘上那份 tabId 对不上请求的 tabId(消毒撞号)⇒ 当没有,不试图修复', () => {
    // 两个不同的原文 tabId 被消毒成同一个文件名 —— 手工摆一份"属于别人"的内容在那个路径上。
    disk.set(path('tab-X'), JSON.stringify({ version: 1, tabId: '别人的 tabId', lines: [{ who: 'her', text: '别人的话' }], seq: 5 }))
    expect(tabLog('tab-X')).toBeNull()
    // 这个 tabId 自己广播一条之后,应该是全新的桶,不是接着"别人的话"后面写。
    say('tab-X', { kind: 'assistant-text', text: '我自己的话' }, 1)
    expect(tabLog('tab-X')?.lines).toEqual([{ who: 'her', text: '我自己的话' }])
  })
})

describe('读回来(盘上的东西一律 UNTRUSTED)', () => {
  it('seq 一律清 0,行用共用的 coerceLines 兜底', () => {
    disk.set(path('tab-1'), JSON.stringify({ version: 1, tabId: 'tab-1', lines: [{ who: 'her', text: '上次说的' }], seq: 8000 }))
    // 还没被广播碰过(典型:刚重启)也直接读盘 —— seq 清 0。
    expect(tabLog('tab-1')).toEqual({ lines: [{ who: 'her', text: '上次说的' }], seq: 0, coldLen: 0 })
    // 之后的广播接着往同一个桶里写。
    say('tab-1', { kind: 'busy', busy: false }, 1)
    expect(tabLog('tab-1')).toEqual({ lines: [{ who: 'her', text: '上次说的' }], seq: 1, coldLen: 0 })
  })

  it('重启后第一次打开:盘上有、没有任何广播碰过 ⇒ 照样给日志,不退回冷底稿', () => {
    disk.set(path('tab-r-cold'), JSON.stringify({ version: 1, tabId: 'tab-r-cold', lines: [{ who: 'me', text: '没窗口时说的' }], seq: 42, coldLen: 0, maxLine: MAX_LINE }))
    expect(tabLog('tab-r-cold')?.lines).toEqual([{ who: 'me', text: '没窗口时说的' }])
  })

  it('盘上没有 ⇒ null(空桶不算确认)', () => {
    expect(tabLog('tab-nowhere')).toBeNull()
    expect(tabLog('tab-nowhere')).toBeNull()
  })
})

describe('坑②:tabId 被重复发放 + GC', () => {
  it('syncTabLogs 只给已经加载过的桶记 coldLen,不为没碰过的 tab 现造文件', async () => {
    say('tab-1', { kind: 'assistant-text', text: 'x' }, 1)
    await vi.advanceTimersByTimeAsync(400)
    const lens: Record<string, number> = { 'tab-1': 3, 'tab-2': 2 } // tab-2 从没广播过
    const asked: string[] = []
    syncTabLogs(['tab-1', 'tab-2'], (id) => (asked.push(id), lens[id]!), new Set())
    await vi.advanceTimersByTimeAsync(400)
    expect((await flushed('tab-1'))?.coldLen).toBe(3)
    expect(disk.has(path('tab-2'))).toBe(false)
    // 冷底稿长度只问确认过的桶 —— coldLen 在生产里是读 tab-cold/ 的文件,别为没人看的 tab 白读
    expect(asked).toEqual(['tab-1'])
  })

  it('GC 删掉目录里有、tabs[] 里已经没有的文件', async () => {
    say('tab-1', { kind: 'assistant-text', text: 'x' }, 1)
    say('tab-2', { kind: 'assistant-text', text: 'y' }, 2)
    await vi.advanceTimersByTimeAsync(400)
    expect(disk.has(path('tab-1'))).toBe(true)
    expect(disk.has(path('tab-2'))).toBe(true)

    // tab-2 已经从 tabs[] 里消失(关掉了)。
    syncTabLogs(['tab-1'], () => 0, new Set())

    expect(disk.has(path('tab-1'))).toBe(true)
    expect(disk.has(path('tab-2'))).toBe(false)
    // 内存里对应的桶也清掉了 —— 之后哪怕 tabId 被复用,也不会接着旧内容写。
    expect(tabLog('tab-2')).toBeNull()
  })

  it('GC 不删"刚开出来、渲染层还没落盘"的那批(pendingIds)', async () => {
    say('tab-r-abc', { kind: 'assistant-text', text: '手机刚开的' }, 1)
    await vi.advanceTimersByTimeAsync(400)
    expect(disk.has(path('tab-r-abc'))).toBe(true)

    // ★ 这条钉的正是"删了就是当场丢数据":tabs[] 里还没有它,但它在 pendingIds 里。
    syncTabLogs([], () => 0, new Set(['tab-r-abc']))

    expect(disk.has(path('tab-r-abc'))).toBe(true)
    expect(tabLog('tab-r-abc')?.lines).toEqual([{ who: 'her', text: '手机刚开的' }])
  })

  it('GC 会作废还没写的那次,不会让文件在删除之后被定时器复活', async () => {
    say('tab-1', { kind: 'assistant-text', text: '还没落盘的内容' }, 1)
    // 故意不推进计时器:这一条此刻还在去抖窗口里,`disk` 上还没有它。
    syncTabLogs([], () => 0, new Set())
    // 走完原本该落盘的那个窗口 —— 如果 GC 没先作废写手就清表,这里会让文件重新出现。
    await vi.advanceTimersByTimeAsync(400)
    expect(disk.has(path('tab-1'))).toBe(false)
  })
})

describe('落盘不堵主线程', () => {
  it('写到一半 tab 被关掉:在途那次落地时不把文件写回来', async () => {
    say('tab-1', { kind: 'assistant-text', text: 'x' }, 1)
    vi.advanceTimersByTime(250) // 同步推:去抖到点、异步写已经发出去,但还没落地
    expect(disk.has(path('tab-1')), '走异步档的话此刻还没 rename').toBe(false)
    syncTabLogs([], () => 0, new Set())
    await vi.advanceTimersByTimeAsync(400)
    expect(disk.has(path('tab-1'))).toBe(false)
  })
})

describe('容量上限', () => {
  // ★ 2026-10-21 排查的真 bug:`noteTabBroadcast` 之前调的是 `pushEvent(bucket.lines, ev)`,
  //   不传第三个参数,于是 `pushEvent` 内部的 `trim()` 一直按 `MAX_LINES`(800)砍,
  //   `LOG_MAX_LINES`(2000)从来没生效过——`openChat` 算出来的 cursor 因此永远是 0,
  //   手机上"加载更早记录"对任何超过 800 行的会话都是死的。这条钉住"能撑到 2000",
  //   防止这个上限又被悄悄焊回 800。
  it('权威日志能撑到 LOG_MAX_LINES(2000),不会在 MAX_LINES(800)就被砍', () => {
    for (let i = 0; i < LOG_MAX_LINES + 50; i++) {
      say('tab-1', { kind: 'user', text: `第${i}句` }, i + 1)
    }
    const lines = tabLog('tab-1')?.lines
    expect(lines).toHaveLength(LOG_MAX_LINES)
    expect(lines?.[lines.length - 1]).toEqual({ who: 'me', text: `第${LOG_MAX_LINES + 49}句` })
  })
})

describe('坑③:盘上的行是写盘那一刻的 MAX_LINE 切出来的', () => {
  // ★ 2026-10-22 的真 bug(用户拍了三次截图才定位)。`MAX_LINE` 从 4000 抬到 16000 之后,
  //   手机上那条消息**一个字都没变** —— 因为封顶发生在写进这个文件**之前**,多出来的字
  //   根本不在盘上。抬高常量只对之后新折的行有用,存量要靠从冷底稿重折。
  //
  //   这一组刻意**不 mock `./store`**:种一份真的 selena-state.json 到同一个桩磁盘上,
  //   走真的 `loadState()`。mock 掉那层的话,"重折"这条分支会在一个永远拿不到冷底稿的
  //   世界里绿着。

  const statePath = join(USER_DATA, 'selena-state.json')
  /** 旧上限 4000 砍得掉、新上限 16000 砍不掉 —— 夹在两个值中间才测得出区别。 */
  const long = '甲'.repeat(6000)

  /** 冷底稿(渲染层的 `ChatItem[]`,留的是原文):state 里登记这个 tab,log 放 tab-cold/ 它自己那份。 */
  const seedCold = (tabId: string, log: unknown[]): void => {
    disk.set(statePath, JSON.stringify({ tabs: [{ id: tabId }] }))
    disk.set(join(USER_DATA, COLD_DIR, coldFileName(tabId)), JSON.stringify({ v: COLD_VERSION, tabId, log }))
  }

  /** 盘上一份**老版本写的**日志 —— 认得出它的唯一标志就是没有 `maxLine` 字段。 */
  const seedDiskLog = (tabId: string, lines: unknown[], extra: Record<string, unknown> = {}): void => {
    disk.set(path(tabId), JSON.stringify({ version: 1, tabId, lines, seq: 7, coldLen: 1, ...extra }))
  }

  it('没有 maxLine 字段 ⇒ 整个作废,从冷底稿按新上限重折', () => {
    seedCold('tab-9', [{ kind: 'assistant', text: long }])
    seedDiskLog('tab-9', [{ who: 'her', text: long.slice(0, 4000) }]) // 旧上限切剩的那份
    say('tab-9', { kind: 'assistant-text', text: '后来又说的' }, 8)

    const lines = tabLog('tab-9')?.lines
    // 被 4000 切掉的那 2000 字回来了 —— 这就是用户截图里"表格后面什么都没有"的那一段。
    expect(lines?.[0]).toEqual({ who: 'her', text: long })
    expect(lines?.[1]).toEqual({ who: 'her', text: '后来又说的' })
  })

  it('重折之后会把 maxLine 落盘,不会每次加载都重折一遍', async () => {
    seedCold('tab-9', [{ kind: 'assistant', text: long }])
    seedDiskLog('tab-9', [{ who: 'her', text: long.slice(0, 4000) }])
    say('tab-9', { kind: 'assistant-text', text: '后来又说的' }, 8)

    expect((await flushed('tab-9'))?.['maxLine']).toBe(MAX_LINE)
  })

  it('maxLine 和当前一致 ⇒ 原样用,不去碰冷底稿', () => {
    // 冷底稿故意放一句**不一样**的话:真去重折了,这条断言会当场红。
    seedCold('tab-9', [{ kind: 'assistant', text: '冷底稿里是另一句' }])
    seedDiskLog('tab-9', [{ who: 'her', text: '盘上这句' }], { maxLine: MAX_LINE })
    say('tab-9', { kind: 'assistant-text', text: '后来又说的' }, 8)

    expect(tabLog('tab-9')?.lines[0]).toEqual({ who: 'her', text: '盘上这句' })
  })

  it('冷底稿里已经没有这条 tab ⇒ 留着盘上那份残的,不清空', () => {
    disk.set(statePath, JSON.stringify({ tabs: [] }))
    seedDiskLog('tab-9', [{ who: 'her', text: '残缺,但总比空的强' }])
    say('tab-9', { kind: 'assistant-text', text: '后来又说的' }, 8)

    expect(tabLog('tab-9')?.lines[0]).toEqual({ who: 'her', text: '残缺,但总比空的强' })
  })
})
