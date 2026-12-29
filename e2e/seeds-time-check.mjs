// 会议种子的时间不变式自检 —— **直接跑 seeds.mjs 里的真函数**(注入假时钟),不复刻一份。
// 为什么值得单独一个文件:这三条不变式的破坏方式是"某个时段才红",正常跑一次套件测不到;
// 而它零成本、一秒跑完。`node e2e/seeds-time-check.mjs`(已并进 npm run e2e)。
import { meetingWindow } from './seeds.mjs'

const SAFE_LEAD = 15 // 与 seeds.mjs 同源的期望值(那边是实现,这边是断言)
const MEETING_LEAD_MIN = 5 // 「需要你关注」的会议提前量默认值
let bad = 0
const fail = (msg) => {
  console.log(`  \x1b[31m✗\x1b[0m ${msg}`)
  bad++
}

// 一天里每 5 分钟取一个"现在",把套件真正用到的 offset 全过一遍。
const OFFSETS = [6, 120, 180, 240]
let checked = 0
let degraded = 0
for (let h = 0; h < 24; h++) {
  for (let m = 0; m < 60; m += 5) {
    const now = new Date(2026, 7, 1, h, m, 0, 0)
    const windows = OFFSETS.map((o) => ({ o, ...meetingWindow(o, now) }))
    // 一天最后那点时间里"今天放不下一场没开始的会"是物理事实:②③ 会降级(种子那边打过告警)。
    // ① 则**任何时刻都必须成立** —— 它就是这次要修的那个 bug,不给例外。
    const dayEnd = new Date(now)
    dayEnd.setHours(23, 58, 0, 0)
    const room = Math.floor((dayEnd.getTime() - now.getTime()) / 60_000)
    const tight = room < 15 + 8
    if (tight) degraded++
    checked++
    for (const w of windows) {
      const at = `${h}:${String(m).padStart(2, '0')} offset=${w.o}`
      // ① 落在今天
      if (w.start.getDate() !== now.getDate()) fail(`${at}:开始时刻跨到了明天`)
      if (w.end.getDate() !== now.getDate()) fail(`${at}:结束时刻跨到了明天`)
      // 必须在未来(否则会被自动计时/自动完成改掉状态)
      if (w.start <= now) fail(`${at}:开始时刻不在未来`)
      if (w.end <= w.start) fail(`${at}:结束不晚于开始`)
      // ② 离现在足够远 —— 例外是**请求值本身就小于 SAFE_LEAD** 的那些(`meetingTask(6)`
      //    故意落在提醒窗内,G9 那几条靠它),它们必须原样通过。
      const away = Math.round((w.start.getTime() - now.getTime()) / 60_000)
      if (!tight && w.o >= SAFE_LEAD && away < SAFE_LEAD) fail(`${at}:只有 ${away} 分钟,会触发「需要你关注」`)
      if (!tight && w.o < SAFE_LEAD && away !== w.o) fail(`${at}:小 offset 被压走了(实际 ${away})—— G9 靠它落在提醒窗内`)
    }
    // ③ 不同 offset 必须落在不同时刻(抽屉「今天」只取 5 行,同时刻的行谁进谁出会变随机)。
    // **任何时刻都要求** —— 秒粒度映射让这条在一天最后几分钟也成立,拿掉豁免才守得住它。
    const stamps = new Set(windows.map((w) => w.start.getTime()))
    if (stamps.size !== windows.length) {
      fail(`${h}:${String(m).padStart(2, '0')}:${windows.length} 个 offset 只落出 ${stamps.size} 个时刻(撞了)`)
    }
    // 保序:offset 越大越晚
    for (let i = 1; i < windows.length; i++) {
      if (windows[i].start <= windows[i - 1].start) fail(`${h}:${String(m).padStart(2, '0')}:offset 次序没保住`)
    }
  }
}

console.log(
  bad === 0
    ? `\x1b[32m✓\x1b[0m 会议种子时间不变式:${checked} 个时刻 × ${OFFSETS.length} 个 offset 全部满足` +
        `;其中 ${degraded} 个时刻(一天最后 23 分钟)只要求"落在今天"与"互不相同",② 按设计降级并已告警`
    : `\x1b[31m${bad} 处不满足\x1b[0m`
)
process.exit(bad === 0 ? 0 : 1)
