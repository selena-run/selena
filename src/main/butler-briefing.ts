// ─────────────────────────────────────────────────────────────────────────────
// 当日简报 —— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 打开秘书抽屉即拉一份简报。混合生成(用户拍板):条目**本地拼装**(待裁决 + 扫描新鲜度,
// 零成本、即时),只让 haiku **润开头一句问候**(带秘书名字 + 当日概况);模型失败/超时降级
// 为按时段的固定模板问候。按 (日期 + 概况) 记忆化,避免同一天重复开抽屉反复调模型。

import type { Briefing, BriefItem } from '../shared/butler'
import { DEFAULT_PROFILE } from '../shared/butler'
import { getSnapshot } from './butler'
import { buildBriefItems } from './butler-task-view'
import { askOnce } from './ask-once'
import { modelUnconfiguredWarning } from './model-config'
import { getSnapshot as getTasks } from './tasks'
import { tickMs } from './test-clock'

/**
 * 问候语等模型多久,超了用模板。e2e 档缩到 1.5s(见 test-clock.ts)—— 离线套件是死地址,
 * 这 9 秒必然走满(实测第 29 条 11s);而那条断言测的是「死地址下问候降级为模板」,
 * 跟等多久无关。⚠️ live 套件(真模型)强制真实档,见 e2e/live.mjs 顶部。
 */
export const GREETING_TIMEOUT_MS = tickMs(9_000, 1_500)
const MAX_GREETING_LEN = 40

/** 按时段的固定问候(也是模型失败时的降级)。 */
function timeGreeting(hour: number): string {
  const part = hour < 5 ? '夜深了' : hour < 11 ? '早上好' : hour < 13 ? '中午好' : hour < 18 ? '下午好' : '晚上好'
  return `${part},我把手头的事给你理了理。`
}

/** 本地拼装的简报条目(不调模型)。拼装逻辑在 butler-task-view.buildBriefItems(纯函数,可单测)。 */
function localItems(now: Date): { items: BriefItem[]; summary: string } {
  const t = getTasks()
  return buildBriefItems({
    tasks: t.tasks,
    clocks: t.clocks,
    activeStates: t.workflow.active,
    proposals: getSnapshot().proposals.length,
    now
  })
}

/** 一句话的当日概况(早间推送等处复用,与简报同源)。 */
export function todaySummary(now: Date = new Date()): string {
  return localItems(now).summary
}

/** 用 haiku 把问候润成一句"秘书说话";失败/超时回退 fallback。 */
async function polishGreeting(name: string, summary: string, fallback: string): Promise<string> {
  const prompt =
    `你是「${name}」,用户的贴身秘书。用一句不超过 24 字的中文,温和、体贴地跟用户打个招呼,` +
    `并自然带出今天的概况:${summary}。` +
    // 这句问候是直接给用户看的:提示里的「用户」是对内说法,输出必须是「你」(同 ADDRESS_RULE)。
    `称呼用户用「你」。只输出这一句话,不要引号、不要解释、不要 markdown。`
  // 网关账号 + 这个槽位没配模型 ⇒ 提前退回 fallback 并留一句可查的话,别让网关的 400 混进
  // "失败就用兜底问候语"这条静默路径里,查不出原因。
  const warn = modelUnconfiguredWarning('greeting', { slot: 'greeting' })
  if (warn) {
    console.warn(`[butler-briefing] ${warn}`)
    return fallback
  }
  try {
    const text = await askOnce('greeting', prompt, {
      timeoutMs: GREETING_TIMEOUT_MS,
      maxTurns: 1,
      mcpServers: {},
      // polishGreeting never looked at `assistant` messages — only a successful `result` counted.
      fallbackToAssistant: false
    })
    const line = text.trim().split('\n')[0]?.replace(/^["「『]|["」』]$/g, '').trim().slice(0, MAX_GREETING_LEN)
    return line || fallback
  } catch {
    return fallback
  }
}

// 记忆化:同一天、概况不变就复用上次的问候(不再调模型)。**只缓存问候**,不缓存整份简报 ——
// 条目里有随时会变的东西(正在计时、逾期条数刚被清掉),缓存整份会把新鲜条目压成旧的。
let greetCache: { key: string; greeting: string } | null = null

/** 生成当日简报(抽屉打开时经 butler:briefing 拉取)。永不抛。 */
export async function getBriefing(): Promise<Briefing> {
  const s = getSnapshot()
  const name = s.profile?.name?.trim() || DEFAULT_PROFILE.name
  const now = new Date()
  const { items, summary } = localItems(now)
  const dateKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`
  const key = `${dateKey}|${name}|${summary}`

  let greeting = greetCache?.key === key ? greetCache.greeting : ''
  if (!greeting) {
    greeting = await polishGreeting(name, summary, timeGreeting(now.getHours()))
    greetCache = { key, greeting }
  }
  return { greeting, items, generatedAt: now.toISOString() }
}
