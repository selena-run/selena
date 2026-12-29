// 插件皮的 CSS 注入。方案见 设计文档 §5.3。
//
// 只注入**当前生效的那一套**插件皮:一个 `<style data-skin-css>`,内容随皮换。内置皮的 CSS 在主
// bundle 里(skins/index.ts 静态 import),换到内置皮时这个 `<style>` 清空。
//
// ── 三条顺序约束 ──────────────────────────────────────────────────────────────
// ① 切皮:先换 `<style>` 的内容,再改 `data-skin`,最后发 `selena:themechange`。反过来会有一帧
//    「新 id、旧 CSS」,画出来就是 Selena 的样子。要取 CSS(一次 invoke)时,属性留在旧值上等,
//    取回来后**同一个任务里**换内容 + 改属性,中间没有绘制。
// ② 层叠:`<style>` 必须是 `<head>` 的最后一个子节点 —— 皮的规则和 styles.css 同特指度时靠顺序赢
//    (shared/skin-css-bg.ts 头注的 ②③ 两级)。懒加载的 chunk 会把自己的 CSS 插到更后面,所以挂一个
//    MutationObserver,一有节点插到它后面就把它挪回末尾(探针钉着,e2e/skin-plugin-probe.mjs)。
// ③ 首帧:main.tsx 在挂 React **之前**等这里注入完(`bootSkins`)。窗口底色已经由主进程按 bootBg
//    铺好;注入前那一小段,`<html>` 上临时挂一条行内 `--bg`(= 那套皮的 bootBg),注入后摘掉,
//    这样 body 不会先按 Selena 的 --bg 画一帧。

import type { SkinsSnapshot } from '../../../shared/skin-plugin'
import { effectiveSkinId, findSkin, pluginSkinEntry, setSkinsSnapshot, subscribeSkins } from './index'

let styleEl: HTMLStyleElement | null = null
/** 现在 `<style>` 里装的是哪套皮的哪一版。 */
let injected: { id: string; rev: string } | null = null
/** 最近一次 apply 的序号:慢的那次 invoke 回来时如果已经有更新的 apply,丢弃。 */
let seq = 0
/** 最近一次 apply 的存档值(目录变了要按它重算)。 */
let wanted: string | null = null

function ensureStyle(): HTMLStyleElement {
  if (styleEl) return styleEl
  const el = document.createElement('style')
  el.dataset.skinCss = ''
  document.head.appendChild(el)
  styleEl = el
  // ② 一有东西插到它后面就挪回末尾。appendChild 一个已在 head 里的节点 = 移动,会再触发一次
  //    回调,那时它已经是最后一个,不再动。
  new MutationObserver(() => {
    if (styleEl && document.head.lastElementChild !== styleEl) document.head.appendChild(styleEl)
  }).observe(document.head, { childList: true })
  return el
}

function setCss(id: string, rev: string, text: string): void {
  const el = ensureStyle()
  if (el.textContent !== text) el.textContent = text
  el.dataset.skinCss = id
  injected = { id, rev }
}

function clearCss(): void {
  if (styleEl && styleEl.textContent) styleEl.textContent = ''
  if (styleEl) styleEl.dataset.skinCss = ''
  injected = null
}

/**
 * 把存档里的皮 `storedId` 落到这份文档上(① 的顺序)。`theme` 不归这里管(App / theme-attrs 自己盖)。
 * 返回时 `data-skin` 已经是实际生效的那套。插件皮取不到 CSS(刚好被停用)⇒ 按 selena 画。
 */
export async function applySkin(storedId: string, opts: { silent?: boolean } = {}): Promise<void> {
  const my = ++seq
  wanted = storedId
  let eff = effectiveSkinId(storedId)
  const entry = pluginSkinEntry(eff)
  let css: string | null = null
  if (entry && !(injected?.id === eff && injected.rev === entry.rev)) {
    try {
      css = (await window.api?.skins.css(eff)) ?? null
    } catch {
      css = null
    }
    if (my !== seq) return
    if (css === null) eff = findSkin(undefined).id
  }
  // ↓ 从这里到 dispatch 是同一个任务:换内容 → 改属性 → 发事件,中间没有绘制。
  if (entry && eff === entry.skin.id) {
    if (css !== null) setCss(eff, entry.rev, css)
  } else clearCss()
  const root = document.documentElement
  root.style.removeProperty('--bg')
  const changed = root.dataset.skin !== eff
  root.dataset.skin = eff
  if (changed || css !== null || !opts.silent) window.dispatchEvent(new Event('selena:themechange'))
}

/**
 * 开机:取目录;存档里的皮是插件皮就等它的 CSS 注入完。main.tsx 在挂 React 之前 await 它。
 * 存档里是内置皮时**不等**目录(内置皮的首帧不该多一次 IPC),目录回来再补订阅。
 */
export async function bootSkins(storedId: string): Promise<void> {
  const api = window.api?.skins
  if (!api) return
  api.onChanged((s) => onCatalog(s))
  const builtin = findSkin(storedId).id === storedId
  if (builtin) {
    document.documentElement.dataset.skin = storedId
    void api.list().then((s) => onCatalog(s), () => {})
    wanted = storedId
    return
  }
  // ③ 插件皮:body 的底色已经由 main.tsx 用 boot.bg 顶住,这里取目录 + CSS。
  try {
    setSkinsSnapshot(await api.list())
  } catch {
    /* 取不到目录 = 按 selena 画 */
  }
  await applySkin(storedId, { silent: true })
}

/** 目录变了:重算生效的皮(插件停用 → 回落;启用 → 恢复;开发目录里改了 CSS → 重新注入)。 */
function onCatalog(s: SkinsSnapshot): void {
  setSkinsSnapshot(s)
  if (wanted !== null) void applySkin(wanted, { silent: true })
}

/** 测试用。 */
export function _resetInjectForTest(): void {
  styleEl?.remove()
  styleEl = null
  injected = null
  seq = 0
  wanted = null
}

export { subscribeSkins }
