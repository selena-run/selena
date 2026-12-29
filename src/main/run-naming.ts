// 中文名的第 3 级:请模型给剩下那几条起个名 —— MAIN PROCESS ONLY.
//
// 抄 classify.ts 那套一次性小调用:`maxTurns: 1`、无工具、12 秒上限、**失败返回空而不是
// 返回错的**、复用用户已登录的 Claude Code(绝不注入 ANTHROPIC_API_KEY)。
//
// ## 三条刻意的设计
//
// ① **不是自动跑的,是用户点一下才跑。** 计划里写的是"默认关的开关",落地成"浮层里一颗
//    按钮"——那是最强意义上的默认关:没有配置项要维护,也不会有人某天发现自己的按钮名
//    悄悄变了。跑完的结果落 `autoLabels`,所以同一条命令只花一次钱。
//
// ② **只问 1、2、4 级都给不出好名字的那几条**(`needsAutoLabel`,确定性判据)。
//    `package:install` 词表全命中,不问;`e2e:phonefold` 有词没命中,问。
//
// ③ **产出永远压在用户手改的名字之下**。写进 `autoLabels` 而不是 `overrides.label` ——
//    这两个字段分开存,就是「用户改过」这件事的结构性表达(见 shared/run-labels.ts 头注)。
//
// 为什么复用 `classify` 这个模型槽位而不新开一格:`MODEL_SLOTS` 已经七格,再多设置页就没人
// 看得懂了;而"给东西起个短名字/归个类"和自动打标签本来就是同一类活。

import { askOnce } from './ask-once'
import { hasJsonObject } from '../shared/json-reply'
import { modelUnconfiguredWarning } from './model-config'
import { cleanAutoLabel, MAX_LABEL_UNITS } from '../shared/run-labels'

/** 超过就放弃(→ 一个名字都不改)。 */
const NAMING_TIMEOUT_MS = 20_000
/** 一次最多问这么多条 —— selena 有 21 条候选,一口气问完;再多的分批也没意义。 */
const MAX_ITEMS = 40
/** 每条喂给模型的证据长度上限。 */
const MAX_EVIDENCE = 200

export interface NamingItem {
  id: string
  /** 命令名,如 `e2e:phonefold`。 */
  name: string
  /** 真正跑的那一条,如 `npm run e2e:phonefold`。 */
  exec: string
  /** 配方首行 / script 的值 —— 模型判断"这条到底在干嘛"的主要依据。 */
  body: string
  /** 作者写的说明(走到这一级说明它是空的,留着是为了将来放宽判据时不用改签名)。 */
  doc: string
}

export function buildPrompt(items: readonly NamingItem[]): string {
  const lines = items.slice(0, MAX_ITEMS).map((it) => {
    const bits = [`id: ${it.id}`, `命令: ${it.exec}`]
    if (it.body && it.body !== it.exec) bits.push(`实际执行: ${it.body.slice(0, MAX_EVIDENCE)}`)
    if (it.doc) bits.push(`作者说明: ${it.doc.slice(0, MAX_EVIDENCE)}`)
    return `- ${bits.join(' | ')}`
  })
  return [
    '你在给一个开发工具的按钮起名字。下面每一条都是某个项目里可以一键运行的命令。',
    `请为每一条起一个**简短的中文按钮名**,不超过 ${Math.floor(MAX_LABEL_UNITS / 2)} 个汉字。`,
    '规则:',
    '- 说清楚"点下去会发生什么",用动词开头(如「打包安装」「折叠屏端到端测试」)。',
    '- 看「实际执行」那一段来判断,不要只看命令名字面。',
    '- 专有名词(框架名、机器名、平台名)可以保留英文。',
    '- 拿不准的那条就**原样返回它的命令名**,不要瞎编一个听起来合理但指错东西的名字。',
    '- 不要加标点、不要写句子、不要解释。',
    '- 严格输出 JSON,形如 {"labels": {"<id>": "名字"}},不要任何其他文字。',
    '',
    '命令清单:',
    ...lines
  ].join('\n')
}

/**
 * 从模型的回复里取出 id → 名字。
 *
 * `allowed` 之外的 id 一律丢 —— 模型编一个 id 出来,落盘之后就是一条永远匹配不上的垃圾。
 * 每个名字都过 `cleanAutoLabel`(单行、无控制字符、不超上限);超长的当"它写了一句话"整条丢。
 */
export function parseLabels(raw: string, allowed: ReadonlySet<string>): Record<string, string> {
  const first = raw.indexOf('{')
  const last = raw.lastIndexOf('}')
  if (first === -1 || last <= first) return {}
  let obj: unknown
  try {
    obj = JSON.parse(raw.slice(first, last + 1))
  } catch {
    return {}
  }
  const map = (obj as Record<string, unknown> | null)?.['labels']
  if (!map || typeof map !== 'object') return {}
  const out: Record<string, string> = {}
  for (const [id, v] of Object.entries(map as Record<string, unknown>)) {
    if (!allowed.has(id)) continue
    const label = cleanAutoLabel(v)
    if (label) out[id] = label
  }
  return out
}

/** 给这几条起名。**永不抛** —— 失败就是"一个名字都没改",绝不返回错的。 */
export async function nameCommands(items: readonly NamingItem[]): Promise<Record<string, string>> {
  const wanted = items.slice(0, MAX_ITEMS)
  if (wanted.length === 0) return {}

  // 网关账号 + 这个槽位没配模型 ⇒ 提前退出并留一句可查的话,别让网关的 400 混进"一个名字
  // 都没改"这个静默失败里,查不出原因。
  const warn = modelUnconfiguredWarning('classify', { slot: 'classify' })
  if (warn) {
    console.warn(`[run-naming] ${warn}`)
    return {}
  }

  let answer: string
  try {
    answer = await askOnce('classify', buildPrompt(wanted), {
      timeoutMs: NAMING_TIMEOUT_MS,
      maxTurns: 1,
      allowedTools: [],
      accept: hasJsonObject,
      // classify/run-naming's original formula was the untrimmed `resultText || assistantText`.
      trim: false
    })
  } catch {
    return {}
  }

  return parseLabels(answer, new Set(wanted.map((i) => i.id)))
}
