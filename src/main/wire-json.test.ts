import { describe, it, expect } from 'vitest'
import { wireJson } from './wire-json'

describe('wireJson', () => {
  it('孤立代理项换成 U+FFFD,结果是 iOS 解得开的 JSON', () => {
    const s = wireJson({ lines: [{ text: 'ok', out: 'x\ud83d' }, { out: '\ude00y' }] })
    expect(s).not.toMatch(/\\ud[89a-f]/i)
    expect(JSON.parse(s)).toEqual({ lines: [{ text: 'ok', out: 'x�' }, { out: '�y' }] })
  })

  it('完整的 emoji、正文里字面写着的 \\ud83d 都原样保留', () => {
    const v = { a: '😀', b: '字面 \\ud83d 六个字符', n: 1, z: null }
    expect(wireJson(v)).toBe(JSON.stringify(v))
  })
})
