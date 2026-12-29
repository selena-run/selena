// ─────────────────────────────────────────────────────────────────────────────
// 预览用的 扩展名 → Content-Type 表。**一份表,三个消费者。**
// ─────────────────────────────────────────────────────────────────────────────
//
// 三个:
//   ① 桌面的 `selena-preview://` protocol handler(`main/html-preview.ts`);
//   ② 手机那条 `/preview/<票>/…`(`main/phone-ipc.ts` → `phone-server.ts`);
//   ③ **执行节点里的 `GET /file`**(`main/harness/node/file-route.ts`)——
//      2026-08-27 加的第三个,也是这张表非搬家不可的理由。
//
// ★ 为什么住在 shared:③ 跑在 VM 里那份纯 Node bundle 里,而原来的家 `html-preview.ts`
//   顶层 `import { protocol } from 'electron'` —— 一条 import 就能让整个节点 bundle 起不来
//   (同 `node/colima-manifest.ts` 顶注那条,一模一样的坑)。
//
// ⚠️ 两侧报的必须是**同一个答案**:节点报的 content-type 会被 handler 原样透传给 iframe。
//    两份表的分叉不会报错 —— 表现是一个不肯播的 `<video>` 或一份被当成 text 显示的 pdf。

// 只列预览真用得上的那些。认不出的一律 application/octet-stream —— 浏览器不会拿它当
// 脚本执行,这是有意的保守面(预览页面读到的是用户自己工作区里的文件,但没必要让一个
// 扩展名没见过的文件被猜成可执行类型)。
const MIME: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  xhtml: 'application/xhtml+xml; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  eot: 'application/vnd.ms-fontobject',
  // 音视频。**这几个后缀现在也能被单独点开**(编辑器里 <video>/<audio>,手机上 iframe),
  // 所以这一段必须和 shared/file-kind.ts 的 VIDEO_RE/AUDIO_RE 对得上 —— 那边认得、这边报成
  // application/octet-stream 的话,长出来的是一个不肯播的播放器。
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  wasm: 'application/wasm',
  pdf: 'application/pdf'
}

export function mimeFor(path: string): string {
  const dot = path.lastIndexOf('.')
  const ext = dot < 0 ? '' : path.slice(dot + 1).toLowerCase()
  return MIME[ext] ?? 'application/octet-stream'
}
