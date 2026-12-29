// Bridge contract: 皮肤目录(`window.api.skins`)。
//
// 插件皮是**不带代码**的资源包:渲染层从这里拿到的只有清单字段和 CSS 文本,没有任何插件 JS
// (设计文档 §0)。内置皮的 CSS 照旧打在主 bundle 里,不走这里。

import type { SkinsSnapshot } from '../skin-plugin'

export interface SkinsApi {
  list: () => Promise<SkinsSnapshot>
  /** 插件皮的 CSS 原文。不能用(插件停用 / 没过加载闸)、不认识的 id、内置皮都回 null。 */
  css: (id: string) => Promise<string | null>
  /** 目录变了。返回取消订阅。 */
  onChanged: (cb: (s: SkinsSnapshot) => void) => () => void
}
