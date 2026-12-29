import { describe, it, expect } from 'vitest'
import { buildAucRequest, cleanHotwords } from './stt-config'

/** 取出 corpus(没有热词时它就不该存在)。 */
function corpusOf(cfg: Record<string, unknown>): Record<string, unknown> | undefined {
  return cfg['corpus'] as Record<string, unknown> | undefined
}
function hotwordsIn(cfg: Record<string, unknown>): string[] {
  const ctx = corpusOf(cfg)?.['context']
  expect(typeof ctx, 'corpus.context 必须是 string —— 服务端会对它的内容再 unmarshal 一次').toBe('string')
  const parsed = JSON.parse(ctx as string) as { hotwords: Array<{ word: string }> }
  return parsed.hotwords.map((h) => h.word)
}

describe('cleanHotwords', () => {
  it('去空、去重、保序', () => {
    expect(cleanHotwords(['中继', '  ', '中继', 'Selena', ''])).toEqual(['中继', 'Selena'])
  })

  it('丢掉超长的单词(那是用户把整句话粘进来了)', () => {
    expect(cleanHotwords(['ok', 'x'.repeat(21)])).toEqual(['ok'])
  })

  // 少发一个热词 = 那个词识别得不准;整个请求被拒 = 用户的一整句话消失。所以是截断。
  it('总量超预算时截断,不报错', () => {
    // 每个词 4 字 × 40 个 = 160 字,预算 100 字 → 只能留下 25 个。
    // 每个词 4 字 × 150 个 = 600 字,预算 400 字 → 只能留下 100 个。
    const many = Array.from({ length: 150 }, (_, i) => `词表${String(i).padStart(3, '0')}`.slice(0, 4))
    const kept = cleanHotwords(Array.from(new Set(many)))
    expect(kept.join('').length).toBeLessThanOrEqual(400)
    expect(kept.length).toBeLessThan(150)
    expect(kept[0], '截断从尾部下手,前面的词原样保留').toBe(many[0])
  })
})

describe('buildAucRequest', () => {
  it('没有热词时,整个 corpus 键不出现', () => {
    // 发 corpus:{} 或 context:'' 都可能踩服务端的 unmarshal 失败 —— 为一个空功能赔上整段语音。
    expect(corpusOf(buildAucRequest())).toBeUndefined()
    expect(corpusOf(buildAucRequest([]))).toBeUndefined()
    expect(corpusOf(buildAucRequest(['  ']))).toBeUndefined()
  })

  it('热词包成 context 里的一层 JSON 文本', () => {
    expect(hotwordsIn(buildAucRequest(['中继', 'Selena']))).toEqual(['中继', 'Selena'])
  })

  it('开着语义顺滑与规范化', () => {
    const req = buildAucRequest()
    expect(req['enable_ddc'], '去口水词:实测关掉之后开头那个「嗯」就回来了').toBe(true)
    expect(req['enable_itn'], '数字/日期规范化').toBe(true)
    expect(req['enable_punc']).toBe(true)
  })
})
