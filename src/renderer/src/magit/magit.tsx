// magit 那一层的 React 外壳:建 Host、接键盘与焦点、把窗口摆出来。规则都在 host.ts。
import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { GitCommand } from '../../../shared/store'
import { keyName } from '../../../shared/magit/keys'
import { shouldSwallowAltGlyph } from '../alt-glyph-guard'
import { CANCEL_LEVEL, useCancelable } from '../cancel-stack'
import { message } from '../echo'
import { emacsCommandFor, runEmacsInField } from '../emacs-keys'
import { SCROLL_OTHER_EVENT, type ScrollOther } from '../emacs-scroll'
import { copyText } from '../kill-ring'
import { readString } from '../minibuffer'
import { kbRef } from '../ui-shared'
import { useProjectGit, useProjectId } from '../editor/project-scope'
import { BufferView, ModeLine } from './buffer-view'
import { CommitEditor } from './commit-editor'
import { Host } from './host'
import type { Deps } from './model'
import { Transient } from './transient'

const Compare = lazy(() => import('./compare').then((m) => ({ default: m.Compare })))

/**
 * 应用别处「打开 magit 并做某事」的入口 → magit 命令。
 *
 * ⚠️ `git-stage`(⌥M g s)只到状态页为止,和 Spacemacs 的 `SPC g s` 一样 —— 命令 id 里那个 stage 只是个
 *   历史名字(改 id 会丢掉用户存下的键位)。真去暂存的入口是 `git-stage-files`(⌥M g S,Spacemacs 的
 *   `SPC g S`):它先问暂存哪些文件。
 */
const ENTRY: Record<GitCommand, string> = {
  'git-stage': 'magit-status-quick', 'git-stage-files': 'magit-stage-files', 'git-commit': 'magit-commit', 'git-push': 'magit-push', 'git-pull': 'magit-pull', 'git-fetch': 'magit-fetch', 'git-branch': 'magit-branch'
}
const KEY = 'selena:magit:'

export interface MagitProps {
  /** 外面动了文件或 .git 就加一。 */
  refreshKey: number
  onOpenFile(projectRelPath: string, line?: number): void
  onQuit(): void
  /** 已经开着时别处递进来的:七条入口命令之一,或一张菜单的 magit 原名。 */
  cmdRef: { current: ((command: string) => void) | null }
  pendingCommand: { current: GitCommand | null }
  /** 菜单的 magit 原名(`magit-commit` …)。 */
  pendingMenu: { current: string | null }
}

type Live = Pick<MagitProps, 'onOpenFile' | 'onQuit'> & { git: ReturnType<typeof useProjectGit> }
/** 每个项目一份,这一层收起来也留着:再打开时光标、折叠、开着的几屏都在原处。 */
const hosts = new Map<string, { host: Host; live: { current: Live } }>()

function hostFor(pid: string, now: Live): { host: Host; live: { current: Live } } {
  const had = hosts.get(pid)
  if (had) return had
  const live = { current: now }
  const deps: Deps = {
    ask: (a, at) => live.current.git.magit(a, at),
    readString,
    openFile: (p, line) => live.current.onOpenFile(p, line),
    quit: () => live.current.onQuit(),
    copy: (t) => copyText(t),
    browse: (u) => void window.api.browser.openExternal(u),
    message,
    walk: (s, ask) => window.api.shortcuts.walkLeader(s, ask),
    home: () => window.api.fs.homeDir(pid),
    load: (k) => { try { return JSON.parse(localStorage.getItem(KEY + (k === 'messages' ? `${pid}:${k}` : k)) ?? 'null') } catch { return null } },
    save: (k, v) => {
      const key = KEY + (k === 'messages' ? `${pid}:${k}` : k)
      try { if (v === null) localStorage.removeItem(key); else localStorage.setItem(key, JSON.stringify(v)) } catch { /* 存不下就只在这次会话里有效 */ }
    }
  }
  const made = { host: new Host(deps), live }
  made.host.loadLevels()
  hosts.set(pid, made)
  return made
}

export function Magit({ refreshKey, onOpenFile, onQuit, cmdRef, pendingCommand, pendingMenu }: MagitProps): React.JSX.Element {
  const git = useProjectGit(), pid = useProjectId()
  const { host, live } = hostFor(pid, { git, onOpenFile, onQuit })
  live.current = { git, onOpenFile, onQuit }
  const version = useSyncExternalStore(host.subscribe, () => host.version)
  const root = useRef<HTMLDivElement>(null), probe = useRef<HTMLSpanElement>(null)
  const [focused, setFocused] = useState(true)

  useEffect(() => {
    const el = root.current!
    // 抢两次:这一层常从会把焦点抢回去的地方(xterm / Monaco)叫出来。
    const take = (): void => { if (!el.contains(document.activeElement)) el.focus({ preventScroll: true }) }
    take()
    const raf = requestAnimationFrame(take)
    const fit = (): void => host.measure(el.clientWidth, el.clientHeight, (probe.current?.getBoundingClientRect().width ?? 80) / 10)
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    // 头一回开,start 自己就停在状态页;以前开过的,原来那几屏还在原处,要状态页就得明说。
    const cmd = pendingCommand.current
    const first = pendingMenu.current ?? (cmd && (cmd !== 'git-stage' || host.panes.length) ? ENTRY[cmd] : null)
    pendingMenu.current = pendingCommand.current = null
    const up = host.start(first)
    const run = (c: string): void => { do host.cancel(); while (host.menu); host.invoke(ENTRY[c as GitCommand] ?? c, null) }
    // 第一屏还没读回来(仓库在虚拟机里、或者连按两遍)时还没有窗口可以执行命令,等它起来再做。
    cmdRef.current = (c) => { if (host.panes.length) run(c); else void up.then(() => { if (el.isConnected) run(c) }); el.focus({ preventScroll: true }) }
    return () => { cancelAnimationFrame(raf); ro.disconnect(); cmdRef.current = null; host.detach() }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在挂载时跑一次
  }, [host])
  const seen = useRef(refreshKey)
  useEffect(() => { if (seen.current !== refreshKey) { seen.current = refreshKey; host.external() } }, [host, refreshKey])
  useCancelable(CANCEL_LEVEL.OVERLAY, () => host.cancel())
  // ⌃⌥V 是整个应用的键,按下去先到 emacs-scroll.ts 的 scrollOther;在这一层里「另一侧」是 magit 的另一扇窗口,
  // 当成它自己的那一记送进来 —— 前面按过的 ⌃U、开着的菜单都由它自己接。
  useEffect(() => {
    const el = root.current!
    const on = (e: Event): void => { e.preventDefault(); host.key((e as CustomEvent<ScrollOther>).detail.dir > 0 ? 'C-M-v' : 'C-M-S-v') }
    el.addEventListener(SCROLL_OTHER_EVENT, on)
    return () => el.removeEventListener(SCROLL_OTHER_EVENT, on)
  }, [host])
  // 编辑框 / 搜索框收起后,键盘要回到这一层上。框已经卸掉了,这时焦点多半落在 body。
  const kind = host.panes[host.sel]?.buf.kind, searching = !!host.search
  useEffect(() => {
    const el = root.current, now = document.activeElement
    if (el && kind !== 'edit' && !searching && (!now || now === document.body || el.contains(now))) el.focus({ preventScroll: true })
  }, [kind, searching])

  const onKeyDown = (e: React.KeyboardEvent): void => {
    const n = e.nativeEvent
    // 物理 Escape 走全局取消链;组字中的键归输入法。
    if (n.isComposing || e.key === 'Escape') return
    const k = keyName(n)
    if (!k) return
    if (host.key(k)) { e.preventDefault(); e.stopPropagation(); return }
    const el = e.target
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
      const cmd = emacsCommandFor(n, el instanceof HTMLInputElement ? 'minibuffer' : 'scratch')
      if (cmd && runEmacsInField(cmd, el)) { e.preventDefault(); e.stopPropagation(); return }
      if (shouldSwallowAltGlyph(n, kbRef.current)) e.preventDefault()
    }
  }

  const m = host.menu, s = host.search, q = host.question
  return (
    <div className="magit" ref={root} data-focus-region="magit" tabIndex={-1} onKeyDown={onKeyDown}
      onFocus={() => setFocused(true)} onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false) }}>
      <span className="mg-probe" ref={probe} aria-hidden="true">0000000000</span>
      <div className={`mg-panes mg-panes--${host.split}`}>
        {host.panes.map((p, i) => p.buf.kind === 'edit'
          ? <CommitEditor key={`${p.id}:${p.buf.n}`} host={host} pane={p} i={i} focused={focused} version={version} />
          : p.buf.pair
            ? <div className={`mg-pane mg-pane--compare${i === host.sel ? ' is-on' : ''}`} key={`${p.id}:${p.buf.n}`} data-title={p.buf.title}><Suspense fallback={null}><Compare host={host} pane={p} /></Suspense><ModeLine host={host} pane={p} on={i === host.sel} /></div>
            : <BufferView key={p.id} host={host} pane={p} i={i} focused={focused} version={version} />)}
      </div>
      {m && <Transient host={host} m={m} version={version} />}
      <div className="mg-echo" aria-live="polite">
        {q ? <>{q.prompt}<span className="mg-cur"> </span></>
          : s ? <SearchLine host={host} />
            : m ? (m.seq ? `${m.seq}-` : m.help ? 'Describe which key?' : m.leveling ? 'Set level for which suffix?' : m.arg !== null ? `Prefix argument: ${m.arg}` : '')
              : host.describing ? `Describe key: ${host.seq ? `${host.seq}-` : ''}`
                : host.seq ? `${host.seq}-` : host.arg ? `${host.arg.us ? Array(Math.max(1, host.arg.us)).fill('C-u').join(' ') : 'C-u'}${host.arg.n !== null ? ` ${host.arg.n}` : ''}-` : ''}
      </div>
    </div>
  )
}

function SearchLine({ host }: { host: Host }): React.JSX.Element {
  const s = host.search!, ref = useRef<HTMLInputElement>(null)
  useEffect(() => { ref.current?.focus({ preventScroll: true }) }, [])
  return (
    <label className={s.fail ? 'is-fail' : undefined}>
      {`${s.fail ? 'Failing ' : ''}${s.wrap ? 'wrapped ' : ''}I-search${s.dir < 0 ? ' backward' : ''}: `.replace(/^(\w)/, (c) => c.toUpperCase())}
      <input ref={ref} value={s.q} spellCheck={false} aria-label="I-search" onChange={(e) => host.searchType(e.target.value)} onBlur={() => { if (host.search === s) host.searchEnd() }} />
    </label>
  )
}
