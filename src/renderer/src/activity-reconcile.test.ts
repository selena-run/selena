// 对账浮层用的纯函数(activity-reconcile.tsx):一段怎么称呼、新建时默认叫什么。
// 目前只钉「手机」段 —— 锁着电脑、拿手机驱动 Selena 的那几分钟(见 main/phone-presence.ts)。
import { describe, it, expect } from 'vitest'
import type { ActivityContext, ReconcileSegment } from '../../shared/activity'
import { contextLabel, defaultTitle, evidenceLines } from './activity-reconcile'

const segOf = (context: ActivityContext): ReconcileSegment =>
  ({ id: 's1', start: '', end: '', minutes: 10, context, titles: [], lark: [] }) as unknown as ReconcileSegment

describe('手机段', () => {
  it('开着某个项目的对话:标签带项目名,新建默认就叫项目名', () => {
    const c: ActivityContext = { kind: 'phone', projectId: 'p1', projectName: 'Selena 主仓' }
    expect(contextLabel(c)).toBe('手机 · Selena 主仓')
    expect(defaultTitle(segOf(c))).toBe('Selena 主仓')
  })
  it('名字没解析到 ⇒ 退回项目 id,不显示成空', () => {
    const c: ActivityContext = { kind: 'phone', projectId: 'p1' }
    expect(contextLabel(c)).toBe('手机 · p1')
    expect(defaultTitle(segOf(c))).toBe('p1')
  })
  it('没开具体对话 ⇒ 不编项目', () => {
    const c: ActivityContext = { kind: 'phone' }
    expect(contextLabel(c)).toBe('手机上的 Selena')
    expect(defaultTitle(segOf(c))).toBe('Selena 开发')
  })
})

// 新桌面端给 `evidence`(通用证据),旧桌面端只给 `lark` —— 新渲染层两种都得照常显示。
describe('证据:evidence 优先,旧桌面端只给 lark 也认', () => {
  const away: ActivityContext = { kind: 'away' }
  it('evidence 在就用它;不认识的 kind 只说名字', () => {
    const s = {
      ...segOf(away),
      evidence: [
        { at: '2026-12-19T03:07:00.000Z', source: '某 IM', kind: 'msg', label: '张三' },
        { at: '2026-12-19T03:30:00.000Z', kind: 'ticket', label: 'OPS-1' }
      ],
      lark: [{ at: '2026-12-19T03:07:00.000Z', kind: 'msg', label: '旧字段不该被读' }]
    } as ReconcileSegment
    expect(defaultTitle(s)).toBe('和 张三 沟通')
    expect(evidenceLines(s).join('|')).toMatch(/和 张三 聊\|.* OPS-1$/)
    expect(evidenceLines(s).join('|')).not.toContain('旧字段')
  })
  it('只有 lark(旧桌面端)→ 照常显示', () => {
    const s = { ...segOf(away), lark: [{ at: '2026-12-19T03:30:00.000Z', kind: 'doc', label: '周报' }] } as ReconcileSegment
    expect(defaultTitle(s)).toBe('看《周报》')
    expect(evidenceLines(s)[0]).toMatch(/看了《周报》$/)
  })
})
