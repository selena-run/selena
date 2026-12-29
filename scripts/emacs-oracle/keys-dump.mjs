// 把两份 elisp 倒出来的东西整理成仓库里那两份 json。由 keys.sh --dump 调用。
// 只留键、命令名、来自哪一层,一行一个键(diff 看得清);写之前再查一遍里面没有路径。

import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { normKey } from './keys-diff.mjs'

/** 从 Spacemacs 里读哪几层:外壳那几层全要,别的只要 Selena 有对应功能的。加一层就在这儿加一行再重导。 */
export const LAYERS = [
  '+spacemacs', '+distributions', '+emacs/better-defaults', '+emacs/org', '+completion/helm', '+completion/auto-completion', '+filetree/treemacs',
  '+source-control/git', '+source-control/version-control', '+tools/shell', '+tools/lsp', '+tools/imenu-list', '+os/osx', '+checkers/spell-checking',
  '+checkers/syntax-checking', '+misc/multiple-cursors', '+web-services/llm-client'
]

/** Mac 键盘上没有的键(²在法语键盘上)、滚轮,和按不出来的写法。 */
const NO_SUCH_KEY = /<(?:again|open|find|undo|redo|execute|menu|begin|insert|insertchar|deleteline|insertline|compose-last-chars|Scroll_Lock|clear|print|help|kp-.*|wheel-.*)>|²/
/** 绑在前缀图上的键,前缀补回来,算全局键。 */
const PREFIXED = { 'global-map': '', 'winum-keymap': '', 'vc-prefix-map': 'C-x v ' }
/** 除了全局键和 M-m 那棵树,只收 Selena 有对应面板的图。其余(evil 的几种状态、别的补全框架、各种专门模式)读了不存。 */
const KEEP_MAPS = /^(?:helm-(?:map|buffer-map|find-files-map|generic-files-map|bookmark-map|projectile-.*)|isearch-mode-map|minibuffer-local-map|query-replace-map|dired-mode-map|compilation-mode-map|comint-mode-map|help-mode-map|magit-.*|vterm-mode-map|term-raw-map|lsp-mode-map|company-active-map)$/
const KEEP_MAJOR = /^(?:lsp-mode|org-agenda-mode|org-capture-mode|diff-mode|grep-mode|vterm-mode|shell-mode)$/
const KEEP_TRANSIENT = /^(?:buffer|window|scale-font|zoom-frm|error|git-blame|vcs|helm-navigation)$/

const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))

export function shapeVanilla({ emacs, maps }) {
  const out = {}
  for (const [map, keys] of Object.entries(maps)) {
    const m = {}
    // 同一个键有两种写法时(`<f1> k` 和 `C-h k`,`ESC <left>` 和 `M-<left>`)收成一条,以直接写成这样的那条为准。
    for (const [raw, cmd] of Object.entries(keys).sort(([a], [b]) => (normKey(b) === b) - (normKey(a) === a))) {
      const key = NO_SUCH_KEY.test(raw) ? null : normKey(raw)
      if (key && !(key in m)) m[key] = cmd
    }
    out[map] = sorted(m)
  }
  return { emacs, maps: out }
}

export function shapeSpacemacs({ rows, unread }, { commit, date, layers }) {
  const maps = {}, remap = {}, skipped = {}, count = {}
  const put = (at, key, cmd) => {
    if (at[key] === undefined) at[key] = cmd
    else if (![at[key]].flat().includes(cmd)) at[key] = [at[key], cmd].flat()
  }
  for (const { kind, map, key: raw, cmd, layer } of rows) {
    const skip = () => (skipped[map] = (skipped[map] ?? 0) + 1)
    // `[remap 旧命令]` 不占键,占的是「旧命令在的那些键」,另存一张。
    const old = /^<remap> <(.+)>$/.exec(raw)?.[1]
    if (old && kind === 'map' && map in PREFIXED) { put((remap[layer] ??= {}), old, cmd); continue }
    const name =
      kind === 'leader' || (kind === 'prefix' && map === 'M-m') ? 'M-m'
      : kind === 'map' && map in PREFIXED ? 'global'
      : kind === 'map' && KEEP_MAPS.test(map) ? map
      : kind === 'major' && KEEP_MAJOR.test(map) ? `C-M-m ${map}`
      : kind === 'transient' && KEEP_TRANSIENT.test(map) ? `transient ${map}`
      : null
    const key = name && !old && !NO_SUCH_KEY.test(raw) ? normKey((name === 'global' ? PREFIXED[map] : '') + raw) : null
    if (!key) { skip(); continue }
    put(((maps[name] ??= {})[layer] ??= {}), key, kind === 'prefix' ? `+${cmd}` : cmd)
  }
  for (const layer of unread) count[layer] = (count[layer] ?? 0) + 1
  const layered = (ls) => sorted(Object.fromEntries(Object.entries(ls).map(([l, ks]) => [l, sorted(ks)])))
  const byLayer = Object.fromEntries(Object.entries(maps).map(([m, ls]) => [m, layered(ls)]))
  return { json: { source: 'https://github.com/syl20bnr/spacemacs', commit, date, layers, unread: sorted(count), remap: layered(remap), maps: sorted(byLayer) }, skipped: sorted(skipped) }
}

/** 一行一个键,别的照常缩进。 */
export function print(value) {
  const s = JSON.stringify
  const walk = (v, pad) => {
    if (Array.isArray(v) || v === null || typeof v !== 'object') return s(v)
    const deep = Object.entries(v)
    return deep.length ? `{\n${deep.map(([k, x]) => `${pad} ${s(k)}: ${walk(x, `${pad} `)}`).join(',\n')}\n${pad}}` : '{}'
  }
  return `${walk(value, '')}\n`
}

/** 存进仓库之前的闸:命令名和键之外的东西一个都不许有。 */
export function assertPublic(text) {
  const bad = text.replaceAll('https://github.com/syl20bnr/spacemacs', '').split('\n').filter((l) => /\/(?:Users|home|private|tmp|var)\/|~\/|@[\w.-]+\.\w+|\.emacs\b/i.test(l))
  if (bad.length) throw new Error(`里面有路径或个人的东西,不能存:\n${bad.slice(0, 5).join('\n')}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [kind, raw, out, commit, date] = process.argv.slice(2)
  if (kind === 'layers') console.log(LAYERS.join('\n'))
  else {
    const data = JSON.parse(readFileSync(raw, 'utf8'))
    const { json, skipped } = kind === 'spacemacs' ? shapeSpacemacs(data, { commit, date, layers: LAYERS }) : { json: shapeVanilla(data) }
    const text = print(json)
    assertPublic(text)
    writeFileSync(out, text)
    const n = Object.entries(json.maps).map(([m, ks]) => `${m} ${kind === 'spacemacs' ? Object.values(ks).reduce((a, k) => a + Object.keys(k).length, 0) : Object.keys(ks).length}`)
    console.log(`${out}\n  ${n.join(' · ')}`)
    if (skipped) console.log(`  读了没存(没有对应的面板):${Object.entries(skipped).map(([m, c]) => `${m} ${c}`).join(' · ')}`)
    if (json.unread) console.log(`  键是运行时拼出来的、静态读不到:${Object.entries(json.unread).map(([l, c]) => `${l} ${c}`).join(' · ')}`)
  }
}
