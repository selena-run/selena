// 待办那一屏。
//
// 分桶口径**照抄桌面端**(逾期 / 今天 / 以后),因为两边看的是同一份数据 ——
// 手机上说"今天 3 件"、电脑上说 5 件,那不是两种视角,是有一边在骗人。
//
// 行上的动作只给三样:✓完成 / →明天 / ⏱计时 —— 一秒钟一下,不用看清屏幕。
// **点这一行本身 = 打开详情**(2026-08-08,见 task-sheet.ts):编辑要键盘、日期控件和一屏字段,
// 那些东西都在那一屏上,清单这里一个字段都不摊开。
//
// ⚠️ 在这之前点一行是"就地展开 `sourceInfo + notes` 那段小字",于是**没有备注的待办点了什么都
// 不发生**(绝大多数都没有)—— 用户报的正是这件事。展开态那个 `open` 集合跟着一起删了。
//
// 行首那枚**来源图标**(2026-08-07)和电脑端是同一枚 —— 几何、名字、色档全取自
// `@shared/task-sources`。同时**去掉了副行那颗「日历会议」胶囊**:图标已经把来源说完了,
// 同一个事实两个说法只会占地方(电脑端 2026-08-01 用同一条理由把来源词标签也收了)。
// 「日历会议」那道金色左边条留着 —— 它标的是整行(且它决定了这一行没有「→明」),不是复述。
//
// 「完成了」那一节**不常驻**:勾掉之后就地划掉、进「刚办完」、约 2.5 秒自己收起来
// (2026-08-03 定稿)。不留着是因为划掉了还杵着会让人怀疑到底生效没有;不立刻消失是因为
// 点错了得有得反悔。历史在电脑上看。
//
// 这一屏**自己没有输入框**(2026-08-09 用户拍板):原来清单顶上还有一排「记一件事」+「明细」,
// 而壳底下那条常驻输入排在待办屏本来就是记一件事的(main.ts 的 `submit` 走 `tasksView.say`)——
// 同一件事两个入口,两个占位符还都写着「记一件事」,人得先猜哪个是真的。留下面那条:它挨着
// 键盘和语音球,是拇指够得到的位置,且三屏共用一排、切 tab 时打到一半的字不会跟着没。
// 「明细」那颗键跟着搬进了那一排(只在待办屏露面,见 main.ts 的 `paintMore`);新建的两条路
// 仍然是回车 = 立刻记下、「明细」= 记下之后进详情配时间,一个字都没少。
//
// 「以后」**默认收起**(2026-08-05):手机上这一屏要回答的是"现在该干什么",而「以后」是
// 一份会长到十几条的清单,摊开着把逾期/今天挤出首屏。只折叠它一节 —— 逾期和今天恰恰是
// 你打开这一屏要看的,收起来没有价值,还多一个把它们误触收掉的机会。收起时**不渲染行**
// (不是 `hidden`):行里那颗 ✓ 在 DOM 里就有被误按的可能,而这一节本来就不该被顺手勾掉。
// 展开状态只活在实例上 —— 重连时 main.ts 会把 TasksView 整个丢掉重建,那时回到默认收起,
// 这是刻意的(默认收起才是这条改动的意思)。做法和桌面端「已完成」那一节同构(见
// renderer/src/tasks.tsx 的 `tv-sect-h--btn`:节头当按钮 + 收起时**不渲染**列表,也不是
// `hidden`);**桌面端的「以后」眼下仍然是摊开的** —— 那儿一屏放得下十几条,没有同样的毛病。

import { glyphMarkup, sourceInfo } from '@shared/task-sources'
import { meetingUrlOf } from '@shared/tasks'
import type { Conn } from './net'
// 发件箱**直接 import,不经过 `Conn`** —— 它是这台设备本地的东西(落盘、跟连接无关),
// 而要数它的时候恰恰是没连上的时候(理由记在 net.ts 的 `Conn` 上)。
import { size as outboxSize } from './outbox'
import { ageText } from './snapshot'
// ⚠️ **只 import 类型** —— 详情那一屏是**按需取**的(见 `openDetail`):它 10kB 出头,而冷启动
//    的入口有一道 125kB 的闸(boundary.test.ts),清单这一屏在第一次点开某一行之前压根用不到它。
//    `import type` 编译后整句消失,所以这行不会把它拖进入口(同 scan.ts 里 jsQR 那条)。
import type { PhoneSnapshot, PhoneTask, TaskSheet } from './task-sheet'

/**
 * 待办和快照的形状**声明在 task-sheet.ts**,两屏共用(详情那一屏用得更全:会议室、等别人、
 * 重复规则的内容)。清单这里只是取个短名 —— 各写一份的话,加一个字段就得记得改两处,
 * 而漏掉的那一处是静默读到 undefined。
 */
type Task = PhoneTask
type Snapshot = PhoneSnapshot

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string)

/** 今天零点。分桶的边界 —— 「逾期」= 早于它,和桌面端 bucketOf 同一个口径。 */
function midnight(d = new Date()): number {
  const x = new Date(d)
  x.setHours(0, 0, 0, 0)
  return x.getTime()
}

function fmtTime(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  if (midnight(d) === midnight()) return hm
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hm}`
}

export type Bucket = 'overdue' | 'today' | 'later' | 'done'

/** 一条待办归哪一桶。**导出是为了单测** —— 这个口径两端必须一致。 */
export function bucketOf(t: Task, doneStates: Set<string>, now = Date.now()): Bucket {
  if (t.state && doneStates.has(t.state)) return 'done'
  const at = t.scheduled ?? t.deadline
  if (!at) return 'later'
  const ms = Date.parse(at)
  if (Number.isNaN(ms)) return 'later'
  if (ms < midnight(new Date(now))) return 'overdue'
  if (ms < midnight(new Date(now)) + 86_400_000) return 'today'
  return 'later'
}

const SECTIONS: Array<[Bucket, string]> = [
  ['overdue', '逾期'],
  ['today', '今天'],
  ['later', '以后']
]

/** 唯一可折叠的那一节。**导出是为了单测和探针共用同一个真值**,别在别处再写一遍 'later'。 */
export const FOLDABLE: Bucket = 'later'

/** 外部日历同步来的会议:时间改不动(改了下次同步就被覆盖回去),所以那颗按钮不给。 */
function isMeeting(t: Task): boolean {
  return t.source?.kind === 'feishu-calendar'
}

export class TasksView {
  private snap: Snapshot = {}
  /** 这份 `snap` 是**什么时候拿到的**(盘上那份带着它当初那个数)。见 ChatView 里的 `listAt`。 */
  private snapAt = 0
  /**
   * 这份 `snap` 是**从盘上捞出来的旧的**。
   *
   * 这一屏尤其不能含糊:一份旧清单上的「今天 3 件」是**按旧的日期分的桶**,过了一夜就全错 ——
   * 而读的人是照着它去办事的。
   */
  private snapStale = false
  private busy = new Set<string>()
  private err = ''
  /** 「以后」收着没有 —— 默认收着。存在实例上,所以 tasks:event 重画一百次也不会自己弹开。 */
  private folded = true
  /** 刚勾掉的那一条 —— 划着线停一会儿,然后自己收起来。 */
  private justDone: Task | null = null
  private fadeTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * 那一条的详情(全屏浮层)。**按需建**:null = 这次会话里还没人点开过任何一行,那 10kB
   * 一个字节都没下载。**这一屏是它唯一的取数入口** —— 见 task-sheet.ts 文件头②。
   */
  private sheet: TaskSheet | null = null
  /**
   * 正在取那段代码的那一次。**必须只有一次** —— 这不是省流量,是条真 bug 的修复:
   *
   * 取代码要几十毫秒,而这期间人完全可能再点一行(手机上点两下太容易了)。没有这道闸时两次
   * 调用都会看到 `sheet === null`,于是在**同一个宿主节点上建出两个 TaskSheet**:后一个把
   * innerHTML 覆盖掉、成了 `this.sheet`,而前一个的点击监听**还挂在那个节点上**,并且记着它
   * 自己那条待办的 id。之后你在详情里点一下「完成」,两个监听都会响 —— 一个办掉你看着的那条,
   * 另一个悄悄办掉**上一条**,而屏幕上一切正常。
   *
   * 钉住它的是 tasks-view.test.ts 里那条「连点两行 ⇒ 一次点击只发一条 op」(去掉这行 `??=`
   * 它当场变成两条,而且第二条带的是另一条待办的 id),外加 e2e 的 TD8。
   */
  private loading: Promise<TaskSheet> | null = null

  // ⚠️ 原来还有第三个参数 `onDuty` —— 往顶栏那条值班条里写「N 件逾期 · 今天还有 N 件」。
  //    2026-08-05 用户拍板把值班条整个拆了(太占地方),这两个数**不搬到别处**:
  //    「逾期」「今天」两节就在下面的清单里,顶栏再说一遍是同一件事占两处地方。
  constructor(
    private readonly host: HTMLElement,
    private readonly conn: () => Conn | null,
    /** 详情浮层挂哪儿(main.ts 里的 `#taskview`,**在 `.shell` 外面** —— 理由见 task-sheet 文件头①)。 */
    private readonly sheetHost: HTMLElement
  ) {}

  /**
   * 详情开着没有。
   *
   * 人从那一屏出来只有一条路 —— 它自己左上角那颗 ←(浮层在 `.shell` 外面,右滑返回够不到,
   * 底部导航也被它盖住)。所以这里**不提供** `closeDetail()`:壳上没有任何一处能够到它,
   * 加一个谁都调不到的方法只是让下一个人以为有第二条退路。这个读数给单测和探针当判据用。
   */
  detailOpen(): boolean {
    return this.sheet?.isOpen() ?? false
  }

  /**
   * 打开某一条的详情 —— 第一次点开时才真去取那段代码。
   *
   * 取失败(网断了 / 那个 chunk 取不到)就在清单上说出来,**不静默**:一次"点了没反应"
   * 比一句错误难查得多。
   */
  private async openDetail(id: string): Promise<void> {
    let sheet: TaskSheet
    try {
      // 单飞:同一次加载被所有并发的点击共用(见 `loading` 上那条注释)。
      this.loading ??= import('./task-sheet').then(
        ({ TaskSheet }) => new TaskSheet(this.sheetHost, this.conn, () => this.refresh())
      )
      sheet = await this.loading
      this.sheet = sheet
    } catch {
      // 取失败要能再试(网断了那一下不该把这个功能永久废掉),所以把那次失败的承诺丢掉。
      this.loading = null
      this.err = '详情这一屏取不下来 —— 网络断了的话连上再点一次。'
      this.render()
      return
    }
    sheet.open(id, this.snap)
  }

  /**
   * 拿盘上那份旧待办先把清单画出来(冷启动,网还没连上)。见 snapshot.ts。
   *
   * ⚠️ **已经有真数据就不覆盖** —— 同 ChatView.seed 里那条理由(本地读和网络那趟在赛跑,
   *    重连那条路会再走一次 `start()`)。
   */
  seed(snap: Snapshot, at: number): void {
    // ⚠️ 空的那份**不画**。画出来是满屏空白加一句「这是 1 小时前的清单」—— 而"一件待办都
    //    没有"和"没拉到"在这一屏上长得一模一样,这时候那条横幅只会让人以为真没有事要办。
    if (!snap.tasks?.length) return
    if (this.snap.tasks?.length) return
    this.snap = snap
    this.snapAt = at
    this.snapStale = true
    this.render()
  }

  /**
   * 此刻清单里这一份 **和它是什么时候拿到的** —— 给 snapshot 落盘用。`null` = 还没有。
   *
   * 时间跟着数据一起交出去,调用方无从把它改成"现在"(见 snapshot.ts 的 `Stamped`)。
   */
  snapshot(): { at: number; rows: Snapshot } | null {
    return this.snap.tasks?.length ? { at: this.snapAt, rows: this.snap } : null
  }

  /** 收到 tasks:event 广播时调 —— 电脑上办掉一件,手机上那一行当场消失。 */
  async refresh(): Promise<void> {
    try {
      this.snap = ((await this.conn()?.ask('tasks.list')) ?? {}) as Snapshot
      // 真数据到了 ⇒ 那条「这是 N 分钟前的」横幅该下去了,时间戳也换成此刻。
      this.snapAt = Date.now()
      this.snapStale = false
      this.err = ''
    } catch (e) {
      // ⚠️ 读不到 ≠ 没有待办。空清单和"连不上"在屏幕上长得一模一样,必须分开说
      // (本仓在这类失效上栽过三次:消息扫描 / 日程同步 / 会议室插件读不到房名)。
      this.err = (e as Error).message
    }
    this.render()
    // 详情那一屏跟着这一份走(它自己不取数)。开着的时候电脑上改了什么,这儿当场跟上;
    // 手指正在某个输入框里时它会自己压后重画,见 TaskSheet.sync。还没建出来就没什么要同步的。
    this.sheet?.sync(this.snap)
  }

  private async run(id: string, op: Parameters<Conn['ask']>[0], arg: Record<string, unknown>): Promise<void> {
    this.busy.add(id)
    this.render()
    try {
      await this.conn()?.ask(op, { id, ...arg })
      // 不在这里改本地快照 —— 等主进程那条 tasks:event 广播回来再重画。
      // 自己先改的话,和广播两处各算一遍,迟早对不上(而且对不上时没人看得出来)。
    } catch (e) {
      this.err = (e as Error).message
    } finally {
      this.busy.delete(id)
    }
    await this.refresh()
  }

  /** 勾掉:先把它挪进「刚办完」,再真去办;约 2.5 秒后那一节自己收起来。 */
  private complete(id: string): void {
    const t = (this.snap.tasks ?? []).find((x) => x.id === id)
    if (t) {
      this.justDone = t
      if (this.fadeTimer) clearTimeout(this.fadeTimer)
      this.fadeTimer = setTimeout(() => {
        this.justDone = null
        this.render()
      }, 2600)
    }
    void this.run(id, 'tasks.complete', {})
  }

  /** 正在计时的那条(同一时刻只有一个)。 */
  private running(): string | null {
    return this.snap.clocks?.find((c) => c.end === null)?.taskId ?? null
  }

  render(): void {
    const doneStates = new Set(this.snap.workflow?.done ?? ['DONE', 'CANCELLED'])
    const all = this.snap.tasks ?? []
    const byBucket = new Map<Bucket, Task[]>()
    for (const t of all) {
      const b = bucketOf(t, doneStates)
      if (b === 'done') continue // 「完成了」不常驻,只有刚勾掉那一条会短暂出现
      const list = byBucket.get(b) ?? []
      list.push(t)
      byBucket.set(b, list)
    }

    const secs = SECTIONS.filter(([b]) => (byBucket.get(b) ?? []).length > 0)
      .map(([b, label]) => {
        const list = byBucket.get(b) ?? []
        // 可折叠的那一节:节头本身就是那颗按钮(整行都能点 —— 11px 的小标题自己太小,
        // 而 iOS 的最小点击尺寸是 44pt,高度由 .sec__head--fold 撑)。收起时**连 .card
        // 一起不渲染**,所以下面那句 `folded ? '' : ...` 才是折叠的全部实现。
        if (b === FOLDABLE) {
          const folded = this.folded
          return `<div>
            <button class="sec__head sec__head--fold" data-act="fold" aria-expanded="${!folded}">
              <span>${label}</span><b>${list.length}<i class="chev${folded ? '' : ' chev--open'}"></i></b>
            </button>
            ${folded ? '' : `<div class="card">${list.map((t) => this.row(t, b)).join('')}</div>`}
          </div>`
        }
        return `<div>
          <div class="sec__head"><span>${label}</span><b>${list.length}</b></div>
          <div class="card">${list.map((t) => this.row(t, b)).join('')}</div>
        </div>`
      })
      .join('')

    // 断线时记的那几件事还在发件箱里(见 outbox.ts)—— **这一条必须说**:它们没发到电脑,
    // 所以 `refresh` 拿回来的清单里根本没有它们。不说的话就是"我记了一件事,按下之后清单
    // 一点变化都没有",读作"它没了"。
    //
    // 数字**只数 `tasks.add`**,不是整个队列的长度:队列里可能还躺着一句给对话的话,
    // 在这一屏把两种加在一起报,那个数就是错的。也刻意用 `--warn` 不用 `--bad`:话没丢,
    // 它就等着 —— 那不是一次失败。
    const queued = outboxSize('tasks.add')
    this.host.innerHTML = `
      ${this.err ? `<div class="banner banner--bad">${esc(this.err)}</div>` : ''}
      ${queued ? `<div class="banner banner--warn">有 ${queued} 件事还没送到电脑上 —— 连上就送。</div>` : ''}
      ${
        // ⚠️ 这句刻意把「今天/逾期可能是错的」说出来:分桶是按**此刻**的零点算的,而行里的
        //    日期是旧的 —— 一份隔夜的快照会把昨天的「今天」照样画成「今天」。
        this.snapStale
          ? `<div class="banner banner--warn">还没连上 —— 这是${esc(ageText(this.snapAt, Date.now()))}存在这台手机上的清单,「今天/逾期」可能已经不准了。</div>`
          : ''
      }
      ${secs}
      ${
        this.justDone
          ? `<div>
              <div class="sec__head"><span>刚办完</span></div>
              <div class="card"><div class="row fading">
                <span class="chk chk--done"></span>
                <div class="row__main"><div class="row__t done-t">${esc(this.justDone.title)}</div></div>
              </div></div>
            </div>`
          : ''
      }
      ${!secs && !this.justDone && !this.err && !queued ? '<p class="empty">清单是空的。</p>' : ''}`

    for (const el of Array.from(this.host.querySelectorAll('[data-act]'))) {
      el.addEventListener('click', (e) => {
        e.stopPropagation()
        const act = (el as HTMLElement).dataset.act!
        // 折叠那颗**没有 data-id**(它对的是一整节、不是一条),所以先接住它再去读 id。
        if (act === 'fold') {
          this.folded = !this.folded
          this.render()
          return
        }
        const id = (el as HTMLElement).dataset.id!
        if (act === 'done') this.complete(id)
        else if (act === 'tomorrow') void this.run(id, 'tasks.reschedule', { scheduled: tomorrowMorning() })
        else if (act === 'in') void this.run(id, 'tasks.clock-in', {})
        else if (act === 'out') void this.run(id, 'tasks.clock-out', {})
        else if (act === 'join') {
          const url = (el as HTMLElement).dataset.url
          // 手机上就交给系统浏览器 —— 内嵌一个 webview 去开视频会议既打不开也没意义。
          if (url) window.open(url, '_blank', 'noopener')
        } else if (act === 'open') {
          // 点这一行 = 打开详情(文件头)。快照从那边喂过去 —— 那一屏不自己取数。
          void this.openDetail(id)
        }
      })
    }
  }

  /**
   * 记一件事 —— **这一屏对外唯一的新建入口**,底部那条输入排(说的、打的、「明细」那颗键)
   * 都从这儿进来(main.ts 的 `submit` / `#qmore`)。`open` = 记完直接进详情。
   */
  async say(text: string, opts: { open?: boolean } = {}): Promise<void> {
    await this.add(text, opts)
  }

  /**
   * 断线时记下的那件事最后**没送到电脑**(见 outbox.ts 的 `FlushResult.dropped`)。
   *
   * 走 `err` 那条红横幅是对的:清单上根本没有这一条(它从没到过电脑),而屏幕上此前那句
   * 「有 N 件事还没送到电脑上 —— 连上就送」是个承诺,不兑现就必须说。标题带在这句里 ——
   * 没有它,人只知道"丢了一件事"却不知道是哪件,那还不如不说。
   */
  notSent(title: string, why: 'stale' | 'failed'): void {
    this.err = `这件事没记上 —— ${why === 'stale' ? '断得太久了,就没再送' : '电脑那边没收'}:「${title}」`
    this.render()
  }

  /**
   * 记一件事。`open` = 记完直接进详情(「明细」那颗键走这条)。
   *
   * ⚠️ **新建仍然只送标题**,时间是在详情里改的(那一屏一个字段一条窄口 op)。往 `tasks.add`
   * 里塞 scheduled/tags 也做得到,但那就有了第二条"建一条带明细的待办"的路径,而两条路早晚
   * 分叉;先建再改还有一个好处:半路退出留下的是一条**普通待办**,不是一个半成品。
   *
   * id 来自 `tasks.add` 的回包(引擎回的就是新建那条)。拿不到 id 就只刷新、不硬开一屏空详情。
   */
  private async add(title: string, opts: { open?: boolean } = {}): Promise<void> {
    let id = ''
    try {
      const made = (await this.conn()?.ask('tasks.add', { title })) as { id?: unknown } | null
      if (typeof made?.id === 'string') id = made.id
    } catch (e) {
      this.err = (e as Error).message
    }
    await this.refresh()
    if (opts.open && id) await this.openDetail(id)
  }

  private row(t: Task, bucket: Bucket): string {
    const busy = this.busy.has(t.id)
    const running = this.running() === t.id
    const when = fmtTime(t.scheduled ?? t.deadline)
    const meeting = isMeeting(t)
    // 会议链接。⚠️ 走**和电脑端同一个** `meetingUrlOf`:这儿原来是
    //    `t.meetingUrl ?? /(https?:\/\/[^\s|]+)/.exec(t.sourceInfo ?? '')` —— 前半截读的是一个
    //    `OrgTask` 上压根不存在的字段(永远 undefined),后半截少了 `notes` 那一路回落,于是
    //    2026-07-31 之前同步进来、还没被重新同步过的老会议,电脑上有「加入」、手机上没有。
    const meetingUrl = meetingUrlOf(t) ?? ''
    // 来源 —— 行首那枚图标,几何和名字都取自 `@shared/task-sources`,和电脑端是**同一枚**
    // (两端各画一版的话,同一条待办在两块屏上就成了两种来源)。
    const src = sourceInfo(t.source)
    // ↻ —— 和电脑端同一枚图形(shared 里那份几何)。位置不一样是刻意的:电脑端是单行,它摆在
    // 行尾那组元数据的最前;手机端行尾是三颗动作键(44pt 起步),再插一格就只能从标题身上抢 ——
    // 所以跟在标题后面。跟着标题走还有个好处:标题换行时它落在最后一行末尾,不会孤零零悬在右边。
    const rec = t.recurrence
      ? `<span class="row__rec" role="img" aria-label="会重复">${glyphMarkup('repeat')}</span>`
      : ''
    const sub = [
      bucket === 'overdue' && when ? `<span class="pill pill--bad">${esc(when)}</span>` : '',
      bucket !== 'overdue' && when ? esc(when) : '',
      running ? '正在计时' : ''
    ]
      .filter(Boolean)
      .join(' ')

    return `
      <div class="row${busy ? ' is-busy' : ''}" data-act="open" data-id="${esc(t.id)}">
        ${bucket === 'overdue' ? '<i class="rail rail--bad"></i>' : meeting ? '<i class="rail rail--gold"></i>' : ''}
        <button class="chk" data-act="done" data-id="${esc(t.id)}" aria-label="完成"></button>
        <span class="row__src row__src--${src.tone}" role="img" aria-label="${esc(src.label)}">${glyphMarkup(src.glyph)}</span>
        <div class="row__main">
          <div class="row__t">${esc(t.title)}${rec}</div>
          ${sub ? `<div class="row__s">${sub}</div>` : ''}
        </div>
        <div class="acts">
          ${meetingUrl ? `<button class="is-primary" data-act="join" data-url="${esc(meetingUrl)}">加入</button>` : ''}
          ${meeting ? '' : `<button data-act="tomorrow" data-id="${esc(t.id)}" aria-label="推到明天">→明</button>`}
          <button class="${running ? 'is-primary' : ''}" data-act="${running ? 'out' : 'in'}" data-id="${esc(t.id)}" aria-label="计时">${running ? '■' : '⏱'}</button>
        </div>
      </div>`
  }
}

/** 「→明天」落到明早 10:30 —— 和桌面端 when-picker 的计划默认时刻是同一个数。 */
function tomorrowMorning(): string {
  const d = new Date()
  d.setDate(d.getDate() + 1)
  d.setHours(10, 30, 0, 0)
  return d.toISOString()
}
