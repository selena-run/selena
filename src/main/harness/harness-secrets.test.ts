import { describe, it, expect, vi } from 'vitest'

// harness-secrets 在模块作用域 import electron(app.getPath) 和 secret-box,两个都给最小可用桩:
// 加密= 加前缀、解密= 去前缀(仿 mcp.test.ts),这样能真跑一遍 get-or-create 的往返。
// 用 mkdtempSync 而不是写死路径 —— 本文件真写盘 + rmSync,写死路径会在并发 vitest 下互相踩
// (口径同 model-config.test.ts 头部那条 ⚠️)。
import { mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const userData = mkdtempSync(join(tmpdir(), 'selena-harness-sec-'))
let encAvailable = true
vi.mock('electron', () => ({ app: { getPath: () => userData } }))
// ⚠️ 2026-09-04:加密后端从 `safeStorage` 换成了 `secret-box`(理由见那个文件的头注),所以桩
//    也跟着搬 —— 这里 mock 的**不再是 electron**。真实的加解密由 secret-box.test.ts 覆盖,
//    本文件要验的仍然是同一件事:**存储不可用时 fail-closed,绝不明文降级**。
vi.mock('../secret-box', () => ({
  secretBox: {
    isEncryptionAvailable: () => encAvailable,
    encryptString: (s: string) => {
      if (!encAvailable) throw new Error('密钥盒不可用')
      return Buffer.from(`enc:${s}`, 'utf8')
    },
    decryptString: (b: Buffer) => b.toString('utf8').replace(/^enc:/, '')
  }
}))

import { getHarnessToken, clearHarnessToken, harnessSecretsAvailable } from './harness-secrets'

describe('harness-secrets · 令牌 get-or-create', () => {
  it('首次调用生成并落盘,再次调用拿到同一份(持久稳定)', () => {
    encAvailable = true
    const t1 = getHarnessToken('colima')
    expect(t1).toBeTruthy()
    expect(t1).toMatch(/^[0-9a-f]{64}$/) // 32 字节 hex,满足节点侧 ≥32 且 env/argv 安全
    const t2 = getHarnessToken('colima')
    expect(t2).toBe(t1) // get-or-create:第二次是 get,不重新生成
  })

  it('不同机器各自一份,互不相同', () => {
    encAvailable = true
    const a = getHarnessToken('colima:default')
    const b = getHarnessToken('colima:other')
    expect(a).toBeTruthy()
    expect(b).toBeTruthy()
    expect(a).not.toBe(b)
  })

  it('clear 后再取会生成一条新的(轮换)', () => {
    encAvailable = true
    const before = getHarnessToken('rotate-me')
    expect(clearHarnessToken('rotate-me')).toBe(true)
    const after = getHarnessToken('rotate-me')
    expect(after).toBeTruthy()
    expect(after).not.toBe(before)
  })

  it('密钥盒不可用 → null(fail-closed,绝不明文降级)', () => {
    encAvailable = false
    expect(harnessSecretsAvailable()).toBe(false)
    expect(getHarnessToken('colima-2')).toBeNull()
  })
})
