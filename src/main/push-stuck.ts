// 「她卡住了,而你不在电脑前」—— **唯一会自己发起推送的地方**。
//
// 设置页那颗「发一条测试通知」是人手点的;除它之外,整个仓库里只有这个文件会主动往手机推。
// 收成一处是刻意的:推送是**打扰**,而打扰的判据散开写就必然漂 —— 一年后没人说得清"我到底
// 为什么会收到这条"。所以判据全在这儿,而且每一条都写着为什么。
//
// ── 为什么只推这两件事 ──────────────────────────────────────────────────────────
// 只有 {@link park} 投出去的两种卡会走到这里:权限卡(`'perm'`)和她问你的那一句(`'ask'`)。
// 它们的共同点不是"重要",而是**agent 真的停在那儿了** —— 不答就一动不动,而且(2026-08-10
// 起)**不会自己超时**:那张卡会一直等到有人答,或者你点「停一下」。那是手机唯一能救回来的
// 一种状态,也正因为没有期限,这条推送才是它唯一的出口 —— 不推就真的可以停一整天。
//
// ⚠️ 到点提醒 / 「需要你关注」/ 她主动 push_notice **刻意不在这里**。它们已经有桌面出口
//    (`emitNotice` + `systemNotify`,4 个调用点),而且**没有谁在等**:漏看一条的代价是
//    晚点知道,不是把活卡死。真要给它们也加推送的话,正确做法是先把那 4 处的
//    `emitNotice`+`systemNotify` 收成一个函数、在那一个函数里加,**别在这里加第五条扇出** ——
//    本仓已经为"两条并行的路"付过学费(butler-ipc 文件头)。
//
// ⚠️ 秘书那条路压根不会到这儿:秘书**没有确认弹窗**(理由写在 butler-permissions.ts 头上),
//    她的判定只有 allow / deny,不存在"停下来等人"。
//
// ── 三道闸,少一道就是买一次误响 ──────────────────────────────────────────────────
//   ① **他不在电脑前**才推(见 {@link presenceFrom})。他就坐在这儿的时候,桌面上那张卡
//      已经怼在他脸上了,手机再响一次纯粹是噪音。
//   ② **远程服务此刻真在跑**才推(见 {@link fire})。服务没跑的话他点开通知只会看到
//      "还没连上" —— 一条骗人的通知比没有通知更糟,它教人以后不再信这个通知。
//   ③ **后台模式(e2e)一条不发**。和桌面横幅同一道闸(`notificationsSilenced`),刻意的:
//      "跑测试会不会打扰我"这个问题应该只有一个答案。

import { powerMonitor } from 'electron'
import { cardLink } from '../shared/card-link'
import { notificationsSilenced } from './notify'
import type { PromptKind } from './pending'
import type { Notice } from './push-notify'

/**
 * 多久没碰键鼠就算「他不在」。
 *
 * 90 秒是权衡出来的,两个方向的代价不对称:
 *  · 太短 → 他正盯着一张长方案卡读了一分钟没动手,手机响了。**误响是要还的** ——
 *    响过几次没用的,他就再也不看这个通知了。
 *  · 太长 → agent 多卡一会儿。而那张卡没有期限、不会因为多等一分钟就丢掉这一轮。
 *
 * ⚠️ **不走 `tickMs`。** 那是给"节拍"用的、e2e 里可以缩;而这一个是**产品语义**
 *    (「多久算他不在」),缩了就是在测另一个产品。况且 e2e 全程走闸③,永远到不了这里。
 */
export const AWAY_IDLE_S = 90

/**
 * 多久看一眼。
 *
 * ⚠️ 这个哨可能活得**很久** —— 那张卡没有期限,而它只在推出去那一下(或卡被答掉)才收工。
 *    所以每一跳必须便宜:两次同步的 powerMonitor 查询,没有 IO。
 */
export const POLL_MS = 15_000

/** 同一个 tag ⇒ 通知中心里**互相顶掉**,不堆叠。她一轮里问三次,他手机上只该有最新那一条。 */
export const STUCK_TAG = 'stuck'

export type Presence = 'here' | 'away'

/**
 * 他在不在电脑前。**纯函数** —— 这是整套判据里唯一值得单独钉住的一段。
 *
 * `'locked'` 单独一档、而且不等 idle:用 ⌃⌘Q 锁屏的那一下**本身就是一次键盘输入**,
 * 于是 `getSystemIdleTime()` 在锁屏瞬间被清成 0 —— 只看 idle 的话,他锁屏走人之后还要
 * 再等满 90 秒才判得出来。锁屏是这条路上唯一**确定**的"他不在",别把它降级成一个计时器。
 */
export function presenceFrom(idleSeconds: number, state: string): Presence {
  if (state === 'locked') return 'away'
  return idleSeconds >= AWAY_IDLE_S ? 'away' : 'here'
}

/** 掐掉过长的文案。通知本来就会被系统截断,这里只是不让 payload 无谓地大。 */
function clip(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

/**
 * 一张卡 → 一条通知。**认不出来就回 `null`**(那时一条都不推)。
 *
 * 形状一律当 UNTRUSTED 处理:这两个 payload 虽然是主进程自己造的,但它们的类型将来会变,
 * 而"字段没了就推一条 `undefined`"是那种能一路发到他锁屏上的失效。
 *
 * ⚠️ 文案上有个已知的小瑕疵,**刻意没修**:`summary` 是给权限卡写的,里面有几条会说
 *    「…—— 下面这条命令里写着推到哪个远端」,而通知里并没有"下面"。修法只有两种,都比留着差:
 *    ①按 `——` 截断 —— 依赖另一个文件的文案习惯,哪天有人把重点写在破折号后面就会被静默切掉;
 *    ②改 permission.ts 的文案 —— 那些话在卡上是**对的**,为通知去改卡是本末倒置。
 *    留着的代价只是读起来略怪,而他一眼就知道"有张卡,点开"。
 */
export function noticeFor(kind: PromptKind, payload: unknown): Notice | null {
  if (!payload || typeof payload !== 'object') return null
  const p = payload as Record<string, unknown>

  // 点开通知要落到**那张卡**上,不是落到 app 首页 —— 否则通知说了"要你放行:安装依赖",
  // 他点进去却停在上次看的那一屏,卡在队列里静静排着(手机上卡只在它自己那段对话的详情页
  // 里弹,见 mobile/src/main.ts 的 syncSheet)。`runId` 就是那段对话的 id。
  const url = cardLink(typeof p['runId'] === 'string' ? p['runId'] : '')

  if (kind === 'perm') {
    const title = typeof p['title'] === 'string' ? clip(p['title'], 40) : ''
    if (!title) return null
    const summary = typeof p['summary'] === 'string' ? clip(p['summary'], 160) : ''
    // 「难撤销」是这条通知里唯一会改变他行为的信息 —— 决定他是现在就掏手机,还是回工位再说。
    const hard = p['danger'] === 'irreversible'
    return {
      title: hard ? `要你放行(难撤销):${title}` : `要你放行:${title}`,
      body: summary || '她停在一张确认卡上等你。',
      tag: STUCK_TAG,
      url
    }
  }

  const qs = Array.isArray(p['questions']) ? p['questions'] : []
  const first = qs.find((q): q is Record<string, unknown> => !!q && typeof q === 'object' && typeof (q as Record<string, unknown>)['question'] === 'string')
  const text = first ? clip(String(first['question']), 160) : ''
  if (!text) return null
  return {
    title: '她想问你一句',
    // 多问几句时把条数说出来 —— 不然他以为点开只要答一下,结果是个向导。
    body: qs.length > 1 ? `${text}(共 ${qs.length} 个问题)` : text,
    tag: STUCK_TAG,
    url
  }
}

/**
 * 真往外推那一下。**这里是最后一道闸**(远程服务在不在跑)。
 *
 * 全程吞异常:推送发不出去从来不该连带弄坏那张卡 —— 卡还在等人答,而这只是一次没送到的提醒。
 * 但**该说话的时候要说**:静默放弃是这条路上最难查的失效("为什么我没收到"在日志里一个字
 * 都没有)。所以每一条不推的理由都留一行 warn,只有"他压根没开通知"那档不打(那不是故障)。
 */
async function fire(notice: Notice): Promise<void> {
  try {
    // ⚠️ **惰性 import,别改成顶层。** `phone-ipc` 顶层引 `phone-ops`,而 `phone-ops` 绕得
    //    回 tasks/butler —— 顶层引它的症状是整个 app 起不来、一行错都不打(phone-ops 文件头
    //    记着这条实测)。到这里时一切早就加载完了,惰性没有代价。
    const { remoteServerRunning } = await import('./phone-ipc')
    if (!remoteServerRunning()) {
      console.warn('[push] 你不在电脑前,但「手机远程」此刻没在跑(多半是锁屏暂停或闲置回收)—— 推过去你也答不掉这张卡,所以没推。')
      return
    }
    const { notifyPhones, describeNotifyResult } = await import('./push-notify')
    const r = await notifyPhones(notice)
    // 没订过 / 这台电脑开不了:不是故障,别刷日志。
    if (r.noSubscribers || r.unavailable) return
    // ⚠️ 到这儿说明真投递过一次(成了 / 被拒了 / 清了死订阅)—— **成功那次也要留一行**。
    //    只记失败的话,日志里"什么都没有"就同时意味着「他还在电脑前、压根没推」和「推成了」,
    //    而排查"我为什么没收到"时,这两句话让人做的事完全不同(一个去看判据,一个去看手机)。
    //    卡本来就少,一张卡最多一行,不构成噪音。
    console.warn('[push] 卡片推送:', describeNotifyResult(r))
  } catch (e) {
    console.warn('[push] 卡片推送没发出去:', (e as Error).message)
  }
}

/** 此刻的判断。拿不到就当**他在** —— 宁可不推,也不要在他就坐在这儿的时候买一次误响。 */
function presenceNow(): Presence {
  try {
    return presenceFrom(powerMonitor.getSystemIdleTime(), powerMonitor.getSystemIdleState(AWAY_IDLE_S))
  } catch {
    return 'here'
  }
}

/**
 * 盯着一张刚投出去的卡:等到他不在电脑前,推一下。返回**撤哨**的函数。
 *
 * 契约是 `park()` 那边保证的:`finish()` 是所有结局(答了 / 中断了)的唯一汇合处,撤哨挂在
 * 那里 —— 少挂一条路就是一个跑到卡早就没了还在推的定时器。
 *
 * **最多推一次**:决定要推的那一跳里先同步撤哨再发。不这么排的话,`notifyPhones` 要走网络
 * (一台手机连不上时会等到超时),一跳没回来下一跳就又进来了 —— 表现是他连着响好几声。
 */
export function watchStuck(kind: PromptKind, payload: unknown): () => void {
  const noop = (): void => undefined
  // 闸③:后台模式一条不发。**在起定时器之前**判,免得白挂一个注定什么都不做的哨。
  if (notificationsSilenced()) return noop
  const notice = noticeFor(kind, payload)
  if (!notice) return noop

  let timer: NodeJS.Timeout | null = null
  const stop = (): void => {
    if (!timer) return
    clearInterval(timer)
    timer = null
  }

  timer = setInterval(() => {
    if (presenceNow() === 'here') return // 闸①:他就在这儿,桌面那张卡已经够了
    stop()
    void fire(notice)
  }, POLL_MS)
  // 别让这个哨成为"进程还不能退出"的理由(也免得它吊住跑单测的 node)。
  timer.unref()

  return stop
}
