// 裸键表(./bare-keys.ts)。
//
// 这个文件里最要紧的是「★ text 层一条裸键都不许登记」那条 —— 它是**结构性保险**:
// 输入态让路那道闸写在分发器里(renderer/use-keymap.ts),而闸是会写漏的;
// 一条都没登记的层则根本漏不出东西来。两道一起才叫"输入框里打得出字"。

import { describe, expect, it } from 'vitest'
import {
  BARE_KEYMAPS,
  bareKeyGlyph,
  bareKeyGroups,
  bareActionFor,
  bareKeySignature,
  bareKeysFor,
  resolveBareKey
} from './bare-keys'
import { ABSTRACT_LAYER_IDS, CONCRETE_LAYER_IDS, LAYER_IDS, descendantsOf } from '../../../shared/layers'
import { keySignature } from '../../../shared/store'

describe('表本身', () => {
  it('登记的层都认识', () => {
    for (const l of Object.keys(BARE_KEYMAPS)) {
      expect(LAYER_IDS.includes(l as never), `${l} 不是认识的层`).toBe(true)
    }
  })

  it('每一行都有键、有动作、有中文说明', () => {
    for (const [l, rows] of Object.entries(BARE_KEYMAPS)) {
      for (const bk of rows ?? []) {
        expect(bk.keys.length, `${l} 里有一行没登记按键`).toBeGreaterThan(0)
        expect(bk.action, `${l} 里有一行没动作名`).toBeTruthy()
        expect(bk.label, `${l}/${bk.action} 没有中文说明 —— 自省面板会画出一行空白`).toBeTruthy()
      }
    }
  })

  it('同一层里一记键只登记一次', () => {
    for (const [l, rows] of Object.entries(BARE_KEYMAPS)) {
      const seen = new Set<string>()
      for (const bk of rows ?? []) {
        for (const k of bk.keys) {
          expect(seen.has(k), `${l} 里 ${k} 登记了两次 —— 谁赢取决于书写顺序,没人推理得了`).toBe(
            false
          )
          seen.add(k)
        }
      }
    }
  })
})

// ── 结构性保险 ──────────────────────────────────────────────────────────────
describe('★ 打字的地方一条裸键都没有', () => {
  // text 底下是输入框、Monaco、草稿纸。那儿按 `d` 就是打一个 d、按 `?` 就是打一个问号。
  // 分发器里的 shouldYield 是第一道闸;这一条是第二道,而且是**结构上**的 ——
  // 表里一条都没有,让路写漏了也漏不出东西来。
  it('text 与 text-edit 层不许登记任何裸键', () => {
    for (const l of ['text', 'text-edit'] as const) {
      expect(
        BARE_KEYMAPS[l],
        `${l} 层登记了裸键 —— 它底下全是打字的地方,一条都不能有`
      ).toBeUndefined()
    }
  })

  // ★ 反过来查一遍:凡是继承了 text 的具体层,自己也别去登记裸键。
  //   这一条会在"给 composer 加一记裸键"时当场红,而那正是需要被拦下来的手滑。
  it('★ 继承了 text 的具体层,自己也不许登记裸键;对话记录是例外,但只许翻看和复制', () => {
    for (const l of descendantsOf('text')) {
      if (l === 'chat') continue
      expect(BARE_KEYMAPS[l], `${l} 继承了 text(是打字的地方),不该自己登记裸键`).toBeUndefined()
    }
    // 对话记录只能看(嵌在里面的输入框由分发器让路),所以裸键不会挡着打字。但它是只读的,
    // 不该有任何「改东西」的一记 —— 要加的话先在这儿写上。
    expect(BARE_KEYMAPS.chat?.map((bk) => bk.action)).toEqual([
      'screen-down',
      'screen-up',
      'buffer-start',
      'buffer-end',
      'copy-item'
    ])
  })

  it('★ `?` 只在 list 那条链上,打字的地方按不到它', () => {
    for (const l of descendantsOf('text')) {
      const hasHelp = bareKeysFor(l).some((bk) => bk.keys.includes('?'))
      // 只继承 text 的(输入框、编辑器、草稿纸)按不到;chat 同时继承 list,按得到。
      const alsoList = descendantsOf('list').includes(l)
      expect(hasHelp, `${l}: ? 的可用性与它继不继承 list 不一致`).toBe(alsoList)
    }
  })
})

describe('bareKeysFor —— 沿家谱收集', () => {
  it('待办从 list 继承整套行导航', () => {
    const actions = bareKeysFor('tasks').map((bk) => bk.action)
    expect(actions).toContain('next-row')
    expect(actions).toContain('prev-row')
    expect(actions).toContain('open-row')
  })

  it('不认父的层什么都收不到', () => {
    expect(bareKeysFor('terminal')).toEqual([])
    expect(bareKeysFor('preview')).toEqual([])
  })

  it('★ 终端一记裸键都没有', () => {
    // 终端里每一个字符都要原样送进 pty。这条其实是 layers.ts 那条 `terminal: []` 的推论,
    // 但推论也值得单独钉一次 —— 它是最贵的那种回归(表现为"终端里打不出某个字母")。
    expect(bareKeysFor('terminal')).toEqual([])
  })

  it('收上来的行没有重复按键', () => {
    for (const l of CONCRETE_LAYER_IDS) {
      const seen = new Set<string>()
      for (const bk of bareKeysFor(l)) {
        for (const k of bk.keys) {
          expect(seen.has(k), `${l} 收上来的表里 ${k} 出现了两次`).toBe(false)
          seen.add(k)
        }
      }
    }
  })
})

// ── bareKeySignature ────────────────────────────────────────────────────────
//
// 它存在的唯一理由是 `⌥M h k`:那条命令的答案由**主进程**算,而裸键永不进主进程 ——
// 于是主进程对每一记裸字母恒回答「没有绑任何命令」。渲染层要认出那是裸键,就得把手里的
// `key` 翻成主进程那套签名再去对。翻错了不会报错,只会让自省安静地说假话。
//
// ★ 所以这一组**不写死期望值,而是跟真的 keySignature 对**:两边规则一旦漂开,这里当场红。
describe('★ bareKeySignature 与主进程那套签名逐个对得上', () => {
  /** 一记裸键在 DOM 事件里长什么样。`code` 是 keySignature 在 ⇧ 按下时真正读的字段。 */
  function strokeFor(key: string): Parameters<typeof keySignature>[0] {
    const base = { meta: false, ctrl: false, alt: false, shift: false }
    // ⇧ 按着 `key` 不变的那几个(⇧Tab、⇧空格、⇧←):事件和不按 ⇧ 时一样,只多一个 shift。
    if (key.startsWith('S-')) return { ...strokeFor(key.slice(2)), shift: true }
    // ⌥ 只配方向键和数字,mac 上 ⌥0 的 `key` 是 `º`,认的是 `code`。
    if (key.startsWith('M-')) return { ...strokeFor(key.slice(2)), alt: true }
    if (/^\d$/.test(key)) return { ...base, key, code: `Digit${key}` }
    if (key === '^') return { ...base, shift: true, key, code: 'Digit6' }
    if (key === '<') return { ...base, shift: true, key, code: 'Comma' }
    if (key === '>') return { ...base, shift: true, key, code: 'Period' }
    if (/^[a-z]$/.test(key)) return { ...base, key, code: `Key${key.toUpperCase()}` }
    if (/^[A-Z]$/.test(key)) return { ...base, shift: true, key, code: `Key${key}` }
    if (key === '?') return { ...base, shift: true, key, code: 'Slash' }
    if (key === '/') return { ...base, key, code: 'Slash' }
    // ⚠️ 标点的 `code` 是键**位**的名字,不是那个字符 —— `|` 是 ⇧ + Backslash,`.` 是 Period。
    //    `|` 那条真的要紧:⇧ 按着时 keySignature 改从 code 取,写成 `code:'|'` 的话这份测试
    //    会照着一个不存在的事件形状点头(假绿),而真机上按出来的是 `shift+\`。
    if (key === '|') return { ...base, shift: true, key, code: 'Backslash' }
    if (key === '.') return { ...base, key, code: 'Period' }
    // `+` / `-` 是一对**不对称**的:加号要按 ⇧(键位是 Equal),减号不用(键位是 Minus)。
    // 把 `-` 也写成 shift 的话上面那条会红,而那正是这一对最容易搞混的地方。
    if (key === '+') return { ...base, shift: true, key, code: 'Equal' }
    if (key === '-') return { ...base, key, code: 'Minus' }
    if (key === ',') return { ...base, key, code: 'Comma' }
    if (key === ':') return { ...base, shift: true, key, code: 'Semicolon' }
    // 空格键真实的 DOM 事件里 `code` 恒是 `'Space'`(不是字面空格字符)——
    // keySignature 就是靠这个字段认出它、翻成具名 token `space`。
    if (key === ' ') return { ...base, key, code: 'Space' }
    // 功能键按不按 ⇧,`key` / `code` 都一样,表里用前缀写明(分发器照同一个写法补)。
    if (key.startsWith('shift+')) return { ...base, shift: true, key: key.slice(6), code: key.slice(6) }
    // Enter / ArrowDown 这一类:`key` 和 `code` 是同一个词。
    return { ...base, key, code: key }
  }

  it('表里出现过的每一记键都对得上', () => {
    const keys = new Set(Object.values(BARE_KEYMAPS).flatMap((rows) => (rows ?? []).flatMap((bk) => bk.keys)))
    expect(keys.size, '表空了?那下面这条什么也没验').toBeGreaterThan(10)
    for (const k of keys) {
      expect(bareKeySignature(k), `裸键 ${k} 翻出来的签名和主进程算的不一样`).toBe(
        keySignature(strokeFor(k))
      )
    }
  })

  // 几条形状写死在这儿当**文档** —— 上面那条只保证"两边一致",不保证一致在正确的地方。
  it('四种形状各有一条', () => {
    expect(bareKeySignature('n')).toBe('n')
    expect(bareKeySignature('G'), '⇧ 按着时改从 code 取,所以是 shift+g 不是 shift+G').toBe('shift+g')
    expect(bareKeySignature('ArrowDown'), '方向键全小写,没有前缀').toBe('arrowdown')
    expect(bareKeySignature(' '), '空格是具名 token,不是字面空格字符').toBe('space')
  })
})

describe('bareActionFor —— ⇧ 按着时 key 不变的那几记', () => {
  const hit = (key: string, shiftKey: boolean, layer: 'tasks' | 'history' = 'tasks'): string | null =>
    bareActionFor({ key, shiftKey }, layer)

  it('⇧← ⇧→ 是待办里挪日期,不带 ⇧ 的是看板换列', () => {
    expect(hit('ArrowLeft', true)).toBe('date-earlier')
    expect(hit('ArrowRight', true)).toBe('date-later')
    expect(hit('ArrowLeft', false)).toBe('switch-column')
    expect(hit('ArrowLeft', false, 'history')).toBeNull()
  })

  it('★ 按着 ⌥ 只认 M- 打头的那几行:⌥↓ 不是「下一行」,⌥n 什么都不是', () => {
    const alt = (key: string, shiftKey = false, code = key, layer: 'tasks' | 'history' = 'tasks'): string | null =>
      bareActionFor({ key, code, shiftKey, altKey: true }, layer)
    expect(alt('ArrowDown')).toBe('card-order')
    expect(alt('ArrowLeft')).toBe('card-day')
    expect(alt('ArrowLeft', true)).toBe('card-span')
    expect(alt('ArrowDown', false, 'ArrowDown', 'history'), '别的列表里 ⌥↓ 不该变成下一行').toBeNull()
    expect(alt('n', false, 'KeyN')).toBeNull()
    expect(alt('Tab')).toBeNull()
  })

  it('★ mac 上 ⌥0 打出来的是 º,照样认得', () => {
    expect(bareActionFor({ key: 'º', code: 'Digit0', shiftKey: false, altKey: true }, 'tasks')).toBe('card-unschedule')
    expect(bareActionFor({ key: '0', code: 'Digit0', shiftKey: false, altKey: false }, 'tasks')).toBeNull()
  })

  it('没登记带 ⇧ 那一记的,退回不带的那一条(⇧↓ 照样是下一行)', () => {
    expect(hit('ArrowDown', true)).toBe('next-row')
    expect(hit('ArrowLeft', true, 'history')).toBeNull()
  })

  it('★ ⇧Tab 不当成 Tab 接住 —— 那是往回走一站', () => {
    expect(hit('Tab', false)).toBe('peek-item')
    expect(hit('Tab', true)).toBeNull()
  })

  it('字母和标点的 ⇧ 已经在 key 里了', () => {
    expect(hit('I', true)).toBe('clock-in')
    expect(hit(':', true)).toBe('edit-tags')
    expect(hit('o', false)).toBe('swap-timecol')
    expect(hit('O', true)).toBe('clock-out')
  })
})

describe('bareKeyGroups —— 自省面板照它分组', () => {
  it('这块面板自己的排在最前,继承来的跟在后面', () => {
    const groups = bareKeyGroups('history')
    expect(groups[0].from, '自己那组该在最前 —— 人问「能按什么」时最想知道的是这儿有什么特别的').toBe(
      'history'
    )
    expect(groups.map((g) => g.from)).toEqual(['history', 'list'])
    expect(groups[0].rows.map((r) => r.action)).toEqual([
      'new-item',
      'rename-item',
      'delete-item',
      'tag-item',
      'mark-row',
      'unmark-row',
      'unmark-all'
    ])
  })

  it('待办自己那一组排在继承那一组前面,顺序 = 表里的书写顺序', () => {
    const groups = bareKeyGroups('tasks')
    expect(groups.map((g) => g.from)).toEqual(['tasks', 'list'])
    expect(groups[0].rows.map((r) => r.action)).toEqual([
      // 这一条上的事
      'toggle-done',
      'toggle-clock',
      'clock-in',
      'clock-out',
      'clock-cancel',
      'change-state',
      'reschedule',
      'date-earlier',
      'date-later',
      'peek-item',
      'add-note',
      'new-item',
      'delete-item',
      'open-trash',
      'goto-running',
      // 看哪一段(2026-09-24 从 org-agenda 抄来的那批;d/w 是 2026-09-30 补的天/周直切)
      'scope-later',
      'scope-earlier',
      'scope-today',
      'scope-jump',
      'scope-day',
      'scope-week',
      'scope-gran',
      'toggle-view',
      // 这一屏怎么摆
      'open-filter',
      'clear-filter',
      'toggle-timecol',
      'swap-timecol',
      'toggle-done-list',
      // 优先级(org 的 `,` / `+` / `-`)—— 连成一串才读得出"这三记是一套"
      'set-priority',
      'priority-up',
      'priority-down',
      'edit-tags',
      // 预估(2026-11-09 排期)
      'set-effort',
      'find-in-panel',
      // 看板专用的
      'switch-column',
      'card-order',
      'card-day',
      'card-span',
      'card-unschedule'
    ])
  })

  it('★ 同一个动作里外两层都写了的(待办的 /),只归里面那层,不列两遍', () => {
    const all = bareKeyGroups('tasks').flatMap((g) => g.rows.map((r) => r.action))
    expect(all.filter((a) => a === 'find-in-panel')).toHaveLength(1)
    expect(new Set(all).size).toBe(all.length)
  })

  // ★ `a` 在三块面板里是同一件事(新建)。这条钉的是**公约本身**。
  it('★ a 在文件树、历史、待办里是同一个动作', () => {
    for (const l of ['filetree', 'history', 'tasks'] as const) {
      expect(resolveBareKey('a', l), `${l} 的 a 不是「新建」`).toBe('new-item')
    }
  })

  // 文件树、历史会话的 `d` 仍是删除 —— 待办从 2026-09-30 起是刻意的例外(见下一条),
  // 别把这条也改宽了。
  it('★ d 在文件树、历史里是删除', () => {
    for (const l of ['filetree', 'history'] as const) {
      expect(resolveBareKey('d', l), `${l} 的 d 不是「删除」`).toBe('delete-item')
    }
  })

  // 待办的 `d`/`w` 从 2026-09-30 起让给了天/周视图直切,删除挪到了 `⇧D`
  // (动作名 delete-item 没变,只是要多按一次 ⇧;见 emacs/bare-keys.ts 的 tasks 表)。
  it('待办里 d/w 是天/周视图,删除要按 ⇧D', () => {
    expect(resolveBareKey('d', 'tasks'), '待办的 d 该是「切到日视图」').toBe('scope-day')
    expect(resolveBareKey('w', 'tasks'), '待办的 w 该是「切到周视图」').toBe('scope-week')
    expect(resolveBareKey('D', 'tasks'), '待办的 ⇧D 该是「删除」').toBe('delete-item')
  })

  // 秘书那块继承了整套行导航、自己一条没加 —— 那不是"漏了",是"这块地方没有专属动作"。
  // 拿它当例子:哪天它真加了自己的键,这条会红,而那时该改的正是这里。
  it('一条都没自己登记的层只有继承那一组', () => {
    expect(bareKeyGroups('butler').map((g) => g.from)).toEqual(['list'])
  })

  it('空组不画', () => {
    expect(bareKeyGroups('terminal')).toEqual([])
  })

  it('分组之后的行数与拉平的一样多 —— 不重不漏', () => {
    for (const l of CONCRETE_LAYER_IDS) {
      const flat = bareKeysFor(l).length
      const grouped = bareKeyGroups(l).reduce((n, g) => n + g.rows.length, 0)
      expect(grouped, `${l} 分组前后行数对不上`).toBe(flat)
    }
  })
})

describe('文件树、文档预览、q', () => {
  it('文件树照 treemacs / dired 的那几记', () => {
    const want: Record<string, string> = {
      '^': 'parent-row',
      u: 'parent-row',
      Tab: 'toggle-row',
      'S-Tab': 'collapse-all',
      '+': 'new-folder',
      w: 'copy-path',
      R: 'rename-item',
      ' ': 'preview-row'
    }
    for (const [k, action] of Object.entries(want)) expect(resolveBareKey(k, 'filetree'), k).toBe(action)
  })

  it('文档预览能翻屏、到头尾、找、离开、问', () => {
    const want: Record<string, string> = {
      ' ': 'screen-down',
      'S- ': 'screen-up',
      Backspace: 'screen-up',
      '<': 'first-row',
      '>': 'last-row',
      '/': 'find-in-panel',
      q: 'quit-panel',
      '?': 'panel-help'
    }
    for (const [k, action] of Object.entries(want)) expect(resolveBareKey(k, 'doc'), k).toBe(action)
    // 这儿没有「行」:n / p 列出来按了没反应。
    for (const k of ['n', 'p', 'Enter']) expect(resolveBareKey(k, 'doc'), k).toBeNull()
  })

  it('对话记录:翻屏、到头尾、复制这一条,列表那几记照旧', () => {
    const want: Record<string, string> = {
      ' ': 'screen-down',
      'S- ': 'screen-up',
      Backspace: 'screen-up',
      '<': 'buffer-start',
      '>': 'buffer-end',
      w: 'copy-item',
      n: 'next-row',
      g: 'first-row',
      G: 'last-row',
      '?': 'panel-help'
    }
    for (const [k, action] of Object.entries(want)) expect(resolveBareKey(k, 'chat'), k).toBe(action)
  })

  it('q 在每块列表里都是「离开这块面板」,权限卡上没有它', () => {
    for (const l of ['tasks', 'history', 'filetree', 'chat', 'git', 'butler'] as const) {
      expect(resolveBareKey('q', l), l).toBe('quit-panel')
    }
    expect(resolveBareKey('q', 'perm'), '卡上的 q 该算拒绝还是稍后,说不清就不给').toBeNull()
  })

  it('权限卡只有 y / n / e / ?,「此类免问」没有单键;提问卡没有「跳过」', () => {
    expect(bareKeysFor('perm').flatMap((b) => b.keys).sort()).toEqual(['?', 'e', 'n', 'y'])
    expect(bareKeysFor('ask').map((b) => b.action)).not.toContain('skip')
    // 提问卡长在对话里,对话层的 n / o / c 不能漏进来
    expect(resolveBareKey('n', 'ask')).toBe('next-row')
    expect(resolveBareKey('o', 'ask')).toBe('answer-other')
    expect(resolveBareKey('c', 'ask')).toBeNull()
  })

  it('一整排数字画成一段', () => {
    expect(bareKeyGlyph(bareKeysFor('ask').find((b) => b.action === 'pick-option')!)).toBe('1–9')
  })
})

describe('resolveBareKey', () => {
  it('查得到继承来的', () => {
    expect(resolveBareKey('n', 'tasks')).toBe('next-row')
    expect(resolveBareKey('ArrowDown', 'tasks')).toBe('next-row')
    expect(resolveBareKey('G', 'tasks')).toBe('last-row')
  })

  it('大小写是两记不同的键', () => {
    expect(resolveBareKey('g', 'tasks')).toBe('first-row')
    expect(resolveBareKey('G', 'tasks')).toBe('last-row')
  })

  it('没登记的给 null', () => {
    expect(resolveBareKey('z', 'history')).toBeNull()
    expect(resolveBareKey('n', 'terminal')).toBeNull()
    expect(resolveBareKey('n', 'composer')).toBeNull()
  })
})

describe('bareKeyGlyph', () => {
  it('方向键画成箭头,多记键用 / 连起来', () => {
    const nextRow = bareKeysFor('tasks').find((bk) => bk.action === 'next-row')!
    expect(bareKeyGlyph(nextRow)).toBe('n / ↓')
  })

  it('★ ⌥ 的那几记画得出来', () => {
    const glyph = (a: string): string => bareKeyGlyph(bareKeysFor('tasks').find((bk) => bk.action === a)!)
    expect(glyph('card-order')).toBe('⌥↑ / ⌥↓')
    expect(glyph('card-span')).toBe('⌥⇧← / ⌥⇧→')
    expect(glyph('card-unschedule')).toBe('⌥0')
  })

  it('⇧ 加功能键画成 ⇧F10', () => {
    const menu = bareKeysFor('filetree').find((bk) => bk.action === 'open-menu')!
    expect(bareKeyGlyph(menu)).toBe('⇧F10')
  })

  it('⇧Tab、⇧空格、退格画成人认得的键帽', () => {
    const g = (layer: 'filetree' | 'doc', action: string): string =>
      bareKeyGlyph(bareKeysFor(layer).find((bk) => bk.action === action)!)
    expect(g('filetree', 'collapse-all')).toBe('⇧⇥')
    expect(g('filetree', 'toggle-row')).toBe('⇥')
    expect(g('doc', 'screen-up')).toBe('⇧⎵ / ⌫')
  })

  it('Enter 画成 ⏎', () => {
    const open = bareKeysFor('tasks').find((bk) => bk.action === 'open-row')!
    expect(bareKeyGlyph(open)).toBe('⏎')
  })
})

describe('抽象层能登记裸键(这正是它们存在的意义)', () => {
  it('list 登记了,而它自己不是任何一块界面', () => {
    expect(BARE_KEYMAPS.list, 'list 层没有裸键的话,四块列表面板就还得各写各的').toBeTruthy()
    expect(ABSTRACT_LAYER_IDS.includes('list')).toBe(true)
  })
})
