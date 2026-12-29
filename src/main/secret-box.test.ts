import { describe, it, expect, vi, beforeEach } from 'vitest'

// electron 在模块作用域被 import,给最小桩;每份测试用**独立**临时目录(口径同 account-store.test.ts)。
const userData = mkdtempSync(join(tmpdir(), 'selena-secretbox-'))
vi.mock('electron', () => ({
  app: { getPath: () => userData }
}))

import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { __resetSecretBoxForTest, secretBox } from './secret-box'

const keyFile = (): string => join(userData, 'secret.key')

beforeEach(() => {
  rmSync(keyFile(), { force: true })
  __resetSecretBoxForTest()
})

describe('加解密往返', () => {
  it('加密再解密 = 原文(含中文、空串、长文本)', () => {
    for (const plain of ['hello', '中文密钥 🔐', '', 'x'.repeat(10_000)]) {
      expect(secretBox.decryptString(secretBox.encryptString(plain))).toBe(plain)
    }
  })

  it('同一段明文两次加密的密文不同(iv 是随机的)—— 否则密文可比对,能看出"这两个账号令牌一样"', () => {
    const a = secretBox.encryptString('same').toString('base64')
    const b = secretBox.encryptString('same').toString('base64')
    expect(a).not.toBe(b)
    expect(secretBox.decryptString(Buffer.from(a, 'base64'))).toBe('same')
  })

  it('密文带 SB1 魔数,且长度 = 3 + 12 + 16 + 明文', () => {
    const enc = secretBox.encryptString('abcd')
    expect(enc.subarray(0, 3).toString('ascii')).toBe('SB1')
    expect(enc.length).toBe(3 + 12 + 16 + 4)
  })

  it('★ 密文被改一个字节 → 抛,而不是给出错的明文(GCM 的认证标签)', () => {
    const enc = secretBox.encryptString('转账 100 元')
    enc[enc.length - 1] ^= 0xff
    expect(() => secretBox.decryptString(enc)).toThrow()
  })

  it('★ 不认识的格式(旧 safeStorage 密文 / 随便一段字节)一律抛,不回落、不猜', () => {
    // 2026-09-04:曾经这里会回落给 safeStorage 解一次;那套过渡逻辑已删(见 secret-box.ts
    // 头注 —— 单机应用,迁移只发生一次,已经在这台唯一的机器上完成过)。现在的行为是抛,
    // 表现是"这条凭据要重新登录",不是"静默给一段错的明文"。
    const v10ish = Buffer.concat([Buffer.from('v10', 'ascii'), Buffer.from('老令牌', 'utf8')])
    expect(() => secretBox.decryptString(v10ish)).toThrow()
  })
})

describe('密钥文件', () => {
  it('首次加密会建出密钥文件,32 字节、权限 600', () => {
    secretBox.encryptString('x')
    const st = statSync(keyFile())
    expect(st.size).toBe(32)
    expect(st.mode & 0o777).toBe(0o600)
  })

  it('权限被放宽 → 自愈回 600(从备份恢复/手贱 chmod 的现实路径)', () => {
    secretBox.encryptString('x')
    chmodSync(keyFile(), 0o644)
    __resetSecretBoxForTest()
    expect(secretBox.isEncryptionAvailable()).toBe(true)
    expect(statSync(keyFile()).mode & 0o777).toBe(0o600)
  })

  it('★ 密钥文件长度不对 → isEncryptionAvailable 变 false,**不重新生成**', () => {
    secretBox.encryptString('x')
    const before = readFileSync(keyFile())
    writeFileSync(keyFile(), Buffer.alloc(7))
    __resetSecretBoxForTest()
    // 这一条是本文件最重要的断言:重新生成会把所有已存凭据静默变成解不开的垃圾,
    // 而五个调用面都 catch 住解密异常当"没存过" —— 用户看到的是"令牌全没了"且零报错。
    expect(secretBox.isEncryptionAvailable()).toBe(false)
    expect(readFileSync(keyFile()).length).toBe(7)
    expect(before.length).toBe(32)
    expect(() => secretBox.encryptString('y')).toThrow()
  })

  it('换一把密钥之后,旧密文解不开(抛,不静默)', () => {
    const enc = secretBox.encryptString('secret')
    rmSync(keyFile(), { force: true })
    __resetSecretBoxForTest()
    secretBox.encryptString('makes a new key')
    expect(() => secretBox.decryptString(enc)).toThrow()
  })
})
