// 待发草稿交给谁发:带 owner 的只认那个插件,不带的交内置的(没有内置的、恰好一个插件发送者时交它)。
// 发送这一步是「全应用唯一真正发出去的地方」,错交给别人 = 以用户的名义在别处说话。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReplyDraft } from '../shared/butler'

const drafts = new Map<string, ReplyDraft>()
const removed: Array<[string, string, string | undefined]> = []
const notices: Array<Record<string, unknown>> = []
vi.mock('./butler', () => ({
  MAX_REPLY_LEN: 2000,
  getReplyDraft: (id: unknown) => drafts.get(String(id)) ?? null,
  removeReplyDraft: (id: string, reason: string, text?: string) => {
    removed.push([id, reason, text])
    drafts.delete(id)
    return { ok: true }
  }
}))
vi.mock('./notify-event', () => ({ notifyEvent: (n: Record<string, unknown>) => void notices.push(n) }))

const { CORE_DRAFT_OWNER, draftSenderFor, draftsVisibleTo, ownerlessDraftOwner, registerDraftSender, resetDraftSendersForTest, sendReplyDraft } = await import('./reply-draft-senders')

const D = (id: string, owner?: string, extra: Partial<ReplyDraft> = {}): ReplyDraft => ({
  id,
  chatId: '',
  messageId: `m-${id}`,
  chatName: '张三',
  quote: '',
  text: '原稿',
  createdAt: '2026-12-20T10:00:00.000Z',
  ...(owner ? { owner } : {}),
  ...extra
})
const ok = vi.fn(async () => ({ ok: true as const }))

beforeEach(() => {
  resetDraftSendersForTest()
  drafts.clear()
  removed.length = 0
  notices.length = 0
  ok.mockClear()
})

describe('谁来发', () => {
  it('★ 带 owner:只认那个;那个没在 ⇒ 没人发(绝不换内置 / 别的插件代发)', () => {
    registerDraftSender(CORE_DRAFT_OWNER, '内置', ok)
    registerDraftSender('pb', '乙', ok)
    expect(draftSenderFor({ owner: 'pb' })?.name).toBe('乙')
    expect(draftSenderFor({ owner: 'pa' })).toBeNull()
  })

  it('★ 不带 owner:内置在就内置;内置不在、恰好一个插件 ⇒ 它;两个插件 ⇒ 不猜', () => {
    const offCore = registerDraftSender(CORE_DRAFT_OWNER, '内置', ok)
    registerDraftSender('pa', '甲', ok)
    expect(draftSenderFor({})?.name).toBe('内置')
    offCore()
    expect(draftSenderFor({})?.name).toBe('甲')
    expect(ownerlessDraftOwner()).toBe('pa')
    registerDraftSender('pb', '乙', ok)
    expect(draftSenderFor({})).toBeNull()
    expect(ownerlessDraftOwner()).toBeNull()
  })

  it('注销只撤自己那一份(同 owner 后登记的顶掉先登记的,旧的注销函数不误伤新的)', () => {
    const off1 = registerDraftSender('pa', '旧', ok)
    registerDraftSender('pa', '新', ok)
    off1()
    expect(draftSenderFor({ owner: 'pa' })?.name).toBe('新')
  })

  it('★ 看得见哪几条:自己的 + 归自己发的旧草稿;内置在时旧草稿谁也看不见', () => {
    const all = [D('a', 'pa'), D('b', 'pb'), D('c')]
    registerDraftSender('pa', '甲', ok)
    expect(draftsVisibleTo('pa', all).map((d) => d.id)).toEqual(['a', 'c'])
    registerDraftSender('pb', '乙', ok)
    expect(draftsVisibleTo('pa', all).map((d) => d.id)).toEqual(['a'])
    expect(draftsVisibleTo('pb', all).map((d) => d.id)).toEqual(['b'])
  })
})

describe('sendReplyDraft', () => {
  it('★ 发给 owner 的发送者,带面板里的正文;成功后草稿记成 sent、回执点名去处 + 附言', async () => {
    const send = vi.fn(async () => ({ ok: true as const, where: '项目群', hint: '可以撤回。' }))
    registerDraftSender('pa', '甲', send)
    registerDraftSender(CORE_DRAFT_OWNER, '内置', ok)
    drafts.set('r1', D('r1', 'pa'))
    await expect(sendReplyDraft('r1', '  改过的  ')).resolves.toEqual({ ok: true, message: '已发到「项目群」。' })
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ id: 'r1' }), '改过的')
    expect(ok).not.toHaveBeenCalled()
    expect(removed).toEqual([['r1', 'sent', '改过的']])
    expect(notices).toEqual([expect.objectContaining({ key: 'reply-sent:r1', body: '已经以你的名义回到「项目群」了。可以撤回。', banner: false, level: 'info' })])
  })

  it('没给 where 用草稿上的名字;名字也没有用发送者名', async () => {
    registerDraftSender('pa', '甲', ok)
    drafts.set('r1', D('r1', 'pa'))
    drafts.set('r2', D('r2', 'pa', { chatName: '' }))
    await expect(sendReplyDraft('r1', undefined)).resolves.toEqual({ ok: true, message: '已发到「张三」。' })
    await expect(sendReplyDraft('r2', undefined)).resolves.toEqual({ ok: true, message: '已发到甲。' })
  })

  it('★ 没发成 / 抛错 / owner 没在运行:草稿留着,不回执', async () => {
    drafts.set('r1', D('r1', 'pa'))
    await expect(sendReplyDraft('r1', 'x')).resolves.toEqual({ ok: false, message: expect.stringContaining('pa') })
    registerDraftSender('pa', '甲', async () => ({ ok: false as const, error: '对方已退群' }))
    await expect(sendReplyDraft('r1', 'x')).resolves.toEqual({ ok: false, message: '没发出去:对方已退群' })
    registerDraftSender('pa', '甲', async () => {
      throw new Error('宿主没了')
    })
    await expect(sendReplyDraft('r1', 'x')).resolves.toEqual({ ok: false, message: '没发出去:宿主没了' })
    expect(removed).toEqual([])
    expect(notices).toEqual([])
  })

  it('草稿不在 / 正文空:不调发送者', async () => {
    registerDraftSender('pa', '甲', ok)
    drafts.set('r1', D('r1', 'pa'))
    await expect(sendReplyDraft('nope', 'x')).resolves.toMatchObject({ ok: false })
    await expect(sendReplyDraft('r1', '   ')).resolves.toMatchObject({ ok: false, message: expect.stringContaining('空') })
    expect(ok).not.toHaveBeenCalled()
  })
})
