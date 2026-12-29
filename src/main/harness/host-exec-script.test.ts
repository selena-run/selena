// host-exec-script 的直接单测(2026-10-31,A3 把这几个纯函数从 host-exec.ts 搬出来时补的)。
//
// 分工同 host-exec-mirror.test.ts:主要行为(脚本 `-n` 语法检查、哨兵顺序、跳过 build 的两档、
// 失败分档、shell 缓存热/冷两档的 argv)由 host-exec.test.ts 经 re-export 钉着,原样保留。
// 这里补 ① re-export 是同一个对象;② `endsWithSudoPrompt` —— 它是这次**新抽出来的**一个名字
// (原来是 watchPty 里的一行内联表达式),之前只能通过整条 pty 轮询间接测;③ 几个边角。

import { describe, it, expect } from 'vitest'
import * as hostExec from './host-exec'
import {
  buildHostExecScript,
  classifyFailure,
  endsWithSudoPrompt,
  extractFailures,
  lastPhase,
  loginShellArgv,
  procSpawnOptions,
  scriptShellArgs
} from './host-exec-script'

const ESC = '\x1b'

describe('host-exec-script · 和 host-exec 的出口是同一份实现', () => {
  it('re-export 出去的就是这里的函数,不是一份副本', () => {
    expect(hostExec.buildHostExecScript).toBe(buildHostExecScript)
    expect(hostExec.classifyFailure).toBe(classifyFailure)
    expect(hostExec.extractFailures).toBe(extractFailures)
    expect(hostExec.lastPhase).toBe(lastPhase)
    expect(hostExec.loginShellArgv).toBe(loginShellArgv)
    expect(hostExec.procSpawnOptions).toBe(procSpawnOptions)
    expect(hostExec.scriptShellArgs).toBe(scriptShellArgs)
  })
})

describe('endsWithSudoPrompt —— B 族三条判据里的第 ③ 条', () => {
  it.each([
    ['Password:', 'macOS sudo 的原样提示符'],
    ['password: ', '小写 + 尾随空格'],
    ['Verify Code:', '二次验证'],
    ['some output\nPassword:', '前面有别的输出,尾行是提示符'],
    ['Password:\n\n   \n', '尾随空行不算尾行'],
    [`${ESC}[1mPassword:${ESC}[0m`, '带 ANSI 颜色码']
  ])('%j → 认(%s)', (out) => {
    expect(endsWithSudoPrompt(out)).toBe(true)
  })

  it.each([
    ['', '空输出'],
    ['Password:\nok, done', '早先问过,但尾行已经是别的了 —— 此刻不在等人'],
    ['Password incorrect', '没有以冒号收尾'],
    ['Enter password:', '不是以白名单里的词开头'],
    ['passwordless:', '`\\b` 挡住半截单词'],
    ['Password: hunter2 is wrong', '冒号后面还有字']
  ])('%j → 不认(%s)', (out) => {
    expect(endsWithSudoPrompt(out)).toBe(false)
  })

  it('★ 白名单里的「密码」认得出(全角/半角冒号都收)—— 原先 `^密码\\b` 永远不成立', () => {
    // 回归:JS 的 `\b` 只把 [A-Za-z0-9_] 当单词字符(带 `u` 也一样),「码」和冒号之间没有边界。
    // 词尾改成 `(?![A-Za-z])` 之后,`passwordless:` 仍然挡住(见上面那组「不认」)。
    expect(endsWithSudoPrompt('密码：')).toBe(true)
    expect(endsWithSudoPrompt('密码:')).toBe(true)
    expect(endsWithSudoPrompt('密码（再输一次）：')).toBe(true)
  })
})

describe('extractFailures · 边角', () => {
  it('400 字及以上的行丢掉 —— 一行压缩过的堆栈不该占掉一个名额', () => {
    const long = `FAIL ${'x'.repeat(400)}`
    expect(extractFailures(`${long}\nFAIL short.test.ts`)).toEqual(['FAIL short.test.ts'])
  })

  it('单词前必须是行首或空白:`unfailed` 这种半截词不算', () => {
    expect(extractFailures('all unfailed')).toBeUndefined()
    expect(extractFailures('2 failed')).toEqual(['2 failed'])
  })

  it('剥 ANSI 之后再收', () => {
    expect(extractFailures(`${ESC}[31m× broken${ESC}[0m`)).toEqual(['× broken'])
  })
})

describe('阶段哨兵 · 边角', () => {
  it('哨兵名后面必须跟空格 —— `execx` 这种不算', () => {
    expect(lastPhase('··· selena execx ···')).toBeNull()
    expect(lastPhase('··· selena build ···')).toBe('build')
  })

  it('没有哨兵时退出码 93 兜底成 build-failed,别的码一律 null', () => {
    expect(classifyFailure('', 93)).toBe('build-failed')
    expect(classifyFailure('', 92)).toBe('deps-failed')
    expect(classifyFailure('', 1)).toBeNull()
    expect(classifyFailure('', null)).toBeNull()
  })

  it('脚本自己打出来的哨兵,lastPhase 认得出来(两头用的是同一个前缀)', () => {
    // 把脚本里 `__p` 那个 printf 的格式串按 shell 的样子展开一遍:`%s` 换成阶段名、`\\n` 换行、
    // `\\033` 换 ESC。这条钉的是「写哨兵」和「读哨兵」两处没有各自改一个前缀。
    const script = buildHostExecScript('true')
    const fmt = /printf '(.+?)' "\$1"/.exec(script)?.[1] ?? ''
    expect(fmt).not.toBe('')
    const printed = ['deps', 'build', 'exec']
      .map((p) => fmt.replace('%s', p).replace(/\\n/g, '\n').replace(/\\033/g, ESC))
      .join('')
    expect(lastPhase(printed)).toBe('exec')
    expect(classifyFailure(printed, 92)).toBeNull()
  })
})

describe('buildHostExecScript · 边角', () => {
  it('命令自己带换行也原样拼在最末尾', () => {
    const cmd = 'echo a\necho b'
    expect(buildHostExecScript(cmd).endsWith(`\n${cmd}`)).toBe(true)
  })

  it('另一条工具链(ios/android)跳过 build,并且说的是「另一条工具链」那一句', () => {
    const s = buildHostExecScript('npm run ios')
    expect(s).toContain('另一条工具链')
    expect(s).not.toContain('build-if-stale')
  })
})

describe('procSpawnOptions / scriptShellArgs · 形状', () => {
  it('scriptShellArgs 的 argv 末尾就是那段脚本原文(没有被转义或改写)', () => {
    const script = buildHostExecScript('npm test')
    const a = scriptShellArgs(script)
    expect(a.args[a.args.length - 1]).toBe(script)
  })

  it('procSpawnOptions 恒是 detached + stdin 忽略 —— 进程组能整组杀,也不会卡在读 stdin', () => {
    const o = procSpawnOptions({ cwd: '/ws/x' })
    expect(o.detached).toBe(true)
    expect(o.stdio[0]).toBe('ignore')
  })
})
