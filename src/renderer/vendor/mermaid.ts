// vendor 预构建的入口之一 —— 见 `scripts/vendor-renderer.mjs` 的文件头。
//
// 这个文件**不进 renderer 的 bundle**(index.html 够不到它),它是另一趟独立 vite 构建的入口。
// 里面只有一句 re-export:这一趟构建要把 mermaid 整棵(连它拖进来的 d3、dagre、khroma…)
// 打成 `out/renderer/vendor/mermaid.js`,renderer 自己那趟就不必再解析这 1500 个模块。
//
// ⚠️ 导出形状必须和 `import('mermaid')` 一样 —— `src/shared/mermaid.ts:144` 取的是 `.default`。
//    这里只导出 default,因为全仓只有那一处在运行期用 mermaid(`grep -rn "'mermaid'" src/`,
//    其余都是 `typeof import('mermaid')` 的类型位置和单测的 `vi.mock`)。
//    哪天有人开始用具名导出,症状是构建期 rollup 报 `"X" is not exported by …`,红在这儿,
//    不会漏到运行期 —— 这是有意选的失败形态。
export { default } from 'mermaid'
