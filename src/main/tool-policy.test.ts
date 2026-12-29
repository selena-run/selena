// 工具集白名单的落盘(userData/tool-policy.json)。coerce 的边界情况已经在
// shared/tool-policy.test.ts 钉死,这里只管:读写往返、文件不存在/损坏时的默认值、
// setToolPolicy 的返回值就是即将落盘的规范化结果。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

let userData = ''
vi.mock('electron', () => ({ app: { getPath: () => userData } }))

import { flushAllStores } from './store-file'
import { __resetToolPolicyForTest, getToolPolicy, setToolPolicy, toolPolicyForOptions } from './tool-policy'

beforeEach(() => {
  if (userData) rmSync(userData, { recursive: true, force: true })
  userData = mkdtempSync(join(tmpdir(), 'selena-tool-policy-'))
  // P4-2 接 createWriter 后 getToolPolicy() 有了持久内存缓存——不重置的话上一条用例的
  // cache 会跨到这一条(userData 换了新目录,内存缓存却是模块级单例,不随之失效)。
  __resetToolPolicyForTest()
})

describe('getToolPolicy — 默认值', () => {
  it('文件不存在 → 空对象', () => {
    expect(getToolPolicy()).toEqual({})
  })

  it('文件内容不是合法 JSON → 空对象,不抛', () => {
    mkdirSync(userData, { recursive: true })
    writeFileSync(join(userData, 'tool-policy.json'), 'not json')
    expect(getToolPolicy()).toEqual({})
  })
})

describe('setToolPolicy / getToolPolicy — 往返', () => {
  it('写入后读回同一份(经过 coerce 规范化)', () => {
    const result = setToolPolicy({ tools: ['Read', 'Grep'], disallowedTools: ['Bash'] })
    expect(result).toEqual({ tools: ['Read', 'Grep'], disallowedTools: ['Bash'], toolAliases: undefined })
    expect(getToolPolicy()).toEqual(result)
  })

  it('坏形状写入会被 coerce 兜底成规范值再落盘,不是原样写脏数据', () => {
    setToolPolicy({ tools: 'not-an-array', disallowedTools: ['Bash', 123] })
    flushAllStores() // createWriter 去抖——裸读磁盘前得先逼它落盘
    const raw = JSON.parse(readFileSync(join(userData, 'tool-policy.json'), 'utf8'))
    expect(raw).toEqual({ disallowedTools: ['Bash'] })
  })

  it('再次 setToolPolicy 整份覆盖,不是合并', () => {
    setToolPolicy({ tools: ['Read'] })
    setToolPolicy({ disallowedTools: ['Bash'] })
    expect(getToolPolicy()).toEqual({ tools: undefined, disallowedTools: ['Bash'], toolAliases: undefined })
  })
})

describe('toolPolicyForOptions', () => {
  it('等价于 getToolPolicy(),给会话组装 Options 用', () => {
    setToolPolicy({ toolAliases: { WebSearch: 'MySearch' } })
    expect(toolPolicyForOptions()).toEqual(getToolPolicy())
  })
})
