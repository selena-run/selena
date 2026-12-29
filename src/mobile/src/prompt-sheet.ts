// 权限卡 / 她问你一句 —— 手机上是从底部升起的一张卡。
//
// ⚠️ **2026-08-09 起它不再是全局浮层**(用户拍板)。原来的做法是"不管你在哪一屏都盖上来",
// 理由是 agent 卡在那儿等你、而你可能正在看待办。那条理由本身没错,但它换来的毛病更硬:
// 要答那一句,人几乎总得**先看看聊天记录**(她问的是"用哪个方案",答案在上文里)—— 而这张
// 盖住整屏的卡恰恰把上文挡死了。现在:
//
// ① **只在那一段自己的详情页里弹**(`setVisible`)。别的屏上它安静排队,而"哪一段在等你"
//    由列表那一层的呼吸点说出来(chat-view 的 `.crow__wait`,同电脑端标签条的做法)——
//    于是"你不知道要切过去"这件事仍然有人管,只是换了个不挡路的说法。
// ② **能折叠**。折起来只剩底部一条,聊天记录整个露出来;那条上写着还在等什么,点一下回来。
//    折叠态**不算答过** —— 卡还在队列里,agent 照旧停着。
// ③ 谁先答谁算。同一张卡也投给了电脑,那边先答了就会广播「已解决」,这里当场撤掉 ——
//    不撤的话你去点,收到的是静默无效。
// ④ **四档全给,包括「永久允许」**(2026-08-03 用户拍板)。它写的是以后每一次对话、
//    每一次启动都生效的规则 —— 所以把它**会写进哪儿**直接印在按钮下面,让作用域看得见,
//    而不是靠不给按钮来回避。
// ⑤ 危险的那一下要**看得见是什么命令**,不能只有一句"运行一个命令"。

import { answersForQuestions } from '@shared/agent'
import { mdHtml } from './md'
import type { Conn } from './net'

interface Card {
  requestId: string
  runId: string
  kind: 'perm' | 'ask'
  title: string
  detail: string
  danger: boolean
  /**
   * 这张卡是 ExitPlanMode(方案确认)—— `detail` 装的是**她写的方案正文**(markdown),
   * 不是"这条命令长什么样"那种技术细节。电脑端这一种早就摊开成一整块渲染过的
   * markdown(App.tsx 的 PlanView),手机这儿以前混进了通用权限卡的 `<pre>{esc(...)}</pre>`
   * 分支 —— 于是方案在手机上显示成一堆 `#`/`*` 源码(2026-08-17 用户截图报的)。
   */
  isPlan: boolean
  /**
   * main 说这一档**可以**给「本次运行都允许」吗(PermissionRequest.allowAlways)。
   *
   * ⚠️ 从前这颗按钮是**无条件**画的,而这个字段电脑端一直在看 —— 于是同一张卡在两块屏幕上
   * 给的档位不一样。2026-08-29 用户报的那次就是这么来的:宿主执行(`run_on_host`)当时刻意
   * `allowAlways:false`,电脑端因此只有「允许 / 拒绝」,手机上却还摆着一颗 —— 点下去 main
   * 那边判成了拒绝。两半边分别修了:main 认"四档 allow 都是同意",这半边则**按字段画**,
   * 不再无条件摆那颗按钮。
   *
   * (那张卡本身在 2026-09-02 已经放开成 `allowAlways:true` + 带 `persistRule` 了,见
   * `main/harness/host-exec.ts` 的 `hostExecPermissionRequest`。**但这条规矩和那次放开无关**:
   * 该不该给这一档由 main 说了算,这儿只负责照着画。)
   */
  allowAlways: boolean
  /** 「永久允许」会写下的那条规则(main 算好随卡下发)。没有就不给那颗按钮。 */
  persistRule?: string
  /** ask 专用:每个问题的选项。 */
  questions?: Array<{
    id?: string
    header?: string
    question: string
    /** 这一题可以多选 —— 多选就不能"点一下就发出去"。 */
    multiSelect?: boolean
    options?: Array<{ label: string }>
  }>
  /** ask 专用、**不上线**:这张卡上每题已经点了什么(题序 → 选中的 label)。 */
  picked?: Record<number, string[]>
}

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string)

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/** 权限卡的原始形状(PermissionRequest)→ 手机上要显示的东西。 */
export function cardFromPermission(req: Record<string, unknown>): Card | null {
  const requestId = str(req['requestId'])
  if (!requestId) return null
  return {
    requestId,
    runId: str(req['runId']),
    kind: 'perm',
    title: str(req['summary']) || str(req['tool']) || '要不要让它做这件事?',
    // 危险动作必须看得见**具体是什么** —— 一句"运行一个命令"等于让你闭着眼睛点同意。
    detail: str(req['technical']) || str(req['detail']),
    isPlan: req['tool'] === 'ExitPlanMode',
    // ⚠️ 判据是 `'irreversible'`。协议里 `danger` 只有 `'normal' | 'irreversible'` 两个值
    //    (shared/agent.ts),而这儿原来判的是 `'high' / 'danger'` —— 两个**谁都不会发**的字符串,
    //    于是手机上那条红头 + ⚠️ 从来没亮过:递归强删、`run_on_host` 这些卡在手机上和
    //    "改个文件"长得一模一样。(单测里的 fixture 也写着 `danger:'high'`,所以它一直是绿的
    //    ——假 fixture 一起改掉了。)
    danger: req['danger'] === 'irreversible',
    // 没给 = 不给那颗按钮(fail-closed):一次点击放行一整类操作,得由 main 明确说可以。
    allowAlways: req['allowAlways'] === true,
    // ⚠️ 规则字符串**永远来自 main**,手机给不出 —— 坏掉的界面也只能持久化 main 自己
    //    刚描述过的那一条(桌面端那颗「永久允许」立的规矩,这里照抄)。
    ...(str(req['persistRule']) ? { persistRule: str(req['persistRule']) } : {})
  }
}

export function cardFromQuestion(q: Record<string, unknown>): Card | null {
  const requestId = str(q['requestId'])
  if (!requestId) return null
  const questions = Array.isArray(q['questions']) ? (q['questions'] as Card['questions']) : []
  return {
    requestId,
    runId: str(q['runId']),
    kind: 'ask',
    // 只有一题时题目本身就是标题(别在卡里把同一句话印两遍);多题时给一句总的。
    title: (questions?.length ?? 0) > 1 ? '她问你几件事' : questions?.[0]?.question || '她问你一句',
    detail: '',
    isPlan: false,
    danger: false,
    allowAlways: false, // ask 卡没有这一档(它不是放权,是回答一个问题)
    questions,
    picked: {}
  }
}

/** 这张卡是不是「点一下就发出去」那种:一道题、且不是多选。 */
function oneTap(card: Card): boolean {
  const qs = card.questions ?? []
  return qs.length === 1 && !qs[0]?.multiSelect
}

const unanswered = (card: Card): number =>
  (card.questions ?? []).filter((_, qi) => (card.picked?.[qi] ?? []).length === 0).length

const allPicked = (card: Card): boolean => (card.questions ?? []).length > 0 && unanswered(card) === 0

export class PromptSheet {
  private queue: Card[] = []
  /**
   * 此刻这块屏在看**哪一段**(对话详情页的 tabId / 秘书屏的 BUTLER_RUN_ID)。
   * `null` = 不在任何一段的详情页里(列表、待办),那时一张卡都不弹。
   */
  private visible: string | null = null
  /**
   * 折起来的那几张(按 requestId)。**记 requestId 而不是一个全局布尔**:折了第一张之后
   * 第二张来了应该照常弹开 —— 你折的是"这一张先放着",不是"以后都别弹"。
   */
  private folded = new Set<string>()

  constructor(
    private readonly host: HTMLElement,
    private readonly conn: () => Conn | null,
    /** 队列变了就喊一声 —— 列表那一层拿它画呼吸点(哪几段在等你)。 */
    private readonly onQueue: (runIds: string[]) => void = () => {}
  ) {}

  add(card: Card | null): void {
    if (!card || this.queue.some((c) => c.requestId === card.requestId)) return
    this.queue.push(card)
    this.render()
  }

  /**
   * ③ 别的屏幕先答了(或这一轮被中断)—— 撤掉。
   *
   * 返回被撤掉那张卡的**去处**(`null` = 这张卡本来就不在这台设备的队列里,比如手机
   * 断线期间电脑答的)。main.ts 拿它决定要不要顺手刷一次 `chat.open`:
   * ExitPlanMode 一批准,`tab.mode` 会从「先给方案」跳到「放手做」(见 App.tsx 的
   * `decidePlan`),而手机这边的档位胶囊只在 `chat.open`/`refresh()` 时才重新问一遍
   * —— 不是每条广播都认(REMOTE_CHANNELS 没有"档位变了"这一条),白等一次重连才会更新
   * (2026-08-17 用户报的:电脑上确认方案切到「放手做」,手机还停在「先给方案」)。
   */
  resolve(requestId: string): { runId: string; isPlan: boolean } | null {
    const hit = this.queue.find((c) => c.requestId === requestId)
    const before = this.queue.length
    this.queue = this.queue.filter((c) => c.requestId !== requestId)
    this.folded.delete(requestId)
    if (this.queue.length !== before) this.render()
    return hit ? { runId: hit.runId, isPlan: hit.isPlan } : null
  }

  /**
   * 这块屏此刻在看哪一段 —— 卡只在**它自己那一段**的详情页里弹。
   *
   * ⚠️ 切走**不清队列**:卡还在,agent 还停着,只是这会儿不占你的屏。切回来就还在那儿。
   */
  setVisible(runId: string | null): void {
    if (this.visible === runId) return
    this.visible = runId
    this.render()
  }

  /** 有卡在等的那些 runId(去重)。列表那一层照着它画呼吸点。 */
  waitingRuns(): string[] {
    return [...new Set(this.queue.map((c) => c.runId).filter(Boolean))]
  }

  /** 此刻正弹着的那张(没有就是 null)—— 队列里**属于当前这一段**的第一张。 */
  private top(): Card | null {
    if (!this.visible) return null
    return this.queue.find((c) => c.runId === this.visible) ?? null
  }

  /**
   * 把这张卡上已经点的东西发出去。
   *
   * ⚠️ 表的键走 `answersForQuestions`(shared),**题目原文**做键 —— 用 header 做键的话
   * SDK 一题都对不上,工具回一句"用户没有回答",而人明明点了(用户实测两次)。
   */
  private send(card: Card): void {
    void this.answer(card, {
      answer: { kind: 'answer', answers: answersForQuestions(card.questions ?? [], (i) => card.picked?.[i]) }
    })
  }

  private async answer(card: Card, value: Record<string, unknown>): Promise<void> {
    this.queue = this.queue.filter((c) => c.requestId !== card.requestId)
    // 折叠态是**这张卡**的一次性状态。不清的话:送不出去时它被放回队列(下面那个 catch),
    // 而它一回来就是折着的 —— 一张"报错之后自己缩成一条"的卡没人看得懂。
    this.folded.delete(card.requestId)
    this.render()
    try {
      await this.conn()?.ask('prompt.answer', { id: card.requestId, kind: card.kind, ...value })
    } catch {
      // 送不出去就把卡放回去 —— 悄悄吞掉的话,agent 那边还卡着而你以为答过了。
      this.queue.unshift(card)
      this.render()
    }
  }

  private render(): void {
    // 队列变了(来卡、答掉、被别处答掉)就往上喊一声 —— 列表那一层照着它画呼吸点。
    // 放在 render 的第一行是因为**每条改队列的路都以 render 收尾**,不会漏掉哪一条。
    this.onQueue(this.waitingRuns())

    const card = this.top()
    if (!card) {
      this.host.innerHTML = ''
      this.host.classList.remove('is-on')
      return
    }
    this.host.classList.add('is-on')

    // ② 折起来的样子:只剩一行。**仍然占着这一行**(不是消失)—— 折叠不等于答过了,
    //    agent 还停在那儿等你,而一张"看不见也没被答掉"的卡是这条链路上最坏的失效。
    if (this.folded.has(card.requestId)) {
      this.host.innerHTML = `
        <button class="sheet--fold" data-expand>
          <span class="crow__wait"></span>
          <span class="sheet__foldt">${card.danger ? '⚠️ ' : ''}${esc(card.title)}</span>
          <span class="sheet__folda">展开</span>
        </button>`
      this.host.querySelector('[data-expand]')?.addEventListener('click', () => {
        this.folded.delete(card.requestId)
        this.render()
      })
      return
    }

    const mine = this.queue.filter((c) => c.runId === card.runId).length
    const others = this.queue.length - mine
    this.host.innerHTML = `
      <div class="sheet">
        <div class="sheet__bar">
          <div class="sheet__head${card.danger ? ' is-danger' : ''}">${card.danger ? '⚠️ ' : ''}${esc(card.title)}</div>
          <!-- 收起来看聊天记录 —— 她问的那句话,答案十有八九在上文里。 -->
          <button class="sheet__fold" data-fold aria-label="收起,先看聊天记录">⌄</button>
        </div>
        ${
          // ⚠️ 方案确认(ExitPlanMode)那一种 detail 是她写的方案正文(markdown),
          // 要按 md 渲染;别的权限卡那一种是「这条命令/入参长什么样」,原样按等宽字排出来
          // 才对得上「这是原始技术细节」这句潜台词 —— 两种混用同一个 pre 就会把方案
          // 显示成一堆 # / * 源码(2026-08-17 用户截图报的)。
          card.detail
            ? card.isPlan
              ? `<div class="sheet__plan md">${mdHtml(card.detail)}</div>`
              : `<pre class="sheet__detail">${esc(card.detail)}</pre>`
            : ''
        }
        ${
          card.kind === 'ask'
            ? (card.questions ?? [])
                .map(
                  (q, qi) => `
          <div class="sheet__q">
            ${/* 只有一题时题目已经在头上了,别印第二遍 */ (card.questions?.length ?? 0) > 1 ? `<div>${esc(q.question)}</div>` : ''}
            ${(q.options ?? [])
              .map(
                (o, oi) =>
                  `<button data-ans="${qi}:${oi}"${(card.picked?.[qi] ?? []).includes(o.label) ? ' class="is-on"' : ''}>${esc(o.label)}</button>`
              )
              .join('')}
          </div>`
                )
                .join('') +
              // 点一下就发出去只对**一道单选题**成立(手机上最常见的那种)。多题或可多选时
              // 必须等人点「发出去」—— 否则第一下就把整张卡答掉,其余几题**静默丢弃**
              // (原来正是这样:多题卡在手机上只答得出第一题)。
              (oneTap(card)
                ? '<div class="sheet__acts"><button data-skip="1">这个我说不好,你定</button></div>'
                : `<div class="sheet__acts">
                     <button class="is-primary"${allPicked(card) ? '' : ' disabled'} data-send="1">发出去</button>
                     <button data-skip="1">这个我说不好,你定</button>
                   </div>
                   ${allPicked(card) ? '' : `<p class="sheet__note">还有 ${unanswered(card)} 题没选</p>`}`)
            : `<div class="sheet__acts">
                 <button class="is-primary" data-do="allow">允许这一次</button>
                 ${card.allowAlways ? '<button data-do="allow-always">本次运行都允许</button>' : ''}
                 ${
                   card.persistRule
                     ? `<button data-do="allow-persist">永久允许<small>${esc(card.persistRule)}</small></button>`
                     : ''
                 }
                 <button data-do="deny">不要</button>
               </div>
               ${card.persistRule ? '<p class="sheet__note">「永久允许」会写进 设置 → 模型 → 额外放行的工具,以后每次对话都生效</p>' : ''}`
        }
        ${mine > 1 ? `<p class="sheet__note">这一段还有 ${mine - 1} 张在排队</p>` : ''}
        <!-- 别的对话里也有卡在等 —— **要说出来**:那几张现在不弹了(只在各自的详情页里弹),
             不说的话它们就成了"没人知道的等待",而 agent 一直停着。列表上那几行有呼吸点。 -->
        ${others > 0 ? `<p class="sheet__note">另外 ${others} 张在别的对话里等你</p>` : ''}
      </div>`

    this.host.querySelector('[data-fold]')?.addEventListener('click', () => {
      this.folded.add(card.requestId)
      this.render()
    })
    for (const el of Array.from(this.host.querySelectorAll('[data-do]'))) {
      el.addEventListener('click', () => void this.answer(card, { behavior: (el as HTMLElement).dataset.do }))
    }
    for (const el of Array.from(this.host.querySelectorAll('[data-ans]'))) {
      el.addEventListener('click', () => {
        const [qi, oi] = (el as HTMLElement).dataset.ans!.split(':').map(Number)
        const q = card.questions?.[qi!]
        const label = q?.options?.[oi!]?.label
        if (!q || !label) return
        const cur = card.picked?.[qi!] ?? []
        // 可多选的那题:再点一下是**取消**这一项;单选:换成这一项。
        const next = q.multiSelect
          ? cur.includes(label)
            ? cur.filter((l) => l !== label)
            : [...cur, label]
          : [label]
        card.picked = { ...card.picked, [qi!]: next }
        if (oneTap(card)) return void this.send(card)
        this.render() // 让选中的那颗亮起来 / 让「发出去」可点
      })
    }
    for (const el of Array.from(this.host.querySelectorAll('[data-send]'))) {
      el.addEventListener('click', () => void this.send(card))
    }
    // 「你定」= cancel。**必须有这一颗** —— 没有它,一张答不上来的卡就把 agent 永久停在
    // 那儿(桌面端能跳过,手机端此前跳不过)。
    for (const el of Array.from(this.host.querySelectorAll('[data-skip]'))) {
      el.addEventListener('click', () => void this.answer(card, { answer: { kind: 'cancel' } }))
    }
  }
}
