/**
 * 模型回答里有没有一个能解析的 JSON 对象 —— 和各调用方自己的解析器同一个口径(第一个 `{` 到最后一个 `}`)。
 * 只用来判「要不要退回 Claude」(askOnce 的 `accept`,多引擎 §4.9),字段对不对仍由调用方自己判。
 *
 * 单独成文件而不放在 ask-once:调用方的测试整个 mock 掉 ask-once,放那里会被 mock 吃掉。
 */
export function hasJsonObject(text: string): boolean {
  const first = text.indexOf('{')
  const last = text.lastIndexOf('}')
  if (first === -1 || last <= first) return false
  try {
    const v: unknown = JSON.parse(text.slice(first, last + 1))
    return !!v && typeof v === 'object' && !Array.isArray(v)
  } catch {
    return false
  }
}
