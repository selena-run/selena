// 系统通知出口的两半:**行为**(什么时候静默)与**约定**(没人绕过这个出口)。
//
// 这里最要紧的一条是「打包后的正式版永远照常发通知」—— 它防的是本改动最坏的失效模式:
// 后台静默那条分支以任何方式漏进用户机器,于是到点提醒/需要你关注的横幅**静默消失**,
// 而用户既收不到提醒、也无从知道为什么。所以除了"只由 e2e 注入的环境变量",还压了一道
// `!app.isPackaged`,由下面第 3 条钉住。
import { describe, it, expect, beforeEach, vi } from 'vitest'

/** 真发出去的那些(mock 的 show() 往这里推)。`click()` 就是用户点了这张横幅,`close()` 是它被关掉。 */
const shown: Array<{
  title: string
  body: string
  silent?: boolean
  hasClick: boolean
  click: () => void
  close: () => void
}> = []
/** 被 `close()` 掉的那些横幅的标题(系统通知中心里那张真的撤走了)。 */
const closed: string[] = []
/** 点击真的送到 navigateTo 的那些去处。 */
const navigated: unknown[] = []
/** 点击顺带交给 ack 集散点的那些 eventKey(「点掉横幅,🔔 里那条跟着灰」的正向那一半)。 */
const acked: string[] = []
vi.mock('./nav', () => ({
  navigateTo: (t: unknown) => navigated.push(t),
  notifyAck: (k: string) => acked.push(`nav:${k}`)
}))
// click handler 是**惰性 import** 这个模块的(notify → notify-ack → butler-attention →
// notify-event → notify 成环,见 notify-ack.ts 文件头)。惰性 import 照样吃 vi.mock,
// 但结果要等一个 microtask —— 所以下面点完横幅的断言都得先 `await flush()`。
vi.mock('./notify-ack', () => ({
  ackEvent: (k: string, o?: { echoToRenderer?: boolean }) =>
    acked.push(o?.echoToRenderer ? `${k}+echo` : k)
}))
/** 等惰性 import 落地。宏任务一轮足够(import 的 promise 链最多两三跳)。 */
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0))
/** 可变的桩状态 —— 只在函数体里被读,所以 vi.mock 的工厂先跑也没关系。 */
const st = { supported: true, packaged: false, throwing: false }

vi.mock('electron', () => ({
  app: {
    get isPackaged(): boolean {
      return st.packaged
    }
  },
  Notification: Object.assign(
    class {
      private opts: { title: string; body: string; silent?: boolean }
      private onClick: (() => void) | null = null
      private onClose: (() => void) | null = null
      constructor(o: { title: string; body: string; silent?: boolean }) {
        if (st.throwing) throw new Error('通知子系统炸了')
        this.opts = o
      }
      on(ev: string, fn: () => void): this {
        if (ev === 'click') this.onClick = fn
        if (ev === 'close') this.onClose = fn
        return this
      }
      /** 真正的 close():`dismissBanner` 调的就是它 —— 记一笔标题,好断言"撤掉的是哪一张"。 */
      close(): void {
        closed.push(this.opts.title)
        this.onClose?.()
      }
      show(): void {
        const fn = this.onClick
        shown.push({ ...this.opts, hasClick: !!fn, click: () => fn?.(), close: () => this.close() })
      }
    },
    { isSupported: (): boolean => st.supported }
  )
}))

import {
  BANNER_ACK_MUTE_MS,
  BANNER_REPEAT_MS,
  bannerAllowed,
  dismissBanner,
  noteEventAcked,
  notificationsSilenced,
  systemNotify,
  __liveCountForTest,
  __resetBannerThrottleForTest
} from './notify'

beforeEach(() => {
  // 节流表是模块级的,不清就跨用例串味:上一条用例发过的 key,这一条再发会被直接吞掉
  // 而且**返回 false、不抛任何东西** —— 正是最难查的那种失败。
  __resetBannerThrottleForTest()
  // 先把上一条用例发的那些关掉再清 —— `live` 是模块级的,不清就跨用例串味。
  // 顺带也是对 release 的一道覆盖:关不干净这里第一个断言就会红。
  for (const s of shown) s.close()
  shown.length = 0
  closed.length = 0
  navigated.length = 0
  acked.length = 0
  st.supported = true
  st.packaged = false
  st.throwing = false
  delete process.env['SELENA_BACKGROUND']
})

const APP = { kind: 'app' } as const

describe('systemNotify', () => {
  it('① 正常(用户那边):照常发,返回 true', () => {
    expect(systemNotify({ title: '到点了:交周报', body: '小助提醒你一声。', target: APP })).toBe(true)
    expect(shown).toMatchObject([{ title: '到点了:交周报', body: '小助提醒你一声。', silent: undefined }])
  })

  it('② 后台模式(e2e):一条都不发 —— 横幅不该落在你正在工作的桌面上', () => {
    process.env['SELENA_BACKGROUND'] = '1'
    expect(notificationsSilenced()).toBe(true)
    expect(systemNotify({ title: '到点了:交周报', target: APP })).toBe(false)
    expect(shown).toHaveLength(0)
  })

  it('③ 打包后的正式版:即使环境变量漏进来,也照常发(这条是那道兜底闸)', () => {
    process.env['SELENA_BACKGROUND'] = '1'
    st.packaged = true
    expect(notificationsSilenced()).toBe(false)
    expect(systemNotify({ title: '到点了:交周报', target: APP })).toBe(true)
    expect(shown).toHaveLength(1)
  })

  it('④ 系统不支持通知:返回 false,不去 new', () => {
    st.supported = false
    expect(systemNotify({ title: 'x', target: APP })).toBe(false)
    expect(shown).toHaveLength(0)
  })

  it('⑤ 发通知本身抛了:吞掉并返回 false —— 不该连带弄坏发它的那件事', () => {
    st.throwing = true
    expect(() => systemNotify({ title: 'x', target: APP })).not.toThrow()
    expect(systemNotify({ title: 'x', target: APP })).toBe(false)
  })

  it('⑥ silent 照常透传(Dock 角标注册那条要它)', () => {
    expect(systemNotify({ title: 'reg', silent: true, target: APP })).toBe(true)
    expect(shown[0]).toMatchObject({ title: 'reg', silent: true })
  })

  /**
   * 这条是整套改动的要害:**每一张横幅都挂着点击**,而且点下去送出的是它自己的去处。
   *
   * 曾经的样子是 onClick 由调用方可传可不传 —— 于是五个发通知的地方里四个没传,点了完全
   * 没反应。现在 target 必填 + 点击由这里统一挂,漏不掉;此处钉的就是"挂了、而且没串台"。
   */
  it('⑦ 每条通知都能点,点下去送出的是它自己的去处', () => {
    systemNotify({ title: 'a', target: { kind: 'chat', tabId: 'tab-7' } })
    systemNotify({ title: 'b', target: { kind: 'tasks', taskId: 't-2' } })
    expect(shown.map((s) => s.hasClick)).toEqual([true, true])
    shown[1].click()
    shown[0].click()
    // 点的顺序 = 送出的顺序;两条不会串台。
    expect(navigated).toEqual([
      { kind: 'tasks', taskId: 't-2' },
      { kind: 'chat', tabId: 'tab-7' }
    ])
  })

  /**
   * ⑧⑨⑩ 这三条钉的是**横幅点得动**这件事本身,不是它点了去哪(那是 ⑦)。
   *
   * ⚠️ 它们看起来像在测一个无关紧要的计数器,但那个计数器就是修复本身:`new Notification`
   *    是 native 对象的 JS 壳,`show()` 之后没人指着它,GC 一跑壳没了、`click` 监听器跟着没,
   *    表现是**横幅照弹、点了没反应**,且只在"隔了一会儿才点"时发生。这在黑盒那头演不出来
   *    (mock 出来的是普通对象,GC 不影响它),所以只能白盒钉住不变式。
   */
  it('⑧ 发出去的横幅被攥着 —— 那是它过一会儿还点得动的唯一原因', () => {
    expect(__liveCountForTest()).toBe(0)
    systemNotify({ title: 'a', target: APP })
    systemNotify({ title: 'b', target: APP })
    expect(__liveCountForTest()).toBe(2)
  })

  it('⑨ 点过 / 关掉之后松手,而且重复松手不会误伤别人', () => {
    systemNotify({ title: 'a', target: APP })
    systemNotify({ title: 'b', target: APP })
    shown[0].click()
    expect(__liveCountForTest()).toBe(1)
    shown[1].close()
    expect(__liveCountForTest()).toBe(0)
    // macOS 上 close 常跟在 click 后面再来一发 —— 松手要幂等,不能把还活着的那些挤掉。
    shown[0].close()
    expect(__liveCountForTest()).toBe(0)
  })

  it('⑩ 攒到上限就松开最老的 —— 留在通知中心里不动的那些永不 close,没有上限就是只增不减', () => {
    for (let i = 0; i < 60; i++) systemNotify({ title: `n${i}`, target: APP })
    expect(__liveCountForTest()).toBe(50) // = notify.ts 的 LIVE_CAP
    // 最老的那些已经松手了:再点它不该改变计数(现实里它早被 GC,这一点根本点不动)。
    shown[0].click()
    expect(__liveCountForTest()).toBe(50)
    // 最新那条还攥着,点了才少一个。
    shown[59].click()
    expect(__liveCountForTest()).toBe(49)
  })
})

// ── 关联:横幅和 🔔 是同一件事的两个出口 ──────────────────────────────────────
//
// 主线见 设计文档 §1.4。这一组守两个方向:
// 正向(点横幅 → 渲染层标已读)和反向(应用内不用再看了 → 撤掉系统通知中心里那张)。
// 两个方向漏掉任何一头,用户的体感都是"我点了一下,另一边还亮着" —— 正是要治的那个病。

describe('eventKey:点横幅回写 ack(正向)', () => {
  it('带 key 的横幅被点 ⇒ 既导航、也交给 ack 集散点(且要求回写渲染层)', async () => {
    systemNotify({ title: '连不上 ops-mcp', target: APP, eventKey: 'notice:mcp-down' })
    shown[0].click()
    await flush()
    // `+echo`:横幅这条路渲染层压根不知道发生过这件事,不回写它就一直亮着。
    expect(acked).toEqual(['notice:mcp-down+echo'])
    expect(navigated).toEqual([APP])
  })

  it('⚠️ 导航**不等**惰性 import —— ack 那一趟再慢也不能让"点开横幅跳过去"变卡', () => {
    systemNotify({ title: '连不上 ops-mcp', target: APP, eventKey: 'notice:mcp-down' })
    shown[0].click()
    expect(navigated).toEqual([APP]) // 注意:没有 await
  })

  it('没有 key 的横幅照常导航,但不 ack —— 那种横幅不对应任何"事件"(如 Dock 角标那张报到)', async () => {
    systemNotify({ title: 'Selena', target: APP })
    shown[0].click()
    await flush()
    expect(acked).toEqual([])
    expect(navigated).toEqual([APP])
  })

  it('⚠️ 关掉/划走**不算** ack —— macOS 上横幅自己滑走也走 close,算成 ack 等于全部自动已读', async () => {
    systemNotify({ title: '连不上 ops-mcp', target: APP, eventKey: 'notice:mcp-down' })
    shown[0].close()
    await flush()
    expect(acked).toEqual([])
    expect(__liveCountForTest()).toBe(0)
  })
})

describe('dismissBanner:🔔 里处理掉 ⇒ 撤系统横幅(反向)', () => {
  it('只撤同 key 的那些,别人的横幅一张都不碰', () => {
    systemNotify({ title: 'A1', target: APP, eventKey: 'k1' })
    // 同 key 的第二张:清一次节流表 = 模拟「10 分钟过去了,这件事又催了一遍」。
    // 不清的话它会被 P3 的节流直接吞掉(见下面那一组),这条用例要验的多张同 key
    // 就凑不出来了 —— 但那个场景真实存在(长期卡着的事会反复催),所以照样得守。
    __resetBannerThrottleForTest()
    systemNotify({ title: 'A2', target: APP, eventKey: 'k1' })
    systemNotify({ title: 'B', target: APP, eventKey: 'k2' })
    dismissBanner('k1')
    expect(closed).toEqual(['A1', 'A2'])
    expect(__liveCountForTest()).toBe(1) // B 还攥着,它还点得动
  })

  it('幂等:横幅早不在了再撤一次也什么都不做', () => {
    systemNotify({ title: 'A', target: APP, eventKey: 'k' })
    dismissBanner('k')
    dismissBanner('k')
    expect(closed).toEqual(['A'])
  })

  it('⚠️ 空 key 不许当通配 —— 那会把所有横幅一次撤光', () => {
    systemNotify({ title: 'A', target: APP, eventKey: 'k' })
    systemNotify({ title: 'B', target: APP })
    dismissBanner('')
    expect(closed).toEqual([])
    expect(__liveCountForTest()).toBe(2)
  })

  it('撤掉之后那张横幅就不该再点得动了(引用已经松手)', () => {
    systemNotify({ title: 'A', target: APP, eventKey: 'k' })
    dismissBanner('k')
    expect(__liveCountForTest()).toBe(0)
  })
})

// ── 节流:同一件事别反复糊你一脸(P3)──────────────────────────────────────────
//
// 判据是纯函数 `bannerAllowed`,先把四个格子直接钉死,再验它真的接在 systemNotify 上。
// ⚠️ 这一档**只压横幅**:🔔 里那条照记不误。压掉记账等于"我明明记得有这回事,翻不着",
// 比多弹一张横幅糟得多。

describe('bannerAllowed:同一 key 多久能再弹一次', () => {
  const NOW = 1_700_000_000_000

  it('没见过的 key 一律放行', () => {
    expect(bannerAllowed(undefined, NOW)).toBe(true)
  })

  it('刚弹过 ⇒ 不再弹;过了 BANNER_REPEAT_MS ⇒ 可以再催一次', () => {
    const rec = { lastAt: NOW }
    expect(bannerAllowed(rec, NOW + BANNER_REPEAT_MS - 1)).toBe(false)
    expect(bannerAllowed(rec, NOW + BANNER_REPEAT_MS)).toBe(true)
  })

  it('★ 已经 ack 过的事静默更久 —— 「我知道了」之后还弹是最伤的一种打扰', () => {
    const rec = { lastAt: NOW, ackedAt: NOW }
    expect(bannerAllowed(rec, NOW + BANNER_REPEAT_MS + 1)).toBe(false)
    expect(bannerAllowed(rec, NOW + BANNER_ACK_MUTE_MS)).toBe(true)
  })

  it('⚠️ ack 静默是**有期限**的近似 —— 真复发时(比如一小时后还连不上)得能再叫一次', () => {
    expect(BANNER_ACK_MUTE_MS).toBeGreaterThan(BANNER_REPEAT_MS)
    expect(bannerAllowed({ lastAt: NOW, ackedAt: NOW }, NOW + BANNER_ACK_MUTE_MS + 1)).toBe(true)
  })
})

describe('节流真的接在 systemNotify 上', () => {
  it('同 key 连发两条:第二条不弹,并且返回 false(调用方看得出被吞了)', () => {
    expect(systemNotify({ title: 'A1', target: APP, eventKey: 'k' })).toBe(true)
    expect(systemNotify({ title: 'A2', target: APP, eventKey: 'k' })).toBe(false)
    expect(shown.map((s) => s.title)).toEqual(['A1'])
  })

  it('不同 key 互不影响 —— 节流按"事"算,不是全局限流', () => {
    systemNotify({ title: 'A', target: APP, eventKey: 'k1' })
    systemNotify({ title: 'B', target: APP, eventKey: 'k2' })
    expect(shown.map((s) => s.title)).toEqual(['A', 'B'])
  })

  it('⚠️ 没有 key 的横幅**不进节流表** —— 它不对应任何"事",连发几条也都得弹', () => {
    systemNotify({ title: 'A', target: APP })
    systemNotify({ title: 'B', target: APP })
    expect(shown.map((s) => s.title)).toEqual(['A', 'B'])
  })

  it('ack 过之后连 BANNER_REPEAT_MS 那一档也进不来了', () => {
    systemNotify({ title: 'A1', target: APP, eventKey: 'k' })
    noteEventAcked('k')
    expect(systemNotify({ title: 'A2', target: APP, eventKey: 'k' })).toBe(false)
  })

  it('noteEventAcked 空 key 不记 —— 否则一个空字符串能把所有没 key 的横幅连坐', () => {
    noteEventAcked('')
    systemNotify({ title: 'A', target: APP })
    expect(shown.map((s) => s.title)).toEqual(['A'])
  })
})

// UX-1「卡在等你」那张横幅(渲染层 announcePrompt → notify:show → 这里)**没有自己的开关和节流**:
// 应用里没有「关通知」这个设置,"通知关了"落在这几道闸上 —— 后台静默、系统不支持/没授权、同 key
// 节流。这一组钉的是它确实走的是同一套闸,而不是另开一条绕过它们的路。用的就是渲染层发来的那个形状
// (key = `perm:<requestId>`,点开去那条对话)。这几条在改动前也是绿的:闸是现成的,钉的是"别绕开"。
describe('UX-1 等待横幅走同一套闸', () => {
  const CHAT = { kind: 'chat', tabId: 'tab-1' } as const
  const wait = { title: '修登录页', body: '要你放行:运行一个命令\nnpm test', target: CHAT, eventKey: 'perm:tab-1:perm:1:abc' }

  it('通知静默(后台模式)→ 不发', () => {
    process.env['SELENA_BACKGROUND'] = '1'
    expect(systemNotify(wait)).toBe(false)
    expect(shown).toHaveLength(0)
  })

  it('系统那边发不了(不支持 / 没授权)→ 不发', () => {
    st.supported = false
    expect(systemNotify(wait)).toBe(false)
    expect(shown).toHaveLength(0)
  })

  it('同一张卡补投第二次 → 不再弹;答掉后按同一个 key 撤得掉', () => {
    expect(systemNotify(wait)).toBe(true)
    expect(systemNotify(wait)).toBe(false)
    dismissBanner('perm:tab-1:perm:1:abc')
    expect(closed).toEqual(['修登录页'])
  })
})

// ── 约定:整个 main 里只有 notify.ts 能碰 Notification ──────────────────────────
//
// 行为测试只能证明"走了出口的那些会被静默",证不了"所有人都走了出口" —— 而漏掉的那一处
// 平时完全看不出来(它只在跑测试时多弹一张横幅)。所以这条是源码文本测试,和
// butler-sections.test.ts 同一个范式(项目没有 eslint,否则该是 no-restricted-syntax)。
describe('约定', () => {
  const files = (): Array<{ name: string; src: string }> => {
    const { readdirSync, readFileSync } = require('node:fs') as typeof import('node:fs')
    const dir = new URL('.', import.meta.url)
    return readdirSync(dir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && f !== 'notify.ts')
      .map((name) => ({ name, src: readFileSync(new URL(name, dir), 'utf8') }))
  }

  it('别处不许 new Notification —— 那样就绕开了后台静默', () => {
    const offenders = files().filter((f) => f.src.includes('new Notification('))
    expect(offenders.map((f) => f.name), '这些文件要改走 notify.ts 的 systemNotify()').toEqual([])
  })

  it('别处也不许从 electron 里 import Notification', () => {
    const re = /import\s*(?:type\s*)?\{[^}]*\bNotification\b[^}]*\}\s*from\s*'electron'/
    const offenders = files().filter((f) => re.test(f.src))
    expect(offenders.map((f) => f.name)).toEqual([])
  })
})
