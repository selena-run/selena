// ─────────────────────────────────────────────────────────────────────────────
// 「这个错可以吞,但得留个痕」—— `.catch(swallow('cat:sub'))`。
// ─────────────────────────────────────────────────────────────────────────────
//
// 替的是 `.catch(() => {})` / `.catch(() => null)`:主流程照旧不被打断(返回值和原来一样),
// 只是失败那一下会以 `console.warn('[cat:sub] …')` 进运行日志。走 console 而不是直接调
// log-bus:log-bus 已经接管了 console(见 log-bus.ts 文件头①),这里再开一条旁路就是两套
// 写法;而且这个文件也要在**不 import electron** 的地方能用(phone-server、节点侧的
// rewindWithFileList),console 两边都有。
//
// ## 去重限流
//
// 同一个 tag + 同一句错误,**一分钟内只记第一次**,其余计数;过了窗口再来一次时把攒下的次数
// 带上(「此前 1 分钟内同样的还有 N 次」)。为什么要:被吞的错大多发生在轮询/重试路径上
// (用量每 45s 问一次、预览 600ms 重试),一个稳定失败的点不限流就是一秒一行地刷屏,
// 而 log-bus 的盘上上限只有 4 MB —— 刷屏的代价是把真正有用的那几行挤出去。
//
// ⚠️ 已知的不完整:窗口过了之后**再也没来第二次**,攒下的那个次数就不会被写出来。要补得加定时器,
// 而一个"为了记日志"常驻的定时器不值;读日志的人看到第一条就知道这个点在坏,次数是锦上添花。
//
// ## 什么时候**不该**用它
//
// 失败本来就是常态、记下来只会是噪音的那些(停一台根本没在跑的模拟器、删一个可能已经不在的
// 临时文件、队列尾巴上只为不让链断的 catch —— 错误已经由真正的调用方拿到了)。那些地方保持
// `.catch(() => undefined)`,旁边写一句为什么。
//
// tag 的写法必须是 `[a-z][a-z0-9-]*(:[a-z][a-z0-9-]*)?` —— 运行日志只认这个形状的前缀
// (shared/logs.ts 的 parsePrefix),写成别的会全部落进「未分类」。

/** 同一个 tag + 消息在这个窗口内只记一次。 */
export const SWALLOW_WINDOW_MS = 60_000
/** 去重表的上限 —— 常驻进程里不能只增不减。超了扔最早的那个(Map 按插入序)。 */
const MAX_KEYS = 256

const seen = new Map<string, { at: number; suppressed: number }>()

function errText(err: unknown): string {
  if (err instanceof Error) return err.message || err.name
  if (typeof err === 'string') return err
  try {
    return JSON.stringify(err) ?? String(err)
  } catch {
    return String(err)
  }
}

/**
 * 记一次被吞掉的错误(带去重)。**永不抛** —— 它就站在一个 `.catch` 里,自己再抛一次就把
 * 原来那个"吞掉"变成了一个未处理的 rejection。
 *
 * `ctx` 是「在哪儿」(比如哪份文件),进日志也进去重键 —— 两份文件各坏各的不该互相压制。
 * `now` 可注入,好让测试不用假时钟就能验窗口边界。
 */
export function noteSwallowed(tag: string, err: unknown, opts: { ctx?: string; now?: number } = {}): void {
  try {
    const now = opts.now ?? Date.now()
    const msg = opts.ctx ? `${opts.ctx}:${errText(err)}` : errText(err)
    const key = `${tag}\u0000${msg}`
    const slot = seen.get(key)
    if (slot && now - slot.at < SWALLOW_WINDOW_MS) {
      slot.suppressed++
      return
    }
    const extra = slot && slot.suppressed > 0 ? `(此前 1 分钟内同样的还有 ${slot.suppressed} 次,已省略)` : ''
    // 先删再插:让「最近记过的」排到 Map 末尾,超上限时扔掉的是最久没出现的那个。
    seen.delete(key)
    seen.set(key, { at: now, suppressed: 0 })
    if (seen.size > MAX_KEYS) {
      const oldest = seen.keys().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
    // Error 整个交给 console:log-bus 的 formatArgs 会带上栈,那是这一行里最有用的部分。
    const where = opts.ctx ? `(${opts.ctx})` : ''
    if (err instanceof Error) console.warn(`[${tag}] 失败已忽略,主流程照常${where}${extra}:`, err)
    else console.warn(`[${tag}] 失败已忽略,主流程照常${extra}:${msg}`)
  } catch {
    /* 记日志失败绝不能变成一次新的异常 */
  }
}

/**
 * `.catch(swallow('preview:filter-clear'))` —— 吞掉、留痕、给一个兜底值。
 *
 * 不给 `fallback` 时回 `undefined`(等价于原来的 `.catch(() => {})`);
 * 要 `null` 的地方写 `swallow('x', null)`。
 */
export function swallow(tag: string): (err: unknown) => undefined
export function swallow<F>(tag: string, fallback: F): (err: unknown) => F
export function swallow<F>(tag: string, fallback?: F): (err: unknown) => F | undefined {
  return (err: unknown) => {
    noteSwallowed(tag, err)
    return fallback
  }
}

/** 单测用 —— 生产里这是进程级单例。 */
export function __resetSwallowForTest(): void {
  seen.clear()
}
