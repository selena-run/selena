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
}

const configPath = (): string => join(app.getPath('userData'), 'remote-config.json')
// path/available/read/write/decrypt(单值) 这一层下沉到了 `secret-store.ts`(P2-5);这里只留
// `Secrets`(pepper/tokens)这个具体形状。
const secrets = createSecretStore<Secrets>('remote-secrets.json')
/** 证书目录。CA 在这儿。 */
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
