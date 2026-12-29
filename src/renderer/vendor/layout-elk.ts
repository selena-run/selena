// vendor 预构建的入口之二。`src/shared/mermaid.ts` 的 `import('./mermaid-elk')`。
//
// 和 mermaid 放在**同一趟** vendor 构建里,不是分两趟 —— 它们共用 d3/mermaid 内部那些模块,
// 同一趟才会被切成共享 chunk;分两趟等于把共享的那部分打两遍。
//
// 入口是我们自己包的那一层而不是 `@mermaid-js/layout-elk`:它要改 elkjs 的行为,必须和适配层
// 共用同一份 elkjs(见 `src/shared/mermaid-elk.ts` 头注释)。真正的 elkjs(约 1.3MB,源码 7.7MB)
// 仍藏在 `loader` 后面按需取;这一条摘出去,省掉的是 renderer 那趟构建里它的 parse + transform。
export { default } from '../../shared/mermaid-elk'
