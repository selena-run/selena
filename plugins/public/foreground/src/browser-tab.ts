// 读 mac 前台浏览器的当前标签页(标题 + 域名)—— 插件宿主进程里跑(macOS)。
//
// 0.1.3 之前在核心 src/main/ 里,前台采样拆成插件时整份搬过来,逻辑没动。
// 活动采样器(设计文档 §3.1)在「前台是 Chrome/Safari」那一支
// 经 `foreground` 能力问到本插件,本插件再调这里,拿到的东西只用来回答一个问题:**这一分钟该算在哪件待办上**。所以只取够判归属的那一点:
//
//  * **只存 host + 标题,路径和查询串绝不返回、不打日志**。判归属靠"在哪个站 + 页面叫什么"就够了;
//    路径/查询串里常年躺着搜索词、文档 id、带票据的回调地址,存下来是纯负担。URL 在本模块里
//    解析完就丢,出这个文件的只有 `host`。标题截到 `TITLE_MAX` 字 —— 时间线一天几千行,
//    够认出是哪一页就行。
//  * **被拒一次,本进程里就再也不试**。读别的 App 要「自动化」(TCC Apple Events)授权,每个浏览器
//    单独授权一次。他点了「不允许」之后 macOS 自己不会再弹框,osascript 只会立刻报 -1743;
//    但采样器每 20s 一跳,每跳都 spawn 一个注定失败的 osascript 是白花。所以 denied 按 bundleId
//    记在内存里,之后直接回 denied、不 spawn(采样器据此退化成只记"浏览器")。只在内存里 ——
//    他去系统设置里改回「允许」后,重启 Selena 就能重新读到。
//  * **Firefox 不归这里**:它没有 AppleScript 字典(没有 tab/URL 这些术语),osascript 什么都问不出来。
//    它和普通 App 一样走 window-title.ts,只有标题、没有域名。
//  * **TCC 授权跟签名走**:授权记在「Selena.app 的签名身份」名下(osascript 是插件宿主 —— Selena 的
//    utilityProcess —— 起的子进程,TCC 归到负责进程 Selena 头上)。本机签名证书的私钥已经丢了,下次打包会现造一张新证书,
//    签名要求一变,之前给过的自动化授权全部作废,得重新授权一遍(防火墙/其他 TCC 同理,见 §5)。
//
// 实现上的几处讲究:
//  * 用 `tell application id "<bundleId>"` 按 bundle id 寻址 —— 应用名会被本地化/改名,id 不会。
//  * 先判 `is running` 再 tell:`tell` 一个没在跑的 App 会**把它拉起来**。采样器拿到"前台是 Chrome"
//    到这里真正调用之间,他可能刚好退出了 Chrome,这时绝不能替他重新打开。
//  * 窗口数为 0 时脚本自己回一个哨兵串,不让 AppleScript 去报 -1719 —— "没开窗口"是正常状态,
//    要和"被拒""真出错"分得开。报错文本里的 -1719/-1728 仍作为兜底认成同一类。
//  * 一次 osascript 同时取标题和 URL,中间用 U+001F(单元分隔符)拼。标题里实际不会出现控制字符,
//    URL 是转义过的更不会有,所以从**最后一个**分隔符切开,前面全是标题。
//  * ⚠️ 第一次调用时 macOS 会弹授权框,osascript 会阻塞到他点完。所以没读成功过的浏览器用
//    `FIRST_ASK_TIMEOUT_MS`(90s)等他点,读成功一次之后才降到 3s。真超时了也不记 denied ——
//    他之后点的选择照样记在 TCC 里,下一跳就按新授权走。

import { execFile, type ExecFileException } from 'child_process'

/** osascript 卡住的上限。正常一次几十毫秒;超过它多半是浏览器本身卡了或授权框正等着他点。 */
const OSASCRIPT_TIMEOUT_MS = 3_000
/**
 * 这个浏览器**本进程里还没读成功过**时的超时。第一次读会弹「自动化」授权框,osascript 一直挂着等
 * 他点;3s 就掐的话,大概率在他点之前就把请求杀了。放宽到 90s 的代价只是采样器那几跳让掉
 * (activity-sampler 的 busy 闸),而换来的是授权一次就成。
 */
const FIRST_ASK_TIMEOUT_MS = 90_000
/** 标题最多保留这么多个字符(按 code point 计,不切坏 emoji)。 */
export const TITLE_MAX = 120
/** 标题与 URL 之间的分隔符。脚本里用 `character id 31` 生成同一个字符。 */
const SEP = '\u001f'
/** 脚本自己回的哨兵(都不含 SEP,不会和正常输出混)。 */
const NOT_RUNNING = 'selena:not-running'
const NO_WINDOW = 'selena:no-window'
/** 报错文本里出现这两样之一 ⇒ 他拒了「自动化」授权。 */
const DENIED_CODE = '-1743'
const DENIED_TEXT = 'Not authorized to send Apple events'

export type BrowserTabResult =
  | { status: 'ok'; host: string; title: string }
  | { status: 'denied' } // 用户拒了「自动化」授权(osascript 报 -1743 / "Not authorized to send Apple events")
  | { status: 'unsupported' } // 不是我们能读的浏览器(Firefox 等没有 AppleScript 字典)
  | { status: 'error'; message: string }

/** 每个浏览器的「当前标签页」怎么叫:Chrome 叫 active tab / title,Safari 叫 current tab / name。 */
const BROWSERS: Record<string, { tab: string; title: string }> = {
  'com.google.Chrome': { tab: 'active tab', title: 'title' },
  'com.apple.Safari': { tab: 'current tab', title: 'name' }
}

/** 本进程里已经被拒过的浏览器(按 bundleId)。只在内存里,见文件头。 */
const deniedIds = new Set<string>()
/** 本进程里读成功过的浏览器 —— 授权已经给了,之后用短超时。 */
const grantedIds = new Set<string>()

/** 是不是我们能读标签页的浏览器(纯 bundleId 判断,不看平台)。 */
export function isReadableBrowser(bundleId: string): boolean {
  return Object.prototype.hasOwnProperty.call(BROWSERS, bundleId)
}

/** 拼给 osascript 的脚本。导出只为了让测试钉住脚本原文。 */
export function browserTabScript(bundleId: string): string {
  const b = BROWSERS[bundleId]
  if (!b) throw new Error(`not a readable browser: ${bundleId}`)
  const app = `application id "${bundleId}"`
  return [
    `if ${app} is not running then return "${NOT_RUNNING}"`,
    `tell ${app}`,
    `  if (count of windows) is 0 then return "${NO_WINDOW}"`,
    `  set t to ${b.title} of ${b.tab} of front window`,
    `  set u to URL of ${b.tab} of front window`,
    `end tell`,
    // 空白标签页的 URL/标题可能是 missing value,直接拼会报错或拼出列表
    `if t is missing value then set t to ""`,
    `if u is missing value then set u to ""`,
    `return t & (character id 31) & u`
  ].join('\n')
}

/** URL → host。解析不了(空串、about:blank 之类)就是空串。路径/查询串在这里就丢掉。 */
function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

function clipTitle(title: string): string {
  const t = title.trim()
  const cps = Array.from(t)
  return cps.length > TITLE_MAX ? cps.slice(0, TITLE_MAX).join('') : t
}

/** osascript 的正常输出 → 结果。 */
function parseOutput(stdout: string): BrowserTabResult {
  // osascript 会在结果后补一个换行;只去掉这一个,别去动标题本身
  const out = stdout.replace(/\r?\n$/, '')
  const i = out.lastIndexOf(SEP)
  if (i < 0) {
    if (out === NO_WINDOW) return { status: 'error', message: '浏览器没有打开的窗口' }
    if (out === NOT_RUNNING) return { status: 'error', message: '浏览器已经不在运行' }
    return { status: 'error', message: '浏览器返回的内容认不出来' }
  }
  return { status: 'ok', host: hostOf(out.slice(i + 1).trim()), title: clipTitle(out.slice(0, i)) }
}

/** osascript 失败 → 结果。denied 的判据只认 -1743 / 那句英文原话。 */
function classifyFailure(err: ExecFileException, stderr: string): BrowserTabResult {
  const text = `${stderr}\n${err.message ?? ''}`
  if (text.includes(DENIED_CODE) || text.includes(DENIED_TEXT)) return { status: 'denied' }
  if (err.killed || err.signal) return { status: 'error', message: '读标签页超时,已经掐掉' }
  if (err.code === 'ENOENT') return { status: 'error', message: '找不到 /usr/bin/osascript' }
  // -1719 = Invalid index(window 1 不存在),-1728 = Can't get(没有窗口/标签页)
  if (/-17(19|28)\b/.test(text)) return { status: 'error', message: '浏览器没有打开的窗口' }
  const line = stderr.trim().split('\n').pop()?.trim() ?? ''
  return { status: 'error', message: (line || err.message || 'osascript 失败').slice(0, 200) }
}

/**
 * 读前台浏览器的当前标签页。永不抛 —— 失败一律落成一个 result。
 * 调用方应已确认它在前台;这里不会替他拉起一个没在跑的浏览器。
 */
export async function readBrowserTab(bundleId: string): Promise<BrowserTabResult> {
  if (process.platform !== 'darwin') return { status: 'unsupported' }
  if (!isReadableBrowser(bundleId)) return { status: 'unsupported' }
  if (deniedIds.has(bundleId)) return { status: 'denied' }
  const script = browserTabScript(bundleId)
  return new Promise<BrowserTabResult>((resolve) => {
    // 写绝对路径:打包版从 Finder 起时 PATH 很瘦,别让它去找 osascript(ocr.ts 同样写法)
    execFile(
      '/usr/bin/osascript',
      ['-e', script],
      {
        encoding: 'utf8',
        timeout: grantedIds.has(bundleId) ? OSASCRIPT_TIMEOUT_MS : FIRST_ASK_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        // ⚠️ 去掉 ELECTRON_RUN_AS_NODE,继承下去子进程里任何 node 都会变成 Electron(ocr.ts、music 插件同一个坑)
        env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined as unknown as string }
      },
      (err, stdout, stderr) => {
        if (err) {
          const r = classifyFailure(err, String(stderr ?? ''))
          if (r.status === 'denied') deniedIds.add(bundleId)
          resolve(r)
          return
        }
        const r = parseOutput(String(stdout ?? ''))
        if (r.status === 'ok') grantedIds.add(bundleId)
        resolve(r)
      }
    )
  })
}

/** 测试专用:清掉 denied 记忆。 */
export function _resetForTest(): void {
  deniedIds.clear()
  grantedIds.clear()
}
