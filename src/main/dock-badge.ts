// Dock / 任务栏角标上的那个数 —— **由主进程合成**。
//
//   Dock = 🔔 里还挂着的未读(渲染层的 `badgeCount`,经 `badge:set` 报上来)
//        + 停在卡上等你的对话条数(权限卡 / 提问 / 方案确认;这里从 pending 表现数)
//
// 🔔 自己的数不变,还是只数通知;卡不进 🔔(见 renderer/prompt-banner.ts 文件头),所以两部分
// 加起来不会把同一件事数两遍。
//
// ── 为什么「等你」那一半在主进程数,不在渲染层数(UX-1 复核返工,2026-11-07)─────────────
// 同一轮修复的第一版是渲染层把标签上的 attention 加进 `badge:set` 再报过来 —— **复核实测推翻**:
// 最后一扇窗关掉之后(macOS 上应用还活着),卡在手机上答掉 / 被中断,已经没有渲染层再报一次,
// Dock 一直挂着那个 1(.selena-out/fix1107/review/g-ux1/phantom-badge-probe.mjs 的 PB2)。
// 横幅当时已经在 park 的 finish 里补了兜底,角标没有。
// 也排掉了更小的那个修法「最后一扇窗关掉时退回只算 🔔」:关窗时手机还连着的话会话不会被回收
// (ipc-context.ts 的 reapSessionsIfNobodyWatching),卡是真的还在等 —— 那样做是把一张真卡从
// 角标上抹掉,低报比不报更坏;而且关着窗时新来的卡也点不亮 Dock。
// 卡在哪儿等,就在哪儿数:pending 表是唯一确切知道"此刻谁在等"的地方,窗口开不开都一样准,
// 多扇窗时也只有一份(渲染层那一版是各窗各报、后报的盖掉先报的)。
//
// 不碰 electron:真正写 Dock 的那一下(含 macOS 的授权报到)由 system-ipc.ts 注入 —— 那段带着
// `systemNotify` 的豁免理由,留在原处。

import { onPendingChange, waitingRunCount } from './pending'

/** 系统角标显示得下的上限(以前写在 system-ipc.ts 的 badge:set 里,同一个数)。 */
const BADGE_CAP = 999

/** 两部分合成一个数。纯函数。 */
export function dockBadgeNumber(bell: number, waiting: number): number {
  const n = Math.max(0, bell) + Math.max(0, waiting)
  return Math.min(BADGE_CAP, Math.floor(n))
}

/** 渲染层最近一次报上来的 🔔 数(多扇窗时后报的为准 —— 和改动之前一样)。 */
let bell = 0
let apply: ((n: number) => void) | null = null
let unsubscribe: (() => void) | null = null

function refresh(): void {
  apply?.(dockBadgeNumber(bell, waitingRunCount()))
}

/**
 * 接上写 Dock 的那一下(system-ipc.ts 启动时调一次)。从此 pending 表每变一次、🔔 每报一次,
 * 都重算一遍整个数写下去。**不在这里先写一次**:启动时既没有卡也还没报 🔔,和改动之前一样
 * 等渲染层第一次报。返回值把线拆掉(测试用)。
 */
export function attachDockBadge(write: (n: number) => void): () => void {
  unsubscribe?.()
  apply = write
  unsubscribe = onPendingChange(refresh)
  return () => {
    unsubscribe?.()
    unsubscribe = null
    apply = null
    bell = 0
  }
}

/** 渲染层报 🔔 的数(`badge:set`)。跨进程来的,不可信:不是正数一律当 0。 */
export function setBellCount(count: unknown): void {
  bell = typeof count === 'number' && count > 0 ? Math.min(BADGE_CAP, Math.floor(count)) : 0
  refresh()
}
