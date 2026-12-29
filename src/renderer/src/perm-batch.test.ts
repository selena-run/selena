import { describe, it, expect } from 'vitest'
import type { PermissionRequest } from '../../shared/agent'
import { permBatch, permDir } from './perm-batch'

/** 一条最小的请求。只有本文件关心的四个字段是变量,其余全给固定值。 */
function req(
  requestId: string,
  tool: string,
  filePath: string | null,
  danger: PermissionRequest['danger'] = 'normal'
): PermissionRequest {
  return {
    runId: 'r',
    requestId,
    tool,
    title: '标题',
    summary: '摘要',
    danger,
    technical: '',
    allowAlways: true,
    ...(filePath ? { change: { filePath, hunks: [{ oldText: 'a', newText: 'b' }] } } : {})
  }
}

describe('permDir', () => {
  it('取目录,不取文件名', () => {
    expect(permDir(req('1', 'Edit', '/a/b/c.ts'))).toBe('/a/b')
  })
  it('根目录下的文件是 /,不是空串', () => {
    expect(permDir(req('1', 'Edit', '/c.ts'))).toBe('/')
  })
  it('裸文件名归到 .', () => {
    expect(permDir(req('1', 'Edit', 'c.ts'))).toBe('.')
  })
  it('★ 没有 change 就是 null —— "取不到目录"和"目录是空串"必须分得开', () => {
    expect(permDir(req('1', 'Bash', null))).toBeNull()
  })
})

describe('permBatch', () => {
  it('空队列给空数组', () => {
    expect(permBatch([])).toEqual([])
  })

  it('同工具同目录的连号并成一批,顺序照队列原样', () => {
    const q = [req('1', 'Edit', '/p/src/a.ts'), req('2', 'Edit', '/p/src/b.ts'), req('3', 'Edit', '/p/src/c.ts')]
    expect(permBatch(q).map((p) => p.requestId)).toEqual(['1', '2', '3'])
  })

  it('★ 不在队首后面挨着也算 —— 判据是"同一件事",不是"排在一起"', () => {
    // 中间夹一条别的目录:它不进这一批,但它后面那条同目录的仍然要收进来。
    // 反过来写(遇到不同的就停)的话,AI 交替改两个目录时批量就永远只有 1 条。
    const q = [req('1', 'Edit', '/p/src/a.ts'), req('2', 'Edit', '/p/test/x.ts'), req('3', 'Edit', '/p/src/b.ts')]
    expect(permBatch(q).map((p) => p.requestId)).toEqual(['1', '3'])
  })

  it('工具不同不合并', () => {
    const q = [req('1', 'Edit', '/p/a.ts'), req('2', 'Write', '/p/b.ts')]
    expect(permBatch(q).map((p) => p.requestId)).toEqual(['1'])
  })

  it('目录不同不合并', () => {
    const q = [req('1', 'Edit', '/p/src/a.ts'), req('2', 'Edit', '/p/dist/a.ts')]
    expect(permBatch(q).map((p) => p.requestId)).toEqual(['1'])
  })

  it('★ 红线项永不合并 —— 队首是红线时只有它自己', () => {
    const q = [req('1', 'Edit', '/p/a.ts', 'irreversible'), req('2', 'Edit', '/p/b.ts')]
    expect(permBatch(q).map((p) => p.requestId)).toEqual(['1'])
  })

  it('★ 红线项永不被合并进来 —— 队首正常、后面那条是红线', () => {
    const q = [req('1', 'Edit', '/p/a.ts'), req('2', 'Edit', '/p/b.ts', 'irreversible')]
    expect(permBatch(q).map((p) => p.requestId)).toEqual(['1'])
  })

  it('★ 没有 change 的工具一律单独问(两条 Bash 的共同点只有工具名)', () => {
    const q = [req('1', 'Bash', null), req('2', 'Bash', null)]
    expect(permBatch(q).map((p) => p.requestId)).toEqual(['1'])
  })

  it('同一个文件的两条也合并 —— 判据是目录', () => {
    // 记在这儿是因为它是一个**有意的取舍**:同文件的第二条多半在改第一条的结果,
    // 分开看更稳妥。但"同目录"这条判据不区分它,而为它单开一条例外会让规则变成两层。
    const q = [req('1', 'Edit', '/p/a.ts'), req('2', 'Edit', '/p/a.ts')]
    expect(permBatch(q).map((p) => p.requestId)).toEqual(['1', '2'])
  })
})
