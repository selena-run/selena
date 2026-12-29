// 对话里的图。
//
// **为什么是 fetch + blob URL,不是 `<img src="/img/…">`**:那条路要带
// `Authorization: Bearer`,而 `<img>` 设不了请求头。
// **为什么不走 WebSocket**:一张 300KB 的图 base64 之后 400KB,超过 `MAX_WS_FRAME`
// 会**掐断整条连接**(不是丢一帧)—— 那比看不到图糟得多。
// **为什么不用作用域 cookie**(计划里原本那条):blob 这条路不需要新的凭据面,
// 少一处要吊销的东西。

import { loadAuth } from './net'

/** 已经取过的:id → object URL。内容寻址(id 是 sha256),所以永远不用失效。 */
const cache = new Map<string, string>()
/** 在飞的请求,避免同一张图被并发取好几遍(一屏里同一张图可能出现在好几行)。 */
const inflight = new Map<string, Promise<string | null>>()

/** 一次会话里最多留这么多张 —— object URL 不 revoke 就是内存泄漏。 */
const MAX = 40

export function cachedImage(id: string): string | null {
  return cache.get(id) ?? null
}

export async function loadImage(id: string): Promise<string | null> {
  const hit = cache.get(id)
  if (hit) return hit
  const flying = inflight.get(id)
  if (flying) return flying

  const p = (async (): Promise<string | null> => {
    const auth = loadAuth()
    if (!auth) return null
    try {
      const r = await fetch(`./img/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${auth.token}` } })
      if (!r.ok) return null
      const url = URL.createObjectURL(await r.blob())
      // 超上限就把最老的那张还回去 —— 不 revoke 的话每张图都常驻内存。
      if (cache.size >= MAX) {
        const oldest = cache.keys().next()
        if (!oldest.done) {
          URL.revokeObjectURL(cache.get(oldest.value)!)
          cache.delete(oldest.value)
        }
      }
      cache.set(id, url)
      return url
    } catch {
      // 取不到就是取不到 —— 界面上留一个"图看不了"的占位,而不是一片空白。
      return null
    } finally {
      inflight.delete(id)
    }
  })()
  inflight.set(id, p)
  return p
}

/**
 * 把一段 HTML 里的图片占位换成真图。
 *
 * 渲染是同步的、取图是异步的,所以先画占位、取回来再替换 —— 而不是让整段对话等着图。
 */
export function hydrateImages(root: ParentNode): void {
  for (const el of Array.from(root.querySelectorAll<HTMLElement>('[data-img]'))) {
    const id = el.dataset.img!
    // ⚠️ 设的是 **`src`**,不是背景图 —— 缩略图要"高度固定、宽度按比例"(和电脑端一致),
    //    而背景图给不出原始宽高比,只能 cover 裁一刀。`el` 是 `<img>`(见 msgHtml)。
    const hit = cachedImage(id)
    if (hit) {
      el.setAttribute('src', hit)
      el.classList.add('is-loaded')
      continue
    }
    void loadImage(id).then((url) => {
      if (!url || !el.isConnected) return
      el.setAttribute('src', url)
      el.classList.add('is-loaded')
    })
  }
}
