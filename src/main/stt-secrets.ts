// ─────────────────────────────────────────────────────────────────────────────
// Speech-to-text (火山引擎 Seed-ASR) credentials + config — MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// The AppID + Access Token are encrypted with Electron `safeStorage` into
// `userData/stt-secrets.json` and NEVER leave the main process — the renderer only
// learns WHICH fields are set (never the values), exactly like the MCP secrets in
// mcp.ts. Non-secret config (resource id + hotwords) lives in plain `stt-config.json`.

import { readFileSync } from 'fs'
import { createWriter } from './store-file'
import { join } from 'path'
import { app } from 'electron'
import { secretBox } from './secret-box'
import { createSecretStore } from './secret-store'
import type { SttConfig, SttStatus } from '../shared/stt'

// 录音文件识别 **2.0**(Doubao-录音文件识别2.0)。1.0 是 volc.bigasr.auc;2.0 官方卖点正是
// "专有名词、人名、地名、品牌名称及易混淆多音字的上下文推理",而那正是我们错得最多的地方。
// 用别的套餐的用户可以在设置里改。
export const DEFAULT_RESOURCE_ID = 'volc.seedasr.auc'

/**
 * 流式(sauc)时代留在磁盘上的 resource id 要自动迁走 —— 识别已经换成录音文件接口了,
 * 拿一个 `volc.bigasr.sauc.duration` 去请求 auc 只会得到 "resourceId is not allowed",
 * 而用户看到的是"语音坏了",他既不知道为什么、也不知道该把这一串改成什么。
 * 这种升级带来的脏数据应该由代码自己咽下去,不该变成一条要人去读的错误信息。
 */
function migrateResourceId(stored: string): string {
  return /\.sauc\./.test(stored) ? DEFAULT_RESOURCE_ID : stored
}

function configPath(): string {
  return join(app.getPath('userData'), 'stt-config.json')
}

// ── encrypted credentials ─────────────────────────────────────────────────────
// path/available/read/write/decrypt 这一层下沉到了 `secret-store.ts`(P2-5);这里只留
// 「appId/accessToken 两个字段」这个具体形状。
const secrets = createSecretStore('stt-secrets.json')

export function sttSecretsAvailable(): boolean {
  return secrets.available()
}

/** Decrypted credentials for the ASR client. Null unless BOTH fields are present. */
export function getSttCredentials(): { appId: string; accessToken: string } | null {
  const enc = secrets.read()
  const appId = secrets.decrypt(enc['appId'])
  const accessToken = secrets.decrypt(enc['accessToken'])
  if (!appId || !accessToken) return null
  return { appId, accessToken }
}

/**
 * Store credentials. Only non-empty fields are updated (empty = leave unchanged),
 * so the UI can show password placeholders and re-save one field at a time.
 * Returns false if secure storage is unavailable, or the store refused to write (the file exists but
 * can't be read — overwriting it would wipe the other field; see secret-store's `write`).
 */
export function setSttCredentials(appId: unknown, accessToken: unknown): boolean {
  if (!secrets.available()) return false
  const enc = secrets.read()
  if (typeof appId === 'string' && appId.trim()) {
    enc['appId'] = secretBox.encryptString(appId.trim()).toString('base64')
  }
  if (typeof accessToken === 'string' && accessToken.trim()) {
    enc['accessToken'] = secretBox.encryptString(accessToken.trim()).toString('base64')
  }
  return secrets.write(enc)
}

// ── plain config (resource id + hotwords) ─────────────────────────────────────
// P4-2:原来每次现读现写、无中间态。补一层缓存(同 tool-policy.ts 那批)——不然
// `setSttConfig` 之后去抖窗口内的 `getSttConfig()`(组装会话 STT 选项时现读现用)会读到
// 磁盘上的旧文件。
let cache: SttConfig | null = null
const writer = createWriter(configPath, () => cache ?? { resourceId: DEFAULT_RESOURCE_ID, hotwords: [], mobileDirect: true })

export function getSttConfig(): SttConfig {
  if (cache) return cache
  try {
    const o = JSON.parse(readFileSync(configPath(), 'utf8')) as Record<string, unknown>
    const stored = typeof o['resourceId'] === 'string' && o['resourceId'].trim() ? (o['resourceId'] as string) : DEFAULT_RESOURCE_ID
    const resourceId = migrateResourceId(stored)
    const hotwords = Array.isArray(o['hotwords']) ? o['hotwords'].filter((x): x is string => typeof x === 'string') : []
    // 默认**开**:没写过这个字段的老配置也享受手机直连。见 SttConfig.mobileDirect 的取舍。
    const mobileDirect = o['mobileDirect'] !== false
    cache = { resourceId, hotwords, mobileDirect }
  } catch {
    cache = { resourceId: DEFAULT_RESOURCE_ID, hotwords: [], mobileDirect: true }
  }
  return cache
}

export function setSttConfig(patch: unknown): SttConfig {
  const cur = getSttConfig()
  const p = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>
  const next: SttConfig = {
    resourceId: typeof p['resourceId'] === 'string' && p['resourceId'].trim() ? migrateResourceId((p['resourceId'] as string).trim()) : cur.resourceId,
    hotwords: Array.isArray(p['hotwords'])
      ? (p['hotwords'] as unknown[]).filter((x): x is string => typeof x === 'string').map((s) => s.trim()).filter(Boolean)
      : cur.hotwords,
    mobileDirect: typeof p['mobileDirect'] === 'boolean' ? p['mobileDirect'] : cur.mobileDirect
  }
  cache = next
  writer.schedule()
  return next
}

/** 测试用:丢掉内存缓存,下次 `getSttConfig()` 重新读盘。 */
export function __resetSttConfigForTest(): void {
  cache = null
}

/** What the renderer is allowed to see: which fields are set + the non-secret config. */
export function sttStatus(): SttStatus {
  const enc = secrets.read()
  const cfg = getSttConfig()
  return {
    available: sttSecretsAvailable(),
    hasAppId: Boolean(enc['appId']),
    hasAccessToken: Boolean(enc['accessToken']),
    resourceId: cfg.resourceId,
    hotwords: cfg.hotwords,
    mobileDirect: cfg.mobileDirect
  }
}
