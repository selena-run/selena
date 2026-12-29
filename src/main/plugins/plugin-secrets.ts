// 能力 `secrets`:每个插件一个命名空间,存在 `userData/plugin-secrets.json`(secret-box 密文)。
//
// 文件形状:{ [pluginId]: { [key]: base64 密文 } }。命名空间按**主进程认定的插件 id** 分,
// 插件只能报 key,不能报 id。卸载插件时**不删**它的密文(和 plugin-data 一样,重装还能接着用);
// 要清就在插件详情页点「清掉它存的密钥」(第 1a 期没做这颗按钮,记在方案里)。

import type { ApiTable } from './capabilities'

type Shape = Record<string, Record<string, string>>

export interface SecretsBackend {
  available(): boolean
  read(): Shape
  write(v: Shape): boolean
  decrypt(enc: string | undefined): string | null
  encrypt(plain: string): string
  /** 旧内置集成的密文:`userData/integrations/<id>/<name>` 里的 `enc`。没有就 undefined。 */
  legacyEnc?(id: string, name: string): string | undefined
}

const LEGACY_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/

const KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/
const MAX_VALUE = 64 * 1024
/** 每个插件最多存几把。所有插件的密文在同一个文件里、每次写整份重写 —— 不封顶的话一个插件就能把它撑大。 */
export const SECRETS_PER_PLUGIN = 64

/** 只认自己的键:`constructor` / `__proto__` 这类名字合 KEY_RE,但不能顺着原型链读出东西来。 */
function own(bucket: Record<string, string> | undefined, key: string): string | undefined {
  return bucket && Object.hasOwn(bucket, key) ? bucket[key] : undefined
}

function keyOf(params: unknown): string {
  const k = (params as { key?: unknown } | null)?.key
  if (typeof k !== 'string' || !KEY_RE.test(k)) throw new Error('secrets: key 只能用字母、数字和 . _ : -,1~128 个字符')
  return k
}

export function secretsApi(b: SecretsBackend): ApiTable {
  const need = (): void => {
    if (!b.available()) throw new Error('secrets: 本机密钥盒不可用,没法存取密文')
  }
  return {
    'secrets.get': {
      cap: 'secrets',
      run: async (id, params) => {
        const key = keyOf(params)
        need()
        const all = b.read()
        return b.decrypt(Object.hasOwn(all, id) ? own(all[id], key) : undefined)
      }
    },
    'secrets.set': {
      cap: 'secrets',
      run: async (id, params) => {
        const key = keyOf(params)
        const value = (params as { value?: unknown }).value
        if (typeof value !== 'string') throw new Error('secrets.set: value 要是字符串')
        if (value.length > MAX_VALUE) throw new Error(`secrets.set: value 超过 ${MAX_VALUE} 字符`)
        need()
        const all = b.read()
        const bucket = Object.hasOwn(all, id) ? all[id] : {}
        if (own(bucket, key) === undefined && Object.keys(bucket).length >= SECRETS_PER_PLUGIN) {
          throw new Error(`secrets.set: 一个插件最多存 ${SECRETS_PER_PLUGIN} 把,先 delete 不用的`)
        }
        all[id] = { ...bucket, [key]: b.encrypt(value) }
        if (!b.write(all)) throw new Error('secrets.set: 写盘失败')
        return null
      }
    },
    'secrets.legacy': {
      cap: 'secrets',
      run: async (id, params) => {
        const name = (params as { name?: unknown } | null)?.name
        if (typeof name !== 'string' || !LEGACY_NAME_RE.test(name) || name.startsWith('.')) throw new Error('secrets.legacy: name 只能是一个文件名')
        need()
        const enc = b.legacyEnc?.(id, name)
        return enc ? b.decrypt(enc) : null
      }
    },
    'secrets.delete': {
      cap: 'secrets',
      run: async (id, params) => {
        const key = keyOf(params)
        need()
        const all = b.read()
        if (Object.hasOwn(all, id) && own(all[id], key) !== undefined) {
          const rest = { ...all[id] }
          delete rest[key]
          all[id] = rest
          if (!b.write(all)) throw new Error('secrets.delete: 写盘失败')
        }
        return null
      }
    }
  }
}
