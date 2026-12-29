// 集成卡的扩块集(方案 §4.5.1):section / progress / image / list / tags / drop,以及 note 的行内片段。
// integrations.tsx 的 IntegDialogView 按 kind 分到这里(field 也在这儿,它的变体多)。和那边一样:只认 shared/integrations.ts 的形状,
// 不认任何一家集成;插件交来的东西主进程已经按白名单重建过(plugins/integ-sanitize.ts)。
// 按钮也在这儿(IntegBtn):卡上和提示条共用一份,确认和倒计时不会只在其中一处生效。

import { useEffect, useRef, useState } from 'react'
import type { IntegBlock, IntegButton, IntegDroppedFile, IntegTextPart, IntegTone } from '../../shared/integrations'
import { message } from './echo'
import { clock, secondsLeft } from './integ-values'
import { integAnchorId } from './settings-table'

type B<K extends IntegBlock['kind']> = Extract<IntegBlock, { kind: K }>
/** 卡上发一个动作(带全部表单值)。 */
export type Act = (actionId: string, input?: Record<string, unknown>) => void
/** 画一颗按钮;list 项上的按钮带 itemId(合进它的 input)。 */
export type RenderButton = (b: IntegButton, extra?: { itemId: string }) => React.JSX.Element

const toneCls = (t?: IntegTone): string => (t ? ` integ-tone--${t}` : '')

/** 离 `enableAt` 还有几秒,自己一秒一跳;到点停。 */
function useSecondsLeft(enableAt: number | undefined): number {
  const [, bump] = useState(0)
  const left = secondsLeft(enableAt, Date.now())
  useEffect(() => {
    if (enableAt === undefined || left === 0) return
    // 对齐到下一个整秒,不是「再过 1000ms」—— 后者会慢慢漂,偶尔一次跳两秒。
    const t = setTimeout(() => bump((x) => x + 1), Math.max(16, enableAt - Date.now() - (left - 1) * 1000))
    return () => clearTimeout(t)
  })
  return left
}

/**
 * 集成的一颗按钮。卡上、提示条都画它:`confirm`(先展开确认)和 `enableAt`(到点才能按)在这一处认。
 * `fire` 只在真该发的时候调;展开着哪一颗由外面拿着(回车提交也要能把它展开)。
 */
export function IntegBtn({
  b,
  className,
  locked = false,
  running = false,
  confirming,
  setConfirming,
  fire
}: {
  b: IntegButton
  className: string
  /** 卡忙着 / 自己那趟还没回来:画成按不动,按了不算。 */
  locked?: boolean
  running?: boolean
  confirming: boolean
  setConfirming: (on: boolean) => void
  fire: () => void
}): React.JSX.Element {
  const self = useRef<HTMLButtonElement>(null)
  const left = useSecondsLeft(b.enableAt)
  // 按下那一刻再看一次表:画面上的秒数可能还没来得及跳。
  const blocked = (): boolean => locked || b.disabled === true || secondsLeft(b.enableAt, Date.now()) > 0
  const off = locked || left > 0
  return (
    <>
      <button
        ref={self}
        type="button"
        className={className}
        // 忙的时候**不用 disabled**:正拿着焦点的按钮一变 disabled,Chromium 就把焦点挪走(掉到 body,
        // 再被所在那一层兜底接走),接着弹出的模态记下的「来处」就错了,收起时还不回这颗按钮。
        disabled={b.disabled}
        aria-disabled={off || undefined}
        {...(running ? { 'aria-busy': true } : {})}
        {...(b.confirm ? { 'aria-expanded': confirming } : {})}
        {...(b.active !== undefined ? { 'aria-pressed': b.active } : {})}
        {...(b.title ? { title: b.title } : {})}
        onClick={() => {
          if (blocked()) return
          if (b.confirm) setConfirming(!confirming)
          else fire()
        }}
      >
        {b.label}
        {left > 0 && <span className="integ-wait">{clock(left)}</span>}
      </button>
      {b.confirm && confirming && (
        <span className="integ-confirm" role="group" aria-label={b.confirm.text}>
          <span className="integ-confirm__t">{b.confirm.text}</span>
          <button
            type="button"
            className={`btn btn--sm${b.tone === 'danger' ? ' btn--danger' : ''}`}
            aria-disabled={off || undefined}
            onClick={() => {
              if (blocked()) return
              // 这颗马上要没了,焦点先还给原来那颗(同上面 disabled 那条,别让它掉到 body)。
              self.current?.focus()
              setConfirming(false)
              fire()
            }}
          >
            {b.confirm.label}
          </button>
          <button
            type="button"
            className="btn btn--sm btn--ghost"
            onClick={() => {
              self.current?.focus()
              setConfirming(false)
            }}
          >
            先不
          </button>
        </span>
      )}
    </>
  )
}

/** drop 块没写 maxBytes 时,内联(没有路径)的文件上限。和主进程 INTEG_LIMITS.dropBytes[0] 一致。 */
export const DROP_DEFAULT_MAX_BYTES = 5 * 1024 * 1024

export function NoteParts({ parts }: { parts: IntegTextPart[] }): React.JSX.Element {
  return (
    <>
      {parts.map((p, j) => {
        const t = p.code ? <code key={j}>{p.text}</code> : <span key={j}>{p.text}</span>
        return p.strong ? <strong key={j}>{t}</strong> : t
      })}
    </>
  )
}

/** 改一个表单值;`refresh` = 改完回主进程重算整张卡。 */
export type SetValue = (name: string, val: string | boolean, refresh?: boolean) => void

export function FieldBlock({ b, v, busy, set, act, submit }: { b: B<'field'>; v: string | boolean | undefined; busy: boolean; set: SetValue; act: Act; /** 回车提交(`submitOnEnter`)。 */ submit: (actionId: string) => void }): React.JSX.Element {
  if (b.type === 'checkbox')
    return (
      <label className={`integ-field integ-field--check${b.inline ? ' is-inline' : ''}`}>
        <input type="checkbox" checked={v === true} disabled={busy || b.disabled} onChange={(e) => set(b.name, e.target.checked, b.refresh)} />
        <span>{b.label}</span>
        {b.hint && <span className="integ-sub">{b.hint}</span>}
      </label>
    )
  const enter = b.submitOnEnter
  return (
    <label className="integ-field">
      <span className="integ-field__k">{b.label}</span>
      {b.type === 'select' ? (
        <select
          className="settings__input integ-input"
          value={typeof v === 'string' ? v : ''}
          disabled={busy || b.disabled}
          onChange={(e) => set(b.name, e.target.value, b.refresh)}
        >
          {(b.options ?? []).map((o) => (
            <option key={o.value} value={o.value} disabled={o.disabled}>
              {o.label}
            </option>
          ))}
        </select>
      ) : (
        <span className="integ-field__in">
          <input
            className="settings__input integ-input"
            type={b.type === 'date' ? 'date' : b.type === 'number' ? 'number' : 'text'}
            value={typeof v === 'string' ? v : ''}
            disabled={b.disabled}
            {...(b.placeholder ? { placeholder: b.placeholder } : {})}
            {...(b.min !== undefined ? { min: b.min } : {})}
            {...(b.max !== undefined ? { max: b.max } : {})}
            onChange={(e) => set(b.name, e.target.value)}
            // 文本框改完(失焦)才回主进程重算 —— 每敲一个字都整张卡重画,光标会跳。
            onBlur={() => {
              if (b.refresh) act('dialog.refresh')
            }}
            {...(enter
              ? {
                  onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => {
                    // 输入法选字时的回车是上屏,不是提交。
                    if (e.key !== 'Enter' || e.nativeEvent.isComposing || busy) return
                    e.preventDefault()
                    submit(enter)
                  }
                }
              : {})}
          />
          {b.unit && <span className="integ-field__unit">{b.unit}</span>}
        </span>
      )}
      {b.hint && <span className="integ-sub integ-field__hint">{b.hint}</span>}
    </label>
  )
}

/** 相邻的 inline 勾选框排成一行(包一层 .integ-inline),其余块照画。 */
export function groupInline(blocks: IntegBlock[], render: (b: IntegBlock, i: number) => React.ReactNode): React.ReactNode[] {
  const body: React.ReactNode[] = []
  let row: React.ReactNode[] = []
  const flush = (key: string): void => {
    if (row.length)
      body.push(
        <div key={key} className="integ-inline">
          {row}
        </div>
      )
    row = []
  }
  blocks.forEach((b, i) => {
    if (b.kind === 'field' && b.type === 'checkbox' && b.inline) {
      row.push(render(b, i))
      return
    }
    flush(`inline:${i}`)
    body.push(render(b, i))
  })
  flush('inline:end')
  return body
}

export function SectionBlock({ b, integrationId }: { b: B<'section'>; integrationId: string }): React.JSX.Element {
  return (
    <h4 className="integ-section" {...(b.anchor ? { id: integAnchorId(integrationId, b.anchor) } : {})}>
      <span>{b.title}</span>
      {b.pill && <span className={`integ-pill${toneCls(b.pill.tone)}`}>{b.pill.text}</span>}
    </h4>
  )
}

export function ProgressBlock({ b }: { b: B<'progress'> }): React.JSX.Element {
  const pct = b.ratio === undefined ? undefined : Math.round(b.ratio * 100)
  return (
    <div className="integ-progress">
      <div
        className={`integ-progress__bar${pct === undefined ? ' is-indet' : ''}`}
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        {...(pct === undefined ? {} : { 'aria-valuenow': pct })}
        {...(b.text ? { 'aria-valuetext': b.text } : {})}
      >
        <span style={pct === undefined ? undefined : { width: `${pct}%` }} />
      </div>
      {b.text && <span className="integ-progress__t">{b.text}</span>}
      {b.steps && (
        <ol className="integ-steps">
          {b.steps.map((s, j) => (
            <li key={j} className={`integ-step is-${s.state}`} {...(s.state === 'now' ? { 'aria-current': 'step' as const } : {})}>
              {s.label}
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

export function ImageBlock({ b }: { b: B<'image'> }): React.JSX.Element {
  return (
    <figure className="integ-image">
      <img src={b.src} alt={b.alt} />
      {b.caption && <figcaption className="integ-sub">{b.caption}</figcaption>}
    </figure>
  )
}

export function ListBlock({ b, button }: { b: B<'list'>; button: RenderButton }): React.JSX.Element {
  if (b.items.length === 0) return <p className="integ-note integ-tone--muted">{b.empty ?? '还没有'}</p>
  return (
    <ul className="integ-list">
      {b.items.map((it) => (
        <li key={it.id} className="integ-list__i">
          <div className="integ-list__main">
            <span className="integ-list__t">{it.title}</span>
            {it.badge && <span className={`integ-pill${toneCls(it.badge.tone)}`}>{it.badge.text}</span>}
            {it.sub && <span className="integ-sub">{it.sub}</span>}
            {it.note && <div className="integ-list__note">{it.note}</div>}
          </div>
          {it.buttons && it.buttons.length > 0 && <div className="integ-acts">{it.buttons.map((x) => button(x, { itemId: it.id }))}</div>}
        </li>
      ))}
    </ul>
  )
}

export const TAGS_ADD = 'tags.add'
export const TAGS_REMOVE = 'tags.remove'

export function TagsBlock({ b, busy, act }: { b: B<'tags'>; busy: boolean; act: Act }): React.JSX.Element {
  const [draft, setDraft] = useState('')
  const full = b.max !== undefined && b.items.length >= b.max
  const add = (): void => {
    const v = draft.trim()
    if (!v || busy) return
    if (b.items.some((t) => t.value === v)) {
      setDraft('')
      return
    }
    setDraft('')
    act(TAGS_ADD, { name: b.name, value: v })
  }
  return (
    <div className="integ-tags">
      {b.items.map((t) => (
        <span key={t.value} className="integ-tag">
          <span>{t.value}</span>
          {t.badge && <span className={`integ-pill${toneCls(t.badge.tone)}`}>{t.badge.text}</span>}
          <button
            type="button"
            className="integ-x integ-tag__x"
            aria-label={`去掉 ${t.value}`}
            aria-disabled={busy || undefined}
            onClick={() => {
              if (!busy) act(TAGS_REMOVE, { name: b.name, value: t.value })
            }}
          >
            ×
          </button>
        </span>
      ))}
      {!full && (
        <input
          className="settings__input integ-input integ-tags__in"
          value={draft}
          {...(b.placeholder ? { placeholder: b.placeholder } : {})}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            // 输入法选字时的回车不算(中文输入下按回车是上屏,不是提交)。
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault()
              add()
            }
          }}
        />
      )}
    </div>
  )
}

/** `accept` 里的一条认不认这个文件:扩展名比文件名尾巴,MIME 比 type(`image/*` 比前缀)。空表 = 都收。 */
export function accepts(accept: string[], f: { name: string; type: string }): boolean {
  if (accept.length === 0) return true
  const name = f.name.toLowerCase()
  return accept.some((a) => {
    if (a.startsWith('.')) return name.endsWith(a.toLowerCase())
    if (a.endsWith('/*')) return f.type.startsWith(a.slice(0, -1))
    return f.type === a
  })
}

function base64Of(f: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''))
    r.onerror = () => reject(r.error ?? new Error('读不出来'))
    r.readAsDataURL(f)
  })
}

const mb = (n: number): string => `${Math.round((n / 1024 / 1024) * 10) / 10}MB`

/**
 * 文件交给插件:落了盘的给路径(大文件不过 IPC),没路径的(粘贴、从网页拖来)读成 base64,受 maxBytes 限。
 * 认不出类型 / 太大 → 一句话说清楚,一个都不发(不悄悄只发一部分)。
 */
export async function collectFiles(b: B<'drop'>, files: File[], pathFor: (f: File) => string): Promise<IntegDroppedFile[] | string> {
  if (files.length === 0) return '没拿到文件'
  const bad = files.find((f) => !accepts(b.accept, f))
  if (bad) return `「${bad.name}」不是这里收的类型(只收 ${b.accept.join(' / ')})`
  const max = b.maxBytes ?? DROP_DEFAULT_MAX_BYTES
  const out: IntegDroppedFile[] = []
  for (const f of files) {
    const path = pathFor(f)
    if (path) {
      out.push({ name: f.name, size: f.size, type: f.type, path })
      continue
    }
    if (f.size > max) return `「${f.name}」${mb(f.size)},超过这里的上限 ${mb(max)}`
    out.push({ name: f.name, size: f.size, type: f.type, data: await base64Of(f) })
  }
  return out
}

export function DropBlock({ b, busy, act }: { b: B<'drop'>; busy: boolean; act: Act }): React.JSX.Element {
  const [over, setOver] = useState(false)
  const pick = useRef<HTMLInputElement>(null)
  const take = async (files: File[]): Promise<void> => {
    if (busy) return
    const pathFor = (f: File): string => window.api.files?.pathFor?.(f) ?? ''
    const r = await collectFiles(b, files, pathFor)
    if (typeof r === 'string') message(r)
    else act(b.action, { files: r })
  }
  return (
    <div
      className={`integ-drop${over ? ' is-over' : ''}`}
      tabIndex={0}
      role="button"
      aria-label={b.label}
      aria-disabled={busy || undefined}
      onClick={() => pick.current?.click()}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          pick.current?.click()
        }
      }}
      onDragOver={(e) => {
        e.preventDefault()
        setOver(true)
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault()
        setOver(false)
        void take([...e.dataTransfer.files])
      }}
      {...(b.paste
        ? {
            onPaste: (e: React.ClipboardEvent) => {
              const files = [...e.clipboardData.files]
              if (files.length === 0) return
              e.preventDefault()
              void take(files)
            }
          }
        : {})}
    >
      <span className="integ-drop__l">{b.label}</span>
      {b.hint && <span className="integ-sub">{b.hint}</span>}
      <input
        ref={pick}
        type="file"
        hidden
        {...(b.accept.length ? { accept: b.accept.join(',') } : {})}
        onChange={(e) => {
          const files = [...(e.target.files ?? [])]
          e.target.value = ''
          void take(files)
        }}
      />
    </div>
  )
}
