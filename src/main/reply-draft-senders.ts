/**
 * 待发草稿由谁发出去。
 *
 * 草稿本身(butler.ts 的 replyDrafts)是通用的:谁起草、在回什么、正文是什么。真正发出去要走某个
 * 外部系统,那一步由起草方登记的「发送者」做 —— 核心内置的那一份登记在 `''` 名下,插件
 * (`ctx.drafts.onSend`)登记在自己的 id 名下。
 *
 * 发送只由用户按下的那一下触发(butler-ipc 的 sendReplyDraft),发送者自己不会被别处调用。
 */
import type { ReplyDraft, SendReplyResult } from '../shared/butler'
import { MAX_REPLY_LEN, getReplyDraft, removeReplyDraft } from './butler'
import { notifyEvent } from './notify-event'

export type DraftSendResult = { ok: true; where?: string; hint?: string } | { ok: false; error: string }

export type DraftSender = (draft: ReplyDraft, text: string) => Promise<DraftSendResult>

interface Entry {
  name: string
  send: DraftSender
}

/** 内置发送者登记用的 owner。 */
export const CORE_DRAFT_OWNER = ''

const senders = new Map<string, Entry>()

/** 登记一个发送者(同一 owner 后登记的顶掉先登记的)。返回注销函数 —— 只注销自己那一份。 */
export function registerDraftSender(owner: string, name: string, send: DraftSender): () => void {
  const e: Entry = { name, send }
  senders.set(owner, e)
  return () => {
    if (senders.get(owner) === e) senders.delete(owner)
  }
}

/**
 * 这条草稿该交给谁发。
 *  · 带 owner 的:只认那个 owner —— 插件停了就发不了,绝不换别人代发(回给谁、以谁的身份是起草方定的)。
 *  · 不带 owner 的(内置路径起草的、或插件化之前落盘的旧草稿):内置发送者;没有内置的,
 *    恰好只有一个插件发送者时交给它(旧草稿迁出去之后由接手的那个插件发);多于一个就不猜。
 */
export function draftSenderFor(draft: Pick<ReplyDraft, 'owner'>): Entry | null {
  if (draft.owner) return senders.get(draft.owner) ?? null
  const o = ownerlessDraftOwner()
  return o === null ? null : (senders.get(o) ?? null)
}

/**
 * 没有 owner 的草稿现在归谁 —— 和 `draftSenderFor` 同一套判法(内置的在就归内置;否则恰好一个插件
 * 发送者时归它)。插件 `drafts.list / markAnswered` 只看得见自己的和归自己的这一份。
 */
export function ownerlessDraftOwner(): string | null {
  if (senders.has(CORE_DRAFT_OWNER)) return CORE_DRAFT_OWNER
  return senders.size === 1 ? [...senders.keys()][0]! : null
}

/** 这个插件看得见哪几条草稿。 */
export function draftsVisibleTo(owner: string, all: readonly ReplyDraft[]): ReplyDraft[] {
  const ownerless = ownerlessDraftOwner() === owner
  return all.filter((d) => (d.owner ? d.owner === owner : ownerless))
}

/** 发送者回的那两句话最长多少字(只是界面上的一句)。 */
const WHERE_MAX = 60
const HINT_MAX = 120

/**
 * 把一条草稿真发出去 —— **全应用唯一真正发送的地方**。
 *
 * 秘书没有发消息的工具(她最多写一条草稿),所以"她自作主张替我回了同事"在结构上就不可能:
 * 不是靠权限档拦,是压根没有那个能力。消息以**用户本人身份**发出,所以这一步必须由人按下。
 *
 * 桌面的 IPC 和手机的远程 op 调的都是这一个(butler-ipc 再导出)—— 两条路分叉的后果是
 * **发出去的消息不一样**。
 */
export async function sendReplyDraft(id: unknown, text: unknown): Promise<SendReplyResult> {
  const draft = getReplyDraft(id)
  if (!draft) return { ok: false, message: '这条草稿已经不在了(可能刚发过或被丢掉了)。' }
  // 以**面板里的文字**为准:用户改过就发改后的。空的当没点(别发一条空消息出去)。
  const body = (typeof text === 'string' ? text : draft.text).trim().slice(0, MAX_REPLY_LEN)
  if (!body) return { ok: false, message: '内容是空的,没发。' }
  const sender = draftSenderFor(draft)
  if (!sender) {
    return { ok: false, message: draft.owner ? `起草它的插件(${draft.owner})没在运行,发不了。` : '现在没有能发这条草稿的集成在运行。' }
  }
  let r: DraftSendResult
  try {
    r = await sender.send(draft, body)
  } catch (e) {
    r = { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
  if (!r || r.ok !== true) return { ok: false, message: `没发出去:${(r && typeof r.error === 'string' && r.error.trim()) || `${sender.name}没说原因`}` }
  // 'sent' + **真正发出去的那版正文**:她下一回合开头会收到这条面板动态,不然她只知道自己
  // 起草过、永远不知道你已经发了(见 butler.ts removeReplyDraft 的注释)。
  removeReplyDraft(draft.id, 'sent', body)
  const whereRaw = typeof r.where === 'string' && r.where.trim() ? r.where.trim().slice(0, WHERE_MAX) : draft.chatName
  const where = whereRaw ? `「${whereRaw}」` : sender.name
  const hint = typeof r.hint === 'string' ? r.hint.trim().slice(0, HINT_MAX) : ''
  // info:这是你自己按下发送后的回执,不是要你处理的事 —— 不该点亮角标。
  notifyEvent({
    key: `reply-sent:${draft.id}`,
    title: '回复已发出',
    body: `已经以你的名义回到${where}了。${hint}`,
    level: 'info',
    // 只记账:这是你刚按下的那一下的回执,再弹一张横幅盖在你眼前是纯噪音。
    banner: false,
    target: { kind: 'butler' }
  })
  return { ok: true, message: `已发到${where}。` }
}

/** 测试用:清空。 */
export function resetDraftSendersForTest(): void {
  senders.clear()
}
