import { describe, it, expect, vi, beforeEach } from 'vitest'

// ─────────────────────────────────────────────────────────────────────────────
// 活动采样器:判定链的顺序、D6 的闸、分钟聚合。
// ─────────────────────────────────────────────────────────────────────────────
//
// 判定链的**顺序**是这里最值得钉的东西:离开检测必须排在 D6 的闸前面(钟在走也要知道人走了),
// 而闸必须排在一切外部探测前面(人开的钟在走时连插件都不该问)。顺序一换,
// 测试里那几个"不许被调用"的探针就会响。

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/selena-test' },
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
  powerMonitor: { getSystemIdleTime: () => 0, getSystemIdleState: () => 'active' }
}))

import {
  _resetSamplerForTest,
  attendedProject,
  decideMinute,
  expiredFiles,
  feed,
  minuteKey,
  takeSample,
  type MinuteLine,
  type Sample,
  type SampleDeps
} from './activity-sampler'

const NOW = new Date(2026, 9, 27, 14, 30, 10).getTime()

function deps(o: Partial<SampleDeps> = {}): SampleDeps {
  return {
    now: () => NOW,
    presence: () => 'here',
    locked: () => false,
    phone: () => null,
    runningClock: () => null,
    selenaFocused: () => false,
    interactions: () => [],
    currentProject: () => 'general',
    foreground: async () => ({ app: 'Terminal', bundleId: 'com.apple.Terminal' }),
    imApp: () => null,
    activeMeeting: async () => null,
    ...o
  }
}
const mustNotCall = (what: string) => () => {
  throw new Error(`${what} 不该被调用`)
}

beforeEach(() => _resetSamplerForTest())

describe('takeSample:判定链', () => {
  it('人不在 ⇒ 离开,而且排在 D6 的闸前面(钟在走也要知道人走了)', async () => {
    const s = await takeSample(
      deps({ presence: () => 'away', runningClock: () => ({ taskId: 'x', origin: 'manual' }), foreground: mustNotCall('foreground') })
    )
    expect(s).toEqual({ k: 'away' })
  })

  // ── 手机在前台(2026-11-22)──
  it('人不在 + 手机在前台 ⇒ 记手机,带上手机上打开着的那段对话的项目', async () => {
    const s = await takeSample(deps({ presence: () => 'away', phone: () => ({ projectId: 'pA' }), foreground: mustNotCall('foreground') }))
    expect(s).toEqual({ k: 'phone', p: 'pA' })
  })

  it('人不在 + 手机在前台但没开对话 ⇒ 记手机,不带项目(不拿当前项目去猜)', async () => {
    const s = await takeSample(deps({ presence: () => 'away', phone: () => ({}) }))
    expect(s).toEqual({ k: 'phone' })
  })

  // ★ 锁屏没满 5 分钟时 presence 是 unclear,原来照常问前台 App —— 锁着屏它答的是锁屏前那个窗口。
  //   手机在前台时这几分钟同样该记手机。
  it('锁着屏(还没满离开的阈值)+ 手机在前台 ⇒ 记手机', async () => {
    const s = await takeSample(deps({ presence: () => 'unclear', locked: () => true, phone: () => ({}), foreground: mustNotCall('foreground') }))
    expect(s).toEqual({ k: 'phone' })
  })

  it('人在电脑前、没锁屏 ⇒ 手机在不在前台都不看(桌面那条链照旧)', async () => {
    const s = await takeSample(deps({ phone: mustNotCall('phone') }))
    expect(s).toEqual({ k: 'app', app: 'Terminal', bid: 'com.apple.Terminal' })
  })

  it('人不在 + 手机不在前台 ⇒ 仍是离开', async () => {
    expect(await takeSample(deps({ presence: () => 'away', phone: () => null }))).toEqual({ k: 'away' })
  })

  // 2026-12-24 起改:原来照旧问前台 App,于是一锁屏就先记几分钟「应用 loginwindow」,还上对账卡。
  it('锁着屏没满阈值 + 手机不在前台 ⇒ 记离开,不去问前台', async () => {
    const s = await takeSample(
      deps({ presence: () => 'unclear', locked: () => true, phone: () => null, selenaFocused: mustNotCall('selenaFocused'), foreground: mustNotCall('foreground') })
    )
    expect(s).toEqual({ k: 'away' })
  })

  it('锁着屏,但人开的钟在走 / 在视频会里 ⇒ 仍按钟和会记(锁着屏也可能在开会)', async () => {
    const locked = { presence: () => 'unclear' as const, locked: () => true }
    expect(await takeSample(deps({ ...locked, runningClock: () => ({ taskId: 'x', origin: 'meeting' }) }))).toEqual({ k: 'clock', task: 'x', origin: 'meeting' })
    expect(await takeSample(deps({ ...locked, activeMeeting: async () => ({ topic: '对一下' }) }))).toEqual({ k: 'vc', topic: '对一下' })
  })

  it('系统没报锁屏,但前台就是锁屏界面 ⇒ 离开;手机在前台就记手机', async () => {
    const foreground = async () => ({ app: 'loginwindow', bundleId: 'com.apple.loginwindow' })
    expect(await takeSample(deps({ foreground }))).toEqual({ k: 'away' })
    expect(await takeSample(deps({ foreground, phone: () => ({ projectId: 'pA' }) }))).toEqual({ k: 'phone', p: 'pA' })
  })

  it('D6:人开的 / 会议的钟在走 ⇒ 记钟,连前台 App 都不问', async () => {
    for (const origin of ['manual', 'meeting'] as const) {
      const s = await takeSample(
        deps({ runningClock: () => ({ taskId: 'x', origin }), foreground: mustNotCall('foreground'), selenaFocused: mustNotCall('selenaFocused') })
      )
      expect(s).toEqual({ k: 'clock', task: 'x', origin })
    }
  })

  it('D6:推断开的钟在走 ⇒ 照常探测', async () => {
    const s = await takeSample(deps({ runningClock: () => ({ taskId: 'x', origin: 'inferred' }) }))
    expect(s).toEqual({ k: 'app', app: 'Terminal', bid: 'com.apple.Terminal' })
  })

  it('在飞书视频会里 ⇒ 记「会」,排在 Selena 和前台 App 前面;但排在 D6 的闸后面', async () => {
    const vc = async () => ({ topic: '临时对一下' })
    expect(await takeSample(deps({ activeMeeting: vc, selenaFocused: mustNotCall('selenaFocused'), foreground: mustNotCall('foreground') }))).toEqual({
      k: 'vc',
      topic: '临时对一下'
    })
    expect(await takeSample(deps({ activeMeeting: async () => ({ topic: '' }) }))).toEqual({ k: 'vc' })
    const gated = await takeSample(deps({ runningClock: () => ({ taskId: 'x', origin: 'meeting' }), activeMeeting: mustNotCall('activeMeeting') }))
    expect(gated).toEqual({ k: 'clock', task: 'x', origin: 'meeting' })
  })

  it('前台是 Selena ⇒ 不看外面,按这一跳里最后交互的项目记', async () => {
    const s = await takeSample(
      deps({
        selenaFocused: () => true,
        foreground: mustNotCall('foreground'),
        interactions: () => [
          { projectId: 'A', kind: 'prompt', at: NOW - 15_000 },
          { projectId: 'B', kind: 'typing', at: NOW - 3_000 }
        ]
      })
    )
    expect(s).toEqual({ k: 'selena', p: 'B' })
  })

  it('Selena 里这一跳没交互 ⇒ 沿用上一跳的项目,而不是退回「当前项目」', async () => {
    await takeSample(deps({ selenaFocused: () => true, interactions: () => [{ projectId: 'A', kind: 'prompt', at: NOW }] }))
    const s = await takeSample(deps({ selenaFocused: () => true, currentProject: () => 'general' }))
    expect(s).toEqual({ k: 'selena', p: 'A' })
  })

  it('插件带了标签页 ⇒ 记浏览器;读不到时如实记原因', async () => {
    const chrome = { app: 'Google Chrome', bundleId: 'com.google.Chrome' }
    expect(await takeSample(deps({ foreground: async () => ({ ...chrome, tab: { status: 'ok', host: 'example.com', title: 't' } }) }))).toEqual({
      k: 'browser',
      app: 'Google Chrome',
      host: 'example.com',
      title: 't'
    })
    expect(await takeSample(deps({ foreground: async () => ({ ...chrome, tab: { status: 'denied' } }) }))).toEqual({
      k: 'browser',
      app: 'Google Chrome',
      tab: 'denied'
    })
  })

  it('没带标签页 ⇒ 记 App(名字 + bundle id)', async () => {
    expect(await takeSample(deps())).toEqual({ k: 'app', app: 'Terminal', bid: 'com.apple.Terminal' })
  })

  it('插件给了窗口标题 ⇒ 跟着 App 一起记;IM 不记标题(那里面是会话名)', async () => {
    const foreground = async () => ({ app: 'iTerm2', bundleId: 'com.googlecode.iterm2', title: '~/selena' })
    expect(await takeSample(deps({ foreground }))).toEqual({ k: 'app', app: 'iTerm2', bid: 'com.googlecode.iterm2', title: '~/selena' })
    expect(await takeSample(deps({ foreground, imApp: () => '某某 IM' }))).toEqual({ k: 'im', label: '某某 IM' })
  })

  it('插件声明过的 IM ⇒ 只记 im + 显示名,哪怕插件顺手带了标签页也不记', async () => {
    const imApp = vi.fn((_name: string, bid: string) => (bid === 'com.example.chat' ? '某某 IM' : null))
    const s = await takeSample(deps({ foreground: async () => ({ app: 'Chat', bundleId: 'com.example.chat', tab: { status: 'ok', host: 'x.com', title: 't' } }), imApp }))
    expect(s).toEqual({ k: 'im', label: '某某 IM' })
    expect(imApp).toHaveBeenCalledWith('Chat', 'com.example.chat')
  })

  it('没有前台插件(回 null)⇒ unknown —— 核心自己不往外探测', async () => {
    expect(await takeSample(deps({ foreground: async () => null }))).toEqual({ k: 'unknown' })
  })

  it('任何一步抛 ⇒ unknown,不往外抛', async () => {
    const s = await takeSample(
      deps({
        foreground: async () => {
          throw new Error('插件挂了')
        }
      })
    )
    expect(s).toEqual({ k: 'unknown' })
  })
})

describe('分钟聚合', () => {
  it('全是离开才算离开;否则取最后一跳不是离开的', () => {
    expect(decideMinute([{ k: 'away' }, { k: 'away' }])).toEqual({ k: 'away' })
    expect(decideMinute([{ k: 'im' }, { k: 'selena', p: 'A' }, { k: 'away' }])).toEqual({ k: 'selena', p: 'A' })
    expect(decideMinute([])).toBeNull()
  })

  it('跨分钟才落一行,行上带的是上一分钟的 key', () => {
    const lines: MinuteLine[] = []
    const t0 = new Date(2026, 9, 27, 14, 30, 5).getTime()
    feed({ k: 'im' }, t0, (l) => lines.push(l))
    feed({ k: 'selena', p: 'A' } as Sample, t0 + 20_000, (l) => lines.push(l))
    expect(lines).toHaveLength(0)
    feed({ k: 'away' }, t0 + 60_000, (l) => lines.push(l))
    expect(lines).toEqual([{ m: '2026-10-27T14:30', k: 'selena', p: 'A' }])
  })

  it('attendedProject:没有交互也没有上一跳 ⇒ 当前项目', () => {
    expect(attendedProject([], null, 'general')).toBe('general')
  })
})

describe('保留期', () => {
  it('只删 30 天前的日期文件,不碰别的', () => {
    const now = new Date(2026, 9, 27, 12).getTime()
    const names = ['2026-09-26.jsonl', '2026-09-27.jsonl', '2026-10-27.jsonl', 'notes.txt']
    expect(expiredFiles(names, now)).toEqual(['2026-09-26.jsonl'])
    expect(minuteKey(now)).toBe('2026-10-27T12:00')
  })
})
