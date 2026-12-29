import { afterEach, describe, expect, it } from 'vitest'
import type { EngineChild } from '../engine-connection'
import { FakeChild } from '../fake-engine-child.testutil'
import { createCodexEngine, type CodexEngine } from './codex-engine'
import {
  CODEX_KEY_ENV,
  CODEX_MIN_VERSION,
  codexAuthFor,
  codexLaunch,
  codexLaunchKey,
  codexVersionProblem,
  compareVersions,
  detectCodex,
  parseCliVersion,
  parseCodexLogin,
  versionFromUserAgent
} from './codex-launch'

// 三段样本里 out / API key 两段是 0.179.0 真跑抄下来的(都在 stderr);ChatGPT 那行取自二进制里的字符串常量,没真登录过。
describe('codex-launch:codex login status', () => {
  const WARN = 'WARNING: proceeding, even though we could not create PATH aliases: Cannot create Codex helper binaries\n'
  it('没登录 / ChatGPT / API key,前面有 WARNING 行也认得', () => {
    expect(parseCodexLogin(`${WARN}Not logged in\n`)).toEqual({ state: 'out' })
    expect(parseCodexLogin(`${WARN}Logged in using ChatGPT\n`)).toEqual({ state: 'in', via: 'ChatGPT 账号', subscription: true })
    expect(parseCodexLogin('Logged in using access token')).toEqual({ state: 'in', via: 'access token', subscription: false })
  })
  it('API key:不算订阅,脱敏过的 key 也不带出去', () => {
    const r = parseCodexLogin(`${WARN}API key configured - sk-fake-***fghij\nAuthentication is checked when you send a request.\n`)
    expect(r).toEqual({ state: 'in', via: 'API key', subscription: false })
    expect(JSON.stringify(r)).not.toContain('sk-fake')
  })
  it('认不出 / 空的:unknown,不猜成没登录;WARNING 不当成答案', () => {
    expect(parseCodexLogin('something new')).toMatchObject({ state: 'unknown', error: expect.stringContaining('something new') })
    expect(parseCodexLogin(WARN)).toEqual({ state: 'unknown', error: 'codex login status 没有输出' })
  })
})

describe('codex-launch:版本', () => {
  it('parseCliVersion:`codex --version` 的输出、带预发布后缀、认不出', () => {
    expect(parseCliVersion('codex-cli 0.179.0\n')).toBe('0.179.0')
    expect(parseCliVersion('codex-cli 0.180.0-alpha.2')).toBe('0.180.0-alpha.2')
    expect(parseCliVersion('codex dev build')).toBeNull()
  })

  it('versionFromUserAgent:取斜杠后那段(codex 版本),不取最后括号里的客户端版本', () => {
    expect(versionFromUserAgent('selena/0.179.0 (Ubuntu 24.4.0; aarch64) unknown (selena; 9.9.9)')).toBe('0.179.0')
    expect(versionFromUserAgent('selena (x) (selena; 9.9.9)')).toBeNull()
    // 斜杠后不是版本号时,不能顺着往后把系统版本(24.4.0)当成 codex 版本
    expect(versionFromUserAgent('selena/dev (Ubuntu 24.4.0; aarch64) unknown (selena; 9.9.9)')).toBeNull()
    expect(versionFromUserAgent('fake')).toBeNull()
    expect(versionFromUserAgent(undefined)).toBeNull()
  })

  it('compareVersions:逐段数值比较;预发布排在同号正式版前', () => {
    expect(compareVersions('0.179.0', '0.179.0')).toBe(0)
    expect(compareVersions('0.180.0', '0.179.9')).toBe(1)
    expect(compareVersions('0.179.1', '0.179.0')).toBe(1)
    expect(compareVersions('0.179.0', '0.179.2')).toBe(-1)
    expect(compareVersions('0.99.0', '0.179.0')).toBe(-1)
    expect(compareVersions('1.0.0', '0.999.999')).toBe(1)
    expect(compareVersions('0.180.0-alpha.1', '0.180.0')).toBe(-1)
    expect(compareVersions('0.180.0', '0.180.0-alpha.1')).toBe(1)
    expect(compareVersions('0.180.0-alpha.1', '0.180.0-alpha.2')).toBe(-1)
  })

  it('codexVersionProblem:最低版本本身放行,低一点就拦,话里带升级命令', () => {
    expect(codexVersionProblem(CODEX_MIN_VERSION)).toBeNull()
    expect(codexVersionProblem('9.0.0')).toBeNull()
    const p = codexVersionProblem('0.1.0')
    expect(p).toContain('0.1.0')
    expect(p).toContain(CODEX_MIN_VERSION)
    expect(p).toContain('npm i -g @openai/codex@latest')
  })

  it('detectCodex:没找到 / 跑不起来 / 认不出 / 太旧 / 正常', async () => {
    expect(await detectCodex(null, async () => '')).toMatchObject({ state: 'missing', hint: expect.stringContaining('npm i -g @openai/codex') })
    expect(
      await detectCodex('/bin/codex', async () => {
        throw new Error('EACCES')
      })
    ).toEqual({ state: 'broken', path: '/bin/codex', error: 'EACCES' })
    expect(await detectCodex('/bin/codex', async () => 'weird')).toMatchObject({ state: 'broken', error: expect.stringContaining('weird') })
    expect(await detectCodex('/bin/codex', async () => 'codex-cli 0.1.0')).toMatchObject({ state: 'old', version: '0.1.0', min: CODEX_MIN_VERSION })
    expect(await detectCodex('/bin/codex', async () => `codex-cli ${CODEX_MIN_VERSION}`)).toEqual({ state: 'ok', path: '/bin/codex', version: CODEX_MIN_VERSION })
  })
})

describe('codex-launch:登录方式', () => {
  const gw = { protocol: 'openai' as const, kind: 'gateway' as const, baseUrl: ' https://api.openai.com/v1 ', name: 'OAI' }
  it('没钉账号 / openai 订阅档 → codex 自己的登录,令牌不读', () => {
    const never = (): string => {
      throw new Error('不该读令牌')
    }
    expect(codexAuthFor(undefined, never)).toEqual({ kind: 'own-login' })
    expect(codexAuthFor({ protocol: 'openai', kind: 'subscription', name: 'ChatGPT' }, never)).toEqual({ kind: 'own-login' })
  })
  it('openai 网关档 → api-key(baseUrl、令牌去空白)', () => {
    expect(codexAuthFor(gw, () => ' sk-1 ')).toEqual({ kind: 'api-key', baseUrl: 'https://api.openai.com/v1', token: 'sk-1' })
  })
  it('anthropic 账号、缺 baseUrl、缺令牌 → 说清楚的错,不退回自己的登录', () => {
    expect(codexAuthFor({ protocol: 'anthropic', kind: 'subscription', name: 'Claude 订阅' }, () => null)).toMatchObject({ error: expect.stringContaining('Claude 订阅') })
    expect(codexAuthFor({ ...gw, baseUrl: '  ' }, () => 'sk')).toMatchObject({ error: expect.stringContaining('base URL') })
    expect(codexAuthFor(gw, () => null)).toMatchObject({ error: expect.stringContaining('令牌') })
    expect(codexAuthFor(gw, () => '  ')).toMatchObject({ error: expect.stringContaining('令牌') })
  })

  it('codexLaunch:自己的登录原样;api-key 用 -c 定义 provider,令牌只进 env、不进 argv', () => {
    expect(codexLaunch({ kind: 'own-login' })).toEqual({ args: ['app-server'], env: {} })
    const l = codexLaunch({ kind: 'api-key', baseUrl: 'https://gw/v1?x="y"', token: 'sk-secret' })
    expect(l.args).toEqual([
      'app-server',
      '-c',
      `model_providers.selena={ name = "Selena", base_url = "https://gw/v1?x=\\"y\\"", env_key = "${CODEX_KEY_ENV}", wire_api = "responses" }`,
      '-c',
      'model_provider="selena"',
      '-c',
      `shell_environment_policy.set.${CODEX_KEY_ENV}=""`
    ])
    expect(l.env).toEqual({ [CODEX_KEY_ENV]: 'sk-secret' })
    expect(l.args.join(' ')).not.toContain('sk-secret')
  })

  it('codexLaunchKey:二进制 / 登录方式 / baseUrl / 令牌任何一样变了就变;令牌原文不进指纹', () => {
    const d = (s: string): string => `#${s.length}`
    const a = { kind: 'api-key' as const, baseUrl: 'u', token: 'sk-12345' }
    const k = codexLaunchKey('/b', a, d)
    expect(k).not.toContain('sk-12345')
    expect(codexLaunchKey('/b', { kind: 'own-login' }, d)).not.toBe(k)
    expect(codexLaunchKey('/c', a, d)).not.toBe(k)
    expect(codexLaunchKey('/b', { ...a, baseUrl: 'v' }, d)).not.toBe(k)
    expect(codexLaunchKey('/b', { ...a, token: 'sk-1234567' }, d)).not.toBe(k)
    expect(codexLaunchKey('/b', { ...a }, d)).toBe(k)
  })
})

describe('codex-engine:握手时的版本闸', () => {
  const engines: CodexEngine[] = []
  afterEach(async () => {
    for (const e of engines.splice(0)) await e.dispose()
  })
  function rig(userAgent: unknown) {
    const children: FakeChild[] = []
    const errors: string[] = []
    const engine = createCodexEngine({
      spawn: () => {
        const c = new FakeChild(9000 + children.length)
        children.push(c)
        c.on('line', (m: Record<string, unknown>) => {
          if (m['method'] === 'initialize') c.send({ id: m['id'], result: { userAgent } })
          else if (m['method'] === 'thread/list') c.send({ id: m['id'], result: { data: [] } })
        })
        return c as unknown as EngineChild
      },
      clientVersion: 't',
      killGraceMs: 20,
      onProtocolError: (d) => errors.push(d)
    })
    engines.push(engine)
    return { engine, children, errors }
  }

  it('够新:照常;version() 报 codex 的版本', async () => {
    const r = rig(`selena/${CODEX_MIN_VERSION} (Linux) unknown (selena; t)`)
    expect(r.engine.version()).toBeNull()
    await expect(r.engine.request('thread/list', {})).resolves.toEqual({ data: [] })
    expect(r.engine.version()).toBe(CODEX_MIN_VERSION)
    expect(r.children[0]?.lines.some((l) => l['method'] === 'initialized')).toBe(true)
  })

  it('太旧:请求被拒,话里有版本和升级命令;不发 initialized', async () => {
    const r = rig('selena/0.1.0 (Linux) unknown (selena; t)')
    await expect(r.engine.request('thread/list', {})).rejects.toThrow(/0\.1\.0 太旧.*npm i -g @openai\/codex@latest/)
    expect(r.children[0]?.lines.some((l) => l['method'] === 'initialized')).toBe(false)
    expect(r.children[0]?.lines.some((l) => l['method'] === 'thread/list')).toBe(false)
  })

  it('认不出版本:不拦(格式没有文档保证),只报一条协议错误', async () => {
    const r = rig('something else')
    await expect(r.engine.request('thread/list', {})).resolves.toEqual({ data: [] })
    expect(r.engine.version()).toBeNull()
    expect(r.errors.some((e) => e.includes('认不出 codex 版本'))).toBe(true)
  })
})
