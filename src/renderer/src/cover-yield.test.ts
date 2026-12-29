import { describe, expect, it } from 'vitest'
import { coverAtHand, coversToShut, savedAsYouGo, type Covers } from './cover-yield'

const none: Covers = { scratch: null, agedit: false, tasks: false, magit: false }
const up = (c: Partial<Covers>): Covers => ({ ...none, ...c })

describe('要落到底下去,先收起哪几块', () => {
  it('没有盖着的:什么都不收', () => {
    expect(coversToShut(none)).toEqual([])
  })

  it('★ 半屏的草稿纸不收 —— 旁边看得见', () => {
    expect(coversToShut(up({ scratch: 'half' }))).toEqual([])
    expect(coversToShut(up({ scratch: 'half', tasks: true }))).toEqual(['tasks'])
  })

  it('★ 叠着的一起收,不然露出来的是另一块', () => {
    expect(coversToShut(up({ scratch: 'full', tasks: true, magit: true }))).toEqual(['scratch', 'tasks', 'magit'])
  })

  it('★ 批量编辑开着就让不开,别的也先别收', () => {
    expect(coversToShut(up({ agedit: true, scratch: 'full' }))).toBe('stuck')
  })
})

describe('手上这个说的是哪一块', () => {
  it('没有盖着的,光标在哪儿都是底下那些', () => {
    for (const layer of ['global', 'editor', 'composer', 'scratch', 'tasks', 'magit']) expect(coverAtHand(layer, none), layer).toBe(null)
  })

  it('★ 半屏的草稿纸:光标在纸上才是它,在旁边的代码里就是那份代码', () => {
    expect(coverAtHand('scratch', up({ scratch: 'half' }))).toBe('scratch')
    expect(coverAtHand('editor', up({ scratch: 'half' }))).toBe(null)
  })

  it('★ 铺满的:光标落在终端里、没处可落时也是它 —— 底下那个文件照样看不见', () => {
    for (const layer of ['global', 'terminal']) {
      expect(coverAtHand(layer, up({ scratch: 'full' })), layer).toBe('scratch')
      expect(coverAtHand(layer, up({ tasks: true })), layer).toBe('tasks')
      expect(coverAtHand(layer, up({ magit: true })), layer).toBe('magit')
      expect(coverAtHand(layer, up({ agedit: true })), layer).toBe('agedit')
    }
  })

  it('叠着两块:光标在哪块里就是哪块', () => {
    const both = up({ scratch: 'half', tasks: true, magit: true })
    expect(coverAtHand('scratch', both)).toBe('scratch')
    expect(coverAtHand('magit', both)).toBe('magit')
    expect(coverAtHand('tasks', both)).toBe('tasks')
  })
})

it('按了存:待办改完就在盘上了,magit 没有可存的,两句不一样', () => {
  expect(savedAsYouGo('tasks')).toBe('待办改了就存,不用按')
  expect(savedAsYouGo('magit')).toBe('眼前这一块不是文件,没东西可存')
})
