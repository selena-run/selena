import { describe, it, expect, vi } from 'vitest'
import { intakeFiles, mergeIntake, routePicked, skipNotice } from './file-intake'
import type { FilesBridge } from './file-intake'
import type { PickedFile } from '../../shared/fs'

// 只造出这份模块真正读到的那两个字段(name 用于跳过提示)。DOM 的 File 在 node 下不好造,
// 而 intakeFiles 只对它调 bridge.pathFor —— 假桥自己说得出路径。
const file = (name: string): File => ({ name }) as unknown as File

describe('routePicked', () => {
  it('图片进待发送区、项目内文件按路径引用、外部文本内联', () => {
    const picked: PickedFile[] = [
      { kind: 'image', name: 'a.png', mediaType: 'image/png', dataBase64: 'AAA' },
      { kind: 'project-file', name: 'agent.ts', path: 'src/main/agent.ts' },
      { kind: 'text', name: 'notes.md', content: 'hi', truncated: false }
    ]
    const out = routePicked(picked)
    expect(out.images).toEqual([{ mediaType: 'image/png', dataBase64: 'AAA' }])
    expect(out.atts).toEqual([
      { kind: 'project-file', path: 'src/main/agent.ts' },
      { kind: 'upload-text', name: 'notes.md', content: 'hi', truncated: false }
    ])
    expect(out.skipped).toEqual([])
  })

  it('收不下的那些一个都不静默丢掉 —— 每个都带文件名和原因', () => {
    const out = routePicked([
      { kind: 'unsupported', name: 'movie.mp4', reason: '不是文本文件,暂不支持' },
      { kind: 'unsupported', name: 'src', reason: '是个文件夹,拖里面的文件试试' }
    ])
    expect(out.images).toEqual([])
    expect(out.atts).toEqual([])
    expect(out.skipped).toEqual(['movie.mp4(不是文本文件,暂不支持)', 'src(是个文件夹,拖里面的文件试试)'])
  })

  it('节选标记跟着传下去(chip 上那个「节选」靠它)', () => {
    const out = routePicked([{ kind: 'text', name: 'big.log', content: 'x', truncated: true }])
    expect(out.atts[0]).toEqual({ kind: 'upload-text', name: 'big.log', content: 'x', truncated: true })
  })
})

describe('intakeFiles', () => {
  it('有磁盘路径的整批交给主进程,并把 projectId 一起带上(项目内归类靠它)', async () => {
    const read = vi.fn(async (): Promise<PickedFile[]> => [{ kind: 'project-file', name: 'b.ts', path: 'src/b.ts' }])
    const bridge: FilesBridge = { read, pathFor: (f) => `/repo/${f.name}` }
    const out = await intakeFiles([file('b.ts')], bridge, 'proj-1')
    expect(read).toHaveBeenCalledWith(['/repo/b.ts'], 'proj-1')
    expect(out.atts).toEqual([{ kind: 'project-file', path: 'src/b.ts' }])
  })

  it('一个文件都没有时不打扰主进程', async () => {
    const read = vi.fn(async (): Promise<PickedFile[]> => [])
    await intakeFiles([], { read, pathFor: () => '' }, undefined)
    expect(read).not.toHaveBeenCalled()
  })

  it('没有磁盘路径又不是图片(从网页里拖的)—— 照实说一句,不当作成功', async () => {
    const read = vi.fn(async (): Promise<PickedFile[]> => [])
    const out = await intakeFiles([file('从网页拖来的.bin')], { read, pathFor: () => '' }, undefined)
    expect(read).not.toHaveBeenCalled()
    expect(out.images).toEqual([])
    expect(out.skipped).toEqual(['从网页拖来的.bin(不是本机文件,只能收图片)'])
  })
})

describe('skipNotice', () => {
  it('全都收下了就不出声', () => {
    expect(skipNotice({ images: [{ mediaType: 'image/png', dataBase64: 'A' }], atts: [], skipped: [] })).toBe('')
  })

  it('一个都没收下时的措辞和"收下了一部分"不一样', () => {
    expect(skipNotice({ images: [], atts: [], skipped: ['a.mp4(原因)'] })).toBe('没能添加:a.mp4(原因)')
    expect(skipNotice({ images: [], atts: [{ kind: 'project-file', path: 'x.ts' }], skipped: ['a.mp4(原因)'] })).toBe(
      '这些文件没能添加:a.mp4(原因)'
    )
  })
})

describe('mergeIntake', () => {
  it('两条入口的结果按顺序拼起来', () => {
    const a = { images: [{ mediaType: 'image/png', dataBase64: 'A' }], atts: [], skipped: ['x'] }
    const b = { images: [], atts: [{ kind: 'project-file' as const, path: 'p' }], skipped: ['y'] }
    expect(mergeIntake(a, b)).toEqual({ images: a.images, atts: b.atts, skipped: ['x', 'y'] })
  })
})
