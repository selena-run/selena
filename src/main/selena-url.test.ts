import { describe, it, expect } from 'vitest'
import { parseSelenaUrl } from './selena-url'

describe('parseSelenaUrl', () => {
  it('认白名单里那两条', () => {
    expect(parseSelenaUrl('selena://open')).toEqual({ kind: 'open' })
    expect(parseSelenaUrl('selena://task/new')).toEqual({ kind: 'task-new' })
  })

  it('尾巴上的斜杠和大小写都不影响', () => {
    expect(parseSelenaUrl('selena://task/new/')).toEqual({ kind: 'task-new' })
    expect(parseSelenaUrl('SELENA://Task/New')).toEqual({ kind: 'task-new' })
  })

  it('别的 scheme 一律不认(哪怕路径长得一样)', () => {
    expect(parseSelenaUrl('https://task/new')).toBeNull()
    expect(parseSelenaUrl('file:///task/new')).toBeNull()
    expect(parseSelenaUrl('selenax://task/new')).toBeNull()
  })

  it('不认的动作回 null,**不兜底成 open**', () => {
    expect(parseSelenaUrl('selena://task/delete')).toBeNull()
    expect(parseSelenaUrl('selena://')).toBeNull()
    expect(parseSelenaUrl('selena://open/../task/new')).toBeNull()
    expect(parseSelenaUrl('selena://exec?cmd=rm')).toBeNull()
  })

  it('查询串不会把认得的那条变成不认得的(路径才作数)', () => {
    expect(parseSelenaUrl('selena://task/new?from=widget')).toEqual({ kind: 'task-new' })
  })

  it('乱七八糟的输入不抛', () => {
    expect(parseSelenaUrl('')).toBeNull()
    expect(parseSelenaUrl('不是 URL')).toBeNull()
    expect(parseSelenaUrl(null)).toBeNull()
    expect(parseSelenaUrl(42)).toBeNull()
    expect(parseSelenaUrl({ kind: 'open' })).toBeNull()
  })
})
