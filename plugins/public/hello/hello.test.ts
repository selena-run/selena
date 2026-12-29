// Hello 示例插件的单测 —— 也是「插件怎么测」的样例:不起 Selena,手搓一个只带声明能力的假 ctx。
// 真宿主 + 真界面那一截由 e2e/hello-plugin-probe.mjs 验(「添加本地开发目录」这条第三方路径)。

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { builtinModules, createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { IntegActionResult, IntegDialog, PluginContext, PluginIntegrationDef, PluginModule, PluginTool } from '../../../src/plugin-api'
import { MANIFEST_FILE, PLUGIN_API_VERSION, satisfiesRange, validateManifest } from '../../../src/shared/plugins'

const DIR = __dirname
const hello = createRequire(__filename)('./main.cjs') as PluginModule

let storage: string
beforeEach(() => {
  storage = mkdtempSync(join(tmpdir(), 'hello-plugin-'))
})
afterEach(() => {
  rmSync(storage, { recursive: true, force: true })
})

interface Fake {
  ctx: PluginContext
  tools: () => PluginTool[]
  integ: () => PluginIntegrationDef
  state: Array<Record<string, unknown>>
  warns: string[]
}

function fakeCtx(caps: string[] = ['tools', 'ui.cards']): Fake {
  let tools: PluginTool[] = []
  let integ: PluginIntegrationDef | null = null
  const state: Array<Record<string, unknown>> = []
  const warns: string[] = []
  const ctx = {
    plugin: { id: 'hello', version: '0.1.0', dir: DIR, capabilities: caps },
    storagePath: storage,
    log: { info: () => {}, warn: (...a: unknown[]) => warns.push(a.join(' ')), error: () => {} },
    ...(caps.includes('tools') ? { tools: { register: (t: PluginTool[]) => (tools = t), describe: () => {}, supersede: () => {} } } : {}),
    ...(caps.includes('ui.cards')
      ? {
          integration: {
            register: (d: PluginIntegrationDef) => (integ = d),
            setState: (s: Record<string, unknown>) => state.push(s),
            prompt: () => {},
            changed: () => {}
          }
        }
      : {}),
    openExternal: async () => {},
    onDispose: () => {}
  } as unknown as PluginContext
  return {
    ctx,
    tools: () => tools,
    integ: () => {
      if (!integ) throw new Error('没登记集成')
      return integ
    },
    state,
    warns
  }
}

const greet = async (f: Fake, input: Record<string, unknown> = {}): Promise<string> => {
  const t = f.tools().find((x) => x.name === 'greet')
  if (!t) throw new Error('没有 greet')
  const r = await t.run(input, { butler: false, signal: new AbortController().signal })
  const first = r.content[0]
  return first.type === 'text' ? first.text : ''
}

const save = (f: Fake, name: string): Promise<IntegActionResult> => {
  const run = f.integ().runAction
  if (!run) throw new Error('没有 runAction')
  return run({ integrationId: 'hello', actionId: 'save', dialogId: 'settings', values: { name } })
}

const settings = (f: Fake): Promise<IntegDialog> => {
  const s = f.integ().settings
  if (!s) throw new Error('没有 settings')
  return s()
}

const fieldValue = (d: IntegDialog, name: string): unknown => {
  const b = d.blocks.find((x) => x.kind === 'field' && x.name === name)
  return b && b.kind === 'field' ? b.value : undefined
}

describe('清单', () => {
  it('能过 Selena 的清单校验,API 版本和当前 Selena 兼容,入口文件在', () => {
    const check = validateManifest(JSON.parse(readFileSync(join(DIR, MANIFEST_FILE), 'utf8')))
    expect(check).toMatchObject({ ok: true })
    if (!check.ok) return
    expect(satisfiesRange(PLUGIN_API_VERSION, check.manifest.engines.selena)).toBe(true)
    expect(() => readFileSync(join(DIR, check.manifest.main ?? '(清单没写 main)'))).not.toThrow()
  })

  it('免构建:运行期只 require Node 内置(装到别处时目录外的文件都不在)', () => {
    const src = readFileSync(join(DIR, 'main.cjs'), 'utf8')
    const reqs = [...src.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1])
    expect(reqs.length).toBeGreaterThan(0)
    for (const r of reqs) expect(r.startsWith('node:') || builtinModules.includes(r), r).toBe(true)
  })
})

describe('activate', () => {
  it('登记只读工具 greet、自占一页的设置、连上', async () => {
    const f = fakeCtx()
    await hello.activate(f.ctx)
    expect(f.tools().map((t) => [t.name, t.class])).toEqual([['greet', 'read']])
    expect(f.integ().settingsPage?.name).toBe('Hello')
    expect(f.state).toContainEqual({ connected: true })
  })

  it('清单少声明了能力 → activate 抛一句说得清的错(设置页照原文显示)', () => {
    expect(() => hello.activate(fakeCtx(['tools']).ctx)).toThrow(/ui\.cards/)
  })
})

describe('greet + 设置', () => {
  it('没设称呼时问候「朋友」;给了 who 就问候 who', async () => {
    const f = fakeCtx()
    await hello.activate(f.ctx)
    expect(await greet(f)).toContain('你好,朋友!')
    expect(await greet(f, { who: '小王' })).toContain('你好,小王!')
  })

  it('保存称呼:落盘、卡上回显、greet 跟着变;重新 activate 读回来', async () => {
    const f = fakeCtx()
    await hello.activate(f.ctx)
    const r = await save(f, '  云海 ')
    expect(r.kind).toBe('dialog')
    if (r.kind !== 'dialog') return
    expect(fieldValue(r.dialog, 'name')).toBe('云海')
    expect(JSON.stringify(r.dialog.blocks)).toContain('已保存')
    expect(JSON.parse(readFileSync(join(storage, 'config.json'), 'utf8'))).toEqual({ name: '云海' })
    expect(await greet(f)).toContain('你好,云海!')

    const g = fakeCtx()
    await hello.activate(g.ctx)
    expect(fieldValue(await settings(g), 'name')).toBe('云海')
  })

  it('太长 → 回 error,不落盘', async () => {
    const f = fakeCtx()
    await hello.activate(f.ctx)
    const r = await save(f, '字'.repeat(21))
    expect(r).toMatchObject({ kind: 'error' })
    expect(() => readFileSync(join(storage, 'config.json'))).toThrow()
  })

  it('配置文件坏了:不抛,按默认值跑,记一笔日志', async () => {
    writeFileSync(join(storage, 'config.json'), '{坏的')
    const f = fakeCtx()
    await hello.activate(f.ctx)
    expect(await greet(f)).toContain('朋友')
    expect(f.warns.join('\n')).toContain('config.json')
  })
})
