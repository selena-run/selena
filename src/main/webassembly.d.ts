// Node 运行时有完整的 WebAssembly 全局,但它的 TS 声明只随 lib.dom 提供 ——
// tsconfig.node.json 把 lib 收窄成纯 ESNext 之后(2026-09-05,为了让「主进程 import 碰 DOM
// 的模块」当场编译红,而不是炸在运行时),WebAssembly 的值声明就没了。这里补一份**只含本仓
// 真用到的成员**的最小声明(svgbob.ts 的手写 wasm 胶水)。别往里加没用到的 API —— 面越大,
// 和哪天真正的官方声明合并时冲突面就越大。
declare namespace WebAssembly {
  class Module {
    constructor(bytes: ArrayBufferView | ArrayBuffer)
  }
  class Instance {
    constructor(module: Module, importObject?: Record<string, unknown>)
    readonly exports: unknown
  }
  interface Memory {
    readonly buffer: ArrayBuffer
  }
}
