// 三样 GFM 规范里没有、但别处常见的行内写法(2026-12-17)。和 md-gfm-extras.ts 一样只给电脑端
// 三处 md 管线(聊天时间线、秘书 / 方案 tab、md 文件预览);手机端不接 —— emoji 表有一千八百多条,
// 手机内容层的冷启动包有闸(scripts/ios-content-size.test.mjs)。
//
//   ① `H~2~O` 下标、`2^10^` 上标(pandoc / markdown-it-sub/sup 的写法)→ `<sub>` / `<sup>`。
//   ② `:smile:` emoji 短码(GitHub 那张表,gemoji 包)→ 😄。
//
// 都是在**文本节点上**按正则切(同 md-gfm-extras.ts 的 `==高亮==`):代码、公式、链接地址天然不碰
// —— 它们不是文本节点;中间夹了别的标记(`~**2**~`)不认。
//
// —— ① 为什么下标要那么多限制 ——
// 单个 `~` 在中文回话里几乎都是**范围**(`69~98 元`、`3~5天和7~9天`、`周一~周五`),这条规则
// 我们已经为删除线守过一次(remark-gfm 的 singleTilde:false)。pandoc 的规则「两个 `~` 之间没有空白」
// 挡得住英文的 `a ~ b`,挡不住中文:`3~5天和7~9天` 两个 `~` 之间是「5天和7」,没有空格。所以再加:
//   · 开头那个 `~` 前面**不能是数字**(范围的左端几乎总是数字;`H~2~O`、`CO~2~` 前面是字母);
//   · 中间只许 1~12 个 ASCII 字母数字和 `+-=().,`(下标的实际内容);中文、空白、`/` 一律不认
//     —— `周一~周五~`、`~/.claude~` 都过不了;
//   · 结尾那个 `~` 后面不能紧跟 `~`。
// 「前面不能是数字」挡的是纯 ASCII 的连写范围 `1~3,5~7 页`(中间没有中文、没有空白,前两条都挡不住)。
// 漏网的:`CPU~GPU~TPU` 这种全是字母的连写范围会把 GPU 画成下标。认了这个代价。
//
// 上标的 `^`:中文里不当范围用,主要的冲突是 `x^2+y^2` 这种没收尾的幂 —— 两个 `^` 之间「2+y」
// 没有空白。规则:结尾那个 `^` 后面**不能紧跟字母数字**(`2^10^` 后面是空白/标点/中文,`x^2+y^2`
// 的第二个 `^` 后面是 2)。脚注 `[^1]` 已经被解析成脚注节点;没定义的 `[^x]` 留在文本里,但 `]`/`[`
// 不在允许的字符里。
//
// —— ② emoji ——
// `:名字:` 的名字必须在 gemoji 表里(不认识的原样留着),而且两边不能贴着字母数字:
// `10:30:45`、`1:100:2`(表里真有 `100` 💯)、`a:smile:` 都不认;`:+1::tada:` 连写照认。
//
// 转义:`H\~2~O` / `\:smile:` 解析完文本节点里的反斜杠已经没了,所以拿源文本对一下 ——
// 这个文本节点对应的源码里有 `\~` `\^` `\:` 的,整个节点这一样不切。
import { visit, SKIP } from 'unist-util-visit'
import type { Root, PhrasingContent, Text, Parents } from 'mdast'
import type { VFile } from 'vfile'
import { nameToEmoji } from 'gemoji'

const SUBSUP_BODY = "[A-Za-z0-9+\\-=().,]{1,12}"
const SUB_RE = new RegExp(`(?<![~\\d])~(${SUBSUP_BODY})~(?!~)`, 'g')
const SUP_RE = new RegExp(`(?<!\\^)\\^(${SUBSUP_BODY})\\^(?![\\^A-Za-z0-9])`, 'g')
const EMOJI_RE = /(?<![A-Za-z0-9_]):([a-z0-9_+-]+):(?![A-Za-z0-9_])/g

/** mdast 里没有登记 sub/sup;借 `data.hName` 让 remark-rehype 画成标签,类型名给 md-visible 等遍历者看。 */
export interface SubSupNode {
  type: 'sub' | 'sup'
  children: PhrasingContent[]
  data: { hName: 'sub' | 'sup' }
}

/** 这个文本节点的源码里有没有转义过的 `ch`(有就整个节点这一样不切,见文件头「转义」)。 */
function escapedInSource(node: Text, file: VFile | undefined, ch: string): boolean {
  const src = typeof file?.value === 'string' ? file.value : null
  const s = node.position?.start.offset
  const e = node.position?.end.offset
  if (src === null || s === undefined || e === undefined) return false
  return src.slice(s, e).includes('\\' + ch)
}

/** 自动链接(`https://…` 裸网址)的字就是网址本身 —— 里面的 `~` `:` 是地址的一部分,不碰。 */
function isAutolinkText(node: Text, parent: Parents): boolean {
  return parent.type === 'link' && (parent.url === node.value || parent.url === 'mailto:' + node.value)
}

function splitText(node: Text, re: RegExp, make: (m: RegExpMatchArray) => PhrasingContent | null): PhrasingContent[] | null {
  const out: PhrasingContent[] = []
  let last = 0
  for (const m of node.value.matchAll(re)) {
    const at = m.index ?? 0
    const made = make(m)
    if (!made) continue
    if (at > last) out.push({ type: 'text', value: node.value.slice(last, at) })
    out.push(made)
    last = at + m[0].length
  }
  if (!out.length) return null
  if (last < node.value.length) out.push({ type: 'text', value: node.value.slice(last) })
  return out
}

function subSupPass(tree: Root, file: VFile | undefined, kind: 'sub' | 'sup'): void {
  const ch = kind === 'sub' ? '~' : '^'
  const re = kind === 'sub' ? SUB_RE : SUP_RE
  visit(tree, 'text', (node: Text, index, parent) => {
    if (!parent || index === undefined || !node.value.includes(ch)) return
    if (isAutolinkText(node, parent) || escapedInSource(node, file, ch)) return
    const out = splitText(node, re, (m) => {
      if (!/[A-Za-z0-9]/.test(m[1])) return null
      const n: SubSupNode = { type: kind, children: [{ type: 'text', value: m[1] }], data: { hName: kind } }
      return n as unknown as PhrasingContent
    })
    if (!out) return
    ;(parent.children as PhrasingContent[]).splice(index, 1, ...out)
    return [SKIP, index + out.length]
  })
}

/** `H~2~O` / `2^10^` → `<sub>` / `<sup>`。排在 remark-breaks 前面(它会把文本节点按换行拆开,不影响,但保持和 remarkMark 同一处)。 */
export function remarkSubSup() {
  return (tree: Root, file?: VFile): void => {
    subSupPass(tree, file, 'sub')
    subSupPass(tree, file, 'sup')
  }
}

/** `:smile:` → 😄(gemoji 表;不认识的名字原样留着)。 */
export function remarkEmojiShortcodes() {
  return (tree: Root, file?: VFile): void => {
    visit(tree, 'text', (node: Text, _index, parent) => {
      if (!parent || !node.value.includes(':')) return
      if (isAutolinkText(node, parent) || escapedInSource(node, file, ':')) return
      node.value = node.value.replace(EMOJI_RE, (all, name: string) => nameToEmoji[name] ?? all)
    })
  }
}
