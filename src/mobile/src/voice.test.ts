// @vitest-environment jsdom
//
// 推话键的**生命周期**。跟桌面端 useVoiceInput.test.tsx 同一个理由:麦克风是独占硬件,
// 没还回去 = 系统那颗录音点不灭;而这类坏法静态一个都看不出来。
//
// 另外三条是手机独有的、也只有真跑一遍才验得到:
//  ① 权限对话框还没点完就松手 —— 拿到的那条流必须当场还回去,不能挂在那儿录着;
//  ② 切后台/来电让轨道 ended —— 已录到的部分要照常识别,不能丢;
//  ③ 识别失败音频要留着(用户网络会间歇性黑洞,重说一遍是最糟的补救)。
//
// jsdom 没有 AudioContext / getUserMedia,这里全部造假 —— 造得刚好够跑通 captureFromStream。

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { pushToTalk, type PushToTalk, type VoicePhase } from './voice'

const tracks: Array<{ stop: ReturnType<typeof vi.fn>; ended?: () => void }> = []
let processor: { onaudioprocess: ((e: unknown) => void) | null } | null = null
const grants: Array<() => void> = []
let mediaFails: string | null = null

class FakeCtx {
  sampleRate = 16000 // 与目标一致 → 重采样 1:1,帧长可预期
  resume = vi.fn(async () => {})
  close = vi.fn(async () => {})
  destination = {}
  createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
  createScriptProcessor = vi.fn(() => {
    processor = { onaudioprocess: null, connect: vi.fn(), disconnect: vi.fn() } as never
    return processor
  })
}

/** 造一条流。`grant` 挂起时表示"权限对话框还开着"。 */
function fakeMedia(): void {
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: vi.fn(
        () =>
          new Promise((res, rej) => {
            const hand = (): void => {
              if (mediaFails) return rej(Object.assign(new Error(mediaFails), { name: mediaFails }))
              const track: (typeof tracks)[number] = {
                stop: vi.fn(),
                // captureFromStream 之外,voice.ts 自己会挂 'ended' —— 测试靠这个模拟来电
                ended: undefined
              }
              const t = {
                ...track,
                addEventListener: (k: string, f: () => void) => {
                  if (k === 'ended') track.ended = f
                },
                stop: track.stop
              }
              tracks.push(track)
              res({ getTracks: () => [t], getAudioTracks: () => [t] })
            }
            grants.push(hand)
            if (!pending) grants.shift()!()
          })
      )
    }
  })
}

/** true 时 getUserMedia 挂着不 resolve(模拟权限对话框还开着)。 */
let pending = false

/** 喂 n 帧。amp=0.5 是人说话的量级(Int16 峰值 ~16000,远超 VAD 阈值 900);0 是静音。 */
function feed(frames: number, amp: number): void {
  const data = new Float32Array(4096).fill(amp)
  const e = { inputBuffer: { getChannelData: () => data } }
  for (let i = 0; i < frames; i++) processor?.onaudioprocess?.(e)
}

interface Harness {
  ptt: PushToTalk
  phases: VoicePhase[]
  texts: string[]
  errors: Array<[string, boolean]>
  sent: ArrayBuffer[]
  settle(v?: { text?: string; throws?: string }): Promise<void>
}

function mount(): Harness {
  const phases: VoicePhase[] = []
  const texts: string[] = []
  const errors: Array<[string, boolean]> = []
  const sent: ArrayBuffer[] = []
  let resolveT: ((t: string) => void) | null = null
  let rejectT: ((e: Error) => void) | null = null

  const ptt = pushToTalk({
    transcribe: (pcm) => {
      sent.push(pcm)
      return new Promise<string>((ok, no) => {
        resolveT = ok
        rejectT = no
      })
    },
    phase: (p) => phases.push(p),
    text: (t) => texts.push(t),
    error: (m, r) => errors.push([m, r]),
    meter: () => undefined
  })

  return {
    ptt,
    phases,
    texts,
    errors,
    sent,
    settle: async (v) => {
      if (v?.throws) rejectT?.(new Error(v.throws))
      else resolveT?.(v?.text ?? '识别出来的话')
      await Promise.resolve()
      await Promise.resolve()
    }
  }
}

/** 按下 → 等 getUserMedia 落地 → 喂 n 帧语音。 */
async function speak(h: Harness, frames = 5): Promise<void> {
  h.ptt.press()
  await Promise.resolve()
  await Promise.resolve()
  feed(frames, 0.5)
}

beforeEach(() => {
  tracks.length = 0
  processor = null
  grants.length = 0
  pending = false
  mediaFails = null
  ;(window as unknown as { AudioContext: unknown }).AudioContext = FakeCtx
  fakeMedia()
})

describe('推话键', () => {
  it('按住 → 说 → 松开 → 出字,而且麦克风还回去了', async () => {
    const h = mount()
    await speak(h)
    expect(h.ptt.phase()).toBe('recording')
    h.ptt.release()
    expect(h.ptt.phase()).toBe('finalizing')
    // ★ 麦克风必须在**送去识别之前**就还回去 —— 等识别回来才关,那颗录音点会多亮好几秒
    expect(tracks[0]!.stop).toHaveBeenCalled()
    await h.settle({ text: '订个会议室' })
    expect(h.texts).toEqual(['订个会议室'])
    expect(h.ptt.phase()).toBe('idle')
    expect(h.ptt.canRetry()).toBe(false)
  })

  it('送出去的是 16k/16-bit PCM,长度对得上录了多久', async () => {
    const h = mount()
    await speak(h, 5)
    h.ptt.release()
    // 5 帧 × 4096 采样 × 2 字节(采样率 1:1)。少了就是重采样把音频吃掉了 —— 那种坏法
    // 表现为"识别出来只有半句",极难归因。
    expect(h.sent[0]!.byteLength).toBe(5 * 4096 * 2)
  })

  // ★ 只说了一声"喂"或者手指划过 —— 别去打扰识别,回一句人话
  it('没说话就松手:不送去识别', async () => {
    const h = mount()
    h.ptt.press()
    await Promise.resolve()
    await Promise.resolve()
    feed(6, 0) // 全静音
    h.ptt.release()
    expect(h.sent).toHaveLength(0)
    expect(h.errors[0]![0]).toContain('没听到')
    expect(h.ptt.phase()).toBe('idle')
  })

  // ★ ③ 网络会间歇性黑洞掉 —— 让用户重说一遍是最糟的补救
  it('识别失败:音频留着,重发走的是同一段', async () => {
    const h = mount()
    await speak(h)
    h.ptt.release()
    await h.settle({ throws: '连不上' })
    expect(h.ptt.canRetry()).toBe(true)
    expect(h.errors[0]![1]).toBe(true)
    h.ptt.retry()
    expect(h.sent).toHaveLength(2)
    expect(h.sent[1]!.byteLength).toBe(h.sent[0]!.byteLength)
    await h.settle({ text: '第二次成了' })
    expect(h.texts).toEqual(['第二次成了'])
    expect(h.ptt.canRetry()).toBe(false)
  })

  // ★ ① 权限对话框还开着就松手 —— 那条流要是不还,录音点会一直亮着而界面显示空闲
  it('权限还没点完就松手:流一到手就还回去', async () => {
    pending = true
    const h = mount()
    h.ptt.press()
    h.ptt.release() // 对话框还开着
    expect(h.ptt.phase()).toBe('idle')
    grants.shift()!() // 用户这才点了"允许"
    await Promise.resolve()
    await Promise.resolve()
    expect(tracks[0]!.stop).toHaveBeenCalled()
    expect(h.sent).toHaveLength(0)
  })

  // ★ ② 来电/切后台把轨道掐了 —— 已经说完的话不能丢
  it('录音中被来电打断:已录到的照常送去识别', async () => {
    const h = mount()
    await speak(h)
    tracks[0]!.ended!()
    expect(h.ptt.phase()).toBe('finalizing')
    expect(h.sent).toHaveLength(1)
  })

  it('取消:音频扔掉,不识别也不留重发', async () => {
    const h = mount()
    await speak(h)
    h.ptt.cancel()
    expect(h.ptt.phase()).toBe('idle')
    expect(h.sent).toHaveLength(0)
    expect(h.ptt.canRetry()).toBe(false)
    expect(tracks[0]!.stop).toHaveBeenCalled()
  })

  it('没给麦克风权限:给的是能照着做的一句话', async () => {
    mediaFails = 'NotAllowedError'
    const h = mount()
    h.ptt.press()
    await Promise.resolve()
    await Promise.resolve()
    expect(h.ptt.phase()).toBe('idle')
    expect(h.errors[0]![0]).toContain('麦克风')
    expect(h.errors[0]![1]).toBe(false)
  })

  // ★ gen 计数守的就是这条:第一次的权限对话框还挂着,用户已经松手又按了第二次。
  //   第一条流迟到时不能顶掉第二次的采集 —— 否则第二段录进去的是一路没人管的音频,
  //   松手时又被 teardown 停掉的是**另一条**流:表现为"偶尔按了没反应",最难查的那种。
  it('两次按下的权限对话框先后落地:迟到的那条流不顶掉在用的', async () => {
    pending = true
    const h = mount()
    h.ptt.press()
    h.ptt.release() // 第一次的对话框还开着就松手了
    h.ptt.press() // 立刻又按一次
    grants.shift()!() // 第一条流这才到 —— 它属于已经作废的那一次
    await Promise.resolve()
    await Promise.resolve()
    grants.shift()!() // 第二条流到
    await Promise.resolve()
    await Promise.resolve()

    expect(tracks[0]!.stop).toHaveBeenCalled() // 作废那条当场还回去
    expect(tracks[1]!.stop).not.toHaveBeenCalled() // 在用的这条还活着
    feed(4, 0.5)
    h.ptt.release()
    expect(h.sent[0]!.byteLength).toBe(4 * 4096 * 2)
  })

  it('已经在录了,再按一下不会开第二路采集', async () => {
    const h = mount()
    await speak(h)
    h.ptt.press()
    await Promise.resolve()
    expect(tracks).toHaveLength(1)
  })
})
