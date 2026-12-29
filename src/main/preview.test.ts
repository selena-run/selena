// `isAllowedPreviewUrl` —— 主进程里唯一决定"内嵌预览可以加载什么"的闸(DESIGN §6.4)。
//
// 为什么这份此前是**零测试**、而它又必须有(设计文档 P2-1):预览是一个 WebContentsView,
// 加载的是**不可信内容**(AI 现场生成的站点)。这个函数判松一点,就等于把一个能加载任意 URL 的
// 浏览器视图交出去;而它的失效是安静的 —— 放行了不该放行的东西,界面上什么异常都看不到。
//
// 真建符号链接、真建目录(不桩 fs):`realpathSync` 解符号链接这条正是整个围栏的关键,
// 桩掉就把要测的东西测没了。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, realpathSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { pathToFileURL } from 'url'

// preview.ts 顶层 import 了 electron 的 WebContentsView / session(值导入)。第一个 describe
// 组只测那个纯函数,最后一组要真 `attach()` 一次,所以这里给一份**能记账**的假 electron。
// `finds` / `stops` / `handlers` 是给最后那组 ⌘F 用的账本:findInPage 的**参数**就是那条
// 功能的全部语义(findNext 该不该置位、matchCase 怎么来的),而它是纯参数、没有返回值 ——
// 不记账就只能测"没抛异常"。
// `zoom` / `hist` 是给最后那组手势用的账本,同理:`setZoomFactor` 和 `goBack()` 都是纯副作用
// 调用,不记账就只能测"没抛异常"。
const { made, sessions, finds, stops, handlers, onceHandlers, openHandlers, zoom, hist, execJs, execResult } = vi.hoisted(() => ({
  made: [] as Array<Record<string, unknown>>,
  // `once('destroyed')`(页面自己关掉)和「有没有人在视图上挂 setWindowOpenHandler」的账本 ——
  // 2026-12-16 之前那个 `() => deny` 会盖掉全局路由,这里钉住它不再回来。
  onceHandlers: new Map<string, (...a: unknown[]) => void>(),
  openHandlers: [] as unknown[],
  sessions: new Map<string, { req?: unknown; check?: unknown }>(),
  finds: [] as Array<{ text: string; opts: Record<string, unknown> }>,
  stops: [] as string[],
  handlers: new Map<string, (...a: unknown[]) => void>(),
  zoom: { factor: 1 },
  hist: { canBack: false, canForward: false, went: [] as string[] },
  // ⌘F 过滤模式(2026-09-14)的账本:`executeJavaScript` 是个 Promise,不像 findInPage 那样
  // 纯同步记账就够 —— 每次调用都要真的 resolve 成 `execResult.value` 那份夹具摆好的战果。
  execJs: [] as string[],
  execResult: { value: null as unknown }
}))
vi.mock('electron', () => ({
  WebContentsView: class {
    webContents = {
      id: 1,
      on: (ev: string, fn: (...a: unknown[]) => void): void => {
        handlers.set(ev, fn)
      },
      once: (ev: string, fn: (...a: unknown[]) => void): void => {
        onceHandlers.set(ev, fn)
      },
      close: (): void => {},
      setWindowOpenHandler: (fn: unknown): void => {
        openHandlers.push(fn)
      },
      setVisualZoomLevelLimits: async (): Promise<void> => {},
      loadURL: async (): Promise<void> => {},
      findInPage: (text: string, opts: Record<string, unknown>): void => {
        finds.push({ text, opts })
      },
      stopFindInPage: (action: string): void => {
        stops.push(action)
      },
      executeJavaScript: async (code: string): Promise<unknown> => {
        execJs.push(code)
        return execResult.value
      },
      getZoomFactor: (): number => zoom.factor,
      setZoomFactor: (f: number): void => {
        zoom.factor = f
      },
      navigationHistory: {
        canGoBack: (): boolean => hist.canBack,
        canGoForward: (): boolean => hist.canForward,
        goBack: (): void => {
          hist.went.push('back')
        },
        goForward: (): void => {
          hist.went.push('forward')
        }
      }
    }
    constructor(opts: Record<string, unknown>) {
      made.push(opts)
    }
    setBounds(): void {}
    setVisible(): void {}
  },
  session: {
    fromPartition: (name: string) => {
      const s = sessions.get(name) ?? {}
      sessions.set(name, s)
      return {
        setPermissionRequestHandler: (fn: unknown) => {
          s.req = fn
        },
        setPermissionCheckHandler: (fn: unknown) => {
          s.check = fn
        }
      }
    }
  }
}))

import { isAllowedPreviewUrl, PreviewManager, PREVIEW_PARTITION } from './preview'
import { profileOf } from './web-surfaces'

let root = ''
let outside = ''

beforeEach(() => {
  // realpathSync 两边都要解 —— macOS 上 /var 本身就是 /private/var 的符号链接。
  root = realpathSync(mkdtempSync(join(tmpdir(), 'selena-prev-root-')))
  outside = realpathSync(mkdtempSync(join(tmpdir(), 'selena-prev-out-')))
  writeFileSync(join(root, 'index.html'), '<h1>ok</h1>')
  mkdirSync(join(root, 'sub'), { recursive: true })
  writeFileSync(join(root, 'sub', 'page.html'), 'ok')
  writeFileSync(join(outside, 'secret.txt'), 'SECRET')
})
afterEach(() => {
  for (const d of [root, outside]) rmSync(d, { recursive: true, force: true })
})

const allow = (url: string): boolean => isAllowedPreviewUrl(url, root)

describe('http(s) —— 只放行本机', () => {
  it('放行 localhost / 127.0.0.1 / [::1],端口任意', () => {
    for (const u of [
      'http://localhost:5173/',
      'http://localhost:1/',
      'https://localhost:8443/x?y=1#z',
      'http://127.0.0.1:3000/index.html',
      'http://[::1]:8080/'
    ]) {
      expect(allow(u), u).toBe(true)
    }
  })

  it('拒绝任何外部主机', () => {
    for (const u of [
      'http://example.com/',
      'https://evil.test/',
      'http://192.168.1.9:3000/',
      'http://10.0.0.1/',
      'http://0.0.0.0:3000/'
    ]) {
      expect(allow(u), u).toBe(false)
    }
  })

  it('**拒绝把 localhost 塞进 userinfo / 子域的花招**', () => {
    for (const u of [
      'http://localhost@evil.test/', // userinfo 是 localhost,主机是 evil.test
      'http://localhost.evil.test/', // 子域
      'http://evil.test/?x=localhost',
      'http://evil.test#localhost',
      'http://localhostx/'
    ]) {
      expect(allow(u), u).toBe(false)
    }
  })
})

describe('file:// —— 只放行沙箱内,且按真实路径判', () => {
  it('放行工作区内的文件与子目录', () => {
    expect(allow(pathToFileURL(join(root, 'index.html')).href)).toBe(true)
    expect(allow(pathToFileURL(join(root, 'sub', 'page.html')).href)).toBe(true)
    expect(allow(pathToFileURL(root).href)).toBe(true) // 根自己
  })

  it('拒绝工作区之外的文件', () => {
    expect(allow(pathToFileURL(join(outside, 'secret.txt')).href)).toBe(false)
    expect(allow('file:///etc/passwd')).toBe(false)
  })

  it('**符号链接不能越狱** —— 沙箱内的软链指向外面必须拒(这正是按 realpath 判的理由)', () => {
    const link = join(root, 'escape.txt')
    symlinkSync(join(outside, 'secret.txt'), link)
    // 纯字符串前缀判会放行它(路径确实以 root 开头),realpath 判不会
    expect(allow(pathToFileURL(link).href)).toBe(false)
  })

  it('指向沙箱内的软链照常放行(围栏不是"禁止软链")', () => {
    const link = join(root, 'alias.html')
    symlinkSync(join(root, 'sub', 'page.html'), link)
    expect(allow(pathToFileURL(link).href)).toBe(true)
  })

  it('`..` 爬出去被拒(URL 自己会规范化,realpath 再兜一层)', () => {
    expect(allow(`file://${join(root, '..', 'etc', 'passwd')}`)).toBe(false)
    expect(allow(`file://${root}/../${join(outside, 'secret.txt').slice(1)}`)).toBe(false)
  })

  it('**同前缀的兄弟目录不算沙箱内** —— `/tmp/rootX` 不该被 `/tmp/root` 放行', () => {
    const sibling = `${root}-evil`
    mkdirSync(sibling, { recursive: true })
    writeFileSync(join(sibling, 'x.html'), 'x')
    try {
      expect(allow(pathToFileURL(join(sibling, 'x.html')).href)).toBe(false)
    } finally {
      rmSync(sibling, { recursive: true, force: true })
    }
  })

  it('不存在的文件被拒(realpathSync 抛 → 拒绝),不会崩', () => {
    expect(allow(pathToFileURL(join(root, '并不存在.html')).href)).toBe(false)
  })

  it('URL 编码的路径解得开(中文/空格文件名照常能预览)', () => {
    writeFileSync(join(root, '我的 页面.html'), 'ok')
    expect(allow(pathToFileURL(join(root, '我的 页面.html')).href)).toBe(true)
  })
})

describe('其它协议一律拒', () => {
  it('拒绝 data / javascript / blob / ftp / 自定义协议', () => {
    for (const u of [
      'data:text/html,<script>alert(1)</script>',
      'javascript:alert(1)',
      'blob:http://localhost/abc',
      'ftp://localhost/x',
      'selena-img://i/abc.png',
      'chrome://settings',
      'about:blank'
    ]) {
      expect(allow(u), u).toBe(false)
    }
  })

  it('压根不是 URL 的字符串被拒,不抛', () => {
    for (const u of ['', '   ', 'localhost:3000', '/etc/passwd', 'не url', '\u0000']) {
      expect(() => allow(u)).not.toThrow()
      expect(allow(u), JSON.stringify(u)).toBe(false)
    }
  })
})

// ── 预览视图的会话:**不落盘**(2026-08-27,设计文档 §3.5)───────────────────
//
// 这几条钉的是一条**看不见的**性质:这块视图加载过的东西不许进 `userData/Cache`。
// 为什么它值一组测试:§3.5(A) 之后,远程项目的预览加载的是 `http://127.0.0.1:<转发口>`,
// 管子那头是 VM 里的 dev server —— vite/next 这类东西逐个模块地把**源码**原样发出来(还带
// sourcemap)。视图落在 `defaultSession` 上的话,那些字节会被 Chromium 的 HTTP 缓存抄一份到
// 宿主盘,并且跨重启存活:"代码不落宿主盘"这个把项目搬进 VM 的全部理由当场破掉,而现场
// **一点征兆都没有** —— 页面照常显示。
//
// 变异表(实跑核对):
//   M `partition` 那一行删掉(回到 defaultSession) → 「视图建在专用分区上」红
//   N 分区名前面加 `persist:`                       → 「分区名不带 persist:」红
//   O `hardenPreviewSession()` 那一行删掉           → 「权限全拒」红
describe('预览视图的会话分区', () => {
  const attachOnce = (): void => {
    made.length = 0
    sessions.clear()
    new PreviewManager().attach({ contentView: { addChildView: () => {} } } as never)
  }

  it('★★ 分区名**不带** `persist:` —— 少了这一条就是落盘', () => {
    expect(PREVIEW_PARTITION.startsWith('persist:')).toBe(false)
  })

  it('★ 视图建在这个专用分区上,不是 defaultSession', () => {
    attachOnce()
    expect(made).toHaveLength(1)
    const wp = made[0]['webPreferences'] as Record<string, unknown>
    expect(wp['partition']).toBe(PREVIEW_PARTITION)
    // 顺带钉住那三条老的安全默认值 —— 它们和分区是一组的,谁掉了都没有报错。
    expect(wp['contextIsolation']).toBe(true)
    expect(wp['sandbox']).toBe(true)
    expect(wp['nodeIntegration']).toBe(false)
  })

  it('★ 这个分区的权限**全拒** —— index.ts 挂在 defaultSession 上那两个管不到这里了', () => {
    attachOnce()
    const s = sessions.get(PREVIEW_PARTITION) ?? {}
    expect(typeof s.req, '分区压根没被加固过').toBe('function')
    const req = s.req as (wc: unknown, p: string, cb: (ok: boolean) => void) => void
    let granted: unknown = 'never called'
    req(null, 'media', (ok) => {
      granted = ok
    })
    expect(granted).toBe(false) // 连麦克风都不给:这里渲染的是不受信任的页面
    expect((s.check as () => boolean)()).toBe(false)
  })
})

// ── 弹窗(2026-12-16):视图只登记身份,开窗规则交给 index.ts 那个唯一的处理器 ─────────────
describe('预览视图的弹窗身份', () => {
  const host = (): never => ({ contentView: { addChildView: () => {}, removeChildView: () => {} } }) as never

  it('★ 视图上**不再**挂 setWindowOpenHandler(以前那个 deny 会盖掉全局路由,预览里点外链没反应)', () => {
    openHandlers.length = 0
    new PreviewManager().attach(host())
    expect(openHandlers).toHaveLength(0)
  })

  it('★ attach 之后登记成 preview,destroy 之后摘掉', () => {
    const m = new PreviewManager()
    m.attach(host())
    expect(profileOf(1)).toEqual({ kind: 'preview' })
    m.destroy()
    expect(profileOf(1)).toEqual({ kind: 'ui' })
  })

  it('★ 页面自己 window.close() ⇒ onGone;我们自己 destroy() 那一下 ⇒ 不算', () => {
    const a = new PreviewManager()
    let goneA = 0
    a.onGone = () => void (goneA += 1)
    a.attach(host())
    onceHandlers.get('destroyed')?.()
    expect(goneA).toBe(1)
    expect(profileOf(1)).toEqual({ kind: 'ui' })

    const b = new PreviewManager()
    let goneB = 0
    b.onGone = () => void (goneB += 1)
    b.attach(host())
    b.destroy()
    onceHandlers.get('destroyed')?.()
    expect(goneB).toBe(0)
  })
})

// ── ⌘F 在预览容器里(2026-09-04)─────────────────────────────────────────────────
//
// 这一块的全部语义都在**传给 `findInPage` 的那两个参数**里,而它没有返回值 —— 不记账的话
// 只测得到"没抛异常"。
//
// ⚠️⚠️ Electron 的 `findNext` 是**反着命名的**:`true` = 开新会话,`false` = 同一个词接着走
//    (electron.d.ts FindInPageOptions 原话)。这一节 2026-09-04 的第一版照字面写成了
//    "新词 false / 同词 true",实现也跟着写反,两边互相印证全绿 —— 而真 Chromium 上
//    **打任何词都没有回执**,栏上恒为「没找到」(2026-12-04 用户报"搜不到「头像」")。
//    mock 只核传参,核不出"传参的含义对不对";所以下面断言的真值是拿 Electron 44 真跑定的
//    (BaseWindow + WebContentsView,xvfb):
//      新词 findNext=false → 无回执(avatar / 头像 / 飞书 三个词都是)
//      新词 findNext=true  → 1/1、1/2、1/3;同词再发 findNext=false → 走到 2/2、2/3
//    改这几条断言之前先重跑一遍那个对照,别再按名字猜。
//
// 错掉的表现:
//   · 新词没开新会话 ⇒ 一个回执都没有,栏上「没找到」(上面那次);
//   · 同一个词每次都开新会话 ⇒ 每按一次「下一个」都从头重搜,永远停在第一个命中;
//   · `matchCase` 漂了 ⇒ 分母和对话记录那半边对不上(同一记 ⌘F,两块容器两套大小写规矩)。
//
// 变异表(2026-09-04 逐条实跑核对,六条全被杀;P/Q 的真值 2026-12-04 随语义翻正):
//   P `findNext` 写死 true       → 「同一个词接着往下走」红
//   Q `findNext` 写死 false      → 另外 4 条红(含「换了词就开新会话」)
//   R `matchCase` 写死 false     → 「带一个大写 ⇒ 精确匹配」红
//   S 空串那一支删掉             → 「空串 = 收工 + 回一条 0/0」红
//   T `finalUpdate` 那道闸删掉   → 「只转发 finalUpdate 的那一条」红
//   U `did-navigate` 那条删掉    → 「页面一跳走,findNext 作废」红
describe('⌘F:预览容器里的查找', () => {
  const fresh = (): PreviewManager => {
    finds.length = 0
    stops.length = 0
    handlers.clear()
    const m = new PreviewManager()
    m.attach({ contentView: { addChildView: () => {} } } as never)
    return m
  }

  it('★ 第一次搜一个词:开新会话(Electron 的 findNext = true)', () => {
    fresh().find('hello', true)
    expect(finds).toHaveLength(1)
    expect(finds[0].text).toBe('hello')
    expect(finds[0].opts['findNext']).toBe(true)
    expect(finds[0].opts['forward']).toBe(true)
  })

  it('★ 同一个词再叫一次 = 接着往下走(findNext = false)', () => {
    const m = fresh()
    m.find('hello', true)
    m.find('hello', true)
    expect(finds[1].opts['findNext']).toBe(false)
  })

  it('★ 换了词就开新会话(findNext 回到 true)', () => {
    const m = fresh()
    m.find('hello', true)
    m.find('world', true)
    expect(finds[1].opts['findNext']).toBe(true)
  })

  it('⇧⏎ 往回走:forward 原样传下去', () => {
    const m = fresh()
    m.find('hello', true)
    m.find('hello', false)
    expect(finds[1].opts['forward']).toBe(false)
  })

  // smart case —— 和 isearch / ⌘F 对话那半边同一条规矩(renderer/isearch.ts 的 fold)。
  it('★ 全小写 ⇒ 不分大小写', () => {
    fresh().find('todo', true)
    expect(finds[0].opts['matchCase']).toBe(false)
  })
  it('★ 带一个大写 ⇒ 精确匹配', () => {
    fresh().find('TODO', true)
    expect(finds[0].opts['matchCase']).toBe(true)
  })

  it('★ 空串 = 收工,而且**要回一条 0/0**', () => {
    const m = fresh()
    const got: Array<{ matches: number; ordinal: number }> = []
    m.onFound = (r) => got.push(r)
    m.find('hello', true)
    m.find('', true)
    // 不许再发一次 findInPage(空串喂给 Chromium 是一次无意义的全页扫描)
    expect(finds).toHaveLength(1)
    expect(stops).toEqual(['clearSelection'])
    // 这条 0/0 是必需的:不回的话查找栏上那个 `3/17` 会赖在原地,而页面上一个高亮都没有了。
    expect(got).toEqual([{ matches: 0, ordinal: 0 }])
  })

  it('★ 清空之后重新打同一个词,是**一次新搜索**(findNext 必须是 true)', () => {
    const m = fresh()
    m.find('hello', true)
    m.find('', true) // 全选删掉
    m.find('hello', true)
    expect(finds[1].opts['findNext']).toBe(true)
  })

  it('查询串封顶 80 字(粘一整篇进来不该变成一次全文扫描)', () => {
    fresh().find('x'.repeat(500), true)
    expect(finds[0].text).toHaveLength(80)
  })

  // ── 回执与导航 ───────────────────────────────────────────────────────────────
  it('★ 只转发 finalUpdate 的那一条', () => {
    const m = fresh()
    const got: Array<{ matches: number; ordinal: number }> = []
    m.onFound = (r) => got.push(r)
    const fire = handlers.get('found-in-page')!
    // Chromium 边扫边报,中间那些 matches 是**还在涨的半截数** —— 全转发的话
    // 栏上那个数字会一路乱跳,而最后才停在真值上。
    fire(null, { matches: 3, activeMatchOrdinal: 1, finalUpdate: false })
    fire(null, { matches: 17, activeMatchOrdinal: 3, finalUpdate: true })
    expect(got).toEqual([{ matches: 17, ordinal: 3 }])
  })

  it('★ 页面一跳走,findNext 状态就作废', () => {
    const m = fresh()
    m.find('hello', true)
    handlers.get('did-navigate')!()
    m.find('hello', true)
    // 不清的话:新页面上按「下一个」,Chromium 那边压根没有上一次搜索的游标,
    // 而我们还告诉它"接着走"(findNext=false)—— 表现是第一次按没反应。
    expect(finds[1].opts['findNext']).toBe(true)
  })

  it('还没 attach 时叫 find 不抛(⌘F 可以比页面先到)', () => {
    expect(() => new PreviewManager().find('x', true)).not.toThrow()
    expect(() => new PreviewManager().stopFind()).not.toThrow()
  })
})

// ── ⌘F 的过滤模式(2026-09-14,倒影皮的图标总表比稿页 那类"逐枚过滤"页)──
//
// 这一块全部语义都在"该走哪条路"上:探到 `data-find-item` 就该整条改走 `executeJavaScript`,
// 一次 findInPage 都不许再发(发了的话原生高亮会盖在已经隐藏的卡片下面,表现诡异);
// 没探到就该跟上一节测过的那套原生 findInPage 一个字不差 —— 这一节不重复那些用例。
describe('⌘F:过滤模式(打了 data-find-item 的页)', () => {
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

  const fresh = async (isFilterPage: boolean): Promise<PreviewManager> => {
    finds.length = 0
    stops.length = 0
    execJs.length = 0
    handlers.clear()
    const m = new PreviewManager()
    m.attach({ contentView: { addChildView: () => {} } } as never)
    execResult.value = isFilterPage
    handlers.get('did-finish-load')!()
    await flush()
    return m
  }

  it('★ 探到 data-find-item ⇒ find() 改走 executeJavaScript,一次原生 findInPage 都不发', async () => {
    const m = await fresh(true)
    const got: Array<{ matches: number; ordinal: number }> = []
    m.onFound = (r) => got.push(r)
    execResult.value = { matches: 2, ordinal: 1 }
    m.find('bell', true)
    await flush()
    expect(finds).toHaveLength(0)
    expect(got).toEqual([{ matches: 2, ordinal: 1 }])
    // 脚本里带着查询串和方向,不是随便扔一段死代码
    expect(execJs.at(-1)).toContain('"bell"')
  })

  it('没探到(普通预览页)⇒ 照旧走原生 findInPage,和上一节的行为一样', async () => {
    const m = await fresh(false)
    m.find('hello', true)
    expect(finds).toHaveLength(1)
    expect(finds[0].opts['findNext']).toBe(true)
  })

  it('★ 空串:过滤页也要走 stopFind + 回一条 0/0(和原生那条路同一条规矩)', async () => {
    const m = await fresh(true)
    const got: Array<{ matches: number; ordinal: number }> = []
    m.onFound = (r) => got.push(r)
    m.find('', true)
    expect(got).toEqual([{ matches: 0, ordinal: 0 }])
    // stopFind 里那道"过滤页额外清一遍标记"的脚本也该发出去了
    expect(execJs.some((s) => s.includes('data-find-hidden'))).toBe(true)
  })

  it('★ 页面一跳走,filterMode 复位 —— 新页面按 ⌘F 先走原生那条路,直到重新探完', async () => {
    const m = await fresh(true)
    handlers.get('did-navigate')!()
    m.find('hello', true)
    // 还没等 did-finish-load 探完新页面,不该沿用上一页"是过滤页"的判定
    expect(finds).toHaveLength(1)
  })

  it('探测脚本本身跑挂了(catch)⇒ 当作不是过滤页,不炸', async () => {
    finds.length = 0
    execJs.length = 0
    handlers.clear()
    const m = new PreviewManager()
    m.attach({ contentView: { addChildView: () => {} } } as never)
    execResult.value = Promise.reject(new Error('boom'))
    handlers.get('did-finish-load')!()
    await flush()
    expect(() => m.find('x', true)).not.toThrow()
    expect(finds).toHaveLength(1) // 走了原生那条路,没被 filterMode 卡住
  })
})

// ── 手势(2026-09-09)────────────────────────────────────────────────────────────
// 这块原生视图上的双指轻点 / 横扫。为什么要测:两条都是**纯副作用**调用
// (`setZoomFactor` / `goBack`),而它们的失效是安静的 ——
//   · `containsPoint` 漏筛 `visible`:藏起来那几块 tab 的 bounds 还留着最后一次的值,
//     一次横扫会被一块屏幕上根本没有的视图接走 ⇒ 跳转环那条路再也走不到(界面毫无反应);
//   · `nav()` 退到底了还返回 true:index.ts 那边据此决定"这一下还给不给跳转环",
//     报错了这一下就凭空消失。
// ⓘ 这里直接调方法,不走 `input-event`:那条接线(筛类型 + 去重闸)在 gestures.test.ts 里,
//   而 attachDoubleTap 在非 darwin 上压根不挂(本仓开发机是 Linux),从事件驱不动。
describe('原生预览视图上的手势', () => {
  const fresh = (): PreviewManager => {
    zoom.factor = 1
    hist.canBack = false
    hist.canForward = false
    hist.went.length = 0
    const m = new PreviewManager()
    m.attach({ contentView: { addChildView: () => {} } } as never)
    return m
  }

  /** 显出来一块视图:setVisible 只在**加载过东西**之后才真的显(避免一块空白的原生矩形)。 */
  const shown = (rect: { x: number; y: number; width: number; height: number }): PreviewManager => {
    const m = fresh()
    m.loadURL('http://localhost:5173/')
    m.setBounds(rect)
    m.setVisible(true)
    return m
  }

  it('双指轻点:1 → 1.5 → 1(一档来回)', () => {
    const m = fresh()
    m.toggleZoom()
    expect(zoom.factor).toBe(1.5)
    m.toggleZoom()
    expect(zoom.factor).toBe(1)
  })

  it('捏合把倍率停在 1 附近的零碎值时,轻点是**还原**', () => {
    const m = fresh()
    zoom.factor = 1.07
    m.toggleZoom()
    expect(zoom.factor).toBe(1)
  })

  it('还没 attach 时轻点不抛(手势可以比页面先到)', () => {
    expect(() => new PreviewManager().toggleZoom()).not.toThrow()
    expect(new PreviewManager().nav('back')).toBe(false)
  })

  it('containsPoint:按最后一次 setBounds 的矩形判,右下那条边算在外面', () => {
    const m = shown({ x: 100, y: 50, width: 400, height: 300 })
    expect(m.containsPoint(100, 50)).toBe(true) // 左上角在里面
    expect(m.containsPoint(300, 200)).toBe(true)
    expect(m.containsPoint(500, 200)).toBe(false) // x 到右边界 = 外面
    expect(m.containsPoint(300, 350)).toBe(false)
    expect(m.containsPoint(99, 200)).toBe(false)
  })

  it('★ 看不见的视图一律不算 —— 藏起来的 tab 不许接走横扫', () => {
    const m = shown({ x: 0, y: 0, width: 400, height: 300 })
    expect(m.containsPoint(10, 10)).toBe(true)
    m.setVisible(false)
    // bounds 还留着(没人去清),判据是 visible。
    expect(m.containsPoint(10, 10)).toBe(false)
  })

  it('★ 什么都没加载时"显示"是空操作 ⇒ 也不算命中', () => {
    const m = fresh()
    m.setBounds({ x: 0, y: 0, width: 400, height: 300 })
    m.setVisible(true) // currentUrl 还是 null,真实的 setVisible 是 false
    expect(m.containsPoint(10, 10)).toBe(false)
  })

  it('没 setBounds 过(视图刚建、渲染层还没报矩形上来)→ 不命中', () => {
    const m = fresh()
    m.loadURL('http://localhost:5173/')
    m.setVisible(true)
    expect(m.containsPoint(0, 0)).toBe(false)
  })

  it('bounds 取整 —— 命中判定和真的设进原生视图的那个矩形同一个数', () => {
    const m = shown({ x: 10.4, y: 20.6, width: 100.2, height: 50.5 })
    // 取整后 x=10, y=21, w=100, h=51 ⇒ 右边界 110、下边界 72
    expect(m.containsPoint(10, 21)).toBe(true)
    expect(m.containsPoint(109, 71)).toBe(true)
    expect(m.containsPoint(110, 50)).toBe(false)
  })

  it('横扫:走得动就走一格并返回 true', () => {
    const m = fresh()
    hist.canBack = true
    hist.canForward = true
    expect(m.nav('back')).toBe(true)
    expect(m.nav('forward')).toBe(true)
    expect(hist.went).toEqual(['back', 'forward'])
  })

  it('★ 退到底 / 前进到底就返回 false,而且**不动**历史', () => {
    const m = fresh()
    expect(m.nav('back')).toBe(false)
    expect(m.nav('forward')).toBe(false)
    expect(hist.went).toEqual([])
    // 只能后退时,前进那一下仍旧还给调用方(→ 跳转环)。
    hist.canBack = true
    expect(m.nav('forward')).toBe(false)
    expect(m.nav('back')).toBe(true)
    expect(hist.went).toEqual(['back'])
  })
})
