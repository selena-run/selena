// 皮肤目录的 electron 接线:IPC(`skins:list` / `skins:css`)+ 插件快照变了就重算、变了才广播。
// 逻辑在 ./catalog.ts(不碰 electron)。方案见 设计文档 §5.3。
//
// 安全模式两档(§5.6):`SELENA_NO_PLUGINS=1` 插件系统整个不起,皮自然也没有;
// `SELENA_NO_PLUGIN_SKINS=1` 只跳过插件皮(装了一套把界面搞坏的皮时的退路),带代码的插件照跑。

import { ipcMain } from 'electron'
import { CH } from '../../shared/api/channels'
import { BUILTIN_SKINS, type SkinManifest } from '../../shared/skin-catalog'
import type { SkinsSnapshot } from '../../shared/skin-plugin'
import { broadcast } from '../fanout'
import { onPluginsSnapshot, pluginManager } from '../plugins'
import { createSkinCatalog, type SkinCatalog } from './catalog'

let catalog: SkinCatalog | null = null

function disabled(): SkinsSnapshot['disabled'] {
  if (process.env.SELENA_NO_PLUGINS === '1') return 'no-plugins'
  if (process.env.SELENA_NO_PLUGIN_SKINS === '1') return 'no-plugin-skins'
  return undefined
}

/** 在 startPlugins() 之后、createWindow() 之前调。 */
export function startSkins(): void {
  if (catalog) return
  const c = createSkinCatalog({ plan: () => pluginManager()?.plan() ?? null, disabled })
  catalog = c
  if (disabled() === 'no-plugin-skins') console.warn('[skins] SELENA_NO_PLUGIN_SKINS=1:插件皮不加载,一律回落 Selena')
  ipcMain.handle(CH.skins.list, () => c.snapshot())
  ipcMain.handle(CH.skins.css, (_e, id: unknown) => (typeof id === 'string' ? c.css(id) : null))
  // 插件快照一天能变很多次(宿主起停、activate 回执),目录只在皮相关的东西真变了时才广播。
  let last = JSON.stringify(c.snapshot())
  onPluginsSnapshot(() => {
    const snap = c.snapshot()
    const sig = JSON.stringify(snap)
    if (sig === last) return
    last = sig
    broadcast(CH.skins.changed, snap)
  })
}

/**
 * 实际生效的那套皮(存档里的值目录里没有 ⇒ selena)。建窗口时拿它的 `bootBg` 铺首帧底色 ——
 * 插件计划是**同步**算的(manager.plan() 没扫过盘就当场扫),所以开机那一刻插件皮就已经在目录里。
 */
export function resolveSkinForBoot(id: string | undefined): SkinManifest {
  return catalog ? catalog.resolve(id) : (BUILTIN_SKINS.find((s) => s.id === id) ?? BUILTIN_SKINS[0])
}
