// 点开对话里的图,全屏看大的。
//
// 手机上的缩略图只有 64px 高(见 style.css 的 `.shot`)—— 一张代码截图缩到那个尺寸
// 只能看出"是张截图",看不出写了什么。电脑端点缩略图会开 `.lightbox`(overlays.tsx),
// 手机上原来点了**没反应** —— 那是这条链路上最沉默的一种坏:图明明在那儿,而唯一能放大的
// 手势什么都不做,人只会以为"手机上就是看不了"。
//
// 几条不显然的:
//  ① **浮层挂在 `.shell` 外面**(main.ts 里是它的兄弟节点)。右滑返回的监听挂在 shell 上
//     (swipe.ts),浮层放进去的话,在放大的图上左右拖就会把整屏推走 —— 而放大之后横向拖
//     恰恰是唯一的平移方式。放外面,那两件事在结构上就碰不到。
//  ② **点击用委托,挂在 shell 上一次**。对话那块每来一个 token 就重画一次 innerHTML
//     (paintChat),给每个 `<img>` 单独挂监听等于每秒钟挂上百次、还全是死的。
//  ③ **放大只有一档,而且不越过原图**。倍数按 `min(原图宽, 3×当前宽)` 取:超过原图就是
//     在放大马赛克(看着更糊,不是更清楚);而"3 倍"是手机上还够得着的平移量。
//     放不大的图(本来就比屏幕小)点一下**直接关掉** —— 留一个点了不动的手势最招人烦。
//
// 为什么不做双指缩放:装到主屏(standalone)之后 iOS 基本不给页面捏合缩放,自己用 touch
// 事件实现一套惯性/边界/双指中心的手感是另一个功能的体量。一档定量放大 + 原生滚动平移
// 是这块屏上性价比最高的那一档,而且它不会有"缩到一半卡住"这种半吊子状态。

import { cachedImage, loadImage } from './img'

/** 最多放到当前显示宽度的几倍 —— 再多就只剩平移、找不着自己在看哪儿了。 */
export const MAX_ZOOM = 3
/** 放大的收益不到这么多倍就不值得放(那一下当"关掉")。 */
export const ZOOM_MIN_GAIN = 1.08

/**
 * 放大之后图该有多宽(px)。**纯函数,单测钉的是它**。
 *
 * `naturalW` = 原图像素宽,`fitW` = 现在铺在屏幕上有多宽。
 * 量不到原图宽(0 / NaN,jsdom 和还没解码完的图都是这样)时返回 0 = "别放大",
 * 而不是瞎猜一个倍数 —— 猜错了就是把一张糊图撑到三倍。
 */
export function zoomWidth(naturalW: number, fitW: number): number {
  if (!Number.isFinite(naturalW) || !Number.isFinite(fitW) || naturalW <= 0 || fitW <= 0) return 0
  return Math.min(naturalW, fitW * MAX_ZOOM)
}

/** 这张图值不值得放大(不值得的话,点它就是关掉)。 */
export function canZoom(naturalW: number, fitW: number): boolean {
  return zoomWidth(naturalW, fitW) > fitW * ZOOM_MIN_GAIN
}

export interface LightboxDeps {
  /** 已经取回来过的那张(内容寻址,永不失效)。 */
  cached?: (id: string) => string | null
  /** 没取过就去取 —— 要带 Authorization,所以只能 fetch 成 blob(见 img.ts)。 */
  fetch?: (id: string) => Promise<string | null>
}

export class Lightbox {
  private readonly pane: HTMLElement
  private readonly img: HTMLImageElement
  private readonly say: HTMLElement
  private readonly cached: (id: string) => string | null
  private readonly fetchImage: (id: string) => Promise<string | null>
  /** 正在看哪一张;null = 浮层是关着的。**异步取图回来时拿它对账**。 */
  private showing: string | null = null
  private zoomed = false

  constructor(private readonly host: HTMLElement, deps: LightboxDeps = {}) {
    this.cached = deps.cached ?? cachedImage
    this.fetchImage = deps.fetch ?? loadImage
    host.hidden = true
    host.className = 'lbox'
    host.innerHTML = `
      <div class="lbox__pane">
        <img class="lbox__img" alt="图" hidden />
        <p class="lbox__say"></p>
      </div>
      <button class="lbox__x" type="button" aria-label="关闭">✕</button>`
    this.pane = host.querySelector('.lbox__pane') as HTMLElement
    this.img = host.querySelector('.lbox__img') as HTMLImageElement
    this.say = host.querySelector('.lbox__say') as HTMLElement

    this.pane.addEventListener('click', (e) => {
      // 点在图上 = 放大/还原(放不大就关);点在图外那圈黑的 = 关掉。
      if (e.target === this.img) this.tapImage(e as MouseEvent)
      else this.close()
    })
    // ✕ 是**永远在**的那条退路:放大之后图铺满整屏,"图外那圈黑的"可能一点都不剩。
    host.querySelector('.lbox__x')?.addEventListener('click', () => this.close())
    // 手机上少见,但这份页面在电脑浏览器里也开(开发和 e2e 都走那条路)。
    host.ownerDocument.addEventListener('keydown', (e) => {
      if (this.showing && (e as KeyboardEvent).key === 'Escape') this.close()
    })
  }

  isOpen(): boolean {
    return this.showing !== null
  }

  /**
   * 把点击接到缩略图上 —— **委托**,见文件头第②条。
   *
   * ⚠️ **捕获阶段**(第三个参数 true),不是冒泡。工具卡的展开/收起也是委托的,而它挂在更靠里的
   * `#chat` 上(chat-view 的 wireToolToggles)—— 冒泡是由里往外走,那张卡会**先**收到这一下,
   * 等冒到这儿再 `stopPropagation` 已经晚了:图落在某张卡里时,点开大图会顺手把那张卡折起来。
   * 捕获是由外往里走,在这儿掐断,里面那条就一次都收不到。
   *
   * @returns 拆线用(重新渲染整个壳时旧的 root 已经不在了,留着也无害)
   */
  wire(root: HTMLElement): () => void {
    const on = (e: Event): void => {
      const el = (e.target as HTMLElement | null)?.closest('[data-img]') as HTMLElement | null
      const id = el?.dataset.img
      if (!id) return
      e.stopPropagation()
      this.open(id)
    }
    root.addEventListener('click', on, true)
    return () => root.removeEventListener('click', on, true)
  }

  open(id: string): void {
    this.showing = id
    this.host.hidden = false
    this.fit()
    const hit = this.cached(id)
    if (hit) return this.show(id, hit)
    // 还没取回来:说一句"正在取",别开一块黑屏让人对着等。
    this.paint(null, '正在取图…')
    void this.fetchImage(id).then((url) => {
      // 取回来的时候可能已经关掉、或者已经点开了另一张 —— 那就把这份丢掉。
      if (this.showing !== id) return
      if (!url) return this.paint(null, '这张图取不回来 —— 完整的在电脑上。')
      this.show(id, url)
    })
  }

  /** @returns 本来是不是开着的(手势层要知道这一下有没有被它吃掉)。 */
  close(): boolean {
    if (!this.showing) return false
    this.showing = null
    this.host.hidden = true
    this.fit()
    // 把 src 放掉:blob 本身在 img.ts 那份缓存里留着(内容寻址,再点开是零成本),
    // 而**解码后的位图**是按 `<img>` 挂着的 —— 一张 4K 截图解出来是几十 MB。
    this.img.removeAttribute('src')
    this.paint(null, '')
    return true
  }

  private show(id: string, url: string): void {
    this.paint(url, '')
    this.showing = id
  }

  private paint(url: string | null, note: string): void {
    if (url) this.img.src = url
    this.img.hidden = !url
    this.say.textContent = note
    this.say.hidden = !note
  }

  /** 回到"整张铺在屏幕里"那一档。 */
  private fit(): void {
    this.zoomed = false
    this.host.classList.remove('is-zoom')
    this.img.style.width = ''
  }

  /**
   * 点了图本身。
   *
   * 放大时**按手指按住的那一点定位** —— 不然三倍之后落在左上角,而人想看的是他刚才
   * 戳的那块(手机上尤其:一张宽截图放大后一屏只装得下三分之一)。
   */
  private tapImage(e: MouseEvent): void {
    if (this.zoomed) return this.fit()
    const rect = this.img.getBoundingClientRect()
    const w = zoomWidth(this.img.naturalWidth, rect.width)
    // 放不大(图本来就比屏幕小,或者还没解码出尺寸)⇒ 这一下当"关掉",
    // 而不是留一个点了不动的手势。
    if (!canZoom(this.img.naturalWidth, rect.width)) {
      this.close()
      return
    }
    const rx = rect.width ? (e.clientX - rect.left) / rect.width : 0.5
    const ry = rect.height ? (e.clientY - rect.top) / rect.height : 0.5
    const h = rect.width ? (w * rect.height) / rect.width : 0
    this.zoomed = true
    this.host.classList.add('is-zoom')
    this.img.style.width = `${w}px`
    // 图比容器小的那个方向上,它是居中的(margin:auto)—— 那段留白要算进内容坐标。
    const pr = this.pane.getBoundingClientRect()
    this.pane.scrollLeft = pr.left + Math.max(0, (this.pane.clientWidth - w) / 2) + rx * w - e.clientX
    this.pane.scrollTop = pr.top + Math.max(0, (this.pane.clientHeight - h) / 2) + ry * h - e.clientY
  }
}
