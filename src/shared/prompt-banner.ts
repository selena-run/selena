// 「卡在等你」那张系统横幅的**事件身份**(`notify.show` 的第 4 参 eventKey)。
//
// 为什么单放一个文件:横幅由渲染层发(它知道窗口有没有焦点、这条对话叫什么),而撤它的
// 地方有两处 —— 渲染层收到 `agent:prompt-resolved` 时,以及主进程 `park()` 的 `finish()`
// (所有结局的唯一汇合处,窗口全关了、没有渲染层听广播时只有它还在)。两边拼 key 的写法
// 一旦走散,撤销就静默失效:横幅挂在通知中心里,点进去是一张早就没了的卡。
//
// 三种卡(权限卡 / 澄清 / 方案确认)共用 `perm:` 这一个前缀:`requestId` 本身已经带着种类
// 而且全局唯一(agent.ts / headless-query-driver.ts 的 `promptId`:`<runId>:<kind>:<seq>:<随机>`),
// 而 `agent:prompt-resolved` 只给 `requestId`、不说是哪一种 —— 分三个前缀的话,撤的那一头
// 就得把三个都试一遍。

/** 这张卡对应的横幅 key。 */
export function promptBannerKey(requestId: string): string {
  return `perm:${requestId}`
}
