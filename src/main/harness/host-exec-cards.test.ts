// host-exec-cards 的直接单测(2026-10-31,A3 把两张权限卡从 host-exec.ts 搬出来时补的)。
//
// 「命令全文在卡上」「这台 mac」「cwd」「两档免问」「sudo 卡没有始终允许」这些主干由
// host-exec.test.ts 经 re-export 钉着,原样保留。这里补 re-export 同一性和 `why` 的几个边角。

import { describe, it, expect } from 'vitest'
import * as hostExec from './host-exec'
import { hostExecPermissionRequest, hostExecSudoConfirmRequest } from './host-exec-cards'
import { HOST_EXEC_PERM_TOOL } from '../../shared/host-exec'

const BASE = { runId: 'r1', requestId: 'q1', command: 'npm run e2e', cwd: '/ws/selena-verify' }

describe('host-exec-cards · 和 host-exec 的出口是同一份实现', () => {
  it('re-export 出去的就是这里的函数,不是一份副本', () => {
    expect(hostExec.hostExecPermissionRequest).toBe(hostExecPermissionRequest)
    expect(hostExec.hostExecSudoConfirmRequest).toBe(hostExecSudoConfirmRequest)
  })
})

describe('闸 ④ 的卡 · why 的边角', () => {
  it('没给 why:summary 里没有那半句,也没有多出来的换行', () => {
    const r = hostExecPermissionRequest(BASE)
    expect(r.summary).not.toContain('它说这么做是为了')
    expect(r.summary).not.toContain('\n')
  })

  it('why 只有空白:当成没给', () => {
    expect(hostExecPermissionRequest({ ...BASE, why: '   \n ' }).summary).not.toContain('它说这么做是为了')
  })

  it('why 首尾空白被剥掉', () => {
    expect(hostExecPermissionRequest({ ...BASE, why: '  跑一遍 e2e  ' }).summary).toContain('\n它说这么做是为了:跑一遍 e2e')
  })

  it('runId / requestId 原样带回去 —— 渲染层靠它们把决定送回这一路', () => {
    const r = hostExecPermissionRequest(BASE)
    expect(r.runId).toBe('r1')
    expect(r.requestId).toBe('q1')
  })

  it('tool 和 persistRule 是同一个名字(不一致的话「永久允许」写进去了也不生效)', () => {
    const r = hostExecPermissionRequest(BASE)
    expect(r.tool).toBe(HOST_EXEC_PERM_TOOL)
    expect(r.persistRule).toBe(r.tool)
  })
})

describe('闸 ②-forceAsk 的卡', () => {
  it('★ 连 persistRule 这个键都没有 —— 不是给了一个空值', () => {
    const r = hostExecSudoConfirmRequest({ runId: 'r1', requestId: 'q1', command: 'sudo ls' })
    expect('persistRule' in r).toBe(false)
    expect(r.allowAlways).toBe(false)
    expect(r.danger).toBe('irreversible')
    expect(r.runId).toBe('r1')
    expect(r.requestId).toBe('q1')
  })
})
