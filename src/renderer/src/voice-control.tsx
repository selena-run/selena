// 语音输入的**表现层**,主对话和秘书抽屉共用。采集/VAD/识别在 useVoiceInput.ts,
// 这一层只管三件事:按钮长什么样、状态条说什么、定稿的文字怎么落进输入框。
//
// 为什么要抽出来:这三件事原先在两个入口各写了一遍,然后漂了 —— 秘书那侧缺 supported
// 守卫(设备不支持也照渲染)、缺密钥守卫(没配密钥点下去会静默录一堆废音)、缺
// aria-pressed、finalizing 时不 disable、定稿后不回焦,文案还各写了一版。
//
// 为什么是 hook 而不是组件:状态条在 textarea **上方**、按钮在操作行**里**,中间隔着
// 别的内容(缩略图、@mention 菜单),一个组件返回不了两个位置。所以这里把两个节点交出去
// 让宿主自己摆。
//
// 为什么按钮是 variant 参数而不是 render prop:render prop 会把 <button> 元素本身还给
// 调用方,而上面列的那些漂移**全都长在那个 button 上**。交出去,今天修好的明天原样长回来。
// 两个变体的差异加起来只有一行 children,不值得为此把契约让出去。

import { useCallback, useEffect, useRef, useState } from 'react'
import { IconMic } from './glyphs'
import { useVoiceInput, WARN_AFTER_SEC, type VoicePhase } from './useVoiceInput'
import { replaceIn } from './text-edit'
import { spliceVoiceText } from './voice-text'

export interface VoiceControl {
  /** 状态条(草稿 / 识别中 / 错误 / 取消)—— 放输入框上方。空闲无事时它自己渲染成空。 */
  banner: React.JSX.Element
  /** 麦克风 / 语音球 —— 放操作行里。设备不支持时为 null,宿主不必自己判断。 */
  button: React.JSX.Element | null
  phase: VoicePhase
  /**
   * 出错了没有。**不是给宿主自己画错误用的**(那还是 `banner` 的活)——它回答的是
   * 「状态条此刻有没有内容」:`phase` 回到 idle 之后 banner 里可能还挂着一条错误,
   * 只看 phase 的宿主会把状态条的位置收掉,于是"识别失败"永远没人看见。
   * 秘书抽屉收起态那条 56px 的 bar 靠它决定要不要把输入框的位置让出来。
   */
  error: string | null
  /** 丢弃在途识别,不落文字(Esc / 「取消」)。 */
  cancel: () => void
  /** 停止采集但保留已识别的句子(常驻挂载的宿主"离场"时调)。 */
  stop: () => void
  /** 重查密钥是否已配置(设置页关掉时调)。 */
  refreshReady: () => void
  /**
   * 只清错误条,不动录音/识别中的在途操作(error 只会在 phase 回到 idle 后才非空,两者
   * 不会同时发生)。宿主在"切到另一个会话"时该调它 —— 这个 hook 是 App 级单例,共用同一份
   * error state,不切会话就不会自己清,于是上一个会话的失败提示会糊到新会话头上。
   */
  clearError: () => void
}

export interface VoiceControlOptions {
  variant: 'mic' | 'orb'
  /** 只在输入框没挂着时用(秘书收起态录音,那一格让给了状态条);平时直接写 `inputRef` 那个框。 */
  setValue: React.Dispatch<React.SetStateAction<string>>
  inputRef: React.RefObject<HTMLTextAreaElement | null>
  /** 没配火山密钥时点按钮 → 引导去设置,而不是无声失败。 */
  onNeedSetup: () => void
  /** 宿主是否在场;false→true 时重查密钥状态。默认 true。 */
  active?: boolean
}

/**
 * 光标只在输入框**当前是焦点**时现读现用 —— 用户边录边打字,插入点就跟着他走,不会错位。
 * 否则用点麦克风那一瞬记下的位置:那时焦点刚从 textarea 跳到按钮上,但 textarea 会保留
 * 失焦前的 selection,读到的正是用户真正的插入点。
 */
function caretFor(el: HTMLTextAreaElement, remembered: number | null): number | null {
  return document.activeElement === el ? el.selectionStart : remembered
}

/**
 * 记下点按钮那一刻的插入点。
 * ⚠️ 从没被聚焦过的 textarea,selectionStart 恒为 0 —— 内容非空时没法区分"没点过"和
 * "用户真把光标放在了最前面",这里一律按前者处理(记 null = 退回追加到末尾 = 改造前的
 * 行为)。后者是罕见意图;而前者一旦猜错,整段话会被怼到已有文字前面,是明显的坏。
 */
function rememberCaret(el: HTMLTextAreaElement | null): number | null {
  if (!el) return null
  return el.selectionStart > 0 || el.value.length === 0 ? el.selectionStart : null
}

function VoiceButton({
  variant,
  phase,
  ready,
  onPress
}: {
  variant: 'mic' | 'orb'
  phase: VoicePhase
  ready: boolean
  onPress: () => void
}): React.JSX.Element {
  const title =
    phase === 'recording' ? '停止并识别' : phase === 'finalizing' ? '识别中…' : ready ? '语音输入' : '语音输入(点此设置密钥)'
  const cls =
    variant === 'mic'
      ? `composer__mic${phase === 'recording' ? ' is-recording' : ''}${phase === 'finalizing' ? ' is-busy' : ''}`
      : `butler-orb butler-orb--${phase}`
  return (
    <button
      type="button"
      className={cls}
      title={title}
      aria-label={title}
      aria-pressed={phase === 'recording'}
      disabled={phase === 'finalizing'}
      onClick={onPress}
    >
      {variant === 'mic' ? (
        <IconMic />
      ) : (
        <>
          <span className="butler-orb__b1" />
          <span className="butler-orb__b2" />
          <span className="butler-orb__b3" />
        </>
      )}
    </button>
  )
}

/**
 * 电平条 + 计时。整段录音没有"逐句冒字"了,这条横条就是用户唯一能确认"它真的在收音"的东西
 * —— 所以它必须真的跟着声音动,不能是个假的循环动画。
 *
 * 用 rAF 直接写 DOM,不走 React:电平每 ~85ms 变一次,走 state 就是每秒十几次把整棵组件树
 * (主对话那侧是几千行的 App)重渲染一遍,只为动一根横条。
 */
function VoiceMeter({ levelRef, secondsRef }: { levelRef: React.RefObject<number>; secondsRef: React.RefObject<number> }): React.JSX.Element {
  const barRef = useRef<HTMLSpanElement>(null)
  const timeRef = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    let raf = 0
    let shownSec = -1
    const tick = (): void => {
      const bar = barRef.current
      if (bar) bar.style.transform = `scaleX(${Math.max(0.04, levelRef.current)})`
      const sec = Math.floor(secondsRef.current)
      // 秒数只在跳秒时写,别每帧碰 DOM 文本。
      if (sec !== shownSec && timeRef.current) {
        shownSec = sec
        timeRef.current.textContent = `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`
        // 说得久了提醒一句,但**不打断** —— 录音文件识别没有长连接,录多久对网络都是一回事,
        // 所以没有理由替用户喊停;他只是可能忘了自己还在录。
        timeRef.current.classList.toggle('is-long', sec >= WARN_AFTER_SEC)
        timeRef.current.title = sec >= WARN_AFTER_SEC ? '已经录了挺久了 —— 说完点一下麦克风结束' : ''
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [levelRef, secondsRef])
  return (
    <>
      <span className="composer__voice-meter">
        <span className="composer__voice-meter-fill" ref={barRef} />
      </span>
      <span className="composer__voice-time" ref={timeRef}>
        00:00
      </span>
    </>
  )
}

function VoiceBanner({
  variant,
  phase,
  error,
  levelRef,
  secondsRef,
  canRetry,
  onCancel,
  onRetry,
  onClearError
}: {
  variant: 'mic' | 'orb'
  phase: VoicePhase
  error: string | null
  levelRef: React.RefObject<number>
  secondsRef: React.RefObject<number>
  canRetry: boolean
  onCancel: () => void
  onRetry: () => void
  onClearError: () => void
}): React.JSX.Element | null {
  if (phase === 'idle' && !error) return null
  // 抽屉是浅玻璃卡,.composer__voice 那身深色底会显脏 —— 并列一个类去覆盖,而不是改名。
  // (同一手法在 settings.tsx 的 "composer__thumbs butler__thumbs" 已经用过。)
  const base = `composer__voice${variant === 'orb' ? ' butler__voice' : ''}`
  // role=status:屏幕阅读器原先完全听不到"正在聆听 / 识别出了什么" —— 语音输入没有视觉
  // 以外的反馈,这对看不见屏幕的人等于没有反馈。
  if (error) {
    return (
      <div className={`${base} is-error`} role="status">
        <span className="composer__voice-text">{error}</span>
        {/* 整段识别失败时音频还留着 —— 这一下比让用户把话重说一遍便宜太多,而在会断路由的
            网络上,失败又不是稀罕事。 */}
        {canRetry && (
          <button type="button" className="composer__voice-cancel" onClick={onRetry}>
            重试
          </button>
        )}
        <button type="button" className="composer__voice-x" aria-label="关闭提示" onClick={onClearError}>
          ×
        </button>
      </div>
    )
  }
  return (
    <div className={base} role="status">
      <span className="composer__voice-dot" />
      {phase === 'recording' ? (
        <>
          <span className="composer__voice-text">正在聆听…</span>
          <VoiceMeter levelRef={levelRef} secondsRef={secondsRef} />
          {/* 显式取消:Esc 不可见、鼠标用户也想不到它,而"再点一下麦克风"是结束并识别,不是丢弃。
              finalizing 时不给这个出口 —— 识别已经在路上,丢掉就是丢掉整段话。 */}
          <button type="button" className="composer__voice-cancel" onClick={onCancel}>
            取消
          </button>
        </>
      ) : (
        <span className="composer__voice-text">识别中…</span>
      )}
    </div>
  )
}

export function useVoiceControl({ variant, setValue, inputRef, onNeedSetup, active = true }: VoiceControlOptions): VoiceControl {
  const caretRef = useRef<number | null>(null)

  const voice = useVoiceInput(
    useCallback(
      (text: string) => {
        const el = inputRef.current
        if (!el) {
          setValue((prev) => spliceVoiceText(prev, null, text).value)
          return
        }
        // 光标要在 focus 之前读:它不在框里时用的是录音开始那一刻记下的位置。
        const { value, caret } = spliceVoiceText(el.value, caretFor(el, caretRef.current), text)
        // 说出来的话是往**同一份草稿**里添字,走 replaceIn:⌃/ 撤得掉这一段,之前打的字也还撤得回。
        // 它派的 input 和下面挪光标补发的 select 都会让主对话重算一次候选菜单
        // (chat-views 的 updateComplete),别在那里面加别的副作用。
        el.focus()
        replaceIn(el, 0, el.value.length, value)
        el.setSelectionRange(caret, caret)
      },
      [inputRef, setValue]
    )
  )

  const [ready, setReady] = useState(false)
  const refreshReady = useCallback((): void => {
    void window.api.stt
      .status()
      .then((s) => setReady(s.hasAppId && s.hasAccessToken))
      .catch(() => {})
  }, [])
  // active 由 false 翻 true 时重查:秘书点「去设置」会让抽屉让位(active=false),关掉设置
  // 后翻回来 —— 正好是"用户刚填完密钥"的那一刻。
  useEffect(() => {
    if (active) refreshReady()
  }, [active, refreshReady])

  const { phase, error, supported, levelRef, secondsRef, canRetry, toggle, stop, cancel, retry, clearError } = voice

  const onPress = useCallback((): void => {
    if (!ready) {
      onNeedSetup()
      return
    }
    caretRef.current = rememberCaret(inputRef.current)
    toggle()
  }, [ready, onNeedSetup, inputRef, toggle])

  return {
    banner: (
      <VoiceBanner
        variant={variant}
        phase={phase}
        error={error}
        levelRef={levelRef}
        secondsRef={secondsRef}
        canRetry={canRetry}
        onCancel={cancel}
        onRetry={retry}
        onClearError={clearError}
      />
    ),
    button: supported ? <VoiceButton variant={variant} phase={phase} ready={ready} onPress={onPress} /> : null,
    phase,
    error,
    cancel,
    stop,
    refreshReady,
    clearError
  }
}
