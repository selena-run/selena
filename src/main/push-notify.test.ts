// 推送的**编排**那一层。密码学在 web-push.test.ts,这儿一个字节都不加密 —— 看的是
// "几台设备、谁成谁败、失败之后动了什么"。
//
// 三条规则各有一个真实后果,所以每条一个用例:
//  ① 逐台发 —— 一个人可能 iPhone 和 iPad 都订了,少推一台的表现是"有时候收到有时候收不到";
//  ② **404/410 就把那条订阅删掉** —— 不删的话之后每一条推送都往一个死端点发一遍,
//     一个永远不会自己好的失败;
//  ③ **`status === 0`(连不上苹果)绝不能删** —— 那是我们这边的网络问题(VPN 掐路由),
//     删了就要他重新去手机上开一次通知。②③ 写成同一支是这个文件最该防的那个 bug。

import { describe, it, expect, beforeEach, vi } from 'vitest'

/** 每台设备的订阅。`listPushSubscriptions` 回的就是这个形状。 */
let subs: Array<{ deviceId: string; sub: { endpoint: string; keys: { p256dh: string; auth: string } } }> = []
/** 被删掉的那几台(②③ 就看它)。 */
let removed: string[] = []
/** `sendPush` 按 deviceId 该回什么(endpoint 里带着 deviceId,方便对上)。 */
let replies: Record<string, { status: number; body: string; gone: boolean }> = {}
/** 真发出去过几趟、什么顺序。 */
let sentTo: string[] = []
let vapid: { publicKey: string; privateKey: string } | null = { publicKey: 'pub', privateKey: 'priv' }

vi.mock('./phone-store', () => ({
  listPushSubscriptions: () => subs,
  getVapidKeys: () => vapid,
  removePushSubscription: (id: string) => void removed.push(id)
}))

vi.mock('./web-push', () => ({
  mintVapidKeys: () => ({ publicKey: 'pub', privateKey: 'priv' }),
  sendPush: (sub: { endpoint: string }) => {
    const id = sub.endpoint.replace('https://push/', '')
    sentTo.push(id)
    return Promise.resolve(replies[id] ?? { status: 201, body: '', gone: false })
  }
}))

const { notifyPhones, describeNotifyResult } = await import('./push-notify')

const phone = (deviceId: string): { deviceId: string; sub: { endpoint: string; keys: { p256dh: string; auth: string } } } => ({
  deviceId,
  sub: { endpoint: `https://push/${deviceId}`, keys: { p256dh: 'p', auth: 'a' } }
})

const NOTICE = { title: 'Selena', body: '她在等你答一张卡' }

beforeEach(() => {
  subs = []
  removed = []
  replies = {}
  sentTo = []
  vapid = { publicKey: 'pub', privateKey: 'priv' }
})

describe('notifyPhones', () => {
  it('① 每一台都推,而且顺序和设备列表一致', async () => {
    subs = [phone('iphone'), phone('ipad')]
    const r = await notifyPhones(NOTICE)
    expect(sentTo).toEqual(['iphone', 'ipad'])
    expect(r.sent).toBe(2)
    expect(r.failed).toEqual([])
    expect(removed).toEqual([])
  })

  // ★★ 见文件头②。
  it('② 苹果说这个端点没了(410)⇒ 当场删掉那条订阅', async () => {
    subs = [phone('dead'), phone('alive')]
    replies['dead'] = { status: 410, body: '', gone: true }
    const r = await notifyPhones(NOTICE)
    expect(removed).toEqual(['dead'])
    expect(r.gone).toBe(1)
    // 死了那台不算 sent,活的那台照发 —— 一台的死活不该影响别台。
    expect(r.sent).toBe(1)
    expect(sentTo).toEqual(['dead', 'alive'])
  })

  // ★★ 见文件头③。这一条和上一条只差一个字段,而后果相反。
  it('③ 连不上苹果(status 0)⇒ 报失败,但**绝不删订阅**', async () => {
    subs = [phone('iphone')]
    replies['iphone'] = { status: 0, body: '发不出去:ETIMEDOUT', gone: false }
    const r = await notifyPhones(NOTICE)
    expect(removed).toEqual([]) // ★ 删了就要他重新去手机上开一次通知
    expect(r.gone).toBe(0)
    expect(r.sent).toBe(0)
    expect(r.failed).toEqual([{ deviceId: 'iphone', status: 0, body: '发不出去:ETIMEDOUT' }])
  })

  it('被苹果拒了(401,多半是 VAPID 签名)⇒ 报失败带原文,也不删', async () => {
    subs = [phone('iphone')]
    replies['iphone'] = { status: 401, body: 'BadJwtToken', gone: false }
    const r = await notifyPhones(NOTICE)
    expect(removed).toEqual([])
    expect(r.failed).toEqual([{ deviceId: 'iphone', status: 401, body: 'BadJwtToken' }])
  })

  it('一台失败不挡后面的(串行不等于"遇错就停")', async () => {
    subs = [phone('a'), phone('b'), phone('c')]
    replies['b'] = { status: 500, body: 'boom', gone: false }
    const r = await notifyPhones(NOTICE)
    expect(sentTo).toEqual(['a', 'b', 'c'])
    expect(r.sent).toBe(2)
    expect(r.failed).toHaveLength(1)
  })

  // ★ 「没人订」和「全都失败了」必须分开 —— 前者要他去手机上开通知,后者要查网络/签名。
  it('一台都没订 ⇒ noSubscribers,而且一趟网络都不走', async () => {
    const r = await notifyPhones(NOTICE)
    expect(r.noSubscribers).toBe(true)
    expect(sentTo).toEqual([])
    expect(r.failed).toEqual([])
  })

  it('这台电脑开不了推送(拿不到 VAPID)⇒ unavailable,同样一趟都不走', async () => {
    vapid = null
    subs = [phone('iphone')]
    const r = await notifyPhones(NOTICE)
    expect(r.unavailable).toBe(true)
    expect(sentTo).toEqual([])
  })
})

describe('describeNotifyResult', () => {
  it('没人订 ⇒ 说该去哪儿开,而不是"失败了"', () => {
    const s = describeNotifyResult({ sent: 0, gone: 0, failed: [], noSubscribers: true, unavailable: false })
    expect(s).toContain('还没有手机开通知')
    expect(s).toContain('助理')
  })

  it('开不了 ⇒ 说的是电脑这边的事', () => {
    expect(describeNotifyResult({ sent: 0, gone: 0, failed: [], noSubscribers: false, unavailable: true })).toContain('加密存储')
  })

  it('推成了 ⇒ 报台数', () => {
    expect(describeNotifyResult({ sent: 2, gone: 0, failed: [], noSubscribers: false, unavailable: false })).toContain('推给了 2 台')
  })

  // ★ 这两句让人做的事完全不同:一个是"你的网络/VPN",一个是"签名或权限"。
  it('status 0 和 HTTP 状态码说的是两句不同的话', () => {
    const net = describeNotifyResult({ sent: 0, gone: 0, failed: [{ deviceId: 'a', status: 0, body: '发不出去:ETIMEDOUT' }], noSubscribers: false, unavailable: false })
    expect(net).toContain('没发出去')
    expect(net).toContain('ETIMEDOUT')
    const rejected = describeNotifyResult({ sent: 0, gone: 0, failed: [{ deviceId: 'a', status: 401, body: 'BadJwtToken' }], noSubscribers: false, unavailable: false })
    expect(rejected).toContain('401')
    expect(rejected).toContain('BadJwtToken')
  })

  it('清掉死订阅要说出来(不然他不知道为什么那台手机不响了)', () => {
    const s = describeNotifyResult({ sent: 1, gone: 1, failed: [], noSubscribers: false, unavailable: false })
    expect(s).toContain('失效')
    expect(s).toContain('重新开')
  })
})

// ── 约定:只有这个文件能直接 sendPush;只有两个地方能 notifyPhones ────────────────────
//
// 上面那些行为测试只能证明"走了出口的那些做对了三件事",证不了**所有人都走了出口**。
// 而绕过去的那一处平时完全看不出来:它照样能把通知推到手机上 —— 只是 404/410 不再清死订阅、
// 一台失败会掀翻后面几台。等到发现时的症状是「有时候收得到有时候收不到」,最难查的一种。
//
// 范式同 notify.test.ts 的「约定」那一节(项目没上 no-restricted-syntax,所以用源码文本守)。
describe('约定', () => {
  const files = (): Array<{ name: string; src: string }> => {
    const { readdirSync, readFileSync } = require('node:fs') as typeof import('node:fs')
    const dir = new URL('.', import.meta.url)
    return readdirSync(dir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .map((name) => ({ name, src: readFileSync(new URL(name, dir), 'utf8') }))
  }

  it('只有 push-notify.ts 能直接调 sendPush —— 别处绕过去就丢了"清死订阅"和"一台不拖累别台"', () => {
    const offenders = files().filter((f) => f.name !== 'push-notify.ts' && f.name !== 'web-push.ts' && /\bsendPush\s*\(/.test(f.src))
    expect(offenders.map((f) => f.name), '这些文件要改走 push-notify.ts 的 notifyPhones()').toEqual([])
  })

  // ★ 这一条守的是**打扰的判据只有一处**。推送是打扰,而判据散开写就必然漂 ——
  //   一年后没人说得清"我到底为什么会收到这条"。允许的两处各有明确身份:
  //     · push-stuck.ts   —— 唯一会**自己发起**推送的地方(她卡住了 + 你不在电脑前)
  //     · phone-ipc.ts   —— 设置页那颗「发一条测试通知」,人手点的
  //     · notify-event.ts —— 通知的唯一出口(2026-09-15 加)。它**不是第四条扇出**,
  //       恰恰相反:push-stuck.ts 的文件头当年就写死了"真要给那些也加推送,正确做法是
  //       先把 emitNotice+systemNotify 收成一个函数、在那一个函数里加",这就是那个函数。
  //       而且它的 `phone` 默认 false、今天没有任何调用点打开 —— 判据仍然只有上面两处。
  //   要加第四处之前先读 push-stuck.ts 头上那段"为什么只推这两件事"。
  it('只有 push-stuck.ts(自动)、phone-ipc.ts(手点测试)和唯一出口 notify-event.ts 能 notifyPhones', () => {
    const allowed = new Set(['push-notify.ts', 'push-stuck.ts', 'phone-ipc.ts', 'notify-event.ts'])
    const offenders = files().filter((f) => !allowed.has(f.name) && /\bnotifyPhones\s*\(/.test(f.src))
    expect(offenders.map((f) => f.name), '新增触发点前先读 push-stuck.ts 的文件头').toEqual([])
  })
})
