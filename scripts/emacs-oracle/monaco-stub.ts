// 产品的 monaco.ts 还带着各语言的后台线程,esbuild 打不进来;这儿只要编辑器本身。
export * as default from 'monaco-editor/editor/editor.api'
