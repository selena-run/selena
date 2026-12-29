// @vitest-environment jsdom
//
// 预览那张「纸」什么时候铺(`usePreviewPaper`)—— 守的是用户 2026-09-03 报的那条:
// 「切换项目时,有短暂瞬间,右侧的预览变成了浅色。」整段成因在 preview-paper.ts 的文件头。
//
// 这里钉的是那台状态机的四条边,每一条都对应一种**真会写出来**的错版本:
//   ① `load` 当帧就铺 —— 少等那两帧,空白上会留下 1 帧纯纸色(e2e 实测量到过一帧
//      rgb(255,241,232))。
//   ② 只看 token、不看 `active` —— 再露面那一下合成器要重新交一帧,纸抢在前面就是一帧浅色。
//   ③ 反过来:再露面时**非要等一次新的 `load`** —— 2026-09-04 修掉重新挂接之后,切回项目
//      根本不会再重新加载,于是纸永远回不来(pdf 那枚不带 sandbox,没纸就是黑底黑字)。
//      ②③ 是一对,少一条就滑到另一边。
//   ④ 排队中的那次铺纸不设闸 / 换 iframe 不清"load 过"的记号 —— 前者会让切走时排着的 rAF
//      在下一次露面的空白期里落地,后者会让新的一枚借上一枚的 load 直接铺纸。
//
// 像素层面的验收在 e2e/preview-switch-flash-probe.mjs(那支要真 Chromium 逐帧量亮度);
// 这份只管状态机,毫秒级、不起应用。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { usePreviewPaper } from './preview-paper'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// ── 手动摇的 rAF ──────────────────────────────────────────────────────────────
// jsdom 那份 rAF 按真实时间跑,而这份测试要断言的恰恰是"**第几帧**才铺" —— 用假的才量得准。
let frameQueue: FrameRequestCallback[] = []
const originalRaf = globalThis.requestAnimationFrame
/** 推进一帧:只跑**这一刻排着的**那些回调(它们再排的算下一帧)。 */
function frame(n = 1): void {
  for (let i = 0; i < n; i++) {
    const due = frameQueue
    frameQueue = []
    act(() => {
      for (const cb of due) cb(0)
    })
  }
}

let host: HTMLDivElement
let root: Root
/** 被测组件把每次渲染的 paperOn 记在这儿,顺带把 onLoad 递出来给测试调。 */
let seen: boolean[] = []
let fireLoad: () => void = () => {}

function Probe({ token, active }: { token: string; active?: boolean }): null {
  const paper = usePreviewPaper(token, active)
  seen.push(paper.paperOn)
  fireLoad = paper.onLoad
  return null
}

const paperOn = (): boolean => seen[seen.length - 1]
const render = (props: { token: string; active?: boolean }): void => {
  act(() => {
    root.render(<Probe {...props} />)
  })
}

beforeEach(() => {
  frameQueue = []
  seen = []
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    frameQueue.push(cb)
    return frameQueue.length
  }) as typeof globalThis.requestAnimationFrame
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  globalThis.requestAnimationFrame = originalRaf
})

describe('usePreviewPaper', () => {
  it('① load 之前不铺;load 之后要**再等两帧**(少一帧都不行)', () => {
    render({ token: 'k1:url', active: true })
    expect(paperOn()).toBe(false)
    act(() => fireLoad())
    expect(paperOn()).toBe(false) // load 当帧:文档还没交出第一帧
    frame()
    expect(paperOn()).toBe(false) // 第一帧:两次 rAF 之间浏览器才保证画完一帧
    frame()
    expect(paperOn()).toBe(true)
  })

  it('②③ 面板藏起来就撤纸;再露面等**两帧**就铺回来 —— 不早一帧,也不必等新的 load', () => {
    render({ token: 'k1:url', active: true })
    act(() => fireLoad())
    frame(2)
    expect(paperOn()).toBe(true)

    render({ token: 'k1:url', active: false }) // 切去别的项目
    expect(paperOn()).toBe(false)

    render({ token: 'k1:url', active: true }) // 切回来:文档一直活着(不会重新加载)
    expect(paperOn()).toBe(false) // ② 露面当帧不铺:这一帧合成器还没把这块交出来
    frame()
    expect(paperOn()).toBe(false)
    frame()
    expect(paperOn()).toBe(true) // ③ 两帧之后自己铺回来,不需要任何新的 load
  })

  it('④ 换一枚 iframe:纸从头等起,而且上一枚排队中的那次铺纸作废', () => {
    render({ token: 'k1:url', active: true })
    act(() => fireLoad()) // 排上了,但还没落地
    render({ token: 'k2:url', active: true }) // 这一帧就换了新 iframe(刷新 / 换文件)
    expect(paperOn()).toBe(false)
    frame(2) // 上一枚那次落地了 —— 但它是过期的,不该把新的这枚铺上
    expect(paperOn()).toBe(false)

    act(() => fireLoad())
    frame(2)
    expect(paperOn()).toBe(true)
  })

  it('④ 换 iframe 之后再切走切回:不许借上一枚的 load 就把纸铺上', () => {
    render({ token: 'k1:url', active: true })
    act(() => fireLoad())
    frame(2)
    expect(paperOn()).toBe(true)

    render({ token: 'k2:url', active: true }) // 换了一枚,还没 load
    render({ token: 'k2:url', active: false })
    render({ token: 'k2:url', active: true }) // 切走再切回
    frame(2)
    expect(paperOn()).toBe(false) // 新这枚从没 load 过 —— 露面两帧也不该铺

    act(() => fireLoad())
    frame(2)
    expect(paperOn()).toBe(true)
  })

  it('不传 active(不看就卸载的那种面板):只按 load 走', () => {
    render({ token: 'k1:url' })
    expect(paperOn()).toBe(false)
    act(() => fireLoad())
    frame(2)
    expect(paperOn()).toBe(true)
  })
})
