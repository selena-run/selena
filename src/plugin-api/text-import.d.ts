// `import text from './x.sh?raw'`:文件原文当字符串打进插件产物(scripts/build-plugins.mjs 的 rawText;
// vitest 原生认同一个写法)。只能引插件自己目录里的文件。
declare module '*?raw' {
  const text: string
  export default text
}

// `import bytes from 'x/y.wasm'`:wasm 原样当 Uint8Array 打进插件产物(build-plugins.mjs 的 binary loader)。
// vitest 不认这个写法 —— 要在单测里跑的模块别直接 import .wasm,把字节从入口传进去。
declare module '*.wasm' {
  const bytes: Uint8Array
  export default bytes
}

// `.ttf` 同理。
declare module '*.ttf' {
  const bytes: Uint8Array
  export default bytes
}
