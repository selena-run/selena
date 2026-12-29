// 项目切换器(⌘/ ⌘⇧/)的等待态 —— 仿 leader.ts:一格可变状态,依赖全部从外面注入,
// 单测不用起 BrowserWindow。
//
// 和前缀键那台状态机的关键差异:这台**从不 preventDefault**(见 index.ts 里对应的
// routeShortcut 分支的注释)——「按住 ⌘ 连按 / 预览、松开才提交」这套手势活不下去,
// 前提就是 ⌘ 自己的 keyUp 必须能送到,而坑① 说了:preventDefault 掉 keyDown 就等于
// 永远收不到那记 keyUp 了。于是这台状态机只管发信号,吞键的活儿全部挪去渲染层
// (renderer/project-switch.ts 的 swallow)。
//
// 「下一个/上一个项目是谁」这道算术完全不在这儿:主进程不掌握已打开项目的顺序
// (那是渲染层的 localStorage 状态),这里只报**方向**,候选计算和最终提交都在渲染层。

/** 推给渲染层的信号。形状与 renderer/project-switch.ts 里消费的那个联合一致。 */
export type ProjectSwitchSignal =
  | { kind: 'step'; delta: 1 | -1 }
  | { kind: 'commit' }
  | { kind: 'cancel' }

export interface ProjectSwitchHost {
  /** 把信号推给渲染层。 */
  push: (signal: ProjectSwitchSignal) => void
}

/** 安全阀超时——同 `shared/leader.ts` 的 `LEADER_TIMEOUT_MS` 一个道理:这台状态机整个
 *  成立的前提是「⌘ 的 keyUp 迟早会来」(commit)或「blur/hide/Esc 迟早会来」(cancel)。
 *  真机上 macOS 偶尔会吞掉一记 flagsChanged(尤其是和别的组合键、系统级手势撞在一起的时候)
 *  ——那一次 keyUp 就此消失,`on` 卡在 true 上没有任何路径能把它翻回来,渲染层那个高亮框
 *  (`.projswitch`)因此永远停在预览态、opacity 常驻 1,不会淡出。用户 2026-09-17 报的
 *  "切换完项目之后,原来的项目周边的边框不消失" 就是这个:排查过 blur/hide/Esc 三条已有的
 *  收尾路径确实都接着,唯独"窗口全程有焦点、但那一记 keyUp 本身没送到"这条没人兜——
 *  leader.ts 那台前缀键状态机(同样靠 keyUp/blur 才能退出等待态)踩过这个坑,已经有这道闸,
 *  这里补的是同一个洞。 */
export const PROJECT_SWITCH_TIMEOUT_MS = 10_000

/** 签名里的修饰键名 → Electron `Input.key` 的小写写法。**没有 shift**:`⌘⇧/` 先松 Shift、
 *  ⌘ 还按着继续挑是常见手势,松 Shift 不能算「选定了」。 */
const HOLD_KEY: Record<string, string> = { meta: 'meta', ctrl: 'control', alt: 'alt' }

/**
 * 进入预览态的那条键位签名(`meta+/`、`ctrl+alt+/`、`meta+shift+/`……)里,「按着它就还在
 * 手势里」的修饰键 —— 松开其中任何一个就是提交。
 *
 * 为什么从**签名**取,而不是按平台写死(2026-12-21 之前就是写死的:darwin 认 Meta,其余认
 * Control):键位可以改绑。mac 上把它改成 `ctrl+/`,写死的版本只认松开 ⌘,而 ⌘ 根本没按 ——
 * 那一记 keyUp 永远等不到,只能熬到 10s 安全阀**取消**,用户挑好的项目切不过去。
 * e2e 在 Linux 上灌 mac 键位(⌘/)也是撞的这一条,探针 PS3/PS5/PS6 因此一直红。
 *
 * 签名里一个可按住的修饰键都没有(裸键、或只有 Shift)时返回 `[]`,由调用方退回平台默认。
 */
export function commitKeysFor(sig: string): string[] {
  const parts = sig.split('+')
  parts.pop() // 最后一段是键本身
  return [...new Set(parts.map((p) => HOLD_KEY[p]).filter((k): k is string => !!k))]
}

export class ProjectSwitchState {
  private on = false
  private timer: ReturnType<typeof setTimeout> | null = null
  /** 这一轮一共挪了几格(往回的算负的)。 */
  private moved = 0
  /** 这一轮手势里,松开哪个修饰键算提交(Electron `Input.key` 小写)。`enter` 时定下。 */
  private holdKeys: readonly string[] = []

  constructor(
    private readonly host: ProjectSwitchHost,
    /** 签名里取不出可按住的修饰键时的退路 —— 平台主修饰键。 */
    private readonly fallbackKey: string = process.platform === 'darwin' ? 'meta' : 'control'
  ) {}

  /** 此刻是不是正在预览(⌘ 按着、还没提交)。 */
  get active(): boolean {
    return this.on
  }

  /** 这一记 keyUp 的 `input.key` 是不是这一轮手势的提交键。 */
  isCommitKey(key: string): boolean {
    return this.holdKeys.includes(key.toLowerCase())
  }

  /** 第一记 ⌘/(或 ⌘⇧/):进入预览态。`sig` 是触发它的那条键位签名,提交键从它里面取。 */
  enter(delta: 1 | -1, sig = ''): void {
    this.arm()
    this.on = true
    this.moved = delta
    const keys = commitKeysFor(sig)
    this.holdKeys = keys.length ? keys : [this.fallbackKey]
    this.host.push({ kind: 'step', delta })
  }

  /** ⌘ 还按着、又敲了一下 /(或 ⌘⇧/):只挪一步,不改变态。
   *  重新计时——每敲一下都是「手还按着、人还在这个手势里」的证据,安全阀该往后推,
   *  不然连按慢一点的人会在读到一半时被当成"卡住"打断。 */
  step(delta: 1 | -1): void {
    this.arm()
    this.moved += delta
    this.host.push({ kind: 'step', delta })
  }

  /** ⌘ 松手:提交当前预览的那个项目。返回一共挪了几格(录宏用),没在预览给 0。 */
  commit(): number {
    this.clearTimer()
    if (!this.on) return 0
    this.on = false
    this.host.push({ kind: 'commit' })
    return this.moved
  }

  /** Esc / 窗口失焦隐藏 / 安全阀到点:放弃预览,原项目不变。 */
  cancel(): void {
    this.clearTimer()
    if (!this.on) return
    this.on = false
    this.host.push({ kind: 'cancel' })
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private arm(): void {
    this.clearTimer()
    this.timer = setTimeout(() => {
      this.timer = null
      this.cancel()
    }, PROJECT_SWITCH_TIMEOUT_MS)
  }
}
