/**
 * 「那台执行节点里的 Claude 没登录」横幅的状态机 —— **按节点分格**。
 *
 * 之前是 App 上一格 `string | null`,三处毛病(2026-12-10 用户报的):
 *  ① 全局显示:在一个跑在本机的项目里,也会因为后台某个 VM 标签撞了过期而挂一条横幅;
 *  ② 「忽略」只是清空 —— 那台节点上任何会话再撞一次就立刻再弹(本机那条登录框有静默期,这条没有);
 *  ③ 在 VM 里登好之后横幅不会自己收,只能手点。
 *
 * 对应的三条规则:
 *  ① 只在**当前标签的项目绑的就是那台节点**时显示(`visibleVmAuthEngine`);
 *  ② 「忽略」按节点记住,直到那台节点**成功跑过一轮**才作废 —— 之后再失败才会重弹;
 *  ③ 那台节点成功跑过一轮(`isApiAnsweredUsage`)⇒ 横幅自动收起。
 *
 * 秘书不在这里:她只走本机会话(butler-session.ts 刻意不经过 driverForHarness),
 * 发不出带 harnessId 的 auth-required,本机那条横幅/登录框另有一套。
 */
import type { AgentEvent } from '../../shared/agent-events'

export interface VmAuthState {
  /** 撞上过登录失败、还没成功跑过一轮的节点。 */
  failing: ReadonlySet<string>
  /** 用户点过「忽略」的节点。成功一轮后作废。 */
  dismissed: ReadonlySet<string>
}

export const VM_AUTH_EMPTY: VmAuthState = { failing: new Set(), dismissed: new Set() }

export type VmAuthAction =
  | { t: 'failed'; harnessId: string }
  | { t: 'succeeded'; harnessId: string }
  | { t: 'dismiss'; harnessId: string }

function withAdded(s: ReadonlySet<string>, id: string): ReadonlySet<string> {
  if (s.has(id)) return s
  const n = new Set(s)
  n.add(id)
  return n
}

function withRemoved(s: ReadonlySet<string>, id: string): ReadonlySet<string> {
  if (!s.has(id)) return s
  const n = new Set(s)
  n.delete(id)
  return n
}

/** 没变化时原样返回同一个对象 —— 每个 usage 帧都会走一次,别让它白白触发重渲染。 */
export function vmAuthReduce(state: VmAuthState, a: VmAuthAction): VmAuthState {
  switch (a.t) {
    case 'failed': {
      // 被忽略过的节点照样记进 failing(成功一轮时才知道要不要收),但 dismissed 不动 —— 不重弹。
      const failing = withAdded(state.failing, a.harnessId)
      return failing === state.failing ? state : { ...state, failing }
    }
    case 'succeeded': {
      const failing = withRemoved(state.failing, a.harnessId)
      const dismissed = withRemoved(state.dismissed, a.harnessId)
      return failing === state.failing && dismissed === state.dismissed ? state : { failing, dismissed }
    }
    case 'dismiss': {
      const dismissed = withAdded(state.dismissed, a.harnessId)
      return dismissed === state.dismissed ? state : { ...state, dismissed }
    }
  }
}

/** 当前标签的项目绑的节点要不要挂横幅;要就返回那台的 id。 */
export function visibleVmAuthEngine(state: VmAuthState, activeHarnessId: string | undefined): string | null {
  if (!activeHarnessId) return null
  return state.failing.has(activeHarnessId) && !state.dismissed.has(activeHarnessId) ? activeHarnessId : null
}

/**
 * 这一帧能不能证明「那台节点的 API 认证是好的」。
 *
 * 判据是 `usage` 帧上有真实 token:成功的一轮翻译层**不发** `result`(agent-translate.ts 的
 * `subtype === 'success'` 分支只发 usage),所以只能看 usage;而认证失败那一轮请求根本没打到
 * API —— turnTokens 为 0、contextTokens 缺席或为 0。轮中间的 live 帧只有在 `message_start`
 * 到了之后才带 contextTokens,那同样意味着 API 已经应答,提前收起也是对的。
 *
 * ⚠️ 不拿 `assistant-text`/`assistant-delta` 当判据:登录过期那句英文本身就是作为正文流式
 * 下来的(agent-translate.ts 里 isAuthExpiredText 那段)。
 */
export function isApiAnsweredUsage(ev: AgentEvent): boolean {
  return ev.kind === 'usage' && (ev.turnTokens > 0 || (ev.contextTokens ?? 0) > 0)
}
