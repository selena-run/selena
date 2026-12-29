// 引擎描述表(engines.ts)要用到的三个字面量类型 —— **刻意是一个不 import 任何东西的叶子**。
//
// 为什么单独放:engines.ts 被 harness.ts import(isHarnessRuntime / engineLabel),而 agent.ts
// (AgentMode)、account.ts(AccountProtocol)、agent-events.ts(session 事件上的 runtime)经
// model-config / usage 这些模块绕一圈又回到 harness.ts —— 定义留在原处,engines.ts 一 import 就成环
// (src/main/import-cycles.test.ts 连 `import type` 也算,理由见那儿的注释)。
// 原来的三处都原样 re-export,外面的 import 不用改。

/**
 * 运行时轴:哪个引擎。每个成员在 `shared/engines.ts` 的 `ENGINES` 表里有一份描述(显示名、模式、
 * 账号协议、本机是否已实现),加成员却忘了登记编译就报错。
 * `'deepseek'` 是 §5.1 预留、`'codex'` / `'cursor'` 是多引擎方案(设计文档)
 * 的两格 —— 记录能存能读,driver 接上之前 registry 显式抛「还没接上」。
 * 手机侧是宽松枚举(认不出的值落到 `unknown`):以后再加引擎,旧包的 `harness.list` 照样解得出来。
 * @swift-open
 */
export type HarnessRuntime = 'claude-code' | 'deepseek' | 'codex' | 'cursor'

/**
 * Permission mode, in Selena's friendly vocabulary (maps to the SDK permissionMode
 * in the main process):
 *  - manual → default (ask before each edit)
 *  - edit   → acceptEdits (auto-edit in the sandbox)   [Selena default]
 *  - plan   → plan (explore & propose, no execution)
 *  - auto   → auto (model classifier approves safe, pauses risky)
 */
export type AgentMode = 'manual' | 'edit' | 'plan' | 'auto'

/**
 * 决定哪些引擎能引用它(§1.1③)。Claude Code 只吃 anthropic 协议,Codex 吃 openai。
 * `cursor` 不是一种开放协议,就是 Cursor 自己的账号:只有它的官方服务认,所以没有服务地址这一说
 * (`needsBaseUrl`,shared/account.ts)。
 */
export type AccountProtocol = 'anthropic' | 'openai' | 'cursor'
