// 跑手上这个文件(./quickrun.ts)。
//
// 拼出来的命令真的跑一遍:外头一层是哪种 shell 由人定,路径里什么字都可能有,光比字符串看不出引错了。

import { execFileSync } from 'child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, chmodSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { MergedCommand } from '../shared/run-commands'
import { quickCommand, quickOf, rememberQuick } from './quickrun'

let root = ''
beforeEach(() => void (root = mkdtempSync(join(tmpdir(), 'quickrun-'))))
afterEach(() => rmSync(root, { recursive: true, force: true }))

const ok = (rel: unknown, code: unknown = null): MergedCommand => {
  const cmd = quickCommand(rel, code)
  if ('error' in cmd) throw new Error(cmd.error)
  return cmd
}
const has = (program: string): boolean => {
  try {
    return !!execFileSync('sh', ['-c', `command -v ${program}`])
  } catch {
    return false
  }
}
/** 像终端那样跑:在 cwdRel 里,交给一个 shell。临时目录单独给一个,好看它收没收干净。 */
function run(cmd: MergedCommand, shell = 'bash'): string {
  const tmp = join(root, '.tmp')
  mkdirSync(tmp, { recursive: true })
  return execFileSync(shell, ['-c', cmd.exec], { cwd: join(root, cmd.cwdRel), env: { ...process.env, TMPDIR: tmp }, encoding: 'utf8' }).trim()
}
const put = (rel: string, text: string): void => {
  mkdirSync(join(root, rel, '..'), { recursive: true })
  writeFileSync(join(root, rel), text)
}

describe('整个文件', () => {
  it.each([
    ['a.py', 'python3', 'import os; print("ok", os.path.basename(os.getcwd()))'],
    ['a.js', 'node', 'console.log("ok", require("path").basename(process.cwd()))'],
    ['a.mjs', 'node', 'import { basename } from "path"; console.log("ok", basename(process.cwd()))'],
    ['a.ts', 'node', 'const s: string = "ok"; console.log(s, process.cwd().split("/").pop())'],
    ['a.sh', 'bash', 'echo "ok $(basename "$PWD")"'],
    ['a.c', 'cc', '#include <stdio.h>\nint main(void){ puts("ok sub"); return 0; }']
  ])('%s 真跑得起来,就在它自己的目录里', (name, program, text) => {
    if (!has(program)) return
    put(`sub/${name}`, text)
    expect(run(ok(`sub/${name}`))).toBe('ok sub')
  })

  it.each(['sh', 'bash'])('★ 名字里有空格、引号、美元号、以 - 打头:经 %s 也还是那一个文件', (shell) => {
    const name = `-a b'c"$(touch pwned)\`x\`&;.py`
    put(`d ir/'q'/${name}`, 'print("ok")')
    put(`d ir/'q'/${name.replace('.py', '.sh')}`, 'echo ok')
    expect(run(ok(`d ir/'q'/${name}`), shell)).toBe('ok')
    expect(run(ok(`d ir/'q'/${name.replace('.py', '.sh')}`), shell)).toBe('ok')
    expect(readdirSync(join(root, `d ir/'q'`))).not.toContain('pwned')
  })

  it('编译出来的东西跑完就收走,退出码原样带出来', () => {
    if (!has('cc')) return
    put('a.c', 'int main(void){ return 3; }')
    let status: number | null = null
    try {
      run(ok('a.c'))
    } catch (e) {
      status = (e as { status: number }).status
    }
    expect(status).toBe(3)
    expect(readdirSync(join(root, '.tmp'))).toEqual([])
    expect(readdirSync(root).sort()).toEqual(['.tmp', 'a.c'])
  })

  it('★ ts 用离它最近的那个项目里装的 tsx', () => {
    put('app/node_modules/.bin/tsx', '#!/bin/sh\necho "tsx $1"')
    chmodSync(join(root, 'app/node_modules/.bin/tsx'), 0o755)
    put('app/src/deep/a.ts', '')
    expect(run(ok('app/src/deep/a.ts'))).toBe('tsx ./a.ts')
  })

  it('go 的测试文件跑它那个包;扩展名不分大小写', () => {
    expect(ok('pkg/a_test.go').exec).toBe('go test .')
    expect(ok('pkg/a.go').exec).toBe(`go run './a.go'`)
    expect(ok('A.PY').exec).toBe(`python3 './A.PY'`)
  })

  it('认不出的明说', () => {
    for (const rel of ['README.md', 'Makefile', '.py', 'a.', 'bin/run']) expect(quickCommand(rel, null), rel).toEqual({ error: 'unknown-ext' })
  })

  it('★ 只认项目里的文件', () => {
    for (const rel of ['../a.py', 'a/../../b.py', '/etc/a.py', '~/a.py', 'a//b.py', 'a\0.py', 'a\nb.py', '', 7, null, ['a.py']])
      expect(quickCommand(rel, null), String(rel)).toEqual({ error: 'bad-path' })
  })
})

describe('要不要先问一句', () => {
  it('★ 名字写着发生产、改库的问,别的不问', () => {
    expect(ok('scripts/deploy-prod.sh').confirm).toBe(true)
    expect(ok('scripts/migrate.py').confirm).toBe(true)
    expect(ok('scripts/deploy-dev.sh').confirm).toBe(false)
    expect(ok('scripts/report.py').confirm).toBe(false)
  })

  it('归在「其它」:跑完看退出码,终端弹出来', () => {
    expect(ok('dev.js').kind).toBe('other')
  })
})

describe('选中的那段', () => {
  it.each([
    ['a.py', 'python3', '    x = "it\'s"\n    if x:\n        print(x, "$HOME `x`")', `it's $HOME \`x\``],
    ['a.js', 'node', 'const s = "it\'s"\nconsole.log(s, `$HOME`)', `it's $HOME`],
    ['a.mjs', 'node', 'import { sep } from "path"\nconsole.log(sep)', '/'],
    ['a.ts', 'node', 'const s: string = "ts"\nconsole.log(s)', 'ts'],
    ['a.sh', 'bash', 'x="a b"\necho "$x" \'c"d\'', 'a b c"d']
  ])('★ %s:一个字不差地交过去', (name, program, code, out) => {
    if (!has(program)) return
    expect(run(ok(name, code), 'sh')).toBe(out)
  })

  it('没有共同缩进的 python 原样交', () => {
    expect(run(ok('a.py', 'if True:\n    print(1)\n\nprint(2)'))).toBe('1\n2')
  })

  it('一段跑不起来的语言、太长的:说得出是哪种', () => {
    expect(quickCommand('a.go', 'fmt.Println(1)')).toEqual({ error: 'no-region' })
    expect(quickCommand('a.py', 'x'.repeat(65 * 1024))).toEqual({ error: 'too-long' })
  })

  it('和整个文件不是同一条:停、重跑各是各的', () => {
    expect(ok('a.py', '1').id).not.toBe(ok('a.py').id)
  })
})

describe('记住跑过的', () => {
  it('按项目分开,只留最近的', () => {
    for (let i = 0; i < 60; i++) rememberQuick('p', ok(`f${i}.py`))
    expect(quickOf('p', 'quick::f59.py')?.label).toBe('f59.py')
    expect(quickOf('p', 'quick::f0.py')).toBeUndefined()
    expect(quickOf('q', 'quick::f59.py')).toBeUndefined()
  })
})
