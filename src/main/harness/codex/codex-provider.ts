// ─────────────────────────────────────────────────────────────────────────────
// 换了 Codex 账号之后,老对话怎么接
// ─────────────────────────────────────────────────────────────────────────────
//
// Codex 的线程在创建时就绑死了 model provider:订阅 / 自己登录是 `openai`,Selena 的 API key 账号是
// CODEX_PROVIDER_ID(codex-launch.ts)。实测 0.180.0(订阅 + 网关,12-23):
//   · thread/resume 改不了它:带上 modelProvider → 「Cannot change this thread's model provider from …」;
//   · 不带就照原来那个走 —— 网关账号下接订阅的对话,花的是**订阅**额度(带网关的模型名则 400);
//     订阅下接网关的对话 → -32600,那个 provider 在当前配置里不存在;
//   · thread/fork 可以换:带上 modelProvider,前文、名字、turnId 都继承,原来那段不动。
// 所以账号对不上时,用分叉代替 resume。
//
// R7:不许 import electron。

import type { CodexEngine } from './codex-engine'
import type { ThreadReadResponse } from './codex-protocol.gen'

/** config/read 的回包里只用这一格(完整的 Config 类型很大,不进 gen)。 */
interface ConfigReadLite {
  config: { model_provider?: string | null }
}

/** Codex 没在配置里写 provider 时用的那个。 */
const DEFAULT_PROVIDER = 'openai'

/** 续接时换了账号,对话里说的那一句。 */
export const CODEX_PROVIDER_SWITCH_NOTICE =
  '这段对话是用另一个 Codex 账号开的,Codex 不能中途换账号,已经复制一份用现在的账号接着聊。前面的内容都在,原来那段留在历史里。'

/**
 * 这条线程绑的 provider 和这台引擎现在的不一样 ⇒ 回现在的那个(分叉时带上);一样、或者问不出来 ⇒ undefined。
 * 问不出来按「一样」走:原来的 resume / fork 会把真正的错误报出来。
 */
export async function codexProviderSwitch(engine: CodexEngine, threadId: string, cwd: string): Promise<string | undefined> {
  try {
    const [now, was] = await Promise.all([
      engine.request<ConfigReadLite>('config/read', { cwd }),
      engine.request<ThreadReadResponse>('thread/read', { threadId })
    ])
    const current = now.config.model_provider || DEFAULT_PROVIDER
    const bound = was.thread.modelProvider
    return bound && bound !== current ? current : undefined
  } catch {
    return undefined
  }
}
