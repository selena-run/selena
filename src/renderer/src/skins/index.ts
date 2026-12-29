// 风格包(skin)的渲染层入口 —— 清单在 shared/skin-catalog.ts,这里是渲染层的目录和查询。
//
// 内置皮只有 selena,CSS 静态 import、无条件进 bundle。其余的皮都是插件(设计文档),
// 只注入当前生效的那一份,见 ./inject.ts。
import './selena.css'

import { useSyncExternalStore } from 'react'
import { availablePluginSkins, isUsableSkinEntry, type SkinCatalogEntry, type SkinsSnapshot } from '../../../shared/skin-plugin'
import {
  BUILTIN_SKINS,
  DEFAULT_SKIN_ID,
  resolveBrand,
  resolveSkin,
  type ButlerShell,
  type ResolvedBrand,
  type SkinId,
  type SkinManifest,
  type SkinMode
} from '../../../shared/skin-catalog'

export type { ButlerShell, ResolvedBrand, SkinId, SkinManifest, SkinMode }
export { BUILTIN_SKINS, DEFAULT_SKIN_ID }

// ── 目录:内置表 + 主进程经 `skins:list` 送来的插件皮 ─────────────────────────────
//
// 插件皮的清单是**运行时**才知道的(插件开关、装卸、开发目录里改了 CSS),所以目录是一个小 store:
// 开机 main.tsx 取第一份,之后跟 `skins:changed`。读目录的地方(findSkin / brandOf / 设置页)都是
// 渲染期同步调用 —— App 根部用 `useSkinCatalogVersion()` 订阅,目录一变整棵树重渲,这些同步读
// 就拿到新值。没有 `window.api`(单测、预览)时目录就是内置表。

let snapshot: SkinsSnapshot | null = null
let catalog: readonly SkinManifest[] = BUILTIN_SKINS
let version = 0
const listeners = new Set<() => void>()

/** 渲染层看到的皮肤目录(内置在前)。 */
export function skinCatalog(): readonly SkinManifest[] {
  return catalog
}

/** 最近一份插件皮快照(设置页列「不可用」那几行要用)。 */
export function skinsSnapshot(): SkinsSnapshot | null {
  return snapshot
}

export function setSkinsSnapshot(s: SkinsSnapshot | null): void {
  snapshot = s
  catalog = [...BUILTIN_SKINS, ...availablePluginSkins(s)]
  version++
  for (const fn of listeners) fn()
}

export function subscribeSkins(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

/** 目录变一次加一。根组件订阅它,目录一变整棵树重渲。 */
export function useSkinCatalogVersion(): number {
  return useSyncExternalStore(subscribeSkins, () => version)
}

/** 这个 id 是不是插件皮(目录里能用的那种)。内置皮的 CSS 在主 bundle 里,不用注入。 */
export function pluginSkinEntry(id: SkinId): SkinCatalogEntry | undefined {
  return snapshot?.entries.find((e) => e.skin.id === id && isUsableSkinEntry(e))
}

/** 目录里有它就是它,没有就是 selena(存档里的值不动,见 skin-catalog.ts 头注)。 */
export function findSkin(id: SkinId | undefined): SkinManifest {
  return resolveSkin(catalog, id)
}

/** 实际生效的皮 id —— 盖到 `<html data-skin>` 上的是它,不是存档里的原值。 */
export function effectiveSkinId(id: SkinId | undefined): SkinId {
  return findSkin(id).id
}

/** 这套皮的品牌文案,所有句子都已代入名字;缺的字段用 selena 那份填(见 resolveBrand)。
 *  `me` = 设置→通用里的名字(空串 = 没填),见 use-profile.ts 的 `useMyName`。 */
export function brandOf(id: SkinId, me = ''): ResolvedBrand {
  return resolveBrand(findSkin(id), me)
}

/** 秘书面板的外壳形态,缺省是普通面板。 */
export function butlerShellOf(id: SkinId): ButlerShell {
  return findSkin(id).butlerShell ?? 'panel'
}
