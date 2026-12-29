import { describe, it, expect } from 'vitest'

import { parseViewJson } from './npm-latest'

describe('parseViewJson', () => {
  it('认得 npm view --json 的真实输出', () => {
    // 2026-10-22 实测 `npm view @anthropic-ai/claude-agent-sdk version --json` 的原样输出。
    expect(parseViewJson('"0.3.308"\n')).toBe('0.3.308')
  })

  it('认不出的一律 null —— 不从裸文本里猜版本号', () => {
    for (const junk of [
      '',
      '   ',
      '0.3.308', // 不带 --json 的裸输出:这里**刻意不认**,免得哪天改了参数还悄悄能跑
      '[]',
      '["0.3.307","0.3.308"]', // 多版本数组:形状变了就该说不认,不是挑一个
      '{"version":"0.3.308"}',
      '"   "',
      'npm ERR! code E404'
    ]) {
      expect(parseViewJson(junk), junk).toBeNull()
    }
  })
})
