// ─────────────────────────────────────────────────────────────────────────────
// File-tree icon themes (S5).
// ─────────────────────────────────────────────────────────────────────────────
//
// The file tree renders its folder/file glyphs through a pluggable `IconTheme`
// instead of hard-wired components, so the user can pick a look in settings. Three
// themes ship today:
//   - `Selena`     — the original inline-SVG minimal set (folded page, tinted by type)
//   - `material`   — the VSCode "Material Icon Theme" set, vendored under ./material
//   - `catppuccin` — Catppuccin's VSCode icons (1px 圆头线稿), vendored under ./catppuccin
//                    by scripts/vendor-catppuccin-icons.mjs
//
// A theme is just a pair of render functions (folder / file). The active theme is
// carried down the tree via IconThemeContext; App owns the persisted selection.

import { createContext, memo, useContext } from 'react'
import type { ReactNode } from 'react'
import materialMapRaw from './material/material-icons.json'
import catppuccinRaw from './catppuccin/catppuccin-icons.json'

export interface IconTheme {
  id: string
  /** Human label for the settings picker. */
  name: string
  /** Render the glyph for a folder (its own name is available for name-specific icons). */
  folder(name: string, open: boolean): ReactNode
  /** Render the glyph for a file, chosen by its name/extension. */
  file(name: string): ReactNode
}

// ── Selena theme (the original minimal set) ───────────────────────────────────

/** VSCode-style folder glyph — distinct closed / open shapes. */
function SelenaFolderIcon({ open }: { open: boolean }): ReactNode {
  return open ? (
    <svg className="ftree__icon ftree__icon--folder" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M1.5 4.25A1.25 1.25 0 0 1 2.75 3h3.02c.3 0 .58.11.8.3L7.77 4.3H13.25A1.25 1.25 0 0 1 14.5 5.55v.95H4.4a1.5 1.5 0 0 0-1.45 1.12L1.75 12.2A1.2 1.2 0 0 1 1.5 11.5z" fill="currentColor" fillOpacity="0.55" />
      <path d="M4.4 7.5h10.25a.9.9 0 0 1 .87 1.14l-1.06 3.9A1.25 1.25 0 0 1 13.2 13.5H2.6a.9.9 0 0 1-.87-1.14l1.06-3.9A1.5 1.5 0 0 1 4.4 7.5z" fill="currentColor" />
    </svg>
  ) : (
    <svg className="ftree__icon ftree__icon--folder" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M1.5 4.25A1.25 1.25 0 0 1 2.75 3h3.02c.3 0 .58.11.8.3L7.77 4.3H13.25A1.25 1.25 0 0 1 14.5 5.55v6.7A1.25 1.25 0 0 1 13.25 13.5H2.75A1.25 1.25 0 0 1 1.5 12.25z" fill="currentColor" />
    </svg>
  )
}

// Brand-ish accent colors per file type, so code files pop the way they do in VSCode.
const FILE_COLORS: Array<[RegExp, string]> = [
  [/\.tsx?$/i, '#3b82f6'],
  [/\.(jsx?|mjs|cjs)$/i, '#eab308'],
  [/\.json5?$/i, '#a1a635'],
  [/\.(css|scss|less)$/i, '#06b6d4'],
  [/\.html?$/i, '#e34c26'],
  [/\.(md|markdown)$/i, '#64748b'],
  [/\.(png|jpe?g|gif|webp|svg|ico|bmp|avif)$/i, '#a855f7'],
  [/\.(ya?ml|toml|ini|env|lock)$/i, '#8b5cf6']
]
function fileColor(name: string): string | null {
  for (const [re, c] of FILE_COLORS) if (re.test(name)) return c
  return null
}

/** File glyph — a folded-corner page, tinted by type (muted when unrecognized). */
function SelenaFileIcon({ name }: { name: string }): ReactNode {
  const color = fileColor(name)
  return (
    <svg
      className={`ftree__icon ftree__icon--file${color ? '' : ' is-plain'}`}
      width="16"
      height="16"
      viewBox="0 0 16 16"
      aria-hidden="true"
      style={color ? { color } : undefined}
    >
      <path d="M4.75 1.5H9.5L12.5 4.5V13.25A1.25 1.25 0 0 1 11.25 14.5H4.75A1.25 1.25 0 0 1 3.5 13.25V2.75A1.25 1.25 0 0 1 4.75 1.5Z" fill="currentColor" />
      <path d="M9.5 1.5 12.5 4.5H9.5Z" fill="#000" fillOpacity="0.22" />
    </svg>
  )
}

const selenaTheme: IconTheme = {
  id: 'selena',
  name: 'Selena 极简',
  folder: (_name, open) => <SelenaFolderIcon open={open} />,
  file: (name) => <SelenaFileIcon name={name} />
}

// ── material theme (VSCode Material Icon Theme, vendored) ─────────────────────

/** The subset of the VSCode icon-theme JSON we resolve against. */
interface MaterialMap {
  file: string
  folder: string
  folderExpanded: string
  fileExtensions: Record<string, string>
  fileNames: Record<string, string>
  folderNames: Record<string, string>
  folderNamesExpanded: Record<string, string>
  /** Light-theme overrides — a partial set of the same submaps. */
  light?: Partial<Pick<MaterialMap, 'fileExtensions' | 'fileNames' | 'folderNames' | 'folderNamesExpanded'>>
}

const materialMap = materialMapRaw as unknown as MaterialMap

// Vendored SVGs → resolved (base-correct) asset URLs, keyed by icon name (filename
// without extension). Eager import loads only the tiny URL strings at startup; the
// browser fetches an actual SVG only when an <img> for it mounts.
const materialUrls: Record<string, string> = (() => {
  const glob = import.meta.glob('./material/svg/*.svg', {
    query: '?url',
    import: 'default',
    eager: true
  }) as Record<string, string>
  const out: Record<string, string> = {}
  for (const [path, url] of Object.entries(glob)) {
    const key = path.slice(path.lastIndexOf('/') + 1).replace(/\.svg$/, '')
    out[key] = url
  }
  return out
})()

/** Whether the EFFECTIVE app theme is light (material has light icon variants).
 *  Mirrors App's isDarkTheme(): a manual override (data-theme on <html>, set by the
 *  设置 theme picker) wins; otherwise fall back to the OS scheme. Read at render
 *  time — App re-provides the theme context on OS/manual theme changes, so icons
 *  re-render live (DESIGN §10 图标主题 TODO). */
function prefersLight(): boolean {
  const forced = document.documentElement.dataset.theme
  if (forced === 'dark') return false
  if (forced === 'light') return true
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches === false
}

type SubmapName = 'fileExtensions' | 'fileNames' | 'folderNames' | 'folderNamesExpanded'

/** Look a key up in a submap, preferring the light override when the OS is light. */
function submap(map: SubmapName, key: string, light: boolean): string | undefined {
  if (light) {
    const over = materialMap.light?.[map]
    if (over && key in over) return over[key]
  }
  return materialMap[map][key]
}

/** Resolve a filename to a material icon key (exact name → longest extension → default). */
function fileIconKey(name: string, light: boolean): string {
  const lower = name.toLowerCase()
  const byName = submap('fileNames', lower, light)
  if (byName) return byName
  const segs = lower.split('.')
  // Try the longest compound extension first (e.g. "d.ts" before "ts").
  for (let i = 1; i < segs.length; i++) {
    const key = submap('fileExtensions', segs.slice(i).join('.'), light)
    if (key) return key
  }
  return materialMap.file
}

/** Resolve a folder name to a material icon key (name-specific → default open/closed). */
function folderIconKey(name: string, open: boolean, light: boolean): string {
  const lower = name.toLowerCase()
  const key = submap(open ? 'folderNamesExpanded' : 'folderNames', lower, light)
  if (key) return key
  return open ? materialMap.folderExpanded : materialMap.folder
}

function MaterialGlyph({ iconKey }: { iconKey: string }): ReactNode {
  const url = materialUrls[iconKey] ?? materialUrls[materialMap.file]
  return <img className="ftree__icon ftree__icon--img" src={url} width={16} height={16} alt="" aria-hidden="true" />
}

const materialTheme: IconTheme = {
  id: 'material',
  name: 'Material',
  folder: (name, open) => <MaterialGlyph iconKey={folderIconKey(name, open, prefersLight())} />,
  file: (name) => <MaterialGlyph iconKey={fileIconKey(name, prefersLight())} />
}

// ── catppuccin theme (catppuccin/vscode-icons, vendored) ──────────────────────
//
// 和 material 的区别:正文**内联**进 DOM,不是 `<img>`。vendor 时颜色已改写成
// `style="stroke:var(--ctp-<色名>)"`,深浅两套色值(Latte / Mocha)在 styles.css 的
// `.ftree__icon--ctp` 上,皮可以在自己的 CSS 里整体换色 —— 所以这里不需要 prefersLight()。
// 内联走 dangerouslySetInnerHTML:正文是仓库里的静态产物,vendor 脚本按白名单卡过标签和
// 属性(无 script / foreignObject / on* / 外链 href),icons.test.ts 对产物再验一遍。

interface CatppuccinMap {
  source: string
  file: string
  folder: string
  folderExpanded: string
  fileExtensions: Record<string, string>
  fileNames: Record<string, string>
  /** 文件夹名 → `folder_<key>`;展开态是同名加 `_open`。 */
  folderNames: Record<string, string>
  /** 图标名(上游文件名去掉 .svg)→ 不带外层 `<svg>` 的正文。 */
  icons: Record<string, string>
}

const catppuccinMap = catppuccinRaw as unknown as CatppuccinMap

/** 文件名 → catppuccin 图标名(完整文件名 → 最长复合扩展名 → 默认),同 material 的顺序。 */
export function catppuccinFileKey(name: string): string {
  const lower = name.toLowerCase()
  const byName = catppuccinMap.fileNames[lower]
  if (byName) return byName
  const segs = lower.split('.')
  for (let i = 1; i < segs.length; i++) {
    const key = catppuccinMap.fileExtensions[segs.slice(i).join('.')]
    if (key) return key
  }
  return catppuccinMap.file
}

export function catppuccinFolderKey(name: string, open: boolean): string {
  const key = catppuccinMap.folderNames[name.toLowerCase()]
  if (key) return open ? `${key}_open` : key
  return open ? catppuccinMap.folderExpanded : catppuccinMap.folder
}

/**
 * 正文前面垫一份同形的 `.ctp-mk`(错位 .7 格)—— 手账皮的「马克笔底」(D2,2026-12-09)。
 * 默认 `display:none`(styles.css),只有手账皮插件的 CSS 把它亮出来、加粗到 2.6、把它那份
 * `--ctp-*` 换成粉彩;正文那份换成手账线色。垫的是**描边**不是填充:Catppuccin 大量开放
 * 路径,补 fill 会把开口自动闭合出一块怪形状。
 * 复制一份正文会让 `ctp-<name>-` 前缀的 id 在同一枚里出现两次 —— 同一页里同名图标本来就会
 * 重复(两个 .ts 文件),内容一字不差,引用落到哪一份都画出同一个形状。
 */
//
// ⚠️ 缓存的是 **`{ __html }` 这个对象**,不只是字符串 —— 不许改回 `dangerouslySetInnerHTML={{ __html: body }}`。
//    React 比 dangerouslySetInnerHTML 只比对象**身份**(react-dom 19 的 updateProperties:
//    `nextProp !== lastProp && setProp(...)`),setProp 里再无条件 `innerHTML = __html`,不比字符串。
//    每次渲染现造一个对象 ⇒ 树每重渲一次,**每一行的图标都重新解析一遍 SVG**。2026-12-21 切项目的
//    trace:一次切换 51,894 次 ParseHTML、合计 5.4s 主线程,栈顶全是这里(两棵文件树各几千行 ×
//    一次切换里好几次提交)。对象按 iconKey 常驻,身份不变,React 就整段跳过。
const ctpInner = new Map<string, { __html: string }>()
function ctpBody(iconKey: string): { __html: string } {
  let inner = ctpInner.get(iconKey)
  if (inner === undefined) {
    const body = catppuccinMap.icons[iconKey] ?? catppuccinMap.icons[catppuccinMap.file]
    inner = { __html: `<g class="ctp-mk" transform="translate(.7 .7)">${body}</g>${body}` }
    ctpInner.set(iconKey, inner)
  }
  return inner
}

/** memo:props 只有一个字符串,父组件(FileTree 不是 memo 的)白重渲时这一枚连 render 都省掉。 */
const CatppuccinGlyph = memo(function CatppuccinGlyph({ iconKey }: { iconKey: string }): ReactNode {
  return (
    <svg
      className="ftree__icon ftree__icon--ctp"
      width="16"
      height="16"
      viewBox="0 0 16 16"
      aria-hidden="true"
      dangerouslySetInnerHTML={ctpBody(iconKey)}
    />
  )
})

const catppuccinTheme: IconTheme = {
  id: 'catppuccin',
  name: 'Catppuccin',
  folder: (name, open) => <CatppuccinGlyph iconKey={catppuccinFolderKey(name, open)} />,
  file: (name) => <CatppuccinGlyph iconKey={catppuccinFileKey(name)} />
}

// ── registry + context ───────────────────────────────────────────────────────

/** All selectable themes, in the order shown in the settings picker. */
export const ICON_THEMES: IconTheme[] = [selenaTheme, materialTheme, catppuccinTheme]

/** The persisted theme id when none is set / an unknown one is stored. */
export const DEFAULT_ICON_THEME_ID = selenaTheme.id

/** Resolve a persisted id to a theme, falling back to the default. */
export function getIconTheme(id: string): IconTheme {
  return ICON_THEMES.find((t) => t.id === id) ?? selenaTheme
}

/** The active theme, provided at the app root and read by the file tree. */
export const IconThemeContext = createContext<IconTheme>(selenaTheme)

export function useIconTheme(): IconTheme {
  return useContext(IconThemeContext)
}
