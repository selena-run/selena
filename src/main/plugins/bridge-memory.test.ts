// `memory.feedback`:插件只读拿裁决示范。按来源过滤在 memory-view.test.ts(feedbackFromOrigins);
// 这里钉桥这一层 —— 能力名对得上、问的是**调用方自己**的那份。同文件还有 tools.supersede(核心那侧在 mcp-supersede.test.ts)。
import { describe, expect, it } from 'vitest'
import { setup } from './__fixtures__/bridge-kit'

describe('memory.feedbackHints', () => {
  it('★ 挂在 memory.feedback 能力下;按调用方取,回 { text }', async () => {
    const { b, run, deps } = setup({ p: ['memory.feedback'], q: ['memory.feedback'] })
    expect(b.api['memory.feedbackHints']!.cap).toBe('memory.feedback')
    expect(await run('p', 'memory.feedbackHints', { owner: 'q' })).toEqual({ text: '示范给 p' })
    expect(deps.feedbackHints).toHaveBeenLastCalledWith('p')
  })
})

describe('tools.supersede', () => {
  it('★ 挂在 tools 能力下;取代方一律是清单名;只收字符串;插件停了替它撤', async () => {
    const { b, run, deps } = setup({ p: ['tools'] })
    expect(b.api['tools.supersede']!.cap).toBe('tools')
    await run('p', 'tools.supersede', { names: ['lark', 7, 'feishu'], reason: '自带飞书工具', by: '冒充' })
    expect(deps.supersede).toHaveBeenLastCalledWith('p', '清单名-p', ['lark', 'feishu'], '自带飞书工具')
    b.down('p')
    expect(deps.supersede).toHaveBeenLastCalledWith('p', 'p', [], '')
  })

  it('没认领过的插件停了不多发一次', async () => {
    const { b, run, deps } = setup({ p: ['tools'] })
    await run('p', 'tools.supersede', { names: [], reason: '' })
    deps.supersede.mockClear()
    b.down('p')
    expect(deps.supersede).not.toHaveBeenCalled()
  })
})
