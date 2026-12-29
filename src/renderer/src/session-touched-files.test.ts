import { describe, expect, it } from 'vitest'
import { touchedFiles } from './session-touched-files'
import type { ChatItem } from './chat-types'

let seq = 0
const user = (): ChatItem => ({ id: (seq += 1), kind: 'user', text: '问' }) as ChatItem
const edit = (filePath: string, extra: Partial<ChatItem> = {}): ChatItem =>
  ({
    id: (seq += 1),
    kind: 'tool',
    toolUseId: `tu-${seq}`,
    label: 'Edit',
    tool: 'Edit',
    done: true,
    change: { filePath, hunks: [{ oldText: 'a', newText: 'b' }] },
    ...extra
  }) as ChatItem
const write = (filePath: string): ChatItem =>
  ({
    id: (seq += 1),
    kind: 'tool',
    toolUseId: `tu-${seq}`,
    label: 'Write',
    tool: 'Write',
    done: true,
    change: { filePath, created: true, hunks: [{ oldText: '', newText: 'x' }] }
  }) as ChatItem
const read = (filePath: string, extra: Partial<ChatItem> = {}): ChatItem =>
  ({ id: (seq += 1), kind: 'tool', toolUseId: `tu-${seq}`, label: 'Read', tool: 'Read', done: true, fileRef: { filePath }, ...extra }) as ChatItem
const ckpt = (files: string[]): ChatItem =>
  ({ id: (seq += 1), kind: 'checkpoint', uuid: `u-${seq}`, fileCount: files.length, files }) as ChatItem

const paths = (r: ReturnType<typeof touchedFiles>) => ({
  created: r.created.map((f) => f.path),
  edited: r.edited.map((f) => f.path),
  read: r.read.map((f) => f.path)
})

describe('touchedFiles', () => {
  it('三路来源各进各的档', () => {
    const r = touchedFiles([user(), read('/p/r.ts'), edit('/p/e.ts'), write('/p/w.md'), ckpt(['/p/e.ts', '/p/gen.json'])])
    expect(paths(r)).toEqual({ created: ['/p/w.md'], edited: ['/p/gen.json', '/p/e.ts'], read: ['/p/r.ts'] })
  })

  it('★ 一个文件只落一档,取最高的:先读后改 → 只在「改过」', () => {
    const r = touchedFiles([user(), read('/p/a.ts'), edit('/p/a.ts')])
    expect(paths(r)).toEqual({ created: [], edited: ['/p/a.ts'], read: [] })
  })

  it('★ 档位不会往下掉:新建之后再读、再改,仍是「新建」', () => {
    const r = touchedFiles([user(), write('/p/n.md'), user(), read('/p/n.md'), edit('/p/n.md')])
    expect(paths(r)).toEqual({ created: ['/p/n.md'], edited: [], read: [] })
    expect(r.created[0].turn).toBe(2) // 但"最后一次碰它"跟着走
  })

  it('档内最近碰过的在最前', () => {
    const r = touchedFiles([user(), read('/p/a.ts'), read('/p/b.ts'), user(), read('/p/a.ts')])
    expect(r.read.map((f) => [f.path, f.turn])).toEqual([
      ['/p/a.ts', 2],
      ['/p/b.ts', 1]
    ])
  })

  it('失败的调用不算(没匹配上的 Edit、读了不存在路径的 Read)', () => {
    const r = touchedFiles([user(), edit('/p/x.ts', { isError: true }), read('/p/y.ts', { isError: true })])
    expect(paths(r)).toEqual({ created: [], edited: [], read: [] })
  })

  it('★ 绝对路径和相对路径并成一行,保留绝对的那份', () => {
    const r = touchedFiles([user(), edit('src/a.ts'), ckpt(['/home/me/p/src/a.ts'])])
    expect(r.edited.map((f) => f.path)).toEqual(['/home/me/p/src/a.ts'])
  })

  it('★ 同一轮里检查点不打乱卡的先后(先改 A 后改 B,检查点按 B、A 报)', () => {
    // ⚠️ 检查点里的顺序必须和卡**相反**,否则守卫在不在结果一样(第一版就是这么假绿的)。
    const r = touchedFiles([user(), edit('/p/A.ts'), edit('/p/B.ts'), ckpt(['/p/B.ts', '/p/A.ts'])])
    expect(r.edited.map((f) => f.path)).toEqual(['/p/B.ts', '/p/A.ts'])
  })

  it('检查点在后面的轮次里报到旧文件(Bash 又改了它)→ 刷新成最近', () => {
    const r = touchedFiles([user(), edit('/p/A.ts'), edit('/p/B.ts'), user(), ckpt(['/p/A.ts'])])
    expect(r.edited.map((f) => [f.path, f.turn])).toEqual([
      ['/p/A.ts', 2],
      ['/p/B.ts', 1]
    ])
  })

  it('还没有提问时轮次是 0;只问不碰文件 → 三档全空', () => {
    expect(touchedFiles([read('/p/a.ts')]).read[0].turn).toBe(0)
    expect(paths(touchedFiles([user(), { id: 99, kind: 'assistant', text: '看过了' } as ChatItem]))).toEqual({
      created: [],
      edited: [],
      read: []
    })
  })
})
