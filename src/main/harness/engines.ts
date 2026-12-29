// ─────────────────────────────────────────────────────────────────────────────
// 引擎描述表的 main 侧那一半(R4)—— 「一个运行时 → 怎么在本机建它的 driver」。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 纯数据那一半(显示名、模式、账号协议、implemented)在 `shared/engines.ts`,渲染层也读。
// 这里按 runtime 对齐成同样的 `Record<HarnessRuntime, …>`:联合类型加了成员却忘了在这登记,编译报错
// (取代了原来 registry.ts 里那个带 `never` 兜底的 switch,效果一样,但所有引擎的入口收在一处)。
//
// 以后 P1b / P2 往这一格里挂的东西:常驻连接(EngineConnection,R5)、会话存储(LocalSessionStore)、
// oneShot(R6)。版本检测(R3)是 `detect`。

import { ClaudeCodeDriver } from './claude-code-driver'
import { buildCodexLocalDriver, codexAccountProblem, codexLoginCommand, codexLoginLocal, codexOneShotModel, detectCodexLocal, recycleCodexOwnLogin } from './codex-local'
import { codexAccountModels } from './codex/codex-one-shot'
import { accountModelChoices } from './account-models'
import { buildCursorLocalDriver, cursorAccountProblem, cursorCatalog, cursorInstallState, cursorLoginCommand, cursorLoginLocal, cursorSlotModel, detectCursorLocal, installCursorLocal, recycleCursorLogin } from './cursor-local'
import type { HarnessDriver } from './driver'
import type { Account, AccountModelCatalogItem } from '../../shared/account'
import type { ModelChoice } from '../../shared/agent'
import type { EngineDetect, EngineInstall, EngineLogin } from '../../shared/engine-detect'
import { ENGINES } from '../../shared/engines'
import type { Harness, HarnessRuntime } from '../../shared/harness'

export interface EngineMainDescriptor {
  /**
   * 在本机建一个 driver。还没接上的引擎**抛**一句人话 —— 调用方(registry.driverForHarness)
   * 原样把它带到界面上,不能静默回落到 Claude:那等于用户选了 Codex、活却是 Claude 干的。
   */
  buildLocal(harness: Harness): HarnessDriver
  /**
   * 设置页「检测」:外部 CLI 找不找得到、版本够不够(R3)。缺席 = 这个引擎不靠用户自己装的 CLI
   * (Claude Code 的 CLI 随包附带)。
   */
  detect?: () => Promise<EngineDetect>
  /** 由 Selena 装它的本体(描述表 `selfInstall` 的那些)。`start` 立刻回,进度问 `state`。 */
  install?: { start: () => EngineInstall; state: () => EngineInstall | null }
  /**
   * CLI 自己的登录(§4.7)。缺席 = 没有这回事(Claude 的登录走 claude-auth.ts,不在这儿)。
   * `command` 给 argv,null = CLI 没装;`onLoggedIn` 在「没登录 → 登上了」时叫一次。
   */
  login?: { status: () => Promise<EngineLogin>; command: () => string[] | null; onLoggedIn: () => void }
  /**
   * 这一轮没显式点模型时,本机会话用哪个模型(缺席 / 回 undefined = 不传,引擎自己的默认)。
   * Claude 不用它:agent.ts 建会话时自己做 `model || modelFor('main', …)`。
   */
  defaultModel?: (harness: Harness) => string | undefined
  /**
   * 在执行节点上开会话之前,核一遍要送过去的账号(`''` = 引擎自己的登录)。有问题 → 给人看的一句话。
   * 节点只看得到「有没有带账号」:账号缺东西时这边不拦,它就会改用那台机器上引擎自己的登录 —— 烧的是另一份额度。
   */
  accountProblem?: (accountId: string) => string | null
  /** 这个账号自己的模型目录,随远程会话一起送过去(目录在 mac 上,节点问不到)。null = 没有,问引擎。 */
  accountModels?: (account: Account) => ModelChoice[] | null
  /** 没有服务地址的 key 账号(`needsBaseUrl` 为 false 的协议):拿这份 key 问引擎有哪些模型。失败就抛,原因给人看。 */
  keyCatalog?: (key: string) => Promise<AccountModelCatalogItem[]>
}

function notYet(runtime: HarnessRuntime, when: string): EngineMainDescriptor {
  return {
    buildLocal: () => {
      throw new Error(`${ENGINES[runtime].label} 引擎还没接上(${when}),这条节点记录现在开不了会话。`)
    }
  }
}

export const ENGINE_MAIN: Readonly<Record<HarnessRuntime, EngineMainDescriptor>> = {
  'claude-code': { buildLocal: (h) => new ClaudeCodeDriver(h) },
  deepseek: notYet('deepseek', '§5.1 架构预留,driver 明确延后'),
  codex: {
    buildLocal: (h) => buildCodexLocalDriver(h),
    detect: detectCodexLocal,
    login: { status: codexLoginLocal, command: codexLoginCommand, onLoggedIn: recycleCodexOwnLogin },
    // 引擎钉的账号里「对话」那一格(同一次性问答的规矩):API key 账号走网关时不传就是 Codex 的
    // 默认模型名,网关的命名空间里没有它 —— 同 ipc-context 远程那支修过的 400。
    defaultModel: (h) => codexOneShotModel(h, 'main'),
    accountProblem: codexAccountProblem,
    accountModels: codexAccountModels
  },
  cursor: {
    buildLocal: (h) => buildCursorLocalDriver(h),
    detect: detectCursorLocal,
    install: { start: installCursorLocal, state: cursorInstallState },
    login: { status: cursorLoginLocal, command: cursorLoginCommand, onLoggedIn: recycleCursorLogin },
    defaultModel: (h) => cursorSlotModel(h, 'main'),
    accountProblem: cursorAccountProblem,
    accountModels: (a) => accountModelChoices('cursor', a),
    keyCatalog: cursorCatalog
  }
}
