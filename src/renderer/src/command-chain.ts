// 「紧接着又按了一次同一条命令吗」—— emacs 的 `last-command`。
//
// 两条命令要问它:`⌃⎵` 原地再按一次是撤掉(走过几步再按是重设),`⌃L` 连按是居中 → 顶 → 底。
// 光看光标还在不在原处不够:走开又走回来,位置一样,却已经不算连着了。
//
// 做法是数按键:中间隔着别的键、或者点过鼠标,就断了。用命令名认不全 —— 打字、方向键、
// macOS 自己接走的 ⌃F ⌃B 都不经过我们的分发器,而它们一样算「别的命令」。

import { MODIFIERS, pressingForCommand } from './prefix-arg'

/** 到现在按过几记键(命令替人合成的不算)。点一次鼠标算两记:它自己就断开,不用等下一记键。 */
let seq = 0
let last: { cmd: string; where: object; seq: number; times: number } | null = null

/**
 * 跑一条命令时报一声,返回它在 `where` 这一处**已经**连着跑过几次(0 = 刚开头)。
 *
 * ⚠️ 每一条都要报,不只是关心次数的那两条 —— 宏重放时没有按键可数,全靠它断开。
 */
export function streakOf(cmd: string, where: object): number {
  const again = last?.cmd === cmd && last.where === where && seq - last.seq <= 1
  last = { cmd, where, seq, times: again && last ? last.times + 1 : 0 }
  return last.times
}

/**
 * 在 `where` 这儿跑的上一条命令是 `cmds` 里的吗。要在 `streakOf` 报这一条之前问。
 *
 * 不数按键:中间那几记可能是 `⌃U 3`,参数不算一条命令。
 */
export function lastWas(cmds: ReadonlySet<string>, where: object): boolean {
  return last !== null && last.where === where && cmds.has(last.cmd)
}

/**
 * 前面那条到此为止。两种用法:跑了一件不报名字的事(放宏时打的字、搜的那一下、交给界面的命令);
 * `⌃U ⌃⎵` 跳走了 —— emacs 把它算成另一条命令,紧接着的 `⌃⎵` 是在落脚处重设,不是「又按了一次」。
 */
export function breakStreak(): void {
  last = null
}

function onKey(e: KeyboardEvent): void {
  if (!MODIFIERS.has(e.key) && !pressingForCommand()) seq++
}

function onMouse(): void {
  seq += 2
}

// 挂在 window 的捕获阶段:搜索和取消链也在那一层收键,收走就不往下传了。
if (typeof window !== 'undefined') {
  window.addEventListener('keydown', onKey, true)
  window.addEventListener('mousedown', onMouse, true)
  // 只在 dev 有:热更新之后旧模块的监听留着也没人读,摘掉。
  if (import.meta.hot) {
    import.meta.hot.dispose(() => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('mousedown', onMouse, true)
    })
  }
}
