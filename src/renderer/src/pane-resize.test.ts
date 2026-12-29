import { describe, expect, it } from 'vitest'
import {
  clampChatFrac,
  clampHistoryWidth,
  clampTermHeight,
  PANE_STEP,
  resizePane,
  type PaneCommand,
  type PaneGeometry
} from './pane-resize'

/** 三栏都开着、终端也开着,全在中间值上。 */
const ALL: PaneGeometry = { history: 240, split: { total: 1200, frac: 0.5 }, max: false, term: 260 }
const go = (cmd: PaneCommand, layer: string, g: Partial<PaneGeometry> = {}, n = 1): ReturnType<typeof resizePane> =>
  resizePane(cmd, n, layer, { ...ALL, ...g })
const STEP = PANE_STEP / 1200

describe('★ 动的是焦点所在的那一栏', () => {
  it('对话:变宽 = 占的份额变大', () => {
    for (const layer of ['composer', 'chat', 'global', 'perm', 'butler']) {
      expect(go('pane-wider', layer), layer).toEqual({ what: 'split', value: 0.5 + STEP })
      expect(go('pane-narrower', layer), layer).toEqual({ what: 'split', value: 0.5 - STEP })
    }
  })

  it('右侧那几层:变宽 = 对话的份额变小', () => {
    for (const layer of ['right', 'editor', 'filetree', 'git', 'preview', 'doc']) {
      expect(go('pane-wider', layer), layer).toEqual({ what: 'split', value: 0.5 - STEP })
      expect(go('pane-narrower', layer), layer).toEqual({ what: 'split', value: 0.5 + STEP })
    }
  })

  it('历史栏调自己的宽,不碰另外两栏的比例', () => {
    expect(go('pane-wider', 'history')).toEqual({ what: 'history', value: 240 + PANE_STEP })
    expect(go('pane-narrower', 'history')).toEqual({ what: 'history', value: 240 - PANE_STEP })
  })

  it('右侧没开时,对话变宽就是历史栏变窄', () => {
    expect(go('pane-wider', 'composer', { split: null })).toEqual({ what: 'history', value: 240 - PANE_STEP })
    expect(go('pane-narrower', 'composer', { split: null })).toEqual({ what: 'history', value: 240 + PANE_STEP })
  })

  it('终端:变高是自己变高;在上面那几栏里变高是终端变矮', () => {
    expect(go('pane-taller', 'terminal')).toEqual({ what: 'term', value: 260 + PANE_STEP })
    expect(go('pane-shorter', 'terminal')).toEqual({ what: 'term', value: 260 - PANE_STEP })
    // 诊断和终端是同一块面板里的两页,高矮是一个。
    expect(go('pane-taller', 'diag')).toEqual({ what: 'term', value: 260 + PANE_STEP })
    expect(go('pane-taller', 'editor')).toEqual({ what: 'term', value: 260 - PANE_STEP })
    expect(go('pane-shorter', 'composer')).toEqual({ what: 'term', value: 260 + PANE_STEP })
  })

  it('⌃U 3 动三格', () => {
    expect(go('pane-wider', 'history', {}, 3)).toEqual({ what: 'history', value: 240 + 3 * PANE_STEP })
  })
})

describe('★ 到头停住,动不了就说一句', () => {
  it('上下限和拖分隔条的一样;已经在头上了说「到头了」', () => {
    expect(go('pane-wider', 'history', { history: 410 })).toEqual({ what: 'history', value: 420 })
    expect(go('pane-wider', 'history', { history: 420 })).toHaveProperty('note')
    expect(go('pane-narrower', 'history', { history: 180 })).toHaveProperty('note')
    expect(go('pane-wider', 'chat', { split: { total: 1200, frac: 0.8 } })).toHaveProperty('note')
    expect(go('pane-wider', 'right', { split: { total: 1200, frac: 0.25 } })).toHaveProperty('note')
    expect(go('pane-shorter', 'terminal', { term: 120 })).toHaveProperty('note')
    expect([clampHistoryWidth(0), clampHistoryWidth(9999)]).toEqual([180, 420])
    expect([clampChatFrac(0), clampChatFrac(1)]).toEqual([0.25, 0.8])
    expect([clampTermHeight(0), clampTermHeight(9999)]).toEqual([120, 900])
  })

  it('没有那条边:只有一栏、终端没开、终端是通栏、铺满着', () => {
    expect(go('pane-wider', 'composer', { split: null, history: null })).toHaveProperty('note')
    expect(go('pane-taller', 'composer', { term: null })).toHaveProperty('note')
    expect(go('pane-wider', 'terminal')).toHaveProperty('note')
    expect(go('pane-wider', 'editor', { max: true })).toHaveProperty('note')
    for (const layer of ['tasks', 'magit', 'scratch']) {
      expect(go('pane-wider', layer), layer).toHaveProperty('note')
      expect(go('pane-taller', layer), layer).toHaveProperty('note')
    }
  })
})
