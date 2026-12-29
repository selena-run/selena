// 键位对照的换算、比较,和那两张手写的表。错了不会有别的东西红:它只会把已经有的键报成没有。
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { beforeAll, describe, expect, it } from 'vitest'
import { RUNTIME, loadSelena, loadTables, lookup, panels, readTable, report, withRuntime } from './keys-cli.mjs'
import { askedKey, compare, fold, globalKeys, indexKeys, keyOf, layerRows, normKey, remapsOf, ruleHits, sigOf } from './keys-diff.mjs'
import { assertPublic, print, shapeSpacemacs, shapeVanilla } from './keys-dump.mjs'
import { EXEMPT, PANEL_EXEMPT } from './keys-exempt.mjs'
import { NATIVE, SAME } from './keys-same.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url)), ROOT = join(HERE, '../..')
const text = (name) => readFileSync(join(HERE, name), 'utf8')
const exported = JSON.parse(text('spacemacs-keys.json')), { vanilla, spacemacs } = loadTables()

let selena, sig, full
beforeAll(async () => {
  selena = await loadSelena()
  sig = sigOf(selena.keySigs)
  full = report(selena, vanilla, spacemacs)
}, 60_000)
const verdict = (key, map = '全局') => full[map].rows.find((r) => r.key === key)?.verdict

describe('键的写法', () => {
  it.each([
    ['C-X C-F', 'C-S-x C-S-f'], ['M-S-g', 'M-G'], ['<return>', 'RET'], ['S-<tab>', '<backtab>'], ['H-s', 's-s'],
    ['M-C-f', 'C-M-f'], ['<f1> k', 'C-h k'], ['<f1>', '<f1>'], ['ESC x', 'M-x'], ['ESC C-f', 'C-M-f'], ['ESC ESC ESC', 'ESC ESC ESC'],
    ['C-x ESC ESC', 'C-x ESC ESC'], ['ESC M-:', 'ESC M-:'], ['  M-m   g s ', 'M-m g s']
  ])('%s → %s', (raw, want) => expect(normKey(raw)).toBe(want))

  it('看不懂的给 null,不猜', () => {
    for (const raw of ['', 'foo', 'C-xx', 'X-a', 'C-x foo']) expect(normKey(raw)).toBeNull()
  })

  it('SPC 打头当成 M-m,单按空格还是空格', () => {
    expect(askedKey('SPC g S')).toBe('M-m g S')
    expect(askedKey('SPC')).toBe('SPC')
  })

  it.each([
    ['⌥M g S', 'M-m g S'], ['⌃X ⌃F', 'C-x C-f'], ['⌃⇧-', 'C-_'], ['⌥⇧/', 'M-?'], ['⌥<', 'M-<'], ['⌃⎵', 'C-SPC'], ['⌥←', 'M-<left>'], ['⏎', 'RET'], ['⇧⇥', '<backtab>'], ['⌘Z', 's-z'], ['⌃⇧C', 'C-S-c'],
    ['ctrl+x ctrl+f', 'C-x C-f'], ['alt+m g S', 'M-m g S'], ['ctrl+alt+shift+5', 'C-M-%'], ['shift+g', 'G'], ['+', '+'], ['C-+', 'C-+']
  ])('文档和代码里的写法也认:%s 就是 %s', (raw, want) => expect(askedKey(raw)).toBe(want))

  it.each([
    ['C-x C-f', 'ctrl+x ctrl+f'], ['M-m g S', 'alt+m g shift+s'], ['C-_', 'ctrl+shift+-'], ['M-<', 'alt+shift+,'], ['C-SPC', 'ctrl+space'], ['C-@', 'ctrl+shift+2'],
    ['s-z', 'meta+z'], ['s-Z', 'meta+shift+z'], ['M-s-h', 'meta+alt+h'], ['C-M-S-v', 'ctrl+alt+shift+v'], ['M-<left>', 'alt+arrowleft'], ['<backtab>', 'shift+tab'], ['C-M-%', 'ctrl+alt+shift+5']
  ])('%s 就是 Selena 的 %s', (key, want) => expect(sig(key)).toBe(want))

  it('两份表里每个键换过去再换回来,还是同一记', () => {
    const keys = [...Object.values(vanilla.maps).flatMap(Object.keys), ...Object.keys(spacemacs.maps).flatMap((m) => [...layerRows(spacemacs, m)].map((r) => r.key))]
    expect(keys.length).toBeGreaterThan(1500)
    expect(keys.filter((k) => sig(keyOf(sig(k))) !== sig(k))).toEqual([])
    expect(keys.filter((k) => normKey(k) !== k)).toEqual([])
  })
})

describe('比较', () => {
  const row = (s, what, more) => ({ sig: s, what, label: what, layers: ['global'], how: '直接键', ...more })
  const one = (key, cmds, over) => {
    const r = compare({ theirs: [{ key, cmds: [cmds].flat(), from: ['Emacs'] }], rows: [], same: {}, exempt: [], sig, ...over })
    return { ...r.rows[0], stale: r.stale }
  }

  it('名字一样、表里说是一件事、系统自带,都算一样', () => {
    expect(one('C-k', 'kill-line', { rows: [row('ctrl+k', 'kill-line')] }).verdict).toBe('same')
    expect(one('C-l', 'recenter-top-bottom', { rows: [row('ctrl+l', 'recenter')], same: { 'recenter-top-bottom': ['recenter'] } }).verdict).toBe('same')
    expect(one('DEL', 'delete-backward-char', { same: { 'delete-backward-char': ['builtin:backspace'] }, builtin: (s) => (s === 'backspace' ? '删除' : null) }).verdict).toBe('same')
  })

  it('几层都绑了,对上一个就算', () => {
    expect(one('C-a', ['x', 'y'], { rows: [row('ctrl+a', 'y')] }).verdict).toBe('same')
  })

  it('同一个键登记了几条,任一条对上都算', () => {
    expect(one('C-s', 'b', { rows: [row('ctrl+s', 'a'), row('ctrl+s', 'b')] }).verdict).toBe('same')
  })

  it('不一样的分三种:键上是别的事、在别处、没有', () => {
    const rows = [row('ctrl+o', 'other'), row('alt+q', 'fill')]
    expect(one('C-o', 'open-line', { rows }).verdict).toBe('other')
    expect(one('C-q', 'fill', { rows })).toMatchObject({ verdict: 'moved', at: ['M-q'] })
    expect(one('C-q', 'fill', { mx: [{ what: 'fill' }] })).toMatchObject({ verdict: 'moved', mx: ['fill'] })
    expect(one('C-q', 'quoted-insert', { rows }).verdict).toBe('missing')
  })

  it('只在某块面板里有的说出在哪儿,不报成没有', () => {
    expect(one('M-m g S', 'magit-stage-files', { inPanels: [row('s', 'magit-stage-files', { layers: ['magit'] })] })).toMatchObject({ verdict: 'moved', local: ['magit 里的 s'] })
  })

  it('还没按完就已经是一条命令的,说出断在哪儿', () => {
    expect(one('M-m x t c', 'transpose-chars', { rows: [row('alt+m x', 'run-command')] })).toMatchObject({ verdict: 'other', cut: true, ours: [{ what: 'run-command' }] })
  })

  it('num 占住 1–9,不占 0', () => {
    const rows = [row('alt+m num', 'select-panel')]
    expect(one('M-m 3', 'select-panel', { rows }).verdict).toBe('same')
    expect(one('M-m 0', 'select-panel', { rows }).verdict).toBe('moved')
  })

  it('前缀按到一半的固定键算数,只在真有这个前缀时', () => {
    const rows = [row('ctrl+h k', 'describe-key')], same = { 'help-for-help': ['prefix ctrl+h'] }
    expect(one('C-h C-h', 'help-for-help', { rows, same }).verdict).toBe('same')
    expect(one('C-x C-h', 'help-for-help', { rows, same }).verdict).toBe('missing')
  })

  it('豁免:先看是不是一样,再看豁免;用不上的点出来', () => {
    const rule = { keys: ['C-x 4 *'], cmds: ['calc-*'], why: '没有落点' }
    expect(one('C-x 4 f', 'find-file-other-window', { exempt: [rule] })).toMatchObject({ verdict: 'exempt', why: '没有落点', stale: [] })
    expect(one('C-x 4 f', 'a', { exempt: [rule], rows: [row('ctrl+x 4 f', 'a')] })).toMatchObject({ verdict: 'same', stale: [rule] })
    expect(one('C-x 4', 'a', { exempt: [rule] }).verdict).toBe('missing')
    expect(ruleHits(rule, 'C-x *', ['calc-dispatch'])).toBe(true)
    // 几条候选里只有一条在豁免名单上,不能把整个键放过去。
    expect(ruleHits(rule, 'C-x *', ['calc-dispatch', 'other'])).toBe(false)
  })

  it('整组都没有才并成一行', () => {
    const miss = (key) => ({ key, cmds: ['x'], verdict: 'missing' }), has = (key) => ({ key, cmds: ['x'], verdict: 'same' })
    const all = [miss('M-m a b c'), miss('M-m a b d'), miss('M-m a b e'), has('M-m a z'), miss('M-m q a'), miss('M-m q b')]
    const rows = fold(all.filter((r) => r.verdict === 'missing'), all)
    expect(rows.map((r) => r.prefix ?? r.key)).toEqual(['M-m a b', 'M-m q a', 'M-m q b'])
    expect(rows[0].kids).toHaveLength(3)
  })

  it('Spacemacs 改过的以它为准;组名不是命令;M-m 自己是前缀', () => {
    const out = globalKeys({ maps: { global: { 'C-x 1': 'delete-other-windows', 'M-m': 'back-to-indentation', 'C-f': 'forward-char' } } }, { maps: { global: { a: { 'C-x 1': 'max' } }, 'M-m': { b: { g: '+git', 'g s': ['+x', 'status'] }, c: { 'g s': 'status2' } } } })
    expect(out.map((r) => [r.key, r.cmds])).toEqual([['C-x 1', ['max']], ['C-f', ['forward-char']], ['M-m g s', ['status', 'status2']]])
  })
})

describe('Spacemacs 按命令换掉的', () => {
  it('旧命令在哪个键上,哪个键就跟着变;原来那条留作候选', () => {
    const sp = { remap: { b: { fill: 'unfill' }, c: { fill: 'other', max: 'max2' } }, maps: { global: { a: { 'C-x 1': 'max' } } } }
    const out = globalKeys({ maps: { global: { 'M-q': 'fill', 'C-f': 'forward-char' } } }, sp)
    expect(out.map((r) => [r.key, r.cmds, r.from])).toEqual([['M-q', ['unfill', 'other', 'fill'], ['b', 'c']], ['C-f', ['forward-char'], ['Emacs']], ['C-x 1', ['max2', 'max'], ['a', 'c']]])
    expect(remapsOf(sp, 'forward-char')).toEqual([])
  })

  it('查得到,不说「没改」', () => {
    expect(lookup('M-q', selena, vanilla, spacemacs, full)).toMatch(/Spacemacs +fill-paragraph 换成了 unfill-toggle \[better-defaults\]/)
    expect(verdict('C-g')).toBe('same')
  })
})

describe('键写在变量里、导出读不到的那几处', () => {
  it('⌥M ⎵ 是 M-x:三边都说得出来,不报成没绑', () => {
    expect(lookup('M-m SPC', selena, vanilla, spacemacs, full)).toMatch(/Spacemacs +spacemacs\/helm-M-x-fuzzy-matching \[helm\]\n +Selena +run-command[^]*结论 +一样/)
    expect(verdict('M-m SPC')).toBe('same')
  })

  it('补的都是导出里没有的;哪天导得出来了就抛,叫人把这儿那条删掉', () => {
    const had = structuredClone(exported)
    expect(withRuntime(exported)).not.toBe(exported)
    expect(exported).toEqual(had)
    for (const r of RUNTIME) {
      expect(exported.unread[r.layer]).toBeGreaterThan(0)
      const dumped = { ...exported, maps: { ...exported.maps, [r.map]: { ...exported.maps[r.map], other: { [r.key]: 'x' } } } }
      expect(() => withRuntime(dumped)).toThrow(/M-m SPC.*RUNTIME/)
    }
  })
})

describe('Selena 这一侧', () => {
  it('前缀那几百条,和产品自己逐记走出来的一样', () => {
    const rows = selena.keys.filter((r) => r.how === '前缀' || r.how === '附加前缀')
    expect(rows.length).toBeGreaterThan(100)
    // 同一串键几条命令按焦点在哪儿分,所以挨个层走一遍,有一层走到它就行。
    const walk = (r, layer) => {
      let seq = [], step
      for (const s of r.sig.split(' ')) {
        step = selena.describeStep({
          seq, sig: s.replace('num', '3'), digit: /(^|\+)num$/.test(s) ? 3 : null, stack: [...new Set(['global', layer])],
          bindings: selena.bindings, leaderKeys: selena.DEFAULT_LEADER_KEYS, leaderOn: true, mac: true
        })
        seq = step.seq
      }
      return step.kind === 'done' && step.desc.id
    }
    const wrong = rows.filter((r) => !r.layers.some((l) => walk(r, l) === r.what)).map((r) => [r.sig, r.what, r.layers.join('/')])
    expect(wrong).toEqual([])
  }, 30_000) // 一趟就要 5 秒上下,正好卡在默认上限

  it('附加键、附加前缀、单键、写死在代码里的,都没报成没有', () => {
    expect(selena.keys.some((r) => r.how === '附加键' && r.sig === 'ctrl+shift+-')).toBe(true) // C-_
    for (const key of ['M-m w TAB', 'M-m w <left>', 'M-m w k', 'M-m p r', 'M-m s b', 'M-m s d', 'M-m f y c', 'M-m f y d', 'M-m f c', 'M-m b f', 'M-m w /', 'M-m w v', 'M-m w V', 'M-m T s', 'M-m T n', 'M-m T N', 'C-x t r', 'M-m a o C i', 'M-m a o C c', 'C-x C-<left>', 'C-x C-<right>', 'M-m j w', 'M-m 0', 'C-x C-0', 'C-x C-+', 'C-x C-=', 'C-x C--']) expect([key, verdict(key)]).toEqual([key, 'same'])
    expect(verdict('M-m w l')).toBe('exempt')
    for (const key of ['C-_', 'C-/', 'C-x C-f', 'C-x b', 'C-h C-h', 'M-m TAB', 'M-m 3', 'M-m p f', 'C-M-SPC', 'RET', '<next>']) expect([key, verdict(key)]).toEqual([key, 'same'])
    expect(verdict('n', 'dired')).toBe('same')
    expect(verdict('C-w', 'isearch')).toBe('same')
    expect(verdict('y', 'query-replace')).toBe('same')
    expect(verdict('C-g', 'query-replace')).toBe('same')
    expect(verdict('M-p', 'comint')).toBe('same')
    for (const key of ['C-n', 'C-p', 'I', 'X']) expect([key, verdict(key, 'org-agenda')]).toEqual([key, 'same'])
    expect(verdict('SPC', 'isearch')).toBe('same')
  })

  it('⌃数字、⌃- 就是数字参数,0 也在内;⌥ ⌘ 上的说得出理由', () => {
    for (const key of ['C-0', 'C-5', 'C-9', 'C--']) expect([key, verdict(key)]).toEqual([key, 'same'])
    for (const key of ['M-5', 'M--', 'C-M-3', 's-1']) expect([key, verdict(key)]).toEqual([key, 'exempt'])
    // 豁免只盖住写明的那几个键:哪天 ⌃5 被别的事占了,得报出来。
    const { rows } = compare({ theirs: [{ key: 'C-5', cmds: ['digit-argument'], from: [] }], rows: [{ sig: 'ctrl+num', what: 'select-right-tab', label: '', layers: ['global'], how: '直接键' }], same: SAME, exempt: EXEMPT, sig })
    expect(rows[0].verdict).toBe('other')
  })

  it('⌃N / ⌃P 走行的那几块面板,真去问了 listNavKey', () => {
    for (const [layer, file] of Object.entries(selena.LIST_NAV)) {
      const text = readFileSync(join(ROOT, file), 'utf8')
      expect([layer, text.includes('listNavKey('), selena.keys.filter((r) => r.layers.includes(layer) && r.how === '面板键').map((r) => [r.sig, r.what, r.label])]).toEqual([layer, true, [['ctrl+n', 'next-row', '下一行'], ['ctrl+p', 'prev-row', '上一行']]])
    }
  })

  it('单键表里能走行的面板,⌃N / ⌃P 也都列上了', () => {
    // list 是几块面板共用的底子,不是一块地方;对话里 ⌃N 走的是一行字(next-line)。
    const rows = Object.keys(selena.bareActions).filter((l) => l !== 'list' && l !== 'chat' && selena.bareActions[l].includes('next-row'))
    expect(rows.length).toBeGreaterThan(3)
    expect(rows.filter((l) => !(l in selena.LIST_NAV))).toEqual([])
  })

  it('逐个替换的回答,那张表里有几个就有几个', () => {
    const src = readFileSync(join(ROOT, 'src/renderer/src/emacs/query-replace.ts'), 'utf8')
    const table = readTable(ts, src, 'ANSWERS', 'query-replace.ts')
    expect(selena.keys.filter((r) => r.layers.includes('query-replace'))).toHaveLength(table.length)
  })

  it('读不到的那几处:文件都在;对着面板看、查一个没绑的键,都跟着说', () => {
    for (const h of selena.HARDCODED) expect([h.file, existsSync(join(ROOT, h.file))]).toEqual([h.file, true])
    expect(full['special-mode'].blind).toMatch(/find-bar\.tsx/)
    expect([full.dired.blind, full['org-agenda'].blind]).toEqual(['', ''])
    const say = (key) => lookup(key, selena, vanilla, spacemacs, full)
    expect(say('M-<up>')).toMatch(/看不到的 +.*monaco\.ts/)
    expect(say('C-x 1')).not.toMatch(/看不到的/)
  })

  it('每块面板都有键', () => {
    for (const [name, p] of Object.entries(panels(selena))) expect([name, p.rows.length > 5]).toEqual([name, true])
  })

  it('没导出的键表改了名字,当场抛,不当成空的', () => {
    expect(readTable(ts, "const KEYS = { 'ctrl+w': () => 1, enter: go }", 'KEYS', 'a.ts').map((r) => r.sig)).toEqual(['ctrl+w', 'enter'])
    expect(readTable(ts, "const T = [{ keys: ['q', 'i'], cmd: 'quit', name: '退出' }]", 'T', 'a.ts').map((r) => [r.sig, r.what])).toEqual([['q', 'quit'], ['i', 'quit']])
    expect(() => readTable(ts, 'const KEY_MAP = { a: 1 }', 'KEYS', 'a.ts')).toThrow(/a\.ts 里找不到键表 KEYS/)
  })

  it('查一个键:三边、结论、别处', () => {
    const say = (key) => lookup(key, selena, vanilla, spacemacs, full)
    expect(say('C-x 1')).toMatch(/Emacs +delete-other-windows\n +Spacemacs +spacemacs\/toggle-maximize-window.*\n +Selena +toggle-maximize.*\n +结论 +一样/)
    expect(say('M-%')).toMatch(/结论 +有意不同/)
    expect(say('M-m a o J')).toMatch(/结论 +是一组/)
    // 同一个字符的两种写法,不能说成没人绑。
    expect(say('C-m')).toMatch(/^C-m\n +Emacs 里它和 RET 是同一个字符[^]*\nRET\n +Emacs +newline/)
    expect(say('M-m m')).toMatch(/Spacemacs +当前模式自己的一组/)
    expect(say('M-m m')).not.toMatch(/都没绑它/)
  })
})

describe('手写的两张表', () => {
  const theirs = new Set([...Object.values(vanilla.maps).flatMap(Object.values), ...[...Object.values(spacemacs.maps), spacemacs.remap].flatMap((ls) => Object.values(ls).flatMap(Object.values))].flat())

  it('「同一件事」两边的名字都真有', () => {
    const ours = new Set([...selena.keys, ...selena.mxOnly].map((r) => r.what))
    for (const p of Object.values(panels(selena))) for (const r of p.rows) ours.add(r.what)
    expect(Object.keys(SAME).filter((c) => !theirs.has(c))).toEqual([])
    const real = (w) => (w.startsWith('builtin:') ? (selena.builtin(w.slice(8)) ?? NATIVE[w.slice(8)]) : w.startsWith('prefix ') || ours.has(w))
    expect(Object.values(SAME).flat().filter((w) => !real(w))).toEqual([])
  })

  it('产品已经列出来的自带键,别在 NATIVE 里再写一遍', () => {
    expect(Object.keys(NATIVE).filter((s) => selena.builtin(s))).toEqual([])
  })

  it('豁免每条都用得上,都有理由', () => {
    expect(Object.entries(full).flatMap(([name, r]) => r.stale.map((s) => [name, s.keys, s.cmds]))).toEqual([])
    expect(Object.keys(PANEL_EXEMPT).filter((n) => !full[n])).toEqual([])
    for (const r of [...EXEMPT, ...Object.values(PANEL_EXEMPT).flat()]) expect(r).toMatchObject({ why: expect.stringMatching(/./), src: expect.stringMatching(/./), quote: expect.stringMatching(/.{4}/) })
  })

  it('出处里真有那句原话', () => {
    // 出处写「设计文档」的没有文件可对;出处是源码文件的,去那份文件里找原话。
    for (const { src, quote } of [...EXEMPT, ...Object.values(PANEL_EXEMPT).flat()]) {
      if (src !== '设计文档') expect([src, quote, readFileSync(join(ROOT, src), 'utf8').includes(quote)]).toEqual([src, quote, true])
    }
  })
})

describe('存进仓库的两份 json', () => {
  it('没有路径和个人的东西', () => {
    for (const f of ['vanilla-keys.json', 'spacemacs-keys.json']) expect(() => assertPublic(text(f))).not.toThrow()
    for (const bad of ['"a": "/Users/me/x"', '"a": "~/.spacemacs"', '"a": "me@example.com"', '"a": "/home/me"']) expect(() => assertPublic(bad)).toThrow()
  })

  it('和导出脚本写出来的一个样,没人手改过格式', () => {
    expect(print(vanilla)).toBe(text('vanilla-keys.json'))
    expect(print(exported)).toBe(text('spacemacs-keys.json'))
  })

  it('裸 Emacs:同一个键两种写法收成一条,以直接写成这样的为准', () => {
    expect(shapeVanilla({ emacs: '1', maps: { g: { 'ESC <left>': 'backward-word', 'M-<left>': 'left-word', '<f1> k': 'describe-key', '<kp-1>': 'x', '<undo>': 'x' } } }).maps.g).toEqual({ 'C-h k': 'describe-key', 'M-<left>': 'left-word' })
  })

  it('Spacemacs:前缀图补回前缀,几条都绑了全留,用不上的图报出来', () => {
    const rows = [
      { kind: 'map', map: 'vc-prefix-map', key: '=', cmd: 'a', layer: 'l' }, { kind: 'leader', map: '', key: 'g s', cmd: 'b', layer: 'l' }, { kind: 'leader', map: '', key: 'g s', cmd: 'c', layer: 'l' },
      { kind: 'prefix', map: 'M-m', key: 'g', cmd: 'git', layer: 'l' }, { kind: 'map', map: 'evil-normal-state-map', key: 'x', cmd: 'd', layer: 'l' },
      { kind: 'map', map: 'global-map', key: '<remap> <old>', cmd: 'new', layer: 'l' }, { kind: 'map', map: 'dired-mode-map', key: '<remap> <old>', cmd: 'new', layer: 'l' }
    ]
    const r = shapeSpacemacs({ rows, unread: ['l'] }, { commit: 'c', date: 'd', layers: [] })
    expect(r.json.maps).toEqual({ global: { l: { 'C-x v =': 'a' } }, 'M-m': { l: { g: '+git', 'g s': ['b', 'c'] } } })
    expect(r.json.remap).toEqual({ l: { old: 'new' } })
    expect([r.skipped, r.json.unread]).toEqual([{ 'dired-mode-map': 1, 'evil-normal-state-map': 1 }, { l: 1 }])
  })
})

describe.skipIf(process.platform === 'win32')('keys.sh', () => {
  const run = (args, env = {}) => {
    const r = spawnSync('bash', [join(HERE, 'keys.sh'), ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } })
    return { code: r.status, out: r.stdout + r.stderr }
  }
  it('查得动', () => {
    expect(run(['M-m g s']).out).toMatch(/Spacemacs +magit-status/)
    expect(run(['M-m SPC']).out).toMatch(/Spacemacs +spacemacs\/helm-M-x-fuzzy-matching/)
    expect(run(['--map', 'nope'])).toMatchObject({ code: 1, out: expect.stringMatching(/没有「nope」这张。有:全局、dired/) })
    expect(run(['--map'])).toMatchObject({ code: 1, out: expect.stringMatching(/后面要给名字。有:全局、dired/) })
    expect(run(['--al'])).toMatchObject({ code: 1, out: expect.stringMatching(/不认识 --al。能用的/) })
  }, 30_000)

  it('重导缺什么就说缺什么,不少导一份', () => {
    const before = text('spacemacs-keys.json')
    expect(run(['--dump'], { EMACS: '/nope' })).toMatchObject({ code: 1, out: expect.stringMatching(/找不到 Emacs\(EMACS=\/nope\)/) })
    expect(run(['--dump'], { EMACS: 'true' })).toMatchObject({ code: 1, out: expect.stringMatching(/没给 SPACEMACS_DIR/) })
    expect(run(['--dump'], { EMACS: 'true', SPACEMACS_DIR: HERE })).toMatchObject({ code: 1, out: expect.stringMatching(/不是 Spacemacs 仓库的根/) })
    expect(text('spacemacs-keys.json')).toBe(before)
  })

  it('停在官方没有的提交上就不导:里面可能有自己改的东西', () => {
    const before = text('spacemacs-keys.json'), dir = mkdtempSync(join(tmpdir(), 'keys-sh-'))
    const git = (...args) => expect([args[0], spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).status]).toEqual([args[0], 0])
    try {
      mkdirSync(join(dir, 'layers/+spacemacs'), { recursive: true })
      writeFileSync(join(dir, 'layers/+spacemacs/a.el'), '')
      git('init', '-q')
      git('add', '-A')
      git('commit', '-q', '-m', 'x')
      const dump = () => run(['--dump'], { EMACS: 'false', SPACEMACS_DIR: dir })
      const refused = { code: 1, out: expect.stringMatching(/官方仓库\(syl20bnr\/spacemacs\)的远端分支里没有它/) }
      expect(dump()).toMatchObject(refused)
      git('remote', 'add', 'origin', 'https://github.com/syl20bnr/spacemacs')
      expect(dump()).toMatchObject(refused)
      // 官方有的就放行,往下走到真去跑 Emacs(这儿给的是 false,所以还是没导成)。
      git('update-ref', 'refs/remotes/origin/develop', 'HEAD')
      expect(dump().out).not.toMatch(/没有它/)
      expect(text('spacemacs-keys.json')).toBe(before)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
