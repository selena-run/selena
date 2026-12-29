// Presentational modal/overlay components lifted out of App()'s return (ARCH-BACKLOG ②).
// Each takes its state via props — no App-internal coupling — so App() shrinks toward a
// composition and these evolve without touching the shell.

import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { imageSrc } from './chat-log'
import { IconMoto, SelenaMark } from './glyphs'
import { CANCEL_LEVEL, useCancelable } from './cancel-stack'
import { message } from './echo'
import { focusHomeless, useFocusReturn } from './focus-return'
import { scrollsY } from './follow-hold'
import { listNavKey, moveRowCursor, type ListNav } from './list-nav'
import { takeArg } from './prefix-arg'
import { typingPauseLeft } from './typing-heartbeat'
import { shouldYield, useKeymap } from './use-keymap'
import { baseName, DiffCard, diffLines } from './ui-shared'
import { answersForQuestions } from '../../shared/agent'
import { useAccountProviders } from './use-account-providers'
import { credentialKindLabel, describeCredentialTarget } from '../../shared/sudo-target'
import { MIN_REDACT_LEN, MAX_SECRET_LEN, SECRET_ENV_PREFIX, normalizeSecretName } from '../../shared/secret-handles'
import type { AgentQuestion, ImageInput, PermissionRequest, SudoAskpassRequest } from '../../shared/agent'


// ⌘P 那块 `QuickOpen` 搬走了 —— 「找文件」现在是 helm 的一个**源**
// (renderer/helm-sources.ts 的 fileSource),面板本身是 renderer/helm.tsx。
// 搬的理由:同一份文件列表要能接上「打开 / @ 进对话 / 复制路径」多个动作,
// 而 QuickOpen 的形状是写死的"回车 = onPick"。索引一次性取走那条性能纪律
// 原样带过去了(见 fileSource 的注释)。

/** A chat image opened full-size. Click anywhere (or ✕) to close.
 *  `leaving` = 正在演退场那一小段(由 App 的 useLeaving 给),期间 CSS 会把它淡出并
 *  `pointer-events: none` —— 所以这里不必再自己拦点击。 */
export function Lightbox({
  image,
  leaving,
  onClose
}: {
  image: ImageInput
  leaving?: boolean
  onClose: () => void
}) {
  return (
    <div
      className={`lightbox${leaving ? ' is-leaving' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label="查看图片"
      onClick={onClose}
    >
      <img
        className="lightbox__img"
        src={imageSrc(image)}
        alt="放大查看的图片"
        onClick={(e) => e.stopPropagation()}
      />
      <button className="lightbox__close" type="button" aria-label="关闭" onClick={onClose}>
        ✕
      </button>
    </div>
  )
}

/**
 * `el` 落在哪个滚动容器里、那容器的可视高度是多少 —— 拿来判断「这张卡装不装得下一屏」。
 *
 * ⚠️ 刻意**不写死 `.chat__body`**:权限卡的契约是"时间线末尾的一段内容",写死滚动容器的
 *    选择器会让它以后搬不了家。这里走的是 `scrollIntoView` 自己那套找法(往上找第一个
 *    overflow 可滚、且真的溢出了的祖先),所以两者的判断永远对得上。
 *    一个都找不到(内容还没长到溢出)时退回窗口高度 —— 那种情形下卡本来就整张可见。
 */
function scrollerHeight(el: HTMLElement): number {
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (scrollsY(p) && p.scrollHeight > p.clientHeight) return p.clientHeight
  }
  return window.innerHeight
}

/**
 * 有地方正在打字吗(输入框/可编辑区域已经有内容)。卡挂载时用它来决定「要不要自己滚过去 /
 * 抢焦点」(见 useArrive)—— 判据是**已经有字**,不是"焦点在输入框里":输入框自带焦点,后者是
 * 常态,按后者写等于这条永远成立、卡永远不敢动、单键一辈子轮不到。空输入框上的焦点不是
 * "正在打字",是"没在干别的"。
 */
function isTypingSomewhere(): boolean {
  const a = document.activeElement as HTMLElement | null
  return a instanceof HTMLInputElement || a instanceof HTMLTextAreaElement
    ? a.value.trim() !== ''
    : a?.isContentEditable
      ? (a.textContent ?? '').trim() !== ''
      : false
}

/**
 * 焦点在一个再空也不能拿走的地方:终端、代码编辑器(它们的输入框里读不出有没有字),或者盖在
 * 对话上面的一层(设置、M-x……)—— 从那儿拿走,焦点就落到一张看不见的卡上。
 */
const HANDS_OFF = '.xterm, .monaco-editor, [aria-modal="true"], [data-layer-transparent]'

/**
 * 只从这几块地方接焦点(或者焦点哪块都不在)。别的每一块 —— 聊天记录、文档、文件树、历史栏、
 * 待办…… —— 都是人自己走过去的,而且那儿的单键另有意思:空格是翻屏、`n` 是下一条,焦点一挪,
 * 同一记就成了「允许」「拒绝」。人在那儿时靠输入框上方那条提示和 `⌥M j a`。
 */
const TAKE_FROM: readonly (string | undefined)[] = [undefined, 'composer', 'ask', 'perm']
const regionOf = (el: Element | null): string | undefined => el?.closest<HTMLElement>('[data-focus-region]')?.dataset.focusRegion

/** 右侧面板铺满主区、或者文档在全屏看:对话整个被盖住了。这时焦点在哪儿都不拿,理由同上。 */
const COVERED = '.pane--preview.is-max, .is-docfull'

/**
 * 焦点放到卡上该落的那一处:提问卡是选中的那一项(还没选就第一项),权限卡是「允许」。
 * 卡自己到场、翻了一题、从输入框退回来、`⌥M j a` 和输入框上方那条提示,都走这儿。
 */
export function focusCard(card: HTMLElement): void {
  const seat =
    card.querySelector<HTMLElement>('input[data-bare-keys]:checked') ??
    card.querySelector<HTMLElement>('input[data-bare-keys], [data-card-default]') ??
    card
  // ⚠️ **preventScroll**:`focus()` 自带的滚动只保证那一颗按钮露出来(block:'nearest'),按钮
  //    下面还压着键位提示和卡的下边距。要滚就由调用方滚**整张卡**。
  seat.focus({ preventScroll: true })
}

/**
 * 卡到场的那一下:滚进视野,再拿焦点(单键要焦点落在卡里才算数)。
 *
 * ⚠️ **正在打字就不抢**。agent 是在后台跑的,人完全可能一边看它干活一边在输入框里写下一句话 ——
 *    那时候把焦点夺过来,后面几个字会打进一张卡里(而且悄无声息)。三道闸:
 *    框里已经有字(`isTypingSomewhere`)、焦点在 `HANDS_OFF` 或不在 `TAKE_FROM` 里、刚按过键(手还
 *    没停,`typingPauseLeft`)。只有第三道会等:停手之后再看一次,前两道仍然成立才拿。
 *
 * 有个例外:人刚在上一张卡上按 `y` 答完,这一张紧跟着顶上来。那一记不是在打字,而等一秒的话
 * 连着批的下一记 `y` 会打进输入框 —— 框里一有字,第一道闸又让这张卡再也拿不到焦点。人是从聊天
 * 记录里过去答的也一样:焦点刚还回那儿,他还在答卡。
 *
 * 只在 `id` 变了时跑:它说的是「新的一张卡到了」,提问卡翻到下一题不算。
 */
function useArrive(cardRef: RefObject<HTMLDivElement | null>, id: string): void {
  // 画之前读:两张卡在同一次提交里换,等到 effect 里上一张已经拆了(同 useFocusReturn 读来处)。
  // 焦点在上一张的写字框里不算 —— 那是在打字,卡是被别处(手机)答掉的。
  const [tookOver] = useState(() => {
    const at = document.activeElement
    return !!at?.closest('.perm-inline') && !shouldYield(at)
  })
  useEffect(() => {
    const card = cardRef.current
    if (!card || isTypingSomewhere()) return
    // 对齐的是**整张卡**。卡比可视高度还高时(长 diff)对齐**顶部**:那种情况下底部怎么滚都得
    // 手动,而先给标题和摘要更有用 —— 这是一张要人同意的卡,只露出按钮、不露出"同意的是什么"
    // 是本末倒置;而且从顶往下读的方向天然会走到底部那排按钮上。
    //
    // ⚠️ 在**吸底那条路**上这一滚是 inert 的:React 的 effect 是子先父后,App 那个盯
    //    `activeTab.perms` 的 effect 紧跟着又 `toBottom()` 一次,落点由它说了算。留着是为了另一条
    //    路:人往上翻历史时 stickRef 为假、App 那边一下都不动,这时候**只有**这一段能把卡带进
    //    视野。⛔ 别因为"看起来没用"就删。「卡显示不全」那个 bug 也不在这儿,账记在 `toBottom()`
    //    的头注里;⛔ 更别去动 App.tsx `onLogScroll` 的 48px 阈值:它同时管切回对话的位置恢复、
    //    未读角标归零、「回到最新」的显隐。
    const room = scrollerHeight(card)
    card.scrollIntoView({ block: card.getBoundingClientRect().height > room ? 'start' : 'end' })

    let timer = 0
    const seat = (): void => {
      const at = document.activeElement
      if (isTypingSomewhere() || at?.closest(HANDS_OFF) || document.querySelector(COVERED) || card.contains(at)) return
      if (!tookOver && !TAKE_FROM.includes(regionOf(at))) return
      const left = tookOver ? 0 : typingPauseLeft()
      if (left > 0) timer = window.setTimeout(seat, left)
      else focusCard(card)
    }
    seat()
    return () => window.clearTimeout(timer)
  }, [cardRef, id, tookOver])
}

/**
 * 时间线卡片(QuestionCard / PermissionCard)答了一半的草稿,按 `requestId` 存在**模块级**。
 *
 * 为什么不放组件 state:两张卡在 chat-views 里都是 `active && … && <Card/>` —— 切到别的
 * 标签就被卸载,回来是一张全新的卡,打了一半的字就没了(用户 2026-11-30 报)。`active &&`
 * 本身不能拆(那条注释讲的是取消链/裸键只该作用于看得见的卡),所以把草稿挪出组件生命周期。
 *
 * 仍然按 requestId 隔离,「A 会话答了一半、B 会话的卡上也是一半」那条不受影响。
 * 答掉/跳过时删掉;请求在别处被结掉(手机答了、会话中断)时卡不会再挂载、删不到,所以每份
 * 存储封顶保留最近 32 条,防长期运行慢慢涨。
 */
const CARD_DRAFTS_MAX = 32
function makeDraftStore<T>(): Map<string, T> {
  return new Map<string, T>()
}
/**
 * 把 `value` 每次变化都写回 `store[id]`,返回「答掉了」时要调的 `finish`。
 * 每次改动就写 —— 卸载随时可能发生(切标签),不能等 cleanup 才存。
 * `finish` 之后不再写回(那一拍的 effect 可能晚于 delete,会把刚删的草稿复活)。
 */
function useCardDraft<T>(store: Map<string, T>, id: string, value: T): () => void {
  const done = useRef(false)
  useEffect(() => {
    if (done.current) return
    store.delete(id) // 重新插入 = 挪到最新,Map 按插入序淘汰最旧的
    store.set(id, value)
    while (store.size > CARD_DRAFTS_MAX) store.delete(store.keys().next().value as string)
  }, [store, id, value])
  return () => {
    done.current = true
    store.delete(id)
  }
}

type AskDraft = { step: number; selections: Record<number, string[]>; customAnswers: Record<number, string> }
const askDrafts = makeDraftStore<AskDraft>()
/** 权限卡「或者,告诉 AI 该怎么做…」那行字。 */
const permDrafts = makeDraftStore<string>()

/**
 * 多选澄清向导(AskUserQuestion)—— 每题一步,单选自动进,多选手动进。
 *
 * ── 内联(2026-08-20)──────────────────────────────────────────────────────
 * 跟权限卡同一次搬家的漏网之鱼:B1(2026-08-18)只把 PermissionCard 从 `.perm-overlay`
 * 搬进了时间线,这张卡当时被 设计文档 §10 T1 明确记成「待定」——理由是"多步向导
 * 「上一步/下一步」和会话滚动怎么共存没想清楚"。答案其实很简单:翻页(改 `step`)不重新
 * 挂载,人自己翻到哪一步页面就停在哪一步,不会被强行滚回去;只有**换了一批全新的问题**
 * (`requestId` 变了、组件靠 `key` 重新挂载)才需要把卡带回视野,处理办法和权限卡一模一样
 * (`useArrive` + App 里的 `askWaiting` 兜底,仿 `permWaiting`)。
 *
 * ── 键盘 ────────────────────────────────────────────────────────────────────
 * 裸键登记在它自己那层(renderer/emacs/bare-keys.ts 的 `ask`)。光标就是焦点,落在选项那颗
 * 原生的 radio / checkbox 上(读屏照原样念),所以上面都带着 `data-bare-keys`:分发器平时把
 * 一切 input 当成打字的地方让路。「跳过」没有键 —— 它等于告诉 AI「不答」,不该一碰就走。
 *
 * 状态(`step`/`selections`/`customAnswers`)从 App 搬进了卡自己身上 —— 理由同 PermissionCard
 * 那两个开关:卡不再是单例,一份 App 级的 state 会让 A 会话答了一半的题在 B 会话的卡上也是
 * 答了一半的。调用方用 `key={ask.requestId}` 挂载,换一条请求就收回去。
 */
export function QuestionCard({
  ask,
  onAnswer,
  onSkip
}: {
  ask: AgentQuestion
  /** 已经拼好的「题目原文 → 选中的答案」映射(`answersForQuestions` 的产物)。 */
  onAnswer: (answers: Record<string, string>) => void
  onSkip: () => void
}) {
  const questions = ask.questions
  const draft = askDrafts.get(ask.requestId)
  const [step, setStep] = useState(draft?.step ?? 0)
  const [selections, setSelections] = useState<Record<number, string[]>>(draft?.selections ?? {})
  const [customAnswers, setCustomAnswers] = useState<Record<number, string>>(draft?.customAnswers ?? {})
  // 草稿跨卸载保留(切标签 = 卸载),见 useCardDraft。useMemo 让 effect 只在真改了时跑。
  const draftValue = useMemo(() => ({ step, selections, customAnswers }), [step, selections, customAnswers])
  const finish = useCardDraft(askDrafts, ask.requestId, draftValue)
  const idx = Math.min(step, questions.length - 1)
  const q = questions[idx]
  const isLast = idx === questions.length - 1
  // Answered if the user picked an option OR typed a free-text「其他」answer.
  const answered = (selections[idx] ?? []).length > 0 || !!customAnswers[idx]?.trim()

  // Multi-select: toggle a choice for the current step (no auto-advance).
  function toggleMulti(qi: number, label: string): void {
    setSelections((prev) => {
      const cur = prev[qi] ?? []
      return { ...prev, [qi]: cur.includes(label) ? cur.filter((l) => l !== label) : [...cur, label] }
    })
  }

  // Single-select: pick a choice and auto-advance — EXCEPT on the last step, where
  // we just record it so the user can review/change earlier tabs before submitting.
  function pickSingle(qi: number, label: string): void {
    setSelections((prev) => ({ ...prev, [qi]: [label] }))
    if (qi < questions.length - 1) setStep(qi + 1)
  }

  function submit(): void {
    // 键按**题目原文**、多选用 ', ' 连、没选的那题不写 —— 全在 `answersForQuestions` 里,
    // 手机那张卡走同一个函数(它此前自己写了一遍,而且键用的是 header,SDK 一题都对不上)。
    // A free-text「其他」answer, if the user typed one, wins over the picked options.
    finish()
    onAnswer(answersForQuestions(questions, (qi) => customAnswers[qi]?.trim() || selections[qi]))
  }

  const cardRef = useRef<HTMLDivElement>(null)
  const otherRef = useRef<HTMLInputElement>(null)
  useFocusReturn(cardRef)
  useArrive(cardRef, ask.requestId)
  const toOptions = (): void => {
    if (cardRef.current) focusCard(cardRef.current)
  }
  // 翻了一题:原来那几个选项拆掉了,焦点跟到新题上。人正在别处(用鼠标翻的题)就不抢。
  const shownStep = useRef(idx)
  useEffect(() => {
    if (shownStep.current === idx) return
    shownStep.current = idx
    if (focusHomeless() || cardRef.current?.contains(document.activeElement)) toOptions()
  }, [idx])
  // 在「其他」里按 Esc / ⌃G = 回到选项上,写了的字留着。
  useCancelable(
    CANCEL_LEVEL.INLINE,
    () => {
      if (document.activeElement !== otherRef.current) return false
      toOptions()
      return true
    },
    true,
    'ask'
  )

  const optionInputs = (): HTMLInputElement[] => [
    ...(cardRef.current?.querySelectorAll<HTMLInputElement>('input[data-bare-keys]') ?? [])
  ]
  const move = (nav: Exclude<ListNav, null>, n: number): void => {
    const all = optionInputs()
    const at = all.indexOf(document.activeElement as HTMLInputElement)
    all[moveRowCursor(at, all.findIndex((el) => el.checked), nav, all.length, n)]?.focus()
  }
  /** 往前走一步。没答就停着说一句 —— 卡刚到眼前时顺手一记 ⏎ 不能算答过。 */
  const advance = (): void => {
    if (!answered) message('这一题还没答:按数字选一个,或者按 o 自己写')
    else if (isLast) submit()
    else setStep(idx + 1)
  }
  /** 焦点在按钮上(跳过、上一步、顶上那排题号):⏎ 和空格是在按它。 */
  const onButton = (): boolean => document.activeElement instanceof HTMLButtonElement
  const keymap = useKeymap('ask', {
    'pick-option': (_n, _given, key) => {
      const i = Number(key) - 1
      const opt = q.options[i]
      if (!opt) return message(`这一题只有 ${q.options.length} 个选项`)
      optionInputs()[i]?.focus()
      if (q.multiSelect) toggleMulti(idx, opt.label)
      else pickSingle(idx, opt.label)
    },
    'next-row': (n) => move('next', n),
    'prev-row': (n) => move('prev', n),
    // 只勾上、不翻页(数字才顺带翻):走到一项上先勾着看看,想好了再按 ⏎。
    'toggle-option': () => {
      if (onButton()) return false
      const i = optionInputs().indexOf(document.activeElement as HTMLInputElement)
      if (i < 0) return message('先走到一个选项上(n / p)')
      const label = q.options[i].label
      if (q.multiSelect) toggleMulti(idx, label)
      else setSelections((prev) => ({ ...prev, [idx]: [label] }))
    },
    'next-question': () => (onButton() ? false : advance()),
    'prev-question': () => (idx > 0 ? setStep(idx - 1) : message('已经是第一题了')),
    'answer-other': () => otherRef.current?.focus()
  })

  return (
    // **不是** dialog:同权限卡,它是时间线上的一段内容。
    <div className="perm-inline">
      <div
        ref={cardRef}
        className="perm-card qwiz"
        role="group"
        aria-label="AI 想请你确认"
        data-focus-region="ask"
        tabIndex={-1}
        onKeyDown={(e) => {
          // ⌃N / ⌃P 和 n / p 一样(「其他」那个框里它们是移动光标,不归这儿)。
          const nav = shouldYield(e.target) ? null : listNavKey(e.nativeEvent)
          if (nav) {
            e.preventDefault()
            move(nav, takeArg())
          } else keymap.onKeyDown(e)
          // 接住了就别再往上冒,理由同权限卡那处。
          if (e.defaultPrevented) e.stopPropagation()
        }}
      >
        {questions.length > 1 && (
          <div className="qwiz__tabs">
            {questions.map((qq, i) => (
              <button
                key={i}
                type="button"
                className={`qwiz__tab${i === idx ? ' is-active' : ''}${(selections[i] ?? []).length ? ' is-done' : ''}`}
                onClick={() => setStep(i)}
                title={qq.header || `问题 ${i + 1}`}
              >
                {qq.header || `问题 ${i + 1}`}
              </button>
            ))}
          </div>
        )}

        {/* 光标落在选项上时读屏只念得到那一项,题目靠这层组名带上。 */}
        <div className="qwiz__body" role={q.multiSelect ? 'group' : 'radiogroup'} aria-label={q.question}>
          <p className="qwiz__step">
            第 {idx + 1} / {questions.length} 步{q.multiSelect ? ' · 可多选' : ''}
          </p>
          <p className="q-block__q">{q.question}</p>
          {q.options.map((opt, i) => {
            const checked = (selections[idx] ?? []).includes(opt.label)
            return (
              <label key={opt.label} className={`q-option${checked ? ' is-selected' : ''}`}>
                {/* 按几选它。只有 1–9 有键,后面的靠 n / p 走过去。 */}
                {i < 9 && (
                  <span className="q-option__num" aria-hidden="true">
                    {i + 1}
                  </span>
                )}
                <input
                  data-bare-keys=""
                  type={q.multiSelect ? 'checkbox' : 'radio'}
                  name={`q-${ask.requestId}-${idx}`}
                  checked={checked}
                  onChange={() =>
                    q.multiSelect ? toggleMulti(idx, opt.label) : pickSingle(idx, opt.label)
                  }
                />
                <span className="q-option__body">
                  <span className="q-option__label">{opt.label}</span>
                  {opt.description && <span className="q-option__desc">{opt.description}</span>}
                </span>
              </label>
            )
          })}
          {/* Free-text「其他」: the user can answer in their own words instead of picking. */}
          <label className={`q-option q-option--custom${customAnswers[idx]?.trim() ? ' is-selected' : ''}`}>
            <span className="q-option__body">
              <span className="q-option__label">其他(自己说)</span>
              <input
                ref={otherRef}
                className="q-option__input"
                type="text"
                placeholder="想让 AI 怎么做,直接写…"
                value={customAnswers[idx] ?? ''}
                onChange={(e) => setCustomAnswers((p) => ({ ...p, [idx]: e.target.value }))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    advance()
                  }
                }}
              />
            </span>
          </label>
          <p className="perm-card__keys" aria-hidden="true">
            <kbd>1–{Math.min(9, q.options.length)}</kbd> 选 · <kbd>n</kbd> <kbd>p</kbd> 移动 · <kbd>空格</kbd> 勾选 ·{' '}
            <kbd>⏎</kbd> {isLast ? '完成' : '下一步'}
            {idx > 0 && (
              <>
                {' · '}
                <kbd>⌫</kbd> 上一步
              </>
            )}
            {' · '}
            <kbd>o</kbd> 自己说
          </p>
        </div>

        <div className="perm-card__actions">
          <button
            className="btn btn--ghost"
            type="button"
            onClick={() => {
              finish()
              onSkip()
            }}
          >
            跳过
          </button>
          <span className="perm-card__spacer" />
          {idx > 0 && (
            <button className="btn btn--ghost" type="button" onClick={() => setStep(idx - 1)}>
              上一步
            </button>
          )}
          <button
            className="btn"
            type="button"
            disabled={!answered}
            onClick={() => (isLast ? submit() : setStep(idx + 1))}
          >
            {isLast ? '完成' : '下一步'}
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * 大白话权限确认卡片。
 *
 * ── B1:它**长在时间线里**,不再是铺满窗口的模态(2026-08-18) ──────────────────
 * 从前它是 `.perm-overlay`(fixed + 遮罩 + `role="dialog" aria-modal`),代价有三条,
 * 每一条都在 设计文档 §0.3 里记着:
 *  ① 它把整段对话遮住了 —— 而人要决定"允不允许",往往正需要看它上面那几条工具调用。
 *  ② 它是 App 顶层的一个单例,所以只画得出**活跃标签**的队首那一条;别的会话卡着等你,
 *     界面上一点痕迹都没有。
 *  ③ 它进 `modalUp` 那本让位税账本 —— 弹一张权限卡,秘书抽屉就得整个 display:none。
 * 现在它渲染在每条会话 `.chat__log` 的**末尾**:权限挂起时 agent 是阻塞的,所以"末尾"
 * 恰好就是"触发它的那次工具调用之后",位置本身在讲因果。
 *
 * ⚠️ 换来的新账是**可发现性**:滚上去看历史时,卡在屏幕外。那半由输入框上方那条
 *    「有一步需要你确认 →」兜底(App 里的 `permWaiting`,仿 `planWaiting`)。
 *
 * ── B2:键盘 ────────────────────────────────────────────────────────────────
 * `y` / `n` / `e` 是**裸键**,登记在它自己那层(renderer/emacs/bare-keys.ts 的 `perm`);
 * ⌘⏎ / ⌘⇧⏎ 在这儿就地认。**Esc / ⌃G 不答它**(2026-11-26 撤掉,理由见函数体里那段)。
 * 「此类免问」那几档没有单键:它们放开的不止眼前这一次,不该手一滑就给出去。
 *
 * ── B3:同类批量 ─────────────────────────────────────────────────────────────
 * `batch` 是队列里能和队首一起答掉的那几条(判据在 renderer/perm-batch.ts,红线项永不合并)。
 * 长度 > 1 时卡上多一颗「全部允许(N 项)」。
 */
export function PermissionCard({
  req,
  batch,
  onAnswer: onAnswerProp,
  onAnswerBatch: onAnswerBatchProp,
  allowAll = false,
  onAllowAllChange
}: {
  req: PermissionRequest
  /**
   * 能和 `req` 一起答掉的那几条(**含 req 自己**,所以最短是长度 1)。不给 = 不提供批量。
   * 由调用方算好传进来,这里不碰队列 —— 卡不知道 `tab.perms` 长什么样。
   */
  batch?: readonly PermissionRequest[]
  onAnswer: (behavior: 'allow' | 'allow-all' | 'allow-always' | 'allow-persist' | 'deny', message?: string) => void
  /** 「全部允许(N 项)」—— 把 `batch` 里每一条都按同一个答复答掉。 */
  onAnswerBatch?: (behavior: 'allow') => void
  /** 这段对话的全放行此刻开着没有(Tab.allowAll,以 main 回来的 `session-allow-all` 事件为准)。 */
  allowAll?: boolean
  /**
   * 「狂飙模式」开关 = 这段对话的**全放行开关**(和模型选单底下那个是同一个,
   * main/session-allow-all.ts)。不经 `onAnswer`:开关打开那一刻 main 会把这个标签上停着的
   * 权限卡(含这一张)一起放行掉,卡由撤卡广播收走。不给 = 不画开关。
   */
  onAllowAllChange?: (on: boolean) => void
}) {
  // ④: for Edit/Write/MultiEdit the request carries the concrete change. 改动(diff)和技术细节
  // 都**恒展开**,没有折叠开关。
  //
  // 宿主执行通道(设计文档 §6.3)的「命令全文必须直接在卡上、不能藏起来」由
  // 「什么都不藏」自动满足。⛔ 以后若想给技术细节加折叠,`run_on_host` 那张卡必须例外 ——
  // 它批的是「让容器里的节点往我这台 mac 上打一条命令」,藏起来等于把这次批准变成盲签。
  //
  // 「或者,告诉 AI 该怎么做…」那行字**住在卡自己身上**(从前是 App 级的一份):内联之后卡
  // 不再是单例,全局的一份会让 A 会话里打了一半的字原样出现在 B 会话的卡上。
  // 卡由调用方 `key={requestId}`,所以"换一条请求就清空"由 React 免费给。
  // 但切标签也会卸载这张卡(`active &&`),所以字本身存在模块级的 permDrafts 里,按 requestId
  // 取回(2026-11-30)。下面把两个答复回调包一层:不管从哪颗按钮/哪个键答掉,草稿都跟着删。
  const [denyText, setDenyText] = useState(() => permDrafts.get(req.requestId) ?? '')
  const finishDraft = useCardDraft(permDrafts, req.requestId, denyText)
  const onAnswer: typeof onAnswerProp = (behavior, message) => {
    finishDraft()
    onAnswerProp(behavior, message)
  }
  // batch 含 req 自己,所以批量答掉也结掉了这张卡。
  const onAnswerBatch: typeof onAnswerBatchProp = onAnswerBatchProp
    ? (behavior) => {
        finishDraft()
        onAnswerBatchProp(behavior)
      }
    : undefined
  // 审方案那张不给:全放行开关刻意不放它(D2),点了开关开了、眼前这张卡却还停着,读起来就是按钮坏了。
  const toggleAllowAll =
    onAllowAllChange && req.tool !== 'ExitPlanMode'
      ? () => {
          // 打开 = 这张卡会被 main 放行掉,草稿跟着结;关掉 = 卡还停着,草稿留着。
          if (!allowAll) finishDraft()
          onAllowAllChange(!allowAll)
        }
      : undefined
  const change = req.change
  const rest = batch && batch.length > 1 ? batch : null

  // ⛔ **Esc / ⌃G 不答这张卡**(2026-11-26 撤掉,用户报"经常误触发拒绝")。
  // 从前它在取消链 OVERLAY 档登记 `onAnswer('deny')`,问题出在取消链的形状上:
  // cancel-stack 是 window **捕获阶段**的全局监听,登记了就和焦点无关 —— 卡只要挂在活跃
  // 标签里,焦点在编辑器、在输入框收 @ 补全、在 magit 里按的 Esc,全都先被这里吃成「拒绝」
  // (捕获先于那些元素自己的 onKeyDown,它们连看都看不到)。卡还会一出现就把焦点送到
  // 「允许」上,所以就算收窄成"焦点在卡里才认",手头按 Esc 的习惯动作仍会撞上来。
  // 拒绝的代价是 agent 被告知"不行"并改道,不是关个菜单 —— 不配一个最常被顺手按的键。
  // 拒绝留给 `n`(perm 层裸键,焦点在卡里才生效)和「拒绝」按钮;不登记 = 这记 Esc 照它本来
  // 的意思往外走。
  // 下面登记的那一条只管一件事:焦点在「告诉 AI 该怎么做」那个框里时,退回「允许」上。

  const customRef = useRef<HTMLInputElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  useCancelable(
    CANCEL_LEVEL.INLINE,
    () => {
      if (!cardRef.current || document.activeElement !== customRef.current) return false
      focusCard(cardRef.current)
      return true
    },
    true,
    'perm'
  )
  // 答完之后把焦点还给答它之前那个地方(focus-return.ts)。这张卡是全 app 最高频的一张,
  // 而它答完就从时间线里被 filter 掉 —— 不还的话焦点每答一次就掉一次 body,层栈跟着塌成
  // `['global']`,人回到输入框得先用鼠标点一下。
  // ⚠️ 和下面那条「正在打字就不抢」天然配套:那种情况下这张卡压根没拿到过焦点,焦点一直
  //    在输入框里(卡外面的实体元素),`returnFocusTo` 的第 ② 条闸会让这次归还原地返回 ——
  //    不会把光标从他正在打字的地方拽走。
  useFocusReturn(cardRef)
  useArrive(cardRef, req.requestId)

  const keymap = useKeymap('perm', {
    'confirm-yes': () => onAnswer('allow'),
    'confirm-no': () => onAnswer('deny'),
    'answer-other': () => customRef.current?.focus()
  })

  return (
    // **不是** dialog:它就是时间线上的一段内容,读屏该顺着念下来。
    // (从前是 role="dialog" aria-modal —— 那时它确实截断了整个界面,现在没有。)
    <div className="perm-inline" role="group" aria-label="需要你确认">
      <div
        ref={cardRef}
        className={`perm-card${req.danger === 'irreversible' ? ' perm-card--danger' : ''}`}
        // 键位层的锚点(layer-report.ts 的 REGION_TO_LAYER)。挂在**卡**上而不是外壳上:
        // 内联时外壳只是一层布局盒,焦点永远落在卡里面。
        data-focus-region="perm"
        tabIndex={-1}
        onKeyDown={(e) => {
          // ⌘⏎ = 允许、⌘⇧⏎ = 本次运行始终允许。放在裸键**之前**:它们带修饰键,
          // 和 y/n/e 不可能撞,但顺序写死一个,以后加键时不用重新想。
          if (e.key === 'Enter' && e.metaKey) {
            e.preventDefault()
            e.stopPropagation()
            onAnswer(e.shiftKey && req.allowAlways ? 'allow-always' : 'allow')
            return
          }
          keymap.onKeyDown(e)
          // 接住了就别再往上冒 —— 这张卡长在 `.chat__log` 里面,而那儿的 onKeyDown 也认 n/p
          // (「上一个 / 下一个气泡」)。它虽然会看 defaultPrevented,但 emacs 那几族排在
          // 它前面,靠"每一环都记得让路"太脆,直接掐断冒泡是结构性的那种解法。
          if (e.defaultPrevented) e.stopPropagation()
        }}
      >
        <div className="perm-card__head">
          <SelenaMark size={22} className="perm-card__mark" />
          <p className="perm-card__title">{req.title}</p>
        </div>
        {req.danger === 'normal' && (
          <p className="perm-card__intro">这一步会动到你的东西,我先问过你再做。</p>
        )}
        <p className="perm-card__summary">{req.summary}</p>
        {req.danger === 'irreversible' && <p className="perm-card__flag">⚠️ 这个操作难以撤销,请确认后再允许</p>}
        {change && (
          <div className="perm-card__change">
            <div className="perm-card__change-file">
              {change.created ? '新建 ' : '修改 '}
              {change.filePath}
            </div>
            <div className="perm-card__change-diff">
              <DiffCard hunks={change.hunks.map((h) => diffLines(h.oldText, h.newText))} />
            </div>
          </div>
        )}
        {req.technical && <pre className="perm-card__tech">{req.technical}</pre>}
        {/* B3:队列里还排着同一件事的另外几条。**先把它们列出来再给那颗按钮** ——
            「全部允许(5 项)」而不告诉人那 5 项是什么,等于把一次批准伪装成一次点击。 */}
        {rest && (
          <div className="perm-card__batch">
            <p className="perm-card__batch-head">同一个位置还排着 {rest.length - 1} 项一样的操作:</p>
            <ul className="perm-card__batch-list">
              {rest.slice(1).map((p) => (
                <li key={p.requestId}>{p.change ? baseName(p.change.filePath) : p.title}</li>
              ))}
            </ul>
          </div>
        )}
        {/* Custom redirect: instead of a bare 拒绝, tell the AI what to do instead. */}
        <div className="perm-card__custom">
          <input
            ref={customRef}
            className="perm-card__custom-input"
            type="text"
            placeholder="或者,告诉 AI 该怎么做…"
            value={denyText}
            onChange={(e) => setDenyText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && denyText.trim()) {
                e.preventDefault()
                onAnswer('deny', denyText)
              }
            }}
          />
          {denyText.trim() && (
            <button className="btn btn--ghost" type="button" onClick={() => onAnswer('deny', denyText)}>
              发给 AI
            </button>
          )}
        </div>
        <div className="perm-card__actions">
          <button className="btn btn--ghost" type="button" onClick={() => onAnswer('deny')}>
            拒绝
          </button>
          <span className="perm-card__spacer" />
          {/* Reversible ops only: stop asking for everything undoable this conversation. */}
          {req.danger === 'normal' && (
            <button
              className="btn btn--ghost"
              type="button"
              title="这次对话里,可撤销的常规操作都不再询问(不含发布/删除等不可撤销操作 —— 那些要连它们也放,开右下角的「狂飙模式」)"
              onClick={() => onAnswer('allow-all')}
            >
              允许所有常规操作
            </button>
          )}
          {req.allowAlways && (
            <button
              className="btn btn--ghost"
              type="button"
              title="这一类操作先不再询问,到关掉 Selena 为止(所有对话标签页都算)。想让以后每次打开都不问,点「此类永久免问」"
              onClick={() => onAnswer('allow-always')}
            >
              此类免问
            </button>
          )}
          {/* 永久版:写进设置的「额外放行」,之后所有对话、重启后也不再问。
              规则由主进程算好随请求下发,这里只负责显示它到底会放行什么。 */}
          {req.persistRule && (
            <button
              className="btn btn--ghost"
              type="button"
              title={`把「${req.persistRule}」加进设置的「额外放行的工具」,以后所有对话都不再询问(危险命令仍然拦截)`}
              onClick={() => onAnswer('allow-persist')}
            >
              此类永久免问
            </button>
          )}
          {rest && onAnswerBatch && (
            <button
              className="btn btn--ghost"
              type="button"
              title="把上面列出的这几项一起允许(只这一次;不写进任何名单)"
              onClick={() => onAnswerBatch('allow')}
            >
              全部允许({rest.length} 项)
            </button>
          )}
          {/* ⌘⏎ 落在它上面(卡的 onKeyDown),卡一出现焦点也落在它上面 —— 所以它是
              「默认动作」。⚠️ 默认落在**允许**而不是拒绝,和关窗确认那张卡刻意相反:
              那张是"误触的代价是丢工作",这张是"AI 停在这儿等你",一记回车放行才是常态。 */}
          <button data-card-default="" className="btn" type="button" onClick={() => onAnswer('allow')}>
            允许
          </button>
        </div>
        {/* 「此类永久免问」本来该有、但额外放行存满了 —— main 摘掉了按钮,这句话替它站在原处。 */}
        {req.persistBlocked && <p className="perm-card__note">{req.persistBlocked}</p>}
        <div className="perm-card__foot">
          {/* 卡长在会话流里,不像模态那样"除了它没别的地方可去" —— 所以裸键得写出来,
              不然没人知道焦点已经在它身上、y 就能答。 */}
          <p className="perm-card__keys" aria-hidden="true">
            <kbd>y</kbd> 允许 · <kbd>n</kbd> 拒绝 · <kbd>e</kbd> 告诉它该怎么做 · <kbd>⌘⏎</kbd> 允许
            {req.allowAlways && (
              <>
                {' · '}
                <kbd>⌘⇧⏎</kbd> 此类免问
              </>
            )}
          </p>
          {/* 狂飙模式不挤进上面那排:那一排五颗按钮已经满了(没有折行),而且它是放得最宽的
              一档 —— 摆在「允许」旁边会被当成同一级的日常选项。放在角上,要的人找得到。
              做成开关(用户 2026-12-18 定):它是一个**状态**,不是答这一张卡的动作。轨道 + 圆点借
              模型选单里那颗 `.mcprow__sw`,摩托和标签 / 模型键上那辆是同一个图标。
              ⚠️ 开着时 main 不再弹卡,所以这颗开关在卡上几乎只会以「关」的样子出现 —— 关它的
              主入口仍是模型选单;这里画出开态是为了不撒谎(比如开关拨开那一瞬卡还没被撤)。 */}
          {toggleAllowAll && (
            <button
              type="button"
              role="switch"
              aria-checked={allowAll}
              aria-label="狂飙模式"
              className={`mcprow__sw perm-card__throttle${allowAll ? ' is-on' : ''}`}
              title={
                allowAll
                  ? '关掉:之后的权限申请照常弹卡'
                  : '打开这段对话的狂飙模式:之后的权限申请都不再询问(这张卡也直接放行)。红线、「永不允许」照拦,审方案照问;在模型选单底下随时关,重启 Selena 自动关'
              }
              onClick={toggleAllowAll}
            >
              <span className="perm-card__throttle-moto" aria-hidden="true">
                <IconMoto size={14} />
              </span>
              <span className="perm-card__throttle-label">狂飙模式</span>
              <span className="mcprow__sw-track" aria-hidden="true">
                <span className="mcprow__sw-knob" />
              </span>
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

/**
 * 一条已批准的 Bash 命令里,`sudo` 真的调了 SUDO_ASKPASS helper 要密码
 * (main/sudo-askpass.ts)。**独立于 `PermissionCard`**,走单独的 IPC 通道,密码从不经过
 * Agent SDK 的 transcript(设计文档 §5.4)。
 *
 * 用模态而不是内联卡(和 `PermissionCard` 刻意不同):输密码是比"批不批一个操作"更专注的
 * 一步,而且要和普通权限卡一眼区分开 —— 复用 `CloseConfirm`/`LoginModal` 那套 `.perm-overlay`
 * 壳,挂一个 `.askpass-card` 修饰类。
 */
export function SudoAskpassCard({
  req,
  onSubmit,
  onCancel,
  leaving
}: {
  req: SudoAskpassRequest
  /** `remember` 只有密钥卡(`kind:'secret'`)会给。 */
  onSubmit: (password: string, remember?: boolean) => void
  onCancel: () => void
  /** 正在演退场(App 的 useLeave 给)—— 见 styles.css「退场」那一段。 */
  leaving?: boolean
}) {
  if (req.kind === 'secret') {
    return (
      <SecretCard
        name={req.secretName ?? ''}
        purpose={req.commandPreview}
        leaving={leaving}
        onCancel={onCancel}
        onSubmit={(value, remember) => onSubmit(value, remember)}
      />
    )
  }
  return <SudoPasswordCard req={req} onSubmit={onSubmit} onCancel={onCancel} leaving={leaving} />
}

function SudoPasswordCard({
  req,
  onSubmit,
  onCancel,
  leaving
}: {
  req: SudoAskpassRequest
  onSubmit: (password: string) => void
  onCancel: () => void
  leaving?: boolean
}) {
  const [password, setPassword] = useState('')
  const rootRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  useCancelable(
    CANCEL_LEVEL.OVERLAY,
    () => {
      onCancel()
      return true
    },
    !leaving
  )
  useFocusReturn(rootRef, !leaving)
  useEffect(() => {
    setPassword('')
    inputRef.current?.focus()
  }, [req.requestId])

  const submit = (): void => {
    if (password) onSubmit(password)
  }

  const unknownTarget = !req.target || req.target.scope === 'unknown'

  return (
    <div
      ref={rootRef}
      className={`perm-overlay${leaving ? ' is-leaving' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label="输入管理员密码"
    >
      <div className="perm-card askpass-card">
        <div className="perm-card__head">
          <span className="askpass-card__lock" aria-hidden="true">🔒</span>
          <p className="perm-card__title">需要{credentialKindLabel(req.kind)}</p>
        </div>
        {/*
          「发往哪台机器」排在命令前面,而且不折叠 —— 需求文档 §6.1:7 个场景里的密码分属
          不同主体(这台 Mac / VM / 线上机器 / NAS),用户把本机密码交给一台第三方机器是
          没法事后补救的。判不准时这里写的是「目标机器未知」,不许默认成本机。
        */}
        <p className={`askpass-card__target${unknownTarget ? ' is-unknown' : ''}`}>
          <span className="askpass-card__target-label">发往</span>
          <span className="askpass-card__target-host">{describeCredentialTarget(req.target)}</span>
        </p>
        <p className="perm-card__summary">这条命令要用到 sudo:</p>
        <pre className="perm-card__tech">{req.commandPreview}</pre>
        {req.attempt > 1 && (
          <p className="perm-card__flag">
            密码不对,请再试一次(第 {req.attempt}/{req.maxAttempts} 次)
          </p>
        )}
        <p className="perm-card__intro">
          {unknownTarget
            ? '没能判断出这条命令会在哪台机器上提权 —— 请先看清上面的命令再决定要不要给。'
            : '这条密码只会发给上面那台机器、只用于这一次操作,不会被 AI 看到,也不会进入对话记录。'}
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            submit()
          }}
        >
          <input
            ref={inputRef}
            className="askpass-card__input"
            type="password"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <div className="perm-card__actions">
            <button className="btn btn--ghost" type="button" onClick={onCancel}>
              取消
            </button>
            <span className="perm-card__spacer" />
            <button className="btn" type="submit" disabled={!password}>
              确定
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

/**
 * 交一个有名字的密钥(设计文档)。两种来路共用这张卡:
 *  - agent 调了 `request_secret`:名字是它定的,只读;`purpose` 是它写的用途;
 *  - 用户自己点输入框的锁按钮 / 粘贴时被问「转成密钥?」:名字可改,`initialValue` 是刚粘的那段。
 *
 * ⚠️ 多行值(PEM 私钥):`type=password` 的 input 会把粘进来的换行吞掉,私钥就坏了。所以粘贴
 *    带换行时拦下原文另存,输入框只显示「已粘贴 N 行」,提交交的是原文。
 */
export function SecretCard({
  name: initialName,
  nameEditable = false,
  purpose,
  initialValue,
  error,
  onSubmit,
  onCancel,
  onPastePlain,
  leaving
}: {
  name: string
  nameEditable?: boolean
  purpose?: string
  initialValue?: string
  /** 上一次提交被主进程拒了的原因(名字不合法之类)。 */
  error?: string
  onSubmit: (value: string, remember: boolean, name: string) => void
  onCancel: () => void
  /** 粘贴时被拦下来问的那种:多一颗「按原文粘贴」。Esc/取消 = 什么都不粘(最保守)。 */
  onPastePlain?: () => void
  leaving?: boolean
}) {
  const [name, setName] = useState(initialName)
  const [typed, setTyped] = useState(initialValue && !initialValue.includes('\n') ? initialValue : '')
  const [multi, setMulti] = useState<string | null>(initialValue?.includes('\n') ? initialValue : null)
  const [remember, setRemember] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const nameRef = useRef<HTMLInputElement>(null)

  useCancelable(
    CANCEL_LEVEL.OVERLAY,
    () => {
      onCancel()
      return true
    },
    !leaving
  )
  useFocusReturn(rootRef, !leaving)
  useEffect(() => {
    // 名字可改且还空着就先填名字;否则直接到值那一栏。
    if (nameEditable && !initialName) nameRef.current?.focus()
    else inputRef.current?.focus()
  }, [nameEditable, initialName])

  const value = multi ?? typed
  const normName = normalizeSecretName(name)
  const nameOk = normName !== null && normName !== 'SOCK' && normName !== 'NAMES'
  const tooLong = value.length > MAX_SECRET_LEN
  const ok = value.length > 0 && nameOk && !tooLong

  const submit = (): void => {
    if (ok && normName) onSubmit(value, remember, normName)
  }

  return (
    <div
      ref={rootRef}
      className={`perm-overlay${leaving ? ' is-leaving' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label="提供密钥"
    >
      <div className="perm-card askpass-card secret-card">
        <div className="perm-card__head">
          <span className="askpass-card__lock" aria-hidden="true">🔒</span>
          <p className="perm-card__title">{nameEditable ? '把这段内容存成密钥' : '需要一个密钥'}</p>
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            submit()
          }}
        >
          <label className="secret-card__row">
            <span className="secret-card__label">名字</span>
            {nameEditable ? (
              <input
                ref={nameRef}
                className="askpass-card__input secret-card__name"
                value={name}
                placeholder="GITHUB_TOKEN"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                onChange={(e) => setName(e.target.value)}
              />
            ) : (
              <code className="secret-card__name-ro">{initialName}</code>
            )}
          </label>
          {nameEditable && name && !nameOk && <p className="perm-card__flag">名字要以字母开头,只含字母、数字、下划线</p>}
          {purpose && <p className="perm-card__summary">用途:{purpose}</p>}
          <input
            ref={inputRef}
            className="askpass-card__input"
            type="password"
            aria-label="密钥的值"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            readOnly={multi !== null}
            placeholder={multi !== null ? `已粘贴 ${multi.split('\n').length} 行(${multi.length} 字符)` : '粘贴到这里'}
            value={multi !== null ? '' : typed}
            onPaste={(e) => {
              const t = e.clipboardData.getData('text/plain')
              if (t.includes('\n')) {
                e.preventDefault()
                setMulti(t.replace(/\r\n/g, '\n'))
              }
            }}
            onKeyDown={(e) => {
              // 多行值只读;退格/Delete 清掉重来。
              if (multi !== null && (e.key === 'Backspace' || e.key === 'Delete')) {
                e.preventDefault()
                setMulti(null)
              }
            }}
            onChange={(e) => setTyped(e.target.value)}
          />
          {tooLong && <p className="perm-card__flag">太长了(上限 {MAX_SECRET_LEN / 1024} KiB)</p>}
          {error && <p className="perm-card__flag">{error}</p>}
          {value.length > 0 && value.length < MIN_REDACT_LEN && (
            <p className="perm-card__flag">短于 {MIN_REDACT_LEN} 个字符的值不会在输出里被遮住</p>
          )}
          <p className="perm-card__intro">
            AI 只拿到名字{nameOk && normName ? <> <code>${SECRET_ENV_PREFIX}{normName}</code></> : null},看不到值;值不进对话记录,命令输出里出现时会被遮成 «secret:名字»。关掉这段对话就忘掉。
          </p>
          <label className="secret-card__remember">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            <span>记住(加密存在这台电脑上,以后同名直接用;可在 设置 → 记忆 里删)</span>
          </label>
          <div className="perm-card__actions">
            <button className="btn btn--ghost" type="button" onClick={onCancel}>
              取消
            </button>
            {onPastePlain && (
              <button className="btn btn--ghost" type="button" title="不当密钥,原样贴进输入框(会随消息发给 AI)" onClick={onPastePlain}>
                按原文粘贴
              </button>
            )}
            <span className="perm-card__spacer" />
            <button className="btn" type="submit" disabled={!ok}>
              {onPastePlain ? '存成密钥' : '确定'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

/**
 * 关整扇窗之前那句确认 —— **主进程发问,这里作答**(shared/api/system.ts 的 CloseGuardApi)。
 *
 * 2026-08-16 之前这句话是 `dialog.showMessageBox` 弹的系统面板:Electron 图标、系统按钮,
 * 和 Selena 完全两套皮。用户的原话是「测试过程中关闭窗口会有系统弹窗」。
 * 原生框还在,但降级成了**兜底** —— 这一层挂了才轮到它(见 main/index.ts 的 close 守卫)。
 *
 * ⚠️ 三条纪律,每一条都是从原生框那边搬过来的、不是新发明:
 *  ① **默认落点是「取消」** —— 回车和 Esc 都得落在"什么都不发生"那一个上。这是防误触的
 *     全部内容(原生框那边是 `defaultId: 0 / cancelId: 0`)。所以这里给取消键自动聚焦,
 *     Esc 走 cancel-stack(⌃G 同一条链)。
 *  ② **关掉整扇窗没有撤销** —— 文案要说清会丢什么。
 *  ③ 正文**不在这里写**(2026-11-11 起):主进程拼好送过来(main/quit-guard.ts 的
 *     planCloseConfirm),和 ⌘Q 那句同一套计数 —— 对话在跑 / 卡在等 / 草稿,后果按实际情况写
 *     (macOS 上对话照跑、草稿会丢;Linux / Windows 关最后一扇窗就是退出,用 ⌘Q 那句)。
 */
export function CloseConfirm({
  message,
  detail,
  okLabel,
  onCancel,
  onConfirm,
  leaving
}: {
  /** 正文是主进程拼好的(main/quit-guard.ts 的 planCloseConfirm):带计数,后果按平台写。 */
  message: string
  detail: string
  okLabel: string
  onCancel: () => void
  onConfirm: () => void
  /** 正在演退场(App 的 useLeave 给)—— 见 styles.css「退场」那一段。 */
  leaving?: boolean
}) {
  const [summary, ...rest] = detail.split('\n')
  return (
    <GuardConfirm
      kind="close"
      label="关掉整扇窗口"
      title={message}
      summary={summary ?? ''}
      intro={rest.join('\n') || undefined}
      okLabel={okLabel}
      onCancel={onCancel}
      onConfirm={onConfirm}
      leaving={leaving}
    />
  )
}

/**
 * ⌘Q 之前那句「退出 Selena?」—— 和 CloseConfirm 同一套卡片、同一套纪律(2026-11-11 起;
 * 此前是系统框,用户嫌丑)。主进程发问(main/quit-guard.ts 的 askQuitWithFallback),正文
 * `detail` 也是主进程拼好的(带计数,第一行是会丢什么、第二行是后果),这里只管画。
 * 原生框仍在,降成兜底:这一层 1.5s 内没应声 / 没有窗口时才上。
 */
export function QuitConfirm({
  message,
  detail,
  onCancel,
  onConfirm,
  leaving
}: {
  message: string
  detail: string
  onCancel: () => void
  onConfirm: () => void
  leaving?: boolean
}) {
  const [summary, ...rest] = detail.split('\n')
  return (
    <GuardConfirm
      kind="quit"
      label="退出 Selena"
      title={message}
      summary={summary ?? ''}
      intro={rest.join('\n') || undefined}
      okLabel="退出"
      onCancel={onCancel}
      onConfirm={onConfirm}
      leaving={leaving}
    />
  )
}

/**
 * 关窗 / 退出两句确认共用的卡片。三条纪律见 CloseConfirm 的头注,两句一样守。
 * `kind` 只决定 data-* 钩子的名字(探针按它找框):close → data-close-confirm*,quit → data-quit-confirm*。
 */
function GuardConfirm({
  kind,
  label,
  title,
  summary,
  intro,
  okLabel,
  onCancel,
  onConfirm,
  leaving
}: {
  kind: 'close' | 'quit'
  label: string
  title: string
  summary: string
  intro?: string
  okLabel: string
  onCancel: () => void
  onConfirm: () => void
  leaving?: boolean
}) {
  // Esc / ⌃G = 取消。挂在浮层那一档(见 cancel-stack.ts 的分层)。这里能认 Esc 是因为它的
  // Esc 落在"什么都不发生"上;权限卡的 Esc 以前落在「拒绝」上,误触太多,那边整个撤掉了 ——
  // 现在 Esc 不答权限卡(见 PermissionCard)。
  // ⚠️ 退场那一小段里**不再登记**:那时框已经答完了,再吃一记 Esc 就是把它从别人嘴里抢走。
  useCancelable(
    CANCEL_LEVEL.OVERLAY,
    () => {
      onCancel()
      return true
    },
    !leaving
  )
  // 答完之后焦点还给叫它出来的地方(focus-return.ts)—— 这框抢走过焦点(下面那句
  // `cancelRef.focus()`),不还的话它就掉在 body 上,层栈塌成 `['global']`。
  // ⚠️ 第一个参数**必须是这块框的根节点**:归还发生在 `leaving` 变真那一拍,那时框还在
  //    屏幕上演退场、焦点还在它自己里面 —— 不给根节点的话 `returnFocusTo` 的「焦点还是
  //    我的吗」那条闸会判成"是别人的,别抢",一次都不还(2026-09-21 这三处都是这么写错的,
  //    被 focus-return.test.tsx 里 useEscClose 那条照出来)。
  const rootRef = useRef<HTMLDivElement>(null)
  useFocusReturn(rootRef, !leaving)
  // 焦点必须真的落在「取消」上 —— 纪律①的另一半。只让它长得像默认项没有用:
  // 焦点不在框里的话,那一记回车会落回底下的输入框(而人以为自己在回答这个框)。
  const cancelRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    cancelRef.current?.focus()
  }, [])
  const hook = (suffix: string): Record<string, string> => ({ [`data-${kind}-confirm${suffix}`]: '' })
  return (
    <div
      ref={rootRef}
      className={`perm-overlay${leaving ? ' is-leaving' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      {...hook('')}
    >
      <div className="perm-card perm-card--danger">
        <div className="perm-card__head">
          <SelenaMark size={22} className="perm-card__mark" />
          <p className="perm-card__title">{title}</p>
        </div>
        <p className="perm-card__summary">{summary}</p>
        {intro && <p className="perm-card__intro">{intro}</p>}
        <div className="perm-card__actions">
          <span className="perm-card__spacer" />
          <button className="btn btn--ghost" type="button" ref={cancelRef} {...hook('-cancel')} onClick={onCancel}>
            取消
          </button>
          <button className="btn btn--danger" type="button" {...hook('-ok')} onClick={onConfirm}>
            {okLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * 登录 Claude 账号的模态。
 *
 * Selena **不经手**订阅登录(分发方案「档 1」):这里只给一条命令,人在自己的终端里跑、在浏览器里授权,
 * 回来点「我已登录,继续」由主进程问一次 `claude auth status`。命令是主进程拼的(`claude-auth.ts`
 * `loginCommand`):用 Selena 自带那份 claude,并带上 Selena 自己的 `CLAUDE_CONFIG_DIR` —— 直接敲
 * `claude auth login` 登的是 `~/.claude`,Selena 读不到。
 *
 * 插件可以在这里加别的登录入口(`account.provider` 的 `login`),比如在应用里弹终端代跑这条命令。
 */
export function LoginModal({
  loginChecking,
  onRecheck,
  onClose,
  leaving
}: {
  loginChecking: boolean
  onRecheck: () => void
  onClose: () => void
  /** 正在演退场(App 的 useLeave 给)—— 见 styles.css「退场」那一段。 */
  leaving?: boolean
}) {
  // 关掉之后焦点还给叫它出来的地方(focus-return.ts)。
  // ⚠️ 要给根节点 ref,理由见 CloseConfirm 里同一处那段。
  const rootRef = useRef<HTMLDivElement>(null)
  useFocusReturn(rootRef, !leaving)
  /** 那条命令。undefined = 还在问主进程;null = 没问到(那就只显示裸的 `claude auth login`,并说明白)。 */
  const [cmd, setCmd] = useState<string | null | undefined>(undefined)
  useEffect(() => {
    let alive = true
    window.api.auth.loginCommand().then(
      (c) => alive && setCmd(c || null),
      () => alive && setCmd(null)
    )
    return () => {
      alive = false
    }
  }, [])
  const [copied, setCopied] = useState(false)
  const copyRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    copyRef.current?.focus()
  }, [])
  const copy = (): void => {
    if (!cmd) return
    window.api.clipboard.writeText(cmd)
    setCopied(true)
  }
  /** 插件登记的登录入口(account.provider 的 login)。点了交给插件,回来的话显示在下面;成功顺手再检测一次。 */
  const pluginLogins = useAccountProviders().filter((p) => p.login)
  const [pluginBusy, setPluginBusy] = useState<string | null>(null)
  const [pluginFlag, setPluginFlag] = useState<string | null>(null)
  const runPluginLogin = (key: string): void => {
    setPluginBusy(key)
    setPluginFlag(null)
    void window.api.account
      .providerLogin(key)
      .then((r) => {
        if (r.ok) {
          setPluginFlag(r.message ?? null)
          onRecheck()
        } else setPluginFlag(r.error)
      })
      .finally(() => setPluginBusy(null))
  }
  return (
    <div
      ref={rootRef}
      className={`perm-overlay${leaving ? ' is-leaving' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label="登录 Claude"
    >
      <div className="perm-card loginmodal">
        <div className="perm-card__head">
          <SelenaMark size={22} className="perm-card__mark" />
          <p className="perm-card__title">连接你的 Claude 账号</p>
        </div>
        <p className="perm-card__intro">
          在你自己的终端里跑下面这条命令,按提示在浏览器里完成登录,然后回来点「我已登录,继续」。
        </p>
        <div className="loginmodal__cmd-row">
          <code className="loginmodal__cmd" data-login-command="">
            {cmd === undefined ? '…' : (cmd ?? 'claude auth login')}
          </code>
          <button ref={copyRef} className="btn btn--ghost" type="button" data-login-copy="" disabled={!cmd} onClick={copy}>
            {copied ? '已复制' : '复制命令'}
          </button>
        </div>
        <p className="loginmodal__note">
          {cmd === null
            ? '没问到 Selena 自带的 claude 在哪,上面只是裸命令 —— 它登的可能是另一份配置,登完 Selena 不一定认。'
            : '这条命令用的是 Selena 自带的 claude,登录记在 Selena 自己的配置目录里;直接敲 claude auth login 登的是另一份,Selena 读不到。'}
          不用订阅的话,也可以去「设置 → 模型」加 API key 或网关账号。
        </p>
        {pluginLogins.length > 0 && (
          <div className="perm-card__actions" data-plugin-logins="">
            <span className="perm-card__intro">或者用插件提供的登录方式:</span>
            {pluginLogins.map((p) => (
              <button
                key={p.key}
                className="btn btn--ghost"
                type="button"
                data-plugin-login={p.key}
                title={`来自插件「${p.owner}」`}
                disabled={pluginBusy !== null}
                onClick={() => runPluginLogin(p.key)}
              >
                {pluginBusy === p.key ? '进行中…' : p.login?.label}
              </button>
            ))}
          </div>
        )}
        {pluginFlag && <p className="perm-card__flag">{pluginFlag}</p>}
        <div className="perm-card__actions">
          <button className="btn btn--ghost" type="button" data-login-close="" onClick={onClose}>
            关闭
          </button>
          <span className="perm-card__spacer" />
          <button className="btn" type="button" data-login-recheck="" disabled={loginChecking} onClick={onRecheck}>
            {loginChecking ? '检测中…' : '我已登录,继续'}
          </button>
        </div>
      </div>
    </div>
  )
}
