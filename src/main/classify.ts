// One-shot conversation classifier — MAIN PROCESS ONLY.
//
// Auto-tags a daily-workspace (日常工作台) session. A cheap, tool-less Agent SDK call
// (reusing the user's logged-in Claude Code auth — NEVER an injected ANTHROPIC_API_KEY),
// mirroring suggestions.ts. Any failure yields [] (no tags, rather than wrong ones).
//
// Two modes, decided by whether the user keeps a preset list (设置→待办→预设标签):
//   - list NON-empty → **constrained**: only tags actually in the list survive, so the
//     history filter stays a small closed vocabulary the user chose.
//   - list EMPTY     → **free**: the model coins its own short tags. An empty list used
//     to mean "auto-tagging off"; it now means "don't fence me in" (user's call), so the
//     only thing left protecting the vocabulary is the shape guard in cleanFreeTag() —
//     the model's output is UNTRUSTED text that lands in a filter UI and on disk.

import { askOnce } from './ask-once'
import { hasJsonObject } from '../shared/json-reply'
import { modelUnconfiguredWarning } from './model-config'
import type { BackgroundSlot } from './slot-bindings'

/** Hard ceiling before we give up (→ no tags). */
const CLASSIFY_TIMEOUT_MS = 12_000
/** Never assign more than this many tags to one conversation. */
const MAX_TAGS = 4
/** Cap the conversation excerpt handed to the model. */
const MAX_TEXT = 6000
/** Longest tag we'll keep in free mode (matches session-tags.ts MAX_TAG_LEN). */
const MAX_TAG_LEN = 16

/**
 * 「被分类的是什么」+ 第三档软复用的料。全部可选 —— 不给就是会话那两档的原行为,一个字不变。
 *
 * 2026-09-17 为待办自动打标签加的(见 设计文档)。为什么会话的两档
 * 对待办都不能用,§3.3 有实测数;这里只记结论:硬闸逼模型从会话词表里硬凑,自由则有一半产出是
 * 「会议安排 / 会议日程 / 日程会议」—— 和待办本来就带的 `#会议` 等价,还碎成三个词。
 */
export interface ClassifyOpts {
  /** 分类器自称:`会话分类器`(默认)/ `待办分类器`。 */
  role?: string
  /** 「下面是__」:`用户与助手的一段对话`(默认)/ `一条待办事项`。 */
  subject?: string
  /** 「概括__的主题」:`这段对话`(默认)/ `这条待办`。 */
  summarand?: string
  /** 正文前那个冒号提示词:`对话`(默认)/ `待办`。 */
  label?: string
  /**
   * 第三档**软复用**:这个人已经在用的词。「能复用就复用,确实没有合适的才造新词」——
   * 不是硬闸(那是 `presetTags`),给了它模型仍可造词。
   *
   * 治的是**同义词漂移**:实测同一批 55 条跑两遍,`早会` 一次 `日程会议`、一次 `会议日程`。
   * 一次调用看不见另一次造过什么词,这是结构性的,只能把已有词喂回去。
   */
  suggest?: string[]
  /**
   * 禁止产出的词 —— 只是在复述**来源**的那种(待办侧:会议 / 日程 / 会议安排…)。
   *
   * ⚠️ 光靠 prompt 说"不要"不可靠,所以 `parseTags` 里**还会再硬过滤一遍**(见那里的注释)。
   * 这是本仓第三次栽在来源词上(前两次见 task-types.ts 的 `isProvenanceTag`),不留侥幸。
   */
  forbid?: string[]
  /**
   * 烧哪个槽位的额度 —— 默认 `'classify'`(会话)。待办那条链路传 `'tasktag'`。
   *
   * ⚠️ 2026-09-19 之前这里是**写死 `'classify'`** 的,于是设置页「会话自动打标签」那一格
   * 同时管着两件事,而它的名字和说明通篇只讲对话 —— 想单独给待办换个便宜模型的人在设置页里
   * 找不到对应的行,改了那一格的人也不知道自己顺手改了待办。两件事各占一格之后,这个参数
   * 就是"哪一格"的唯一来源:`modelUnconfiguredWarning` 和 `askOnce` 必须拿同一个值,
   * 一处漏改的症状是"设置里改的是 A、实际烧的是 B",而且完全没有报错。
   */
  slot?: BackgroundSlot
}

export function buildPrompt(text: string, presetTags: string[], opts: ClassifyOpts = {}): string {
  const role = opts.role ?? '会话分类器'
  const subject = opts.subject ?? '用户与助手的一段对话'
  const summarand = opts.summarand ?? '这段对话'
  const label = opts.label ?? '对话'
  const suggest = (opts.suggest ?? []).map((t) => t.trim()).filter(Boolean)
  const forbid = (opts.forbid ?? []).map((t) => t.trim()).filter(Boolean)
  // 软复用档 —— 只在"没有硬闸清单、但有已用过的词"时成立。两个条件缺一就落回原来那两档。
  if (presetTags.length === 0 && (suggest.length > 0 || forbid.length > 0)) {
    const rules = [
      `你是一个${role}。下面是${subject}。请用 0 到 ${MAX_TAGS} 个标签概括${summarand}的**主题**。`,
      '规则:'
    ]
    if (suggest.length > 0) {
      rules.push(
        '- 下面那份「已有标签」是这个人已经在用的词。**能复用就复用,不要另造近义词**' +
          '(已经有「会议日程」就不要再造「日程会议」)。确实没有合适的,才造一个新词。'
      )
    }
    if (forbid.length > 0) {
      rules.push(
        `- ⚠️ **不要产出只是在复述来源的词**(${forbid.slice(0, 6).map((t) => `「${t}」`).join('')}这类)。` +
          '这条来自哪里已经由别处标明了,再打一遍等于没打。要打就打它**关于什么**' +
          '(如「容量规划」「降本增效」「故障演练」)。'
      )
    }
    rules.push(
      `- 每个标签是 2-6 个字的中文通用主题词,最长 ${MAX_TAG_LEN} 字。`,
      '- 用可复用的类别词,不要写进具体人名、文件名、项目名、日期或一次性细节。',
      '- 只给真正贴切的;宁缺毋滥,拿不准就少给或不给。',
      '- 严格输出 JSON,形如 {"tags": ["标签A","标签B"]},不要任何其他文字。'
    )
    if (suggest.length > 0) rules.push('', `已有标签:${JSON.stringify(suggest)}`)
    return [...rules, '', `${label}:`, text.slice(0, MAX_TEXT)].join('\n')
  }
  // 原来那两档的措辞也跟着 noun/role 走 —— 默认值拼出来和 2026-09-17 之前**逐字相同**,
  // 会话侧行为一个字不变。参数化只是为了:待办侧万一 forbid/suggest 都空掉进这里,
  // 也不会对着一条待办自称"会话分类器、下面是用户与助手的一段对话"。
  const head =
    presetTags.length > 0
      ? [
          `你是一个${role}。下面是${subject}。请从给定的标签清单里,挑选最合适的 0 到 ${MAX_TAGS} 个标签来概括${summarand}的主题。`,
          '规则:',
          '- 只能从清单里选,不要发明新标签。',
          '- 只选真正贴切的;宁缺毋滥,拿不准就不选。',
          '- 严格输出 JSON,形如 {"tags": ["标签A","标签B"]},不要任何其他文字。',
          '',
          `标签清单:${JSON.stringify(presetTags)}`
        ]
      : [
          // 自由模式:清单为空 = 用户不想被限定。标签是给他自己日后检索用的,所以要"能复用"
          // ——同类对话下次应当落到同一个词上,故明确要求通用主题词、禁止把人名/文件名/时间
          // 这种一次性细节写进标签(那样每条会话都会长出一个只出现一次的标签,筛选就废了)。
          `你是一个${role}。下面是${subject}。请用 0 到 ${MAX_TAGS} 个标签概括${summarand}的主题。`,
          '规则:',
          `- 每个标签是 2-6 个字的中文通用主题词(如「技术问答」「运维排查」「文件整理」),最长 ${MAX_TAG_LEN} 字。`,
          '- 用可复用的类别词,不要写进具体人名、文件名、项目名、日期或一次性细节。',
          '- 只给真正贴切的;宁缺毋滥,拿不准就少给或不给。',
          '- 严格输出 JSON,形如 {"tags": ["标签A","标签B"]},不要任何其他文字。'
        ]
  return [...head, '', `${label}:`, text.slice(0, MAX_TEXT)].join('\n')
}

/** Shape guard for a free-mode tag (the model can write anything). Returns '' if unusable.
 *  Tags end up in a filter UI and on disk, so: single line, no control chars, length-capped
 *  — long enough for a phrase but never a sentence. */
function cleanFreeTag(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const s = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!s || s.length > MAX_TAG_LEN) return '' // over-long ⇒ it's a sentence, not a tag
  return s
}

/**
 * Extract the tags array from the model's JSON reply. With `allowed`, only tags in that
 * set survive; with `null` (free mode) any well-shaped tag does.
 *
 * `forbid` 是**来源词的硬过滤**,和 `ClassifyOpts.forbid` 那句 prompt 是同一件事的两道闸:
 * 光在 prompt 里说"不要产出复述来源的词"不可靠 —— 2026-09-17 实测 93 条真待办,自由模式
 * **51/97 的产出**是 `会议安排` / `会议日程` / `日程会议`,而 92/93 条本来就带 `#会议`。
 *
 * ⚠️ 判据是**包含**不是相等:废词恰恰是模型把来源词拼进短语造出来的(`会议`+`安排`),
 * 精确匹配一个都拦不住。代价是 `会议纪要` 这种也会被毙 —— 对一池子全是会议的待办来说,
 * 那本来也没有区分度,认这个代价。
 */
export function parseTags(raw: string, allowed: Set<string> | null, forbid: readonly string[] = []): string[] {
  const first = raw.indexOf('{')
  const last = raw.lastIndexOf('}')
  if (first === -1 || last <= first) return []
  let obj: unknown
  try {
    obj = JSON.parse(raw.slice(first, last + 1))
  } catch {
    return []
  }
  const arr = (obj as Record<string, unknown> | null)?.['tags']
  if (!Array.isArray(arr)) return []
  const out: string[] = []
  for (const t of arr) {
    if (typeof t !== 'string') continue
    const tag = allowed ? (allowed.has(t) ? t : '') : cleanFreeTag(t)
    if (tag && forbid.some((f) => f && tag.includes(f))) continue
    if (tag && !out.includes(tag)) out.push(tag)
    if (out.length >= MAX_TAGS) break
  }
  return out
}

/** Classify one conversation: into a subset of `presetTags`, or — when that list is empty
 *  — into tags the model coins itself. Never throws → [] on failure. */
export async function classifySession(text: string, presetTags: string[], opts: ClassifyOpts = {}): Promise<string[]> {
  const allowed = presetTags.map((t) => t.trim()).filter(Boolean)
  if (!text.trim()) return []

  // 槽位来自调用方(会话是 'classify',待办是 'tasktag')。⚠️ 下面三处用的必须是**同一个**
  // `slot` 变量,别再写字面量 —— 写死一处就是"设置里改的是 A、实际烧的是 B",而且不报错。
  const slot = opts.slot ?? 'classify'
  // 网关账号 + 这个槽位没配模型 ⇒ 提前退出并留一句可查的话,而不是让网关的 400 被下面
  // 那个 catch 吞得一个字都不剩(这个函数向来"从不抛",这里不破例)。
  const warn = modelUnconfiguredWarning(slot, { slot })
  if (warn) {
    console.warn(`[classify:${slot}] ${warn}`)
    return []
  }

  let answer: string
  try {
    answer = await askOnce(slot, buildPrompt(text, allowed, opts), {
      timeoutMs: CLASSIFY_TIMEOUT_MS,
      maxTurns: 1,
      allowedTools: [],
      accept: hasJsonObject,
      // classify/run-naming's original formula was the untrimmed `resultText || assistantText`.
      trim: false
    })
  } catch {
    return []
  }

  return parseTags(answer, allowed.length > 0 ? new Set(allowed) : null, opts.forbid ?? [])
}
