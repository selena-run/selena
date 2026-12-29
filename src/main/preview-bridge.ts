// ─────────────────────────────────────────────────────────────────────────────
// 把那座桥注进 html 响应体 —— **字节层**的一次拼接。
// ─────────────────────────────────────────────────────────────────────────────
//
// 谁在用:`selena-preview://` 的 protocol handler(html-preview.ts)。桥本身(协议 + 那段
// 脚本)在 shared/preview-bridge.ts,注入的**理由**也在那儿;这个文件只回答一个问题:
// **插在哪一个字节上,才既能跑起来、又不改变这一页的任何观感。**
//
// ── 三条不许动的 ─────────────────────────────────────────────────────────────
//  ① **不 decode。** 全程 `Buffer`,插进去的是一串纯 ASCII 字节。被预览的文件可能是
//     GB18030 / Shift-JIS / UTF-16 之外任何 ASCII 兼容编码的老稿子 —— `toString()` 一趟再
//     `Buffer.from()` 回来就是整页乱码。扫描用 `latin1`(1 字节 = 1 字符)**只为了拿下标**,
//     那份字符串永远不会被写回去。
//  ② **插在 charset 那行的后面。** Chromium 只在前 1024 字节里嗅 `<meta charset>`;把
//     ~1KB 的脚本插在它前面,能把那行挤出嗅探窗口 —— 表现是一整页 GB18030 变乱码,而且
//     只在"这个文件恰好够长"时才发生。所以插入点是 `max(head 之后, charset 那个标签之后)`。
//  ③ **插在 `<head>` 里,不插 `<body>`。** `<script>` 自己不占位、不换行、渲染上一个像素都
//     不差;但插进 body 会改变 `body > *:first-child` / `:nth-child()` 的匹配 —— 那种页面
//     会**看起来**变了,而这条链路的前提是"预览的观感一字不改"。
//
// 已知的软失败(都不会改坏页面,只是桥不生效,html 的跳转退回到"哪一份文件"那一档):
//  · 页面自带 `<meta http-equiv="Content-Security-Policy">` 且禁内联脚本 ⇒ 脚本被拦下;
//  · `<!-- <head> -->` 这种把 head 写在注释里的稿子 ⇒ 我们的 script 插进了注释里,inert。
// 两种都是"不生效",不是"改坏了" —— 这个取舍是有意的:宁可少一格能力,不可动一个字节的观感。

import { PREVIEW_BRIDGE_SCRIPT } from '../shared/preview-bridge'

/** 完整的插入片段(带 script 壳)。前后各一个换行 —— 让 view-source 看起来不像被拼过。 */
const TAG = Buffer.from(`\n<script>${PREVIEW_BRIDGE_SCRIPT}</script>\n`, 'ascii')

/** 扫描窗口。html 的开头几 KB 里没有 `<head`,再往后找也没意义(那不是一份正常的 html)。 */
const SNIFF_BYTES = 4096

/** Chromium 嗅 `<meta charset>` 的窗口(HTML 标准里的「prescan a byte stream」是 1024 字节)。 */
const CHARSET_WINDOW = 1024

/** 这个 Content-Type 该不该注。只认 `text/html`,**不认 xhtml**(见 shared/preview-bridge.ts 的 ③)。 */
export function injectable(contentType: string): boolean {
  return /^\s*text\/html\b/i.test(contentType)
}

/**
 * 插入点(字节下标)。永远落在 `[0, bytes.length]` 之内。
 *
 * 找的顺序:`<head …>` 之后 → `<html …>` 之后 → `<!doctype …>` 之后 → 0。
 * 最后再按 ② 往后挪到 charset 那个标签的 `>` 后面。
 *
 * ⚠️ 用 latin1 扫,理由见文件头 ①:latin1 是唯一「字符下标 == 字节下标」的解码方式,
 * 于是多字节汉字里那些高位字节不会被当成半个字符、下标也不会错位。
 */
export function bridgeInsertOffset(bytes: Buffer): number {
  const head = bytes.subarray(0, SNIFF_BYTES).toString('latin1').toLowerCase()
  const after = (tag: string): number => {
    const i = head.indexOf(tag)
    if (i < 0) return -1
    const gt = head.indexOf('>', i)
    return gt < 0 ? -1 : gt + 1
  }
  let at = after('<head')
  if (at < 0) at = after('<html')
  if (at < 0) at = after('<!doctype')
  if (at < 0) at = 0
  // ② charset:窗口内那个 `<meta … charset …>` 后面。
  //    ⚠️ **必须先确认包着它的那个标签真是 `<meta`**:`charset` 这个词也可能出现在 head 里
  //    某段内联脚本的字符串里(`var a="charset"`),那时候"下一个 `>`"很可能是 `a>b` 里的那个
  //    —— 插进去就把人家的脚本劈成两半了。这是唯一一处真能改坏页面的可能,所以判死。
  const ci = head.slice(0, CHARSET_WINDOW).indexOf('charset')
  if (ci >= 0) {
    const lt = head.lastIndexOf('<', ci)
    const gt = head.indexOf('>', ci)
    if (lt >= 0 && head.startsWith('<meta', lt) && gt >= 0 && gt + 1 > at) at = gt + 1
  }
  return Math.min(at, bytes.length)
}

/** 把桥拼进去(不判 Content-Type,判在调用点)。 */
export function spliceBridge(bytes: Buffer): Buffer {
  const at = bridgeInsertOffset(bytes)
  return Buffer.concat([bytes.subarray(0, at), TAG, bytes.subarray(at)])
}

/**
 * 流式的那一份 —— 给远程项目那条链路(html-preview.ts 的 `remotePreviewResponse`)。
 *
 * ★ **为什么不直接 `await res.arrayBuffer()` 再拼**:那条链路有一条硬纪律 —— 远端字节
 *   「不落盘也不落堆」(html-preview.ts 的 ①)。所以这里只把**开头那 4KB** 攒在堆上
 *   (找插入点非攒不可),找到之后立刻放行,剩下的整条 body 原样穿过去。
 *
 * ⚠️ 用它的时候**必须删掉 `content-length`**:插进去之后长度变了,而透传一个偏小的
 *    content-length 会让 Chromium 把 body 截断(表现是页面尾部凭空少一截)。
 */
export function bridgeInjectingStream(): TransformStream<Uint8Array, Uint8Array> {
  let head: Buffer | null = Buffer.alloc(0)
  const flushHead = (ctrl: TransformStreamDefaultController<Uint8Array>): void => {
    if (!head) return
    ctrl.enqueue(new Uint8Array(spliceBridge(head)))
    head = null
  }
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctrl) {
      if (!head) {
        ctrl.enqueue(chunk)
        return
      }
      head = Buffer.concat([head, Buffer.from(chunk)])
      if (head.length >= SNIFF_BYTES) flushHead(ctrl)
    },
    flush(ctrl) {
      flushHead(ctrl)
    }
  })
}
