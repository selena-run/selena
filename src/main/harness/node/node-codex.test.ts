// 节点上 Codex 引擎进程的换法:什么时候该换掉正在跑的那个,什么时候绝不能换(换 = 掐掉正在跑的对话)。
import { beforeEach, describe, expect, it, vi } from 'vitest'

interface FakeEngine {
  bin: string | null
  disposed: boolean
}
const made: FakeEngine[] = []
let bin: string | null = null

vi.mock('./engine-cli', () => ({ engineBin: () => bin }))
vi.mock('./engine-env', () => ({ engineEnv: () => ({}) }))
vi.mock('../codex/codex-engine', () => ({
  createCodexEngine: () => {
    const e = {
      bin,
      disposed: false,
      dispose: async () => {
        e.disposed = true
      }
    }
    made.push(e)
    return e
  }
}))

import { disposeNodeCodex, nodeCodexOwnEngine, nodeCodexRunningOwnEngine, noteCodexLogin } from './node-codex'

beforeEach(async () => {
  await disposeNodeCodex()
  noteCodexLogin('in') // 上一次问到的登录状态归位(有进程在表里时才会换,这里表是空的)
  made.length = 0
  bin = '/opt/codex-1'
})

describe('noteCodexLogin', () => {
  it('★ 没登录 → 登上了:换掉没登录时起的那个进程,下一次用的是新的', () => {
    noteCodexLogin('out')
    nodeCodexOwnEngine()
    noteCodexLogin('in')
    expect(made.map((e) => e.disposed)).toEqual([true])
    nodeCodexOwnEngine()
    expect(made).toHaveLength(2)
  })

  // 升级那几秒二进制不在原处,问到的是 no-cli;命令超时问到的是 unknown。都说明不了登录变没变。
  it.each(['no-cli', 'unknown'])('★ 登着的时候夹了一次「%s」:正在跑的进程不动', (blip) => {
    nodeCodexOwnEngine()
    noteCodexLogin('in')
    noteCodexLogin(blip)
    noteCodexLogin('in')
    expect(made.map((e) => e.disposed)).toEqual([false])
  })

  it('没登录 → 夹一次「没装」→ 登上了:照样要换', () => {
    noteCodexLogin('out')
    nodeCodexOwnEngine()
    noteCodexLogin('no-cli')
    noteCodexLogin('in')
    expect(made.map((e) => e.disposed)).toEqual([true])
  })

  it('一直登着:反复问不换', () => {
    nodeCodexOwnEngine()
    noteCodexLogin('in')
    noteCodexLogin('in')
    expect(made.map((e) => e.disposed)).toEqual([false])
  })
})

describe('nodeCodexRunningOwnEngine', () => {
  it('一个都没起过 → null,不为了问额度去起进程', () => {
    expect(nodeCodexRunningOwnEngine()).toBeNull()
    expect(made).toHaveLength(0)
  })

  it('★ 升级过:新旧两个都在时给新的那个;新的还没起过,旧的也能用', () => {
    const old = nodeCodexOwnEngine()
    bin = '/opt/codex-2'
    expect(nodeCodexRunningOwnEngine()).toBe(old)
    const now = nodeCodexOwnEngine()
    expect(now).not.toBe(old)
    expect(nodeCodexRunningOwnEngine()).toBe(now)
  })
})
