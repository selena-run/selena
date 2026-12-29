import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { WebSocket } from 'ws'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  parseNodeConfig,
  tokenMatches,
  bearerFromUpgrade,
  listDirWithin,
  sandboxDriver,
  startHarnessNode,
  type HarnessNodeServer,
  type NodeConfig
} from './entry'
// 2026-09-21 起 `isWithinRoot` 住在 root-guard.ts(拆 entry ↔ rpc 那条环)。这一组用例
// 留在本文件里是有意的:它钉的是**会话 cwd 守卫**的语义,而那道守卫的调用点在 entry.ts。
import { isWithinRoot } from './root-guard'
import type { AgentSession, HarnessDriver, SessionConfig, SessionHandlers } from '../driver'
import type { IncomingMessage } from 'node:http'
import type { Harness } from '../../../shared/harness'
import { NODE_RUNTIMES } from './headless-driver'

const GOOD_TOKEN = 'x'.repeat(40) // ≥32,过 parseNodeConfig 的门槛

// ─────────────────────────────────────────────────────────────────────────────
// 纯零件:config 解析 / 定长令牌校验 / bearer 抽取 / cwd 沙箱守卫。
// ─────────────────────────────────────────────────────────────────────────────

describe('parseNodeConfig', () => {
  it('齐全的 env → 归一化配置(cwdRoot 走 resolve)', () => {
    const cfg = parseNodeConfig({
      SELENA_NODE_TOKEN: GOOD_TOKEN,
      SELENA_NODE_HOST: '127.0.0.1',
      SELENA_NODE_PORT: '9001',
      SELENA_NODE_CWD_ROOT: '/workspace',
      SELENA_NODE_INSTANCE_ID: 'abc-123'
    })
    expect(cfg).toEqual({
      token: GOOD_TOKEN,
      host: '127.0.0.1',
      port: 9001,
      cwdRoot: '/workspace',
      instanceId: 'abc-123'
    })
  })

  // 身份牌缺省是空串,**不是**抛错:手工起节点、跑测试时没人要求校验。它是控制面自己发给
  // 自己的比对物,节点在这里没有判断力(见 NodeConfig.instanceId)。
  it('没给身份牌 → 空串(不抛)', () => {
    const cfg = parseNodeConfig({ SELENA_NODE_TOKEN: GOOD_TOKEN, SELENA_NODE_CWD_ROOT: '/workspace' })
    expect(cfg.instanceId).toBe('')
  })

  it('host/port 缺省 → 0.0.0.0 / 8790', () => {
    const cfg = parseNodeConfig({ SELENA_NODE_TOKEN: GOOD_TOKEN, SELENA_NODE_CWD_ROOT: '/workspace' })
    expect(cfg.host).toBe('0.0.0.0')
    expect(cfg.port).toBe(8790)
  })

  it('令牌缺失 / 过短 → 抛', () => {
    expect(() => parseNodeConfig({ SELENA_NODE_CWD_ROOT: '/w' })).toThrow(/SELENA_NODE_TOKEN/)
    expect(() => parseNodeConfig({ SELENA_NODE_TOKEN: 'short', SELENA_NODE_CWD_ROOT: '/w' })).toThrow(/SELENA_NODE_TOKEN/)
  })

  it('端口非法(非整数/越界)→ 抛', () => {
    const base = { SELENA_NODE_TOKEN: GOOD_TOKEN, SELENA_NODE_CWD_ROOT: '/w' }
    expect(() => parseNodeConfig({ ...base, SELENA_NODE_PORT: 'abc' })).toThrow(/SELENA_NODE_PORT/)
    expect(() => parseNodeConfig({ ...base, SELENA_NODE_PORT: '0' })).toThrow(/SELENA_NODE_PORT/)
    expect(() => parseNodeConfig({ ...base, SELENA_NODE_PORT: '70000' })).toThrow(/SELENA_NODE_PORT/)
  })

  it('cwdRoot 缺失 / 非绝对路径 → 抛', () => {
    const base = { SELENA_NODE_TOKEN: GOOD_TOKEN }
    expect(() => parseNodeConfig({ ...base })).toThrow(/SELENA_NODE_CWD_ROOT/)
    expect(() => parseNodeConfig({ ...base, SELENA_NODE_CWD_ROOT: 'relative/dir' })).toThrow(/SELENA_NODE_CWD_ROOT/)
  })
})

describe('tokenMatches(定长比较,长度不等不抛)', () => {
  it('相等 → true', () => expect(tokenMatches(GOOD_TOKEN, GOOD_TOKEN)).toBe(true))
  it('等长不同 → false', () => expect(tokenMatches('a'.repeat(40), 'b'.repeat(40))).toBe(false))
  it('长度不同 → false(不抛)', () => {
    expect(() => tokenMatches('a', 'ab')).not.toThrow()
    expect(tokenMatches('a', 'ab')).toBe(false)
  })
})

describe('bearerFromUpgrade', () => {
  const req = (auth?: string): IncomingMessage => ({ headers: auth === undefined ? {} : { authorization: auth } }) as IncomingMessage
  it('Bearer 头 → 抽出令牌', () => expect(bearerFromUpgrade(req(`Bearer ${GOOD_TOKEN}`))).toBe(GOOD_TOKEN))
  it('无 Authorization → 空串', () => expect(bearerFromUpgrade(req())).toBe(''))
  it('非 Bearer 形式 → 空串', () => expect(bearerFromUpgrade(req(`Basic ${GOOD_TOKEN}`))).toBe(''))
})

describe('isWithinRoot(cwd 沙箱)', () => {
  it('等于 root → true', () => expect(isWithinRoot('/workspace', '/workspace')).toBe(true))
  it('root 下的子目录 → true', () => expect(isWithinRoot('/workspace', '/workspace/proj/a')).toBe(true))
  it('root 之外 → false', () => expect(isWithinRoot('/workspace', '/etc/passwd')).toBe(false))
  it('用 .. 逃逸 → false', () => expect(isWithinRoot('/workspace', '/workspace/../etc')).toBe(false))
  it('同前缀的兄弟目录不算(/workspace vs /workspace-evil)→ false', () =>
    expect(isWithinRoot('/workspace', '/workspace-evil/x')).toBe(false))
})

// ─────────────────────────────────────────────────────────────────────────────
// listDirWithin —— 远程目录浏览的那一页(H4i)。**真建目录、真读磁盘**:要验的就是
// 文件系统层面的性质(点目录、排序、越界、上一级),桩掉 fs 等于什么都没测。
// ─────────────────────────────────────────────────────────────────────────────

describe('listDirWithin(远程目录浏览)', () => {
  let root = ''
  beforeEach(() => {
    // realpathSync:macOS 的 tmpdir 是 /var → /private/var 的符号链接,而 listDirWithin
    // 内部走 resolve(不解链)。不先解一次的话,回包里的 root 和这里的期望值对不上。
    root = realpathSync(mkdtempSync(join(tmpdir(), 'selena-lsdir-')))
    mkdirSync(join(root, 'beta'))
    mkdirSync(join(root, 'alpha'))
    mkdirSync(join(root, '.hidden'))
    mkdirSync(join(root, 'alpha', 'deep'))
    writeFileSync(join(root, 'notes.txt'), 'x')
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('不带 dir → 从根那一页开始,parent 为 null', () => {
    const page = listDirWithin(root)
    expect(page).not.toBeNull()
    expect(page!.root).toBe(root)
    expect(page!.dir).toBe(root)
    // ★ 根的 parent **必须**是 null(不是 dirname(root))—— 否则界面上那颗「上一级」是可点的,
    //   点下去越界、被 isWithinRoot 拒成 404,人看到的是"一颗点了没反应的按钮"。
    expect(page!.parent).toBeNull()
  })

  it('只给子目录名、跳过点开头的、按名字排序;文件不列', () => {
    const page = listDirWithin(root)
    expect(page!.dirs).toEqual(['alpha', 'beta'])
    expect(page!.truncated).toBe(false)
  })

  it('进一层 → parent 指回上一级,root 不变', () => {
    const page = listDirWithin(root, join(root, 'alpha'))
    expect(page!.dir).toBe(join(root, 'alpha'))
    expect(page!.parent).toBe(root)
    expect(page!.root).toBe(root)
    expect(page!.dirs).toEqual(['deep'])
  })

  it('根之外 / 用 .. 逃逸 → null(天花板就是沙箱根)', () => {
    expect(listDirWithin(root, '/etc')).toBeNull()
    expect(listDirWithin(root, join(root, '..'))).toBeNull()
  })

  it('相对路径当没给(回落到根)—— 不许拿进程 cwd 去解', () => {
    expect(listDirWithin(root, 'alpha')!.dir).toBe(root)
  })

  it('目录不存在 / 指到一个文件 → null(对调用方是同一件事:问不出来)', () => {
    expect(listDirWithin(root, join(root, 'nope'))).toBeNull()
    expect(listDirWithin(root, join(root, 'notes.txt'))).toBeNull()
  })

  it('超过条数上限 → 截断且 truncated 为 true(不说 = 让人以为"它不在")', () => {
    const many = realpathSync(mkdtempSync(join(tmpdir(), 'selena-lsmany-')))
    try {
      for (let i = 0; i < 505; i++) mkdirSync(join(many, `d${String(i).padStart(4, '0')}`))
      const page = listDirWithin(many)
      expect(page!.dirs).toHaveLength(500)
      expect(page!.truncated).toBe(true)
      expect(page!.dirs[0]).toBe('d0000')
    } finally {
      rmSync(many, { recursive: true, force: true })
    }
  })
})

// 假 driver / 假 session:整组集成测都靠它,完全不碰 colima。
function makeFakeSession(): AgentSession {
  return {
    send: () => {},
    interrupt: async () => {},
    setModel: async () => {},
    setEffort: async () => {},
    setMode: async () => {},
    sessionId: () => null,
    currentEffort: () => undefined,
    currentUltra: () => false,
    getUsage: async () => null,
    supportedModels: async () => null,
    rawLog: () => [],
    rewind: async () => ({}) as never,
    rewindPreview: async () => ({}) as never,
    fork: async () => ({}) as never,
    end: () => {}
  }
}

function makeFakeDriver(onCreate?: (c: SessionConfig) => void): HarnessDriver {
  const harness: Harness = { id: 'colima', name: 'colima', runtime: 'claude-code', location: 'remote' }
  return {
    harness,
    capabilities: () => ({}) as never,
    createSession: (config: SessionConfig, _handlers: SessionHandlers) => {
      onCreate?.(config)
      return makeFakeSession()
    }
  }
}

describe('sandboxDriver', () => {
  it('cwd 在根内 → 透传到 inner.createSession', () => {
    let seen: SessionConfig | null = null
    const guarded = sandboxDriver(makeFakeDriver((c) => (seen = c)), '/workspace')
    guarded.createSession({ cwd: '/workspace/proj', runId: 'r' }, {} as SessionHandlers)
    expect(seen).not.toBeNull()
  })

  it('cwd 越界 → 抛,不触达 inner', () => {
    let created = false
    const guarded = sandboxDriver(makeFakeDriver(() => (created = true)), '/workspace')
    expect(() => guarded.createSession({ cwd: '/etc', runId: 'r' }, {} as SessionHandlers)).toThrow(/越出沙箱根/)
    expect(created).toBe(false)
  })

  it('capabilities / harness 原样透传', () => {
    const inner = makeFakeDriver()
    const guarded = sandboxDriver(inner, '/workspace')
    expect(guarded.harness).toBe(inner.harness)
    expect(guarded.capabilities()).toEqual({})
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 端到端:真起 http/ws 服务,真 ws 客户端,过一遍鉴权 + JSON 分帧 + 接到 serve 桥。
// 全程本地(127.0.0.1),不需要 colima。
// ─────────────────────────────────────────────────────────────────────────────

describe('startHarnessNode · 端到端 ws', () => {
  let running: HarnessNodeServer | null = null
  const clients: WebSocket[] = []

  afterEach(async () => {
    for (const c of clients.splice(0)) {
      try {
        c.terminate()
      } catch {
        /* ignore */
      }
    }
    if (running) {
      await running.close()
      running = null
    }
  })

  // cwdRoot 可覆盖:`/ls` 那几条要一个**真实存在**的根(它真读磁盘),其余用不存在的
  // '/workspace' 反而更严 —— 那样任何"顺手 stat 一下"的退化都会当场露出来。
  const start = async (onCreate?: (c: SessionConfig) => void, cwdRoot = '/workspace'): Promise<number> => {
    const cfg: NodeConfig = { token: GOOD_TOKEN, host: '127.0.0.1', port: 0, cwdRoot, instanceId: 'inst-test' }
    const srv = startHarnessNode(cfg, makeFakeDriver(onCreate))
    running = srv
    // listen 是异步的:要等 'listening' 事件后 address() 才有端口。
    await new Promise<void>((res) => {
      if (srv.server.listening) res()
      else srv.server.once('listening', () => res())
    })
    return (srv.server.address() as AddressInfo).port
  }

  const connect = (port: number, token: string): WebSocket => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Authorization: `Bearer ${token}` } })
    clients.push(ws)
    return ws
  }

  it('对令牌 → 连上;create 进桥 → 收到 state;interrupt → 收到 result(按 cid)', async () => {
    let created: SessionConfig | null = null
    const port = await start((c) => (created = c))
    const ws = connect(port, GOOD_TOKEN)
    const msgs: Array<Record<string, unknown>> = []
    ws.on('message', (d) => msgs.push(JSON.parse(String(d))))
    await new Promise<void>((res, rej) => {
      ws.on('open', () => res())
      ws.on('error', rej)
    })

    ws.send(JSON.stringify({ t: 'create', config: { cwd: '/workspace/proj', runId: 'tab-1' } }))
    await vi.waitFor(() => {
      if (!msgs.some((m) => m.t === 'state')) throw new Error('no state yet')
    })
    expect(created).not.toBeNull()

    ws.send(JSON.stringify({ t: 'interrupt', runId: 'tab-1', cid: 'c9' }))
    await vi.waitFor(() => {
      if (!msgs.some((m) => m.t === 'result' && m.cid === 'c9')) throw new Error('no result yet')
    })
    const result = msgs.find((m) => m.t === 'result' && m.cid === 'c9')
    expect(result).toMatchObject({ ok: true })
  })

  it('错令牌 → 升级被拒(401),连不上', async () => {
    const port = await start()
    const ws = connect(port, 'wrong-token-but-long-enough-to-look-real')
    const outcome = await new Promise<'open' | 'rejected'>((res) => {
      ws.on('open', () => res('open'))
      ws.on('error', () => res('rejected'))
      ws.on('unexpected-response', () => res('rejected'))
    })
    expect(outcome).toBe('rejected')
  })

  it('cwd 越界的 create → fatal 回控制面(桥 catch 了沙箱守卫的抛)', async () => {
    const port = await start()
    const ws = connect(port, GOOD_TOKEN)
    const msgs: Array<Record<string, unknown>> = []
    ws.on('message', (d) => msgs.push(JSON.parse(String(d))))
    await new Promise<void>((res, rej) => {
      ws.on('open', () => res())
      ws.on('error', rej)
    })

    ws.send(JSON.stringify({ t: 'create', config: { cwd: '/etc', runId: 'tab-2' } }))
    await vi.waitFor(() => {
      if (!msgs.some((m) => m.t === 'fatal')) throw new Error('no fatal yet')
    })
    const fatal = msgs.find((m) => m.t === 'fatal')
    expect(fatal).toMatchObject({ runId: 'tab-2' })
    expect(String(fatal?.error)).toContain('越出沙箱根')
  })

  // ★ `cwdRoot` 不是可有可无的装饰:控制面把项目搬到这台 harness 上时,**只能**从这里知道
  //   沙箱根的绝对路径(启动命令里那个 `"$HOME"/…` 是远端 shell 展开的)。少了它,切引擎就
  //   只能猜 VM 的家目录,或者把一个 mac 路径原样派过去、换回一句「会话 cwd 越出沙箱根」。
  it('/health → 200,且带上沙箱根(控制面唯一的来源)', async () => {
    const port = await start()
    const res = await fetch(`http://127.0.0.1:${port}/health`)
    expect(res.status).toBe(200)
    // ★ `instanceId` 也必须在:控制面靠它分辨「应答的是不是我刚起的那个进程」。少了这一格,
    //   一个占着端口的孤儿旧节点会被当成就绪 —— 真机上发生过,见 NodeConfig.instanceId。
    // `runtimes` 报的就是分发表;它和引擎描述表对不对得上由 headless-driver.test.ts 钉。
    expect(await res.json()).toEqual({ ok: true, cwdRoot: '/workspace', instanceId: 'inst-test', runtimes: NODE_RUNTIMES })
  })

  // ── /ls:远程目录浏览的 HTTP 面(H4i)────────────────────────────────────────
  //
  // ★ 为什么它是 HTTP 而不是一条 ControlMsg:那套协议每条消息都以「哪段会话」为前提
  //   (transport.ts 不变式 ②:除 create 外每条带 runId)。把一次**节点级**的目录读塞进去,
  //   就得为它发明一个假 runId —— 那是在破不变式,而不是在复用通道。
  //
  // ★ 为什么 `/ls` 要令牌而 `/health` 不要:`/health` 只回一个早就写在启动命令里的常量;
  //   `/ls` 读的是**远端文件系统内容**。隧道只对宿主回环可达是真的,但「宿主上任何进程都能
  //   翻 VM 的目录树」这个字不签。
  describe('/ls', () => {
    let root = ''
    beforeEach(() => {
      root = realpathSync(mkdtempSync(join(tmpdir(), 'selena-lsapi-')))
      mkdirSync(join(root, 'proj'))
    })
    afterEach(() => {
      rmSync(root, { recursive: true, force: true })
    })

    const ls = (port: number, q = '', token: string | null = GOOD_TOKEN) =>
      fetch(`http://127.0.0.1:${port}/ls${q}`, token ? { headers: { authorization: `Bearer ${token}` } } : {})

    it('对令牌 + 不带 dir → 200,回沙箱根那一页', async () => {
      const port = await start(undefined, root)
      const res = await ls(port)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true, root, dir: root, parent: null, dirs: ['proj'], truncated: false })
    })

    it('带 dir(root 之内)→ 200,回那一页', async () => {
      const port = await start(undefined, root)
      const res = await ls(port, `?dir=${encodeURIComponent(join(root, 'proj'))}`)
      expect(await res.json()).toMatchObject({ ok: true, dir: join(root, 'proj'), parent: root })
    })

    it('无令牌 / 错令牌 → 401(且不泄露目录树)', async () => {
      const port = await start(undefined, root)
      expect((await ls(port, '', null)).status).toBe(401)
      expect((await ls(port, '', 'w'.repeat(40))).status).toBe(401)
    })

    it('越界 / 不存在 → 404 + {ok:false}(两者对调用方是同一件事)', async () => {
      const port = await start(undefined, root)
      const out = await ls(port, '?dir=%2Fetc')
      expect(out.status).toBe(404)
      expect(await out.json()).toEqual({ ok: false })
      expect((await ls(port, `?dir=${encodeURIComponent(join(root, 'nope'))}`)).status).toBe(404)
    })

    it('别的路径仍是 404(没有顺手开出第三个口子)', async () => {
      const port = await start(undefined, root)
      expect((await fetch(`http://127.0.0.1:${port}/whatever`)).status).toBe(404)
    })
  })

  // ── /file:预览字节(§3.5(B))────────────────────────────────────────────────
  //
  // 闸门与 Range 语义在 file-route.test.ts;这里只钉**挂接**:令牌照 /ls 那套、沙箱根用
  // config.cwdRoot(不是随便哪个目录)、以及那枚标记头确实穿过了这一层。
  describe('/file', () => {
    let root = ''
    beforeEach(() => {
      root = realpathSync(mkdtempSync(join(tmpdir(), 'selena-fileapi-')))
      mkdirSync(join(root, 'proj'))
      writeFileSync(join(root, 'proj', 'a.txt'), 'hello')
    })
    afterEach(() => {
      rmSync(root, { recursive: true, force: true })
    })

    const file = (port: number, projRoot: string, rel: string, token: string | null = GOOD_TOKEN) =>
      fetch(
        `http://127.0.0.1:${port}/file?root=${encodeURIComponent(projRoot)}&path=${encodeURIComponent(rel)}`,
        token ? { headers: { authorization: `Bearer ${token}` } } : {}
      )

    it('对令牌 → 200 + 字节 + 标记头', async () => {
      const port = await start(undefined, root)
      const res = await file(port, join(root, 'proj'), 'a.txt')
      expect(res.status).toBe(200)
      expect(res.headers.get('x-selena-file')).toBe('1')
      expect(await res.text()).toBe('hello')
    })

    // ★ 和 /ls 同一句理由:它读的是远端文件系统的**内容**,「隧道只对宿主回环可达」不够。
    //   而且这条比 /ls 更值钱 —— /ls 只回目录名,这条回的是文件正文。
    it('无令牌 / 错令牌 → 401,且一个字节都不发', async () => {
      const port = await start(undefined, root)
      const anon = await file(port, join(root, 'proj'), 'a.txt', null)
      expect(anon.status).toBe(401)
      expect(await anon.text()).toBe('')
      expect((await file(port, join(root, 'proj'), 'a.txt', 'w'.repeat(40))).status).toBe(401)
    })

    // 沙箱根来自 config.cwdRoot:换句话说,一个合法令牌也翻不出 named volume。
    it('root 越出沙箱根 → 404(带标记头:是「没有」,不是「节点太旧」)', async () => {
      const port = await start(undefined, root)
      const res = await file(port, '/etc', 'passwd')
      expect(res.status).toBe(404)
      expect(res.headers.get('x-selena-file')).toBe('1')
    })
  })
})
