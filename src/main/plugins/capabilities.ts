// 能力闸:插件调 Selena API 时,按**插件 id** 查它清单里声明的能力,没声明的一律拒。
//
// 判据只用主进程自己扫到的清单(manager 传进来的 `capsOf`),不信消息里自报的任何能力列表。
// 方法名 → 需要的能力 写在这一张表里;加一个 API = 在这里加一行,没进表的方法名直接拒。
//
// ⚠️ 这道闸约束的是 Selena 自己的 API,不是安全边界(见 shared/plugins.ts 文件头的信任模型)。

import { IMPLEMENTED_CAPABILITIES, type PluginCapability } from '../../shared/plugins'

export interface ApiMethod {
  /** 需要的能力。null = 任何插件都能调。 */
  cap: PluginCapability | null
  run: (pluginId: string, params: unknown) => Promise<unknown>
}

export type ApiTable = Record<string, ApiMethod>

export class PluginApiDenied extends Error {}

/**
 * 拼出给 host-session 的 handleRequest。
 * `capsOf(id)` 返回 null = 这个 id 不在当前这一代宿主的加载名单里(没启用 / 已停 / 不存在)。
 */
export function makeGate(table: ApiTable, capsOf: (pluginId: string) => readonly PluginCapability[] | null) {
  return async (pluginId: string, method: string, params: unknown): Promise<unknown> => {
    const caps = capsOf(pluginId)
    if (!caps) throw new PluginApiDenied(`插件 ${pluginId} 当前没有在运行,调用被拒`)
    const m = Object.prototype.hasOwnProperty.call(table, method) ? table[method] : undefined
    if (!m) throw new PluginApiDenied(`没有这个 API:${method}`)
    if (m.cap) {
      if (!IMPLEMENTED_CAPABILITIES.includes(m.cap)) throw new PluginApiDenied(`能力 ${m.cap} 当前版本还没开放`)
      if (!caps.includes(m.cap)) throw new PluginApiDenied(`插件 ${pluginId} 没在清单里声明能力 "${m.cap}",不能调 ${method}`)
    }
    return m.run(pluginId, params)
  }
}
