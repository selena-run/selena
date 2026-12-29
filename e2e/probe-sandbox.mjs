// ─────────────────────────────────────────────────────────────────────────────
// 临时探针的沙箱 —— **任何直接起 SDK / CLI / Electron 的脚本都从这儿取 cwd 和 env**
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么需要它(这是本仓真实踩过的坑,别当成洁癖):
//
//   会话记录的落点是 `~/.claude/projects/${slugFor(cwd)}/` —— **由 cwd 决定,不是 HOME**。
//   而排查 SDK 行为时的正确做法恰恰是「照着 `createSession` 逐字抄选项」(本仓的纪律),
//   于是 `cwd` 也被抄成真实的日常工作台 `~/Selena` ⇒ 探针的会话直接进用户的对话历史。
//   2026-08-01 查 Artifact 那轮就这么漏了 6 条名叫「hi」的;更早还漏过一批「你好」。
//   两次都是**几天后由用户发现的** —— 因为它没有任何报错、看起来和真对话一模一样。
//   2026-09-03 又漏了第三次(查子代理 forwardSubagentText 信号,4 条)。这次的教训比前两次更硬:
//   那几条 prompt 是照着真实用途写的技术指令,`npm run e2e:clean -- --check` **一条都认不出**
//   (它按「hi」这类话术找)。⇒ 别把 cleanup 当安全网,它兜不住写得像真话的探针。
//
// 所以这个模块只做一件事:给你一个**一次性的家 + 一次性的 cwd**,并登记进退出清理。
// 用法:
//
//   import { probeSandbox } from './probe-sandbox.mjs'
//   const sbx = probeSandbox()                      // 或 probeSandbox({ realHome: true })
//   const r = spawnSync('claude', [...], { cwd: sbx.cwd, env: sbx.env })
//   // …进程退出时 sbx.dir 与它派生的会话记录一起被清掉,什么都不用手动收
//
// ⚠️ 别自己 mkdtemp 一个目录当 cwd 就完事:那样**会话记录目录**留在 ~/.claude/projects 里
//    (临时 profile 删了它也不会跟着走),攒起来就是当初那 776 个目录 / 702MB。
//    `probeSandbox` 走 `trackTemp`,slug 目录会一起清。

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { join } from 'path'
import { armCleanup, trackTemp } from './cleanup.mjs'

/**
 * 真实 `~/.claude` 里**不链进沙箱**的那些条目。
 *
 * `projects` 是重点(整件事就是为了隔离它);其余是「CLI 会往里写」的运行期状态 —— 软链会让
 * 写操作**穿透到真实目录**,那就等于没隔离。想让某个探针拿到真实的技能/插件/settings,
 * 靠的是下面那些**只读**条目照旧软链(`linkClaude: true`,默认开)。
 */
const NO_LINK = new Set([
  'projects',
  'todos',
  'history.jsonl',
  'file-history',
  'shell-snapshots',
  'session-env',
  'sessions',
  'ide',
  'backups',
  'paste-cache',
  'cache',
  'logs',
  'daemon',
  'daemon.log',
  '.last-cleanup'
])

/** 起应用/子进程前必须摘掉的继承变量(与 harness 文首铁律 2/4/5 同源,理由见那儿)。 */
export function cleanEnv(base = process.env) {
  const env = { ...base }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  delete env.NODE_ENV
  delete env.NODE_ENV_ELECTRON_VITE
  for (const k of Object.keys(env)) if (k.startsWith('CLAUDE_CODE_')) delete env[k]
  for (const k of Object.keys(env)) if (k.startsWith('npm_')) delete env[k]
  // 后台模式:窗口**一帧都不上屏**、系统通知横幅一起静默(src/main/index.ts 与 notify.ts)。
  //
  // 放在这里而不是"每个探针自己记得设" —— 那样迟早漏一个,而漏掉的表现是**跑测试时窗口
  // 在用户桌面上弹**:没有任何断言会红,只有人会烦(2026-08-04 就是这么漏的 smoke.mjs)。
  // harness 有它自己那份(文首铁律),两处都设不冲突。`SELENA_E2E_FOREGROUND=1` 仍可覆盖。
  if (env.SELENA_E2E_FOREGROUND !== '1') env.SELENA_BACKGROUND = '1'
  return env
}

/**
 * 一次性沙箱。返回 `{ dir, home, cwd, env }`:
 *   · `cwd` —— **永远是临时目录**,即便 `realHome: true`(那个开关只管 HOME)。
 *   · `env` —— 摘干净的环境 + `HOME` / `SELENA_HOME` 指进沙箱。
 *
 * `linkClaude`(默认真):把真实 `~/.claude` 的只读部分软链进来,让探针仍看得见你的
 * settings / skills / plugins / MCP 配置。⚠️ **实测**:即便链全了,`artifact-design` 这类
 * 由 CLI 功能门决定的内置技能仍然不出现(12 个技能,和完全空的家目录一样)—— 所以
 * 需要真实功能门的探针请用 `realHome: true`,它照样安全(cwd 仍是临时的)。
 */
export function probeSandbox({ linkClaude = true, realHome = false, label = 'probe' } = {}) {
  armCleanup()
  const dir = trackTemp(mkdtempSync(join(tmpdir(), `selena-${label}-`)))
  const cwd = join(dir, 'work')
  mkdirSync(cwd, { recursive: true })

  const home = realHome ? homedir() : dir
  if (!realHome) {
    const dst = join(dir, '.claude')
    mkdirSync(dst, { recursive: true })
    if (linkClaude) {
      let names
      try {
        names = readdirSync(join(homedir(), '.claude'))
      } catch {
        names = []
      }
      for (const n of names) {
        if (NO_LINK.has(n)) continue
        try {
          symlinkSync(join(homedir(), '.claude', n), join(dst, n))
        } catch {
          /* 链不上就算了,探针少看见一样东西比崩掉好 */
        }
      }
      // `~/.claude.json`(MCP 配置 + 账号状态)**拷**不链:CLI 会往里写,软链会把探针的
      // 项目历史写进你真实的那份。拷贝意味着写进沙箱、真实文件一个字节不动。
      const cfg = join(homedir(), '.claude.json')
      if (existsSync(cfg)) {
        try {
          copyFileSync(cfg, join(dir, '.claude.json'))
        } catch {
          /* ignore */
        }
      }
    }
  }

  const env = cleanEnv()
  env.HOME = home
  env.SELENA_HOME = dir // 日常工作台 → <dir>/Selena,不碰真实 ~/Selena
  return { dir, home, cwd, env }
}

/**
 * 给不用 `probeSandbox` 的脚本留一句断言:这个 cwd 会不会把会话写进真实历史?
 * 判据是位置,不是名字 —— 只要不在临时根目录下,就当成真实目录拦掉。
 */
export function assertSafeCwd(cwd) {
  const roots = [tmpdir(), '/tmp', '/private/tmp', '/private/var/folders', '/var/folders']
  if (roots.some((r) => String(cwd).startsWith(r))) return cwd
  throw new Error(
    `探针的 cwd 不能是真实目录(${cwd})—— 会话记录会写进 ~/.claude/projects/${String(cwd).replace(/[^a-zA-Z0-9]/g, '-')}/,\n` +
      '也就是用户看得见的对话历史。改用 e2e/probe-sandbox.mjs 的 probeSandbox().cwd。'
  )
}
