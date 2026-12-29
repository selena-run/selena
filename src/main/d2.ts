// ```d2 → SVG。**真正跑 D2 的地方**,在主进程(2026-12-17)。
//
// ━━ 为什么在主进程 ━━
// 引擎是 `@terrastruct/d2`(D2 v0.10 的 Go 编成 wasm,10.6 MB)。和 Graphviz / svgbob 同一个理由:
// 生产版 CSP 没有 `wasm-unsafe-eval`,渲染层编译不了 wasm。见 ./graphviz.ts 文件头。
//
// ━━ 不会按住主进程 ━━
// 和 Graphviz 不同,这个包的 Node 入口自己起一个 `worker_threads` 线程跑 wasm,主线程只收发消息。
// 但 worker 里死循环一样会让那张图永远等不到回音,所以每次渲染有超时(`D2_TIMEOUT_MS`),
// 超时就把整个 worker 扔掉重建 —— 不扔的话后面排队的图全陪着等。
//
// ━━ 内存 ━━
// worker 常驻实测 ~120 MB 起,画过几张 150 节点的图后 ~260 MB(这台节点只有 7 GB)。冷启动只要
// ~130 ms,所以空闲 `D2_IDLE_MS` 就收掉,下次再起。
//
// ━━ 排版默认 ELK,不用 D2 自己的默认 dagre(2026-12-29,用户定)━━
// dagre 把连线画成贝塞尔曲线,分层架构图上一弯一弯的不好看;ELK 出直角折线(拐角带圆角)。代价是层间距
// 偏大、图更高。源码里自己写了 `vars.d2-config.layout-engine` 的照他的 —— 见 `layoutFor`。
//
// ━━ 配色不在这里决定 ━━
// D2 给每个吃主题色的元素都挂了 `fill-N1` / `stroke-B1` 这类类名(它自己的深色模式就是靠
// 类名 + 媒体查询换色)。我们把它那两段 `<style>` 整个剥掉,在 styles.css 里用
// `.md-d2 .fill-N1{fill:var(--d2-n1)}` 接管 —— 跟皮、跟深浅、跟钉住的纸面都由 CSS 当场算,
// 换皮不用重画。作者自己写的 `style.fill: red` 不带类名,照他的。
// 这里只收两个开关:`sketch`(手绘,手账皮)和 `dark`(只影响手绘那层「笔触纹理」选亮纹还是暗纹)。
//
// ━━ 剥 `<style>` 之前要先救出来的一条 ━━
// 手绘模式的纹理层是 `<rect class="sketch-overlay-B6">`,它的 `fill:url(#streaks-…)` 和混合模式
// **只写在 <style> 里**,而 url 里那个 id 每张图不同。所以先把这几条规则读出来、写成元素自己的
// `fill=` / `style=`,再剥。
//
// ━━ 安全 ━━
// D2 自己就拒绝 `javascript:` 链接、非法颜色、`|md|` 里的 `<script>`,`...@file` 导入读不到文件
// (spike 实测,见 设计文档 §5-⑧)。`icon:` 会变成 `<image href=远程地址>`,D2 自己不取;
// 由 ./d2-icons.ts 按白名单取回内联(IPC 那层调,不在这里 —— 这里保持纯渲染、单测不碰网络)。
// 插进页面前照旧过渲染层的 DOMPurify(D2 专用那份,shared/diagram-sanitize.ts:`<a>` 留、`<image>`
// 只留 data URI、`<style>` 拆)。
//
// ━━ `link:`(2026-12-17,用户定「做成能点」)━━
// D2 把带链接的形状整个包进 `<a href>`,另在图的末尾给每个形状画一个 32px 的「链接角标」。
// `<a>` 留着,点击交给 link-open.tsx(见 tidyD2Svg ⑤⑥ 的取舍)。

import type { D2 } from '@terrastruct/d2'

export type D2Result = { svg: string; err?: undefined; iconsMissing?: number } | { svg?: undefined; err: string }
export type D2Opts = { sketch: boolean; dark: boolean }

/** 源码上限(字符)。不是怕卡主进程(在 worker 里),是怕一张图把 worker 撑到几百 MB。 */
export const D2_MAX = 20_000
export const D2_TIMEOUT_MS = 10_000
export const D2_IDLE_MS = 120_000

/** 深色时借 D2 的 200 号主题(Dark Mauve)出图:颜色反正被 CSS 接管,要的只是它挑的暗纹 + `lighten` 混合。 */
const DARK_THEME_ID = 200

/**
 * 传给引擎的 `layout`。D2 里**参数压过源码**(实测:源码写 dagre、参数给 elk,出来的是 elk),所以源码提到
 * `layout-engine` 时干脆不传,让 D2 自己读。只认字样不解析:注释里提一句也会算,后果只是那张图退回 dagre。
 */
export function layoutFor(src: string): 'elk' | undefined {
  return /\blayout-engine\b/.test(src) ? undefined : 'elk'
}

let inst: D2 | null = null
let idle: ReturnType<typeof setTimeout> | null = null

async function getD2(): Promise<D2> {
  if (!inst) {
    const { D2: Ctor } = await import('@terrastruct/d2')
    inst ??= new Ctor()
  }
  return inst
}

function drop(): void {
  const d = inst
  inst = null
  if (idle) clearTimeout(idle)
  idle = null
  void d?.dispose().catch(() => {})
}

function armIdle(): void {
  if (idle) clearTimeout(idle)
  idle = setTimeout(drop, D2_IDLE_MS)
  idle.unref?.()
}

/**
 * D2 的报错是一串 JSON 数组:`[{"range":"index,0:0:0-0:4:4","errmsg":"index:1:1: connection missing destination"}]`。
 * 取第一条的 errmsg,把 `index:行:列:` 这个虚拟文件名前缀换成「第 1 行第 1 列:connection missing destination」。
 */
export function d2ErrMsg(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e)
  try {
    const arr = JSON.parse(raw) as Array<{ errmsg?: unknown }>
    const m = Array.isArray(arr) ? arr.find((x) => typeof x?.errmsg === 'string')?.errmsg : undefined
    if (typeof m === 'string') return m.replace(/^index:(\d+):(\d+):\s*/, '第 $1 行第 $2 列:')
  } catch {
    /* 不是 JSON:原样给 */
  }
  return raw.split('\n')[0]
}

/**
 * 输出整理。**纯函数**,单测钉住。
 *   ① 把 `.sketch-overlay-XX{fill:url(#…);mix-blend-mode:…}` 写回对应元素(理由见文件头);
 *   ② 剥掉全部 `<style>`(内嵌的 Source Sans 字体 + 主题色规则 —— 前者没有汉字、后者换 CSS 接管);
 *   ③ 剥 xml 头 / 注释;④ `<use>` 展开(见下);⑤ 删链接角标;⑥ 拆指向 D2 内部板的 `<a>`。
 * id 不加前缀:D2 自己的 id 已经带了按图算的哈希(`d2-3036079187`),作者也写不进 id。
 */
export function tidyD2Svg(svg: string): string {
  const overlay = new Map<string, { fill: string; blend: string }>()
  for (const m of svg.matchAll(/\.(sketch-overlay-[A-Za-z0-9]+)\s*\{([^}]*)\}/g)) {
    const fill = m[2].match(/fill:\s*(url\(#[^)]+\))/)?.[1]
    const blend = m[2].match(/mix-blend-mode:\s*([a-z-]+)/)?.[1] ?? 'normal'
    if (fill) overlay.set(m[1], { fill, blend })
  }
  let out = svg
    .replace(/<\?xml[\s\S]*?\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<style\b[\s\S]*?<\/style>/g, '')
  // ④ `<use href="#streak-path-…">` 就地展开成 `<path>`:图里有作者自定的填色时,D2 会把纹理
  //    路径只写一份、几种纹理各 `<use>` 一次。DOMPurify 的 SVG 白名单里**没有 `<use>`**(它能引用
  //    文档里任意元素),不展开的话消毒后纹理整个没了。只展开指向本图 `<path id>` 的。
  const paths = new Map<string, string>()
  for (const m of out.matchAll(/<path\b([^>]*?)\bid="([^"]+)"([^>]*?)\/?>/g)) {
    paths.set(m[2], `${m[1].trim()} ${m[3].replace(/\s*\/$/, '').trim()}`.trim())
  }
  if (paths.size) {
    out = out.replace(/<use\b([^>]*?)\/>(?:<\/use>)?/g, (all, attrs: string) => {
      const id = attrs.match(/\bhref="#([^"]+)"/)?.[1]
      const body = id ? paths.get(id) : undefined
      if (body === undefined) return all
      const rest = attrs.replace(/\s*\b(?:xlink:)?href="[^"]*"/g, '')
      return `<path ${body}${rest.replace(/\s+$/, '')} />`
    })
  }
  // ⑤ 链接角标(`<g class="appendix-icon"><svg>…</svg></g>`;tooltip 角标是 `…appendix-icon"><title>`,
  //    不动 —— 悬停看提示要靠它)。**删,不是让它也能点**:角标和形状不在同一个 `<a>` 里,
  //    只能按位置配对,而位置规则随形状变(矩形贴右上角、圆和人形往里缩、圆柱干脆不画,实测),
  //    配错一个就是「点 A 的角标开了 B 的链接」。能不能点改由 CSS 表达:`.md-d2 a` 文字加下划线 + 手型。
  out = out.replace(/<g transform="translate\([^)]*\)" class="appendix-icon"><svg\b[\s\S]*?<\/svg>\s*<\/g>/g, '')
  // ⑥ `link: layers.x` 这类板链接,D2 写成 `href="root.layers.x"`。我们只画根板,点了没有去处 ——
  //    留着的话 link-open 会把它当相对路径去开一个叫 root.layers.x 的文件。拆掉 `<a>`、留里面的图形。
  //    D2 不会嵌套 `<a>`(容器的 `<a>` 只包它自己那块,子形状各自另起),所以非贪婪到第一个 `</a>` 是对的。
  out = out.replace(/<a\b[^>]*\bhref="root\.[^"]*"[^>]*>([\s\S]*?)<\/a>/g, '$1')
  if (overlay.size) {
    out = out.replace(
      /<(\w+)([^>]*?)\bclass="([^"]*\bsketch-overlay-[A-Za-z0-9]+[^"]*)"/g,
      (all, tag: string, pre: string, cls: string) => {
        const k = cls.match(/\bsketch-overlay-[A-Za-z0-9]+/)?.[0]
        const o = k ? overlay.get(k) : undefined
        if (!o) return all
        return `<${tag}${pre}fill="${o.fill}" style="mix-blend-mode:${o.blend}" class="${cls}"`
      }
    )
  }
  return out.trim()
}

/** 一段 D2 → SVG。**永不抛**:引擎起不来、语法错、超时,都走 `err`。 */
/** @param timeoutMs 只给测试缩短用;IPC 那条路不传。 */
export async function renderD2(src: string, opts: D2Opts, timeoutMs = D2_TIMEOUT_MS): Promise<D2Result> {
  let d2: D2
  try {
    d2 = await getD2()
  } catch (e) {
    return {
      err: '加载 D2 引擎失败:' + (e instanceof Error ? e.message : String(e))
    }
  }
  armIdle()
  const layout = layoutFor(src)
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new Error('__timeout__')), timeoutMs)
  })
  try {
    const svg = await Promise.race([
      d2.renderSVG(src, {
        ...(layout && { layout }),
        noXMLTag: true,
        sketch: opts.sketch,
        themeID: opts.dark ? DARK_THEME_ID : 0,
        pad: 16,
        scale: 1
      }),
      timeout
    ])
    return { svg: tidyD2Svg(svg) }
  } catch (e) {
    if (e instanceof Error && e.message === '__timeout__') {
      // 卡住的 worker 整个扔掉:它手里的请求永远不会回来,留着只会让后面的图排队陪等。
      if (inst === d2) drop()
      return {
        err: `排版超时(${Math.round(timeoutMs / 1000)} 秒),图可能太复杂`
      }
    }
    return { err: d2ErrMsg(e) }
  } finally {
    clearTimeout(timer)
    armIdle()
  }
}

/** 测试用:立刻收掉 worker,别让 vitest 等它。 */
export function disposeD2ForTest(): void {
  drop()
}
