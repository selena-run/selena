// vendor 入口:monaco。见 `vite.vendor.config.ts` 的文件头。
//
// ⚠️ 外部化的单位是**我们自己那个 barrel**(`../src/monaco.ts`),不是裸的 `monaco-editor`。
//    这一点和 mermaid 那两个入口不一样,理由有两条:
//
//    ① 那个 barrel 对 monaco-editor 有 **25 条 import**,其中绝大多数是**只为副作用**的
//       注册(`import 'monaco-editor/features/register.all'` 一类)。按裸包名外部化的话,
//       每一条都得变成一个独立的 vendor 入口 —— 25 个入口会让 rollup 在它们之间切共享块,
//       而那正是 P3-6 记下的那个 `Cannot read properties of undefined (reading 'serviceIds')`
//       的触发条件(monaco 的 contrib ↔ platform 之间一圈循环引用,拆到两个物理文件就没了
//       初始化顺序保证)。整个 barrel 当一个入口 = **一个 chunk**,比今天的两块还少,
//       是这条路上风险最低的形状。
//    ② 那 4 个 `?worker&inline` 根本没法按包名外部化 —— 它们是 Vite 的查询串语法,
//       必须在同一趟构建里被 Vite 的 worker 插件处理掉。
//
//    代价:`src/renderer/src/monaco.ts` 是**我们的源码**,它变了就要重打一趟 vendor。
//    所以它进了 `scripts/vendor-renderer.mjs` 的 INPUTS。
//
// 导出面必须和 barrel 一致 —— 三个 importer 里 `monaco-views.tsx:4` 要的是
// `import monaco, { monacoLangFor } from '../monaco'`,少一个具名导出就是构建期红。
export { default, monacoLangFor } from '../src/monaco'
