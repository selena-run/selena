import { describe, expect, it, vi } from 'vitest'
import { secretTools, type SecretToolsCtx } from './secrets'

type Handler = (args: { name: string; purpose: string }, extra: unknown) => Promise<{ content: Array<{ text: string }> }>

function setup(over: Partial<SecretToolsCtx> = {}) {
  const have = new Set<string>()
  const ctx: SecretToolsCtx = {
    has: (n) => have.has(n),
    activateRemembered: () => false,
    request: vi.fn(async () => 'provided' as const),
    ...over
  }
  const t = secretTools(ctx)[0] as unknown as { name: string; handler: Handler }
  const call = async (name: string, purpose = '推送') => (await t.handler({ name, purpose }, {})).content[0].text
  return { ctx, have, t, call }
}

describe('request_secret', () => {
  it('工具名就是 request_secret(canUseTool 的快速放行认的是这个名字)', () => {
    expect(setup().t.name).toBe('request_secret')
  })

  it('弹卡,用户给了 → 回包只有名字和用法,没有值', async () => {
    const { ctx, call } = setup()
    const text = await call('gh-token')
    expect(ctx.request).toHaveBeenCalledWith('GH_TOKEN', '推送')
    expect(text).toContain('"$SELENA_SECRET_GH_TOKEN"')
    expect(text).toContain('{{secret:GH_TOKEN}}')
  })

  it('shellOnly(Codex):不教 {{secret:X}},教 shell 重定向;sudo 说要申请提权', async () => {
    const { t, call } = setup({ shellOnly: true })
    const text = await call('gh-token')
    expect(text).toContain('"$SELENA_SECRET_GH_TOKEN"')
    expect(text).not.toContain('{{secret:')
    expect(text).toContain('重定向')
    expect((t as unknown as { description: string }).description).toContain('沙箱外')
    expect((setup().t as unknown as { description: string }).description).not.toContain('沙箱外')
  })

  it('已有的不再弹卡;记住的直接启用', async () => {
    const a = setup()
    a.have.add('X')
    expect(await a.call('X')).toContain('已经提供过')
    expect(a.ctx.request).not.toHaveBeenCalled()
    const b = setup({ activateRemembered: (n) => n === 'KEPT' })
    expect(await b.call('kept')).toContain('之前存过')
    expect(b.ctx.request).not.toHaveBeenCalled()
  })

  it('取消 → 明确告诉模型别换路子索要', async () => {
    const { call } = setup({ request: async () => 'cancelled' })
    expect(await call('X')).toContain('不要换别的方式索要')
  })

  it('非法名字和保留名不弹卡', async () => {
    const { ctx, call } = setup()
    expect(await call('9bad')).toContain('名字不合法')
    expect(await call('sock')).toContain('名字不合法')
    expect(ctx.request).not.toHaveBeenCalled()
  })
})
