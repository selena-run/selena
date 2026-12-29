// key-arrival-probe.mjs 里和平台无关的那一半:要按哪些键、每一记落在哪儿、两列怎么并排。
// 不是探针,别登记进 probes.mjs。测试在 key-arrival-list.test.mjs。

/** 一按下去收不回来、或者根本不归 Selena 的几记。清单里出现也不按。 */
const NEVER = new Set(['meta+q', 'meta+h', 'meta+alt+h', 'meta+alt+w', 'meta+shift+w', 'meta+m'])

/**
 * 最可能被系统、或者带全局快捷键的软件拿去的几记,排在最后按:它们真被拿走的话,前台多半跟着换了人,
 * 这一趟就停在那儿 —— 停之前别的都已经量完。⌃数字和 ⌃← ⌃→ 是「切换桌面」,⌃↑ ⌃↓ 是调度中心,
 * ⌃⎵ ⌃⌥⎵ 是「选择输入法」,⌥⎵ 是各家启动器爱用的,⌘⇧/ 是「帮助」菜单,F3 F4 归调度中心和聚焦。
 */
const RISKY = /^(ctrl\+([0-9]|arrow(left|right|up|down))|(.+\+)?space|f[34]|meta\+shift\+\/)$/

/**
 * 要按的键,一记一行。
 *
 * @param direct  默认键位 { 命令: 签名 }(空串 = 没有直接键)
 * @param aliases 附加键 [{ key, action }]
 * @param roots   前缀根 [{ sig }]
 * @param paths   前缀路径 ['ctrl+x ctrl+s', …]:只取里面带 ⌘⌃⌥ 的那几段,裸字母归 ime-keys 管
 * @param name    命令 → 给人看的名字
 */
export function arrivalKeys({ direct, aliases, roots, paths, name = (id) => id }) {
  const rows = new Map()
  const add = (sig, what) => {
    if (sig.endsWith('num')) {
      for (let n = 1; n <= 9; n++) add(sig.replace(/num$/, String(n)), what)
      return
    }
    if (NEVER.has(sig)) return
    if (!rows.has(sig)) rows.set(sig, new Set())
    rows.get(sig).add(what)
  }
  for (const [id, sig] of Object.entries(direct)) if (sig) add(sig, name(id))
  // `num` 是给标签编号的 1–9,数字参数还认 0。
  if (direct['digit-argument']) add(direct['digit-argument'].replace(/num$/, '0'), name('digit-argument'))
  for (const { key, action } of aliases) add(key, name(action))
  for (const { sig } of roots) add(sig, '前缀')
  for (const p of paths) for (const step of p.split(' ')) if (/(meta|ctrl|alt)\+/.test(step)) add(step, `${pretty(p)} 里的一段`)
  return [...rows].map(([sig, what]) => ({ sig, what: [...what][0], risky: RISKY.test(sig) }))
}

const CAPS = { meta: '⌘', ctrl: '⌃', alt: '⌥', shift: '⇧', space: '⎵', enter: '⏎', tab: '⇥', backspace: '⌫', arrowleft: '←', arrowright: '→', arrowup: '↑', arrowdown: '↓' }
/** 签名或一整条前缀路径画成键帽。 */
export const pretty = (path) =>
  path
    .split(' ')
    .map((sig) => sig.split('+').map((k) => CAPS[k] ?? k.toUpperCase()).join(''))
    .join(' ')

/** 按完一记之后看到的 → 一句话。`OK` = 主进程和页面都收到了,而且就是这一记。 */
export const OK = '到'
export function landed(sig, { main = '', page = '', composing = false, source = '', lost = false }) {
  const got = main || page
  const said = !got
    ? '没到'
    : composing // 组字中页面看到的键名是 Process,别当成「变成了别的键」
      ? '到了,但进了组字'
      : got !== sig || (page && page !== got)
        ? `变成了 ${pretty(got !== sig ? got : page)}`
        : !page
          ? '到了主进程,没到页面'
          : !main
            ? '到了页面,没到主进程'
            : OK
  return [said, source && `输入法被切到 ${source}`, lost && '键盘焦点被别的窗口拿走'].filter(Boolean).join(';')
}

/** 两列一比,多半是谁拿走的。只看一趟的读数,是推断;有一边没按就不猜。 */
export function blame(his, abc) {
  if (!his || !abc || (his === OK && abc === OK)) return ''
  if (abc === OK) return '输入法'
  if (his === abc) return '系统、别的软件,或 Electron 自己'
  if (his === OK) return '只在 ABC 下这样'
  return '两边不一样,分开看'
}

const width = (s) => [...s].reduce((n, c) => n + (/[⺀-鿿豈-﫿︰-﹏＀-｠]/.test(c) ? 2 : 1), 0)
/** 几列文字对齐成表。中文算两格。 */
export function table(rows) {
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => width(r[i]))))
  return rows.map((r) => r.map((c, i) => c + ' '.repeat(w[i] - width(c))).join('  ').trimEnd()).join('\n')
}

/**
 * 整张清单。`cols` 是 [{ name, seen: Map<签名, 那句话> }],一列(他用的就是 ABC)或两列。
 * 半路停下的话,哪怕只按了一边,出了问题的也列出来;没按完的单独说,不混进「都到了」。
 */
export function arrivalReport(keys, cols) {
  const said = (k) => cols.map((c) => c.seen.get(k.sig))
  const bad = keys.filter((k) => said(k).some((s) => s && s !== OK))
  const good = keys.filter((k) => said(k).every((s) => s === OK))
  const part = keys.filter((k) => !bad.includes(k) && !good.includes(k))
  const two = cols.length === 2
  const caps = (list) => `${list.length} 记:${list.map((k) => pretty(k.sig)).join('  ')}`
  const out = []
  if (bad.length) {
    out.push(
      table([
        ['键', '是什么', ...cols.map((c) => c.name), ...(two ? ['多半是谁拿走的(推断)'] : [])],
        ...bad.map((k) => [pretty(k.sig), k.what, ...said(k).map((s) => s ?? '没按'), ...(two ? [blame(...said(k))] : [])])
      ])
    )
  }
  if (good.length) out.push(`${two ? '两边都' : ''}到了的 ${caps(good)}`)
  if (part.length) out.push(`没有按完的 ${caps(part)}`)
  return out.join('\n\n')
}
