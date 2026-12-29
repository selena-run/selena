// 能力 `secrets` 的 API 表:分桶、key 规则、原型链键、每插件上限。假后端(内存对象 + 反转字符串当「加密」)。
import { describe, expect, it } from 'vitest'
import { SECRETS_PER_PLUGIN, secretsApi } from './plugin-secrets'

function world() {
  let store: Record<string, Record<string, string>> = {}
  const api = secretsApi({
    available: () => true,
    read: () => JSON.parse(JSON.stringify(store)),
    write: (v) => ((store = v), true),
    // 递进 decrypt 的只能是自己存的密文或 undefined。真后端(secret-store.ts)遇到别的类型会在 try 里抛掉、回 null,
    // 所以原型链键在今天也读不出东西 —— 这里收紧成直接抛,钉住「只认自己的键」这道防线本身。
    decrypt: (enc) => {
      if (enc !== undefined && typeof enc !== 'string') throw new Error(`decrypt 收到了 ${typeof enc}`)
      return enc ? [...enc].reverse().join('') : null
    },
    encrypt: (p) => [...p].reverse().join(''),
    legacyEnc: (id, name) => (id === 'a' && name === 'auth.json' ? 'dlo' : undefined)
  })
  const call = (plugin: string, m: string, params: unknown): Promise<unknown> => api[m]!.run(plugin, params)
  return { call, store: () => store }
}

describe('secretsApi', () => {
  it('按插件 id 分桶:b 读不到 a 的;落盘的是密文', async () => {
    const w = world()
    await w.call('a', 'secrets.set', { key: 'token', value: 'abc' })
    expect(await w.call('a', 'secrets.get', { key: 'token' })).toBe('abc')
    expect(await w.call('b', 'secrets.get', { key: 'token' })).toBeNull()
    expect(w.store()).toEqual({ a: { token: 'cba' } })
  })

  it('原型链上的名字读不出东西,也递不进 decrypt(constructor / __proto__ / toString 合 KEY_RE,但不是自己存的)', async () => {
    const w = world()
    await w.call('a', 'secrets.set', { key: 'x', value: '1' })
    for (const key of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      expect(await w.call('a', 'secrets.get', { key })).toBeNull()
      expect(await w.call('nobody', 'secrets.get', { key })).toBeNull()
    }
    await w.call('a', 'secrets.delete', { key: 'toString' })
    expect(w.store()).toEqual({ a: { x: '1' } })
  })

  it('★ 每插件最多 64 把;覆盖已有的不算新增;别的插件不受影响', async () => {
    const w = world()
    for (let i = 0; i < SECRETS_PER_PLUGIN; i++) await w.call('a', 'secrets.set', { key: `k${i}`, value: 'v' })
    await expect(w.call('a', 'secrets.set', { key: 'one-more', value: 'v' })).rejects.toThrow('最多')
    await expect(w.call('a', 'secrets.set', { key: 'k0', value: 'new' })).resolves.toBeNull()
    await expect(w.call('b', 'secrets.set', { key: 'k', value: 'v' })).resolves.toBeNull()
    await w.call('a', 'secrets.delete', { key: 'k1' })
    await expect(w.call('a', 'secrets.set', { key: 'one-more', value: 'v' })).resolves.toBeNull()
  })

  it('key / value / legacy name 不合规就拒', async () => {
    const w = world()
    await expect(w.call('a', 'secrets.set', { key: 'a b', value: 'v' })).rejects.toThrow('key')
    await expect(w.call('a', 'secrets.set', { key: 'k', value: 1 })).rejects.toThrow('value')
    await expect(w.call('a', 'secrets.set', { key: 'k', value: 'x'.repeat(64 * 1024 + 1) })).rejects.toThrow('超过')
    await expect(w.call('a', 'secrets.legacy', { name: '../auth.json' })).rejects.toThrow('文件名')
    await expect(w.call('a', 'secrets.legacy', { name: '.hidden' })).rejects.toThrow('文件名')
    expect(await w.call('a', 'secrets.legacy', { name: 'auth.json' })).toBe('old')
    expect(await w.call('b', 'secrets.legacy', { name: 'auth.json' })).toBeNull()
  })
})
