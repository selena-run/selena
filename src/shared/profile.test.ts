import { describe, it, expect } from 'vitest'
import { chatelaineTagline, coerceProfile, emptyProfile, roleClause } from './profile'

describe('coerceProfile', () => {
  it('垃圾输入 → 全空,不抛', () => {
    for (const raw of [null, undefined, 42, 'x', [], { name: 1, role: ['x'] }]) {
      expect(coerceProfile(raw)).toEqual(emptyProfile())
    }
  })

  it('文本字段:去首尾空白、换行压成空格、截长', () => {
    const p = coerceProfile({ name: '  Ada\nL  ', role: 'x'.repeat(100) })
    expect(p.name).toBe('Ada L')
    expect(p.role).toHaveLength(40)
  })

  it('邮箱不像邮箱就丢掉(VAPID subject 宁可用占位也别拿半截地址)', () => {
    expect(coerceProfile({ email: 'a@b.co' }).email).toBe('a@b.co')
    expect(coerceProfile({ email: 'not-an-email' }).email).toBe('')
    expect(coerceProfile({ email: 'a @b.co' }).email).toBe('')
  })

})

describe('题注与称呼:留空时的中性说法', () => {
  it('英文题注', () => {
    expect(chatelaineTagline('Ada')).toBe("Ada's Chatelaine")
    expect(chatelaineTagline('')).toBe('Your Chatelaine')
  })
  it('告警提示词里的称呼', () => {
    expect(roleClause('SRE')).toBe('一位 SRE')
    expect(roleClause('后端工程师')).toBe('一位后端工程师')
    expect(roleClause('')).toBe('他')
  })
})
