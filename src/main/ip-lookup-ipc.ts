import { ipcMain } from 'electron'
import { lookupIp } from './ip-lookup'
import { CH } from '../shared/api/channels'

export function registerIpLookupHandlers(): void {
  ipcMain.handle(CH.ipLookup.lookup, async (_event, raw: unknown) => {
    const ip = typeof raw === 'string' ? raw.trim() : ''
    // 渲染层已经在本地把私有/保留地址挡掉了(见 scratch-tools.ts 的 reservedV4Name),
    // 这里再兜一层是防万一(比如渲染层判断逻辑改坏了),空字符串直接拒绝、不发请求。
    if (!ip) {
      return { ok: false, error: '不是一个 IP 地址' }
    }
    return lookupIp(ip)
  })
}
