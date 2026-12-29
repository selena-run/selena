// @vitest-environment jsdom
//
// 输入框 ⌥P / ⌥N:翻的顺序、草稿在最底下、改过的格子留着改动、两头不绕,以及 ⌃/ 撤得回来。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatItem } from './chat-types'
import { flipHistory, sentTexts, stepHistory, type HistoryWalk } from './composer-history'
import { currentMessage, resetEcho } from './echo'
import { pushDigit, pushMinus, pushUniversal, resetPrefixArg } from './prefix-arg'

// emacs-keys 那条 import 链在模块加载时就读 window.api(同 emacs-keys.test.ts)。
;(window as unknown as { api: unknown }).api = { platform: 'darwin', clipboard: { writeText: vi.fn(), readText: vi.fn(async () => '') } }
const { runEmacsInField } = await import('./emacs-keys')

const me = (text: string): ChatItem => ({ id: 0, kind: 'user', text })
const her = (text: string): ChatItem => ({ id: 0, kind: 'assistant', text })

describe('sentTexts', () => {
  it('新的在前;别人的话、只贴了图没写字的跳过,连着的同一句只算一条', () => {
    expect(sentTexts([me('一'), her('答'), me('二'), me('  '), me('二'), her('答'), me('三')])).toEqual(['三', '二', '一'])
  })

  it('隔开的同一句各算各的', () => {
    expect(sentTexts([me('继续'), me('别的'), me('继续')])).toEqual(['继续', '别的', '继续'])
  })
})

describe('stepHistory', () => {
  /** 按一串方向翻下去,每步先让 `edit` 有机会改框里的字。回每一步看到的(字或那句话)。 */
  function walkOf(draft: string, sent: string[], dirs: (1 | -1 | string)[]): string[] {
    let w: HistoryWalk | null = null
    let now = draft
    const seen: string[] = []
    for (const d of dirs) {
      if (typeof d === 'string') {
        now = d
        continue
      }
      const r = stepHistory(w, now, sent, d)
      w = r.walk
      if ('text' in r) now = r.text
      seen.push('text' in r ? r.text : `(${r.note})`)
    }
    return seen
  }

  it('往上越翻越早,到头说一句不绕回;往下一路回到没发出去的草稿,到底也说一句', () => {
    expect(walkOf('草稿', ['三', '二'], [1, 1, 1, -1, -1, -1])).toEqual(['三', '二', '(没有更早的了)', '三', '草稿', '(已经是草稿了)'])
  })

  it('这段对话里一句都没发过,另说一句', () => {
    expect(walkOf('草稿', [], [1])).toEqual(['(这段对话里还没发过话)'])
  })

  it('★ 翻出来改过再翻走,改动留在那一格 —— 草稿那格也一样', () => {
    expect(walkOf('草稿', ['三', '二'], [1, '三改', 1, -1, -1, '草稿改', 1, 1, -1, -1])).toEqual([
      '三', '二', '三改', '草稿', '三改', '二', '三改', '草稿改'
    ])
  })

  it('草稿正好就是上一句话:跳到再上一句,不给一记看着没反应的键', () => {
    expect(walkOf('三', ['三', '二'], [1, -1, -1])).toEqual(['二', '三', '(已经是草稿了)'])
  })

  it('★ ⌃/ 把框里的字撤回去之后,接着从那一格翻,不把那一格原来的话冲掉', () => {
    // ⌥P 翻到「三」,⌃/ 撤回草稿;再 ⌥P 还得是「三」,一路上「三」「二」都在。
    expect(walkOf('草稿', ['三', '二'], [1, '草稿', 1, 1, -1])).toEqual(['三', '三', '二', '三'])
  })

  it('★ 翻的途中对话又长了:眼前这一摞不挪位;回到草稿再往上,才看得见新的', () => {
    const a = stepHistory(null, '', ['二', '一'], 1)
    const b = stepHistory(a.walk, '二', ['三', '二', '一'], 1)
    expect(b).toMatchObject({ text: '一' })
    const c = stepHistory(stepHistory(b.walk, '一', ['三', '二', '一'], -1).walk, '二', ['三', '二', '一'], -1)
    expect(c).toMatchObject({ text: '' })
    expect(stepHistory(c.walk, '', ['三', '二', '一'], 1)).toMatchObject({ text: '三' })
  })
})

describe('flipHistory', () => {
  const items = [me('一'), me('二'), me('三')]
  let ta: HTMLTextAreaElement
  beforeEach(() => {
    resetEcho()
    resetPrefixArg()
    document.body.innerHTML = ''
    ta = document.createElement('textarea')
    document.body.appendChild(ta)
    ta.value = '写了一半'
    ta.setSelectionRange(1, 1)
  })

  it('★ 换成那句话、光标在末尾、受控组件收得到 input;⌃/ 一步一步撤得回来', () => {
    const onInput = vi.fn()
    ta.addEventListener('input', onInput)
    flipHistory(ta, flipHistory(ta, null, items, 1), items, 1)
    expect(ta.value).toBe('二')
    expect(ta.selectionStart).toBe(1)
    expect(onInput).toHaveBeenCalledTimes(2)
    runEmacsInField('undo', ta)
    expect(ta.value).toBe('三')
    runEmacsInField('undo', ta)
    expect(ta.value).toBe('写了一半')
  })

  it('没得翻:字和光标一动不动,底栏说一句', () => {
    flipHistory(ta, null, items, -1)
    expect([ta.value, ta.selectionStart]).toEqual(['写了一半', 1])
    expect(currentMessage()).toBe('已经是草稿了')
  })

  it('⌃U 2 一次翻两格;翻过头停在最早那句,也说一声', () => {
    pushUniversal()
    pushDigit(2)
    const w = flipHistory(ta, null, items, 1)
    expect(ta.value).toBe('二')
    pushUniversal()
    flipHistory(ta, w, items, 1)
    expect([ta.value, currentMessage()]).toEqual(['一', '没有更早的了'])
  })

  it('⌃U - 反着翻', () => {
    const w = flipHistory(ta, flipHistory(ta, null, items, 1), items, 1)
    pushUniversal()
    pushMinus()
    flipHistory(ta, w, items, 1)
    expect(ta.value).toBe('三')
  })
})
