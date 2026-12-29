// 「什么时候该打扰他」这件事的全部证据。
//
// 这个文件守的不是"推送能不能发出去"(那在 web-push.test.ts / push-notify.test.ts),而是
// **一条不该发的推送有没有被拦住**。两个方向的代价严重不对称,所以用例是照着代价排的:
//
//   · 少推一条 → agent 多卡一会儿。那张卡没有期限、不会自己作废,他回工位就看见了。
//   · 多推一条 → 他手机在会议里响了一声,而屏幕上那张卡他两秒前刚点掉。**误响是要还的**:
//     响过几次没用的,他就再也不看这个通知了 —— 那时整个功能一起失效,而且没有任何报错。
//
// 所以下面每一道闸都单独一支,而且刻意各写成"反过来会怎样":
//   ①「他就在电脑前」不推        —— 漏了它就是天天在他眼皮底下响
//   ②「锁屏立刻算他不在」        —— 漏了它就要再等满 90 秒(⌃⌘Q 那一下把 idle 清成 0 了)
//   ③「远程服务没跑」不推        —— 漏了它就是一条点开显示"还没连上"的骗人通知
//   ④「后台模式」一条不发        —— 漏了它就是**跑一次 e2e 他真手机响一串**
//   ⑤「最多推一次」              —— 漏了它就是连着响好几声(notifyPhones 走网络,一跳没回来)

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
// 刻意用真的 cardLink 来对断言,而不是抄一个 `'./#card=r1'` 字面量 —— 抄一份就等于在测试里
// 又实现了一遍那个格式,格式改了两边一起改、这条断言就永远是绿的。
import { cardLink } from '../shared/card-link'

/** powerMonitor 的桩状态。函数体里才读 ⇒ vi.mock 的工厂先跑也没关系。 */
const power = { idle: 0, state: 'active' as string, throwing: false }
/** 「手机远程」在不在跑。 */
let running = true
/** 真推出去的那些。 */
let pushed: Array<{ title: string; body: string; tag?: string; url?: string }> = []
/** notifyPhones 该怎么回。 */
let reply: { sent: number; gone: number; failed: Array<{ deviceId: string; status: number; body: string }>; noSubscribers: boolean; unavailable: boolean } = {
  sent: 1,
  gone: 0,
  failed: [],
  noSubscribers: false,
  unavailable: false
}
let notifyThrows = false
/** app.isPackaged —— notify.ts 的静默判据要用。 */
const st = { packaged: false }

vi.mock('electron', () => ({
  app: {
    get isPackaged(): boolean {
      return st.packaged
    }
  },
  // notify.ts 顶层就 import 它;这些用例一条也不走 systemNotify,所以只要存在就够。
  Notification: Object.assign(class {}, { isSupported: (): boolean => true }),
  powerMonitor: {
    getSystemIdleTime: (): number => {
      if (power.throwing) throw new Error('powerMonitor 用不了')
      return power.idle
    },
    getSystemIdleState: (): string => power.state
  }
}))

vi.mock('./phone-ipc', () => ({
  remoteServerRunning: (): boolean => running
}))

vi.mock('./push-notify', () => ({
  notifyPhones: (n: { title: string; body: string; tag?: string; url?: string }) => {
    if (notifyThrows) return Promise.reject(new Error('网络炸了'))
    pushed.push(n)
    return Promise.resolve(reply)
  },
  describeNotifyResult: (): string => '(说明)'
}))

const { presenceFrom, noticeFor, watchStuck, AWAY_IDLE_S, POLL_MS, STUCK_TAG } = await import('./push-stuck')

/** 一张典型的权限卡(字段照 PermissionRequest)。 */
const CARD = {
  runId: 'r1',
  requestId: 'r1:perm:abc',
  tool: 'Bash',
  title: '安装依赖',
  summary: '会按下面这条命令装依赖,可能要几十秒,并会改动 lockfile。',
  danger: 'normal',
  technical: 'npm install',
  allowAlways: true
}

/** 一次提问(字段照 AgentQuestion)。 */
const ASK = {
  runId: 'r1',
  requestId: 'r1:ask:abc',
  questions: [
    { question: '这两个库你想用哪个?', header: '选库', multiSelect: false, options: [] },
    { question: '要不要顺手加测试?', header: '测试', multiSelect: false, options: [] }
  ]
}

/** 把他挪到"不在电脑前"。 */
function goAway(): void {
  power.idle = AWAY_IDLE_S
}

beforeEach(() => {
  vi.useFakeTimers()
  power.idle = 0
  power.state = 'active'
  power.throwing = false
  running = true
  pushed = []
  notifyThrows = false
  reply = { sent: 1, gone: 0, failed: [], noSubscribers: false, unavailable: false }
  st.packaged = false
  delete process.env['SELENA_BACKGROUND']
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// ── ①② 他在不在 ──────────────────────────────────────────────────────────────────

describe('presenceFrom', () => {
  it('刚碰过键鼠 ⇒ 他在', () => {
    expect(presenceFrom(0, 'active')).toBe('here')
    expect(presenceFrom(AWAY_IDLE_S - 1, 'active')).toBe('here')
  })

  it('闲到阈值 ⇒ 他不在(边界含等号)', () => {
    expect(presenceFrom(AWAY_IDLE_S, 'active')).toBe('away')
    expect(presenceFrom(3600, 'active')).toBe('away')
  })

  // ★★ ②:⌃⌘Q 锁屏的那一下**本身是一次键盘输入**,idle 被清成 0。只看 idle 的话他锁屏
  //    走人之后还要再等满 90 秒 —— 而锁屏是这条路上唯一"确定"的他不在。
  it('锁屏 ⇒ 立刻算他不在,哪怕 idle 是 0', () => {
    expect(presenceFrom(0, 'locked')).toBe('away')
  })

  it('拿不准的状态回落到 idle 上判(不因为一个没见过的字符串就乱推)', () => {
    expect(presenceFrom(0, 'unknown')).toBe('here')
    expect(presenceFrom(AWAY_IDLE_S, 'unknown')).toBe('away')
  })
})

// ── 文案 ─────────────────────────────────────────────────────────────────────────

describe('noticeFor', () => {
  it('权限卡:说清是"要你放行",正文用卡上那句大白话', () => {
    const n = noticeFor('perm', CARD)
    expect(n?.title).toBe('要你放行:安装依赖')
    expect(n?.body).toContain('装依赖')
  })

  // ★★ 这一条是整条链的**最后一跳**:通知必须带着"是哪段对话",否则他点进去停在上次那一屏,
  //    卡在队列里静静排着(手机上卡只在它自己那段的详情页里弹)—— 表现是"点了通知没反应"。
  //    格式本身由 shared/card-link.test.ts 钉住,这里只钉"有没有带上"。
  it('去处指向那段对话,不是 app 首页', () => {
    expect(noticeFor('perm', CARD)?.url).toBe(cardLink('r1'))
    expect(noticeFor('ask', ASK)?.url).toBe(cardLink('r1'))
  })

  it('连 runId 都没有 ⇒ 退回"只打开 app",而不是拼出一个坏地址', () => {
    const { runId: _drop, ...noRun } = CARD
    expect(noticeFor('perm', noRun)?.url).toBe('./')
  })

  // ★ 「难撤销」是这条通知里唯一会改变他行为的信息(现在就掏手机,还是回工位再说)。
  it('难撤销那档要在标题里说出来', () => {
    const n = noticeFor('perm', { ...CARD, title: '推送到远端', danger: 'irreversible' })
    expect(n?.title).toBe('要你放行(难撤销):推送到远端')
  })

  it('提问:正文是第一句问题,而且把总条数说出来(免得他以为点开只答一下)', () => {
    const n = noticeFor('ask', ASK)
    expect(n?.title).toBe('她想问你一句')
    expect(n?.body).toBe('这两个库你想用哪个?(共 2 个问题)')
  })

  it('只有一句就别报条数', () => {
    expect(noticeFor('ask', { ...ASK, questions: [ASK.questions[0]] })?.body).toBe('这两个库你想用哪个?')
  })

  // ★ 同 tag ⇒ 通知中心里互相顶掉。她一轮里问三次,他手机上只该有最新那一条。
  it('两种卡共用一个 tag —— 堆叠三条"她在等你"没有意义', () => {
    expect(noticeFor('perm', CARD)?.tag).toBe(STUCK_TAG)
    expect(noticeFor('ask', ASK)?.tag).toBe(STUCK_TAG)
  })

  // ★ 形状认不出就一条都不推。这两个 payload 是主进程自己造的,但它们的类型将来会变,
  //   而"字段没了就推一条 undefined"是那种能一路发到他锁屏上的失效。
  it('形状不对一律回 null(不推一条读不懂的通知)', () => {
    expect(noticeFor('perm', null)).toBeNull()
    expect(noticeFor('perm', 'nope')).toBeNull()
    expect(noticeFor('perm', { ...CARD, title: '   ' })).toBeNull()
    expect(noticeFor('ask', { ...ASK, questions: [] })).toBeNull()
    expect(noticeFor('ask', { ...ASK, questions: [{ header: '没有问题正文' }] })).toBeNull()
  })

  it('过长的文案掐短(通知本来就会被截,只是别让 payload 白白变大)', () => {
    const body = noticeFor('perm', { ...CARD, summary: '很长'.repeat(400) })?.body ?? ''
    expect(body).not.toBe('') // 别让"回了 null"也算通过 —— 那时下面两条恒真
    expect(body.length).toBeLessThanOrEqual(160)
    expect(body.endsWith('…')).toBe(true)
  })
})

// ── watchStuck:真正决定响不响 ────────────────────────────────────────────────────

describe('watchStuck', () => {
  // ★★ ①:漏了这条就是天天在他眼皮底下响 —— 桌面上那张卡已经怼在他脸上了。
  it('① 他就在电脑前 ⇒ 一条都不推,等多久都不推', async () => {
    watchStuck('perm', CARD)
    await vi.advanceTimersByTimeAsync(POLL_MS * 20)
    expect(pushed).toEqual([])
  })

  it('他不在 + 服务在跑 ⇒ 推一条', async () => {
    watchStuck('perm', CARD)
    goAway()
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(pushed).toHaveLength(1)
    expect(pushed[0].title).toBe('要你放行:安装依赖')
  })

  // ★ 起哨的那一刻他还在,后来才走 —— 这才是真实场景(卡弹出来他瞄了一眼,然后被叫去开会)。
  it('起哨时他在、之后走了 ⇒ 照样推得到', async () => {
    watchStuck('perm', CARD)
    await vi.advanceTimersByTimeAsync(POLL_MS * 3)
    expect(pushed).toEqual([])
    power.state = 'locked'
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(pushed).toHaveLength(1)
  })

  // ★★ ⑤:notifyPhones 要走网络(一台手机连不上时会等到超时),一跳没回来下一跳就又进来了。
  //    表现是他连着响好几声 —— 而这正是"误响"里最伤的一种。
  it('⑤ 最多推一次,之后再跳多少次都不再推', async () => {
    watchStuck('perm', CARD)
    goAway()
    await vi.advanceTimersByTimeAsync(POLL_MS * 30)
    expect(pushed).toHaveLength(1)
  })

  it('卡答掉了(撤哨)⇒ 之后一条都不推', async () => {
    const unwatch = watchStuck('perm', CARD)
    unwatch()
    goAway()
    await vi.advanceTimersByTimeAsync(POLL_MS * 10)
    expect(pushed).toEqual([])
  })

  it('撤哨之后连定时器都不该留(卡早就没了)', () => {
    const unwatch = watchStuck('perm', CARD)
    expect(vi.getTimerCount()).toBe(1)
    unwatch()
    expect(vi.getTimerCount()).toBe(0)
    unwatch() // 撤两次也不该炸(finish 只走一次,但别让它成为一条必须记住的规矩)
  })

  // ★★ ④:这条防的是最尴尬的失效 —— 跑一次 e2e,他真手机响一串。和桌面横幅共用同一道闸,
  //    刻意的:"跑测试会不会打扰我"这个问题应该只有一个答案。
  it('④ 后台模式(e2e)⇒ 一条不推,而且连定时器都不起', async () => {
    process.env['SELENA_BACKGROUND'] = '1'
    watchStuck('perm', CARD)
    expect(vi.getTimerCount()).toBe(0)
    goAway()
    await vi.advanceTimersByTimeAsync(POLL_MS * 10)
    expect(pushed).toEqual([])
  })

  // ★ 而打包后的正式版**永远走不到静默分支** —— 和 notify.ts 那条同一个道理:
  //   环境变量以任何方式漏进用户机器,都不该让他的推送静默消失。
  it('打包后的正式版:就算带着那个环境变量,也照常推', async () => {
    process.env['SELENA_BACKGROUND'] = '1'
    st.packaged = true
    watchStuck('perm', CARD)
    goAway()
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(pushed).toHaveLength(1)
  })

  // ★★ ③:默认 pauseOnLock:true ⇒ 锁屏就停服务。那时推过去他点开只会看到"还没连上",
  //    而一条骗人的通知比没有通知更糟。
  it('③ 远程服务没在跑 ⇒ 不推,而且日志里要说清为什么', async () => {
    running = false
    watchStuck('perm', CARD)
    power.state = 'locked'
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(pushed).toEqual([])
    expect(vi.mocked(console.warn).mock.calls.flat().join(' ')).toContain('答不掉')
  })

  it('认不出的 payload ⇒ 不起哨、不推', async () => {
    watchStuck('perm', { nope: 1 })
    expect(vi.getTimerCount()).toBe(0)
    goAway()
    await vi.advanceTimersByTimeAsync(POLL_MS * 5)
    expect(pushed).toEqual([])
  })

  // ★ 推送发不出去从来不该连带弄坏那张卡 —— 卡还在等人答,这只是一次没送到的提醒。
  it('推送那一趟抛了 ⇒ 吞掉,但要留下原因', async () => {
    notifyThrows = true
    watchStuck('perm', CARD)
    goAway()
    await vi.advanceTimersByTimeAsync(POLL_MS)
    // 断言的是"抱怨了一句、而且带着原文" —— 光"没抛异常"证不了东西,那种断言恒真。
    expect(vi.mocked(console.warn).mock.calls.flat().join(' ')).toContain('网络炸了')
  })

  // ★ powerMonitor 读不出来时**当他在**:宁可不推,也不要在他就坐在这儿的时候买一次误响。
  it('问不出 idle ⇒ 当他在,不推', async () => {
    power.throwing = true
    watchStuck('perm', CARD)
    await vi.advanceTimersByTimeAsync(POLL_MS * 10)
    expect(pushed).toEqual([])
  })

  // ★ 推成了也要留一行。少了它,日志里"什么都没有"就同时意味着「他还在电脑前、没推」和
  //   「推成了」—— 而排查"我为什么没收到"时,这两句话让人做的事完全不同。
  it('推成了要留一行日志(不然"没收到"这件事根本查不了)', async () => {
    watchStuck('perm', CARD)
    goAway()
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(vi.mocked(console.warn).mock.calls.flat().join(' ')).toContain('卡片推送')
  })

  it('他压根没开过通知 ⇒ 不算故障,不刷日志', async () => {
    reply = { sent: 0, gone: 0, failed: [], noSubscribers: true, unavailable: false }
    watchStuck('perm', CARD)
    goAway()
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(vi.mocked(console.warn)).not.toHaveBeenCalled()
  })
})
