// 预览 IPC 在**远程项目**上的后备闸。(§8.2 / H7,2026-08-27 按 设计文档 §3.5 改判)
//
// 这一份测的是:项目根在执行节点上时,那三条走 `file://` 的 handler 一律不办;而
// `preview:open-url` **按端口**放行 —— 只认我们此刻给这台机器开着的那条转发口。
//
// ★ 为什么要专门测、而且要把 `isAllowedPreviewUrl` 桩成恒 true:
//   现实里那三条大多会被那道 realpath 校验顺手挡住 —— 节点上的 `/home/selena/work/foo`
//   在 mac 上根本不存在。**但那是巧合,不是设计**。只要这台 mac 上恰好有一个同名目录,
//   `preview:load-latest` 就会把 mac 上的 html 端到面板里;而 `preview:open-url` 连这个
//   巧合都不需要 —— 它校的是"是不是 localhost",节点里的 dev server 在 5173、mac 上另一个
//   项目也在 5173,你就会对着完全无关的一页找 bug。
//
//   所以这里把那道校验放行,只留下远程那一道。它红了,说明闸没了;
//   而线上那次失效不会有任何报错 —— 只会是一页看起来正常、其实来自另一台机器的东西。
//
// ★ `open-url` 那一档为什么**不能**照抄"远程一律拒":那正是 P3 收尾时漏掉的一跳。§3.5(A)
//   的整条链是"嗅到 VM 里的 5173 → 起 `ssh -N -L 60890:127.0.0.1:5173` → 把 `run:url` 改写成
//   `127.0.0.1:60890` → 渲染层开预览 tab 并 openUrl"。最后这一跳被一律拒掉的话,链子前面
//   四步全都白做,表现是**一个永远空白的预览 tab**,而且是单向 IPC —— 一句错话都不会有。

import { describe, it, expect, vi, beforeEach } from 'vitest'

/** 注册进来的 `ipcMain.handle` / `ipcMain.on` 回调。 */
const handlers = new Map<string, (...a: unknown[]) => unknown>()
vi.mock('electron', () => ({
  ipcMain: {
    handle: (ch: string, fn: (...a: unknown[]) => unknown) => handlers.set(ch, fn),
    on: (ch: string, fn: (...a: unknown[]) => unknown) => handlers.set(ch, fn)
  }
}))

/** 哪些项目此刻算"绑在远程节点上"。用例往里塞。 */
const { remote } = vi.hoisted(() => ({ remote: new Set<string>() }))
vi.mock('./projects', () => ({
  // 每个项目都有目录 —— 本机的和远程的都有,区别只在下一句。
  dirForRequest: (pid: unknown) => (typeof pid === 'string' ? `/dirs/${pid}` : null),
  remoteHarnessForPath: (abs: string) => (remote.has(abs.replace('/dirs/', '')) ? bound : null),
  // B9 之后多出来的两个出口。`isRemoteProjectPath` 是**闸**用途(只问是不是远程),
  // 语义上等于原来的 `remoteHarnessForPath(...) != null` —— 这个桩就照这条等价写。
  isRemoteProjectPath: (abs: string) => remote.has(abs.replace('/dirs/', '')),
  harnessForRequest: (pid: unknown) => (typeof pid === 'string' && remote.has(pid) ? bound : 'local')
}))
/** 远程项目绑的是哪条引擎记录。 */
let bound = 'colima'

// `colima` 和 `colima-codex` 是同一台 VM 上的两条记录,`colima-2` 是另一台。
const vm = (profile: string): unknown => ({ location: 'remote', transport: { kind: 'colima', profile, localPort: 60790 } })
const nodes: Record<string, unknown> = { colima: vm('default'), 'colima-codex': vm('default'), 'colima-2': vm('two') }
vi.mock('./harness-store', () => ({ harnessRecord: (id: string) => nodes[id], listHarnessRecords: () => [] }))

// ★ 恒 true:见文件头。这一道被放行之后,唯一挡着的就是远程判定本身。
vi.mock('./preview', () => ({ isAllowedPreviewUrl: () => true }))

/**
 * 此刻活着的转发:mac 这头的口 → 通向哪台机器(机器键)。用例往里塞。
 * `portOfLocalUrl` 用**真的**那一个 —— 它就是这道闸的取端口那一半,桩掉等于只测了半道闸。
 */
const { forwards } = vi.hoisted(() => ({ forwards: new Map<number, string>() }))
vi.mock('./harness/node-forward', async (orig) => ({
  ...(await orig<typeof import('./harness/node-forward')>()),
  forwardedVmOf: (port: number) => forwards.get(port) ?? null
}))
vi.mock('./latest-html', () => ({
  findLatestHtml: () => ({ path: '/dirs/p1/dist/index.html', rel: 'dist/index.html' }),
  listRecentHtml: () => [{ rel: 'a.html', mtimeMs: 1 }, { rel: 'b.html', mtimeMs: 2 }]
}))

const { registerPreviewHandlers } = await import('./preview-ipc')

/** 这一轮 registry 上发生的调用。**它必须是空的** —— 那才叫"没办"。 */
let loaded: Array<{ id: string; url: string; retries?: number }> = []
const ev = { sender: { id: 7 } }

beforeEach(() => {
  handlers.clear()
  remote.clear()
  bound = 'colima'
  forwards.clear()
  loaded = []
  const registry = {
    loadURL: (id: string, url: string, retries?: number) => loaded.push({ id, url, retries }),
    activate: () => {},
    close: () => {},
    reload: () => {}
  }
  registerPreviewHandlers({
    previews: new Map([[7, registry]])
  } as unknown as Parameters<typeof registerPreviewHandlers>[0])
})

const call = (ch: string, ...args: unknown[]): unknown => handlers.get(ch)?.(ev, ...args)

describe('远程项目:三条走 file:// 的 handler 一律不办', () => {
  beforeEach(() => {
    remote.add('p1')
  })

  it('preview:load-latest → null,而且**没有**把 mac 上那个同名目录里的 html 端上来', async () => {
    expect(await call('preview:load-latest', 'v1', 'p1')).toBeNull()
    expect(loaded).toEqual([])
  })

  it('preview:list-html → 空表(不是那两个本机文件)', async () => {
    expect(await call('preview:list-html', 'p1', 8)).toEqual([])
  })

  it('preview:load-file → null', async () => {
    expect(await call('preview:load-file', 'v1', 'dist/index.html', 'p1')).toBeNull()
    expect(loaded).toEqual([])
  })

})

// ── `preview:open-url` 那一档:远程项目上按**端口**放行 ─────────────────────────────────
//
// 变异表(每一条都单独验过,改回后全绿):
//   J 远程分支整条去掉(回到"localhost 就放行")     → 「没转发过的口不放行」红
//   K 远程分支写回"一律 return"                      → 「转发口放行」红(= P3 那个空白 tab)
//   L 「那条转发通向的机器 === 项目所在的机器」松成 `!== null` → 「转发口是别台机器的不放行」红
//   M 拿引擎 id 比而不是拿机器比                      → 「同机换了引擎照样放行」红
describe('★ 远程项目的 preview:open-url —— 只认这台机器的转发口', () => {
  beforeEach(() => {
    remote.add('p1') // p1 绑在 'colima' 上(见上面 projects 的桩)
  })

  it('没转发过的口不放行:localhost:5173 指的是**这台 mac** 的 5173', () => {
    // 上面那三条在现实里多半会被 realpath 挡住(节点路径在 mac 上不存在),而这条校的只是
    // "是不是 localhost" —— mac 上另一个项目正好也占着 5173 的话,加载出来的是**另一台机器**
    // 的页面,而且毫无征兆。
    call('preview:open-url', 'v1', 'http://localhost:5173/', 'p1', 3)
    expect(loaded).toEqual([])
  })

  it('★ 转发口放行 —— 这是 §3.5(A) 那条链的最后一跳', () => {
    forwards.set(60890, 'colima:default')
    call('preview:open-url', 'v1', 'http://127.0.0.1:60890/app/', 'p1', 10)
    // path 原样带着:dev server 打印的常常是 `…/app/`,砍掉就加载到错的页面。
    expect(loaded).toEqual([{ id: 'v1', url: 'http://127.0.0.1:60890/app/', retries: 10 }])
  })

  it('★ 同一台 VM 上换了引擎:dev server 没动,那条转发照样放行', () => {
    forwards.set(60890, 'colima:default')
    bound = 'colima-codex'
    call('preview:open-url', 'v1', 'http://127.0.0.1:60890/', 'p1', 3)
    expect(loaded.map((l) => l.id)).toEqual(['v1'])
  })

  it('★ 转发口是**别台**机器的 → 不放行', () => {
    // 同一台 mac 上可以同时开着两台机器的转发。只问"这个口是不是我们开的"会串到另一台 VM 的
    // dev server 上去 —— 症状和"看错机器"一模一样,只是换了台机器。
    forwards.set(60891, 'colima:two')
    call('preview:open-url', 'v1', 'http://127.0.0.1:60891/', 'p1', 3)
    expect(loaded).toEqual([])
  })

  it('转发口停掉之后就不再放行(簿记是唯一判据,不是号段)', () => {
    forwards.set(60890, 'colima:default')
    call('preview:open-url', 'v1', 'http://127.0.0.1:60890/', 'p1', 3)
    forwards.delete(60890) // `Forward.stop()` / ssh 退出时发生的事
    call('preview:open-url', 'v2', 'http://127.0.0.1:60890/', 'p1', 3)
    expect(loaded.map((l) => l.id)).toEqual(['v1'])
  })

  it('没有端口的地址(http://localhost/)不放行', () => {
    // 80 口不可能是转发口;`portOfLocalUrl` 对这种回 null,闸必须当作"不认识"。
    forwards.set(80, 'colima:default')
    call('preview:open-url', 'v1', 'http://localhost/', 'p1', 3)
    expect(loaded).toEqual([])
  })
})

describe('本机项目照旧 —— 闸的判据是"在不在远程",不是"预览这件事有没有风险"', () => {
  it('load-latest 正常端上来,报的是相对路径', async () => {
    expect(await call('preview:load-latest', 'v1', 'p2')).toEqual({ name: 'dist/index.html' })
    expect(loaded).toHaveLength(1)
    expect(loaded[0].url).toContain('dist/index.html')
  })

  it('list-html 照常列', async () => {
    expect(await call('preview:list-html', 'p2', 8)).toEqual([
      { rel: 'a.html', mtimeMs: 1 },
      { rel: 'b.html', mtimeMs: 2 }
    ])
  })

  it('load-file 照常加载', async () => {
    expect(await call('preview:load-file', 'v1', 'a.html', 'p2')).toEqual({ name: 'a.html' })
    expect(loaded).toHaveLength(1)
  })

  it('open-url 照常加载,重试次数被压在 20 以内', async () => {
    call('preview:open-url', 'v1', 'http://localhost:5173/', 'p2', 1e9)
    expect(loaded).toEqual([{ id: 'v1', url: 'http://localhost:5173/', retries: 20 }])
  })
})

describe('一个远程项目不影响同一窗口里的本机项目', () => {
  it('p1 远程 / p2 本机 —— 各按各的来', async () => {
    remote.add('p1')
    expect(await call('preview:load-latest', 'v1', 'p1')).toBeNull()
    expect(await call('preview:load-latest', 'v2', 'p2')).not.toBeNull()
    expect(loaded.map((l) => l.id)).toEqual(['v2'])
  })
})
