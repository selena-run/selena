// 键位表的换算和对比。命令行入口是 keys.sh,用法写在那儿;这里的函数都不碰磁盘和终端,单测直接调。
//
// 三份表:vanilla-keys.json(裸 Emacs)、spacemacs-keys.json(Spacemacs 自带层),都存在仓库里;
// Selena 那份每次由 keymap-selena.ts 现算。键一律先写成 key-description 的样子(`C-x C-f`、`M-m g s`),
// 比的时候再换成 Selena 的签名(`ctrl+x ctrl+f`)—— 换算用 shared/magit/keys.ts 的 keySigs。

/** Spacemacs 的前缀。它在 Emacs 编辑风格下就是 M-m。 */
export const LEADER = 'M-m'

const NAMED = { '<return>': 'RET', '<tab>': 'TAB', '<escape>': 'ESC', '<space>': 'SPC', '<backspace>': 'DEL', '<delete>': '<deletechar>', '<S-tab>': '<backtab>', 'S-<tab>': '<backtab>', 'S-TAB': '<backtab>' }
const TOKEN = /^((?:[ACHMSs]-)*)(<[^<>]+>|SPC|RET|TAB|DEL|ESC|LFD|[^\s\p{C}])$/u

/** 一段键 → 统一写法;看不懂给 null。修饰键按 Emacs 的次序排(C- M- S- s-)。 */
function step(raw) {
  const m = TOKEN.exec(NAMED[raw] ?? raw)
  if (!m) return null
  const mods = new Set(m[1].split('-').filter(Boolean).map((c) => (c === 'H' ? 's' : c)))
  let base = NAMED[m[2]] ?? m[2]
  if (base === '<backtab>') mods.delete('S')
  // C-X 和 C-S-x 是同一记;M-X 照 Emacs 写成大写。
  if (/^[A-Z]$/.test(base) && mods.has('C')) {
    mods.add('S')
    base = base.toLowerCase()
  }
  if (/^[a-z]$/.test(base) && mods.has('S') && !mods.has('C')) {
    mods.delete('S')
    base = base.toUpperCase()
  }
  return ['C', 'M', 'S', 's'].filter((c) => mods.has(c)).map((c) => `${c}-`).join('') + base
}

/**
 * 一整串键 → 统一写法;看不懂给 null。
 * `<f1>` 和 `<help>` 打头的就是 `C-h` 那一组,`ESC x` 就是 `M-x`,只留一种写法。
 */
export function normKey(raw) {
  const parts = raw.trim().split(/\s+/).map(step)
  if (parts.length === 0 || parts.includes(null)) return null
  if (parts.length > 1 && (parts[0] === '<f1>' || parts[0] === '<help>')) parts[0] = 'C-h'
  const out = []
  for (let i = 0; i < parts.length; i++) {
    const next = parts[i + 1]
    // `ESC ESC ESC` 是真按三下 ESC,`ESC M-:` 没有别的写法,都不合。
    if (parts[i] === 'ESC' && next && next !== 'ESC' && !/^(C-)?M-/.test(next)) {
      out.push(step(/^C-/.test(next) ? `C-M-${next.slice(2)}` : `M-${next}`))
      i++
    } else out.push(parts[i])
  }
  return out.join(' ')
}

const GLYPHS = { '⌃': 'ctrl+', '⌥': 'alt+', '⇧': 'shift+', '⌘': 'meta+' }
const GLYPH_KEYS = { '⎵': 'space', '⏎': 'enter', '⌫': 'backspace', '⌦': 'delete', '⇥': 'tab', '←': 'arrowleft', '→': 'arrowright', '↑': 'arrowup', '↓': 'arrowdown' }

/** 本仓文档的写法(`⌥M`、`⌃⇧-`)和 Selena 的签名(`ctrl+x`)→ Emacs 写法。已经是 Emacs 写法的原样还回去。 */
function fromOurs(raw) {
  const m = /^([⌃⌥⇧⌘]*)(.+)$/u.exec(raw)
  if (m && (m[1] || GLYPH_KEYS[m[2]])) return keyOf([...m[1]].map((g) => GLYPHS[g]).join('') + (GLYPH_KEYS[m[2]] ?? m[2].toLowerCase()))
  return /^(?:(?:ctrl|alt|shift|meta)\+)+[^\s]+$/.test(raw) ? keyOf(raw) : raw
}

/** 人打进来的:文档里怎么写就怎么认。`SPC g s`(Spacemacs 文档)、`⌥M g s`、`alt+m g s` 都是 `M-m g s`。 */
export const askedKey = (raw) => normKey(raw.trim().replace(/^SPC\s+/, `${LEADER} `).split(/\s+/).map(fromOurs).join(' '))

/** Emacs 里这三个和 RET / TAB / ESC 是同一个字符,绑的必是同一条;Selena 认的是按键,它们各是各的。 */
const SAME_CHAR = { 'C-m': 'RET', 'C-i': 'TAB', 'C-[': 'ESC' }
export const sameChar = (key) => key.split(' ').map((k) => SAME_CHAR[k] ?? k).join(' ')

/** `keySigs` 认得的都交给它;⌘(`s-`)是它没有的。 */
export const sigOf = (keySigs) => (key) =>
  key.split(' ').map((k) => (/^(?:[CMS]-)*s-/.test(k) ? `meta+${keySigs(k.replace('s-', ''))}` : keySigs(k))).join(' ')

const SHIFTED = Object.fromEntries([..."1!2@3#4$5%6^7&8*9(0)-_=+[{]}\\|;:'\"`~,<.>/?"].join('').match(/../g).map(([a, b]) => [a, b]))
const BACK = { space: 'SPC', enter: 'RET', tab: 'TAB', backspace: 'DEL', escape: 'ESC', pagedown: '<next>', pageup: '<prior>', delete: '<deletechar>', arrowleft: '<left>', arrowright: '<right>', arrowup: '<up>', arrowdown: '<down>', home: '<home>', end: '<end>', num: '1…9' }

/** Selena 的签名 → Emacs 写法,只给人看。 */
export const keyOf = (sig) => sig.split(' ').map((s) => {
  const mods = new Set(), parts = s.split('+')
  let base = parts.pop()
  for (const m of parts) mods.add(m)
  if (mods.has('shift')) {
    const plain = SHIFTED[base] ?? (/^[a-z]$/.test(base) && !mods.has('ctrl') ? base.toUpperCase() : base === 'tab' ? '<backtab>' : null)
    if (plain) {
      mods.delete('shift')
      base = plain
    }
  }
  base = BACK[base] ?? (/^f\d+$/.test(base) ? `<${base}>` : base)
  return `${mods.has('ctrl') ? 'C-' : ''}${mods.has('alt') ? 'M-' : ''}${mods.has('shift') ? 'S-' : ''}${mods.has('meta') ? 's-' : ''}${base}`
}).join(' ')

/** 签名 → 登记在它上面的那几条;`num` 占住 1–9,查具体数字也得查到。 */
export function indexKeys(rows) {
  const at = new Map(), groups = new Set()
  for (const r of rows) {
    at.set(r.sig, [...(at.get(r.sig) ?? []), r])
    const steps = r.sig.split(' ')
    for (let i = 1; i < steps.length; i++) groups.add(steps.slice(0, i).join(' '))
  }
  const num = (sig) => sig.replace(/(^|[ +])[1-9](?= |$)/g, '$1num')
  const hits = (sig) => at.get(sig) ?? at.get(num(sig)) ?? []
  return {
    hits,
    /** 它底下还有键。 */
    isGroup: (sig) => groups.has(sig),
    /** 还没按完这一串,前面几记就已经是一条命令了。 */
    cutBy: (sig) => {
      const steps = sig.split(' ')
      for (let i = steps.length - 1; i > 0; i--) {
        const hit = hits(steps.slice(0, i).join(' '))
        if (hit.length) return hit
      }
      return []
    }
  }
}

/** 前缀按到一半时有固定意思的键(leader.ts 的 resolveLeaderKey),登记表里没有。 */
export function insidePrefix(index, sig) {
  const steps = sig.split(' '), last = steps.pop()
  if (steps.length === 0 || !index.isGroup(steps.join(' '))) return null
  const label = { 'ctrl+h': '把这一层全列出来', 'shift+/': '把这一层全列出来', 'ctrl+g': '取消这个前缀', escape: '取消这个前缀', backspace: '退一层' }[last]
  return label ? { sig, what: `prefix ${last}`, label, layers: ['global'], how: '前缀' } : null
}

/** 豁免表的一条管不管这个键。`keys` 写死一个键,或者 `C-x 4 *` 这样管住整组;`cmds` 按命令名,也可以用 `*` 结尾。 */
export function ruleHits(rule, key, cmds) {
  const like = (pat, s) => (pat.endsWith('*') ? s.startsWith(pat.slice(0, -1)) : s === pat)
  return (rule.keys ?? []).some((k) => like(k, key)) || (rule.cmds ?? []).some((c) => cmds.length > 0 && cmds.every((x) => like(c, x)))
}

/**
 * 把一组 Emacs 键和 Selena 逐个对上。
 *
 * `theirs`:[{ key, cmds, from }],`cmds` 是几层都绑了时的全部候选(静态读不出谁赢),对上一个就算对上。
 * `same`:Emacs 命令名 → Selena 里算同一件事的那几个 `what`;名字一字不差的不用写。
 * `builtin(签名)`:系统和 Monaco 自带的,给一句说明;没有给 null。
 * `inPanels`:只在某块面板里管用的键。同一件事只在那里有时照样说出来,不报成没有。
 *
 * 判断有五种:
 *   same    做的是同一件事
 *   exempt  不一样,豁免表里有说法
 *   other   这个键在 Selena 里是别的事          ┐
 *   moved   同一件事在别的键上,或只在某块面板里 ├ 还没说法
 *   missing 没有这个键,也没有这件事            ┘
 */
export function compare({ theirs, rows, mx = [], same, exempt, sig, builtin = () => null, inPanels = [] }) {
  const index = indexKeys(rows)
  const equal = (cmd) => new Set([cmd, ...(same[cmd] ?? [])])
  const used = new Set()
  const out = theirs.map(({ key, cmds, from }) => {
    const s = sig(key)
    const inside = insidePrefix(index, s)
    const own = builtin(s)
    const ours = [...(index.hits(s).length ? index.hits(s) : inside ? [inside] : []), ...(own ? [{ sig: s, what: `builtin:${s}`, label: own, layers: ['global'], how: '自带' }] : [])]
    const cut = ours.length ? [] : index.cutBy(s)
    const names = new Set(cmds.flatMap((c) => [...equal(c)]))
    const base = { key, cmds, from, ours: ours.length ? ours : cut, cut: cut.length > 0, group: index.isGroup(s) }
    if (ours.some((r) => names.has(r.what))) return { ...base, verdict: 'same' }
    const native = [...names].filter((w) => w.startsWith('builtin:') && builtin(w.slice(8))).map((w) => w.slice(8))
    const at = [...new Set([...rows.filter((r) => names.has(r.what)).map((r) => r.sig), ...native].map(keyOf))]
    const inMx = mx.filter((m) => names.has(m.what)).map((m) => m.what)
    const local = [...new Set(inPanels.filter((r) => names.has(r.what)).map((r) => `${r.layers[0]} 里的 ${keyOf(r.sig)}`))]
    const seen = { ...base, at, mx: inMx, local }
    const rule = exempt.find((r) => ruleHits(r, key, cmds))
    if (rule) {
      used.add(rule)
      return { ...seen, verdict: 'exempt', why: rule.why }
    }
    return { ...seen, verdict: ours.length || cut.length || base.group ? 'other' : at.length || inMx.length || local.length ? 'moved' : 'missing' }
  })
  return { rows: out, stale: exempt.filter((r) => !used.has(r)) }
}

/**
 * 把一长串「没有」收成几行:整组都没有的(`M-m a o J …`)并到最短的那个前缀上,
 * 按到一半就已经是一条命令的(`M-m x …`)并到那条命令上。不足三个的照样逐个列。
 */
export function fold(rows, all) {
  const under = (p, r) => r.key.startsWith(`${p} `)
  const out = [], done = new Set()
  for (const r of rows) {
    if (done.has(r)) continue
    const steps = r.key.split(' ')
    let hit = null
    for (let i = 1; i < steps.length && !hit; i++) {
      const p = steps.slice(0, i).join(' ')
      const kids = all.filter((x) => under(p, x))
      if (kids.length < 3) break
      const whole = r.verdict === 'missing' ? kids.every((x) => x.verdict === 'missing') : r.cut && keyOf(r.ours[0].sig) === p
      if (whole) hit = { prefix: p, kids: rows.filter((x) => under(p, x)) }
    }
    if (!hit) { out.push(r); continue }
    for (const x of hit.kids) done.add(x)
    out.push({ ...r, prefix: hit.prefix, kids: hit.kids })
  }
  return out
}

/** 裸 Emacs 与 Spacemacs 的全局键合成一张:Spacemacs 改过的以它为准,同时记着原来是什么。 */
export function globalKeys(vanilla, spacemacs) {
  const out = new Map()
  for (const [key, cmd] of Object.entries(vanilla.maps.global)) out.set(key, { key, cmds: [cmd], from: ['Emacs'] })
  for (const [map, lead] of [['global', ''], [LEADER, `${LEADER} `]]) {
    const seen = new Map()
    for (const { key, cmds, layer } of layerRows(spacemacs, map)) {
      const e = seen.get(key) ?? { key: lead + key, cmds: [], from: [] }
      for (const c of cmds) if (!e.cmds.includes(c)) e.cmds.push(c)
      e.from.push(layer)
      seen.set(key, e)
    }
    for (const e of seen.values()) out.set(e.key, e)
  }
  // 换掉的那条排前面;原来那条留作候选 —— 换不换得成静态读不出来(有的只在弹窗开着时换)。
  for (const e of out.values()) {
    const to = e.cmds.flatMap((c) => remapsOf(spacemacs, c))
    if (to.length) Object.assign(e, { cmds: [...new Set([...to.flatMap((r) => r.cmds), ...e.cmds])], from: [...e.from.filter((f) => f !== 'Emacs'), ...to.map((r) => r.layer)] })
  }
  // 裸 Emacs 的 M-m(到行首第一个字)被 Spacemacs 拿去当前缀了。
  out.delete(LEADER)
  // `+名字` 是组的名字,不是命令。
  return [...out.values()].filter((e) => e.cmds.some((c) => !c.startsWith('+'))).map((e) => ({ ...e, cmds: e.cmds.filter((c) => !c.startsWith('+')) }))
}

/** Spacemacs 按命令换掉的(`[remap 旧命令]`):旧命令在哪个键上,哪个键就跟着变。 */
export const remapsOf = (spacemacs, cmd) => Object.entries(spacemacs.remap ?? {}).filter(([, m]) => m[cmd]).map(([layer, m]) => ({ layer, cmds: [m[cmd]].flat() }))

/** spacemacs-keys.json 里一张图的每一行。 */
export function* layerRows(spacemacs, map) {
  for (const [layer, keys] of Object.entries(spacemacs.maps[map] ?? {})) for (const [key, v] of Object.entries(keys)) yield { layer, key, cmds: [v].flat() }
}
