import { describe, it, expect } from 'vitest'
import {
  argChatOptions,
  BIND_ALL,
  coerceAddress,
  coerceDeviceLabel,
  coerceHostname,
  coercePushSubscription,
  coerceRelayHost,
  coerceRemoteConfig,
  coerceTabOptionsPatch,
  MAX_DEVICE_LABEL,
  MAX_HOSTNAMES,
  MAX_RELAY_HOSTS,
  splitRelayHost,
  uniqueDeviceLabel
} from './remote'

// 「绑哪儿」和「对外叫什么」拆开之后,入口多了一道:域名。这一组钉的是那道闸。
describe('coerceHostname', () => {
  it('正常域名收下,并规范化(小写、去掉末尾的点)', () => {
    expect(coerceHostname('lan.example.com')).toBe('lan.example.com')
    expect(coerceHostname('  LAN.Example.COM  ')).toBe('lan.example.com')
    // 末尾的点:浏览器发的 Host 头里不带它,留着就永远比不上 —— 所以在入口就抹掉。
    expect(coerceHostname('lan.example.com.')).toBe('lan.example.com')
  })

  // ★ 变异闸:数字也是 alnum,IP 会被 LDH 规则原样放过。放过去的后果是它被签成
  //   `DNS:10.20.30.228`,而**苹果对 IP 只认 `IP:` 形式** ⇒ 证书装了也不信,
  //   而那个报错长得像"证书没装"。这条是这个函数存在的主要理由之一。
  it('点分十进制 IP 一律拒 —— 那是 coerceAddress 的活', () => {
    for (const ip of ['10.20.30.228', '10.144.8.222', '127.0.0.1', BIND_ALL]) {
      expect(coerceHostname(ip)).toBe('')
      expect(coerceAddress(ip)).toBe(ip) // 同一个字符串在另一道闸里是合法的
    }
  })

  it('不合法的一律回空串(界面据此把它从输入框里抹掉)', () => {
    for (const bad of [
      '',
      '   ',
      'lan_.example.com', // 下划线不在 LDH 里
      '-lan.example.com', // 段不能以 - 起
      'lan-.example.com', // 段不能以 - 止
      'lan..example.com', // 空段
      'lan.example.com:7317', // 端口不属于名字
      'https://lan.example.com', // scheme 不属于名字
      'lan.example.com/p', // 路径不属于名字
      `${'a'.repeat(64)}.cn`, // 单段 >63
      `${'a.'.repeat(130)}cn`, // 总长 >253
      42,
      null,
      undefined,
      {}
    ]) {
      expect(coerceHostname(bad)).toBe('')
    }
  })
})

describe('coerceRemoteConfig 的 hostnames', () => {
  it('丢掉不合法的、去重、截断到上限', () => {
    const got = coerceRemoteConfig({
      hostnames: ['LAN.example.com', 'lan.example.com', 'bad_name', '10.0.0.1', 'a.cn', 'b.cn', 'c.cn', 'd.cn']
    })
    // 'LAN.…' 和 'lan.…' 规范化后同一个 ⇒ 只留一份;'bad_name' 和那个 IP 被丢掉。
    expect(got.hostnames).toEqual(['lan.example.com', 'a.cn', 'b.cn', 'c.cn'])
    expect(got.hostnames.length).toBeLessThanOrEqual(MAX_HOSTNAMES)
  })

  // ★ 次序是用户可见的语义:第一个是 primary(二维码里那个)。排序会悄悄换掉它。
  it('保留次序,不排序', () => {
    expect(coerceRemoteConfig({ hostnames: ['zt.example.com', 'lan.example.com'] }).hostnames).toEqual([
      'zt.example.com',
      'lan.example.com'
    ])
  })

  it('不是数组 / 缺席 ⇒ 空数组(= 老行为:对外名字就是绑定地址)', () => {
    for (const raw of [{}, { hostnames: 'lan.example.com' }, { hostnames: null }]) {
      expect(coerceRemoteConfig(raw).hostnames).toEqual([])
    }
  })
})

describe('coerceRelayHost / relayHosts —— 中继那一档的入口', () => {
  it('域名 / 域名:端口 收下并规范化', () => {
    expect(coerceRelayHost(' Selena-Relay.Example.COM ')).toBe('selena-relay.example.com')
    expect(coerceRelayHost('selena-relay.example.com:7317')).toBe('selena-relay.example.com:7317')
    expect(coerceRelayHost('selena-relay.example.com:443')).toBe('selena-relay.example.com:443')
  })

  it('不合法的一律回空串', () => {
    for (const bad of [
      '',
      'selena-relay.example.com:0',
      'selena-relay.example.com:65536',
      'selena-relay.example.com:123456',
      'selena-relay.example.com:',
      'https://selena-relay.example.com', // scheme 不属于它
      'selena-relay.example.com/p',
      '1.2.3.4:7317', // IP 不收:中继就是为"手机够不到这台电脑的 IP"准备的,填 IP 多半是填错了
      'a.cn:7317:7317',
      42,
      null
    ]) {
      expect(coerceRelayHost(bad)).toBe('')
    }
  })

  it('splitRelayHost:没写端口就用 Selena 的端口', () => {
    expect(splitRelayHost('r.cn', 7317)).toEqual({ host: 'r.cn', port: 7317 })
    expect(splitRelayHost('r.cn:443', 7317)).toEqual({ host: 'r.cn', port: 443 })
  })

  it('去重、截断、丢掉和直连域名重名的', () => {
    const got = coerceRemoteConfig({
      hostnames: ['lan.example.com'],
      relayHosts: ['R.cn', 'r.cn', 'lan.example.com:443', 'bad_name', 'a.cn', 'b.cn', 'c.cn']
    })
    // 同一个主机名既当直连又当中继:SAN/白名单里它是同一个名字,赛马里却会被跑两遍、而且
    // 分不清它到底是哪一档 —— 直连赢,中继那份丢掉。
    expect(got.relayHosts).toEqual(['r.cn', 'a.cn', 'b.cn'])
    expect(got.relayHosts.length).toBeLessThanOrEqual(MAX_RELAY_HOSTS)
  })

  it('缺席 / 不是数组 ⇒ 空数组(老配置文件原样能读)', () => {
    for (const raw of [{}, { relayHosts: 'r.cn' }, { relayHosts: null }]) {
      expect(coerceRemoteConfig(raw).relayHosts).toEqual([])
    }
  })
})

// 这一组在的意义:手机自报的名字只认得出**型号**,所以"六行一模一样的 iPhone、每行后面
// 一个吊销按钮"是这份列表的默认结局 —— 而那时候没有一个按钮是能安全按下去的。
describe('uniqueDeviceLabel', () => {
  it('不重名就原样', () => {
    expect(uniqueDeviceLabel('iPhone', ['iPad'])).toBe('iPhone')
    expect(uniqueDeviceLabel('iPhone', [])).toBe('iPhone')
  })

  it('重名就补序号,一直往后找', () => {
    expect(uniqueDeviceLabel('iPhone', ['iPhone'])).toBe('iPhone 2')
    expect(uniqueDeviceLabel('iPhone', ['iPhone', 'iPhone 2'])).toBe('iPhone 3')
  })

  // 吊销掉 2 之后再配一台该叫 2 —— 按"总数 + 1"的话,连着吊销几次就会出现 iPhone 5
  // 而列表里只有两行,那个编号就成了没人看得懂的东西。
  it('序号取没被占用的最小值,不是总数 + 1', () => {
    expect(uniqueDeviceLabel('iPhone', ['iPhone', 'iPhone 3'])).toBe('iPhone 2')
  })

  it('补完序号仍在长度上限之内(否则 coerce 会把序号砍掉、又撞回同名)', () => {
    const long = 'x'.repeat(MAX_DEVICE_LABEL)
    const out = uniqueDeviceLabel(long, [long])
    expect(out.length).toBeLessThanOrEqual(MAX_DEVICE_LABEL)
    expect(coerceDeviceLabel(out)).toBe(out)
    expect(out).not.toBe(long)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// coercePushSubscription(2026-08-10)
// ─────────────────────────────────────────────────────────────────────────────
//
// 这一组守的失效**全程静默**,所以它比一般的入参校验更要紧:一条形状对、内容是垃圾的订阅
// 落了盘之后,电脑每次推送都往一个不存在的端点发一遍,而**这台手机从此再也收不到任何通知**
// —— 界面上不会有任何异常,人只会觉得"推送这功能根本没做好"。
//
// 长度那两条是判据里最不显然的:base64url 解出来必须正好是 65 字节(未压缩 EC 点)和
// 16 字节(auth secret)。错了的话 `encryptPayload` 会抛,而那时已经在发推送的路径上。

/** 一份合法的:65 字节的点、16 字节的 secret,都是 base64url。 */
const P65 = 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE'
const A16 = 'AgICAgICAgICAgICAgICAg'
const OK = { endpoint: 'https://web.push.apple.com/QRSTUV', keys: { p256dh: P65, auth: A16 } }

describe('coercePushSubscription', () => {
  it('合法的那份原样过', () => {
    expect(coercePushSubscription(OK)).toEqual(OK)
  })

  // ★ 浏览器的 `subscription.toJSON()` 还带 `expirationTime` 之类 —— 只取我们要的三样,
  //   多的一律丢掉(落盘的东西越窄越好,而且以后 diff 起来不会被无关字段搅乱)。
  it('多送的字段丢掉,不原样存进来', () => {
    const got = coercePushSubscription({ ...OK, expirationTime: null, extra: { a: 1 }, keys: { ...OK.keys, junk: 'x' } })
    expect(got).toEqual(OK)
    expect(Object.keys(got!.keys)).toEqual(['p256dh', 'auth'])
  })

  it('endpoint 必须是 https —— 推送端点没有 http 的', () => {
    expect(coercePushSubscription({ ...OK, endpoint: 'http://web.push.apple.com/x' })).toBeNull()
    expect(coercePushSubscription({ ...OK, endpoint: 'ws://x/y' })).toBeNull()
    expect(coercePushSubscription({ ...OK, endpoint: '' })).toBeNull()
  })

  it('endpoint 不许无界(它要落盘)', () => {
    expect(coercePushSubscription({ ...OK, endpoint: 'https://a.com/' + 'x'.repeat(2048) })).toBeNull()
  })

  // ★★ 这两条是这一组的核心:长度错了不会当场坏,会在几天后表现成"推送不好使"。
  it('p256dh 解出来不是 65 字节 ⇒ 拒', () => {
    expect(coercePushSubscription({ ...OK, keys: { p256dh: A16, auth: A16 } })).toBeNull()
    expect(coercePushSubscription({ ...OK, keys: { p256dh: P65 + 'AAAA', auth: A16 } })).toBeNull()
  })

  it('auth 解出来不是 16 字节 ⇒ 拒', () => {
    expect(coercePushSubscription({ ...OK, keys: { p256dh: P65, auth: 'AgIC' } })).toBeNull()
    expect(coercePushSubscription({ ...OK, keys: { p256dh: P65, auth: P65 } })).toBeNull()
  })

  it('不是 base64url 字符集 ⇒ 拒(带 + / = 的是标准 base64,不能直接当 base64url 用)', () => {
    expect(coercePushSubscription({ ...OK, keys: { p256dh: P65.slice(0, -1) + '+', auth: A16 } })).toBeNull()
    expect(coercePushSubscription({ ...OK, keys: { p256dh: P65, auth: A16.slice(0, -1) + '=' } })).toBeNull()
  })

  it('压根不是个对象 / 缺 keys ⇒ 拒,而不是抛', () => {
    for (const bad of [null, undefined, 0, '', 'x', [], { endpoint: OK.endpoint }, { ...OK, keys: null }, { ...OK, keys: 'x' }]) {
      expect(coercePushSubscription(bad)).toBeNull()
    }
  })
})

// P4-7(2026-09-06):main(phone-tab-options.ts 攒盘上存根)和 preload(agent.ts 的 onTabOptions
// 推送桥)共用同一份单条 coerce —— 以前各抄一遍,这里是唯一的真相。
describe('coerceTabOptionsPatch', () => {
  it('id 缺席/不是字符串 ⇒ 整条判无效', () => {
    expect(coerceTabOptionsPatch({})).toBeNull()
    expect(coerceTabOptionsPatch({ id: 42 })).toBeNull()
    expect(coerceTabOptionsPatch({ id: '' })).toBeNull()
    for (const junk of [null, undefined, 'tab1', [], 0]) expect(coerceTabOptionsPatch(junk)).toBeNull()
  })

  it('只给 id ⇒ 返回只有 id 的 patch(缺席的可选字段 = 别动它,不是"整条无效")', () => {
    expect(coerceTabOptionsPatch({ id: 'tab1' })).toEqual({ id: 'tab1' })
  })

  it('model 只做形状校验(字符串就收),effort/mode 走各自的枚举白名单', () => {
    expect(coerceTabOptionsPatch({ id: 'tab1', model: 'claude-opus-5' })).toEqual({ id: 'tab1', model: 'claude-opus-5' })
    expect(coerceTabOptionsPatch({ id: 'tab1', mode: 'plan' })).toEqual({ id: 'tab1', mode: 'plan' })
    expect(coerceTabOptionsPatch({ id: 'tab1', effort: 'ultracode' })).toEqual({ id: 'tab1', effort: 'ultracode' })
  })

  it('认不出的枚举值只丢那一个字段,不连累其余合法字段(同 argChatOptions 的规矩)', () => {
    expect(coerceTabOptionsPatch({ id: 'tab1', model: 42, mode: '瞎写' })).toEqual({ id: 'tab1' })
    expect(coerceTabOptionsPatch({ id: 'tab1', model: 'x', mode: 'not-a-mode' })).toEqual({ id: 'tab1', model: 'x' })
  })
})

// 会话级「全放行」(设计文档)。手机拨开关走 chat.set-options 的 allowAll。
describe('argChatOptions / coerceTabOptionsPatch 的 allowAll', () => {
  it('只认真布尔;只给 allowAll 也是一次合法请求', () => {
    expect(argChatOptions({ allowAll: true })).toEqual({ allowAll: true })
    expect(argChatOptions({ allowAll: false })).toEqual({ allowAll: false })
  })

  it('"true" / 1 一律当没给,不猜成打开(放行这一侧要明确)', () => {
    expect(argChatOptions({ allowAll: 'true' })).toBeNull()
    expect(argChatOptions({ allowAll: 1, mode: 'plan' })).toEqual({ mode: 'plan' })
  })

  it('落盘存根那条路(coerceTabOptionsPatch)不收 allowAll —— 重启清零(D4)不能被存根认领回来', () => {
    expect(coerceTabOptionsPatch({ id: 'tab1', allowAll: true, mode: 'plan' })).toEqual({ id: 'tab1', mode: 'plan' })
  })
})
