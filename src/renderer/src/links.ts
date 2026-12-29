// Link-opening policy — PURE (no DOM, no window.api), so it is unit-testable in the node
// test env. The DOM delegate + right-click menu that use it live in link-open.tsx.
//
// WHY a policy module at all: before this, only the main chat's react-markdown intercepted
// link clicks. Every other surface rendered a bare <a href>, so clicking it was a
// top-level navigation — which main's will-navigate guard blocks, i.e. the link did
// NOTHING (秘书抽屉的消息、Plan「方案」tab、代码 tab 的 md 预览、待办详情). Routing must be
// one mechanism everything shares, not a per-surface override that new panels forget.

import { isLocalhostUrl } from './chat-log'

/** Where a plain left-click goes for a normal web link. Persisted in localStorage. */
export type LinkPref = 'system' | 'inapp' | `app:${string}`

export type LinkKind =
  /** A localhost server (likely one the agent started) → belongs in the right preview pane. */
  | 'local'
  /** Ordinary http(s). */
  | 'web'
  /** mailto: — hand to the OS, but only after the user picks it from the menu. */
  | 'mail'

export const LINK_PREF_KEY = 'selena.linkOpen'
/** 默认=系统默认浏览器(用户拍板 2026-07-29):点链接就该在自己天天用的浏览器里打开。
 *  内置窗口降级成右键菜单里的一项(它仍是"在应用内看不信任页面"的加固去处)。 */
export const DEFAULT_LINK_PREF: LinkPref = 'system'

/**
 * What kind of link this is, or null if it must never be opened. Anchors carry an
 * ABSOLUTE href once the DOM resolves them, so `javascript:`/`data:`/`file:` show up here
 * and are refused — the URL text itself is untrusted (model output, IM messages).
 */
export function classifyLink(url: string): LinkKind | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol === 'mailto:') return 'mail'
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  return isLocalhostUrl(url) ? 'local' : 'web'
}

/**
 * 用户**手打**的一条预览地址 → 可以加载的 URL,或 null(不是本机地址 / 压根不是地址)。
 *
 * 存在的理由:自动嗅探(main/dev-url.ts)只在命令的输出**打印了**地址时才管用。真机上它
 * 失手过一次(2026-08-21:vite 把端口号单独加粗,ESC 插在 `:` 和数字之间,整条 URL 失配),
 * 而那时用户在界面上**一个手动入口都没有** —— 预览标签里只有「载入最新产物」(那扫的是 html
 * 文件,不是服务)。嗅探是主路径,这个是它失手时的那条逃生门。
 *
 * ## 为什么要自己补 `http://`
 *
 * `new URL('localhost:4173')` 不报错 —— 它把 `localhost:` 当成协议,得到一个 `pathname`
 * 是 `4173` 的怪东西。而人从终端里看到 `localhost:4173` 就会照打。所以没有 scheme 时补一个,
 * 而不是判成"格式不对"。
 *
 * ⚠️ **这不是那道闸。** 真正的授权在主进程(`isAllowedPreviewUrl`),这里只是提前把话说清 ——
 * `preview:open-url` 是单向 IPC,被闸挡下时渲染层收不到任何回音,那就是"点了没反应"。
 */
export function parseManualPreviewUrl(raw: string): string | null {
  const s = raw.trim()
  if (!s) return null
  const withScheme = /^https?:\/\//i.test(s) ? s : `http://${s}`
  if (classifyLink(withScheme) !== 'local') return null
  try {
    // 归一化(`http://localhost:4173` → `…:4173/`),这样它和自动嗅出来的那条长得一样。
    return new URL(withScheme).toString()
  } catch {
    return null
  }
}

/** Read back a persisted preference, tolerating anything (old values, hand-edited junk). */
export function coerceLinkPref(raw: string | null | undefined): LinkPref {
  if (raw === 'system' || raw === 'inapp') return raw
  if (typeof raw === 'string' && raw.startsWith('app:') && raw.length > 4 && raw.length < 300) return raw as LinkPref
  return DEFAULT_LINK_PREF
}

/**
 * What a plain left-click should do.
 *  - 'pane'   load into the right preview pane (localhost only; caller falls back to the
 *             preference when there is no pane to load into)
 *  - 'menu'   show the right-click menu instead of acting — used for mailto: and anything
 *             we are not sure about. The menu IS the confirmation step: handing an
 *             unexpected scheme straight to the OS on a single click is how "clicked a
 *             link, some app launched" happens.
 */
export function plainClickAction(kind: LinkKind, pref: LinkPref): 'pane' | 'inapp' | 'system' | 'app' | 'menu' {
  if (kind === 'local') return 'pane'
  if (kind === 'mail') return 'menu'
  if (pref === 'inapp') return 'inapp'
  if (pref.startsWith('app:')) return 'app'
  return 'system'
}

/** The app id inside an `app:<id>` preference (empty string if it is not one). */
export function prefAppId(pref: LinkPref): string {
  return pref.startsWith('app:') ? pref.slice(4) : ''
}
