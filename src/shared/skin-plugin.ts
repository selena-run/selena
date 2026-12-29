// 插件皮:清单里 `skins` 段的形状和校验,以及主进程交给渲染层的皮肤目录。
// 方案见 设计文档 §5.2–§5.4。
//
// 和 plugins.ts / skin-catalog.ts 一样,主进程、渲染层共用,**只放纯数据和纯函数**。
// CSS 本身的加载闸(G1–G6)要 postcss,只在主进程跑,见 main/skins/gate.ts;
// 这里是 G7 的「清单字段白名单」那一半 —— 它在 validateManifest 里跑,不合格 = 清单无效。

import { BUTLER_SHELLS, DEFAULT_SKIN_ID, isSkinIdShape, type SkinBrand, type SkinManifest, type SkinMode } from './skin-catalog'

/** 清单 `skins[]` 的一项:皮的声明 + 它的 CSS 文件(相对插件目录)。 */
export interface PluginSkinDecl extends SkinManifest {
  css: string
}

/** 单份皮肤 CSS 的上限(G6)。手账皮带字体约 1.9MB。 */
/**
 * 声明了 `ui.skin` 的插件,安装 / 启用确认卡上额外给的那句提醒。决策(12-21):确认卡**不设保护区**
 * —— 皮能盖住整个界面包括这张卡,所以把这件事明说出来,而不是假装卡是安全的。
 */
export const SKIN_CONSENT_NOTE = '外观插件能改变整个界面的样子,包括权限确认卡上的文字和按钮。只装你信任的来源。'

export const SKIN_CSS_MAX_BYTES = 4 * 1024 * 1024

/** 加载闸的编号。设置页和作者工具按它说「违反哪一条」。 */
export type SkinGateId = 'G1' | 'G2' | 'G3' | 'G4' | 'G5' | 'G6' | 'G7'

export interface SkinGateProblem {
  gate: SkinGateId
  message: string
  /** CSS 里的行号(1 起)。和 CSS 无关的(bootBg 字段、id 撞名)没有。 */
  line?: number
}

/**
 * 目录里的一套插件皮。`unavailable` 有值(插件停用 / 版本不符…)或 `problems` 非空(没通过加载闸)
 * = 不加载;设置页照样列出来、写明原因(§5.1),存档里选的值不动。
 * `rev` 是 CSS 文件的指纹(大小 + 修改时间):渲染层拿它判断要不要重新取 CSS(开发模式改了文件)。
 */
export interface SkinCatalogEntry {
  skin: SkinManifest
  plugin: { id: string; name: string }
  rev: string
  problems: SkinGateProblem[]
  unavailable?: string
}

export const isUsableSkinEntry = (e: SkinCatalogEntry): boolean => !e.unavailable && e.problems.length === 0

/** `skins:list` 的回包。`disabled` = 安全模式(SELENA_NO_PLUGINS / SELENA_NO_PLUGIN_SKINS),插件皮一律不加载。 */
export interface SkinsSnapshot {
  entries: SkinCatalogEntry[]
  disabled?: 'no-plugins' | 'no-plugin-skins'
}

/** 目录里能用的那几套(没通过闸的不算)。 */
export function availablePluginSkins(snap: SkinsSnapshot | null | undefined): SkinManifest[] {
  return (snap?.entries ?? []).filter(isUsableSkinEntry).map((e) => e.skin)
}

// ── G7:清单字段白名单 ────────────────────────────────────────────────────────

const SKIN_KEYS = new Set([
  'id',
  'name',
  'css',
  'modes',
  'bootBg',
  'brand',
  'butlerShell',
  'defaultDiffTheme',
  'defaultIconTheme',
  'diagramSketch'
])
const BRAND_KEYS = new Set(['wordmark', 'tagline', 'taglineNoName', 'greetingName', 'greeting', 'butlerHeader'])
/** `bootBg` 只收十六进制色:主进程拿它当 `BrowserWindow.backgroundColor`,而 G4 要逐字比 CSS 里的值。 */
const HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
const DIFF_THEMES = ['auto', 'light', 'dark']

function isSafeRelative(p: string): boolean {
  if (p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:/.test(p)) return false
  return !p.split(/[\\/]/).includes('..')
}

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''

/**
 * 校验 `skins` 段。错误逐条收进 `errors`(前缀 `"skins[i]"`),和 validateManifest 一起一次报完。
 * 返回值只在**没有任何错误**时有意义。
 */
export function validateSkinDecls(raw: unknown, errors: string[]): PluginSkinDecl[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    errors.push('"skins" 要是非空数组,或者干脆不写')
    return []
  }
  const out: PluginSkinDecl[] = []
  const seen = new Set<string>()
  raw.forEach((x, i) => {
    const at = `"skins[${i}]"`
    if (!x || typeof x !== 'object' || Array.isArray(x)) {
      errors.push(`${at} 要是一个对象`)
      return
    }
    const o = x as Record<string, unknown>
    const before = errors.length
    for (const k of Object.keys(o)) if (!SKIN_KEYS.has(k)) errors.push(`${at} 有认不出的字段 "${k}"(G7:只认 ${[...SKIN_KEYS].join(' / ')})`)

    const id = o.id
    if (!isSkinIdShape(id)) errors.push(`${at}.id 只能用小写字母、数字和 -,字母开头,2~40 个字符(现在是 ${JSON.stringify(id)})`)
    else if (id === DEFAULT_SKIN_ID) errors.push(`${at}.id 不能是 "${DEFAULT_SKIN_ID}"(保留给内置默认皮)`)
    else if (seen.has(id)) errors.push(`${at}.id "${id}" 在这个插件里写了两遍`)
    else seen.add(id)

    if (!nonEmpty(o.name)) errors.push(`${at}.name 要一个非空字符串`)
    if (!nonEmpty(o.css) || !isSafeRelative(o.css) || !o.css.endsWith('.css')) {
      errors.push(`${at}.css 要是插件目录里的 .css 相对路径,不能以 / 开头、不能含 ..(现在是 ${JSON.stringify(o.css)})`)
    }

    const modes = o.modes
    if (!Array.isArray(modes) || modes.length === 0 || modes.some((m) => m !== 'light' && m !== 'dark') || new Set(modes).size !== modes.length) {
      errors.push(`${at}.modes 要是 ["light"] / ["dark"] / ["light", "dark"] 之一`)
    }

    const bg = o.bootBg as Record<string, unknown> | undefined
    if (!bg || typeof bg !== 'object' || Object.keys(bg).some((k) => k !== 'light' && k !== 'dark')) {
      errors.push(`${at}.bootBg 要写成 { "light": "#rrggbb", "dark": "#rrggbb" }`)
    } else {
      for (const k of ['light', 'dark'] as const) {
        if (typeof bg[k] !== 'string' || !HEX_RE.test(bg[k] as string)) {
          errors.push(`${at}.bootBg.${k} 要一个十六进制色(#rgb / #rrggbb / #rrggbbaa),只有一态的皮两档写同一个值(现在是 ${JSON.stringify(bg[k])})`)
        }
      }
    }

    if (o.brand !== undefined) brandProblems(o.brand, `${at}.brand`, errors)
    if (o.butlerShell !== undefined && !(BUTLER_SHELLS as readonly unknown[]).includes(o.butlerShell)) {
      errors.push(`${at}.butlerShell 只能是核心提供的布局变体:${BUTLER_SHELLS.join(' / ')}(现在是 ${JSON.stringify(o.butlerShell)})`)
    }
    if (o.defaultDiffTheme !== undefined && !DIFF_THEMES.includes(o.defaultDiffTheme as string)) {
      errors.push(`${at}.defaultDiffTheme 只能是 ${DIFF_THEMES.join(' / ')}`)
    }
    if (o.defaultIconTheme !== undefined && !nonEmpty(o.defaultIconTheme)) errors.push(`${at}.defaultIconTheme 要一个非空字符串`)
    if (o.diagramSketch !== undefined && typeof o.diagramSketch !== 'boolean') errors.push(`${at}.diagramSketch 要是 true / false`)

    if (errors.length !== before || !bg) return
    out.push({
      id: id as string,
      name: o.name as string,
      css: o.css as string,
      modes: modes as SkinMode[],
      bootBg: { light: bg.light as string, dark: bg.dark as string },
      ...(o.brand !== undefined ? { brand: o.brand as SkinBrand } : {}),
      ...(o.butlerShell !== undefined ? { butlerShell: o.butlerShell as PluginSkinDecl['butlerShell'] } : {}),
      ...(o.defaultDiffTheme !== undefined ? { defaultDiffTheme: o.defaultDiffTheme as PluginSkinDecl['defaultDiffTheme'] } : {}),
      ...(o.defaultIconTheme !== undefined ? { defaultIconTheme: o.defaultIconTheme as string } : {}),
      ...(o.diagramSketch !== undefined ? { diagramSketch: o.diagramSketch as boolean } : {})
    })
  })
  return out
}

function brandProblems(raw: unknown, at: string, errors: string[]): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push(`${at} 要是一个对象`)
    return
  }
  const b = raw as Record<string, unknown>
  for (const k of Object.keys(b)) if (!BRAND_KEYS.has(k)) errors.push(`${at} 有认不出的字段 "${k}"(G7:只认 ${[...BRAND_KEYS].join(' / ')})`)
  for (const k of ['wordmark', 'tagline', 'taglineNoName', 'greetingName']) {
    if (b[k] !== undefined && typeof b[k] !== 'string') errors.push(`${at}.${k} 要是字符串`)
  }
  if (b.taglineNoName !== undefined && b.tagline === undefined) errors.push(`${at}.taglineNoName 要和 tagline 一起写(没名字那句是有名字那句的另一半)`)
  const g = b.greeting as Record<string, unknown> | undefined
  if (g !== undefined && (!g || typeof g !== 'object' || typeof g.general !== 'string' || typeof g.project !== 'string' || Object.keys(g).length !== 2)) {
    errors.push(`${at}.greeting 要写成 { "general": "…", "project": "…" }`)
  }
  const h = b.butlerHeader as Record<string, unknown> | undefined
  if (h !== undefined) {
    const bad =
      !h ||
      typeof h !== 'object' ||
      typeof h.title !== 'string' ||
      typeof h.sub !== 'string' ||
      (h.subNoName !== undefined && typeof h.subNoName !== 'string') ||
      Object.keys(h).some((k) => !['title', 'sub', 'subNoName'].includes(k))
    if (bad) errors.push(`${at}.butlerHeader 要写成 { "title": "…", "sub": "…", "subNoName"?: "…" }`)
  }
}
