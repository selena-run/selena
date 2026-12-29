// 插件的待发草稿(`drafts` 能力):起草 / 列 / 盖「已回过」/ 登记发送者。草稿表本身在 butler.ts,
// 「旧草稿归谁、谁来发」在 reply-draft-senders.test.ts;这里钉桥这一层(字段换名、按插件隔开、
// 发送者交回插件、插件停了撤掉)。
import { describe, expect, it } from 'vitest'
import { setup } from './__fixtures__/bridge-kit'
import { CALL_DRAFT_SEND, DRAFT_SEND_TIMEOUT_MS } from './protocol'
import { DRAFT_IDS_MAX } from './bridge'

describe('drafts', () => {
  it('add:ref/to/thread/quote 换成核心的字段名,owner 是插件 id;回 id', async () => {
    const { run, deps } = setup({ p: ['drafts'] })
    await expect(run('p', 'drafts.add', { ref: ' m-1 ', text: '好的', to: '张三', thread: 'c-9', quote: '张三:在吗' })).resolves.toEqual({ ok: true, id: 'r1' })
    expect(deps.drafts.add).toHaveBeenLastCalledWith('p', { messageId: 'm-1', text: '好的', chatId: 'c-9', chatName: '张三', quote: '张三:在吗' })
  })

  it('add 被核心拒:原因原样回给插件', async () => {
    const { run } = setup({ p: ['drafts'] })
    await expect(run('p', 'drafts.add', { ref: 'm-1', text: '  ' })).resolves.toEqual({ ok: false, error: '目标或正文是空的' })
  })

  it('★ list 只给这个插件的,字段是插件那套名字', async () => {
    const { run } = setup({ p: ['drafts'], q: ['drafts'] })
    await run('p', 'drafts.add', { ref: 'm-1', text: '甲', to: '张三', thread: 'c-1', quote: 'q' })
    await run('q', 'drafts.add', { ref: 'm-2', text: '乙' })
    await expect(run('p', 'drafts.list', {})).resolves.toEqual([
      { id: 'r1', ref: 'm-1', to: '张三', thread: 'c-1', quote: 'q', text: '甲', createdAt: '2026-12-20T10:00:00.000Z' }
    ])
  })

  it('markAnswered:只收字符串 id、封顶 100;owner 交给核心去筛', async () => {
    const { run, deps } = setup({ p: ['drafts'] })
    const ids = Array.from({ length: DRAFT_IDS_MAX + 5 }, (_, i) => `r${i}`)
    await run('p', 'drafts.markAnswered', { ids: [...ids, 3, null] })
    expect(deps.drafts.markAnswered).toHaveBeenLastCalledWith('p', ids.slice(0, DRAFT_IDS_MAX))
    await expect(run('p', 'drafts.markAnswered', { ids: 'r1' })).resolves.toBe(0)
  })

  it('★ onSend:登记到核心的发送者表;按下发送 ⇒ 交回插件(插件那套字段 + 面板里的正文),回执原样带回', async () => {
    const { run, deps, draftSenders, draftStore } = setup({ p: ['drafts'] })
    await run('p', 'drafts.add', { ref: 'm-1', text: '原稿', to: '张三' })
    await run('p', 'drafts.onSend', { on: true })
    expect(deps.drafts.registerSender).toHaveBeenLastCalledWith('p', '清单名-p', expect.any(Function))
    deps.call.mockResolvedValueOnce({ ok: true, where: '项目群', hint: '可以撤回。', extra: 'x' })
    await expect(draftSenders.get('p')!(draftStore[0]!, '改过的')).resolves.toEqual({ ok: true, where: '项目群', hint: '可以撤回。' })
    expect(deps.call).toHaveBeenLastCalledWith(
      'p',
      CALL_DRAFT_SEND,
      { draft: { id: 'r1', ref: 'm-1', to: '张三', thread: '', quote: '', text: '原稿', createdAt: '2026-12-20T10:00:00.000Z' }, text: '改过的' },
      { timeoutMs: DRAFT_SEND_TIMEOUT_MS }
    )
  })

  it('onSend:插件说没发成 ⇒ 原因带回;没说原因 ⇒ 点名插件', async () => {
    const { run, deps, draftSenders, draftStore } = setup({ p: ['drafts'] })
    await run('p', 'drafts.add', { ref: 'm-1', text: '原稿' })
    await run('p', 'drafts.onSend', { on: true })
    deps.call.mockResolvedValueOnce({ ok: false, error: '对方已退群' })
    await expect(draftSenders.get('p')!(draftStore[0]!, 'x')).resolves.toEqual({ ok: false, error: '对方已退群' })
    deps.call.mockResolvedValueOnce(null)
    await expect(draftSenders.get('p')!(draftStore[0]!, 'x')).resolves.toEqual({ ok: false, error: expect.stringContaining('清单名-p') })
  })

  it('★ 插件停了:发送者撤掉;{on:false} 也撤;重复登记不留两份', async () => {
    const { b, run, draftSenders } = setup({ p: ['drafts'] })
    await run('p', 'drafts.onSend', { on: true })
    await run('p', 'drafts.onSend', { on: true })
    expect(draftSenders.size).toBe(1)
    b.down('p')
    expect(draftSenders.size).toBe(0)
    await run('p', 'drafts.onSend', { on: true })
    await run('p', 'drafts.onSend', { on: false })
    expect(draftSenders.size).toBe(0)
  })
})
