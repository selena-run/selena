import { readdirSync, existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, type Plugin } from 'esbuild'
import { describe, expect, it } from 'vitest'
// @ts-expect-error 构建脚本是纯 JS,没有类型声明(打包和这份体检必须用同一个插件)
import { nodeSwaps as nodeSwapsUntyped } from '../../../scripts/harness-node-esbuild.mjs'

const nodeSwaps = nodeSwapsUntyped as () => Plugin

/**
 * R7(多引擎方案 设计文档 §4.2):新引擎的 driver 层
 * 从第一天起不许把 electron 牵进来 —— 以后上 VM 只是把它们打进节点 bundle。
 *
 * 怎么判:拿 esbuild 把每个文件当入口真打一遍(和 scripts/build-harness-node.mjs 同一个打包器),
 * 解析到 `electron` 就报错。这样判的是**传递**依赖,而且 `import type` 天然不算(打包时被擦掉,
 * 运行时也确实不加载)。读源码文本做不到这两点。
 *
 * 守的范围:engine-connection.ts、codex/、acp/ 下的所有非测试源文件,加上节点也要用的那几个
 * 旁边的文件(回退点表、待办留底、MCP 桥)和 node/ 自己。
 */

const HARNESS = path.dirname(fileURLToPath(import.meta.url))
const GUARDED_FILES = ['engine-connection.ts', 'codex-checkpoints.ts', 'codex-plans.ts', 'mcp-upstream.ts', 'mcp-bridge-opener.ts', 'session-mcp.ts']
const GUARDED_DIRS = ['codex', 'cursor', 'acp', 'node']

function guardedEntries(): string[] {
  const out = GUARDED_FILES.map((f) => path.join(HARNESS, f)).filter((f) => existsSync(f))
  const walk = (d: string): void => {
    if (!existsSync(d)) return
    for (const name of readdirSync(d)) {
      const p = path.join(d, name)
      if (statSync(p).isDirectory()) walk(p)
      else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && !name.endsWith('.d.ts')) out.push(p)
    }
  }
  for (const d of GUARDED_DIRS) walk(path.join(HARNESS, d))
  return out
}

/** 解析到 electron 就记下是谁引的。 */
function electronTrap(hits: string[]): Plugin {
  return {
    name: 'electron-trap',
    setup(b) {
      b.onResolve({ filter: /^electron(\/.*)?$/ }, (args) => {
        hits.push(`${path.relative(HARNESS, args.importer)} → ${args.path}`)
        return { path: args.path, external: true }
      })
    }
  }
}

async function electronImportsOf(entry: string): Promise<string[]> {
  const hits: string[] = []
  await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    // node_modules 里的包不进来(它们不会 import electron;进来只会拖慢),我们自己的源码全部跟进去。
    packages: 'external',
    logLevel: 'silent',
    plugins: [nodeSwaps(), electronTrap(hits)]
  })
  return hits
}

describe('R7 引擎层不碰 electron', () => {
  const entries = guardedEntries()

  it('守的文件确实存在(范围没被改名改空)', () => {
    expect(entries.map((e) => path.relative(HARNESS, e))).toContain('engine-connection.ts')
  })

  it.each(entries.map((e) => [path.relative(HARNESS, e), e]))('%s 的传递依赖里没有 electron', async (_rel, entry) => {
    expect(await electronImportsOf(entry)).toEqual([])
  })

  it('判据有分辨力:直接或间接引 electron 的入口会被抓到', async () => {
    // agent.ts 经 model-config 等一路牵到 electron —— 拿它当阳性对照。
    const hits = await electronImportsOf(path.join(HARNESS, '..', 'agent.ts'))
    expect(hits.length).toBeGreaterThan(0)
  })
})
