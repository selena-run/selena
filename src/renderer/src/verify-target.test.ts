import { describe, it, expect } from 'vitest'
import { verifyTargetFromInput } from './verify-target'

/** 卡上那格 `detail` 的真实形状:`prettyJson(input)`(permission-core.ts)。 */
const detail = (o: unknown): string => JSON.stringify(o, null, 2)

describe('从工具卡的入参推落点', () => {
  it('具体路径 ⇒ 连父目录一起给(树要展开到那儿才看得见它)', () => {
    expect(verifyTargetFromInput(detail({ command: 'x', artifacts: ['.selena-out/report.json'] }))).toEqual({
      dir: '.selena-out',
      file: '.selena-out/report.json'
    })
  })

  it('★ glob 命中可能不止一个 ⇒ 只给目录,不替他挑一张', () => {
    expect(verifyTargetFromInput(detail({ artifacts: ['e2e/shots/*.png'] }))).toEqual({ dir: 'e2e/shots' })
  })

  it('`**` 砍在第一个带元字符的那一段之前', () => {
    expect(verifyTargetFromInput(detail({ artifacts: ['test-results/**/trace.zip'] }))).toEqual({
      dir: 'test-results'
    })
  })

  it('顶层的具体文件 ⇒ 目录是镜像根', () => {
    expect(verifyTargetFromInput(detail({ artifacts: ['out.txt'] }))).toEqual({ dir: '', file: 'out.txt' })
  })

  it('★ 落点就是镜像根本身 ⇒ 和"没有线索"同义,回 null(调用方只处理一种没落点)', () => {
    expect(verifyTargetFromInput(detail({ artifacts: ['*.png'] }))).toBeNull()
  })

  it('没要 artifacts ⇒ null(停在镜像根)', () => {
    expect(verifyTargetFromInput(detail({ command: 'npm test' }))).toBeNull()
  })

  it('★ 绝对路径 / `..` 滤掉 —— 让它们流下去只换来一次静默的空枪', () => {
    expect(verifyTargetFromInput(detail({ artifacts: ['/Users/x/.ssh/id_rsa'] }))).toBeNull()
    expect(verifyTargetFromInput(detail({ artifacts: ['../../etc/hosts'] }))).toBeNull()
  })

  it('滤掉的只是那一条,后面还有能用的就用它', () => {
    expect(verifyTargetFromInput(detail({ artifacts: ['/abs/a.txt', 'e2e/shots/b.png'] }))).toEqual({
      dir: 'e2e/shots',
      file: 'e2e/shots/b.png'
    })
  })

  it('★ detail 不是 JSON / 缺席 / artifacts 不是数组 ⇒ 一律 null,绝不抛', () => {
    expect(verifyTargetFromInput('不是 JSON')).toBeNull()
    expect(verifyTargetFromInput(undefined)).toBeNull()
    expect(verifyTargetFromInput('null')).toBeNull()
    expect(verifyTargetFromInput(detail({ artifacts: 'e2e/shots/*.png' }))).toBeNull()
    expect(verifyTargetFromInput(detail({ artifacts: [42, null] }))).toBeNull()
  })
})
