// 交给模型的图片:认格式、缩尺寸、拼进一轮提问。不管图从哪儿来(插件下载的聊天截图、工具结果里的图)。
//
// 只认内容魔数,不信扩展名 / 调用方报的类型:下下来的"图"可能是网关的错误页。认不出 / 解不开 / 缩完还太大
// 都回一句能原样说给模型和用户听的原因 —— "读不到"绝不能被转述成"没有图"。
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'

/** Claude 收的图片格式。别的(bmp/heic/tiff…)一律不给模型 —— 会被 API 直接拒。 */
export const SUPPORTED_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

/** 按内容魔数认图片格式;认不出回 null。 */
export function sniffImageMime(buf: Buffer): string | null {
  if (buf.length < 12) return null
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif'
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

/**
 * 超过这个边长就缩(Claude 内部也会缩到 ~1568,传大图只是白花时间和带宽);
 * 超过这个字节数就重编码(API 单图上限 5MB,base64 会再涨 1/3,所以留足余量)。
 */
export const MODEL_IMAGE_MAX_EDGE = 1568
export const MODEL_IMAGE_MAX_BYTES = 3_500_000
/** 原始文件大到这个份上就直接不要了(重编码一张 50MB 的图本身就够卡一下)。 */
export const MODEL_IMAGE_REJECT_BYTES = 25 * 1024 * 1024

/** 解码 / 缩放这一层(主进程里是 nativeImage;单测换假的)。 */
export interface ImageCodec {
  /** 读不出来回 null。 */
  size(buf: Buffer): { width: number; height: number } | null
  /** 按长边缩到 maxEdge(不放大)再编成 JPEG;失败回空 Buffer。 */
  toJpeg(buf: Buffer, maxEdge: number): Buffer
}

export interface ModelImage {
  mediaType: string
  base64: string
  bytes: number
}

/**
 * 一张原始图片 → 能直接交给模型的样子。小图原样;大图缩 / 重编码成 JPEG。
 *
 * ⚠️ GIF 走重编码会**丢掉动画**(只拿第一帧)。可以接受:聊天里的大 GIF 基本是表情包,真要看内容时第一帧
 * 远好过什么都没有。小 GIF 不进这个分支,原样发。
 */
export function prepareModelImage(raw: Buffer, codec: ImageCodec): ModelImage | { error: string } {
  if (raw.length === 0) return { error: '是个空文件' }
  if (raw.length > MODEL_IMAGE_REJECT_BYTES) return { error: `这张图太大了(${Math.round(raw.length / 1024 / 1024)}MB),没往下传` }
  const mime = sniffImageMime(raw)
  if (!mime || !SUPPORTED_IMAGE_MIME.has(mime)) return { error: '这张图的格式认不出来(可能不是常见的 png/jpg/gif/webp)' }
  let size: { width: number; height: number } | null
  try {
    size = codec.size(raw)
  } catch {
    size = null
  }
  if (!size || size.width <= 0 || size.height <= 0) return { error: '这张图解不开(文件可能坏了)' }
  let buf = raw
  let mediaType = mime
  if (Math.max(size.width, size.height) > MODEL_IMAGE_MAX_EDGE || raw.length > MODEL_IMAGE_MAX_BYTES) {
    let jpeg: Buffer
    try {
      jpeg = codec.toJpeg(raw, MODEL_IMAGE_MAX_EDGE)
    } catch {
      jpeg = Buffer.alloc(0)
    }
    if (!jpeg.length) return { error: '这张图解不开(文件可能坏了)' }
    buf = jpeg
    mediaType = 'image/jpeg'
  }
  if (buf.length > MODEL_IMAGE_MAX_BYTES) return { error: '这张图缩过之后还是太大' }
  return { mediaType, base64: buf.toString('base64'), bytes: buf.length }
}

/**
 * 没有图就用**字符串 prompt**(和纯文字提问完全一样);有图才切到流式输入 —— 图片只能走 content block,
 * 而 `query()` 的字符串 prompt 塞不进块。
 *
 * ⚠️ 这里是 Anthropic 消息格式 `{type:'image',source:{type:'base64',media_type,data}}`,和 MCP 工具返回值里的
 * `{type:'image',data,mimeType}` **不是一个形状**。
 */
export function promptWithImages(text: string, images: ModelImage[]): string | AsyncIterable<SDKUserMessage> {
  if (images.length === 0) return text
  const content = [
    { type: 'text' as const, text },
    ...images.map((im) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: im.mediaType, data: im.base64 } }))
  ]
  return (async function* () {
    yield { type: 'user', parent_tool_use_id: null, message: { role: 'user', content } } as SDKUserMessage
  })()
}
