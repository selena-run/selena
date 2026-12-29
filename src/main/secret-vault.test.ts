import { spawn, spawnSync } from 'child_process'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  SECRET_ENV_SCRIPT,
  analyzeCall,
  bashSecretRefs,
  createSecretVault,
  envExportText,
  redactSdkMessage,
  redirectTargets,
  secretHooks,
  validSecretName,
  validSecretValue,
  wrapCanUseToolWithSecrets,
  type RememberedStore,
  type SecretVault
} from './secret-vault'
import { redactRules } from '../shared/secret-handles'

const SECRET = 'zq9Secr3tVALUE7731'

function memStore(): RememberedStore & { map: Map<string, string> } {
  const map = new Map<string, string>()
  return {
    map,
    get: (n) => map.get(n) ?? null,
    set: (n, v) => (map.set(n, v), true),
    delete: (n) => void map.delete(n),
    list: () => [...map.keys()]
  }
}

let dir: string
let vault: SecretVault
let remembered: ReturnType<typeof memStore>

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sv-test-'))
  remembered = memStore()
  vault = createSecretVault({ remembered, sockDir: join(dir, 'sock') })
})
afterEach(() => {
  vault.clearAll()
  rmSync(dir, { recursive: true, force: true })
})

const sig = { signal: new AbortController().signal }
const preHook = (tab: string, tool_name: string, tool_input: unknown, tool_use_id = 'u1', cwd?: string) =>
  secretHooks(tab, vault, cwd).PreToolUse![0].hooks[0]({ hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id } as never, undefined, sig)
const postHook = (tab: string, tool_name: string, tool_response: unknown, tool_use_id = 'u1') =>
  secretHooks(tab, vault).PostToolUse![0].hooks[0]({ hook_event_name: 'PostToolUse', tool_name, tool_response, tool_use_id } as never, undefined, sig)

const waitForSocket = async (path: string): Promise<void> => {
  for (let i = 0; i < 50; i++) {
    try {
      if (statSync(path).isSocket()) return
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('socket never appeared')
}

describe('名字与值的校验', () => {
  it('规范化名字,拒绝两个保留名', () => {
    expect(validSecretName('gh-token')).toBe('GH_TOKEN')
    expect(validSecretName('$SELENA_SECRET_NAS_PW')).toBe('NAS_PW')
    expect(validSecretName('SOCK')).toBeNull()
    expect(validSecretName('names')).toBeNull()
    expect(validSecretName('9abc')).toBeNull()
  })
  it('拒绝控制字符,放行换行和制表符', () => {
    expect(validSecretValue('a\x01b')).toBeNull()
    expect(validSecretValue('line1\nline2\tx')).toBe('line1\nline2\tx')
    expect(validSecretValue('')).toBeNull()
  })
})

describe('分桶与记住', () => {
  it('不同 tab 互不可见;clear 只清自己', () => {
    vault.put('a', 'X', SECRET)
    expect(vault.get('a', 'X')).toBe(SECRET)
    expect(vault.get('b', 'X')).toBeUndefined()
    vault.clear('a')
    expect(vault.get('a', 'X')).toBeUndefined()
  })
  it('只有勾了 remember 才落进记住的那份;activate 拷进桶', () => {
    vault.put('a', 'X', SECRET)
    expect(remembered.map.size).toBe(0)
    vault.put('a', 'Y', 'other-value-123', { remember: true })
    expect(remembered.map.get('Y')).toBe('other-value-123')
    expect(vault.activateRemembered('b', 'Y')).toBe(true)
    expect(vault.get('b', 'Y')).toBe('other-value-123')
    expect(vault.activateRemembered('b', 'NOPE')).toBe(false)
  })
})

// macOS 上 Claude Code 的 Bash 工具跑在 zsh 里,而且 awk/curl/base64/mktemp 都是 BSD 那一套 ——
// 这台 Linux 节点上没有 zsh,那一维只有在 mac 上跑这个文件才会真的执行(没装的 shell 整组 skip)。
const SHELLS = ['bash', 'zsh'].filter((sh) => spawnSync(sh, ['-c', 'exit 0']).status === 0)
const SKIPPED_SHELLS = ['bash', 'zsh'].filter((sh) => !SHELLS.includes(sh))
describe.skipIf(SKIPPED_SHELLS.length === 0).each(SKIPPED_SHELLS)('env 脚本 + socket(%s 没装,跳过)', () => {
  it('skip', () => {})
})

describe.each(SHELLS)('env 脚本 + socket(真 %s)', (shell) => {
  // ⚠️ 必须异步:socket server 就在本进程里,spawnSync 会把事件循环堵死,curl 永远等不到回包。
  const runBash = (tab: string, cmd: string): Promise<{ out: string; err: string; code: number | null }> => {
    const script = join(dir, 'env.sh')
    writeFileSync(script, SECRET_ENV_SCRIPT)
    return new Promise((resolve) => {
      const p = spawn(shell, ['-c', `. '${script}'\n${cmd}`], { env: { ...process.env, ...vault.envFor(tab, script) } })
      let out = ''
      let err = ''
      p.stdout.on('data', (d) => (out += d))
      p.stderr.on('data', (d) => (err += d))
      p.on('close', (code) => resolve({ out, err, code }))
    })
  }

  // 真 CLI 里 env 脚本跑在 PreToolUse 之后:先过一次 PreToolUse(arm),再跑同一条命令。
  const runArmed = async (tab: string, cmd: string, id = 'b1') => {
    await preHook(tab, 'Bash', { command: cmd }, id)
    return runBash(tab, cmd)
  }

  it('取到值;非零退出的 stdout/stderr 也被脱敏,退出码保留', async () => {
    vault.put('t1', 'PROBE', SECRET)
    await waitForSocket(vault.sockPathFor('t1'))
    const r = await runArmed('t1', 'echo "len=${#SELENA_SECRET_PROBE} out=$SELENA_SECRET_PROBE"; echo "err=$SELENA_SECRET_PROBE" >&2; exit 3')
    expect(r.code).toBe(3)
    expect(r.out).toContain('len=18')
    expect(r.out).toContain('out=«secret:PROBE»')
    expect(r.err).toContain('err=«secret:PROBE»')
    expect(r.out + r.err).not.toContain(SECRET)
  })

  it('base64 形态也认;大输出尾部不丢', async () => {
    vault.put('t1', 'PROBE', SECRET)
    await waitForSocket(vault.sockPathFor('t1'))
    const r = await runArmed('t1', 'printf %s "$SELENA_SECRET_PROBE" | base64; seq 1 100000 | tail -1')
    expect(r.out).toContain('«secret:PROBE»')
    expect(r.out.trim().endsWith('100000')).toBe(true)
  })

  it('★ 没引用密钥的命令:不注入、不挂过滤器,输出原样(哪怕 tab 持有密钥、输出里恰好有这个值)', async () => {
    vault.put('t1', 'PROBE', SECRET)
    await waitForSocket(vault.sockPathFor('t1'))
    const r = await runArmed('t1', `echo "v=[$\{SELENA_SECRET_NAMES:-}]"; echo /home/${SECRET}/a.md`)
    expect(r.out).toContain('v=[]')
    expect(r.out).toContain(`/home/${SECRET}/a.md`)
  })

  it('★ 读写过密钥的文件:只遮内容,这条命令里的路径原样保留,值不注入', async () => {
    const USER = 'someuser42'
    vault.put('t1', 'LDAP_USER', USER)
    await waitForSocket(vault.sockPathFor('t1'))
    const f = `/h/${USER}/proj/.env`
    vault.noteSecretFile('t1', f, ['LDAP_USER'])
    await preHook('t1', 'Bash', { command: `grep -H USER ${f}` }, 'b2')
    const r = await runBash('t1', `echo "${f}:USER=${USER}"; echo "[$\{SELENA_SECRET_LDAP_USER:-}]"`)
    expect(r.out).toContain(`${f}:USER=«secret:LDAP_USER»`)
    expect(r.out).toContain('[]')
  })

  it('PostToolUse / settle 之后 arm 解除,下一条无关命令拿不到', async () => {
    vault.put('t1', 'PROBE', SECRET)
    await waitForSocket(vault.sockPathFor('t1'))
    await preHook('t1', 'Bash', { command: 'x "$SELENA_SECRET_PROBE"' }, 'b3')
    await postHook('t1', 'Bash', { stdout: '' }, 'b3')
    expect((await runBash('t1', 'echo "v=[$SELENA_SECRET_PROBE]"')).out.trim()).toBe('v=[]')
    await preHook('t1', 'Bash', { command: 'x "$SELENA_SECRET_PROBE"' }, 'b4')
    vault.settle('t1')
    expect((await runBash('t1', 'echo "v=[$SELENA_SECRET_PROBE]"')).out.trim()).toBe('v=[]')
  })

  it('对照组:没有密钥时不挂过滤器,输出原样(含"像密钥"的字符串)', async () => {
    const r = await runBash('empty', `echo ${SECRET}; exit 2`)
    expect(r.code).toBe(2)
    expect(r.out.trim()).toBe(SECRET)
  })

  it('别的 tab 的 socket 拿不到这个 tab 的值', async () => {
    vault.put('t1', 'PROBE', SECRET)
    await waitForSocket(vault.sockPathFor('t1'))
    await preHook('t1', 'Bash', { command: 'echo "v=[$SELENA_SECRET_PROBE]"' })
    const r = await runBash('t2', 'echo "v=[$SELENA_SECRET_PROBE]"')
    expect(r.out.trim()).toBe('v=[]')
  })

  it('clear 之后 socket 删掉,脚本静默跳过', async () => {
    vault.put('t1', 'PROBE', SECRET)
    await waitForSocket(vault.sockPathFor('t1'))
    await preHook('t1', 'Bash', { command: 'echo "v=[$SELENA_SECRET_PROBE]"' })
    vault.clear('t1')
    const r = await runBash('t1', 'echo "v=[$SELENA_SECRET_PROBE]"')
    expect(r.out.trim()).toBe('v=[]')
  })

  it('socket 目录是 0700', async () => {
    vault.put('t1', 'PROBE', SECRET)
    await waitForSocket(vault.sockPathFor('t1'))
    expect(statSync(join(dir, 'sock')).mode & 0o777).toBe(0o700)
  })
})

describe('envExportText', () => {
  it('单引号转义;值里的单引号不破坏 eval', () => {
    const txt = envExportText([['Q', `a'b"c$d`]], redactRules([['Q', `a'b"c$d`]]))
    const r = spawnSync('bash', ['-c', `eval "$1"; printf %s "$SELENA_SECRET_Q"`, '_', txt], { encoding: 'utf8' })
    expect(r.stdout).toBe(`a'b"c$d`)
  })
})

describe('PreToolUse / PostToolUse / canUseTool', () => {
  const pre = (tab: string, tool_name: string, tool_input: unknown, id?: string) => preHook(tab, tool_name, tool_input, id)

  it('Write 的占位符换成明文', async () => {
    vault.put('t', 'GH', SECRET)
    const r = (await pre('t', 'Write', { file_path: '/x', content: 'token={{secret:GH}}' })) as never as {
      hookSpecificOutput: { updatedInput: { content: string } }
    }
    expect(r.hookSpecificOutput.updatedInput.content).toBe(`token=${SECRET}`)
  })

  it('没提供的占位符 → 拒,提示 request_secret', async () => {
    const r = (await pre('t', 'Write', { file_path: '/x', content: '{{secret:NOPE}}' })) as never as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string }
    }
    expect(r.hookSpecificOutput.permissionDecision).toBe('deny')
    expect(r.hookSpecificOutput.permissionDecisionReason).toContain('request_secret')
  })

  it('记住的密钥被占位符引用时自动激活', async () => {
    remembered.set('KEPT', 'kept-value-xyz')
    const r = (await pre('t', 'Write', { file_path: '/x', content: '{{secret:KEPT}}' })) as never as {
      hookSpecificOutput: { updatedInput: { content: string } }
    }
    expect(r.hookSpecificOutput.updatedInput.content).toBe('kept-value-xyz')
    expect(vault.has('t', 'KEPT')).toBe(true)
  })

  it('Bash:占位符被拒(要用环境变量);引用未提供的变量被拒;已提供的放行不改写', async () => {
    const a = (await pre('t', 'Bash', { command: 'curl -H "x: {{secret:GH}}"' })) as never as { hookSpecificOutput: { permissionDecision: string } }
    expect(a.hookSpecificOutput.permissionDecision).toBe('deny')
    const b = (await pre('t', 'Bash', { command: 'curl -H "x: $SELENA_SECRET_GH"' })) as never as { hookSpecificOutput: { permissionDecision: string } }
    expect(b.hookSpecificOutput.permissionDecision).toBe('deny')
    vault.put('t', 'GH', SECRET)
    expect(await pre('t', 'Bash', { command: 'curl -H "x: $SELENA_SECRET_GH"' })).toEqual({})
    expect(await pre('t', 'Bash', { command: 'echo $SELENA_SECRET_SOCK' })).toEqual({})
  })

  type Out = { hookSpecificOutput: { updatedToolOutput: unknown } }

  it('PostToolUse 只遮用过密钥的那次调用;没命中时不回 updatedToolOutput', async () => {
    vault.put('t', 'GH', SECRET)
    await pre('t', 'Write', { file_path: '/x', content: 'token={{secret:GH}}' }, 'w1')
    const r = (await postHook('t', 'Write', { content: `token=${SECRET}` }, 'w1')) as never as Out
    expect(JSON.stringify(r.hookSpecificOutput.updatedToolOutput)).toContain('«secret:GH»')
    expect(await postHook('t', 'Write', { content: 'clean' }, 'w1')).toEqual({})
  })

  it('★ 没用密钥的调用:输出里恰好有这个值也不遮(路径里的用户名不会再被遮掉)', async () => {
    vault.put('t', 'LDAP_USER', 'someuser42')
    await pre('t', 'Read', { file_path: '/Users/someuser42/ws/a.md' }, 'r1')
    expect(await postHook('t', 'Read', { file: { filePath: '/Users/someuser42/ws/a.md', content: 'hi someuser42' } }, 'r1')).toEqual({})
  })

  it('★ 读回写过密钥的文件:内容被遮,路径原样(路径里恰好含这个值)', async () => {
    const f = '/Users/someuser42/ws/.env'
    vault.put('t', 'LDAP_USER', 'someuser42')
    await pre('t', 'Write', { file_path: f, content: 'U={{secret:LDAP_USER}}' }, 'w1')
    expect(vault.secretFiles('t')).toEqual([[f, ['LDAP_USER']]])
    await pre('t', 'Read', { file_path: f }, 'r2')
    const r = (await postHook('t', 'Read', { file: { filePath: f, content: `1\tU=someuser42 # ${f}` } }, 'r2')) as never as Out
    expect(r.hookSpecificOutput.updatedToolOutput).toEqual({ file: { filePath: f, content: `1\tU=«secret:LDAP_USER» # ${f}` } })
  })

  it('Grep 搜写过密钥的文件的上级目录也算读;搜别处不算', async () => {
    vault.put('t', 'GH', SECRET)
    await pre('t', 'Write', { file_path: '/p/conf/.env', content: 'T={{secret:GH}}' }, 'w1')
    await pre('t', 'Grep', { pattern: 'T=', path: '/p' }, 'g1')
    expect(vault.callUse('t', 'g1')?.names).toEqual(['GH'])
    await pre('t', 'Grep', { pattern: 'T=', path: '/q' }, 'g2')
    expect(vault.callUse('t', 'g2')).toBeUndefined()
    await pre('t', 'Grep', { pattern: 'T=' }, 'g3') // 不带 path = 会话 cwd
    expect(vault.callUse('t', 'g3')).toBeUndefined()
    await preHook('t', 'Grep', { pattern: 'T=' }, 'g4', '/p')
    expect(vault.callUse('t', 'g4')?.names).toEqual(['GH'])
  })

  it('Bash 带引用重定向写文件 → 记下;之后 cat 它(相对路径也认)只遮不注入', async () => {
    vault.put('t', 'GH', SECRET)
    await pre('t', 'Bash', { command: 'echo "T=$SELENA_SECRET_GH" >> /p/.env' }, 'b1')
    expect(vault.secretFiles('t')).toEqual([['/p/.env', ['GH']]])
    await pre('t', 'Bash', { command: 'cat .env' }, 'b2')
    expect(vault.callUse('t', 'b2')).toEqual({ names: ['GH'], keep: ['/p/.env'] })
    await pre('t', 'Bash', { command: 'cat .envrc' }, 'b3')
    expect(vault.callUse('t', 'b3')).toBeUndefined()
  })

  it('canUseTool:内层看见的是模型写的原文,放行后换回明文', async () => {
    vault.put('t', 'GH', SECRET)
    const orig = { file_path: '/x', content: 'token={{secret:GH}}' }
    const pr = (await pre('t', 'Write', orig, 'w1')) as never as { hookSpecificOutput: { updatedInput: Record<string, unknown> } }
    let seen: unknown
    const inner = async (_n: string, input: Record<string, unknown>) => {
      seen = input
      return { behavior: 'allow' as const, updatedInput: input }
    }
    const wrapped = wrapCanUseToolWithSecrets('t', vault, inner as never)
    const r = await wrapped('Write', pr.hookSpecificOutput.updatedInput, { ...sig, toolUseID: 'w1' } as never)
    expect(seen).toEqual(orig)
    expect((r as unknown as { updatedInput: { content: string } }).updatedInput.content).toBe(`token=${SECRET}`)
  })

  it('★ canUseTool:没换过值的调用原样给内层(路径里恰好有值也不换成占位符)', async () => {
    vault.put('t', 'LDAP_USER', 'someuser42')
    let seen: unknown
    const inner = async (_n: string, input: Record<string, unknown>) => {
      seen = input
      return { behavior: 'allow' as const, updatedInput: input }
    }
    const wrapped = wrapCanUseToolWithSecrets('t', vault, inner as never)
    await wrapped('Read', { file_path: '/Users/someuser42/a.md' }, { ...sig, toolUseID: 'r1' } as never)
    expect(seen).toEqual({ file_path: '/Users/someuser42/a.md' })
  })

  it('canUseTool:Bash 命令里撞上了值,放行后也换回原文(不把占位符字面量交给 shell)', async () => {
    vault.put('t', 'GH', SECRET)
    const inner = async (_n: string, input: Record<string, unknown>) => ({ behavior: 'allow' as const, updatedInput: input })
    const wrapped = wrapCanUseToolWithSecrets('t', vault, inner as never)
    const r = await wrapped('Bash', { command: `echo ${SECRET}` }, { signal: new AbortController().signal } as never)
    expect((r as unknown as { updatedInput: { command: string } }).updatedInput.command).toBe(`echo ${SECRET}`)
  })

  it('canUseTool:内层拒绝时原样返回', async () => {
    vault.put('t', 'GH', SECRET)
    const inner = async () => ({ behavior: 'deny' as const, message: 'no' })
    const wrapped = wrapCanUseToolWithSecrets('t', vault, inner as never)
    expect(await wrapped('Write', { content: SECRET }, { signal: new AbortController().signal } as never)).toEqual({ behavior: 'deny', message: 'no' })
  })

  it('bashSecretRefs 去掉保留名', () => {
    expect(bashSecretRefs('echo $SELENA_SECRET_A ${SELENA_SECRET_B} $SELENA_SECRET_SOCK').sort()).toEqual(['A', 'B'])
  })
})

describe('redactSdkMessage —— 界面那层只碰用过密钥的 tool_result', () => {
  const userMsg = (id: string, text: string) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: text }] } })

  it('用过密钥的那次 tool_result 遮、路径保留;别的 tool_result 和 assistant 消息不动', async () => {
    vault.put('t', 'LDAP_USER', 'someuser42')
    await preHook('t', 'Write', { file_path: '/Users/someuser42/.env', content: 'U={{secret:LDAP_USER}}' }, 'w1')
    const hit = userMsg('w1', 'wrote /Users/someuser42/.env: U=someuser42')
    expect(JSON.stringify(redactSdkMessage('t', vault, hit))).toContain('wrote /Users/someuser42/.env: U=«secret:LDAP_USER»')
    const other = userMsg('r9', 'ls /Users/someuser42')
    expect(redactSdkMessage('t', vault, other)).toBe(other)
    const asst = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'x', input: { file_path: '/Users/someuser42/a.md' } }] } }
    expect(redactSdkMessage('t', vault, asst)).toBe(asst)
  })
})

describe('analyzeCall / redirectTargets', () => {
  it('重定向目标:> >> tee -a;2>&1 和 /dev/* 不算', () => {
    expect(redirectTargets('echo "$X" > a.txt 2>&1; echo y >>"/p/b" ; x | tee -a c.log >/dev/null').sort()).toEqual(['/p/b', 'a.txt', 'c.log'])
  })
  it('只有引用了密钥的 Bash 才算"写进了文件"', () => {
    expect(analyzeCall('Bash', { command: 'echo hi > a.txt' }, []).writes).toEqual([])
    expect(analyzeCall('Bash', { command: 'echo "$SELENA_SECRET_A" > a.txt' }, []).writes).toEqual(['a.txt'])
  })
  it('非 Bash:只有带占位符的写才记;路径字段进 keep', () => {
    const a = analyzeCall('Edit', { file_path: '/p/x', old_string: 'a', new_string: '{{secret:K}}' }, [])
    expect(a).toMatchObject({ placeholders: ['K'], writes: ['/p/x'] })
    expect(a.keep).toContain('/p/x')
    expect(analyzeCall('Edit', { file_path: '/p/x', old_string: 'a', new_string: 'b' }, []).writes).toEqual([])
  })
})
