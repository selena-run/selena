// ─────────────────────────────────────────────────────────────────────────────
// 输入框里的**行内补全**原语 —— `@`(项目文件)和 `/`(斜杠命令)共用的那一层。
// 纯函数,不碰 React / IPC / window,所以能直接单测。
// ─────────────────────────────────────────────────────────────────────────────
//
// 方案:设计文档 §P1。
//
// 抽出来的是**判据**,不是 UI:从"光标前的文本"抠出 token、以及"这个 token 的身份是什么"。
// 这两件事此前长在 chat-views.tsx 里那个两千行的组件中间,没法单独测 —— 而它们恰恰是
// 两个补全源唯一有实质分歧的地方(`@` 随处弹,`/` 只在开头弹),也是最容易改错的地方。
//
// 留在组件里的仍然是 UI 那半边:防抖查询、菜单渲染、焦点与滚动。那些东西离开 DOM 没有意义。

/** 一个正在被补全的 token 在正文里的位置。`[start, end)` 是**连同引导符**的整段。 */
export interface Trigger {
  /** 引导符之后那一串(`@src/ma` → `src/ma`;`/comp` → `comp`)。可能是空串。 */
  token: string
  /** 引导符本身在正文里的下标。选中之后从这里开始切。 */
  start: number
  /** token 末尾(= 光标位置)。 */
  end: number
}

/** 从「光标之前的文本」里抠出一个 token。抠不出 ⇒ 菜单关。 */
export type Matcher = (value: string, caret: number) => Trigger | null

/**
 * 一个 token 的**身份** = 它在正文里的起点 + 查询词。
 *
 * 干什么用的:Esc 抑制。按下 Esc 关掉菜单之后,Chromium 紧接着为这同一记 Esc 补发一次
 * `select`(它把 textarea 的选区重置了),onSelect 拿着没变的正文重算,菜单原地又开回来 ——
 * **等于这条 Esc 从来没生效过**,而且看不出来(实测见 chat-views 里 mentionOffRef 的注释)。
 * 记下"刚关掉的是哪一个 token",补发的那次就认得出来。
 *
 * 光标一动、字一改,身份就变了 —— 所以菜单会照常回来,抑制只对"同一个 token"有效。
 */
export const triggerKey = (t: Trigger): string => `${t.start}:${t.token}`

/**
 * `@` —— 项目文件引用。**不管前面是什么字符都弹**。
 *
 * 判据几经收紧又放开:最早是"行首或空白之后"(`\s`),中文句子字与字之间没有空格
 * ("帮我看下@main.ts" 里 @ 前面是"下"),那版本在中文正文里几乎打不开菜单;改成
 * "行首或非单词字符之后"(`[^\w]`)之后中文能触发了,但 `test@example.com` 这类前面是
 * 字母的还是不触发,规则本身就多一层要记。**2026-09-09 用户明确要求:@ 不管前面是什么都
 * 弹** —— 她很少真的打邮箱地址,而这菜单只是浮在输入框上方的可忽略建议,不吞任何按键、
 * 不改正文,弹错了当没看见继续打字就是了(邮箱敲完只要不点选项,`@` 原样留在文本里)。
 * 于是干脆不再判"前面是什么",只看"光标前那串连续非空白字符里最后一个 @"。
 */
export const matchMention: Matcher = (value, caret) => {
  const m = /@([^\s@]*)$/.exec(value.slice(0, caret))
  if (!m) return null
  const token = m[1]
  return { token, start: caret - token.length - 1, end: caret }
}

/**
 * `/` —— 斜杠命令。**只在正文第 0 个字符是 `/`、且光标还在第一个 token 内时**弹。
 *
 * ⚠️ 为什么不照抄 `@` 那条"随处弹":
 *  ① 正文里斜杠太常见了 —— `src/main/`、`and/or`、`9/17`、URL。`@` 弹错了无伤大雅
 *    (它只是个建议),但 `/` 选中之后**会改写正文**(把 `/name ` 写进去),弹错的代价不对称。
 *  ② 语义本来就不同:`@` 是在句子里**行内插入一个引用**,而 `/` 是声明**这一整轮是一条命令** ——
 *    它只可能出现在最前面。CLI 那边的展开规则也是这么定的。
 *
 * "光标还在第一个 token 内"这一条不能省:`/archify 帮我画` 打到后半句时菜单必须已经关了,
 * 否则一按回车就把整句话替换成了 `/archify `。
 */
export const matchSlash: Matcher = (value, caret) => {
  if (value[0] !== '/') return null
  const m = /^\/([^\s]*)/.exec(value)
  if (!m) return null
  const token = m[1]
  // token 末尾的下标 = 1(那个斜杠)+ token 长度。光标越过它就说明已经在打参数了。
  const end = 1 + token.length
  if (caret > end) return null
  return { token, start: 0, end }
}

/**
 * 两个源的选举:`/` 先问,`@` 后问。
 *
 * 顺序有意义但不制造冲突 —— 两者天然互斥:`/` 只在第一个 token 内成立,而那一段里
 * 出现 `@` 的话(`/@foo`)本来就该按命令处理。一旦打了空格,`/` 自动让位,
 * 于是 `/archify @src/main.ts` 后半段的 `@` 照常弹文件菜单。
 */
export const MATCHERS: readonly { kind: 'slash' | 'file'; match: Matcher }[] = [
  { kind: 'slash', match: matchSlash },
  { kind: 'file', match: matchMention }
]

/** 当前该开哪个源的菜单(都抠不出 ⇒ null,菜单关)。 */
export function matchAny(value: string, caret: number): { kind: 'slash' | 'file'; trigger: Trigger } | null {
  for (const { kind, match } of MATCHERS) {
    const trigger = match(value, caret)
    if (trigger) return { kind, trigger }
  }
  return null
}
