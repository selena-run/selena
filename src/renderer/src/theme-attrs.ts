import type { SkinId, ThemeChoice } from '../../shared/store'
import { applySkin } from './skins/inject'

/**
 * 把 skin/theme 盖上 `<html>`——秘书独立文档(butler-standalone.tsx)热更新用的那一小份,
 * 和 App.tsx 里同名的两条 `useEffect`(约 3178/3196 行)做的是同一件事,理由也一致:
 * `theme='auto'` 清属性交给媒体查询,skin 没有 auto 概念一直无条件盖上去;广播
 * `selena:themechange` 让 Monaco/xterm/mermaid 等只听事件不听 CSS 的表面跟着重读一遍。
 */
export function applyThemeAttrs(skinId: SkinId, theme: ThemeChoice): void {
  const root = document.documentElement
  if (theme === 'auto') delete root.dataset.theme
  else root.dataset.theme = theme
  // 皮走 applySkin:插件皮要先注入 CSS 再盖属性(skins/inject.ts 头注 ①),它最后发 themechange。
  void applySkin(skinId)
}
