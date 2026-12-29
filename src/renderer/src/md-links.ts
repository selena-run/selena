// md 正文里那些**相对链接**(`[比稿](design-mockups/butler-tasks.html)`、`[见](./DESIGN.md)`)
// 该落到哪个文件 —— 纯函数,不碰 DOM/IPC。接线在 link-open.tsx,来源在 MarkdownView 的 baseDir。
//
// 为什么需要它:md 预览是 `dangerouslySetInnerHTML` 直出的裸 `<a href="design-mockups/x.html">`,
// 而**浏览器解析相对 href 用的是页面自己的 base URL**,不是这份 md 所在的目录。于是:
//   · 打包版(main 走 loadFile)base 是 `file:///…/out/renderer/index.html`
//     → `a.href` = `file:///…/out/renderer/design-mockups/x.html` → classifyLink 只放行
//       http/https/mailto,返回 null → 委托里 preventDefault 之后直接 return
//       = **点了一动不动**(2026-08-18 用户报的就是这个);
//   · dev 版 base 是 `http://localhost:5173/` → 判成 localhost,摊进右侧预览面板,
//     拿回来的是 vite 的 SPA fallback(一整个 Selena 副本)。
// 两条都错,而且错法还不一样 —— 因为链接层压根不知道这份文档住在哪。所以把「哪个目录」
// 当成渲染这块 md 的面板的属性传下来,在**点击那一下**解析。
//
// ⚠️ 只解析,不判存在性:和 file-mentions.ts 里 chooseMentionTarget 的理由一样(存在性会变,
//    而 MarkdownView 是 memo 的,判早了会把结论冻在首次渲染那一刻)。打不开由编辑器报红字。

/** 带 scheme 的(`https:`、`mailto:`、`file:`、`javascript:`)—— 那些不归这儿管。 */
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i

/**
 * href → 真实路径串:剥掉查询串和锚点,还原百分号转义。
 *
 * 查询串和锚点都不参与定位文件:`DESIGN.md#8-1` 要开的就是 DESIGN.md。
 * `%20` 那类转义要还原成真实文件名;坏转义(裸 `%`)保持原样,别整条丢掉。
 */
function cleanPath(raw: string): string {
  const path = raw.split(/[?#]/)[0] ?? ''
  if (!path) return ''
  try {
    return decodeURIComponent(path)
  } catch {
    return path // 半截的百分号转义 —— 按字面路径试
  }
}

/** `a/./b/../c` → `a/c`。走出根返回 null,空路径也是 null。段来自**已经 decode 过**的路径。 */
function normalize(path: string, abs: boolean): string | null {
  const out: string[] = []
  for (const seg of path.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      // 走出根就是解析不了 —— 交回原来的链接策略,别拼出一个越界路径去读。
      if (!out.length) return null
      out.pop()
      continue
    }
    out.push(seg)
  }
  if (!out.length) return null
  return (abs ? '/' : '') + out.join('/')
}

/**
 * md 里的一个 href → **项目相对路径**(baseDir 是绝对路径时给绝对路径),不是文档内链接就给 null。
 *
 * @param baseDir 这份 md 所在的目录。项目根下的文件传 `''`;项目外打开的文件(编辑器支持绝对
 *                路径)传绝对目录,结果也带回前导 `/` —— 丢了斜杠会变成一个指向仓库里的假路径。
 * @param href    `<a>` 上**原样**的 href(`getAttribute`,不是 `.href`)。`.href` 已经被 DOM
 *                拿页面 base 解析过了,到这儿就晚了。
 *
 * null 的几种:绝对 URL、协议相对(`//host/x`)、页内锚点(`#x`)、站点绝对路径(`/x`,在
 * 一份项目文档里没有确定含义)、以及 `../` 走出根的。
 */
export function resolveDocLink(baseDir: string, href: string): string | null {
  const raw = href.trim()
  if (!raw || raw.startsWith('#') || raw.startsWith('/')) return null
  if (SCHEME_RE.test(raw)) return null
  const decoded = cleanPath(raw)
  if (!decoded) return null
  return normalize(`${baseDir}/${decoded}`, baseDir.startsWith('/'))
}

/**
 * 会话正文里的一个 href → 项目相对路径。比 `resolveDocLink` **多放行一支**:
 * 以项目根开头的**绝对路径**。
 *
 * 为什么要多这一支:`resolveDocLink` 对 `/` 开头一律返回 null,那在一份**文档**里是对的
 * (`/x` 是站点绝对路径,在项目文档里没有确定含义)。但**会话正文不是文档** —— 她在那儿写的
 * `/Users/…/selena/src/App.tsx` 就是一个真实文件,而且这是她引用文件时最常用的写法。
 *
 * ⚠️ 仍然**只收项目里的**:`/etc/passwd`、`/` 开头但在别的目录下的一律 null(单测钉着)。
 * 会话正文里出现的绝对路径不一定是她写的 —— 别让一条正文把任意本地文件读进编辑器。
 *
 * @param root 这条会话所属项目的绝对根目录(`project.dir`)。空串 = 不知道 ⇒ 这一支不放行。
 */
export function resolveChatLink(root: string, baseDir: string, href: string): string | null {
  const doc = resolveDocLink(baseDir, href)
  if (doc) return doc
  const raw = href.trim()
  if (!raw.startsWith('/')) return null // 剩下的(scheme、锚点、走出根的)前面已经判过了
  const base = root.trim().replace(/\/+$/, '')
  if (!base) return null
  const decoded = cleanPath(raw)
  if (!decoded.startsWith(`${base}/`)) return null
  // 剥掉根前缀之后就是一条项目相对路径,和 md 里的相对链接落到同一个出口。
  return normalize(decoded.slice(base.length + 1), false)
}
