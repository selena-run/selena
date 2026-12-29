// ─────────────────────────────────────────────────────────────────────────────
// 节点侧:问 registry「这个包最新是多少」。  (版本检测 P3 · 第二格)
// ─────────────────────────────────────────────────────────────────────────────
//
// ## 为什么这一问必须发生在**节点**上,而不是控制面
//
// 第二格要回答的不是"这个包在世界上最新是多少",而是**「这台节点能升到多少」** —— 这两件事
// 在这台机器上就已经不是同一个问题了:
//
//   $ npm config get registry
//   https://registry.npmmirror.com          ← 不是 npmjs.org
//
// 装包走的是这个镜像,那么能装到什么就由这个镜像说了算。控制面(mac)上的 registry 配置是
// **另一台机器的另一份 .npmrc**,拿它问出来的 latest 去说"有新版可升",可能根本装不到那一版 ——
// 一个点了没反应的升级按钮,比没有按钮更糟。
//
// 所以这里刻意走 `npm view` 而不是直接 HTTPS GET registry:`npm` 会把这台机器的 registry、
// 镜像、代理、认证全部按它自己的规则解析一遍,而**装包用的也是同一套规则**。两者同源才作数。
//
// ⓘ 2026-10-22 实测:这台机器上镜像和官方的 latest 恰好都是 0.3.308,也就是说
//   当天**没有观测到**两者分歧。上面的论点依据是机制(配置不同源),不是当天的读数。
//
// ## 只报事实,不做判断
// 和 `versions.ts` 同一条:回 `latest` 和「问的是哪个 registry」,"该不该升"在控制面判。
// `registry` 这一格不是装饰 —— 镜像滞后的时候,它是屏幕上唯一能解释"为什么说我比最新还新"的东西。

import { spawn } from 'node:child_process'

import type { NodeSdkLatest } from '../../harness-fs'

/**
 * 要问的那个包。和 `claude-auth.ts` 里 `require.resolve('@anthropic-ai/claude-agent-sdk/...')`
 * 的字面量是同一个包 —— 那边不能变量化(bundler 要静态字符串),所以这里是第二处,改了要一起改。
 */
const SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk'

/**
 * 问 registry 的超时。
 *
 * 比 `versions.ts` 那个 5s 宽得多:那边是读本地文件,这边要出网 —— 实测这台机器 1.1~1.9s,
 * 但网络差/镜像抽风的时候 npm 自己会重试好几轮。给 25s,**并且** `remote-fs.ts` 那边
 * 这条 op 的 RPC 超时要比它更宽(否则控制面先超时,节点这边还在跑)。
 */
const NPM_TIMEOUT_MS = 25_000

/** npm 的错误原话留多少 —— 够认出是"网不通"还是"包名不对",又不至于把整屏刷满。 */
const ERR_KEEP = 300

interface RunResult {
  code: number | null
  out: string
  err: string
}

/** 跑一条 npm 子命令。超时按 SIGKILL 收,**绝不挂住** —— 这条 RPC 是一问一答。 */
function runNpm(args: string[]): Promise<RunResult> {
  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout>
    const finish = (r: RunResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(r)
    }
    try {
      const child = spawn('npm', args, { stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      let err = ''
      timer = setTimeout(() => {
        child.kill('SIGKILL')
        finish({ code: null, out, err: `超过 ${NPM_TIMEOUT_MS / 1000}s 没回来` })
      }, NPM_TIMEOUT_MS)
      child.stdout.on('data', (c: Buffer | string) => {
        out += String(c)
      })
      child.stderr.on('data', (c: Buffer | string) => {
        err += String(c)
      })
      // 没装 npm / 不在 PATH 上 —— 这是 `error` 不是非零退出。
      child.on('error', (e: Error) => finish({ code: null, out, err: `跑不起来 npm:${e.message}` }))
      child.on('close', (code) => finish({ code, out, err }))
    } catch (e) {
      finish({ code: null, out: '', err: `跑不起来 npm:${String(e)}` })
    }
  })
}

/**
 * `npm view <pkg> version --json` 的输出。
 *
 * ⚠️ 用 `--json` 不是为了好看:不带它的时候 npm 对**单个字段**确实只打一行版本号,但一旦
 *    这个包将来有了多个 dist-tag / 多行输出,裸文本就要靠猜。`--json` 下它是一个 JSON
 *    字符串字面量(`"0.3.308"`),认不出就回 null —— 不猜。
 *
 * ⓘ 导出只为了能单测:这个文件的另一半(spawn)要真起 npm、真出网,它归
 *   `npm-latest.live.test.ts`(默认 skip)。这一半是纯函数,归常规测试。
 */
export function parseViewJson(out: string): string | null {
  try {
    const v: unknown = JSON.parse(out.trim())
    return typeof v === 'string' && v.trim() ? v.trim() : null
  } catch {
    return null
  }
}

/** 这台节点能从它的 registry 装到的最新版。 */
export async function sdkLatest(): Promise<NodeSdkLatest> {
  // 两条并发:`config get` 是纯本地的,不该排在出网那条后面等。
  const [view, reg] = await Promise.all([
    runNpm(['view', SDK_PACKAGE, 'version', '--json']),
    runNpm(['config', 'get', 'registry'])
  ])

  const registry = reg.code === 0 && reg.out.trim() ? reg.out.trim() : null
  const latest = view.code === 0 ? parseViewJson(view.out) : null
  if (latest) return { latest, registry, error: null }

  // 失败时把原话带出来。`error` 和 `latest: null` 是一套:光给 null 的话,屏幕上
  // "没问到"和"问到了但是空"长得一模一样。
  const raw = (view.err || view.out || '').trim()
  const error = raw
    ? raw.slice(0, ERR_KEEP)
    : `npm view 退出码 ${view.code === null ? '未知' : view.code},没给理由`
  return { latest: null, registry, error }
}
