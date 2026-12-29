// ASCII 框图 → SVG。**真正跑 svgbob 的地方**,在主进程。
//
// ━━ 为什么在主进程而不是渲染层 ━━
//
// 引擎是一个 458 KB 的 wasm(`svgbob-wasm@1.0.0`,Rust 版 svgbob 编出来的)。它放哪儿有三个
// 候选,主进程是唯一三条都过的:
//  ① **渲染层塞不进去。** 打包版的 renderer 走 `file://`,那里 `fetch()` 被 Chromium 无条件
//     禁掉(`?url` 拿到的路径取不了),而严格 CSP 的 `connect-src 'self'` 也不认 `data:`。
//     剩下的只有「把 wasm base64 进源码」—— 611 KB 的字符串进 git,还得自己写解码,不值。
//  ② **手机端永远带不动它。** 手机那份的冷启动闸只有 164 kB(mobile/src/boundary.test.ts),
//     458 KB 的 wasm 一个人就把它撑爆五倍。而「同一条回话在两块屏上必须是同一张图」
//     (shared/mermaid.ts 文件头那条)—— 唯一能同时满足的做法就是**渲染只有一份、在主进程**,
//     电脑端走 IPC、手机端将来走 HTTP,两边拿到同一串 SVG。
//     ⇒ 这跟 mermaid 是**反过来**的:mermaid 必须在渲染层(它要真 DOM 量文字宽度),
//        svgbob 是纯字符串→字符串的纯函数,放哪儿都行,于是放在唯一能共享的那一端。
//  ③ 主进程是 Node,`readFileSync` 直接从 node_modules 读那个 .wasm —— 二进制不进 git、
//     版本由 npm 钉住、许可证跟着包走,零构建机关。
//
// ━━ 为什么把它自己的 <style> 扔掉 ━━
//
// `svgbob-wasm@1.0.0` 吐的 CSS 选择器**没有前缀**(`line, path, circle, rect, polygon {…}`、
// `text {…}`)。那是 upstream #100/#110,0.7.6 才修成 `.svgbob line`。内联到页面里就是一颗雷:
// 它会把**整页所有 SVG** 描黑,首当其冲是旁边的 mermaid 图。
// 所以这里整段删掉,只在根 `<svg>` 上留一个 `class="svgbob"`,配色由 styles.css 里
// `.md-svgbob` 那一段负责。顺带白捡两件事:
//   · **切主题不用重画** —— 颜色全是 CSS 变量,`currentColor` 跟着走。mermaid 做不到这一点
//     (它的配色是烤进 SVG 的,所以那边的缓存键里得带主题、换主题得重渲染)。
//   · 每张图省 1.4 KB。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import { inspect, SVGBOB_WASM_1_0, type Quirks } from '../shared/svgbob-normalize'
import { shapeSvg, tagOf, type SvgbobResult } from '../shared/svgbob-shape'

// `shapeSvg`/`unglueCjk`/`Seg`/`SvgbobResult` 的实现搬去了 `../shared/svgbob-shape.ts`
// (iOS 端要在 WKWebView 里跑同一套收拾逻辑,见那个文件头的说明)。这里继续 re-export,
// `src/main/svgbob.test.ts` 的 29 条回归基线因此不用改一行 import。
export { shapeSvg, unglueCjk, type Seg, type SvgbobResult } from '../shared/svgbob-shape'

// ── 找那个 .wasm ──────────────────────────────────────────────────────────

/** 包内 .wasm 相对 node_modules 的位置。换包/升级版本时只有这一处要改。 */
const WASM_REL = join('node_modules', 'svgbob-wasm', 'svgbob_wasm_bg.wasm')

/**
 * 按优先级列出 .wasm 可能在的位置。**纯函数**,单测钉住打包后的落点。
 *
 * `asar: false`(electron-builder.yml 的取舍①)所以 node_modules 是磁盘上的真实目录:
 *   · dev:`app.getAppPath()` = 仓库根 ⇒ `<repo>/node_modules/…`
 *   · 打包:`app.getAppPath()` = `Selena.app/Contents/Resources/app` ⇒ 同一条相对路径
 * 两边同形,所以其实只有一条候选;`resourcesPath` 那条是兜底 —— 万一哪天 asar 开了,
 * builder 会把它解到 `Contents/Resources/app.asar.unpacked/`,那时至少报错里能看出差在哪。
 */
export function wasmSearchPaths(opts: { appPath: string; resourcesPath: string }): string[] {
  return [join(opts.appPath, WASM_REL), join(opts.resourcesPath, 'app.asar.unpacked', WASM_REL)]
}

// ── wasm 胶水 ─────────────────────────────────────────────────────────────

/** `svgbob_wasm_bg.wasm` 导出的那几个东西。wasm-bindgen 的标准形状。 */
type Exports = {
  memory: WebAssembly.Memory
  render: (retptr: number, ptr: number, len: number) => void
  __wbindgen_malloc: (n: number) => number
  __wbindgen_free: (ptr: number, len: number) => void
  __wbindgen_add_to_stack_pointer: (d: number) => number
}

let engine: Exports | null = null
let loadErr = ''

/**
 * 头一次画图时才把 wasm 编出来(同步、约 20 ms)。之后常驻。
 *
 * 手写胶水而不是用包里那 103 行 `svgbob_wasm_bg.js`:那份是 wasm-bindgen 生成的,
 * 头一行 `import * as wasm from './svgbob_wasm_bg.wasm'` 是 **bundler target** 的写法,
 * Node 加载不了,得改;里面还有一半是给浏览器的 `module.require('util')` 兜底和一条
 * 用不上的 `realloc` 快路径。这个模块的真实 ABI 只有「传一个字符串、拿一个字符串」,
 * 照着写反而短、可读、没有要维护的第三方生成代码。
 *
 * ⚠️ 这个 wasm **零 import**(核对过:`WebAssembly.Module.imports()` 是空的),
 *    所以 `new Instance(mod, {})` 里那个空对象是真的空,不是省略了什么。
 */
function getEngine(): Exports | null {
  if (engine || loadErr) return engine
  // `?? ''` 不是防御性冗余:`process.resourcesPath` 只有 Electron 注入,vitest 里跑同一份
  // 代码时它是 undefined,而 `join(undefined, …)` 会**抛** —— 那会当场推翻这个模块
  // 「永不抛」的承诺,而且是在单测里才炸、生产里看不出来的那种。
  const tried = wasmSearchPaths({
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath ?? ''
  })
  for (const p of tried) {
    try {
      const buf = readFileSync(p)
      engine = new WebAssembly.Instance(new WebAssembly.Module(buf), {}).exports as unknown as Exports
      return engine
    } catch {
      /* 下一条 */
    }
  }
  // 找过的路径连同修法一起说出来 —— 赌对一个位置没用,能自己诊断才有用(照 colima-node.ts)。
  loadErr = `找不到 svgbob 的 wasm。找过:\n  ${tried.join('\n  ')}\n跑一次 npm i;若这是装好的 Selena.app,说明打包时把 node_modules/svgbob-wasm 排掉了(见 electron-builder.yml 的 files)。`
  return null
}

/**
 * 调一次 `render(ascii) -> String`。
 *
 * ⚠️ **每次访问内存都得重新取 `memory.buffer`。** wasm 侧的 `malloc`/`render` 都可能触发
 *    内存增长,一旦增长,之前拿到的 `ArrayBuffer` 会被 detach —— 复用它读出来的不是脏数据,
 *    是直接抛 `TypeError: Cannot perform Construct on a detached ArrayBuffer`。
 *    生成的胶水靠 `cachegetUint8Memory0` 每次比对 `.buffer !== ` 来处理这件事;这里图省事,
 *    每次都新建视图(一张图就三次,成本可以忽略)。
 */
function callRender(w: Exports, ascii: string): string {
  const bytes = new TextEncoder().encode(ascii)
  const ptr = w.__wbindgen_malloc(bytes.length)
  new Uint8Array(w.memory.buffer).set(bytes, ptr)
  // 返回的是 (ptr,len) 一对 i32,wasm-bindgen 用「栈上腾 16 字节」的约定传出来。
  const ret = w.__wbindgen_add_to_stack_pointer(-16)
  // 入参那块**不用自己 free**:Rust 那边签名是 `render(ascii: String)`,取的是所有权,函数
  // 返回时自己 drop 了。多 free 一次是 double free。
  w.render(ret, ptr, bytes.length)
  const i32 = new Int32Array(w.memory.buffer)
  const out = i32[ret / 4]
  const len = i32[ret / 4 + 1]
  const svg = new TextDecoder().decode(new Uint8Array(w.memory.buffer).slice(out, out + len))
  w.__wbindgen_add_to_stack_pointer(16)
  w.__wbindgen_free(out, len)
  return svg
}

// ── 对外 ──────────────────────────────────────────────────────────────────

/**
 * 一段 ASCII → 一张 SVG。**永不抛。**
 *
 * 先过 `inspect()`(宽度归一化 + 那四条「画不了」的判据),它说不行就直接给 skip ——
 * 画一张裂开的图比原样显示这段 ASCII 更坏,那时读者既看不懂图、也看不出是渲染坏了。
 *
 * @param quirks 入口和出口**必须是同一个** —— `inspect` 按它改源码、`shapeSvg` 按它改 SVG,
 *   两头配了不同的后端,症状是图看起来「差不多但哪儿都不太对」。所以这里只有一个参数。
 */
export function renderSvgbob(src: string, quirks: Quirks = SVGBOB_WASM_1_0): SvgbobResult {
  const v = inspect(src, quirks)
  if (!v.ok) return { skip: v.reason }
  const w = getEngine()
  if (!w) return { skip: loadErr }
  try {
    return { svg: shapeSvg(callRender(w, v.text), tagOf(v.text), quirks, v.text) }
  } catch (e) {
    // 引擎里 panic 会变成 JS 异常(wasm 的 unreachable)。整个渲染管线是**装饰性**的,
    // 它挂掉只该让这一张图退回代码块,不能把这条消息或整个面板带走。
    return { skip: 'svgbob 引擎出错:' + (e instanceof Error ? e.message : String(e)) }
  }
}
