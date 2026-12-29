// 按域拆开的 40 个工具里,真正跨域共用的只有 text()(P2-1)——绝大多数看着像"公用"的小函数/
// 常量(withImages、roomOutcome、NO_SUCH_TASK、RULE_TRIGGER_SCHEMA……)其实只有单一域的工具用到,
// 已经跟着各自那个域下沉,别再往这个文件里塞"看起来通用"的东西。

/** MCP 工具最常见的回复形状:纯文本。 */
export const text = (s: string): { content: Array<{ type: 'text'; text: string }> } => ({ content: [{ type: 'text', text: s }] })
