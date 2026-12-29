import { describe, expect, it } from 'vitest'
import { shortRoomName } from './meeting-room'

describe('shortRoomName', () => {
  // 待办行显示的就是这个短名。样本取自 2026-07-31 真跑 `event.attendees list` 的 display_name。
  it('房号 + 房名(楼层/容量/楼栋都去掉)', () => {
    expect(shortRoomName('3层-NO.307 青松厅(6) Acme-A座')).toBe('307 青松厅')
    expect(shortRoomName('3层-NO.311 白桦厅(10) Acme-A座')).toBe('311 白桦厅')
    expect(shortRoomName('3层-NO.305 红枫厅(6) Acme-A座')).toBe('305 红枫厅')
  })

  it('楼栋在前也认(room-find 的形状)', () => {
    expect(shortRoomName('Acme-A座-3层-NO.308 紫藤厅(10)')).toBe('308 紫藤厅')
  })

  it('表情不进短名(实测有「银杏厅 🎦(20)」)', () => {
    expect(shortRoomName('3层-NO.309 银杏厅 🎦(20) Acme-A座')).toBe('309 银杏厅')
  })

  it('没有 NO. 也能靠 3 位以上的数字认出房号 —— 楼层是 1-2 位,不会被当成房号', () => {
    expect(shortRoomName('3F-1201 大会议室(20) 西塔')).toBe('1201 大会议室')
    expect(shortRoomName('12层-808 洽谈室')).toBe('808 洽谈室')
  })

  it('压根没房号 ⇒ 退回清洗过的完整名(失效方向是"长一点",不是显示错)', () => {
    expect(shortRoomName('大会议室(20)')).toBe('大会议室')
    expect(shortRoomName('会议室A')).toBe('会议室A')
  })

  it('提取跑偏时也退回完整名(号后面只跟着一个楼层/楼栋字)', () => {
    expect(shortRoomName('100层-201 房间')).toBe('100层-201 房间')
  })

  it('空 / undefined 回空串(调用方据此决定要不要渲染)', () => {
    expect(shortRoomName(undefined)).toBe('')
    expect(shortRoomName('   ')).toBe('')
  })
})
