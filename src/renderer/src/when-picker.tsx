// 「什么时候」的录入 —— 待办详情里「计划 / 截止」两行,以及点开后的弹层。
//
// 弹层里三条路并存,各走各的:
//   ① 打字   「明天下午3点」「下周一」「3天后」—— 最快,也是唯一能一次说完"日 + 时"的
//   ② 常用日子 一次点击到位
//   ③ 日历 + 「几点」 拿不准的往下看月历;要卡到某一分钟就在末格敲(16:37,也认「下午4点半」)
//
// 有了 ①③,原生 `datetime-local` 就此下岗:日历给任意一天、末格给任意一分钟,已经覆盖它的
// 全部能力,再留一条"用系统选择器"的出口等于把要消灭的东西请回来(它要逐段点、清空只能逐段
// 删、那枚日历图标也不在我们 16 网格的图标语言里)。代价是**解析器认不出时必须明说"没看懂"**
// 并让日历接手 —— 不能猜,更不能装作设上了。
//
// ⚠️ 弹层必须走 PopoverPortal(portal 到 body):这块渲染在 `.pane--preview` 里,而壁纸模式下
// 面板有 `backdrop-filter` —— 那会让它成为 `position:fixed` 的包含块,浮层会按面板左上角
// 而不是视口定位,直接飞出窗口(文件树右键菜单栽过一次,见 设计文档)。

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { PopoverPortal } from './ui-shared'
import { listNavKey, rowNavKey } from './list-nav'
import { pageScreenDir } from './emacs-scroll'
import { CANCEL_LEVEL, useCancelable } from './cancel-stack'
import { fmtDate } from './task-types'
import {
  type WhenField,
  clockText,
  defaultTimeFor,
  humanWhen,
  parseClock,
  parseWhen,
  quickWhen,
  startOfDay
} from './when-parse'

/** 弹层里的常用时刻。11 上午(10 点上班、开完早会)/ 14 下午 / 18 下班。 */
const PRESET_CLOCKS = ['11:00', '14:00', '18:00']
const WD_HEAD = ['一', '二', '三', '四', '五', '六', '日']

function toDate(iso?: string): Date | null {
  if (!iso) return null
  const d = new Date(iso)
  return Number.isFinite(d.getTime()) ? d : null
}

/**
 * 月历的**格子部分**(周一起头、固定 6 行 42 格 —— 行数不随月份跳,弹层高度才稳定)。
 *
 * 导出是给待办面板的「跳到某一天」复用的(tasks.tsx 的时间导航):两处各画一份日历,早晚会在
 * 「周一起头」「今天怎么标」这类细节上漂移。它刻意**不含时刻逻辑** —— 那是 `MiniCalendar` 的事。
 */
export function MonthGrid({
  view,
  onView,
  isOn,
  onPick,
  marks
}: {
  /** 当前显示的月份(取其年月)。 */
  view: Date
  onView: (d: Date) => void
  /** 这一天要不要高亮(周视图会让整周都为真)。 */
  isOn: (d: Date) => boolean
  onPick: (d: Date) => void
  /** 有内容的日子 —— 格子下方点一个小点(键是当天 0 点的毫秒)。 */
  marks?: Set<number>
}): React.JSX.Element {
  const y = view.getFullYear()
  const m = view.getMonth()
  const first = new Date(y, m, 1)
  const start = new Date(first)
  start.setDate(1 - ((first.getDay() + 6) % 7))
  const today = startOfDay(new Date())

  const days: React.JSX.Element[] = []
  for (let i = 0; i < 42; i += 1) {
    const d = new Date(start)
    d.setDate(start.getDate() + i)
    const cls = [
      'wp-cal__d',
      d.getMonth() !== m ? 'is-dim' : '',
      d.getTime() === today.getTime() ? 'is-today' : '',
      isOn(d) ? 'is-on' : '',
      marks?.has(startOfDay(d).getTime()) ? 'has-dot' : ''
    ]
      .filter(Boolean)
      .join(' ')
    days.push(
      <button key={i} type="button" className={cls} onClick={() => onPick(d)}>
        {d.getDate()}
      </button>
    )
  }

  const shift = (by: number): void => {
    const v = new Date(view)
    v.setDate(1)
    v.setMonth(v.getMonth() + by)
    onView(v)
  }

  /**
   * **键盘在格子之间走**(2026-09-24,待办那记 `j`「跳到某一天」的配套)。
   *
   * 在这之前月历只能用鼠标点或者 Tab 一格格挪 —— 42 个按钮,Tab 到月底要按二十几下,
   * 于是一个"用键盘叫出来的月历"实际上是驱动不了的。
   *
   * 两条轴各用**仓里现成的那个解析器**,不自己写一张键表(list-nav.ts 文件头那句
   * 「同一个手势在其中一处不成立就是坑」):
   *   · `rowNavKey`  ← → 与 **⌃F / ⌃B** → 走**一天**
   *   · `listNavKey` ↑ ↓ 与 **⌃N / ⌃P** → 走**一周**(网格 7 列,所以是 ∓7)
   *   · `pageScreenDir` ⌃V / ⌃⇧V → 翻**一个月**(= 上面那对 ‹ ›)
   * 这正好是 emacs calendar-mode 的手势(C-f/C-b 一天、C-n/C-p 一周),用户 2026-09-24 要的。
   * Enter 不用管:格子本来就是 `<button>`。
   *
   * ⚠️ **走到这 42 格之外就不动**(方向键不自动翻月)。换月走 ⌃V / ⌃⇧V 或那对 ‹ › ——
   *    在这儿"翻月"是安全的:42 个格子是按**下标**做 key 的,换月只换文字和高亮,
   *    DOM 节点原地不动,焦点停在第几格就还是第几格(所以翻完月焦点不会掉)。
   *    而让方向键跨月则要在重画之后再补一次 focus,是另一套状态。
   * ⚠️ `pageScreenDir` 读的是**用户自己的键位表**(kbRef),所以他改过 page-up/down 之后
   *    这儿跟着变 —— 这也是不自己写死 `'v'` 的理由。
   */
  const onGridKey = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    const page = pageScreenDir(e.nativeEvent)
    if (page !== 0) {
      e.preventDefault()
      // ⚠️ `stopPropagation` 不能省:翻屏那道监听挂在 window 上(emacs-scroll 的注册栈),
      //    不拦的话按一下 ⌃V 会连带把背后那块面板也滚一屏。
      e.stopPropagation()
      shift(page)
      return
    }
    const day = rowNavKey(e.nativeEvent)
    const week = listNavKey(e.nativeEvent)
    const by = day ? (day === 'next' ? 1 : -1) : week ? (week === 'next' ? 7 : -7) : 0
    if (by === 0) return
    const cells = [...e.currentTarget.querySelectorAll<HTMLElement>('.wp-cal__d')]
    const at = cells.indexOf(document.activeElement as HTMLElement)
    const to = at + by
    if (at < 0 || to < 0 || to >= cells.length) return
    e.preventDefault()
    cells[to].focus()
  }

  return (
    <div className="wp-cal">
      <div className="wp-cal__bar">
        <button type="button" className="wp-cal__nav" aria-label="上个月" onClick={() => shift(-1)}>
          ‹
        </button>
        <span className="wp-cal__mo">
          {y} 年 {m + 1} 月
        </span>
        <button type="button" className="wp-cal__nav" aria-label="下个月" onClick={() => shift(1)}>
          ›
        </button>
      </div>
      <div className="wp-cal__grid" onKeyDown={onGridKey}>
        {WD_HEAD.map((w) => (
          <span key={w} className="wp-cal__wd">
            {w}
          </span>
        ))}
        {days}
      </div>
    </div>
  )
}

/** 待办详情里的月历 —— 在 `MonthGrid` 上加"选中这一天要落几点"的时刻逻辑。 */
function MiniCalendar({
  value,
  field,
  onPick
}: {
  value: Date | null
  field: WhenField
  onPick: (d: Date) => void
}): React.JSX.Element {
  const [view, setView] = useState(() => startOfDay(value ?? new Date()))
  // 打字/快捷键改了日期时,月历要跟着翻到那个月(否则选中项在看不见的月份里)
  useEffect(() => {
    if (value) setView(startOfDay(value))
  }, [value?.getFullYear(), value?.getMonth()])

  const pickedDay = value ? startOfDay(value).getTime() : 0
  return (
    <MonthGrid
      view={view}
      onView={setView}
      isOn={(d) => startOfDay(d).getTime() === pickedDay}
      onPick={(d) => {
        // 已经设过时刻就沿用它(换一天不该把你刚敲的 16:37 抹掉);否则落该字段的默认
        const next = new Date(d)
        const [dh, dm] = defaultTimeFor(field)
        next.setHours(value ? value.getHours() : dh, value ? value.getMinutes() : dm, 0, 0)
        onPick(next)
      }}
    />
  )
}

/**
 * 弹层本体。定位跟着锚点走,并 clamp 进视口(靠底边打开时往上翻)。
 * 关闭一律听 **mousedown**(capture)—— 日历翻月会重建按钮,若听 click,被点的那个节点在事件
 * 冒泡到 document 之前就已经脱离文档,`closest` 沿一棵已分离的子树永远找不到祖先,
 * "点在自己身上"会被判成"点在外面",弹层当场关掉(表现就是"一翻月日历就没了")。
 *
 * ⚠️ 导出是给**待办清单的 `s` 键**用的(tasks.tsx):键盘改期弹的必须是这一个,不是另写一个
 *    "简版选择器"。同一件事两个界面,两边的解析规则、默认时刻、清除语义迟早会漂开。
 *    它只要一个锚点元素,所以谁来锚都行 —— 详情栏锚在按钮上,键盘锚在光标那一行上。
 */
export function WhenPopover({
  anchor,
  field,
  value,
  onChange,
  onClose
}: {
  anchor: HTMLElement
  field: WhenField
  value: Date | null
  onChange: (d: Date | null) => void
  onClose: () => void
}): React.JSX.Element {
  const boxRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [text, setText] = useState('')
  const [clockDraft, setClockDraft] = useState(() => (value ? clockText(value) : ''))
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)

  const parsed = text.trim() ? parseWhen(text, new Date(), defaultTimeFor(field)) : null
  const textBad = text.trim().length > 0 && !parsed

  useLayoutEffect(() => {
    const r = anchor.getBoundingClientRect()
    const box = boxRef.current?.getBoundingClientRect()
    const w = box?.width ?? 296
    const h = box?.height ?? 420
    const left = Math.max(6, Math.min(r.left, window.innerWidth - w - 6))
    // 下方放不下就翻到锚点上方;上方也放不下就贴着视口顶
    const below = r.bottom + 6
    const top = below + h <= window.innerHeight - 6 ? below : Math.max(6, r.top - h - 6)
    setPos({ left, top })
  }, [anchor])

  useEffect(() => {
    inputRef.current?.focus()
    const onDown = (e: MouseEvent): void => {
      const t = e.target as HTMLElement | null
      if (t && (boxRef.current?.contains(t) || anchor.contains(t))) return
      onClose()
    }
    // Escape 走统一的取消链(见下面的 useCancelable),不在这儿各拦各的。
    document.addEventListener('mousedown', onDown, true)
    window.addEventListener('resize', onClose)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('resize', onClose)
    }
  }, [anchor, onClose])

  // 进取消链。挂载 = 开着,恒返回 true。
  useCancelable(CANCEL_LEVEL.OVERLAY, () => {
    onClose()
    return true
  })

  // 日历/快捷键/时刻即时生效(和面板里其它离散字段一致);**打字栏要按 Enter** ——
  // 边敲边提交的话,「明天下午3点」会依次写进「明天」「明天下午」两个中间态。
  const commit = (d: Date | null): void => {
    onChange(d)
    if (d) setClockDraft(clockText(d))
  }
  // 名字别起成 `useTyped`(「用打字栏那句」的双关) —— `use` 前缀会让 eslint 的
  // react-hooks 规则把它当成 Hook,于是"在回调里调它"变成一条 rules-of-hooks 报错。
  // 它只是个普通函数,和 Hook 无关。
  const commitTyped = (): void => {
    if (!parsed) return
    commit(parsed.date)
    setText('')
  }

  const [dh, dm] = defaultTimeFor(field)
  const defText = `${String(dh).padStart(2, '0')}:${String(dm).padStart(2, '0')}`

  return (
    <PopoverPortal>
      <div
        className="wp-pop"
        ref={boxRef}
        style={pos ? { left: pos.left, top: pos.top } : { left: -9999, top: -9999 }}
      >
        <input
          ref={inputRef}
          className={`wp-in${textBad ? ' is-bad' : ''}`}
          value={text}
          placeholder="明天下午3点 · 下周一 · 3天后"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              commitTyped()
            }
          }}
        />
        {/* 解析结果当场回显 —— 按 Enter 之前就看得到会排到哪一天。认不出来明说"没看懂",
            绝不猜一个日期(猜错的日期比空着糟得多:空着看得见,猜错的会安静地排错天)。 */}
        <div className={`wp-echo${textBad ? ' is-bad' : ''}`}>
          {textBad ? (
            <b>没看懂这句 —— 换个写法,或用下面的日历</b>
          ) : parsed ? (
            <>
              → <b>{fmtDate(parsed.date.toISOString())}</b> · {humanWhen(parsed.date)}
              {parsed.hadTime ? '' : ` · 没说点钟,按 ${defText}`}
              <span className="wp-echo__hint">按 Enter 用它</span>
            </>
          ) : null}
        </div>

        <div className="wp-quick">
          <button type="button" onClick={() => commit(quickWhen('today', field))}>
            今天
          </button>
          <button type="button" onClick={() => commit(quickWhen('tomorrow', field))}>
            明天
          </button>
          <button type="button" onClick={() => commit(quickWhen('nextMonday', field))}>
            下周一
          </button>
          <button type="button" onClick={() => commit(quickWhen('nextWeek', field))}>
            一周后
          </button>
        </div>

        <div className="wp-pop__cal">
          <MiniCalendar value={value} field={field} onPick={commit} />
          {/* 「几点」:值在左(唯一描边 = 这里能打字)、快捷在右(文字按钮,不描边不高亮 ——
              当前值由左边那个框表达,不必再说第二遍)。nowrap:内容宽 ~250px,再多一颗就溢出。 */}
          <div className="wp-times">
            <span className="wp-times__k">几点</span>
            <input
              className={`wp-time${clockDraft && !parseClock(clockDraft) ? ' is-bad' : ''}`}
              value={clockDraft}
              placeholder="16:37"
              aria-label="几点,可精确到分"
              onChange={(e) => {
                setClockDraft(e.target.value)
                const hm = parseClock(e.target.value)
                if (!hm) return
                const next = new Date(value ?? quickWhen('today', field))
                next.setHours(hm[0], hm[1], 0, 0)
                onChange(next)
              }}
            />
            <span className="wp-times__presets">
              {PRESET_CLOCKS.map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => {
                    const [h, mi] = t.split(':')
                    const next = new Date(value ?? quickWhen('today', field))
                    next.setHours(Number(h), Number(mi), 0, 0)
                    commit(next)
                  }}
                >
                  {t}
                </button>
              ))}
            </span>
          </div>
        </div>

        <div className="wp-pop__foot">
          <span className="wp-pop__sum">
            {value ? `${fmtDate(value.toISOString())} · ${humanWhen(value)}` : '还没设'}
          </span>
          {value && (
            <button type="button" className="wp-btn" onClick={() => commit(null)}>
              清除
            </button>
          )}
          <button type="button" className="wp-btn is-go" onClick={onClose}>
            完成
          </button>
        </div>
      </div>
    </PopoverPortal>
  )
}

/**
 * 一行「计划 / 截止」。有值时是 `07-31 16:30 ×` + 快捷键;**没值时不是一个空框**,
 * 而是一颗安静的「＋ 设个时间」—— 原先那个空的 `datetime-local` 会显示浏览器占位
 * `年 /月/日 --:--`,比真值还抢眼,第一眼读作"这里坏了"。
 */
export function WhenRow({
  label,
  field,
  value,
  onChange
}: {
  label: string
  field: WhenField
  value?: string
  onChange: (iso: string | undefined) => void
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const btnRef = useRef<HTMLButtonElement | null>(null)
  const d = toDate(value)

  const set = (next: Date | null): void => onChange(next ? next.toISOString() : undefined)

  return (
    // data-when:⌃C ⌃D 的弹层在详情里贴着「截止」这一行(task-commands.ts)。
    <div className="tv-frow" data-when={field}>
      <span className="tv-frow__k">{label}</span>
      {d ? (
        <span className="tv-fval">
          <button
            type="button"
            ref={btnRef}
            className="tv-fval__t"
            title="点开:打字、常用日子、日历、精确到分"
            onClick={() => setOpen((v) => !v)}
          >
            {fmtDate(value)}
          </button>
          <button
            type="button"
            className="tv-fval__x"
            title={`清除${label}`}
            aria-label={`清除${label}`}
            onClick={() => onChange(undefined)}
          >
            ×
          </button>
        </span>
      ) : (
        <button type="button" ref={btnRef} className="tv-fadd" onClick={() => setOpen(true)}>
          <b>＋</b>
          设个{label === '计划' ? '时间' : '截止时间'}
        </button>
      )}
      <span className="tv-quick">
        <button type="button" onClick={() => set(quickWhen('today', field))}>
          今天
        </button>
        <button type="button" onClick={() => set(quickWhen('tomorrow', field))}>
          明天
        </button>
        {d && (
          <button type="button" onClick={() => set(quickWhen('nextMonday', field))}>
            下周一
          </button>
        )}
        <button type="button" onClick={() => setOpen(true)}>
          选…
        </button>
      </span>
      {open && btnRef.current && (
        <WhenPopover
          anchor={btnRef.current}
          field={field}
          value={d}
          onChange={set}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  )
}
