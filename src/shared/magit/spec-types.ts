// magit 菜单与键位的形状。数据本体是 spec.gen.ts(由 scripts/magit-oracle 从真 magit 导出)。

/** 菜单里的一条。`k` 键(空格分段)、`c` 命令名(magit 的原名)、`d` 说明、`l` 层级(缺省 4)。 */
export interface MenuItem {
  k: string
  /** 画出来的样子和 `k` 不一样时:连写的 `fu`、为了对齐补了空格的 `z `。 */
  p?: string
  c: string
  d: string
  l?: number
  /** 开关 / 带值参数的 git 原文(`--force` / `--author=`)。没有就是一条动作。 */
  a?: string
  /** 带值参数的取值方式;`switch` 之外都要问。 */
  t?: 'switch' | 'option' | 'choice' | 'files' | 'var'
  /** 可选值。 */
  ch?: string[]
  /** magit 的 reader 名,决定问法。 */
  r?: string
  /** git 配置项(`branch.%s.rebase`)。 */
  v?: string
  /** 做完不关菜单。 */
  stay?: boolean
  /** 可以留空(`-M` 本身就有意义)。 */
  e?: boolean
  /** 出现的条件(magit 的谓词名),`!` 开头是取反。 */
  if?: string
}

export interface MenuGroup {
  d?: string
  l?: number
  if?: string
  /** 里头的组左右并排(`sub` 真则上下排);没有就是一列条目。 */
  sub?: boolean
  cols?: MenuGroup[]
  items?: (MenuItem | null)[]
}

export interface Menu {
  /** 默认打开的开关。 */
  value?: string[]
  /** 互斥组。 */
  inc?: string[][]
  groups: MenuGroup[]
}

export type Keymap = Record<string, string>
