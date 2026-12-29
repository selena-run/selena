// 书签怎么认回原处(./bookmarks.ts)。

import { describe, expect, it } from 'vitest'
import { coerceBookmarks, defaultName, findLine, findSaid, lineText, put, saidAt, whereOf, type Bookmark, type ChatAt, type Said } from './bookmarks'

const code = (name: string, line = 1, text = 'x'): Bookmark => ({ name, kind: 'code', path: 'src/a.ts', line, text })

describe('代码那一行', () => {
  const src = ['import a', '', 'function go() {', '  return 1', '}', '', 'function stop() {', '  return 1', '}'].join('\n')

  it('没动过:就是原来那行,哪怕别处有一模一样的', () => {
    expect(findLine(src, 4, 'return 1')).toBe(4)
    expect(findLine(src, 8, 'return 1')).toBe(8)
  })

  it('★ 上面加了、删了几行:往两头找最近的那一行', () => {
    expect(findLine(`${'// 新加的\n'.repeat(3)}${src}`, 8, 'return 1')).toBe(7)
    expect(findLine(src.split('\n').slice(2).join('\n'), 7, 'function stop() {')).toBe(5)
    // 原来那个行号已经超过整份的长度。
    expect(findLine('function stop() {', 900, 'function stop() {')).toBe(1)
  })

  it('整份里都没有:null', () => {
    expect(findLine(src, 4, 'return 2')).toBeNull()
  })

  it('缩进、行尾的回车不算改动;特别长的一行照样认得', () => {
    expect(findLine('a\r\n    return 1\r\n', 2, lineText(src, 4))).toBe(2)
    const long = 'x'.repeat(5000)
    expect(lineText(long, 1).length).toBeLessThan(300)
    expect(findLine(`\n${long}`, 1, lineText(long, 1))).toBe(2)
  })

  it('空行也记得住', () => {
    expect(findLine(src, 6, lineText(src, 6))).toBe(6)
  })
})

describe('对话那一条', () => {
  const said = (kind: string, text: string, uuid?: string): Said => ({ kind, text, ...(uuid ? { sourceUuid: uuid } : {}) })
  const log = [said('user', '继续'), said('assistant', '好'), { kind: 'tool' }, said('user', '继续'), said('assistant', '做完了')]
  const mark = (at: number, items = log): ChatAt => {
    const it = saidAt(items, at)
    if (!it) throw new Error('没认出来')
    return { kind: 'chat', sessionId: 's', title: '标题', who: it.who, uuid: it.uuid, text: it.text, nth: it.nth, offset: 0 }
  }

  it('停在工具卡上:算它前面最近的那句话', () => {
    expect(saidAt(log, 2)).toMatchObject({ who: 'assistant', text: '好', at: 1 })
    expect(saidAt([{ kind: 'notice', text: '载入中' }], 0)).toBeNull()
  })

  it('★ 一模一样的话说过几遍:记的是第几遍', () => {
    expect(mark(3).nth).toBe(1)
    expect(findSaid(log, mark(0))).toBe(0)
    expect(findSaid(log, mark(3))).toBe(3)
  })

  it('★ 有编号就认编号,前面插了多少条都不怕', () => {
    const withId = [said('user', '继续', 'u1'), said('user', '继续', 'u2')]
    const b = mark(1, withId)
    expect(findSaid([said('user', '继续', 'u0'), ...withId], b)).toBe(2)
    // 编号对不上(换了一份没编号的记录)就退回按字认。
    expect(findSaid([said('user', '继续'), said('user', '继续')], b)).toBe(1)
  })

  it('她没说完的时候记的:说完了还是那一条;人说的和她说的不串', () => {
    const b = mark(0, [said('assistant', '先看一眼')])
    expect(findSaid([said('user', '先看一眼这个'), said('assistant', '先看一眼代码,再动手')], b)).toBe(1)
  })

  it('同样的话少了几遍:取剩下的最后一条;一条都没了是 -1', () => {
    expect(findSaid([said('user', '继续')], mark(3))).toBe(0)
    expect(findSaid([said('user', '别的')], mark(3))).toBe(-1)
  })
})

describe('名字、存取', () => {
  it('预填的名字和旁边那行小字', () => {
    expect(defaultName(code('', 12))).toBe('a.ts:12')
    expect(defaultName({ kind: 'file', path: 'docs/a.md', anchor: 'x', heading: '第二节' })).toBe('a.md › 第二节')
    expect(defaultName({ kind: 'file', path: 'docs/a.md', anchor: '', heading: '' })).toBe('a.md')
    const chat: ChatAt = { kind: 'chat', sessionId: 's', title: '改键位', who: 'user', uuid: '', text: '第一行\n第二行', nth: 0, offset: 0 }
    expect(defaultName(chat)).toBe('改键位 › 第一行 第二行')
    expect(whereOf(chat)).toContain('改键位')
  })

  it('同名的换成新的,放最前', () => {
    expect(put([code('a', 1), code('b', 2)], code('b', 9))).toEqual([code('b', 9), code('a', 1)])
  })

  it('★ 存进去读回来一个字不差;坏了的只丢那一枚', () => {
    const all: Bookmark[] = [
      code('a', 3, 'return 1'),
      { name: 'b', kind: 'file', path: 'docs/a.md', anchor: 'x', heading: '第二节' },
      { name: 'c', kind: 'chat', sessionId: 's', title: 't', who: 'user', uuid: 'u', text: '继续', nth: 2, offset: 5 }
    ]
    expect(coerceBookmarks(JSON.parse(JSON.stringify({ p: all })))).toEqual({ p: all })
    const bad = [null, 'x', { name: 'n' }, { ...all[0], line: 'three' }, { ...all[2], who: 'tool' }, { ...all[1], name: '' }]
    expect(coerceBookmarks({ p: [...bad, all[0]], q: 'x', r: bad })).toEqual({ p: [all[0]] })
    expect(coerceBookmarks(undefined)).toEqual({})
  })
})
