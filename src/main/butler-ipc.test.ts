import { describe, it, expect, beforeEach, vi } from 'vitest'

// ─────────────────────────────────────────────────────────────────────────────
// `butler:send-reply` —— **全应用唯一真正把话发出去的地方**。
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么单独测它:这条通道不可逆,而且发出去用的是**用户本人的身份**(同事看到的就是他在说话)。
// 秘书那边压根没有发送工具,所以这里是唯一的出口 —— 出口上的每条判断都值钉死(真正发的那一下
// 由起草方登记的发送者做,见 reply-draft-senders.ts;这里登记一个假的,看 IPC 交给它的是什么):
//   ① 发的是**面板里**那段文字(用户改过就发改后的);② 空的不发;③ 草稿没了不发;
//   ④ 幂等键 = 草稿 id(双击按钮不会在群里刷两条);⑤ **失败绝不删草稿**(不然改了半天的话
//      一次网络抖动就没了,而用户还以为发出去了)。
//
// e2e 那边(R3)只验到渲染层把框里的文字交给了 IPC —— 它桩掉了 handler,所以 main 用不用这段
// 文字是**盖不住的**(变异验证时 R3 假绿,就是这条单测存在的理由)。

/** ipcMain.handle 注册的 handler,按通道名索引。 */
const handlers = new Map<string, (e: unknown, ...args: unknown[]) => unknown>()
vi.mock('electron', () => ({
  ipcMain: {
    handle: (ch: string, fn: (e: unknown, ...args: unknown[]) => unknown) => handlers.set(ch, fn),
    on: () => undefined,
    removeHandler: () => undefined
  },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
  // 建秘书会话那条路(theSession)会广播一条 boundary 事件,顺带落一笔 butler-log ——
  // 之前没人真的走到"建会话成功"这条路才没漏出这个缺口(#13 的 sendToButler 新测试踩到了)。
  app: { getPath: () => '/tmp/selena-butler-ipc-test' }
}))

/** 草稿库(被测代码从这里取草稿、发成功后从这里删)。 */
let draft: Record<string, unknown> | null = null
const removed: unknown[] = []
/** 草稿是**怎么**离开面板的 —— 她下一回合开头会收到这条动态,说反就是另一种谎报。 */
const gone: Array<{ id: unknown; reason: unknown; finalText?: unknown }> = []
const notices: Array<{ title: string; body: string }> = []
vi.mock('./butler', () => ({
  MAX_REPLY_LEN: 2000,
  getReplyDraft: (id: unknown) => (draft && draft.id === id ? draft : null),
  removeReplyDraft: (id: unknown, reason: unknown, finalText?: unknown) => {
    removed.push(id)
    gone.push({ id, reason, finalText })
    return { ok: true }
  },
  getSnapshot: () => ({}),
  setProfile: () => ({}),
  setPersona: () => ({}),
  setPermissions: () => ({}),
  setJobEnabled: () => ({}),
  addProposal: () => ({}),
  acceptProposal: () => ({ ok: true }),
  dismissProposal: () => ({ ok: true }),
  setCalendarOptions: () => ({}),
  setAttentionOptions: () => ({})
}))

vi.mock('./notify-event', () => ({ notifyEvent: (e: { title: string; body: string }) => notices.push({ title: e.title, body: e.body }) }))

/** 真正发出去的那一下(假发送者记下来的)。 */
const sends: Array<{ messageId: string; text: string; key?: string }> = []
let sendResult: DraftSendResult = { ok: true }

/** #13 的闸拦下来时,`theSession()` 不该被真的建起来——靠这个计数证明。 */
let butlerSessionCalls = 0
vi.mock('./butler-session', () => ({
  createButlerSession: () => {
    butlerSessionCalls++
    return { end: () => undefined, reloadSkills: async () => undefined, send: () => undefined, isAlive: () => true, resumeId: () => undefined }
  }
}))
/** #13:网关账号没配模型时的防呆闸。默认没事——只有专门测这条的用例会把它扳成一句话。 */
let gatewayWarn: string | null = null
vi.mock('./model-config', () => ({
  modelUnconfiguredWarning: () => gatewayWarn,
  backgroundTargetFor: () => ({ runtime: 'claude-code', accountId: 'subscription', pinned: false })
}))
vi.mock('./butler-jobs', () => ({ listJobViews: () => [] }))
vi.mock('./butler-briefing', () => ({ getBriefing: async () => ({}) }))
vi.mock('./butler-attention', () => ({
  dismissAllAttention: () => undefined,
  dismissAttention: () => undefined,
  listAttention: () => [],
  muteAttention: () => undefined,
  snoozeAttention: () => undefined,
  noteRendererReady: () => undefined,
  noteAttentionOptionsChanged: () => undefined,
  registerAttentionRunner: () => () => undefined,
  runAttentionAction: async () => ({ ok: true })
}))
vi.mock('./open-with', () => ({ openExternalUrl: () => undefined }))
vi.mock('./images', () => ({ pickImageFile: async () => null }))

import { registerButlerHandlers, sendToButler } from './butler-ipc'
import { registerDraftSender, type DraftSendResult } from './reply-draft-senders'

registerButlerHandlers()
registerDraftSender('pa', '某 IM', async (d, text) => {
  sends.push({ messageId: String(d.messageId), text, key: d.id })
  return sendResult
})

const send = async (id: unknown, text?: unknown): Promise<{ ok: boolean; message: string }> => {
  const fn = handlers.get('butler:send-reply')
  if (!fn) throw new Error('butler:send-reply 没注册')
  return (await fn({}, id, text)) as { ok: boolean; message: string }
}

beforeEach(() => {
  sends.length = 0
  removed.length = 0
  gone.length = 0
  notices.length = 0
  sendResult = { ok: true }
  draft = { id: 'r-1', owner: 'pa', messageId: 'om_abc', chatId: 'oc_1', chatName: '李雪', quote: '李雪:能今天看吗', text: '好的,我下午看。', createdAt: '' }
  butlerSessionCalls = 0
  gatewayWarn = null
})

// 2026-08-31(#13):网关账号 + 「秘书」槽位没配模型 ⇒ 这句话八成会被网关 400,而秘书这边
// 没有"发送失败"的气泡可看。`sendToButler` 该在建会话之前就拦下来。
describe('sendToButler 的网关防呆闸(#13)', () => {
  it('闸说危险 ⇒ 不建秘书会话,只弹一条通知', () => {
    gatewayWarn = '账号「自建网关」的「助理」还没配置模型。'
    sendToButler('你好')
    expect(butlerSessionCalls).toBe(0)
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ title: '助理没法回话', body: gatewayWarn })
  })

  it('闸说没事 ⇒ 照常建会话(默认行为,回归网)', () => {
    gatewayWarn = null
    sendToButler('你好')
    expect(butlerSessionCalls).toBe(1)
    expect(notices).toHaveLength(0)
  })
})

describe('butler:send-reply', () => {
  // 变异守卫:把 handler 改成"发 draft.text",这条立刻红。用户在面板里改了措辞却发出去原稿,
  // 是这个功能最尴尬的失效 —— 他以为自己改过了。
  it('发的是**面板里**那段文字,不是草稿存的那份', async () => {
    const r = await send('r-1', '好的,我下午三点前给你。')
    expect(r.ok).toBe(true)
    expect(sends).toHaveLength(1)
    expect(sends[0].text).toBe('好的,我下午三点前给你。')
  })

  it('没传文字才用草稿存的那份', async () => {
    await send('r-1')
    expect(sends[0].text).toBe('好的,我下午看。')
  })

  it('回复的是原来那条消息,幂等键是草稿 id(双击按钮不会刷出两条)', async () => {
    await send('r-1', '好')
    expect(sends[0].messageId).toBe('om_abc')
    expect(sends[0].key).toBe('r-1')
  })

  it('发成功 → 草稿清掉 + 告诉用户发到哪儿了', async () => {
    const r = await send('r-1', '好')
    expect(removed).toEqual(['r-1'])
    expect(r.message).toContain('李雪')
    expect(notices[0]?.body).toContain('你的名义')
  })

  // 用户 2026-08-03 报的:她过几个回合还说"我起草的回复还在面板里没发"。她只知道自己起草过 ——
  // 发送发生在面板上,一个字都不会回到她的对话里。所以这一下必须记成 'sent',而且要带上**真正
  // 发出去的**那版正文(用户改过措辞的话,她之后接着这条对话说话要按新的来)。
  it('发成功 → 记一条"已发出"的面板动态,带上真正发出去的那版正文', async () => {
    await send('r-1', '好的,我下午三点前给你。')
    expect(gone).toEqual([{ id: 'r-1', reason: 'sent', finalText: '好的,我下午三点前给你。' }])
  })

  it('「不发了」记成 discarded —— 和"已发出"说反就是另一种谎报', async () => {
    const fn = handlers.get('butler:discard-reply')
    if (!fn) throw new Error('butler:discard-reply 没注册')
    await fn({}, 'r-1')
    expect(gone).toEqual([{ id: 'r-1', reason: 'discarded', finalText: undefined }])
  })

  // 失败必须**留着草稿**:改了半天的话不能被一次网络抖动吞掉,而且用户要能再点一次。
  it('发失败 → 草稿留着,并如实说为什么', async () => {
    sendResult = { ok: false, error: '还没授权' }
    const r = await send('r-1', '好')
    expect(r.ok).toBe(false)
    expect(r.message).toContain('还没授权')
    expect(removed).toEqual([])
  })

  it('空内容不发(别往群里丢一条空消息)', async () => {
    const r = await send('r-1', '   ')
    expect(r.ok).toBe(false)
    expect(sends).toEqual([])
    expect(removed).toEqual([])
  })

  it('草稿已经不在了(刚发过 / 被丢掉)→ 不发,说清楚', async () => {
    const r = await send('r-nope', '好')
    expect(r.ok).toBe(false)
    expect(sends).toEqual([])
    expect(r.message).toContain('已经不在了')
  })

  it('超长正文截断后再发(她可能塞一整篇进来)', async () => {
    await send('r-1', 'x'.repeat(5000))
    expect(sends[0].text).toHaveLength(2000)
  })
})
