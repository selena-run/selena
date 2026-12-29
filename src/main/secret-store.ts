// ─────────────────────────────────────────────────────────────────────────────
// 加密 sidecar 的共用底座 —— MAIN PROCESS ONLY.(架构优化计划 P2-5)
// ─────────────────────────────────────────────────────────────────────────────
//
// `secretsPath()/secureAvailable()/readEnc()/decrypt()/writeEnc()` 这五件套曾在
// account-store.ts / stt-secrets.ts / mcp.ts / phone-store.ts / harness/harness-secrets.ts
// 里逐字重复(密钥盒读写这一层,不是每份文件自己存的那个具体形状)。这里只收口这一层:
// `userData/<filename>` 这份 JSON 文件「按 secret-box 加密」的读/写/单值解密,**不管文件里
// 装的是什么形状**(有的是 `Record<string,string>` 的密钥表,phone-store.ts 是一个带
// pepper/tokens/vapid/pushSubs 字段的结构体)——那是每个消费者自己的 `coerce`,不下沉。
//
// 纯粹的实现下沉:5 处消费者原来的行为(报错文案、fail-closed 判据、"解不开当作没有"的
// 静默降级)一个字都没改,只是抽出来一处写。
//
// ⚠️ 读失败分三种,不能一律当 `{}`(2026-12-22,optimization-review-2026-12-22.md 0-4):
//   · 不存在(ENOENT)→ `{}`,首次启动的正常路径。
//   · 读不出来(EACCES / EIO / EMFILE …)→ 文件**可能完好**。仍回 `{}`(read 永不抛),但**封住 write**,
//     直到下一次读成功:消费者都是「read → 改一个键 → write 整份」,不封的话一次瞬时 I/O 错误就把
//     别的账号 / 节点 / MCP 的令牌整份盖成只剩这一个键。
//   · 读得出、不是 JSON 对象 → 原文另存 `.corrupt`(同 store-file 的 readJson,同一份内容只留痕一次),
//     再回 `{}`、放行写:坏掉的内容已经保住了,封写只会让用户之后永远存不进新令牌。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import { secretBox } from './secret-box'
import { quarantineCorrupt, writeJsonAtomic } from './store-file'

export interface SecretStore<T = Record<string, string>> {
  /** `userData/<filename>` 的绝对路径。 */
  path(): string
  /** 密钥盒这一刻能不能用。抛也当不可用(fail-closed,永不抛)。 */
  available(): boolean
  /**
   * 读整份文件。不存在 / 读不出来 / 解析失败 / 不是对象 → `{}`(永不抛)。
   * 解析失败、不是对象时原文另存 `<file>.corrupt`;读不出来时封住 {@link write},见文件头。
   */
  read(): T
  /**
   * 原子写整份文件(不缩进,和原 5 处一致)。永不抛,返回是否写成功。
   * 最近一次 {@link read} 是「读不出来」(不是不存在)时拒写、返回 false —— 文件可能完好,
   * 拿 `{}` 改出来的那份去覆写会抹掉里面别的密钥。
   */
  write(value: T): boolean
  /**
   * 解密一段 base64 密文。`enc` 是 falsy(没设过)、密钥盒不可用、或解不开(换过密钥文件 /
   * 密文损坏)—— 三种情况一律返回 `null`,不抛、不区分。调用方据此各自决定后续动作
   * (有的直接判"没设过",有的落到"当作没有,重新生成覆盖")。
   */
  decrypt(enc: string | undefined): string | null
}

/** 建一份「`userData/<filename>` 按 secret-box 加密」的读写句柄。 */
export function createSecretStore<T = Record<string, string>>(filename: string): SecretStore<T> {
  const path = (): string => join(app.getPath('userData'), filename)

  const available = (): boolean => {
    try {
      return secretBox.isEncryptionAvailable()
    } catch {
      return false
    }
  }

  /** 最近一次读是「读不出来」(不是 ENOENT)时的那个错误;非 null 时 write 拒写。 */
  let unreadable: unknown = null
  /** 已经另存过 `.corrupt` 的那份原文 —— 每次 read 都会走到,同一份坏内容只留痕、只喊一次。 */
  let quarantined: string | null = null

  const read = (): T => {
    let text: string
    try {
      text = readFileSync(path(), 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        unreadable = null
      } else {
        if (!unreadable) console.error(`[secret-store] ${filename} 读不出来,先不写它(免得抹掉里面的密钥):`, err)
        unreadable = err
      }
      return {} as T
    }
    unreadable = null
    let o: unknown
    let bad: unknown = null
    try {
      o = JSON.parse(text)
      if (!o || typeof o !== 'object') bad = new Error('内容不是 JSON 对象')
    } catch (err) {
      bad = err
    }
    if (bad) {
      if (quarantined !== text) {
        quarantined = text
        quarantineCorrupt(path(), bad)
      }
      return {} as T
    }
    return o as T
  }

  const write = (value: T): boolean => {
    if (unreadable) {
      console.error(`[secret-store] ${filename} 上次读不出来(不是不存在),拒绝覆写:`, unreadable)
      return false
    }
    return writeJsonAtomic(path(), value, false)
  }

  const decrypt = (enc: string | undefined): string | null => {
    if (!enc || !available()) return null
    try {
      return secretBox.decryptString(Buffer.from(enc, 'base64'))
    } catch {
      return null
    }
  }

  return { path, available, read, write, decrypt }
}
