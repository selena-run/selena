// 手机远程 —— 主进程 / preload / 移动端 三边共用的线格式与配置形状。
//
// 设计前提(定在 plan 里,别在这儿重新讨论):
//  · 不做隧道适配、不内置穿透 —— 到达手段是用户自己的(ZeroTier 或干脆同一个局域网)。
//  · HTTPS 是硬前提 —— 不是为了保密(ZeroTier 自己端到端加密),是因为 `getUserMedia`
//    要求安全上下文,而 `http://10.144.8.222` 在 Safari 里不是。没有它,语音这条主输入起不来。
//  · 认证:扫码配对换长期令牌,按设备可吊销。令牌只存哈希。
//
// ⚠️ **「一个地址」这条前提已经作废**(原文:"只走用户自己的 ZeroTier,一个地址")。
// 作废的原因是实测出来的:ZeroTier 在 iOS 上是 Packet Tunnel Provider,锁屏会被系统挂起,
// 回到 PWA 那一下隧道还在重建 —— 头几次连接注定失败,再被指数退避放大成 4~5 秒的白屏。
// 而人和手机在同一个(可路由的)网络里时,这一层隧道纯属多余:同样的包封一层再从同一块
// WiFi 发出去绕回来。所以要允许"局域网走局域网、在外才走 ZeroTier"。
//
// 代价是 origin 会随网络变,而手机上的长期令牌(localStorage)和 PWA 安装记录**都按 origin
// 隔离** —— 换一次 IP 就要重新扫码 + 重新加主屏。于是有了 {@link RemoteConfig.hostnames}:
// 把「绑哪儿」和「对外叫什么」拆成两件事,名字钉死、IP 随便变。

import { coerceAgentMode, coerceEffortChoice } from './agent-choices'
import type { AgentMode } from './agent'
import type { Line } from './chat-lines'
import type { FileKind } from './file-kind'
import type { Harness, HarnessLocation, HarnessRuntime } from './harness'
import type { EffortChoice } from './store'

/** 配置文件版本;形状不兼容变更时 +1。 */
export const REMOTE_VERSION = 1

/** 默认端口。占用时**报错并保持停止,绝不自动 +1** —— 自动换端口会让屏幕上那张二维码是错的。 */
export const DEFAULT_REMOTE_PORT = 7317

/** 闲置多久自动关(分钟)。常见的失效不是被攻击,是用过一次之后端口开了三个星期。 */
export const DEFAULT_IDLE_MINUTES = 60
export const MAX_IDLE_MINUTES = 1440

export const MAX_DEVICE_LABEL = 24
export const MAX_DEVICES = 20

/**
 * 绑所有网卡。**是个真地址,不是哨兵值** —— `listen('0.0.0.0')` 就是这个意思,
 * 所以它能原样穿过 `coerceAddress` 和 `listen`,不需要在路上翻译。
 *
 * ⚠️ 但它**不能**出现在对外名字里:`https://0.0.0.0:7317` 在手机上没有意义。
 * 绑它的时候对外名字必须另有来源(域名,或探测到的本机地址)—— 见 phone-net 的 publicNames。
 */
export const BIND_ALL = '0.0.0.0'

/** 对外域名最多几个。够 `lan.` + `zt.` 再加两个备用;上限存在只为挡住把 SAN 撑爆的配置。 */
export const MAX_HOSTNAMES = 4

/** 中继名字最多几个(IPv6 一个、IPv4 端口映射一个,再留一个备用)。 */
export const MAX_RELAY_HOSTS = 3

/**
 * 原生端赛马里**第一档(直连 + ZeroTier)先跑多久**,第二档(中继)才起跑。
 * 第一档提前全部失败时不等满这个数,立刻起第二档。
 *
 * 为什么不是"第一档全失败才起":手机没开 ZeroTier 时,拨 ZT 地址不会立刻报错 —— 包从蜂窝
 * 默认路由出去被丢掉,要等满握手超时(iOS 端 8 秒)才算失败,每次连接都白等 8 秒。
 * 2 秒够直连/ZT 在正常情况下握完手(同网段毫秒级、ZT 直连几百毫秒)。2026-11-03 用户拍板。
 */
export const RELAY_HEAD_START_MS = 2000

/** 配对码有效期。够你从电脑走到手机、扫一下。 */
export const PAIR_TTL_MS = 180_000

export interface RemoteConfig {
  /** 默认关。关着的时候整个功能不存在 —— 连服务端模块都不 import。 */
  enabled: boolean
  /**
   * **绑哪个地址** —— 只管 socket 绑在哪块网卡上,和"手机在地址栏里输什么"无关
   * (后者是 {@link hostnames})。空串 = 还没选过(设置页会用探测到的候选给个默认)。
   *
   * `'0.0.0.0'`({@link BIND_ALL})= 所有网卡。手机要能同时从局域网和 ZeroTier 两个入口
   * 进来时用它 —— 否则换一个网络就要改一次绑定地址,而那会连带换掉 origin(见 hostnames)。
   *
   * ⚠️ **存地址,不存网卡名**:macOS 上 ZeroTier 用 `feth<N>` 伪网卡对,那个编号每次重启
   * 都会变(实测 feth1959),而 ZT 地址是控制器分配的、稳定的。按网卡名记 = 每次重启都失效。
   */
  address: string
  /**
   * **对外叫什么** —— 手机在地址栏里输的那个名字。空数组 = 老行为:对外名字就是绑定地址本身。
   *
   * 存在的理由只有一个:**origin 必须不随网络变**。手机上的长期令牌在 `localStorage` 里、
   * PWA 安装记录也在,两者都按 origin 隔离 —— 所以每换一次 IP(公司 DHCP 换租约、家/公司
   * 切换)就要重新扫码 + 重新加主屏。给一个自己的域名、让 A 记录跟着 IP 变,origin 就钉住了。
   *
   * 这些名字会同时进:二维码 URL、Host 白名单、Origin 白名单、CSP 的 connect-src、
   * 证书 SAN 的 `DNS:` 条目。
   */
  hostnames: string[]
  /**
   * **中继名字** —— 一台替这台电脑转发 TCP 的机器(比如家里的 NAS:公网 IPv6 收进来,
   * 经 ZeroTier 原样转到这里的端口)。手机不开 ZeroTier 也能经它连上。
   *
   * 和 {@link hostnames} 分开存的理由是**它是备用**:
   *  · 不当 primary —— 二维码、设置页显示的 URL 仍然是直连那一个;
   *  · 原生端赛马把它放在第二档(见 {@link RELAY_HEAD_START_MS}),直连/ZT 先跑。
   *
   * 和 hostnames 一样会进 Host/Origin 白名单(TLS 是手机到这台电脑端到端的,中继只做四层透传、
   * 看不见内容)。证书是**单独一张**(同一个 CA,SAN 只有中继域名),中继 SNI 上也只放行 iOS 要用的
   * 几条路由 —— 那条路在公网上,见 phone-net 的 relayRouteAllowed(2026-11-07)。每项是 `域名` 或
   * `域名:端口`(见 {@link coerceRelayHost}),不写端口 = {@link port}。Host 白名单按这里写的端口逐字比。
   *
   * ⚠️ 中继必须是**四层透传**。在中间解开 TLS 的 HTTPS 反代不行:手机锁的是这台电脑自签的 CA,
   *    中间换一张证书就是"中间人",握手当场被拒。
   */
  relayHosts: string[]
  port: number
  /** 0 = 不自动关。 */
  idleMinutes: number
  /** 锁屏时暂停服务。代价:会断掉"锁着屏从床上派活",所以是开关不是规矩。 */
  pauseOnLock: boolean
}

export const DEFAULT_REMOTE_CONFIG: RemoteConfig = {
  enabled: false,
  address: '',
  // 默认没有域名 = 老行为(对外名字就是绑定地址)。域名是**要配 DNS 才能用**的东西,
  // 默认给一个只会让人对着一个连不上的名字排查半天。
  hostnames: [],
  relayHosts: [],
  port: DEFAULT_REMOTE_PORT,
  idleMinutes: DEFAULT_IDLE_MINUTES,
  pauseOnLock: true
}

/** 一个可绑的本机地址(设置页的下拉)。 */
export interface RemoteAddress {
  address: string
  /** 网卡名,**只用来给人看**(帮你认出哪个是 ZeroTier),绝不作为配置的键。 */
  iface: string
  /** 看着像不像 ZeroTier —— 只是排序用的提示,不是判定。 */
  likelyZeroTier: boolean
}

export type DeviceKind = 'iphone' | 'ipad' | 'android' | 'other'

/**
 * 一台配对过的设备。
 *
 * ⚠️ 刻意**不存**完整 UA 和完整 IP:前者是指纹、后者是位置提示,而这个列表存在的唯一目的是
 * 回答"这一行是不是我、要不要吊销",label + kind + lastSeenAt 已经够了。
 * 令牌哈希也不在这里 —— 它在 safeStorage 加密的那一份里。
 */
export interface RemoteDevice {
  /** `d-` + 12 hex。界面上认的是它,永远不是令牌。 */
  id: string
  label: string
  createdAt: string
  lastSeenAt: string | null
  kind: DeviceKind
}

/**
 * 服务当前的状态。**「没开」/「ZeroTier 没上线」/「跑着」必须分得开** ——
 * ZT 没连上时那个地址压根不存在,绑定会 EADDRNOTAVAIL,全都显示成"启动失败"是最容易
 * 让人查错方向的。
 */
export type RemoteRunState = 'off' | 'waiting-network' | 'running' | 'error'

export interface RemoteCertInfo {
  ready: boolean
  /** CA 证书在磁盘上的位置 —— 设置页可以「在访达中显示」让你 AirDrop 给手机。 */
  caPath?: string
  /** 叶证书到期时间(自动续签,手机装的是 CA,不用管这个)。 */
  leafExpiresAt?: string
  /** CA 到期时间(十年;到期才需要在手机上重装一次)。 */
  caExpiresAt?: string
  /**
   * CA 的 SHA-256 指纹,小写十六进制 64 字符(在 **DER** 上算的,和
   * `openssl x509 -fingerprint -sha256`、iOS 证书详情里那一串是同一个值)。
   *
   * 两个用处:
   *  ① 二维码里带的是它的**前 16 个字符**,原生端自己核(见 `pairingUrl`);
   *  ② 全长显示在设置页上,给人用眼睛和手机上显示的那一串对一遍 —— 这是配对完**事后**
   *    还能发现"刚才被中间人了"的唯一一条路。
   *
   * 不是秘密:`/ca.crt` 本来就不鉴权,谁都能下载后自己算。过桥没有问题。
   */
  caSha256?: string
}

export interface RemoteStatus {
  config: RemoteConfig
  state: RemoteRunState
  /** state 为 error / waiting-network 时的大白话原因。 */
  message?: string
  /** 手机该打开的地址(也是二维码里那个)。没跑起来时是空串。 */
  url: string
  candidates: RemoteAddress[]
  devices: RemoteDevice[]
  /**
   * 此刻连着的**设备**数(不是 socket 数 —— 一台手机可能同时开着两个标签页)。
   *
   * ⚠️ 「连着」的判据是**心跳还通**,不是"我们手上还留着一个 socket 对象"。手机不在时最常见
   * 的断法不发 FIN(iOS 挂起后台标签页、ZeroTier 掉线),那种 socket 会挂很久 —— 见
   * phone-server 的 HEARTBEAT_MS。这个数会直接决定标题栏上那颗药丸出不出现,所以它必须
   * 是真的。
   */
  connected: number
  /**
   * 此刻连着的**设备 id**。`connected` 就是它的长度 —— 界面上"哪一行是正连着的那台"只能
   * 靠它:同一款手机配对两次就是两行一模一样的「iPhone」,不给 id 的话那两行谁都分不出。
   *
   * ⚠️ 判据和 {@link connected} 完全同源(心跳还通的连接按设备去重),所以不会出现
   * 「连着 1 台」但一行都没标上的自相矛盾。
   */
  connectedIds: string[]
  /** safeStorage 不可用 ⇒ 整个功能禁用(不给明文降级)。 */
  secureStorage: boolean
  /**
   * 最近一次「连上了但没成」的原因(TLS 握手失败、连接数超限…)。
   *
   * 这一条是排查一次真事故之后加的:握手失败在客户端看到的是"读到 0 字节的 TLS EOF",
   * 和证书没装、地址错、网络不通长得**一模一样**,而服务端这边一点痕迹都没有。
   * 手机说"连不上"时,先看这一行。
   */
  lastIssue?: string
  cert: RemoteCertInfo
}

/** 生成配对码后返回给设置页的东西。**明文令牌不在这里** —— 它只在手机那一次响应里出现。 */
export interface PairingOffer {
  /** 完整 URL,直接编进二维码。iOS 相机 App 认 URL 才会弹那个可点的横幅。 */
  url: string
  /** 扫不出来时手输的兜底。 */
  code: string
  expiresAt: string
}

// ── coerce(磁盘 / 渲染层来的都是 UNTRUSTED)───────────────────────────────────

function clampInt(v: unknown, def: number, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) return def
  return v
}

/**
 * **绑定地址**兜底:只收点分十进制 IPv4(`0.0.0.0` 也在内 —— 见 {@link BIND_ALL})。
 *
 * 这里仍然不收主机名,但**理由变了**。原来的理由是"地址要写进 SAN / Host 白名单 / 二维码,
 * 三处都要求是一个确定的东西",那是在"名字和绑定地址是同一个值"的前提下说的。现在这两件事
 * 拆开了({@link RemoteConfig.hostnames}),所以理由收窄成一条纯技术的:
 *
 * **`listen()` 需要一个地址,不是一个名字。** 传名字进去要先解析,而解析发生在启动那一刻、
 * 结果还会变 —— 绑上去之后网卡换了地址,socket 也不会跟着走。名字的归宿是 Host/Origin/SAN
 * 那一侧(那儿是字符串比对,不需要解析),不是这儿。
 */
export function coerceAddress(v: unknown): string {
  if (typeof v !== 'string') return ''
  const s = v.trim()
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) return ''
  return s.split('.').every((p) => Number(p) <= 255) ? s : ''
}

/**
 * **对外域名**兜底。按 LDH 收:每段 1-63 个 `[a-z0-9-]`、不以 `-` 起止,总长 ≤253,小写规范化。
 *
 * ⚠️ **明确挡掉点分十进制**。数字也是 alnum,IP 会被 LDH 规则原样放过 —— 而"IP 写进了
 * hostnames"这种配错法的后果是它被签成 SAN 的 `DNS:1.2.3.4` 条目,**而苹果对 IP 只认
 * `IP:` 形式**:证书装了也不信,报错长得像"证书没装"。挡在入口比事后查三层强。
 *
 * ⚠️ 末尾的点(`a.b.cn.` 这种 FQDN 写法)去掉:浏览器发的 Host 头里不带它,留着就永远比不上。
 */
export function coerceHostname(v: unknown): string {
  if (typeof v !== 'string') return ''
  const s = v.trim().toLowerCase().replace(/\.$/, '')
  if (!s || s.length > 253) return ''
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) return ''
  return s.split('.').every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) ? s : ''
}

/**
 * **中继名字**兜底:`域名` 或 `域名:端口`。主机名那一半走 {@link coerceHostname}(IP 照样挡),
 * 端口 1-65535。规范化成 `host` 或 `host:port`;认不出返回空串。
 *
 * 为什么中继允许带端口而 hostnames 不允许:直连名字解析到的就是这台电脑,端口只能是
 * {@link RemoteConfig.port};中继那一跳是别人家的转发(路由器映射、NAS 上的 nginx),
 * 对外端口由那头决定,可以不是同一个数。手机拨的、Host 头里带的都是这里写的这一个。
 */
export function coerceRelayHost(v: unknown): string {
  if (typeof v !== 'string') return ''
  const s = v.trim().toLowerCase()
  const m = /^(.*?)(?::(\d{1,5}))?$/.exec(s)
  if (!m) return ''
  const host = coerceHostname(m[1])
  if (!host) return ''
  if (m[2] === undefined) return host
  const port = Number(m[2])
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? `${host}:${port}` : ''
}

/** `host` / `host:port` 拆开;没写端口用 `defaultPort`(就是 {@link RemoteConfig.port})。 */
export function splitRelayHost(r: string, defaultPort: number): { host: string; port: number } {
  const i = r.lastIndexOf(':')
  if (i < 0) return { host: r, port: defaultPort }
  return { host: r.slice(0, i), port: Number(r.slice(i + 1)) }
}

export function coerceRemoteConfig(raw: unknown): RemoteConfig {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    enabled: o['enabled'] === true,
    address: coerceAddress(o['address']),
    // 逐个过 coerce、丢掉空的、去重、截断。**顺序保留** —— 第一个是 primary(二维码用它),
    // 所以这个数组的次序是用户可见的语义,不能排序。
    hostnames: [
      ...new Set((Array.isArray(o['hostnames']) ? o['hostnames'] : []).map(coerceHostname).filter(Boolean))
    ].slice(0, MAX_HOSTNAMES),
    // 主机名那一半同一套 coerce(IP 照样挡掉,理由同 coerceHostname)。主机名和 hostnames
    // 撞了的剔掉 —— 一个名字不能既是第一档又是第二档,那样它会被拨两次。
    relayHosts: (() => {
      const direct = new Set(
        (Array.isArray(o['hostnames']) ? o['hostnames'] : []).map(coerceHostname).filter(Boolean)
      )
      return [
        ...new Set(
          (Array.isArray(o['relayHosts']) ? o['relayHosts'] : [])
            .map(coerceRelayHost)
            .filter((r) => r && !direct.has(splitRelayHost(r, 0).host))
        )
      ].slice(0, MAX_RELAY_HOSTS)
    })(),
    // 1-1023 是特权端口,要 root 才绑得上 —— 收进来只会变成一个没人看懂的启动失败。
    port: clampInt(o['port'], DEFAULT_REMOTE_PORT, 1024, 65535),
    idleMinutes: clampInt(o['idleMinutes'], DEFAULT_IDLE_MINUTES, 0, MAX_IDLE_MINUTES),
    pauseOnLock: o['pauseOnLock'] !== false
  }
}

/** 设备名:手机传上来的,会渲染在桌面设置页里 —— 控制字符和超长都得挡掉。 */
export function coerceDeviceLabel(v: unknown): string {
  if (typeof v !== 'string') return '手机'
  // eslint-disable-next-line no-control-regex
  // ⚠️ 这一串必须写成 `\u` 转义，**不能贴字面字符** —— 贴进去的话文件里就有一个真的 NUL，
  // git 和 grep 会把整个文件当二进制：看不到 diff、搜不到内容（2026-08-03 真踩到）。
  const s = v.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim()
  return s ? s.slice(0, MAX_DEVICE_LABEL) : '手机'
}

/**
 * 同名就补个序号:`iPhone` → `iPhone 2` → `iPhone 3`。
 *
 * 手机自报的名字只认得出**型号**,所以同一台手机配对三次、或者家里两台 iPhone,
 * 列表里就是几行一模一样的「iPhone」—— 那时候「吊销」这个动作是没法安全按下去的,
 * 因为你不知道按的是哪一行(2026-08-05 用户报的原话:同一手机多个连接分辨不出来)。
 *
 * 序号从**没被占用的最小值**起,不是"总数 + 1" —— 吊销掉 2 之后再配一台该叫 2,
 * 不然连着吊销几次就会出现 iPhone 5 而列表里只有两行。
 */
export function uniqueDeviceLabel(label: string, taken: readonly string[]): string {
  const used = new Set(taken)
  if (!used.has(label)) return label
  for (let n = 2; n <= MAX_DEVICES + 1; n++) {
    // 截断到上限之后再比,否则超长名字补上序号会被 coerce 砍掉序号、又撞回同名。
    const next = `${label.slice(0, MAX_DEVICE_LABEL - String(n).length - 1)} ${n}`
    if (!used.has(next)) return next
  }
  return label
}

const DEVICE_KINDS = new Set<DeviceKind>(['iphone', 'ipad', 'android', 'other'])

export function coerceDevice(raw: unknown): RemoteDevice | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const id = typeof o['id'] === 'string' ? o['id'] : ''
  if (!/^d-[0-9a-f]{12}$/.test(id)) return null
  const createdAt = typeof o['createdAt'] === 'string' ? o['createdAt'] : ''
  if (!createdAt || !Number.isFinite(Date.parse(createdAt))) return null
  const kind = o['kind']
  return {
    id,
    label: coerceDeviceLabel(o['label']),
    createdAt,
    lastSeenAt: typeof o['lastSeenAt'] === 'string' && Number.isFinite(Date.parse(o['lastSeenAt'])) ? o['lastSeenAt'] : null,
    kind: DEVICE_KINDS.has(kind as DeviceKind) ? (kind as DeviceKind) : 'other'
  }
}

/** 只从 UA 认四个词。**不存原始 UA** —— 那是指纹,而我们只需要一个图标。 */
export function deviceKindFromUa(ua: unknown): DeviceKind {
  const s = typeof ua === 'string' ? ua.toLowerCase() : ''
  if (s.includes('ipad')) return 'ipad'
  if (s.includes('iphone') || s.includes('ipod')) return 'iphone'
  if (s.includes('android')) return 'android'
  return 'other'
}

// ── 线协议 ────────────────────────────────────────────────────────────────────
// HTTP 只管静态资源和配对(配对发生在**还没有令牌**的时候,让它走 WS 就等于让未鉴权的
// WebSocket 活在连接池里)。之后一切走一条 WS:推送下行 + 命令上行 + 语音二进制帧。

export const REMOTE_PROTO = 1

/**
 * 手机收得到的广播通道 —— **白名单,和 REMOTE_OPS 同一个道理**。
 *
 * 扇出上跑的东西不止这几种(将来还会更多),而"默认转发一切"意味着任何新加的内部广播
 * 都会自动流到网络那头 —— 那不该是无意中发生的。补齐(backlogSince)和实时两路都按它筛:
 * 实时那一路筛在 phone-server 的 peer.send(上 wire 的最后一步;2026-09-05 之前是全转发,
 * `memory:event` 真的漏出去过);peer 抽象在扇出层,刻意不知道"谁能收什么"。
 */
export const REMOTE_CHANNELS: ReadonlySet<string> = new Set([
  'agent:event',
  'tasks:event',
  'butler:event',
  // 权限卡这三条也要转:agent 正卡着等人答,而答它的人可能在手机上。
  // 补齐时按序回放"出卡 → 已解决",所以断线期间已经被电脑答掉的那张不会在手机上留下来。
  'agent:permission-request',
  'agent:question',
  'agent:prompt-resolved',
  // sudo 密码卡(2026-10-18 桌面端上线时特意没加这条,见那次改动的注释——
  // 这就是"下一轮给 iOS 用"要做的事)。回答走独立的 `askpass.answer` op,不走这条通道,
  // 所以**不需要**把本地专用的 `sudo-askpass:response` 也加进来。
  'sudo-askpass:request'
])

/**
 * 单个 WebSocket 帧的上限。**超过这个大小 ws 会直接掐断整条连接**(1009),
 * 不是丢一帧那么轻 —— 所以手机分帧时必须按这个数切,两边共用同一个常量。
 */
export const MAX_WS_FRAME = 256 * 1024

/**
 * 「再往前」一次翻多少条日志。**协议常量** —— 手机那颗按钮上写着这个数,而切片的是 main,
 * 两边写死两份的话按钮上的数就会是假的。
 *
 * 实测每行序列化约 380 字节(2026-08-13,拿本机最长那段 4300 条的对话量的),400 条 ≈ 150KB:
 * 点一下等得起,也远在 {@link MAX_WS_FRAME} 之下。
 */
export const CHAT_MORE_PAGE = 400

/** 手机送音频时每帧的目标大小(16kHz/16-bit 下 0.5 秒)。留足余量,远在 {@link MAX_WS_FRAME} 之下。 */
export const VOICE_FRAME_BYTES = 16_000

/** 一段录音的上限:16kHz/16-bit/mono 下约 10 分钟。防的是忘了松手导致几十 MB 堆在内存里。 */
export const MAX_VOICE_BYTES = 16_000 * 2 * 600

/**
 * 手机能调的操作 —— **白名单,默认拒绝**。
 *
 * 进这张表的门槛有三条,加一条之前请逐条过:
 *  ① **不读进程级的"当前项目"**。设计文档 记着那条的后果是数据损坏级(写操作落到另一个
 *     项目的同名相对路径)。这里所有 op 都只碰 tasks / butler 的 sidecar,与项目无关。
 *  ② **要么是"看",要么是让机器做得更少。** 远程不该有任何一条能让 agent 比原来更有权限 ——
 *     所以没有改权限模式、改秘书权限档、写设置、加项目。
 *  ③ **入参形状窄到只够办这一件事。** 不暴露 `tasks.update(id, patch)` 那种通用写接口:
 *     它一条就等于把整个待办引擎的字段面开给网络。要改哪个字段就单开一个 op。
 *
 * 刻意**没有** `tasks.remove` —— 同秘书那边的取舍:让远程的正常路径全都可逆。真要删,
 * 在电脑上删。
 */
/**
 * `runs.busy` 的回包。**键名由这一个类型说了算,两边都引它** —— 手写两遍的话改了一边
 * 另一边**静默失效**:手机读不到那个键就当"没人在跑",于是条带永远不流、一行错都不打。
 * 这类"改错了不报错"的接缝在本仓已经付过几次学费,所以让 tsc 去管。
 */
export interface RunsBusyReply {
  /** 此刻**这一轮**在跑的 runId(主对话是 tabId,秘书是 BUTLER_RUN_ID)。 */
  runs: string[]
  /**
   * 此刻名下还有**后台活**的 runId(派出去的子代理 / 后台命令 / workflow)。
   *
   * ⚠️ **和 `runs` 分开给,不是并好了再给** —— 客户端要拿两个 Set 分别维护:两条流的
   * 收尾信号不一样(`runs` 靠 `busy` 边沿清,这条靠 `bg-tasks` 电平清)。并成一份之后,
   * 一段"主循环停了、子代理还在跑"的对话会被那条 `busy:false` 边沿从 Set 里删掉,于是
   * 条带在她其实还在忙的时候熄掉 —— 正是这条字段要补的洞,并一下就白补了。
   *
   * 可选:老客户端读不到它就是退回旧行为(少算后台),不会崩。
   */
  bg?: string[]
}

/**
 * `harness.list` 的回包元素 —— 一台执行引擎**给网络那头看的那几个字段**(H6)。
 *
 * ⚠️ **刻意不是 `Harness` 本身**:那条记录上还有 `endpoint`(执行节点的地址)和 `backend`
 * (模型端点 baseUrl)。手机要回答的只是"这个项目跑在哪台引擎上",一个内网地址、一条网关
 * URL 对那件事毫无用处 —— 而它们出门一次就再也收不回来。投影函数是 {@link harnessBrief},
 * 加字段前先问一句"手机屏幕上哪一处会画它"。
 *
 * `runtime`/`location` 是**给手机判断用的**,不是画出来的:location 决定要不要挂那枚引擎徽标
 * (就地那台是常态,每行都挂就成了噪音),runtime 将来分 claude-code / deepseek。
 */
export interface HarnessBrief {
  id: string
  name: string
  runtime: HarnessRuntime
  location: HarnessLocation
}

/** 把一条 harness 记录收窄成出门那份(见 {@link HarnessBrief} 为什么要收窄)。 */
export function harnessBrief(h: Harness): HarnessBrief {
  return { id: h.id, name: h.name, runtime: h.runtime, location: h.location }
}

/**
 * `chat.projects` 回包里的一行。**键名由这一个类型说了算,两边都引它** —— 这份形状原来
 * 在主进程和手机端各写了一遍(手机侧那个叫 `Proj`),而 2026-08-23 加 `harnessId` 时
 * 正撞上这条老规矩:多一个键就是多一处"改了一边、另一边静默读到 undefined"。
 */
export interface PhoneProject {
  id: string
  name: string
  general: boolean
  /**
   * 这个项目**一共**有多少段会话(记录数),不是"电脑上开着几个标签页"。
   *
   * ⚠️ `null` = **数不出来**(这个项目绑在一台远程引擎上,而那台此刻读不到)。手机侧要把它
   *    显示成「? 段」而不是「0 段」:记录躺在那台机器的磁盘上,一个 0 就是在替它说
   *    「这个项目还没人聊过」——而那句话没有任何人验证过。见 §5.6 / B4.5。
   */
  chats: number | null
  /**
   * 绑在哪台 harness 上(§5.1 #6:项目绑定 key 在 harness 记录上)。**永远给值** ——
   * 没绑过的项目落到 `LOCAL_CLAUDE_HARNESS_ID`,由主进程解析,别让手机去猜默认值
   * (两处各有一份默认,迟早分叉)。名字要去 `harness.list` 那份单子里查。
   */
  harnessId: string
}

/** `chat.projects` 的回包。`current` = 电脑那头的当前项目(手机**不跟**它,见 chat-view)。 */
export interface PhoneProjectsReply {
  projects: PhoneProject[]
  current: string
  /**
   * 电脑**标签条上现在摆着**的那几个项目,按条上的顺序。`projects` 是注册表全量
   * (含早就关掉的),这一份是其中"手头正在并行推进"的那一小撮。
   *
   * ⚠️ **缺字段 / `undefined` = 不知道**(主进程还没被渲染层告知过,见 projects.ts 的
   *    `openProjectIds`),手机要退回"全量平铺"这条老路。**空数组不是不知道** ——
   *    那是渲染层明说的"一个都没开",照它显示。两者合并的话,一次短暂的真实空状态会被
   *    读成"不知道",于是手机上悄悄冒出一堆关掉的项目。
   *
   * 为什么在回包上挂一个 id 列表、而不是给每个 `PhoneProject` 加个 `open: boolean`:
   * 这一份**有顺序**(电脑标签条的顺序,也就是用户眼里的排布),而布尔字段表达不了顺序。
   */
  open?: string[]
}

/**
 * `butler.history` 的回包 —— 秘书对话的历史。**键名由这一个类型说了算,两边都引它**
 * (同 `RunsBusyReply` 那条:手写两遍改了一边,另一边静默读到 undefined)。
 */
export interface ButlerHistoryReply {
  /** 折好的行。空数组 = 这次运行里她还没说过话(**不是**"读不到"—— 读不到是 op 抛错)。 */
  lines: Line[]
  /**
   * 折进 `lines` 的最后一条广播的序号 —— **接缝**。
   *
   * ⚠️ 客户端必须拿它把 `seq <= 这个数` 的实时事件丢掉:`pushEvent` 不幂等,同一条 tool start
   * 放两遍会多出一张卡。0 = 这次运行里还没有任何秘书事件,那就一条都不用丢。
   *
   * 序号是电脑那边 `EventRing` 的**进程内**计数器,重启从 0 重新数 —— 所以它只在"这一次连接
   * 期间"有意义,别把它存进 localStorage 跨启动用。
   */
  seq: number
  /** 她此刻在不在办事。中途入场的初值 —— `busy` 是边沿事件,只听边沿的话一段已经跑了五分钟
   *  的对话在手机上永远显示成闲着(同 `runs.busy` 那条的理由)。 */
  busy: boolean
}

/**
 * `files.open` 的回包 —— 会话里那个文件的正文。**键名由这一个类型说了算,两边都引它**
 * (同 `RunsBusyReply`:手写两遍改了一边,另一边静默读到 undefined)。
 */
export interface FileOpenReply {
  /** 回显绝对路径 —— 手机上那一屏的副标题,也是"我打开的确实是它"的唯一凭据。 */
  path: string
  /** 正文。`truncated` / `binary` 为真时是空串。 */
  content: string
  /** 超过读取上限。**和 `binary` 分开**:界面上一句是"太大了",一句是"这不是文本",
   *  合成一个布尔的话,那行字必然有一半时候是假话。 */
  truncated: boolean
  binary: boolean
  /** 原始字节数(截断时界面要说出"多大")。 */
  bytes: number
  /**
   * 这个文件该怎么看(决定手机上有哪几个页签)。由主进程判 —— 它和手机端调的是
   * **同一个纯函数**({@link fileKind}),所以两边不会各猜一套。
   *
   * ⚠️ 和 `binary` 是两回事:`kind` 只看后缀,`binary` 是真读了头 8KB 之后的嗅探结果。
   * 一个叫 `dump.txt` 的二进制文件是 `kind: 'text'` + `binary: true`。
   */
  kind: FileKind
}

/**
 * 一段对话此刻的档位 —— `chat.open` 带回它,`chat.set-options` 改的就是这三样。
 *
 * **键名由这一个类型说了算,两边都引它**(同 `RunsBusyReply` 那条:手写两遍改了一边,
 * 另一边静默读到 undefined —— 而这里读到 undefined 的表现是"手机上永远显示默认档")。
 *
 * ⚠️ 真值是渲染层 `tabs[]` 里那一条(`PersistedTab.model/effort/mode`),不是活会话 ——
 * 桌面**每一轮**都把 tab 上这三个值随消息发下去,所以只改活会话的话,你在电脑上再发一句
 * 就被打回去了,而且屏幕上一点痕迹都没有。写这三样必须两半都落(见 phone-tab-options.ts)。
 */
export interface ChatOptions {
  /** 模型 id;空串 = 不指定(单子里那一行「Default (recommended)」)。 */
  model: string
  /** 界面上的六档,**含 `ultracode`** —— 发给 SDK 前由 `effortToWire` 拆成两个字段。 */
  effort: EffortChoice
  /** 编辑模式(谨慎 / 放手做 / 先给方案 / 智能)。 */
  mode: AgentMode
  /**
   * 会话级「全放行」(设计文档)。**和上面三样不是一类**:
   * 真值不在 `tabs[]`,在主进程内存(main/session-allow-all.ts),重启清零 —— 所以它不进
   * `TabOptionsPatch`、也不进 phone-tab-options 的落盘存根(那份会在下次开窗时被认领回来)。
   * 开着以后的变化走 `agent:event` 的 `session-allow-all` 事件,不靠重新 open。
   *
   * 服务端**总是带上**;协议上写成可选只是为了版本错位:iOS 先装了新包、Mac 还是旧版时,
   * 回包里没有这个字段,必填的话 Swift 的 Codable 会把整条 `chat.open` 判废 —— 对话打不开。
   * 缺席读作「关」。
   */
  allowAll?: boolean
}

/**
 * 手机改档位之后,交给渲染层往 `tabs[]` 里落的那条 patch。
 *
 * **只带给了的那几个字段**(缺席 = 别动它)。main → preload → 渲染层三边引同一个类型 ——
 * 手抄的话改了一边,另一边静默读到 undefined,表现是"手机上改了、电脑上没变"。
 */
// ⚠️ 刻意去掉 `allowAll`:这条 patch 是要落进 `tabs[]` / 落盘存根的,而全放行不许落盘(D4)。
export interface TabOptionsPatch extends Partial<Omit<ChatOptions, 'allowAll'>> {
  id: string
}

/**
 * 单条 `TabOptionsPatch` 的 coerce —— main(`phone-tab-options.ts` 攒盘上存根)和 preload
 * (`agent.ts` 的 `onTabOptions` 桥)各有一处逐字段拼这同一坨形状,P4-7(2026-09-06)前是
 * 抄两遍;这份是那两处共同的真相,**只收 `id` 之外的可选字段**,枚举认不出就丢那个字段
 * (同 argChatOptions 的规矩),`id` 缺席或不是字符串直接判整条无效返回 `null`。
 */
export function coerceTabOptionsPatch(value: unknown): TabOptionsPatch | null {
  if (!value || typeof value !== 'object') return null
  const o = value as Record<string, unknown>
  if (typeof o['id'] !== 'string' || !o['id']) return null
  const patch: TabOptionsPatch = { id: o['id'] }
  if (typeof o['model'] === 'string') patch.model = o['model']
  const effort = coerceEffortChoice(o['effort'])
  if (effort) patch.effort = effort
  const mode = coerceAgentMode(o['mode'])
  if (mode) patch.mode = mode
  return patch
}

/**
 * `chat.set-options` 的入参:**只收给了的那几个字段**(缺席 = 别动它,同 runTurn 的规矩)。
 *
 * 认不出的值一律**丢掉那个字段**而不是补默认值 —— 把"手机端拼错了一个枚举"办成"把模型打回
 * 默认"是最难查的一种失效。四个字段全都拿不出来时返回 `null`,调用方据此拒掉整次请求。
 */
export function argChatOptions(arg: unknown): Partial<ChatOptions> | null {
  if (!arg || typeof arg !== 'object') return null
  const o = arg as Record<string, unknown>
  const out: Partial<ChatOptions> = {}
  // 模型 id 只做**形状**校验(空串合法 = 不指定)。"这个 id 这个账号有没有"不在这儿判:
  // 那份单子是服务端问出来的、会随订阅变,而拿一份可能过期的白名单去拒会让人改不动模型。
  if (typeof o['model'] === 'string' && o['model'].length <= 200) out.model = o['model']
  const effort = coerceEffortChoice(o['effort'])
  if (effort) out.effort = effort
  const mode = coerceAgentMode(o['mode'])
  if (mode) out.mode = mode
  // 只认真布尔 —— `"true"`/`1` 之类一律当没给,不猜成"打开"(fail 向放行需要理由)。
  if (typeof o['allowAll'] === 'boolean') out.allowAll = o['allowAll']
  return Object.keys(out).length > 0 ? out : null
}

/**
 * `mention.resolve` 的回包 —— 正文里一个"没被工具碰过"的文件名,查到的真实绝对路径
 * (本机)或该引擎坐标系下的绝对路径(远程)。拿到它之后走的是**已有的**
 * `files.open`/`preview.grant`(`path` 已经补登记进 session-files,不会再被拒)。
 */
export interface MentionResolveReply {
  path: string
}

/** `preview.grant` 的回包。**明文票只在这一次响应里出现**,不落 localStorage(见下面 op 的注释)。 */
export interface PreviewGrantReply {
  /** iframe 直接用的**相对** URL:`preview/<票>/<相对路径>`。相对是刻意的 —— 绝对 URL 要拼
   *  origin,而手机那边 origin 是配对时存下来的,拼错了表现成一片空白。 */
  url: string
  /** ISO。票过期后 iframe 里点链接跳转会 403,界面据此提示"刷新一下"。 */
  expiresAt: string
}

export const REMOTE_OPS = [
  'tasks.list',
  'tasks.add',
  'tasks.complete',
  'tasks.set-state',
  /**
   * 改时间 —— `scheduled` 和 `deadline`,ISO 字符串或 `null`(清除)。**给哪个字段就只动哪个**
   * (`'deadline' in arg` 才碰截止),一个都没给就拒。
   *
   * 2026-08-08 从"只收 scheduled"扩到两个:手机上有了待办详情那一屏,而「截止」和「计划」在那儿
   * 是并排的两行 —— 一行能改一行改不动,是界面在骗人。仍然只有这两个字段:这条 op 的名字说的
   * 就是"改时间",别顺手往里塞第三样东西(那就成了门槛③禁的通用 update)。
   */
  'tasks.reschedule',
  /**
   * 下面四条是待办详情那一屏(2026-08-08)要写的字段,**一个字段一条 op** —— 门槛③的字面执行:
   * 不给 `tasks.update(id, patch)`。每条的入参校验都在 main/phone-ops.ts 里逐字段做,
   * 其中 `set-notes` 那条最要紧:备注是这份数据里唯一不可再生的东西,所以**非字符串一律拒**,
   * 绝不能因为"字段在序列化里丢了"就把它清成空(同 `tasks.reschedule` 里 null/undefined 那条)。
   *
   * 日历同步来的会议,标题/标签是镜像字段,引擎那道闸会把整条 patch 拒掉(见 tasks.ts 的
   * `MIRRORED_FIELDS`)—— 手机端的做法和桌面端一样:压根不给那个控件,所以这条错基本走不到。
   */
  'tasks.set-title',
  'tasks.set-notes',
  'tasks.set-tags',
  'tasks.set-waiting',
  /**
   * 优先级/重复/自动标签认领——2026-10-17 补的待办详情剩下那几个字段(手机端复刻桌面
   * 的待办详情面板)。各拆成「设」/「清」两条窄口 op(优先级、重复各一对),不给可空入参:
   * 「缺席=别动它、显式 null=清除」这套区分已经在 `tasks.reschedule` 上让 Swift 侧吃过亏
   * (合成的 `Encodable` 对 `Optional` 用 `encodeIfPresent`,`nil` 会把键整个省掉),拆开就
   * 从源头上不触发。三条都不进 `MIRRORED_FIELDS`——同「等别人」「优先级」的归属,是人的判断,
   * 日历同步不碰,会议上也标得上。
   */
  'tasks.set-priority',
  'tasks.clear-priority',
  'tasks.set-recurrence',
  'tasks.clear-recurrence',
  'tasks.accept-auto-tag',
  'tasks.reject-auto-tag',
  'tasks.unreject-auto-tag',
  'tasks.clock-in',
  'tasks.clock-out',
  /**
   * ━━ 对账卡(2026-10-31,手机补空闲时间)━━
   *
   * 桌面待办面板那张对账卡(设计文档 §3.4)原样搬到手机。
   * 手机的独有价值是**离开电脑那几段**(segmentDay 第 7 步):人不在电脑前时,手里拿的就是手机。
   * 三条走的是桌面 IPC 那同三个函数(activity-ipc.ts),不另写一份。
   *
   * 三条门槛:
   *  ① 不读当前项目:读的是时间线文件 + 待办快照,和哪个项目开着无关;
   *  ② `pending` 纯读;`reconcile` 会问一次模型给建议 —— 和桌面点「对账」是同一次调用,有按天的
   *     缓存和 inflight 去重,不给 agent 任何新权限;`apply` 是写,但写的只是**工时记录 / 丢弃区间 /
   *     一条只有标题的新待办**,和 `tasks.add`、`tasks.clock-*` 同一类;
   *  ③ 入参是 `{day}` 和 `{day, decisions}`。decisions 的形状本来就只有三种(assign/new/drop),
   *     主进程逐条 `coerceDecision`,段的起止**现算**,不信手机传来的时间。
   *
   * ⚠️ 手机上**不给「以后这个项目都算这件」**(`bind`):绑定决定的是以后每一天的自动开钟,
   *    属于在电脑前想清楚的事。phone-ops 那边把 `bind` 一律剥掉,不靠手机自觉。
   *
   * ⚠️ 三条都**不进** iOS `Outbox` 的可排队白名单(新 op 默认就不在):卡是现算的,
   *    离线时攒下的决定回来时那几段可能已经被电脑上对过了。
   */
  'activity.pending',
  'activity.reconcile',
  'activity.apply',
  // 主对话:列出有哪些对话 / 打开一段(冷底稿 + 实时尾巴,由 main 拼好)/ 说一句 / 打断。
  'chat.projects',
  /**
   * 这台电脑上有哪些**执行引擎**(回包 `HarnessBrief[]`,H6)。和 `chat.projects` 是**一对**:
   * 那份单子每行带一个 `harnessId`,名字要来这儿查 —— 名字属于引擎清单(近乎静态、手机拉一次
   * 就存着),不属于项目行(每次刷新都重取,因为里面的会话数一直在变)。把名字塞进项目行会让
   * 同一个字符串在几十行里各带一份,而且改一台引擎的名字要等项目列表刷新才生效。
   *
   * 三条门槛:①**引擎清单是机器级的**,和"当前项目"没有关系;②纯读;③无入参。
   *
   * ⚠️ 回包是**收窄过的** {@link HarnessBrief},不是 `Harness`(那条记录带执行节点地址和
   * 模型端点 URL —— 手机屏幕上没有一处要画它们,而机密性的东西出门一次就收不回来)。
   *
   * ⚠️ **刻意没有 `chat.set-harness`**(设计文档 §7 里它本身标的就是"可选"):改一个项目的
   * 引擎现在会牵动**已有会话的迁移 + 项目里那些文档的路径批量改写**,而且要人当场确认 ——
   * 那是桌面级操作。手机上给一枚"它在哪台引擎上"的徽标就够了:知道这段活儿跑在 VM 里,
   * 才解释得了为什么权限卡上的路径不是 mac 上那条。
   */
  'harness.list',
  'chat.list',
  // 历史会话(`~/.claude/projects` 里那些)。和 `chat.list` 给的“电脑上开着的标签页”是两回事。
  'chat.history',
  'chat.open-session',
  'chat.new',
  'chat.open',
  /**
   * 再往前翻一页(`chat.open` 只给最后一屏)。**纯读、无状态** —— 手机把上一页的起点还回来,
   * main 取它前面那一段。门槛三条都过:不碰当前项目、只是"看"、不给 agent 任何新权限。
   */
  'chat.earlier',
  'chat.send',
  'chat.interrupt',
  /**
   * 关掉一段对话 —— **等同电脑上关那个标签页**(2026-08-09 用户要的)。
   *
   * 它是这批 op 里唯一"会让电脑上少一样东西"的写操作,所以两条要守死:
   *  ① 只认 `tabs[]` 里真有的 id(未知 id 不报错也不做事:那多半是手机手上那份列表旧了);
   *  ② **不删任何记录** —— 关的是标签页,会话的 JSONL 还在 `~/.claude/projects` 里,
   *    在手机上仍然翻得到(「以前的对话」那一节)。关掉 ≠ 删掉,这条别哪天被"顺手"改掉。
   */
  'chat.close',
  /**
   * 这段对话此刻能选哪些模型(回包 `ModelChoice[] | null`,`null` = 问不出来)。
   * **和桌面那颗模型下拉读的是同一个函数体**(agent-ipc 的 `readModels`)。
   *
   * 入参 `{ id? }`,2026-12-24 加的:不同对话可以跑在不同引擎、不同账号上,不说是哪一段就只能随便挑一个
   * 活会话来答 —— Codex 的对话里列出过 Claude 的模型。缺席 = 老手机包,照旧随便挑一个。
   * 门槛:只认 `tabs[]` 里有的(或刚从手机开出来的)id;纯读。
   *
   * ⚠️ 手机拿到 `null` 要退回 `FALLBACK_MODELS`(shared/agent-choices.ts),**别画一张空单子** ——
   * 那读作"没有模型可选",而真相只是"现在没法问"。别的引擎问不到时回的是只有「默认」的一行。
   */
  'chat.models',
  /**
   * "对话"槽位账号配置里**实际配的模型 id**(回包 `{ id: string }`,`''` = 没配,订阅账号
   * 留空跟随 CLI 内置默认时的常态)。**和 `chat.models`/`resolveDefaultRow` 答的不是同一个
   * 问题** —— 前者答的是"这个账号能选哪些"(账号级、通用答案),这条答的是"这个账号这一刻
   * 配置了什么"(具体、现算)。
   *
   * ⚠️ 2026-10-23 起**没有消费者**:它当初是给手机端「默认」那一行补名字用的(「默认(Sonnet)」),
   * 而那整层改写今天连同桌面的 `applyConfiguredDefault` 一起删了 —— 真单子一个字不改,理由见
   * `shared/agent-choices.ts` 文件头。op 保留不删:它答的是一个**真问题**(配置里写的是什么),
   * 删了就得改协议版本、而 iOS 那边的手抄件也得跟着动。想重新用起来之前先回去读那条线。
   *
   * 三条门槛:①账号级,不分 tab;②纯读;③无入参。
   */
  'chat.default-model',
  /**
   * 改一段对话的**档位**:模型 / 用心程度 / 编辑模式(2026-08-09 用户要的)。
   *
   * ⚠️ **这一条明着破了门槛②**(「要么是看,要么是让机器做得更少 —— 所以没有改权限模式」),
   * 所以像 `stt.creds` 那样在这儿把理由记清楚,别哪天被"顺手"删掉、也别被当成先例扩用:
   *
   * · 手机存在的意义就是"你不在电脑前"。而不在电脑前时最想改的恰恰是这三样:她在慢慢磨
   *   一件小事(降到轻快)、这活儿难(升到尽力)、以及**"你直接做,别每步都问我"** ——
   *   模式卡在「谨慎」时,人在路上答不完那一串权限卡,那一段对话就是干停在那儿。
   * · 代价被三件事夹住:① 只作用于**一段对话**(不是全局设置、不是权限档),② 完全可逆
   *   (改回去也是这一条 op),③ 它**不绕过任何权限卡** —— 卡照旧投给每块屏,手机答卡仍然
   *   过 `clampRemoteDecision`(认不出的回答当拒绝;「永久允许」2026-08-03 起照收)。
   * · 仍然**不给**的:秘书那段对话的档位、全局默认档、权限规则。那些不属于"这一段对话"。
   *
   * 入参 `{ id, model?, effort?, mode? }` —— **缺席 = 别动这个字段**(同 runTurn 那条规矩),
   * 三个都没给就拒(那是一次没有意义的写)。`id` 必须是 `tabs[]` 里真有的、或者刚从手机开出来
   * 还没落盘的那几条,认不出直接拒 —— 未知 id 会让这次修改落到一段电脑上根本看不见的对话上。
   */
  'chat.set-options',
  /**
   * 此刻有哪些 run 在跑 —— 手机的品牌条带靠它表达"她正在工作"(流光)。
   *
   * 为什么必须有这一条:`busy` 是**边沿**事件,而手机是中途入场的(iOS 丢弃后台标签页、
   * 锁屏挂 socket,每次回来都是新的入场)。只听边沿的话,一段已经跑了五分钟的对话在手机上
   * 永远显示成闲着 —— 值班条那版就是这么栽的(432c628)。入参:无。
   */
  'runs.busy',
  /**
   * 账号的套餐用量(5 小时 / 7 天那两个窗口,回包是 `AccountUsage`)。手机顶栏那颗 pill 用它。
   *
   * 三条门槛:①它是**账号级**的,和项目一点关系都没有;②纯读;③无入参。
   *
   * ⚠️ 一段活会话都没有时,电脑那边会**自己开一段 idle 会话去问**(probeUsage,零 token、
   * 有节流)。所以这条 op 偶尔会慢到几秒 —— 手机那边别拿它当"快请求"卡在渲染路径上,
   * 拉不到就沿用上一次的数(见手机端 usage.ts:断线不清空)。
   */
  'account.usage',
  /**
   * 打开会话里的一个文件(**只读正文**,见 {@link FileOpenReply})。
   *
   * 三条门槛怎么过的 —— 关键在**授权集合不是项目根,是「事件流里出现过的那些绝对路径」**
   * (实现见 main/session-files.ts):
   *  ① 不读当前项目:压根不需要知道有哪些项目,拿路径直接查集合;
   *  ② 只读;
   *  ③ 入参只有 `{path}`,而且那个 path 必须**逐字**已经在集合里 —— 手机构造不出新路径,
   *     `../` 拼不出东西,也就没有"沙箱之外"可谈。手机能打开的恰好是它自己屏幕上画得出来的
   *     那些文件行。
   */
  'files.open',
  /**
   * ⚠️ **这条明确放宽了门槛①**(见 `files.open` 上那三条门槛的写法)—— 单独说清楚为什么,
   * 别当成 `files.open` 的又一条解释抄一遍。
   *
   * 由来:`files.open`/`preview.grant` 只认"事件流里出现过的那些绝对路径",于是正文里
   * 只要是我打字提到、但没被工具**实际读写过**的文件,手机上永远点不开(哪怕反引号包着、
   * 哪怕文件真实存在)——这是 session-files.ts 刻意的取舍,不是漏做。用户 2026-09 拍板:
   * **已配对设备本来就是信任设备**(认证已经在扫码那一步做完了),不需要再靠"这段会话有没有
   * 碰过"这条额外的门槛去限制它能读项目里的哪个文件 —— 那道闸拦的从来不是"这是不是我的手机",
   * 是"这台已认证的手机能看多少"。
   *
   * 破的是门槛①(读了 `chatId` 对应的项目)——**但没有破"不能探测项目结构"这条**:
   *  · 入参只有 `{mention, chatId}`,`mention` 必须先过 `parseFileMention`(扩展名白名单),
   *    不是任意字符串;
   *  · 落地读取用 `safeResolve`(本机)/ 节点侧 `fs.read`(远程)—— 都是"给一个相对路径,
   *    确认它在项目根内真实存在**这一个文件**",不是列目录、不是找同名文件,答不出"这个项目
   *    还有什么"这种问题,只答得出"你问的这一个存在不存在";
   *  · 命中后落地方式是**补登记**(`noteSessionFile`),不是另开一条口子 —— 之后这条路径就是
   *    一条普通的、`files.open`/`preview.grant` 认的路径,不会有第二套读取逻辑分叉。
   *
   * 代价说清楚:手机现在能读到"这个项目根目录内的任意一个真实文件",不再局限于"这段对话碰过
   * 的那些"。丢一台已配对但仍持有效连接的手机,敞口比原来大——这是用户在知道这条代价之后
   * 做的选择,不是这条 op 疏漏了什么。
   */
  'mention.resolve',
  /**
   * 给一个**要原样拿到字节才看得见**的文件换一张短期预览票(见 {@link PreviewGrantReply}):
   * html / svg / 图片 / pdf —— 那张表是 {@link needsPreviewTicket},手机和主进程共用它,
   * 别在任一端另写一条正则。html 和 pdf 落进 iframe,图片和 svg 落进 `<img>`。
   *
   * markdown **不走这条路**:它的正文就是文本,`files.open` 拿回来在手机上渲染 —— 少开一条
   * 没有 Authorization 的口子。
   *
   * 为什么要票,而不是像 `/img/` 那样走 `Authorization: Bearer`:iframe **和它的子资源**
   * 都设不了请求头(`img.ts` 头上为同一件事解释过一遍)。而这条路又不能用长期令牌当 URL 参数 ——
   * 那张令牌是整条远程通道的钥匙,写进 URL 就等于交给被预览的页面(它读得到 `document.URL`)。
   *
   * 所以票是**能力 URL**:随机、短期(几分钟)、**只覆盖一个根目录**。即使被预览的 HTML 里有
   * 脚本把它读走,它能拿到的也只是它自己那个目录。
   *
   * ⚠️ 票**不验设备身份** —— 拿着它的请求里没有令牌可验(这正是要发票的原因),所以"谁在用
   * 这张票"是答不出来的,别在别处据它做身份判断。能落实的只有两条:短 TTL,以及**签发它的
   * 设备被吊销时票跟着作废**(不然吊销一台手机之后,它手上那张票还能读五分钟)。
   *
   * ⚠️ 与之配套的另一半在手机端,而且缺了它这条 op 就是个安全洞:iframe 必须是
   * `sandbox="allow-scripts"` 且**不带 `allow-same-origin`**。带了的话,AI 生成的页面就跑在
   * 同源里,`localStorage.getItem` 一行把长期令牌拿走,整条远程通道易主。
   */
  'preview.grant',
  // 答一张权限卡 / 她问的那一句。**远程的回答会被 main 夹取**(见 clampRemoteDecision):
  // 认不出的 behavior 一律当拒绝。「永久允许」2026-08-03 起照收(用户拍板;顾虑记在
  // clampRemoteDecision 的注释里),手机卡上把「会写进额外放行」印在按钮旁边。
  'prompt.answer',
  /**
   * 此刻还在等人答的卡号 —— 手机**连上来时对一次账**,把自己队列里已经不在表上的撤掉。
   *
   * 为什么要有这条:撤卡(`agent:prompt-resolved`)是**边沿信号**,手机切后台时 WS 被
   * iOS 掐掉,这期间电脑上答掉的那张卡,撤卡广播没人听见;重连时 `livePrompts()` 只
   * **补发**活着的、撤不掉死掉的。tasks/chats/butler 连上都重拉全量,只有 prompts 没有。
   */
  'prompt.live',
  /**
   * 答一张 sudo 密码卡(设计文档)。
   *
   * 不复用 `prompt.answer`:密码没有"更严/更松"这个概念,`clampRemoteDecision`/
   * `coerceAgentAnswer` 都是为权限决策设计的形状,套在密码字符串上不自然。独立 op 还顺带
   * 让它**不在** iOS `Outbox.swift` 的 `QUEUEABLE_OPS` 白名单里——新 op 默认不可排队,
   * 断线时不会把一次过期的密码尝试攒起来事后补发。
   */
  'askpass.answer',
  'butler.snapshot',
  'butler.briefing',
  /**
   * 秘书对话的历史(见 {@link ButlerHistoryReply})。
   *
   * **为什么它必须存在**:秘书那一屏此前只靠 `agent:event` 广播往里加行,没有任何"打底"的
   * 路子 —— 主对话有 `chat.open` 拼冷底稿,这儿一直是空的。PWA 下必现:游标存在 sessionStorage
   * 里,从主屏图标启动是一个新的 browsing context,游标读到 0,而 `hello{since:0}` 在服务端是
   * **显式不补**的。表现就是"每次打开秘书屏都是一片空白"(用户实测)。
   *
   * 只读、不碰当前项目、入参无 —— 三条门槛都过。
   */
  'butler.history',
  // 跟秘书说话。**全 app 只有一段秘书对话**,所以手机说的话桌面也看得见、反过来也是 ——
  // 那正是"第二块屏"的意思(而不是"手机上另有一个秘书")。
  'butler.send',
  'butler.interrupt',
  'butler.attention',
  'butler.dismiss-attention',
  'butler.dismiss-all-attention',
  // 按下提醒条目上的一颗按钮(通用载体的 `actions`)。arg 只有条目 id + 按钮 id —— 要办的事和
  // 它的参数都从主进程当前那份条目上现找(runAttentionAction),手机递不进任意东西;
  // `run` 的执行者由生产方登记,`open`/`ask` 是手机自己办的,来这儿只为顺手 `then`。
  'butler.attention-action',
  'butler.accept-proposal',
  'butler.dismiss-proposal',
  // 真发 IM 消息 —— 全案唯一一条"对外说话"的远程 op。放进来是因为它恰恰是手机上最有价值的
  // 那一下(有人找你没回 → 她起草 → 你在路上点发送),而且草稿本来就要人过目;
  // 手机端**没有**起草能力,只能发她已经写好的那条。
  'butler.send-reply',
  'butler.discard-reply',
  /**
   * 「手机上这条推送我点了 ⇒ 这件事我回应了」(arg: `{ id }` = eventKey,沿用 `argId`)。
   *
   * 这是「一个事件多个出口,看过一个别处同步」那件事在**手机**那一面的落点:点掉之后,
   * 电脑上同一件事的 🔔、Dock 角标、✦ 秘书红点、以及还挂在系统通知中心里的那张横幅
   * 一起跟上 —— 不必等你回到电脑前再点一遍。
   *
   * 只写"我看过了"这一个事实,不改任何别的东西(既不删记录,也不代表这件事办完了),
   * 所以放在这张表里是安全的。
   */
  'notify.ack',
  /**
   * ⚠️ **全表唯一一条把机密读出去的 op**,门槛①②的字面意思它都不违反,但精神上是个例外,
   * 所以单独在这里记清楚为什么破例:
   *
   * 手机端要**直连**火山识别语音(接口原生支持 CORS,实测通)。这么做是为了绕开电脑那条路
   * 的路由黑洞 —— 有些 VPN 会间歇性掐掉去 openspeech 的路由,而手机的网络是干净的。
   * 而火山 openspeech 只有**静态** AppID/Token,没有短期凭据可签,所以"直连"必然等于
   * "长期密钥要到手机上"。三条绕法(电脑代签、电脑组请求体让手机发、反过来把直连当兜底)
   * 都试着想过,密钥该给的还是得给,只是给得晚一点。
   *
   * 护栏因此放在别处,不在这张表里:
   *   · 设置里 `mobileDirect` 关掉就一律回 null(默认开,取舍写在 SttConfig 上);
   *   · 手机端只放**内存**,不落 localStorage —— 识别出来的字最终要走这条 WS 发回电脑,
   *     WS 断了直连也没意义,所以"刷新就得重取"是零功能损失的;
   *   · 进 AUDITED —— 这一条恰恰是"有没有别人动过"最该回答的。
   */
  /**
   * ━━ 推送(2026-08-10)━━
   *
   * 这三条是**这台设备对自己的设置**,和上面那些"看电脑上的东西 / 让她做点什么"都不是一类,
   * 所以门槛②(「要么是看,要么是让机器做得更少」)在这儿要单独说清楚怎么算过的:
   * 它们**一件事都不让她做** —— 建立的只是"电脑能不能主动叫你"这条通路。真正会不会响,
   * 取决于电脑那边推不推(那是电脑上的策略),以及 iOS 给不给通知权限(那是你在系统里点的)。
   *
   * 为什么值得开这条通路:手机端此前有个结构性的洞 —— 她卡在一张权限卡上等你答,而你不主动
   * 打开 app 就**永远不知道**。三屏都靠 WS 广播,而 iOS 会丢弃后台 PWA(net.ts 里那条注释
   * 自己写着这件事)。也就是说"你不在电脑前"这个手机端存在的理由,恰恰是它最不管用的时候。
   *
   * · `push.key` —— 取这台电脑的 VAPID 公钥(`applicationServerKey`,手机 subscribe 必填)。
   *   纯读、无入参、和当前项目无关。**公钥不是机密**(它本来就要交给苹果),但它也不是常量:
   *   每台电脑一对,而且一旦生成就不该变(理由在 phone-store 的 `Secrets.vapid` 上)。
   *   拿不到就回 `null`(safeStorage 不可用 / 密钥解不开)—— 手机据此说"这台电脑上开不了推送",
   *   **别画成"你还没允许"**,那是两件完全不同的事。
   *
   * · `push.subscribe` —— 把手机 `pushManager.subscribe()` 拿到的那份东西交上来。
   *   入参窄到只有 `{ endpoint, keys: { p256dh, auth } }`,而且**挂在哪台设备上不由手机说** ——
   *   服务端用令牌认出的 `deviceId` 挂(同 `prompt.answer` 那条:身份是认出来的,不是报上来的)。
   *   于是"吊销一台手机"能连带把它的订阅删掉(phone-store 的 revokeDevice)。
   *
   * · `push.unsubscribe` —— 手机上关掉通知。无入参(删的就是你自己那条)。
   *   **必须有它**:只在手机那侧 `subscription.unsubscribe()` 的话,电脑这边还留着一条死订阅,
   *   之后每次推送都往那儿发一遍(苹果会回 410,但那是事后才知道)。
   */
  'push.key',
  'push.subscribe',
  'push.unsubscribe',
  'stt.creds',
  /**
   * ━━ 手机在不在前台(2026-11-22)━━
   *
   * 他锁着电脑屏、拿手机驱动 Selena 开发的那段时间,采样器原来只看得到「离开」,而休息时间里的
   * 离开会被规则直接建议丢掉 —— 那段活就这么没了。手机 app 在切前台 / 切后台 / 换对话时报一次
   * `{ fg, chatId }`,前台期间每 `PHONE_PRESENCE_BEAT_S` 秒再报一次心跳;主进程(phone-presence.ts)
   * 据此回答「此刻他在不在手机上看 Selena、看的是哪段对话」,采样器在人不在电脑前时把那一分钟
   * 记成「手机」而不是「离开」。
   *
   * 为什么是手机**报**,不是服务端看 WebSocket 连没连着:iOS 切后台时 app 不主动关连接,进程被
   * 挂起后 socket 要等服务端心跳超时才死 —— "连着"比"在前台"晚几十秒才变,而且锁着手机屏
   * 放在桌上那种"连着但没人看"也分不出来。
   *
   * 三条门槛:①不读也不改当前项目(`chatId` 只用来查**那段对话**属于哪个项目);②写的只是
   * 内存里一份「这台设备此刻在不在前台」,不落盘、不给 agent 任何权限;③入参是一个布尔 + 一个 id。
   *
   * ⚠️ 不进 iOS `Outbox` 的可排队白名单:离线时攒下的"我在前台"补发回来就是一句假话。
   * ⚠️ 不进审计(`AUDITED`):一分钟一次,而且不在外面留下任何东西。
   */
  'presence.report'
] as const

/**
 * 前台期间手机多久报一次心跳(秒)。主进程按 `PHONE_PRESENCE_TTL_S` 判过期 —— 收不到切后台那一下
 * (进程被系统直接挂起 / 杀掉、网断了)时,最多多算这么久。两个数是**一对**:TTL 必须比心跳长
 * 出一截(网络抖一下、一次心跳晚到),不然前台期间会一闪一闪地掉成「离开」。
 */
export const PHONE_PRESENCE_BEAT_S = 60
export const PHONE_PRESENCE_TTL_S = 150
export type RemoteOp = (typeof REMOTE_OPS)[number]

/** 带 id 的入参 —— 网络来的一律先过这里,拿不出 id 就不办。 */
export function argId(arg: unknown): string | null {
  if (!arg || typeof arg !== 'object') return null
  const v = (arg as Record<string, unknown>)['id']
  return typeof v === 'string' && v.length > 0 && v.length <= 200 ? v : null
}

/** 一张图能带几张(和桌面 composer 的 MAX_IMAGES 同一个数)。 */
export const MAX_REMOTE_IMAGES = 8

/**
 * 带图的入参:`imageIds` —— **手机先 `POST /img` 传字节拿到的 content-id**,
 * 不是 base64(理由见 phone-server 里那条上传路由:WS 单帧超 256KB 会掐断整条连接)。
 *
 * ⚠️ 这里**只做形状校验**(64 位 hex + 已知扩展名),不判"这张图存不存在" ——
 * 那是主进程读边车时的事。形状这一关必须在,因为这个字符串下一步会被拼成文件路径:
 * 少了它,`../../` 就能读到 userData 之外去(和 `readImageById` 里那道正则是同一条命)。
 * 认不出的一律**丢掉那一张**、不整条拒:少发一张图好过一句话发不出去。
 */
const IMAGE_ID_RE = /^[a-f0-9]{64}\.(png|jpg|webp|gif)$/
export function argImageIds(arg: unknown): string[] {
  if (!arg || typeof arg !== 'object') return []
  const v = (arg as Record<string, unknown>)['imageIds']
  if (!Array.isArray(v)) return []
  return v.filter((x): x is string => typeof x === 'string' && IMAGE_ID_RE.test(x)).slice(0, MAX_REMOTE_IMAGES)
}

/**
 * 备注能有多长。**两端共用这一个数**:手机端拿它当 `maxlength`(打到上限就打不进去了),
 * 主进程拿它截断 —— 各写一份的话,手机上打得进去的字会在落盘时被悄悄剪掉一截,而备注
 * 恰恰是这份数据里唯一不可再生的东西。20k 字盖得住任何真实的会前笔记。
 */
export const MAX_TASK_NOTES = 20_000

/** 一条待办最多带几个标签 / 每个多长 —— 引擎那边(`coerceTags`)还会再夹一遍,这里是边界那一道。 */
export const MAX_TASK_TAGS = 24
export const MAX_TASK_TAG_LEN = 24

/** 手机交上来的推送订阅。`keys` 里两个值都是 base64url。 */
export interface RemotePushSubscription {
  endpoint: string
  keys: { p256dh: string; auth: string }
}

/**
 * 校验 `push.subscribe` 的入参 —— 认不出就回 `null`(调用方拒掉这次请求)。
 *
 * ⚠️ **这里必须严**,而且严的理由和别处不同:一条形状对但内容是垃圾的订阅,后果不是报错,
 * 而是**每次推送都往一个不存在的端点发一遍**,而且这台手机从此收不到任何通知 —— 全程静默。
 * 所以四件事都在这儿挡掉:
 *  ① `endpoint` 必须是 **https**(推送端点没有 http 的;顺带挡掉把内网地址写进来的情形);
 *  ② 长度上限 —— 苹果的端点大约 200 字符,给 2048 已经很宽,但别让它无界(这东西要落盘);
 *  ③ 两个 key 必须是 base64url 字符集,而且**解出来的字节数**分别是 65 / 16
 *    ——长度错了 `encryptPayload` 会抛,而那时已经在发推送的路径上了,挡在入口更好;
 *  ④ 只取这三个字段,手机多送的一律丢掉(浏览器的 `toJSON()` 还带 `expirationTime` 之类)。
 */
export function coercePushSubscription(arg: unknown): RemotePushSubscription | null {
  if (!arg || typeof arg !== 'object') return null
  const o = arg as Record<string, unknown>
  const endpoint = typeof o['endpoint'] === 'string' ? o['endpoint'] : ''
  if (!endpoint || endpoint.length > 2048 || !endpoint.startsWith('https://')) return null
  const keys = (o['keys'] && typeof o['keys'] === 'object' ? o['keys'] : {}) as Record<string, unknown>
  const p256dh = typeof keys['p256dh'] === 'string' ? keys['p256dh'] : ''
  const auth = typeof keys['auth'] === 'string' ? keys['auth'] : ''
  if (!/^[\w-]{1,200}$/.test(p256dh) || !/^[\w-]{1,64}$/.test(auth)) return null
  // base64url 解出来的字节数:未压缩 EC 点 65、auth secret 16。
  const bytes = (s: string): number => Math.floor((s.length * 3) / 4)
  if (bytes(p256dh) !== 65 || bytes(auth) !== 16) return null
  return { endpoint, keys: { p256dh, auth } }
}

/** 带文本的入参。`max` 之外的一律截断而不是拒绝 —— 少一句话好过整条丢掉。 */
export function argText(arg: unknown, key = 'text', max = 4000): string {
  if (!arg || typeof arg !== 'object') return ''
  const v = (arg as Record<string, unknown>)[key]
  return typeof v === 'string' ? v.slice(0, max) : ''
}

export type RemoteClientMsg =
  /**
   * 握手。`since` 是**上次收到的最后一个序号** —— 断线重连时报上来,服务端把之后的补齐。
   *
   * ⚠️ 重连是**一等路径,不是错误处理**:iOS 会丢弃后台标签页(不只是断 socket),
   * 锁屏十分钟再打开就是一个全新页面,而这期间 agent 可能干完了一整轮活。
   * 首次连接给 0 / 不给 —— 那时不该补历史(环里那点尾巴是半截,历史归冷底稿)。
   */
  | { t: 'hello'; proto: number; since?: number }
  | { t: 'ping'; id: string }
  /** 请求/响应靠客户端给的 `id` 配对;服务端原样回,自己从不发明 id。 */
  | { t: 'req'; id: string; op: RemoteOp; arg?: unknown }
  /**
   * 语音:`voice-begin` 开一段 → 若干**二进制帧**(16kHz/16-bit/mono PCM)→ `voice-end`。
   *
   * 为什么整段送而不是流式:桌面端已经从流式换成了「整段录音一次识别」——
   * 同一段 20 秒的话,流式要 10~17 秒(它按实时速度出字),批处理 1.6 秒就回来了,
   * 而我们本来就是说完一句才提交,流式那点"边说边出字"的优势一秒都用不上。
   *
   * 一条连接同时只有一段录音,所以二进制帧不用带 id —— 归属由 begin/end 之间的位置决定。
   */
  | { t: 'voice-begin'; id: string }
  | { t: 'voice-end'; id: string }

export type RemoteServerMsg =
  /**
   * `seq` 是此刻的最新序号(客户端拿它当游标起点);`gap` 为真表示**中间确实丢了东西**
   * 而且不知道丢了多少 —— 界面必须说出来,「以为看到了全部」是这里最坏的失效。
   *
   * `hosts` 是这台电脑**此刻的直连名字**(域名 + 本机地址;Host 白名单是它再并上 `relayHosts`)。
   *
   * `relayHosts` 是**中继**名字(见 {@link RemoteConfig.relayHosts}),原生端放进赛马的第二档:
   * 第一档跑够 {@link RELAY_HEAD_START_MS} 还没赢家、或者第一档提前全灭,才起这一档。
   * 刻意和 `hosts` 分开给 —— 并进去的话它就和直连同时起跑,"备用"这层意思就没了。
   *
   * ⚠️ 它只对**原生客户端**有意义:网页端只连得上地址栏那一个 origin,拿到别的名字也用不了。
   *    原生端相反 —— 它可以对 LAN 和 ZeroTier 两个地址**同时握手,谁先成功用谁**
   *    (在家/公司 LAN 可达时是毫秒级,根本等不到隧道重建)。那份候选名单的来源就是这儿:
   *    配对时 `/pair/claim` 给一份种子,之后每次连上用这个字段刷新 —— 不刷的话,
   *    LAN 那一侧换了网段就再也赛不动了,而那正是赛马要治的场景。
   *
   * ⚠️ 可选字段:老客户端读不到它照常跑(它本来也只认一个地址)。
   */
  | { t: 'welcome'; proto: number; device: string; seq: number; gap?: boolean; hosts?: string[]; relayHosts?: string[] }
  | { t: 'pong'; id: string }
  /**
   * 补齐结束、开始收实时帧。`count` 是补了几条,`gap` 见 welcome。
   *
   * ⚠️ **补齐和实时之间不能交叉**:`applyEvent` 不幂等(重放一条 tool start 会多一张卡),
   * 所以服务端是"补完才把这条连接接进扇出",这条消息就是那个交接点。
   */
  | { t: 'resumed'; seq: number; gap: boolean; count: number }
  | { t: 'res'; id: string; ok: true; data?: unknown }
  | { t: 'res'; id: string; ok: false; error: string }
  /** 主进程的广播原样转发(tasks:event / butler:event / agent:event …)。`seq` 见 hello.since。 */
  | { t: 'ev'; channel: string; payload: unknown; seq: number }

/** 相关性 id:客户端给,服务端只做校验和回显 —— 绝不拿它当任何 map 的键。 */
export function isCorrelationId(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(v)
}

/** 入站消息一律 UNTRUSTED,失败即拒(不猜、不补默认值)。 */
export function coerceClientMsg(raw: unknown): RemoteClientMsg | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (o['t'] === 'hello') {
    if (typeof o['proto'] !== 'number') return null
    const since = typeof o['since'] === 'number' && Number.isInteger(o['since']) && o['since'] >= 0 ? o['since'] : 0
    return { t: 'hello', proto: o['proto'], since }
  }
  if (o['t'] === 'ping') return isCorrelationId(o['id']) ? { t: 'ping', id: o['id'] } : null
  if (o['t'] === 'voice-begin') return isCorrelationId(o['id']) ? { t: 'voice-begin', id: o['id'] } : null
  if (o['t'] === 'voice-end') return isCorrelationId(o['id']) ? { t: 'voice-end', id: o['id'] } : null
  if (o['t'] === 'req') {
    if (!isCorrelationId(o['id'])) return null
    if (!REMOTE_OPS.includes(o['op'] as RemoteOp)) return null
    return { t: 'req', id: o['id'], op: o['op'] as RemoteOp, ...(o['arg'] !== undefined ? { arg: o['arg'] } : {}) }
  }
  return null
}
