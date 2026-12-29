// 手机远程的落盘 —— 明文 config + 加密 secrets 两个文件(加密走 secret-box,见下面第二条 ⚠️),
// 形状照抄 model-config.ts / stt-secrets.ts(全仓第三处用这个范式)。
//
// 分两个文件是刻意的:`remote-config.json` 里全是要显示给人看的东西(开关、地址、端口、
// 配对过哪几台设备),备份里能看到、拿去 diff 也无所谓;而 `remote-secrets.json` 里是
// **pepper + 每台设备的令牌哈希**,加密存。所以从备份里翻出这两个文件,你能知道"他配对过
// 一台叫 iPhone 的设备",但拿不到任何能用来登录的东西。
//
// ⚠️ **密钥盒不可用时整个功能禁用,不给明文降级** —— 这里的凭据换来的是一个有终端权限的 AI,
// 比网关令牌的分量重得多。model-config 那边不可用只是"存不了令牌",这边是"不许开"。
//
// ⚠️ 这条纪律 2026-09-04 换过一次**判据**,但一个字都没有放松,别把它读成"现在恒真了":
//   · 旧判据:`safeStorage.isEncryptionAvailable()` —— 钥匙串能不能用;
//   · 新判据:`secretBox.isEncryptionAvailable()` —— **密钥文件能不能建/能不能读**
//     (盘满、目录只读、文件被截断都会让它变 false,见 secret-box.ts 的 `loadOrCreateKey`)。
//   换后端的理由(safeStorage 会让每次重装后首启弹一次钥匙串框、卡住连回执行节点)见那个文件
//   的头注。**要验的东西没变**:拿一台 fail 掉的机器,确认这个功能是明着关掉、而不是退回明文。

import { app } from 'electron'
import { secretBox } from './secret-box'
import { createSecretStore } from './secret-store'
import { join } from 'node:path'
import { createWriter, readJson } from './store-file'
import {
  coerceDevice,
  coerceRemoteConfig,
  DEFAULT_REMOTE_CONFIG,
  MAX_DEVICES,
  uniqueDeviceLabel,
  type RemoteConfig,
  type RemoteDevice
} from '../shared/remote'

interface Persisted {
  version: number
  config: RemoteConfig
  devices: RemoteDevice[]
}

interface Secrets {
  /** base64(secretBox.encryptString(hex pepper)) */
  pepper?: string
  /** deviceId → HMAC-SHA256(pepper, token) 的 hex。 */
  tokens?: Record<string, string>
  /**
   * base64(secretBox.encryptString(JSON 的 {publicKey, privateKey}))—— 推送用的 VAPID 密钥对。
   *
   * ⚠️ **一旦生成就不该再变。** 公钥是订阅的一部分:换了它,已有的订阅全部失效,而失效的方式
   * 是苹果**静默**用 401 拒掉(手机上不会有任何提示,只是从此再也收不到推送)。这和 pepper
   * 正好相反 —— pepper 轮换是一种安全动作(让旧令牌作废),而这个轮换是一次事故。
   * 所以这里没有、也别加「轮换 VAPID」那种入口。
   */
  vapid?: string
  /**
   * deviceId → base64(secretBox.encryptString(JSON 的 PushSubscription))。
   *
   * **按 deviceId 挂**,于是吊销一台手机就连带删掉它的订阅(见 revokeDevice)—— 不然
   * "这台手机已经不被认了,但还在收推送"就成立了,而那正是吊销要防的事。
   *
   * 加密存的理由:里面那个 `auth` 是 16 字节的共享 secret,拿到它 + endpoint 就能给他手机
   * 推任意通知。它比"配对过一台叫 iPhone 的设备"敏感得多,属于 secrets 那一侧。
   */
  pushSubs?: Record<string, string>
}

const configPath = (): string => join(app.getPath('userData'), 'remote-config.json')
// path/available/read/write/decrypt(单值) 这一层下沉到了 `secret-store.ts`(P2-5);这里只留
// `Secrets`(pepper/tokens/vapid/pushSubs)这个具体形状。
const secrets = createSecretStore<Secrets>('remote-secrets.json')
/** 证书目录。CA 在这儿,设置页的「在访达中显示」也指这儿。 */
export const certDir = (): string => join(app.getPath('userData'), 'remote-tls')

function coerce(raw: unknown): Persisted {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const devices: RemoteDevice[] = []
  if (Array.isArray(o['devices'])) {
    for (const d of o['devices']) {
      const dev = coerceDevice(d)
      if (dev && devices.length < MAX_DEVICES) devices.push(dev)
    }
  }
  return { version: 1, config: coerceRemoteConfig(o['config']), devices }
}

let cache: Persisted | null = null

function load(): Persisted {
  if (!cache) cache = readJson(configPath(), coerce) ?? { version: 1, config: { ...DEFAULT_REMOTE_CONFIG }, devices: [] }
  return cache
}

// 单实例、整份覆写(不需要 `rebase`)——`persist()` 的调用点全都先 `load()` 过一遍,
// `cache` 在 `schedule()` 真正触发时恒非 null,`?? load()` 只是给类型兜底、实际走不到。
const writer = createWriter(configPath, () => cache ?? load())

function persist(): void {
  writer.schedule()
}

export function secureAvailable(): boolean {
  return secrets.available()
}

// ── 配置 ──────────────────────────────────────────────────────────────────────

export function getRemoteConfig(): RemoteConfig {
  return load().config
}

export function setRemoteConfig(patch: unknown): RemoteConfig {
  const cur = load()
  const p = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>
  cur.config = coerceRemoteConfig({ ...cur.config, ...p })
  persist()
  return cur.config
}

// ── 设备 ──────────────────────────────────────────────────────────────────────

export function listDevices(): RemoteDevice[] {
  return load().devices
}

export function getDevice(id: string): RemoteDevice | null {
  return load().devices.find((d) => d.id === id) ?? null
}

export function addDevice(device: RemoteDevice, tokenHash: string): boolean {
  const cur = load()
  if (cur.devices.length >= MAX_DEVICES) return false
  const sec = readSecrets()
  sec.tokens = { ...(sec.tokens ?? {}), [device.id]: tokenHash }
  if (!writeSecrets(sec)) return false
  // 去重发生在**落盘这一刻**、而不是手机那边:重名与否只有这份列表知道(手机不知道
  // 电脑上已经有几台叫 iPhone 的)。见 uniqueDeviceLabel。
  cur.devices.push({ ...device, label: uniqueDeviceLabel(device.label, cur.devices.map((d) => d.label)) })
  persist()
  return true
}

/** 最后活跃时间。**去抖到分钟**:手机切后台会疯狂重连,每次都写盘是纯浪费。 */
export function touchDevice(id: string, at: number = Date.now()): void {
  const cur = load()
  const d = cur.devices.find((x) => x.id === id)
  if (!d) return
  const prev = d.lastSeenAt ? Date.parse(d.lastSeenAt) : 0
  if (at - prev < 60_000) return
  d.lastSeenAt = new Date(at).toISOString()
  persist()
}

export function renameDevice(id: unknown, label: unknown): RemoteDevice | null {
  const cur = load()
  const d = cur.devices.find((x) => x.id === id)
  if (!d) return null
  const next = coerceDevice({ ...d, label })
  if (!next) return null
  d.label = next.label
  persist()
  return d
}

/** 吊销一台。令牌哈希和设备记录一起删 —— 只删一半就是"看着吊销了其实还能登"。 */
export function revokeDevice(id: unknown): boolean {
  const cur = load()
  const i = cur.devices.findIndex((d) => d.id === id)
  if (i < 0) return false
  const sec = readSecrets()
  if (sec.tokens) delete sec.tokens[cur.devices[i]!.id]
  // 推送订阅也一起删 —— 不删的话「这台手机已经不被认了,但还在收推送」就成立,
  // 而那正是吊销要防的事(订阅是独立于令牌的一条通路,苹果不认我们的吊销)。
  if (sec.pushSubs) delete sec.pushSubs[cur.devices[i]!.id]
  writeSecrets(sec)
  cur.devices.splice(i, 1)
  persist()
  return true
}

/**
 * 全部吊销。**顺带轮换 pepper** —— 这样即使有人早就把 secrets 文件拷走了,
 * 那份拷贝里的哈希也再也对不上任何令牌。
 */
export function revokeAllDevices(): void {
  const cur = load()
  cur.devices = []
  persist()
  // ⚠️ `writeSecrets({})` 把 **VAPID 密钥也一起清掉**了 —— 这是刻意的:「全部吊销」的语义就是
  //    "这台电脑和所有手机的关系归零"。下次开推送会生成新的一对,而旧订阅本来也随设备一起没了。
  //    (单台吊销走 revokeDevice,那条只删那台的订阅、不动 VAPID。)
  writeSecrets({})
}

// ── 秘密 ──────────────────────────────────────────────────────────────────────

function readSecrets(): Secrets {
  return secrets.read()
}

function writeSecrets(s: Secrets): boolean {
  return secrets.write(s)
}

/** 令牌哈希表(deviceId → hex)。 */
export function tokenHashes(): Record<string, string> {
  return readSecrets().tokens ?? {}
}

/**
 * pepper。第一次用时生成并加密落盘;密钥盒不可用时返回 null —— 调用方据此
 * 拒绝启动整个功能,而不是退回明文。
 */
export function getPepper(mint: () => Buffer): Buffer | null {
  if (!secureAvailable()) return null
  const sec = readSecrets()
  if (sec.pepper) {
    const dec = secrets.decrypt(sec.pepper)
    if (dec !== null) return Buffer.from(dec, 'hex')
    // 解不开(换了机器 / 密钥文件变了):当作没有,重新生成。副作用是已配对的设备全部失效 ——
    // 这是对的,因为它们的哈希本来也验不过了。
  }
  const pepper = mint()
  sec.pepper = secretBox.encryptString(pepper.toString('hex')).toString('base64')
  if (!writeSecrets(sec)) return null
  return pepper
}

// ── 推送(VAPID 密钥 + 每台设备的订阅)──────────────────────────────────────

/**
 * VAPID 密钥对。第一次用时生成并加密落盘,之后**永远**返回同一对(见 `Secrets.vapid` 上的
 * 那条 ⚠️)。密钥盒不可用时返回 null —— 调用方据此不给推送,而不是退回明文存私钥。
 *
 * ⚠️ 解不开的时候(换了机器 / 密钥文件变了)**刻意不重新生成**,而是返回 null。这和 pepper
 *    那条相反,值得说清为什么:pepper 解不开时旧令牌本来也验不过了,重新生成没有损失;
 *    而 VAPID 解不开时,手机上那些订阅**还是活的**、只是我们再也签不出它们认的 JWT ——
 *    这时候悄悄换一对新的,结果是"推送看起来配好了,但一条都到不了",而且没有任何报错。
 *    宁可返回 null 让调用方说一句"推送坏了,重新开一次通知"。
 */
export function getVapidKeys(mint: () => { publicKey: string; privateKey: string }): { publicKey: string; privateKey: string } | null {
  if (!secureAvailable()) return null
  const sec = readSecrets()
  if (sec.vapid) {
    const dec = secrets.decrypt(sec.vapid)
    if (dec !== null) {
      try {
        const o = JSON.parse(dec) as { publicKey?: unknown; privateKey?: unknown }
        if (typeof o.publicKey === 'string' && typeof o.privateKey === 'string') return { publicKey: o.publicKey, privateKey: o.privateKey }
      } catch {
        /* 落到下面那句 null —— 见上面那条 ⚠️,这里绝不能重新生成 */
      }
    }
    return null
  }
  const keys = mint()
  sec.vapid = secretBox.encryptString(JSON.stringify(keys)).toString('base64')
  if (!writeSecrets(sec)) return null
  return keys
}

/** 记下一台设备的推送订阅(同一台再订就覆盖 —— 系统换 token 之后 endpoint 会变)。 */
export function setPushSubscription(deviceId: string, sub: unknown): boolean {
  if (!secureAvailable()) return false
  // 只认真有这台设备的 —— 未知 deviceId 写进来就是一条永远不会被清掉的孤儿订阅
  // (吊销时按 deviceId 删,而它对不上任何设备)。
  if (!getDevice(deviceId)) return false
  const sec = readSecrets()
  sec.pushSubs = { ...(sec.pushSubs ?? {}), [deviceId]: secretBox.encryptString(JSON.stringify(sub)).toString('base64') }
  return writeSecrets(sec)
}

export function removePushSubscription(deviceId: string): void {
  const sec = readSecrets()
  if (!sec.pushSubs?.[deviceId]) return
  delete sec.pushSubs[deviceId]
  writeSecrets(sec)
}

/**
 * 谁在等推送。回的是 `[deviceId, subscription]` 的列表 —— **带上 deviceId**,因为发失败
 * (404/410 = 订阅死了)时要按它把这一条删掉。
 *
 * 解不开的那几条**跳过、不报错**:它们多半是换机器之后留下的,而这个函数在发推送的路径上,
 * 不该因为一条坏记录就一台都推不出去。
 */
export function listPushSubscriptions(): Array<{ deviceId: string; sub: { endpoint: string; keys: { p256dh: string; auth: string } } }> {
  if (!secureAvailable()) return []
  const out: Array<{ deviceId: string; sub: { endpoint: string; keys: { p256dh: string; auth: string } } }> = []
  for (const [deviceId, enc] of Object.entries(readSecrets().pushSubs ?? {})) {
    const dec = secrets.decrypt(enc)
    if (dec === null) continue
    try {
      const o = JSON.parse(dec) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } }
      if (typeof o.endpoint === 'string' && typeof o.keys?.p256dh === 'string' && typeof o.keys?.auth === 'string') {
        out.push({ deviceId, sub: { endpoint: o.endpoint, keys: { p256dh: o.keys.p256dh, auth: o.keys.auth } } })
      }
    } catch {
      /* 见上面那段:跳过坏的那条,别让它挡住别的设备 */
    }
  }
  return out
}

/** 测试/重置用。 */
export function __resetRemoteStoreCache(): void {
  cache = null
}
