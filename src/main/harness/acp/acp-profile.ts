// ─────────────────────────────────────────────────────────────────────────────
// ACP 引擎的 profile:纯数据(多引擎 P2-1,§4.1 R4)
// ─────────────────────────────────────────────────────────────────────────────
//
// 通用 AcpDriver 只认这张表;接一个新的 ACP 引擎(Cursor、Gemini CLI、Kimi CLI…)只是多一份数据。
// **不放函数、只放可序列化的字段** —— 形状按「将来能由插件声明」留(§4.1),到那时 `'cursor'` 这类
// runtime 可能收成 `'acp' + profileId`。
//
// R7:零 electron。

import type { HarnessRuntime } from '../../../shared/engine-types'
import type { AcpToolKind } from './acp-protocol'

export interface AcpProfile {
  /** 稳定 id(rawLog、日志用)。 */
  id: string
  /** 它算哪个引擎 —— 登录失效时盖在 `auth-required` 上,界面据此不弹 Claude 登录框。 */
  runtime: HarnessRuntime
  /** 给人看的引擎名,进提示文案(「Cursor 进程意外退出了」)。 */
  label: string
  /** 在用户 shell 的 PATH 上找的命令名。 */
  command: string
  args: string[]
  /** 覆盖二进制路径的环境变量(调试 / 用户装在 PATH 外)。 */
  binEnv?: string
  /**
   * initialize 之后要调 `authenticate` 的方法 id。对面 `authMethods` 里**没有**它就不调
   * (已经登录的 agent 可能不列);调了失败 = 握手失败,会话收到原话。
   */
  authMethodId?: string
  /**
   * Selena 模式 → agent 的 mode id。
   * `strict`:有副作用的操作都来问的那一档 —— R2:引擎一律跑最严的,Selena 的模式在 Broker 里自己模拟(§4.4)。
   * `plan`:agent 原生的方案模式(Cursor 的 `plan`)。和 `planConfig` 二选一。
   */
  modes: { strict: string; plan?: string }
  /** 方案模式由一个 config option 开关(codex-acp 的 `collaboration_mode`)。 */
  planConfig?: { configId: string; on: string; off: string }
  /**
   * 引擎自己发明的非标准 tool kind → 标准 ACP kind(先映射、再按标准 kind 归一到 Selena 规范名,
   * 见 acp-translate 的 `canonCallsOf`)。只能映到标准 kind,不能直接指定规范名 —— 规范名决定闸怎么判,
   * 不给 profile 开这个口子(§4.3:规范名只有一处来源)。
   */
  toolKindMap?: Partial<Record<string, AcpToolKind>>
  /**
   * 接受的扩展服务端请求(`cursor/ask_question` 之类)。第一期**一个都没接**:不在这里的请求
   * 由 EngineConnection 回 -32601 并提示一句(§4.5「不认识的请求不能默认 accept」)。
   */
  extensions?: string[]
  /** 实测过的 agent 版本(只进文案 / rawLog,不做闸)。 */
  testedVersion?: string
}

/**
 * `@agentclientprotocol/codex-acp`(Zed 的 Codex ACP 适配器)。**不是产品路线** —— Codex 走原生
 * app-server(§3)。它在这里只因为它是手边唯一能经 litellm 真跑的 ACP agent:AcpDriver 的回放样本
 * (fixtures/codex-acp-2.16.1-*.jsonl)和真跑探针都用它。
 *
 * 12-22 实测(2.16.1,内带 codex 0.178.0):
 *  · modes:read-only / workspace-write / agent(缺省,"Auto review")/ agent-full-access。
 *    read-only 下**读不问**(kind 'read' 的命令、甚至 `cat … || echo …` 这种 execute 也直接跑,
 *    沙箱兜底),写盘的命令和改文件才来 request_permission —— 也就是说没来问的 Broker 判不到,
 *    和 Codex 原生 untrusted「每条都问」不同。
 *  · 方案模式是 config option `collaboration_mode` = plan|default;出完方案发一条 kind `switch_mode`
 *    的 request_permission(rawInput.plan 是方案 markdown),批了它自己切回 default 接着做。
 *  · 拒绝只有一个选项 `cancel`(reject_once,"No, and tell Codex what to do differently"),选它整轮结束。
 */
export const CODEX_ACP_PROFILE: AcpProfile = {
  id: 'codex-acp',
  runtime: 'codex',
  label: 'Codex(ACP)',
  command: 'codex-acp',
  args: [],
  binEnv: 'SELENA_CODEX_ACP_BIN',
  modes: { strict: 'read-only' },
  planConfig: { configId: 'collaboration_mode', on: 'plan', off: 'default' },
  testedVersion: '2.16.1'
}
