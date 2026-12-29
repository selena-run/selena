// ─────────────────────────────────────────────────────────────────────────────
// HTML 预览的自定义协议 —— 主进程。
// ─────────────────────────────────────────────────────────────────────────────
//
// 编辑器里 .html 的「预览」按钮把文件塞进一枚 <iframe>。**为什么不能用 srcdoc/blob:**
// (那是最省事的写法,我一开始就是奔着它去的):
//
//   ① CSP 是继承的。srcdoc / blob: / data: 都属于「local scheme」,文档不带自己的策略,
//      直接继承嵌入方的 —— 也就是应用那份 `script-src 'self'`(生产版,见 index.ts 的
//      PROD_CSP)。于是被预览的页面里那些 `<script>` 一行都不会跑,而 dev 下因为
//      'unsafe-inline' 还开着,它**看起来是好的** —— 打包之后才坏,且控制台只报一条
//      CSP 违规,没人会想到是预览功能的问题。比稿那批稿子全都带内联脚本。
//   ② 相对路径解析不了。srcdoc 文档的 base URL 是 about:srcdoc,`<link href="./x.css">`
//      无处可去。真实的 html 极少是单文件。
//
// 所以给它一个**真的源**:standard + secure 的自定义 scheme。真 URL 的文档不继承嵌入方
// 的 CSP(自己没有 = 不受限,和浏览器里打开这个文件一致),`./x.css` 也就顺着 pathname
// 自然解析成同 scheme 的下一个请求。
//
// URL 形状:`selena-preview://f/<绝对路径>`。host 固定是 f(不放 project id:URL 解析
// 会把 host 小写化,而 id 是大小写敏感的,对不上就整个白屏,且极难看出来)。
//
// **闸门**:子资源请求(css/图/js)不带任何项目上下文,所以授权只能从 URL 本身判断 ——
// 这就是 `allowedRoots` 的用途。渲染层每次开预览会先走 fs-ipc 的那道老闸门(rootFor /
// safeResolve / resolveExternalFile),确认合法之后才把这个文件所属的根目录登记进来。
// 协议处理器只认这张表,别处一律 403 —— 也就是说单靠构造 URL 打不开任何东西。
//
// ── 远程项目(2026-08-27,§3.5(B))────────────────────────────────────────────
// 同一个 scheme 也服务跑在 VM 里的项目:URL 里那条绝对路径属于**那台机器**,handler 认出它
// 之后走隧道上的 `GET /file` 把字节取回来,**以流的形式**接给 iframe。
//   · 远端字节只途经 mac 的内存,不在这台机器上留副本 —— 那是这条链路的前提。
//     所以取字节那一跳必须是 undici 的全局 `fetch`,不能是 `net.fetch`(它会写
//     `userData/Cache`,2026-08-26 实测,探针在 e2e/preview-cache-probe.mjs)。
//   · 也正因如此,**不能**让 iframe 直接指向 `http://127.0.0.1:<转发端口>`:那既要改两处
//     CSP、要在 URL 里带令牌,响应还会实打实落进 `userData/Cache` 并跨进程重启存活。
//   · 远程分支这一侧**不 realpath**(mac 上做不准),真闸在节点侧 file-route.ts。

import { readFileSync, realpathSync, statSync } from 'fs'
import { dirname, posix, sep } from 'path'
import { protocol } from 'electron'
import { mimeFor } from '../shared/preview-mime'
import { bridgeInjectingStream, injectable, spliceBridge } from './preview-bridge'

export const HTML_PREVIEW_SCHEME = 'selena-preview'

/**
 * 预览得到授权的目录 → **它在哪台机器上**(null = 本机;否则是 harness id)。
 *
 * ★ 值那一格 2026-08-27 从「无」变成 engine,理由和 `preview-tickets.ts:Ticket.engine` 上写的
 *   一模一样:答案必须在**登记那一刻**记下来,不能等到子资源请求进来时再按路径前缀现推。
 *   项目是可以在引擎之间搬的(B5),搬完之后同一条路径的正确答案就变了 —— 现推会推出上一台。
 *
 * ⚠️ 子资源(css/图/js)的请求**不带任何项目上下文**,这张表是唯一的判据。所以 key 一律是
 *   「那台机器上的绝对目录」:本机的已 realpath,远程的是 VM 里的路径(mac 上 realpath 不了)。
 */
const allowedRoots = new Map<string, string | null>()

/** 登记一个可被预览页面读取的根目录。只由 fs-ipc 在放行一次预览时调用。 */
export function allowPreviewRoot(realDir: string, engine: string | null = null): void {
  allowedRoots.set(realDir, engine)
}

/** 供测试:清空授权表。 */
export function clearPreviewRoots(): void {
  allowedRoots.clear()
}

/** 表里**本机**那部分的根目录。见 `resolvePreviewRequest` 的 ⚠️。 */
function localRoots(): string[] {
  const out: string[] = []
  for (const [root, engine] of allowedRoots) if (engine === null) out.push(root)
  return out
}

/** 绝对路径 → iframe 的 src。逐段 encodeURIComponent(路径里有空格/#/? 是常事)。 */
export function previewUrlFor(absFile: string): string {
  const encoded = absFile.split(sep).map(encodeURIComponent).join('/')
  return `${HTML_PREVIEW_SCHEME}://f${encoded.startsWith('/') ? '' : '/'}${encoded}`
}

/** 一个已 realpath 的路径是否落在 `root` 之内(root 本身算)。 */
function within(real: string, root: string): boolean {
  return real === root || real.startsWith(root.endsWith(sep) ? root : root + sep)
}

/**
 * 请求 URL → 可以读的真实文件路径,或 null(越界 / 不存在 / 不是文件)。
 *
 * realpath 之后再比对,所以工作区里一个指向 /etc/passwd 的软链跟不出去 —— 和
 * preview.ts 的 file:// 闸门是同一条规矩(纯字符串前缀比对会被软链带出沙箱)。
 *
 * ⚠️ 默认只看**本机**那些根(`localRoots()`)。缺了这道收窄,一条远程根碰巧和 mac 上某个
 *    真实目录同名时,下面的 `readFileSync` 会去读**这台 mac 的盘** —— 那既是读错了文件,
 *    也正好是这条链路存在的前提所禁止的那件事(远端代码不落 mac 盘)。
 */
export function resolvePreviewRequest(url: string, roots: Iterable<string> = localRoots()): string | null {
  let pathname: string
  try {
    pathname = decodeURIComponent(new URL(url).pathname)
  } catch {
    return null
  }
  if (!pathname.startsWith('/')) return null
  // 一律走真实路径:`..` 在这里被 realpath 顺带正规化掉,不用另写一道遍历检查。
  let real: string
  try {
    real = realpathSync(pathname)
    if (!statSync(real).isFile()) return null // 目录不给列,也不自动找 index.html
  } catch {
    return null
  }
  for (const root of roots) {
    if (within(real, root)) return real
  }
  return null
}

// 那张 扩展名 → Content-Type 表 2026-08-27 搬去了 `shared/preview-mime.ts` —— 执行节点里的
// `GET /file` 是它的第三个消费者,而那份 bundle 引不了这个文件(顶层 import electron)。
// **导出名留在这儿**:phone-ipc.ts 和单测都是按 `./html-preview` 引的,而"住在哪个文件"
// 不该让调用点跟着改(同 fs-ipc.ts 顶部 `export { safeResolve } from './fs-core'` 那条)。
export { mimeFor }

/** 一次预览请求落在哪台机器上。 */
export type PreviewTarget =
  /** 本机:`file` 是已 realpath 的绝对路径。 */
  | { remote: false; file: string }
  /** 远程:整条路径是**那台机器上**的,这边只拆成 (root, rel) 交给节点。 */
  | { remote: true; engine: string; root: string; rel: string }

/**
 * 请求 URL → 目标。本机优先,没匹配上再按远程根做**词法**匹配。
 *
 * ★ 远程这一支为什么不 realpath:那条路径属于 VM,mac 上 realpath 它只有两种结果 —— 抛
 *   (绝大多数),或者撞上一个同名的本机目录(更糟)。真正的闸在**文件所在的那台机器**上:
 *   节点侧 `file-route.ts` 的 `rootWithin + relInRoot + safeResolve`。这正是 §8.2 / H7 的硬纪律
 *   (`preview-tickets.ts:Ticket.root` 上写着同一句)。这里只做两件在 mac 上做得准的事:
 *   `posix.normalize` 掉 `..`,以及「这条路径属于哪个已授权的根」。
 * ★ 嵌套时取**最长**匹配 —— 同 `previewRootFor`:给成父根会让这次请求的读取范围白白大出一截。
 */
export function resolvePreviewTarget(
  url: string,
  entries: Iterable<[string, string | null]> = allowedRoots
): PreviewTarget | null {
  const all = [...entries]
  const local = resolvePreviewRequest(
    url,
    all.filter(([, e]) => e === null).map(([r]) => r)
  )
  if (local) return { remote: false, file: local }

  let pathname: string
  try {
    pathname = decodeURIComponent(new URL(url).pathname)
  } catch {
    return null
  }
  if (!pathname.startsWith('/')) return null
  const abs = posix.normalize(pathname)
  let best: { root: string; engine: string } | null = null
  for (const [root, engine] of all) {
    if (engine === null) continue
    if (!abs.startsWith(root.endsWith('/') ? root : root + '/')) continue // root 本身是目录,不算
    if (!best || root.length > best.root.length) best = { root, engine }
  }
  if (!best) return null
  return { remote: true, engine: best.engine, root: best.root, rel: posix.relative(best.root, abs) }
}

/** 出错时给 iframe 的**人话**。Chromium 会把错误状态码的 body 渲染在 frame 里,所以这是给人看的。 */
function errText(status: number, msg: string): Response {
  return new Response(msg, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
  })
}

/** 节点回包里值得原样带给 iframe 的那几个头。其余(server / date / connection)一概不带。 */
const PASS_THROUGH = ['content-type', 'content-length', 'content-range', 'accept-ranges']

/**
 * 注册 selena-preview:。app ready 之后调一次(scheme 的 privileged 声明得更早,
 * 在 index.ts 的 registerSchemesAsPrivileged 里)。
 */
export function registerHtmlPreviewProtocol(): void {
  protocol.handle(HTML_PREVIEW_SCHEME, async (req): Promise<Response> => {
    const target = resolvePreviewTarget(req.url)
    if (!target) return new Response(null, { status: 403 })
    if (target.remote) return remotePreviewResponse(target, req)
    let bytes: Buffer
    try {
      bytes = readFileSync(target.file)
    } catch {
      return new Response(null, { status: 404 })
    }
    const type = mimeFor(target.file)
    // html 才注桥(见 preview-bridge.ts / shared/preview-bridge.ts)。css、图、pdf 一律原样。
    if (injectable(type)) bytes = spliceBridge(bytes)
    return new Response(new Uint8Array(bytes), {
      headers: {
        'Content-Type': type,
        // no-store 不是可选的:头部那枚「刷新」和保存后的自动重载都靠重新发这个请求拿到
        // 新内容。自定义协议的响应一样进 Chromium 的内存缓存,少了它按刷新是原样不动的。
        'Cache-Control': 'no-store'
      }
    })
  })
}

/**
 * 远程那一跳:隧道上的 `GET /file` → 原样接给 iframe。
 *
 * ── 两条不许动的 ────────────────────────────────────────────────────────────
 *  ① **body 是流,不落盘也不落堆**。`got.res.body` 直接接到新 Response 上 —— 远端字节只
 *     途经 mac 的内存,不在这台机器上留任何副本。这是整条链路的前提,不是优化。
 *     取字节那一跳必须是 undici 的全局 `fetch`;`net.fetch` 会写 `userData/Cache`(2026-08-26
 *     实测,见 `colima-node.ts:colimaFileFetch` 的 ①)。
 *  ② **`Range` 双向透传**:请求里的原样送过去,回来的 206 + `content-range` 原样送回来。
 *     少了任一半,pdf 和 mp4 就只剩「从头播、拖不动」。
 *
 * ── 三句不同的话 ───────────────────────────────────────────────────────────
 * 这是**自己人对自己人**,所以和手机那条 `/preview`(一律 404,不分开说)刻意相反:那条朝
 * 网络,分开说等于送人一份目录探测器;这条朝屏幕,合并说等于让人拿着「文件不存在」去找一个
 * 并不存在的删文件事故 —— 而真相可能是引擎没起来,或者那台机器上的节点程序太旧。
 */
async function remotePreviewResponse(
  target: Extract<PreviewTarget, { remote: true }>,
  req: Request
): Promise<Response> {
  // ★ 动态 import:静态引会把 registry 那一整棵树(SDK driver、ws、node-pty)拖进本模块的
  //   加载期 —— 本文件此刻还是个「除注册协议外全是纯函数」的叶子,那份纯度是它的单测能存在的
  //   前提。同 phone-ops.ts 反过来引 previewRootFor 的那一行。
  const { remoteFileFetch } = await import('./harness/registry')
  const range = req.headers.get('range') ?? undefined
  const got = await remoteFileFetch(target.engine, target.root, target.rel, range)
  if (!got.ok) {
    if (got.kind === 'missing') return errText(404, `这台节点上没有这个文件:${target.rel}`)
    if (got.kind === 'stale-node') {
      // ⚠️ 指路指到真按钮上 —— 设置里没有「停止/重连引擎」,只有向导里「装执行节点」那一步。同 harness-degrade.ts。
      return errText(
        502,
        '这台节点上的 Selena 程序太旧,还不会发文件。去「设置 → 连接 → 节点」点开这台节点,在向导里重跑「装执行节点」就会自动更新。'
      )
    }
    return errText(
      502,
      '连不上这台节点(隧道不通)。确认 VM 起着(`colima status`),再去「设置 → 连接 → 节点」点开这台节点,在向导里重跑「装执行节点」。'
    )
  }
  const headers = new Headers({ 'Cache-Control': 'no-store' })
  for (const h of PASS_THROUGH) {
    const v = got.res.headers.get(h)
    if (v !== null) headers.set(h, v)
  }
  // 桥也注给远程的 html —— 但**只在整份取回**那一档:206 是 Range 拿的一截字节,往中间插
  // 东西就是把那一截弄错(html 本身不会被 Range 请求,这一判是防手贱)。
  // 插完长度就变了 ⇒ 必须删掉刚透传过来的 content-length,理由在 bridgeInjectingStream 上。
  // 攒的只有开头 4KB,body 仍然是流 —— 那条「不落盘也不落堆」的纪律(上面的 ①)没破。
  let body = got.res.body
  if (body && got.res.status === 200 && !range && injectable(headers.get('content-type') ?? '')) {
    headers.delete('content-length')
    body = body.pipeThrough(bridgeInjectingStream())
  }
  return new Response(body, { status: got.res.status, headers })
}

/**
 * 给 fs-ipc:是不是一个能预览的 html 文件名。
 *
 * ⚠️ 只剩 html **自己**这一处判断还用它(iframe 要不要带 sandbox 之类)。「这个路径准不准
 * 发预览票」的闸门是 shared/file-kind 的 `needsPreviewTicket` —— 那张表手机端也在用,
 * 两边必须同一个函数(见那个文件的文件头①)。
 */
export function isHtmlPath(p: string): boolean {
  return /\.x?html?$/i.test(p)
}

/** 登记这次预览的授权根目录:项目内文件放行整个项目根(`/assets/x.css` 才解析得了),
 *  项目外的单文件只放行它所在的那一层目录。
 *
 *  `engine` = 这些路径属于哪台机器(null = 本机)。**在这一刻记下来**,别等请求进来再推 ——
 *  理由见 `allowedRoots` 上的 ★。 */
export function allowRootForPreview(absFile: string, projectRoot: string | null, engine: string | null = null): void {
  allowPreviewRoot(projectRoot ?? dirname(absFile), engine)
}

/**
 * 一次预览该把哪个目录当根 —— 和 {@link allowRootForPreview} 同一条取舍,只是由调用方
 * 拿着项目清单来问,而不是自己去查(这个模块不认识「项目」,那是 projects.ts 的事)。
 *
 * `projectRoots` 必须**已 realpath**(和 `realFile` 同一个空间才比得了)。
 * 嵌套项目取**最长**的那个匹配:父项目里再挂一个子项目时,子项目才是对的根 —— 给成父根
 * 的话,这张票的读取范围会白白大出一整个仓库。
 */
export function previewRootFor(realFile: string, projectRoots: Iterable<string>): string {
  let best = ''
  for (const r of projectRoots) {
    if (within(realFile, r) && r.length > best.length) best = r
  }
  return best || dirname(realFile)
}
