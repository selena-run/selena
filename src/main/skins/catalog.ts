// 皮肤目录(主进程这一半):内置表 + 插件声明的皮,过了加载闸的才算数。
// 方案见 设计文档 §5.1 / §5.3 / §5.4。
//
// 不碰 electron:插件计划、读文件都从 deps 进来,单测在裸 node 里跑。接线在 ./index.ts。
//
// ── 哪些插件的皮会被列出来 ────────────────────────────────────────────────────────
// 清单有效、没被同 id 压住的插件都列(设置页要能说「这套皮的插件停用了」);
// 但**只有**插件启用、计划里没问题(版本 / 平台 / 依赖)、CSS 过了 G1–G7 的才进「能用」那一档。
// 带代码的插件 activate 失败不影响它的皮:皮不经过宿主进程,只看静态条件。

import { readFileSync, statSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { BUILTIN_SKINS, DEFAULT_SKIN_ID, resolveSkin, type SkinManifest } from '../../shared/skin-catalog'
import { SKIN_CSS_MAX_BYTES, isUsableSkinEntry, type PluginSkinDecl, type SkinCatalogEntry, type SkinGateProblem, type SkinsSnapshot } from '../../shared/skin-plugin'
import type { Plan } from '../plugins/plan'
import { checkSkinCss } from './gate'

export interface SkinCatalogDeps {
  /** 插件系统没起来 / 安全模式时回 null。 */
  plan: () => Plan | null
  /** 为什么插件皮整体不加载(安全模式)。 */
  disabled: () => SkinsSnapshot['disabled']
  /** 测试替身用;缺省读真文件。 */
  stat?: (abs: string) => { size: number; mtimeMs: number }
  read?: (abs: string) => string
}

export interface SkinCatalog {
  snapshot(): SkinsSnapshot
  /** 当前能用的全部皮(内置在前)。 */
  available(): SkinManifest[]
  /** 实际生效的那套(存档里的值目录里没有 ⇒ selena)。 */
  resolve(id: string | undefined): SkinManifest
  /** 插件皮的 CSS 原文。内置皮、不能用的皮、不认识的 id 都回 null。 */
  css(id: string): string | null
}

type Cached = { rev: string; text: string; problems: SkinGateProblem[] }

export function createSkinCatalog(deps: SkinCatalogDeps): SkinCatalog {
  const stat = deps.stat ?? ((p: string) => statSync(p))
  const read = deps.read ?? ((p: string) => readFileSync(p, 'utf8'))
  /** 键:CSS 绝对路径 + 皮的声明。值按 rev(大小 + 修改时间)失效 —— 开发模式改了文件要重判。 */
  const cache = new Map<string, Cached>()
  const baseBg = BUILTIN_SKINS[0].bootBg
  const builtinIds = new Set(BUILTIN_SKINS.map((s) => s.id))

  function load(dir: string, decl: PluginSkinDecl): Cached {
    const abs = resolve(dir, decl.css)
    if (!abs.startsWith(resolve(dir) + sep)) return { rev: '', text: '', problems: [{ gate: 'G7', message: `css 解析到了插件目录外面:${abs}` }] }
    let st: { size: number; mtimeMs: number }
    try {
      st = stat(abs)
    } catch {
      return { rev: '', text: '', problems: [{ gate: 'G7', message: `CSS 文件不存在:${decl.css}` }] }
    }
    const rev = `${st.size}-${Math.round(st.mtimeMs)}`
    const key = `${abs}\n${JSON.stringify(decl)}`
    const hit = cache.get(key)
    if (hit && hit.rev === rev) return hit
    let out: Cached
    if (st.size > SKIN_CSS_MAX_BYTES) {
      // 不读进来:G6 只看大小。
      out = { rev, text: '', problems: checkSkinCss({ decl, css: '', bytes: st.size, baseBg }) }
    } else {
      let text: string
      try {
        text = read(abs)
      } catch (e) {
        return { rev, text: '', problems: [{ gate: 'G7', message: `CSS 读不出来:${(e as Error).message}` }] }
      }
      out = { rev, text, problems: checkSkinCss({ decl, css: text, bytes: st.size, baseBg }) }
    }
    cache.set(key, out)
    return out
  }

  type Row = SkinCatalogEntry & { text: string }

  function rows(): Row[] {
    if (deps.disabled()) return []
    const plan = deps.plan()
    if (!plan) return []
    const out: Row[] = []
    /** id → 先占到它的插件名(§5.1:后加载的那个不加载)。 */
    const claimed = new Map<string, string>()
    for (const p of plan.plugins) {
      const m = p.d.manifest
      if (p.shadowed || !m?.skins?.length) continue
      const plugin = { id: m.id, name: m.name }
      const off = !p.enabled ? `插件「${m.name}」已停用` : p.problem ? `插件「${m.name}」起不来:${p.problem.message}` : undefined
      for (const decl of m.skins) {
        const { css: _css, ...skin } = decl
        if (off) {
          out.push({ skin, plugin, rev: '', problems: [], unavailable: off, text: '' })
          continue
        }
        const c = load(p.d.dir, decl)
        const problems = [...c.problems]
        if (builtinIds.has(decl.id)) problems.unshift({ gate: 'G7', message: `皮的 id "${decl.id}" 和内置皮重名` })
        else if (claimed.has(decl.id)) problems.unshift({ gate: 'G7', message: `皮的 id "${decl.id}" 和插件「${claimed.get(decl.id)}」的皮重名,这一份不加载` })
        if (!problems.length) claimed.set(decl.id, m.name)
        out.push({ skin, plugin, rev: c.rev, problems, text: c.text })
      }
    }
    return out
  }

  const usable = (r: Row): boolean => isUsableSkinEntry(r)

  return {
    snapshot() {
      const d = deps.disabled()
      return { entries: rows().map(({ text: _t, ...e }) => e), ...(d ? { disabled: d } : {}) }
    },
    available() {
      return [...BUILTIN_SKINS, ...rows().filter(usable).map((r) => r.skin)]
    },
    resolve(id) {
      return resolveSkin(this.available(), id ?? DEFAULT_SKIN_ID)
    },
    css(id) {
      const r = rows().find((x) => x.skin.id === id && usable(x))
      return r ? r.text : null
    }
  }
}
