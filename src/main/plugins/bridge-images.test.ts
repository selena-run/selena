// 插件交来的图:llm.ask 的 images、工具结果里的 image 块。规范化本身在 model-image.test.ts;这里钉桥这一层的规矩
// (几张封顶、坏一张整次拒 / 换成一句原因、base64 解开交给核心的 prepareImage)。
import { describe, expect, it } from 'vitest'
import { connect, setup, T } from './__fixtures__/bridge-kit'
import { LLM_IMAGES_MAX, PLUGIN_IMAGE_RAW_MAX, TOOL_RESULT_IMAGES_MAX } from './bridge'

const b64 = (s: string): string => Buffer.from(s, 'latin1').toString('base64')

describe('llm.ask 带图', () => {
  it('图按顺序解开交给 prepareImage,规范化后的结果交给 ask', async () => {
    const { run, deps } = setup({ p: ['llm.ask'] })
    await run('p', 'llm.ask', { prompt: '看图', images: [{ data: b64('img-1') }, { data: b64('img-2') }] })
    expect(deps.prepareImage.mock.calls.map(([buf]) => buf.toString('latin1'))).toEqual(['img-1', 'img-2'])
    expect(deps.ask).toHaveBeenLastCalledWith('plugin', '看图', 60_000, [
      { mediaType: 'image/png', base64: b64('img-1'), bytes: 5 },
      { mediaType: 'image/png', base64: b64('img-2'), bytes: 5 }
    ])
  })

  it('★ 坏一张整次拒,错误里点名第几张;模型没被问', async () => {
    const { run, deps } = setup({ p: ['llm.ask'] })
    await expect(run('p', 'llm.ask', { prompt: 'x', images: [{ data: b64('ok') }, { data: b64('BAD!') }] })).rejects.toThrow('第 2 张图解不开')
    expect(deps.ask).not.toHaveBeenCalled()
  })

  it('张数 / 形状 / 大小的闸', async () => {
    const { run, deps } = setup({ p: ['llm.ask'] })
    const many = Array.from({ length: LLM_IMAGES_MAX + 1 }, () => ({ data: b64('x') }))
    await expect(run('p', 'llm.ask', { prompt: 'x', images: many })).rejects.toThrow(`最多 ${LLM_IMAGES_MAX} 张`)
    await expect(run('p', 'llm.ask', { prompt: 'x', images: 'nope' })).rejects.toThrow('要是数组')
    await expect(run('p', 'llm.ask', { prompt: 'x', images: [{}] })).rejects.toThrow('第 1 张图没有 data')
    const huge = 'A'.repeat(Math.ceil((PLUGIN_IMAGE_RAW_MAX * 4) / 3) + 8)
    await expect(run('p', 'llm.ask', { prompt: 'x', images: [{ data: huge }] })).rejects.toThrow('太大')
    expect(deps.prepareImage).not.toHaveBeenCalled()
    expect(deps.ask).not.toHaveBeenCalled()
  })
})

describe('插件工具结果带图(真 MCP Client 走一趟)', () => {
  async function callWith(content: unknown[]) {
    const kit = setup()
    await kit.run('p', 'tools.register', { tools: [T('r', { class: 'read' })] })
    kit.deps.call.mockResolvedValueOnce({ content })
    const c = await connect(kit.reg.get('p')!, false)
    return { r: await c.callTool({ name: 'r', arguments: {} }), ...kit }
  }

  it('image 块规范化成 MCP 的 {data, mimeType};坏的换成一句原因;文字原样、顺序不变', async () => {
    const { r } = await callWith([
      { type: 'text', text: '两张图:' },
      { type: 'image', data: b64('good') },
      { type: 'image', data: b64('BAD') }
    ])
    expect(r.content).toEqual([
      { type: 'text', text: '两张图:' },
      { type: 'image', data: b64('good'), mimeType: 'image/png' },
      { type: 'text', text: '[第 2 张图没带上:解不开]' }
    ])
  })

  it('超过上限的图换成说明;认不出的块丢掉并记一次日志', async () => {
    const imgs = Array.from({ length: TOOL_RESULT_IMAGES_MAX + 1 }, (_, i) => ({ type: 'image', data: b64(`i${i}`) }))
    const { r, deps } = await callWith([...imgs, { type: 'resource', uri: 'file:///etc/passwd' }])
    const content = r.content as Array<{ type: string; text?: string }>
    expect(content.filter((b) => b.type === 'image')).toHaveLength(TOOL_RESULT_IMAGES_MAX)
    expect(content.at(-1)).toEqual({ type: 'text', text: `[第 ${TOOL_RESULT_IMAGES_MAX + 1} 张图没带上:一次结果最多 ${TOOL_RESULT_IMAGES_MAX} 张]` })
    expect(content.some((b) => b.type === 'resource')).toBe(false)
    expect(deps.log).toHaveBeenCalledWith('p', 'warn', expect.stringContaining('丢了 1 个认不出的内容块'))
  })
})
