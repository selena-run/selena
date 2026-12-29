// ─────────────────────────────────────────────────────────────────────────────
// harness 令牌 —— 控制面 ↔ 执行节点的共享密钥,**一台机器一份**,加密落盘(见下面 ⚠️)。
// MAIN PROCESS ONLY. 仿 model-config.ts / mcp.ts 的加密 sidecar。
// ─────────────────────────────────────────────────────────────────────────────
//
// 设计文档 §3 line 165:「令牌存控制面 safeStorage,不下发」。colima 这种「自管」远程 harness 的
// 令牌**不需要人来设**:它是同一个 app 两半之间的内部密钥。首次用时自动生成一条 ≥32 字符的随机
// 令牌、加密落盘,以后复用。
//
//   · mac 客户端:拿它做 `Authorization: Bearer <token>`(remote-connection.ts)。
//   · VM 节点:经 ssh 注入拿到**同一份**做 `SELENA_NODE_TOKEN`(colima-node.ts)。
//
// 键是 `vmKeyOf(harness)`(哪台机器),不是引擎记录的 id:一台 VM 上的几条引擎记录连的是同一个节点进程,
// 而那个进程只认一个令牌。
//
// 同源 ⇒ 天然匹配,不存在「两边配不上」的对表问题。密钥盒不可用时一律返回 null ——
// 调用方据此 fail-closed(不连、报人话),**绝不明文降级**(口径同 phone-store.ts 那条 ⚠️)。
//
// ⚠️ 2026-09-04:加密从 `safeStorage` 换成 `secret-box`(理由见那个文件的头注 —— 一句话:
//    safeStorage 会让**每次重装后首启弹一次钥匙串框**,而这个文件锁着的正是执行节点的令牌,
//    不输密码就连不回 VM,自举重装因此没法闭环)。签名逐字相同,下面的逻辑一个字没改。

import { randomBytes } from 'crypto'
import { secretBox } from '../secret-box'
import { createSecretStore } from '../secret-store'

// path/available/read(enc)/write(enc)/decrypt(单值) 这一层下沉到了 `secret-store.ts`(P2-5);
// 这里只留「机器 → 共享令牌」这个具体形状 + get-or-create 语义。
const secrets = createSecretStore('harness-secrets.json')

/** 一条 64 hex 字符(32 字节)随机令牌 —— 满足节点侧「≥32 字符」且对 env/argv 安全(纯 [0-9a-f])。 */
function freshToken(): string {
  return randomBytes(32).toString('hex')
}

/**
 * 取某台机器(`vmKeyOf`)的共享令牌;没有就**生成并落盘**再返回(get-or-create)。
 *
 * 密钥盒不可用 → null;写盘失败 → null。解不开旧密文(换过密钥文件 / 从别的机器拷来的)当作没有,
 * 重新生成覆盖(旧节点连不上无所谓,反正要靠新令牌重新握手)。
 */
export function getHarnessToken(vmKey: string): string | null {
  if (!secrets.available()) return null
  const enc = secrets.read()
  const existing = enc[vmKey]
  if (existing) {
    const decrypted = secrets.decrypt(existing)
    if (decrypted !== null) return decrypted
    // 解不开:落到下面重新生成覆盖。
  }
  const token = freshToken()
  try {
    enc[vmKey] = secretBox.encryptString(token).toString('base64')
  } catch {
    return null
  }
  if (!secrets.write(enc)) return null
  return token
}

/** 清掉某台机器的令牌(轮换密钥 / 排障用)。不存在也算成功。 */
export function clearHarnessToken(vmKey: string): boolean {
  const enc = secrets.read()
  if (!(vmKey in enc)) return true
  delete enc[vmKey]
  return secrets.write(enc)
}

/** 这台机器上能不能给 harness 存密钥(密钥盒是否可用)。UI / 调用方据此说清原因。 */
export function harnessSecretsAvailable(): boolean {
  return secrets.available()
}
