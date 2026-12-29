// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { RIGHT_TAB_LAYERS, TABLESS_LAYERS } from '../../shared/focus-tabs'
import { landingOf, paneOfLayer, paneToClose, paneToMaximize, stepPane, treeShown, visiblePanes, whatToClose, type PaneId, type PaneScene } from './pane-cycle'

const NONE: PaneScene = { cover: null, coverBack: false, result: false, right: false, rightMax: false, docFull: false, filetree: false, terminal: false, history: false }
const ALL: PaneScene = { ...NONE, right: true, filetree: true, terminal: true, history: true }

describe('visiblePanes —— ⌃X o 走的次序', () => {
  it('全开:输入框 → 右侧 → 文件树 → 终端 → 历史', () => {
    expect(visiblePanes(ALL)).toEqual(['composer', 'right', 'filetree', 'terminal', 'history'])
    expect(visiblePanes(NONE)).toEqual(['composer'])
  })

  it('看不见的不算:右侧铺满盖住对话和历史;待办铺满只剩它和终端', () => {
    expect(visiblePanes({ ...ALL, rightMax: true })).toEqual(['right', 'filetree', 'terminal'])
    expect(visiblePanes({ ...ALL, cover: 'full' })).toEqual(['cover', 'terminal'])
    expect(visiblePanes({ ...ALL, cover: 'half' })).toEqual(['cover', 'composer', 'right', 'filetree', 'terminal', 'history'])
  })

  it('右侧收着的时候,里头的文件树也不算', () => {
    expect(visiblePanes({ ...NONE, filetree: true })).toEqual(['composer'])
  })
})

describe('stepPane', () => {
  const panes = visiblePanes(ALL)
  const walk = (from: PaneId, n: number, times: number): (PaneId | null)[] => {
    const out: (PaneId | null)[] = []
    let at: PaneId | null = from
    for (let i = 0; i < times; i++) out.push((at = stepPane(panes, at, n)))
    return out
  }

  it('一圈走完回到出发的地方', () => {
    expect(walk('composer', 1, 5)).toEqual(['right', 'filetree', 'terminal', 'history', 'composer'])
  })

  it('反着走:负数,或者光按一下 ⌃U', () => {
    expect(walk('composer', -1, 2)).toEqual(['history', 'terminal'])
    const three: PaneId[] = ['composer', 'right', 'terminal']
    expect(stepPane(three, 'composer', 4)).toBe('terminal')
    expect(stepPane(three, 'composer', 2)).toBe('terminal')
    expect(stepPane(three, 'right', -5)).toBe('terminal')
  })

  it('不在任何一块里:落到头一块;倒着就是最后一块', () => {
    expect(stepPane(panes, null, 1)).toBe('composer')
    expect(stepPane(panes, null, -1)).toBe('history')
    // 光标还留在被盖住的输入框里,也算不在。
    expect(stepPane(['cover', 'terminal'], 'composer', 1)).toBe('cover')
  })

  it('没有第二块可去 → null', () => {
    expect(stepPane(['composer'], 'composer', 1)).toBeNull()
    expect(stepPane(['composer', 'right'], 'right', 2)).toBeNull()
  })
})

describe('paneOfLayer', () => {
  it('右侧里头各层都算右侧,只有文件树单算一块', () => {
    for (const l of ['right', 'editor', 'git', 'preview', 'doc']) expect(paneOfLayer(l), l).toBe('right')
    expect(paneOfLayer('filetree')).toBe('filetree')
    for (const l of ['tasks', 'scratch', 'magit', 'agedit']) expect(paneOfLayer(l), l).toBe('cover')
    // 诊断和终端是同一块面板里的两页。
    expect(paneOfLayer('diag')).toBe('terminal')
    for (const l of ['global', 'butler', '']) expect(paneOfLayer(l), l).toBeNull()
  })
})

describe('批量编辑:盖满主区', () => {
  const s: PaneScene = { ...ALL, cover: 'full' }

  it('★ ⌃X o 从它走到终端,再走回来', () => {
    expect(stepPane(visiblePanes(s), paneOfLayer('agedit'), 1)).toBe('terminal')
    expect(stepPane(visiblePanes(s), paneOfLayer('terminal'), 1)).toBe('cover')
  })

  it('★ ⌃X 0 说的是它,不是底下看不见的右侧;别的层报上来也一样,只有终端没被盖住', () => {
    for (const l of ['agedit', 'editor', 'right', 'composer', 'history']) expect(paneToClose(s, l), l).toBe('cover')
    for (const l of ['terminal', 'diag']) expect(paneToClose(s, l), l).toBe('terminal')
  })
})

describe('诊断页(⌥M e l)', () => {
  it('★ ⌃X 0 收的是它所在的那块面板,不是对话', () => {
    expect(paneToClose(ALL, 'diag')).toBe('terminal')
    expect(paneToClose({ ...NONE, terminal: true }, 'diag')).toBe('terminal')
  })

  it('⌃X 1:说的是诊断,不是藏着的终端', () => {
    expect(paneToMaximize(ALL, 'diag', false)).toEqual({ note: expect.stringContaining('诊断') })
  })
})

describe('草稿纸的结果抽屉', () => {
  const full: PaneScene = { ...ALL, cover: 'full', result: true }
  const half: PaneScene = { ...full, cover: 'half' }

  it('★★ ⌃X o:开着时正文和抽屉来回走;关着就没有这一站', () => {
    const alone: PaneScene = { ...NONE, cover: 'full', result: true }
    expect(stepPane(visiblePanes(alone), paneOfLayer('scratch'), 1)).toBe('result')
    expect(stepPane(visiblePanes(alone), paneOfLayer('scratch-result'), 1)).toBe('cover')
    expect(visiblePanes({ ...alone, result: false })).toEqual(['cover'])
  })

  it('还有别的几块时排在草稿纸后面;草稿纸收着就不算', () => {
    expect(visiblePanes(full)).toEqual(['cover', 'result', 'terminal'])
    expect(visiblePanes(half)).toEqual(['cover', 'result', 'composer', 'right', 'filetree', 'terminal', 'history'])
    expect(visiblePanes({ ...ALL, result: true })).not.toContain('result')
    expect(visiblePanes({ ...half, docFull: true })).toEqual(['cover', 'result', 'right'])
  })

  it('★ 光标在里头:⌃X 0 收的是它(⌘W、⌃X k 也走这一条);在正文里照旧收整张纸', () => {
    for (const s of [full, half, { ...half, docFull: true }]) {
      expect(paneToClose(s, 'scratch-result')).toBe('result')
      expect(paneToClose(s, 'scratch')).toBe('cover')
    }
  })

  it('⌃X 1:说的是整张草稿纸,不是抽屉自己', () => {
    expect(paneToMaximize(half, 'scratch-result', false)).toBe('scratch')
    expect(paneToMaximize({ ...full, coverBack: true }, 'scratch-result', false)).toBe('scratch')
    expect(paneToMaximize(full, 'scratch-result', false)).toEqual({ note: expect.stringContaining('占满') })
    // 对话里按:开着抽屉不等于还有别的几栏可收。
    expect(paneToMaximize({ ...NONE, cover: 'half', result: true }, 'composer', false)).toEqual({ note: expect.stringContaining('草稿纸') })
  })
})

describe('文档正全屏阅读:整个窗口只剩它', () => {
  const s: PaneScene = { ...ALL, docFull: true }

  it('★ ⌃X o 没有第二块可去 —— 光标不能钻进它底下的输入框', () => {
    expect(visiblePanes(s)).toEqual(['right'])
    expect(stepPane(visiblePanes(s), 'right', 1)).toBeNull()
    // 待办压得住它,露在外头的还是它。
    expect(visiblePanes({ ...s, cover: 'full' })).toEqual(['cover'])
  })

  it('★ ⌘W / ⌃X 0 说的是它,不是底下那条看不见的对话', () => {
    for (const l of ['doc', 'composer', 'global', 'terminal']) expect(paneToClose(s, l), l).toBe('right')
    expect(whatToClose(s)).toBe('right')
    expect(whatToClose({ ...s, cover: 'full' })).toBe('cover')
  })

  it('★ ⌃X 1 不在它底下偷偷铺开右侧', () => {
    for (const l of ['doc', 'composer']) expect(paneToMaximize(s, l, false), l).toEqual({ note: expect.stringContaining('全屏') })
  })
})

describe('paneToClose —— ⌃X 0', () => {
  it('光标在哪一块就收哪一块', () => {
    for (const [layer, pane] of [
      ['doc', 'right'],
      ['filetree', 'filetree'],
      ['terminal', 'terminal'],
      ['history', 'history'],
      ['tasks', 'cover'],
      ['butler', 'butler']
    ])
      expect(paneToClose(ALL, layer), layer).toBe(pane)
  })

  it('对话:还有别的面板就告诉人怎么只看它,没有就说只剩这一块', () => {
    expect(paneToClose(ALL, 'composer')).toEqual({ note: expect.stringContaining('⌃X 1') })
    expect(paneToClose(NONE, 'chat')).toEqual({ note: '只剩这一块了' })
  })

  it('光标不在任何一块里:说的是盖在眼前的那一块', () => {
    expect(paneToClose({ ...ALL, cover: 'full', rightMax: true }, 'global')).toBe('cover')
    expect(paneToClose({ ...ALL, rightMax: true }, 'global')).toBe('right')
    expect(paneToClose(NONE, 'global')).toEqual({ note: '只剩这一块了' })
  })
})

describe('whatToClose —— 「关这条对话」落下来时眼前是什么', () => {
  it('★ 对话被盖住时关的是盖着它的那一块,不是看不见的那条对话', () => {
    expect(whatToClose({ ...ALL, cover: 'full' })).toBe('cover')
    expect(whatToClose({ ...ALL, cover: 'full', rightMax: true })).toBe('cover')
    expect(whatToClose({ ...ALL, rightMax: true })).toBe('right')
  })

  it('对话露着就关对话,草稿纸占着半边也一样', () => {
    expect(whatToClose(ALL)).toBe('chat')
    expect(whatToClose({ ...ALL, cover: 'half' })).toBe('chat')
  })
})

// ⌘W 按「光标在哪块地方」分流的那份名单在 shared,收面板的这份在这儿。对不上的话,在某一层里按 ⌘W
// 送来的是「收起这一块」,落到这儿却收了另一块。
describe('⌘W 的分流(shared/focus-tabs.ts)和面板对得上', () => {
  it('★ 没有标签的每一层,「收起这一块」收的就是它自己', () => {
    const pane = { tasks: 'cover', scratch: 'cover', 'scratch-result': 'result', magit: 'cover', agedit: 'cover', terminal: 'terminal', diag: 'terminal', butler: 'butler' }
    expect(Object.keys(pane).sort()).toEqual([...TABLESS_LAYERS].sort())
    for (const [layer, want] of Object.entries(pane)) {
      const cover = ['cover', 'result'].includes(want) ? 'half' : null
      expect(paneToClose({ ...ALL, cover }, layer), layer).toBe(want)
    }
  })

  it('★ 有标签的那几层都在右侧这一块里', () => {
    for (const l of RIGHT_TAB_LAYERS) expect(['right', 'filetree'], l).toContain(paneOfLayer(l))
  })
})

describe('paneToMaximize —— ⌃X 1', () => {
  it('★ 草稿纸:半边 → 铺满,再来一次还原;本来就是铺满的说一声', () => {
    expect(paneToMaximize({ ...ALL, cover: 'half' }, 'scratch', false)).toBe('scratch')
    expect(paneToMaximize({ ...ALL, cover: 'full', coverBack: true }, 'scratch', false)).toBe('scratch')
    expect(paneToMaximize({ ...ALL, cover: 'full' }, 'scratch', false)).toEqual({ note: '这一块已经占满了' })
    // 待办压在它上面、光标在待办里:说的是待办,不能去动底下那张看不见的纸。
    expect(paneToMaximize({ ...ALL, cover: 'full', coverBack: true }, 'tasks', false)).toEqual({ note: '这一块已经占满了' })
  })

  it('右侧里头(含文件树)→ 右侧;对话 → 只留对话', () => {
    expect(paneToMaximize(ALL, 'editor', false)).toBe('right')
    expect(paneToMaximize(ALL, 'filetree', false)).toBe('right')
    expect(paneToMaximize(ALL, 'composer', false)).toBe('chat')
    expect(paneToMaximize(ALL, 'global', false)).toBe('chat')
  })

  it('右侧铺着的时候,光标留在底下的输入框里也是还原右侧', () => {
    expect(paneToMaximize({ ...ALL, rightMax: true }, 'composer', false)).toBe('right')
    expect(paneToMaximize({ ...ALL, rightMax: true }, 'global', false)).toBe('right')
  })

  it('只剩对话:收过就还回去,没收过就说一声', () => {
    expect(paneToMaximize(NONE, 'composer', true)).toBe('chat')
    expect(paneToMaximize(NONE, 'composer', false)).toEqual({ note: '只剩这一块了' })
  })

  it('★ 旁边只有半屏的草稿纸:它不归面板管,收不掉就说一声,不能按了没反应', () => {
    expect(paneToMaximize({ ...NONE, cover: 'half' }, 'composer', false)).toEqual({ note: expect.stringContaining('草稿纸') })
    expect(paneToMaximize({ ...ALL, cover: 'half' }, 'composer', false)).toBe('chat')
    expect(paneToMaximize({ ...NONE, cover: 'half' }, 'composer', true)).toBe('chat')
  })

  it('占不满的几块各说各的', () => {
    for (const [layer, scene] of [
      ['terminal', ALL],
      ['terminal', { ...ALL, cover: 'full' }],
      ['history', ALL],
      ['butler', ALL],
      ['tasks', { ...ALL, cover: 'full' }]
    ] as const)
      expect(paneToMaximize(scene, layer, true), layer).toEqual({ note: expect.any(String) })
    expect(paneToMaximize({ ...ALL, cover: 'full' }, 'terminal', false)).toEqual({ note: expect.stringContaining('终端') })
  })
})

describe('光标落在哪个元素上', () => {
  afterEach(() => document.body.replaceChildren())
  const show = (html: string): void => void (document.body.innerHTML = html)
  const id = (pane: Parameters<typeof landingOf>[0]): string | undefined => landingOf(pane)?.id

  it('右侧:文档 → 代码 → 都没有就是面板自己;收着的那几份不算', () => {
    show('<section data-layer="right" id="pane"><div class="editor is-hidden"><textarea class="inputarea" id="old"></textarea></div></section>')
    expect(id('right')).toBe('pane')
    const pane = document.querySelector('#pane')!
    pane.insertAdjacentHTML('beforeend', '<textarea class="inputarea" id="a"></textarea><textarea class="inputarea" id="b"></textarea>')
    expect(id('right')).toBe('b')
    pane.insertAdjacentHTML('beforeend', '<div data-focus-region="doc" id="doc"></div>')
    expect(id('right')).toBe('doc')
  })

  it('盖着的几层:草稿纸压着待办;藏起来的批量编辑不算', () => {
    show('<div class="agedit is-hidden"><textarea class="inputarea" id="ag"></textarea></div><div data-focus-region="tasks" id="tasks"></div>')
    expect(id('cover')).toBe('tasks')
    document.body.insertAdjacentHTML('beforeend', '<div class="scratch"><textarea id="paper"></textarea></div>')
    expect(id('cover')).toBe('paper')
  })

  it('待办里开着录入框:落进框里那块字上,不落在接不住光标的外壳上', () => {
    show(
      '<div data-focus-region="tasks" tabindex="-1"><div class="tp-qa" data-focus-region="tasks"><input type="date"><textarea id="draft"></textarea></div></div>'
    )
    expect(id('cover')).toBe('draft')
  })

  it('终端:只认露着的那一路;一路都没有是 null', () => {
    show('<div class="termpanel termpanel--hidden"><textarea class="xterm-helper-textarea" id="t1"></textarea></div>')
    expect(landingOf('terminal')).toBeNull()
    document.body.insertAdjacentHTML('beforeend', '<div class="termpanel"><textarea class="xterm-helper-textarea" id="t2"></textarea></div>')
    expect(id('terminal')).toBe('t2')
  })

  it('★ 那块面板正摆着诊断:终端是藏着的,落在头一条诊断上', () => {
    show(
      '<div class="termpanel termpanel--hidden"><textarea class="xterm-helper-textarea"></textarea></div>' +
        '<div data-layer="diag"><button data-focus-region="diag" id="d1"></button><button data-focus-region="diag" id="d2"></button></div>'
    )
    expect(id('terminal')).toBe('d1')
  })

  it('文件树:换成别的一档、或者整块面板藏着,都不算', () => {
    show('<div class="editor is-hidden"><div data-focus-region="filetree"></div></div>')
    expect(treeShown()).toBe(false)
    document.body.insertAdjacentHTML('beforeend', '<div class="editor"><div data-focus-region="filetree"></div></div>')
    expect(treeShown()).toBe(true)
  })
})

describe('App.tsx 的接线', () => {
  const src = readFileSync('src/renderer/src/App.tsx', 'utf8')
  const body = (head: string): string => {
    const at = src.indexOf(head)
    expect(at, head).toBeGreaterThan(-1)
    return src.slice(at, src.indexOf('\n  }\n', at))
  }

  it('★ ⌘W 连按两下:第二下来时还没重画,关哪条要问最新的那份', () => {
    expect(body('function closeHere(')).toContain('stateRef.current')
    expect(body('function closeHere(')).not.toContain('activeTab')
  })

  it('★ 有东西盖着右侧时,右侧标签那几条头一件事是看它在不在:底下那排看不见,关、换、找回都不动', () => {
    const b = body('function runRightTabCommand(')
    // 批量编辑,和单独改一个字符串的那个框。
    for (const guard of ['if (agEditUp) return message(AG_EDIT_UP)', 'if (stringEdit) return message(STRING_EDIT_UP)']) {
      expect(b, guard).toContain(guard)
      expect(b.indexOf(guard), guard).toBeLessThan(b.indexOf('if (command ==='))
    }
  })

  it('★ 单独改着一个字符串时,⌘W、换标签、去别处都先说它还没收:它底下那份一换,字就放不回去了', () => {
    expect(body('function closeHere(')).toMatch(/^function closeHere\(\): void \{\s*if \(stringEdit\) return message\(STRING_EDIT_UP\)/)
    const b = body('function shutCovers(')
    expect(b.indexOf('if (stringEdit)')).toBeGreaterThan(-1)
    expect(b.indexOf('if (stringEdit)')).toBeLessThan(b.indexOf('coversToShut('))
  })

  it('★ 去右侧、去对话的那几条,都是先让开再动手', () => {
    for (const [head, guard, act] of [
      ['function openEditorFor(', 'yieldRightPane(projectId)', 'setPreviewOpen(true)'],
      ['function openNotes(', 'yieldRightPane()', 'setPreviewOpen(true)'],
      ['function selectRightTabByIndex(', 'yieldRightPane()', 'openEditor()'],
      ['function restoreClosedAt(', 'yieldChatRef.current()', 'stack.splice(']
    ]) {
      const b = body(head)
      expect(b.indexOf(guard), head).toBeGreaterThan(-1)
      expect(b.indexOf(guard), head).toBeLessThan(b.indexOf(act))
    }
    for (const line of ['onNewTab(() => ', 'onSelectTab((n) => ', 'onStepTab((step) => ']) expect(src, line).toContain(`${line}yieldChatRef.current() && `)
  })

  it('★ 跳去「代码」之前先让文件标签把没存的存上 —— 一切走它就卸掉了', () => {
    const b = body('function bringUpCode(')
    expect(b.indexOf('trySwitchAway')).toBeGreaterThan(-1)
    expect(b.indexOf('trySwitchAway')).toBeLessThan(b.indexOf('openEditorFor('))
    // 定位文件、光标进文件树都从这一道过,自己不再另开一条。
    for (const head of ['function locateFile(', 'function goFileTree(']) {
      expect(body(head)).toContain('if (!(await bringUpCode())) return')
      expect(body(head)).not.toContain('openEditorFor(')
    }
  })

  it('★ 收右侧(⌃X 0 / ⌃X 1)之前先把没存的存上 —— 一收,里头的编辑器全卸掉', () => {
    const b = body('function runWindowCommand(')
    const guard = [...b.matchAll(/await saveBeforeHidingRight\(\)/g)].map((m) => m.index)
    expect(guard).toHaveLength(2)
    expect(guard[0]).toBeLessThan(b.indexOf('setPanelOpen(what, false)'))
    expect(guard[1]).toBeLessThan(b.indexOf('panels.toggleSolo()'))
    // 各个项目的编辑器都长在右侧里,不只眼前这一个。
    expect(body('function saveBeforeHidingRight(')).toContain('editorCmdRefs.current.values()')
  })
})
