// 推话键 —— 手机端的主输入方式。
//
// 采集/重采样/VAD 全部走 `@shared/voice-pcm`,和桌面端**同一份**:识别质量在那一层就定死了。
// 这个文件只管手机上多出来的那几件事:
//
//  ① **`getUserMedia` 必须在用户手势的调用栈里起头** —— iOS 上不是权限问题,是
//     AudioContext 会停在 suspended、`onaudioprocess` 一次都不触发,表现为"按了没反应"。
//     所以 `press()` 里第一件事就是 `getUserMedia`,不 await 别的东西。
//  ② **切后台 / 来电会中断音频流。** 已经录到的部分照常送去识别 —— 丢掉等于吞掉用户
//     已经说完的话。
//  ③ **识别失败时音频留着**。用户的网络会间歇性黑洞掉去火山的路由(桌面端注释里有实测),
//     让他重说一遍是最糟的补救。

import { captureFromStream, framePeak, joinFrames, MIN_VOICED_FRAMES, PREROLL_FRAMES, TARGET_RATE, VOICE_PEAK, LEVEL_FULL_SCALE, type Capture } from '@shared/voice-pcm'

export type VoicePhase = 'idle' | 'recording' | 'finalizing'

export interface VoiceHost {
  /** 送一整段 PCM 去识别。 */
  transcribe(pcm: ArrayBuffer): Promise<string>
  /** 阶段变了(重画按钮)。 */
  phase(p: VoicePhase): void
  /** 识别出文字了。 */
  text(t: string): void
  /** 出错了,一句人话。`canRetry` 为真时音频还留着。 */
  error(msg: string, canRetry: boolean): void
  /** 电平 0~1 + 已录秒数。**每 ~85ms 一次**,宿主别拿它触发重排。 */
  meter(level: number, seconds: number): void
}

/**
 * 兜底上限:忘了松手不该变成上百 MB。到顶时**收尾并识别**,不是丢弃。
 *
 * 比桌面端(600s)短得多,因为**上行的成本换人了**:以前这些字节走局域网到电脑,几乎免费;
 * 现在手机直连火山,它们要从手机的 WiFi/蜂窝爬上公网(base64 之后还要再涨三分之一)。
 * 600s = 25MB 一个 POST,而正常说一句话是 10~20s ≈ 半兆多。120s 已经宽得离谱了。
 */
const MAX_RECORD_SEC = 120
const MAX_RECORD_SAMPLES = TARGET_RATE * MAX_RECORD_SEC

export interface PushToTalk {
  phase(): VoicePhase
  /** 按下:开始录。已经在录就忽略。 */
  press(): void
  /** 松手:停止并识别。 */
  release(): void
  /** 丢弃这一段(上滑取消)。 */
  cancel(): void
  /** 重发上一段没送成的音频。 */
  retry(): void
  canRetry(): boolean
}

export function pushToTalk(host: VoiceHost): PushToTalk {
  let phase: VoicePhase = 'idle'
  let capture: Capture | null = null
  let frames: Int16Array[] = []
  let voiced = 0
  let samples = 0
  /** 开口之前的帧滚在这儿,开口时回补 —— 不掐掉句首那半个字。 */
  let preroll: Int16Array[] = []
  let started = false
  let pending: ArrayBuffer | null = null
  /** 这一次按下的序号:松手/取消后迟到的帧不该再进桶。 */
  let gen = 0

  const setPhase = (p: VoicePhase): void => {
    phase = p
    host.phase(p)
  }

  function teardown(): void {
    capture?.stop()
    capture = null
  }

  function press(): void {
    if (phase !== 'idle') return
    const my = ++gen
    frames = []
    preroll = []
    voiced = 0
    samples = 0
    started = false
    setPhase('recording')
    // ① 手势栈里第一件事。await 之后就不是"用户手势"了,但 getUserMedia 本身已经起头。
    navigator.mediaDevices
      .getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
      .then((stream) => {
        if (my !== gen || phase !== 'recording') {
          stream.getTracks().forEach((t) => t.stop()) // 权限对话框还没点完就松手了
          return
        }
        // ② 拔耳机 / 来电 / 切后台会让轨道 ended —— 当收尾处理,不当错误。
        stream.getAudioTracks().forEach((t) => t.addEventListener('ended', () => { if (my === gen && phase === 'recording') release() }))
        // 这里**不需要**再查一次 `my !== gen`:停止采集时 captureFromStream 会把
        // onaudioprocess 置空,而 JS 单线程 ⇒ 停之后不可能再有帧进来。真正有竞态的是上面
        // 那个 `.then`(权限对话框慢慢点着,期间用户已经松手甚至又按了一次)。
        capture = captureFromStream(stream, (f) => {
          const peak = framePeak(f)
          host.meter(Math.min(1, peak / LEVEL_FULL_SCALE), samples / TARGET_RATE)
          if (!started) {
            if (peak < VOICE_PEAK) {
              preroll.push(f)
              if (preroll.length > PREROLL_FRAMES) preroll.shift()
              return
            }
            started = true
            frames.push(...preroll)
            samples += preroll.reduce((n, x) => n + x.length, 0)
            preroll = []
          }
          if (peak >= VOICE_PEAK) voiced++
          frames.push(f)
          samples += f.length
          if (samples >= MAX_RECORD_SAMPLES) release()
        })
      })
      .catch((e: DOMException) => {
        if (my !== gen) return
        setPhase('idle')
        host.error(
          e?.name === 'NotAllowedError'
            ? '没拿到麦克风权限。Safari 地址栏左边的「ᴀA」→ 网站设置 → 麦克风 → 允许。'
            : '打不开麦克风。别的 App 可能正占着它。',
          false
        )
      })
  }

  function release(): void {
    if (phase !== 'recording') return
    gen++
    teardown()
    if (voiced < MIN_VOICED_FRAMES) {
      setPhase('idle')
      host.error('没听到说话。', false)
      return
    }
    pending = joinFrames(frames)
    frames = []
    void send()
  }

  async function send(): Promise<void> {
    const pcm = pending
    if (!pcm) return
    setPhase('finalizing')
    try {
      const text = await host.transcribe(pcm)
      // ③ 成功才丢音频。
      pending = null
      setPhase('idle')
      if (text.trim()) host.text(text)
      else host.error('这段没识别出内容。', true)
    } catch (e) {
      setPhase('idle')
      host.error(`${(e as Error).message}(音频留着,可以重发)`, true)
    }
  }

  return {
    phase: () => phase,
    press,
    release,
    cancel: () => {
      if (phase === 'recording') {
        gen++
        teardown()
      }
      pending = null
      frames = []
      setPhase('idle')
    },
    retry: () => {
      if (phase === 'idle' && pending) void send()
    },
    canRetry: () => pending !== null
  }
}
