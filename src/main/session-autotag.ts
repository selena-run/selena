// 日常工作台的对话自动打标签 —— **挂在 ipc-context 的事件包装层,不在哪个 driver 里**(评审 2-1)。
//
// 原来这段写在 agent.ts 里,读的是 SDK 原始消息,于是只有本机 Claude 的会话有;Codex、远程节点的
// 日常工作台对话一个标签都不会有,也没有任何提示(和 0-6~0-8 同一类"换了引擎就静默少一块")。
// 现在只认各 driver 都会发的三种事件:`session`(拿 sessionId)、`assistant-text`(助手说的话)、
// `busy:false + turnEnd`(一轮收住),外加 ipc-context 在 send 时喂进来的用户原话。
//
// 行为照搬 agent.ts 原来那段(逐条):
//   · 每个会话对象最多跑一次,第一轮收住就判(文字不够 20 个字也算用掉这一次);
//   · 已经有标签的(多半是续接的)跳过;
//   · 摘要只留最后 8000 字;
//   · 预设清单为空**不是**关掉 —— classifySession 会让模型自己起标签(清单为空就别限制它);
//   · 任何失败都不打标签,不报错(fire-and-forget)。

import type { AgentEvent } from '../shared/agent'

export interface SessionAutoTagDeps {
  classify: (text: string, presetTags: string[]) => Promise<string[]>
  presetTags: () => string[]
  existingTags: (sessionId: string) => readonly string[] | undefined
  setTags: (sessionId: string, tags: string[]) => void
}

export interface SessionAutoTagger {
  /** 用户这一句(send 时喂)。 */
  noteUser(text: string): void
  onEvent(event: AgentEvent): void
}

const BUF_MAX = 8000
const MIN_TEXT = 20

export function createSessionAutoTagger(deps: SessionAutoTagDeps): SessionAutoTagger {
  let buf = ''
  let sessionId: string | null = null
  let done = false
  const append = (line: string): void => {
    buf += line
    if (buf.length > BUF_MAX) buf = buf.slice(-BUF_MAX)
  }
  function maybeClassify(): void {
    if (done || !sessionId) return
    const sid = sessionId
    done = true
    if ((deps.existingTags(sid) ?? []).length > 0) return
    const text = buf.trim()
    if (text.length < MIN_TEXT) return
    void deps
      .classify(text, deps.presetTags())
      .then((tags) => {
        if (tags.length) deps.setTags(sid, tags)
      })
      .catch(() => {})
  }
  return {
    noteUser(text) {
      const t = text.trim()
      if (t && !done) append(`\n用户: ${t}`)
    },
    onEvent(event) {
      if (done) return
      if (event.kind === 'session' && event.sessionId) sessionId = event.sessionId
      else if (event.kind === 'assistant-text' && event.text) append(`\n助手: ${event.text}`)
      else if (event.kind === 'busy' && !event.busy && event.turnEnd) maybeClassify()
    }
  }
}
