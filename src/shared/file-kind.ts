// 「这个文件该怎么看」—— 按后缀判一次,**手机端和主进程共用这一个纯函数**。
//
// 由来:手机上点开会话里的文件,原来只画得出文本 —— 图片、PDF、SVG 一律是那句「这不是文本
// 文件,完整的在电脑上」,而电脑端的编辑器早就会画图(`IMAGE_PATH_RE`)、渲染 markdown
// (`MARKDOWN_PATH_RE`)和预览 html 了。这次把手机端补齐到同一档。
//
// 为什么要单独一个 shared 模块,而不是各自写一条正则:
//
// ① **两边判得必须一模一样。** 手机拿它决定「默认落在哪个页签、要不要去要一张预览票」,
//    主进程拿它决定「这次 `preview.grant` 给不给」。分成两份的话,漂移的表现是**手机去要票、
//    主进程说不行**,而屏幕上只有一句干巴巴的错 —— 且只在某几个后缀上发生。
//    原来 file-view.ts 头上写着"手机不自己猜后缀去做授权判断",靠的是主进程回包里那个
//    `html` 布尔来纠偏;共用一个函数之后那个纠偏就成了同义反复(同一个纯函数、同一个入参),
//    所以回包直接带 `kind`(见 remote.ts 的 `FileOpenReply`)。
//
// ② 后缀表**只能有一份**。html-preview.ts 那张 MIME 表管的是另一件事(HTTP 响应的
//    content-type,还含 css/字体/wasm 那些**子资源**),那些后缀单独点开是没意义的,
//    两张表刻意不合并。
//
// ⚠️ 这里判的是「怎么看」,不是「是不是文本」。一个 `.png` 后缀的文本文件、一个没有后缀的
// PNG,都只有真读了字节才知道 —— 那道判断在 fs-ipc 的 `looksBinary`(`FileOpenReply.binary`),
// 和这里各管一段。

/**
 * 一个文件在这两块屏上的看法。
 *
 * · `text` —— 只有源码一种看法(**兜底**:认不出的后缀都落这儿,真是二进制时由字节嗅探说话);
 * · `markdown` / `html` / `svg` —— 两种看法都有(渲染出来的样子 + 源码);
 * · `image` / `pdf` / `video` / `audio` —— 只有渲染出来的样子,没有源码可看。
 */
export type FileKind = 'text' | 'markdown' | 'html' | 'svg' | 'image' | 'pdf' | 'video' | 'audio'

// ⚠️ **这是唯一一张表** —— 电脑端 editor/index.tsx 原来自己留着 `IMAGE_PATH_RE` /
// `MARKDOWN_PATH_RE` / `HTML_PATH_RE` 三条同义的正则,2026-08-19 起那边改成直接调
// `fileKind()`。别再往那边抄一份:同一个文件在两块屏上开出不同的视图,没人会当成 bug 报,
// 只会觉得"手机上就是差点意思"。
const IMAGE_RE = /\.(png|jpe?g|gif|webp|ico|bmp|avif)$/i
const MARKDOWN_RE = /\.(md|markdown)$/i
// 故意不含模板方言(.vue/.hbs/.ejs):那些丢进 iframe 只会显示成一堆没展开的模板语法。
const HTML_RE = /\.x?html?$/i
// 音视频:**只列 Chromium 真解得开的**。判据不是"这个后缀常见",是官方 Electron 构建带的那套
// 解码器 —— 列进来而实际解不开,表现是一个长着播放器、按下去纹丝不动的空壳,比老老实实说
// 「这个格式看不了,用默认应用打开」糟得多。故意在外面的三类:
//  · `.mov`(video/quicktime):容器和 mp4 同源(ISO-BMFF),报成 video/mp4 **多半**能播,
//    但 Chromium 从不承诺 —— 手上没有 .mov 素材实测(这台机器没有 ffmpeg,系统里也没有样片),
//    没实测过的就不进表;
//  · `.ogv`(Theora):Chromium 已经把 Theora 解码器移除了;
//  · `.mkv` / `.avi` / `.wmv`:压根没有解复用器。
const VIDEO_RE = /\.(mp4|m4v|webm)$/i
const AUDIO_RE = /\.(mp3|m4a|aac|wav|flac|ogg|opus)$/i

export function fileKind(path: string): FileKind {
  if (IMAGE_RE.test(path)) return 'image'
  if (/\.svg$/i.test(path)) return 'svg'
  if (/\.pdf$/i.test(path)) return 'pdf'
  if (VIDEO_RE.test(path)) return 'video'
  if (AUDIO_RE.test(path)) return 'audio'
  if (MARKDOWN_RE.test(path)) return 'markdown'
  if (HTML_RE.test(path)) return 'html'
  return 'text'
}

/**
 * 要不要**一张预览票**才看得到(= 手机得原样拿到这个文件的字节,走 `/preview/` 那条路)。
 *
 * markdown 不在里面:它的正文本来就是文本,`files.open` 拿回来在手机上渲染就行,没必要
 * 多开一条没有 Authorization 的路。这也是这张表存在的意义 —— `preview.grant` 的闸门就是它,
 * 放宽一个后缀等于多开一条**凭 URL 就能读**的口子,得有地方逐个点头。
 */
export function needsPreviewTicket(kind: FileKind): boolean {
  // 刻意**逐个列**而不是写成 `kind !== 'text' && kind !== 'markdown'`:后者是"以后新加的 kind
  // 默认放行",而这张表正是那个该有人点头的地方。
  return (
    kind === 'html' ||
    kind === 'svg' ||
    kind === 'image' ||
    kind === 'pdf' ||
    kind === 'video' ||
    kind === 'audio'
  )
}

/**
 * 是不是一张**分隔符表格**(csv / tsv)—— 电脑端的编辑器据此多给一档「表格」视图。
 *
 * ⚠️ 刻意**不是**一个新的 `FileKind`:那个联合类型是**线上协议**的一部分(`FileOpenReply.kind`),
 *    iOS 那边是一个严格的 `String` Codable enum(`ios/Selena/Generated/Proto.swift` 的
 *    `FileKind`)—— 多出一个它不认识的 `"csv"`,整条回包解码失败,表现是手机上**任何**一个
 *    csv 都打不开,比现在"当文本看"还差。手机端本来也不画表格,csv 对它们就是 `text`。
 *    后缀表仍然住在这个文件里,理由同上面那条「唯一一张表」。
 */
export function isCsvPath(path: string): boolean {
  return /\.(csv|tsv)$/i.test(path)
}

/** 有没有源码可看(决定「源码」页签在不在)。图片 / PDF / 音视频没有。 */
export function hasSource(kind: FileKind): boolean {
  return kind === 'text' || kind === 'markdown' || kind === 'html' || kind === 'svg'
}

/** 有没有「渲染出来的样子」可看(决定「预览」页签在不在)。 */
export function hasPreview(kind: FileKind): boolean {
  return kind !== 'text'
}
