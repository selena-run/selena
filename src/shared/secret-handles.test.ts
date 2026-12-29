import { describe, expect, it } from 'vitest'
import {
  looksLikeSecret,
  normalizeSecretName,
  placeholdersIn,
  redactDeep,
  redactRules,
  redactText,
  substituteDeep,
  suggestSecretName,
  unsubstituteDeep
} from './secret-handles'

const V = 'zq9Secr3tVALUE7731'

describe('normalizeSecretName', () => {
  it.each([
    ['gh-token', 'GH_TOKEN'],
    ['$SELENA_SECRET_NAS_PW', 'NAS_PW'],
    ['  nas password ', 'NAS_PASSWORD'],
    ['9lives', null],
    ['', null],
    ['x'.repeat(49), null]
  ])('%s → %s', (raw, want) => {
    expect(normalizeSecretName(raw)).toBe(want)
  })
})

describe('redactRules / redactText', () => {
  it('原值、base64、URL 编码都换掉;长的先换', () => {
    const val = 'p@ss/word+=1234'
    const rules = redactRules([['PW', val]])
    const b64 = Buffer.from(val).toString('base64')
    const text = `a=${val} b=${b64} c=${encodeURIComponent(val)}`
    const out = redactText(text, rules)
    expect(out).not.toContain(val)
    expect(out).not.toContain(b64)
    expect(out).not.toContain(encodeURIComponent(val))
    expect(out.match(/«secret:PW»/g)?.length).toBe(3)
    for (let i = 1; i < rules.length; i++) expect(rules[i - 1].needle.length).toBeGreaterThanOrEqual(rules[i].needle.length)
  })

  it('多行值逐行也能换(PEM 被别的工具重新折行时)', () => {
    const pem = '-----BEGIN KEY-----\nAAAABBBBCCCCDDDD\nEEEEFFFFGGGGHHHH\n-----END KEY-----'
    const out = redactText('xx EEEEFFFFGGGGHHHH yy', redactRules([['K', pem]]))
    expect(out).toBe('xx «secret:K» yy')
  })

  it('keep 里的路径原样保留,只遮内容;长路径先占住', () => {
    const rules = redactRules([['U', 'someuser42']])
    const f = '/Users/someuser42/ws/.env'
    expect(redactText(`${f}: U=someuser42 (/Users/someuser42)`, rules, ['/Users/someuser42', f])).toBe(
      `${f}: U=«secret:U» (/Users/someuser42)`
    )
    expect(redactText(`${f}: U=someuser42`, rules)).toBe('/Users/«secret:U»/ws/.env: U=«secret:U»') // 对照组
  })

  it('短于 4 的值不出规则(否则输出没法读)', () => {
    expect(redactRules([['P', 'abc']])).toEqual([])
  })

  it('redactDeep 没命中时返回同一个引用', () => {
    const obj = { a: ['x', { b: 'y' }] }
    expect(redactDeep(obj, redactRules([['S', V]]))).toBe(obj)
    const hit = { a: ['x', { b: `y${V}` }] }
    const out = redactDeep(hit, redactRules([['S', V]]))
    expect(out).not.toBe(hit)
    expect(JSON.stringify(out)).toContain('«secret:S»')
    expect(hit.a[1]).toEqual({ b: `y${V}` }) // 原对象没被改
  })
})

describe('占位符换值 / 换回', () => {
  it('substituteDeep 换已知的、收集缺的', () => {
    const r = substituteDeep({ c: 'a={{secret:GH}} b={{secret:nope}}' }, (n) => (n === 'GH' ? V : undefined))
    expect(r.value.c).toBe(`a=${V} b={{secret:nope}}`)
    expect(r.missing).toEqual(['NOPE'])
  })
  it('unsubstituteDeep 是它的逆', () => {
    const input = { c: `a=${V}` }
    const back = unsubstituteDeep(input, [['GH', V]])
    expect(back.c).toBe('a={{secret:GH}}')
    expect(substituteDeep(back, () => V).value).toEqual(input)
  })
  it('placeholdersIn 去重并规范化', () => {
    expect(placeholdersIn('{{secret:gh}} {{secret:GH}} {{secret:A_B}}')).toEqual(['GH', 'A_B'])
  })
})

describe('looksLikeSecret', () => {
  it.each([
    ['ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8', true],
    ['sk-ant-api03-' + 'Ab3dEf6hIj9kLm2nOp5qRs8t', true],
    ['AKIAIOSFODNN7EXAMPLE', true],
    ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', true],
    ['-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----', true],
    ['Xk9#mP2$vL8@qR5!wT3&zN7*', true], // 无前缀、高熵、四类字符
    ['hello world this is a sentence', false],
    ['a707f18f3c2d9e8b7a6f5e4d3c2b1a0f9e8d7c6b', false], // git sha
    ['/home/zhangsan.guest/selena-node/work/selena', false],
    ['https://example.com/path?token=abc', false],
    ['short', false],
    ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', false], // 低熵
    ['src/renderer/src/overlays.tsx:533', false],
    ['Src/Renderer9/Overlays-v2.tsx', false],
    ['wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', true] // AWS secret access key:带 / 也要认
  ])('%s → %s', (raw, want) => {
    expect(looksLikeSecret(raw)).toBe(want)
  })
})

describe('suggestSecretName', () => {
  it.each([
    ['ghp_abc', 'GITHUB_TOKEN'],
    ['sk-ant-x', 'ANTHROPIC_API_KEY'],
    ['sk-proj-x', 'OPENAI_API_KEY'],
    ['whatever', 'TOKEN']
  ])('%s → %s', (raw, want) => {
    expect(suggestSecretName(raw)).toBe(want)
  })
})
