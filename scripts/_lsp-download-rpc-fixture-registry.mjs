// 【一次性探针夹具】顶替 `src/main/harness/registry.ts` 的 `remoteRpc`。
//
// 配套:scripts/_lsp-download-rpc-loader.mjs 在加载 `remote-fs.ts` 时把它的
// `from './registry'` 重定向到这个文件。`registry.ts` 本体挂着一整条 electron 依赖链
// (projects / permission-core / model-config / harness-store …),裸 node 探针起不了它;
// 而我们要验的是 **remote-fs.ts 自己的 coerce 逻辑**,不是 registry 怎么挑后端 —— 所以
// 顶替的只是「怎么把一条 RPC 送到节点」这一步,`remoteFsTry`/`remoteFs` 往下的代码一行没动。
//
// 真正发请求的方式和 e2e/lsp-node-probe.mjs 的 `rpc()` 一致:POST /rpc + Bearer。
// 端口/令牌从 env 读,由主脚本 `scripts/_lsp-download-rpc-probe.mjs` 注入。

export async function remoteRpc(_id, req, timeoutMs, _opts) {
  const port = process.env.SELENA_LSP_PROBE_PORT
  const token = process.env.SELENA_LSP_PROBE_TOKEN
  if (!port || !token) throw new Error('fixture-registry: 缺 SELENA_LSP_PROBE_PORT / SELENA_LSP_PROBE_TOKEN')
  try {
    const res = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(req),
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (res.status !== 200) return null
    return await res.json()
  } catch {
    return null
  }
}
