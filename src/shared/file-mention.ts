// 正文里的「文件提及」—— 她写 `src/main/latest-html.ts` 或 `App.tsx:2931` 时,那一段该不该
// 变成可点的。**纯函数,没有任何 DOM / IPC / React**,两块屏共用同一份判据。
//
// 为什么在 shared:电脑端(renderer/file-mentions.ts 的 rehype 插件)和手机端(mobile/md.ts
// 的 DOM 后处理)是两套完全不同的渲染管线 —— 一边是 react-markdown 的 hast,一边是 marked
// 吐出来的 HTML 字符串。**能共用的只有"这段文字算不算一个文件名"这一个判断**,而它恰恰是
// 最不该有两份的那一个:同一条回话在两块屏上,哪些字变蓝、哪些不变,必须一样。
//
// ## 判据:扩展名白名单,不是"看起来像路径"
//
// 试过更宽的规则(有点 + 无空格),立刻就误伤 —— 正文里这些都会变成假链接:
//
//   window.api.preview.sync   `.sync` 像扩展名
//   0.0.0.0:8080              `.0` 像扩展名,`:8080` 像行号
//   1.2.3                     版本号
//
// 白名单把这一整类挡在门外,代价是新语言要加一行。这个取舍是对的:**误判的成本是不对称的**
// —— 漏掉一个可点击只是少个便利,而把 `window.api.preview.sync` 画成链接会让人以为那是文件。

/**
 * 一次文件提及。`line`/`endLine` 来自 `foo.ts:12`(单行,只放光标)/ `foo.ts:12-20`
 * (一段连续区间,整段选中 —— 语义同 Read 的 span)。
 *
 * `lines` 来自逗号分隔的写法(`foo.ts:37,88`、`foo.ts:12-20,37`)—— **不连续**的几个点,
 * 展开成完整的行号集合,全部高亮但不选中(见 parseFileMention 下面那段注释)。
 * 只有单个数字或单个区间时不填这个字段,老代码(只认 line/endLine)一个字节都不用改。
 */
export interface FileMention {
  path: string
  line?: number
  endLine?: number
  lines?: number[]
}

/** `lines` 最多展开这么多个。一条 `37,88` 只有 2 个,但区间混进来(`1-9000,1`)不该把
 *  一整条正文变成几千个装饰 —— 编辑器画那么多条高亮本身就没意义,也不该占这个内存。 */
const MAX_MENTION_LINES = 300

/**
 * 认得的扩展名。宁可漏,不可错(见文件头)。
 * 没有 `.env` / `.gitignore` 这类**纯**点开头的名字 —— 它们过不了下面"点前面必须有字符"
 * 那一关,而为它们放宽会把 `.md`、`.ts` 这种正文里常写的裸扩展名一起变成链接。
 */
const EXTS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs',
  'md', 'markdown', 'txt', 'json', 'yml', 'yaml', 'toml', 'ini', 'xml', 'csv',
  'css', 'scss', 'less', 'html', 'htm', 'xhtml', 'vue', 'svelte',
  'py', 'go', 'rs', 'java', 'kt', 'rb', 'php', 'c', 'h', 'cpp', 'hpp', 'cs', 'swift', 'sql',
  'sh', 'bash', 'zsh', 'fish',
  'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp',
  // 2026-12-11 按历史会话的统计补的:Apple 工程 + 几种文本格式。这几个后缀在正文里几乎
  // 只会以文件名的身份出现(`Info.plist` 不会被写成属性访问)。
  'plist', 'pbxproj', 'entitlements', 'xcconfig', 'jsonl', 'qml'
])

/**
 * **有条件**才认的扩展名 —— 它们同时也是常见的属性名/方法名:`console.log`、`process.env`、
 * `import.meta.env`、`axios.patch`、`this.service`、`jsdiff.diff`。直接进 EXTS 会把这一整类
 * 画成假链接(文件头那条"误判的成本是不对称的")。
 *
 * 条件:带了目录(`logs/crash.log`),或者文件名那一截里有 `-` `_` 数字(`selena-ddns.conf`、
 * `voice_2.env`、`crash-0412.log`)—— 标识符链里的那一截几乎从来不长这样。
 * 代价说清:裸的 `crash.log`、`nginx.conf`、`Localizable.strings` 认不出来,宁可漏。
 */
const GUARDED_EXTS = new Set(['log', 'env', 'conf', 'strings', 'service', 'diff', 'patch'])

/**
 * 家目录下的绝对路径:`~/…`、`/Users/<名字>/…`、`/home/<名字>/…`。
 *
 * 这几种前缀本身就是"这是一条路径"的强信号,所以**不查扩展名**(`~/.ssh/config`、`~/.zshrc`
 * 都没有白名单里的后缀)。`/Users/<名字>/` 只按形状认、不核对是不是本人的 home:渲染时拿不到
 * home(要一次 IPC,远程项目上干脆是空的),手机端更拿不到;点下去读不到时编辑器会照实报。
 * `/etc`、`/usr`、`/volume1` 这类系统/NAS 路径继续不认(理由见下面 `/tmp/` 那段)。
 */
const HOME_PATH_RE = /^(?:~|\/Users\/[^/]+|\/home\/[^/]+)\/[^/]/

/**
 * 冒号后面的行号段:单个数字或区间,好几段之间用 `,` 或 `/` 隔开;区间的横杠认 `-` 和 `–`
 * (en dash —— 中文排版里写区间常用它)。`App.tsx:1220/1239`、`styles.css:13789–13870` 都是
 * 助手自己的写法,扩展名已经锚住了前面,`/` `–` 在这个位置上没有别的意思。
 */
const LINE_SEG = '\\d+(?:[-–]\\d+)?'
const SPEC_RE = new RegExp(`^([^:]+?)(?::(${LINE_SEG}(?:[,/]${LINE_SEG})*))?$`)
const SEG_RE = /^(\d+)(?:[-–](\d+))?$/

/** `parseFileMention` 反过来:路径带上行号,写成它认得的样子。 */
export const fileMentionText = (path: string, line?: number, endLine?: number, lines?: readonly number[]): string =>
  lines?.length ? `${path}:${lines.join(',')}` : line ? `${path}:${line}${endLine && endLine > line ? `-${endLine}` : ''}` : path

/** `foo.ts` / `src/a/b.tsx` / `App.tsx:2931` / `App.tsx:100-120` / `App.tsx:37,88` → 结构化,否则 null。 */
export function parseFileMention(raw: string): FileMention | null {
  const text = raw.trim()
  if (!text || /\s/.test(text)) return null
  if (text.includes('://')) return null // URL,不是路径
  // 点开头:裸扩展名(`.ts`)和单个隐藏文件(`.gitignore`)不认;但**点开头的目录下的路径**
  // 认(`.selena-out/x.png`、`.github/workflows/ci.yml`)—— 第一段是 `.名字/`,而 `.md` 和
  // `.chat__body` 这类 CSS 类名都不含 `/`。`./x` `../x` 不在此列(第二个字符是 `/` 或 `.`)。
  if (text.startsWith('.') && !/^\.[^./][^/]*\/[^/]/.test(text)) return null
  const home = HOME_PATH_RE.test(text)
  // 绝对路径一律不认,**只有 `/tmp/` 开这一条白名单例外**(外加上面的家目录):会话里的临时文件(截图、
  // 中间产物)就躺在这儿,AI 正文里报路径时给的是绝对路径,不是项目相对路径 —— 不认的话
  // 这段文字连可点的样子都没有(不是"点了报错",是"压根没变蓝")。别的绝对路径(`/etc/passwd`、
  // `/usr/sbin/lsof`)继续不认:那不是这条白名单要解决的问题,放开了只会把正文里顺手提到的
  // 系统路径也画成假链接。
  //
  // `/private/tmp/` 是同一个地方的另一种写法:macOS 上 `/tmp` 是指向它的软链,Claude 的
  // scratchpad(`/private/tmp/claude-<uid>/…/scratchpad/`)报出来的就是这个 realpath 形状。
  if (text.startsWith('/') && !home && !text.startsWith('/tmp/') && !text.startsWith('/private/tmp/')) return null
  if (text.includes('\\')) return null // 反斜杠多半是正则或转义,不是这儿要的相对路径

  // 冒号后面整段(`spec`)是可选的,里面允许好几段(`,` 或 `/` 隔开),每段自己是单个数字或
  // 区间。`App.tsx:37` / `App.tsx:12-20` / `App.tsx:37,88` / `App.tsx:12-20,37` / `App.tsx:1220/1239`
  // 都认;`App.tsx:37,` `App.tsx:37-` 这种没写完的不认(段本身必须是完整的数字/区间)。
  const m = SPEC_RE.exec(text)
  if (!m) return null
  const path = m[1]
  if (!path || path.endsWith('/')) return null

  if (!home) {
    const dot = path.lastIndexOf('.')
    if (dot <= 0) return null // 没扩展名,或者点在最前面
    const ext = path.slice(dot + 1).toLowerCase()
    // 点前面那一段不能为空,也不能以 `/` 结尾(`src/.ts` 之类)
    const stem = path.slice(0, dot)
    if (!stem || stem.endsWith('/')) return null
    if (!EXTS.has(ext)) {
      if (!GUARDED_EXTS.has(ext)) return null
      const name = stem.slice(stem.lastIndexOf('/') + 1)
      if (!path.includes('/') && !/[-_0-9]/.test(name)) return null
    }
  }

  const out: FileMention = { path }
  const spec = m[2]
  if (spec) {
    const segments = spec.split(/[,/]/)
    if (segments.length === 1) {
      // 老形状:单个数字 = 放光标;单个区间 = 选中整段。一个字段都不多填,
      // 下游(选区高亮那条路)不用跟着改。
      const seg = SEG_RE.exec(segments[0] as string) as RegExpExecArray
      out.line = Number(seg[1])
      if (seg[2]) out.endLine = Number(seg[2])
    } else {
      // 新形状:好几段 → 展开成完整的行号集合,去重排序,全部高亮、不做文本选中
      // (它们本来就不连续,"选中"这个动作没有意义)。
      const set = new Set<number>()
      for (const seg of segments) {
        const mm = SEG_RE.exec(seg) as RegExpExecArray
        const start = Number(mm[1])
        const end = mm[2] ? Number(mm[2]) : start
        const lo = Math.min(start, end)
        const hi = Math.max(start, end)
        for (let n = lo; n <= hi && set.size < MAX_MENTION_LINES; n++) set.add(n)
      }
      out.lines = [...set].sort((a, b) => a - b)
    }
  }
  return out
}

// ── 一个名字指着好几个文件的写法(`brief-{now,A,B}.png`)────────────────────────
//
// 那不是一个文件名,是 shell 的花括号展开。电脑端(renderer/file-mentions.ts 的
// `chooseMentionTarget` ⓪)和手机端(iOS `FileMention.swift`)都要先认出它、展开成具体名字再去找,
// 所以判据放在这儿,iOS 那份由 `scripts/gen-file-mention-fixtures.mjs` 的语料对答案。
//
// ⚠️ 只认 `{a,b}` 和 `*` 两种记号。**故意不认 `[` `]` `?`** —— `app/[id]/page.tsx` 这种
//    Next.js 动态路由是**真实存在的文件名**,把方括号当通配符会把它们从"点开就是它"变成
//    "点了只弹个搜索框"。`*` 在文件名里几乎没人用;花括号还要求里面真有个逗号,这样
//    `${x}.ts` 这类模板串不会被误判成模式。
//
// 2026-12-11 补了三样(都按历史会话的统计):
//   · 区间 `{1..5}` / `{01..03}`,以及混在逗号里的 `{,2..5}` —— 之前 `hotplug_history{,2..5}.sh`
//     会被展成字面量 `hotplug_history2..5.sh`。两端都是非负整数才算(补零照 bash:任一端写了
//     前导 0 就按较长那端的位数补齐);字母区间 `{a..e}` 不认,没见人这么写过。
//   · 占位符 `<名字>`(`cf1209-<skin>-<theme>.png`)和省略号 `…` / 整段的 `...`
//     (`ios/…/ChatCell.swift`)—— 它们以前被当成一个真文件名,点了必然落空。现在算模式串,
//     展不开(和 `*` 一样),电脑端按 glob 对搜索结果(renderer/file-mentions.ts 的 ⓪)。
const BRACE_ALT_RE = /\{[^{}]*,[^{}]*\}/
const BRACE_RANGE_RE = /\{\d+\.\.\d+\}/
const RANGE_ALT_RE = /^(\d+)\.\.(\d+)$/
/** 展不开的记号:`*`、`<占位>`、`…`、整段的 `...`。 */
const WILD_RE = /\*|<[^<>/]+>|…|(?:^|\/)\.\.\.(?:\/|$)/
/** 展开出多少条就不要了。真实场景是 2–4 条,给到 24 是为了挡住 `{a,b}{c,d}{e,f}…` 的组合爆炸。 */
const EXPAND_CAP = 24

/** 这个名字是不是"一句简写"而不是一个文件名。 */
export function isPatternMention(path: string): boolean {
  return BRACE_ALT_RE.test(path) || BRACE_RANGE_RE.test(path) || WILD_RE.test(path)
}

/**
 * 一组花括号里的备选:按 `,` 切,其中形如 `2..5` 的那一项展成区间。区间太长(超过 EXPAND_CAP)
 * 给 null。电脑端编 glob 正则时也用它(renderer/file-mentions.ts 的 mentionGlobRe)。
 */
export function braceAlternatives(body: string): string[] | null {
  const out: string[] = []
  for (const alt of body.split(',')) {
    const r = RANGE_ALT_RE.exec(alt)
    if (!r) {
      out.push(alt)
      continue
    }
    const a = r[1] as string
    const b = r[2] as string
    const lo = Number(a)
    const hi = Number(b)
    if (Math.abs(hi - lo) + 1 > EXPAND_CAP) return null
    const pad = (a.length > 1 && a.startsWith('0')) || (b.length > 1 && b.startsWith('0')) ? Math.max(a.length, b.length) : 0
    const step = lo <= hi ? 1 : -1
    for (let n = lo; ; n += step) {
      out.push(String(n).padStart(pad, '0'))
      if (n === hi) break
    }
  }
  return out
}

/**
 * `a-{x,y}.png` → `['a-x.png', 'a-y.png']`。展不开(还剩 `*` / 占位符 / 省略号、嵌套太深、
 * 条数超上限)就给空数组 —— 调用方按"那就只能让人自己挑"处理。
 */
export function expandBraces(path: string): string[] {
  let out = [path]
  for (let round = 0; round < 4 && out.some((s) => s.includes('{')); round++) {
    const next: string[] = []
    for (const s of out) {
      const m = /\{([^{}]*)\}/.exec(s)
      if (!m) {
        next.push(s)
        continue
      }
      const alts = braceAlternatives(m[1] as string)
      if (!alts) return []
      for (const alt of alts) next.push(s.slice(0, m.index) + alt + s.slice(m.index + m[0].length))
    }
    if (next.length > EXPAND_CAP) return []
    out = next
  }
  return out.some((s) => /[{}]/.test(s) || WILD_RE.test(s)) ? [] : out
}

/**
 * `~/foo.md`(含裸 `~`)→ 换成 `home` 下的真实绝对路径;不是这个写法就原样返回。
 *
 * 她在正文里报**外部**文件时常写家目录缩写(`~/workspace/ops-mcp/docs/x.md`),而
 * `~` 对任何"是不是绝对路径"的判断都是假的 —— Node 的 `isAbsolute('~/x')` 和这段文字
 * 走到哪儿都得不出"是"。不换的话它会被当成项目相对路径去解析,去项目根下找一个不存在的
 * `~` 目录,表现是点了报错「这个路径在本项目里不存在」。换完之后就是一条真实的绝对路径,
 * 后面(chooseMentionTarget → openInEditor)对绝对路径的处理本来就对 —— 走的是已有的
 * "项目外绝对路径"那条口子(main/fs-core.ts 的 `resolveExternalFile`),不必再开一道闸。
 *
 * `home` 拿不到(IPC 还没答、或者失败)就原样返回 —— 退回到"点了报错"这个**没有变得更差**
 * 的老行为,而不是拼出一个 `//foo.md` 这种更离谱的路径。
 */
export function expandHomeMention(path: string, home: string): string {
  if (!home) return path
  if (path === '~') return home
  if (path.startsWith('~/')) return home + path.slice(1)
  return path
}

// ── 落到哪个绝对路径(手机端专用)────────────────────────────────────────────
//
// 电脑端这一步走的是 `fs.findFiles` 全仓库搜索(renderer/file-mentions.ts 的
// `chooseMentionTarget`)。**手机上不能照搬**,而且不是因为麻烦:
//
// `session-files.ts` 把手机的授权模型定死成「事件流里出现过的那些绝对路径,逐字匹配」,
// 并在文件头写明了为什么不许按项目根授权 —— 按根授权等于"把整个工作区的读权限开给网络
// 那头"。给手机加一个"帮我在仓库里找 foo.ts"的接口,就是绕开那条不变式的另一种写法:
// 网络那头递一个名字进来,主进程去整个仓库里翻,翻到什么就读什么。
//
// 所以手机这边把匹配的范围**收窄到她这段会话真碰过的那些文件**:那批绝对路径本来就在
// 手机屏幕上(工具卡的文件行),对上了才画成可点的。于是不变式还是那一条 ——
// **手机能打开的,恰好就是它屏幕上画得出来的那些文件**。
//
// 代价说清楚:她在正文里提到一个**这段会话没碰过**的文件(纯讨论,没读没写),这个函数
// 就落不到路径上,而电脑上点得开。这是刻意的,不是漏做。
//
// ⚠️ **2026-09:这不再是手机上的最终答案。** `resolveMention` 落空之后,手机端(chat-view.ts
// 的 `hydrateMentions`)会把这段提及标成"可点、待服务端现查",点了发 `mention.resolve`
// (主进程 phone-ops.ts)按 `chatId` 对应的项目根去核实。这个函数本身**没有变**——它仍然只做
// "这段会话已知的路径里能不能对上",现查那条路是调用方在它落空之后另起的一段,不在这份纯函数
// 里。取舍为什么变了,写在 `shared/remote.ts` 的 `'mention.resolve'` 条目上。

/**
 * 正文里写的那个名字 → 这段会话里的哪条绝对路径。**纯函数,单测钉的就是它。**
 *
 * @param mention 正文里写的原样(裸名 `chat-view.ts`,或一截路径 `src/mobile/src/chat-view.ts`)
 * @param known 这段会话里出现过的绝对路径(手机端自己从工具卡上攒的,见 mobile/chat-view.ts)
 * @returns 唯一命中的绝对路径;没命中、或者好几个都像,都返回 null
 */
export function resolveMention(mention: string, known: readonly string[]): string | null {
  const want = mention.replace(/^\.\//, '')
  if (!want) return null
  // ① 正文写的就是绝对路径本身(少见,但她偶尔会贴全路径)。
  if (known.includes(want)) return want
  // ② 按**路径尾巴**匹配,并且必须卡在分隔符上:`view.ts` 不该命中 `chat-view.ts`,
  //    而 `src/mobile/src/md.ts` 要能命中 `/Users/…/src/mobile/src/md.ts`。
  //
  // ⚠️⚠️ **必须先去重。** `known` 是"这一屏上画出来的每一条文件行",而她反复编辑同一个
  //    文件是最常见的情形 —— 同一个绝对路径会出现三次五次,不去重的话下面那条"好几个
  //    候选就不许猜"会把**它自己**判成歧义。2026-08-10 第一版就是这么写的,表现是
  //    "正文里的文件名一个都点不开",而单测因为用了两个不同路径当例子完全没抓到。
  const tail = '/' + want
  const hits = [...new Set(known.filter((k) => k.endsWith(tail)))]
  // ③ 好几个**不同**的同名文件(`index.ts`、`types.ts` 这种到处都是)——**不许替人猜**。
  //    电脑端还能摊开给人挑(⌘P),手机上没有那个东西,于是宁可让它保持一段普通的行内码:
  //    开错一个文件比不能开更糟。
  return hits.length === 1 ? (hits[0] as string) : null
}
