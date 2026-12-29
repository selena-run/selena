/**
 * 「本次运行始终允许」—— 一张表,本机远程都在控制面(多引擎方案 §4.4 第 7 步)。
 *
 * 键是 `${harnessId}\0${allowKey}`:
 *  - `allowKey` 是 describeToolCall 算出来的**窄**类别(`write`、`bash:install`、`mcp:<server>:<tool>`),
 *    不是卡片标题 —— 不认识的工具没有 allowKey,一次点击放不开一大片(review must-fix M1);
 *  - 按引擎分开:在 A 节点上批了「装依赖」,不等于在 B 节点、或本机的另一个引擎上也批了。
 *
 * 进程级、不落盘:按钮上写的就是「关掉 Selena 就忘了」;会话重建(断线重连、重开标签、换账号)不清。
 *
 * 读写两条路:
 *  - 本机会话:ApprovalBroker 在弹卡之前查、卡片回 `allow-always` 时记(agent.ts 注入 {@link alwaysAllowedFor});
 *  - 远程会话:节点刻意无状态,卡片带着 allowKey 回控制面,ipc-context 的 requestPermission 在弹卡前查、点了之后记。
 *
 * ⚠️ 2026-12-22 之前本机那张是 agent.ts 里一个**不分引擎**的 Set,远程这张在 ipc-context。合成一张之后
 *    本机也按引擎分开了:本机 Claude 上批过的,本机 DeepSeek 上会再问一次。这是方案定的口径,不是漏。
 */
const granted = new Set<string>()

const keyOf = (harnessId: string, allowKey: string): string => `${harnessId}\u0000${allowKey}`

export interface AlwaysAllowedView {
  has: (allowKey: string) => boolean
  add: (allowKey: string) => void
}

/** 某个引擎的那一格。空 allowKey 永远查不中、也不记。 */
export function alwaysAllowedFor(harnessId: string): AlwaysAllowedView {
  return {
    has: (allowKey) => allowKey !== '' && granted.has(keyOf(harnessId, allowKey)),
    add: (allowKey) => {
      if (allowKey !== '') granted.add(keyOf(harnessId, allowKey))
    }
  }
}

/** 测试用。 */
export function __resetAlwaysAllowedForTest(): void {
  granted.clear()
}
