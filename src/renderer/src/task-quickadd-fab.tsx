// 右下角的毛玻璃 FAB → 多行批量录入框(待办排期 P2,用户第三轮定的入口)。
//
// 一行一条,行内记号(`!A ~2h +项目 #标签 @周二 ^周四`)边打边在右边预览;语法、为什么看不懂的
// 记号**不并进标题**,见 shared/task-quickadd.ts 的文件头。提交走 `tasks.addMany` —— 一次写盘、
// 一次快照推送,撤销也是整批(`discardMany`,只硬删没备注没计时的,见主进程那边)。
//
// 草稿只活在内存里:收起(Esc / ×)保留,FAB 上挂一个行数角标;切走页面不丢(面板常驻),重启丢。
// ⌃C ⌃K 是另一回事:这份不要了,清空再收起,外面给一条「撤销」。
//
// ⚠️ 轮廓一律 box-shadow(`.tp-glass`),不靠 border:倒影皮的 `--bw` 是 0。

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { OrgTask } from '../../shared/tasks'
import { fmtEffort, isDateOnlyMs } from '../../shared/task-capacity'
import { parseQuickAdd, quickLineToDraft, quickTasks, type QuickLine } from '../../shared/task-quickadd'
import { WD } from '../../shared/task-plan'
import { nextSwatch, type TaskProject, type TaskSchedPrefs } from '../../shared/task-sched'
import { CANCEL_LEVEL, cancelledBy, useCancelable } from './cancel-stack'
import { caretClientRect } from './caret-rect'
import { useFocusReturn } from './focus-return'
import { listNavKey, moveActive } from './list-nav'
import { commandFocus } from './local-command'
import { applyQuickCand, buildQuickMenu, isFull, quickMenuKey, type QuickCand } from './task-quickadd-complete'
import { IconPin, IconSparkle, ProjectPill } from './task-sched-ui'
import { replaceIn } from './text-edit'
// FAB 上是一支鹅毛笔 —— 用户 2026-11-19 从比稿页里选的 K
// (几何由 _make-tasks-fab-quill.mjs 参数化生成,这里是精简后的那组:外沿 35 点、羽轴/笔杆各一条 Q 曲线)。
// 实心羽片 + 镂空羽轴 + 外沿锯齿豁口:纯线稿在 24px 里塞不下羽轴和豁口,会读成叶子(第一版就是)。
// 羽轴用 mask 抠,不用底色描一道 —— 换皮不用跟着改色。mask id 走 useId,同屏出现两颗也不串。
// ⚠️ 别换回清单行首「手工」那枚 IconPencilGlyph:16px 行首用的 1px 线稿,放大后又细又偏(11-09 被嫌弃过)。
function IconQuill() {
  const mid = `fabq${useId().replace(/[^\w-]/g, '')}`
  return (
    <svg data-glyph="quill" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <mask id={mid} maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
        <rect width="24" height="24" fill="#fff" />
        <path d="M3.5 20.5Q7.91 10.8 17.99 4.45" stroke="#000" strokeWidth={1.15} />
      </mask>
      <path
        d="M6.6 15.1L6.4 14.2L6.4 12.7L6.6 11.6L7.1 9.9L7.3 9.4L9.3 10.6L8.3 7.6L9.4 6.1L10.7 4.8L13 6.8L12.4 3.5L13.2 3.1L14.5 2.5L15.5 2.1L17 1.8L17.8 1.8L18.6 1.8L19.6 2L20.1 2.2L20.8 2.8L20.8 3.5L20.7 4L20.3 4.7L19.7 5.6L18.6 6.9L16.6 8.8L14.8 10.3L12.4 9.5L13.4 11.3L11.4 12.7L9.4 13.9L7.7 14.7L7 15L6.6 15.1z"
        fill="currentColor"
        strokeWidth={0.6}
        mask={`url(#${mid})`}
      />
      <path d="M3.5 20.5Q5 17.2 7.16 14.29" />
    </svg>
  )
}

const PLACEHOLDER = `写 B 区切流方案 !A ~3h +多云迁移 @周二 ^周四
+SRE
巡检 nginx 证书 ~30m @明天
整理 oncall 交接文档 ~1h`

/** 预览里的时刻:只有日期 `12-21 周一`;带钟点再接 `15:00`。 */
function md(ms: number): string {
  const d = new Date(ms)
  const day = `${d.getMonth() + 1}-${d.getDate()} 周${WD[d.getDay()]}`
  return isDateOnlyMs(ms) ? day : `${day} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export interface QuickAddResult {
  ids: string[]
  /** 「加入并 AI 排期」那颗:把这批交给看板去排。 */
  plan: boolean
}

export function QuickAddFab({
  open,
  onOpen,
  onClose,
  onDiscard,
  prefs,
  tasks,
  active,
  onAdded
}: {
  open: boolean
  onOpen: () => void
  onClose: () => void
  /** ⌃C ⌃K 把草稿扔了:收起这个框;扔掉的有几行(0 = 本来就是空的)、怎么放回来。重新展开归外面。 */
  onDiscard: (lines: number, putBack: () => void) => void
  prefs: TaskSchedPrefs
  /** 补全的数据源:项目条数、已用过的标签(见 task-quickadd-complete.ts)。 */
  tasks: readonly OrgTask[]
  /** 面板是否可见 —— 藏起来时不在取消链里。 */
  active: boolean
  onAdded: (r: QuickAddResult) => void
}) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  // 打开那一刻才取一次"今天":边打字边重算的话,跨零点那一下 `@明天` 会悄悄换一天。
  const [now, setNow] = useState(() => Date.now())
  const taRef = useRef<HTMLTextAreaElement | null>(null)
  const gutRef = useRef<HTMLDivElement | null>(null)
  const qaRef = useRef<HTMLDivElement | null>(null)
  // 收起时把焦点还给叫它出来的那一行(按 a 时光标所在的卡)。从 FAB 点开的那条路来处是 FAB
  // 本身 —— 展开时它被换成了录入框、已经不在文档里,还不回去;那一档由 tasks.tsx 的 onClose
  // 兜底停回清单(parkFocus)。
  useFocusReturn(qaRef, open)

  // 展开那一拍**同步**聚焦(layout effect,不等 rAF):按完 a 紧接着打字的人,头几个字不能
  // 落到背后那一行上去(真机探针抓到过 `+SRE` 整个丢掉)。`preventScroll` 防的是 scale(.06)
  // 那一帧里浏览器为了"把焦点滚进视口"去拽滚动条。
  useLayoutEffect(() => {
    if (!open) return
    taRef.current?.focus({ preventScroll: true })
  }, [open])
  useEffect(() => {
    if (!open) return
    setNow(Date.now())
    setErr(null)
  }, [open])

  /** 撤销放弃之后光标和滚动该回到哪儿。等框重新展开、字也回来了才放得上去。 */
  const putAt = useRef<{ from: number; to: number; top: number } | null>(null)
  useLayoutEffect(() => {
    const ta = taRef.current
    const at = putAt.current
    if (!open || !ta || !at) return
    putAt.current = null
    ta.setSelectionRange(at.from, at.to)
    ta.scrollTop = at.top
  }, [open, text])

  const discard = (): void => {
    const ta = taRef.current
    const old = text
    const at = { from: ta?.selectionStart ?? 0, to: ta?.selectionEnd ?? 0, top: ta?.scrollTop ?? 0 }
    setText('')
    onDiscard(draftLines, () => {
      putAt.current = at
      // 撤销之前又写了新的:接在后面,哪一份都不丢。
      setText((newer) => (newer.trim() ? `${old}\n${newer}` : old))
    })
  }

  // Esc = 收起(草稿保留),⌃C ⌃K = 连草稿一起不要。档位 OVERLAY:比详情(SUBPANEL)内 —— 录入框
  // 开着时先收它。⌃C ⌃K 说的是光标所在的那一份:光标在详情里就不碰这儿的草稿。
  useCancelable(
    CANCEL_LEVEL.OVERLAY,
    () => {
      if (!open) return false
      if (cancelledBy() !== 'discard') onClose()
      else if (qaRef.current?.contains(commandFocus())) discard()
      else return false
      return true
    },
    active && open,
    'tasks'
  )

  // ── 行内补全(`+项目 #标签 @日期 ^截止`,判据和候选都在 task-quickadd-complete.ts)──
  // 光标跟着 onChange / onSelect 走;失焦就收(点菜单项用 mousedown+preventDefault,不失焦)。
  const [caret, setCaret] = useState(0)
  const [taFocused, setTaFocused] = useState(false)
  // Esc 关掉的那个记号的身份:同一个记号原地不再开,改一个字 / 挪一下光标就回来。
  const [menuOff, setMenuOff] = useState<string | null>(null)
  const [optActive, setOptActive] = useState(0)
  const [scrollTick, setScrollTick] = useState(0)
  const [menuPos, setMenuPos] = useState<{ left: number; top?: number; bottom?: number; maxH: number } | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const built = useMemo(
    () => (open && taFocused ? buildQuickMenu(text, caret, { projects: prefs.projects, tasks }, now) : null),
    [open, taFocused, text, caret, prefs.projects, tasks, now]
  )
  const menu = built && quickMenuKey(built.trigger) !== menuOff ? built : null
  const menuKey = menu ? quickMenuKey(menu.trigger) : ''
  const curIdx = menu ? Math.min(optActive, menu.items.length - 1) : 0
  const cur: QuickCand | undefined = menu?.items[curIdx]
  const full = !!menu && isFull(menu.trigger, cur)
  // 换了一个记号 / 多打了一个字 → 高亮回到第一条(排序已经变了,停在原下标上指的是另一条)。
  useEffect(() => setOptActive(0), [menuKey])
  useEffect(() => {
    // 光标前已经没有记号了,或者换了一个 —— 上一次 Esc 的效力到此为止。
    if (menuOff && (!built || quickMenuKey(built.trigger) !== menuOff)) setMenuOff(null)
  }, [built, menuOff])
  useEffect(() => {
    menuRef.current?.querySelector('.tp-qc__opt.is-active')?.scrollIntoView({ block: 'nearest' })
  }, [curIdx, menuKey])

  // 菜单贴着光标那一行的下沿、左边对齐引导符;下面放不下且上面更宽就翻到上面。
  // 坐标系是 `.tp-qa`(它是 absolute,菜单相对它定位),不出录入框外沿。
  const menuStart = menu?.trigger.start ?? -1
  useLayoutEffect(() => {
    const ta = taRef.current
    const qa = qaRef.current
    if (menuStart < 0 || !ta || !qa) {
      setMenuPos(null)
      return
    }
    // ⚠️ 录入框打开时有 0.26s 的 scale(.06)→1 动画(tp-qa-in),按完 a 紧接着敲 `+` 正落在动画里:
    // getBoundingClientRect 量的是**缩放后**的框,而 caretClientRect 加上去的那截字符偏移是
    // **没缩放**的 —— 直接相减菜单会跑到输入框左边去(真机探针 C1 抓到 -17.8px)。
    // 所以框和框之间的差按缩放比折回布局尺寸,字符偏移原样用;总尺寸取 offsetWidth/Height(不受 transform 影响)。
    const r = caretClientRect(ta, menuStart)
    const q = qa.getBoundingClientRect()
    const t = ta.getBoundingClientRect()
    const s = q.width / (qa.offsetWidth || 1) || 1
    const W = qa.offsetWidth
    const H = qa.offsetHeight
    const x = (t.left - q.left) / s + (r.x - t.left)
    const lineTop = (t.top - q.top) / s + (r.y - t.top)
    const lineBot = lineTop + r.lineHeight
    const below = H - lineBot - 10
    const above = lineTop - 10
    const left = Math.max(8, Math.min(x - 8, W - MENU_W - 8))
    setMenuPos(
      below >= 200 || below >= above
        ? { left, top: lineBot + 2, maxH: Math.min(MENU_MAX_H, below) }
        : { left, bottom: H - lineTop + 2, maxH: Math.min(MENU_MAX_H, above) }
    )
  }, [menuStart, text, scrollTick])

  const pick = (c: QuickCand): void => {
    const ta = taRef.current
    if (!menu || !ta) return
    const r = applyQuickCand(text, menu.trigger, c)
    // 走 replaceIn:原型 setter + input 事件(受控组件才认),且记一个撤销检查点(⌃/ 撤得回来)。
    replaceIn(ta, menu.trigger.start, menu.trigger.wordEnd, r.insert)
    if (ta.selectionStart !== r.caret) ta.setSelectionRange(r.caret, r.caret)
    setCaret(r.caret)
  }

  // Esc / ⌃G 先关菜单,再按一次才收起录入框。⚠️ 不能在 textarea 的 onKeyDown 里拦 Esc ——
  // 取消链挂在 window 的**捕获**阶段,轮不到 textarea;所以挂 INLINE(比录入框的 OVERLAY 内)。
  useCancelable(
    CANCEL_LEVEL.INLINE,
    () => {
      if (!menu || cancelledBy() === 'discard') return false
      setMenuOff(menuKey)
      return true
    },
    active && open && !!menu,
    'tasks'
  )

  const lines = useMemo(() => parseQuickAdd(text, now), [text, now])
  const items = quickTasks(lines)
  const nErr = items.filter((l) => l.errs.length > 0).length
  const totalMin = items.reduce((a, l) => a + (l.effortMin ?? 0), 0)
  const noEffort = items.filter((l) => !l.effortMin).length
  const draftLines = text.split('\n').filter((l) => l.trim()).length
  const projOf = (tag: string | undefined): TaskProject | null =>
    tag ? prefs.projects.find((p) => p.tag === tag) ?? null : null

  const submit = async (plan: boolean): Promise<void> => {
    if (busy || items.length === 0) return
    setBusy(true)
    setErr(null)
    try {
      // `+新项目` 写的是一个还没设成项目的标签 —— 这一下就把它设成项目(配下一个空闲色),
      // 不然人写了 `+多云迁移`、加进去之后行首那一列却是空的,读作"项目没生效"。
      const fresh = [...new Set(items.map((l) => l.project).filter((p): p is string => !!p && !projOf(p)))]
      if (fresh.length) {
        let ps = prefs.projects
        for (const tag of fresh) ps = [...ps, { tag, color: nextSwatch(ps) }]
        await window.api.tasks.setSchedPrefs({ projects: ps })
      }
      const made: OrgTask[] = await window.api.tasks.addMany(
        items.map((l) => quickLineToDraft(l)) as Array<Record<string, unknown> & { title: string }>
      )
      setText('')
      onAdded({ ids: made.map((t) => t.id), plan })
    } catch (e) {
      setErr(`没加进去:${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(false)
    }
  }

  if (!open) {
    return (
      <button
        type="button"
        className="tp-fab tp-glass"
        aria-label="记待办"
        title="记待办(a)—— 一行一条,支持批量"
        onClick={onOpen}
      >
        <IconQuill />
        {draftLines > 0 && <span className="tp-fab__dot" title={`草稿里还有 ${draftLines} 行`}>{draftLines}</span>}
      </button>
    )
  }

  return (
    // 这块浮在 `.tv-body` 外面,得自己写明属于待办:不写的话光标在录入框里时层栈只剩 global,
    // ⌃C ⌃C 加入、⌃C ⌃K 放弃都不算数,⌃X K 关掉的还是背后那个对话标签。
    <div className="tp-qa tp-glass" role="dialog" aria-label="记待办" data-focus-region="tasks" ref={qaRef}>
      <div className="tp-qa__top">
        记待办
        <span className="tp-qa__keys">一行一条 · 空行忽略</span>
        <button type="button" className="tp-x" aria-label="收起(草稿保留)" title="收起(Esc)—— 草稿保留" onClick={onClose}>
          ✕
        </button>
      </div>
      <div className="tp-qa__grid">
        <div>
          <div className="tp-qa__ed">
            <div className="tp-qa__gut" ref={gutRef} aria-hidden="true">
              {lines.map((l) => (
                <i key={l.line} className={gutterClass(l)} />
              ))}
            </div>
            <textarea
              ref={taRef}
              className="tp-qa__ta"
              value={text}
              spellCheck={false}
              placeholder={PLACEHOLDER}
              aria-label="待办,一行一条"
              onChange={(e) => {
                setText(e.target.value)
                setCaret(e.target.selectionStart)
              }}
              onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
              onFocus={() => setTaFocused(true)}
              onBlur={() => setTaFocused(false)}
              onScroll={(e) => {
                if (gutRef.current) gutRef.current.scrollTop = e.currentTarget.scrollTop
                if (menu) setScrollTick((n) => n + 1)
              }}
              onKeyDown={(e) => {
                // 组字中(开着中文输入法敲 `+duoyun`):菜单照常按拼音刷新,但按键全归输入法。
                if (e.nativeEvent.isComposing) return
                if (menu && cur) {
                  const bare = !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey
                  // ↑↓ 与 ⌃N/⌃P(list-nav.ts,全仓候选列表同一个判断)。只在菜单开着时接管 ——
                  // 平时 ⌃N/⌃P 还是 textarea 自己的上/下一行。stopPropagation:别让窗口上
                  // 那些全局键位监听再看见这一记。
                  const nav = listNavKey(e.nativeEvent)
                  if (nav) {
                    e.preventDefault()
                    e.stopPropagation()
                    setOptActive(moveActive(curIdx, nav, menu.items.length))
                    return
                  }
                  // Tab 恒补全(已打全时等于补一个空格)。
                  if (e.key === 'Tab' && bare) {
                    e.preventDefault()
                    pick(cur)
                    return
                  }
                  // ⏎ 只在「还没打全」时补全;已打全就放行换行 —— `+SRE⏎` 是「对下面几行生效」
                  // 的写法,回车被菜单吃掉的话这个最常用的动作每次都要多按一下。
                  if (e.key === 'Enter' && bare && !full) {
                    e.preventDefault()
                    pick(cur)
                    return
                  }
                }
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault()
                  void submit(e.shiftKey)
                }
              }}
            />
          </div>
          <div className="tp-qa__cheat">
            <span><code>!A</code> 优先级</span>
            <span><code>~2h</code> <code>~30m</code> 预估(裸数 = 分钟)</span>
            <span><code>+项目</code> 单独一行 = 对下面几行生效</span>
            <span><code>#标签</code></span>
            <span><code>+[AI 网关]</code> 名字带空格</span>
            <span><code>@周二</code> <code>@明天</code> <code>@11-20</code> 计划日</span>
            <span><code>@周二15:00</code> <code>@15:00</code> 带钟点 = 钉住</span>
            <span><code>^周四</code> 截止</span>
          </div>
        </div>
        <div className="tp-qa__pv" aria-live="polite">
          <div className="tp-qa__pvh">
            预览
            {nErr > 0 && <span className="tp-err">{nErr} 行有看不懂的记号 —— 标红的那截不会生效</span>}
          </div>
          {items.length === 0 ? (
            <div className="tp-qa__empty">左边一行写一条,这里逐行显示解析结果。</div>
          ) : (
            items.map((l) => {
              const p = projOf(l.project)
              return (
                <div className="tp-qa__row" key={l.line}>
                  <span className="tv-pcol">
                    {l.project &&
                      (p ? (
                        <ProjectPill project={p} />
                      ) : (
                        <ProjectPill project={{ tag: l.project, color: nextSwatch(prefs.projects) }} className="is-new" />
                      ))}
                  </span>
                  {l.priority && <span className={`tv-prio tv-prio--${l.priority.toLowerCase()}`}>#{l.priority}</span>}
                  <span className="tv-title">{l.title}</span>
                  {l.project && !p && <span className="tv-tag" title="还没设成项目 —— 加入时会顺手设上">新项目</span>}
                  {l.tags.map((g) => (
                    <span key={g} className="tv-tag">#{g}</span>
                  ))}
                  <span className="tv-fill" />
                  {l.errs.map((x) => (
                    <span key={x} className="tp-qa__errtag" title="看不懂,不会生效">{x}</span>
                  ))}
                  {l.scheduled !== undefined &&
                    (isDateOnlyMs(l.scheduled) ? (
                      <span className="tv-when">{md(l.scheduled)}</span>
                    ) : (
                      // 写了钟点 = 钉住(shared/task-quickadd.ts 文件头):预览里就得让人看见,不然加进去
                      // 才发现它到点会响、排期挪不动它。
                      <span className="tv-when is-pinned" title="写了钟点 = 钉住:到点提醒,AI 排期不挪它">
                        <IconPin /> {md(l.scheduled)}
                      </span>
                    ))}
                  {l.deadline !== undefined && <span className="tv-when">⚑ {md(l.deadline)}</span>}
                  <span className={`tv-eff${l.effortMin ? '' : ' is-none'}`}>≈{l.effortMin ? fmtEffort(l.effortMin) : '?'}</span>
                </div>
              )
            })
          )}
        </div>
      </div>
      <div className="tp-qa__foot">
        <span className="tp-qa__sum">
          <b>{items.length}</b> 条{totalMin > 0 && <> · 共 ≈<b>{fmtEffort(totalMin)}</b></>}
          {noEffort > 0 && items.length > 0 && <> · {noEffort} 条没估</>}
        </span>
        {err && <span className="tp-ai__err">{err}</span>}
        <span className="tp-sp" />
        <span className="tp-qa__keys">
          {/* ⌃C 这个前缀只有 mac 上有,别处写出来是按不出来的键。 */}
          {window.api.platform === 'darwin'
            ? '⌘⏎ / ⌃C ⌃C 加入 · ⌘⇧⏎ 加入并排期 · Esc 收起 · ⌃C ⌃K 放弃'
            : '⌘⏎ 加入 · ⌘⇧⏎ 加入并排期 · Esc 收起'}
        </span>
        <button type="button" className="tp-btn tp-btn--ai" disabled={busy || items.length === 0} onClick={() => void submit(true)}>
          <IconSparkle />
          加入并 AI 排期 →
        </button>
        <button type="button" className="tp-btn tp-btn--pri" disabled={busy || items.length === 0} onClick={() => void submit(false)}>
          加入待办
        </button>
      </div>
      {menu && menuPos && (
        <div
          className="tp-qc"
          role="listbox"
          aria-label="补全"
          ref={menuRef}
          style={{
            left: menuPos.left,
            width: MENU_W,
            maxHeight: menuPos.maxH,
            ...(menuPos.top !== undefined ? { top: menuPos.top } : { bottom: menuPos.bottom })
          }}
        >
          {menu.head && <div className="tp-qc__head">{menu.head}</div>}
          {menu.items.map((c, i) => (
            <QuickOpt
              key={`${c.kind}:${c.text}`}
              c={c}
              sigil={menu.trigger.sigil}
              activeOpt={i === curIdx}
              fullHint={i === curIdx && full}
              sepBefore={c.kind === 'new' && i > 0}
              onHover={() => setOptActive(i)}
              onPick={() => pick(c)}
            />
          ))}
          <div className="tp-qc__hint">
            {full ? (
              <>
                <span><kbd>⏎</kbd> 换行</span>
                <span><kbd>Tab</kbd> 补个空格</span>
              </>
            ) : (
              <>
                <span><kbd>Tab</kbd>/<kbd>⏎</kbd> 补全</span>
                <span><kbd>⌃N</kbd>/<kbd>⌃P</kbd> 选</span>
              </>
            )}
            <span><kbd>Esc</kbd> 关菜单</span>
          </div>
        </div>
      )}
    </div>
  )
}

const MENU_W = 300
const MENU_MAX_H = 320

function QuickOpt({
  c,
  sigil,
  activeOpt,
  fullHint,
  sepBefore,
  onHover,
  onPick
}: {
  c: QuickCand
  sigil: string
  activeOpt: boolean
  fullHint: boolean
  sepBefore: boolean
  onHover: () => void
  onPick: () => void
}) {
  const proj = sigil === '+'
  return (
    <>
      {sepBefore && <div className="tp-qc__sep" />}
      <div
        role="option"
        aria-selected={activeOpt}
        data-kind={c.kind}
        className={`tp-qc__opt${activeOpt ? ' is-active' : ''}${c.kind === 'new' ? ' is-new' : ''}`}
        // mousemove 而不是 mouseenter:菜单是在**鼠标不动**的时候从光标下长出来的,停在那儿的指针会
        // 立刻「进入」某一行、把高亮从第一条抢走,接着按 ⏎ 补成的就不是排第一的那条(探针截图抓到过)。
        onMouseMove={activeOpt ? undefined : onHover}
        // mousedown + preventDefault:不让 textarea 失焦(失焦会把菜单收掉,click 就落空了)。
        onMouseDown={(e) => {
          e.preventDefault()
          onPick()
        }}
      >
        {proj ? (
          <ProjectPill project={{ tag: c.text, color: c.color ?? 'var(--muted)' }} {...(c.fresh ? { className: 'is-new' } : {})} />
        ) : (
          <span className="tp-qc__name">
            {sigil === '#' && <span className="tp-qc__sig">#</span>}
            {c.text}
          </span>
        )}
        <span className={`tp-qc__meta${c.warn ? ' is-warn' : ''}`}>{fullHint && c.kind !== 'date' ? '已打全' : c.meta}</span>
      </div>
    </>
  )
}

function gutterClass(l: QuickLine): string {
  if (l.kind === 'blank') return ''
  if (l.kind === 'ctx') return 'ctx'
  if (l.errs.length > 0 || l.title === '') return 'err'
  return 'ok'
}
