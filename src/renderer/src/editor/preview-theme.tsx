// 预览配色:设置里的**默认档** + 单个文件在工具栏上手动钉的**覆盖档**(2026-10-28)。
//
// 用户原话:「当前的 md、html 的预览渲染是在设置中配置的主题,我希望可以将主题切换放在工具栏上,
// 可以方便地切跟随主题、html 原生样式等等」;追问后定下的两条:**默认使用设置中配置的,可以手动
// 触发切换**;切换**只对当前这个文件**。
//
// ── 两层,谁说了算 ───────────────────────────────────────────────────────────────
//   · 默认档 = 设置 → 外观里那两项(`PersistedState.previewTheme` / `mdPreviewTheme`),App 持有,
//     经 `setPreviewThemeDefaults` 发布到这里。
//   · 覆盖档 = 渲染层 localStorage,按项目一把键(`editorPreviewThemeKey`),里面是
//     `{ 相对路径: 档位 }`。没有这一条 = 跟随默认档。**选了一个和默认档同值的档也算覆盖** ——
//     那是人明确说了"这个文件就要这样",之后改默认档不该把它带走。
//   不写进 PersistedState:那份状态走主进程落盘、主进程还要做白名单,而这张表是纯视图偏好、
//   按文件攒、量会长 —— 同 `editorExpandedKey` 那几把是一类东西。
//
// ── 落到哪儿 ─────────────────────────────────────────────────────────────────────
//   **不再盖在 `:root` 上**(那是 2026-09-16 那版的做法,一个全局属性没法让两块面板各看各的)。
//   调用点把 `effective` 盖到**这块预览自己的容器**上:html 是 `.editor__htmlzoom` 的
//   `data-preview-theme`,md 是 `.editor__mdzoom` 的 `data-md-theme`。styles.css 里对应的那几段
//   都按"祖先上的属性"写,所以同时开着的两份文件可以一份浅一份深。
//
// ⚠️ 两块面板(「代码」tab 的 EditorPane、右侧文件标签的 FilePreviewPane)可能**同时开着同一个
//    文件**。覆盖表是模块级的一份 + 订阅,一处改了另一处同一帧跟上,不会两边各说各的。

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { MdPreviewMode, PreviewColorMode } from '../../../shared/store'
import { editorPreviewThemeKey } from '../editor-local-keys'
import { IconContrastGlyph } from '../glyphs'
import { AnchoredPopover, menuNavKeyDown, type PopoverCloseReason } from '../ui-shared'

export type PreviewThemeKind = 'html' | 'markdown'
type ModeOf<K extends PreviewThemeKind> = K extends 'html' ? PreviewColorMode : MdPreviewMode

export interface PreviewModeOption<M extends string> {
  id: M
  name: string
  /** 菜单里那一行的小字。设置页用的是自己那段长说明,不读这个。 */
  desc: string
}

/** html 预览的五档。'auto' 这一档**不是**「跟随系统」—— iframe 的 color-scheme 继承自 `:root`,
 *  所以它实际上跟的是当前皮肤的明暗(见 PersistedState.previewTheme 的头注)。标签必须照实写,
 *  不然选了「跟随系统」却在浅色系统下看到深色文档,只会像个 bug。「跟随系统」那件事是 'native'。 */
export const HTML_PREVIEW_MODES: ReadonlyArray<PreviewModeOption<PreviewColorMode>> = [
  { id: 'auto', name: '跟随皮肤', desc: '深浅跟着 Selena 当前的皮走(深色皮下,会自动切深浅的网页也变深色)' },
  { id: 'native', name: '原生', desc: '和在浏览器里直接打开一样:深浅跟系统走,不叠任何染色' },
  { id: 'light', name: '浅色', desc: '按浅色打开,不论皮肤和系统' },
  { id: 'dark', name: '深色', desc: '按深色打开,不论皮肤和系统' },
  { id: 'skin', name: '皮肤配色', desc: '在深浅之外再洗一层皮肤色调(图片、高亮块对比度会被压低)' }
]

/** md 预览的三档。'skin' 是原有行为:逐元素按皮肤 token 着色。 */
export const MD_PREVIEW_MODES: ReadonlyArray<PreviewModeOption<MdPreviewMode>> = [
  { id: 'skin', name: '跟随皮肤', desc: '正文、代码块、图都按当前皮肤的颜色画' },
  { id: 'light', name: '浅色纸面', desc: '白纸黑字(GitHub 浅色),不论皮肤' },
  { id: 'dark', name: '深色', desc: 'GitHub 深色,不论皮肤' }
]

function optionsOf<K extends PreviewThemeKind>(kind: K): ReadonlyArray<PreviewModeOption<ModeOf<K>>> {
  return (kind === 'html' ? HTML_PREVIEW_MODES : MD_PREVIEW_MODES) as ReadonlyArray<PreviewModeOption<ModeOf<K>>>
}

function isModeOf<K extends PreviewThemeKind>(kind: K, v: unknown): v is ModeOf<K> {
  return optionsOf(kind).some((o) => o.id === v)
}

// ── 默认档(App 发布)────────────────────────────────────────────────────────────

export interface PreviewThemeDefaults {
  html: PreviewColorMode
  md: MdPreviewMode
}

let defaults: PreviewThemeDefaults = { html: 'auto', md: 'skin' }
const defaultListeners = new Set<() => void>()

/** App 在设置值变了(含开机读档)时调一次。值没变不通知 —— 订阅者是一整片预览面板。 */
export function setPreviewThemeDefaults(next: PreviewThemeDefaults): void {
  if (next.html === defaults.html && next.md === defaults.md) return
  defaults = next
  for (const f of defaultListeners) f()
}

function subscribeDefaults(f: () => void): () => void {
  defaultListeners.add(f)
  return () => defaultListeners.delete(f)
}

/** 当前默认档(给 pdf 那种没有工具栏按钮、只跟默认档走的 iframe 用)。 */
export function usePreviewThemeDefaults(): PreviewThemeDefaults {
  return useSyncExternalStore(subscribeDefaults, () => defaults)
}

// ── 覆盖档(localStorage,按项目一把键)──────────────────────────────────────────

/** 一个项目最多记多少个文件的覆盖。满了丢**最久没动过**的那条(对象键按插入序,改一次就挪到末尾)。 */
export const OVERRIDE_CAP = 300

type OverrideMap = Record<string, string>
const cache = new Map<string, OverrideMap>()
const overrideListeners = new Set<() => void>()

function readMap(projectId: string): OverrideMap {
  const hit = cache.get(projectId)
  if (hit) return hit
  let map: OverrideMap = {}
  try {
    const raw = localStorage.getItem(editorPreviewThemeKey(projectId))
    const parsed: unknown = raw ? JSON.parse(raw) : null
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed)) if (typeof v === 'string') map[k] = v
    }
  } catch {
    map = {}
  }
  cache.set(projectId, map)
  return map
}

/** 给这个文件钉一档;`null` = 撤掉覆盖、回到跟随设置。 */
export function setPreviewThemeOverride(projectId: string, path: string, mode: string | null): void {
  if (!projectId || !path) return
  const next: OverrideMap = { ...readMap(projectId) }
  delete next[path]
  if (mode !== null) next[path] = mode
  const keys = Object.keys(next)
  for (const k of keys.slice(0, Math.max(0, keys.length - OVERRIDE_CAP))) delete next[k]
  cache.set(projectId, next)
  try {
    if (Object.keys(next).length) localStorage.setItem(editorPreviewThemeKey(projectId), JSON.stringify(next))
    else localStorage.removeItem(editorPreviewThemeKey(projectId))
  } catch {
    // 存不下(配额满 / 隐私模式)就只在这次运行里生效 —— 界面仍然跟着切,重启后回到默认档。
  }
  for (const f of overrideListeners) f()
}

function subscribeOverrides(f: () => void): () => void {
  overrideListeners.add(f)
  return () => overrideListeners.delete(f)
}

/** 测试用:清掉模块级缓存(localStorage 由测试自己清)。 */
export function _resetPreviewThemeForTest(): void {
  cache.clear()
  defaults = { html: 'auto', md: 'skin' }
}

export interface PreviewTheme<M> {
  /** 这一刻真正生效的那档 —— 直接盖到容器的 data 属性上。 */
  effective: M
  /** 手动钉的那档;`null` = 跟随设置。 */
  override: M | null
  /** 设置里的默认档。 */
  fallback: M
}

/**
 * 这个文件的预览配色。`path` 为空(没选文件)时恒等于默认档。
 *
 * ⚠️ 存进表里的值**读出来要再验一次**:表是按文件存的字符串,档位清单将来可能删一档,
 *    或者一个文件从 .md 改名成 .html 后被同一把路径键读到 —— 认不出的值当没钉。
 */
export function usePreviewTheme<K extends PreviewThemeKind>(
  projectId: string,
  path: string,
  kind: K
): PreviewTheme<ModeOf<K>> {
  const d = usePreviewThemeDefaults()
  const raw = useSyncExternalStore(subscribeOverrides, () =>
    projectId && path ? readMap(projectId)[path] : undefined
  )
  const fallback = (kind === 'html' ? d.html : d.md) as ModeOf<K>
  const override = isModeOf(kind, raw) ? raw : null
  return { effective: override ?? fallback, override, fallback }
}

// ── 工具栏那颗按钮 ───────────────────────────────────────────────────────────────

const ITEM_SEL = '.prevtheme__opt'

/**
 * 预览工具栏上的「预览配色」。点开是一张单选菜单:第一项「跟随设置」(撤掉覆盖),下面是这类文件
 * 的全部档位。这个文件钉过档时按钮是 `is-active` —— 一眼看得出"这份和别的不一样"。
 *
 * 为什么是菜单不是"点一下换一档":html 有五档,循环切的话想从「浅色」到「原生」要连点四下,
 * 而且每一下中间态都会真的重涂一遍 iframe;按钮上也画不下"现在是第几档"。
 */
export function PreviewThemeButton({
  projectId,
  path,
  kind
}: {
  projectId: string
  path: string
  kind: PreviewThemeKind
}): React.JSX.Element {
  const t = usePreviewTheme(projectId, path, kind)
  const [open, setOpen] = useState(false)
  const btnRef = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const opts = optionsOf(kind)
  const nameOf = (id: string): string => opts.find((o) => o.id === id)?.name ?? id

  // 打开那一刻把焦点放到当前那一项上:↑↓ 能直接走,Enter 就是"选这个"(menuNavKeyDown 的约定)。
  useEffect(() => {
    if (!open) return
    const el = listRef.current?.querySelector<HTMLElement>(`${ITEM_SEL}[aria-checked="true"]`)
    el?.focus()
  }, [open])

  // 收起时把焦点还给按钮(Esc / 选完一项之后键盘还能接着走)—— **除非**是因为焦点已经去了
  // 别处才收的:那一刻焦点正落在人去的地方(⌥M b s 的草稿纸、helm 输入框),还回来就是把它
  // 从那儿拽走,接下来打的字一个都进不去(B7,2026-11-07)。`reason` 不传 = 自己这边的选中。
  const close = (reason?: PopoverCloseReason): void => {
    setOpen(false)
    if (reason !== 'focus-out') btnRef.current?.focus()
  }
  const pick = (mode: string | null): void => {
    setPreviewThemeOverride(projectId, path, mode)
    close()
  }

  const title = `预览配色:${nameOf(t.effective)}${t.override ? '(只对这个文件)' : '(跟随设置)'}`
  return (
    <>
      <button
        ref={btnRef}
        className={`pane__header-btn${t.override ? ' is-active' : ''}`}
        type="button"
        title={title}
        aria-label={title}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <IconContrastGlyph size={13} />
      </button>
      {open && btnRef.current && (
        <AnchoredPopover
          anchor={btnRef.current}
          onClose={close}
          className="picker__menu picker__menu--anchored prevtheme__menu"
          align="right"
          role="menu"
        >
          <div className="picker__menu-title">这个文件的预览配色</div>
          <div
            className="picker__list"
            ref={listRef}
            onKeyDown={(e) => menuNavKeyDown(e, [{ sel: ITEM_SEL, axis: 'col' }])}
          >
            <button
              type="button"
              role="menuitemradio"
              aria-checked={t.override === null}
              className={`picker__opt prevtheme__opt${t.override === null ? ' is-active' : ''}`}
              onClick={() => pick(null)}
            >
              <span className="picker__opt-name">跟随设置</span>
              <span className="picker__opt-desc">现在是「{nameOf(t.fallback)}」,在 设置 → 外观 里改</span>
            </button>
            {opts.map((o) => (
              <button
                key={o.id}
                type="button"
                role="menuitemradio"
                aria-checked={t.override === o.id}
                className={`picker__opt prevtheme__opt${t.override === o.id ? ' is-active' : ''}`}
                onClick={() => pick(o.id)}
              >
                <span className="picker__opt-name">{o.name}</span>
                <span className="picker__opt-desc">{o.desc}</span>
              </button>
            ))}
          </div>
        </AnchoredPopover>
      )}
    </>
  )
}
