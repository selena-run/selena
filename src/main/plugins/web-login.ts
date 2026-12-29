// 能力 `web.login`:替插件弹一个登录网页的窗口,登好以后只把清单里点名的那一枚 cookie 交给它。
//
//   · 去哪登、取哪枚都来自清单(校验过),插件运行时改不了;打开前先问用户一声。
//   · 窗口用一个**不落盘的独立分区**:和内置浏览器、预览互相看不见 cookie,关掉就清空。
//   · 只许停在清单写的那个域里:登录页被带去别处时,用户可能在别人的页面上输密码。
//
// 密码只在网页里,Selena 不碰。值只作为返回值给插件,不记日志。

import { BrowserWindow, dialog, type Session } from 'electron'
import { hostInDomain, type PluginWebLogin } from '../../shared/plugins'
import { backgroundMode } from '../background'
import { registerSurface, unregisterSurface } from '../web-surfaces'

export interface WebLoginRequest extends PluginWebLogin {
  plugin: string
  /** 清单里的名字。 */
  name: string
  /** 插件停了 ⇒ 关窗。 */
  signal: AbortSignal
}

const TIMEOUT_MS = 10 * 60_000

/** 登录窗口能不能去这个地址。 */
export function loginMayVisit(raw: string, w: Pick<PluginWebLogin, 'url' | 'domain'>): boolean {
  try {
    const u = new URL(raw)
    // 清单只在本机地址上许 http(测试用),那时就只认同一个源。
    if (w.url.startsWith('http:')) return u.origin === new URL(w.url).origin
    return u.protocol === 'https:' && hostInDomain(u.hostname, w.domain)
  } catch {
    return false
  }
}

/** 要的就是这一枚。`cookie.domain` 种在整个域上时带前导点。 */
export function isLoginCookie(c: { name: string; value: string; domain?: string }, w: Pick<PluginWebLogin, 'domain' | 'cookie'>): boolean {
  return c.name === w.cookie && !!c.value && hostInDomain((c.domain ?? '').replace(/^\./, ''), w.domain)
}

let seq = 0

export async function webLogin(req: WebLoginRequest): Promise<string | null> {
  if (req.signal.aborted) return null
  const { response } = await dialog.showMessageBox({
    type: 'question',
    message: `让插件「${req.name}」登录 ${req.domain}?`,
    detail: `会打开 ${new URL(req.url).host} 的登录页。登录后,这个插件会拿到你的登录凭据(cookie ${req.cookie}),能用你的身份访问 ${req.domain} 上认它的服务。\n\n它说的用途:${req.why}`,
    buttons: ['打开登录页', '取消'],
    defaultId: 0,
    cancelId: 1
  })
  if (response !== 0 || req.signal.aborted) return null

  const win = new BrowserWindow({
    width: 960,
    height: 720,
    title: `登录 ${req.domain} · ${req.name}`,
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    show: !backgroundMode(),
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // 没有 `persist:` 前缀 = 只在内存里。号每次换,上一次的 cookie 不会被当成这次登好的。
      partition: `web-login:${req.plugin}:${++seq}`
    }
  })
  const wc = win.webContents
  const ses = wc.session
  const id = wc.id
  registerSurface(id, { profile: { kind: 'browser' }, host: win })
  try {
    return await waitForCookie(win, ses, req)
  } finally {
    unregisterSurface(id)
    if (!win.isDestroyed()) win.destroy()
    await ses.clearStorageData().catch(() => {})
  }
}

function waitForCookie(win: BrowserWindow, ses: Session, req: WebLoginRequest): Promise<string | null> {
  ses.setPermissionRequestHandler((_wc, _permission, done) => done(false))
  ses.setPermissionCheckHandler(() => false)
  ses.on('will-download', (e) => e.preventDefault())
  const guard = (e: { preventDefault(): void; url: string; isMainFrame: boolean }): void => {
    if (e.isMainFrame && !loginMayVisit(e.url, req)) e.preventDefault()
  }
  win.webContents.on('will-navigate', guard)
  win.webContents.on('will-redirect', guard)

  return new Promise((resolve) => {
    const timer = setTimeout(() => finish(null), TIMEOUT_MS)
    const onCookie = (_e: unknown, cookie: { name: string; value: string; domain?: string }, _cause: unknown, removed: boolean): void => {
      if (!removed && isLoginCookie(cookie, req)) finish(cookie.value)
    }
    const giveUp = (): void => finish(null)
    const finish = (v: string | null): void => {
      clearTimeout(timer)
      ses.cookies.removeListener('changed', onCookie)
      req.signal.removeEventListener('abort', giveUp)
      resolve(v)
    }
    ses.cookies.on('changed', onCookie)
    req.signal.addEventListener('abort', giveUp, { once: true })
    win.once('closed', giveUp)
    // 打不开时页面上自己看得见,由用户关窗。
    win.loadURL(req.url).catch(() => {})
  })
}
