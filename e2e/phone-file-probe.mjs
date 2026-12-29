// 手机上打开会话里的文件 —— 正文、`.html` 渲染出来的样子,以及图片 / markdown。
//
// **为什么这条必须是 e2e,而且必须验到 iframe 里面去**:
// 预览这条路的成败几乎全压在四个响应头上(remote-server.ts 的 `previewHeaders`),而它们
// 写错的表现**全都是"一片空白"或"样式没了"**,一行报错都没有:
//   · `frame-ancestors` 留成 'none' / 发了 `x-frame-options: DENY` → iframe 根本不显示;
//   · CSP 套了应用那份(`script-src 'self'`)→ 稿子里的内联脚本一行不跑;
//   · CORP 留成 same-origin → 主文档出来了,但它的 css/图被逐个拦掉(而 Network 里看着是成功的)。
// 单测只能断言"我们发出去的头是这几个字",**断言不了浏览器接不接受**。所以这里让被预览的
// 页面自己 `postMessage` 回报四件事,一次把整条链路验穿。
//
// 顺带验的是**安全边界的实际效果**:iframe 是 `sandbox="allow-scripts"` 且不带
// `allow-same-origin`,所以那份 HTML 里的脚本读 `localStorage` 必须**抛异常** —— 那里放着
// 长期令牌。这一条不是"看代码对不对",是真的去读一次。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/phone-file-probe.mjs

import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, api, check, group, report, ok, eq } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const PORT = 47403
const ADDR = '127.0.0.1'
const TAB = 'tab-file'

const M = await launchApp({ seed: { ...defaultSeed(), 'selena-state.json': placeholderState() } })

// 被预览的那份稿子 + 它的一个**外部子资源**。放在 profile 下(不在任何注册项目里),
// 于是票的根就是这个目录 —— 顺带证明"项目外的单文件也预览得了"那条分支。
const work = join(M.profile, 'mockups')
mkdirSync(work, { recursive: true })
const HTML = join(work, 'probe.html')
// ⚠️ 这份稿子里的三样东西各自对应一个头:
//   · 外链 probe.css → CORP(不透明源取子资源)
//   · 内联 <script> → 预览那份 CSP 的 'unsafe-inline'
//   · 它能被显示出来这件事本身 → frame-ancestors / frame-src / 没发 XFO
writeFileSync(
  HTML,
  `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="./probe.css"></head>
<body><h1>稿子</h1><script>
  var out = { hello: 'from-iframe' };
  out.bg = getComputedStyle(document.body).backgroundColor;
  // 长期令牌就在这个 origin 的 localStorage 里。不带 allow-same-origin 的话,这一行必须抛。
  try { localStorage.getItem('selena.remote.auth'); out.storage = 'READABLE' }
  catch (e) { out.storage = 'BLOCKED' }
  parent.postMessage(out, '*');
</script></body></html>`
)
// ⚠️ 颜色要**又能验又能看**:断言拿它当 css 到没到的判据,而收尾那张截图是给人看观感的 ——
//    第一版用了 rgb(1,2,3)(近黑),断言照样绿,截出来是一整屏黑底黑字,什么也看不出来。
writeFileSync(join(work, 'probe.css'), 'body { background-color: rgb(238, 242, 255); font-family: -apple-system, sans-serif; padding: 16px }')

const TEXT = join(work, 'note.ts')
writeFileSync(TEXT, 'const a = 1\nconst b = 2\nconst c = 3\n')

// 一张**真的 PNG**(仓库里现成的图标,不是手搓的 1×1)—— 手机上看图这条路和上面那份稿子
// 走的是同一张票,但落点是 `<img>` 而不是 iframe,于是验的是另外三个头:
//   · 应用那份 CSP 的 `img-src 'self'`(少了它是空白,控制台只有一条 CSP 违规)
//   · 预览响应的 CORP(`<img>` 是同源取的,这条比 iframe 那次松,但错了一样是空白)
//   · `x-content-type-options: nosniff` + `mimeFor` 给对了 `image/png`(给错了浏览器直接拒绝解码)
// 判据是 `naturalWidth > 0` —— **它是"字节真的到了、而且解出来了"的唯一证据**,
// `src` 挂上了不算数(404 和被 CSP 拦掉的 `<img>` 一样有 src)。
const PNG = join(work, 'shot.png')
copyFileSync(join(import.meta.dirname, '..', 'src', 'mobile', 'public', 'icon-192.png'), PNG)

// 一份 markdown。四种块各来一个 —— 标题/列表/代码/行内码,断言按它们数。
const MD = join(work, 'readme.md')
writeFileSync(MD, '# 手机上看 markdown\n\n- 第一条\n- 第二条\n\n```js\nconst a = 1\n```\n\n行内 `code` 也要有。\n')

// 会话日志:四条 Edit,分别指向那四个文件 —— 手机端的授权集合就是从这儿来的
// (openChat → noteSessionFilesFromLines)。
function placeholderState() {
  return { version: 1, activeTabId: TAB, tabs: [{ id: TAB, title: '有文件的一段', log: [] }] }
}
await api(
  M.page,
  ({ tab, html, text, png, md }) => {
    // 直接改渲染层的落盘 blob 最省事:log 里那几条 tool 事件就是"她碰过这几个文件"的证据。
    const mk = (id, path) => ({
      id,
      kind: 'tool',
      toolUseId: `u${id}`,
      tool: 'Edit',
      label: '改文件',
      change: { filePath: path, hunks: [{ oldText: 'a', newText: 'b' }] },
      done: true
    })
    // ⚠️ `store.save` 是 `send`(不是 invoke)—— 没有 Promise 可等,所以下面要 sleep 一下
    //    再开服务。写没写进去有 PF1 兜着(它数文件行),不会静默滑过去。
    // 聊天记录走第二个参数(2026-12-15 起它不在 state 里,在 tab-cold/)。
    window.api.store.save({ version: 2, activeTabId: tab, tabs: [{ id: tab, title: '有文件的一段' }] }, [
      {
        id: tab,
        log: [
          { id: 1, kind: 'user', text: '把那个稿子改一下' },
          mk(2, html),
          mk(3, text),
          mk(4, png),
          mk(5, md),
          { id: 6, kind: 'assistant', text: '改好了,你在手机上点开看看。' }
        ]
      }
    ])
  },
  { tab: TAB, html: HTML, text: TEXT, png: PNG, md: MD }
)
await new Promise((r) => setTimeout(r, 500))

group('手机上打开会话里的文件')

const ran = await api(M.page, ({ addr, port }) => window.api.remote.setConfig({ address: addr, port, enabled: true }), {
  addr: ADDR,
  port: PORT
})
ok(ran && ran.state === 'running', `服务起来了(实际 ${JSON.stringify(ran)})`)

const offer = await api(M.page, () => window.api.remote.pair())
ok(offer && offer.url, '拿到配对地址')

// 假手机 —— 同 phone-image-probe 那三条(放行自签证书 / show:true+opacity:0 / 不给 preload)。
const phone = await (async () => {
  await M.app.evaluate(({ app, BrowserWindow }, u) => {
    app.on('certificate-error', (e, _wc, _u, _err, _cert, cb) => {
      e.preventDefault()
      cb(true)
    })
    const w = new BrowserWindow({
      width: 390,
      height: 844,
      show: true,
      opacity: 0,
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        partition: 'persist:selena-e2e-phone-file'
      }
    })
    w.setIgnoreMouseEvents(true)
    globalThis.__phone = w
    return w.loadURL(u).then(
      () => 'loaded',
      (e) => 'ERR ' + e.message
    )
  }, offer.url)
  for (let i = 0; i < 60; i++) {
    const w = M.app.windows().find((x) => x.url().startsWith('https://'))
    if (w) return w
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error('等不到手机端窗口')
})()

const errs = []
phone.on('console', (m) => {
  if (m.type() === 'error') errs.push(m.text())
})
phone.on('pageerror', (e) => errs.push('pageerror: ' + e.message))

await phone.waitForFunction(() => document.querySelector('.shell')?.getAttribute('data-conn') === 'open', null, {
  timeout: 15000
})

await check('PF1', '进那一段对话,工具卡上的文件行是可点的', async () => {
  await phone.waitForFunction(() => document.querySelectorAll('.crow').length > 0, null, { timeout: 10000 })
  // ⚠️ 点的是 `.crow__go`,不是 `.crow` —— 一行现在是**两颗并排的按钮**(点进去 / 关掉),
  //    外层那个 div 上没有任何监听,点它什么都不会发生。
  await phone.evaluate(() => document.querySelector('.crow__go')?.click())
  await phone.waitForFunction(() => document.querySelectorAll('.tl--tool').length > 0, null, { timeout: 10000 })
  const got = await phone.evaluate(() => ({
    n: document.querySelectorAll('[data-file]').length,
    tag: document.querySelector('[data-file]')?.tagName,
    paths: Array.from(document.querySelectorAll('[data-file]')).map((e) => e.dataset.file)
  }))
  eq(got.n, 4, `应有四行可点的文件(实际路径 ${JSON.stringify(got.paths)})`)
  // <button> 而不是挂了 role 的 div —— VoiceOver 和 iOS 的点按高亮都认标签本身。
  eq(got.tag, 'BUTTON', '文件行应该是 <button>')
})

await check('PF2', '点 .ts → 源码带行号', async () => {
  await phone.evaluate(() => {
    const el = Array.from(document.querySelectorAll('[data-file]')).find((e) => e.dataset.file.endsWith('.ts'))
    el?.click()
  })
  await phone.waitForFunction(() => document.querySelectorAll('.fview__ln').length > 0, null, { timeout: 10000 })
  const got = await phone.evaluate(() => ({
    lines: document.querySelectorAll('.fview__ln').length,
    text: document.querySelector('.fview__src')?.textContent ?? '',
    tabs: document.querySelector('.fview__tabs')?.hidden
  }))
  eq(got.lines, 4, `三行正文 + 末尾空行 = 4 个行号(实际正文「${got.text.slice(0, 40)}」)`)
  ok(got.text.includes('const b = 2'), '看得到正文')
  eq(got.tabs, true, '不是 html,不该有预览页签')
  await phone.evaluate(() => document.querySelector('[data-act="close"]')?.click())
})

// ★★ 这一条是整个探针的正主。四件事一次验穿,全靠 iframe 里那份稿子自己回报。
await check('PF3', '点 .html → iframe 真的渲染出来了(四个头全对)', async () => {
  await phone.evaluate(() => {
    window.__fromFrame = null
    addEventListener('message', (e) => {
      if (e.data && e.data.hello === 'from-iframe') window.__fromFrame = e.data
    })
    const el = Array.from(document.querySelectorAll('[data-file]')).find((e) => e.dataset.file.endsWith('.html'))
    el?.click()
  })
  await phone.waitForFunction(() => document.querySelector('.fview__frame')?.getAttribute('src'), null, { timeout: 10000 })

  const frame = await phone.evaluate(() => ({
    src: document.querySelector('.fview__frame')?.getAttribute('src'),
    sandbox: document.querySelector('.fview__frame')?.getAttribute('sandbox')
  }))
  ok(/^preview\/p-[0-9a-f]{32}\//.test(frame.src ?? ''), `src 应是一张票(实际 ${frame.src})`)
  // ⚠️ 带上 allow-same-origin 的话,下面 storage 那条会变成 READABLE —— 两条一起看。
  eq(frame.sandbox, 'allow-scripts', 'sandbox 只能是 allow-scripts')

  // 稿子自己报回来的那份。收不到 = 文档压根没加载(frame-ancestors/XFO/frame-src),
  // 或者内联脚本被 CSP 拦了 —— 两种都是"一片空白",在这儿分得开。
  await phone.waitForFunction(() => window.__fromFrame, null, { timeout: 10000 })
  const said = await phone.evaluate(() => window.__fromFrame)

  // ① 文档显示出来了 + ② 内联脚本跑起来了(能发消息就说明这两条都过了)
  ok(said.hello === 'from-iframe', '稿子里的内联脚本跑起来了')
  // ③ 外链 css 取到了 —— CORP 留成 same-origin 的话,这里会是 rgba(0, 0, 0, 0)
  eq(said.bg, 'rgb(238, 242, 255)', `外链 css 应该生效(CORP);实际 ${said.bg}`)
  // ④ 安全边界:那份稿子读不到我们的 localStorage(长期令牌就在里面)
  eq(said.storage, 'BLOCKED', '稿子必须读不到 localStorage')
})

// markdown 是这几种里**唯一不要票**的:正文就是文本,`files.open` 拿回来在手机上渲染
// (和对话里她的回话共用同一个 mdHtml)。这里验的是"渲染出来的确实是 DOM 不是一坨源码",
// 顺带钉住它没有多走一条没有 Authorization 的路。
await check('PF7', '点 .md → 渲染成排版好的正文,而且没去要票', async () => {
  await phone.evaluate(() => document.querySelector('[data-act="close"]')?.click())
  await phone.evaluate(() => {
    const el = Array.from(document.querySelectorAll('[data-file]')).find((e) => e.dataset.file.endsWith('.md'))
    el?.click()
  })
  await phone.waitForFunction(() => document.querySelector('.fview__md'), null, { timeout: 10000 })
  const got = await phone.evaluate(() => ({
    h1: document.querySelector('.fview__md h1')?.textContent,
    li: document.querySelectorAll('.fview__md li').length,
    code: document.querySelector('.fview__md pre code')?.textContent ?? '',
    pop: document.querySelector('[data-act="pop"]')?.hidden,
    tabs: document.querySelector('.fview__tabs')?.hidden
  }))
  eq(got.h1, '手机上看 markdown', `标题应该是渲染出来的 <h1>(实际 ${JSON.stringify(got.h1)})`)
  eq(got.li, 2, `两条列表项(实际 ${got.li})`)
  ok(got.code.includes('const a = 1'), `代码块的正文要在(实际「${got.code}」)`)
  // 没要票 ⇒ 那颗 ↗ 不该出现(它指的就是票)。
  eq(got.pop, true, 'markdown 不发票,「用浏览器打开」不该出现')
  eq(got.tabs, false, 'markdown 两种看法都有,页签要在')
})

// ★★ 看图。**和 PF3 是同一张票、不同的落点**(`<img>` 而不是 iframe),验的头见文件上面
//    那段注释。单测在 jsdom 里断言不了这一条:那儿的 `<img>` 永远不去取、naturalWidth 恒为 0。
await check('PF6', '点 .png → 图真的解出来了(不是一个空的 <img>)', async () => {
  // 上一条留着 html 的预览浮层盖在整屏上,先关掉才点得到下面那行文件。
  await phone.evaluate(() => document.querySelector('[data-act="close"]')?.click())
  await phone.evaluate(() => {
    const el = Array.from(document.querySelectorAll('[data-file]')).find((e) => e.dataset.file.endsWith('.png'))
    el?.click()
  })
  await phone.waitForFunction(() => document.querySelector('.fview__img')?.getAttribute('src'), null, { timeout: 10000 })
  // 解码是异步的 —— 等 `complete`,不然量到的 naturalWidth 只是"还没取回来"。
  await phone.waitForFunction(() => document.querySelector('.fview__img')?.complete, null, { timeout: 10000 })
  const got = await phone.evaluate(() => {
    const img = document.querySelector('.fview__img')
    return {
      src: img?.getAttribute('src'),
      w: img?.naturalWidth ?? 0,
      tabs: document.querySelector('.fview__tabs')?.hidden,
      pop: document.querySelector('[data-act="pop"]')?.hidden,
      frames: document.querySelectorAll('.fview__frame').length
    }
  })
  ok(/^preview\/p-[0-9a-f]{32}\//.test(got.src ?? ''), `src 应是一张票(实际 ${got.src})`)
  eq(got.w, 192, `图得真解出来(naturalWidth;实际 ${got.w} —— 0 = 被 CSP 拦了或者 404)`)
  eq(got.tabs, true, '图片没有源码可看,不该有页签')
  eq(got.pop, false, '「用浏览器打开」那颗要在(iOS 上看大图/PDF 的退路)')
  eq(got.frames, 0, '图片不该落进 iframe')
})

// ⚠️ **这条必须排在 PF5 之前**:下面那三个请求是**故意**要 404 的,而浏览器对每一条失败的
//    fetch 都会往控制台打一行「Failed to load resource」—— 放在 PF5 后面的话,那三行噪音会
//    把"整条路干不干净"那条断言染红(第一版就是这么排的)。
await check('PF5', '整条路上没有控制台报错', () => {
  eq(errs.length, 0, `控制台应干净(实际 ${JSON.stringify(errs.slice(0, 3))})`)
})

await check('PF4', '光靠构造 URL 打不开任何东西', async () => {
  // 票是 URL 里的明文,所以"猜一张"必须没用。**从手机页面自己发**(而不是在 node 里发):
  // 这样走的是真浏览器 + 真 origin,和被预览的稿子将来能发出的请求是同一条路。
  //
  // 「会话之外的文件读不到」那一半由 session-files.test.ts 钉(逐字匹配、不做前缀匹配),
  // 那是纯判定,不值得在这儿再跑一遍 Electron。
  const got = await phone.evaluate(async () => {
    const fake = 'p-' + 'a'.repeat(32)
    const codes = {}
    for (const [name, u] of [
      ['伪造的票', `preview/${fake}/probe.html`],
      ['形状不对的票', 'preview/nope/probe.html'],
      ['爬出根目录', `preview/${fake}/../../../etc/passwd`]
    ]) {
      codes[name] = (await fetch(u)).status
    }
    return codes
  })
  eq(got['伪造的票'], 404, `伪造的票该 404(实际 ${JSON.stringify(got)})`)
  eq(got['形状不对的票'], 404, `形状不对的票该 404(实际 ${JSON.stringify(got)})`)
  eq(got['爬出根目录'], 404, `爬不出去(实际 ${JSON.stringify(got)})`)
})

// 出一张图给人看观感 —— 断言说不出"这一屏读起来对不对"(标题栏挤不挤、行号那一列宽不宽)。
// ⚠️ 不能用 phone.screenshot():假手机窗是 opacity:0 的,那条路在不可见窗口上不返回。
await new Promise((r) => setTimeout(r, 400))
const dataUrl = await M.app.evaluate(async () => (await globalThis.__phone.webContents.capturePage()).toDataURL())
const shotPath = process.env.PROBE_SHOT ?? join(M.profile, 'phone-preview.png')
writeFileSync(shotPath, Buffer.from(dataUrl.split(',')[1], 'base64'))
console.log('截图:', shotPath)

await api(M.page, () => window.api.remote.setConfig({ enabled: false }))
await M.app.close()
rmSync(M.profile, { recursive: true, force: true })
process.exit(report() ? 0 : 1)
