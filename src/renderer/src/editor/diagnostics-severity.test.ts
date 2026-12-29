// @vitest-environment jsdom
//
// diagnostics.ts 里 `MARKER_SEVERITY` 那张写死的四个数,和**真的** `monaco.MarkerSeverity` 逐个对上。
//
// ⚠️ **这个文件刻意不走 `vi.mock('../monaco')`**(monaco-lsp.test.ts 那条路)。理由:
//    被测的断言就是"我手抄的四个数 = Monaco 真实的四个数"。把 monaco 换成替身,替身里的
//    `MarkerSeverity` 是我们自己写的 —— 抄的时候抄错了,替身会照着同一个错抄一遍,断言
//    恒绿,闸形同虚设。这个仓库为"被 mock 的那层骗了全绿"付过代价(见 diagnostics.ts 文件头)。
//    所以这里直接 import 真的枚举;diagnostics.ts 自己不 import monaco,正是为了让这件事成立。
//
// import 路径是 `monaco-editor/editor/editor.api`:monaco 0.56 重排过 ESM 路径并开了 `exports`
// 限制,老的 `monaco-editor/esm/vs/...` 解析不到(见 src/renderer/src/monaco.ts 顶注)。
// 只取 editor.api 这个子模块(不带 features/register.all 和各语言),够拿到枚举、也比全量 import 快得多。

import { describe, it, expect } from 'vitest'
import { MarkerSeverity } from 'monaco-editor/editor/editor.api'
import { LSP_SEVERITY, type LspSeverity } from '../../../shared/lsp'
import { MARKER_SEVERITY } from './diagnostics'

describe('MARKER_SEVERITY —— 对真 monaco.MarkerSeverity', () => {
  // 分辨力:四条各自单独成例。表里任何一格抄错(比如把 warning 写成 2、info 写成 4),
  // 只会红对应那一条,失败信息直接指出是哪一档;合成一条的话只会告诉你"有一格不对"。
  it('error → MarkerSeverity.Error', () => {
    expect(MARKER_SEVERITY.error).toBe(MarkerSeverity.Error)
  })

  it('warning → MarkerSeverity.Warning', () => {
    expect(MARKER_SEVERITY.warning).toBe(MarkerSeverity.Warning)
  })

  it('info → MarkerSeverity.Info', () => {
    expect(MARKER_SEVERITY.info).toBe(MarkerSeverity.Info)
  })

  it('hint → MarkerSeverity.Hint', () => {
    expect(MARKER_SEVERITY.hint).toBe(MarkerSeverity.Hint)
  })

  // 分辨力:上面四条只证明"表 = Monaco 现在的值"。这一条独立钉**方向**,用的是 LSP 真实的数字
  // (shared/lsp.ts 的 LSP_SEVERITY,下标即 LSP DiagnosticSeverity:1=Error…4=Hint):
  // LSP 里 error 最小,Monaco 里 error 最大。有人把表"顺手"改成 LSP 的 1/2/3/4 填法,
  // 再碰巧让上面四条因 Monaco 枚举变动而一并变绿时,这条仍会因"序没有反过来"而红。
  it('两套数方向相反:LSP 的 error 最小(1),Monaco 的 error 最大(8)', () => {
    const lsp = (s: LspSeverity): number => LSP_SEVERITY.lastIndexOf(s) // error 有两格(0 是占位),取 1
    expect(lsp('error')).toBe(1)
    expect(lsp('hint')).toBe(4)
    expect(MarkerSeverity.Error).toBe(8)
    expect(MarkerSeverity.Hint).toBe(1)
    // LSP 序:error < warning < info < hint;Monaco 序(以及我们的表)正好反过来。
    const order: LspSeverity[] = ['error', 'warning', 'info', 'hint']
    for (let i = 0; i < order.length - 1; i++) {
      const a = order[i]!
      const b = order[i + 1]!
      expect(lsp(a)).toBeLessThan(lsp(b))
      expect(MARKER_SEVERITY[a]).toBeGreaterThan(MARKER_SEVERITY[b])
    }
  })
})
