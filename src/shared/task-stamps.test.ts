import { describe, expect, it } from 'vitest'
import { isStampedTag, taskStamps, type TagStamp } from './task-stamps'

const MIRROR = { event: true, noun: '会议', ownerName: 'Acme' }
const OK: TagStamp = { tag: '已确认', label: '房间确认过了' }
const B: TagStamp = { tag: 'b', label: 'B' }

describe('taskStamps', () => {
  it('镜像待办 + 带着声明过的标签 → 那枚图章', () => {
    expect(taskStamps({ tags: ['会议', '已确认'], mirror: MIRROR }, [OK])).toEqual([OK])
  })

  it('没带那枚标签 → 空(默认状态不该长出图章)', () => {
    expect(taskStamps({ tags: ['会议'], mirror: MIRROR }, [OK])).toEqual([])
  })

  // 图章标签是插件派生到镜像待办上的。用户在手建待办上打一个同名标签是他的自由 —— 照常显示成普通标签。
  it('手建待办即便打了同名标签也不画', () => {
    expect(taskStamps({ tags: ['已确认'] }, [OK])).toEqual([])
  })

  // 插件没在跑 = 名单里没有 = 那枚标签照常是 #标签。
  it('没人声明 → 空', () => {
    expect(taskStamps({ tags: ['已确认'], mirror: MIRROR }, [])).toEqual([])
  })

  it('多枚按待办自己标签的顺序,重复标签不重复画', () => {
    expect(taskStamps({ tags: ['b', '会议', '已确认', 'b'], mirror: MIRROR }, [OK, B])).toEqual([B, OK])
  })

  it('空值/缺字段一律空,永不抛', () => {
    expect(taskStamps(null, [OK])).toEqual([])
    expect(taskStamps(undefined, [OK])).toEqual([])
    expect(taskStamps({}, [OK])).toEqual([])
    expect(taskStamps({ mirror: MIRROR }, [OK])).toEqual([])
  })
})

describe('isStampedTag', () => {
  it('只认这条上画出来的那几枚', () => {
    expect(isStampedTag('已确认', [OK])).toBe(true)
    expect(isStampedTag('b', [OK])).toBe(false)
    expect(isStampedTag('已确认', [])).toBe(false)
  })
})
