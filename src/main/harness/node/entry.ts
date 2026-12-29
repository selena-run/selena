// ─────────────────────────────────────────────────────────────────────────────
// entry —— colima 执行节点的**进程入口**。纯 Node、零 electron。
// ─────────────────────────────────────────────────────────────────────────────
//
// 职责链:读 env 配置 → 起 http/ws 服务 → 用共享令牌(定长比较)鉴权控制面的 ws 升级 →
// 每条连接接一个 `serveHarnessNode(driver, transport)`(见 serve.ts)。它是 serve.ts(桥)
// 之上的**网络壳**:桥不认识 socket,壳负责把「一条 ws 连接」翻成「桥要的 handle/dispose + send」。
//
// ── 三个刻意的取舍(和手机 phone-server.ts 不同,别照搬)──────────────────────────
//  1. **单一共享令牌,不是多设备 hashes/pepper。** 控制面 ↔ 节点是「一个可信控制面连一个节点」,
//     不是「N 台手机连一个中枢」。所以令牌是一枚经 env 注入的共享密钥,控制面(它是 Node ws 客户端、
//     **能**设请求头)用 `Authorization: Bearer <token>` 出示;不需要手机端那套 subprotocol 藏令牌的
//     把戏(那是给改不了请求头的浏览器用的)。校验用 `timingSafeEqual` + 长度守卫(长度不等会抛)。
//  2. **首切 http 明文,不上 TLS。** 依据:colima 把 VM 暴露给宿主是**宿主本地回环端口转发**(vsock/SSH
//     隧道),流量 host↔VM 不过网络 —— 和手机那条要穿 ZeroTier 的链路本质不同。⚠️ 一旦节点被暴露到
//     宿主回环之外(比如直接监听公网口),必须补 TLS(照抄 phone-cert.ts)。这条假设写死在这里当护栏。
//  3. **cwd 沙箱守卫在这一层兜底。** 每段会话的 `config.cwd` 必须落在 `SELENA_NODE_CWD_ROOT`
//     (named volume 挂载点,如 /workspace)之内 —— 纵深防御,防一条构造出来的 create 把会话开到卷外。
//
// ── 关于「直接运行」的引导 ─────────────────────────────────────────────────────────
// 本文件**不含**顶层 `require.main === module` 自动起服务块 —— 那一段对 CJS/ESM 打包格式敏感,
// 而「代码怎么打进 VM、以什么格式跑」是 H4d/H4e 的活。这里只导出 `runHarnessNode(env)`(把零件
// 串起来起服务并返回句柄)+ 各纯零件;H4d 落地时再加一行与所选打包格式相符的 bootstrap shim。
// 好处:本文件此刻就能完整 typecheck + 单测,不被打包格式的未决项卡住。

import { createServer, type IncomingMessage, type Server } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { WebSocketServer } from 'ws'
import { isWithinRoot } from './root-guard'
import { serveHarnessNode } from './serve'
import { createHeadlessDriver, NODE_RUNTIMES } from './headless-driver'
import { serveNodeFile } from './file-route'
import { handleNodeRpc, stopAllNodeWatches } from './rpc'
import type { HarnessDirListing } from '../../../shared/harness'
import type { AgentSession, HarnessDriver, SessionConfig, SessionHandlers } from '../driver'

/**
 * ws 单帧上限(字节)。图走 base64(几百 KB)、raw-log 快照至多 ~2.4MB。
 *
 * **8 → 16 MiB(2026-09-03)**:技能文件的内容现在按 `skills-blobs` 帧过来
 * (transport.ts;base64 比原始字节大 33%),单份技能允许到 8 MiB 原始 ≈ 11.2 MiB base64。
 * 8 MiB 的老上限会让这种帧被 ws 层直接拒掉 —— 而那是**传输层**的拒绝:应用层收不到任何东西,
 * 表现是"技能莫名其妙少了文件",查起来比报个错难得多。16 MiB 给单块留够余量,仍然有界。
 */
const MAX_PAYLOAD = 16 * 1024 * 1024

/** 一页最多回多少个子目录。超了截断并**说出来**(HarnessDirListing.truncated)。 */
const MAX_DIR_ENTRIES = 500

// ── 配置 ────────────────────────────────────────────────────────────────────────

/** 节点进程的运行配置,全部来自 env。 */
export interface NodeConfig {
  /** 控制面 ↔ 节点的共享令牌(≥32 字符)。控制面以 `Authorization: Bearer` 出示。 */
  token: string
  /** 监听地址。VM 内默认 0.0.0.0(靠 colima 端口转发只对宿主可达)。 */
  host: string
  /** 监听端口。 */
  port: number
  /** 沙箱根:会话 cwd 必须落在它之内(named volume 挂载点,绝对路径)。 */
  cwdRoot: string
  /**
   * 这次启动的身份牌:控制面 spawn 前随机生成、经 env 传进来,`/health` 原样回出去。
   *
   * ★ 它存在的唯一理由是让控制面能回答「8790 上应答的,是不是我刚起的那个进程」。
   * `cwdRoot` 回答不了 —— 同一台 harness 的每个实例它都一模一样。
   *
   * 最容易走到的那条路(**推演,尚未在真机上观察到**):mac 的 8790 还被上一条没死透的 ssh
   * 占着(崩溃重启、`stopColimaNode` 后 SIGTERM 还在路上)⇒ 新 ssh 因 `ExitOnForwardFailure=yes`
   * 立刻退,可 `pollHealth` 打的 `127.0.0.1:8790` 走的是**旧那条**隧道 ⇒ 200、`cwdRoot` 还一模一样
   * ⇒ 控制面认为"就绪了",实际连的是旧节点、跑的是**旧代码**,且看不出任何异常。
   * (harness-degrade.ts 那句「最坏的失效不是起不来,是起在了别的地方」的又一种形状。)
   *
   * 空串 = 没人要求校验(手工起节点、跑单测)。控制面永远会传。
   */
  instanceId: string
}

/** 从 env 读并**严格校验**节点配置。任何缺失/非法都抛清晰错误 —— 宁可起不来,不带病运行。 */
export function parseNodeConfig(env: NodeJS.ProcessEnv): NodeConfig {
  const token = (env.SELENA_NODE_TOKEN ?? '').trim()
  if (token.length < 32) {
    throw new Error('SELENA_NODE_TOKEN 缺失或过短(需 ≥32 字符的共享密钥)。')
  }
  const host = (env.SELENA_NODE_HOST ?? '0.0.0.0').trim() || '0.0.0.0'
  const portRaw = (env.SELENA_NODE_PORT ?? '8790').trim()
  const port = Number(portRaw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`SELENA_NODE_PORT 非法:「${portRaw}」(应为 1..65535 的整数)。`)
  }
  const cwdRootRaw = (env.SELENA_NODE_CWD_ROOT ?? '').trim()
  if (!cwdRootRaw || !isAbsolute(cwdRootRaw)) {
    throw new Error('SELENA_NODE_CWD_ROOT 缺失或非绝对路径(应为 named volume 挂载点,如 /workspace)。')
  }
  // 身份牌不校验格式:它是控制面自己发的、只跟自己比对,节点在这里没有判断力也不需要有。
  const instanceId = (env.SELENA_NODE_INSTANCE_ID ?? '').trim()
  return { token, host, port, cwdRoot: resolve(cwdRootRaw), instanceId }
}

// ── 鉴权(定长比较,单一共享令牌)──────────────────────────────────────────────────

/** 定长比较:长度不等直接假 —— `timingSafeEqual` 长度不同会**抛**,不能让它抛(同 phone-auth 的纪律)。 */
export function tokenMatches(presented: string, expected: string): boolean {
  const a = Buffer.from(presented, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

/** 从请求里抽 `Authorization: Bearer <token>` 的令牌;没有则空串。(ws 升级和 `/ls` 用同一份。) */
export function bearerFromUpgrade(req: IncomingMessage): string {
  const auth = String(req.headers['authorization'] ?? '')
  return auth.startsWith('Bearer ') ? auth.slice(7) : ''
}

// ── cwd 沙箱守卫 ──────────────────────────────────────────────────────────────────
//
// 判据本身(`isWithinRoot`)2026-09-21 搬去了 `./root-guard` —— rpc.ts 也要用它,留在这儿
// 就得让 rpc.ts 反向 import 本文件,那是一条环。**别搬回来。**

/**
 * 列一个目录里的**子目录**,天花板是 `root`(纯函数意义上的纯:只读盘,不改任何东西)。
 *
 * 认不出就回 `null`(→ HTTP 404),四种情形合成一种:越界、不存在、不是目录、读不动(权限)。
 * 刻意**不细分**:细分就是在告诉网络那头「这个路径存在但你没权限」,而调用方拿这四种的反应完全
 * 一样(退回上一级/退回根)。
 *
 * 两条只影响「好不好用」的取舍:
 *  · **跳过点开头的目录**(.git/.claude/node_modules 那类里的 .bin …)。没人拿 `.git` 当项目根;
 *    列出来只是让人多翻几屏。要浏览隐藏目录的话把路径直接输进去仍然通(`dir` 参数不禁点号)。
 *  · **排序在这一侧做**(localeCompare 无关 locale 的那半:纯 name 比较)。UI 不必再排一遍,
 *    两侧排法不一致时也不会出现「翻页顺序变了」这种小疯。
 */
export function listDirWithin(root: string, dirRaw?: string): HarnessDirListing | null {
  const r = resolve(root)
  const dir = dirRaw && isAbsolute(dirRaw) ? resolve(dirRaw) : r
  if (!isWithinRoot(r, dir)) return null
  let names: string[]
  try {
    const entries = readdirSync(dir, { withFileTypes: true })
    names = entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  } catch {
    return null // 不存在 / 不是目录 / 读不动 —— 对调用方是同一件事
  }
  const truncated = names.length > MAX_DIR_ENTRIES
  return {
    root: r,
    dir,
    // 根就是天花板:到了根就没有「上一级」。⚠️ 不能只判 `dirname(dir) !== dir`
    // (那只在 `/` 才为真),否则从根还能再往上走一级、然后被 isWithinRoot 拒掉 —— 一个点了没反应的按钮。
    parent: dir === r ? null : dirname(dir),
    dirs: truncated ? names.slice(0, MAX_DIR_ENTRIES) : names,
    truncated
  }
}

/**
 * 给一个 driver 套上 cwd 沙箱守卫:createSession 前先验 `config.cwd ∈ cwdRoot`,越界即抛
 * (serve.ts 会 catch 成 fatal 回控制面)。capabilities/harness 原样透传。纵深防御,不替代引擎自身的沙箱。
 */
export function sandboxDriver(inner: HarnessDriver, cwdRoot: string): HarnessDriver {
  return {
    harness: inner.harness,
    capabilities: () => inner.capabilities(),
    createSession(config: SessionConfig, handlers: SessionHandlers): AgentSession {
      if (!isWithinRoot(cwdRoot, config.cwd)) {
        throw new Error(`会话 cwd 越出沙箱根:${config.cwd} ∉ ${cwdRoot}`)
      }
      return inner.createSession(config, handlers)
    }
  }
}

// ── 服务 ────────────────────────────────────────────────────────────────────────

/** startHarnessNode 的句柄:关掉服务(先关 wss 再关 http)。 */
export interface HarnessNodeServer {
  /** 底层 http server(测试拿它读实际监听端口)。 */
  server: Server
  close: () => Promise<void>
}

/**
 * 起节点服务:http(/health 免鉴权 + /ls 要令牌)+ ws(/ws,令牌鉴权后每条连接接一个 serveHarnessNode)。
 * `driver` 被注入(真实部署传收窄的 headless driver,测试传假 driver)—— 内部自动套上 cwd 沙箱守卫。
 */
export function startHarnessNode(config: NodeConfig, driver: HarnessDriver): HarnessNodeServer {
  const guarded = sandboxDriver(driver, config.cwdRoot)

  const server = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0]
    // /health 与 /ls 走 http(前者是隧道健康检查、后者是目录浏览);真流量全在 /ws 升级。
    if (path === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      // ★ 带上沙箱根 —— 控制面**只能从这里**知道它的绝对路径。启动命令里写的是
      //   `"$HOME"/selena-node/work`,由**远端** shell 展开;mac 上无从复现(VM 用户名、家目录
      //   长什么样都不该由控制面猜),同「动态 ssh 端口:永不自己解析」那一条纪律。
      //   控制面把项目搬到这台 harness 上时要把 dir 落进这个根里 —— 拿不到就宁可不改绑定,
      //   否则会得到一句只有远端才看得懂的「会话 cwd 越出沙箱根」。
      // ★ 还带上这次启动的身份牌(见 NodeConfig.instanceId):控制面靠它分辨「应答的是不是
      //   我刚起的那个进程」。cwdRoot 分辨不了 —— 同一台 harness 的每个实例都是同一个值。
      // `runtimes` = 这份节点代码跑得了哪几种引擎(CLI 装没装是另一回事,问 `engine.status`)。旧节点没有这一格,
      // 控制面当它只会 Claude Code,派 Codex 过去之前就拦下来。
      res.end(JSON.stringify({ ok: true, cwdRoot: config.cwdRoot, instanceId: config.instanceId, runtimes: NODE_RUNTIMES }))
      return
    }
    // 目录浏览(H4i):控制面替人挑一个**这台机器上**的目录当项目根。
    //
    // ★ 和 /health 不同,这条**要令牌**。/health 只暴露一个早已写在启动命令里的常量(沙箱根),
    //   而这条读的是远端文件系统的内容 —— 隧道虽只对宿主回环可达,但「宿主上任何一个进程都能
    //   翻 VM 的目录树」不是我们想签的字。用同一枚共享令牌 + 同一套定长比较,和 /ws 一致。
    if (path === '/ls') {
      if (!tokenMatches(bearerFromUpgrade(req), config.token)) {
        res.writeHead(401)
        res.end()
        return
      }
      // 相对 base 只为解析 query,'http://x' 不会被访问。dir 缺省 = 沙箱根(第一页)。
      const want = new URL(req.url ?? '/ls', 'http://x').searchParams.get('dir') ?? undefined
      const listing = listDirWithin(config.cwdRoot, want)
      if (!listing) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, ...listing }))
      return
    }
    // 预览字节(§3.5(B)):`selena-preview://` 的 handler 和手机那条 `/preview/<票>/…` 都打到这里。
    //
    // ★ 鉴权同 /ls,一字不差的理由(读的是远端文件系统的内容)。
    // ★ 为什么不并进 /rpc:那条是 JSON 进 JSON 出、字节要 base64 且整份进内存两次,而这条要送
    //   pdf/mp4 并且**支持 Range**(<video> 的拖动就是 206)。细节见 file-route.ts 顶注。
    if (path === '/file') {
      if (!tokenMatches(bearerFromUpgrade(req), config.token)) {
        res.writeHead(401)
        res.end()
        return
      }
      serveNodeFile(config.cwdRoot, req, res)
      return
    }
    // 节点级 fs / git RPC(H7):控制面的「代码 / Git」两个面板对**远程项目**的全部动作都走这条。
    //
    // ★ 为什么不并进 /ws:那上面每条消息都以「哪段会话」为前提,而这里全是节点级的一次性问答
    //   (「把这个目录列一下」和任何一段对话都没关系)。理由与协议见 main/harness-fs.ts 顶注。
    // ★ 鉴权同 /ls(同一枚共享令牌、同一套定长比较)—— 这条比 /ls 更狠:它能**写**盘。
    if (path === '/rpc') {
      if (req.method !== 'POST') {
        res.writeHead(405)
        res.end()
        return
      }
      if (!tokenMatches(bearerFromUpgrade(req), config.token)) {
        res.writeHead(401)
        res.end()
        return
      }
      // body 有上限:没有它,一条构造出来的 content-length 就能把 VM 的内存吃光。超了直接
      // 掐连接(destroy 而不是 end)—— 继续读下去等于替对方把攻击做完。
      const chunks: Buffer[] = []
      let size = 0
      let aborted = false
      req.on('data', (c: Buffer) => {
        if (aborted) return
        size += c.length
        if (size > MAX_PAYLOAD) {
          aborted = true
          res.writeHead(413, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, reason: 'RPC 请求体超过上限' }))
          req.destroy()
          return
        }
        chunks.push(c)
      })
      req.on('end', () => {
        if (aborted) return
        let parsed: unknown
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, reason: 'RPC 请求不是合法 JSON' }))
          return
        }
        // handleNodeRpc **不抛**(它自己兜了底),所以这里只有 200 一种出口:
        // 「这条没干成」由回包里的 ok:false 说,不靠 HTTP 状态码 —— 后者分不清
        // 「越界被拒」和「隧道半路断了」。
        void handleNodeRpc(parsed, config.cwdRoot).then((out) => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify(out))
        })
      })
      return
    }
    res.writeHead(404)
    res.end()
  })

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false })

  // 鉴权在 upgrade 里做完再 handleUpgrade —— 没过就连 WebSocket 对象都不创建(同 phone-server 的纪律)。
  server.on('upgrade', (req, socket, head) => {
    const deny = (code: number, reason: string): void => {
      socket.write(`HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\n\r\n`)
      socket.destroy()
    }
    if ((req.url ?? '').split('?')[0] !== '/ws') return deny(404, 'Not Found')
    if (!tokenMatches(bearerFromUpgrade(req), config.token)) return deny(401, 'Unauthorized')

    wss.handleUpgrade(req, socket, head, (ws) => {
      const node = serveHarnessNode(guarded, {
        send: (msg) => {
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg))
        }
      })
      ws.on('message', (data) => {
        let parsed: unknown
        try {
          parsed = JSON.parse(String(data))
        } catch {
          return // 垃圾帧丢弃(桥内还会再 coerce 一道)
        }
        node.handle(parsed)
      })
      // 连接断开:拆掉桥(解挂所有挂起权限/提问 fail-closed、end 所有会话)。
      ws.on('close', () => node.dispose())
      ws.on('error', () => node.dispose())
    })
  })

  server.listen(config.port, config.host)
  return {
    server,
    close: () =>
      new Promise<void>((resolve) => {
        // watcher 先收:它们是 inotify 句柄,不主动关的话在测试里会跨用例串台、
        // 在真机上会随「关了又开」一路涨。
        stopAllNodeWatches()
        wss.close()
        server.close(() => resolve())
      })
  }
}

/**
 * 便捷入口:从 env 读配置 + 造 headless driver + 起服务。真实部署里 H4d 的 bootstrap shim 调它。
 * `driverFactory` 可注入(测试用假 driver);缺省用 createHeadlessDriver(H4e 现场把接缝换成真 driver)。
 */
export function runHarnessNode(
  env: NodeJS.ProcessEnv,
  driverFactory: () => HarnessDriver = () => createHeadlessDriver()
): HarnessNodeServer {
  const config = parseNodeConfig(env)
  return startHarnessNode(config, driverFactory())
}
