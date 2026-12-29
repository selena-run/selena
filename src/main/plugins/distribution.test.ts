import { describe, expect, it } from 'vitest'
import { devBuiltinIds, distributionFile, EMPTY_DISTRIBUTION, loadDistribution, parseDistribution } from './distribution'

const A = 'https://plugins.example.com/index.json'
const B = 'https://mirror.example.com/index.json'

describe('parseDistribution', () => {
  it('好的配置原样回来', () => {
    expect(parseDistribution({ name: ' 默认版 ', plugins: ['calendar', 'issues'], marketSources: [A, B] })).toEqual({
      dist: { name: '默认版', plugins: ['calendar', 'issues'], marketSources: [A, B] },
      problems: []
    })
  })
  it('坏条目丢掉、记一句,其余照用', () => {
    const r = parseDistribution({ plugins: ['calendar', 'Bad Id', 'calendar', 3], marketSources: ['http://evil.com/i.json', A, A, 'https://u:p@x.com/i.json', ''] })
    expect(r.dist).toEqual({ name: '', plugins: ['calendar'], marketSources: [A] })
    expect(r.problems).toHaveLength(7) // plugins 3 条 + 源 4 条
    expect(r.problems.join('\n')).toContain('http://evil.com')
  })
  it('字段缺省 = 空;类型不对记一句', () => {
    expect(parseDistribution({})).toEqual({ dist: EMPTY_DISTRIBUTION, problems: [] })
    expect(parseDistribution({ plugins: 'calendar', marketSources: A }).problems).toEqual(['plugins 要是数组', 'marketSources 要是数组'])
    expect(parseDistribution([]).problems).toEqual(['不是 JSON 对象'])
  })
  it('源超过上限的丢掉', () => {
    const many = Array.from({ length: 25 }, (_, i) => `https://s${i}.example.com/i.json`)
    const r = parseDistribution({ marketSources: many })
    expect(r.dist.marketSources).toHaveLength(20)
    expect(r.problems).toHaveLength(5)
  })
})

describe('distributionFile', () => {
  it('打包后读 Resources/distribution.json;dev 不读', () => {
    expect(distributionFile({ isPackaged: true, resourcesPath: '/App/Contents/Resources', env: {} })).toBe('/App/Contents/Resources/distribution.json')
    expect(distributionFile({ isPackaged: false, resourcesPath: '/x', env: {} })).toBeNull()
  })
  it('SELENA_DISTRIBUTION 两种模式都优先', () => {
    expect(distributionFile({ isPackaged: false, env: { SELENA_DISTRIBUTION: '/p.json' } })).toBe('/p.json')
    expect(distributionFile({ isPackaged: true, resourcesPath: '/R', env: { SELENA_DISTRIBUTION: ' /p.json ' } })).toBe('/p.json')
  })
})

describe('loadDistribution', () => {
  const enoent = (): string => {
    throw Object.assign(new Error('nope'), { code: 'ENOENT' })
  }
  it('不读 / 文件不在 = 空配置,不算问题(开源包、老包就没有这个文件)', () => {
    expect(loadDistribution(null)).toEqual({ dist: EMPTY_DISTRIBUTION, problems: [], found: false })
    expect(loadDistribution('/R/distribution.json', enoent)).toEqual({ dist: EMPTY_DISTRIBUTION, problems: [], found: false })
  })
  it('坏 JSON / 读不了:空配置 + 一句话,不算读到', () => {
    expect(loadDistribution('/d.json', () => '{')).toEqual({ dist: EMPTY_DISTRIBUTION, problems: ['/d.json 不是合法的 JSON'], found: false })
    const eacces = (): string => {
      throw Object.assign(new Error('denied'), { code: 'EACCES' })
    }
    expect(loadDistribution('/d.json', eacces).problems[0]).toContain('denied')
    expect(loadDistribution('/d.json', eacces).found).toBe(false)
    expect(loadDistribution('/d.json', () => '[]').found).toBe(false)
  })
  it('读到一份对象就算 found —— 哪怕一个插件都不列(只配了源的那种)', () => {
    expect(loadDistribution('/d.json', () => JSON.stringify({ plugins: [], marketSources: [A] }))).toEqual({
      dist: { name: '', plugins: [], marketSources: [A] },
      problems: [],
      found: true
    })
  })
  it('问题带上文件名', () => {
    const r = loadDistribution('/d.json', () => JSON.stringify({ marketSources: [A, 'ftp://x'] }))
    expect(r.dist.marketSources).toEqual([A])
    expect(r.problems).toEqual([expect.stringMatching(/^\/d\.json:marketSources 里的 "ftp:\/\/x" 不认/)])
  })
})

describe('devBuiltinIds', () => {
  const dist = { name: '默认版', plugins: [] as string[], marketSources: [A] }
  it('dev + 读到了配置:照它的 plugins 挑(空 = 一个都不带)', () => {
    expect(devBuiltinIds({ isPackaged: false, found: true, dist })).toEqual([])
    expect(devBuiltinIds({ isPackaged: false, found: true, dist: { ...dist, plugins: ['calendar'] } })).toEqual(['calendar'])
  })
  it('dev 没读到配置:不限(全部本地插件)', () => {
    expect(devBuiltinIds({ isPackaged: false, found: false, dist: EMPTY_DISTRIBUTION })).toBeNull()
  })
  it('打包后不限:包里带了什么就是什么', () => {
    expect(devBuiltinIds({ isPackaged: true, found: true, dist })).toBeNull()
  })
})
