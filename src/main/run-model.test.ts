import { beforeEach, expect, it } from 'vitest'
import { CH } from '../shared/api/channels'
import { __resetRunModelForTest, noteBroadcastForModel, runModel } from './run-model'

beforeEach(__resetRunModelForTest)

it('开头报的先用着,真在答的那个盖过它;别的频道、别的事件、没写模型的不动它', () => {
  const ev = (payload: unknown, ch: string = CH.agent.event): void => noteBroadcastForModel(ch, payload)
  expect(runModel('t')).toBeUndefined()
  ev({ runId: 't', kind: 'session', meta: { model: 'claude-opus-5-6' } })
  expect(runModel('t')).toBe('claude-opus-5-6')
  ev({ runId: 't', kind: 'usage', model: 'claude-haiku-5-5' })
  ev({ runId: 't', kind: 'usage' })
  ev({ runId: 't', kind: 'text', model: 'x' })
  ev({ runId: 't', kind: 'usage', model: 'x' }, 'other')
  ev(null)
  expect(runModel('t')).toBe('claude-haiku-5-5')
  expect(runModel('u')).toBeUndefined()
})
