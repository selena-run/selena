// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { paneOfLayer, type PaneId } from './pane-cycle'
import {
  lastPane,
  notePane,
  paneBoxes,
  paneToward,
  recentPanes,
  resetRecentPanes,
  walkPanes,
  type Box,
  type Direction
} from './pane-move'

const box = (left: number, top: number, right: number, bottom: number): Box => ({ left, top, right, bottom })

/** 四块全开、右侧摆着代码和文件树:历史 | 对话 | 树 | 代码,底下一整条终端。 */
const FULL = new Map<PaneId, Box>([
  ['composer', box(240, 80, 800, 700)],
  ['right', box(1000, 80, 1600, 700)],
  ['filetree', box(800, 80, 1000, 700)],
  ['terminal', box(0, 706, 1600, 1000)],
  ['history', box(0, 80, 240, 700)]
])
const go = (from: PaneId, dir: Direction, order: PaneId[] = [], boxes = FULL): PaneId | null => paneToward(boxes, from, dir, order)

describe('回上一块', () => {
  beforeEach(resetRecentPanes)
  const panes = [...FULL.keys()]

  it('★ 来回换:去的是上一块,不是一圈里的下一块', () => {
    for (const p of ['composer', 'history', 'terminal'] as const) notePane(p)
    expect(lastPane(panes, 'terminal', recentPanes())).toBe('history')
    notePane('history')
    expect(lastPane(panes, 'history', recentPanes())).toBe('terminal')
  })

  it('上一块收掉了就再往前数一块', () => {
    for (const p of ['composer', 'history', 'terminal'] as const) notePane(p)
    expect(lastPane(panes.filter((p) => p !== 'history'), 'terminal', recentPanes())).toBe('composer')
  })

  it('光标哪块都不在(点了空白处):回最近那块;空白处不算去过', () => {
    notePane('right')
    notePane(null)
    expect(recentPanes()).toEqual(['right'])
    expect(lastPane(panes, null, recentPanes())).toBe('right')
  })

  it('别的块一次都没待过:去 ⌃X o 会去的那块;只有一块就没有', () => {
    notePane('composer')
    expect(lastPane(panes, 'composer', recentPanes())).toBe('right')
    expect(lastPane(['composer'], 'composer', recentPanes())).toBeNull()
  })

  it('在提问卡、权限卡上,人待的就是对话那一块', () => {
    for (const l of ['ask', 'perm', 'chat', 'composer']) expect(paneOfLayer(l), l).toBe('composer')
  })
})

describe('★ 往一个方向走:按屏幕上的位置', () => {
  it('一排四块挨个走,到头了没有', () => {
    expect([go('history', 'right'), go('composer', 'right'), go('filetree', 'right'), go('right', 'right')]).toEqual([
      'composer',
      'filetree',
      'right',
      null
    ])
    expect([go('right', 'left'), go('filetree', 'left'), go('composer', 'left'), go('history', 'left')]).toEqual([
      'filetree',
      'composer',
      'history',
      null
    ])
  })

  it('上面那一排往下都是终端;终端往左右下都没有', () => {
    for (const p of ['history', 'composer', 'filetree', 'right'] as const) {
      expect(go(p, 'down'), p).toBe('terminal')
      expect(go(p, 'up'), p).toBeNull()
    }
    for (const d of ['left', 'right', 'down'] as const) expect(go('terminal', d), d).toBeNull()
  })

  it('终端往上有一排:回最近待过的那块,都没待过就去最宽的', () => {
    expect(go('terminal', 'up', ['terminal', 'right', 'composer'])).toBe('right')
    expect(go('terminal', 'up', ['terminal', 'composer', 'right'])).toBe('composer')
    expect(go('terminal', 'up')).toBe('right')
  })

  it('隔得远的不跳过近的:最近待过的是对话,从代码往左仍然先到文件树', () => {
    expect(go('right', 'left', ['right', 'composer'])).toBe('filetree')
  })

  it('两块压着一两个像素也算挨着;不并排的不算在那一边', () => {
    const b = new Map<PaneId, Box>([['composer', box(0, 0, 502, 400)], ['right', box(500, 0, 900, 400)], ['terminal', box(900, 400, 1200, 800)]])
    expect(go('composer', 'right', [], b)).toBe('right')
    expect(go('right', 'right', [], b)).toBeNull()
  })

  it('⌃U 3 走三块,走不满就停在最边上', () => {
    expect(walkPanes(FULL, 'history', 'right', 2, [])).toBe('filetree')
    expect(walkPanes(FULL, 'history', 'right', 9, [])).toBe('right')
    expect(walkPanes(FULL, 'history', 'left', 3, [])).toBeNull()
  })
})

describe('★ 每一块此刻占着屏幕上的哪一片', () => {
  /** jsdom 不排版:每个元素的位置写在 `data-box` 上。 */
  const real = Element.prototype.getBoundingClientRect
  beforeEach(() => {
    Element.prototype.getBoundingClientRect = function (this: Element) {
      const [left = 0, top = 0, right = 0, bottom = 0] = (this.getAttribute('data-box') ?? '').split(' ').map(Number)
      return { left, top, right, bottom, width: right - left, height: bottom - top } as DOMRect
    }
  })
  afterEach(() => {
    Element.prototype.getBoundingClientRect = real
    document.body.innerHTML = ''
  })
  const page = (scratch = ''): void => {
    document.body.innerHTML = `
      <div class="workarea">
        <main class="panes" data-box="0 80 1600 700">
          <aside class="sidebar" data-box="0 80 240 700"></aside>
          <section class="pane pane--chat" data-box="240 80 800 700"></section>
          <section class="pane pane--preview" data-box="800 80 1600 700">
            <div class="is-hidden"><div class="editor__tree" data-box="800 80 1300 700"></div></div>
            <div class="editor__tree"></div>
            <div class="editor__tree" data-box="800 80 1000 700"></div>
          </section>
        </main>
        ${scratch}
      </div>
      <section class="termdock" data-box="0 706 1600 1000"></section>`
  }
  const all: PaneId[] = ['composer', 'right', 'filetree', 'terminal', 'history']

  it('右侧面板去掉文件树那一条;别的项目藏着的树不算', () => {
    page()
    expect(paneBoxes(all, false)).toEqual(FULL)
  })

  it('草稿纸占着右半边:底下各块只剩露着的那截,整个盖住的不算', () => {
    page('<div class="scratch is-right"><div class="scratch__box" data-box="790 80 1600 700"></div></div>')
    const b = paneBoxes(['cover', ...all], false)
    expect([...b.keys()].sort()).toEqual(['composer', 'cover', 'history', 'terminal'])
    expect(b.get('composer')).toEqual(box(240, 80, 790, 700))
    expect(go('composer', 'right', [], b)).toBe('cover')
    expect(go('cover', 'down', [], b)).toBe('terminal')
  })

  it('盖满的那一层铺在 .panes 上,底下是终端', () => {
    page()
    const b = paneBoxes(['cover', 'terminal'], false)
    expect(b.get('cover')).toEqual(box(0, 80, 1600, 700))
    expect([go('cover', 'down', [], b), go('terminal', 'up', [], b)]).toEqual(['terminal', 'cover'])
  })

  it('草稿纸开着结果抽屉:贴右、贴底各在正文的那一边,再往下是终端', () => {
    const drawer = (at: string): string =>
      `<div class="scratch is-right"><div class="scratch__box" data-box="790 80 1600 700"><div class="scratch__resultdrawer" data-box="${at}"></div></div></div>`
    page(drawer('1300 120 1600 700'))
    const side = paneBoxes(['cover', 'result', ...all], false)
    expect(side.get('cover')).toEqual(box(790, 80, 1300, 700))
    expect([go('cover', 'right', [], side), go('result', 'left', [], side), go('cover', 'left', [], side)]).toEqual(['result', 'cover', 'composer'])
    expect(go('result', 'down', [], side)).toBe('terminal')
    page(drawer('790 480 1600 700'))
    const under = paneBoxes(['cover', 'result', ...all], false)
    expect(under.get('cover')).toEqual(box(790, 80, 1600, 480))
    expect([go('cover', 'down', [], under), go('result', 'up', [], under), go('result', 'down', [], under)]).toEqual(['result', 'cover', 'terminal'])
  })

  // 类名是在别的文件里写的,那边一改名,这几条命令就只会说「左边没有面板了」。
  it('认的那几个类名,界面上真的有', () => {
    const src = ['App.tsx', 'scratch.tsx', 'scratch-result.tsx', 'history-sidebar.tsx', 'editor/index.tsx']
      .map((f) => readFileSync(`src/renderer/src/${f}`, 'utf8'))
      .join('\n')
    for (const c of ['className="panes"', 'pane pane--chat', 'pane pane--preview', '`termdock$', 'termdock--hidden', 'scratch__box', '"scratch__resultdrawer"', 'className="sidebar"', '`editor__tree$', 'editor__tree--collapsed'])
      expect(src.includes(c), c).toBe(true)
  })
})
