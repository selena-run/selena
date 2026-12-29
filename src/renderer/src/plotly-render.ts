// ```plotly → 一张 PNG 快照,**画图这一半**(2026-12-17)。只由 diagram-blocks.ts 懒加载:
// plotly gl3d 分包 1.75 MB,没有 plotly 代码块的文档一个字节都不拉。
// 方案稿 设计文档;源码 → figure 的纯函数部分在 plotly-spec.ts。
//
// ━━ 为什么页面上放的是快照,不是活图 ━━
// Chromium 每个页面最多 16 个 WebGL context(mac M4 实测:第 17 张起最早那张变破图、抛未捕获的
// `gl-shader` 异常,不会自己恢复)。一个代码块一张活图,一篇 md 里放二十张就坏一半,而且这 16 个是
// 整页共享的。所以:页面里只有**一个屏幕外的隐藏图**,所有代码块排队轮流画进去,读出像素做成 PNG。
// 点开看大图、能转能缩放的活图是 P1 的查看层,同时最多 1 张。
//
// ━━ 一次出图(`shoot`)━━
//   ① `Plotly.react` 把隐藏图换成这张(结构变了 —— scene 个数 / 有没有 2D 轴 —— 才 purge 重建)。
//   ② 每个 3D scene:`_fullLayout[sceneId]._scene.toImage('png')`。plotly 内部是 redraw + 同步 readPixels,
//      还做了反预乘(透明底不发灰)。**不能用 `Plotly.Snapshot.toSVG(gd)`**:gl3d 的 toSVG 钩子会调
//      `scene.destroy()`,复用的场景当场报废。
//   ③ 合成:最底下那张 `svg.main-svg`(背景、2D 轴和散点)→ 各 scene 的 GL 图按 `_size` 和 `domain`
//      摆位 → 上面几张 `svg.main-svg`(标题、色标、图例),逐层画进一张 2 倍像素的 canvas。
//      两个坑:色标渐变的 `<defs>` 只在最底下那张里,上层单独序列化会丢引用(色标画成空框)→ 克隆进去;
//      序列化出来的是 `url(&quot;file:///…#id&quot;)`,要改写成 `url(#id)`(不然色标是一块黑)。
// 实测(mac M4,32 张带色标):每张 ≈25 ms,和 plotly 官方 `toImage` 逐像素差 ≤0.02;官方那条每张 551 ms。
//
// ━━ `staticPlot: true` ━━
// 静态模式下 plotly 的所有 3D scene 共用**一个全局 canvas**(它自己的出图服务就是这么做的),
// scene 销毁重建不会多占 context。非静态模式下 `glplot.dispose()` 不调 `loseContext`,旧 context 要等 GC
// 才还 —— 结构一变就重建的话,攒够 16 个就会把页面上别的 WebGL 挤掉。
//
// ━━ 依赖内部结构 ━━
// `_fullLayout`、`_subplots.gl3d`、`_scene.toImage`、`_size`、`main-svg` 分层都不是公开 API。所以版本钉死(package.json
// 里不带 `^`),并且**探测 + 降级**:哪一步对不上就整张改走官方 `Plotly.toImage(svg)`(慢,但对)。
// 升级 plotly 必跑 e2e/labs/_plotly-snapshot-probe.mjs 的 verify(合成 vs 官方逐像素比)。

import Plotly, { type PlotlyDiv } from 'plotly.js-gl3d-dist-min'
import { DEFAULT_EYE, preparePlotly, type PlotlyTheme, type Prepared } from './plotly-spec'
import type { Cameras, SceneCamera, Vec3 } from './plotly-camera'

export type PlotlyResult = { html: string; err?: undefined; via: 'composite' | 'fallback' } | { html?: undefined; err: string }

/** 快照放大倍数:640×480 的图出成 1280×960,Retina 上不糊。 */
const K = 2
/** 空闲多久把隐藏图拆掉(释放显存;静态模式那个全局 canvas 是 plotly 自己的,不归我们管)。 */
const IDLE_MS = 30_000
const CONFIG = { staticPlot: true, displayModeBar: false, plotGlPixelRatio: K, responsive: false }

let host: HTMLDivElement | null = null
let shape = ''
let idle: ReturnType<typeof setTimeout> | undefined
let queue: Promise<unknown> = Promise.resolve()

/** 结构签名:哪几个 3D scene、有没有 2D 轴。变了就重建,不变就 react。 */
function shapeOf(p: Prepared): string {
  const scenes = new Set<string>()
  let flat = false
  for (const t of p.data) {
    if ((t.type ?? 'scatter') === 'scatter') flat = true
    else scenes.add(typeof t.scene === 'string' ? t.scene : 'scene')
  }
  return [...scenes].sort().join(',') + (flat ? '|2d' : '')
}

function teardown(): void {
  if (!host) return
  try {
    Plotly.purge(host)
  } catch {
    /* 拆的时候出错也要把节点摘掉 */
  }
  host.remove()
  host = null
  shape = ''
}

function hiddenHost(w: number, h: number): HTMLDivElement {
  if (!host) {
    host = document.createElement('div')
    host.setAttribute('aria-hidden', 'true')
    host.dataset.plotlyHost = ''
    document.body.appendChild(host)
  }
  // 屏幕外但照常排版(display:none / visibility 会让 plotly 量不到字宽、canvas 尺寸为 0)
  host.style.cssText = `position:fixed;left:-10000px;top:0;width:${w}px;height:${h}px;pointer-events:none;overflow:hidden`
  return host
}

const loadImg = (src: string): Promise<HTMLImageElement> =>
  new Promise((res, rej) => {
    const im = new Image()
    im.onload = () => res(im)
    im.onerror = () => rej(new Error('图层解码失败'))
    im.src = src
  })

const ser = (): XMLSerializer => new XMLSerializer()

type SceneLayout = {
  domain: { x: [number, number]; y: [number, number] }
  _scene?: {
    toImage?: (f: string) => string
    camera?: {
      tick?: () => boolean
      view?: { lastT?: () => number; recalcMatrix?: (t: number) => void; flush?: (t: number) => void }
    }
  }
}

/** ②③:读 GL 层 + 叠 SVG 层。哪一步对不上内部结构就抛,由调用方降级。 */
async function composite(gd: PlotlyDiv, w: number, h: number): Promise<string> {
  const fl = gd._fullLayout as
    | (Record<string, unknown> & { _size?: { l: number; t: number; w: number; h: number }; _subplots?: { gl3d?: string[] } })
    | undefined
  const sz = fl?._size
  if (!fl || !sz || typeof sz.w !== 'number') throw new Error('_fullLayout._size 不在了')
  const scenes = fl._subplots?.gl3d ?? []
  const gl: { png: string; d: SceneLayout['domain'] }[] = []
  for (const id of scenes) {
    const s = fl[id] as SceneLayout | undefined
    if (typeof s?._scene?.toImage !== 'function' || !s.domain) throw new Error(`${id}._scene.toImage 不在了`)
    // 机位直接落到终点,不画「补间」。plotly 的 3D 相机是按时间插值的关键帧:每次 react / newPlot
    // 设 dragmode 都会走 camera.mode 的 setter,它在 `now + 500ms` 处补一帧(给交互用的 500ms 转场),
    // 随后 setViewport 把作者 / 默认机位记在 `lastT()`,也就是那个未来时刻;而 `camera.tick()` 画的是
    // `now - 2×delay` 那一刻 —— 早于所有新帧,拿到的是**上一张图的机位**。我们每张出图到读像素只有
    // 几十(mac)到两三百(Linux swiftshader)毫秒,落在那 500ms 里:前后两张机位不同时(作者写了 scene.camera,或默认机位跟在一张自定义的后面)
    // 快照的角度 / 远近随出图顺序乱变,12 张里错 2~5 张(探针 e2e/labs/_plotly-camera-lag-probe.mjs);
    // 机位相同时也会在两帧之间差一点点,边缘覆盖率差一像素,「同一张图画两次逐像素相同」不成立
    // (_plotly-snapshot-probe 的 K4 / K5 / T3,去掉这段当场红)。
    // 这个 div 只出静态图,没有交互可补间,所以把 tick 换成「取最后一帧」。返回 true = 照常标脏重画。
    const cam = s._scene.camera
    const view = cam?.view
    if (!cam || typeof cam.tick !== 'function' || typeof view?.lastT !== 'function' || typeof view.recalcMatrix !== 'function' || typeof view.flush !== 'function')
      throw new Error(`${id}._scene.camera.tick / view 不在了`)
    const v = view as Required<typeof view>
    cam.tick = (): boolean => {
      const t = v.lastT()
      v.recalcMatrix(t)
      v.flush(t) // 只留最后两帧,不然每次 react 补的帧一直攒着
      return true
    }
    gl.push({ png: s._scene.toImage('png'), d: s.domain })
  }
  const svgs = [...gd.querySelectorAll<SVGSVGElement>('svg.main-svg')]
  if (!svgs.length) throw new Error('main-svg 不在了')
  const cv = document.createElement('canvas')
  cv.width = w * K
  cv.height = h * K
  const g2 = cv.getContext('2d')
  if (!g2) throw new Error('2d canvas 拿不到')
  const defs = svgs[0].querySelector('defs')
  const s = ser()
  const drawSvg = async (el: SVGSVGElement, withDefs: boolean): Promise<void> => {
    let node: Element = el
    if (withDefs && defs) {
      node = el.cloneNode(true) as Element
      node.insertBefore(defs.cloneNode(true), node.firstChild)
    }
    const text = s.serializeToString(node).replace(/url\((?:&quot;|['"])?[^)]*?#([^)'"&]+)(?:&quot;|['"])?\)/g, 'url(#$1)')
    g2.drawImage(await loadImg('data:image/svg+xml,' + encodeURIComponent(text)), 0, 0, w * K, h * K)
  }
  await drawSvg(svgs[0], false)
  for (const { png, d } of gl) {
    const im = await loadImg(png)
    g2.drawImage(im, K * (sz.l + sz.w * d.x[0]), K * (sz.t + sz.h * (1 - d.y[1])), K * sz.w * (d.x[1] - d.x[0]), K * sz.h * (d.y[1] - d.y[0]))
  }
  for (const el of svgs.slice(1)) await drawSvg(el, true)
  return cv.toDataURL('image/png')
}

/** 降级:官方路径。它自己新建再销毁一个静态场景,出来是内嵌了位图的 SVG data URL,能直接当 img 的 src。 */
async function fallback(p: Prepared): Promise<string> {
  return Plotly.toImage({ data: p.data, layout: p.layout }, { format: 'svg', width: p.w, height: p.h, scale: K })
}

async function shoot(p: Prepared): Promise<{ src: string; via: 'composite' | 'fallback' }> {
  clearTimeout(idle)
  try {
    const sig = shapeOf(p)
    const el = hiddenHost(p.w, p.h)
    let gd: PlotlyDiv
    if (sig !== shape || !el.firstChild) {
      try {
        Plotly.purge(el)
      } catch {
        /* 头一次没东西可拆 */
      }
      gd = await Plotly.newPlot(el, p.data, p.layout, CONFIG)
    } else gd = await Plotly.react(el, p.data, p.layout, CONFIG)
    shape = sig
    try {
      return { src: await composite(gd, p.w, p.h), via: 'composite' }
    } catch (e) {
      console.warn('[plotly] 合成快照失败,改走 Plotly.toImage:', e)
      return { src: await fallback(p), via: 'fallback' }
    }
  } finally {
    idle = setTimeout(teardown, IDLE_MS)
  }
}

/** 串行:隐藏图只有一个,两张图不能同时往里画。 */
function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job, job)
  queue = run.catch(() => undefined)
  return run
}

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** 源码 + 皮的颜色 → `<img>` 的 HTML(交给 diagram-blocks 消毒、缓存、上屏)。**不抛**。 */
export async function plotlyImg(src: string, theme: PlotlyTheme, cams?: Cameras, maxSrc?: number): Promise<PlotlyResult> {
  const p = preparePlotly(src, theme, cams, maxSrc)
  if ('err' in p) return { err: p.err }
  try {
    const { src: url, via } = await enqueue(() => shoot(p))
    const alt = p.title || '三维图'
    return { html: `<img class="md-plotly-shot" src="${esc(url)}" width="${p.w}" height="${p.h}" alt="${esc(alt)}">`, via }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    // plotly 建不出 WebGL 时的原话是 "error creating static canvas/context for image server" —— 对人没信息量
    if (/webgl|canvas\/context/i.test(msg)) return { err: `这里的 WebGL 用不了,三维图画不出来(${msg})` }
    return { err: msg }
  }
}

// ━━ 查看层的活图(P1,plotly-viewer.tsx)━━
// 同一时刻最多一张。和快照共用 preparePlotly(配色、函数糖、封顶全一样),区别:
//   · 非静态:能拖转、滚轮缩放、悬停看数值;plotGlPixelRatio 按屏幕的 devicePixelRatio;
//   · 尺寸跟查看层的画布走(resize → relayout),不是作者写的 width / height;
//   · **拆的时候要自己 loseContext**:非静态模式每个 scene 一个自己的 WebGL context,plotly 的
//     `glplot.dispose()` 不还 context(整个包里没有一处 WEBGL_lose_context),只能等 GC ——
//     开关二十次查看层就把每页 16 个的额度吃光,页面上别的 WebGL(包括快照那个隐藏图)开始被挤掉。

export type LiveHandle = {
  /** 作者 / 默认机位(不含手转的覆盖)—— 「复位视角」回到它,关掉时和它比、一样就清掉覆盖。 */
  base: Cameras
  /** 此刻每个 scene 的机位。读不到的 scene 不在里面。 */
  cameras(): Cameras
  reset(): void
  resize(w: number, h: number): void
  dispose(): void
}

type LiveScene = {
  _scene?: {
    getCamera?: () => SceneCamera
    glplot?: { gl?: WebGLRenderingContext | null } | null
    camera?: { view?: { lastT?: () => number } } | null
  }
}

const ORIGIN = { x: 0, y: 0, z: 0 }
const UP = { x: 0, y: 0, z: 1 }

/** layout 里写的 camera(可能缺分量)补成完整的一份,缺的按 plotly 的默认。 */
function fullCamera(c: unknown): SceneCamera {
  const o = (c && typeof c === 'object' ? c : {}) as Partial<SceneCamera>
  const v = (p: Partial<Vec3> | undefined, d: Vec3): Vec3 => ({ x: p?.x ?? d.x, y: p?.y ?? d.y, z: p?.z ?? d.z })
  return { eye: v(o.eye, DEFAULT_EYE), center: v(o.center, ORIGIN), up: v(o.up, UP), projection: { type: o.projection?.type ?? 'perspective' } }
}

export async function mountLive(
  el: HTMLElement,
  src: string,
  theme: PlotlyTheme,
  cams: Cameras | undefined,
  w: number,
  h: number,
  maxSrc?: number
): Promise<LiveHandle | { err: string }> {
  const p = preparePlotly(src, theme, cams, maxSrc)
  if ('err' in p) return { err: p.err }
  const plain = preparePlotly(src, theme, undefined, maxSrc)
  const base: Cameras = {}
  if (!('err' in plain)) for (const [k, v] of Object.entries(plain.layout)) if (/^scene\d*$/.test(k)) base[k] = fullCamera((v as { camera?: unknown }).camera)
  const layout = { ...p.layout, width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)) }
  let gd: PlotlyDiv
  try {
    gd = await Plotly.newPlot(el, p.data, layout, {
      staticPlot: false,
      displayModeBar: false,
      responsive: false,
      plotGlPixelRatio: Math.max(1, Math.min(3, window.devicePixelRatio || 1))
    })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return { err: /webgl|context/i.test(msg) ? `这里的 WebGL 用不了,三维图画不出来(${msg})` : msg }
  }
  const scenes = (): [string, LiveScene][] => {
    const fl = gd._fullLayout as (Record<string, unknown> & { _subplots?: { gl3d?: string[] } }) | undefined
    return (fl?._subplots?.gl3d ?? []).map((id) => [id, (fl?.[id] ?? {}) as LiveScene])
  }
  // 拖不动的半秒死区。plotly 每次整张重画(newPlot、改尺寸的 relayout)都走 `scene.updateFx(dragmode)`,
  // turntable 下它每回都赋一次 `camera.mode = 'turntable'`,而这个 setter 不管模式变没变都在 now+500ms
  // 补一帧(内容就是当前机位,纯空动画)。相机的插值向量(filtered-vector)的 set / push / jump 一律
  // `if (t < lastT()) return` —— 这半秒里拖动 / 滚轮全被丢掉,图纹丝不动。mac 上打开只要一百来毫秒,
  // 打开就拖正好落在里面(探针 V5 红过)。两处处理:
  //   ① 首次 newPlot 补的那一帧,等它过去再交出去(最多 0.5s,工具条晚这么一点出来);
  //   ② 下面 resize() 尺寸不变不重画 —— 查看层挂上 ResizeObserver 就先报一次原尺寸,不拦又是半秒。
  // 「复位视角」只改相机,plotly 走的是不重画的那条路,不补这一帧(探针 V4 量过)。真拖窗口改尺寸之后
  // 仍有半秒,认了:人从窗口边上挪回图上也要这么久,不值得为它去改 plotly 的私有方法。
  // 时钟是 performance.now(plotly 包里 right-now 那个模块)。
  const ahead = Math.max(0, ...scenes().map(([, s]) => (s._scene?.camera?.view?.lastT?.() ?? 0) - performance.now()))
  if (ahead > 0) await new Promise((r) => setTimeout(r, Math.min(ahead, 1000) + 16))
  let gone = false
  let size = [layout.width, layout.height]
  return {
    base,
    cameras() {
      const out: Cameras = {}
      if (gone) return out
      for (const [id, s] of scenes()) {
        try {
          // 内部接口优先:拖转中途 layout 里的 camera 还没同步(plotly 松手才写回 layout)
          const c = s._scene?.getCamera?.()
          if (c) {
            out[id] = fullCamera(c)
            continue
          }
        } catch {
          /* 落到 layout 那份 */
        }
        const lc = (gd.layout as Record<string, { camera?: unknown } | undefined> | undefined)?.[id]?.camera
        if (lc) out[id] = fullCamera(lc)
      }
      return out
    },
    reset() {
      if (gone) return
      const upd: Record<string, unknown> = {}
      for (const [id, c] of Object.entries(base)) upd[`${id}.camera`] = structuredClone(c)
      void Plotly.relayout(gd, upd)
    },
    resize(nw, nh) {
      if (gone || nw <= 0 || nh <= 0) return
      const next = [Math.round(nw), Math.round(nh)]
      // ResizeObserver 挂上就先报一次原尺寸:不变就别重画
      if (next[0] === size[0] && next[1] === size[1]) return
      size = next
      void Plotly.relayout(gd, { width: next[0], height: next[1] })
    },
    dispose() {
      if (gone) return
      gone = true
      const gls = scenes()
        .map(([, s]) => s._scene?.glplot?.gl)
        .filter((g): g is WebGLRenderingContext => !!g)
      try {
        Plotly.purge(gd)
      } catch {
        /* 拆的时候出错也要把 context 还掉 */
      }
      for (const g of gls) g.getExtension('WEBGL_lose_context')?.loseContext()
    }
  }
}

/** 给探针 / 测试:立刻拆掉隐藏图。 */
export function resetPlotlyHost(): void {
  clearTimeout(idle)
  teardown()
}
