import { describe, it, expect, vi } from 'vitest'

// 仿 mcp.test.ts / harness-secrets.test.ts:加密后端整块桩掉(加前缀/去前缀),电脑 userData
// 用独立临时目录(mkdtempSync)——并发 vitest 不共享 /tmp/selena-test。
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const userData = mkdtempSync(join(tmpdir(), 'selena-secret-store-'))
let encAvailable = true
vi.mock('electron', () => ({ app: { getPath: () => userData } }))
vi.mock('./secret-box', () => ({
  secretBox: {
    isEncryptionAvailable: () => encAvailable,
    encryptString: (s: string) => {
      if (!encAvailable) throw new Error('密钥盒不可用')
      return Buffer.from(`enc:${s}`, 'utf8')
    },
    decryptString: (b: Buffer) => {
      const s = b.toString('utf8')
      if (!s.startsWith('enc:')) throw new Error('密文格式不对')
      return s.slice('enc:'.length)
    }
  }
}))

import { createSecretStore } from './secret-store'

describe('createSecretStore', () => {
  const clean = (): void => {
    rmSync(userData, { recursive: true, force: true })
  }

  it('path() 落在 userData 下', () => {
    clean()
    const store = createSecretStore('foo-secrets.json')
    expect(store.path()).toBe(join(userData, 'foo-secrets.json'))
  })

  it('available() 反映密钥盒可用性,抛出时按 false 处理', () => {
    clean()
    encAvailable = true
    expect(createSecretStore('foo-secrets.json').available()).toBe(true)
    encAvailable = false
    expect(createSecretStore('foo-secrets.json').available()).toBe(false)
    encAvailable = true
  })

  it('read() 在文件不存在 / 不是对象 / 坏 JSON 时一律返回 {}', () => {
    clean()
    const store = createSecretStore('foo-secrets.json')
    expect(store.read()).toEqual({})
  })

  it('write() 之后 read() 能原样读回;文件确实落了盘', () => {
    clean()
    const store = createSecretStore('foo-secrets.json')
    expect(store.write({ a: '1', b: '2' })).toBe(true)
    expect(store.read()).toEqual({ a: '1', b: '2' })
    expect(JSON.parse(readFileSync(store.path(), 'utf8'))).toEqual({ a: '1', b: '2' })
  })

  it('decrypt():falsy 输入 / 密钥盒不可用 / 解不开,三种情况都返回 null,永不抛', () => {
    clean()
    encAvailable = true
    const store = createSecretStore('foo-secrets.json')
    const enc = Buffer.from('enc:hello', 'utf8').toString('base64')
    expect(store.decrypt(enc)).toBe('hello')
    expect(store.decrypt(undefined)).toBeNull()
    expect(store.decrypt('')).toBeNull()
    expect(store.decrypt(Buffer.from('bad', 'utf8').toString('base64'))).toBeNull()
    encAvailable = false
    expect(store.decrypt(enc)).toBeNull()
    encAvailable = true
  })

  it('两个 filename 各自独立(互不影响、各自落到自己的文件)', () => {
    clean()
    const a = createSecretStore('a-secrets.json')
    const b = createSecretStore('b-secrets.json')
    a.write({ x: '1' })
    expect(b.read()).toEqual({})
    expect(a.read()).toEqual({ x: '1' })
  })
})

describe('createSecretStore:读失败分三种,只有「不存在」是正常的(0-4)', () => {
  const fresh = (name: string): ReturnType<typeof createSecretStore<Record<string, string>>> => {
    rmSync(userData, { recursive: true, force: true })
    mkdirSync(userData, { recursive: true })
    return createSecretStore<Record<string, string>>(name)
  }

  it('读不出来(EACCES):回 {} 但拒写 —— 文件完好,不能拿 {} 改出来的那份把别的令牌盖掉', () => {
    const store = fresh('perm-secrets.json')
    writeFileSync(store.path(), JSON.stringify({ other: 'keep-me' }))
    chmodSync(store.path(), 0o000)
    try {
      // 消费者的形状:read → 改一个键 → write 整份
      const enc = store.read()
      expect(enc).toEqual({})
      expect(store.write({ ...enc, mine: 'new' })).toBe(false)
    } finally {
      chmodSync(store.path(), 0o600)
    }
    expect(JSON.parse(readFileSync(store.path(), 'utf8'))).toEqual({ other: 'keep-me' })
    // 读恢复之后放行
    expect(store.read()).toEqual({ other: 'keep-me' })
    expect(store.write({ other: 'keep-me', mine: 'new' })).toBe(true)
  })

  it('坏 JSON:原文另存 .corrupt,回 {},之后放行写(坏内容已保住,封写只会让人永远存不进新令牌)', () => {
    const store = fresh('bad-secrets.json')
    writeFileSync(store.path(), '{"other":"keep-me"')
    expect(store.read()).toEqual({})
    expect(readFileSync(`${store.path()}.corrupt`, 'utf8')).toBe('{"other":"keep-me"')
    expect(store.write({ mine: 'new' })).toBe(true)
    expect(store.read()).toEqual({ mine: 'new' })
  })

  it('不是对象(JSON 合法但是字符串):同坏 JSON 留痕', () => {
    const store = fresh('str-secrets.json')
    writeFileSync(store.path(), '"oops"')
    expect(store.read()).toEqual({})
    expect(existsSync(`${store.path()}.corrupt`)).toBe(true)
  })

  it('不存在:回 {}、不留痕、放行写(首次启动)', () => {
    const store = fresh('none-secrets.json')
    expect(store.read()).toEqual({})
    expect(existsSync(`${store.path()}.corrupt`)).toBe(false)
    expect(store.write({ a: '1' })).toBe(true)
  })
})
