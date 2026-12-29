// 手机远程的**网络判定纯层** —— 不 import electron、不碰 socket,可无 mock 单测。
//
// 这里放三件事,每一件都是"拿一个不可信的字符串决定放不放行":
//   ① 该绑哪个地址(以及它此刻在不在)
//   ② Host 头对不对(防 DNS rebinding)
//   ③ Origin 对不对(WS 升级)
//
// ── 「绑哪儿」和「对外叫什么」是两件事 ────────────────────────────────────────
// 原来它们是同一个值(ZeroTier 只有一个地址),于是 ②③ 都是"和那一个值比相等"。现在
// 拆开了:绑定地址可以是 `0.0.0.0`,而对外名字是一组({@link publicNames})—— 域名在前、
// 本机地址在后。②③ 于是变成"和一组值里的任意一个比相等"。
//
// ⚠️ **`.some(===)`,不是 `.some(includes)`,也不是拼一个正则。** 相等比较写成包含判断是
// 这一类代码里最容易犯、最难看出来的错:`evil-10.144.8.222.attacker.com` 会骗过 includes,
// `lan.example.com.evil.com` 会骗过后缀匹配。单测里两种形态各钉了一个。
//
// ⚠️ **名字清单在启动时算一次就固定**,不在每个请求里去读 `os.networkInterfaces()`。
// 这样 ②③ 保持是纯字符串比对(原设计的那个优点),代价是网卡换了地址要重启服务才生效 ——
// 而那条路已经有了(phone-ipc 的 scheduleRetry)。

import { BIND_ALL, splitRelayHost, type RemoteAddress } from '../shared/remote'

/** `os.networkInterfaces()` 的最小形状 —— 单测直接喂假数据,不用 mock node:os。 */
export interface IfaceInfo {
  address: string
  family: string
  internal: boolean
}
export type IfaceMap = Record<string, IfaceInfo[] | undefined>

/**
 * 看着像不像 ZeroTier 的网卡。**只用来排序/给默认值,不是判定** ——
 * 判定永远是"用户存下来的那个地址此刻在不在网卡列表里"。
 *
 * macOS 上 ZeroTier 建的是 `feth<N>` 伪网卡对,Linux/Windows 上是 `zt<...>`。
 * ⚠️ `feth` 编号每次重启都变(实测 feth1959),所以它**只**能当提示,绝不能当键。
 */
function looksLikeZeroTier(iface: string): boolean {
  return /^(zt|feth)/i.test(iface)
}

/** 能绑的本机 IPv4(去掉 loopback)。ZeroTier 那种排前面。 */
export function listBindCandidates(ifaces: IfaceMap): RemoteAddress[] {
  const out: RemoteAddress[] = []
  for (const [iface, addrs] of Object.entries(ifaces)) {
    for (const a of addrs ?? []) {
      // Node 18+ 是 'IPv4',更早是 4 —— 两种都认,免得升级时静默变成"一个候选都没有"。
      const v4 = a.family === 'IPv4' || (a.family as unknown) === 4
      if (!v4 || a.internal) continue
      out.push({ address: a.address, iface, likelyZeroTier: looksLikeZeroTier(iface) })
    }
  }
  return out.sort((a, b) => Number(b.likelyZeroTier) - Number(a.likelyZeroTier) || a.address.localeCompare(b.address))
}

/**
 * 配好的那个地址此刻在不在。不在 = ZeroTier 没上线,**不是**服务坏了。
 *
 * ⚠️ **「能不能绑」和「该不该推荐」是两件事**,别再合成一件:
 * 回环(127.x)当然绑得上 —— 桌面自测和 e2e 就走它 —— 但它**不该出现在下拉里**,
 * 因为手机根本够不到。所以这里认回环,`listBindCandidates` 不列它。
 * (合成一件的后果实测过:e2e 绑 127.0.0.1 被判成"ZeroTier 没上线"。)
 */
export function addressIsUp(address: string, ifaces: IfaceMap): boolean {
  if (!address) return false
  // 绑所有网卡:永远绑得上,一块网卡都没有也绑得上。所以这里**没有**"等网络上线"这回事 ——
  // 换来的是"手机连不上时看不到 ZeroTier 掉线的提示",那是选 0.0.0.0 时明知的代价。
  if (address === BIND_ALL) return true
  if (isLoopback(address)) return true
  return listBindCandidates(ifaces).some((c) => c.address === address)
}

/**
 * **对外名字清单** —— Host 白名单、Origin 白名单、CSP 的 connect-src、证书 SAN 全以它为准。
 *
 * 次序有语义:**第一个是 primary**,二维码和状态里的 url 用它。所以域名排在本机地址前面 ——
 * 配了域名就是想让手机认那个名字,把 IP 排前面等于白配。
 *
 * 绑 `0.0.0.0` 时把探测到的本机 IPv4 也收进来,理由是过渡:手机上原来那个指向
 * `https://<某个 IP>:7317` 的主屏图标不该因为"开始用域名"而立刻失效。
 */
export function publicNames(address: string, hostnames: string[], ifaces: IfaceMap): string[] {
  const out = [...hostnames]
  if (address === BIND_ALL) out.push(...listBindCandidates(ifaces).map((c) => c.address))
  else if (address) out.push(address)
  return [...new Set(out.filter(Boolean))]
}

/**
 * 中继的**主机名**(去掉端口,去重)。两处用:中继那张叶证书的 SAN(SAN 里没有端口这回事),
 * 和 {@link isRelayServername} 认 SNI。
 *
 * 2026-11-07 之前中继名字是并进直连那张证书的(那时这里叫 `certNames`)—— 结果是公网那一跳的
 * TLS 握手里列着全部直连名字(ZT IP、局域网域名)。现在两张证书分开签,见 phone-cert 的 LeafStem。
 */
export function relayCertNames(relayHosts: string[], port: number): string[] {
  return [...new Set(relayHosts.filter(Boolean).map((r) => splitRelayHost(r, port).host))]
}

/**
 * 这条连接是不是**从中继进来的** —— 看 TLS 握手里的 SNI(`socket.servername`),**不看 Host 头**。
 *
 * 为什么不能看 Host:中继是一台按 SNI 分流的 L4 透传,它只认 SNI、不碰 HTTP。走中继进来的人
 * 完全可以在 Host 里写一个直连名字(那些名字以前就印在证书里),Host 白名单照样放行 —— 拿 Host
 * 判"是不是中继",等于让对方自己报身份。SNI 则不由他选:不写中继域名,中继机根本不会把他转过来。
 *
 * ⚠️ **前提:中继机只把中继域名那一条精确转过来**(没有通配 `*.x.cn`、没有"没匹配上 / 没带 SNI
 * 就走默认"的兜底规则指向这个端口)。这一层收窄在服务端**收不住**那种配置:不带 SNI 和拿 IP 直连
 * 长得一模一样,而 SNI 写成直连域名也只能当直连 —— 两者都会拿到直连那张证书和全部路由。
 * 想过"SNI 不认识就按中继待遇"(fail-closed),挡不住上面两种;能真正兜住的是按来源地址认
 * (中继进来的 remoteAddress 全是中继机),但要多一项配置。所以配中继时请只转这一个域名。
 *
 * 比对前去尾点、转小写(DNS 名字不分大小写;`a.cn.` 和 `a.cn` 是同一个名字)。没带 SNI
 * (拿 IP 连的直连)是 `false`/`undefined`,判成直连。
 */
export function isRelayServername(servername: unknown, relayNames: string[]): boolean {
  if (typeof servername !== 'string' || !servername) return false
  const s = servername.toLowerCase().replace(/\.$/, '')
  return relayNames.includes(s)
}

/**
 * 中继连接上**放行哪些路由**(默认拒绝)。只留 iOS 原生端在候选名单(直连 + 中继)上真会请求的那几条:
 *   · `/ws`(WebSocket 升级)—— 对话、推送、语音都在这条上
 *   · `POST /img`(传图)、`/img/<id>`(取图)、`/preview/<票>/…`(HTML 预览)
 *   · `/auth/check`(WS 被拒时分辨"令牌被吊销"还是"网络断了")
 * 刻意**不**放:`/ca.crt`、`/pair/claim`(配对只走二维码里的直连地址,iOS `Pairing.swift`)、
 * `/health`、`/boot.js`、PWA 静态文件和 `/` —— 这些都不鉴权,放在公网上只是让人识别出"这是一台 Selena"。
 * 代价:PWA 不能经中继打开(PWA 已搁置)。
 *
 * `upgrade` 为真时只认 `/ws`;HTTP 请求那边不认 `/ws`(普通 GET `/ws` 在直连上也只会落到 404)。
 */
export function relayRouteAllowed(method: string | undefined, path: string, upgrade = false): boolean {
  if (upgrade) return path === '/ws'
  if (path === '/img') return method === 'POST'
  return path.startsWith('/img/') || path.startsWith('/preview/') || path === '/auth/check'
}

/** 中继在 Host 头里该长什么样:逐字的 `host:port`(443 时浏览器/URLSession 可能省掉端口)。 */
function relayAuthorities(relayHosts: string[], port: number): string[] {
  return relayHosts.filter(Boolean).flatMap((r) => {
    const { host, port: p } = splitRelayHost(r, port)
    return p === 443 ? [`${host}:${p}`, host] : [`${host}:${p}`]
  })
}

/**
 * Host 头白名单 —— {@link checkHost} 再加上中继。**中继按它自己的端口比**,不是服务端的端口:
 * 手机拨的是 `selena-relay.x.cn:443` 的话,Host 头就是那一串,和这台电脑监听在 7317 无关。
 * 仍然是逐字相等(同 checkHost 那两段 ⚠️)。
 */
export function checkHostWithRelay(hostHeader: unknown, names: string[], relayHosts: string[], port: number): boolean {
  if (checkHost(hostHeader, names, port)) return true
  return typeof hostHeader === 'string' && relayAuthorities(relayHosts, port).includes(hostHeader)
}

/** 中继对应的 origin(CSP connect-src 和 Origin 白名单用)。 */
export function relayOrigins(relayHosts: string[], port: number): string[] {
  return relayAuthorities(relayHosts, port).map((a) => `https://${a}`)
}

/** Origin 检查 —— {@link checkOrigin} 再加上中继。没带 Origin 时 checkOrigin 已经放行。 */
export function checkOriginWithRelay(origin: unknown, names: string[], relayHosts: string[], port: number): boolean {
  if (checkOrigin(origin, names, port)) return true
  return typeof origin === 'string' && relayOrigins(relayHosts, port).includes(origin)
}

/** 手机该打开的那一个名字(二维码里那个)。清单空了就是空串 —— 调用方据此显示"还没配好"。 */
export function primaryName(names: string[]): string {
  return names[0] ?? ''
}

/** 回环地址(IPv4)。 */
export function isLoopback(address: string): boolean {
  return address === 'localhost' || /^127\./.test(address)
}

/** 没配过地址时给个默认:优先 ZeroTier 那个。一个候选都没有则空串。 */
export function suggestAddress(ifaces: IfaceMap): string {
  return listBindCandidates(ifaces)[0]?.address ?? ''
}

/**
 * 手机该打开的 URL。**吃的是「对外名字」,不是绑定地址** —— 传 `0.0.0.0` 进来会得到
 * `https://0.0.0.0:7317`,那在手机上没有意义。调用方一律先过 {@link primaryName}。
 */
export function remoteUrl(name: string, port: number): string {
  return name ? `https://${name}:${port}` : ''
}

/** 某一个对外名字对应的 origin —— Origin 头必须逐字等于清单里的某一个。 */
export function expectedOrigin(name: string, port: number): string {
  return remoteUrl(name, port)
}

/**
 * Host 头白名单 —— **防 DNS rebinding**。
 *
 * 攻击长这样:你在电脑上访问 evil.com,那个域名的 DNS 短 TTL 之后重新解析到 10.144.8.222,
 * 于是页面里的 JS 就能对我们发**同源**请求。令牌那一关拦得住(他们的 localStorage 是
 * evil.com 的),但 rebinding 是探路的手段,而且以后任何一条忘了鉴权的路由都会因此变成漏洞。
 * 被重绑的请求 Host 里永远带着攻击者自己的域名,所以逐字比对就够。
 *
 * ⚠️ 必须是**相等**,不是 `includes`、也不是后缀匹配。两种骗法各钉了一个单测:
 *   · `evil-10.144.8.222.attacker.com` 骗 includes
 *   · `lan.example.com.evil.com`      骗 endsWith
 *
 * ⚠️ `names` 空数组 ⇒ 一律 false(`some` 的自然结果,而且方向是安全的那一边)。
 * 能走到这儿而清单为空只有配置坏了一种可能,那时候全拒比全放对。
 */
export function checkHost(hostHeader: unknown, names: string[], port: number): boolean {
  if (typeof hostHeader !== 'string' || !hostHeader) return false
  // 默认端口被省略的情况(443)—— 我们不跑在 443 上,但写出来免得以后改端口时踩。
  return names.some((n) => hostHeader === `${n}:${port}` || (port === 443 && hostHeader === n))
}

/**
 * WS 升级的 Origin 检查。
 *  · 有 Origin → 必须和清单里某一个**逐字相等**(浏览器一定会带)。
 *  · 没有 Origin → 放行:非浏览器客户端没有"环境凭据"可被利用,令牌那一关照旧拦着。
 *  · 字面量 'null'(sandbox iframe / data: 文档)→ 拒。
 */
export function checkOrigin(origin: unknown, names: string[], port: number): boolean {
  if (origin === undefined || origin === null || origin === '') return true
  if (typeof origin !== 'string') return false
  if (origin === 'null') return false
  return names.some((n) => origin === expectedOrigin(n, port))
}

/**
 * 绑定失败的大白话。
 *
 * `EADDRNOTAVAIL` 是这套里最要紧的一条:它**不是**"服务坏了",是 ZeroTier 还没上线
 * (地址不存在)。两者显示成同一句话,人就会去查错方向。
 *
 * ⚠️ 绑 `0.0.0.0` 时**一句都不该提 ZeroTier**:那种模式下压根不依赖任何一块特定网卡,
 * 提它就是把人往一个和现场无关的方向推 —— 这类"按本机口径说话"的错话本仓里踩过好几次。
 */
export function describeBindError(err: unknown, address: string): { state: 'waiting-network' | 'error'; message: string } {
  const code = (err as { code?: string } | null)?.code ?? ''
  const all = address === BIND_ALL
  if (code === 'EADDRNOTAVAIL') {
    return {
      state: 'waiting-network',
      message: `${address} 这个地址现在不在这台电脑上 —— 多半是 ZeroTier 还没连上。连上之后会自动开始服务。`
    }
  }
  if (code === 'EADDRINUSE') {
    // 刻意不自动换端口:屏幕上那张二维码里写着端口号,悄悄换掉就是让二维码指向一个空地方。
    return { state: 'error', message: '这个端口被别的程序占着了,在下面换一个。' }
  }
  if (code === 'EACCES') {
    return { state: 'error', message: '这个端口需要管理员权限,换一个大于 1023 的。' }
  }
  return {
    state: 'error',
    message: all
      ? '服务没能启动。换个端口试试。'
      : '服务没能启动。换个端口试试,或者看看 ZeroTier 是不是断了。'
  }
}
