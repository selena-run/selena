import { describe, expect, it, vi } from 'vitest'
import { saveAll, saveCurrent, type SaveReport } from './save-report'

const at = (path: string, result: SaveReport['result']) => vi.fn(async () => ({ path, result }))

describe('保存之后底栏说的那一句', () => {
  it('第一处没有改动就接着问下一处;存到了就停', async () => {
    const [clean, dirty, never] = [at('a.md', 'clean'), at('b.ts', 'saved'), at('c.ts', 'saved')]
    expect(await saveCurrent([clean, dirty, never])).toBe('已保存 b.ts')
    expect(never).not.toHaveBeenCalled()
  })

  it('没存上也停在那一处,把名字说出来', async () => {
    const next = at('b.ts', 'saved')
    expect(await saveCurrent([at('a.md', 'failed'), next])).toContain('没存上 a.md')
    expect(next).not.toHaveBeenCalled()
  })

  it('开着但没改动、压根没开着文件,是两句话', async () => {
    expect(await saveCurrent([undefined, at('a.md', 'clean')])).toBe('没有改动')
    expect(await saveCurrent([undefined, async () => null])).toBe('没有要保存的文件')
  })
})

describe('saveAll —— 编辑器要被卸掉之前', () => {
  it('★ 每一处都存,不是存到头一处就停;有一处存不上就报它,后面的照存', async () => {
    const done: string[] = []
    const at = (path: string, result: SaveReport['result']) => async (): Promise<SaveReport> => {
      done.push(path)
      return { path, result }
    }
    expect(await saveAll([at('a', 'saved'), undefined, async () => null, at('b', 'clean'), at('c', 'saved')])).toBeNull()
    expect(done).toEqual(['a', 'b', 'c'])
    expect(await saveAll([at('d', 'failed'), at('e', 'saved')])).toBe('d')
    expect(done).toEqual(['a', 'b', 'c', 'd', 'e'])
  })
})
