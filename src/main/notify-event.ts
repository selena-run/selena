// ─────────────────────────────────────────────────────────────────────────────
// 「一件事说一次」—— 所有通知的**唯一出口**。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 在这之前,每个要提醒你的地方都自己写两行:`emitNotice(...)` 记进 🔔,`systemNotify(...)`
// 弹一张系统横幅。两行各拼一遍标题正文,而且**彼此不认识** —— 于是同一件事在你眼前出现两次,
// 你要点两次才消得掉(而点系统横幅那次压根不回写任何状态,见 notify.ts 的 click)。
// `push-stuck.ts` 文件头早就把这笔账记下来了:
//
//   > 真要给它们也加推送的话,正确做法是先把那 4 处的 `emitNotice`+`systemNotify`
//   > **收成一个函数**、在那一个函数里加,别在这里加第五条扇出 ——
//   > 本仓已经为「两条并行的路」付过学费。
//
// 这个文件就是那个函数。收成一处之后,"同一件事"才有了一个**能被两个面共用的名字**
// (`key`),而那个名字正是「你点掉一个、别处跟着暗」的全部实现基础。
//
// 约定由 notify.test.ts 的源码测试守着:整个 src/main 里 `systemNotify(` 只许出现在
// notify.ts(定义)和本文件(唯一调用点)。

import { emitNotice } from './butler'
import { systemNotify } from './notify'
import type { NavTarget } from '../shared/nav'
import { eventAckLink } from '../shared/card-link'

export interface NotifyEventInput {
  /**
   * 这条通知说的是**哪件事** —— 同一件事的所有出口(🔔 / 系统横幅 / 以后的手机推送)共用它。
   *
   * 命名沿用 `AttentionItem.id` 那一套(`<domain>:<subject>[:<detail>]`),已有的直接用:
   *   `meeting:<taskId>` / `task:<taskId>:<which>:<ts>` / `lark:<chatId>:<messageId>` /
   *   `alarm:<alarmKey>` / `plugin:<id>:<自己的 id>`(插件登的条目,如某插件的 `plugin:<id>:login:<day>`)
   * 没有语义来源的现铸一个(`notice:<seq>`)—— **那也完全够用**:关联要的只是"一次调用里
   * 两个面共用一个名字",不要求这个名字下次还能算出来。跨时段去重才需要后者,那是另一档。
   */
  key: string
  title: string
  body: string
  /** 'info' = 只记账不点亮角标;缺省 'warn'(同 `emitNotice` 的既有默认,别在这儿改口径)。 */
  level?: 'info' | 'warn'
  /** 点开横幅之后人落在哪儿(见 shared/nav.ts 的三道闸)。 */
  target: NavTarget
  /**
   * 这个 `key` **同时**是一条「需要你关注」的 id。
   *
   * ⚠️⚠️ 这个开关不是可有可无的装饰,漏填/错填都是**静默**的失效,两个方向各踩一次:
   *
   *  · **该填没填** → 通知拿不到 `src`,于是那件事被你办掉之后 🔔 里这条**不会**自动消失,
   *    角标一直亮着。用户会学会无视角标 —— 这正是 notices.ts 文件头立 `resolveHandled`
   *    要治的那个病。
   *
   *  · **不该填却填了** → 后果更糟。`resolveHandled` 的判据是
   *    「**有 `src` 且它不在当前 attention 列表里** ⇒ 这件事已经办完了 ⇒ 标已读」
   *    (notices.ts:105)。而一个 `notice:7` / `chat:tab-3:turn:12` 这样的 key 永远不可能
   *    出现在 attention 列表里 ⇒ 这条通知**一记进去就被判成已读**,角标一下都不亮。
   *    表现是"通知功能好像没了",没有任何报错、没有任何断言会红。
   *
   * 所以:`key` 确实是某条 attention 条目的 id 时才填 true,其余一律不填。
   *
   * （「告警恢复了」这类回执(obs 插件)在撤条目**之前**发、填 true,紧接着条目被撤掉 —— 那正是借
   *   上面第二条规则让回执进 🔔 却不点亮角标,是个有意的用法,不是 bug。）
   */
  attentionItem?: boolean
  /**
   * 要不要弹系统横幅。默认弹。传 false 的只有两类,都要说得出理由:
   *
   *  1. **别处已经弹过了** —— 典型是待办到点:`tasks-scheduler` 自己发横幅(它要落在待办视图
   *     并选中那一条,而 attention 那条路一律落在秘书抽屉),`butler-attention` 那边的到点类
   *     因此整个跳过 announce。这个开关是为了让那种"分工"写得出来。
   *  2. **这条只值得记账,不值得打断你** —— 「消息这次没读到」「告警恢复了」这一类:它要留痕
   *     (下次你问起时有据可查),但把一张横幅盖在你正在写的代码上是不成比例的。仓库里这些
   *     地方原本就是裸 `emitNotice`,迁过来时保留原行为,不要顺手给它们加上横幅。
   *
   * ⚠️ 不是"让人随手关掉打扰"的开关。默认值是弹,改它要有上面两条之一。
   */
  banner?: boolean
  /**
   * 要不要顺带推给已连的手机。**默认不推**,今天没有任何调用点打开它。
   *
   * 为什么做了却不默认打开:推给手机 = 在他兜里震一下,而这份判断今天已经有了一套更好的
   * 判据(`push-stuck.ts` 的「他在不在电脑前」+ 只推那些真的卡住等人答的东西)。把
   * **每一条**通知都推过去是另一个产品决定,不该由这次"把通知关联起来"的改动顺手做掉。
   *
   * 打开它之后白拿的东西:`tag` 填的就是 `key`,于是同一件事在手机通知中心里**互相顶掉**
   * 而不是堆成一串;点开它会回传一次 ack(`notify.ack` 远程 op),电脑上那四个出口一起跟上。
   */
  phone?: boolean
}

/**
 * 说一件事 —— 记进 🔔,并(默认)弹一张系统横幅。两个出口共用 {@link NotifyEventInput.key}。
 *
 * **别绕过它直接调 `emitNotice` / `systemNotify`。** 绕过去就等于回到"两条并行的路",
 * 而那条路上的通知拿不到 key ⇒ 不参与关联 ⇒ 你还是得点两次。
 */
export function notifyEvent(ev: NotifyEventInput): void {
  emitNotice(ev.title, ev.body, {
    level: ev.level,
    key: ev.key,
    // 见 attentionItem 的注释:这一格填错是静默失效,所以判据只有这一处,不散开写。
    src: ev.attentionItem ? ev.key : undefined
  })
  if (ev.phone) pushToPhones(ev)
  if (ev.banner === false) return
  systemNotify({ title: ev.title, body: ev.body, target: ev.target, eventKey: ev.key })
}

/**
 * 推给已连的手机。全程吞异常、惰性 import —— 照抄 `push-stuck.ts` 的 `fire()`,理由一模一样:
 *  · 推送发不出去从来不该连带弄坏发它的那件事(到点提醒、她的 push_notice……);
 *  · `push-notify` 底下绕得回 tasks/butler,顶层引的症状是整个 app 起不来、一行错都不打。
 */
function pushToPhones(ev: NotifyEventInput): void {
  void (async () => {
    try {
      const { notifyPhones } = await import('./push-notify')
      await notifyPhones({
        title: ev.title,
        body: ev.body,
        // 同一件事互相顶掉(`Notice.tag` 那个字段本来就是为这个留的)。
        tag: ev.key,
        // 点开它 = 我回应了这件事 → 手机端读出这个 key,回传一次 `notify.ack`。
        url: eventAckLink(ev.key)
      })
    } catch (e) {
      console.warn('[notify] 推给手机没发出去:', (e as Error).message)
    }
  })()
}

/** 现铸一个 key 用的流水号。进程内单调,够了 —— 它只要在"这一次调用"里两个面一致。 */
let seq = 0

/**
 * 给没有语义来源的通知铸一个 key(`notice:<n>`)。
 *
 * ⚠️ 它**跨进程重启不稳定、跨时段不可重算** —— 刻意的。这一档只服务「一次 emit = 一个 key,
 * 两个面共用」(档 ①),不服务跨时段去重(档 ②)。想要后者的调用方必须自己给出稳定 key
 * (例:`push_notice` 的可选 `key` 参数)。
 */
export function mintNoticeKey(): string {
  seq += 1
  return `notice:${seq}`
}
