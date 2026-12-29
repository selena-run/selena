// 【一次性探针】入口钩子。配套 _lsp-download-rpc-loader.mjs(真正干活的在那边)。
//
//   node --import ./scripts/_lsp-download-rpc-hook.mjs scripts/_lsp-download-rpc-probe.mjs

import { register } from 'node:module'

register('./_lsp-download-rpc-loader.mjs', import.meta.url)
