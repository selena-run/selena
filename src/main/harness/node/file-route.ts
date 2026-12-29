// ─────────────────────────────────────────────────────────────────────────────
// 节点侧的 `GET /file` —— 「把这台机器上的一个文件的**字节**发回来」。  (§3.5(B) / P4)
// ─────────────────────────────────────────────────────────────────────────────
//
// entry.ts 那个 http 服务上的第四条路。前三条是 `/health`(免鉴权)、`/ls`(令牌)、
// `/rpc`(令牌,JSON 进 JSON 出)。这条**要令牌**,理由和 `/ls` 那段 ★ 一字不差:
// 它读的是远端文件系统的内容,「隧道只对宿主回环可达」不足以当授权。
//
// ── 为什么不并进 /rpc ────────────────────────────────────────────────────────
// /rpc 是 JSON 进 JSON 出,字节得 base64(涨 33%)且**必须整份进内存两次**(节点侧一份
// Buffer、控制面侧再 JSON.parse 一份)。预览要送的是 pdf / mp4 —— 一个 200MB 的录屏走
// /rpc 等于让 VM 和 mac 各吃 ~270MB 堆。这条路是**流式**的,而且支持 `Range`:
// `<video>` 的拖动就是靠 206,少了它 Chromium 只会给一个不能 seek 的播放器。
//
// ── 闸门 ────────────────────────────────────────────────────────────────────
// 和 /rpc 的 fs.read 用**同一对**函数(`rootWithin` + `relInRoot`,从 root-guard.ts 导出),
// 再由 fs-core 的 `safeResolve(rel, true, root)` 关第二道 —— **realpath 在文件真所在的
// 那台机器上做**,这正是 §8.2 / H7 那条硬纪律(`preview-tickets.ts:Ticket.root` 上写着
// 同一句)。控制面那边(html-preview.ts 的 handler)对远程分支只做词法包含判断,因为
// mac 上根本 realpath 不了一条 VM 里的路径 —— 真正的闸永远是这一侧这道。
//
// ── 参数形状:`?root=<绝对>&path=<相对>` ──────────────────────────────────────
// ⚠️ 与 设计文档 §3.5(B) 里写的单个 `?path=<相对路径>` 有出入,这是有意的:
//   ① 单参数版隐含「相对于 cwdRoot」,那要再写第三道闸(键在 cwdRoot 上),而闸门写两遍
//      改一处不改另一处的失效是静默的;
//   ② 两个消费者手上本来就同时握着 root 和 rel —— 桌面 handler 从 `allowedRoots` 拿,
//      手机端从 `ticketTarget()` 拿 —— 没有谁需要先把它拼成 cwdRoot 相对路径再拆回来。
//
// ── `x-selena-file: 1` 这枚标记头(常量在 main/harness-fs.ts)────────────────
// **每一个** /file 响应都带(200/206/404/416)。用途只有一个:让控制面分得清
//   「404 带标记」= 新节点,文件真没了;
//   「404 不带标记」= 老节点,它压根不认识 /file(entry.ts 末尾那个兜底 404)。
// 少了它这两种情况在 wire 上一模一样,用户看到的会是「文件不存在」而真相是「节点太旧,
// 去 harness 面板重启一下」—— 一句把人引向错误方向的提示比没有提示更贵。
// 不用给 /health 加 `routes: ['file']` 之类的能力位:那条路在就绪判定的关键路径上
// (readHealthBody → pollHealth → NodeState → startNode),为一个只在出错时才读的信号
// 去动它,风险全在平时。

import { createReadStream, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { safeResolve } from '../../fs-core'
import { mimeFor } from '../../../shared/preview-mime'
import { FILE_ROUTE_MARK } from '../../harness-fs'
import { relInRoot, rootWithin } from './root-guard'

/**
 * (root, path) → 这台机器上可以读的绝对路径,或 null(形状不对 / 越界 / 不存在)。
 *
 * 三道:`rootWithin`(root 必须绝对、realpath 后仍在沙箱根内)、`relInRoot`(path 必须
 * 相对 —— 绝对路径会被 fs-core 交给不认沙箱根的 `resolveExternalFile`,见 rpc.ts 顶注
 * 「关于绝对路径」)、`safeResolve(..., true, ...)`(realpath 后仍在 root 内,且存在)。
 */
export function resolveFileWithin(cwdRoot: string, rootRaw: unknown, pathRaw: unknown): string | null {
  const root = rootWithin(cwdRoot, rootRaw)
  if (root === null) return null
  const rel = relInRoot(pathRaw)
  if (rel === null) return null
  const abs = safeResolve(rel, true, root)
  if (!abs) return null
  try {
    if (!statSync(abs).isFile()) return null // 目录不给列,也不自动找 index.html(同 html-preview)
  } catch {
    return null
  }
  return abs
}

/** 一段确定的字节区间(闭区间,和 `content-range` 一致)。 */
export interface ByteRange {
  start: number
  end: number
}

/**
 * `Range:` 头 → 区间 / 'unsatisfiable'(→ 416) / null(→ 当没这个头,发 200 整份)。
 *
 * 只认**单段** bytes。多段(`bytes=0-9,20-29`)返回 null:multipart/byteranges 得自己拼
 * boundary,而没有任何浏览器会对 <video>/<embed> 发多段请求 —— 为它写一份拼装代码是纯
 * 负债。RFC 7233 也明说:range 头解析不了就当它不存在(200),这比 400 稳。
 *
 * 三种形状:`bytes=A-B`、`bytes=A-`、`bytes=-N`(最后 N 字节)。
 * 416 只留给「语法对但要不到」:A ≥ size、`-0`、以及 size 为 0 的空文件。
 */
export function parseRangeHeader(raw: string | undefined, size: number): ByteRange | 'unsatisfiable' | null {
  if (!raw) return null
  const m = /^bytes=(.*)$/i.exec(raw.trim())
  if (!m) return null
  const spec = m[1].trim()
  if (spec.includes(',')) return null // 多段:见上
  const dash = spec.indexOf('-')
  if (dash < 0) return null
  const lhs = spec.slice(0, dash).trim()
  const rhs = spec.slice(dash + 1).trim()
  const digits = /^\d+$/

  if (lhs === '') {
    // 后缀式 `-N`:要最后 N 字节。
    if (!digits.test(rhs)) return null
    const n = Number(rhs)
    if (n === 0 || size === 0) return 'unsatisfiable' // `-0` 语法合法但要不到东西
    return { start: Math.max(0, size - n), end: size - 1 }
  }
  if (!digits.test(lhs)) return null
  const start = Number(lhs)
  if (rhs !== '' && !digits.test(rhs)) return null
  // ⚠️ end 先不夹到 size-1 再比:`bytes=5-3` 是**语法非法**(末字节 < 首字节),按 RFC
  //    整个头作废走 200;而 `bytes=5-999` 对 100 字节的文件是合法的,夹成 99 即可。
  if (rhs !== '' && Number(rhs) < start) return null
  if (size === 0 || start >= size) return 'unsatisfiable'
  const end = rhs === '' ? size - 1 : Math.min(Number(rhs), size - 1)
  return { start, end }
}

/** 每个响应都有的那几个头。见文件头对 no-store 和标记头的说明。 */
function baseHeaders(abs: string | null): Record<string, string> {
  return {
    [FILE_ROUTE_MARK]: '1',
    // no-store 照 phone-server.ts:previewHeaders()。而且这条是「不落盘」前提的一半:
    // 控制面那一跳(undici fetch)不该在 mac 上留下任何可缓存的副本 —— 源头就说别存。
    'cache-control': 'no-store',
    'accept-ranges': 'bytes',
    ...(abs ? { 'content-type': mimeFor(abs) } : {})
  }
}

/**
 * 处理一次 `GET|HEAD /file?root=&path=`。鉴权由 entry.ts 在调用前做完(同 /ls)。
 *
 * HEAD 要支持:手机端那条 `/preview/<票>/…` 对 HEAD 是原样转发的,而 Safari 播视频前
 * 就爱先来一发 HEAD 探 content-length。
 */
export function serveNodeFile(cwdRoot: string, req: IncomingMessage, res: ServerResponse): void {
  const head = req.method === 'HEAD'
  if (req.method !== 'GET' && !head) {
    res.writeHead(405, baseHeaders(null))
    res.end()
    return
  }
  // 相对 base 只为解析 query,'http://x' 不会被访问(同 /ls 那行)。
  const q = new URL(req.url ?? '/file', 'http://x').searchParams
  const abs = resolveFileWithin(cwdRoot, q.get('root'), q.get('path'))
  if (!abs) {
    // 越界和不存在**合并报 404**:分开说等于告诉对方「这个路径存在,只是你不该看」,
    // 那是一份免费的目录探测器(同 phone-server.ts 那条 `/preview` 的原话)。
    res.writeHead(404, baseHeaders(null))
    res.end()
    return
  }
  let size: number
  try {
    size = statSync(abs).size
  } catch {
    res.writeHead(404, baseHeaders(null))
    res.end()
    return
  }

  const range = parseRangeHeader(req.headers.range, size)
  if (range === 'unsatisfiable') {
    res.writeHead(416, { ...baseHeaders(abs), 'content-range': `bytes */${size}` })
    res.end()
    return
  }

  const status = range ? 206 : 200
  const start = range ? range.start : 0
  const end = range ? range.end : size - 1
  const headers = {
    ...baseHeaders(abs),
    'content-length': String(size === 0 ? 0 : end - start + 1),
    ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {})
  }
  res.writeHead(status, headers)
  if (head || size === 0) {
    res.end()
    return
  }
  const stream = createReadStream(abs, { start, end })
  // 读到一半出错(文件被删/权限变了)已经来不及改状态码了,只能掐连接 —— 半份字节被当成
  // 完整响应收下才是最坏的结果(一份静默截断的 pdf)。
  stream.on('error', () => res.destroy())
  // 对端提前断开(用户关了预览、拖了进度条换新 Range)时把读取停掉,否则整份文件会被
  // 读完再丢进虚空 —— 200MB 的录屏拖三下就是 600MB 白读。
  res.on('close', () => stream.destroy())
  stream.pipe(res)
}
