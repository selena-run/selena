// ─────────────────────────────────────────────────────────────────────────────
// 秘书跑在哪台引擎上(多引擎 §4.9)—— 纯逻辑,零 electron,单测直接测。
// ─────────────────────────────────────────────────────────────────────────────
//
// 规则:
//   · 新开一段:设置里「秘书」那一格选的引擎和账号;没选就跟默认引擎(shared/engine-binding 的
//     backgroundTarget,和别的后台功能同一条)。恒在本机:她的 cwd 是 userData,工具碰的是这台电脑。
//   · 「继续」/ 进程死了带 resume 重建:**那段在哪个引擎上说的就接在哪个上**(threadOwner 认),
//     不跨引擎接 —— 另一家读不懂这份记录,接上去只会是一句「没接上」。
//   · 判定(装配方 butler-codex.ts):没有弹卡,同 Claude 那条 —— `decideButlerTool` 同步判,档外直接拒。
//     灾难命令红线也在它里面(`redlines` 开着时),所以没有 PreToolUse hook 的引擎也不缺这一层。

import type { ApprovalBroker, BrokerCall, BrokerOutcome } from './approval-broker'
import type { Harness, HarnessRuntime } from '../shared/harness'
import type { ButlerDecision } from './butler-permissions'

/** `harness` 缺席 = 本机 Claude(账号和模型由槽位链现查,不需要记录)。`key` 变了 = 该换过去了。 */
export interface ButlerEngine {
  runtime: HarnessRuntime
  key: string
  harness?: Harness
}

export const CLAUDE_BUTLER: ButlerEngine = { runtime: 'claude-code', key: 'claude' }

export interface ButlerEngineDeps {
  /** 设置里「秘书」这一格现在的答案。 */
  target: () => { runtime: HarnessRuntime; harness?: Harness }
  /** 这段对话是哪个引擎的。 */
  owner: (id: string) => HarnessRuntime
  /** 接那个引擎的老对话用哪台节点(它不是秘书现在选的引擎时)。 */
  threadHarness: (runtime: HarnessRuntime) => Harness | undefined
}

function on(runtime: HarnessRuntime, harness: Harness | undefined): ButlerEngine {
  return runtime === 'claude-code' || !harness ? CLAUDE_BUTLER : { runtime, key: `${runtime}:${harness.id}`, harness }
}

export function pickButlerEngine(resume: string | undefined, deps: ButlerEngineDeps): ButlerEngine {
  const t = deps.target()
  const now = on(t.runtime, t.harness)
  if (!resume) return now
  const owner = deps.owner(resume)
  return owner === now.runtime ? now : on(owner, deps.threadHarness(owner))
}

/**
 * 外部引擎上秘书的「Broker」:只有一步 —— `decideButlerTool`。不弹卡、不审计(同 Claude 那条的 canUseTool),
 * 不看 Selena 的模式(秘书没有模式选择器)。每次调用现读权限:改档位对开着的会话立即生效。
 */
export function butlerBroker(decide: (tool: string, input: Record<string, unknown>) => ButlerDecision): ApprovalBroker {
  return {
    allowAllReversible: false,
    async decide({ tool, input, signal }: BrokerCall): Promise<BrokerOutcome> {
      if (signal.aborted) return { behavior: 'deny', message: '已停止。', via: 'stopped' }
      const d = decide(tool, input)
      return d.allow
        ? { behavior: 'allow', updatedInput: input, via: 'fast', forceAsk: false }
        : { behavior: 'deny', message: d.message ?? '这个工具现在不可用。', via: 'gate-deny' }
    }
  }
}
