// ─────────────────────────────────────────────────────────────────────────────
// Chat image sidecar store — MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// Images the user pastes/drops into the composer are sent to the SDK as base64
// content blocks, but the base64 is NEVER persisted into the JSON state blob (it
// would be several MB/image and every debounced save rewrites the whole file).
// Instead we write each image to a content-addressed sidecar file here and store
// only its id (`<sha256>.<ext>`) in the conversation log. A restored conversation
// re-renders the thumbnail/lightbox by loading `selena-img://i/<id>`.
//
// Everything the renderer sends is UNTRUSTED: mediaType is allowlisted, base64 is
// size-bounded, and the protocol handler validates the id against a strict regex
// (hex sha256 + known ext) so a crafted URL can't escape userData/images.
//
// SVG 是个**只对头像开的例外**,而且只从 OS 选择器那条路进来(`allowSvg`)——
// 为什么不能一视同仁地放开,见下面 DISPLAY_ONLY_EXT_BY_MEDIA 的注释。

import { createHash } from 'crypto'
import { writeFileAtomic } from './store-file'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync } from 'fs'
import { readFile } from 'fs/promises'
import { join } from 'path'
import { app, dialog, protocol, type BrowserWindow } from 'electron'
import type { ImageRef } from '../shared/agent'

/** The one custom scheme this module serves. */
export const IMAGE_SCHEME = 'selena-img'

const EXT_BY_MEDIA: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif'
}
/**
 * 只在"本机显示"用途额外放行的格式(头像)。**故意不在 EXT_BY_MEDIA 里**:
 * - 对话里的图片会以 base64 块发给模型,而 Claude API 的 image 块不收 image/svg+xml ——
 *   让 SVG 从粘贴/拖拽那条路进来,等于攒一条注定被 API 拒掉的消息。
 * - SVG 是可执行文档。这里存下来的 SVG 只经 `<img src>` / CSS `url()` 渲染,这两种上下文
 *   下浏览器不跑脚本、也不拉外部资源(见 registerImageProtocol 里额外加的响应头)。
 *   任何新调用方要拿它去 inline 成 DOM 之前,先回来读这段。
 */
const DISPLAY_ONLY_EXT_BY_MEDIA: Record<string, string> = {
  'image/svg+xml': 'svg'
}
const MEDIA_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml'
}
/** A valid sidecar filename: 64 hex chars + known image extension. Path-traversal proof. */
const ID_RE = /^[a-f0-9]{64}\.(png|jpg|webp|gif|svg)$/
const MAX_BYTES = 20 * 1024 * 1024
/** 一个 SVG 至少得长得像 SVG。选错文件(把 .html 改名成 .svg)时早点说"不行",
 *  而不是存下来、然后头像位置空一块。 */
const SVG_SNIFF_RE = /<svg[\s>]/i

/** True when `id` is a well-formed sidecar image id (single source of ID_RE for other stores). */
export function isImageId(id: unknown): id is string {
  return typeof id === 'string' && ID_RE.test(id)
}

function imagesDir(): string {
  const dir = join(app.getPath('userData'), 'images')
  mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * Persist pasted images to the content-addressed store. Returns a ref per input
 * slot, aligned to input order; a slot is `null` when the image is unsupported or
 * invalid (the renderer skips attaching an id there). Deduplicates by content hash.
 *
 * `allowSvg` 只该由"存下来纯粹为了显示"的调用方开(头像),对话图片一律别开 ——
 * 理由见 DISPLAY_ONLY_EXT_BY_MEDIA。
 */
export function saveImages(raw: unknown, opts: { allowSvg?: boolean } = {}): (ImageRef | null)[] {
  if (!Array.isArray(raw)) return []
  return raw.map((im): ImageRef | null => {
    if (!im || typeof im !== 'object') return null
    const mediaType = (im as { mediaType?: unknown }).mediaType
    const dataBase64 = (im as { dataBase64?: unknown }).dataBase64
    if (typeof mediaType !== 'string' || typeof dataBase64 !== 'string' || !dataBase64) return null
    let buf: Buffer
    try {
      buf = Buffer.from(dataBase64, 'base64')
    } catch {
      return null
    }
    return saveImageBytes(buf, mediaType, opts)
  })
}

/**
 * 一张图的字节 → 内容寻址的边车文件。**落盘这件事全仓只有这一处**(saveImages 也走它)。
 *
 * 手机那条路直接用它:上传是 `POST /img` 的**原始字节**,没有 base64 可言 ——
 * 让它先转成 base64 再被 `saveImages` 转回来,只是白白多占一份 1.37 倍的内存。
 */
export function saveImageBytes(buf: Buffer, mediaType: string, opts: { allowSvg?: boolean } = {}): ImageRef | null {
  // ⚠️ **在校验之前建目录**(哪怕这一张最后被拒)。「调用过存图就保证那个目录在」是本模块
  //    对外的既有承诺 —— 挪到写文件那一步的话,一次全被拒的调用之后目录还不存在,
  //    而调用方(以及 gc)是照着它存在来写的。
  const dir = imagesDir()
  const ext = EXT_BY_MEDIA[mediaType] ?? (opts.allowSvg ? DISPLAY_ONLY_EXT_BY_MEDIA[mediaType] : undefined)
  if (!ext) return null
  if (buf.length === 0 || buf.length > MAX_BYTES) return null
  if (ext === 'svg' && !SVG_SNIFF_RE.test(buf.toString('utf8'))) return null
  const id = `${createHash('sha256').update(buf).digest('hex')}.${ext}`
  const path = join(dir, id)
  // 原子写:文件名就是内容的 sha256,写到一半死掉会留下一个"名字说是 X、内容却不是"的
  // 文件,而下面这个 existsSync 守卫会让它**永远修不回来**(以后每次都判定"已经有了")。
  // tmp→rename 之后这个状态不可能出现。
  if (existsSync(path)) {
    // ⚠️ 已经有了也要把 mtime 拨到现在。内容寻址 ⇒ 一张**老孤儿**(引用它的对话删了,
    //    mtime 是几天前)可能被再存一次(重新粘同一张图、历史「继续」把提问里的图再落一遍),
    //    这时新引用还只在调用方内存里、没落盘;GC 的那 10 分钟宽限期按 mtime 判,不拨的话
    //    它照样是"老孤儿",下一趟 GC 就把一张正被引用的图删了。启动 GC 挪到窗口之后
    //    (index.ts 的 scheduleStartupImageGc)才让这个窗口变得够得着,所以在这里补上。
    try {
      const now = new Date()
      utimesSync(path, now, now)
    } catch {
      /* best-effort:拨不动最多是回到原先的行为 */
    }
  } else if (!writeFileAtomic(path, buf)) return null
  return { mediaType, id }
}

/**
 * Let the user pick a background wallpaper via the OS file dialog, then persist it to
 * the same content-addressed store (dedup + size bound reused). Returns the image ref
 * (the renderer stores its id and paints selena-img://i/<id> behind the panes), or null
 * if the dialog was canceled or the file was unreadable/unsupported/too large.
 */
export async function pickBackgroundImage(win: BrowserWindow): Promise<ImageRef | null> {
  return pickImageFile(win, '选择背景图片')
}

/** Pick any image via the OS dialog and persist it to the content-addressed store (dedup +
 *  size bound reused). Returns the ref (id) or null. Used for the wallpaper AND the secretary
 *  avatar (butler-ipc) —— 后者传 `allowSvg`,因为头像只用来显示,不会发给模型。 */
export async function pickImageFile(win: BrowserWindow, title: string, opts: { allowSvg?: boolean } = {}): Promise<ImageRef | null> {
  const extensions = ['png', 'jpg', 'jpeg', 'webp', 'gif', ...(opts.allowSvg ? ['svg'] : [])]
  const result = await dialog.showOpenDialog(win, {
    title,
    properties: ['openFile'],
    filters: [{ name: '图片', extensions }]
  })
  if (result.canceled || result.filePaths.length === 0) return null
  const path = result.filePaths[0]
  try {
    const rawExt = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
    // 扩展名只用来猜 mediaType;能不能存由 saveImages 说(SVG 还要过内容嗅探)。
    const mediaType = MEDIA_BY_EXT[rawExt === 'jpeg' ? 'jpg' : rawExt]
    if (!mediaType) return null
    const buf = readFileSync(path)
    // saveImages re-validates size/mediaType and dedups by content hash.
    return saveImages([{ mediaType, dataBase64: buf.toString('base64') }], opts)[0] ?? null
  } catch {
    return null
  }
}

/**
 * Register the selena-img: protocol so `<img src="selena-img://i/<id>">` resolves
 * to a sidecar file. Call once, after app `ready`. The scheme must already be
 * registered as privileged (see registerImageScheme, called before ready).
 */
/**
 * 按 content-id 读一张图。给**手机远程**那条 HTTP 路由用(桌面走 `selena-img://` 协议)。
 *
 * ⚠️ `isImageId` 那道正则是这里唯一的路径校验 —— id 从网络那头来,少了它
 * `../../` 就能读到 userData 之外去。返回 null 而不是抛,调用方回 404。
 */
export function readImageById(id: unknown): { bytes: Buffer; mediaType: string } | null {
  if (!isImageId(id)) return null
  const ext = id.slice(id.lastIndexOf('.') + 1)
  const media = Object.entries({ ...EXT_BY_MEDIA, ...DISPLAY_ONLY_EXT_BY_MEDIA }).find(([, e]) => e === ext)?.[0]
  if (!media) return null
  try {
    return { bytes: readFileSync(join(imagesDir(), id)), mediaType: media }
  } catch {
    return null // 边车文件被 gc 掉了 / 从没存过 —— 404,不是 500
  }
}

export function registerImageProtocol(): void {
  protocol.handle(IMAGE_SCHEME, async (req): Promise<Response> => {
    let id: string
    try {
      id = decodeURIComponent(new URL(req.url).pathname).replace(/^\/+/, '')
    } catch {
      return new Response(null, { status: 400 })
    }
    if (!ID_RE.test(id)) return new Response(null, { status: 400 })
    const path = join(imagesDir(), id)
    // 异步读(P10):这是主进程,一屏历史里十几张几 MB 的截图同步读,就是 UI 和所有 IPC 一起
    // 卡那几十毫秒。「不在」不再先 existsSync 一遍 —— 读的时候拿 ENOENT 就是同一个判据,还省一次
    // 系统调用、也没有"查完到读之间被 gc 掉"的那条缝。
    let buf: Buffer
    try {
      buf = await readFile(path)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code
      return new Response(null, { status: code === 'ENOENT' || code === 'ENOTDIR' ? 404 : 500 })
    }
    try {
      const ext = id.slice(id.lastIndexOf('.') + 1)
      return new Response(new Uint8Array(buf), {
        status: 200,
        headers: {
          'content-type': MEDIA_BY_EXT[ext] ?? 'application/octet-stream',
          // Content-addressed → immutable; safe to cache aggressively.
          'cache-control': 'private, max-age=31536000, immutable',
          // nosniff:别拿别的类型去猜一个我们已经按扩展名定死的文件。
          'x-content-type-options': 'nosniff',
          // SVG 是可执行文档。经 `<img>` 取时浏览器本来就不跑脚本、不拉外链,但万一以后有人
          // 把这个 URL 直接开进 iframe/新窗口,这条把两者都掐掉。`style-src 'unsafe-inline'`
          // 是必须留的 —— SVG 内部的 <style>/style="" 全靠它,收紧就是画不出来。
          // (刻意不加 `sandbox`:它是给文档用的指令,对图片子资源只会添变数。)
          ...(ext === 'svg' ? { 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" } : {})
        }
      })
    } catch {
      return new Response(null, { status: 500 })
    }
  })
}

/**
 * 落盘时间在这以内的文件一律不删,哪怕这一趟的引用扫描没扫到它——图片字节
 * (`saveImageBytes`,同步写)和引用它的那段文字(比如待办笔记,debounce 落盘)本来就是
 * 两次分开的写。真实踩过的时序:粘图落盘 → 主进程这时候刚好重启(旁人在改 src/main,
 * electron-vite 的 dev 会自动重启;或者只是手滑重开)→ 新进程读到的 state 是"引用文字
 * 还没写完"那一刻的旧快照 → 当孤儿删了 → 笔记里的引用永远指向一个已经不存在的文件,
 * 刷新也救不回来。10 分钟远超任何一次 debounce 窗口,不会放过真正的孤儿。
 */
const GC_GRACE_MS = 10 * 60 * 1000

/**
 * Delete sidecar files no longer referenced anywhere in the persisted state. Runs
 * best-effort at launch. Decoupled from the renderer's log shape: it walks the whole
 * state and treats any string matching a valid id as a reference, so it only ever
 * OVER-references — it never deletes an image a live conversation still points at.
 */
export function gcImages(state: unknown): void {
  const referenced = new Set<string>()
  const walk = (v: unknown): void => {
    if (typeof v === 'string') {
      if (ID_RE.test(v)) referenced.add(v)
    } else if (Array.isArray(v)) {
      for (const x of v) walk(x)
    } else if (v && typeof v === 'object') {
      for (const x of Object.values(v)) walk(x)
    }
  }
  walk(state)
  try {
    const cutoff = Date.now() - GC_GRACE_MS
    for (const f of readdirSync(imagesDir())) {
      if (!ID_RE.test(f) || referenced.has(f)) continue
      const path = join(imagesDir(), f)
      try {
        if (statSync(path).mtimeMs > cutoff) continue
        unlinkSync(path)
      } catch {
        /* best-effort */
      }
    }
  } catch {
    /* dir missing / unreadable — nothing to GC */
  }
}
