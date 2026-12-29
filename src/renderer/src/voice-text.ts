// 语音定稿文字怎么落进输入框 —— 纯函数,不碰 DOM/React,所以能在 node 环境直接单测。
//
// 为什么要有"插入位置"这个概念:原先两个入口都是 `prev + ' ' + text`,永远追加到字符串
// **末尾**。可用户在录音期间是可以继续打字的(输入框没被 disable,也不该被 disable ——
// 见 voice-control.tsx 里的说明),于是他把光标停在句子中间,说出来的话却掉到了最后面。
// 根因不是"用户不该打字",而是"回填位置在录音开始时就定死了"。

/**
 * 把定稿的语音文本插进输入框内容。
 * `pos` 为 null(或越界)时退回**追加到末尾** —— 那正是改造前的行为,是安全的兜底。
 * 返回插入后的完整内容,以及插入文本末尾的光标位置。
 */
export function spliceVoiceText(value: string, pos: number | null, text: string): { value: string; caret: number } {
  const at = pos == null || pos < 0 || pos > value.length ? value.length : pos
  const after = value.slice(at)
  // 只有在**末尾**追加时才吃掉尾部空白(老规则,避免打出 "你好  在吗");插在中间时,
  // 用户敲的空格是他自己排的版,不能替他删。
  const head = at === value.length ? value.slice(0, at).replace(/\s+$/, '') : value.slice(0, at)
  const lead = head && !/\s$/.test(head) ? ' ' : ''
  const tail = after && !/^\s/.test(after) ? ' ' : ''
  const merged = head + lead + text
  return { value: merged + tail + after, caret: merged.length }
}
