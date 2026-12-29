// 磁盘缓存探针的 **Electron 主进程**那一半。跑法见 preview-cache-probe.mjs(别直接跑这个)。
//
// 刻意**不引 Selena 一行代码**:要验的是 Chromium 的行为(自定义特权 scheme / http 回环
// 的响应会不会落进 userData 的磁盘缓存),引了应用就等于把结论和当下那份实现绑在一起,
// 而这条结论是要拿去决定 设计文档 §3.5(B) 做不做的。
//
// 两个阶段(同一个 userData 目录):
//   phase 1 —— 正常伺服 4 类资源,记 getCacheSize,退出后由 runner **验尸 grep** userData;
//   phase 2 —— 同一个 userData 再起一次,但**服务端一律 503**。页面上还看得见 phase 1 的
//              标记 ⇒ 那份字节是从**磁盘**缓存复用的(内存缓存活不过进程重启)。
//
// 两个信号刻意互不依赖:grep 会被"缓存里存的是压缩过的字节"骗过,复用测试不会;
// 复用测试会被"Chromium 只是没重发请求"这类解释干扰,grep 不会。两条都阴性才算过关。

const { app, protocol, BrowserWindow, session } = require('electron')
const { createServer } = require('http')

const SCHEME = 'probe-preview'

// 和 src/main/index.ts:96-101 逐字一致的特权声明 —— 差一位(尤其 `standard`)缓存行为就不
// 一定还是同一件事。必须在 ready 之前调。
protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } }
])

const CFG = JSON.parse(process.env.PROBE_CFG || '{}')
const { phase, userData, port, markers } = CFG

// userData 必须在 ready 之前定好 —— 缓存目录是从它派生的,晚一步就写进真实 profile 了。
app.setPath('userData', userData)

const PAGE = (marker, cssHref) =>
  `<!doctype html><html lang="zh"><head><meta charset="utf-8" />` +
  `<link rel="stylesheet" href="${cssHref}" /></head>` +
  `<body><h1 id="m">${marker}</h1></body></html>`

// css 里也埋一枚标记(注释里),用来分辨**子资源**的落盘情况;颜色是"这份 css 真生效了"的凭据。
const SHEET = (marker) => `/* ${marker} */\n#m { color: rgb(1, 2, 3); }\n`

/** 这一阶段该给什么。phase 2 一律 503 + 一具不同的躯体。 */
function bodyFor(kind, headers) {
  if (phase === 2) return { status: 503, body: 'PHASE2-503-BODY', headers }
  return { status: 200, body: kind, headers }
}

function respond(pathname, origin) {
  const isCss = pathname.endsWith('.css')
  const noStore = pathname.includes('nostore')
  const key = `${origin}${noStore ? 'Nostore' : 'Plain'}${isCss ? 'Css' : 'Html'}`
  const marker = markers[key]
  const type = isCss ? 'text/css' : 'text/html'
  // 「有缓存头」那一档给 http 发 max-age(真实世界里一个静态伺服的默认姿态);自定义 scheme
  // 那一档**什么缓存头都不发** —— 那正是"忘了写 no-store"的样子,也就是要验的最坏情况。
  const headers = { 'content-type': type }
  if (noStore) headers['cache-control'] = 'no-store'
  else if (origin === 'http') headers['cache-control'] = 'max-age=3600'
  const content = isCss ? SHEET(marker) : PAGE(marker, noStore ? './nostore.css' : './plain.css')
  return bodyFor(content, headers)
}

// ── phase 3:**主进程自己发的那一跳** ──────────────────────────────────────────
//
// phase 1/2 测的是"渲染层去取资源"。但 §3.5(B) 的方案里,渲染层取的是 `selena-preview://`
// (已验:不落盘),真正跑到 http 回环上的是**主进程 handler 里的那次 fetch**。那一跳走谁的
// 网络栈、进不进 session 的磁盘缓存,是另一个问题 —— 而它恰好就是 phase 1 里唯一落了盘的
// 那种形状(http + 可缓存头)。四个组合:
//   ① net.fetch(url)                      —— Electron 的 Chromium 栈,默认 session
//   ② net.fetch(url) + 服务端 no-store
//   ③ net.fetch(url, { cache: 'no-store' }) —— 服务端仍发 max-age(能不能只靠调用方自保)
//   ④ 全局 fetch(Node/undici)            —— 压根不经 Chromium 的缓存
// 服务端把看到的 user-agent 一起报回来 —— 用来证明 ①②③ 和 ④ 真的是两套栈,而不是我以为。
async function runMainProcessFetches() {
  const { net } = require('electron')
  const seenUA = {}
  const server = createServer((req, res) => {
    const pathname = (req.url || '/').split('?')[0]
    const key = {
      '/net-cache.txt': 'mpNetCache',
      '/net-nostore.txt': 'mpNetNostore',
      '/net-cache-opt.txt': 'mpNetCacheOpt',
      '/undici-cache.txt': 'mpUndiciCache'
    }[pathname]
    if (!key) {
      res.writeHead(404)
      res.end()
      return
    }
    seenUA[key] = String(req.headers['user-agent'] ?? '(无)')
    const headers = { 'content-type': 'text/plain' }
    headers['cache-control'] = key === 'mpNetNostore' ? 'no-store' : 'max-age=3600'
    res.writeHead(200, headers)
    res.end(markers[key])
  })
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${port}`
  const out = {}
  const grab = async (key, p) => {
    try {
      out[key] = { body: (await p).slice(0, 80) }
    } catch (e) {
      out[key] = { error: String(e && e.message ? e.message : e) }
    }
  }
  await grab('mpNetCache', net.fetch(`${base}/net-cache.txt`).then((r) => r.text()))
  await grab('mpNetNostore', net.fetch(`${base}/net-nostore.txt`).then((r) => r.text()))
  await grab('mpNetCacheOpt', net.fetch(`${base}/net-cache-opt.txt`, { cache: 'no-store' }).then((r) => r.text()))
  // 刻意用全局 fetch(Electron 主进程里它是 Node 的 undici,不是 net.fetch)。
  await grab('mpUndiciCache', fetch(`${base}/undici-cache.txt`).then((r) => r.text()))
  await new Promise((r) => setTimeout(r, 4000))
  const cacheAfter = await session.defaultSession.getCacheSize()
  console.log('PROBE_JSON:' + JSON.stringify({ phase, cacheBefore: 0, cacheAfter, seen: out, ua: seenUA }))
  server.close()
  app.quit()
}

app.whenReady().then(async () => {
  if (phase === 3) return runMainProcessFetches()

  protocol.handle(SCHEME, async (req) => {
    const { pathname } = new URL(req.url)
    const r = respond(pathname, 'cs')
    return new Response(r.status === 200 ? r.body : 'PHASE2-503-BODY', { status: r.status, headers: r.headers })
  })

  const server = createServer((req, res) => {
    const pathname = (req.url || '/').split('?')[0]
    const r = respond(pathname, 'http')
    res.writeHead(r.status, r.headers)
    res.end(r.status === 200 ? r.body : 'PHASE2-503-BODY')
  })
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))

  const win = new BrowserWindow({ show: false, width: 800, height: 600 })
  const sess = session.defaultSession
  const cacheBefore = await sess.getCacheSize()

  const TARGETS = [
    { id: 'cs-plain', url: `${SCHEME}://root/plain.html` },
    { id: 'cs-nostore', url: `${SCHEME}://root/nostore.html` },
    { id: 'http-plain', url: `http://127.0.0.1:${port}/plain.html` },
    { id: 'http-nostore', url: `http://127.0.0.1:${port}/nostore.html` }
  ]

  const seen = {}
  for (const t of TARGETS) {
    try {
      await win.loadURL(t.url)
    } catch (e) {
      // 503 的顶层文档会让 loadURL reject(ERR_FAILED)。那本身就是一个答案(= 没有复用),
      // 所以不能让它把整轮探针打断。
      seen[t.id] = { loadError: String(e && e.message ? e.message : e) }
      continue
    }
    const got = await win.webContents.executeJavaScript(
      `(() => {
         const el = document.getElementById('m')
         return {
           text: el ? el.textContent : document.body ? document.body.textContent.slice(0, 40) : '',
           color: el ? getComputedStyle(el).color : ''
         }
       })()`
    )
    seen[t.id] = got
  }

  // 磁盘缓存的写是异步的;不等一下就 quit,阴性结果可能只是"还没来得及写"。
  await new Promise((r) => setTimeout(r, 4000))
  const cacheAfter = await sess.getCacheSize()

  console.log(
    'PROBE_JSON:' + JSON.stringify({ phase, cacheBefore, cacheAfter, seen })
  )
  server.close()
  // quit 而不是 exit:给缓存后端一个正常收尾的机会(exit 是硬杀,阴性结果会失去说服力)。
  win.destroy()
  app.quit()
})
