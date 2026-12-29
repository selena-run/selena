// ─────────────────────────────────────────────────────────────────────────────
// 用户自定义 hook 的执行核心 —— ELECTRON-FREE(同 permission-core.ts 的分层理由):这份逻辑
// 在 mac 主进程(agent.ts)和 headless colima VM 节点(headless-query-driver.ts)两边都要跑,
// 后者是纯 Node、没有 `electron` 模块。存储(读写 userData/hooks.json)留在 user-hooks.ts,
// 这里只管"一条 {event, matcher?, command} → 一个 SDK HookCallback"这件事。
// ─────────────────────────────────────────────────────────────────────────────
//
// ⚠️ **结构性保证「用户 hook 不能拒绝任何工具调用」**(设计文档 §6 第 3 条
// 拍板):`makeUserHookCallback` 的返回值**恒为** `{ continue: true, systemMessage?: string }`——
// 不管脚本 stdout 打印了什么,这里从不把它解析成决策,只当成一句要旁白给模型看的话。真正的
// 拒绝权只在 `permission-core.ts` 的 `makePreToolUseHook`(红线 + deny 名单 + 沙箱边界)。
//
// 一条坏脚本(不存在/超时/非零退出)**绝不能让会话卡死或整段失败**——调用方一律 catch,
// 失败就当没这条 hook 跑过,直接放行。

import { spawn } from 'child_process'
import { HOOK_EVENTS, type HookCallback, type HookCallbackMatcher, type HookEvent } from '@anthropic-ai/claude-agent-sdk'
// bin-path 只 import `node:fs`/`node:path` —— 没有 electron,这个文件的 ELECTRON-FREE 约束
// (见上面文件头)照旧成立;VM 节点那边跑到的是 Linux,多出来的那两个前缀不存在也无害。
import { augmentedPath } from './bin-path'

// 惰性算——不能在 import 时就摸 `HOOK_EVENTS`:这个文件被 `headless-query-driver.ts`
// 间接 import 进了不少完全不关心 hook 的测试文件,那些测试给 SDK 打的是**局部** mock
// (只补自己用得到的几个导出),没义务带上 `HOOK_EVENTS`。真在模块顶层摸一下就会让那些
// 测试在 import 阶段直接炸掉("No HOOK_EVENTS export…")——晚到第一次真调用 `isHookEvent`
// 才摸,没人用到 hook 的测试文件就永远不会碰这行。
let hookEventSet: Set<string> | undefined
function getHookEventSet(): Set<string> {
  if (!hookEventSet) hookEventSet = new Set<string>(HOOK_EVENTS)
  return hookEventSet
}
const HOOK_TIMEOUT_MS = 20_000
const HOOK_OUTPUT_CAP = 4000

export function isHookEvent(v: unknown): v is HookEvent {
  return typeof v === 'string' && getHookEventSet().has(v)
}

/** 一条 hook 的最小描述——本机存盘那份(`UserHook`)和 wire 收到的那份(`WireUserHook`)
 *  都满足这个形状,这个文件不关心它从哪儿来。 */
export interface RawUserHook {
  event: string
  matcher?: string
  command: string
}

/**
 * spawn 一条 shell 命令,把 `inputJson` 写进它的 stdin,返回它 stdout 的文本(裁到
 * `HOOK_OUTPUT_CAP`)。**永不当掉整段会话**——超时/被 abort 都会先 kill 子进程再 reject,
 * 调用方(`makeUserHookCallback`)负责 catch。
 */
export function runHookCommand(command: string, cwd: string, inputJson: string, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>
    try {
      // PATH 增广(见 bin-path.ts):hook 命令是**用户自己写的**,里面爱写什么写什么 ——
      // `npx prettier`、`node scripts/x.js`、`gh pr view` 全是 brew/npm 装在
      // `/opt/homebrew/bin` 的东西。从 Dock 起的 app 那份 PATH 里没有它们,后果是 hook 静默
      // 报 `command not found`(stderr 还是 `ignore` 的),而同一条命令在终端里一敲就通 ——
      // 这种"只在打包版里坏"的失效最难查。刻意不学 host-exec 那样上 login shell:
      // hook 要快、要可预期,不该每次去 source 一遍用户的 rc。
      child = spawn('/bin/sh', ['-c', command], {
        cwd,
        env: { ...process.env, PATH: augmentedPath() },
        stdio: ['pipe', 'pipe', 'ignore']
      })
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)))
      return
    }
    let out = ''
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      fn()
    }
    const timer = setTimeout(() => {
      finish(() => reject(new Error('user hook timed out')))
      try {
        child.kill('SIGKILL')
      } catch {
        /* 进程可能已经退了 */
      }
    }, HOOK_TIMEOUT_MS)
    const onAbort = (): void => {
      finish(() => reject(new Error('user hook aborted')))
      try {
        child.kill('SIGKILL')
      } catch {
        /* 同上 */
      }
    }
    signal.addEventListener('abort', onAbort, { once: true })
    child.stdout?.on('data', (d: Buffer) => {
      if (out.length < HOOK_OUTPUT_CAP) out += d.toString('utf8')
    })
    child.on('error', (err) => finish(() => reject(err)))
    child.on('close', () => finish(() => resolve(out.trim().slice(0, HOOK_OUTPUT_CAP))))
    // stdin 提前关闭(脚本没读它就退出,或者压根没起来)不算错误——照样等 close/error 拿
    // 已经收到的 stdout。注意 `.write()` 是异步的:子进程已经退出时,EPIPE 不会同步抛出来
    // 让下面的 try/catch 接住,而是稍后作为 stdin 流自己的 'error' 事件出现——不接住这个事件
    // 就是一次没人处理的异常,会直接打崩整个进程,比"这条 hook 没跑成"严重得多。
    child.stdin?.on('error', () => {
      /* 同上:提前关闭不算错误,等 close 就好 */
    })
    try {
      child.stdin?.write(inputJson)
      child.stdin?.end()
    } catch {
      /* 极少数情况下 `.write()` 本身同步抛(比如流已经被销毁) */
    }
  })
}

function makeUserHookCallback(command: string): HookCallback {
  return async (input, _toolUseId, { signal }) => {
    try {
      const out = await runHookCommand(command, input.cwd, JSON.stringify(input), signal)
      return out ? { continue: true, systemMessage: out } : { continue: true }
    } catch {
      return { continue: true }
    }
  }
}

/**
 * 把一批「事件 + 命令」变成 `Options.hooks` 那半边(还要跟 `permissionOptions()` 的
 * `PreToolUse`、`makePreCompactHook` 用 `mergeHooks()` 并起来,见 permission-core.ts)。
 *
 * **入站按 wire/磁盘一律不可信处理**:`event` 对不上 `HOOK_EVENTS` 就跳过那一条(不抛、
 * 不让整段会话建不起来),`command` 空串也跳过。
 */
export function buildHooksFromList(list: RawUserHook[]): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  const out: Partial<Record<HookEvent, HookCallbackMatcher[]>> = {}
  for (const h of list) {
    if (!isHookEvent(h.event) || !h.command.trim()) continue
    const matcher: HookCallbackMatcher = { hooks: [makeUserHookCallback(h.command)] }
    if (h.matcher) matcher.matcher = h.matcher
    ;(out[h.event] ??= []).push(matcher)
  }
  return out
}
