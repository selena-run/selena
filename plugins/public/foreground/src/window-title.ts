// 读前台窗口的标题 —— 给不是 Chrome / Safari 的 App 用(终端、编辑器、Firefox……)。
//
// 走 `CGWindowListCopyWindowInfo`。它只列窗口的元信息,不截屏;但 macOS 把「别的 App 的窗口标题」归在
// 「屏幕录制」授权下面。所以:
//
//  * **绝不主动去要这个授权**。先用 `CGPreflightScreenCaptureAccess` 看给没给(它只查、不弹框),没给就
//    只记应用名,和没有这个文件时一样。授权算在 Selena.app 头上(插件宿主是它的子进程)。
//  * 没给的话,本进程里就不再试:新给的授权本来就要重启 App 才生效,每 20 秒起一个注定白跑的
//    osascript 没有意义。
//
// 为什么是 `osascript -l JavaScript` 而不是编一个小工具:它是系统自带的,插件不用带二进制、不用签名。
//
// 不是每个 App 的标题都有用:微信、飞书主窗口的标题就是应用名(2026-12-24 在 mac 上实测)。
// 这种由核心丢掉(bridge.ts 的 sanitizeForeground),URL 和密钥也在那里抹。

import { execFile } from 'child_process'

const TIMEOUT_MS = 3_000
/** 脚本的输出:标题前面带这个前缀,和下面几个哨兵分得开。 */
const TITLE_PREFIX = 'title:'
const NO_PERMISSION = 'selena:no-permission'

/**
 * 前台 App 的 bundle id 由参数传进来,脚本里再核对一次:问完 lsappinfo 到这里跑起来之间他可能已经
 * 切走了,那时宁可没有标题,也不能把 B 的标题记到 A 名下。
 * 窗口列表是从前往后排的,所以同一个进程里第一个有标题的普通窗口(layer 0)就是最前面那个。
 * 两个 C 函数要先 bindFunction:系统没给它们带 JXA 的桥接描述,直接调是 undefined(实测)。
 * 17 = kCGWindowListOptionOnScreenOnly(1) | kCGWindowListExcludeDesktopElements(16)。
 */
export const WINDOW_TITLE_JXA = `ObjC.import('AppKit'); ObjC.import('CoreGraphics')
ObjC.bindFunction('CGPreflightScreenCaptureAccess', ['bool', []])
ObjC.bindFunction('CGWindowListCopyWindowInfo', ['id', ['unsigned int', 'unsigned int']])
function run(argv) {
  if (!$.CGPreflightScreenCaptureAccess()) return '${NO_PERMISSION}'
  const front = $.NSWorkspace.sharedWorkspace.frontmostApplication
  if (ObjC.unwrap(front.bundleIdentifier) !== argv[0]) return 'selena:moved'
  const pid = front.processIdentifier
  const list = ObjC.deepUnwrap($.CGWindowListCopyWindowInfo(17, 0)) || []
  for (const w of list) {
    if (w.kCGWindowOwnerPID === pid && w.kCGWindowLayer === 0 && w.kCGWindowName) return '${TITLE_PREFIX}' + w.kCGWindowName
  }
  return 'selena:no-title'
}
`

/**
 * 无痕窗口的标题以这几种字样结尾:Firefox 中英文,以及 Edge(InPrivate)、其他 Chromium 系(括号里的
 * Incognito / Private / 无痕)。这种窗口的标题不记。字样是按各家的文案写的,没有逐个装上实测。
 */
const PRIVATE_WINDOW = /(?:Private Browsing|隐私浏览|無痕瀏覽|隱私瀏覽|\bInPrivate\]?|[((](?:Incognito|Private|无痕模式|隐身模式)[))])\s*$/i

let noPermission = false

/** 脚本输出 → 标题;没有 / 不该记 ⇒ null。 */
export function parseWindowTitle(stdout: string): string | null {
  const out = stdout.replace(/\r?\n$/, '')
  if (!out.startsWith(TITLE_PREFIX)) return null
  const title = out.slice(TITLE_PREFIX.length).trim()
  return title && !PRIVATE_WINDOW.test(title) ? title : null
}

/** 前台 App(`bundleId`)最前面那个窗口的标题。永不抛;读不到一律 null。 */
export async function readWindowTitle(bundleId: string): Promise<string | null> {
  if (process.platform !== 'darwin' || noPermission) return null
  return new Promise((resolve) => {
    execFile(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', WINDOW_TITLE_JXA, bundleId],
      {
        encoding: 'utf8',
        timeout: TIMEOUT_MS,
        killSignal: 'SIGKILL',
        // 理由同 browser-tab.ts
        env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined as unknown as string }
      },
      (err, stdout) => {
        if (err) return resolve(null)
        const out = String(stdout ?? '')
        if (out.trim() === NO_PERMISSION) noPermission = true
        resolve(parseWindowTitle(out))
      }
    )
  })
}

/** 测试专用:清掉「没授权」的记忆。 */
export function _resetForTest(): void {
  noPermission = false
}
