// ─────────────────────────────────────────────────────────────────────────────
// 正文里的「文件提及」**在电脑端这一侧**的接线 —— rehype 插件 + 落点选择 + 打开动作。
// 不碰 React / IPC 的那部分可直接单测。
// ─────────────────────────────────────────────────────────────────────────────
//
// 问题:助手正文里写 `src/main/latest-html.ts` 或 `App.tsx:2931` 时,那只是一段死文本。
// 而"点文件名跳过去"这件事**能力早就有了** —— 工具卡的 fileRef 走的就是 openInEditor
// (App.tsx),只是从没接到正文上:MD_COMPONENTS 当时只覆写了 `pre`(代码块加复制按钮),
// inline code 一路直出。
//
// ⚠️ **「这段文字算不算一个文件名」的判据不在这儿**,在 `@shared/file-mention`
// (2026-08-10 搬过去的)。手机端也要认同一批字,而那边是 marked 吐 HTML 字符串、这边是
// react-markdown 的 hast —— 两套渲染管线唯一该共用的就是那个判断。**别在这儿再写一份。**
//
// ## 为什么在 rehype 层做,而不是在 `code` 组件里判断
//
// react-markdown 的 `code` 组件**同时**收到 inline code 和代码块里的 code(v10 已经没有
// `inline` prop 了),在组件里分不开。而 hast 层能看到 parent —— 代码块的 code 一定挂在
// `pre` 下面。所以遍历时带着 parent 判断,只给 inline 的那些打标记,代码块一个都不碰。
//
// 打的是 `data-file-path` 而不是换 tagName:换 tagName 就得给 react-markdown 的
// `Components` 类型开洞,而这样 `code` 组件仍是合法的 `code` 组件,读到属性才改渲染。

// ⚠️ 相对路径不是 `@shared/*`:renderer 这棵树**没配那个别名**(tsconfig.web.json 里只有
// `@renderer/*`),全篇引 shared 都是这么写的。手机端那棵树反过来,只有 `@shared/*`。
import { braceAlternatives, expandBraces, isPatternMention, parseFileMention } from '../../shared/file-mention'

export { parseFileMention, fileMentionText, expandHomeMention, isPatternMention } from '../../shared/file-mention'
export type { FileMention } from '../../shared/file-mention'

// ── rehype 插件 ───────────────────────────────────────────────────────────────

interface HastNode {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

/** 一个元素底下的纯文本(只看 text 子节点 —— inline code 里本来也只有这个)。 */
function textOf(node: HastNode): string {
  return (node.children ?? []).map((c) => (c.type === 'text' ? (c.value ?? '') : '')).join('')
}

// ── 裸名所属的目录(上下文里刚报过的那个)──────────────────────────────────────
//
// 2026-12-02 用户报的:她写
//
//   - 截图在 `/private/tmp/…/scratchpad/shot/out/`,最能说明问题的三张:
//     - `alert-light.png`:底栏和结论面板的空间分配
//
// 那个 `alert-light.png` 的意思是「上面那个目录里的 alert-light.png」—— 人读得很清楚,但点击
// 只拿到一个裸名,按项目相对路径搜 0 条、镜像里也没有,落到 ⑤ 报「这个路径在本项目里不存在」。
// 项目外的文件本来是开得了的(`resolveExternalFile` 那道口子),缺的只是**目录这半截**。
//
// 所以在 hast 层把上下文里的目录递给后面的裸名,打成 `data-file-dir`。只认两种形状,
// 都是"目录在前、裸名在后、结构上从属于它":
//   ① 同一个容器(li / p)里,目录出现在前 → 之后的兄弟及其子孙(含嵌套列表)都继承它;
//   ② 段落里报了目录,**紧跟着**的那个列表继承它(`截图在 X/:` + 换行 + 列表)。
// 不做"整条消息里最近一次提到的目录":第 1 段说的目录和第 5 段的 `App.tsx` 没有关系。
//
// ⚠️ 这只是一个**猜测的落点**,不在渲染时判存在性(理由同下面 chooseMentionTarget 那段)。
//    点击时先试 `dir/裸名`,真有这个文件才开,否则一个字不改地走原来那条路 —— 猜错的代价
//    是一次多余的 IPC,不是开错文件。

/**
 * `/abs/dir/`、`~/dir/`、项目相对的 `e2e/labs/` → 去掉末尾 `/` 的目录;不是目录写法就 null。
 * 要求**以 `/` 结尾**:不带斜杠的 `/usr/bin/env`、`src/main` 分不清是目录还是文件(后者还和
 * `origin/main` 长得一模一样),宁可不认。
 *
 * 项目相对目录是 2026-12-11 加的(历史会话里 `src/` `e2e/labs/` 这类写了 181 次)。
 * 额外挡掉:`./` `../` 开头、`//`、通配/占位记号、冒号(`a:b/` 不像路径)。
 */
export function parseDirMention(raw: string): string | null {
  const t = raw.trim()
  if (!t || /\s/.test(t) || t.includes('://') || t.includes('\\')) return null
  if (!t.endsWith('/')) return null
  if (!t.startsWith('/') && !t.startsWith('~/') && !isRelDirShape(t)) return null
  const dir = t.replace(/\/+$/, '')
  return dir && dir !== '~' ? dir : null
}

/** `e2e/labs/` / `.selena-out/` 这种项目相对的目录写法(已知以 `/` 结尾、无空白)。 */
function isRelDirShape(t: string): boolean {
  if (t.startsWith('./') || t.startsWith('../') || t.startsWith('~') || t.startsWith('-')) return false
  if (t.includes('//') || /[:*{}<>…"'`|?$]/.test(t)) return false
  // 每一段都得是个像样的名字:`.` `..` 段不要。
  return t
    .slice(0, -1)
    .split('/')
    .every((s) => s !== '' && s !== '.' && s !== '..')
}

/** 项目相对的目录(点了在文件树里定位),绝对 / `~` 的不算 —— 那些只当上下文用。 */
export function isProjectDir(dir: string): boolean {
  return !dir.startsWith('/') && !dir.startsWith('~')
}

/** `dir` + 裸名 → 一条路径。`dir` 不带末尾 `/`(parseDirMention 已经去掉了)。 */
export function joinMentionDir(dir: string, name: string): string {
  return dir + '/' + name
}

function isInlineCode(node: HastNode, parent: HastNode | null): boolean {
  return node.type === 'element' && node.tagName === 'code' && parent?.tagName !== 'pre'
}

/** 一个块(段落)里**最后**报的那个目录 —— 只看 inline code,不进代码块。 */
function lastDirIn(node: HastNode): string | null {
  let found: string | null = null
  const visit = (n: HastNode, parent: HastNode | null): void => {
    if (n.type === 'element' && n.tagName === 'pre') return
    if (isInlineCode(n, parent)) {
      const d = parseDirMention(textOf(n))
      if (d) found = d
      return
    }
    for (const c of n.children ?? []) visit(c, n)
  }
  visit(node, null)
  return found
}

function walk(node: HastNode, parent: HastNode | null, dir: string | null): void {
  if (isInlineCode(node, parent)) {
    const text = textOf(node)
    const hit = parseFileMention(text)
    // 项目相对的目录写法(`e2e/labs/`)本身也可点:在文件树里定位(见 openDirMention)。
    const asDir = hit ? null : parseDirMention(text)
    if (asDir && isProjectDir(asDir)) {
      node.properties = { ...(node.properties ?? {}), 'data-dir-path': asDir }
    }
    if (hit) {
      node.properties = {
        ...(node.properties ?? {}),
        'data-file-path': hit.path,
        ...(hit.line ? { 'data-file-line': String(hit.line) } : {}),
        ...(hit.endLine ? { 'data-file-end-line': String(hit.endLine) } : {}),
        // 逗号写法(`:37,88`)的落点 —— 好几行都高亮、不选中,见 shared/file-mention 的注释。
        ...(hit.lines ? { 'data-file-lines': hit.lines.join(',') } : {}),
        // 只给**裸名**:带了目录的(`src/a.ts`)本来就是项目相对路径,花括号/星号那种走 ⓪。
        ...(dir && !hit.path.includes('/') && !isPatternMention(hit.path) ? { 'data-file-dir': dir } : {})
      }
    }
  }
  let cur = dir
  // 段落里报的目录只交给**紧跟着**的那个列表(形状 ②)。中间隔着的空白文本不算"隔开"。
  let carry: string | null = null
  for (const child of node.children ?? []) {
    if (child.type === 'text' && !(child.value ?? '').trim()) {
      walk(child, node, cur)
      continue
    }
    const isList = child.type === 'element' && (child.tagName === 'ul' || child.tagName === 'ol')
    walk(child, node, isList && carry ? carry : cur)
    // 形状 ①:容器里一段 inline code 报了目录,之后的兄弟都继承。
    if (isInlineCode(child, node)) cur = parseDirMention(textOf(child)) ?? cur
    carry = child.type === 'element' && child.tagName === 'p' ? lastDirIn(child) : null
  }
}

/**
 * 给正文里形如文件路径的 **inline** code 打上 `data-file-path`(以及可选的行号、上下文目录)。
 * 代码块不碰 —— 判据是 parent 为 `pre`,见文件头。
 */
export function rehypeFileMentions() {
  return (tree: HastNode): void => {
    walk(tree, null, null)
  }
}

// ── 落到哪个文件 ─────────────────────────────────────────────────────────────
//
// 正文里的文件名**常常是裸的**(`remote-probe.mjs`,而它其实住在 `e2e/` 下)—— 而点击那一下
// 是按**项目相对路径**解析的,于是去仓库根下找一个不存在的东西,`fs.read` 返回 null,
// 编辑器一声不吭。用户看到的就是"这个链接点不动",而旁边那个写全了路径的能点动。
//
// 为什么不在**渲染时**就判断存不存在(那样干脆别画成链接):
//  · 存在性是**可变**的 —— 最常见的顺序恰恰是"AI 先说要写 foo.ts、然后才写";
//  · 而 `ChatBubble` 是 `memo(item)`,外部状态变了不会重算:那条链接会永远停在
//    首次渲染那一刻的判断上,比现在更糟;
//  · 想让它跟着变就得把索引版本带进 memo —— 索引在**每一次**文件写入时失效
//    (fs-ipc.ts 的 watcher,那儿明说不防抖),等于 AI 每写一个文件就重编整条时间线。
//    实测单条正文编译 1.17ms,一条 100 条的时间线就是 117ms 的同步卡顿,而 App 里
//    keep-mount 那整套架构正是为了绕开这个才建的。
// 所以判断放在**点击那一下**:一次 IPC,主进程那边索引是缓存的。

/**
 * 点了之后落到哪儿。
 *  - `open`   就是这个文件,直接进编辑器
 *  - `choose` **已经知道是哪几个**(花括号展开后真的躺在盘上的那些)—— 把这几条原样摆出来
 *             让人挑。⚠️ 和 `pick` 的区别不是形状是**信息量**:这时候答案已经在手里了,
 *             再退回一个搜索框等于把查出来的结论扔掉,让人对着一个半截词自己再找一遍。
 *  - `pick`   还不知道是哪几个(展不开的 `*`、一条都没命中、好几个同名的)—— 只能给一个
 *             搜得到东西的词,交给「找文件」让人自己接着找。
 */
export type MentionTarget =
  | { kind: 'open'; path: string }
  | { kind: 'choose'; paths: string[]; from: string }
  | { kind: 'pick'; query: string }

/**
 * 候选里**真的叫这个名字**的那些 —— 逐字相等,或者以 `/名字` 结尾。
 *
 * ⚠️ 卡在分隔符上是关键:`fs.findFiles` 是**模糊**搜(shared/path-match 的连续子串),
 * 搜 `shared/chat-lines.ts` 会把 `src/shared/chat-lines.test.ts` 一起捞回来 —— 它含
 * `chat-lines` 也含 `.ts`,只是中间多了 `.test`。而正文里的文件名是逐字的,不是搜索词:
 * 只有一个真名副其实的候选时就该直接开它,不该因为"多个 hits"把 ⌘P 摊到人脸上。
 */
function exactTailHits(path: string, hits: readonly string[]): string[] {
  const tail = '/' + path
  return hits.filter((h) => h === path || h.endsWith(tail))
}

/**
 * 路径里有没有一段是点开头的目录(`.selena-out/…`、`.worktrees/…`)。
 *
 * 那些多半是 scratch / 镜像 / 另一棵 worktree:`.selena-out/fix1107/livefix/bak/App.tsx`
 * 和 `src/renderer/src/App.tsx` 同名,但正文里写 `App.tsx` 的意思从来不是前者。索引
 * 2026-12-11 起会收它们(排在最后,见 main/fs-core.ts 的 indexSteps),所以落点这一层得知道
 * 该偏向谁 —— 只在**同名里恰好一条不在点目录下**时才偏,两条以上照样摊开让人挑。
 */
function underDotDir(p: string): boolean {
  return /(^|\/)\.[^/]+\//.test(p)
}

/** 同名的好几条里,不在点目录下的那几条;全在点目录下就原样给回去(没得偏)。 */
function preferVisible(paths: readonly string[]): readonly string[] {
  const vis = paths.filter((p) => !underDotDir(p))
  return vis.length > 0 ? vis : paths
}

// ── 星号按 glob 匹配 ───────────────────────────────────────────────────────────
//
// `expandBraces` 遇到剩下的 `*` 就放弃(它的职责是"展成具体名字",`*` 展不成)。于是
// `e2e/shots/szfocus-real-{light,dark}-*.png` 从来只能落到 `pick`,弹一个预填半截词的
// 「找文件」—— 而那批文件此刻就在 hits 里,拿模式串直接对一遍就知道是哪几条。
//
// 编成一条正则,只在**点击那一下**对 hits 跑:`{a,b}` → `(a|b)`(区间 `{1..3}` 先展开),
// `*` → `[^/]*`(shell 语义,不跨目录),`**` → `.*`;占位符 `<名字>` → `[^/]+`(一段之内),
// 省略号 `…` / 整段的 `...` → `.*`(人写省略号时省掉的常常是好几层目录)。
// 开头卡在 `/` 上,同 exactTailHits 的理由。

function escapeRe(s: string): string {
  return s.replace(/[.+?^$()|[\]\\]/g, '\\$&')
}

/** 一段**不含花括号**的文字里的通配记号 → 正则片段;其余逐字转义。 */
function wildToRe(s: string): string {
  let out = ''
  let i = 0
  while (i < s.length) {
    const ch = s[i] as string
    if (ch === '*') {
      const dbl = s[i + 1] === '*'
      out += dbl ? '.*' : '[^/]*'
      i += dbl ? 2 : 1
      continue
    }
    if (ch === '…') {
      out += '.*'
      i += 1
      continue
    }
    // 整段的 `...`(前面是开头或 `/`,后面是 `/` 或结尾)。`a...b` 这种夹在名字里的不算。
    if (s.startsWith('...', i) && (i === 0 || s[i - 1] === '/') && (i + 3 === s.length || s[i + 3] === '/')) {
      out += '.*'
      i += 3
      continue
    }
    if (ch === '<') {
      const close = s.indexOf('>', i)
      const inner = close < 0 ? '' : s.slice(i + 1, close)
      if (close > i + 1 && !/[<>/]/.test(inner)) {
        out += '[^/]+'
        i = close + 1
        continue
      }
    }
    out += escapeRe(ch)
    i += 1
  }
  return out
}

/**
 * 模式串 → 匹配项目相对路径**尾巴**的正则;编不出来(花括号没配对之类)给 null。
 * 每组花括号是一个**捕获组**,`alts[k]` 是第 k 组的备选原文 —— 排序要用(见 globMatches)。
 */
export function mentionGlobRe(path: string): { re: RegExp; alts: string[][] } | null {
  const alts: string[][] = []
  let out = ''
  let i = 0
  while (i < path.length) {
    const open = path.indexOf('{', i)
    if (open < 0) {
      out += wildToRe(path.slice(i))
      break
    }
    out += wildToRe(path.slice(i, open))
    const close = path.indexOf('}', open)
    const body = close < 0 ? '' : path.slice(open + 1, close)
    if (close < 0 || body.includes('{')) return null
    // 带逗号或区间的才是交替(同 shared 的 BRACE_ALT_RE / BRACE_RANGE_RE);`{x}` 原样当字面量。
    const list = body.includes(',') || /^\d+\.\.\d+$/.test(body) ? braceAlternatives(body) : null
    if (list) {
      alts.push(list)
      out += '(' + list.map(wildToRe).join('|') + ')'
    } else out += escapeRe('{' + body + '}')
    i = close + 1
  }
  try {
    return { re: new RegExp('(?:^|/)' + out + '$'), alts }
  } catch {
    return null
  }
}

/**
 * 把人写的占位段换成 `*`:`szfocus-real-{light,dark}-NN-*.png` 里那个 `NN` 的意思是"两位
 * 序号",不是字面量 —— 原样对 glob 一条都对不上(2026-12-11 用户报的就是这条)。
 *
 * 只认**整段**(两边是 `-` `_` `.` `/` 或首尾)、全大写、同一个字母重复的那几种:`N`/`NN`、
 * `X`/`XX`、`YYYY`、`MM`、`DD`、`HH`。真实文件名里这种段极少,而且它**只在严格匹配一条
 * 都没有时**才用(见 chooseMentionTarget ⓪),猜错的代价是多摆几条候选,不是开错文件。
 */
export function loosenPlaceholders(path: string): string {
  return path.replace(/(^|[-_./])(N+|X+|YYYY|MM|DD|HH)(?=[-_./]|$)/g, '$1*')
}

/**
 * hits 里对得上模式的那些,**按正文里花括号的书写顺序**排(`{light,dark}` ⇒ light 那批在前),
 * 同一组内按路径字典序(`-00-` `-01-` … 顺着来)。不用 hits 自己的顺序:那是 path-match 的
 * 相关度,对一批同模式的文件来说等于乱序。
 */
function globMatches(path: string, hits: readonly string[]): string[] {
  const g = mentionGlobRe(path)
  if (!g) return []
  const keyed: { p: string; key: number[] }[] = []
  for (const p of hits) {
    const m = g.re.exec(p)
    if (!m) continue
    // 备选里自己带 `*` 的对不上原文,indexOf 给 -1 —— 排到该组最前,不影响"命中与否"。
    keyed.push({ p, key: g.alts.map((list, k) => list.indexOf(m[k + 1] ?? '')) })
  }
  keyed.sort((a, b) => {
    for (let k = 0; k < a.key.length; k++) if (a.key[k] !== b.key[k]) return (a.key[k] as number) - (b.key[k] as number)
    return a.p < b.p ? -1 : a.p > b.p ? 1 : 0
  })
  return keyed.map((x) => x.p)
}

// ── 一个名字指着好几个文件的写法(`brief-{now,A,B}.png`)────────────────────────
//
// 她在正文里写 `e2e/shots/brief-{now,A,B}.png`(三版预览图)时,那**不是**一个文件名,是一句
// 简写 —— shell 的花括号展开。而 `fs.findFiles` 是按连续子串/子序列搜的(shared/path-match):
// query 里那几个 `{` `,` `}` 在任何真实路径里都不存在,于是**一条都搜不回来** → 落到下面
// chooseMentionTarget 的 ⑤「按原样开」→ 编辑器一句红字「这个路径在本项目里不存在」。
// 用户看到的就是"这种链接点了必然报错",而那三个文件明明就躺在文件树里。
//
// (下面 ④ 那条注释一直写着要照顾这类写法,但它假设 hits 非空 —— 而 hits 恰恰永远是空的。
//  单测里手喂了两条 hits,所以一路绿着。)
//
// 修法:**先把不逐字的那几段抠掉**,拿剩下最长的一段(`e2e/shots/brief-`)去搜,搜回来的
// 候选摊给人挑。展开得出的具体名字只对上一条时就直接开它。
//
// `isPatternMention` / `expandBraces` 住在 shared/file-mention.ts(iOS 手抄了一份、语料闸对答案)。

/**
 * 拿什么去搜。模式串搜自己等于搜一个不存在的东西,所以抠掉花括号/星号,取剩下**最长**的
 * 那一段(并列时取最靠前的)。
 *
 * 为什么是"最长一段"而不是"把各段拼起来":拼起来(`e2e/shots/brief-.png`)只能落到
 * path-match 的第 2 档(模糊子序列),而那一档排序里**短路径优先** —— 一堆碰巧字符顺序对上的
 * 无关文件会排在那三个真目标前面。最长的那一段(`e2e/shots/brief-`)是第 1 档(整条路径的
 * 连续子串),命中集合几乎就是意图本身。
 */
export function mentionSearchQuery(path: string): string {
  if (!isPatternMention(path)) return path
  // 直接按"记号本身"切,不引哨兵字符 —— 第一版用 NUL 当哨兵,而仓库有条卫生闸就是
  // 「源码里不许有裸 NUL」(git/grep 会把整个文件当二进制),split(正则) 干净得多。
  // 占位符 `<名字>`、省略号 `…` / `...` 同样不逐字,一并抠掉。
  const parts = path.split(/\{[^{}]*\}|\*+|<[^<>/]+>|…|\.\.\./)
  let best = ''
  for (const p of parts) if (p.length > best.length) best = p
  return best || path
}

/**
 * 正文里写的那个名字 + 按它搜出来的候选 → 到底打开哪一个。**纯函数,单测钉的就是它。**
 *
 * @param path 正文里写的原样(可能是裸文件名、完整相对路径,也可能是 `a-{x,y}.png` 这类模式)
 * @param hits `fs.findFiles(mentionSearchQuery(path))` 的结果 —— ⚠️ 搜的词是**派生**出来的,
 *             不是 `path` 原样(模式串搜自己搜不到任何东西,见上面那段)。它的排序规则是
 *             shared/path-match:第 0 档就是"连续子串命中 basename",所以裸名会精确落到
 *             同名文件上。
 */
export function chooseMentionTarget(path: string, hits: readonly string[]): MentionTarget {
  // ⓪ 模式串:拿展开出来的具体名字和 hits 求交集。**只对上一条才替人开**(`brief-{A,B}.png`
  //    而只有 A 存在,那就是它);对上好几条就把**那几条**摆出来挑。
  //
  //    ⚠️ 对上好几条时曾经也走 `pick`(2026-08-31 用户在真机上报的就是这个):
  //    `skins/{selena,ink,mint}.css` 点下去弹出的是一个预填 `skins/` 的通用「找文件」
  //    —— 框是弹了、也有结果,但结果里混着 `skins/index.ts` 这类无关文件,而刚刚算出来的
  //    「就是 selena.css 和 mint.css 这两条」被整个丢掉了。查得到答案却只给一个搜索词,
  //    比不给更让人白干一遍。展不开(`*`)、或者一条都没命中时才还是 `pick`。
  if (isPatternMention(path)) {
    // 能展成具体名字的(只有花括号)按展开顺序摆 —— 正文里写的顺序就是她想让人看的顺序;
    // 带 `*` 的展不开,改拿 glob 对 hits(顺序见 globMatches)。
    const expanded = expandBraces(path)
    let raw = expanded.length > 0 ? expanded.flatMap((c) => exactTailHits(c, hits)) : globMatches(path, hits)
    // 严格对不上时,把 `NN` 这类占位段当 `*` 再对一次(见 loosenPlaceholders)。
    if (raw.length === 0 && expanded.length === 0) {
      const loose = loosenPlaceholders(path)
      if (loose !== path) raw = globMatches(loose, hits)
    }
    const matched = [...preferVisible([...new Set(raw)])]
    if (matched.length === 1) return { kind: 'open', path: matched[0] as string }
    if (matched.length > 1) return { kind: 'choose', paths: matched, from: path }
    return { kind: 'pick', query: mentionSearchQuery(path) }
  }
  // ① 原样就对(写全了路径、或者裸名恰好躺在仓库根下)—— 别被"还有别的同名文件"带偏。
  if (hits.includes(path)) return { kind: 'open', path }
  // ② **先只看名副其实的那些**。正文里的名字是逐字的,而 findFiles 是模糊搜 —— 不先滤
  //    一道,`chat-lines.test.ts` 这种"多了一截"的邻居就会把唯一真命中挤成"歧义"。
  //    同名里只有一条不在点目录下(`.selena-out/…/App.tsx` 这种 scratch 副本)就是它。
  const exact = preferVisible(exactTailHits(path, hits))
  if (exact.length === 1) return { kind: 'open', path: exact[0] as string }
  // ③ 好几个**同名**的(`index.ts`、`types.ts` 这种到处都是)——**不许替人猜**:开错一个
  //    文件比不开更糟(尤其它后面还可能被编辑)。摊开给人挑。
  if (exact.length > 1) return { kind: 'pick', query: path }
  // ④ 一条名副其实的都没有 —— 名字本身可能不是逐字的(大小写不对、路径中间省了一段;
  //    花括号/星号那类已经在 ⓪ 处理掉了)。这时才回到"按搜索结果办":
  //    只有一个候选就是它,好几个就摊开让人挑。
  const only = hits.length === 1 ? hits[0] : undefined
  if (only) return { kind: 'open', path: only }
  if (hits.length > 1) return { kind: 'pick', query: path }
  // ⑤ 一个都没有。仍然按原样去开 —— 索引有忽略名单(`out/`、`dist/`、点开头的目录),
  //    那些文件搜不到却**读得到**,直接放弃会把今天还能开的链接弄坏。真打不开时由
  //    编辑器报一句"这个路径不存在",而不是像以前那样一声不吭。
  return { kind: 'open', path }
}

// ── 模式串在索引里一条都没有时,直接列盘再对一次 ─────────────────────────────────
//
// 2026-12-17 用户报的:正文里 `e2e/shots/plotly-skin-journal-{light,dark}-chat-{0..3}.png`
// 点下去,「找文件」预填 `e2e/shots/plotly-skin-journal-` 却「没有匹配的」—— 那 8 张图就在盘上。
// 根因是 12-11 索引改走 `git ls-files` 之后,**被 .gitignore 忽略的非点文件不进索引**(那是
// ⌘P 刻意的取舍,见 main/fs-core.ts gitIndexSteps),而 `e2e/shots/` 正好被 e2e/.gitignore
// 忽略。普通路径靠 ⑤「按原样开」照样点得动,只有模式串这一支没有退路:它只会摊一个搜不到
// 东西的词。12-11 同一天修的 szfocus-real 那条(点目录吃光封顶)也随之又坏了。
//
// 修法放在**点击那一下**、只在索引 0 命中时:把模式串前面那段逐字的目录列一次(一趟 IPC,
// `fs.list` 不看 .gitignore),拿列出来的文件再走一遍 chooseMentionTarget。不改索引:⌘P 不收
// 被忽略文件是认过的,这里要的只是"这个名字指着的那几个文件在不在"。
//
// 只列**一层**:记号出现在目录段里(`e2e/{a,b}/x.png`)时,列的是记号之前那层,子目录里的
// 文件对不上 glob 的尾巴,结果是退回原来的 `pick`,不会更坏。

/** 模式串第一个不逐字记号之前、最后一个 `/` 之前的那段目录;记号前没有 `/` 就是项目根 ''。非模式串给 null。 */
export function mentionPatternDir(path: string): string | null {
  if (!isPatternMention(path)) return null
  const m = /\{[^{}]*\}|\*|<[^<>/]+>|…|\.\.\./.exec(path)
  const head = m ? path.slice(0, m.index) : path
  const slash = head.lastIndexOf('/')
  return slash < 0 ? '' : head.slice(0, slash)
}

/** `fs.list(dir)` 的结果 → 项目相对路径(只要文件)。 */
export function listedAsHits(dir: string, entries: readonly { name: string; type: 'dir' | 'file' }[]): string[] {
  return entries.filter((e) => e.type === 'file').map((e) => (dir ? `${dir}/${e.name}` : e.name))
}

// ── 项目里一条都没有时,退到验证镜像再试一次 ─────────────────────────────────────
//
// `run_on_host` 的产物(截图、条带图……)只落在宿主的验证镜像里,从不进这个项目的索引
// (`fs.findFiles`)。正文里提它时只写了个裸名——点了之前的表现是：项目里按裸名搜,
// 0 条命中,`chooseMentionTarget` 的 ⑤ 老实按原样开,编辑器报「这个路径在本项目里不存在」。
// 那句话没说谎(确实不在项目里),但也没说清**它其实在镜像里**。
//
// 落点:项目搜 0 命中时,`App.tsx` 的 `openFileMentionAt` 会再拿同一个 query 问一次
// `verify.findFiles`,这个函数把那次搜索结果落到「验证」面板该停在哪儿。

/** 「验证」面板该停在哪儿:`dir` 必给(至少是镜像根),`file` 只在**确定**是哪一个时才有。 */
export interface VerifyFallbackTarget {
  dir: string
  file?: string
}

function dirOf(path: string): string {
  const at = path.lastIndexOf('/')
  return at < 0 ? '' : path.slice(0, at)
}

/**
 * 项目索引一条都没搜到、改问镜像之后的那批 hits → 落到哪儿。
 *
 * 复用 `chooseMentionTarget` 判断"是精确命中还是有歧义"——它不关心 hits 来自哪个根。
 * 但「验证」面板**没有** ⌘P 那样的 quick-open 浮层(choose/pick 两档都假设有一个能摆
 * 出候选让人挑的东西),所以歧义时不猜具体文件,只展开到第一个候选的父目录,让人自己
 * 在树里翻——和 `verify-target.ts` 对 artifacts glob 多命中的处理是同一个理由。
 *
 * @param verifyHits 空数组 ⇒ 镜像里也没有,回 null,调用方维持原来那句诚实的报错。
 */
export function verifyFallbackTarget(path: string, verifyHits: readonly string[]): VerifyFallbackTarget | null {
  if (verifyHits.length === 0) return null
  const target = chooseMentionTarget(path, verifyHits)
  if (target.kind === 'open') return { dir: dirOf(target.path), file: target.path }
  const first = verifyHits[0] as string
  return { dir: dirOf(first) }
}

// ── 打开动作的注册点 ──────────────────────────────────────────────────────────
//
// MD_COMPONENTS 是**模块级常量**(每次渲染新建对象会让时间线的 memo 全部失效),所以拿不到
// App 里的 openInEditor 闭包。用一个模块级注册点把它递进来 —— 和 preview-popover.ts 的
// 模块级计数器是同一种做法。

/** `dir` = rehype 层猜的上下文目录(`data-file-dir`,见上面「裸名所属的目录」);点击时先试它。 */
type Opener = (path: string, line?: number, endLine?: number, lines?: number[], dir?: string) => void

let opener: Opener | null = null

/** App 挂载时注册真正的打开动作。传 null 注销。 */
export function setFileMentionOpener(fn: Opener | null): void {
  opener = fn
}

/** 正文里点了项目相对的目录(`data-dir-path`)。同一个理由,另一个注册点。 */
let dirOpener: ((rel: string) => void) | null = null

export function setDirMentionOpener(fn: ((rel: string) => void) | null): void {
  dirOpener = fn
}

export function openDirMention(rel: string): void {
  dirOpener?.(rel)
}

/** 供 `code` 组件调用。没注册就什么都不做(比抛错安全:正文渲染在很多面板里复用)。 */
export function openFileMention(
  path: string,
  line?: number,
  endLine?: number,
  lines?: number[],
  dir?: string
): void {
  opener?.(path, line, endLine, lines, dir)
}

// ── 正文里那些名字所属的项目根 ────────────────────────────────────────────────
//
// 同一个理由(MD_COMPONENTS 是模块级常量),再来一个注册点。只服务一件事:**把正文里的
// 文件名拖进输入框**得先拼出绝对路径(见 file-drag.ts 的文件头)。
//
// ⚠️ 这里存的是「**此刻活跃**的那条会话的项目根」,不是"每条消息各自的" —— 拖拽只可能
//    发生在你正看着的那条会话上(别的标签是 display:none),所以这个近似是准的。
//    打开动作不吃这个值:它走 openFileMentionAt,那条会先查一次索引(名字常常是裸的)。
let mentionRoot = ''

/** App 在活跃标签变化时更新。'' = 不知道(那时相对路径拖不动,绝对路径照样能拖)。 */
export function setFileMentionRoot(dir: string): void {
  mentionRoot = dir
}

/** 供 `code` 组件的 dragstart 调用。 */
export function fileMentionRoot(): string {
  return mentionRoot
}
