// 逐帧分析(frame analysis)—— 把"看着有点闪 / 有点卡"变成可断言的数字。
//
// 为什么需要:观感 bug 的修复极容易「以为修好了」。git 面板那次遮罩就是:遮罩确实加了,
// 但 transition 挂在设 opacity=0 **之前**,于是遮住本身是渐变的 —— 淡出 230ms 里未折叠
// 的全文件清清楚楚。人眼只能说「还是闪」,rAF 采样一跑就指着 `opacity=0.84 zones=0` 那
// 几帧说话。
//
// 用法(见 .claude/skills/frame-analysis):
//   const r = await sampleFrames(page, {
//     probe: () => ({ op: +getComputedStyle(document.querySelector('.x')).opacity }),
//     action: () => page.locator('.y').click(),
//     ms: 2000
//   })
//   printFrames(r, (f) => `opacity=${f.op}`)
//   noneWhere(r, (f) => f.op > 0.05 && f.zones === 0, '露出未折叠的全文件')

import { sleep } from './harness.mjs'

/** 低于这个有效帧率就不能下结论(见 THROTTLE_HINT)。 */
const MIN_FPS = 30
export const THROTTLE_HINT =
  'rAF 被节流了(窗口被遮挡/后台)。launchApp({ noThrottle: true }) 或 SELENA_E2E_FOREGROUND=1 再跑。'

/**
 * 采样一次交互的每一帧。
 *
 * @param probe **在页面里**每帧执行一次的函数,返回这一帧要记的字段。⚠️ 它被 toString 内联
 *   进注入脚本,所以**不能引用任何闭包变量**(只能用页面里的全局/DOM)。
 * @param action 触发交互的 node 侧动作(点击、拖动…)。采样器在它之前就装好了。
 * @param ms 动作之后继续采样多久(要盖住整段动画/异步布局)。
 * @returns { frames, changes, ms, fps, throttled }
 */
export async function sampleFrames(page, { probe, action, ms = 2000 }) {
  // 字符串形式的 evaluate 走 CDP 的 Runtime.evaluate —— 绕过页面 CSP(应用没开
  // unsafe-eval,页面自己 new Function 会被拦)。
  await page.evaluate(`(() => {
    const probe = ${probe.toString()}
    window.__ff = { frames: [], raf: 0 }
    const tick = () => {
      let v
      try { v = probe() } catch (e) { v = { probeError: String(e) } }
      window.__ff.frames.push(Object.assign({ t: +performance.now().toFixed(1) }, v))
      window.__ff.raf = requestAnimationFrame(tick)
    }
    tick()
  })()`)
  if (action) await action()
  await sleep(ms)
  const frames = await page.evaluate(`(() => {
    cancelAnimationFrame(window.__ff.raf)
    return window.__ff.frames
  })()`)
  const span = frames.length > 1 ? frames[frames.length - 1].t - frames[0].t : 0
  const fps = span > 0 ? +((frames.length - 1) / (span / 1000)).toFixed(1) : 0
  return { frames, changes: changePoints(frames), ms: +span.toFixed(1), fps, throttled: fps < MIN_FPS }
}

/** 只保留"和上一帧不同"的帧(去掉 t)—— 一段动画通常就几个变化点。 */
export function changePoints(frames) {
  const key = (f) => JSON.stringify({ ...f, t: undefined })
  return frames.filter((f, i) => i === 0 || key(f) !== key(frames[i - 1]))
}

/** 打印变化点(相对第一帧的毫秒 + 自定义摘要)。 */
export function printFrames({ frames, changes, fps }, fmt, label = '') {
  const t0 = frames[0]?.t ?? 0
  console.log(`      ${label}${label ? ' ' : ''}${frames.length} 帧 / ${fps}fps,变化点:`)
  for (const f of changes) console.log(`        +${String(Math.round(f.t - t0)).padStart(5)}ms  ${fmt(f)}`)
}

/**
 * 断言:没有任何一帧满足 pred(否则抛,并把命中的帧数与最差的一帧写进错误里)。
 * 节流状态下**直接抛** —— 稀疏采样"没抓到"不等于"没发生",宁可失败也别假通过。
 */
export function noneWhere({ frames, throttled, fps }, pred, what) {
  if (throttled) throw new Error(`采样只有 ${fps}fps,结论不可信:${THROTTLE_HINT}`)
  const hits = frames.filter(pred)
  if (hits.length)
    throw new Error(`${what}:命中 ${hits.length}/${frames.length} 帧,例如 ${JSON.stringify(hits[0])}`)
}

/** 断言:某个条件至少出现过一帧(证明这段动画真的发生了,而不是压根没跑)。 */
export function someWhere({ frames, throttled, fps }, pred, what) {
  if (throttled) throw new Error(`采样只有 ${fps}fps,结论不可信:${THROTTLE_HINT}`)
  if (!frames.some(pred)) throw new Error(`${what}:${frames.length} 帧里一次都没出现`)
}
