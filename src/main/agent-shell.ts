// ─────────────────────────────────────────────────────────────────────────────
// 「agent 命令用的 shell」的落盘(userData/agent-shell.json)—— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 形状和校验在 `shared/agent-shell.ts`;这个文件只管"存在哪"和"去文件系统上核一下"。
// 结构照抄 `tool-policy.ts`(内存缓存 + createWriter 去抖落盘)。
//
// **每次读都重新解析**,不缓存解析结果:brew 升级 / 卸载 bash 之后,下一次读就该看得出来,
// 而解析只是一次 stat,便宜。缓存的只是人填的那串原文。

import { accessSync, constants, readFileSync } from 'fs'
import { execFile } from 'child_process'
import { join } from 'path'
import { app } from 'electron'
import { createWriter } from './store-file'
import { resolveTool } from './bin-path'
import {
  coerceAgentShellPath,
  resolveAgentShell,
  type AgentShellProbe,
  type AgentShellState
} from '../shared/agent-shell'

function storePath(): string {
  return join(app.getPath('userData'), 'agent-shell.json')
}

let cache: string | null = null
const writer = createWriter(storePath, () => ({ path: cache ?? '' }), { pretty: false })

function rawPath(): string {
  if (cache !== null) return cache
  try {
    cache = coerceAgentShellPath((JSON.parse(readFileSync(storePath(), 'utf8')) as { path?: unknown }).path)
  } catch {
    cache = ''
  }
  return cache
}

function isExecutable(p: string): boolean {
  try {
    accessSync(p, constants.X_OK)
    return true
  } catch {
    return false
  }
}

const deps = { isExecutable, resolveTool: (name: string) => resolveTool(name) }

export function getAgentShell(): AgentShellState {
  return resolveAgentShell(rawPath(), deps)
}

export function setAgentShell(raw: unknown): AgentShellState {
  cache = coerceAgentShellPath(raw)
  writer.schedule()
  return getAgentShell()
}

/** 两个读者用的:可用就给绝对路径,没配 / 不可用给 null。 */
export function resolvedAgentShell(): string | null {
  return getAgentShell().resolved
}

/**
 * 设置页那颗「检测」:对**输入框里的值**(不一定已保存)跑一次 `--version`。
 * 3 秒上限 —— `--version` 不该慢,慢了本身就说明这个路径有问题。
 */
export function probeAgentShell(raw: unknown): Promise<AgentShellProbe> {
  const state = resolveAgentShell(raw, deps)
  if (!state.resolved) return Promise.resolve({ state })
  const file = state.resolved
  return new Promise((resolve) => {
    execFile(file, ['--version'], { timeout: 3000 }, (err, stdout) => {
      if (err) {
        resolve({ state, error: err.message })
        return
      }
      const version = String(stdout).split('\n').find((l) => l.trim())?.trim()
      resolve(version ? { state, version } : { state, error: '--version 没有输出' })
    })
  })
}

/** 测试用:丢掉内存缓存。 */
export function __resetAgentShellForTest(): void {
  cache = null
}
