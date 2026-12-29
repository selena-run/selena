// 工具条那颗「全部 N」浮层 —— 命令的完整清单 + 钉住 / 排序 / 改名 / 隐藏 / 设为预览命令。
//
// ## 为什么整块包成一个组件,而不是让工具条自己去开 AnchoredPopover
//
// 右侧预览是一个原生 `WebContentsView`,**永远画在窗口 HTML 之上**(src/main/preview.ts 头注)。
// 这个浮层向下展开,正好插进预览那块地盘 —— 不让位的话它就在预览下面,症状是「点了没反应」
// (浮层其实渲染了,只是你看不见)。
//
// 所以 `AnchoredPopover` + `usePreviewPopoverWhile` 这两件事**焊死在这一个组件里**,
// 工具条只能通过它开浮层,没有第二条路可走 —— 不是靠"记得调"。
//
// ## 为什么拖拽在这儿做,而不是在条上
//
// 条上「拖」和「点一下就跑」是同一个 mousedown 起手,手一抖就发了生产。竖列表还有两个好处:
// 每行等高,插入线画得准;钉/隐/改名/排序四件事能在一处做完。
//
// ## 为什么是 pointer events 而不是 HTML5 drag
//
// 全仓的 HTML5 drag 只有三处,**全是"往里拖文件"**(`dataTransfer.files` 是它唯一无可替代的
// 场景)。排序不需要 dataTransfer,却要吃它的三个毛病:拖影是平台原生截图、没法样式化;
// `dragover` 漏一处 `preventDefault` 整个不响应;还会和 `-webkit-app-region` 打架。
// 而仓库里已经有两处手写 mousedown/mousemove 的拖拽(`.pane__sash`、`.termdock__sash`)——
// pointer events 是照已有语汇走,顺带白拿触控板与触屏。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MergedCommand, RunKind } from '../../shared/run-commands'
import { KIND_INFO, moveBy, reorder } from '../../shared/run-commands'
import { needsAutoLabel } from '../../shared/run-labels'
import { AnchoredPopover, Svg } from './ui-shared'
import { CANCEL_LEVEL, useCancelable } from './cancel-stack'
import { usePreviewPopoverWhile } from './preview-popover'

/** 拖动超过这么多像素才算拖,否则算点击 —— 不设阈值的话轻微抖动会把点击吃掉。 */
const DRAG_SLOP = 4

function IconLock(): React.JSX.Element {
  return (
    <Svg glyph="lock">
      <rect x="3.5" y="7.5" width="9" height="6" rx="1" />
      <path d="M5.5 7.5V5a2.5 2.5 0 0 1 5 0v2.5" />
    </Svg>
  )
}

function IconPin({ on }: { on: boolean }): React.JSX.Element {
  return (
    <Svg glyph="pin" variant={on ? 'on' : undefined}>
      <path
        d="M6 1.5h4l-.5 4 2.5 2.5v1h-9v-1L5.5 5.5z"
        {...(on ? { fill: 'currentColor', stroke: 'none' } : {})}
      />
      <path d="M8 9v5.5" />
    </Svg>
  )
}

interface RowActions {
  onToggle: (id: string, key: 'pinned' | 'hidden', next: boolean) => void
  onMove: (id: string, delta: -1 | 1) => void
  onRename: (id: string, label: string | null) => void
  onSetKind: (id: string, kind: RunKind) => void
  onForget: (id: string) => void
  onRemoveCustom: (id: string) => void
  onRun: (cmd: MergedCommand) => void
}

// ── 自己加一条 ────────────────────────────────────────────────────────────────

/**
 * 自动发现覆盖不到的那些:`./dev.sh up`(带参数)、`cargo run`、一条临时的 ssh。
 *
 * 只收「名字 + 命令 + 子目录」三样。**命令为空就不让加** —— 一颗点了没反应的按钮比没有
 * 这颗按钮更糟。加进来的会带 `origin:'user'`,将来真要做「导出给团队」时只导这一段。
 */
function AddCustom({ onAdd }: { onAdd: (d: { name: string; exec: string; cwdRel: string }) => void }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [exec, setExec] = useState('')
  const [cwdRel, setCwdRel] = useState('')

  // 进取消链,**INLINE 层**:这张小表单开在弹层里,Esc 该先收掉它、再按一次才关弹层。
  // ⚠️ 必须挂在下面那个早返回**之前** —— hooks 不能有条件地调用。
  useCancelable(CANCEL_LEVEL.INLINE, () => {
    if (!open) return false
    setOpen(false)
    return true
  })

  if (!open) {
    return (
      <button type="button" className="runpop__add-open" onClick={() => setOpen(true)}>
        + 自己加一条命令
      </button>
    )
  }
  const submit = (): void => {
    const cmd = exec.trim()
    if (!cmd) return
    onAdd({ name: name.trim() || cmd, exec: cmd, cwdRel: cwdRel.trim() })
    setName('')
    setExec('')
    setCwdRel('')
    setOpen(false)
  }
  return (
    <div className="runpop__add">
      <input
        className="runpop__add-in"
        autoFocus
        placeholder="按钮名(留空就用命令本身)"
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') submit()
          // Escape 走取消链(见上面的 useCancelable)
        }}
      />
      <input
        className="runpop__add-in"
        placeholder="命令,如 ./dev.sh up"
        value={exec}
        onChange={(e) => setExec(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') submit()
          // Escape 走取消链(见上面的 useCancelable)
        }}
      />
      <input
        className="runpop__add-in runpop__add-in--dir"
        placeholder="子目录(可留空)"
        value={cwdRel}
        onChange={(e) => setCwdRel(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') submit()
          // Escape 走取消链(见上面的 useCancelable)
        }}
      />
      <button type="button" className="runpop__add-ok" disabled={!exec.trim()} onClick={submit}>
        加进来
      </button>
      <button type="button" className="runpop__add-x" aria-label="取消" onClick={() => setOpen(false)}>
        ×
      </button>
    </div>
  )
}

// ── 一行的「⋯」菜单 ──────────────────────────────────────────────────────────

function RowMenu({ cmd, act, onClose }: { cmd: MergedCommand; act: RowActions; onClose: () => void }): React.JSX.Element {
  const [confirmForget, setConfirmForget] = useState(false)
  const item = (label: string, fn: () => void, danger = false): React.JSX.Element => (
    <button
      type="button"
      className={`runpop__mi${danger ? ' is-danger' : ''}`}
      onClick={() => {
        fn()
        onClose()
      }}
    >
      {label}
    </button>
  )
  return (
    <div className="runpop__menu" role="menu">
      {cmd.labelLocked
        ? item('恢复自动命名', () => act.onRename(cmd.id, null))
        : item('改名', () => act.onRename(cmd.id, ''))}
      {/* ⚠️ 这儿原先有「设为本项目的预览命令」。I4 删了 —— 现在**每条**长驻命令跑起来
          都会被嗅端口、自动开预览标签,不必也不该再挑一条出来特殊对待。 */}
      <div className="runpop__mi-group" role="group" aria-label="改分类">
        {(Object.keys(KIND_INFO) as RunKind[]).map((k) => (
          <button
            key={k}
            type="button"
            className={`runpop__chip${cmd.kind === k ? ' is-on' : ''}`}
            title={`归到「${KIND_INFO[k].label}」档`}
            onClick={() => {
              act.onSetKind(cmd.id, k)
              onClose()
            }}
          >
            {KIND_INFO[k].label}
          </button>
        ))}
      </div>
      {item(cmd.hidden ? '取消隐藏' : '隐藏', () => act.onToggle(cmd.id, 'hidden', !cmd.hidden))}
      {/* 自己加的可以真删;发现出来的删不掉(下次扫描又回来了),只能隐藏。 */}
      {cmd.source === 'custom' &&
        (confirmForget ? (
          item('确认删除', () => act.onRemoveCustom(cmd.id), true)
        ) : (
          <button type="button" className="runpop__mi is-danger" onClick={() => setConfirmForget(true)}>
            删除这条(你自己加的)
          </button>
        ))}
      {cmd.missing &&
        cmd.source !== 'custom' &&
        (confirmForget ? (
          item('确认移除', () => act.onForget(cmd.id), true)
        ) : (
          <button type="button" className="runpop__mi is-danger" onClick={() => setConfirmForget(true)}>
            移除(它已经不在项目里了)
          </button>
        ))}
    </div>
  )
}

// ── 一行 ──────────────────────────────────────────────────────────────────────

interface RowProps {
  cmd: MergedCommand
  index: number
  total: number
  running: boolean
  act: RowActions
  dragging: boolean
  onDragStart: (id: string, e: React.PointerEvent) => void
}

function Row({ cmd, index, total, running, act, dragging, onDragStart }: RowProps): React.JSX.Element {
  const [menu, setMenu] = useState(false)
  const [editing, setEditing] = useState<string | null>(null)
  const info = KIND_INFO[cmd.kind]

  // 就地改名进取消链(INLINE 层)—— Esc 先撤掉这次改名,再按一次才关掉整个弹层。
  // ⚠️ **每一行都会挂一个**,但只有正在改名那行会返回 true(其余返回 false 让链条往外走)。
  // 这也是 `useCancelable` 一定要接受 false 的理由:同层里可能有几十个注册方,
  // 恒返回 true 的写法会让第一个碰上的把 Esc 吃掉。
  useCancelable(CANCEL_LEVEL.INLINE, () => {
    if (editing === null) return false
    setEditing(null)
    return true
  })

  const commit = (): void => {
    const v = (editing ?? '').trim()
    setEditing(null)
    // 空 = 恢复自动命名(和菜单里那一项同义),不是"起一个空名字"。
    act.onRename(cmd.id, v || null)
  }

  return (
    <div
      className={
        'runpop__row' +
        (cmd.isNew ? ' is-new' : '') +
        (cmd.missing ? ' is-missing' : '') +
        (cmd.hidden ? ' is-hidden' : '') +
        (dragging ? ' is-dragging' : '')
      }
      data-cmd-id={cmd.id}
    >
      <span
        className="runpop__grip"
        title="拖动排序(也可以用 ↑ ↓ 或 Alt+↑ / Alt+↓)"
        aria-hidden="true"
        onPointerDown={(e) => onDragStart(cmd.id, e)}
      >
        ⠿
      </span>
      <span className={`runpop__glyph is-${info.tone}`} aria-hidden="true" title={info.label} />
      <button
        type="button"
        className="runpop__name"
        title={cmd.missing ? '这条命令已经不在项目里了(切分支?)' : `${cmd.exec}${cmd.doc ? `\n${cmd.doc}` : ''}`}
        disabled={cmd.missing}
        onClick={() => act.onRun(cmd)}
        // Alt+↑ / Alt+↓:和 VSCode 的「移动行」同手势,不和列表导航的裸 ↑↓ 撞。
        onKeyDown={(e) => {
          if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return
          e.preventDefault()
          act.onMove(cmd.id, e.key === 'ArrowUp' ? -1 : 1)
        }}
      >
        {editing !== null ? (
          <input
            className="runpop__rename"
            autoFocus
            value={editing}
            placeholder={cmd.label}
            onChange={(e) => setEditing(e.target.value)}
            onBlur={commit}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === 'Enter') commit()
              // Escape 走取消链(见上面的 useCancelable)
            }}
          />
        ) : (
          <>
            <span className="runpop__label">{cmd.label}</span>
            {cmd.labelLocked && (
              <span className="runpop__lock" title="名字是你自己改的 —— 自动命名不会再动它">
                <IconLock />
              </span>
            )}
            {running && <span className="runpop__tag is-live">运行中</span>}
            <span className="runpop__exec">{cmd.cwdRel ? `${cmd.cwdRel}/ ` : ''}{cmd.exec}</span>
          </>
        )}
      </button>
      {/* 不用拖拽也能改顺序 —— 无障碍要它,而 40 多行的列表里"按住拖到顶"本来也最容易失手。 */}
      <button
        type="button"
        className="runpop__act"
        aria-label="上移"
        title="上移"
        disabled={index === 0}
        onClick={() => act.onMove(cmd.id, -1)}
      >
        ↑
      </button>
      <button
        type="button"
        className="runpop__act"
        aria-label="下移"
        title="下移"
        disabled={index === total - 1}
        onClick={() => act.onMove(cmd.id, 1)}
      >
        ↓
      </button>
      <button
        type="button"
        className={`runpop__act runpop__pin${cmd.pinned ? ' is-on' : ''}`}
        aria-pressed={cmd.pinned}
        aria-label={cmd.pinned ? '取消钉住' : '钉到工具条'}
        title={cmd.missing ? '它已经不在项目里了,钉不上条' : cmd.pinned ? '已钉在工具条上。点一下取消' : '钉到工具条上'}
        disabled={cmd.missing}
        onClick={() => act.onToggle(cmd.id, 'pinned', !cmd.pinned)}
      >
        <IconPin on={cmd.pinned} />
      </button>
      <div className="runpop__menuwrap">
        <button
          type="button"
          className="runpop__act"
          aria-label="更多"
          aria-expanded={menu}
          title="改名 / 改分类 / 隐藏"
          onClick={() => setMenu((v) => !v)}
        >
          ⋯
        </button>
        {menu && (
          <RowMenu
            cmd={cmd}
            act={{ ...act, onRename: (id, label) => (label === '' ? setEditing(cmd.label) : act.onRename(id, label)) }}
            onClose={() => setMenu(false)}
          />
        )}
      </div>
    </div>
  )
}

// ── 浮层 ──────────────────────────────────────────────────────────────────────

export interface RunPopoverProps {
  anchor: HTMLElement
  list: MergedCommand[]
  projectId: string
  running: ReadonlySet<string>
  onClose: () => void
  onChanged: (list: MergedCommand[]) => void
  onBusy: (busy: boolean) => void
  onRun: (cmd: MergedCommand) => void
  onRescan: () => void
}

export function RunPopover({
  anchor,
  list,
  projectId,
  running,
  onClose,
  onChanged,
  onBusy,
  onRun,
  onRescan
}: RunPopoverProps): React.JSX.Element {
  // ★ 原生预览让位。和 AnchoredPopover 焊在一起,见文件头。
  usePreviewPopoverWhile(true)

  const bodyRef = useRef<HTMLDivElement | null>(null)
  const [dragId, setDragId] = useState<string | null>(null)
  const [dropAt, setDropAt] = useState<number | null>(null)
  const [naming, setNaming] = useState(false)

  const visible = useMemo(() => list.map((c) => c.id), [list])
  /** 还剩几条名字是"能看懂但读着生硬"的(词表里有词没命中)。判据和 main 那边同一个纯函数。 */
  const needsNaming = useMemo(
    () => list.filter((c) => !c.missing && !c.labelLocked && needsAutoLabel(c)).length,
    [list]
  )

  const write = useCallback(
    async (p: Promise<MergedCommand[]>): Promise<void> => {
      onBusy(true)
      try {
        onChanged(await p)
      } finally {
        onBusy(false)
      }
    },
    [onBusy, onChanged]
  )

  const applyOrder = useCallback(
    (next: string[]): void => {
      void write(window.api.run.setOrder(next, projectId))
    },
    [projectId, write]
  )

  const act: RowActions = {
    onToggle: (id, key, next) => void write(window.api.run.setOverride(id, { [key]: next || null }, projectId)),
    onMove: (id, delta) => applyOrder(moveBy(visible, id, delta)),
    onRename: (id, label) => void write(window.api.run.setOverride(id, { label }, projectId)),
    onSetKind: (id, kind) => void write(window.api.run.setOverride(id, { kind }, projectId)),
    onForget: (id) => void write(window.api.run.forget(id, projectId)),
    onRemoveCustom: (id) => void write(window.api.run.removeCustom(id, projectId)),
    onRun
  }

  // ── 拖拽 ────────────────────────────────────────────────────────────────────
  //
  // 只画一条 1px 插入线,**不动真实 DOM**:重排会让元素跑到指针底下 → 触发新的 over →
  // 再重排,整个列表会抖起来。
  const dragState = useRef<{ id: string; startY: number; rows: { id: string; mid: number }[]; armed: boolean } | null>(
    null
  )

  const onDragStart = (id: string, e: React.PointerEvent): void => {
    const host = bodyRef.current
    if (!host) return
    e.preventDefault()
    // 不捕获的话,指针一移出列表就收不到事件,松手时状态卡死。
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    // 量一次就够,拖动过程中不再量(DOM 本来就不动)。
    const rows = [...host.querySelectorAll<HTMLElement>('[data-cmd-id]')].map((el) => {
      const r = el.getBoundingClientRect()
      return { id: el.dataset.cmdId ?? '', mid: r.top + r.height / 2 }
    })
    dragState.current = { id, startY: e.clientY, rows, armed: false }
    setDragId(id)
  }

  useEffect(() => {
    if (!dragId) return
    const onMove = (e: PointerEvent): void => {
      const st = dragState.current
      if (!st) return
      if (!st.armed) {
        if (Math.abs(e.clientY - st.startY) < DRAG_SLOP) return // 还算点击,不算拖
        st.armed = true
      }
      let at = st.rows.length
      for (let i = 0; i < st.rows.length; i += 1) {
        if (e.clientY < st.rows[i].mid) {
          at = i
          break
        }
      }
      setDropAt(at)
    }
    const onUp = (): void => {
      const st = dragState.current
      dragState.current = null
      setDragId(null)
      const at = dropAt
      setDropAt(null)
      if (st?.armed && at !== null) applyOrder(reorder(visible, st.id, at))
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [dragId, dropAt, visible, applyOrder])

  const missingCount = list.filter((c) => c.missing).length

  return (
    <AnchoredPopover anchor={anchor} onClose={onClose} className="runpop" align="right">
      <div className="runpop__head">
        <span className="runpop__title">这个项目的命令</span>
        {/* 第 3 级:**点一下才跑**,不是自动的 —— 自动改名意味着某天你会发现按钮悄悄换了词。
            只问 1/2/4 级都给不出好名字的那几条,结果缓存,而且永远压在你手改的名字之下。 */}
        {needsNaming > 0 && (
          <button
            type="button"
            className="runpop__rescan"
            title={`用 AI 给还没有中文名的 ${needsNaming} 条起个名(只跑一次,结果会记住;你手改过的不会被碰)`}
            disabled={naming}
            onClick={async () => {
              setNaming(true)
              try {
                onChanged(await window.api.run.autoName(projectId))
              } finally {
                setNaming(false)
              }
            }}
          >
            {naming ? '起名中…' : `AI 补名 ${needsNaming}`}
          </button>
        )}
        <button type="button" className="runpop__rescan" title="忽略缓存,重新扫一遍项目" onClick={onRescan}>
          重新扫描
        </button>
      </div>
      <div className="runpop__body" ref={bodyRef}>
        {list.length === 0 && <p className="runpop__none">没找到 Makefile / package.json / justfile 里的命令。</p>}
        {list.map((c, i) => (
          <div key={c.id} className="runpop__slot">
            {dropAt === i && <div className="runpop__insert" aria-hidden="true" />}
            <Row
              cmd={c}
              index={i}
              total={list.length}
              running={running.has(c.id)}
              act={act}
              dragging={dragId === c.id}
              onDragStart={onDragStart}
            />
          </div>
        ))}
        {dropAt === list.length && <div className="runpop__insert" aria-hidden="true" />}
        <AddCustom
          onAdd={(d) =>
            void (async () => {
              onBusy(true)
              try {
                const r = await window.api.run.addCustom({ ...d, doc: '' }, projectId)
                if (r) onChanged(r.list)
              } finally {
                onBusy(false)
              }
            })()
          }
        />
      </div>
      <p className="runpop__foot">
        名字优先用你在 Makefile 里写的 <code>##</code> 说明;改过名的会锁住,自动命名不再动它。
        {missingCount > 0 && ` · ${missingCount} 条已不在项目里(灰的)`}
      </p>
    </AnchoredPopover>
  )
}
