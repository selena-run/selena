// 会话级「全放行」开关的状态 —— 设计文档。
//
// 开着时,这段对话里**还会弹到人面前**的权限卡全部由控制面直接放行(放行点在 ipc-context 的
// `requestPermission` 里,本机 / VM 节点 / 宿主执行三条路的卡都汇到那一处),只有 ExitPlanMode
// (审方案)照问。红线、「永不允许」、运维开关、sudo 密码、AskUserQuestion 都在弹卡之前或者
// 根本不走那条路,开关碰不到它们。
//
// 进程级、**不落盘** —— 重启清零是定了的(D4)。所以它既不进 store.ts 的 tabs,也不进
// phone-tab-options 那份 `remote-tab-options.json` 存根(那份会在下次开窗时被认领回来)。
// 会话重建(断线重连、换账号、CLI 挂了重开)**不清**:开关属于标签,不属于某一个 SDK 进程。
// 标签关掉时清(agent-ipc 的 endSession)。
//
// 单独一个文件是为了让三个入口(本机 IPC / 手机 set-options / 放行点)读写**同一份**,
// 而不用互相 import 各自那一大坨。

import { broadcast } from './fanout'
import { isIntegrationWriteTool } from './integrations/registry'
import { settlePendingWhere } from './pending'
import { CH } from '../shared/api/channels'
import type { AgentEvent, PermissionDecision } from '../shared/agent'

const on = new Set<string>()

/** 放行点给出去的那个决策。每次给新对象 —— 调用方不该拿到一份共享的可变值。 */
export function allowViaSwitch(): PermissionDecision {
  return { behavior: 'allow', via: 'session-allow-all' }
}

export function isAllowAll(tabId: string): boolean {
  return on.has(tabId)
}

/** 开着的那些标签 —— 渲染层重载后拉一次全量(`agent:allow-all-list`)。 */
export function allowAllTabs(): string[] {
  return [...on]
}

/**
 * 拨开关 —— 本机窗口(`agent:set-allow-all`)和手机(`chat.set-options` 的 `allowAll`)共用这一个。
 * 状态没变就什么都不做(不重复插 notice)。打开那一刻顺手把这段对话上**已经停着**的权限卡放行掉,
 * 不然开关开了、眼前那张卡还在等人点。审方案那张不放(D2),密码卡 / 提问卡本来就不是 `perm`。
 * 返回结掉了几张卡(测试用)。
 */
export function setAllowAll(tabId: string, next: boolean): number {
  if (!tabId || on.has(tabId) === next) return 0
  if (next) on.add(tabId)
  else on.delete(tabId)
  // 先广播状态、再结卡:撤卡广播(promptResolved)到屏幕上时,开关已经显示成开的了。
  broadcast(CH.agent.event, { kind: 'session-allow-all', runId: tabId, on: next } satisfies AgentEvent)
  // 时间线留痕:翻历史的人得看得出哪一段是没问过就跑的。打开那条算 guard(有权限含义的事)。
  broadcast(
    CH.agent.event,
    (next
      ? { kind: 'notice', runId: tabId, level: 'info', noticeKind: 'guard', text: '已开启狂飙模式 · 之后的权限申请不再询问' }
      : { kind: 'notice', runId: tabId, level: 'info', text: '已关闭狂飙模式' }) satisfies AgentEvent
  )
  if (!next) return 0
  return settlePendingWhere((kind, payload) => {
    if (kind !== 'perm' || !payload || typeof payload !== 'object') return false
    const p = payload as { runId?: unknown; tool?: unknown }
    return p.runId === tabId && p.tool !== 'ExitPlanMode' && !(typeof p.tool === 'string' && isIntegrationWriteTool(p.tool))
  }, allowViaSwitch())
}

/** 标签关掉了。不广播 —— 标签都没了,没有屏幕需要知道。 */
export function clearAllowAll(tabId: string): void {
  on.delete(tabId)
}

/** 测试用。 */
export function __resetAllowAllForTest(): void {
  on.clear()
}
