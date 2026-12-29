// 密钥保险箱的单例 + 「记住」那一半的加密落盘 —— MAIN PROCESS ONLY。
// 逻辑在 secret-vault.ts(不碰 electron,可单测);这里只接 userData 和 secret-box。
//
// 「记住」的东西按名字全局可用(同名即用),所以设置里必须能看见名字、能删 —— 值永远不回显。

import { app } from 'electron'
import { secretBox } from './secret-box'
import { createSecretStore } from './secret-store'
import { createSecretVault, ensureSecretEnvScript, type RememberedStore, type SecretVault } from './secret-vault'

const store = createSecretStore<Record<string, string>>('remembered-secrets.json')

const remembered: RememberedStore = {
  get: (name) => store.decrypt(store.read()[name]),
  set(name, value) {
    if (!store.available()) return false
    const map = store.read()
    map[name] = secretBox.encryptString(value).toString('base64')
    return store.write(map)
  },
  delete(name) {
    const map = store.read()
    if (!(name in map)) return
    delete map[name]
    store.write(map)
  },
  list: () => Object.keys(store.read()).sort()
}

let vault: SecretVault | null = null
let envScript: string | null = null

export function secretVault(): SecretVault {
  if (!vault) vault = createSecretVault({ remembered })
  return vault
}

/** CLAUDE_ENV_FILE 指向的那份静态脚本。写不进去就返回 null —— 调用方据此不挂这条通道。 */
export function secretEnvScriptPath(): string | null {
  if (envScript) return envScript
  try {
    envScript = ensureSecretEnvScript(app.getPath('userData'))
  } catch {
    return null
  }
  return envScript
}

/** 卡片上勾了「记住」:渲染层答卡时先登记,request_secret 拿到值后来取。键是那张卡的 requestId。 */
const rememberFlags = new Set<string>()
export function noteRememberRequested(requestId: string): void {
  rememberFlags.add(requestId)
}
export function takeRememberFlag(requestId: string): boolean {
  return rememberFlags.delete(requestId)
}
