// 语音输入(渲染层):录音全程攒在本地,松手后**整段一次**送去识别。
//
// 为什么是整段而不是按句切段(这里曾经是"VAD 切句 + 每句一条短连接 + 逐句冒字",换掉了):
//
// ① 识别质量 —— 这是主要原因。Seed-ASR 是大模型,它比小模型强的地方几乎全在上下文:同音词
//    靠上下文定、断句和标点靠上下文定、专有名词靠上下文定。把一句话剁成 2 秒的碎片、每片
//    孤立识别,等于把它当小模型用。整段进去,同样一段话的准确度是另一个层级。
// ② 连接次数 —— 有些网络会**间歇性黑洞掉**去火山那几个 IP 的路由(实测:traceroute 到
//    内网第 3 跳之后全丢,而同时 baidu / volcengine.com 正常;通的时候握手 150ms,不通的时候
//    连普通 HTTPS 都超时)。设路由可用比例为 p:切成 N 段就要 N 次连接都成功 = p^N,整段只要
//    一次 = p。实测 p≈0.5 的窗口里,4 段是 6%,整段是 50%。
//
// 代价是没有"逐句冒字"了。补偿:录音时给电平条 + 计时(看得见它在收音),识别时给"识别中…";
// 万一整段失败,音频**留着**、可以点「重试」——不用重说一遍。这条在路由会断的网络上很重要。
//
// 采集与重采样在 `@shared/voice-pcm` —— **手机端用的是同一份**(识别质量在那一层就定死了,
// 两边各写一份就会得到不同结果,而那种差异没人查得出来)。

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  captureFromStream,
  framePeak,
  joinFrames,
  LEVEL_FULL_SCALE,
  MIN_VOICED_FRAMES,
  PREROLL_FRAMES,
  TARGET_RATE,
  VOICE_PEAK,
  type Capture
} from '../../shared/voice-pcm'

export type VoicePhase = 'idle' | 'recording' | 'finalizing'

export interface VoiceInput {
  phase: VoicePhase
  error: string | null
  supported: boolean
  /**
   * 录音电平 0~1(给电平条)与已录秒数。**放 ref 不放 state**:它们每 ~85ms 变一次,走 state
   * 就是每秒十几次整棵组件树重渲染 —— 而消费它们的只有一根横条和一行秒数,让那个组件自己
   * 用 rAF 读 ref、直接写 DOM 更便宜(见 voice-control.tsx 的 VoiceMeter)。
   */
  levelRef: React.RefObject<number>
  secondsRef: React.RefObject<number>
  /** 上一段识别失败、音频还留着 —— 可以重试,不用重说一遍。 */
  canRetry: boolean
  /** 点一下:空闲→开始;录音中→停止并识别;识别中→忽略。 */
  toggle: () => void
  /**
   * 收尾:停止采集并把这一整段送去识别。非录音态是 no-op,宿主可以无脑调 ——
   * 常驻挂载的宿主(隐藏≠卸载)在"离场"时该调它,而不是 cancel()。
   */
  stop: () => void
  /** 丢弃:在途识别作废、录到的音频扔掉、不落文字。Esc 和「取消」按钮走这条。 */
  cancel: () => void
  /** 重发上一段失败的音频。 */
  retry: () => void
  clearError: () => void
}

/**
 * 说到这么久就在状态条上提醒一句,但**不打断**。
 *
 * 以前这里是 60s 硬停,那是流式时代的约束:识别在一条 WebSocket 上进行,连接活得越久越容易
 * 被 VPN 掐掉。换成录音文件识别之后没有长连接了 —— 一次 POST 把音频交上去、几秒后取
 * 结果,录 3 分钟和录 10 秒对网络是一回事。所以没有理由再打断用户,提醒一下就够了。
 */
export const WARN_AFTER_SEC = 120
/**
 * 兜底上限:忘了按停止的话,一小时录音会变成上百 MB 的 base64 塞进一次请求。这不是产品
 * 限制(用户永远不该撞到它),是防跑飞。到顶时**收尾并识别**,不是丢弃 —— 丢弃等于吞掉
 * 用户已经说完的话。
 */
const MAX_RECORD_SEC = 600
const MAX_RECORD_SAMPLES = TARGET_RATE * MAX_RECORD_SEC

// 同一时刻只允许一路采集。这个 hook 有两个实例(主对话 + 秘书抽屉),而抽屉是**非阻塞**
// 浮层——两个麦克风按钮同时点得到。两路 getUserMedia 并存不只是浪费:两个 AudioContext
// 抢同一个设备,回声消除互相打架,两边都识别不准。后来者赢(用户刚点的那个才是他想要的),
// 前一个按 stop 处理——它已录到的话照常识别并落进它自己的输入框,不丢。
let activeRecorder: (() => void) | null = null

export function useVoiceInput(onText: (text: string) => void): VoiceInput {
  const [phase, setPhaseState] = useState<VoicePhase>('idle')
  const [error, setError] = useState<string | null>(null)
  const [canRetry, setCanRetry] = useState(false)
  const onTextRef = useRef(onText)
  onTextRef.current = onText

  const phaseRef = useRef<VoicePhase>('idle')
  const setPhase = useCallback((p: VoicePhase): void => {
    phaseRef.current = p
    setPhaseState(p)
  }, [])

  const captureRef = useRef<Capture | null>(null)
  const startingRef = useRef(false)
  // 「停我」句柄:身份必须稳定(activeRecorder 要拿它做等值比较),所以套一层 ref 间接调用,
  // 而不是直接把 stop 存进去 —— stop 定义在 start 之后,直接引用还会撞上声明顺序。
  const stopRef = useRef<() => void>(() => {})
  const stopSelfRef = useRef((): void => stopRef.current())
  const releaseActive = (): void => {
    if (activeRecorder === stopSelfRef.current) activeRecorder = null
  }
  // 代数计数:cancel/新一轮录音后,在途的识别结果作废(闭包比对代数即可)。
  const genRef = useRef(0)

  // ── 录音缓冲(全在 ref,音频回调里高频读写)────────────────────────────────────
  const bufRef = useRef<Int16Array[]>([])
  const prerollRef = useRef<Int16Array[]>([])
  const startedRef = useRef(false) // 是否已经开过口(开口前的静音不进缓冲)
  const voicedRef = useRef(0)
  const samplesRef = useRef(0)
  const levelRef = useRef(0)
  const secondsRef = useRef(0)
  /** 识别失败时留着的那段音频 —— 路由会断的网络上,让用户点一下重试比让他重说一遍强得多。 */
  const pendingPcmRef = useRef<ArrayBuffer | null>(null)

  const supported =
    typeof navigator !== 'undefined' &&
    !!navigator.mediaDevices?.getUserMedia &&
    typeof (window.AudioContext || (window as unknown as { webkitAudioContext?: unknown }).webkitAudioContext) !== 'undefined'

  const cleanupCapture = (): void => {
    captureRef.current?.stop()
    captureRef.current = null
  }

  const resetBuffer = (): void => {
    bufRef.current = []
    prerollRef.current = []
    startedRef.current = false
    voicedRef.current = 0
    samplesRef.current = 0
    levelRef.current = 0
    secondsRef.current = 0
  }

  /** 把一整段 PCM 送去识别。失败时把音频留在 pendingPcmRef 上,供「重试」复用。 */
  const recognize = useCallback(
    async (pcm: ArrayBuffer, gen: number): Promise<void> => {
      try {
        const res = await window.api.stt.transcribe(pcm)
        if (gen !== genRef.current) return
        if (res.ok && res.text) {
          pendingPcmRef.current = null
          setCanRetry(false)
          onTextRef.current(res.text)
        } else {
          pendingPcmRef.current = pcm
          setCanRetry(true)
          setError(res.error || '没有识别到文字。')
        }
      } catch {
        if (gen !== genRef.current) return
        pendingPcmRef.current = pcm
        setCanRetry(true)
        setError('识别没能完成,请重试。')
      } finally {
        if (gen === genRef.current) setPhase('idle')
      }
    },
    [setPhase]
  )

  const onFrame = useCallback((gen: number, f: Int16Array): void => {
    if (gen !== genRef.current || phaseRef.current !== 'recording') return
    const peak = framePeak(f)
    // 电平条:峰值归一 + 只快涨慢落(裸峰值每帧乱跳,看着像坏了)。
    levelRef.current = Math.max(Math.min(peak / LEVEL_FULL_SCALE, 1), levelRef.current * 0.8)
    const isVoice = peak >= VOICE_PEAK
    if (!startedRef.current) {
      if (!isVoice) {
        // 还没开口:滚动留几帧 preroll,开口那一下不至于被掐掉字头。
        prerollRef.current.push(f)
        if (prerollRef.current.length > PREROLL_FRAMES) prerollRef.current.shift()
        return
      }
      startedRef.current = true
      bufRef.current = [...prerollRef.current]
      for (const p of prerollRef.current) samplesRef.current += p.length
      prerollRef.current = []
    }
    bufRef.current.push(f)
    samplesRef.current += f.length
    if (isVoice) voicedRef.current++
    secondsRef.current = samplesRef.current / TARGET_RATE
    // 到顶自动收尾。**不是静默截断** —— 截断等于吞掉后半句,收尾会把已录的照常识别出来。
    if (samplesRef.current >= MAX_RECORD_SAMPLES) stopSelfRef.current()
  }, [])

  const start = useCallback(async (): Promise<void> => {
    if (startingRef.current || phaseRef.current !== 'idle') return
    startingRef.current = true
    setError(null)
    setCanRetry(false)
    pendingPcmRef.current = null
    resetBuffer()
    const gen = ++genRef.current
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }
      })
      if (gen !== genRef.current) {
        stream.getTracks().forEach((t) => t.stop())
        return
      }
      // 抢麦在拿到 stream 之后才做:权限被拒时不该把另一路正在录的也误杀。
      if (activeRecorder && activeRecorder !== stopSelfRef.current) activeRecorder()
      activeRecorder = stopSelfRef.current
      captureRef.current = captureFromStream(stream, (f) => onFrame(gen, f))
      setPhase('recording')
    } catch (e) {
      const err = e as DOMException
      if (err?.name === 'NotAllowedError' || err?.name === 'SecurityError') {
        setError('麦克风权限被拒绝。请在「系统设置 → 隐私与安全性 → 麦克风」里允许 Selena。')
      } else if (err?.name === 'NotFoundError') {
        setError('没有找到麦克风设备。')
      } else {
        setError('无法访问麦克风:' + (err?.message ?? '未知错误'))
      }
    } finally {
      startingRef.current = false
    }
  }, [onFrame, setPhase])

  const stop = useCallback((): void => {
    if (phaseRef.current !== 'recording') return
    const gen = genRef.current
    cleanupCapture()
    releaseActive()
    const frames = bufRef.current
    const voiced = voicedRef.current
    resetBuffer()
    if (!frames.length || voiced < MIN_VOICED_FRAMES) {
      setPhase('idle')
      setError('没有录到声音,请再说一次。')
      return
    }
    setPhase('finalizing')
    void recognize(joinFrames(frames), gen)
  }, [recognize, setPhase])

  stopRef.current = stop

  const toggle = useCallback((): void => {
    const p = phaseRef.current
    if (p === 'recording') stop()
    else if (p === 'idle') void start()
    // finalizing: 忽略
  }, [start, stop])

  const cancel = useCallback((): void => {
    genRef.current++
    cleanupCapture()
    releaseActive()
    resetBuffer()
    pendingPcmRef.current = null
    setCanRetry(false)
    setError(null) // 取消之后还挂着上一次的红色错误条是不对的
    setPhase('idle')
  }, [setPhase])

  const retry = useCallback((): void => {
    const pcm = pendingPcmRef.current
    if (!pcm || phaseRef.current !== 'idle') return
    setError(null)
    setPhase('finalizing')
    void recognize(pcm, genRef.current)
  }, [recognize, setPhase])

  // 卸载即放麦克风:它是独占硬件,组件没了还占着,系统菜单栏那颗录音点就不灭,用户只能重启。
  // 这里**只放硬件、不动 state**(组件都不在了,setPhase 没有意义);genRef++ 让在途的识别
  // 结果落空,不会再往一个已经消失的输入框上追加。
  // 注意这只兜"真 unmount"。常驻挂载的宿主(秘书抽屉靠 CSS display:none 隐藏)根本走不到
  // 这里 —— 那条路得宿主自己在隐藏时调 stop()。
  useEffect(() => {
    return () => {
      // exhaustive-deps 会警告"cleanup 里读 ref 拿到的是变化后的值"——这里要的正是变化后
      // 的值:genRef 是代数计数器、captureRef 是当前采集器,不是 React 渲染出的 DOM 节点。
      // eslint-disable-next-line react-hooks/exhaustive-deps
      genRef.current++
      captureRef.current?.stop()
      captureRef.current = null
      releaseActive()
    }
  }, [])

  const clearError = useCallback((): void => {
    setError(null)
    // 清掉提示 = 用户不打算重试了,音频也没必要再占着。
    pendingPcmRef.current = null
    setCanRetry(false)
  }, [])

  return { phase, error, supported, levelRef, secondsRef, canRetry, toggle, stop, cancel, retry, clearError }
}
