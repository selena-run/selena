// 上手机那根线的 JSON 序列化 —— MAIN PROCESS ONLY.
//
// 和 `JSON.stringify` 只差一件事:字符串里**不配对的 UTF-16 代理项**换成 U+FFFD。
//
// 为什么非要在出口做:`JSON.stringify` 遇到孤立代理项会写成 `"\ud83d"` 这样的转义(ES2019 的
// well-formed stringify),JS 这边读回来没事,但 iOS 的 `JSONDecoder` 碰到它直接抛
// `DecodingError.dataCorrupted`("Missing low code point in surrogate pair")—— 而且是**整个回包**
// 解不开,不是那一个字。一页翻页结果 / 一条事件因为一个半截 emoji 整个作废,代价太不对称。
// 源头(各处按 UTF-16 码元的 `slice` 截断)在 `chat-lines.ts` 的 `cutUnits` 修过一遍,但孤立
// 代理项不只是截断造的:模型输出、文件内容、命令输出本身都可能带。2026-12-20 用户截图。
//
// 只在**确实出现了**代理项转义时才走第二遍(带 replacer 的那遍要对每个值调一次函数):
// 常见路径(流式 delta 一秒几十条)只多一次正则扫描。正则可能误报(正文里字面写着 `\ud83d`
// 这几个字符),误报的代价只是多序列化一遍,结果不变。

const MAYBE_SURROGATE_ESCAPE = /\\u[dD][89a-fA-F]/

const wellFormed = (_k: string, v: unknown): unknown => (typeof v === 'string' ? v.toWellFormed() : v)

export function wireJson(v: unknown): string {
  const s = JSON.stringify(v)
  return s !== undefined && MAYBE_SURROGATE_ESCAPE.test(s) ? JSON.stringify(v, wellFormed) : s
}
