import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { TodoItem } from '../../shared/agent'
import { createCodexPlans, MAX_PLANS } from './codex-plans'

let dir = ''
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'cx-plans-'))))
afterEach(() => rmSync(dir, { recursive: true, force: true }))
const todo = (content: string): TodoItem => ({ content, status: 'pending' }) as TodoItem

it('同一轮留最后一版;重启后还在', () => {
  const file = join(dir, 'p.json')
  const a = createCodexPlans(file)
  a.note('U1', [todo('旧')])
  a.note('U1', [todo('新')])
  a.writer.flush()
  const b = createCodexPlans(file)
  expect(b.of('U1')).toEqual([todo('新')])
  expect(b.of('U2')).toBeNull()
  a.writer.dispose()
  b.writer.dispose()
})

it('超上限裁最久没动过的', () => {
  const p = createCodexPlans(join(dir, 'p.json'))
  for (let i = 0; i < MAX_PLANS; i++) p.note(`U${i}`, [todo('x')])
  p.note('U0', [todo('又动了')])
  p.note('new', [todo('y')])
  expect([p.of('U0')?.[0].content, p.of('U1'), p.of('new')?.[0].content]).toEqual(['又动了', null, 'y'])
  p.writer.dispose()
})

it('坏文件 / 坏条目:从能用的起,不抛', () => {
  const file = join(dir, 'p.json')
  writeFileSync(file, JSON.stringify({ v: 1, turns: { ok: [todo('a')], bad: [{ content: 1 }], worse: 'x' } }))
  const p = createCodexPlans(file)
  expect([p.of('ok')?.length, p.of('bad'), p.of('worse')]).toEqual([1, null, null])
  writeFileSync(file, '{')
  const q = createCodexPlans(file)
  expect(q.of('ok')).toBeNull()
  q.note('z', [todo('b')])
  q.writer.flush()
  expect(readFileSync(file, 'utf8')).toContain('"z"')
  p.writer.dispose()
  q.writer.dispose()
})
