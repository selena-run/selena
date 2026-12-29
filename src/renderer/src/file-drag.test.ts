import { describe, it, expect } from 'vitest'
import { FILE_DRAG_MIME, absFilePath, hasInternalFileDrag, readFileDrag, startFileDrag } from './file-drag'

/** 一个够用的假 DataTransfer:只实现这份模块真正碰的那四样。 */
function fakeDt(init: Record<string, string> = {}): DataTransfer {
  const data: Record<string, string> = { ...init }
  return {
    get types() {
      return Object.keys(data)
    },
    setData: (k: string, v: string) => {
      data[k] = v
    },
    getData: (k: string) => data[k] ?? '',
    effectAllowed: 'uninitialized'
  } as unknown as DataTransfer
}

describe('absFilePath', () => {
  it('已经是绝对路径的原样返回 —— 会话里的路径多半就是这形状', () => {
    expect(absFilePath('/repo/src/a.ts', '/other')).toBe('/repo/src/a.ts')
  })

  it('相对路径拼到项目根上(附件 chip、文件树的 rel 都是这形状)', () => {
    expect(absFilePath('src/a.ts', '/repo')).toBe('/repo/src/a.ts')
  })

  it('根带尾斜杠也只出一个斜杠', () => {
    expect(absFilePath('src/a.ts', '/repo/')).toBe('/repo/src/a.ts')
  })

  it('相对路径 + 不知道项目根 ⇒ 空串(宁可拖不动,也不拼一个猜出来的路径)', () => {
    expect(absFilePath('src/a.ts', '')).toBe('')
    expect(absFilePath('', '/repo')).toBe('')
  })
})

describe('startFileDrag', () => {
  it('写进自定义 MIME,并留一份 text/plain 给应用外的落点', () => {
    const dt = fakeDt()
    expect(startFileDrag(dt, ['/repo/a.ts', '/repo/b.ts'])).toBe(true)
    expect(JSON.parse(dt.getData(FILE_DRAG_MIME))).toEqual({ paths: ['/repo/a.ts', '/repo/b.ts'] })
    expect(dt.getData('text/plain')).toBe('/repo/a.ts\n/repo/b.ts')
    // 拖文件是"再引用一次",不是"移走"。
    expect(dt.effectAllowed).toBe('copy')
  })

  it('一个绝对路径都拼不出来 ⇒ 降级成只有 text/plain(拖得动,但走的是"插一行文本")', () => {
    const dt = fakeDt()
    expect(startFileDrag(dt, ['', 'src/rel.ts'])).toBe(true)
    expect(dt.types).toEqual(['text/plain'])
    expect(dt.getData('text/plain')).toBe('src/rel.ts')
    // 关键:没有这一格,收下端就不会 preventDefault —— 正是降级想要的那条路。
    expect(hasInternalFileDrag(dt)).toBe(false)
  })

  it('一个非空路径都没有才返回 false(调用处据此 preventDefault),而且什么都不写', () => {
    const dt = fakeDt()
    expect(startFileDrag(dt, ['', ''])).toBe(false)
    expect(dt.types).toEqual([])
  })

  it('绝对的和相对的混在一起时,相对那条就地丢掉 —— 主进程送过去也会被过滤', () => {
    const dt = fakeDt()
    expect(startFileDrag(dt, ['/repo/a.ts', 'rel.ts'])).toBe(true)
    expect(JSON.parse(dt.getData(FILE_DRAG_MIME))).toEqual({ paths: ['/repo/a.ts'] })
    expect(dt.getData('text/plain')).toBe('/repo/a.ts')
  })
})

describe('hasInternalFileDrag', () => {
  it('dragover 阶段只认 types —— 那时 getData 恒为空', () => {
    expect(hasInternalFileDrag(fakeDt({ [FILE_DRAG_MIME]: '{}' }))).toBe(true)
  })

  it('拖一段选中的文字进来不算(那种 drop 交给 textarea 自己插入)', () => {
    expect(hasInternalFileDrag(fakeDt({ 'text/plain': 'hello' }))).toBe(false)
    expect(hasInternalFileDrag(null)).toBe(false)
  })
})

describe('readFileDrag', () => {
  it('读回那批路径', () => {
    const dt = fakeDt()
    startFileDrag(dt, ['/repo/a.ts'])
    expect(readFileDrag(dt)).toEqual(['/repo/a.ts'])
  })

  it('不是内部拖拽 ⇒ 空数组(照旧走 OS 文件那条分支)', () => {
    expect(readFileDrag(fakeDt({ 'text/plain': '/repo/a.ts' }))).toEqual([])
    expect(readFileDrag(null)).toEqual([])
  })

  it('载荷坏了不抛 —— 拖拽半路失败该是"什么都没加",不是整块界面白掉', () => {
    expect(readFileDrag(fakeDt({ [FILE_DRAG_MIME]: 'not json' }))).toEqual([])
    expect(readFileDrag(fakeDt({ [FILE_DRAG_MIME]: '{"paths":"nope"}' }))).toEqual([])
    expect(readFileDrag(fakeDt({ [FILE_DRAG_MIME]: '"a string"' }))).toEqual([])
  })

  it('混进来的相对路径就地丢掉 —— 主进程只认绝对路径,送过去会被静默过滤', () => {
    expect(readFileDrag(fakeDt({ [FILE_DRAG_MIME]: '{"paths":["/ok.ts","rel.ts",7]}' }))).toEqual(['/ok.ts'])
  })
})
