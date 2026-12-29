// known.ts 的单测 —— 这张表的 bug 全是静默的(按 ⌥. 什么都不发生,或者挑出来的那条
// 盖掉了内置的一条),所以靠的是整张表的自洽性断言,不是针对某一条的行为测试。

import { describe, expect, it } from 'vitest'
import { LSP_RUNTIMES } from '../../shared/lsp'
import { builtinSpecs } from './catalog'
import { versionAtLeast } from './install'
import { builtinKeywords, knownById, knownServers } from './known'

describe('knownServers —— id 不许和内置的撞(§3.2 的红线)', () => {
  it('knownServers() 的 id 集合和 builtinSpecs() 的 id 集合交集为空', () => {
    // 撞了的话,四层合并(builtin → knownById(added) → user → project)里
    // "挑出来的"那条会原地盖掉内置那条 —— 而内置那条是永远在、不需要用户挑的那 7 条。
    const knownIds = new Set(knownServers().map((k) => k.spec.id))
    const builtinIds = new Set(builtinSpecs().map((s) => s.id))
    const overlap = [...knownIds].filter((id) => builtinIds.has(id))
    expect(overlap).toEqual([])
  })
})

describe('knownServers —— id 不许内部重复', () => {
  it('41 条条目,41 个不同的 id', () => {
    const ids = knownServers().map((k) => k.spec.id)
    expect(new Set(ids).size).toBe(ids.length)
  })
})

describe('knownServers —— 每条的基本形状', () => {
  const entries = knownServers()

  it('command.argv 非空,argv[0] 是非空字符串', () => {
    for (const { spec } of entries) {
      expect(spec.command.argv.length, `${spec.id} 的 argv 不该是空数组`).toBeGreaterThan(0)
      expect(typeof spec.command.argv[0], `${spec.id} 的 argv[0]`).toBe('string')
      expect(spec.command.argv[0]!.length, `${spec.id} 的 argv[0] 不该是空字符串`).toBeGreaterThan(0)
    }
  })

  it('vimscript 必须带 initializationOptions —— 发 null 它当场拒握手(2026-10-22 实测)', () => {
    const vim = entries.find((e) => e.spec.id === 'vimscript')
    expect(vim, 'vimscript 条目没了?').toBeTruthy()
    // 分辨力:client.ts 发的是 `spec.initializationOptions ?? null`,所以**少这一个字段**
    // 和写 `undefined` 的后果一模一样 —— vim-language-server 在 initialize 里直接读
    // `initializationOptions.isNeovim`,拿到 null 就回
    // `-32603 Cannot read properties of null`。装得好好的、手动 spawn 也能握手,
    // 只有走产品这条路才死,所以除了这条断言没有别的地方会红。
    expect(vim?.spec.initializationOptions).toBeTruthy()
    expect(typeof vim?.spec.initializationOptions).toBe('object')
  })

  it('languages 非空', () => {
    for (const { spec } of entries) {
      expect(spec.languages.length, `${spec.id} 的 languages 不该是空数组`).toBeGreaterThan(0)
    }
  })

  it('fileMatch 非空,且每项是后缀(点号开头)或裸文件名/glob(字母开头)—— 照着实际数据定的规则', () => {
    // 这张表里真实出现过的两类写法:'.rb' 这种后缀,和 'Rakefile' / 'Dockerfile.*'
    // 这种裸文件名(含 glob)。两类的共同点是都以 '.' 或字母开头,不带路径分隔符。
    for (const { spec } of entries) {
      expect(spec.fileMatch.length, `${spec.id} 的 fileMatch 不该是空数组`).toBeGreaterThan(0)
      for (const pattern of spec.fileMatch) {
        expect(pattern.length, `${spec.id} 的 fileMatch 里有空字符串`).toBeGreaterThan(0)
        expect(pattern, `${spec.id} 的 fileMatch 项 "${pattern}" 不含路径分隔符`).not.toMatch(/[/\\]/)
        expect(pattern, `${spec.id} 的 fileMatch 项 "${pattern}" 该以 '.' 或字母开头`).toMatch(/^[.A-Za-z]/)
      }
    }
  })

  it('rootMarkers 非空 —— 这表里每条都该有,至少兜底的 .git', () => {
    for (const { spec } of entries) {
      expect(spec.rootMarkers.length, `${spec.id} 没有任何 rootMarkers,会退化成"单文件分析,跳转灵不灵全看运气"`).toBeGreaterThan(0)
    }
  })

  it('install.kind === "npm" 的条目必须有非空 pkg', () => {
    for (const { spec } of entries) {
      if (spec.install?.kind === 'npm') {
        expect(spec.install.pkg.length, `${spec.id} 的 install.pkg 不该是空字符串`).toBeGreaterThan(0)
      }
    }
  })

  it('install.kind === "system" 的条目必须有非空 hint —— hint 是用户唯一能照抄的那条命令', () => {
    for (const { spec } of entries) {
      if (spec.install?.kind === 'system') {
        expect(spec.install.hint.length, `${spec.id} 的 install.hint 不该是空字符串,空了设置页就是一句废话`).toBeGreaterThan(0)
      }
    }
  })

  it('keywords 非空 —— 只按 name/id 过滤的话,"c++"/"js"/"k8s" 这类心智名字会搜不到自己', () => {
    for (const { spec, keywords } of entries) {
      expect(keywords.length, `${spec.id} 的 keywords 是空数组`).toBeGreaterThan(0)
    }
  })
})

describe('knownServers —— toolchain / download 条目上的两个补丁格(2026-10-23 宿主 mac 实测逼出来的)', () => {
  const entries = knownServers()
  const byId = (id: string) => entries.find((e) => e.spec.id === id)

  it('★★ ruby:needsRuntime 是 ruby 3.0 —— **不是 2.7**', () => {
    const i = byId('ruby')?.spec.install
    expect(i?.kind, 'ruby 条目没了或者换了档?').toBe('toolchain')
    if (i?.kind !== 'toolchain') return
    expect(i.needsRuntime?.runtime).toBe('ruby')
    // ⚠️ 为什么是 3.0 而不是 2.7:那台 mac 的报错里喊的 `prism requires Ruby >= 2.7.0` 是 gem 回溯到
    //    某个老版本 ruby-lsp 时它的**传递依赖**喊的,不是 ruby-lsp 自己的下界。RubyGems 实测
    //    2026-10-24:ruby-lsp 0.26.11 的 `ruby_version` 是 `">= 3.0"`。写成 2.7 的后果是
    //    ruby 2.8 的机器照样画按钮、照样等几分钟、照样失败 —— 正是这一格要消灭的那个形状。
    expect(i.needsRuntime?.min).toBe('3.0')
    // 分辨力:`2.7` 会让下面这条翻红 —— 2.8 这台机器必须被判"不够"。
    expect(versionAtLeast('2.8', i.needsRuntime!.min)).toBe(false)
    expect(versionAtLeast('3.0', i.needsRuntime!.min)).toBe(true)
    // 没有 hint 的话,用户得到的是一句「Ruby 2.6 太旧」然后没有下文。
    expect(i.needsRuntime?.hint?.length ?? 0).toBeGreaterThan(0)
  })

  it('★★ cmake:extraPkgs 含 pygls<2 —— 上游漏了上界,装得干干净净、一起就 ImportError', () => {
    const i = byId('cmake')?.spec.install
    expect(i?.kind, 'cmake 条目没了或者换了档?').toBe('toolchain')
    if (i?.kind !== 'toolchain') return
    expect(i.tool).toBe('python3')
    expect(i.extraPkgs).toContain('pygls<2')
  })

  it('全表扫描:凡声明了 needsRuntime 的条目(两档),runtime 在白名单里、min 是读得懂的版本号、hint 非空', () => {
    let seen = 0
    for (const { spec } of entries) {
      const i = spec.install
      if (i?.kind !== 'download' && i?.kind !== 'toolchain') continue
      const need = i.needsRuntime
      if (!need) continue
      seen++
      expect(LSP_RUNTIMES, `${spec.id} 的 needsRuntime.runtime`).toContain(need.runtime)
      // 读不懂的 min 会让 `versionAtLeast` 对任何机器都回 false ⇒ 这条永远装不了,而且是静默的。
      expect(versionAtLeast(need.min, need.min), `${spec.id} 的 needsRuntime.min "${need.min}" 读不懂`).toBe(true)
      expect(need.hint.length, `${spec.id} 的 needsRuntime.hint 不该是空的`).toBeGreaterThan(0)
    }
    // 至少 kotlin(download)和 ruby(toolchain)—— 防的是这个循环被改成一条都没扫到还是绿的。
    expect(seen).toBeGreaterThanOrEqual(2)
  })

  it('全表扫描:`gem` 档的条目必须声明 ruby 前提(工具链在 ≠ 语言够新,这正是缺口 ①)', () => {
    const gems = entries.filter((e) => e.spec.install?.kind === 'toolchain' && e.spec.install.tool === 'gem')
    expect(gems.length, '一条 gem 档的都没有了?那这条扫描就该删,而不是放着').toBeGreaterThan(0)
    for (const { spec } of gems) {
      const i = spec.install
      if (i?.kind !== 'toolchain') continue
      expect(i.needsRuntime?.runtime, `${spec.id} 走 gem 却没声明 ruby 版本前提`).toBe('ruby')
    }
  })

  it('全表扫描:toolchain 的 extraPkgs 每一项是非空字符串;gem 档不许写 pip 语法的版本约束', () => {
    for (const { spec } of entries) {
      const i = spec.install
      if (i?.kind !== 'toolchain' || !i.extraPkgs) continue
      for (const p of i.extraPkgs) {
        expect(typeof p === 'string' && p.length > 0, `${spec.id} 的 extraPkgs 里有空项`).toBe(true)
      }
      // RubyGems 的版本约束走 `-v`,写成 `foo<2` 会被当成 gem 名去找,装不上。
      if (i.tool === 'gem') {
        for (const p of i.extraPkgs) expect(p, `${spec.id}`).not.toMatch(/[<>=~]/)
      }
    }
  })
})

describe('builtinKeywords —— 键必须恰好等于 builtinSpecs() 的 id 集合', () => {
  it('不多不少:多了是写了个没人用的键,少了是那个内置语言在搜索框里搜不到', () => {
    const keys = new Set(Object.keys(builtinKeywords()))
    const builtinIds = new Set(builtinSpecs().map((s) => s.id))
    expect(keys).toEqual(builtinIds)
  })

  it('每个内置语言的别名列表非空', () => {
    for (const [id, words] of Object.entries(builtinKeywords())) {
      expect(words.length, `${id} 的别名列表是空的`).toBeGreaterThan(0)
    }
  })
})

describe('knownById —— 按 id 挑出条目', () => {
  it('挑得准:只回命中的那几条,不多不少', () => {
    const got = knownById(['kotlin', 'lua'])
    expect(got.map((s) => s.id).sort()).toEqual(['kotlin', 'lua'])
  })

  it('顺序按 knownServers() 表里的顺序,不按入参 ids 的顺序(设置页的行序要稳定)', () => {
    // 表里 kotlin 排在 lua 前面(npm 档之后、system 档里 kotlin 先于 lua),
    // 入参故意反着写,回来的顺序不该跟着入参走。
    const tableOrder = knownServers().map((k) => k.spec.id)
    const kotlinIdx = tableOrder.indexOf('kotlin')
    const luaIdx = tableOrder.indexOf('lua')
    expect(kotlinIdx).toBeGreaterThanOrEqual(0)
    expect(luaIdx).toBeGreaterThanOrEqual(0)
    expect(kotlinIdx).toBeLessThan(luaIdx)

    const got = knownById(['lua', 'kotlin']) // 入参顺序故意反过来
    expect(got.map((s) => s.id)).toEqual(['kotlin', 'lua'])
  })

  it('认不出的 id 静默跳过,不抛 —— 这是版本错位时的降级要求(§12.5 跨线场景)', () => {
    expect(() => knownById(['kotlin', 'this-id-does-not-exist-anywhere'])).not.toThrow()
    const got = knownById(['kotlin', 'this-id-does-not-exist-anywhere'])
    expect(got.map((s) => s.id)).toEqual(['kotlin'])
  })

  it('空数组进 → 空数组出', () => {
    expect(knownById([])).toEqual([])
  })

  it('重复 id 不产生重复 spec(knownById 内部先转成 Set 再按表过滤一遍,表里每个 id 只出现一次)', () => {
    const got = knownById(['kotlin', 'kotlin', 'kotlin'])
    expect(got).toHaveLength(1)
    expect(got[0]?.id).toBe('kotlin')
  })
})
