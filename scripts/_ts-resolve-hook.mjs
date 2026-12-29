// 【一次性】探针跑产品 TS 的入口钩子。真正干活的在 `_ts-loader-hooks.mjs`(看那份的文件头)。
//
//   node --import ./scripts/_ts-resolve-hook.mjs scripts/_lsp-download-host-probe.mjs
//
// ⚠️ **不要**再加 `--experimental-strip-types`:那条路顶不住产品代码(无后缀 import +
//    TS 参数属性),而且两套机制同时开会互相抢 `.ts` 的加载权。

import { register } from 'node:module'

register('./_ts-loader-hooks.mjs', import.meta.url)
