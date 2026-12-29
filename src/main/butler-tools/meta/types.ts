// Selena 自有工具(`mcp__selena__*`)的元数据形状 + 几句跨域共用的「这一步会动到什么」。
//
// ⚠️ 叶子模块:只许 import type。permission-core / butler-permissions 都从 meta/ 读,而那两个文件在
//    import 图里很靠下 —— 这里一旦拉进任何业务模块就是一条新环(import-cycles.test.ts 钉着)。

/**
 * 一个工具自带的三样东西:
 *   · `class`:秘书「只看不动」档按它放行。`read` = 不改任何东西;**其余一律 `write`**
 *     (漏标成 write 的读工具会在那档下变成一张红色失败卡 —— 方向安全,但用户会以为坏了)。
 *   · `label`:时间线 / 权限卡标题用的中文名。
 *   · `effect`:权限卡上那句「这一步会动到什么」。
 * 插件的工具走同一个形状(`ctx.tools.register` 的 `class`,缺省按 write;文案由 `describe` 给)。
 */
export interface SelenaToolMeta {
  class: 'read' | 'write'
  label: string
  effect: string
}

export type SelenaToolMetaTable = Readonly<Record<string, SelenaToolMeta>>

export const LOCAL_READ = '只读本机 Selena 里的数据,不改任何东西'
export const TASKS_WRITE = '会改本机的待办清单,不碰你的文件,也不往外发'
export const CLOCK_WRITE = '会改本机的计时记录,不碰你的文件,也不往外发'
