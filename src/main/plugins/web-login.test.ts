import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const made: FakeWindow[] = []
class FakeWindow extends EventEmitter {
  cookies = new EventEmitter()
  session = Object.assign(new EventEmitter(), {
    cookies: this.cookies,
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    clearStorageData: vi.fn(async () => {})
  })
  webContents = Object.assign(new EventEmitter(), { id: made.length + 1, session: this.session })
  destroyed = false
  loadURL = vi.fn(async (_u: string) => {})
  constructor(readonly opts: { show: boolean; webPreferences: { partition: string } }) {
    super()
    made.push(this)
  }
  isDestroyed = (): boolean => this.destroyed
  destroy(): void {
    this.destroyed = true
  }
  set(name: string, value: string, domain: string, removed = false): void {
    this.cookies.emit('changed', {}, { name, value, domain }, 'explicit', removed)
  }
}
const showMessageBox = vi.hoisted(() => vi.fn(async (_o: { detail: string }) => ({ response: 0 })))
vi.mock('electron', () => ({
  BrowserWindow: function (o: never) {
    return new FakeWindow(o)
  },
  dialog: { showMessageBox }
}))
import { profileOf } from '../web-surfaces'
import { loginMayVisit, webLogin } from './web-login'

const base = { plugin: 'p', name: '发布', url: 'https://sso.example.com/login', domain: 'example.com', cookie: 'tok', why: '查进度' }
const start = async (signal = new AbortController().signal): Promise<{ w: FakeWindow; done: Promise<string | null> }> => {
  const n = made.length
  const done = webLogin({ ...base, signal })
  await vi.waitFor(() => expect(made.length).toBe(n + 1))
  return { w: made[n]!, done }
}

beforeEach(() => showMessageBox.mockClear())

describe('web.login 的窗口', () => {
  it('先问用户,不同意就不开窗', async () => {
    showMessageBox.mockResolvedValueOnce({ response: 1 })
    const n = made.length
    expect(await webLogin({ ...base, signal: new AbortController().signal })).toBeNull()
    expect(made.length).toBe(n)
    const { detail } = showMessageBox.mock.calls[0]![0]
    for (const s of ['sso.example.com', 'tok', '查进度']) expect(detail).toContain(s)
  })

  it('★ 只取点名的那一枚:别的名字、别的域、被删掉的、空的都不算;取到就关窗清空', async () => {
    const { w, done } = await start()
    expect(profileOf(w.webContents.id)).toEqual({ kind: 'browser' })
    let got: string | null | undefined
    void done.then((v) => (got = v))
    w.set('other', 'x', '.example.com')
    w.set('tok', 'x', '.evil.com')
    w.set('tok', 'x', '.example.com', true)
    w.set('tok', '', '.example.com')
    await Promise.resolve()
    expect(got).toBeUndefined()
    w.set('tok', 'Bearer%20abc', '.example.com')
    expect(await done).toBe('Bearer%20abc')
    expect(w.destroyed).toBe(true)
    expect(w.session.clearStorageData).toHaveBeenCalled()
    expect(profileOf(w.webContents.id).kind).not.toBe('browser')
  })

  it('用户关窗、插件停了都回 null;分区不落盘、每次都新', async () => {
    const a = await start()
    a.w.emit('closed')
    expect(await a.done).toBeNull()
    const ac = new AbortController()
    const b = await start(ac.signal)
    ac.abort()
    expect(await b.done).toBeNull()
    expect(b.w.destroyed).toBe(true)
    const parts = [a.w, b.w].map((x) => x.opts.webPreferences.partition)
    expect(new Set(parts).size).toBe(2)
    for (const p of parts) expect(p).not.toMatch(/^persist:/)
  })

  it('导航和跳转都只许停在那个域里', async () => {
    for (const ok of ['https://sso.example.com/a', 'https://example.com/']) expect(loginMayVisit(ok, base)).toBe(true)
    for (const no of ['http://sso.example.com/', 'https://example.com.evil.net/', 'https://notexample.com/', 'file:///etc/passwd', '乱写']) expect(loginMayVisit(no, base)).toBe(false)
    const { w, done } = await start()
    for (const ev of ['will-navigate', 'will-redirect']) {
      const go = (url: string, isMainFrame = true): number => {
        const preventDefault = vi.fn()
        w.webContents.emit(ev, { preventDefault, url, isMainFrame })
        return preventDefault.mock.calls.length
      }
      expect([go('https://evil.test/'), go('https://example.com/ok'), go('https://cdn.test/frame', false)]).toEqual([1, 0, 0])
    }
    w.emit('closed')
    await done
  })
})
