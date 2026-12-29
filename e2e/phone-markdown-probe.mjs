// 手机上她的回话是不是真按 markdown 排的 —— 用户报「pwa 目前纯文字展示」(2026-08-06)。
//
// 为什么必须是 e2e:单测(md.test.ts)只能证明**HTML 串**里有 `<ul>`/`<table>`,证明不了
// 这一屏读起来对不对 —— 而这次改动一半的风险就在 CSS 上,而且是 jsdom 一条都答不了的那半:
//  · `.msg` 上那条 `white-space: pre-wrap` 会不会漏进来,把每个块元素前后又撑出一行空;
//  · 代码块 / 表格是**自己横滚**,还是把整屏推宽(手机上后者是灾难,整个界面开始左右晃);
//  · 时间线里她那条不带气泡,markdown 的首尾 margin 清没清干净。
// 所以这份既断言结构、也**量宽度**、还出一张图给人看观感。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/phone-markdown-probe.mjs

import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, api, check, group, report, ok, eq } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const PORT = 47405
const ADDR = '127.0.0.1'
const TAB = 'tab-md'

// 一条"什么都有"的回话。刻意照她平时的口吻写 —— 表格、代码块、行内码里的路径、
// 两种链接(能点的 / 手机上打不开的),这些正是原来在手机上糊成一片的东西。
const REPLY = `### 那条超时我看明白了

问题在 **nginx 的 \`proxy_read_timeout\`**,不是后端慢。三处要改:

1. 网关那份 \`conf.d/dune-admin.conf\`
2. 后端的 \`server.read_timeout\`(现在 60s)
3. 前端那个 \`fetch\` 的 AbortController

- [x] 先在预发压一遍
- [ ] 再动线上

\`\`\`nginx
location /api/export/ {
  proxy_read_timeout 300s;   # 原来是 60s,导出大表要 4 分多钟
}
\`\`\`

| 环境 | 现在 | 改成 |
| --- | --- | --- |
| 预发 | 60s | 300s |
| 线上 | 60s | 300s |

> 注意:300s 只是把症状盖住了,导出本身该改成异步任务。

细节见 [SRE 那篇](https://example.com/runbook?a=1&b=2),代码在 [server.go](./src/server.go)。

---

改完我跑一遍回归。`

const state = {
  version: 1,
  activeTabId: TAB,
  tabs: [
    {
      id: TAB,
      title: '导出接口超时',
      log: [
        { id: 1, kind: 'user', text: '沙丘那个导出接口一直超时,看下' },
        { id: 2, kind: 'assistant', text: REPLY },
        { id: 3, kind: 'result', ok: true, summary: '改了 **3 个文件**,`nginx.conf` 要重载' }
      ]
    }
  ]
}

const M = await launchApp({ seed: { ...defaultSeed(), 'selena-state.json': state } })

group('手机上的 markdown')

const ran = await api(M.page, ({ addr, port }) => window.api.remote.setConfig({ address: addr, port, enabled: true }), {
  addr: ADDR,
  port: PORT
})
ok(ran && ran.state === 'running', `服务起来了(实际 ${JSON.stringify(ran)})`)
const offer = await api(M.page, () => window.api.remote.pair())
ok(offer && offer.url, '拿到配对地址')

// 假手机 = 同一个 Electron 里另开的窗(照 phone-image-probe 那份,三条注意事项同那儿:
// 放行自签证书 / show:true+opacity:0 / 不给 preload)。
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
        partition: 'persist:selena-e2e-phone-md'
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

await check('PM1', '点进那一段', async () => {
  await phone.waitForFunction(() => document.querySelectorAll('.crow').length > 0, null, { timeout: 10000 })
  await phone.evaluate(() => document.querySelector('.crow__go')?.click())
  await phone.waitForFunction(() => document.querySelectorAll('.msg').length > 0, null, { timeout: 10000 })
})

await check('PM2', '排版记号真的变成了结构(不是照着原样印出来)', async () => {
  const got = await phone.evaluate(() => {
    const md = document.querySelector('.tl--her .msg.md')
    if (!md) return null
    const n = (sel) => md.querySelectorAll(sel).length
    return {
      h3: n('h3'),
      strong: n('strong'),
      code: n('code'),
      ul: n('ul'),
      ol: n('ol'),
      li: n('li'),
      pre: n('pre'),
      table: n('table'),
      td: n('td'),
      quote: n('blockquote'),
      hr: n('hr'),
      task: n('input[type=checkbox]'),
      // ★ 反过来也要问:原始记号不许还留在正文里 —— 那正是"没渲染"的样子。
      text: md.textContent ?? ''
    }
  })
  ok(got, '她那条应该带 .md')
  for (const [k, min] of [['h3', 1], ['strong', 1], ['code', 3], ['ul', 1], ['ol', 1], ['pre', 1], ['table', 1], ['quote', 1], ['hr', 1], ['task', 2]]) {
    ok(got[k] >= min, `应有至少 ${min} 个 ${k}(实际 ${got[k]})`)
  }
  eq(got.text.includes('**'), false, `正文里不该还留着 **(读起来就是没渲染)`)
  eq(got.text.includes('| --- |'), false, '正文里不该还留着表格的分隔行')
})

await check('PM3', '「一轮结束」那行也走 markdown,但状态行不走', async () => {
  const got = await phone.evaluate(() => ({
    result: !!document.querySelector('.tl--result .msg.md strong'),
    // 我说的那句是原文,不许被"排版"一遍
    meMd: document.querySelectorAll('.msg--me.md').length
  }))
  ok(got.result, '小结里的 ** 应渲染成粗体')
  eq(got.meMd, 0, '我说的那句不该走 markdown')
})

await check('PM4', '链接:能点的开新窗口,打不开的不装成链接', async () => {
  const got = await phone.evaluate(() =>
    Array.from(document.querySelectorAll('.tl--her .msg.md a')).map((a) => ({
      href: a.getAttribute('href'),
      target: a.getAttribute('target'),
      dead: a.getAttribute('data-dead')
    }))
  )
  const live = got.find((a) => (a.href ?? '').startsWith('https://'))
  ok(live && live.target === '_blank', `http 链接应 target=_blank(实际 ${JSON.stringify(got)})`)
  // ⚠️ 这一条是**必须**的:PWA 里原地导航 = 应用没了(回来是冷启动、实时连接也断)。
  ok(live.href.includes('&b=2'), `链接参数不该被二次编码(实际 ${live.href})`)
  const dead = got.find((a) => a.dead === '1')
  ok(dead && dead.href === null, `相对路径链接应摘掉 href(实际 ${JSON.stringify(got)})`)
})

// ★ 这一条是 jsdom 永远答不了的那件,也是这次最容易翻车的地方。
await check('PM5', '代码块 / 表格自己横滚,没把整屏推宽', async () => {
  const got = await phone.evaluate(() => {
    const md = document.querySelector('.tl--her .msg.md')
    const pre = md.querySelector('pre')
    const table = md.querySelector('table')
    return {
      doc: document.documentElement.scrollWidth,
      win: window.innerWidth,
      // 溢出的内容必须留在自己的滚动容器里:scrollWidth > clientWidth 说明它真的在自己滚
      preOverflows: pre.scrollWidth > pre.clientWidth,
      preStyle: getComputedStyle(pre).overflowX,
      tableStyle: getComputedStyle(table).overflowX,
      mdWidth: md.getBoundingClientRect().width
    }
  })
  eq(got.doc, got.win, `整页不许横向溢出(文档 ${got.doc} / 视口 ${got.win})`)
  ok(got.mdWidth <= got.win, `她那条不该比屏幕宽(${got.mdWidth} vs ${got.win})`)
  ok(got.preStyle === 'auto' || got.preStyle === 'scroll', `代码块应自己横滚(实际 ${got.preStyle})`)
  ok(got.tableStyle === 'auto' || got.tableStyle === 'scroll', `表格应自己横滚(实际 ${got.tableStyle})`)
})

// ★ `.msg` 上有 `white-space: pre-wrap`(纯文字时代留下的)。它要是漏进 markdown,
//   每个块元素之间会多出一整行空 —— 界面不报错,只是每条回话都松垮垮的。
await check('PM6', 'pre-wrap 没漏进来(块之间不该多出空行)', async () => {
  const got = await phone.evaluate(() => {
    const md = document.querySelector('.tl--her .msg.md')
    return {
      ws: getComputedStyle(md).whiteSpace,
      // 代码块**内部**必须仍然是 pre(缩进就是它的结构)
      preWs: getComputedStyle(md.querySelector('pre')).whiteSpace,
      firstMt: getComputedStyle(md.firstElementChild).marginTop,
      lastMb: getComputedStyle(md.lastElementChild).marginBottom
    }
  })
  eq(got.ws, 'normal', '.md 上应是 normal')
  eq(got.preWs, 'pre', '代码块内部仍应是 pre')
  eq(got.firstMt, '0px', '第一个块不该有上边距')
  eq(got.lastMb, '0px', '最后一个块不该有下边距')
})

ok(errs.length === 0, `手机端不该有控制台报错(实际 ${JSON.stringify(errs.slice(0, 3))})`)

// 出一张图给人看观感(断言看不出"读起来对不对")。
// ⚠️ 不能用 `phone.screenshot()` —— 假手机窗是 opacity:0,那条路在不可见窗口上不返回。
await new Promise((r) => setTimeout(r, 400))
const shot = process.env.PROBE_SHOT ?? join(M.profile, 'phone-markdown.png')
const dataUrl = await M.app.evaluate(async () => (await globalThis.__phone.webContents.capturePage()).toDataURL())
writeFileSync(shot, Buffer.from(dataUrl.split(',')[1], 'base64'))
console.log('截图:', shot)

await api(M.page, () => window.api.remote.setConfig({ enabled: false }))
await M.app.close()
rmSync(M.profile, { recursive: true, force: true })
process.exit(report() ? 0 : 1)
