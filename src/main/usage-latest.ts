// 主进程手里「最近一次交出去的账号用量」—— 同步可读的一份,给开会话那一刻用。
//
// 为什么要它:灰字的额度闸(shared/prompt-suggest-gate.ts)必须在**起 CLI 进程那一刻**同步定下
// env,而 `readUsage()`(agent-ipc.ts)是异步的、可能打网络。渲染层每 45 秒就会经 `agent:usage`
// 问一次,那条路的结果顺手记在这里,开会话时直接读 —— 最旧也就一个轮询周期。
// 冷启动还没问过 = null,闸那边按「判不了」处理(不注入 env,原样走 CLI 自己的判断)。
//
// 插件的 `usage.read` 也读这一份(plugins/bridge.ts):刻意**不**走 readUsage —— 那条路在没有新鲜数据时
// 会自己开一段 idle 会话去问(probeUsage),插件每几分钟问一次就等于每几分钟起一个 CLI 进程。

import type { AccountUsage } from '../shared/agent'

let latest: AccountUsage | null = null
/** 收下 `latest` 的时刻(ms)。 */
let latestAt = 0

/**
 * 记下 readUsage 刚交出去的那份。`null`(全军覆没)不覆盖 —— 一次没问到不等于用量没了;
 * `available:false` 要覆盖:那是一句真回答(API key 账号没有用量窗口),闸据此不表态。
 */
export function noteUsage(u: AccountUsage | null, now: number = Date.now()): void {
  if (!u) return
  latest = u
  latestAt = now
}

export function latestUsage(): AccountUsage | null {
  return latest
}

/** 同 {@link latestUsage},外加收下它的时刻。 */
export function latestUsageNoted(): { usage: AccountUsage; at: number } | null {
  return latest ? { usage: latest, at: latestAt } : null
}
