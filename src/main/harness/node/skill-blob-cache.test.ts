// ─────────────────────────────────────────────────────────────────────────────
// 节点侧技能内容缓存 —— 守的是「内容寻址」这四个字真的成立。
// ─────────────────────────────────────────────────────────────────────────────
//
// 这块东西不大,但它是 B(跨会话不重传)的全部信任基础,而且**收的是 wire 入站**。所以这一组
// 的重心不在"存得进取得出",而在三条:
//  ① `put` 自己重算 sha256,对不上就丢 —— 缓存里不可能有一块"名字是 A、内容是 B"的东西。
//     ⚠️ `Buffer.from(x,'base64')` 对非法字符是**跳过**不是抛,所以少了这一步,一段被截断的
//        base64 会安安静静变成一块短了几个字节的"内容"。
//  ② sha 要当文件名,形状不对一律拒(路径穿越闸)。
//  ③ `read` 读回来再校一遍;对不上就删掉并回 null —— 宁可报缺块让控制面补送,也不把一块坏
//     内容装进技能目录。缺块的下游是"整份 plugin 不挂",那是明面上的缺失;坏内容是暗地里的谎。

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createHash } from 'node:crypto'
import { clearSkillBlobCache, hasSkillBlob, putSkillBlob, readSkillBlob } from './skill-blob-cache'

const sha = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex')
const b64 = (s: string | Buffer): string => Buffer.from(s as never).toString('base64')

beforeEach(() => clearSkillBlobCache())
afterEach(() => clearSkillBlobCache())

describe('putSkillBlob / readSkillBlob(内容寻址)', () => {
  it('存进去再取出来,字节逐字不变', () => {
    const data = Buffer.from('---\nname: demo\n---\n\n正文有中文', 'utf8')
    expect(putSkillBlob(sha(data), b64(data))).toBe(true)
    expect(hasSkillBlob(sha(data))).toBe(true)
    expect(readSkillBlob(sha(data))?.equals(data)).toBe(true)
  })

  it('二进制也一样(base64 往返不损)', () => {
    const data = Buffer.from([0, 1, 2, 0xff, 0xfe, 0, 7, 0x80])
    expect(putSkillBlob(sha(data), b64(data))).toBe(true)
    expect(readSkillBlob(sha(data))?.equals(data)).toBe(true)
  })

  it('★ sha 和内容对不上 → 拒收,而且缓存里不留任何东西', () => {
    const claimed = sha('我说这是 A')
    expect(putSkillBlob(claimed, b64('实际是 B'))).toBe(false)
    expect(hasSkillBlob(claimed)).toBe(false)
  })

  it('★ base64 被截断 → 拒收(Buffer.from 不会抛,只有重算 sha 拦得住)', () => {
    const data = Buffer.from('一段够长的内容,截掉尾巴之后 base64 仍然解得出来', 'utf8')
    const full = b64(data)
    expect(putSkillBlob(sha(data), full.slice(0, full.length - 8))).toBe(false)
    expect(hasSkillBlob(sha(data))).toBe(false)
  })

  it('★ sha 形状不对一律拒 —— 它要当文件名(路径穿越闸)', () => {
    const good = sha('x')
    for (const bad of [good.toUpperCase(), good.slice(0, 63), `${good}f`, '../../../etc/passwd', 'a/b', '', 42, null, undefined])
      expect(putSkillBlob(bad, b64('x'))).toBe(false)
  })

  it('b64 不是非空字符串 → 拒', () => {
    for (const bad of ['', 42, null, undefined, {}, Buffer.from('x')]) expect(putSkillBlob(sha('x'), bad)).toBe(false)
  })

  it('同一块存两次是幂等的(第二次只更新使用时间)', () => {
    const data = Buffer.from('重复的内容')
    expect(putSkillBlob(sha(data), b64(data))).toBe(true)
    expect(putSkillBlob(sha(data), b64(data))).toBe(true)
    expect(readSkillBlob(sha(data))?.equals(data)).toBe(true)
  })

  it('没存过的取不出来:has=false、read=null(不抛)', () => {
    expect(hasSkillBlob(sha('从没存过'))).toBe(false)
    expect(readSkillBlob(sha('从没存过'))).toBeNull()
  })

  it('形状不对的 sha 去读 → null,不去碰文件系统', () => {
    for (const bad of ['../../etc/passwd', '', 42, null]) expect(readSkillBlob(bad)).toBeNull()
  })

  it('★ clearSkillBlobCache 之后一块都不剩 —— 内容不落 VM 常驻盘(§6 第 4 条)', () => {
    const data = Buffer.from('会被清掉的内容')
    putSkillBlob(sha(data), b64(data))
    clearSkillBlobCache()
    expect(hasSkillBlob(sha(data))).toBe(false)
    // 清完还能继续用(下一次 put 自己把根目录重新建出来)。
    expect(putSkillBlob(sha(data), b64(data))).toBe(true)
    expect(readSkillBlob(sha(data))?.equals(data)).toBe(true)
  })

  it('多块互不干扰', () => {
    const a = Buffer.from('第一块')
    const b = Buffer.from('第二块')
    putSkillBlob(sha(a), b64(a))
    putSkillBlob(sha(b), b64(b))
    expect(readSkillBlob(sha(a))?.toString('utf8')).toBe('第一块')
    expect(readSkillBlob(sha(b))?.toString('utf8')).toBe('第二块')
  })
})
