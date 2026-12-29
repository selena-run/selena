// ```dot / ```graphviz、```vega-lite / ```vega、```d2 代码块 → 内联 SVG,**渲染层这一半**(2026-12-17)。
//
// 三种图走的路不一样,但「之后」的事是同一套,所以放一个文件:
//   · Graphviz:引擎在**主进程**(wasm,渲染层的 CSP 不许编 wasm),这里发 IPC 拿 SVG。见 main/graphviz.ts。
//   · D2:同上,主进程(worker 线程)。配色不进主进程 —— 它出的 SVG 带 `fill-N1` 这类类名,
//     styles.css 的 `.md-d2` 按皮接管;这里只告诉它两件排版层面的事:手绘不手绘、深底还是浅底。
//   · Vega-Lite:引擎在**渲染层**(vegalite-render.ts,懒加载的大 chunk)。不放主进程是因为 spec 里有
//     表达式(`calculate` / `filter`),那是不可信输入在求值 —— 不能放在有 Node 权限的进程里。
// 共同的部分:缓存、**消毒**、把 `<pre>` 换成图(给 md 预览 / 秘书 / 方案 tab 那条后处理路用;
// 聊天时间线走 diagram-figure.tsx,也用这里的 `diagramSvg`)。
//
// ━━ 消毒(`sanitizeDiagramSvg`)━━
// 和 mermaid / svgbob **不一样**:那两家的 SVG 里没有作者能控制的标签 / 属性,不过 DOMPurify。
// 这两家有 ——
//   · Graphviz 把 `URL=` / `href=` 原样变成 `<a xlink:href>`(可以是 `javascript:`),`class=` / `id=` 原样落地;
//   · Vega 的 `href` 通道同样出 `<a>`,`image` mark 出 `<image href=远程地址>`。
// 所以一律过 DOMPurify 的 SVG 配置,并且**拆掉 `<a>`**(留里面的图形):图在应用窗口里,点一下
// 链接就是整个窗口被导航走,没有「在新标签打开」这回事。`<image>` / `<foreignObject>` / `<style>`
// 一并不要 —— 前者是外链图(CSP 本来也挡),后两个能把作者的 HTML / CSS 带进页面。
//
// **Plotly 例外**(2026-12-17,plotly-render.ts):出来的不是 SVG,是一张 `<img src="data:image/png…">` 快照
// (理由见那个文件头:每页 16 个 WebGL context)。作者控制的东西(标题、标签)全烤在像素里,DOM 上只有
// 我们自己拼的一个 `<img>`;仍过一遍只许 `img` 和五个属性的 DOMPurify,多一道闸不费事。
// `DiagramResult.svg` 这个字段名对它不贴切 —— 它的意思是「要塞进 `.md-diagram` 的那段标记」。
//
// **D2 例外**(2026-12-17,用户定):`<a>` 留着、交给 link-open.tsx 的全局点击委托(这里不是「整个窗口
// 被导航走」—— 那层委托会 preventDefault 再按打开策略走);`<image>` 只留主进程内联好的 data URI
// 图标。规则在 shared/diagram-sanitize.ts 的 `D2_SANITIZE` / `d2AttrHook`。用**单独一个 DOMPurify
// 实例**挂钩子,不碰全局那个(正文的 renderMarkdown 也用它,钩子挂上去就是全局生效)。

import DOMPurify from 'dompurify'
import { D2_SANITIZE, DIAGRAM_SANITIZE, d2AttrHook, dropD2Image } from '../../shared/diagram-sanitize'
import { DIAGRAM_LABEL, DIAGRAM_LANG, type DiagramKind } from './diagram-langs'
import type { FsReadResult } from '../../shared/fs'
import { READ_CAP } from '../../shared/fs'
import { resolveDocLink } from './md-links'
import { PLOTLY_CAMERA_EVENT, plotlyCamerasOf, srcKey, type Cameras } from './plotly-camera'
import { inlineSources, parseDataFile, sourcesOf, type Table } from './plotly-data'
import { findSkin } from './skins'

export type { DiagramKind }
/** 画成了给 svg;画不出来给 err(给人看的一行,原因照引擎原文)。 */
export type DiagramResult = { svg: string; err?: undefined } | { svg?: undefined; err: string }

let d2Purify: ReturnType<typeof DOMPurify> | null = null

const PLOTLY_SANITIZE = { ALLOWED_TAGS: ['img'], ALLOWED_ATTR: ['src', 'width', 'height', 'alt', 'class'] }

export function sanitizeDiagramSvg(svg: string, kind?: DiagramKind): string {
  if (kind === 'plotly') return DOMPurify.sanitize(svg, PLOTLY_SANITIZE)
  if (kind !== 'd2') return DOMPurify.sanitize(svg, DIAGRAM_SANITIZE)
  if (!d2Purify) {
    d2Purify = DOMPurify(window)
    d2Purify.addHook('uponSanitizeAttribute', d2AttrHook)
    d2Purify.addHook('afterSanitizeAttributes', dropD2Image)
  }
  return d2Purify.sanitize(svg, D2_SANITIZE)
}

/**
 * Vega 的配色烤在 SVG 里(和 mermaid 一样),所以缓存键要带上当前皮的几个颜色;Graphviz / D2 的配色
 * 全在 styles.css 的 `.md-graphviz` / `.md-d2` 里(和 svgbob 一样),换皮不用重画,键里不带
 * (D2 键里带的是 `D2Look`:手绘与否、纹理深浅 —— 那两样是排版,CSS 改不了)。
 */
export type VegaTheme = {
  fg: string
  muted: string
  border: string
  accent: string
  font: string
}

const MISS = 'rgb(1, 2, 3)'

/**
 * 在 `scope` 里读一个颜色 token 的解析值(做法同 skins/read-token.ts 的探针,哨兵也同)。
 * 不直接用 `tokenColorOrNull`:那把尺子挂在 `<body>` 下,读的是**全局**皮;而 md 预览可以被钉成
 * 纸面(`[data-md-theme]` 在容器上局部改写 `--text` 那一套)—— 在深色皮里钉浅色纸,按全局读
 * 出来的是浅色字,画在白纸上就看不见了。Graphviz 不需要这个:它的配色在 CSS 里,天然跟容器走。
 */
function colorIn(scope: Element, name: string, fallback: string): string {
  const probe = document.createElement('span')
  probe.setAttribute('aria-hidden', 'true')
  probe.style.cssText = `position:absolute;width:0;height:0;visibility:hidden;color:var(${name}, ${MISS})`
  scope.appendChild(probe)
  const v = getComputedStyle(probe).color
  probe.remove()
  return !v || v === MISS || v === 'rgba(0, 0, 0, 0)' ? fallback : v
}

/** @param scope 图要画进哪个容器(读它那儿生效的配色);不给就是全局皮。 */
export function currentVegaTheme(scope?: Element): VegaTheme {
  const at = scope?.isConnected ? scope : document.body
  return {
    fg: colorIn(at, '--text', '#1f2328'),
    muted: colorIn(at, '--muted', '#686f7c'),
    border: colorIn(at, '--border', '#e3e5e9'),
    accent: colorIn(at, '--accent', '#6247c9'),
    font: getComputedStyle(at).fontFamily || 'sans-serif'
  }
}

/**
 * D2 的两个开关。`sketch` 看当前皮的 manifest(`diagramSketch`,手账 = true);`dark` 看 `scope` 里
 * 字色的亮度 —— 浅字 ⇒ 深底。不读 theme 设置:点阵皮是单态皮、md 预览能被钉成另一种纸面,
 * 「这块底到底深不深」只有当场读出来的颜色说了算(同 mermaid-theme.ts 取舍 ③)。
 */
export type D2Look = { sketch: boolean; dark: boolean }

function luminance(css: string): number {
  const m = css.match(/\d+(?:\.\d+)?/g)
  if (!m || m.length < 3) return 0
  const [r, g, b] = m.slice(0, 3).map((v) => {
    const c = Math.min(1, Math.max(0, parseFloat(v) / 255))
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function currentD2Look(scope?: Element): D2Look {
  const at = scope?.isConnected ? scope : document.body
  const skin = document.documentElement.dataset.skin
  return {
    sketch: findSkin(skin).diagramSketch === true,
    dark: luminance(colorIn(at, '--text', '#1f2328')) > 0.5
  }
}

/** 存 Promise:同一张图并发被问到时搭同一趟车;失败也缓存(流式时同一个残缺片段会被反复问)。 */
const cache = new Map<string, Promise<DiagramResult>>()
/** 已经画完的,给 `diagramReady` 同步取 —— 组件重挂时这一帧就有图,不留会让高度跳一下的中间态。 */
const done = new Map<string, DiagramResult>()

async function renderRaw(kind: DiagramKind, src: string, look: VegaTheme | D2Look | null, cams?: Cameras, maxSrc?: number): Promise<DiagramResult> {
  try {
    if (kind === 'graphviz') return await window.api.diagram.graphviz(src)
    if (kind === 'd2') return await window.api.diagram.d2(src, look as D2Look)
    if (kind === 'plotly') {
      const { plotlyImg } = await import('./plotly-render')
      const r = await plotlyImg(src, look as VegaTheme, cams, maxSrc)
      return r.html ? { svg: r.html } : { err: r.err ?? '没画出来' }
    }
    const { vegaSvg } = await import('./vegalite-render')
    return await vegaSvg(src, look as VegaTheme)
  } catch (e) {
    return { err: e instanceof Error ? e.message : String(e) }
  }
}

// ━━ ```plotly 的 `src`:md 文件旁边的 csv / tsv / json(2026-12-17 P2)━━
// 语法和铺数据的规则在 plotly-data.ts(纯函数);这里管「从哪读、读到了怎么进缓存」。
//   · **只有 md 文件预览**能读:相对路径要有「这份 md 所在的目录」,聊天 / 秘书 / 方案 tab 都没有
//     (同 md-images.ts 只给文件预览读相对图)。没有的地方报一句,让作者把数据写进 x / y / z。
//   · 读法跟 md 里的图一样:MarkdownView 把调用方绑好项目的 `fs.read` 交过来(验证镜像里开的 md
//     就读镜像),按 host 元素登记;同一个 host 的同一个文件只读一次 —— 改了 csv、md 没动,预览里还是
//     旧数据,重开这份 md 才刷新(md-images.ts 文件头同一条取舍:不订项目级的 fs.onChanged)。
//   · 视角(plotly-camera.ts)按**作者写的那段源码**记,不按展开后的:展开后的串是几 MB 的数字,
//     拿它当键既费内存,数据一改,转好的角度也跟着丢。

/** 读文本文件(项目相对路径);调用方绑好项目。读不到给 null。 */
export type DiagramTextReader = (path: string) => Promise<FsReadResult | null>
export type DiagramFiles = { baseDir: string; read: DiagramTextReader }
type FileScope = DiagramFiles & { tables: Map<string, Promise<Table | { err: string }>> }

const scopes = new WeakMap<Element, FileScope>()

function register(host: Element, files: DiagramFiles | undefined): void {
  if (!files) {
    scopes.delete(host)
    return
  }
  const cur = scopes.get(host)
  if (cur && cur.read === files.read && cur.baseDir === files.baseDir) return
  scopes.set(host, { ...files, tables: new Map() })
}

/** `el` 往上找最近一个登记过的 md 文件预览。 */
function scopeOf(el: Element | undefined): FileScope | undefined {
  for (let n: Element | null = el ?? null; n; n = n.parentElement) {
    const s = scopes.get(n)
    if (s) return s
  }
  return undefined
}

const mb = (n: number): string => `${(n / 1024 / 1024).toFixed(1)} MB`

function loadTable(scope: FileScope, raw: string): Promise<Table | { err: string }> {
  const path = resolveDocLink(scope.baseDir, raw)
  if (path === null) return Promise.resolve({ err: `src「${raw}」:只读本地文件,写相对这份 md 的路径(不能是网址、/ 开头或跑出项目)` })
  let p = scope.tables.get(path)
  if (!p) {
    p = scope
      .read(path)
      .then((r): Table | { err: string } => {
        if (!r) return { err: `src「${raw}」读不到(${path})` }
        if (r.truncated) return { err: r.binary ? `src「${raw}」是二进制文件` : `src「${raw}」有 ${mb(r.bytes)},超过 ${mb(READ_CAP)} 的读取上限` }
        return parseDataFile(raw, r.content)
      })
      .catch((e: unknown) => ({ err: `src「${raw}」读不到:${e instanceof Error ? e.message : String(e)}` }))
    scope.tables.set(path, p)
  }
  return p
}

/** `"src"` 这几个字都没有就不用 JSON.parse 一遍(绝大多数图)。 */
const SRC_RE = /"src"\s*:/

/**
 * ```plotly 源码里的 `src` 读进来、铺成坐标。没有 `src` 原样返回(`expanded: false`)。**不抛**。
 * @param at 图在哪个元素里(往上找 md 文件预览的登记);聊天 / 秘书里找不到 ⇒ 带 src 的报错。
 */
export async function resolvePlotlySrc(src: string, at?: Element): Promise<{ src: string; expanded: boolean } | { err: string }> {
  if (!SRC_RE.test(src)) return { src, expanded: false }
  let spec: unknown
  try {
    spec = JSON.parse(src)
  } catch {
    return { src, expanded: false } // 坏 JSON 交给 preparePlotly 报(它的报错带行列)
  }
  const raws = sourcesOf(spec)
  if (!raws.length) return { src, expanded: false }
  const scope = scopeOf(at)
  if (!scope) return { err: 'src(读 csv / json)只在 md 文件预览里能用:这里没有「所在目录」可以相对。把数据直接写进 x / y / z' }
  const tables = new Map<string, Table>()
  for (const raw of raws) {
    const t = await loadTable(scope, raw)
    if ('err' in t) return t
    tables.set(raw, t)
  }
  const out = inlineSources(spec, tables)
  if ('err' in out) return out
  return { src: JSON.stringify(out.spec), expanded: true }
}

/**
 * 一段源码 → 消过毒的 SVG。**永不抛**。
 * @param scope 见 `currentVegaTheme` / `currentD2Look`;Graphviz 用不着(配色全在 CSS)。Plotly 的 `src`
 *   也从它往上找 md 文件预览的登记(见上面那段)。
 */
export async function diagramSvg(kind: DiagramKind, src: string, scope?: Element): Promise<DiagramResult> {
  // Plotly 的配色和 Vega 一样是烤进去的(这里是烤进像素),读同一组 token
  const look = kind === 'vegalite' || kind === 'plotly' ? currentVegaTheme(scope) : kind === 'd2' ? currentD2Look(scope) : null
  // Plotly 还要带上查看层里手转过的视角(plotly-camera.ts):转过之后是另一张快照
  const cams = kind === 'plotly' ? plotlyCamerasOf(src) : undefined
  let body = src
  let dataSig = ''
  if (kind === 'plotly') {
    listenCameras()
    const r = await resolvePlotlySrc(src, scope)
    if ('err' in r) return { err: r.err }
    if (r.expanded) {
      body = r.src
      // 展开后的串可能几 MB,不直接进缓存键;只用来区分「数据变没变」,撞了的代价是拿到旧快照
      dataSig = srcKey(body)
    }
  }
  const key = `${kind}\0${look ? JSON.stringify(look) : ''}\0${cams ? JSON.stringify(cams) : ''}\0${dataSig}\0${src}`
  let p = cache.get(key)
  if (!p) {
    p = renderRaw(kind, body, look, cams, dataSig ? Infinity : undefined).then((r): DiagramResult => {
      const out: DiagramResult = r.svg ? { svg: sanitizeDiagramSvg(r.svg, kind) } : { err: r.err ?? '没画出来' }
      // 读了文件的不进:`diagramReady` 只给聊天用,聊天里同一段源码是报错(没有所在目录),别先闪一张图
      if (!dataSig) done.set(`${kind}\0${src}`, out)
      // 有图标这次没取到(断网 / 超时):这一份照常给出去,但不占着缓存 —— 下次重挂 / 换主题再问一遍主进程
      // (它那边成功的图标有自己的缓存,不会重拉)。不这样的话,一次网络抖动会让这张图整个会话都缺图标。
      if (r.svg && 'iconsMissing' in r && r.iconsMissing) cache.delete(key)
      return out
    })
    cache.set(key, p)
  }
  return p
}

/** 这张图之前画成过吗(不看主题)—— 画成过就同步给出上一次的 SVG。 */
export function diagramReady(kind: DiagramKind, src: string): string {
  return done.get(`${kind}\0${src}`)?.svg ?? ''
}

const FENCE = Object.keys(DIAGRAM_LANG)
  .map((l) => `pre > code.language-${l}`)
  .join(', ')

/**
 * `root` 里所有图代码块换成图。**永不抛**;画不出来的保留代码块,上面挂一行红字(和 mermaid 同:
 * 这几种都是作者**声明**了语言的,画不出来就是源码有错,写的人得知道)。
 *
 * @param alive 每步之间回问一次「这次调用还算数吗」——html 变了 / 组件卸载了就中途停手。
 * @param files md 文件预览才给:```plotly 的 `src` 从哪个目录、用什么读(见 resolvePlotlySrc)。
 */
export async function renderDiagramBlocks(root: HTMLElement, alive: () => boolean, files?: DiagramFiles): Promise<void> {
  register(root, files)
  const codes = [...root.querySelectorAll<HTMLElement>(FENCE)]
  for (const code of codes) {
    const pre = code.parentElement
    if (!pre || !pre.isConnected) continue
    const lang = [...code.classList].find((c) => c.startsWith('language-'))?.slice('language-'.length) ?? ''
    const kind = DIAGRAM_LANG[lang]
    const src = code.textContent ?? ''
    if (!kind || !src.trim()) continue
    const out = await diagramSvg(kind, src, pre.parentElement ?? root)
    if (!alive() || !pre.isConnected) return
    if (!out.svg) {
      if (!pre.previousElementSibling?.classList.contains('md-diagram-err')) {
        const tip = document.createElement('div')
        tip.className = 'md-diagram-err'
        tip.textContent = `${DIAGRAM_LABEL[kind]} 画不出来:${out.err}`
        pre.parentElement?.insertBefore(tip, pre)
      }
      continue
    }
    const wrap = document.createElement('div')
    wrap.className = `md-diagram md-${kind}`
    wrap.innerHTML = out.svg
    wrap.setAttribute('data-diagram-src', src)
    // 这条路的图是直接塞进 DOM 的,没有组件会在视角变了时重画 —— 打个记号,由下面的 onCameraChange 认领
    if (kind === 'plotly') wrap.setAttribute('data-diagram-dom', '')
    pre.replaceWith(wrap)
  }
}

let listening = false
function listenCameras(): void {
  if (listening) return
  listening = true
  window.addEventListener(PLOTLY_CAMERA_EVENT, onCameraChange)
}

/**
 * 查看层关掉、写回了视角:① 丢掉这段源码的旧快照(每张是一整个 PNG data URL,转一次留一份就攒着了);
 * ② 重画 md 预览这条路上 src 相同的图。聊天那条路(diagram-figure.tsx)自己听这个事件。
 */
function onCameraChange(e: Event): void {
  const src = (e as CustomEvent<{ src?: string }>).detail?.src
  if (typeof src !== 'string') return
  // 只丢旧视角的:聊天那边的监听可能先跑、已经按新视角起了一趟,那份要留着
  const cur = plotlyCamerasOf(src)
  const now = cur ? JSON.stringify(cur) : ''
  for (const k of cache.keys()) {
    const [kind, , cams, , ...rest] = k.split('\0')
    if (kind === 'plotly' && cams !== now && rest.join('\0') === src) cache.delete(k)
  }
  for (const wrap of document.querySelectorAll<HTMLElement>('.md-plotly[data-diagram-dom]')) {
    if (wrap.dataset.diagramSrc !== src) continue
    void diagramSvg('plotly', src, wrap.parentElement ?? undefined).then((out) => {
      if (out.svg && wrap.isConnected) wrap.innerHTML = out.svg
    })
  }
}
