// ─────────────────────────────────────────────────────────────────────────────
// 起 codex app-server 之前要定的事:版本够不够(R3)、用哪种登录(§4.7)
// ─────────────────────────────────────────────────────────────────────────────
//
// 纯函数,零 electron(R7)。main 侧(codex-local.ts)负责取账号 / 令牌 / 用户 shell 的环境,
// 喂进来拿到 argv + env;P4 上 VM 时同一份规则换一份绑定。
//
// ── 版本:握手时从 initialize 的 userAgent 读,不另起 `codex --version` ──────────────
// 12-22 实测 userAgent 形如 `selena/0.179.0 (Ubuntu 24.4.0; aarch64) unknown (selena; 9.9.9)`:
// 斜杠后面是 **codex 自己的版本**(最后括号里才是我们报的 clientVersion)。握手本来就要做,
// 读它不多花一个进程,也不会在开会话的路上同步卡主进程。设置页的「检测」才跑 `--version`。
//
// ── 登录:两种,都不碰 ~/.codex/auth.json ──────────────────────────────────────
//  · 没钉账号 / 钉的是 openai 订阅档 → 用 codex 自己的登录(用户自己 `codex login` 的那份),
//    argv / env 原样。
//  · 钉的是 openai 网关档(含 OpenAI 官方 API key:baseUrl 填 https://api.openai.com/v1)→
//    `-c model_providers.selena={…, env_key=SELENA_CODEX_API_KEY}` + `-c model_provider="selena"`,
//    令牌只进子进程 env。**不许**走 `codex login --with-api-key`(会写进 auth.json,等于替用户改了
//    codex 自己的登录状态)。
//  · 令牌在 app-server 的 env 里,而 Codex 起的 shell 默认**整份继承**(0.179.0 实测:默认不滤 `*KEY*`),
//    agent 跑一句 `env` 令牌就进了模型上下文和 rollout(12-23 e2e 里真发生过)⇒ 再加
//    `-c shell_environment_policy.set.SELENA_CODEX_API_KEY=""` 把 shell 里这一个变量置空。
//    只能用点路径写 `set` 里这一个键:实测它和用户 config.toml 里的 `set` / `exclude` 合并;
//    写 `exclude=[…]` 会整个替换掉用户自己的 exclude 数组(把用户要滤的变量放出来)。
//    provider 的鉴权是 app-server 进程自己读 env,不受影响;Codex 起的 stdio MCP 用白名单 env,本来就拿不到。
//  ⚠️ `app-server -c` 在 0.179.0 的 --help 里标了 Deprecated(「Prefer … config.toml」),但仍生效
//    (§5.3 P1b-5 实测)。改 config.toml 等于写用户的文件,不考虑;哪天 -c 真被删了,退路是
//    thread/start 的 `config` 参数(12-22 实测能覆盖 model_providers.*)。

import type { Account } from '../../../shared/account'
import type { EngineDetect, EngineLogin } from '../../../shared/engine-detect'
import { CODEX_PROTOCOL_VERSION } from './codex-protocol.gen'

/**
 * 最低版本 = 协议类型生成时的版本。没有实测过更早的版本:`thread/unsubscribe`、`ephemeral`、
 * 实验字段 `collaborationMode` 都是近几版才有的,对不上时的表现是「回合静默不对」,比拦下来更难查。
 * codex 自己会自动更新,真被拦的人多半是很久没开过 codex。
 */
export const CODEX_MIN_VERSION = CODEX_PROTOCOL_VERSION

export const CODEX_INSTALL_HINT = 'npm i -g @openai/codex(或 brew install codex)'
export const CODEX_UPGRADE_HINT = 'npm i -g @openai/codex@latest(或 brew upgrade codex)'

export const CODEX_PROVIDER_ID = 'selena'
export const CODEX_KEY_ENV = 'SELENA_CODEX_API_KEY'

/** 从 `codex --version`(`codex-cli 0.179.0`)或 userAgent 里取第一个 x.y.z(可带 -pre 后缀)。 */
export function parseCliVersion(text: string): string | null {
  const m = /(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?/.exec(text)
  return m ? m[0] : null
}

/** userAgent 里斜杠后那段才是 codex 的版本(见文件头);认不出 → null。 */
export function versionFromUserAgent(ua: unknown): string | null {
  if (typeof ua !== 'string') return null
  const slash = ua.indexOf('/')
  return slash < 0 ? null : parseCliVersion(ua.slice(slash + 1).split(' ')[0] ?? '')
}

/** semver 比较,预发布版排在同号正式版之前(`0.180.0-alpha.1 < 0.180.0`)。 */
export function compareVersions(a: string, b: string): number {
  const split = (v: string): [number[], string] => {
    const [core = '', pre = ''] = v.split('-', 2)
    return [core.split('.').map((n) => Number(n) || 0), pre]
  }
  const [ac, ap] = split(a)
  const [bc, bp] = split(b)
  for (let i = 0; i < 3; i++) {
    const d = (ac[i] ?? 0) - (bc[i] ?? 0)
    if (d) return d < 0 ? -1 : 1
  }
  if (ap === bp) return 0
  if (!ap) return 1
  if (!bp) return -1
  return ap < bp ? -1 : 1
}

/** 版本太旧的那句话(握手闸和设置页同一句);够新 → null。 */
export function codexVersionProblem(version: string): string | null {
  if (compareVersions(version, CODEX_MIN_VERSION) >= 0) return null
  return `codex ${version} 太旧,Selena 至少要 ${CODEX_MIN_VERSION}。升级:${CODEX_UPGRADE_HINT}`
}

/**
 * 设置页「检测」的判定。`path` = 找到的二进制(null = 没找到);`run` 跑 `--version` 拿 stdout。
 */
export async function detectCodex(path: string | null, run: (path: string) => Promise<string>): Promise<EngineDetect> {
  if (!path) return { state: 'missing', hint: `没在 PATH 上找到 codex。安装:${CODEX_INSTALL_HINT}` }
  let out: string
  try {
    out = await run(path)
  } catch (err) {
    return { state: 'broken', path, error: err instanceof Error ? err.message : String(err) }
  }
  const version = parseCliVersion(out)
  if (!version) return { state: 'broken', path, error: `认不出版本号:${out.trim().slice(0, 120)}` }
  const problem = codexVersionProblem(version)
  return problem ? { state: 'old', path, version, min: CODEX_MIN_VERSION, hint: problem } : { state: 'ok', path, version }
}

/**
 * `codex login status` 的输出 → 登录状态。0.179.0 实测:结果写在 **stderr**(stdout 是空的),没登录退出码 1,
 * 前面可能先来几行 `WARNING: …` ⇒ 两个流合起来逐行认,不看退出码。API key 那行带着脱敏过的 key,不往外带。
 */
export function parseCodexLogin(text: string): EngineLogin {
  const lines = text.split('\n').map((l) => l.trim())
  if (lines.some((l) => /^not logged in/i.test(l))) return { state: 'out' }
  const using = lines.map((l) => /^logged in using (.+)$/i.exec(l)?.[1]?.trim()).find(Boolean)
  if (using) return /^chatgpt\b/i.test(using) ? { state: 'in', via: 'ChatGPT 账号', subscription: true } : { state: 'in', via: using, subscription: false }
  if (lines.some((l) => /^api key configured/i.test(l))) return { state: 'in', via: 'API key', subscription: false }
  const seen = lines.filter((l) => l && !l.startsWith('WARNING')).join(' ')
  return { state: 'unknown', error: seen ? `认不出 codex login status 的输出:${seen.slice(0, 200)}` : 'codex login status 没有输出' }
}

export type CodexAuth = { kind: 'own-login' } | { kind: 'api-key'; baseUrl: string; token: string }

/**
 * 这台引擎用哪种登录。`account` = 这台引擎**自己钉的**账号(没钉 = undefined;全局默认多半是
 * Claude 账号,不往那儿找)。`token` 只在网关档时读。
 */
export function codexAuthFor(account: Pick<Account, 'protocol' | 'kind' | 'baseUrl' | 'name'> | undefined, token: () => string | null): CodexAuth | { error: string } {
  if (!account) return { kind: 'own-login' }
  if (account.protocol !== 'openai') return { error: `账号「${account.name}」不是 OpenAI 协议的,Codex 用不了。` }
  if (account.kind === 'subscription') return { kind: 'own-login' }
  const baseUrl = account.baseUrl?.trim()
  if (!baseUrl) return { error: `账号「${account.name}」没填 base URL(OpenAI 官方 API key 填 https://api.openai.com/v1)。` }
  const t = token()?.trim()
  if (!t) return { error: `账号「${account.name}」还没存令牌。` }
  return { kind: 'api-key', baseUrl, token: t }
}

/** TOML 基本字符串。JSON 的转义是 TOML 基本字符串的子集(JSON.stringify 不出 `\/`)。 */
const tomlStr = (s: string): string => JSON.stringify(s)

/** app-server 的 argv 和要叠在基础环境上的变量。 */
export function codexLaunch(auth: CodexAuth): { args: string[]; env: Record<string, string> } {
  if (auth.kind === 'own-login') return { args: ['app-server'], env: {} }
  const provider = `{ name = ${tomlStr('Selena')}, base_url = ${tomlStr(auth.baseUrl)}, env_key = ${tomlStr(CODEX_KEY_ENV)}, wire_api = ${tomlStr('responses')} }`
  return {
    args: [
      'app-server',
      '-c',
      `model_providers.${CODEX_PROVIDER_ID}=${provider}`,
      '-c',
      `model_provider=${tomlStr(CODEX_PROVIDER_ID)}`,
      // agent 跑的 shell 里把令牌置空(见文件头「令牌在 app-server 的 env 里」那条)
      '-c',
      `shell_environment_policy.set.${CODEX_KEY_ENV}=""`
    ],
    env: { [CODEX_KEY_ENV]: auth.token }
  }
}

/** 启动指纹:变了就该换进程(换了账号 / baseUrl / 令牌 / 二进制)。令牌只进 `digest` 的摘要,不留原文。 */
export function codexLaunchKey(bin: string, auth: CodexAuth, digest: (s: string) => string): string {
  return auth.kind === 'own-login' ? `${bin}\0own` : `${bin}\0key\0${auth.baseUrl}\0${digest(auth.token)}`
}
