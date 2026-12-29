// 秘书那一屏(非对话部分)。
//
// 顺序照桌面抽屉的定稿:**需要你关注 → 简报 → 等你发的回复 → 待裁决**。这不是随意排的 ——
// 前面的是"到点了、她把你叫过来"的东西,后面的是"有空再看"的东西;手机屏幕短,顺序就是优先级。
//
// **空的类目整节不渲染**(连节头和计数都不留)—— 同桌面抽屉那条定稿的理由:手机比抽屉还窄,
// 「待裁决 · 0」那种空壳纯粹在挤别的东西。
//
// 顺序里有一节是**钉住的**:简报滑到屏幕上沿就停在那儿(2026-08-05 用户:"会话太长滑动时会将
// 简报滑出屏幕,我希望常驻"),滑过之后自动收紧、点一下能展开。整套做法和三个踩过的坑写在
// `briefSection` / `applyPin` / `pinPad` 那三段注释里,真页面上的判据在
// `e2e/phone-brief-pin-probe.mjs`。
//
// 这一屏刻意**只做"看 + 一下就能办完的动作"**:知道了 / 完成 / 加入清单 / 忽略 / 发出去。
// 编辑草稿正文给了(那是发出去之前唯一必要的一步),别的编辑一律留给电脑。
//
// ⚠️ **刻意没有桌面抽屉里的「今天 · N」那一节。** 别为了"和桌面对齐"把它加回来:
// 抽屉里之所以有它,是因为抽屉是不切 tab 就能看见待办的唯一地方;而手机上「待办」
// 就在底部导航里,一下就到。同一份数据在同一块屏上列两遍,只会让人怀疑哪个是新的。
// (2026-08-03 用户实测时确认了这个取舍。)

import type { Conn } from './net'
import { hydrateImages } from './img'
import { hydrateMermaid } from './mermaid'
import { msgHtml, nearBottom, syncRows, wireToolToggles } from './chat-view'
import { pushEvent, type Line } from '@shared/chat-lines'
import { isQueued } from './outbox'
// ⚠️ 这几个名字都带 `push` 前缀是刻意的:这个文件里已经有一个 `pushEvent`(往时间线折一行)
//    和一个 `this.push`(同一件事的方法),而通知那套也叫 push —— 不加前缀读起来会以为是同一族。
import { enable as pushEnable, disable as pushDisable, label as pushLabel, state as pushState, supported as pushSupported, type PushState } from './push'
import type { ButlerHistoryReply } from '@shared/remote'
import type {
  AttentionItem,
  Briefing as SharedBriefing,
  ButlerSnapshot,
  Proposal as SharedProposal,
  ReplyDraft
} from '@shared/butler'

/** 秘书这一屏最多留这么多行 —— 手机上翻不动更多,而且每条都占内存。 */
const MAX_KEEP = 60

// ── 这一屏读得到的几份形状 ────────────────────────────────────────────────────
//
// 全部**从 `@shared/butler` 的权威类型推出来**,不再手抄字段表。写法和取舍逐字同
// `task-sheet.ts` 的 `PhoneTask`:`Partial<…>` 保住"线上来的东西一个字段都不许当成一定在"
// (电脑那头可能比手机老),`Pick<…>` 只钉住**没有它这一屏就什么都干不了**的那一两个。
//
// 为什么非改不可:这五份原来是手抄的,而手抄件改一边另一边**静默读到 undefined**
// —— 同一轮里刚在 `tasks-view` 查出一个 `t.meetingUrl`(`OrgTask` 上压根没这个字段,
// 于是「加入会议」那颗按钮多年来一直靠后面那半句正则兜着)。

/** 要你过目的一条。`kind` 用的是真的 `AttentionKind` 联合 —— 拼错的分支现在编不过。 */
type Attention = Partial<AttentionItem> & Pick<AttentionItem, 'id' | 'kind' | 'title'>

/** GTD 待裁决。 */
type Proposal = Partial<SharedProposal> & Pick<SharedProposal, 'id' | 'title'>

/** 等你过目再发的 IM 回复草稿。 */
type Draft = Partial<ReplyDraft> & Pick<ReplyDraft, 'id'>

/**
 * `butler.snapshot` 回来的那一份里**这一屏用得上的三项**。
 *
 * ⚠️ 服务端回的是**整份** `ButlerSnapshot`(phone-ops 的 `getSnapshot()` 原样给出去),
 *    这儿刻意只声明三项 —— 多声明一项就等于多一处会跟着那份状态变的东西。
 *    `proposals`/`replyDrafts` 要覆写成松散版:`Partial` 只管顶层的键,数组元素还是严格的。
 */
type Snapshot = Omit<Partial<Pick<ButlerSnapshot, 'profile' | 'proposals' | 'replyDrafts'>>, 'proposals' | 'replyDrafts'> & {
  proposals?: Proposal[]
  replyDrafts?: Draft[]
}

/** 今日简报。 */
type Briefing = Partial<SharedBriefing>

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string)

/**
 * 一节。**`show` 必填** —— 同桌面 `ButlerSection` 那条契约:类型上逼着每个新类目回答
 * "什么时候是空的"。刻意不从 children 推断(空不空是业务问题,不是 DOM 问题)。
 */
function section(show: boolean, head: string, body: string): string {
  return show ? `<div><div class="sec__head">${head}</div><div class="card">${body}</div></div>` : ''
}

// 行的形状用 **shared 那一份**(`@shared/chat-lines` 的 `Line`)—— 这里原来自己声明了一个
// 只有三种 who 的窄版本,于是工具卡和图这两样在类型上就进不来。两屏同一套读法。

export class ButlerView {
  private lines: Line[] = []
  /** 上一次画出去的每一行 HTML —— `syncRows` 拿它对账。容器一换必须清零(见 render)。 */
  private painted: string[] = []
  /**
   * 本端乐观画出来、还在等广播回来的那几句(按发出顺序)。
   *
   * 为什么要乐观上屏:手机上按下发送到广播回来是一次往返,隔着蜂窝网可能是几百毫秒 ——
   * 那段时间里屏幕上什么都没有,读作"没发出去"。代价就是要有这份队列来去重(见 onEvent)。
   */
  private pendingMine: string[] = []
  /**
   * 这份 `lines` **已经吃到哪个广播序号为止** —— **接缝**。序号不比它大的实时事件已经在里面了,
   * 必须丢掉(`pushEvent` 不幂等,同一条 tool start 折两遍会多出一张卡)。
   *
   * ⚠️ **实时事件也要推进它**(2026-09-02)。原来只在 `hydrate` 的回包里写一次,于是它只挡
   *    "历史 vs 实时"这一种重叠,**挡不住同一条实时事件到两遍** —— 而那是真发生过的:
   *    `net.ts` 曾漏出第二条 socket,而服务端按 deviceId 把广播发给该设备**全部活着的**
   *    socket,于是一个页面收两份、带着同一个 `seq`、又都大于当时的接缝,两份都过门。
   *    主对话那半边的表现是两条紫气泡 + 两句「已停止。」(用户 2026-09-02 截图);秘书这半边
   *    暴露面一模一样(`pendingMine` 只吃掉第一份回声,第二份照样画成一条气泡)。
   *    根因修在 `net.ts` 的 `open()` 单飞,这儿是**第二道门**:序号是全局单调的,"同一个 seq
   *    只吃一次"该由吃它的人守住,而不是假定投递方不会重发。
   *
   * `-1` = 还没打过底。刻意用 -1 而不是 0:0 是"电脑那边这次运行还没有任何秘书事件"的合法
   * 取值,拿它当"没打过底"会让第一次连接之后的每次 refresh 都重新拉一遍历史。
   */
  private histSeq = -1
  /**
   * 打底还在路上时收到的实时事件(连同各自的序号)。
   *
   * **为什么必须缓**:拉历史是一次网络往返,而她可能正在说话 —— 那期间来的事件如果只折进
   * `lines`,等历史回来把 `lines` 换掉就全丢了;而如果丢掉不折,屏幕上那几秒就是死的。
   * 所以两件事都做:照常折进 `lines` 让人立刻看到,同时在这儿留一份,等历史回来按序号
   * 筛一遍(`seq > 历史的 seq`)重放上去。
   */
  private duringHydrate: Array<{ ev: Record<string, unknown>; seq: number }> | null = null
  private busy2 = false
  private snap: Snapshot = {}
  private brief: Briefing = {}
  private items: Attention[] = []
  private err = ''
  private busy = false
  /** 简报此刻是不是钉在顶上(= 它在流里的位置已经滑出屏外)。真相由 IntersectionObserver 给。 */
  private pinStuck = false
  /** 钉住之后用户手动点开了完整版。解除钉住时清掉 —— 见 setStuck。 */
  private pinOpen = false
  private pinIO: IntersectionObserver | null = null
  // ⚠️ 这三个叫 `notif` 而**不叫 `push`**:这个类里已经有一个 `push(l: Line)` 方法
  //    (往时间线折一行)。`private push: PushState` 会把那个方法**整个盖掉**,而 tsc 报的是
  //    "Cannot invoke an object which is possibly null" —— 从那句话反推不到"你把方法覆盖了"。
  //    (第一版就是这么撞的。)
  /** 通知那一档。`null` = 还没查过(那一节先不画,见 notifSection)。 */
  private notif: PushState | null = null
  /** 正在开/关 —— 按钮置灰。开通知要问权限 + 一趟网络,那几百毫秒里不许再点。 */
  private notifBusy = false
  /** 上一次开/关失败的原因。开成了就清掉。 */
  private notifErr = ''

  // ⚠️ 原来还有第三个参数 `onDuty` —— 往顶栏那条值班条里写「刚翻完消息,挑出 N 条」。
  //    2026-08-05 用户拍板把值班条整个拆了。这句**不搬到别处**:它说的是"她刚干完",
  //    而顶栏那个位置现在归"她此刻在不在干活"(品牌条带的流光)—— 两件事不该共用一个位置,
  //    而"挑出了几条"下面的「需要你关注」那一节本来就摆着。
  constructor(
    private readonly host: HTMLElement,
    private readonly conn: () => Conn | null
  ) {}

  /**
   * 吃主进程广播来的 `agent:event`(runId 已由调用方过滤成秘书那一段)。
   *
   * 行的种类全部由 `pushEvent` 决定(她说的 / 工具卡 / 思考 / 清单 / 一轮结束 / 状态 /
   * 元信息)—— 和主对话那一屏、和冷底稿都是同一套。只有 token 计数不上。
   */
  onEvent(ev: Record<string, unknown>, seq = Number.MAX_SAFE_INTEGER): void {
    // 这条已经在历史里了 —— 补齐和历史打底都可能覆盖同一段,而折两遍就是多一行/多一张卡。
    // ⚠️ 判据是**序号**,不是"文字一样就算重复":同一句话说两次是常事(pendingMine 那条注释
    //    记着同类的坑)。缺省值给 MAX_SAFE_INTEGER 是为了让不带序号的调用方(单测、note())
    //    一律当"最新的",而不是被这道门静默吃掉。
    if (seq <= this.histSeq) return
    // 接缝往前挪 —— 这条从此算"已经吃过"(见 histSeq 上那段 2026-09-02)。
    // ⚠️ 缺省那个哨兵(`MAX_SAFE_INTEGER`)**不能**写进接缝:写进去之后每一条真事件都会被
    //    自己这道门吃掉,而 `note()` 和单测走的正是那条不带序号的路 —— 那种哑是静默的。
    if (seq < Number.MAX_SAFE_INTEGER) this.histSeq = seq
    // 打底在路上:照常往下折(屏幕不能死着),同时留一份等历史回来重放 —— 见 duringHydrate。
    this.duringHydrate?.push({ ev, seq })
    const kind = ev['kind']
    if (kind === 'user') {
      const text = String(ev['text'] ?? '')
      // 这一句是本端刚乐观画上去的那条 → 广播回来的是同一句,别画第二遍。
      //
      // ⚠️ 判据是**自己记的那份待定队列**(`pendingMine`),不是事件里的 `echoId`:
      //    echoId 是**桌面渲染层**给自己画的那个气泡打的标记,从手机发出去的这条根本没有它。
      //    原来的写法先判 `typeof echoId === 'string'`,于是这道门永远进不去 ——
      //    表现就是手机上发给秘书的每一句都显示两遍(2026-08-04 用户实测)。
      //    也别退回"按文字在全部行里找一遍":同一句话说两次是常事,那样第二次会被吃掉。
      const i = this.pendingMine.indexOf(text)
      if (i >= 0) {
        this.pendingMine.splice(i, 1)
        return
      }
      this.push({ who: 'me', text, ...(Array.isArray(ev['imageIds']) ? { images: ev['imageIds'] as string[] } : {}) })
    } else if (kind !== 'busy') {
      // ⚠️ **黑名单,不是白名单**:除了上面自己处理的 `user` 和下面的 `busy`,其余一律交给
      //    `pushEvent`。原来这里列的是白名单(assistant/tool/notice 四种),于是 2026-08-05
      //    新加的思考/清单/一轮结束那几种**在秘书屏上一个都画不出来** —— 而那种漏是静默的
      //    (界面上看着就像"她那一轮什么都没想")。pushEvent 自己会忽略认不出的 kind。
      //    (更早还踩过一次同类的:这里原来是手抄的一份 pushEvent,而且把 `status` 抄成了
      //    `phase` —— 那个字段不存在,于是秘书屏一条工具行都没画出来过。别再手抄。)
      this.lines = pushEvent(this.lines, ev)
      if (this.lines.length > MAX_KEEP) this.lines.splice(0, this.lines.length - MAX_KEEP)
      this.paintChat()
      return
    } else {
      this.busy2 = ev['busy'] === true
      this.paintChat()
      return
    }
  }

  /** 往对话里插一行状态(补齐结果、断线说明这类)。 */
  note(text: string): void {
    this.push({ who: 'note', text })
  }

  private push(l: Line): void {
    this.lines.push(l)
    // 只留最近这些 —— 手机上翻不动更多,而且每条都占内存。
    if (this.lines.length > MAX_KEEP) this.lines.splice(0, this.lines.length - MAX_KEEP)
    this.paintChat()
  }

  /**
   * 跟她说一句(推话键识别出来的字也走这儿)。可以带图 —— `imageIds` 是已经传上去的那几张
   * 的 content-id(见 attach.ts)。
   */
  async say(text: string, imageIds: string[] = []): Promise<void> {
    const t = text.trim()
    if (!t && imageIds.length === 0) return
    // 乐观那条气泡也把图画上 —— 不然选了三张、发出去屏幕上只有一句光秃秃的话,
    // 要等广播回来才长出图(那半秒钟里人会以为图没发上去)。
    this.push({ who: 'me', text: t, ...(imageIds.length ? { images: imageIds } : {}) })
    this.pendingMine.push(t)
    try {
      if (isQueued(await this.conn()?.ask('butler.send', { text: t, imageIds }))) {
        // 断线排队(见 outbox.ts)。这一屏和主对话不同:**乐观气泡上面已经画了**,所以这儿
        // 只补一句"还没发出去",不重复原话。
        //
        // ⚠️ `pendingMine` 里那一项**刻意留着** —— 它等的那条回声在真发出去之后才会来,
        //    现在撤掉的话,重连发出去时回声没人认领,同一句话就画两遍。这正好和下面 catch 里
        //    那条(真失败 ⇒ 必须撤)相反,别把两支合起来写。
        this.push({ who: 'note', text: '还没连上,这句留着了,连上就发。' })
        return
      }
    } catch (e) {
      // 没送出去 ⇒ 那条广播永远不会来。**得把待定项撤掉** —— 留着的话,下次说同样一句话
      // 时会被它当成"这条已经画过了"而吃掉。
      const i = this.pendingMine.indexOf(t)
      if (i >= 0) this.pendingMine.splice(i, 1)
      this.push({ who: 'note', text: `没送出去:${(e as Error).message}` })
    }
  }

  /**
   * 拉一次秘书对话的**历史**,给这一屏打底。
   *
   * **为什么必须有它**:在这之前 `lines` 只有广播来的行,所以这一屏永远是"从你打开它那一刻
   * 开始"的。PWA 下必现空白 —— 游标存在 sessionStorage 里,从主屏图标启动是一个新的
   * browsing context,游标读到 0,而服务端对 `hello{since:0}` 是**显式不补**的
   * (2026-08-06 用户实测:"PWA 模式下秘书历史消息看不到")。
   *
   * 什么时候调(两处,都在 main.ts 里):
   *  · **刚连上** —— 就是上面那个场景;
   *  · **补齐报了 `gap`** —— 环够不到游标,那一段实时内容永久补不上了。原来这儿只往时间线里
   *    写一句「有一小段没能补上」;现在能直接从权威日志把它取回来,比那句话强得多。
   *
   * ⚠️ **不在 `refresh()` 里调。** refresh 是切 tab / 收到 `tasks:event` / `butler:event` 就会
   *    跑的(见 main.ts 的 refreshActive),那是每分钟好几次 —— 每次都把整段对话换掉会把
   *    滚动位置弄丢,而且那一屏本来就已经是对的了。
   */
  async hydrate(): Promise<void> {
    const c = this.conn()
    if (!c) return
    this.duringHydrate = []
    try {
      const h = (await c.ask('butler.history')) as ButlerHistoryReply | null
      const lines = Array.isArray(h?.lines) ? h.lines : []
      const seq = typeof h?.seq === 'number' ? h.seq : 0
      // 历史打底,再把打底期间收到的、**比历史更新的**那几条重放回去。
      // ⚠️ 顺序不能反(先重放再赋值就等于没打底),而筛的判据必须是 `> seq` 而不是"全部重放":
      //    那期间来的事件里,序号不比 seq 大的**已经在历史里**了。
      const replay = this.duringHydrate.filter((x) => x.seq > seq)
      this.lines = replay.reduce((acc, x) => pushEvent(acc, x.ev), lines)
      if (this.lines.length > MAX_KEEP) this.lines.splice(0, this.lines.length - MAX_KEEP)
      // 接缝 = 这份 `lines` 真正吃到的最大序号 = 历史那个 **和重放过的那几条**里最大的。
      // ⚠️ 只写 `seq` 是错的:重放上去的那几条序号更大,不算进来的话它们下一次还能过门再折一遍
      //    (`onEvent` 现在也会推进接缝,而这一句会把它按回去 —— 那正是这个 max 要挡的)。
      this.histSeq = replay.reduce((m, x) => Math.max(m, x.seq), seq)
      // 乐观队列清空 —— 历史才是"到底说过什么"的权威。留着的话它会吃掉之后一句同样的话的回声:
      // 那条待定项对应的回声序号已经 `<= seq`、被上面那道门丢掉了,于是它永远等不到自己的回声。
      this.pendingMine = []
      this.busy2 = h?.busy === true
      this.paintChat()
    } catch {
      // 读不到历史**不该动屏幕上已有的东西**:广播来的那几行是真的,拿一句错误把它们盖掉更糟。
      // 也不写 histSeq —— 下次连上/补齐报 gap 时还会再试一次。
    } finally {
      this.duringHydrate = null
    }
  }

  async refresh(): Promise<void> {
    const c = this.conn()
    if (!c) return
    try {
      // 三份数据一起要 —— 分三次串行拉会让这一屏分三段跳出来,在手机上看着像卡。
      const [snap, brief, att] = await Promise.all([c.ask('butler.snapshot'), c.ask('butler.briefing'), c.ask('butler.attention')])
      this.snap = (snap ?? {}) as Snapshot
      this.brief = (brief ?? {}) as Briefing
      this.items = (Array.isArray(att) ? att : []) as Attention[]
      this.err = ''
    } catch (e) {
      // ⚠️ 读不到 ≠ 没事找你。空列表和"连不上"在屏幕上长得一模一样,必须分开说。
      this.err = (e as Error).message
    }
    this.render()
    // 通知那一档也顺带重查 —— 权限可能刚在系统设置里被改掉,而那件事网页收不到任何事件。
    // 放在 render 之后:它自己查完会再 render 一次(只在真的变了时),不拖慢这一屏。
    void this.refreshPush()
  }

  private async run(op: Parameters<Conn['ask']>[0], arg: Record<string, unknown>): Promise<void> {
    if (this.busy) return
    this.busy = true
    try {
      await this.conn()?.ask(op, arg)
    } catch (e) {
      this.err = (e as Error).message
    }
    this.busy = false
    await this.refresh()
  }

  render(): void {
    const name = this.snap.profile?.name || 'Selena'
    const drafts = this.snap.replyDrafts ?? []
    const props = this.snap.proposals ?? []

    // ⚠️ 下面这一句把 `#butlerchat` 连同里面的行整个换掉 —— 增量对账的底稿必须跟着清零
    //    (同 chat-view.renderOne 那条)。不清的话新容器是空的、`painted` 却记着旧的一屏,
    //    `syncRows` 只会补个尾巴:秘书那段对话就只剩最后几行。
    this.painted = []
    this.host.innerHTML = `
      ${this.err ? `<div class="banner banner--bad">${esc(this.err)}</div>` : ''}
      ${section(
        this.items.length > 0,
        `需要你关注 · ${this.items.length}<button class="" data-act="att-all">全部知道了</button>`,
        this.items.map((i) => this.attRow(i)).join('')
      )}
      ${this.briefSection()}
      ${section(drafts.length > 0, `等你发的回复 · ${drafts.length}`, drafts.map((d) => this.draftRow(d)).join(''))}
      ${section(props.length > 0, `待裁决 · ${props.length}`, props.map((p) => this.propRow(p)).join(''))}
      ${this.notifSection()}
      ${this.items.length + drafts.length + props.length === 0 && !this.brief.greeting && !this.err ? `<p class="empty">${esc(name)}这会儿没什么要你看的。</p>` : ''}
      <div>
        <div class="sec__head"><span>和${esc(name)}说</span></div>
        <div class="chat" id="butlerchat"></div>
        <!-- 「停一下」落在这儿,**刻意在 #butlerchat 外面** —— 理由写在 paintChat 里那段。 -->
        <div id="butlerstop"></div>
      </div>`

    // ⚠️ 这一屏**没有自己的输入框** —— 底下那排(输入框 + 语音球)是三屏共用的,
    //    在这儿再放一个就是同一件事两个入口,而且两个还会不同步。
    this.wire()
    this.watchPin()
    this.applyPin()
    this.paintChat()
  }

  /**
   * 简报那一节 —— **钉在这一屏顶上**(2026-08-05 用户:"会话太长滑动时会将简报滑出屏幕,
   * 我希望常驻")。
   *
   * 做法是 `position: sticky`,**不是**把它搬到滚动区外面:秘书屏的关注/简报/草稿/待裁决/对话
   * 全在同一个 `.pane` 里滚,而这一节在流里的父元素(`#butlerBody`)撑满整段内容 —— 于是
   * sticky 的"能钉多久"正好等于"整屏还有内容"。搬出去要多一行 grid、多一处和 `.pane` 不同步的
   * padding,而且滑到顶时它和下面的内容之间会永远隔着一道缝。
   *
   * **只有真有条目时才钉。** 只剩一句问候的时候整节照旧跟着滚:那句话是品牌痕迹,不是信息,
   * 钉一句"下午好"在屏幕顶上等于长期少一行会话。这同时兜住了紧凑态的退化情形 ——
   * 紧凑态藏的正是问候,没有条目的话会钉出一张空卡。
   */
  private briefSection(): string {
    const items = this.brief.items ?? []
    const greet = this.brief.greeting ?? ''
    if (!greet && items.length === 0) {
      this.pinStuck = this.pinOpen = false
      return ''
    }
    const rows = items
      // ⚠️ 正文和 meta **上下两行**,不是左右两半。简报的 meta 常常是一整句
      // (「今天 10:30 · 沙丘 dune-admin 导出接口 nginx 超时调大」),挤在同一行里
      // 会把左边的正文压成一列一个字 —— 手机上没有"右边那点空位"可用。
      //
      // 上下两行**靠的就是这层 `.row__main`**(`.row` 是 flex 行,两个子项直接放进去就是左右
      // 两半;包一层之后它们是块级、自然上下排,而 `.row__main` 的 `min-width: 0` 让整块能被
      // 压回来)。这一层曾经漏掉过,于是上面那条注释和真页面对不上足足半年:meta 一长,正文
      // 就被挤成窄条 —— 正是它要防的那件事。关注/待裁决/待办那几种行一直都有这一层。
      // (紧凑态是**故意的例外**:钉住时摆回同一行、两边都截断,见 style.css 的 .pin 那段。)
      .map(
        (i) =>
          `<div class="row"><div class="row__main"><div class="row__t">${esc(i.text)}</div>${i.meta ? `<div class="row__s row__s--wrap">${esc(i.meta)}</div>` : ''}</div></div>`
      )
      .join('')
    const body = (greet ? `<p class="brief">${esc(greet)}</p>` : '') + rows
    if (items.length === 0) {
      this.pinStuck = this.pinOpen = false
      return section(true, '简报', body)
    }
    // 钉住/展开这两档**写进首屏的 HTML**,不等观察器回调。刷新简报(butler:event 一来就刷)
    // 时如果先画完整态再由回调收紧,人会看到闪一下 —— 而刷新恰恰最常发生在她正在办事、
    // 你正滑到下面看时间线的时候。
    const cls = `pin${this.pinStuck ? ' is-stuck' : ''}${this.pinOpen ? ' is-open' : ''}`
    return (
      // 哨兵在 pin **外面**、紧贴它上面。判据不能是 pin 自己 —— 它一旦钉住就永远留在视口里,
      // 拿它当判据永远判不出"已经钉住了"。
      `<div class="pin__probe"></div>
      <div class="${cls}" data-act="brief-pin">
        <div class="sec__head"><span>简报<span class="pin__n"> · ${items.length} 条</span></span><span class="pin__more" aria-hidden="true">⌄</span></div>
        <div class="card">${body}</div>
      </div>`
    )
  }

  /**
   * 「通知」那一节 —— 开关 + 一句说明。
   *
   * **为什么摆在秘书屏**:这一屏说的就是"她主动找你"这件事(需要你关注 / 等你发的回复 /
   * 待裁决),而推送是它的延伸 —— 你不在电脑前时,那几件事怎么找到你。摆在这儿它和上下文
   * 是同一回事;摆顶栏就成了一颗和三屏都无关的按钮(而且顶栏那三列已经满了)。
   *
   * ⚠️ **不支持时整节不渲染**(同这一屏别的类目那条定稿):摆一个按下去只会说"开不了"的开关,
   *    比不摆更糟。而"iOS 得先装到主屏"那一档**要渲染** —— 那句话是可执行的,他照着做就能开。
   *
   * 状态是异步查出来的(`push.state()` 要问 SW registration),所以这里画的是**上一次查到的**
   * 那一档,首屏可能是 null(什么都不画),`refreshPush()` 查完会重画。这没有闪烁问题:
   * 它在这一屏的下半部分,不在首屏视口里。
   */
  private notifSection(): string {
    if (!pushSupported() || !this.notif) return ''
    const l = pushLabel(this.notif)
    const btn =
      l.action === 'enable'
        ? `<button data-act="push-on"${this.notifBusy ? ' disabled' : ''}>${this.notifBusy ? '开着…' : '开启'}</button>`
        : l.action === 'disable'
          ? `<button data-act="push-off"${this.notifBusy ? ' disabled' : ''}>关掉</button>`
          : ''
    return section(
      true,
      '通知',
      `<div class="row">
        <div class="row__main">
          <div class="row__t">${esc(l.text)}</div>
          ${l.hint ? `<div class="row__s row__s--wrap">${esc(l.hint)}</div>` : ''}
          ${this.notifErr ? `<div class="row__s row__s--wrap" style="color:var(--bad)">${esc(this.notifErr)}</div>` : ''}
        </div>
        <div class="acts">${btn}</div>
      </div>`
    )
  }

  /**
   * 重查一次通知那一档。**每次 refresh 都查** —— 权限可能在系统设置里被改掉,而那件事
   * 网页收不到任何通知(没有 permission 的 change 事件可靠地覆盖 iOS)。
   */
  async refreshPush(): Promise<void> {
    if (!pushSupported()) return
    const next = await pushState()
    if (next === this.notif) return
    this.notif = next
    this.render()
  }

  /** 盯哨兵:它被滑出 `.pane` 顶边 = 简报开始钉住。 */
  private watchPin(): void {
    this.pinIO?.disconnect()
    this.pinIO = null
    const probe = this.host.querySelector('.pin__probe')
    const root = this.host.closest('.pane')
    if (!probe || !root || typeof IntersectionObserver === 'undefined') return
    this.pinIO = new IntersectionObserver(
      (es) => {
        const e = es[es.length - 1]
        if (!e) return
        // ⚠️ 这一屏被切走时(`display:none`)root 的高是 0,IO 会报"没相交" —— 那**不是**
        //    "钉住了"。不挡住的话切去待办再切回来,简报会以紧凑态开场。
        if (!e.rootBounds || e.rootBounds.height === 0) return
        this.setStuck(!e.isIntersecting)
      },
      { root, threshold: 0 }
    )
    this.pinIO.observe(probe)
  }

  private setStuck(stuck: boolean): void {
    if (stuck === this.pinStuck) return
    this.pinStuck = stuck
    // 滑回顶部 = 回到完整态,手动展开那一下也就此作废 —— 下次滑下去照样先收紧。
    if (!stuck) this.pinOpen = false
    this.applyPin()
  }

  /**
   * 把钉住/展开这两档落到 DOM 上。**只动那一块的 class 和补偿高度,不重画** —— 重画会把
   * 草稿框里改到一半的字和对话的滚动位置弄丢(那两样都是 render 才会重建的)。
   *
   * ⚠️ 那行 `marginBottom` 是这件事唯一不显然的地方,别当成手滑删掉:
   *    sticky 的元素**仍然占着流内的高度**,所以一收紧(藏掉问候、meta 收成单行)它的流内
   *    高度就变矮,下面所有内容当场往上跳一截 —— 而收紧恰好发生在手指正滑动的那一刻。
   *    这里把差出来的那点补成 margin-bottom,于是**流内总高恒等于"没钉住时"的高**,下面的
   *    内容一动不动;肉眼看到的只是钉住那块自己变矮、把底下本来就在那儿的内容露出来。
   *    补偿量必须现量(问候几行、几条 meta 会换行都不定),所以是 JS 而不是一个写死的常数。
   *    另一条路是收紧的同时改 `pane.scrollTop` 补回来 —— **别走**:iOS 上惯性滚动中途写
   *    scrollTop 会把惯性掐断,表现是"滑着突然停住"。
   */
  private applyPin(): void {
    const pin = this.host.querySelector('.pin') as HTMLElement | null
    if (!pin) return
    // 顺序要紧:补偿量**先算好**(在副本上量,不动真元素),再和 class 一起落下去 ——
    // 中间不留任何一帧"流内高度不对"的布局。
    const pad = this.pinPad(pin)
    pin.classList.toggle('is-stuck', this.pinStuck)
    pin.classList.toggle('is-open', this.pinOpen)
    // ⚠️ 带小数,别 `Math.round`:布局高度本来就是分数像素,补偿量取整就差那半个像素 ——
    //    实测那半个像素会让 `scrollTop` 跟着挪 1~2px(浏览器的 scroll anchoring 在收拾这个
    //    差额),于是"下面的内容一动不动"变成"抖一下"。
    pin.style.marginBottom = `${pad.toFixed(3)}px`
  }

  /**
   * 当前这一档该补多少 —— 基准是**没钉住时**那个高度(`base - 现在`),**在一份离线副本上量**。
   *
   * 两条踩过的:
   *  · 别改回"在真元素上切一次、量一下、再切回来":中途会有一次**流内高度不对**的布局,
   *    浏览器的 scroll anchoring 会趁那一下把 `scrollTop` 挪走几 px(实测 2px),于是"点开/
   *    收起时下面的内容一动不动"就差着几 px 不成立了。副本是 `position: absolute`(脱离流)、
   *    挂在 pin 的父节点下、宽度照抄,量出来的数和真元素一致。
   *  · **基准必须是"没钉住"那一态,而且这个数可以是负的。** 钉住时节头会多出「· N 条」和那颗
   *    箭头,整行因此高 3px —— 也就是说"钉住 + 展开"比"没钉住的完整态"还高一点。第一版拿
   *    "没钉住的完整态"当展开态的高度、把补偿钳到 ≥0,于是点开那一下下面的内容就往下挪 3px
   *    (实测 scrollTop 320 → 323)。别再钳。
   */
  private pinPad(pin: HTMLElement): number {
    const ghost = pin.cloneNode(true) as HTMLElement
    // 量高度一律用 `getBoundingClientRect()`,**不用 offsetHeight** —— 后者是取整过的整数,
    // 差出来的那半个像素就是"下面的内容抖一下"。
    const h = (): number => ghost.getBoundingClientRect().height
    ghost.style.cssText = `position:absolute;top:0;left:0;visibility:hidden;pointer-events:none;margin:0;width:${pin.getBoundingClientRect().width}px`
    ghost.classList.remove('is-stuck', 'is-open')
    pin.parentElement?.appendChild(ghost)
    const base = h()
    ghost.classList.toggle('is-stuck', this.pinStuck)
    ghost.classList.toggle('is-open', this.pinOpen)
    const now = h()
    ghost.remove()
    return base - now
  }

  /** 只重画对话那一块 —— 流式每个 token 都会调它,重画整屏会把输入框里的字和光标弄丢。 */
  private paintChat(): void {
    // ⚠️ id 不能叫 `chat` —— 对话那一屏里也有一个,而 getElementById 只会拿到文档里
    //    第一个(同 pane- 前缀那次撞的是同一类)。
    const box = this.host.querySelector('#butlerchat') as HTMLElement | null
    if (!box) return
    const paneEl = box.closest('.pane') as HTMLElement | null
    // ⚠️ 重画之前问 —— 之后 scrollHeight 就变了。
    const stick = !paneEl || nearBottom(paneEl)
    // 和主对话同一套增量对账(`syncRows`)。**这一处不能落下** —— 两屏共用同一个
    // `MAX_LINES`,那个数 2026-08-13 从 200 抬到了 800,还留着全片 innerHTML 的话,
    // 她说话时这儿就是每个 token 拆建八百个节点。
    //
    // 「正在办…」也当成一行排在末尾:它进同一个数组,对账才还是"第 n 行 ↔ 第 n 个子元素"。
    const html = this.lines.map(msgHtml)
    if (this.busy2) html.push('<div class="msg msg--note">正在办…</div>')
    const fresh = syncRows(box, html, this.painted)
    this.painted = html
    // 只喂新插进来的那几行 —— 老行上的图早换好了(同 chat-view 那处)。
    for (const el of fresh) hydrateImages(el)
    // ```mermaid → 图。**这一处不能落下**:秘书这一屏和主对话走的是同一个 `msgHtml`,
    // 漏了的话同一条回话在两屏上一处是图、一处是代码块。
    for (const el of fresh) void hydrateMermaid(el, () => el.isConnected)
    wireToolToggles(box)
    this.paintStop()
    // 贴底:手机上看的永远是最新那句。
    //
    // ⚠️ 要滚的是外面那个 `.pane`,**不是 `#butlerchat` 自己** —— 后者是一个高度随内容长的
    //    普通 div(`overflow` 是默认值),它的 `scrollTop` 写了等于没写。原来就是那么写的,
    //    症状是"她回完话,屏幕还停在上面"(2026-08-04 用户实测)。会滚的只有 `.pane`
    //    (整个壳定高、内容区自己滚,见 style.css 的 .shell)。
    const pane = this.host.closest('.pane')
    // 贴底**只在本来就贴着底时才做** —— 她一边输出一边把屏幕拽到底,人就没法往上翻
    // (和主对话同一条,判据也是同一个 `nearBottom`)。
    if (pane && stick) pane.scrollTop = pane.scrollHeight
  }

  /**
   * 那颗「停一下」—— 她在办事时才有,**独立重画,不跟着对话走**。
   *
   * ⚠️ 这是它为什么不写在 `paintChat` 那串 innerHTML 里的唯一理由,别"顺手"合并回去:
   *    `paintChat` 是**流式每个 token 都调**的,按钮跟着一起重建的话,手指按下到抬起之间
   *    那个节点已经被换掉了 —— `click` 在规范上要求按下和抬起落在同一个元素上,于是
   *    「点了没反应」。而想停她的时候恰恰是她正在飞速输出的时候,也就是重画最密的时候。
   *    (语音球为同一件事在 main.ts 顶上也被单独拎出来过一次。)
   *    所以这儿只在「该有 / 不该有」真的翻转时才动 DOM,其余每一帧一个字节都不碰。
   *
   * 位置照主对话那颗的定稿(2026-08-06):在对话**下面**、而且在滚动区**里面** —— 她输出时
   * 视口贴着底,按钮放上面就意味着"要停她,先往回滚一整屏"。桌面秘书抽屉后来也照搬了这条
   * (settings.tsx 的 `butler__stopbar`),三处的文案和颜色是同一套,别单独改一处。
   */
  private paintStop(): void {
    const box = this.host.querySelector('#butlerstop') as HTMLElement | null
    // 判据是「现在画着没有」,不是另存一个布尔 —— DOM 就是那个真值,再存一份就会漂。
    if (!box || this.busy2 === !!box.firstChild) return
    box.innerHTML = this.busy2 ? '<div class="sec__head"><span></span><button data-stop style="color:var(--bad)">停一下</button></div>' : ''
    box.querySelector('[data-stop]')?.addEventListener('click', () => void this.stop())
  }

  /**
   * 停下秘书这一段(`butler.interrupt`)。
   *
   * 2026-08-09 接上 —— 在这之前它是 40 条远程 op 里**唯一**手机端没接的一条:主对话有「停一下」、
   * 桌面抽屉有「停一下」,只有手机上的秘书跑偏了只能干看着。
   *
   * 错误**吞掉**,同主对话那颗(chat-view 的 `stop`):真没停下来的话,下一条 `busy` 广播会把
   * 按钮纠正回来;而这时候往时间线末尾插一句「没停下来」,插在的正是她还在刷字的地方 ——
   * 那行会立刻被后面的输出推走,只留下一次白闪。
   */
  /**
   * 开/关通知。
   *
   * ⚠️ **第一行就调 `pushEnable`,前面不许插 await**(连 `this.render()` 都不行)——
   *    `Notification.requestPermission()` 要在这次点击的调用栈里发起。置灰那一下是在
   *    调起之后才画的,顺序不能反。
   */
  private async togglePush(on: boolean): Promise<void> {
    const c = this.conn()
    if (!c || this.notifBusy) return
    this.notifBusy = true
    const p = on ? pushEnable(c) : pushDisable(c)
    // 现在才画置灰(上面那行已经把权限请求发出去了)。
    this.render()
    this.notifErr = (await p) ?? ''
    this.notifBusy = false
    // 重查一次真实状态 —— **不信"我刚开成了"那个推断**:权限可能被系统拦下、订阅可能没上去,
    // 而这一屏该显示的是真相(同 `paintStop` 里"DOM 就是那个真值"那条)。
    this.notif = await pushState()
    this.render()
  }

  private async stop(): Promise<void> {
    try {
      await this.conn()?.ask('butler.interrupt')
    } catch {
      /* 停不下来就算了,下一条 busy 会纠正显示 */
    }
  }

  private attRow(i: Attention): string {
    return `
      <div class="row">
        <div class="row__main">
          <div class="row__t">${esc(i.title)}</div>
          ${i.meta ? `<div class="row__s row__s--wrap">${esc(i.meta)}</div>` : ''}
        </div>
        <div class="acts">
          ${i.url ? `<button data-act="join" data-url="${esc(i.url)}">加入</button>` : ''}
          ${i.taskId ? `<button data-act="att-done" data-id="${i.taskId}">✓</button>` : ''}
          ${
            // IM 那条:让她起草一条回复。**只到草稿** —— 发送始终是你在「等你发的回复」
            // 那一节按的那一下(她根本没有发消息的工具,见 butler-tools 的注册守卫)。
            i.chatId ? `<button data-act="att-reply" data-id="${esc(i.id)}">她来回</button>` : ''
          }
          <button data-act="att-ok" data-id="${esc(i.id)}">知道了</button>
        </div>
      </div>`
  }

  private propRow(p: Proposal): string {
    return `
      <div class="row">
        <div class="row__main">
          <div class="row__t">${esc(p.title)}</div>
          ${p.notes ? `<div class="row__s row__s--wrap">${esc(p.notes)}</div>` : ''}
        </div>
        <div class="acts">
          <button data-act="accept" data-id="${esc(p.id)}">加入清单</button>
          <button data-act="drop" data-id="${esc(p.id)}">忽略</button>
        </div>
      </div>`
  }

  private draftRow(d: Draft): string {
    // 「在回哪一句」必须显示 —— 看不见原话就没法判断这条草稿对不对,那就成了闭着眼睛发消息。
    // ⚠️ 所以原话缺了的时候要**明说**,不能画一个空的引用块:空块和"这条本来就没引原话"
    //    长得一模一样,而这一屏右边那颗按钮是真的往 IM 发消息(全表唯一一条对外说话的 op)。
    //    这一行是 2026-10-09 把 `Draft` 从手抄件换成 `Partial<ReplyDraft>` 之后露出来的 ——
    //    原来那份把 `quote` 声明成必填,缺了就直接把 `undefined` 画进去。
    const quote = d.quote ?? ''
    return `
      <div class="draft">
        <div class="draft__to">回给「${esc(d.chatName || '飞书')}」</div>
        <div class="draft__quote">${quote ? esc(quote) : '原话没取到 —— 先去飞书里看一眼再发'}</div>
        <textarea class="input input--area draft__text" data-draft="${esc(d.id)}" rows="3">${esc(d.text ?? '')}</textarea>
        <div class="draft__acts">
          <button class="btn btn--sm" data-act="send" data-id="${esc(d.id)}">发出去</button>
          <button class="btn btn--sm btn--ghost" data-act="discard" data-id="${esc(d.id)}">不发了</button>
        </div>
      </div>`
  }

  private wire(): void {
    for (const el of Array.from(this.host.querySelectorAll('[data-act]'))) {
      el.addEventListener('click', () => {
        const e = el as HTMLElement
        const id = e.dataset.id ?? ''
        switch (e.dataset.act) {
          case 'att-ok':
            return void this.run('butler.dismiss-attention', { id })
          case 'att-all':
            return void this.run('butler.dismiss-all-attention', {})
          case 'att-done':
            return void this.run('tasks.complete', { id })
          case 'att-reply': {
            const it = this.items.find((x) => x.id === id)
            if (!it) return
            // 说清"回哪一条" —— 她要能定位到那条消息,而不是凭标题猜。
            void this.say(`帮我给「${it.chatName ?? '飞书'}」里${it.sender ?? '对方'}那条起草一条回复,先给我看草稿,不要直接发。原话:${it.text ?? it.title}`)
            return
          }
          case 'brief-pin':
            // 钉住时点一下 = 展开/收起。**没钉住的时候这一下什么都不该发生** —— 那会儿它
            // 本来就是完整的,收起来只会让人以为自己碰坏了什么。
            if (!this.pinStuck) return
            this.pinOpen = !this.pinOpen
            return this.applyPin()
          // ⚠️ **不走 `this.run()`** —— 那个会 `await` 完再 `refresh()`,而 refresh 是一趟网络。
          //    开通知的第一步是 `Notification.requestPermission()`,它必须在**这次点击的调用栈里**
          //    发起(iOS 上晚一步就静默返回 default,看起来像"他点了取消")。所以这两支直接调,
          //    中间不插任何 await。理由的完整版在 push.ts 头上。
          case 'push-on':
            return void this.togglePush(true)
          case 'push-off':
            return void this.togglePush(false)
          case 'accept':
            return void this.run('butler.accept-proposal', { id })
          case 'drop':
            return void this.run('butler.dismiss-proposal', { id })
          case 'discard':
            return void this.run('butler.discard-reply', { id })
          case 'send': {
            // 以**框里的文字**为准:用户改过就发改后的(主进程也按这个口径)。
            const box = this.host.querySelector(`[data-draft="${CSS.escape(id)}"]`) as HTMLTextAreaElement | null
            return void this.run('butler.send-reply', { id, text: box?.value ?? '' })
          }
          case 'join': {
            // 加入会议 = 打开外部链接。**手机上就交给系统浏览器** —— 内嵌一个 webview
            // 去开视频会议既打不开也没意义。
            const url = e.dataset.url
            if (url) window.open(url, '_blank', 'noopener')
            return
          }
        }
      })
    }
  }
}
