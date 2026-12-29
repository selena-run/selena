// @vitest-environment jsdom
//
// 语音采集的**生命周期**。麦克风是独占硬件:没还回去 = 系统菜单栏那颗录音点不灭,用户只
// 能重启应用。这类坏法静态一个都看不出来,只有"真挂载一次、真卸载一次、看 track 停没停"
// 算数 —— 所以这份是真渲染,不是读源码。
//
// jsdom 没有 AudioContext / getUserMedia,这里全部造假。造得刚好够跑通 captureFromStream:
// 一个能 resume / createMediaStreamSource / createScriptProcessor / close 的 ctx,一个
// getTracks() 里带 stop 探针的 stream。
//
// 照 error-boundary.test.tsx 的路子:文件级 docblock 开 jsdom,不引 testing-library。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useVoiceInput, type VoiceInput } from './useVoiceInput'

// React 要求测试环境显式声明"我会用 act()";不声明就每个用例刷一行警告,真正的失败反而被
// 埋在噪音里。只在这份文件里开,不动全局配置。
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const tracks: Array<{ stop: ReturnType<typeof vi.fn> }> = []
let transcribeResolvers: Array<(v: { ok: boolean; text: string; error?: string }) => void> = []

/** 最近一个被创建出来的采集节点 —— 测试靠它往 hook 里"喂声音"。 */
let processor: { onaudioprocess: ((e: unknown) => void) | null } | null = null

function fakeAudioContext(): void {
  class FakeCtx {
    sampleRate = 16000 // 和目标采样率一致 → 重采样是 1:1,帧长可预期
    resume = vi.fn(async () => {})
    close = vi.fn(async () => {})
    destination = {}
    createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
    createScriptProcessor = vi.fn(() => {
      processor = { onaudioprocess: null, connect: vi.fn(), disconnect: vi.fn() } as never
      return processor
    })
  }
  ;(window as unknown as { AudioContext: unknown }).AudioContext = FakeCtx
}

/** 喂 n 帧音频。amp=0.5 是人说话的量级(Int16 峰值 ~16000,远超 VAD 阈值 900);0 是静音。 */
function feed(frames: number, amp: number): void {
  const data = new Float32Array(4096).fill(amp)
  const e = { inputBuffer: { getChannelData: () => data } }
  act(() => {
    for (let i = 0; i < frames; i++) processor?.onaudioprocess?.(e)
  })
}

function fakeMedia(): void {
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: vi.fn(async () => {
        const track = { stop: vi.fn() }
        tracks.push(track)
        return { getTracks: () => [track] }
      })
    }
  })
}

let host: HTMLDivElement
let root: Root
let latest: VoiceInput | null = null
const texts: string[] = []

function Probe(): React.ReactElement {
  latest = useVoiceInput((t) => texts.push(t))
  return <div />
}

/** 等 start() 里那串 await(getUserMedia)落地。 */
async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

let transcribeCalls: ArrayBuffer[] = []

beforeEach(() => {
  tracks.length = 0
  texts.length = 0
  transcribeResolvers = []
  transcribeCalls = []
  processor = null
  latest = null
  fakeAudioContext()
  fakeMedia()
  ;(window as unknown as { api: unknown }).api = {
    stt: {
      transcribe: vi.fn((pcm: ArrayBuffer) => {
        transcribeCalls.push(pcm)
        return new Promise((resolve) => transcribeResolvers.push(resolve))
      })
    }
  }
  host = document.createElement('div')
  document.body.appendChild(host)
  act(() => {
    root = createRoot(host)
  })
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('useVoiceInput 的麦克风生命周期', () => {
  it('卸载即停掉音轨 —— 组件没了,硬件必须还回去', async () => {
    act(() => root.render(<Probe />))
    act(() => latest!.toggle())
    await settle()
    expect(tracks).toHaveLength(1)
    expect(tracks[0].stop).not.toHaveBeenCalled()

    act(() => root.unmount())
    expect(tracks[0].stop).toHaveBeenCalled()
  })

  it('卸载后,在途的识别结果不再回填(不会往一个已经消失的输入框写字)', async () => {
    act(() => root.render(<Probe />))
    act(() => latest!.toggle())
    await settle()
    act(() => root.unmount())

    // 卸载之后段识别才返回 —— 代数已经翻过,结果该被丢弃。
    for (const r of transcribeResolvers) r({ ok: true, text: '迟到的一句' })
    await act(async () => {
      await Promise.resolve()
    })
    expect(texts).toEqual([])
  })

  it('cancel() 放硬件、扔掉录到的音频、回 idle', async () => {
    act(() => root.render(<Probe />))
    act(() => latest!.toggle())
    await settle()
    expect(latest!.phase).toBe('recording')

    act(() => latest!.cancel())
    expect(tracks[0].stop).toHaveBeenCalled()
    expect(latest!.phase).toBe('idle')
    expect(latest!.canRetry, '取消不是失败,没有可重试的东西').toBe(false)
    expect(texts).toEqual([])
  })

  it('stop() 对非录音态是 no-op —— 宿主可以无脑调(抽屉 open 抖动就靠这个)', async () => {
    act(() => root.render(<Probe />))
    expect(latest!.phase).toBe('idle')
    act(() => latest!.stop())
    expect(latest!.phase).toBe('idle')
    expect(tracks).toHaveLength(0)
  })

  it('两个实例并存时,后点的那个会停掉前一个 —— 不许两路流抢同一个麦克风', async () => {
    function Two(): React.ReactElement {
      return (
        <>
          <Probe />
          <Second />
        </>
      )
    }
    let second: VoiceInput | null = null
    function Second(): React.ReactElement {
      second = useVoiceInput(() => {})
      return <div />
    }
    act(() => root.render(<Two />))

    act(() => latest!.toggle())
    await settle()
    expect(tracks).toHaveLength(1)

    act(() => second!.toggle())
    await settle()
    expect(tracks).toHaveLength(2)
    expect(tracks[0].stop, '第一路应当被后来者停掉').toHaveBeenCalled()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 整段一次识别 —— 这一组钉的是架构本身。
// ─────────────────────────────────────────────────────────────────────────────
//
// 这里曾经是"VAD 按句切段、每句一条连接"。换掉的两个理由都会被下面的用例守住:
// ① 大模型靠上下文吃饭,喂碎片等于把它当小模型用 → 一次录音只能有 **1 次** transcribe。
// ② 用户网络会间歇性黑洞掉去火山的路由,要 N 次连接都成功 = p^N → 连接次数必须是 1。
// 顺带守住第三件事:整段失败时音频**留着**能重试 —— 丢一整段的代价比以前丢一句大得多。
describe('整段录音,一次识别', () => {
  async function recordAndStop(frames = 6): Promise<void> {
    act(() => root.render(<Probe />))
    act(() => latest!.toggle())
    await settle()
    feed(frames, 0.5)
    act(() => latest!.stop())
  }

  it('说了好几"句"也只发一次 —— 中间的停顿不再切段', async () => {
    act(() => root.render(<Probe />))
    act(() => latest!.toggle())
    await settle()
    feed(4, 0.5) // 第一句
    feed(20, 0) // 中间一段长静音(旧实现在这里就会切段送识别)
    feed(4, 0.5) // 第二句
    expect(transcribeCalls, '录音期间一次都不该发').toHaveLength(0)

    act(() => latest!.stop())
    expect(transcribeCalls, '整段只发一次').toHaveLength(1)
    expect(latest!.phase).toBe('finalizing')
  })

  it('识别成功 → 整段文字一次落进输入框', async () => {
    await recordAndStop()
    transcribeResolvers[0]({ ok: true, text: '帮我在中继上部署一下' })
    await act(async () => {
      await Promise.resolve()
    })
    expect(texts).toEqual(['帮我在中继上部署一下'])
    expect(latest!.phase).toBe('idle')
    expect(latest!.canRetry).toBe(false)
  })

  it('识别失败 → 音频留着,retry() 重发同一段,不用重说', async () => {
    await recordAndStop()
    const sent = transcribeCalls[0]
    transcribeResolvers[0]({ ok: false, text: '', error: '连接火山语音服务超时,请重试。' })
    await act(async () => {
      await Promise.resolve()
    })
    expect(latest!.error).toContain('超时')
    expect(latest!.canRetry).toBe(true)
    expect(latest!.phase).toBe('idle')

    act(() => latest!.retry())
    expect(transcribeCalls).toHaveLength(2)
    expect(transcribeCalls[1], '重发的必须是原来那段音频').toBe(sent)
    expect(latest!.phase).toBe('finalizing')

    transcribeResolvers[1]({ ok: true, text: '第二次通了' })
    await act(async () => {
      await Promise.resolve()
    })
    expect(texts).toEqual(['第二次通了'])
    expect(latest!.canRetry, '成功之后就没什么可重试的了').toBe(false)
  })

  it('全程没出声 → 不发请求,直接说"没录到"', async () => {
    act(() => root.render(<Probe />))
    act(() => latest!.toggle())
    await settle()
    feed(10, 0) // 只有静音
    act(() => latest!.stop())
    expect(transcribeCalls).toHaveLength(0)
    expect(latest!.error).toContain('没有录到声音')
    expect(latest!.phase).toBe('idle')
  })

  it('录音时电平跟着声音走 —— 那根横条不能是假动画', async () => {
    act(() => root.render(<Probe />))
    act(() => latest!.toggle())
    await settle()
    expect(latest!.levelRef.current).toBe(0)
    feed(1, 0.5)
    expect(latest!.levelRef.current).toBeGreaterThan(0.5)
    expect(latest!.secondsRef.current).toBeGreaterThan(0)
  })
})
