// md 文件预览里的**远程图**(`![](https://…/x.png)`)—— 主进程代取,回给渲染层一个 data URL 的料。
// (2026-12-17,用户定:远程图只在 md 文件预览里显示,聊天 / 秘书照旧不显示。)
//
// 为什么不放开 CSP 的 img-src:CSP 是整个渲染层一份,放开 `https:` 就是聊天、秘书、方案 tab 里
// 任何一张 `<img src="https://…">` 都会自己去拉 —— 而聊天现在放开了原始 HTML(rehype-sanitized-raw.ts),
// 模型/工具输出里的一张图就能把「你此刻在看这条消息」报给第三方。走主进程代取,开关就只在
// md-images.ts 那一处(只有文件预览挂它),别的面板一张远程图都拉不到。
//
// 约束(都是「宁可显示裂图」那一侧):
//   · 只认 http / https;
//   · 响应必须是 `image/*`(按 Content-Type 认,不猜字节)—— 拿这条 IPC 去读一个 JSON 接口,回的是 null;
//   · 10 MB 封顶,边读边数,超了就断,不先整份读进内存;
//   · 15 秒超时;
//   · 不带 cookie、不带任何凭据(undici 的全局 fetch 本来就没有 cookie jar)。
//
// 取字节用 undici 的全局 `fetch`,不用 `net.fetch` —— 后者会写 userData/Cache(html-preview.ts 头注那条)。
// 代价:不走系统代理设置。网络要代理才出得去的话,这里拉不到,预览里是裂图 + title 写原因。
import type { FsImage } from '../shared/fs'

export const REMOTE_IMAGE_MAX_BYTES = 10 * 1024 * 1024
const TIMEOUT_MS = 15_000

/** 同一张图只拉一次:预览每次重渲(切主题、块编辑提交)都会重新问。上限防一份文档几百张图把内存撑爆。 */
const cache = new Map<string, Promise<FsImage | null>>()
const CACHE_MAX = 200

type Fetch = (url: string, init: RequestInit) => Promise<Response>

/**
 * 纯逻辑那一半,单测注入假的 fetch。
 * @param maxBytes D2 图标(d2-icons.ts)那条路收得更紧,别处用默认的 10 MB。
 */
export async function fetchRemoteImageWith(fetchImpl: Fetch, url: string, maxBytes = REMOTE_IMAGE_MAX_BYTES): Promise<FsImage | null> {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS)
  try {
    const res = await fetchImpl(u.href, { signal: ctl.signal, redirect: 'follow', credentials: 'omit' })
    if (!res.ok || !res.body) return null
    const mime = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    if (!mime.startsWith('image/')) return null
    const declared = Number(res.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > maxBytes) return null
    const chunks: Uint8Array[] = []
    let size = 0
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        void reader.cancel()
        return null
      }
      chunks.push(value)
    }
    return { dataBase64: Buffer.concat(chunks).toString('base64'), mime, size }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export function fetchRemoteImage(url: unknown): Promise<FsImage | null> {
  if (typeof url !== 'string' || url.length > 4096) return Promise.resolve(null)
  const hit = cache.get(url)
  if (hit) return hit
  const job = fetchRemoteImageWith(fetch, url)
  // 失败的不留:网络抖一下不该让这张图在整个会话里都是裂的。
  void job.then((r) => {
    if (!r) cache.delete(url)
  })
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string)
  cache.set(url, job)
  return job
}
