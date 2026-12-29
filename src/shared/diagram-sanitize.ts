// 图(Graphviz / Vega / D2)的 SVG 消毒配置 —— 纯数据 + 纯函数,放 shared 是为了让主进程的 d2.test.ts
// 能拿**同一份**规则把真引擎输出过一遍(渲染层 diagram-blocks.ts 是唯一真正调用它的地方)。
// 为什么拆这几样,见 renderer 的 diagram-blocks.ts 文件头「消毒」一节。

export const DIAGRAM_SANITIZE = {
  USE_PROFILES: { svg: true, svgFilters: true },
  FORBID_TAGS: ['a', 'image', 'foreignObject', 'style', 'script'],
  // `<a>` 拆掉但留里面的图形(KEEP_CONTENT 默认就是 true,写出来是因为这条是有意依赖的)。
  KEEP_CONTENT: true
}

// ━━ D2 单独一份(2026-12-17,用户定:`icon:` 只放行 D2 官方图标站(icons.terrastruct.com / icons.d2lang.com)、`link:` 做成能点)━━
//
// 和上面那份差在两个标签:
//   · `<a>` 留着 —— 点击由 link-open.tsx 的全局委托接管(和正文里的链接同一套打开策略:
//     http(s) 按偏好开、项目内相对路径开文件、`#锚点` 页内跳)。`javascript:` 之类 DOMPurify
//     默认的 URI 白名单就会剥掉 href,D2 自己也拒绝(见 d2.ts 文件头);
//   · `<image>` 留着,但 **href 只认 `data:image/…;base64,`** —— 远程图标由主进程(d2-icons.ts)
//     按白名单取回、内联成 data URI 再交过来。取不到的 / 不在白名单的,href 是原来的 https 地址,
//     在这里被剥掉,元素也一起删(见 dropD2Image)。没有这一道的话,哪天 CSP 的 img-src 放开 https,
//     模型写的任意 `icon:` 地址就会被渲染层自己去拉 —— 等于把「你在看这张图」报给第三方。
export const D2_SANITIZE = {
  USE_PROFILES: { svg: true, svgFilters: true },
  FORBID_TAGS: ['foreignObject', 'style', 'script'],
  KEEP_CONTENT: true
}

/** 图标内联后允许的 MIME。主进程取图(d2-icons.ts)和这里的判据用同一张表,不许分叉。 */
export const D2_ICON_MIMES = ['image/svg+xml', 'image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const

const ICON_DATA_RE = new RegExp(`^data:(?:${D2_ICON_MIMES.map((m) => m.replace(/[+/]/g, '\\$&')).join('|')});base64,[A-Za-z0-9+/]+=*$`)

/** `<image>` 的 href 是不是一张已经内联好的图标。 */
export function isInlinedIcon(href: string): boolean {
  return ICON_DATA_RE.test(href)
}

type AttrHookData = { attrName: string; attrValue: string; keepAttr: boolean }
/** 只用到 DOM 元素的这几样 —— 写成结构类型,主进程那份 tsconfig 没有 DOM 库也能编。 */
type El = { nodeName: string; hasAttribute(name: string): boolean; remove(): void }

/** DOMPurify `uponSanitizeAttribute` 钩子:`<image>` 的 href / xlink:href 不是内联图标就剥。 */
export function d2AttrHook(node: El, data: AttrHookData): void {
  if (node.nodeName.toLowerCase() !== 'image') return
  if (data.attrName !== 'href' && data.attrName !== 'xlink:href') return
  if (!isInlinedIcon(data.attrValue)) data.keepAttr = false
}

/** DOMPurify `afterSanitizeAttributes` 钩子:剥完没有 href 的 `<image>` 整个删(留着只是一块看不见的占位)。 */
export function dropD2Image(node: El): void {
  if (node.nodeName.toLowerCase() !== 'image') return
  if (!node.hasAttribute('href') && !node.hasAttribute('xlink:href')) node.remove()
}
