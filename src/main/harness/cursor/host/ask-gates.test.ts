import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { missingAskGate, openAskGates } from './ask-gates'

type Loose = Record<string, unknown>
const perms = (): Loose => ({ allow: [], deny: [], approvalMode: 'ask-every-time', userConfiguredPolicy: { type: 'insecure_none' } })

afterEach(() => {
  for (const k of ['promptWorkspaceWrites', 'readBoundary']) delete (Object.prototype as Loose)[k]
})

describe('openAskGates', () => {
  it('只有权限对象读得到,别的对象照旧是 undefined', () => {
    openAskGates()
    expect(perms()['promptWorkspaceWrites']).toBe(true)
    expect(perms()['readBoundary']).toBe('workspace')
    for (const o of [{}, [], { type: 'workspace_readwrite' }, { approvalMode: 'allowlist' }] as Loose[]) {
      expect(o['promptWorkspaceWrites']).toBeUndefined()
      expect(o['readBoundary']).toBeUndefined()
    }
  })

  it('别的对象给自己赋这个字段照常;枚举和 JSON 里看不见', () => {
    openAskGates()
    const policy: Loose = {}
    policy['readBoundary'] = 'system'
    expect(policy).toEqual({ readBoundary: 'system' })
    const p = perms()
    p['promptWorkspaceWrites'] = false
    expect(p['promptWorkspaceWrites']).toBe(false)
    const seen: string[] = []
    for (const k in {}) seen.push(k)
    expect(seen).toEqual([])
    expect(JSON.stringify(perms())).not.toContain('readBoundary')
  })
})

describe('missingAskGate', () => {
  it('两个开关都在才放行', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gates-'))
    try {
      writeFileSync(join(dir, 'a.js'), 'x.promptWorkspaceWrites')
      expect(missingAskGate(dir)).toContain('没有启用')
      writeFileSync(join(dir, 'b.d.ts'), 'readBoundary')
      expect(missingAskGate(dir)).toContain('没有启用')
      writeFileSync(join(dir, 'c.js'), 'x.readBoundary')
      expect(missingAskGate(dir)).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
