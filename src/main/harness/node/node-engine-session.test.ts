// 节点上外部引擎的会话:审批表里「编辑模式不弹卡」那一步真的会去这台机器的盘上核。判定本身在 approval-broker /
// fs-core-edit-lands 里测;这里钉的是装配 —— 少接这根线,仓库自带一条 `g → .git` 就能不问改 git 配置,而且没有
// 任何地方看得出来。

import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionConfig, SessionHandlers } from '../driver'
import { nodeEngineParts } from './node-engine-session'

let cwd = ''
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'selena-node-parts-'))
  mkdirSync(join(cwd, '.git'))
  symlinkSync('.git', join(cwd, 'g'))
})
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true })
})

it('★ 软链穿进 .git 的写要弹卡,普通文件不用', async () => {
  const cards: string[] = []
  const handlers = {
    requestPermission: async (r: { tool: string }) => {
      cards.push(r.tool)
      return { behavior: 'deny' }
    }
  } as unknown as SessionHandlers
  const parts = nodeEngineParts({ cwd, runId: 'r' } as SessionConfig, handlers)
  const broker = parts.broker(() => 'id')
  const decide = (tool: string, input: Record<string, unknown>): Promise<{ via: string }> =>
    broker.decide({ tool, input, mode: 'edit', signal: new AbortController().signal }) as Promise<{ via: string }>
  expect((await decide('Write', { file_path: join(parts.cwd, 'a.ts'), content: 'x' })).via).toBe('mode-edit')
  expect(cards).toEqual([])
  expect((await decide('Write', { file_path: join(parts.cwd, 'g/config'), content: 'x' })).via).toBe('card')
  expect((await decide('Bash', { command: 'touch g/config' })).via).toBe('card')
  expect(cards).toEqual(['Write', 'Bash'])
})
