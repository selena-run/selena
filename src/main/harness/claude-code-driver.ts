// ─────────────────────────────────────────────────────────────────────────────
// ClaudeCodeDriver —— 把今天那套 `query()` 封成一个 HarnessDriver。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 这是 driver 边界**之下**的第一个(也是目前唯一)实现:允许自由用 Claude Agent SDK 的类型。
// 但它对外只暴露 driver.ts 里那两个中立接口 —— `createSession` 直接转调 agent.ts 的同名函数,
// 一个字节都不改,所以 `'local'` harness 的行为和抽象之前**逐字节等价**(这是 H1 的硬回归)。
//
// 「封一层」的意义不在于此刻,而在于:第二个引擎(deepseek 等)接进来时,只需在这一层平行再写
// 一个 driver,agent.ts 的主路径与 runTurn 一行都不用动(§5.1 #2)。

import { createSession } from '../agent'
import { listServers } from '../mcp'
import type { AgentSession, HarnessDriver, SessionConfig, SessionHandlers } from './driver'
import type { Harness, HarnessCaps } from '../../shared/harness'

/**
 * Claude Code 的能力矩阵 —— 全绿:今天 UI 上有的控制操作它全支持。
 *
 * 这里显式列全,不是废话:第二个引擎接进来时,它的 driver 会有一份**不全绿**的矩阵,UI 的
 * 降级逻辑要靠「两份矩阵对着比」才成立。现在把满配写死,就是给那时候当基准(§5.1 #3)。
 */
export const CLAUDE_CODE_CAPS: HarnessCaps = {
  resume: true,
  fork: true,
  rewind: true,
  setModel: true,
  setEffort: true,
  setMode: true,
  thinking: true,
  perToolApproval: true,
  images: true,
  usage: true,
  supportedModels: true,
  sideQuestion: true,
  stopTask: true,
  // 就地跑 = 项目目录就在这台 mac 上,五个面板全是今天的行为。这一整块必须恒 true:
  // 它就是「和抽象之前逐字节等价」的那条安全网。
  fileRead: true,
  fileWrite: true,
  vcs: true,
  terminal: true,
  run: true,
  preview: true,
  // 就地跑:agent.ts 主对话 `plugins: sessionPlugins()` + `skills: sessionSkills()` 都传了
  // (设计文档 §3.P0),技能这一位和上面五个面板一样恒 true。
  skills: true,
  // 就地引擎的"宿主"就是它自己 —— 她的 Bash 本来就在这台 mac 上跑,再开一条"请宿主跑"的通道
  // 只会多一条绕过本机权限管线的怪路。恒 false,不是"暂未实现"。
  hostExec: false,
  // 占位:真值由 capabilities() 现算(见下面那条注释),这里的 0 只是让常量满足类型、
  // 从没被真正读过 —— capabilities() 永远回一份 spread 过的新对象。
  mcpUsable: 0
}

/** 就地 Claude Code 引擎的 driver。无状态:会话状态全在它 `createSession` 产出的 AgentSession 里。 */
export class ClaudeCodeDriver implements HarnessDriver {
  constructor(readonly harness: Harness) {}

  capabilities(): HarnessCaps {
    // ⚠️ 这一位**现算**,不能塞进上面那个静态常量:MCP 服务器随时可能被加/删
    // (设置 → 扩展),而能力矩阵是"这台引擎此刻给不了什么"—— 缓存一个旧数字比多算一次贵。
    //
    // ⚠️⚠️ **数的是配置了几个,不是 enabled 的那几个。** 这一位答的是"节点能力"(这台机器
    // 装不装得下这些服务器),不是"用户把哪些拨成了关"——那是另一件事(全局/项目/会话层的
    // 开关,§6.5.3 的 ∩ 交集),两者混在一起的后果是:用户自己把某个服务器拨关,界面却说成
    // "这台节点给不了它"(2026-08-30 实测踩过:拨关 pg 之后项目药丸凭空多出一条「1 项能力
    // 受限」,而这台就是本机,压根不该有能力缺口)。就地引擎没有 §6.5.3 那条 ⛔("远程节点上
    // 一个都没有"),它能装下**全部**已配置的服务器,不看 enabled。
    return { ...CLAUDE_CODE_CAPS, mcpUsable: listServers().length }
  }

  createSession(config: SessionConfig, handlers: SessionHandlers): AgentSession {
    // 逐字节等价:同一个函数,原样转调。别在这里加任何包装/拦截 —— 那就破了硬回归。
    //
    // 第三参是**这台引擎的 id**(方案 §3.2 的模型覆盖):agent.ts 拿它去解析
    // `modelOverride`。内建 local 上没有覆盖,`effectiveModelConfig` 合出来就是全局那份 ——
    // 所以 H1 的硬回归照旧成立(`local` 走这条路和抽象之前一模一样)。
    //
    // ⚠️ 刻意**不**塞进 `config`:`SessionConfig` 是 driver 边界的中立词汇表,一旦长出
    //    「模型覆盖用的 harnessId」这种字段,每个新 driver 都得回答「我该拿它干什么」。
    return createSession(config, handlers, this.harness.id)
  }
}
