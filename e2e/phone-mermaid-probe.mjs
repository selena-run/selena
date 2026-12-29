// 手机上 ```mermaid 到底画不画得出来(2026-08-23 用户:「目前手机端不支持 mermaid 图的
// 展示,支持一下」)。
//
// 为什么必须是 e2e:这件事有**四层**只有真跑一遍才知道的东西,单测一层都答不了 ——
//  ① mermaid 要有**真的布局**才画得出图(它得量文字宽度)。jsdom 里量出来全是 0,
//     所以 mermaid.test.ts 里那个 `mermaidSvg` 是桩 —— "图真的出来了"只能在这儿证。
//  ② 那 790kB 是**按需**下的。冷启动里没有它(boundary.test.ts 守着),但"真有图时它到底
//     拉不拉得下来"是另一回事:CSP 的 `script-src 'self'`、相对 base、SW —— 任何一处不对
//     都表现成"图永远不出现",而且控制台里只有一条看不出根因的错。
//  ③ **传输**那两条(gzip / 长缓存)只有真发 HTTP 才有。判据用
//     `PerformanceResourceTiming` 的 encodedBodySize vs decodedBodySize —— 同源资源上
//     浏览器如实给,这是"服务端真压了"在页面里唯一能观测到的面。
//  ④ 图不许把整屏推宽(手机上横向溢出 = 整个界面开始左右晃)。同 phone-markdown 的 PM5。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/phone-mermaid-probe.mjs

import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, api, check, group, report, ok, eq } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const PORT = 47412
const ADDR = '127.0.0.1'
const TAB = 'tab-mmd'

// 三块图,各自钉一件事:
//  · 流程图 —— 最常见的那种,顺带证明"按需 chunk 拉得下来";
//  · 类图 —— **`<|--` 那两层转义**。手机端的过滤把 `<` 变成 `&lt;`,marked 再转一道,
//    不还原的话这一块画不出来而流程图照常 ⇒ 这是唯一能把那个 bug 单独逼出来的图种;
//  · 故意写坏的一块 —— 不许炸,代码块要留着。
const REPLY = `这次的链路我画一下:

\`\`\`mermaid
flowchart LR
  A[手机 PWA] -- wss --> B[remote-server]
  B --> C[(会话历史)]
\`\`\`

类型关系是这样:

\`\`\`mermaid
classDiagram
  Animal <|-- Duck
  Animal <|-- Fish
\`\`\`

下面这块是**故意写坏的**,要求:不炸、代码块还在、上面挂一行错。

\`\`\`mermaid
flowchart LR
  A --> ((((
\`\`\`

\`\`\`js
console.log('普通代码块不该被动')
\`\`\`
`

const state = {
  version: 1,
  activeTabId: TAB,
  tabs: [
    {
      id: TAB,
      title: '画一下链路',
      log: [
        { id: 1, kind: 'user', text: '把手机那条链路画个图' },
        { id: 2, kind: 'assistant', text: REPLY }
      ]
    }
  ]
}

const M = await launchApp({ seed: { ...defaultSeed(), 'selena-state.json': state } })

group('手机上的 mermaid')

const ran = await api(M.page, ({ addr, port }) => window.api.remote.setConfig({ address: addr, port, enabled: true }), {
  addr: ADDR,
  port: PORT
})
ok(ran && ran.state === 'running', `服务起来了(实际 ${JSON.stringify(ran)})`)
const offer = await api(M.page, () => window.api.remote.pair())
ok(offer && offer.url, '拿到配对地址')

// 假手机 = 同一个 Electron 里另开的窗(照 phone-markdown 那份:放行自签证书 /
// show:true+opacity:0 / 不给 preload)。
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
        partition: 'persist:selena-e2e-phone-mmd'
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

await check('MM1', '点进那一段,两张图真的画出来了', async () => {
  await phone.waitForFunction(() => document.querySelectorAll('.crow').length > 0, null, { timeout: 10000 })
  await phone.evaluate(() => document.querySelector('.crow__go')?.click())
  await phone.waitForFunction(() => document.querySelectorAll('.msg').length > 0, null, { timeout: 10000 })
  // 790kB 要现下现画,给它宽一点(第一次没有任何缓存)。
  await phone.waitForFunction(() => document.querySelectorAll('.md-mermaid svg').length >= 2, null, { timeout: 30000 })

  const got = await phone.evaluate(() =>
    Array.from(document.querySelectorAll('.md-mermaid svg')).map((s) => {
      const r = s.getBoundingClientRect()
      return { w: Math.round(r.width), h: Math.round(r.height), nodes: s.querySelectorAll('.node, .nodeLabel').length }
    })
  )
  // ★ "有个 <svg> 标签"证明不了画出来了 —— 布局失败时它也在,只是 0×0。
  for (const [i, g] of got.entries()) {
    ok(g.w > 40 && g.h > 20, `第 ${i + 1} 张图要有真实尺寸(实际 ${g.w}×${g.h})`)
    ok(g.nodes > 0, `第 ${i + 1} 张图里要有节点(实际 ${g.nodes})`)
  }
})

// ★ 这一条是整支探针的**主证**:`<|--` 那两层转义。不还原 `&lt;` 的话,类图那块会掉进
//   下面 MM3 的"画不出来"分支 —— 而流程图照常出图,肉眼扫一眼很容易以为整件事是好的。
await check('MM2', '类图里的 <|-- 活下来了(两层转义的还原)', async () => {
  const got = await phone.evaluate(() => {
    const figs = Array.from(document.querySelectorAll('.md-mermaid[data-mermaid-src]'))
    const cls = figs.find((f) => (f.dataset.mermaidSrc ?? '').startsWith('classDiagram'))
    if (!cls) return null
    return {
      src: cls.dataset.mermaidSrc,
      // 继承那条线是 mermaid 画的 marker,`<|--` 没被认出来时压根不会有
      paths: cls.querySelectorAll('path').length,
      text: cls.textContent ?? ''
    }
  })
  ok(got, '该有一块 classDiagram 的图')
  ok(got.src.includes('<|--'), `图身上留的源码里应是 <|--,不是 &lt;(实际 ${JSON.stringify(got.src)})`)
  eq(got.src.includes('&lt;'), false, '源码里不该还留着 &lt;')
  ok(got.paths >= 2, `两条继承线都该画出来(实际 ${got.paths} 条 path)`)
  ok(got.text.includes('Duck') && got.text.includes('Fish'), `两个子类的标签都该在(实际 ${got.text.slice(0, 60)})`)
})

await check('MM3', '写坏的那块:不炸,代码块还在,上面一行错', async () => {
  const got = await phone.evaluate(() => ({
    err: document.querySelectorAll('.md-mermaid-err').length,
    errText: document.querySelector('.md-mermaid-err')?.textContent ?? '',
    // 坏的那块 + 那个 js 块 = 2 个 pre 留着;两张好图的 pre 已经被换掉了。
    pre: document.querySelectorAll('.tl--her .msg.md pre').length,
    js: document.querySelectorAll('.tl--her .msg.md pre > code.language-js').length
  }))
  eq(got.err, 1, '错的那块应有且只有一行红字')
  ok(got.errText.includes('mermaid'), `红字要说人话(实际 ${JSON.stringify(got.errText)})`)
  eq(got.pre, 2, '坏的那块和普通 js 块的 pre 都该留着')
  eq(got.js, 1, '普通代码块一个字节都不该被动')
})

await check('MM4', '复制键还在,点下去拿到的是图的源码', async () => {
  const got = await phone.evaluate(async () => {
    const fig = document.querySelector('.md-mermaid[data-mermaid-src]')
    const btn = fig.parentElement.querySelector('[data-copy="code"]')
    if (!btn) return { err: '图旁边没有复制键' }
    // ★ 这颗键**不许压在图上**。代码块的右上角是内边距,一张图却会画到容器边上 ——
    //   第一版就是这样把流程图最右那个节点盖掉一半的,而断言全绿、只有截图看得出来。
    const a = btn.getBoundingClientRect()
    const b = fig.querySelector('svg').getBoundingClientRect()
    const overlap = a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
    btn.click()
    await new Promise((r) => setTimeout(r, 120))
    // 安全上下文(https)里 clipboard 是有的;读回来要权限,所以只看键自己的反馈。
    return { overlap, copied: btn.classList.contains('is-copied'), failed: btn.classList.contains('is-failed') }
  })
  ok(!got.err, got.err ?? '有复制键')
  eq(got.overlap, false, '复制键不该和图有任何重叠')
  ok(got.copied && !got.failed, `点了应变成 ✓(实际 ${JSON.stringify(got)})`)
})

// ★ jsdom 永远答不了的那件:图不许把整屏推宽。手机上横向溢出 = 界面开始左右晃。
await check('MM5', '图缩在容器里,没把整屏推宽', async () => {
  const got = await phone.evaluate(() => {
    const fig = document.querySelector('.md-mermaid')
    const svg = fig.querySelector('svg')
    return {
      doc: document.documentElement.scrollWidth,
      win: window.innerWidth,
      figW: Math.round(fig.getBoundingClientRect().width),
      svgW: Math.round(svg.getBoundingClientRect().width),
      // 真溢出时得自己滚(而不是顶宽父容器)
      overflowX: getComputedStyle(fig).overflowX
    }
  })
  eq(got.doc, got.win, `整页不许横向溢出(文档 ${got.doc} / 视口 ${got.win})`)
  ok(got.svgW <= got.win, `图不该比屏幕宽(${got.svgW} vs ${got.win})`)
  ok(got.overflowX === 'auto' || got.overflowX === 'scroll', `图该自己横滚(实际 ${got.overflowX})`)
})

// ★ 传输那两条。790kB 未压缩、而且 `no-store` 的话每次开有图的页面都要重下一遍 ——
//   隔着 ZeroTier 就是几十秒。判据是页面自己量到的字节数(同源资源上浏览器如实给)。
await check('MM6', 'mermaid 那批 chunk 是压着下来的', async () => {
  const got = await phone.evaluate(() =>
    performance
      .getEntriesByType('resource')
      .filter((e) => e.name.includes('/assets/') && e.name.endsWith('.js'))
      .map((e) => ({ n: e.name.split('/').pop(), enc: e.encodedBodySize, dec: e.decodedBodySize }))
      .filter((e) => e.dec > 0)
  )
  ok(got.length > 0, `该量到几个 assets 下的 js(实际 ${got.length} 个)`)
  const big = got.filter((e) => e.dec > 100_000)
  ok(big.length > 0, `mermaid 那几个大 chunk 该在里面(实际 ${JSON.stringify(got.slice(0, 4))})`)
  for (const e of big) {
    ok(e.enc < e.dec * 0.6, `${e.n} 该被压过(下 ${e.enc} / 解 ${e.dec})`)
  }
  const total = got.reduce((a, e) => a + e.dec, 0)
  const wire = got.reduce((a, e) => a + e.enc, 0)
  console.log(`  assets 合计:解压后 ${(total / 1024).toFixed(0)}KB,实下 ${(wire / 1024).toFixed(0)}KB`)
  for (const e of [...got].sort((a, b) => b.dec - a.dec).slice(0, 4))
    console.log(`   · ${(e.dec / 1024).toFixed(0).padStart(5)}KB → ${(e.enc / 1024).toFixed(0).padStart(4)}KB  ${e.n}`)
})

// ★ 「流程图真的走 ELK 布局」。判据是**它那个包被下下来了** —— elkjs 藏在 layout 的 `loader`
//   后面,mermaid 只有在真用这个布局画图时才去 import 它。也就是说这个 chunk 出现在
//   performance 时间线上,等价于 `wantsElk()` 判对了 + `registerLayoutLoaders` 接上了 +
//   render 真的按 elk 画完了。任何一环断掉,它都不会被请求(而图还是能画出来 —— 会静默退回
//   dagre,连线又变成那种压着标签的斜弧线,没有这条就看不出来)。
//   chunk 名 `render-*` 来自 @mermaid-js/layout-elk 的 render.ts;顺带钉一下体积量级,
//   哪天它悄悄进了冷启动,这里能看出来(冷启动那道闸在 mobile/src/boundary.test.ts)。
await check('MM8', '流程图走的是 ELK 布局(elkjs 真被拉下来了)', async () => {
  const got = await phone.evaluate(() =>
    performance
      .getEntriesByType('resource')
      .filter((e) => e.name.includes('/assets/') && e.name.endsWith('.js'))
      .map((e) => ({ n: e.name.split('/').pop(), dec: e.decodedBodySize }))
  )
  const elk = got.find((e) => e.n.startsWith('render-'))
  ok(elk, `没找到 elk 的 render chunk —— 流程图多半退回 dagre 了(拉到的:${got.map((e) => e.n).join(', ')})`)
  ok(elk.dec > 1_000_000, `elk chunk 只有 ${elk.dec} 字节,不像 elkjs(该是 2MB 量级)`)
})

await check('MM7', '带哈希的产物是长缓存,index.html 不是', async () => {
  const got = await phone.evaluate(async () => {
    const one = performance.getEntriesByType('resource').find((e) => e.name.includes('/assets/') && e.name.endsWith('.js'))
    const r = await fetch(one.name, { cache: 'no-store' })
    const h = await fetch('./', { cache: 'no-store' })
    return { asset: r.headers.get('cache-control'), vary: r.headers.get('vary'), html: h.headers.get('cache-control') }
  })
  // 文件名带内容哈希 ⇒ 内容一变名字就变,`immutable` 是字面真相。
  eq(got.asset, 'public, max-age=31536000, immutable', 'assets 下的产物该是永久缓存')
  eq(got.vary, 'accept-encoding', '压过的响应要带 vary(不然中间缓存会串味)')
  // ⚠️ index.html 一旦被缓存住,新版本永远顶不掉旧的 —— 表现是"重新构建了,手机上还是老界面"。
  eq(got.html, 'no-store', 'index.html 一个字节都不许缓存')
})

ok(errs.length === 0, `手机端不该有控制台报错(实际 ${JSON.stringify(errs.slice(0, 3))})`)

// 出一张图给人看观感 —— 这次尤其要:断言量得出尺寸,量不出"这张图好不好看"。
// ⚠️ 不能用 `phone.screenshot()`(假手机窗是 opacity:0,那条路在不可见窗口上不返回)。
await new Promise((r) => setTimeout(r, 400))
const shot = process.env.PROBE_SHOT ?? join(M.profile, 'phone-mermaid.png')
const dataUrl = await M.app.evaluate(async () => (await globalThis.__phone.webContents.capturePage()).toDataURL())
writeFileSync(shot, Buffer.from(dataUrl.split(',')[1], 'base64'))
console.log('截图:', shot)

await api(M.page, () => window.api.remote.setConfig({ enabled: false }))
await M.app.close()
rmSync(M.profile, { recursive: true, force: true })
process.exit(report() ? 0 : 1)
