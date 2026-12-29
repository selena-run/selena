// ─────────────────────────────────────────────────────────────────────────────
// shell-env:把 `$SHELL -i -l` 那一份环境解析一次就缓存,之后跑命令用 `--no-rcs`。
// ─────────────────────────────────────────────────────────────────────────────
//
// 这一批的重心不在"能不能解析"(那是简单的一半),在**两类会静悄悄出错的事**:
//
//  ① 解析器读进来的不是干净的流。rc 会往 stdout 打 banner、node 版本提示、fortune;
//    环境变量的值里合法地可以带换行。按行切 / 要求记号严格相等的实现都会在别人机器上
//    才炸,而炸出来的症状是 `command not found` —— 最难往"环境解析"上想的一种。
//  ② argv 说错了话。`--no-rcs` 是 zsh 专有的,`bash --no-rcs` 直接是 invalid option,
//    也就是命令**根本没跑**。所以每个 shell 家族的说法都得钉住,认不出的必须降级。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const execCalls: { file: string; args: string[] }[] = []
/** 下一次探测让 execFile 回什么(stdout, 以及要不要报错)。 */
let probeReply: { stdout: string; err: Error | null } = { stdout: '', err: null }

vi.mock('node:child_process', () => ({
  execFile: (
    file: string,
    args: string[],
    _opts: unknown,
    cb: (e: Error | null, stdout: string, stderr: string) => void
  ) => {
    execCalls.push({ file, args })
    // 下一个 tick 再回,免得"同步 resolve"把并发那条测试的时序抹平。
    setImmediate(() => cb(probeReply.err, probeReply.stdout, ''))
  }
}))

const { cachedShellEnv, parseShellEnv, resetShellEnvForTests, runCommandArgv, shellEnvProbeArgv, warmShellEnv } =
  await import('./shell-env')

const BEGIN = '__selena_env_begin__'
const END = '__selena_env_end__'

/** 拼一份"探测出来的 stdout":各段之间是 NUL,同真货一样。 */
function probeOut(vars: string[], opts?: { before?: string; after?: string }): string {
  return [`${opts?.before ?? ''}${BEGIN}`, ...vars, `${END}${opts?.after ?? ''}`].join('\0') + '\0'
}

const SHELL_BEFORE = process.env['SHELL']
const FLAG_BEFORE = process.env['SELENA_SHELL_ENV']

beforeEach(() => {
  execCalls.length = 0
  probeReply = { stdout: '', err: null }
  resetShellEnvForTests()
  process.env['SHELL'] = '/bin/zsh'
  delete process.env['SELENA_SHELL_ENV']
})

afterEach(() => {
  resetShellEnvForTests()
  if (SHELL_BEFORE === undefined) delete process.env['SHELL']
  else process.env['SHELL'] = SHELL_BEFORE
  if (FLAG_BEFORE === undefined) delete process.env['SELENA_SHELL_ENV']
  else process.env['SELENA_SHELL_ENV'] = FLAG_BEFORE
})

describe('parseShellEnv —— 从探测输出里切环境', () => {
  it('切得出记号之间的变量', () => {
    expect(parseShellEnv(probeOut(['PATH=/a:/b', 'HOME=/Users/me']))).toEqual({
      PATH: '/a:/b',
      HOME: '/Users/me'
    })
  })

  // ★ rc 自己打的东西没有 NUL,会和 BEGIN 粘成同一段。要求记号**相等**的实现在这条上死,
  //   而症状是"某人的 .zshrc 里有句 echo,于是他的 Selena 里所有命令都 command not found"。
  it('★ rc 往 stdout 打的 banner 不影响解析(记号是半匹配,不是相等)', () => {
    const s = probeOut(['PATH=/a'], { before: 'Welcome!\nnode: v22\n' })
    expect(parseShellEnv(s)).toEqual({ PATH: '/a' })
  })

  it('END 记号后面还有输出也不影响', () => {
    expect(parseShellEnv(probeOut(['PATH=/a'], { after: '\nbye\n' }))).toEqual({ PATH: '/a' })
  })

  // ★ 用 NUL 而不是换行分隔的**全部理由**就在这条:多行的 LS_COLORS、粘进去的 key。
  //   按 `\n` 切会把它拆成两条,第二条还会拼出一个假的变量名。
  it('★ 值里带换行原样保住(所以分隔符必须是 NUL)', () => {
    const key = '-----BEGIN KEY-----\nabc\ndef\n-----END KEY-----'
    expect(parseShellEnv(probeOut([`K=${key}`, 'PATH=/a']))).toEqual({ K: key, PATH: '/a' })
  })

  it('值里带 = 只按第一个等号切', () => {
    expect(parseShellEnv(probeOut(['FOO=a=b=c']))?.['FOO']).toBe('a=b=c')
  })

  it('值可以是空串', () => {
    expect(parseShellEnv(probeOut(['EMPTY=', 'PATH=/a']))).toEqual({ EMPTY: '', PATH: '/a' })
  })

  // ★ PWD 被固化下来的后果:那些读 $PWD 而不是 getcwd() 的脚本会在**探测时**的目录里干活,
  //   而调用点明明给了 cwd。TERM 得让调用点定(pty 那路要 xterm-256color,探测时是 dumb)。
  it.each(['PWD', 'OLDPWD', 'SHLVL', '_', 'TERM'])('★ 不把 %s 带进缓存', (k) => {
    const env = parseShellEnv(probeOut([`${k}=x`, 'PATH=/a']))
    expect(env).not.toHaveProperty(k)
    expect(env).toHaveProperty('PATH')
  })

  it('没有等号的碎片、以及 =x 这种空名字都跳过', () => {
    expect(parseShellEnv(probeOut(['garbage', '=x', 'PATH=/a']))).toEqual({ PATH: '/a' })
  })

  // 拿不到就得是 null,不能是 {} —— 空环境跑出来的 `command not found` 比"慢 1 秒"难查得多,
  // 而 null 是调用方降级走老路的唯一信号。
  it.each([
    ['整个输出是空的', ''],
    ['只有 rc 的噪音,没有记号', 'welcome\nnode: v22\n'],
    ['有 BEGIN 没 END(探测被 timeout 砍断)', `${BEGIN}\0PATH=/a\0`],
    ['记号在但中间一条变量都没有', `${BEGIN}\0${END}\0`],
    ['只有 END', `${END}\0`]
  ])('%s → null(不是空对象)', (_why, s) => {
    expect(parseShellEnv(s)).toBeNull()
  })

  // END 在 BEGIN 前面:rc 里要是有人 echo 了这个记号名就会出现。取"BEGIN 之后的第一个 END"
  // 而不是全局第一个,才不会切出一段负长度。
  it('END 出现在 BEGIN 之前时,认 BEGIN 之后那一个', () => {
    const s = [`${END}`, `${BEGIN}`, 'PATH=/a', `${END}`].join('\0') + '\0'
    expect(parseShellEnv(s)).toEqual({ PATH: '/a' })
  })
})

describe('探测本身', () => {
  // ★ 探测**必须**还是 `-i -l`。实测 `zsh -l -c 'command -v node'` 给 /opt/homebrew/bin/node,
  //   `-i -l` 给 /usr/local/bin/node —— 探测要是省了 `-i`,缓存下来的就是"另一个 node",
  //   于是这套优化从"更快"变成"换了工具链"。
  it('★ 探测用的是 -i -l -c(缓存的必须是交互+登录那一份环境)', () => {
    const { args } = shellEnvProbeArgv()
    expect(args.slice(0, 3)).toEqual(['-i', '-l', '-c'])
  })

  it('探测脚本用 NUL 分隔、走 /usr/bin/env 绝对路径(PATH 还没确定)', () => {
    const script = shellEnvProbeArgv().args[3] ?? ''
    expect(script).toContain('/usr/bin/env -0')
    expect(script).toContain(BEGIN)
    expect(script).toContain(END)
  })

  it('探完把环境放进缓存', async () => {
    probeReply = { stdout: probeOut(['PATH=/opt/homebrew/bin:/usr/bin']), err: null }
    expect(cachedShellEnv()).toBeNull()
    await warmShellEnv()
    expect(cachedShellEnv()).toEqual({ PATH: '/opt/homebrew/bin:/usr/bin' })
  })

  // stderr 上那句 job control 抱怨、以及 `-i` 在无 tty 下的非零退出码,都**不是**判据 ——
  // 判据只有"stdout 里那两个记号在不在"。拿退出码当判据会把好的探测结果扔掉。
  it('execFile 报错但 stdout 有记号,照样算成功', async () => {
    probeReply = { stdout: probeOut(['PATH=/a']), err: new Error('exit 1: no job control') }
    expect(await warmShellEnv()).toEqual({ PATH: '/a' })
  })

  it('并发调只探一次', async () => {
    probeReply = { stdout: probeOut(['PATH=/a']), err: null }
    const [a, b, c] = await Promise.all([warmShellEnv(), warmShellEnv(), warmShellEnv()])
    expect(execCalls).toHaveLength(1)
    expect(a).toEqual({ PATH: '/a' })
    expect(b).toEqual(a)
    expect(c).toEqual(a)
  })

  it('热好之后再调不会再探', async () => {
    probeReply = { stdout: probeOut(['PATH=/a']), err: null }
    await warmShellEnv()
    await warmShellEnv()
    expect(execCalls).toHaveLength(1)
  })

  // ★ 失败之后必须还能重试。`inflight` 忘了清就会永远重放同一个失败的 Promise ——
  //   于是"这次探测失败了"变成"这个进程里永远拿不到环境",而它只在偶发失败时才显形。
  it('★ 探测失败后下一次会真的重试(不是重放同一个 null)', async () => {
    probeReply = { stdout: 'nothing useful', err: null }
    expect(await warmShellEnv()).toBeNull()
    expect(execCalls).toHaveLength(1)
    probeReply = { stdout: probeOut(['PATH=/a']), err: null }
    expect(await warmShellEnv()).toEqual({ PATH: '/a' })
    expect(execCalls).toHaveLength(2)
  })

  it('SELENA_SHELL_ENV=0 整套关掉,连探测都不发', async () => {
    process.env['SELENA_SHELL_ENV'] = '0'
    probeReply = { stdout: probeOut(['PATH=/a']), err: null }
    expect(await warmShellEnv()).toBeNull()
    expect(execCalls).toHaveLength(0)
  })

  it('只有显式的 0 算关掉(别的值不当开关用)', async () => {
    process.env['SELENA_SHELL_ENV'] = '1'
    probeReply = { stdout: probeOut(['PATH=/a']), err: null }
    expect(await warmShellEnv()).not.toBeNull()
  })
})

describe('runCommandArgv —— 跑一条命令时的 argv', () => {
  async function warmed(shell: string): Promise<void> {
    process.env['SHELL'] = shell
    probeReply = { stdout: probeOut(['PATH=/opt/homebrew/bin']), err: null }
    await warmShellEnv()
  }

  it('没热好就照原样走调用点给的那份 argv,env 给 null', () => {
    const r = runCommandArgv('npm run dev', ['-i', '-l', '-c'])
    expect(r.args).toEqual(['-i', '-l', '-c', 'npm run dev'])
    expect(r.env).toBeNull()
  })

  // 两个调用点的降级形状**本来就不一样**(pty 那路要交互 rc;非 pty 那路没 tty,`-i` 会
  // 抱怨 job control),所以降级用的尾巴由调用点给,这个模块不替它们选。
  it('降级形状由调用点决定(host-exec 那路是 -l -c,不是 -i -l -c)', () => {
    expect(runCommandArgv('npm run e2e', ['-l', '-c']).args).toEqual(['-l', '-c', 'npm run e2e'])
  })

  it('热好之后 zsh 走 --no-rcs -c,并带上缓存的环境', async () => {
    await warmed('/bin/zsh')
    const r = runCommandArgv('npm run dev', ['-i', '-l', '-c'])
    expect(r.args).toEqual(['--no-rcs', '-c', 'npm run dev'])
    expect(r.env).toEqual({ PATH: '/opt/homebrew/bin' })
  })

  // ★ 说错话的代价不是"慢",是命令根本没跑:`bash --no-rcs -c true` → invalid option,退出 2。
  it('★ bash 拿到的是 --norc --noprofile,绝不能是 --no-rcs', async () => {
    await warmed('/bin/bash')
    const r = runCommandArgv('npm run dev', ['-i', '-l', '-c'])
    expect(r.args).toEqual(['--norc', '--noprofile', '-c', 'npm run dev'])
    expect(r.args).not.toContain('--no-rcs')
  })

  it('fish 拿到的是 --no-config', async () => {
    await warmed('/opt/homebrew/bin/fish')
    expect(runCommandArgv('npm run dev', ['-i', '-l', '-c']).args).toEqual([
      '--no-config',
      '-c',
      'npm run dev'
    ])
  })

  it('认路径也认名字(/usr/local/bin/zsh 一样认)', async () => {
    await warmed('/usr/local/bin/zsh')
    expect(runCommandArgv('true', ['-l', '-c']).args[0]).toBe('--no-rcs')
  })

  // ★ 认不出来的 shell 必须降级 —— 方向和 run-commands.ts 的 consumesBuiltOutput 一致:
  //   宁可多等那 1 秒,也不能瞎猜一个选项名把命令打挂。`sh`/`dash` 故意不在白名单里。
  it.each(['/bin/ksh', '/usr/bin/tcsh', '/bin/sh', '/bin/dash', '/opt/nu'])(
    '★ 认不出的 shell(%s)降级走老路,不瞎猜选项名',
    async (sh) => {
      await warmed(sh)
      const r = runCommandArgv('npm run dev', ['-i', '-l', '-c'])
      expect(r.args).toEqual(['-i', '-l', '-c', 'npm run dev'])
      expect(r.env).toBeNull()
    }
  )

  it('命令原样当**一个** argv 传(不切词,引号/空格不会被再解释一遍)', async () => {
    await warmed('/bin/zsh')
    const cmd = 'npm run e2e -- --grep "a b"'
    expect(runCommandArgv(cmd, ['-l', '-c']).args.at(-1)).toBe(cmd)
  })

  it('file 就是 $SHELL', async () => {
    await warmed('/usr/local/bin/zsh')
    expect(runCommandArgv('true', ['-l', '-c']).file).toBe('/usr/local/bin/zsh')
  })
})

// 设置→扩展「agent 命令用的 shell」。只有 run_on_host 会给第三个参数。
describe('runCommandArgv 带 shellOverride', () => {
  const BASH = '/opt/homebrew/bin/bash'
  async function warmed(shell: string): Promise<void> {
    process.env['SHELL'] = shell
    probeReply = { stdout: probeOut(['PATH=/opt/homebrew/bin']), err: null }
    await warmShellEnv()
  }

  // ★ 留空必须逐字节等同以前 —— 这是给他的承诺。
  it.each([undefined, null, ''])('★ 没给(%s)= 和不传第三个参数完全一样', async (v) => {
    expect(runCommandArgv('npm test', ['-l', '-c'], v)).toEqual(runCommandArgv('npm test', ['-l', '-c']))
    await warmed('/bin/zsh')
    expect(runCommandArgv('npm test', ['-l', '-c'], v)).toEqual(runCommandArgv('npm test', ['-l', '-c']))
  })

  it('热好:直接 exec override,带缓存的环境(环境仍来自 $SHELL 那份)', async () => {
    await warmed('/bin/zsh')
    expect(runCommandArgv('npm test', ['-l', '-c'], BASH)).toEqual({
      file: BASH,
      args: ['--norc', '--noprofile', '-c', 'npm test'],
      env: { PATH: '/opt/homebrew/bin' }
    })
  })

  it('override 是 zsh 时说的是 --no-rcs', async () => {
    await warmed('/bin/bash')
    expect(runCommandArgv('true', ['-l', '-c'], '/bin/zsh').args).toEqual(['--no-rcs', '-c', 'true'])
  })

  // ★ 没热时不能让 bash 自己 -l:zsh 用户的 ~/.bash_profile 多半没有 Homebrew 的 PATH。
  //   让 $SHELL 照调用点的形状登录一次,再 exec 给 override。路径和命令走 $1/$2,不拼进脚本串。
  it('★ 没热:$SHELL 登录拿环境,再 exec 给 override(调用点的降级形状照旧)', () => {
    const cmd = `echo "it's" $HOME`
    const r = runCommandArgv(cmd, ['-i', '-l', '-c'], BASH)
    expect(r.file).toBe('/bin/zsh')
    expect(r.args).toEqual(['-i', '-l', '-c', 'exec "$1" --norc --noprofile -c "$2"', '_', BASH, cmd])
    expect(r.env).toBeNull()
  })

  it('$SHELL 是 fish(没有 $1)→ 退成 override 自己 -l -c', () => {
    process.env['SHELL'] = '/opt/homebrew/bin/fish'
    expect(runCommandArgv('true', ['-l', '-c'], BASH)).toEqual({ file: BASH, args: ['-l', '-c', 'true'], env: null })
  })

  it('override 不是 bash/zsh(绕过了校验层)→ 当没配,不瞎猜选项', async () => {
    await warmed('/bin/zsh')
    expect(runCommandArgv('true', ['-l', '-c'], '/bin/dash')).toEqual(runCommandArgv('true', ['-l', '-c']))
  })
})
