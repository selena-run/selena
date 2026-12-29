// ─────────────────────────────────────────────────────────────────────────────
// CLAUDE_CONFIG_DIR 探针 —— 设计文档 §3.P2「第一步:先做实验,不写业务代码」
// ─────────────────────────────────────────────────────────────────────────────
//
// 要验的三件事(原样抄一遍,方案里列过):
//   ① 设了 CLAUDE_CONFIG_DIR 之后,凭据到底写不写进去?还是仍然只认 HOME/.claude?
//   ② ~/.claude/projects/<slug> 是否整体挪到 $CLAUDE_CONFIG_DIR/projects/<slug>?slug 算法变不变?
//   ③ SDK 自带的那个二进制(node_modules/@anthropic-ai/claude-agent-sdk-<platform>/claude)
//      能不能跑登录子命令?
//
// ⚠️ 安全:
//   · 只**读**真实 ~/.claude/.credentials.json,从不写它、也不软链它(probeSandbox 的
//     linkClaude 默认会把它软链进沙箱——那样任何"登录刷新令牌"式的写入会穿透到真实文件,
//     所以这里显式 linkClaude:false,凭据是**拷贝**进沙箱的独立副本)。
//   · 不跑真的交互式 OAuth(那要开浏览器、要人工点),只探测 `auth login --help` 存不存在
//     这个子命令,回答"能不能"而不是真登一次。
//   · cwd 恒用 probeSandbox 给的临时目录,不会把探针的对话
//     写进用户真实历史。
//
// 跑法:node e2e/claude-config-dir-probe.mjs

import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { probeSandbox, assertSafeCwd } from './probe-sandbox.mjs'

function log(line) {
  console.log(line)
}

function resolveBundledBinary() {
  const anthropicDir = join(process.cwd(), 'node_modules', '@anthropic-ai')
  const candidates = readdirSync(anthropicDir).filter((n) => n.startsWith('claude-agent-sdk-'))
  const tag = `${process.platform}-${process.arch}`
  const matches = candidates.filter((n) => n.includes(tag))
  // 同架构下优先非 musl(和线上机型更接近),没有的话拿凑合的那个。
  const pick = matches.find((n) => !n.endsWith('-musl')) ?? matches[0]
  if (!pick) {
    throw new Error(`找不到匹配 ${tag} 的 SDK 内置二进制包,候选:${candidates.join(', ') || '(无)'}`)
  }
  const bin = join(anthropicDir, pick, 'claude')
  if (!existsSync(bin)) throw new Error(`包在但二进制不在:${bin}`)
  return bin
}

function readRealCredentials() {
  const p = join(homedir(), '.claude', '.credentials.json')
  if (!existsSync(p)) return null
  return readFileSync(p, 'utf8') // 只读,不碰原文件
}

function readRealDotClaudeJson() {
  const p = join(homedir(), '.claude.json')
  if (!existsSync(p)) return null
  return readFileSync(p, 'utf8')
}

function runAuthStatus(bin, cwd, env) {
  const r = spawnSync(bin, ['auth', 'status', '--json'], { cwd, env, encoding: 'utf8', timeout: 15_000 })
  const start = (r.stdout || '').indexOf('{')
  let parsed = null
  if (start !== -1) {
    try {
      parsed = JSON.parse(r.stdout.slice(start))
    } catch {
      /* 不是 JSON 就算了,原始输出仍然打印出来供人读 */
    }
  }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, parsed }
}

function listDir(p) {
  try {
    return readdirSync(p)
  } catch {
    return null // null = 目录不存在,和「存在但是空」(空数组)分开
  }
}

const bin = resolveBundledBinary()
log(`\n[0] SDK 自带二进制:${bin}`)
log(`    版本:${spawnSync(bin, ['--version']).stdout?.toString().trim()}`)

// ── ③ 登录子命令能不能跑(不真登,只看子命令在不在)──────────────────────────────
log('\n[③] auth login 子命令是否存在')
const authHelp = spawnSync(bin, ['auth', '--help'], { encoding: 'utf8' })
const loginHelp = spawnSync(bin, ['auth', 'login', '--help'], { encoding: 'utf8' })
log(`    claude auth --help 里有 login 子命令:${/\blogin\b/.test(authHelp.stdout)}`)
log(`    claude auth login --help 能跑通(exit ${loginHelp.status}):`)
log(
  loginHelp.stdout
    .split('\n')
    .map((l) => '      ' + l)
    .join('\n')
)

const creds = readRealCredentials()
const dotClaudeJson = readRealDotClaudeJson()
if (!creds) {
  log('\n⚠️ 本机 ~/.claude/.credentials.json 不存在,①②两组实测跳过(没有真凭据可用于验证)。')
  process.exit(0)
}

// ── ① 凭据解析:HOME/.claude 还是 CLAUDE_CONFIG_DIR ────────────────────────────
log('\n[①] 凭据解析测的是哪个目录')

// 场景 A:凭据只在 HOME/.claude,CLAUDE_CONFIG_DIR 指向一个空目录。
{
  const sbx = probeSandbox({ linkClaude: false, label: 'ccdir-a' })
  assertSafeCwd(sbx.cwd)
  mkdirSync(join(sbx.home, '.claude'), { recursive: true })
  writeFileSync(join(sbx.home, '.claude', '.credentials.json'), creds, { mode: 0o600 })
  if (dotClaudeJson) writeFileSync(join(sbx.home, '.claude.json'), dotClaudeJson, { mode: 0o600 })
  const configDir = join(sbx.dir, 'empty-config-dir')
  mkdirSync(configDir, { recursive: true })
  const env = { ...sbx.env, CLAUDE_CONFIG_DIR: configDir }
  const r = runAuthStatus(bin, sbx.cwd, env)
  log(`  A) 凭据仅在 HOME/.claude,CLAUDE_CONFIG_DIR=空目录 → loggedIn=${r.parsed?.loggedIn} (exit ${r.status})`)
  if (!r.parsed) log(`     原始输出:${r.stdout}\n     stderr:${r.stderr}`)
  log(`     探测后 CLAUDE_CONFIG_DIR 下多出的文件:${JSON.stringify(listDir(configDir))}`)
}

// 场景 B:凭据只在 CLAUDE_CONFIG_DIR,HOME/.claude 完全没有凭据文件。
{
  const sbx = probeSandbox({ linkClaude: false, label: 'ccdir-b' })
  assertSafeCwd(sbx.cwd)
  const configDir = join(sbx.dir, 'only-config-dir')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, '.credentials.json'), creds, { mode: 0o600 })
  if (dotClaudeJson) writeFileSync(join(configDir, '.claude.json'), dotClaudeJson, { mode: 0o600 })
  const env = { ...sbx.env, CLAUDE_CONFIG_DIR: configDir }
  const r = runAuthStatus(bin, sbx.cwd, env)
  log(`  B) 凭据仅在 CLAUDE_CONFIG_DIR,HOME/.claude 无凭据 → loggedIn=${r.parsed?.loggedIn} (exit ${r.status})`)
  if (!r.parsed) log(`     原始输出:${r.stdout}\n     stderr:${r.stderr}`)
}

// ── ② 会话记录 / slug 落在哪 ──────────────────────────────────────────────────
log('\n[②] 一次真实回合之后,transcript 落在哪个根下、slug 长什么样')
{
  const sbx = probeSandbox({ linkClaude: false, label: 'ccdir-c' })
  assertSafeCwd(sbx.cwd)
  const configDir = join(sbx.dir, 'transcript-config-dir')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, '.credentials.json'), creds, { mode: 0o600 })
  if (dotClaudeJson) writeFileSync(join(configDir, '.claude.json'), dotClaudeJson, { mode: 0o600 })
  mkdirSync(join(sbx.home, '.claude'), { recursive: true }) // 只建目录,不放凭据——纯观察会不会被写入
  const env = { ...sbx.env, CLAUDE_CONFIG_DIR: configDir, ANTHROPIC_LOG: '' }
  const realCwd = realpathSync(sbx.cwd)
  const slug = realCwd.replace(/[^a-zA-Z0-9]/g, '-')
  log(`  cwd(realpath)=${realCwd}`)
  log(`  预期 slug(和 transcript-dir.ts 同算法)=${slug}`)

  const r = spawnSync(bin, ['-p', 'Reply with exactly: PONG', '--output-format', 'json'], {
    cwd: sbx.cwd,
    env,
    encoding: 'utf8',
    timeout: 60_000
  })
  log(`  真实回合 exit=${r.status}`)
  if (r.status !== 0) log(`  stdout:${r.stdout}\n  stderr:${r.stderr}`)

  const underConfigDir = listDir(join(configDir, 'projects', slug))
  const underHomeDotClaude = listDir(join(sbx.home, '.claude', 'projects', slug))
  log(`  $CLAUDE_CONFIG_DIR/projects/<slug>/ 下的文件:${JSON.stringify(underConfigDir)}`)
  log(`  $HOME/.claude/projects/<slug>/ 下的文件(应为 null=目录不存在,若非 null 说明 CLAUDE_CONFIG_DIR 没被完全遵守):${JSON.stringify(underHomeDotClaude)}`)
  log(`  $CLAUDE_CONFIG_DIR 顶层多出的条目:${JSON.stringify(listDir(configDir))}`)
}

log('\n[完成] 三组实测结束,结论人工读上面的输出——这份探针只负责摆事实,不负责下结论。')
