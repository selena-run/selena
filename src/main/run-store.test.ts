// 扫盘 + sidecar 的闸。
//
// 这里的 fixture **是 functree 的真实布局**:根上一个 Makefile、`frontend/` 里一个
// package.json、根上几个可执行 .sh、外加一个根 package.json 都没有的事实。那个布局正是
// 「实时预览」在 functree 上一直起不来的原因(devserver.ts 读的是 `join(cwd,'package.json')`,
// 那个文件根本不存在),所以它必须被钉住。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

let userData = ''
vi.mock('electron', () => ({ app: { getPath: () => userData } }))

async function fresh(): Promise<typeof import('./run-store')> {
  vi.resetModules()
  return await import('./run-store')
}

let proj = ''

/** 造一份 functree 形状的项目。 */
function makeFunctree(): void {
  writeFileSync(
    join(proj, 'Makefile'),
    [
      'SHELL := /bin/bash',
      '.PHONY: deploy deploy-dev build',
      '',
      '## deploy    : 部署线上机(web-prod-01) 的 后端+agent',
      'deploy: build',
      '\t@bash scripts/deploy.sh backend prod',
      '',
      '## deploy-dev: 部署开发机(dev-box-01) 的 后端+agent',
      'deploy-dev: build',
      '\t@bash scripts/deploy.sh backend dev',
      '',
      '## build     : 打包 agent',
      'build:',
      '\t@bash scripts/build_and_upload.sh'
    ].join('\n')
  )
  mkdirSync(join(proj, 'frontend'), { recursive: true })
  writeFileSync(
    join(proj, 'frontend', 'package.json'),
    JSON.stringify({ scripts: { 'serve:dev': 'FT_ENV=dev vite', build: 'vite build' } })
  )
  // 根上没有 package.json —— functree 就是这样,这条不能加
  writeFileSync(join(proj, 'dev.sh'), '#!/usr/bin/env bash\n# 本地开发编排\nset -e\n')
  chmodSync(join(proj, 'dev.sh'), 0o755)
  writeFileSync(join(proj, 'notes.sh'), '#!/bin/bash\necho hi\n') // 没有可执行位
}

beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), 'selena-runstore-'))
  proj = mkdtempSync(join(tmpdir(), 'selena-proj-'))
})
afterEach(() => {
  rmSync(userData, { recursive: true, force: true })
  rmSync(proj, { recursive: true, force: true })
})

describe('扫盘 —— functree 的布局', () => {
  it('根 Makefile + frontend/package.json 都认出来,各带自己的 cwdRel', async () => {
    makeFunctree()
    const { discoverForProject } = await fresh()
    const cmds = discoverForProject('p1', proj)
    const byId = new Map(cmds.map((c) => [c.id, c]))
    expect(byId.has('make::deploy')).toBe(true)
    expect(byId.has('make::deploy-dev')).toBe(true)
    // ★ 这一条是 functree 的关键:脚本在子目录里,不下潜就整个功能失效
    expect(byId.get('npm:frontend:serve:dev')?.cwdRel).toBe('frontend')
    expect(byId.get('npm:frontend:serve:dev')?.exec).toBe('npm run serve:dev')
  })

  it('根上带可执行位的 .sh 收,没有可执行位的不收', async () => {
    makeFunctree()
    const { discoverForProject } = await fresh()
    const ids = discoverForProject('p1', proj).map((c) => c.id)
    expect(ids).toContain('sh::dev.sh')
    expect(ids).not.toContain('sh::notes.sh')
  })

  it('子目录里的 .sh / Makefile 不收 —— scripts/ 里的多半是 make 目标的实现', async () => {
    makeFunctree()
    mkdirSync(join(proj, 'scripts'), { recursive: true })
    writeFileSync(join(proj, 'scripts', 'deploy.sh'), '#!/bin/bash\n')
    chmodSync(join(proj, 'scripts', 'deploy.sh'), 0o755)
    writeFileSync(join(proj, 'scripts', 'Makefile'), 'sub:\n\t@echo x')
    const { discoverForProject } = await fresh()
    const ids = discoverForProject('p1', proj).map((c) => c.id)
    expect(ids).not.toContain('sh:scripts:deploy.sh')
    expect(ids).not.toContain('make:scripts:sub')
  })

  it('node_modules / dist 里的 package.json 不被发现', async () => {
    makeFunctree()
    for (const d of ['node_modules', 'dist', '.git']) {
      mkdirSync(join(proj, d, 'inner'), { recursive: true })
      writeFileSync(join(proj, d, 'package.json'), JSON.stringify({ scripts: { evil: 'x' } }))
      writeFileSync(join(proj, d, 'inner', 'package.json'), JSON.stringify({ scripts: { evil: 'x' } }))
    }
    const { discoverForProject } = await fresh()
    expect(discoverForProject('p1', proj).some((c) => c.name === 'evil')).toBe(false)
  })

  it('深度超过 2 的不被发现', async () => {
    mkdirSync(join(proj, 'a', 'b', 'c'), { recursive: true })
    writeFileSync(join(proj, 'a', 'package.json'), JSON.stringify({ scripts: { lvl1: 'x' } }))
    writeFileSync(join(proj, 'a', 'b', 'package.json'), JSON.stringify({ scripts: { lvl2: 'x' } }))
    writeFileSync(join(proj, 'a', 'b', 'c', 'package.json'), JSON.stringify({ scripts: { lvl3: 'x' } }))
    const { discoverForProject } = await fresh()
    const names = discoverForProject('p1', proj).map((c) => c.name)
    expect(names).toContain('lvl1')
    expect(names).toContain('lvl2')
    expect(names).not.toContain('lvl3')
  })

  it('目录不存在 / 空目录不抛', async () => {
    const { discoverForProject } = await fresh()
    expect(discoverForProject('p1', join(proj, '不存在'))).toEqual([])
    expect(discoverForProject('p1', proj)).toEqual([])
    expect(discoverForProject('p1', '')).toEqual([])
  })
})

describe('mtime 缓存', () => {
  it('文件没动就不重新读盘', async () => {
    makeFunctree()
    const { discoverForProject } = await fresh()
    const a = discoverForProject('p1', proj)
    const b = discoverForProject('p1', proj)
    expect(b).toBe(a) // 同一个数组对象 = 走了缓存
  })

  it('改了文件就重新解析', async () => {
    makeFunctree()
    const { discoverForProject } = await fresh()
    const before = discoverForProject('p1', proj)
    writeFileSync(join(proj, 'Makefile'), '## 新的 : 说明\nbrandnew:\n\t@echo x')
    const after = discoverForProject('p1', proj)
    // ⚠️ `before` 必须是**数组本身**,不是它的 .length —— 写成 `.length` 的话这条断言在拿
    // 数组和数字比,`not.toBe` 恒成立,等于什么都没拦(2026-09-04 修正)。
    expect(after).not.toBe(before) // 不是同一个数组对象 = 缓存真失效了,不是碰巧内容对
    expect(after.map((c) => c.name)).toContain('brandnew')
  })

  // 这条钉的是「同一个时钟 tick 内改文件」——指纹光靠 mtime 时的真实盲区。
  // 自然状态下它有 94% 的概率发生:文件系统时间戳分不开背靠背的两次写,连 mtimeNs 都分不开
  // (见 run-store.ts 文件头那段实测数字)。但 94% 不是 100%,所以这里**不靠运气**:两次扫描
  // 之间把 mtime 用 utimesSync 钉成同一个固定时刻,于是 mtimeMs 按构造一字不差、只有 size 变。
  // ⚠️ 不要改成「先记下自然 mtime、改完再写回去」——utimesSync 存不回亚毫秒精度(实测
  // ...063.999 写回来变成 ...063.533),mtimeMs 反而变了,旧实现也能察觉,这条就白测了。
  it('mtime 一字没变、只有内容变了,也要重新解析', async () => {
    makeFunctree()
    const { discoverForProject } = await fresh()
    const mk = join(proj, 'Makefile')
    const pinned = new Date(1_700_000_000_000) // 整毫秒,存得下、两次都写同一个值
    utimesSync(mk, pinned, pinned)
    const t0 = statSync(mk).mtimeMs
    const size0 = statSync(mk).size
    const before = discoverForProject('p1', proj)
    writeFileSync(mk, '## 新的 : 说明\nbrandnew:\n\t@echo x')
    utimesSync(mk, pinned, pinned)
    expect(statSync(mk).mtimeMs).toBe(t0) // 前提①:mtime 一字未变
    expect(statSync(mk).size).not.toBe(size0) // 前提②:只有 size 变了
    const after = discoverForProject('p1', proj)
    expect(after).not.toBe(before)
    expect(after.map((c) => c.name)).toContain('brandnew')
  })

  it('force 忽略缓存', async () => {
    makeFunctree()
    const { discoverForProject } = await fresh()
    const a = discoverForProject('p1', proj)
    expect(discoverForProject('p1', proj, true)).not.toBe(a)
  })

  it('两个项目的缓存互不串', async () => {
    makeFunctree()
    const other = mkdtempSync(join(tmpdir(), 'selena-proj2-'))
    writeFileSync(join(other, 'Makefile'), 'onlyhere:\n\t@echo x')
    const { discoverForProject } = await fresh()
    expect(discoverForProject('p1', proj).some((c) => c.name === 'onlyhere')).toBe(false)
    expect(discoverForProject('p2', other).map((c) => c.name)).toEqual(['onlyhere'])
    rmSync(other, { recursive: true, force: true })
  })
})

describe('sidecar', () => {
  const storeFile = (): string => join(userData, 'project-commands.json')

  it('写读往返', async () => {
    const m1 = await fresh()
    m1.updateConfig('p1', (cfg) => {
      cfg.overrides['make::deploy'] = { label: '发线上', pinned: true }
      cfg.autoLabels['npm:frontend:serve:dev'] = '开发服务'
    })
    // createWriter 是 250ms 去抖的,单测直接落盘
    const { flushAllStores } = await import('./store-file')
    flushAllStores()

    const m2 = await fresh()
    const cfg = m2.configFor('p1')
    expect(cfg.overrides['make::deploy']).toEqual({ label: '发线上', pinned: true })
    expect(cfg.autoLabels['npm:frontend:serve:dev']).toBe('开发服务')
  })

  it('坏文件降级并留 .corrupt(能捞回来)', async () => {
    writeFileSync(storeFile(), '{ 这不是 json')
    const { configFor } = await fresh()
    expect(configFor('p1').order).toEqual([])
    const { existsSync } = await import('fs')
    expect(existsSync(`${storeFile()}.corrupt`)).toBe(true)
  })

  it('两个项目互不串', async () => {
    const m = await fresh()
    m.updateConfig('p1', (c) => {
      c.overrides['x'] = { pinned: true }
    })
    expect(m.configFor('p2').overrides).toEqual({})
  })

  it('removeProjectRunConfig 清掉那一节,也清掉扫盘缓存', async () => {
    makeFunctree()
    const m = await fresh()
    m.updateConfig('p1', (c) => {
      c.overrides['x'] = { pinned: true }
    })
    const a = m.discoverForProject('p1', proj)
    m.removeProjectRunConfig('p1')
    expect(m.configFor('p1').overrides).toEqual({})
    expect(m.discoverForProject('p1', proj)).not.toBe(a) // 缓存也没了
  })
})

describe('catalogFor', () => {
  it('成品里中文名直接来自 ## 说明', async () => {
    makeFunctree()
    const { catalogFor } = await fresh()
    const list = catalogFor('p1', proj)
    expect(list.find((c) => c.id === 'make::deploy')?.label).toBe('部署线上机')
    expect(list.find((c) => c.id === 'make::deploy-dev')?.label).toBe('部署开发机')
    expect(list.find((c) => c.id === 'npm:frontend:serve:dev')?.label).toBe('开发服务')
  })

  it('生产部署要确认,测试部署不要', async () => {
    makeFunctree()
    const { catalogFor } = await fresh()
    const list = catalogFor('p1', proj)
    expect(list.find((c) => c.id === 'make::deploy')?.confirm).toBe(true)
    expect(list.find((c) => c.id === 'make::deploy-dev')?.confirm).toBe(false)
  })

  // ⚠️ 这里原先有 4 条 `previewExecFor` 的用例(functree 的实时预览该跑哪条)。I4 之后
  //    那个函数没了 —— 起服务走的是普通的 `run:start`,而"渲染层送进来的是 id 不是命令行"
  //    这条安全性质由 run-ipc 的 `run:start` 自己钉(它同样只认合并结果里的 id)。
  //    functree 那条 frontend/serve:dev 现在直接画在工具条上,点它即可。

  it('★ 长驻的 dev 命令照常出现在成品里(它现在是起服务的唯一入口)', async () => {
    makeFunctree()
    const { catalogFor } = await fresh()
    const hit = catalogFor('p1', proj).find((c) => c.id === 'npm:frontend:serve:dev')
    expect(hit).toMatchObject({ exec: 'npm run serve:dev', cwdRel: 'frontend', missing: false })
  })

  it('newIdsFor:第一次接触一条都不算新', async () => {
    makeFunctree()
    const m = await fresh()
    expect(m.newIdsFor('p1', proj)).toEqual([])
    m.updateConfig('p1', (c) => {
      c.seen = ['make::deploy']
    })
    expect(m.newIdsFor('p1', proj).length).toBeGreaterThan(0)
  })
})
