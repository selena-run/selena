// keys.sh 的正文:把三份表读进来、对上、打出来。换算和比较在 keys-diff.mjs。

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { EXEMPT, PANEL_EXEMPT } from './keys-exempt.mjs'
import { LEADER, askedKey, compare, fold, globalKeys, indexKeys, insidePrefix, keyOf, layerRows, remapsOf, sameChar, sigOf } from './keys-diff.mjs'
import { NATIVE, SAME } from './keys-same.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '../..')
const json = (name) => JSON.parse(readFileSync(join(HERE, name), 'utf8'))

/**
 * Spacemacs 有几处键写在变量里,跑起来才知道是哪个。导出脚本只读源码不运行,读不到它们
 * (spacemacs-keys.json 的 `unread` 数的就是这种),照出厂值补在这儿。
 */
export const RUNTIME = [
  // `dotspacemacs-emacs-command-key`,出厂是 SPC;绑它的在 layers/+completion/helm/packages.el。
  { map: 'M-m', key: 'SPC', cmd: 'spacemacs/helm-M-x-fuzzy-matching', layer: 'helm' }
]

/** 导出的那份加上 {@link RUNTIME},不动原来那份。导出里已经有了就抛:留着两份迟早说得不一样。 */
export function withRuntime(spacemacs) {
  const maps = { ...spacemacs.maps }
  for (const { map, key, cmd, layer } of RUNTIME) {
    if (Object.values(maps[map] ?? {}).some((keys) => key in keys)) throw new Error(`导出的表里已经有 ${map} ${key} 了 —— 把 keys-cli.mjs 的 RUNTIME 里那条删掉`)
    maps[map] = { ...maps[map], [layer]: { ...maps[map]?.[layer], [key]: cmd } }
  }
  return { ...spacemacs, maps }
}

export const loadTables = () => ({ vanilla: json('vanilla-keys.json'), spacemacs: withRuntime(json('spacemacs-keys.json')) })

/** 从源码里认出一张没导出的键表。认不出来就抛:悄悄当成空表,会把它有的键全报成没有。 */
export function readTable(ts, text, name, file) {
  const src = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  let init
  for (const st of src.statements) if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (d.name.getText() === name) init = d.initializer
  const out = []
  const prop = (o, key) => o.properties.find((p) => p.name?.getText() === key)?.initializer
  if (init && ts.isObjectLiteralExpression(init)) for (const p of init.properties) out.push({ sig: p.name.text, what: p.name.text, label: '' })
  if (init && ts.isArrayLiteralExpression(init)) for (const o of init.elements) for (const k of prop(o, 'keys').elements) out.push({ sig: k.text, what: prop(o, 'cmd').text, label: prop(o, 'name').text })
  if (!out.length) throw new Error(`${file} 里找不到键表 ${name}(改了名字或写法?)—— keymap-selena.ts 的 HARDCODED 要跟着改`)
  return out
}

/** 现算 Selena 这一侧。普通 node 读不了 src 里的 ts,先用 esbuild 打成一份。 */
export async function loadSelena() {
  let esbuild, ts
  try {
    esbuild = (await import('esbuild')).default
    ts = (await import('typescript')).default
  } catch (e) {
    throw new Error(`要先装仓库的依赖(npm install):${e.message}`, { cause: e })
  }
  const built = esbuild.buildSync({ entryPoints: [join(HERE, 'keymap-selena.ts')], bundle: true, format: 'esm', platform: 'neutral', write: false, logLevel: 'error' })
  const m = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].contents).toString('base64')}`)
  const hard = m.HARDCODED.filter((h) => h.table).flatMap((h) =>
    readTable(ts, readFileSync(join(ROOT, h.file), 'utf8'), h.table, h.file).map((r) => ({ sig: r.sig, what: `${h.layer}:${r.what}`, label: r.label || `${h.name}(做什么看 ${h.file})`, layers: [h.layer], how: '面板键' }))
  )
  return { ...m, keys: [...m.keys, ...hard] }
}

/** 汉字占两格,`padEnd` 按字数补会对不齐。 */
const pad = (s, n) => s + ' '.repeat(Math.max(0, n - [...s].reduce((a, c) => a + (c > '\u2e7f' ? 2 : 1), 0)))

const named = (rows, how) => rows.filter((r) => how.includes(r.how))
const native = (selena, sig) => selena.builtin(sig) ?? NATIVE[sig] ?? null
const DIRECT = ['直接键', '附加键', '前缀', '附加前缀', '连按']

/** 逐个和 Emacs 的某个模式对的面板。`typing` 是能打字的,系统自带的编辑键在那儿才算数。helm 和 magit 有自己的量具(scripts/helm-oracle、scripts/magit-oracle),这里只供查询。 */
export function panels(selena) {
  const at = (layer) => selena.keys.filter((r) => r.layers.includes(layer) || (DIRECT.includes(r.how) && r.layers.includes('global')))
  // 后面两记不在回答表里,query-replace.ts 收到就结束。
  const answers = selena.keys.filter((r) => r.layers.includes('query-replace')).concat([selena.bindings.cancel, 'escape'].map((sig) => ({ sig, what: 'cancel', label: '不换了', layers: ['query-replace'], how: '面板键' })))
  return {
    dired: { title: '文件树', maps: ['dired'], layer: 'filetree', rows: at('filetree') },
    'special-mode': { title: '只读的正文', maps: ['special-mode'], layer: 'doc', rows: at('doc') },
    'view-mode': { title: '只读的正文(对着 view-mode)', maps: ['view-mode'], layer: 'doc', rows: at('doc') },
    'org-agenda': { title: '待办', maps: ['org-agenda'], layer: 'tasks', rows: at('tasks') },
    isearch: { title: '边打边找', maps: ['isearch'], layer: 'isearch', typing: true, rows: selena.keys.filter((r) => r.layers.includes('isearch') || (DIRECT.includes(r.how) && (r.what.startsWith('isearch-') || r.what === 'cancel'))) },
    'query-replace': { title: '逐个替换', maps: ['query-replace'], layer: 'query-replace', rows: answers },
    comint: { title: '输入框(对着 comint)', maps: ['comint'], layer: 'composer', typing: true, rows: at('composer') }
  }
}

/** 键写死在代码里、这儿读不到的那几处(给了 `layer` 就只说那一层的)。报成「没有」的时候一定要跟着说,不然那句「没有」是假话。 */
const blind = (selena, layer) => selena.HARDCODED.filter((h) => !h.table && (!layer || h.layer === layer)).map((h) => `${h.name}(${h.file})`).join('、')

/** 三份表对完的结果:全局那张,和每块面板各一张。 */
export function report(selena, vanilla, spacemacs) {
  const sig = sigOf(selena.keySigs)
  // 只在底栏那一行里认的键不算全局的。
  const rows = named(selena.keys, DIRECT).filter((r) => r.layers.some((l) => l !== 'minibuffer'))
  const opts = { same: SAME, mx: selena.mxOnly, sig, builtin: (s) => native(selena, s) }
  const out = { 全局: { title: '全局', blind: blind(selena), ...compare({ ...opts, theirs: globalKeys(vanilla, spacemacs), rows, exempt: EXEMPT, inPanels: selena.keys.filter((r) => !DIRECT.includes(r.how)) }) } }
  for (const [name, p] of Object.entries(panels(selena))) {
    const theirs = p.maps.flatMap((m) => Object.entries(vanilla.maps[m]).map(([key, cmd]) => ({ key, cmds: [cmd], from: ['Emacs'] })))
    out[name] = { title: p.title, blind: blind(selena, p.layer), ...compare({ ...opts, theirs, rows: p.rows, exempt: PANEL_EXEMPT[name] ?? [], ...(p.typing ? {} : { builtin: undefined }) }) }
  }
  return out
}

const TODO = ['other', 'moved', 'missing']
const HEAD = { other: '这个键在 Selena 里是别的事', moved: '这件事在 Selena 里换了个地方,或者只在某块面板里有', missing: '没有这个键,也没有这件事', exempt: '有意不同', same: '一样' }
const what = (r) => `${r.what}(${r.label === r.what ? '' : `${r.label} · `}${r.how} · ${r.layers.join('/')})`
const ours = (r) => (r.cut ? `按到 ${keyOf(r.ours[0].sig)} 就已经是 ` : '') + r.ours.map((o) => o.label).filter((l, i, a) => a.indexOf(l) === i).join(' / ') + (r.ours.length ? '' : r.group ? '一个前缀' : '')
/** 最多列四处,键少的在前;到处都有的话,只在某块面板里的就不提了。 */
const place = (r) => {
  const any = [...(r.at ?? []).toSorted((a, b) => a.split(' ').length - b.split(' ').length), ...(r.mx ?? []).map((m) => `M-x ${m}`)]
  return (any.length ? any : (r.local ?? [])).slice(0, 4).join('、')
}
const line = (r) => {
  if (r.kids) {
    const cmds = [...new Set(r.kids.map((k) => k.cmds[0]))]
    return `  ${`${r.prefix} …`.padEnd(16)} ${r.kids.length} 个键:${cmds.slice(0, 4).join('、')}${cmds.length > 4 ? '……' : ''}${r.cut ? `  ${ours(r)}` : ''}`
  }
  const tail = r.verdict === 'same' ? r.ours.map((o) => o.label).filter((l, i, a) => a.indexOf(l) === i).join(' / ') : [r.why, ours(r) && `现在是:${ours(r)}`, place(r) && `同一件事在 ${place(r)}`].filter(Boolean).join(';')
  return `  ${r.key.padEnd(16)} ${`${r.cmds.join(' | ')}${r.from[0] === 'Emacs' ? '' : ` [${[...new Set(r.from)].join(' ')}]`}`.padEnd(48)} ${tail}`
}

function printReport(name, r, all) {
  const n = (v) => r.rows.filter((x) => x.verdict === v).length
  console.log(`\n== ${name}${r.title === name ? '' : ` ↔ ${r.title}`}:${r.rows.length} 个键,一样 ${n('same')},有意不同 ${n('exempt')},还没说法 ${TODO.reduce((a, v) => a + n(v), 0)}`)
  for (const v of all ? [...TODO, 'exempt', 'same'] : TODO) {
    if (!n(v)) continue
    console.log(`\n${HEAD[v]}(${n(v)})`)
    const rows = r.rows.filter((y) => y.verdict === v)
    for (const x of all ? rows : fold(rows, r.rows)) console.log(line(x))
  }
  if (r.blind) console.log(`\n看不到的:${r.blind} —— 键写死在代码里,报成没有之前先去看一眼`)
  for (const s of r.stale) console.log(`\n豁免表里这条已经用不上了,删掉:${[...(s.keys ?? []), ...(s.cmds ?? [])].join(' ')} —— ${s.why}`)
}

/** 查一个键:三边各是什么、结论、还有哪些面板单独用它。 */
export function lookup(key, selena, vanilla, spacemacs, full) {
  const sig = sigOf(selena.keySigs)(key), out = [key]
  const say = (k, v) => out.push(`  ${pad(k, 12)}${v}`)
  const direct = named(selena.keys, DIRECT)
  if (sameChar(key) !== key) {
    const on = selena.keys.filter((r) => r.sig === sig)
    out.push(`  Emacs 里它和 ${sameChar(key)} 是同一个字符,绑的必是同一条。Selena 认的是按键,这一记是另一记:${on.length ? on.map(what).join(' / ') : '没绑'}`)
    return `${out.join('\n')}\n\n${lookup(sameChar(key), selena, vanilla, spacemacs, full)}`
  }
  const sp = [...layerRows(spacemacs, 'global')].filter((r) => r.key === key).concat(key.startsWith(`${LEADER} `) ? [...layerRows(spacemacs, LEADER)].filter((r) => `${LEADER} ${r.key}` === key) : [])
  const under = (k) => k.startsWith(`${key} `)
  const spKeys = [...[...layerRows(spacemacs, 'global')].map((r) => r.key), ...[...layerRows(spacemacs, LEADER)].map((r) => `${LEADER} ${r.key}`)]
  say('Emacs', vanilla.maps.global[key] ?? (Object.keys(vanilla.maps.global).some(under) ? '一组,看下面各条' : '没绑'))
  // 当前模式自己的那一组挂在 M-m m 和 C-M-m 底下,每个模式一套。
  const major = key === `${LEADER} m` || key === 'C-M-m'
  const remaps = (sp.length ? sp.flatMap((r) => r.cmds) : [vanilla.maps.global[key]]).flatMap((c) => remapsOf(spacemacs, c).map((r) => `${c} 换成了 ${r.cmds.join(' | ')} [${r.layer}]`))
  say('Spacemacs', [...sp.map((r) => `${r.cmds.join(' | ')} [${r.layer}]`), ...remaps].join(' / ') || (major ? '当前模式自己的一组,各模式不同:查 M-m m 加后面那一记' : spKeys.some(under) ? '一组,看下面各条' : '没改'))
  const index = indexKeys(direct), inside = insidePrefix(index, sig)
  const hit = index.hits(sig).length ? index.hits(sig) : inside ? [inside] : []
  const cut = index.cutBy(sig)
  say('Selena', hit.length ? hit.map(what).join(' / ') : cut.length ? `按到 ${keyOf(cut[0].sig)} 就已经是 ${cut.map(what).join(' / ')}` : index.isGroup(sig) ? '一组,看下面各条' : native(selena, sig) ? `自带:${native(selena, sig)}` : '没绑')
  // M-m 底下的全在登记表里,用不着说。
  if (!hit.length && !cut.length && !index.isGroup(sig) && !native(selena, sig) && !key.startsWith(LEADER)) say('看不到的', `${blind(selena)}`)
  const r = full.全局.rows.find((x) => x.key === key)
  if (r) {
    say('结论', { same: '一样', exempt: `有意不同:${r.why}` }[r.verdict] ?? `还没说法:${HEAD[r.verdict]}`)
    if (place(r)) say('同一件事在', place(r))
  } else if (!major) say('结论', full.全局.rows.some((x) => under(x.key)) ? '是一组,看下面各条' : '真 Emacs 和 Spacemacs 都没绑它')
  // 只在某个模式、某块面板里才有的。
  const inMajor = key.replace(`${LEADER} m `, 'C-M-m ')
  const modes = [
    ...Object.entries(vanilla.maps).filter(([m, ks]) => m !== 'global' && ks[key]).map(([m, ks]) => `${m} ${ks[key]}`),
    ...Object.keys(spacemacs.maps).filter((m) => m !== 'global' && m !== LEADER).flatMap((m) => [...layerRows(spacemacs, m)].filter((x) => (m.startsWith('C-M-m ') ? `C-M-m ${x.key}` === inMajor : x.key === key)).map((x) => `${m.replace('C-M-m ', '')} ${x.cmds.join(' | ')} [${x.layer}]`))
  ]
  if (modes.length) say('各模式里', modes.join(';'))
  const own = selena.keys.filter((x) => !DIRECT.includes(x.how) && x.sig === sig)
  if (own.length) say('各面板里', own.map(what).join(';'))
  for (const [name, p] of Object.entries(full)) {
    const x = name === '全局' ? null : p.rows.find((y) => y.key === key)
    if (x) say('', `${name} ↔ ${p.title}:${{ same: '一样', exempt: `有意不同:${x.why}` }[x.verdict] ?? `还没说法:${HEAD[x.verdict]}`}`)
  }
  const kids = [...full.全局.rows.filter((x) => under(x.key)).map((x) => `    ${x.key.padEnd(14)} ${x.cmds.join(' | ').padEnd(44)} ${x.verdict === 'same' ? '一样' : x.verdict === 'exempt' ? `有意不同:${x.why}` : `还没说法 ${ours(x) ? `现在是:${ours(x)}` : place(x) ? `同一件事在 ${place(x)}` : '没有'}`}`)]
  const known = new Set(full.全局.rows.map((x) => sigOf(selena.keySigs)(x.key)))
  const extra = direct.filter((x) => x.how !== '连按' && x.sig.startsWith(`${sig} `) && !known.has(x.sig)).map((x) => `    ${keyOf(x.sig).padEnd(14)} ${''.padEnd(44)} Selena 自己的:${x.label}`)
  if (kids.length + extra.length) out.push('  底下:', ...new Set([...kids, ...extra]))
  return out.join('\n')
}

/** 按命令名查:Emacs / Spacemacs 把它放在哪些键上,Selena 那件事在哪。 */
function find(name, selena, vanilla, spacemacs) {
  const hit = (c) => c.includes(name)
  const out = []
  for (const [m, ks] of Object.entries(vanilla.maps)) for (const [k, c] of Object.entries(ks)) if (hit(c)) out.push(`  Emacs      ${`${m} ${k}`.padEnd(34)} ${c}`)
  for (const m of Object.keys(spacemacs.maps)) for (const r of layerRows(spacemacs, m)) if (r.cmds.some(hit)) out.push(`  Spacemacs  ${`${m} ${r.key}`.padEnd(34)} ${r.cmds.join(' | ')} [${r.layer}]`)
  for (const [layer, m] of Object.entries(spacemacs.remap)) for (const [old, to] of Object.entries(m)) if ([to].flat().some(hit)) out.push(`  Spacemacs  ${`${old} 在的那些键`.padEnd(32)} ${[to].flat().join(' | ')} [${layer}]`)
  const names = new Set([name, ...Object.entries(SAME).filter(([c]) => hit(c)).flatMap(([, w]) => w)])
  for (const r of selena.keys) if (hit(r.what) || names.has(r.what)) out.push(`  Selena     ${keyOf(r.sig).padEnd(34)} ${what(r)}`)
  for (const r of selena.mxOnly) if (hit(r.what) || names.has(r.what)) out.push(`  Selena     ${'只在 M-x 里'.padEnd(34)} ${r.what}(${r.label})`)
  return [name, ...(out.length ? out : ['  三边都没有叫这个名字的'])].join('\n')
}

const USAGE = `能用的:'M-m g s'(查键)、magit-status(查命令名)、--all、--map 名字、--dump(重导,只能打头);写法见 keys.sh 开头`

async function main(argv) {
  const odd = argv.filter((a) => a.startsWith('--') && a !== '--all' && a !== '--map')
  if (odd.length) throw new Error(`不认识 ${odd.join(' ')}。${USAGE}`)
  const { vanilla, spacemacs } = loadTables(), selena = await loadSelena()
  const full = report(selena, vanilla, spacemacs)
  const asked = argv.filter((a) => !a.startsWith('--')), all = argv.includes('--all')
  console.log(`Emacs ${vanilla.emacs} · Spacemacs ${spacemacs.commit.slice(0, 8)}(${spacemacs.date})· Selena 现算(出厂键位)`)
  if (argv.includes('--map')) {
    if (!asked.length) throw new Error(`--map 后面要给名字。有:${Object.keys(full).join('、')}`)
    for (const name of asked) {
      if (!full[name]) throw new Error(`没有「${name}」这张。有:${Object.keys(full).join('、')}`)
      printReport(name, full[name], all)
    }
    return
  }
  if (asked.length) {
    for (const a of asked) {
      const key = askedKey(a)
      console.log(`\n${key ? lookup(key, selena, vanilla, spacemacs, full) : /^[\w/+:.*-]{3,}$/.test(a) ? find(a, selena, vanilla, spacemacs) : `${a}\n  看不懂这个写法。键照 Emacs 写:C-x C-f、M-m g s、M-<left>、s-z、<f3>`}`)
    }
    return
  }
  printReport('全局', full.全局, all)
  console.log('\n各面板(细看用 --map 名字):')
  for (const [name, r] of Object.entries(full).slice(1)) {
    console.log(`  ${name.padEnd(14)} ↔ ${r.title}:一样 ${r.rows.filter((x) => x.verdict === 'same').length},有意不同 ${r.rows.filter((x) => x.verdict === 'exempt').length},还没说法 ${r.rows.filter((x) => TODO.includes(x.verdict)).length}${r.stale.length ? `,豁免表里 ${r.stale.length} 条用不上了` : ''}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // 接了 `| head` 时对面先关,不算出错。
  process.stdout.on('error', (e) => process.exit(e.code === 'EPIPE' ? 0 : 1))
  main(process.argv.slice(2)).catch((e) => {
    console.error(e.message)
    process.exit(1)
  })
}
