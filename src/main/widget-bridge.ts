// ─────────────────────────────────────────────────────────────────────────────
// 通知中心小组件的落点 —— 127.0.0.1 上的一个极小 HTTP 服务。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 协议、端口、为什么不是 App Group、为什么没有令牌 —— 全部写在 shared/widget.ts 的文件头,
// 那是两边(TS / Swift)共用的那份约定,别在这里再讲一遍。
//
// 这个文件只做三件事:
//   ① 把 `GET /today` / `POST /act` 接到已有的 tasks 引擎上(**一行写盘逻辑都不新增**);
//   ② 清单一变就让系统重画小组件;
//   ③ 端口被占了就往下挪一个,全占了就安静地不启动(见 `startWidgetBridge` 的注释)。
//
// ── 为什么要 ② 那一下 ────────────────────────────────────────────────────────
// WidgetKit 的 timeline 是**小组件自己**按计划来取的,一天就那么几十次预算 —— 你在 app 里
// 点了「开始计时」,小组件可能半小时后才知道。`WidgetCenter.reloadAllTimelines()` 是唯一
// 能从外面推一下的 API,而它只能从 Swift 调,所以要 spawn 一个几十行的小 CLI(`widget-poke`,
// 见 macos/widget-poke)。没编出来那支 CLI 的时候这里是静默 no-op:小组件仍然能用,只是
// 更新靠系统自己的节奏。
//
// ── 依赖全靠注入,这里刻意不 import electron / ./tasks ────────────────────────
// 和 phone-server.ts 同一个理由,而且是同一类代码:门口那两道判定("必须带自定义头"
// "带了 Origin 一律拒")**看着对和真的对差得很远**,只有真发一个请求才知道。注入之后
// widget-bridge.test.ts 里就能真起一个服务再去打它,不用 mock 半个 Electron。
//
// ── 不做的事 ─────────────────────────────────────────────────────────────────
// 不做长连接 / SSE:沙盒小组件的进程是系统按需拉起、随时杀掉的,挂长连接没有意义。
// 不做 HTTPS:回环上的自签证书只会换来小组件那边一堆 ATS 例外配置,换不来任何东西。

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import type { TasksSnapshot } from '../shared/tasks'
import { WIDGET_BRIDGE_HEADER, WIDGET_BRIDGE_PORTS, type WidgetActionResult, type WidgetPayload } from '../shared/widget'
import { buildWidgetPayload, parseWidgetAction } from './widget-view'

/** 请求体上限。三种动作最长也就几十字节,给 4KB 已经是慷慨了。 */
const MAX_BODY = 4096

/** 清单变化 → 推小组件 的合并窗口。一次 clockIn 会连发两条增量广播(关上一条 + 开这一条),
 *  不合并就是两次 spawn。250ms 足够把一串连续操作收成一次。 */
const POKE_DEBOUNCE_MS = 250

export interface WidgetBridgeDeps {
  snapshot: () => TasksSnapshot
  /** 下面三个都是 main/tasks.ts 的原样转发 —— 失败一律回 null,这里据此翻成 reason。 */
  clockIn: (taskId: string) => unknown | null
  clockOut: () => unknown | null
  complete: (taskId: string) => unknown | null
  /** main/tasks.ts 的 `onTasksChanged`,回退订函数。 */
  onChanged: (fn: () => void) => () => void
  /** 推一下让系统重画。不给就用默认的 spawn widget-poke。 */
  poke?: () => void
  /** 端口顺序。**测试必须自己给一份错开的** —— 写死端口会让并发两轮测试互撞,
   *  而 vitest 会把整个文件报成 skipped(phone-server.test.ts 那条注释踩过的坑)。 */
  ports?: readonly number[]
  now?: () => Date
}

export interface WidgetBridgeHandle {
  port: number
  close: () => void
}

let current: WidgetBridgeHandle | null = null
/** `undefined` = 还没找过;`null` = 找过了,没有。 */
let pokeBin: string | null | undefined

function sendJson(res: ServerResponse, code: number, body: unknown): void {
  const buf = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(buf.length),
    // 通知中心那边不该缓存,而且我们本来就每次现算。
    'cache-control': 'no-store'
  })
  res.end(buf)
}

/**
 * 门口那两道 —— 理由见 shared/widget.ts 文件头「没有令牌」。
 *
 * ⚠️ `Origin` 那条不是多余的:`X-Selena-Widget` 这个自定义头会让浏览器先打 preflight,
 * 而我们对 OPTIONS 一律 405 ⇒ 网页那条路在浏览器侧就断了。但**别只靠浏览器守规矩** ——
 * 真带着 Origin 打进来的一定不是我们的小组件,直接拒。
 */
export function gateOk(req: Pick<IncomingMessage, 'headers'>): boolean {
  if (req.headers['origin'] !== undefined) return false
  return req.headers[WIDGET_BRIDGE_HEADER] === '1'
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) {
        // 超限就别再收了。`destroy` 之后 'end' 不会来,所以这里直接 resolve。
        req.destroy()
        resolve(null)
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        resolve(null)
      }
    })
    req.on('error', () => resolve(null))
  })
}

// ── 让系统重画小组件 ─────────────────────────────────────────────────────────

/**
 * 找 `widget-poke`。打包后它在 Resources 下;开发时在 `.selena-out/widget-poke`
 * (scripts/build-widget.sh 的落点)。找不到回 null 并**只说一次** —— 没编它的时候这条路
 * 每次清单变化都会走到,别刷屏。
 */
function resolvePoke(): string | null {
  if (pokeBin !== undefined) return pokeBin
  const candidates = [
    process.resourcesPath ? join(process.resourcesPath, 'widget-poke') : '',
    join(process.cwd(), '.selena-out', 'widget-poke')
  ]
  pokeBin = candidates.find((p) => p && existsSync(p)) ?? null
  if (!pokeBin) console.log('[widget] widget-poke 不在,小组件只能按系统自己的节奏刷新')
  return pokeBin
}

function defaultPoke(): void {
  const bin = resolvePoke()
  if (!bin) return
  try {
    const child = spawn(bin, [], { stdio: 'ignore' })
    child.on('error', (err) => console.log('[widget] poke 失败', err.message))
    // 这活儿几十毫秒就完,但绝不该拖住主进程退出。
    child.unref()
  } catch (err) {
    console.log('[widget] poke spawn 抛了', err)
  }
}

// ── 起 / 停 ──────────────────────────────────────────────────────────────────

/**
 * 起服务,端口按 `deps.ports`(默认 `WIDGET_BRIDGE_PORTS`)依次试。成功回 handle,
 * 全占了回 null。
 *
 * 全被占了就安静地退:最常见的占用者就是**另一个 Selena 实例**(装好的那份和 dev 那份
 * 同时开着是常态),那种时候先起来的
 * 那个已经在服务小组件了,后起的这个再喊一嗓子错误只是噪声。真要查:
 * `lsof -nP -iTCP:45217 -sTCP:LISTEN`。
 */
export function startWidgetBridge(deps: WidgetBridgeDeps): Promise<WidgetBridgeHandle | null> {
  const ports = deps.ports ?? WIDGET_BRIDGE_PORTS
  const now = deps.now ?? ((): Date => new Date())
  const poke = deps.poke ?? defaultPoke

  const payload = (): WidgetPayload => buildWidgetPayload(deps.snapshot(), now())

  /** 动作 → 已有引擎。结果里一律带上执行后的新快照(省掉小组件再问一次)。 */
  const applyAction = (raw: unknown): WidgetActionResult => {
    const action = parseWidgetAction(raw)
    if (!action) return { ok: false, reason: 'bad-action', payload: payload() }
    switch (action.kind) {
      case 'clock-in': {
        const ok = deps.clockIn(action.taskId) !== null
        return { ok, ...(ok ? {} : { reason: 'not-found' as const }), payload: payload() }
      }
      case 'clock-out': {
        const ok = deps.clockOut() !== null
        return { ok, ...(ok ? {} : { reason: 'no-clock' as const }), payload: payload() }
      }
      case 'complete': {
        const ok = deps.complete(action.taskId) !== null
        return { ok, ...(ok ? {} : { reason: 'not-found' as const }), payload: payload() }
      }
    }
  }

  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    // 只看路径,查询串一律不认 —— 这个接口没有任何东西该由 URL 参数决定。
    const path = (req.url ?? '').split('?')[0]
    if (!gateOk(req)) {
      sendJson(res, 403, { ok: false })
      return
    }
    if (req.method === 'GET' && path === '/today') {
      sendJson(res, 200, payload())
      return
    }
    if (req.method === 'POST' && path === '/act') {
      void readBody(req).then((body) => {
        if (res.writableEnded) return // 超限那条路已经 destroy 掉了
        try {
          sendJson(res, 200, applyAction(body))
        } catch (err) {
          console.error('[widget] act failed', err)
          sendJson(res, 500, { ok: false })
        }
      })
      return
    }
    sendJson(res, 405, { ok: false })
  }

  return new Promise((resolve) => {
    let i = 0
    let timer: NodeJS.Timeout | null = null
    const server: Server = createServer(handle)

    const schedulePoke = (): void => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        poke()
      }, POKE_DEBOUNCE_MS)
      timer.unref?.()
    }

    server.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE' && i < ports.length - 1) {
        server.listen(ports[++i], '127.0.0.1')
        return
      }
      console.log('[widget] 回环服务没起来,小组件这一趟不可用:', err.message)
      server.close()
      resolve(null)
    })

    server.on('listening', () => {
      const unsubscribe = deps.onChanged(schedulePoke)
      const h: WidgetBridgeHandle = {
        port: ports[i] as number,
        close: () => {
          unsubscribe()
          if (timer) clearTimeout(timer)
          timer = null
          server.close()
          if (current === h) current = null
        }
      }
      current = h
      console.log(`[widget] 回环服务在 127.0.0.1:${h.port}`)
      // 起来的这一下也推一次:app 重启后小组件手里那份可能是上一次会话的。
      schedulePoke()
      resolve(h)
    })

    server.listen(ports[i], '127.0.0.1')
  })
}

export function stopWidgetBridge(): void {
  current?.close()
  current = null
}

/** 端口(还没起来 → null)。给探针 / 排查用。 */
export function widgetBridgePort(): number | null {
  return current?.port ?? null
}
