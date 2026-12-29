// 升级前写死在渲染层的两张 chip 表,现在只用来把**旧 sidecar** 接到新版本上(第 4 期 4.8)。
//
// 核心里唯一一处写着插件 chip key 的地方:钉位改成「插件建议 + 用户点头」(`ButlerSnapshot.chipPins`)
// 之后,升级的那一刻得把他原来那排的样子原样搬进他的设置,否则三颗常驻的按钮当场掉回抽样池。
// 新装的(没有旧 sidecar)不走这里,`chipPins` 是 `{}`。
//
// 这两张表**不许再加行**:新插件的 chip 一律走 `suggestSlot` + 设置页点头。

/** 升级前的钉位(1 起的格号)。原表是渲染层的 `PLUGIN_CHIP_PINS`(0 起:1 / 2 / 3)。 */
export const LEGACY_CHIP_PINS: Readonly<Record<string, number>> = {
  'lark/scan': 2,
  'music/play': 3,
  'lark/sync-calendar': 4
}

/**
 * 改过 id 的 chip:新 id → 旧 id。记账按 id 索引,不接上的话他几个月点出来的权重会归零。
 * 读旧 sidecar 时,新 id 没有记录就借旧 id 的(有了以新的为准);旧 id 那条留着,无害。
 */
export const LEGACY_CHIP_RENAMED: Readonly<Record<string, string>> = {
  'music/play': 'music',
  'lark/sync-calendar': 'sync-calendar',
  'lark/awaiting-reply': 'awaiting-reply'
}
