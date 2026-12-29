// monaco-editor 0.56 的 basic-languages 语法文件只有 .js 没有 .d.ts(同目录只有 register.d.ts)。
// monaco.ts 要直接 import 它们来克隆语法(见 monaco-func-tokens.ts),这里给最小的形状。
declare module 'monaco-editor/languages/definitions/typescript/typescript' {
  export const language: { tokenizer: Record<string, unknown[]>; [k: string]: unknown }
  export const conf: unknown
}
declare module 'monaco-editor/languages/definitions/javascript/javascript' {
  export const language: { tokenizer: Record<string, unknown[]>; [k: string]: unknown }
  export const conf: unknown
}
