// 一条待办的**详情** —— 手机上点开清单里那一行会盖上来的全屏一屏(2026-08-08 用户:
// "pwa的待办当前无法显示详情,新建待办也无法配置时间等明细信息")。
//
// 在这之前手机上点一行只会把 `sourceInfo + notes` 拼成一段小字展开 —— 于是**没有备注的待办
// 点了什么都不发生**(绝大多数都没有),而状态、截止、标签、累计计时在手机上压根看不到,
// 新记的一件事也只能落在「以后」里等回电脑排时间。
//
// 几条不显然的:
//
// ① **浮层挂在 `.shell` 外面**(main.ts 里是 `#taskview`),同 file-view.ts ①:右滑返回的
//    监听挂在 shell 上,放进去的话在这一屏上左右滑会把整屏推走 —— 而这一屏里有 datetime
//    输入框和一排横向的状态 chip,横向手势是它们自己的。
//
// ② **它不自己取数。** 快照的唯一入口仍是 `TasksView.refresh()`(`tasks.list`),那一屏每次
//    重画都把新快照喂给这里(`sync`)。自己再拉一份的话,同一条待办在两块 DOM 上会有两个版本,
//    而"电脑上改了、手机详情还是旧的"这种失效是无声的。
//
// ③ ⚠️ **广播来的重画不许冲掉正在打的字。** `tasks:event` 每次写入都会回来一趟,而这一屏
//    有标题和备注两个文本框 —— 手指还在里面时重画一次就丢一次内容和光标(main.ts 文件头
//    为同一件事写过一条:语音那一排早期每次 paint 都重建,表现是"根本打不进字")。做法是
//    `sync()` 见到焦点在自己的输入框里就只记一笔 `stale`,等失焦再补画。
//
// ④ **写操作一个字段一条 op**(`tasks.set-title` / `set-notes` / `set-tags` / `set-waiting` /
//    `reschedule`)。不是偷懒没做通用 update —— shared/remote.ts 的门槛③明说不给
//    `tasks.update(id, patch)`:那一条就等于把整个待办引擎的字段面开给网络。
//
// ⑤ **同步来的条目(会议等)是只读的一半**,和桌面端逐字同源的取舍(见 renderer/task-detail.tsx 文件头):
//    标题/时间/标签由那场会议说了算,每次同步覆写,所以这几项显示成纯文本 + 一句解释,
//    **不用禁用态的输入框**(一个灰掉的日期框还得让人自己猜为什么灰)。状态/等别人/计时/备注照旧。
//
// ⑥ **重复规则只显示、不给编辑;删除也不给。** 前者要一排「每 N 天/周 + 周几 + 从哪天算」的
//    控件和一条新的写口,而手机上真要动它的场景少见;后者是刻意的 —— 远程的正常路径全都可逆
//    (shared/remote.ts 那条"刻意没有 tasks.remove")。两件事在这一屏底下用一句话说明白,
//    而不是摆两个按不动的控件。

import { glyphMarkup, sourceInfo } from '@shared/task-sources'
import { isMirrorTask, mirrorNoun } from '@shared/butler'
import { describeRecurrence } from '@shared/recurrence'
import { taskTags, type ClockEntry, type OrgTask, type TasksSnapshot } from '@shared/tasks'
import { MAX_TASK_NOTES, MAX_TASK_TAG_LEN } from '@shared/remote'
import type { Conn } from './net'

/**
 * 这一屏读得到的待办。**从权威的 `OrgTask` 推出来,不再手抄字段表。**
 *
 * ── 为什么是 `Partial<OrgTask>` 而不是直接用 `OrgTask` ───────────────────────
 * 手机读的是**线上来的 JSON**,而电脑那头的版本可能比它老 —— 任何一个字段都可能缺。原来这份
 * 手抄件把这层防御姿态表达得很准(全可选),代价是字段名/类型跟 `OrgTask` 各走各的:2026-10-09
 * 就查出一个 `meetingUrl?: string`,`OrgTask` 上压根没这个字段,于是那一行永远读到 undefined。
 *
 * `Partial<…> & Pick<…, 'id' | 'title'>` 两头都要:
 *   · `Partial` 保住"一个字段都不许当成一定在"(删掉它,下面几十处 `?.` / `??` 会被当成多余);
 *   · `Pick` 钉住 `id`/`title` 一定有 —— 没有 id 的那条待办在这一屏里**什么都做不了**
 *     (完成/计时/改期全要它),拿 `?.` 兜一遍只会把"数据坏了"伪装成"按钮没反应"。
 *
 * ⚠️ 这不是运行时校验,`ask()` 回来的东西没人夹过(见 net.ts 的 `Asked<O>`)。它管的是
 *    **字段名和类型不许和引擎那头分叉**,仅此而已。
 */
export type PhoneTask = Partial<OrgTask> & Pick<OrgTask, 'id' | 'title'>

/** 计时行。正在计时的那条是 `end === null` 的那一行(没有 `running` 字段)。 */
export type PhoneClock = Partial<ClockEntry> & Pick<ClockEntry, 'taskId' | 'end'>

/**
 * `tasks.list` 回来的那一份。同 `PhoneTask`:形状从 `TasksSnapshot` 推,松紧自己定。
 *
 * `tasks` / `clocks` 两项要**覆写**掉:`Partial<TasksSnapshot>` 只把顶层那几个键变可选,
 * 数组元素还是严格的 `OrgTask` / `ClockEntry` —— 而缺字段恰恰是在元素上发生的。
 */
export type PhoneSnapshot = Omit<Partial<TasksSnapshot>, 'tasks' | 'clocks'> & {
  tasks?: PhoneTask[]
  clocks?: PhoneClock[]
}

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string)

/**
 * ISO → `<input type="datetime-local">` 认的那种字面量(`2026-08-09T10:30`,**本地时间**)。
 *
 * ⚠️ 这个控件的 value 里**没有时区**,所以两个方向都必须自己拿本地字段拼/拆,不能图省事
 * 走 `toISOString().slice(0,16)`(那是 UTC,北京时间会整整差 8 小时 —— 而屏幕上只是"时间不对",
 * 没有任何报错)。
 */
export function toLocalInput(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
}

/**
 * 反过来:本地字面量 → ISO 瞬间。认不出来回 `null`(调用方据此**不发请求**,而不是当成清除)。
 *
 * ⚠️ 刻意**不用 `new Date(v)` 去解析**:不带偏移的日期时间串按规范是本地时间,但这条曾是各家
 * 浏览器最爱走偏的地方(有的当 UTC)。逐字段构造是没有歧义的那一种写法。
 */
export function fromLocalInput(v: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(v.trim())
  if (!m) return null
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), 0, 0)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

/** 这条待办累计计时多少毫秒。正在跑的那条算到 `now`(同桌面端 `taskTotalMs`)。 */
export function totalMs(clocks: PhoneSnapshot['clocks'], taskId: string, now: number): number {
  let ms = 0
  for (const c of clocks ?? []) {
    if (c.taskId !== taskId || !c.start) continue
    const from = Date.parse(c.start)
    const to = c.end ? Date.parse(c.end) : now
    if (Number.isFinite(from) && Number.isFinite(to) && to > from) ms += to - from
  }
  return ms
}

/** `1h 20m` —— **和桌面端 `fmtDuration` 逐字一样**:同一条待办的工时在两块屏上不该有两种写法。 */
export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0m'
  const min = Math.floor(ms / 60000)
  const h = Math.floor(min / 60)
  return h > 0 ? `${h}h ${min % 60}m` : `${min}m`
}

/** 会议那种只读的时间:`08-09 10:30–11:30`。没有具体时刻时明说,不留一片空白。 */
function readOnlyWhen(t: PhoneTask): string {
  if (!t.scheduled) return '未标注时刻'
  const d = new Date(t.scheduled)
  if (Number.isNaN(d.getTime())) return '未标注时刻'
  const p = (n: number): string => String(n).padStart(2, '0')
  const head = `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
  if (!t.scheduledEnd) return head
  const e = new Date(t.scheduledEnd)
  return Number.isNaN(e.getTime()) ? head : `${head}–${p(e.getHours())}:${p(e.getMinutes())}`
}

/** 那段只读的会议说明里的裸链接变成可点的(手机上点了走系统浏览器)。 */
function linkify(text: string): string {
  return text
    .split(/(https?:\/\/[^\s·]+)/)
    .map((part, i) =>
      i % 2 === 1 ? `<a href="${esc(part)}" target="_blank" rel="noopener noreferrer">${esc(part)}</a>` : esc(part)
    )
    .join('')
}

export class TaskSheet {
  private readonly eyebrow: HTMLElement
  private readonly body: HTMLElement
  /** 正在看哪一条;null = 浮层关着。 */
  private id: string | null = null
  private snap: PhoneSnapshot = {}
  private err = ''
  /** 外面来了新快照、但此刻手指在这一屏的某个输入框里 —— 见文件头③。 */
  private stale = false

  constructor(
    private readonly host: HTMLElement,
    private readonly conn: () => Conn | null,
    /** 写完一次之后重拉快照。**用清单那一屏的那条**(唯一取数入口,见文件头②)。 */
    private readonly reload: () => Promise<void>
  ) {
    host.hidden = true
    host.className = 'tsheet'
    host.innerHTML = `
      <header class="tsheet__bar">
        <button class="tsheet__back" type="button" data-act="close" aria-label="返回">←</button>
        <span class="tsheet__eyebrow"></span>
      </header>
      <div class="tsheet__body"></div>`
    this.eyebrow = host.querySelector('.tsheet__eyebrow') as HTMLElement
    this.body = host.querySelector('.tsheet__body') as HTMLElement

    // 点击一律**委托**:body 每次写入都整块重画,逐个挂监听等于每次重画挂几十个、还全是死的。
    host.addEventListener('click', (e) => {
      const el = (e.target as HTMLElement | null)?.closest('[data-act]') as HTMLElement | null
      if (!el || !this.host.contains(el)) return
      const act = el.dataset.act
      if (act === 'close') return void this.close()
      const t = this.task()
      if (!t) return
      if (act === 'state') void this.setState(t, el.dataset.state ?? '')
      else if (act === 'waiting') void this.write('tasks.set-waiting', { waiting: !t.waiting })
      else if (act === 'clock') void this.write(this.running() === t.id ? 'tasks.clock-out' : 'tasks.clock-in', {})
      else if (act === 'cleartime') void this.write('tasks.reschedule', { [el.dataset.field ?? 'scheduled']: null })
      // ✕ 要说清自己在动哪个数组:`data-own` 的是人自己加的(`userTags`),没有的是源头那一份
      // (`tags`,只有手动待办才渲染 ✕)。不带 `field` 发过去会被当成 userTags 整片覆写。
      else if (act === 'untag') {
        const own = el.dataset.own === '1'
        const kept = (own ? (t.userTags ?? []) : (t.tags ?? [])).filter((x) => x !== el.dataset.tag)
        void this.write('tasks.set-tags', { tags: kept, field: own ? 'userTags' : 'tags' })
      }
      else if (act === 'addtag') this.addTagFromInput()
    })

    // 文本框和日期框:**存的时机是 `change`**(失焦或选完日期才发一次),不是每敲一个字都发。
    // 顺手也是"焦点已经离开"的时刻,所以下面 focusout 的补画不会和这一次写入抢。
    host.addEventListener('change', (e) => {
      const el = e.target as HTMLInputElement | HTMLTextAreaElement | null
      const field = el?.dataset.field
      if (!el || !field) return
      if (field === 'title') void this.write('tasks.set-title', { title: el.value.trim() })
      else if (field === 'notes') void this.write('tasks.set-notes', { notes: el.value })
      else if (field === 'scheduled' || field === 'deadline') {
        const iso = fromLocalInput(el.value)
        // 空 = 清除(iOS 的日期控件有自己的清除动作),认不出的格式则一个字不改 ——
        // 把"读不懂"办成"删掉你的时间"是这条路上最坏的失效。
        if (el.value.trim() === '') void this.write('tasks.reschedule', { [field]: null })
        else if (iso) void this.write('tasks.reschedule', { [field]: iso })
      }
    })

    // 标签输入框:回车即加(手机键盘上那颗是「完成」)。
    host.addEventListener('keydown', (e) => {
      const ev = e as KeyboardEvent
      if (ev.key !== 'Enter') return
      if ((ev.target as HTMLElement | null)?.dataset.field !== 'tagin') return
      ev.preventDefault()
      this.addTagFromInput()
    })

    // 手指从输入框里出来时,把期间攒下的那次重画补上(见文件头③)。setTimeout 是必须的:
    // focusout 发生在下一个元素拿到焦点**之前**,当场判 activeElement 会误判成"没人在编辑"。
    host.addEventListener('focusout', () => {
      setTimeout(() => {
        if (this.stale && !this.editing()) this.paint()
      }, 0)
    })

    // 手机上少见,但这份页面在电脑浏览器里也开(开发和 e2e 都走那条路)。
    host.ownerDocument.addEventListener('keydown', (e) => {
      if (this.id && (e as KeyboardEvent).key === 'Escape') this.close()
    })
  }

  isOpen(): boolean {
    return this.id !== null
  }

  /** 打开某一条。快照由清单那一屏喂过来,所以这里只认 id。 */
  open(id: string, snap: PhoneSnapshot): void {
    this.id = id
    this.snap = snap
    this.err = ''
    this.stale = false
    this.host.hidden = false
    this.paint()
  }

  /** @returns 本来是不是开着的(手势/返回键那一层要知道这一下有没有被它吃掉)。 */
  close(): boolean {
    if (!this.id) return false
    this.id = null
    this.host.hidden = true
    this.body.innerHTML = ''
    return true
  }

  /** 清单那一屏每次拿到新快照都调一次。见文件头②③。 */
  sync(snap: PhoneSnapshot): void {
    this.snap = snap
    if (!this.id) return
    if (this.editing()) {
      this.stale = true
      return
    }
    this.paint()
  }

  private task(): PhoneTask | null {
    return (this.snap.tasks ?? []).find((t) => t.id === this.id) ?? null
  }

  /** 此刻手指是不是在这一屏的某个可编辑控件里。 */
  private editing(): boolean {
    const a = this.host.ownerDocument.activeElement
    return !!a && this.host.contains(a) && /^(INPUT|TEXTAREA)$/.test(a.tagName)
  }

  private running(): string | null {
    return this.snap.clocks?.find((c) => c.end === null)?.taskId ?? null
  }

  /**
   * 改状态。**点第一个完成态走 `tasks.complete` 而不是 `set-state`** —— 和桌面端详情面板同一条
   * (renderer/task-detail.tsx 的 `setState`):重复待办只由 completeTask 推进下一次,用 set-state
   * 置成 DONE 等于把那条循环悄悄掐断,而界面上一点异常都看不出来。
   */
  private async setState(t: PhoneTask, s: string): Promise<void> {
    if (!s || s === t.state) return
    if (s === (this.snap.workflow?.done ?? [])[0]) await this.write('tasks.complete', {})
    else await this.write('tasks.set-state', { state: s })
  }

  private addTagFromInput(): void {
    const input = this.body.querySelector('[data-field="tagin"]') as HTMLInputElement | null
    const t = this.task()
    if (!input || !t) return
    const tag = input.value.trim().replace(/^#/, '').slice(0, MAX_TASK_TAG_LEN)
    input.value = ''
    // 去重按并集(镜像的也算数),写只落 `userTags`。
    if (!tag || taskTags({ tags: t.tags ?? [], userTags: t.userTags }).includes(tag)) return
    // `field` 显式写出来(虽然它也是主进程的默认档):这条线上消息该自己说清在动哪一份。
    void this.write('tasks.set-tags', { tags: [...(t.userTags ?? []), tag], field: 'userTags' })
  }

  /**
   * 发一次写请求,然后重拉快照。
   *
   * ⚠️ **不在这里改本地快照**(同 TasksView.run 那条):自己先改一遍、广播回来再改一遍,
   * 两处各算一次迟早对不上,而对不上时屏幕上看不出来。失败就把主进程那句话原样贴出来 ——
   * 「点了没反应」是这条链路上最招人烦的失效。
   */
  private async write(op: Parameters<Conn['ask']>[0], arg: Record<string, unknown>): Promise<void> {
    const id = this.id
    if (!id) return
    try {
      await this.conn()?.ask(op, { id, ...arg })
      this.err = ''
    } catch (e) {
      this.err = (e as Error).message
    }
    await this.reload()
    // reload 会经 sync 重画;但正在编辑时那一次会被压成 stale,而这条错必须现在就看见。
    if (this.err && !this.editing()) this.paint()
  }

  private paint(): void {
    if (!this.id) return
    this.stale = false
    const t = this.task()
    if (!t) {
      // 别的设备把它删了/办了。**不自动关掉**:一屏突然消失比一句解释更让人不确定刚才发生了什么。
      this.eyebrow.textContent = '待办详情'
      this.body.innerHTML = '<p class="tsheet__say">这条待办已经不在了 —— 可能刚在电脑上被删掉或办掉了。</p>'
      return
    }
    const mirrored = isMirrorTask(t)
    this.eyebrow.textContent = mirrored ? '会议详情 · 备注和标签可编辑' : '待办详情 · 可编辑'

    const wf = { active: this.snap.workflow?.active ?? ['TODO'], done: this.snap.workflow?.done ?? ['DONE'] }
    const src = sourceInfo(t.source)
    const running = this.running() === t.id
    const total = totalMs(this.snap.clocks, t.id, Date.now())
    // 镜像的和人自己加的**分开渲染**:前者删不掉(下一跳同步就贴回来),后者能删。
    const mirroredTags = t.tags ?? []
    const ownTags = t.userTags ?? []

    const chip = (s: string): string =>
      `<button type="button" class="tchip${t.state === s ? ' is-on' : ''}" data-act="state" data-state="${esc(s)}">${esc(s)}</button>`

    // ⚠️ 下面那一大段模板里**不写 HTML 注释**。理由不是洁癖:模板字符串里的 `<!-- -->` 是字符串
    //    的一部分,压缩器碰不到它 —— 一段中文注释就是几百个**真的要下载**的字节(UTF-8 里
    //    一个汉字 3 字节),而手机端入口有一道 125kB 的闸(boundary.test.ts)。所以这一屏每块
    //    的取舍都写在这儿、写在文件头,或者写在 style.css 对应的那条规则上。
    //
    // 那几块各自的理由,按出现顺序:
    //  · 「等别人」自成一行,**不混进上面那排状态** —— 它和"做完了没有"是两个正交的轴
    //    (shared/tasks.ts 的 OrgTask.waiting)。会议也能标:这是人标的旗子,同步不碰它。
    //  · 会议才在备注上标那句「你写的,同步不会覆盖」:那一屏里有两块文字(只读的会议信息 +
    //    这块),不点明就分不出谁归谁;普通待办只有一块,标了是废话(同桌面端)。
    //  · 最后那句提示说的是这一屏**改不了**的两件事(重复规则、删除)—— 见文件头⑥。

    // 时间那两行:普通待办给真的日期控件,会议给纯文本 + 下面那句解释(文件头⑤)。
    const whenRow = (label: string, field: 'scheduled' | 'deadline', value?: string): string => `
      <div class="tfield">
        <span class="tfield__k">${label}</span>
        <input type="datetime-local" class="tfield__in" data-field="${field}" value="${esc(toLocalInput(value))}" />
        ${value ? `<button type="button" class="tfield__clear" data-act="cleartime" data-field="${field}">清除</button>` : ''}
      </div>`

    this.body.innerHTML = `
      ${this.err ? `<div class="banner banner--bad">${esc(this.err)}</div>` : ''}
      ${
        mirrored
          ? `<div class="tsheet__title tsheet__title--ro">${esc(t.title)}</div>`
          : `<input class="tsheet__title" data-field="title" value="${esc(t.title)}" placeholder="待办标题" />`
      }

      <div class="tfields">
        <div class="tfield">
          <span class="tfield__k">状态</span>
          <span class="tchips">
            ${wf.active.map(chip).join('')}
            ${wf.done.length > 0 ? '<span class="tchips__sep" aria-hidden="true"></span>' : ''}
            ${wf.done.map(chip).join('')}
          </span>
        </div>
        <div class="tfield">
          <span class="tfield__k">等别人</span>
          <button type="button" class="tchip${t.waiting ? ' is-on' : ''}" data-act="waiting">${t.waiting ? '在等别人' : '没在等'}</button>
        </div>
        ${
          mirrored
            ? `<div class="tfield"><span class="tfield__k">时间</span><b class="tfield__ro">${esc(readOnlyWhen(t))}</b></div>`
            : whenRow('计划', 'scheduled', t.scheduled) + whenRow('截止', 'deadline', t.deadline)
        }
        ${
          t.recurrence
            ? `<div class="tfield">
                 <span class="tfield__k">重复</span>
                 <b class="tfield__ro">${esc(describeRecurrence(t.recurrence))} · 从${t.recurrence.from === 'completion' ? '完成日' : '计划日'}算</b>
               </div>`
            : ''
        }
        <div class="tfield">
          <span class="tfield__k">计时</span>
          <button type="button" class="tchip${running ? ' is-on' : ''}" data-act="clock">${running ? '停一下' : '开始计时'}</button>
          <span class="tfield__note">累计 ${fmtDuration(total)}</span>
        </div>
        <div class="tfield">
          <span class="tfield__k">来源</span>
          <span class="tsheet__src tsheet__src--${src.tone}">${glyphMarkup(src.glyph)}${esc(src.label)}</span>
        </div>
      </div>

      ${
        mirrored
          ? `<p class="tsheet__hint">标题、时间和标签由${esc(t.mirror?.ownerName ? `${t.mirror.ownerName}上` : '源头')}这条${esc(mirrorNoun(t))}决定 —— 在这儿改会在下一次同步被覆盖回去,所以这几项只显示。打勾完成、改状态、计时和下面的备注都照常。</p>`
          : ''
      }

      ${
        mirrored && (t.room || t.sourceInfo)
          ? `<div class="tsheet__sect">
               <span class="tsheet__label">会议信息</span>
               <div class="tsheet__srcinfo">
                 ${t.room ? `<div><span class="tfield__k">会议室</span>${esc(t.room)}</div>` : ''}
                 ${t.sourceInfo ? `<div>${linkify(t.sourceInfo)}</div>` : ''}
               </div>
             </div>`
          : ''
      }

      ${
        // 这一节**永远画**。以前会议这一节在没标签时整节不渲染 —— 那时它对会议是纯只读的,
        // 留一个「标签」小标题配一片空白读起来像是这儿坏了。2026-09-18 起会议也能打自己的
        // 标签(落 `userTags`),这一节里有了输入框,藏掉就等于把那个入口也藏了。
        `<div class="tsheet__sect">
               <span class="tsheet__label">标签</span>
               <div class="ttags">
                 ${mirroredTags
                   .map((x) =>
                     mirrored
                       ? `<span class="ttag">#${esc(x)}</span>`
                       : `<span class="ttag">#${esc(x)}<button type="button" data-act="untag" data-tag="${esc(x)}" aria-label="去掉这个标签">✕</button></span>`
                   )
                   .join('')}
                 ${ownTags
                   .map(
                     (x) =>
                       `<span class="ttag">#${esc(x)}<button type="button" data-act="untag" data-own="1" data-tag="${esc(x)}" aria-label="去掉这个标签">✕</button></span>`
                   )
                   .join('')}
                 <input class="ttagin" data-field="tagin" placeholder="加标签…" enterkeyhint="done" maxlength="${MAX_TASK_TAG_LEN}" />
               </div>
             </div>`
      }

      <div class="tsheet__sect">
        <span class="tsheet__label">${mirrored ? '备注(你写的,同步不会覆盖)' : '备注'}</span>
        <textarea class="tnotes" data-field="notes" rows="6" maxlength="${MAX_TASK_NOTES}"
          placeholder="写点什么 —— 只有你写得进来,同步不会覆盖">${esc(t.notes ?? '')}</textarea>
      </div>

      <p class="tsheet__hint">重复规则和删除这条待办要在电脑上做 —— 手机上能改的都在上面。</p>`
  }
}
