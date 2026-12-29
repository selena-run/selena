import { describe, expect, it } from 'vitest'
import { coerceLines } from './line-log'

describe('coerceLines', () => {
  // ★ 2026-11-24:状态行背后的原始报错随手机行落盘。漏读的话写进了盘、重开会话就静默没了 ——
  //   而手机上的报错多半是事后才看的(那次 403 拦截就是凌晨事后翻到的)。
  it('note 的 detail 读回来;别的行上的 detail、空白的 detail 不认', () => {
    const raw = "assistant error=invalid_request raw=API Error: Request blocked before it reached Anthropic's API (HTTP 403)"
    expect(
      coerceLines(
        [
          { who: 'note', text: '断了', detail: raw },
          { who: 'note', text: '一句', detail: '  ' },
          { who: 'her', text: '正文', detail: raw },
          { who: 'note', text: '野值', detail: 42 }
        ],
        100
      )
    ).toEqual([
      { who: 'note', text: '断了', detail: raw },
      { who: 'note', text: '一句' },
      { who: 'her', text: '正文' },
      { who: 'note', text: '野值' }
    ])
  })
})
