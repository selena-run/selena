import { beforeEach, describe, expect, it } from 'vitest'
import { imAppLabel, registerForegroundProvider, resetForegroundForTest, sampleForeground, setImApps } from './foreground-sources'

beforeEach(() => resetForegroundForTest())

describe('前台提供者', () => {
  it('没人登记 ⇒ null', async () => {
    expect(await sampleForeground()).toBeNull()
  })

  it('★ 几个都登记时只问最后登记的那个;重新登记的排到最后', async () => {
    const asked: string[] = []
    const mk = (id: string) => async () => (asked.push(id), { app: id })
    registerForegroundProvider('a', mk('a'))
    registerForegroundProvider('b', mk('b'))
    expect(await sampleForeground()).toEqual({ app: 'b' })
    registerForegroundProvider('a', mk('a2'))
    expect(await sampleForeground()).toEqual({ app: 'a2' })
    expect(asked).toEqual(['b', 'a2'])
  })

  it('注销只撤自己那一份:被顶掉的旧注销函数不误删新登记的', async () => {
    const off1 = registerForegroundProvider('a', async () => ({ app: '旧' }))
    const off2 = registerForegroundProvider('a', async () => ({ app: '新' }))
    off1()
    expect(await sampleForeground()).toEqual({ app: '新' })
    off2()
    expect(await sampleForeground()).toBeNull()
  })

  it('提供者抛了 ⇒ null,不往采样器抛', async () => {
    registerForegroundProvider('a', async () => {
      throw new Error('插件宿主崩了')
    })
    expect(await sampleForeground()).toBeNull()
  })
})

describe('IM 规则', () => {
  it('★ 没人声明 ⇒ 谁都不是 IM(核心不认任何厂商)', () => {
    expect(imAppLabel('飞书', 'com.electron.lark')).toBeNull()
  })

  it('bundle id 按「包含」比(不分大小写),名字按「等于」比', () => {
    setImApps('lark', [{ label: '飞书', bundleIdContains: ['lark', 'feishu'], names: ['飞书', 'Lark'] }])
    expect(imAppLabel('', 'com.electron.lark')).toBe('飞书')
    expect(imAppLabel('X', 'com.bytedance.macos.FEISHU')).toBe('飞书')
    expect(imAppLabel('Lark', '')).toBe('飞书')
    expect(imAppLabel('lark', '')).toBeNull() // 名字是等于比,不放宽
    expect(imAppLabel('Safari', 'com.apple.Safari')).toBeNull()
  })

  it('空 bundle id 不会因为「包含空串」误中', () => {
    setImApps('p', [{ label: 'L', bundleIdContains: ['x'], names: [] }])
    expect(imAppLabel('Terminal', '')).toBeNull()
  })

  it('空表 = 撤掉;各插件的表互不覆盖', () => {
    setImApps('a', [{ label: 'A', bundleIdContains: ['aaa'], names: [] }])
    setImApps('b', [{ label: 'B', bundleIdContains: ['bbb'], names: [] }])
    expect(imAppLabel('', 'x.bbb')).toBe('B')
    setImApps('b', [])
    expect(imAppLabel('', 'x.bbb')).toBeNull()
    expect(imAppLabel('', 'x.aaa')).toBe('A')
  })
})
