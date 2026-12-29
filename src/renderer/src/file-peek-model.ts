// 文件悬停预览的纯逻辑:读回来的东西 → 卡里画什么、卡摆哪儿。React / ui-shared 一概不碰,
// 所以单测(file-peek.test.ts)不用搭 window.api。组件在 file-peek.tsx。

import { fileKind } from '../../shared/file-kind'
import type { FsReadResult } from '../../shared/fs'

/** 文本预览给多少行。卡高大约 40 × 17px ≈ 680 —— 再多就超出常见窗口高度,clamp 也救不回来。 */
export const PEEK_LINES = 36
/** 光标停多久才出卡(ms)。照 VS Code hover 的量级:扫过清单时不该每行都闪一张。 */
export const PEEK_DELAY = 250
/** 卡已经在屏上时,换一行的延迟。比首次短得多(已经在"看"了),但不为 0 —— 鼠标斜着划过
 *  十几行时,每行都去读一次盘(图片要过一遍 base64)是纯浪费。 */
export const PEEK_SWITCH_DELAY = 70
/** html 缩略图按多大的视口排版(再整体缩进卡里)。1024×768:常见笔记本窗口的量级,稿子的
 *  桌面断点都能命中;卡内宽 436 时缩到 0.43,版式看得清、小字看不清 —— 瞄一眼要的是前者。 */
export const HTML_PEEK_VIEW = { w: 1024, h: 768 } as const

export type PeekData =
  | { kind: 'text'; lines: string[]; total: number; bytes: number }
  | { kind: 'image'; src: string; bytes: number }
  /** html:画渲染后的样子。`src` 是 selena-preview: 票(和右侧预览同一张)。 */
  | { kind: 'html'; src: string; bytes: number }
  | { kind: 'binary'; bytes: number }
  | { kind: 'big'; bytes: number }
  /** pdf / 视频 / 音频:读得到,但卡里画不了 —— 说一句,让人去点开。 */
  | { kind: 'media'; label: string }
  /** 读不到:多半是删了、改了名,或者远程引擎那头不通。 */
  | { kind: 'missing' }

/**
 * `fs.read` 的结果 → 卡里画什么。**纯函数**。
 *
 * 行数照实报(`total`),卡底写「前 N 行 · 共 M 行」—— 只给开头而不说还有多少,会被读成"就这么长"。
 * 末尾那个换行不算一行(`a\nb\n` 是两行,编辑器里也是两行)。
 */
export function peekFromRead(r: FsReadResult | null, maxLines = PEEK_LINES): PeekData {
  if (!r) return { kind: 'missing' }
  if (r.truncated) return r.binary ? { kind: 'binary', bytes: r.bytes } : { kind: 'big', bytes: r.bytes }
  const body = r.content.endsWith('\n') ? r.content.slice(0, -1) : r.content
  const all = body === '' ? [] : body.split(/\r?\n/)
  return { kind: 'text', lines: all.slice(0, maxLines), total: all.length, bytes: r.bytes }
}

const MEDIA_LABEL: Partial<Record<ReturnType<typeof fileKind>, string>> = { pdf: 'PDF', video: '视频', audio: '音频' }

/** 读一个文件的预览数据。图片 / svg 走 readImage(svg 也当图看 —— 瞄一眼要的是长什么样,不是源码)。 */
export async function loadPeek(path: string, projectId: string): Promise<PeekData> {
  const kind = fileKind(path)
  const media = MEDIA_LABEL[kind]
  if (media) return { kind: 'media', label: media }
  try {
    if (kind === 'image' || kind === 'svg') {
      const img = await window.api.fs.readImage(path, projectId)
      // readImage 对"太大"(>10 MB)也回 null —— 和"不存在"分不开。这里只能说"读不到",
      // 说成"已删除"会是一半时候的假话。
      return img ? { kind: 'image', src: `data:${img.mime};base64,${img.dataBase64}`, bytes: img.size } : { kind: 'missing' }
    }
    if (kind === 'html') {
      // 两件事并行:读一遍拿「在不在 / 多大」,领一张预览票拿 iframe 的 src。票领不到(远程引擎
      // 认不下这条路径之类)就退回源码那一档 —— 至少还能瞄到开头,比一句"读不到"有用。
      const [r, src] = await Promise.all([window.api.fs.read(path, projectId), window.api.fs.previewUrl(path, projectId)])
      if (!r) return { kind: 'missing' }
      return src ? { kind: 'html', src, bytes: r.bytes } : peekFromRead(r)
    }
    return peekFromRead(await window.api.fs.read(path, projectId))
  } catch {
    return { kind: 'missing' }
  }
}

export interface Rect {
  left: number
  top: number
  right: number
  bottom: number
}

/** 卡最窄能缩到多少还算"看得了" —— 再窄,代码行剩不了几个字,不如换个方向放。 */
export const PEEK_MIN_W = 320
/** 放在浮层上方 / 下方时,至少要有这么高才值得放(卡头 + 五六行字)。 */
export const PEEK_MIN_H = 160

export type PeekSide = 'left' | 'right' | 'above' | 'below' | 'over'

export interface PeekPlacement {
  left: number
  top: number
  /** 卡的宽度 —— 空间不够时比自然宽度窄。 */
  w: number
  /** 卡最多多高。文本卡据此少给几行(卡底的「前 N 行」跟着改),图片按比例缩。 */
  maxH: number
  side: PeekSide
}

/**
 * 卡摆哪儿。**纯函数**。按浮层四周**实际剩多少地方**挑,不是钉死在某一边:
 *
 *  ① **左右两侧优先**,挑地方大的那一侧(≥ {@link PEEK_MIN_W} 才算候选)。左右放的好处是卡头能和
 *     悬停那一行齐平 —— 眼睛平移过去就是,换行时卡也跟着上下走,一看就知道它说的是哪一行。
 *     "挑大的"而不是"先左后右":会话区占满窗口时左边大(浮层贴右下角);会话区在左半屏、右边开着
 *     面板时,浮层在屏幕中间,右边那整块面板才是大的那侧 —— 固定先左的话卡会挤在左边一窄条里。
 *     那一侧不够自然宽度就缩到那么宽。
 *  ② 两侧都不到 {@link PEEK_MIN_W}(窗口很窄)⇒ 放浮层**上方或下方**,挑高的那边(浮层贴底,
 *     通常是上方)。右缘对齐浮层右缘,和浮层自己从钮往左上展开是同一个方向。
 *  ③ 四边都不够 ⇒ 压在浮层上、整张夹进窗口 —— 窗口窄到这个地步,能看见比不挡住清单要紧。
 *
 * 竖直方向(①③):卡顶对齐悬停那一行再往上提 8px,让卡头和那一行齐平;夹进窗口。
 * 卡比窗口还高时 `maxH` 收到窗口高,由调用方少画几行 —— 不能让卡底(「前 N 行 · 共 M 行」)
 * 出了窗口还假装在那儿。
 */
export function placePeek(
  row: Rect,
  pop: Rect,
  card: { w: number; h: number },
  view: { w: number; h: number },
  gap = 8,
  margin = 6
): PeekPlacement {
  const fullH = view.h - 2 * margin
  const fullW = view.w - 2 * margin
  const rowAligned = (h: number): number => Math.max(margin, Math.min(row.top - 8, view.h - margin - h))

  const roomL = pop.left - gap - margin
  const roomR = view.w - margin - (pop.right + gap)
  // 一样大时取左:会话区占满窗口的常态下右边本来就没地方,这条只在两边恰好相等时起作用。
  const side: 'left' | 'right' = roomR > roomL ? 'right' : 'left'
  const room = Math.max(roomL, roomR)
  if (room >= PEEK_MIN_W) {
    const w = Math.min(card.w, room)
    const h = Math.min(card.h, fullH)
    return { left: side === 'left' ? pop.left - gap - w : pop.right + gap, top: rowAligned(h), w, maxH: fullH, side }
  }

  const roomA = pop.top - gap - margin
  const roomB = view.h - margin - (pop.bottom + gap)
  const vRoom = Math.max(roomA, roomB)
  if (vRoom >= PEEK_MIN_H) {
    const above = roomA >= roomB
    const w = Math.min(card.w, fullW)
    const h = Math.min(card.h, vRoom)
    const left = Math.max(margin, Math.min(pop.right - w, view.w - margin - w))
    return { left, top: above ? pop.top - gap - h : pop.bottom + gap, w, maxH: vRoom, side: above ? 'above' : 'below' }
  }

  const w = Math.min(card.w, fullW)
  const h = Math.min(card.h, fullH)
  return { left: Math.max(margin, Math.min(pop.left - gap - w, view.w - margin - w)), top: rowAligned(h), w, maxH: fullH, side: 'over' }
}
