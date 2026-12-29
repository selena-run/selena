// 一条待办里该打开哪个链接(⌃C ⌃O),和「网址一个字都不许说出来」。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { OrgTask } from '../../shared/tasks'
import { firstLinkIn, linkOfTask, openTaskLink } from './task-link'

const openExternal = vi.fn()
vi.stubGlobal('window', { api: { browser: { openExternal } } })
beforeEach(() => openExternal.mockClear())

const task = (over: Partial<OrgTask>): OrgTask => ({
  id: 't',
  title: '事',
  state: 'TODO',
  tags: [],
  recurrence: null,
  createdAt: '2026-01-10T01:00:00.000Z',
  source: { kind: 'manual' },
  ...over
})
const meeting = (over: Partial<OrgTask> = {}): OrgTask =>
  task({ mirror: { ownerName: '飞书', noun: '会议', event: true } as OrgTask['mirror'], ...over })

describe('备注里的第一个网址', () => {
  it.each([
    ['裸写的', '看 https://a.com/x 再说', 'https://a.com/x'],
    ['从上往下数第一个', '先 https://a.com/1\n\n后 https://a.com/2', 'https://a.com/1'],
    ['中文紧跟在后面', '在 https://a.com/x（第三屏）。', 'https://a.com/x'],
    ['句号收尾', '见 https://a.com/x.', 'https://a.com/x'],
    ['链接写法,地址里带括号', '[纪要](https://a.com/x_(1))', 'https://a.com/x_(1)'],
    ['尖括号', '<https://a.com/x?a=1&b=2>', 'https://a.com/x?a=1&b=2'],
    ['导出时补上的反斜杠', 'https://a.com/foo\\_bar', 'https://a.com/foo_bar'],
    ['反引号里整段是地址', '地址 `http://devhost:8181/x`', 'http://devhost:8181/x'],
    ['文末统一写地址的', '看[这份][1],还有 https://b.com\n\n[1]: https://a.com/ref', 'https://a.com/ref'],
    ['清单和待办框里', '- [ ] 看 https://a.com/x', 'https://a.com/x']
  ])('%s', (_n, md, url) => expect(firstLinkIn(md)).toBe(url))

  it.each([
    ['空的', ''],
    ['一个都没有', '就几个字'],
    ['邮件地址不算', '写信给 a@b.com'],
    ['贴的图不算', '![图](https://a.com/x.png)'],
    ['相对路径不算', '[x](./a.md)'],
    ['别的协议不算', '[x](file:///etc/passwd) [y](javascript:alert)'],
    ['代码块里的命令不算', '```\ncurl https://a.com/x\n```']
  ])('没有:%s', (_n, md) => expect(firstLinkIn(md)).toBeNull())
})

describe('打开哪一个', () => {
  it('会议:会议信息里那个,不是备注里的', () => {
    const t = meeting({ sourceInfo: 'https://vc.example.cn/j/1?ticket=abc · 三楼', notes: 'https://a.com/x' })
    expect(linkOfTask(t)).toEqual({ url: 'https://vc.example.cn/j/1?ticket=abc', from: '会议链接' })
  })
  it('会议自己没带链接:看备注里写没写', () => {
    expect(linkOfTask(meeting({ sourceInfo: '三楼', notes: 'https://a.com/x' }))?.from).toBe('备注里的链接')
  })
  it('同步来的、但不是会议:不说成会议', () => {
    const t = task({ mirror: { ownerName: '某系统' } as OrgTask['mirror'], sourceInfo: 'https://a.com/x' })
    expect(linkOfTask(t)?.from).toBe('源头带来的链接')
  })

  it('交给系统浏览器那条路,说一句,话里没有网址', () => {
    const said: string[] = []
    const t = meeting({ sourceInfo: 'https://vc.example.cn/j/1?ticket=SECRET' })
    expect(openTaskLink(t, (x) => said.push(x))).toBeNull()
    expect(openExternal.mock.calls).toEqual([['https://vc.example.cn/j/1?ticket=SECRET']])
    expect(said).toEqual(['打开了会议链接'])
  })
  it('没有链接:说没有,什么都不打开', () => {
    const say = vi.fn()
    expect(openTaskLink(task({ notes: '字' }), say)).toBe('这一条里没有链接')
    expect(say).not.toHaveBeenCalled()
    expect(openExternal).not.toHaveBeenCalled()
  })
  it('主进程不认的长度:不说「打开了」,也不念网址', () => {
    const say = vi.fn()
    const why = openTaskLink(task({ notes: `https://a.com/${'x'.repeat(2000)}` }), say)
    expect(why).toBe('备注里的链接打不开:地址不完整,或者太长')
    expect(say).not.toHaveBeenCalled()
    expect(openExternal).not.toHaveBeenCalled()
  })
})
