// 「哪些文件手机能打开」的那张表。
//
// 这是远程读文件这条路上**唯一**的授权判据,所以这里钉的不是"功能能用",是它的**边界**:
// 宽一格就等于把工作区开给网络那头,窄一格就是屏幕上那一行点不开。

import { describe, it, expect, beforeEach } from 'vitest'
import {
  __resetSessionFilesForTest,
  isSessionFile,
  noteSessionFile,
  noteSessionFilesFromEvent,
  noteSessionFilesFromLines,
  sessionFileCount
} from './session-files'

beforeEach(() => __resetSessionFilesForTest())

describe('登记与判定', () => {
  it('登记过的逐字认,没登记的不认', () => {
    noteSessionFile('/work/selena/src/main/index.ts')
    expect(isSessionFile('/work/selena/src/main/index.ts')).toBe(true)
    expect(isSessionFile('/work/selena/src/main/other.ts')).toBe(false)
  })

  // ★ 这条是整张表的命门。改成 `startsWith` 之类的"宽松一点",`/a/b.ts` 就会给
  //   `/a/b.ts.bak` 开门 —— 而那种改动看起来完全无害。
  it('不做前缀匹配:登记了一个文件,不等于放行它的同前缀邻居', () => {
    noteSessionFile('/work/a/b.ts')
    expect(isSessionFile('/work/a/b.ts.bak')).toBe(false)
    expect(isSessionFile('/work/a/b')).toBe(false)
    expect(isSessionFile('/work/a')).toBe(false)
  })

  // ★ 手机传上来的东西一律 UNTRUSTED。`..` 拼不出集合里的字符串,但 normalize 之后可能
  //   等价 —— 那是**同一个文件**,认它是对的;认不出来的形状一律拒。
  it('normalize 之后等价的路径算同一个;相对路径 / 非字符串一律拒', () => {
    noteSessionFile('/work/a/b.ts')
    expect(isSessionFile('/work/a/../a/b.ts')).toBe(true)
    expect(isSessionFile('a/b.ts')).toBe(false)
    expect(isSessionFile('')).toBe(false)
    expect(isSessionFile(null)).toBe(false)
    expect(isSessionFile(42)).toBe(false)
  })

  it('相对路径不收进表 —— 猜一个根拼上去是最坏的做法', () => {
    noteSessionFile('src/main/index.ts')
    noteSessionFile(undefined)
    expect(sessionFileCount()).toBe(0)
  })
})

describe('从事件里摘', () => {
  // Edit/Write/MultiEdit 走 change.filePath —— 「她正在编辑」那条。
  it('收 change.filePath', () => {
    noteSessionFilesFromEvent({ kind: 'tool', tool: 'Edit', change: { filePath: '/work/a.ts', hunks: [] } })
    expect(isSessionFile('/work/a.ts')).toBe(true)
  })

  // ★ Read 的路径在**另一个字段**(fileRef)。手机端此刻还没画这一行,但授权层先认 ——
  //   否则以后加 UI 时会表现成"看得见却点不开",而那时没人会想到问题出在这儿。
  it('收 fileRef.filePath(Read)', () => {
    noteSessionFilesFromEvent({ kind: 'tool', tool: 'Read', fileRef: { filePath: '/work/r.ts' } })
    expect(isSessionFile('/work/r.ts')).toBe(true)
  })

  it('不是 tool 事件、形状不对的一律不收', () => {
    noteSessionFilesFromEvent({ kind: 'assistant-text', text: '/work/x.ts' })
    noteSessionFilesFromEvent({ kind: 'tool', change: { filePath: 42 } })
    noteSessionFilesFromEvent(null)
    noteSessionFilesFromEvent('/work/x.ts')
    expect(sessionFileCount()).toBe(0)
  })
})

describe('从冷底稿里摘', () => {
  // ★ 光靠广播那个挂点是不够的:环里只有这次启动之后的尾巴。重启一次,昨天那段对话里
  //   每一行文件就全都点不开了 —— 而界面上看不出任何异常。
  it('打开一段历史会话之后,那些文件行点得开', () => {
    noteSessionFilesFromLines([
      { who: 'her', text: '改好了' },
      { who: 'tool', text: '', tool: { id: 't1', name: 'Edit', label: '编辑', files: [{ path: '/work/a.ts' }, { path: '/work/b.css' }] } },
      { who: 'tool', text: '', tool: { id: 't2', name: 'Bash', label: '跑命令' } }
    ])
    expect(isSessionFile('/work/a.ts')).toBe(true)
    expect(isSessionFile('/work/b.css')).toBe(true)
    expect(sessionFileCount()).toBe(2)
  })

  it('形状不对不抛', () => {
    expect(() => noteSessionFilesFromLines(null)).not.toThrow()
    expect(() => noteSessionFilesFromLines([null, {}, { tool: { files: 'nope' } }])).not.toThrow()
    expect(sessionFileCount()).toBe(0)
  })
})

describe('上限', () => {
  // 这个集合进程级、不落盘 —— 留着不清就是纯泄漏。
  it('超过上限丢最老的', () => {
    for (let i = 0; i < 2100; i++) noteSessionFile(`/work/f${i}.ts`)
    expect(sessionFileCount()).toBe(2000)
    expect(isSessionFile('/work/f0.ts')).toBe(false)
    expect(isSessionFile('/work/f2099.ts')).toBe(true)
  })

  // ★ 反复编辑的那个文件恰恰是你最可能想在手机上点开的 —— 它不该因为"登记得早"被挤掉。
  it('再登记一次会回到队尾', () => {
    for (let i = 0; i < 2000; i++) noteSessionFile(`/work/f${i}.ts`)
    noteSessionFile('/work/f0.ts') // 她又改了一次第一个文件
    noteSessionFile('/work/new.ts') // 挤掉的应该是 f1,不是 f0
    expect(isSessionFile('/work/f0.ts')).toBe(true)
    expect(isSessionFile('/work/f1.ts')).toBe(false)
  })
})
