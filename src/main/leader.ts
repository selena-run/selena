// 前缀键的**可变状态** —— 记着此刻在不在等待态、什么时候推给渲染层、退出时收拾干净。
//
// 全部**判断**在 shared/leader.ts(纯函数,有单测)。这里只剩三样东西:一格布尔、一个定时器、
// 一个 sink。分开写是因为主进程数键盘那一路没有 e2e(CDP 的按键不经 before-input-event),
// 能自动化守住的只有不碰 Electron 的那部分。
//
// 于是这个类的依赖全部**从外面注入**(host):推消息、熄灭标签编号、拿当前键位。
// main/leader.test.ts 拿一个假 host 就能把整台状态机开一遍,一个 BrowserWindow 都不用起。
//
// ── 为什么状态住主进程,不住渲染层 ────────────────────────────────────────────
// 焦点落在原生 WebContentsView(右侧预览)里时,渲染层**一个键盘事件都收不到** ——
// 而「⌥M R 收起右侧面板」恰恰是这功能最典型的用法。before-input-event 挂在每一个
// webContents 上,谁拿着焦点主进程都看得见。

import { LEADER_TIMEOUT_MS, type LeaderExitReason } from '../shared/leader'
import type { LeaderNextItem } from '../shared/keybinds'
import type { TransientId } from '../shared/transient'

/** 推给渲染层的载荷。`null` = 退出等待态。形状与 shared/keybinds.ts 的 LeaderSignal 一致。 */
export interface LeaderPush {
  prefix: string
  path: string[]
  next: LeaderNextItem[]
  full?: true
  page?: number
  stay?: string
}

export interface LeaderHost {
  /** 把等待态推给渲染层(画面板的那一路)。 */
  push: (signal: LeaderPush | null) => void
  /**
   * 熄灭标签编号。**每一条退出路径都要调它** —— 见 exit() 上面那段。
   * 就是 main/index.ts 的 clearMods。
   */
  clearMods: () => void
}

export class LeaderState {
  private on = false
  private timer: ReturnType<typeof setTimeout> | null = null
  /** 最近推出去的那一份:按到了哪一层、摊开没有、翻到第几页都在里面。不在等待态时是 null。 */
  private last: LeaderPush | null = null
  /** 停在哪个连按态里(shared/transient.ts)。null = 普通的等待态,或者根本不在等。 */
  private held: TransientId | null = null

  constructor(private readonly host: LeaderHost) {}

  /** 此刻在等待后续键吗?routeShortcut 每记按键都读它。 */
  get active(): boolean {
    return this.on
  }

  /** 此刻走到了哪一层 —— resolveLeaderKey 靠它决定这一记在哪张表里查。 */
  get path(): readonly string[] {
    return this.last?.path ?? []
  }

  /** 面板此刻是全摊开的吗(按过 ⌃H / ?)—— 翻页键只在这时候算数。 */
  get full(): boolean {
    return this.last?.full === true
  }

  /** 此刻停在哪个连按态里。 */
  get staying(): TransientId | null {
    return this.held
  }

  /**
   * 进入等待态(顶层)。
   *
   * ⚠️ 调用方(routeShortcut)必须**返回 true** —— 那条路径上现成的 `clearMods` 正是
   * 坑① 的防护:前缀键自己带着 ⌘,那记 keyDown 一旦被 preventDefault,Meta 的 keyUp
   * 就再也不来了,标签编号会赖在屏幕上不走(用户连报三次的那一幕)。把 leader 写成
   * 「不返回 true 的特例」= 当场把那道防护绕过去。
   */
  enter(signal: LeaderPush): void {
    this.arm()
    this.on = true
    this.held = null
    this.last = signal
    this.host.push(signal)
  }

  /**
   * 停进连按态 —— 从前缀键按到的、从 M-x 选中的都走这儿(后一种本来不在等待态里)。
   *
   * **每按一记都再推一遍**:安全阀往后推,渲染层那块「摘掉输入法」的看门狗也跟着往后推
   * (leader-ime.ts)。中间不推 null —— 推了面板会闪一下,输入框也会还回去一瞬。
   */
  hold(id: TransientId, signal: LeaderPush): void {
    this.arm()
    this.on = true
    this.held = id
    this.last = signal
    this.host.push(signal)
  }

  /**
   * 下沉一层(按到了一个组)。
   *
   * 定时器**重新计时** —— 每按一记就是「用户还在这条路上」的证据,安全阀该往后推;
   * 不重置的话,一棵深一点的树会在用户读第二层的时候把等待态抽走。
   */
  descend(signal: LeaderPush): void {
    this.goto(signal)
  }

  /**
   * 退回上一层(⌫)。2026-08-16 加的,配合面板上那句 `⌫ 退一层`。
   *
   * 实现与 descend 一模一样(**换一层 + 重新计时**),但**留成两个名字**:调用点读起来
   * 是「往下走」还是「往回退」,和它给用户的意思一致 —— 一个叫 descend 的方法被拿去退层,
   * 下一个人读到时得先怀疑自己看错了。
   *
   * ⚠️ 已经在顶层时**不该走到这儿**:那一记 ⌫ 由 resolveLeaderKey 判成 cancel(退无可退
   * 就是退出),见那边的分支 ②b。
   */
  ascend(signal: LeaderPush): void {
    this.goto(signal)
  }

  /** 停在这一层,把它底下的命令全摊开(⌃H / ?)。同样重新计时 —— 他这就要读一整屏了。 */
  expand(signal: LeaderPush): void {
    this.goto(signal)
  }

  /**
   * 全摊开的面板翻一页。一共几页只有画它的那一侧量得出来,所以这里只记翻了几下(可以是负的),
   * 由面板去取余 —— 翻过头就绕回来。
   */
  page(by: 1 | -1): void {
    if (this.last) this.goto({ ...this.last, page: (this.last.page ?? 0) + by })
  }

  /** 换一层:重新计时(每按一记都是「用户还在这条路上」的证据),并把新的一层推给渲染层。 */
  private goto(signal: LeaderPush): void {
    if (!this.on) return
    this.arm()
    this.last = signal
    this.host.push(signal)
  }

  /**
   * 退出等待态。**所有出口都必须走这里**,理由是下面那句 clearMods:
   *
   * 等待态里被吞掉的每一记键都等于放弃了它的 keyUp(Chromium:preventDefault 掉一记 keyDown
   * 之后,这一串按键的 keyUp 全都不再派发)。退出的那一刻是我们**最后一次**有机会让标签
   * 编号灭掉 —— 漏一条路径,用户就会看见数字赖在标签上。
   */
  exit(_reason: LeaderExitReason): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (!this.on) return
    this.on = false
    this.held = null
    this.last = null
    this.host.push(null)
    this.host.clearMods()
  }

  /** 安全阀:见 shared/leader.ts 的 LEADER_TIMEOUT_MS(不是交互,不做设置项)。 */
  private arm(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      this.exit('timeout')
    }, LEADER_TIMEOUT_MS)
  }
}
