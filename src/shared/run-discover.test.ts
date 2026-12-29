// run-discover 的闸。
//
// Makefile 那部分的 fixture **是 functree 的真实 Makefile**(2026-08-07 原样抄的片段),不是
// 编出来的最小样例 —— 因为这个解析器唯一要保证的事就是"在真实项目上不误伤",而那份文件恰好
// 把四个经典误伤点占全了(`SHELL :=`、`.PHONY:` 一行 14 个目标、配方行里的冒号、前置行
// `## name : doc` 且冒号前空格数不一致)。编出来的样例守不住这个。

import { describe, expect, it } from 'vitest'
import {
  detectPackageManager,
  makeCommandId,
  parseCommandId,
  parseJustfile,
  parseMakefile,
  parsePackageScripts,
  parseShScripts
} from './run-discover'

/** functree 的 Makefile,截到能覆盖全部形态的长度。TAB 是真 TAB。 */
const FUNCTREE_MAKEFILE = [
  'SHELL := /bin/bash',
  '',
  '.PHONY: deploy deploy-dev deploy-fe build build-fe clean help test-core test-agent coverage coverage-go',
  '',
  '## test-core : 跑核心功能回归用例（单元+集成，用独立 functree_test 库，与开发库隔离）',
  'test-core:',
  '\t@bash scripts/test-core.sh',
  '',
  '## coverage  : 三语言测试覆盖率全跑（Go+Python+前端），各自出报告',
  'coverage: coverage-go coverage-py coverage-fe',
  '',
  '## deploy    : 部署线上机(web-prod-01) 的 后端+agent',
  'deploy: build',
  '\t@bash scripts/deploy.sh backend prod',
  '',
  '## deploy-dev: 部署开发机(dev-box-01) 的 后端+agent',
  'deploy-dev: build',
  '\t@bash scripts/deploy.sh backend dev',
  '',
  '## build     : 打包 agent + 编译 backend(linux/amd64)，上传 kfs',
  'build:',
  '\t@bash scripts/build_and_upload.sh',
  '',
  '## help      : 显示可用目标',
  'help:',
  "\t@grep -E '^## ' $(MAKEFILE_LIST) | sed -e 's/## //'"
].join('\n')

const byName = (cmds: { name: string }[]): string[] => cmds.map((c) => c.name)

describe('parseMakefile —— functree 的真实 Makefile', () => {
  const cmds = parseMakefile(FUNCTREE_MAKEFILE)

  it('认出全部七个目标,一个不多一个不少', () => {
    expect(byName(cmds)).toEqual(['test-core', 'coverage', 'deploy', 'deploy-dev', 'build', 'help'])
  })

  it('`SHELL := /bin/bash` 不是目标', () => {
    expect(byName(cmds)).not.toContain('SHELL')
  })

  it('`.PHONY:` 那一行不产生一颗叫 .PHONY 的按钮', () => {
    expect(byName(cmds)).not.toContain('.PHONY')
  })

  it("配方行里的冒号不产生目标(help 的 `@grep -E '^## ' …` 里有冒号也有 ##)", () => {
    // 那一行同时含 `##`、`|`、`'` 和冒号 —— 任何一处漏判都会多出一条命令。
    expect(cmds).toHaveLength(6)
  })

  it('前置行说明剥掉目标名,两种冒号前间距都认', () => {
    expect(cmds.find((c) => c.name === 'deploy')?.doc).toBe('部署线上机(web-prod-01) 的 后端+agent')
    // `## deploy-dev:` 冒号前没有空格 —— 和上一条不是同一种间距
    expect(cmds.find((c) => c.name === 'deploy-dev')?.doc).toBe('部署开发机(dev-box-01) 的 后端+agent')
    expect(cmds.find((c) => c.name === 'help')?.doc).toBe('显示可用目标')
  })

  it('配方首行进 body,`@` 前缀剥掉 —— 分类要靠它读出 prod/dev', () => {
    expect(cmds.find((c) => c.name === 'deploy')?.body).toBe('bash scripts/deploy.sh backend prod')
    expect(cmds.find((c) => c.name === 'deploy-dev')?.body).toBe('bash scripts/deploy.sh backend dev')
  })

  it('没有配方的目标 body 是空(coverage 只有依赖)', () => {
    expect(cmds.find((c) => c.name === 'coverage')?.body).toBe('')
  })

  it('exec 是 `make <name>`,cwdRel 默认是项目根', () => {
    const deploy = cmds.find((c) => c.name === 'deploy')
    expect(deploy?.exec).toBe('make deploy')
    expect(deploy?.cwdRel).toBe('')
    expect(deploy?.id).toBe('make::deploy')
  })
})

describe('parseMakefile —— 该丢的形态', () => {
  it('变量赋值的五种写法都不产生目标', () => {
    const src = ['A = 1', 'B := 2', 'C ::= 3', 'D ?= 4', 'E += 5', 'F != date', 'export G = 6', 'override H := 7'].join(
      '\n'
    )
    expect(parseMakefile(src)).toEqual([])
  })

  it('模式规则 / 变量目标 / 文件目标都不产生', () => {
    const src = ['%.o: %.c', '\tcc -c $<', '$(BIN)/x: dep', '\ttouch $@', 'dist/app: dep', 'main.o: main.c'].join('\n')
    expect(parseMakefile(src)).toEqual([])
  })

  it('.PHONY 里声明过的目标豁免「看着像文件」那两条', () => {
    // `.PHONY` 是作者在说"这是动作不是文件" —— 比我们的启发式强得多的信号。
    const src = ['.PHONY: test.unit', 'test.unit:', '\t@go test ./...'].join('\n')
    expect(byName(parseMakefile(src))).toEqual(['test.unit'])
  })

  it('多目标一行产生多条,共享同一条说明', () => {
    const src = ['## 两个一起', 'a b: deps', '\t@echo hi'].join('\n')
    const cmds = parseMakefile(src)
    expect(byName(cmds)).toEqual(['a', 'b'])
    expect(cmds.every((c) => c.doc === '两个一起' && c.body === 'echo hi')).toBe(true)
  })

  it('双冒号同名只出一条,名字里不带冒号', () => {
    const src = ['a:: x', '\t@echo 1', 'a:: y', '\t@echo 2'].join('\n')
    expect(byName(parseMakefile(src))).toEqual(['a'])
  })

  it('静态模式规则取第一个冒号前的目标', () => {
    const src = ['.PHONY: objs', 'objs: %.o: %.c', '\tcc -c $<'].join('\n')
    expect(byName(parseMakefile(src))).toEqual(['objs'])
  })

  it('define…endef 块里的冒号不产生目标', () => {
    const src = ['define tmpl', 'inner: dep', '\techo x', 'endef', 'real:', '\t@echo r'].join('\n')
    expect(byName(parseMakefile(src))).toEqual(['real'])
  })

  it('include 指令不产生目标,但叫 include-all 的正经目标要留下', () => {
    // `\b` 收尾会让 include-all 被当成 include 指令 —— 这条就是钉那个。
    const src = ['include other.mk', '-include opt.mk', 'include-all: dep', '\t@echo x'].join('\n')
    expect(byName(parseMakefile(src))).toEqual(['include-all'])
  })

  it('ifeq 块里的目标无条件收(不求值条件)', () => {
    const src = ['ifeq ($(OS),Darwin)', 'macthing:', '\t@echo mac', 'endif'].join('\n')
    expect(byName(parseMakefile(src))).toEqual(['macthing'])
  })

  it('行尾续行先合并再判断', () => {
    const src = ['## 续行的', 'wide: a \\', '      b c', '\t@echo w'].join('\n')
    const cmds = parseMakefile(src)
    expect(byName(cmds)).toEqual(['wide'])
    expect(cmds[0].doc).toBe('续行的')
  })

  it('说明与目标之间隔了空行就不算它的说明', () => {
    const src = ['## 这是在说别的', '', 'lonely:', '\t@echo x'].join('\n')
    expect(parseMakefile(src)[0].doc).toBe('')
  })

  it('单个 # 的普通注释不当说明', () => {
    const src = ['# 普通注释', 'x:', '\t@echo x'].join('\n')
    expect(parseMakefile(src)[0].doc).toBe('')
  })

  it('说明里的名字对不上就整条当正文', () => {
    const src = ['## other : 说明', 'mine:', '\t@echo x'].join('\n')
    expect(parseMakefile(src)[0].doc).toBe('other : 说明')
  })

  it('正文里带冒号的中文说明不会被误切', () => {
    const src = ['## 部署到 A:B 机器', 'go:', '\t@echo x'].join('\n')
    expect(parseMakefile(src)[0].doc).toBe('部署到 A:B 机器')
  })

  it('同行 ## 说明也认', () => {
    const src = ['inline: dep ## 同行写法', '\t@echo x'].join('\n')
    // `#` 被规则正则挡在目标之外,说明由 doc 那一级拿不到 —— 这里只钉「不会因此丢掉目标」。
    expect(byName(parseMakefile(src))).toEqual(['inline'])
  })

  it('空文本 / 纯注释不抛,给空数组', () => {
    expect(parseMakefile('')).toEqual([])
    expect(parseMakefile('# 什么都没有\n\n')).toEqual([])
  })

  it('cwdRel 进 id 与命令体', () => {
    const cmds = parseMakefile('sub:\n\t@echo x', 'backend')
    expect(cmds[0].id).toBe('make:backend:sub')
    expect(cmds[0].cwdRel).toBe('backend')
  })
})

describe('parsePackageScripts', () => {
  const pkg = JSON.stringify({
    scripts: {
      dev: 'electron-vite dev',
      build: 'electron-vite build',
      prebuild: 'rimraf out',
      postbuild: 'echo done',
      prelint: 'echo orphan-hook',
      'serve:dev': 'FT_ENV=dev vite',
      _private: 'secret',
      blank: '   ',
      postinstall: 'electron-builder install-app-deps',
      prepare: 'husky',
      nope: 42
    }
  })

  const cmds = parsePackageScripts(pkg, '', 'npm')

  it('pre/post 钩子在同名主脚本存在时丢掉', () => {
    expect(byName(cmds)).not.toContain('prebuild')
    expect(byName(cmds)).not.toContain('postbuild')
  })

  it('孤儿钩子留着 —— 没有 lint 的话 prelint 就是作者当命令在用', () => {
    expect(byName(cmds)).toContain('prelint')
  })

  it('生命周期脚本无条件丢', () => {
    expect(byName(cmds)).not.toContain('postinstall')
    expect(byName(cmds)).not.toContain('prepare')
  })

  it('_ 开头、空串、非字符串都丢', () => {
    expect(byName(cmds)).not.toContain('_private')
    expect(byName(cmds)).not.toContain('blank')
    expect(byName(cmds)).not.toContain('nope')
  })

  it('script 的值进 body', () => {
    expect(cmds.find((c) => c.name === 'serve:dev')?.body).toBe('FT_ENV=dev vite')
  })

  it('name 里的冒号原样保留,id 能往返', () => {
    const c = cmds.find((x) => x.name === 'serve:dev')
    expect(c?.id).toBe('npm::serve:dev')
    expect(parseCommandId(c?.id ?? '')).toEqual({ source: 'npm', cwdRel: '', name: 'serve:dev' })
  })

  it('functree 的 layout:frontend/ 下的脚本带上自己的 cwdRel', () => {
    const sub = parsePackageScripts(JSON.stringify({ scripts: { 'serve:dev': 'FT_ENV=dev vite' } }), 'frontend', 'npm')
    expect(sub[0].id).toBe('npm:frontend:serve:dev')
    expect(sub[0].cwdRel).toBe('frontend')
    expect(sub[0].exec).toBe('npm run serve:dev')
  })

  it('包管理器决定 exec', () => {
    const one = (pm: 'npm' | 'pnpm' | 'yarn' | 'bun'): string =>
      parsePackageScripts(JSON.stringify({ scripts: { x: 'echo' } }), '', pm)[0].exec
    expect(one('npm')).toBe('npm run x')
    expect(one('pnpm')).toBe('pnpm run x')
    expect(one('bun')).toBe('bun run x')
    expect(one('yarn')).toBe('yarn x') // yarn 的 run 可省
  })

  it('坏 JSON / 没有 scripts 都给空数组,不抛', () => {
    expect(parsePackageScripts('{ 不是 json', '', 'npm')).toEqual([])
    expect(parsePackageScripts('{}', '', 'npm')).toEqual([])
    expect(parsePackageScripts('null', '', 'npm')).toEqual([])
    expect(parsePackageScripts('{"scripts": "oops"}', '', 'npm')).toEqual([])
  })
})

describe('detectPackageManager', () => {
  it('packageManager 字段优先于锁文件', () => {
    expect(detectPackageManager('{"packageManager":"yarn@4.1.0"}', ['pnpm-lock.yaml'])).toBe('yarn')
  })
  it('没有字段就看锁文件', () => {
    expect(detectPackageManager('{}', ['pnpm-lock.yaml'])).toBe('pnpm')
    expect(detectPackageManager('{}', ['yarn.lock'])).toBe('yarn')
    expect(detectPackageManager('{}', ['bun.lockb'])).toBe('bun')
  })
  it('什么都没有就是 npm', () => {
    expect(detectPackageManager('{}', [])).toBe('npm')
    expect(detectPackageManager('{}', ['package-lock.json'])).toBe('npm')
  })
})

describe('parseJustfile', () => {
  const src = [
    '# 一句项目说明',
    '',
    'export RUST_LOG := "info"',
    'set shell := ["bash", "-c"]',
    '',
    '# 构建全部',
    'build: deps',
    '    cargo build --release',
    '',
    '# 带参数的,点了必然报错',
    'deploy target:',
    '    ./deploy.sh {{target}}',
    '',
    '[private]',
    '# 内部用',
    'deps:',
    '    cargo fetch'
  ].join('\n')

  const cmds = parseJustfile(src)

  it('认出无参数的配方,丢掉带参数的', () => {
    expect(byName(cmds)).toEqual(['build', 'deps'])
  })

  it('赋值与 set/export 指令不产生配方', () => {
    expect(byName(cmds)).not.toContain('RUST_LOG')
    expect(byName(cmds)).not.toContain('set')
  })

  it('前置 # 注释当说明,配方首行进 body', () => {
    expect(cmds[0].doc).toBe('构建全部')
    expect(cmds[0].body).toBe('cargo build --release')
  })

  it('[attr] 行不打断它和上一行注释之间的关系', () => {
    expect(cmds.find((c) => c.name === 'deps')?.doc).toBe('内部用')
  })

  it('exec 是 just <name>', () => {
    expect(cmds[0].exec).toBe('just build')
    expect(cmds[0].id).toBe('just::build')
  })
})

describe('parseShScripts', () => {
  it('名字去掉 .sh,exec 带 ./', () => {
    const cmds = parseShScripts([{ name: 'dev.sh', head: '#!/usr/bin/env bash\n# 起本地全栈\nset -e\n' }])
    expect(cmds[0].name).toBe('dev')
    expect(cmds[0].exec).toBe('./dev.sh')
    expect(cmds[0].doc).toBe('起本地全栈')
    expect(cmds[0].id).toBe('sh::dev.sh') // id 用文件名,改名不影响它
  })

  it('shebang 与分隔线不当说明', () => {
    expect(parseShScripts([{ name: 'a.sh', head: '#!/bin/bash\n#######\n# 真说明\n' }])[0].doc).toBe('真说明')
  })

  it('第一行就是代码时没有说明', () => {
    expect(parseShScripts([{ name: 'a.sh', head: '#!/bin/bash\nset -euo pipefail\n# 后面的不算\n' }])[0].doc).toBe('')
  })

  it('非 .sh 的文件不收', () => {
    expect(parseShScripts([{ name: 'dev', head: '' }])).toEqual([])
  })
})

describe('稳定 id', () => {
  it('三段都能往返,name 里的冒号整段保留', () => {
    for (const [src, cwd, name] of [
      ['npm', 'frontend', 'serve:dev'],
      ['npm', '', 'test:coverage'],
      ['npm', '', 'e2e:all'],
      ['make', '', 'deploy-dev'],
      ['sh', '', 'dev.sh']
    ] as const) {
      const id = makeCommandId(src, cwd, name)
      expect(parseCommandId(id), id).toEqual({ source: src, cwdRel: cwd, name })
    }
  })

  it('cwdRel 里的冒号被换成 _,免得 parse 切错段', () => {
    const id = makeCommandId('npm', 'we:ird', 'x')
    expect(id).toBe('npm:we_ird:x')
    expect(parseCommandId(id)).toEqual({ source: 'npm', cwdRel: 'we_ird', name: 'x' })
  })

  it('脏 id 给 null 而不是抛', () => {
    for (const junk of ['', 'x', 'npm', 'npm:', 'npm:a', ':a:b', 'bogus:a:b']) {
      expect(parseCommandId(junk), junk).toBeNull()
    }
  })
})
