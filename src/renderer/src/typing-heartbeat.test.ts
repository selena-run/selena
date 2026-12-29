// @vitest-environment jsdom
//
// 打字心跳的两半:节流闸(每个项目各自 15s 一次)和「这一下算不算在写字」的判定。
// 闸坏了的样子:要么每键一条 IPC(看不出来,只是浪费),要么一个项目把另一个的心跳吃掉
// (采样器把那一分钟归错项目)—— 所以第二条用例单独钉"项目之间互不影响"。
import { describe, expect, it } from 'vitest'
import { TYPING_HEARTBEAT_MS, TYPING_PAUSE_MS, createTypingThrottle, isTypingTarget, noteKeystroke, typingPauseLeft } from './typing-heartbeat'

describe('createTypingThrottle', () => {
  it('同一个项目:第一下报,间隔内不报,到点再报', () => {
    const gate = createTypingThrottle()
    expect(gate('pA', 0)).toBe(true)
    expect(gate('pA', 1)).toBe(false)
    expect(gate('pA', TYPING_HEARTBEAT_MS - 1)).toBe(false)
    expect(gate('pA', TYPING_HEARTBEAT_MS)).toBe(true)
    // 被挡掉的那几下不顺延窗口:下一次到点是从上一次**报出去**的时刻算
    expect(gate('pA', 2 * TYPING_HEARTBEAT_MS)).toBe(true)
  })

  it('不同项目各算各的:A 刚报过不挡 B', () => {
    const gate = createTypingThrottle()
    expect(gate('pA', 0)).toBe(true)
    expect(gate('pB', 1)).toBe(true)
    expect(gate('pA', 2)).toBe(false)
    expect(gate('pB', 3)).toBe(false)
  })

  it('空项目 id 不报', () => {
    expect(createTypingThrottle()('', 0)).toBe(false)
  })

  it('间隔可配', () => {
    const gate = createTypingThrottle(100)
    expect(gate('p', 0)).toBe(true)
    expect(gate('p', 99)).toBe(false)
    expect(gate('p', 100)).toBe(true)
  })
})

describe('isTypingTarget', () => {
  const el = (html: string): Element => {
    const box = document.createElement('div')
    box.innerHTML = html
    return box.firstElementChild as Element
  }

  it('textarea / 文本类 input / contenteditable 算', () => {
    expect(isTypingTarget(el('<textarea></textarea>'))).toBe(true)
    expect(isTypingTarget(el('<input>'))).toBe(true)
    expect(isTypingTarget(el('<input type="search">'))).toBe(true)
    const ce = el('<div contenteditable="true"></div>') as HTMLElement
    // jsdom 不实现 isContentEditable,手动补上它在浏览器里的值
    Object.defineProperty(ce, 'isContentEditable', { value: true })
    expect(isTypingTarget(ce)).toBe(true)
  })

  it('Monaco 里的普通 div(EditContext 那种焦点)也算', () => {
    const editor = el('<div class="monaco-editor"><div><div class="native-edit-context"></div></div></div>')
    expect(isTypingTarget(editor.querySelector('.native-edit-context'))).toBe(true)
  })

  it('按钮 / 复选框 / 普通 div / 非元素 不算', () => {
    expect(isTypingTarget(el('<button></button>'))).toBe(false)
    expect(isTypingTarget(el('<input type="checkbox">'))).toBe(false)
    expect(isTypingTarget(el('<div></div>'))).toBe(false)
    expect(isTypingTarget(null)).toBe(false)
    expect(isTypingTarget(window)).toBe(false)
  })
})

describe('typingPauseLeft:手停了没有', () => {
  it('一记都没按过 = 停着;按过就从最后一记算起', () => {
    expect(typingPauseLeft(0)).toBe(0)
    noteKeystroke(1000)
    expect(typingPauseLeft(1000)).toBe(TYPING_PAUSE_MS)
    noteKeystroke(1400)
    expect(typingPauseLeft(1500)).toBe(TYPING_PAUSE_MS - 100)
    expect(typingPauseLeft(1400 + TYPING_PAUSE_MS)).toBe(0)
  })
})
