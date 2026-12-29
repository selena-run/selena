// 麦克风采集 → 16kHz/16-bit/mono PCM。**桌面和手机共用这一份。**
//
// 为什么共用:用户要求手机的识别质量「和桌面端一致」,而识别质量在这一层就定死了 ——
// 重采样的相位、int16 的取值范围、VAD 的阈值,任一处两边不一样,同一句话就会得到不同结果,
// 而那种差异没人查得出来(听起来都像"手机识别得差一点")。所以这里不是复用代码,是复用**判据**。
//
// 这个文件只碰 Web Audio,**主进程永远不许 import 它**(main 那边只收成品 PCM)。
// 它放在 shared 里的唯一理由是两个前端都要用。

/** 送去识别的采样率。Seed-ASR 收 16k/16-bit/mono,这个数字不能改。 */
export const TARGET_RATE = 16000

// ── VAD 参数(依据实测:静音帧 Int16 峰值 ~1-400,语音帧 ~1700-12000)──────────
// VAD 只干三件事:掐掉开口前的静音、判断"整段是不是根本没说话"、限时长。**不切句** ——
// 切句会把 Seed-ASR 当小模型用(它比小模型强的地方几乎全在上下文)。
/** 帧峰值 ≥ 此值算语音。 */
export const VOICE_PEAK = 900
/** 整段语音帧少于此 → 当噪声丢弃。 */
export const MIN_VOICED_FRAMES = 3
/** 开口前回补的帧数(不掐掉句首)。 */
export const PREROLL_FRAMES = 4
/** 电平归一的参考峰值:实测语音帧峰值 1700~12000,拿 12000 当满格,超了夹住。 */
export const LEVEL_FULL_SCALE = 12000

/**
 * 一帧多少个**输入率**采样点(`createScriptProcessor` 的缓冲大小)。
 *
 * ⚠️ 这个数单独看没意义,它和上面两个**以帧为单位**的阈值是一套:`MIN_VOICED_FRAMES` /
 *    `PREROLL_FRAMES` 数的是帧,一帧多长由这里决定。48k 输入下一帧 ≈ 85ms,于是
 *    「少于 3 帧算噪声」真正的意思是「少于 ~256ms」、「回补 4 帧」是「回补 ~341ms」。
 *
 * ⚠️ 原生端(Swift)没有 ScriptProcessor,采集回调给多大的块由 AudioUnit 说了算,
 *    **不能拿回调当帧**。原生端要自己把 16k 流切成等长帧,长度取
 *    `CAPTURE_FRAME_SAMPLES / 输入率 × TARGET_RATE`;48k 下就是 1365 个 16k 采样点。
 *    切得不一样的症状:同一句话在手机上被判成噪声丢掉,或者句首被掐,而两边都不报错。
 */
export const CAPTURE_FRAME_SAMPLES = 4096

/**
 * 线性插值重采样器:任意输入率 → 目标率。
 *
 * **有状态**(跨回调保留小数相位)—— 每次采集新建一个,不要复用。少了这个相位余量,
 * 每个缓冲边界都会重新对齐,几十毫秒一次的细微跳变累积成可听的杂音。
 */
export function makeResampler(inRate: number, outRate: number): (input: Float32Array) => Int16Array {
  const ratio = inRate / outRate
  let pos = 0
  return (input: Float32Array): Int16Array => {
    const out: number[] = []
    while (pos < input.length) {
      const i0 = Math.floor(pos)
      const t = pos - i0
      const a = input[i0]
      const b = i0 + 1 < input.length ? input[i0 + 1] : input[input.length - 1]
      out.push(a + (b - a) * t)
      pos += ratio
    }
    pos -= input.length // 余量带到下一个缓冲
    const pcm = new Int16Array(out.length)
    for (let k = 0; k < out.length; k++) {
      const v = Math.max(-1, Math.min(1, out[k]))
      pcm[k] = v < 0 ? v * 0x8000 : v * 0x7fff
    }
    return pcm
  }
}

export function framePeak(f: Int16Array): number {
  let peak = 0
  for (let i = 0; i < f.length; i++) {
    const s = f[i] < 0 ? -f[i] : f[i]
    if (s > peak) peak = s
  }
  return peak
}

export function joinFrames(frames: Int16Array[]): ArrayBuffer {
  let total = 0
  for (const f of frames) total += f.length
  const out = new Int16Array(total)
  let off = 0
  for (const f of frames) {
    out.set(f, off)
    off += f.length
  }
  return out.buffer as ArrayBuffer
}

export interface Capture {
  stop: () => void
}

/**
 * 从一条 MediaStream 持续吐 16k PCM 帧。
 *
 * 采集用 ScriptProcessorNode(而非 AudioWorklet):worklet 要**加载模块**,桌面端在
 * `file://` + 严格 CSP 下加载不了。ScriptProcessor 虽标记废弃,但无需加载模块、通用、CSP 安全。
 *
 * ⚠️ iOS 的 AudioContext 采样率固定 48000(拿不到 16000),所以重采样不是可选项。
 */
export function captureFromStream(stream: MediaStream, onFrame: (f: Int16Array) => void): Capture {
  const AC: typeof AudioContext = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
  const ctx = new AC()
  // 新建的 AudioContext 可能是 suspended(自动播放策略),不 resume 则 onaudioprocess 永不触发。
  // iOS 上这一句必须发生在用户手势的调用栈里 —— 所以调用方要在按下推话键时就走到这儿。
  void ctx.resume()
  const source = ctx.createMediaStreamSource(stream)
  const processor = ctx.createScriptProcessor(CAPTURE_FRAME_SAMPLES, 1, 1)
  const resample = makeResampler(ctx.sampleRate, TARGET_RATE)
  processor.onaudioprocess = (e): void => {
    const pcm = resample(e.inputBuffer.getChannelData(0))
    if (pcm.length) onFrame(pcm)
  }
  source.connect(processor)
  processor.connect(ctx.destination) // ScriptProcessor 需连到 destination 才会触发;输出静默
  let stopped = false
  return {
    stop: (): void => {
      if (stopped) return
      stopped = true
      try {
        processor.onaudioprocess = null
        processor.disconnect()
        source.disconnect()
        stream.getTracks().forEach((t) => t.stop())
        void ctx.close()
      } catch {
        /* ignore */
      }
    }
  }
}
