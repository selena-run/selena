import { describe, it, expect } from 'vitest'
import {
  addressIsUp,
  checkHostWithRelay,
  checkOriginWithRelay,
  checkHost,
  checkOrigin,
  describeBindError,
  isLoopback,
  isRelayServername,
  listBindCandidates,
  primaryName,
  publicNames,
  relayCertNames,
  relayOrigins,
  relayRouteAllowed,
  remoteUrl,
  suggestAddress,
  type IfaceMap
} from './phone-net'
import { BIND_ALL } from '../shared/remote'

/** 这台机器上的真实形状(2026-08-02 实测):ZeroTier 在 macOS 上是 feth<N> 伪网卡对。 */
const REAL: IfaceMap = {
  lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
  feth1959: [{ address: '10.144.8.222', family: 'IPv4', internal: false }],
  en0: [{ address: '10.20.40.48', family: 'IPv4', internal: false }],
  utun8: [{ address: '10.20.50.27', family: 'IPv4', internal: false }]
}

describe('listBindCandidates', () => {
  it('丢掉 loopback,ZeroTier 那个排最前', () => {
    const got = listBindCandidates(REAL)
    expect(got.map((c) => c.address)).toEqual(['10.144.8.222', '10.20.40.48', '10.20.50.27'])
    expect(got[0]).toMatchObject({ iface: 'feth1959', likelyZeroTier: true })
    expect(got.some((c) => c.address === '127.0.0.1')).toBe(false)
  })

  it('Linux/Windows 上 ZeroTier 叫 zt*,一样认', () => {
    const got = listBindCandidates({ ztabc123: [{ address: '10.144.8.9', family: 'IPv4', internal: false }] })
    expect(got[0]?.likelyZeroTier).toBe(true)
  })

  // Node 18 之前 family 是数字 4。升级/降级时这里静默变成"一个候选都没有"最难查。
  it('family 是数字 4 也认', () => {
    const got = listBindCandidates({ en0: [{ address: '10.0.0.2', family: 4 as unknown as string, internal: false }] })
    expect(got).toHaveLength(1)
  })

  it('IPv6 不参与(证书 SAN / Host / 二维码 三处都按 IPv4 写)', () => {
    const got = listBindCandidates({ en0: [{ address: 'fe80::1', family: 'IPv6', internal: false }] })
    expect(got).toEqual([])
  })

  it('一块网卡都没有时是空数组,不抛', () => {
    expect(listBindCandidates({})).toEqual([])
    expect(listBindCandidates({ en0: undefined })).toEqual([])
  })
})

describe('addressIsUp / suggestAddress', () => {
  it('配好的地址在不在,判据是地址本身 —— 不是网卡名', () => {
    expect(addressIsUp('10.144.8.222', REAL)).toBe(true)
    // ZeroTier 断了:同一个配置,地址消失 → 这是「等网络」不是「服务坏了」
    const { feth1959: _gone, ...down } = REAL
    expect(addressIsUp('10.144.8.222', down)).toBe(false)
  })

  // ★ 这条钉的是那个设计决定:feth 编号每次重启都变,按网卡名记 = 每次重启都失效。
  it('网卡改名了但地址还在 → 仍然算在线', () => {
    const renamed: IfaceMap = { feth4242: [{ address: '10.144.8.222', family: 'IPv4', internal: false }] }
    expect(addressIsUp('10.144.8.222', renamed)).toBe(true)
  })

  it('空地址永远不算在线', () => {
    expect(addressIsUp('', REAL)).toBe(false)
  })

  // ★「能不能绑」和「该不该推荐」是两件事。回环绑得上(桌面自测/e2e 走它),
  //   但它不该出现在下拉里 —— 手机根本够不到。合成一件的后果实测过:e2e 绑
  //   127.0.0.1 被判成「ZeroTier 没上线」。
  it('回环绑得上,但不进候选列表', () => {
    expect(addressIsUp('127.0.0.1', REAL)).toBe(true)
    expect(addressIsUp('127.0.0.1', {})).toBe(true) // 一块网卡都没有时也成立
    expect(listBindCandidates(REAL).some((c) => c.address.startsWith('127.'))).toBe(false)
  })

  it('0.0.0.0 永远算"在" —— 绑所有网卡不依赖任何一块特定网卡', () => {
    expect(addressIsUp(BIND_ALL, REAL)).toBe(true)
    expect(addressIsUp(BIND_ALL, {})).toBe(true)
    // 但它不该出现在下拉候选里(那份列表是"本机地址",0.0.0.0 不是其中之一;
    // 界面上那个「所有网卡」选项是 phone-settings 自己加的)。
    expect(listBindCandidates(REAL).some((c) => c.address === BIND_ALL)).toBe(false)
  })

  it('isLoopback 只认回环段', () => {
    expect(isLoopback('127.0.0.1')).toBe(true)
    expect(isLoopback('127.1.2.3')).toBe(true)
    expect(isLoopback('localhost')).toBe(true)
    expect(isLoopback('10.144.8.222')).toBe(false)
    expect(isLoopback('12.7.0.1')).toBe(false)
  })

  it('默认值给 ZeroTier 那个', () => {
    expect(suggestAddress(REAL)).toBe('10.144.8.222')
    expect(suggestAddress({})).toBe('')
  })
})

describe('checkHost —— 防 DNS rebinding', () => {
  const A = ['10.144.8.222']
  const P = 7317
  /** 域名 + IP 混在一份清单里 —— 这是配了对外域名、又绑 0.0.0.0 之后的真实形状。 */
  const MIXED = ['lan.example.com', 'zt.example.com', '10.20.30.228', '10.144.8.222']

  it('逐字相等才放行', () => {
    expect(checkHost('10.144.8.222:7317', A, P)).toBe(true)
    expect(checkHost('10.144.8.222:7318', A, P)).toBe(false)
    expect(checkHost('10.144.8.223:7317', A, P)).toBe(false)
    expect(checkHost('10.144.8.222', A, P)).toBe(false) // 端口不能省
  })

  it('清单里任意一个都放行,清单外的一律拒', () => {
    for (const n of MIXED) expect(checkHost(`${n}:7317`, MIXED, P)).toBe(true)
    expect(checkHost('other.example.com:7317', MIXED, P)).toBe(false)
    expect(checkHost('10.20.30.229:7317', MIXED, P)).toBe(false)
  })

  // ★ 变异闸:清单空了要全拒。写成 `!names.length || names.some(...)` 这条会当场变绿(=全放)。
  it('名字清单为空 ⇒ 一律拒(方向必须是安全的那一边)', () => {
    expect(checkHost('10.144.8.222:7317', [], P)).toBe(false)
    expect(checkHost('anything:7317', [], P)).toBe(false)
  })

  // ★ 变异闸:把实现写成 `hostHeader.includes(name)` 这几条会当场变绿(=漏)。
  it('把绑定地址当子串包进去的恶意主机名一律拒', () => {
    for (const evil of [
      'evil-10.144.8.222.attacker.com:7317',
      '10.144.8.222.attacker.com:7317',
      'attacker.com/10.144.8.222:7317',
      'x10.144.8.222:7317'
    ]) {
      expect(checkHost(evil, A, P)).toBe(false)
    }
  })

  // ★ 变异闸:域名形态骗的是**后缀匹配**。写成 `hostHeader.endsWith(name + ':' + port)`
  //   或者 `名字是 Host 的子域` 这类"看着更宽容"的实现,这几条会当场变绿。
  it('把域名当前缀/子串包进去的恶意主机名一律拒', () => {
    for (const evil of [
      'lan.example.com.evil.com:7317', // 域名当前缀 —— 骗 startsWith / 骗"子域也算"
      'evil-lan.example.com:7317', // 域名当后缀 —— 骗 endsWith
      'a.lan.example.com:7317', // 真子域也不该放:白名单是逐字的,不是一棵树
      'lan.example.com.:7317' // 末尾带点的 FQDN 写法(coerceHostname 已经把它规范掉了)
    ]) {
      expect(checkHost(evil, MIXED, P)).toBe(false)
    }
  })

  it('缺失 / 非字符串一律拒', () => {
    for (const bad of [undefined, null, '', 42, {}, []]) expect(checkHost(bad, A, P)).toBe(false)
  })
})

describe('checkOrigin', () => {
  const A = ['10.144.8.222']
  const P = 7317
  const MIXED = ['lan.example.com', '10.20.30.228']

  it('浏览器带的 Origin 必须逐字相等', () => {
    expect(checkOrigin('https://10.144.8.222:7317', A, P)).toBe(true)
    expect(checkOrigin('http://10.144.8.222:7317', A, P)).toBe(false) // scheme 也算
    expect(checkOrigin('https://10.144.8.222:7318', A, P)).toBe(false)
    expect(checkOrigin('https://evil.com', A, P)).toBe(false)
  })

  it('清单里任意一个 origin 都放行', () => {
    expect(checkOrigin('https://lan.example.com:7317', MIXED, P)).toBe(true)
    expect(checkOrigin('https://10.20.30.228:7317', MIXED, P)).toBe(true)
    expect(checkOrigin('https://lan.example.com.evil.com:7317', MIXED, P)).toBe(false)
  })

  it('没有 Origin 放行(非浏览器客户端没有环境凭据可被利用,令牌照旧拦着)', () => {
    expect(checkOrigin(undefined, A, P)).toBe(true)
    expect(checkOrigin('', A, P)).toBe(true)
  })

  it('字面量 null(sandbox iframe / data: 文档)拒', () => {
    expect(checkOrigin('null', A, P)).toBe(false)
  })
})

describe('describeBindError —— 三种状态必须分得开', () => {
  // ★ 这是本方案里最容易被做成"都显示成启动失败"的一处。
  it('EADDRNOTAVAIL = ZeroTier 没上线,不是服务坏了', () => {
    const r = describeBindError({ code: 'EADDRNOTAVAIL' }, '10.144.8.222')
    expect(r.state).toBe('waiting-network')
    expect(r.message).toContain('ZeroTier')
    expect(r.message).toContain('10.144.8.222')
  })

  it('EADDRINUSE 是真错误,而且要引导换端口(绝不自动 +1)', () => {
    const r = describeBindError({ code: 'EADDRINUSE' }, '10.144.8.222')
    expect(r.state).toBe('error')
    expect(r.message).toContain('端口')
  })

  it('认不出来的错也给一句能照做的话', () => {
    const r = describeBindError(new Error('boom'), '10.144.8.222')
    expect(r.state).toBe('error')
    expect(r.message.length).toBeGreaterThan(0)
  })

  // ★ 「按本机口径说话」的钉子:绑 0.0.0.0 时压根不依赖任何一块网卡,提 ZeroTier 就是把人
  //   往一个和现场无关的方向推。本仓这类错话踩过好几次,所以这条要钉死。
  it('绑 0.0.0.0 时一句都不提 ZeroTier', () => {
    const r = describeBindError(new Error('boom'), BIND_ALL)
    expect(r.state).toBe('error')
    expect(r.message).not.toContain('ZeroTier')
    expect(r.message.length).toBeGreaterThan(0)
  })
})

describe('remoteUrl', () => {
  it('没配地址时是空串(界面据此显示"还没选地址")', () => {
    expect(remoteUrl('', 7317)).toBe('')
    expect(remoteUrl('10.144.8.222', 7317)).toBe('https://10.144.8.222:7317')
  })
})

describe('publicNames —— 「绑哪儿」和「对外叫什么」是两件事', () => {
  it('没配域名 + 绑具体地址 = 老行为(对外名字就是那个地址)', () => {
    expect(publicNames('10.144.8.222', [], REAL)).toEqual(['10.144.8.222'])
  })

  it('绑 0.0.0.0 时把探测到的本机地址都收进来 —— 旧的 IP 主屏图标不该立刻失效', () => {
    expect(publicNames(BIND_ALL, [], REAL)).toEqual(['10.144.8.222', '10.20.40.48', '10.20.50.27'])
    // ⚠️ 0.0.0.0 自己**绝不能**出现在对外名字里:https://0.0.0.0:7317 在手机上没有意义。
    expect(publicNames(BIND_ALL, [], REAL)).not.toContain(BIND_ALL)
  })

  // ★ 这条是整个改动的目的:域名在前 ⇒ primary 是域名 ⇒ origin 不随 IP 变 ⇒ 不用重新配对。
  it('域名排在本机地址前面,primary 一定是域名', () => {
    const got = publicNames(BIND_ALL, ['lan.example.com', 'zt.example.com'], REAL)
    expect(got.slice(0, 2)).toEqual(['lan.example.com', 'zt.example.com'])
    expect(primaryName(got)).toBe('lan.example.com')
    // 换个网络(en0 换了地址)之后 primary 一动不动 —— 这就是"IP 怎么变都不用重扫码"。
    const moved: IfaceMap = { ...REAL, en0: [{ address: '10.20.30.228', family: 'IPv4', internal: false }] }
    expect(primaryName(publicNames(BIND_ALL, ['lan.example.com'], moved))).toBe('lan.example.com')
    expect(publicNames(BIND_ALL, ['lan.example.com'], moved)).toContain('10.20.30.228')
  })

  it('去重:域名和绑定地址重复给也只出现一次', () => {
    expect(publicNames('10.144.8.222', ['10.144.8.222'], REAL)).toEqual(['10.144.8.222'])
  })

  it('一块非回环网卡都没有 + 没配域名 ⇒ 空清单(调用方据此拒绝启动,而不是开一个全 403 的服务)', () => {
    expect(publicNames(BIND_ALL, [], { lo0: REAL['lo0'] })).toEqual([])
    expect(primaryName([])).toBe('')
  })
})

describe('中继 —— 进白名单和 SAN,但不进直连那一档', () => {
  const NAMES = ['lan.example.com', '10.144.8.222']
  const RELAY = ['selena-relay.example.com']

  it('没写端口的中继按 Selena 的端口比', () => {
    expect(checkHostWithRelay('selena-relay.example.com:7317', NAMES, RELAY, 7317)).toBe(true)
    expect(checkHostWithRelay('selena-relay.example.com', NAMES, RELAY, 7317)).toBe(false)
    expect(checkHostWithRelay('selena-relay.example.com:443', NAMES, RELAY, 7317)).toBe(false)
  })

  // ★ 中继按**它自己的**端口比:域名 443 → 中继机 → 这台电脑的 7317,Host 头里是 443 那一串。
  it('写了端口的中继按它自己的端口比;443 时省掉端口也认', () => {
    const r = ['selena-relay.example.com:443']
    expect(checkHostWithRelay('selena-relay.example.com:443', NAMES, r, 7317)).toBe(true)
    expect(checkHostWithRelay('selena-relay.example.com', NAMES, r, 7317)).toBe(true)
    expect(checkHostWithRelay('selena-relay.example.com:7317', NAMES, r, 7317)).toBe(false)
    expect(checkOriginWithRelay('https://selena-relay.example.com', NAMES, r, 7317)).toBe(true)
    expect(relayOrigins(r, 7317)).toEqual(['https://selena-relay.example.com:443', 'https://selena-relay.example.com'])
  })

  it('直连那份照旧认;中继为空时和 checkHost/checkOrigin 完全一样', () => {
    expect(checkHostWithRelay('lan.example.com:7317', NAMES, [], 7317)).toBe(true)
    expect(checkOriginWithRelay(undefined, NAMES, [], 7317)).toBe(true)
    expect(checkOriginWithRelay('null', NAMES, RELAY, 7317)).toBe(false)
  })

  // ★ 同 checkHost 那两种骗法:中继也必须逐字相等。
  it('includes / 后缀骗不过', () => {
    for (const evil of [
      'evil-selena-relay.example.com:7317',
      'selena-relay.example.com.evil.com:7317',
      'x.selena-relay.example.com:7317'
    ]) {
      expect(checkHostWithRelay(evil, NAMES, RELAY, 7317)).toBe(false)
      expect(checkOriginWithRelay(`https://${evil}`, NAMES, RELAY, 7317)).toBe(false)
    }
  })

  // 中继那张叶证书只签中继自己的名字(2026-11-07,RS-1):直连名字一个都不能混进来。
  it('relayCertNames:只有中继主机名,去端口、去重;没中继就是空', () => {
    expect(relayCertNames(['selena-relay.example.com:443', 'selena-relay.example.com', 'b.example.cn'], 7317)).toEqual([
      'selena-relay.example.com',
      'b.example.cn'
    ])
    expect(relayCertNames([], 7317)).toEqual([])
  })
})

describe('中继入口收窄 —— 按 SNI 认中继、默认拒绝(2026-11-07,RS-1 / Q1)', () => {
  const RELAY_NAMES = ['selena-relay.example.com']

  it('isRelayServername:逐字相等,不分大小写、去尾点;没 SNI 算直连', () => {
    expect(isRelayServername('selena-relay.example.com', RELAY_NAMES)).toBe(true)
    expect(isRelayServername('Selena-Relay.Example.COM.', RELAY_NAMES)).toBe(true)
    for (const sn of [undefined, false, '', 'lan.example.com', 'x.selena-relay.example.com', 'selena-relay.example.com.evil.com']) {
      expect(isRelayServername(sn, RELAY_NAMES)).toBe(false)
    }
    expect(isRelayServername('selena-relay.example.com', [])).toBe(false)
  })

  it('relayRouteAllowed:只放 iOS 在中继上会用的那几条', () => {
    expect(relayRouteAllowed('GET', '/ws', true)).toBe(true)
    expect(relayRouteAllowed('POST', '/img')).toBe(true)
    expect(relayRouteAllowed('GET', '/img/abc.png')).toBe(true)
    expect(relayRouteAllowed('GET', '/preview/t/index.html')).toBe(true)
    expect(relayRouteAllowed('GET', '/auth/check')).toBe(true)
  })

  it('relayRouteAllowed:不鉴权的、配对的、PWA 的一律不放', () => {
    for (const p of ['/', '/health', '/ca.crt', '/pair/claim', '/boot.js', '/index.html', '/assets/x.js', '/ws', '/img', '/auth/check/x']) {
      expect(relayRouteAllowed(p === '/pair/claim' ? 'POST' : 'GET', p), p).toBe(false)
    }
    // 升级只认 /ws
    for (const p of ['/img/abc.png', '/auth/check', '/preview/t/x', '/']) expect(relayRouteAllowed('GET', p, true), p).toBe(false)
  })
})
