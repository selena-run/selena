// 手机远程的端到端探针 —— 零 token,在真应用里起真服务、发真请求。
//
// 单独成文件(照 icons-probe 的先例):offline.mjs 常被并行会话改着,
// 混进去两边红绿会互相污染。
//
// ⚠️ 全程绑 **127.0.0.1**,绝不绑局域网/ZeroTier 地址 —— 跑一次测试不该在真实网络上开端口。
// 证书 SAN 里本来就带了 127.0.0.1(就是为了这条路和桌面自测)。
//
// 守的四件事,每一件都对应一个真会犯的错:
//   ① **关掉就彻底不存在** —— 默认不监听任何端口。桌面应用平时没有后端服务器,
//      这个开关是唯一的例外,所以它必须是可验证的事实,不是修辞。
//   ② 三种运行态分得开(没开 / 等 ZeroTier / 跑着)—— 都显示成"启动失败"会让人查错方向。
//   ③ 配对码一次性、令牌只存哈希。
//   ④ 关掉之后端口真的没了(不是只把开关翻成 false)。

import { connect } from 'node:net'
import { rmSync, readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { request as httpsRequest } from 'node:https'
import { launchApp, api, check, group, report, eq, ok, until, openSettings, closeOverlay } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const PORT = 47399
const ADDR = '127.0.0.1'

/** 端口通不通 —— 判「关掉了没有」的唯一可信判据(问应用自己等于自问自答)。 */
function portOpen(port) {
  return new Promise((resolve) => {
    const s = connect({ host: ADDR, port, timeout: 1200 })
    const done = (v) => {
      s.destroy()
      resolve(v)
    }
    s.on('connect', () => done(true))
    s.on('error', () => done(false))
    s.on('timeout', () => done(false))
  })
}

/**
 * 对 **Electron 里跑着的那个服务** 发一次真 HTTPS 请求。
 *
 * ⚠️ 这条是补一个结构性空洞:原来只验 TCP 端口通不通,而单测里的真握手跑在**纯 Node**
 * 里 —— 于是"只在 Electron 里才犯的毛病"两边都漏。用户实测到的 `ENOTCONN` 就是这一类。
 */
function httpsGet(path) {
  const ca = readFileSync(join(C.profile, 'remote-tls', 'ca.crt'))
  return new Promise((resolve) => {
    const r = httpsRequest({ host: ADDR, port: PORT, path, ca, timeout: 6000 }, (res) => {
      let b = ''
      res.on('data', (d) => (b += d))
      res.on('end', () => resolve({ ok: true, code: res.statusCode, body: b }))
    })
    r.on('timeout', () => { r.destroy(); resolve({ ok: false, err: 'timeout' }) })
    r.on('error', (e) => resolve({ ok: false, err: `${e.code ?? ''} ${e.message}`.trim() }))
    r.end()
  })
}

// 种子里灌一条回复草稿(M9 用)。**刻意不在 seeds.mjs 里加** —— 那份是全套共用的,
// 多一条草稿会让别的组的抽屉多出一节。
const seed = defaultSeed()
seed['butler.json'] = {
  ...seed['butler.json'],
  replyDrafts: [
    {
      id: 'rd-1',
      chatId: 'oc_probe',
      messageId: 'om_probe',
      chatName: '架构运维组',
      quote: '这个阈值你什么时候给我',
      text: '我下午给你',
      createdAt: new Date().toISOString()
    }
  ]
}
// 一段有历史的对话 —— 冷底稿那条路(手机首连时历史从磁盘来,不从事件环来)。
seed['selena-state.json'] = {
  version: 1,
  tabs: [
    {
      id: 'tab-cold',
      title: '给老板做个落地页',
      model: '',
      effort: 'high',
      mode: 'manual',
      projectId: 'general',
      sessionId: null,
      log: [
        { id: 1, kind: 'user', text: '帮我做个落地页' },
        { id: 2, kind: 'tool', label: '新建文件' },
        { id: 3, kind: 'assistant', text: '做好了,你看看右边' }
      ]
    },
    // 「最后什么时候动过」那一格要**真的量到时间**才算验过。时间来自会话记录文件的 mtime
    // (`PersistedTab` 里根本没有时间戳),所以这一段刻意带一个 sessionId —— MC6 会在
    // profile 里给它造一份记录文件。
    // ⚠️ 刻意**另开一段**而不是给 `tab-cold` 加 sessionId:那一段被 MC2/MC3 真发消息,
    //    带上 sessionId 就变成"resume 一段假会话",会把那两条的行为搅进来。这一段谁都不碰。
    {
      id: 'tab-timed',
      title: '刚动过的那段',
      model: '',
      effort: 'high',
      mode: 'manual',
      projectId: 'general',
      sessionId: 'sess-timed-1',
      log: [{ id: 1, kind: 'user', text: '随便说一句' }]
    }
  ],
  activeTabId: 'tab-cold',
  homepage: '',
  iconTheme: '',
  theme: 'auto',
  backgroundImageId: '',
  backgroundTransparency: 50
}
/** 某个响应头(默认看 CSP;`permissions-policy` 那条决定相机能不能开)。 */
function httpsHeaders(path, name = 'content-security-policy') {
  const ca = readFileSync(join(C.profile, 'remote-tls', 'ca.crt'))
  return new Promise((resolve) => {
    const r = httpsRequest({ host: ADDR, port: PORT, path, ca, timeout: 6000 }, (res) =>
      resolve(String(res.headers[name] ?? ''))
    )
    r.on('error', () => resolve(''))
    r.on('timeout', () => { r.destroy(); resolve('') })
    r.end()
  })
}

const C = await launchApp({ seed })

group('手机远程 · 关掉就彻底不存在')

await check('R1', '默认关:状态是 off,而且没有任何端口在听', async () => {
  const s = await api(C.page, () => window.api.remote.status())
  eq(s.state, 'off', '默认状态')
  eq(s.config.enabled, false, '默认开关')
  eq(s.devices.length, 0, '默认设备数')
  eq(await portOpen(PORT), false, '默认端口')
  // secureStorage 在真 Electron 里应可用;不可用的话后面几条本就该跳过。
  ok(typeof s.secureStorage === 'boolean', 'secureStorage 是个布尔')
})

group('手机远程 · 三种状态分得开')

await check('R2', 'ZeroTier 没上线(地址不在网卡上)→ 等网络,不是错误', async () => {
  const s = await api(C.page, () => window.api.remote.setConfig({ address: '172.20.99.99', port: 47398, enabled: true }))
  eq(s.state, 'waiting-network', '状态档')
  ok(String(s.message).includes('ZeroTier'), `原因要点名 ZeroTier(实际:${s.message}）`)
  eq(await portOpen(47398), false, '不该监听')
  await api(C.page, () => window.api.remote.setConfig({ enabled: false }))
})

await check('R3', '地址候选里有本机网卡,且带 ZeroTier 提示位', async () => {
  const s = await api(C.page, () => window.api.remote.status())
  ok(Array.isArray(s.candidates), 'candidates 是数组')
  ok(
    s.candidates.every((c) => typeof c.address === 'string' && typeof c.iface === 'string' && typeof c.likelyZeroTier === 'boolean'),
    `候选形状(实际 ${JSON.stringify(s.candidates.slice(0, 3))}）`
  )
  // ⚠️ 刻意不断言"一定有 ZeroTier" —— 跑测试的机器不一定装了它。
})

group('手机远程 · 真起服务')

let ran = false
await check('R4', '开起来:状态 running、URL 是 https、端口真的在听', async () => {
  const s = await api(C.page, ({ addr, port }) => window.api.remote.setConfig({ address: addr, port, enabled: true }), {
    addr: ADDR,
    port: PORT
  })
  if (s.state !== 'running') {
    // 安全存储不可用之类的环境问题:如实报出来,不要假装通过。
    ok(false, `没跑起来:${s.state} / ${s.message}`)
    return
  }
  ran = true
  eq(s.url, `https://${ADDR}:${PORT}`, 'URL')
  eq(await portOpen(PORT), true, '端口在听')
  eq(s.cert.ready, true, '证书已生成')
  ok(String(s.cert.caPath ?? '').endsWith('ca.crt'), `CA 路径(实际 ${s.cert.caPath}）`)
})

await check('R4b', 'Electron 里那个服务真能完成 TLS 握手(不只是端口通)', async () => {
  if (!ran) return ok(false, '服务没起来,跳不过去')
  const r = await httpsGet('/health')
  ok(r.ok, `真 HTTPS 请求应该成功(实际:${r.err ?? ''}）`)
  if (r.ok) {
    eq(r.code, 200, '状态码')
    eq(r.body, '{"ok":true}', '响应体')
  }
  // ⚠️ 刻意**不**断言 lastIssue 为空:上面那些 `portOpen` 探针连上就 destroy,
  // 服务端必然记一条 ECONNRESET。真正的判据是这次请求成不成 —— 以及 R4 里的自检
  // (绑上了 ≠ 连得上,macOS 的「本地网络」权限被拒时正是"端口在听但谁都连不上")。
})

await check('R5', '配对码:形状对、放在 # 后面、换一个就作废上一个', async () => {
  if (!ran) return ok(false, '服务没起来,跳不过去')
  const a = await api(C.page, () => window.api.remote.pair())
  ok(a && typeof a.code === 'string', '拿到配对码')
  eq(a.code.length, 20, '码长')
  ok(a.url.startsWith(`https://${ADDR}:${PORT}/#p=`), `地址形状(实际 ${a.url}）`)
  ok(!a.url.includes('?'), '码必须在 fragment 里,不能进 query(会落进代理日志)')
  // ★ 指纹那一段:原生端是 **fail-closed** 的 —— 码里没有 `&f=` 它直接拒绝配对。
  //   所以这不是"锦上添花的一段",少了它手机根本连不进来。
  //   真跑一遍的理由:单测里 `pairingUrl` 是被直接调用的,而这里要验的是**服务真的把
  //   自己那张 CA 的指纹喂进去了**(喂错一张的症状是手机每次都报「证书对不上」)。
  ok(/&f=[0-9a-f]{16}$/.test(a.url), `码里带着 CA 指纹(实际 ${a.url}）`)
  ok(Date.parse(a.expiresAt) > Date.now(), '有过期时间')

  const b = await api(C.page, () => window.api.remote.pair())
  ok(b.code !== a.code, '换一个码要真的不一样')
})

group('手机远程 · 手机端真跑一遍')

/**
 * 在**同一个 Electron 里另开一个 BrowserWindow 当手机**。
 *
 * 为什么不用 playwright 的 chromium:`playwright-core` 装的时候不带浏览器,而且它要的
 * 版本本机没有 —— 让整套测试依赖一次网络下载 + 一个仓库外的缓存,正是 harness 铁律
 * 要消灭的"machine-dependent"。
 *
 * ⚠️ **`preload: undefined` 是这条测试的骨架**:手机端一旦误 import 了渲染层
 * (ui-shared 在模块顶层读 `window.api.platform`),页面当场抛错、断言立刻红。
 * 这是结构保证,不是 review 习惯。
 */
async function openPhone(url) {
  await C.app.evaluate(({ app, BrowserWindow }, u) => {
    // 自签证书:只对这一个测试分区放行。
    app.on('certificate-error', (e, _wc, _u, _err, _cert, cb) => {
      e.preventDefault()
      cb(true)
    })
    const w = new BrowserWindow({
      width: 390,
      height: 844,
      // ⚠️ 必须 show:true —— Playwright 的 `window` 事件/`windows()` 拿不到隐藏窗口
      // (实测 waitForEvent 直接超时)。但"Playwright 看得见"不等于"人看得见":配
      // `opacity: 0` 从第一帧起就是全透明(渲染照旧 —— 实测 60fps、capturePage 跟得上),
      // 于是这块 390×844 的假手机不会再出现在你正在工作的桌面上。
      show: true,
      opacity: 0,
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        partition: 'persist:selena-e2e-phone'
      }
    })
    // 透明窗口仍会接收鼠标事件 —— 不摘掉的话,你点到那片区域就点在这块看不见的假手机上。
    // CDP 派发的点击不经过 OS,所以测试照常。
    w.setIgnoreMouseEvents(true)
    globalThis.__phone = w
    return w.loadURL(u).then(() => 'loaded', (e) => 'ERR ' + e.message)
  }, url)
  // 按 URL 找,而不是等 `window` 事件:事件对隐藏窗口不触发,而且这里已经有确定的 URL
  // 可以认 —— 等事件只会把一个确定的事情变成时序问题。
  for (let i = 0; i < 60; i++) {
    const w = C.app.windows().find((x) => x.url().includes('/ws') === false && x.url().startsWith('https://'))
    if (w) return w
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error('等不到手机端窗口')
}

const phoneText = () => phone.evaluate(() => document.body.innerText)

let phone
await check('M1', '扫码进来就自动配对,并连上 WebSocket', async () => {
  if (!ran) return ok(false, '服务没起来,跳不过去')
  const offer = await api(C.page, () => window.api.remote.pair())
  ok(offer && offer.url, '拿到配对地址')
  phone = await openPhone(offer.url)
  const errs = []
  phone.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()) })
  phone.on('pageerror', (e) => errs.push('pageerror: ' + e.message))
  try {
    await phone.waitForFunction(() => document.querySelector('.shell')?.getAttribute('data-conn') === 'open', null, { timeout: 15000 })
  } catch {
    const t = (await phoneText()).replace(/\s+/g, ' ').slice(0, 200)
    ok(false, `没连上。页面:「${t}」 控制台:${JSON.stringify(errs.slice(0, 3))}`)
    return
  }
  // ★ 连上时界面**刻意什么都不说**(正常态不该占地方),所以判据是 data-conn 那个属性,
  //   不是某句文案。顺带确认那句提示确实收起来了 —— 一直挂着"已连上"是噪音。
  ok(!(await phoneText()).includes('断开'), '连着的时候不该显示断线提示')
  // 电脑那边也要看得见它
  const st = await api(C.page, () => window.api.remote.status())
  eq(st.connected, 1, '电脑侧在线设备数')
  eq(st.devices.length >= 1, true, '设备已入册')
  // ★ 「哪一台」也要对得上,不只是「几台」——设备列表上那个在线圆点全靠它。
  //   同一款手机配对多次时,列表里几行长得一模一样,标错行 = 吊销时按错行。
  eq(st.connectedIds.length, 1, '在线设备 id 列表长度')
  eq(st.devices.some((d) => d.id === st.connectedIds[0]), true, '在线的那个 id 在册')
})

await check('M2', '令牌落了 localStorage:刷新之后不用重新配对', async () => {
  if (!phone) return ok(false, '手机端没起来')
  const tok = await phone.evaluate(() => JSON.parse(localStorage.getItem('selena.remote.auth') || 'null'))
  ok(tok && typeof tok.token === 'string' && tok.token.length === 43, '令牌形状')
  ok(tok.origin === (await phone.evaluate(() => location.origin)), '令牌按 origin 存(换了源就不认)')
  await phone.reload()
  await phone.waitForFunction(() => document.querySelector('.shell')?.getAttribute('data-conn') === 'open', null, { timeout: 15000 })
  ok(!(await phoneText()).includes('配对码'), '刷新后不该再要配对码')
})

await check('M3', '待办那一屏:真列出电脑上的清单', async () => {
  if (!phone) return ok(false, '手机端没起来')
  // ⚠️ 默认落在「对话」那一屏(手机上最常用的是它),所以要先切过去。
  await phone.evaluate(() => document.querySelector('[data-tab="tasks"]').click())
  const seeded = (await api(C.page, () => window.api.tasks.list())).tasks
  ok(seeded.length > 0, '种子里得有待办')
  await phone.waitForFunction(() => document.querySelectorAll('.row').length > 0, null, { timeout: 8000 })
  const t = await phoneText()
  ok(t.includes(seeded[0].title), `手机上应看得见「${seeded[0].title}」`)
  // ★ 分桶的节头必须在 —— 一大列没有分段的待办跟"今天要干什么"是两回事
  ok(/逾期|今天|以后/.test(t), '应有分桶节头')
})

// ★ 这一条才是"第二块屏"的定义:在电脑上动一下,手机上当场跟着变。
//   原来它数的是"收到几条推送",那只证明 socket 活着 —— 界面有没有跟上是另一回事。
await check('M4', '电脑上加一条待办,手机上当场出现', async () => {
  if (!phone) return ok(false, '手机端没起来')
  const title = '远程推送探针'
  ok(!(await phoneText()).includes(title), '开始时不该有这一条')
  // ⚠️ **必须排在今天。** 没排期的一律归「以后」(bucketOf: `if (!at) return 'later'`),而
  //    「以后」2026-08-05 起默认收起、**收起时连行都不渲染** —— 于是这条钉"界面跟上了没有"
  //    的探针会挂在一件跟它无关的事上(904fa5c 之后就是这么挂的)。折叠自己那一半由
  //    phone-tasks-fold-probe 守;这儿要的是广播到了、这一屏重画了。
  //    日期在**页面里**算(而不是探针进程里),这样跟着应用自己那本钟走。
  await api(
    C.page,
    async (t) => {
      const task = await window.api.tasks.add({ title: t })
      const d = new Date()
      d.setHours(10, 0, 0, 0)
      await window.api.tasks.update(task.id, { scheduled: d.toISOString() })
    },
    title
  )
  await phone.waitForFunction((t) => document.body.innerText.includes(t), title, { timeout: 8000 })
  ok(true, '广播到了,而且这一屏重画了')
})

await check('M4b', '手机上办掉一件,电脑那边真的变了(而且走的是 completeTask)', async () => {
  if (!phone) return ok(false, '手机端没起来')
  const before = (await api(C.page, () => window.api.tasks.list())).tasks
  const target = before.find((t) => !['DONE', 'CANCELLED'].includes(t.state))
  ok(!!target, '得有一条没办完的')
  // 点那一行的 ✓
  await phone.evaluate((id) => {
    const b = document.querySelector(`.chk[data-act="done"][data-id="${id}"]`)
    if (b) b.click()
  }, target.id)
  await until(
    async () => {
      const after = (await api(C.page, () => window.api.tasks.list())).tasks.find((t) => t.id === target.id)
      return after && ['DONE', 'CANCELLED'].includes(after.state)
    },
    { timeout: 8000, label: '主进程侧完成' }
  )
  ok(true, `「${target.title}」在主进程侧真的完成了`)
})

// ★ 白名单是"默认拒绝"。删除**刻意不在表里** —— 远程的正常路径全都可逆。
//   这条直接从手机页里发一条越权请求,证明拦在服务端而不是"界面上没有那颗按钮"。
await check('M4c', '表外的操作发过去也没用(不是靠界面上没按钮)', async () => {
  if (!phone) return ok(false, '手机端没起来')
  const before = (await api(C.page, () => window.api.tasks.list())).tasks.length
  // 自己另开一条连接发那条越权请求 —— **刻意不往生产代码里塞测试钩子**,而且这样验的是
  // "服务端拒绝",不是"我们那个客户端恰好没这么发"。
  const got = await phone.evaluate(() => {
    const auth = JSON.parse(localStorage.getItem('selena.remote.auth') || 'null')
    if (!auth) return 'no-token'
    return new Promise((resolve) => {
      const ws = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/ws`, ['selena.v1', `tok.${auth.token}`])
      const done = (v) => { try { ws.close() } catch { /* ignore */ } resolve(v) }
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data)
        if (m.t === 'welcome') return ws.send(JSON.stringify({ t: 'req', id: 'evil1', op: 'tasks.remove', arg: { id: 'x' } }))
        if (m.id === 'evil1') return done(JSON.stringify(m))
      }
      ws.onerror = () => done('err')
      setTimeout(() => done('silent'), 1500)
    })
  })
  // 静默丢弃(连"这个 op 存在过"都不透露)
  eq(got, 'silent', '表外的 op 应被静默丢弃')
  eq((await api(C.page, () => window.api.tasks.list())).tasks.length, before, '一条都不该少')
})

/**
 * 在手机页里装一套假麦克风。**只造到刚好够跑通真代码**:一个会按节拍吐帧的
 * ScriptProcessor、一条能 stop 的流 —— 重采样、VAD、分帧、WebSocket 全走真的。
 */
async function fakeMic(p) {
  await p.evaluate(() => {
    // ⚠️ 幂等:装第二遍会把 WebSocket.send 包上第二层,于是每条二进制帧被数两次 ——
    //    M6 的重采样比例当场从 1/3 变成 2/3(真踩到过一次)。
    if (window.__micReady) return
    window.__micReady = true
    const AMP = 0.5 // 人说话的量级(Int16 峰值 ~16000,远超 VAD 阈值 900)
    class Ctx {
      constructor() {
        this.sampleRate = 48000 // ★ 就是 iPhone 的真实采样率 —— 重采样这一步必须真跑
        this.destination = {}
      }
      resume() { return Promise.resolve() }
      close() { clearInterval(this._t); return Promise.resolve() }
      createMediaStreamSource() { return { connect() {}, disconnect() {} } }
      createScriptProcessor() {
        const node = { onaudioprocess: null, connect: () => {}, disconnect: () => { clearInterval(this._t) } }
        const buf = new Float32Array(4096).fill(AMP)
        this._t = setInterval(() => {
          window.__fed += buf.length
          node.onaudioprocess?.({ inputBuffer: { getChannelData: () => buf } })
        }, 20)
        return node
      }
    }
    window.AudioContext = Ctx
    // 数两头的字节:喂进去多少原始采样 / 真正发上线多少 PCM。48k→16k 的比例只有这样才验得到
    // —— 识别端此刻回的是"没配密钥",音频是不是 3 倍长它一个字都不会说。
    window.__fed = 0
    window.__sent = 0
    const send = WebSocket.prototype.send
    WebSocket.prototype.send = function (d) {
      if (d instanceof ArrayBuffer) window.__sent += d.byteLength
      return send.call(this, d)
    }
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: async () => {
          const t = { stop() {}, addEventListener() {} }
          return { getTracks: () => [t], getAudioTracks: () => [t] }
        }
      }
    })
  })
}

// ★ 这一条走的是全链路:手机麦克风 → 48k→16k 重采样 → WS 二进制帧 → 主进程真正的
//   识别入口。临时 profile 里没配火山密钥,所以 stt 会**立刻**回一句"还没配置密钥" ——
//   零 token、不联网,而那句话本身就是"PCM 真的走到了识别那一步"的证据。
await check('M7', '助理那一屏:待裁决列得出来,「加入清单」真的进了待办', async () => {
  if (!phone) return ok(false, '手机端没起来')
  await phone.click('[data-tab="butler"]')
  await phone.waitForFunction(() => document.body.innerText.includes('待裁决'), null, { timeout: 8000 })
  const t = await phoneText()
  ok(t.includes('回复设计组'), `种子里那条候选应显示(实际:${t.replace(/\s+/g, ' ').slice(0, 120)}）`)

  const before = (await api(C.page, () => window.api.tasks.list())).tasks.length
  await phone.click('[data-act="accept"][data-id="p1"]')
  await until(async () => (await api(C.page, () => window.api.tasks.list())).tasks.length > before, {
    timeout: 8000,
    label: '待办条数涨了'
  })
  const snap = await api(C.page, () => window.api.butler.get())
  ok(!snap.proposals.some((p) => p.id === 'p1'), '裁决过的候选应离开待裁决')
})

// ★ 空的类目**整节不渲染** —— 手机比桌面抽屉还窄,「待裁决 · 0」那种空壳纯粹在挤别的东西。
//   这条同时守住"节头不会孤零零留下"(桌面那边就是靠一条约定单测钉的)。
await check('M8', '把候选全裁决掉之后,那一节连节头一起消失', async () => {
  if (!phone) return ok(false, '手机端没起来')
  const snap = await api(C.page, () => window.api.butler.get())
  for (const p of snap.proposals) await api(C.page, (id) => window.api.butler.dismissProposal(id), p.id)
  await phone.evaluate(() => document.querySelector('[data-tab="butler"]').click())
  await until(async () => !(await phoneText()).includes('待裁决'), { timeout: 8000, label: '空节消失' })
  ok(true, '空了就整节不渲染')
})

// ⚠️ 这里**刻意不点「发出去」**:那一下会拿本机真实的 IM 凭据去发一条消息,不属于零 token
//   套件。"发的是框里改过的那一版"由单测覆盖两半(remote-ops 断言参数原样传给
//   sendReplyDraft;butler-ipc.test.ts 断言 main 真用了那段文字)。这里验的是看得见 + 能收回。
await check('M9', '回复草稿:原话看得见、正文能改、「不发了」真能收回', async () => {
  if (!phone) return ok(false, '手机端没起来')
  await phone.evaluate(() => document.querySelector('[data-tab="butler"]').click())
  await until(async () => (await phoneText()).includes('等你发的回复'), { timeout: 8000, label: '草稿那一节出现' })
  const t = await phoneText()
  // ★ 「在回哪一句」必须显示 —— 看不见原话就没法判断草稿对不对,那是闭着眼睛发消息
  ok(t.includes('这个阈值你什么时候给我'), '应显示在回哪一句')
  ok(t.includes('架构运维组'), '应显示回给谁')
  eq(await phone.evaluate(() => document.querySelector('.draft__text')?.value), '我下午给你', '正文进了可编辑框')

  await phone.click('[data-act="discard"][data-id="rd-1"]')
  await until(async () => (await api(C.page, () => window.api.butler.get())).replyDrafts.length === 0, {
    timeout: 8000,
    label: '草稿被丢掉'
  })
  await until(async () => !(await phoneText()).includes('等你发的回复'), { timeout: 8000, label: '空节消失' })
  ok(true, '丢掉之后那一节也整节消失')
})

// ★ 全 app **只有一段**秘书对话 —— 手机上说的话桌面也看得见,反过来也是。
//   这条端到端证明那件事:从桌面发一句,手机上出现同一句(而不是"手机上另有一个秘书")。
//   ⚠️ 种子里模型地址是死的,所以她不会回话 —— 这里验的是 `user` 事件那一半,
//   那正是以前**根本不存在**的那一半(用户气泡一直是渲染层本地加的)。
await check('MB1', '助理对话是同一段:桌面发一句,手机上也出现', async () => {
  if (!phone) return ok(false, '手机端没起来')
  await phone.evaluate(() => document.querySelector('[data-tab="butler"]').click())
  await phone.waitForFunction(() => !!document.getElementById('butlerchat'), null, { timeout: 8000 })
  const line = '从电脑上说的一句话'
  await C.page.evaluate((t) => window.api.butler.send(t), line)
  try {
    await phone.waitForFunction((t) => document.getElementById('butlerchat')?.textContent?.includes(t), line, { timeout: 10000 })
  } catch {
    const dbg = await phone.evaluate(() => ({
      chat: document.getElementById('butlerchat')?.innerHTML ?? '(没有助理对话区)',
      body: document.body.innerText.replace(/\s+/g, ' ').slice(0, 200)
    }))
    return ok(false, `手机上没出现。chat=「${dbg.chat}」 页面=「${dbg.body}」`)
  }
  ok(true, '手机上看得见桌面说的那句')
})

await check('MB2', '反过来也成立:手机上说一句,桌面那边也收得到', async () => {
  if (!phone) return ok(false, '手机端没起来')
  const line = '从手机上说的一句话'
  // 装一个探针收 agent:event —— 桌面渲染层的抽屉此刻未必开着,但事件必须到得了。
  await C.page.evaluate(() => {
    window.__butlerHeard = []
    window.api.agent.onEvent((ev) => {
      if (ev.kind === 'user') window.__butlerHeard.push(ev.text)
    })
  })
  await phone.evaluate((t) => {
    const box = document.getElementById('say')
    box.value = t
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  }, line)
  await until(async () => (await C.page.evaluate(() => window.__butlerHeard)).includes(line), {
    timeout: 10000,
    label: '桌面收到手机说的那句'
  })
  ok(true, '事件流本身就是这段对话的完整描述')

  // ★ 而且手机上**只显示一遍**。这一句先被乐观画上去,广播回来的还是同一句 ——
  //   去重原来判的是 `echoId`(那是**桌面渲染层**给自己的标记,手机发的根本没有),
  //   于是每句话都显示两遍(2026-08-04 用户实测)。判据换成手机自己记的待定队列。
  //   ⚠️ 等一会儿再数:广播是异步回来的,立刻数只会数到乐观那一条,红不了。
  await phone.waitForTimeout(1200)
  const times = await phone.evaluate((t) => {
    const box = document.getElementById('butlerchat')
    return Array.from(box?.querySelectorAll('.msg--me') ?? []).filter((n) => n.textContent === t).length
  }, line)
  eq(times, 1, '手机上这句话出现的次数')
})

// ★ 这条是第 4b 期的全部意义:**手机不在的时候发生的事,回来要看得见**。
//   iOS 会**丢弃**后台标签页(不只是断 socket)—— 锁屏十分钟再打开就是一个全新页面,
//   而这期间 agent 可能干完了一整轮活。没有续传的话,回来看到的是一片空白 + 之后的零星
//   事件,读起来像"她什么都没做"。
await check('MB3', '断线期间发生的事,重连后补得回来', async () => {
  if (!phone) return ok(false, '手机端没起来')
  await phone.evaluate(() => document.querySelector('[data-tab="butler"]').click())
  await phone.waitForFunction(() => !!document.getElementById('butlerchat'), null, { timeout: 8000 })

  // 掐掉这条连接,但**页面还在**(模拟 socket 挂起;整页丢弃那种由 sessionStorage 兜)
  await phone.evaluate(() => {
    window.__pausedAt = Number(sessionStorage.getItem(`selena.remote.seq.${location.origin}`) || 0)
  })
  const pausedAt = await phone.evaluate(() => window.__pausedAt)
  ok(pausedAt > 0, `重连前该有游标(实际 ${pausedAt}）`)

  await api(C.page, () => window.api.remote.setConfig({ enabled: false }))
  await until(async () => (await api(C.page, () => window.api.remote.status())).connected === 0, {
    timeout: 8000,
    label: '手机掉线'
  })

  // 断着的时候干点活 —— 这几句手机一条都收不到
  const missed = '手机不在的时候说的那句'
  await C.page.evaluate((t) => window.api.butler.send(t), missed)

  // 服务回来 → 手机自动重连 → 报游标 → 补齐
  await api(C.page, () => window.api.remote.setConfig({ enabled: true }))
  await until(async () => (await api(C.page, () => window.api.remote.status())).connected === 1, {
    timeout: 20000,
    label: '手机重新连上'
  })
  await phone.waitForFunction((t) => document.getElementById('butlerchat')?.textContent?.includes(t), missed, { timeout: 15000 })
  ok(true, '错过的那句补回来了')

  // 游标向前推进了(不是每次重连都从头补)
  const now = await phone.evaluate(() => Number(sessionStorage.getItem(`selena.remote.seq.${location.origin}`) || 0))
  ok(now > pausedAt, `游标应前进(${pausedAt} → ${now}）`)
})

// ★ 第 4 期的门面:手机上看得见电脑上那段对话的**历史**。
//   历史来自磁盘上的冷底稿(`tab-cold/`)—— 不要求有窗口、不要求会话还活着。
await check('MC1', '主对话:列出电脑上的对话,点进去看得见历史', async () => {
  if (!phone) return ok(false, '手机端没起来')
  await phone.evaluate(() => document.querySelector('[data-tab="chat"]').click())
  try {
    await phone.waitForFunction(() => document.querySelectorAll('.crow').length > 0, null, { timeout: 8000 })
  } catch {
    const dbg = {
      pane: await phone.evaluate(() => document.getElementById('pane-chat')?.innerText.replace(/\s+/g, ' ').slice(0, 160)),
      projs: await api(C.page, () => window.api.remote.status()).then(() => null).catch(() => null),
      tabs: (await api(C.page, () => window.api.store.load())).tabs.map((t) => `${t.id}/${t.projectId}`)
    }
    return ok(false, `列表空。pane=「${dbg.pane}」 电脑上的 tabs=${JSON.stringify(dbg.tabs)}`)
  }
  ok((await phoneText()).includes('给老板做个落地页'), '列表里应有那段对话')

  await phone.click('.crow__go[data-open="tab-cold"]')
  await phone.waitForFunction(() => !!document.getElementById('chat'), null, { timeout: 8000 })
  const t = await phoneText()
  ok(t.includes('帮我做个落地页'), '看得见你说过的话')
  ok(t.includes('做好了,你看看右边'), '看得见她回过的话')
  // ★ 冷底稿存的 kind 是 `assistant`,事件流里是 `assistant-text` —— 混起来的后果是整段
  //   历史空白,而界面上看着就像"这段对话本来就没内容"。上面两条就是钉它的。
  // ★ 2026-08-05 起工具那一行是**一张卡**(命令 / 改了哪个文件 / 输出),不再是一行状态 ——
  //   用户拍板要"和电脑端一致、节点之间有连接线"。这条种子刻意**没有 toolUseId**,所以它
  //   顺带钉住"盘上缺字段也照样画"(见 linesFromLog 里那条注释)。
  ok(t.includes('新建文件'), '工具那一行也在')
  const tl = await phone.evaluate(() => ({
    cards: document.querySelectorAll('.tl--tool').length,
    rail: getComputedStyle(document.querySelectorAll('.tl')[1] ?? document.body, '::before').display
  }))
  eq(tl.cards, 1, '它是一张工具卡')
  eq(tl.rail, 'block', '相邻的时间线行之间有连接线')
})

// ★ 接缝:历史(磁盘)之后的实时事件要接得上,而且**接在后面**不是覆盖。
await check('MC2', '打开着的那一段,电脑上新说的话当场接上去', async () => {
  if (!phone) return ok(false, '手机端没起来')
  const line = '再加一个报名表单'
  await C.page.evaluate(
    (t) => window.api.agent.send('tab-cold', t, { projectId: 'general', displayText: t }),
    line
  )
  await phone.waitForFunction((t) => document.getElementById('chat')?.textContent?.includes(t), line, { timeout: 10000 })
  // 历史还在(不是被实时那条冲掉了)
  ok((await phoneText()).includes('帮我做个落地页'), '历史应仍在')
})

// ★ 手机上「＋ 新对话」。难点不在生成 id,在于 `tabs[]` **只有渲染层能写** ——
//   main 只记存根,窗口开着走广播、没窗口攒着等认领。这条验的是有窗口那条路真的落地了。
await check('MC4', '手机上新开一段,电脑那边真的多出一条对话', async () => {
  if (!phone) return ok(false, '手机端没起来')
  // 上一条停在某段对话里 —— 再点一下当前 tab 就回列表(iOS 惯例,顺带把这条也验了)。
  await phone.evaluate(() => document.querySelector('[data-tab="chat"]').click())
  await phone.waitForFunction(() => !!document.querySelector('[data-hist]'), null, { timeout: 8000 })
  const before = (await api(C.page, () => window.api.store.load())).tabs.length

  // 2026-08-10 起开一段新的**只有输入框这一条路**(顶上那颗「＋ 新对话」拆了):在列表页
  // 打一句话按发送,停在「全部」时先弹一张「这句话开在哪个项目」的单子 —— 手机上常常是
  // 站在路边开一段,那时想选的恰恰不是默认那个。第一行标着「默认」且已经打了勾,
  // 所以不想选的人仍然只多点一下。
  await phone.evaluate(() => {
    const box = document.getElementById('say')
    box.value = '手机上新开的第一句'
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  await phone.waitForFunction(() => document.querySelectorAll('[data-sendproj]').length > 0, null, { timeout: 8000 })
  const picker = await phone.evaluate(() => ({
    n: document.querySelectorAll('[data-sendproj]').length,
    // ★ 默认必须是**最上面那个**,而且看得见是它(不是藏在代码里的一个兜底)。
    firstIsDefault: document.querySelector('[data-sendproj]')?.classList.contains('is-on') === true,
    saysDefault: (document.getElementById('sendproj')?.textContent ?? '').includes('默认'),
    // ★ 单子还敞着的时候**一个字都不许清** —— 取消是一条真路径,清早了那句话就没了。
    stillTyped: document.getElementById('say').value
  }))
  ok(picker.n > 0, `该列出项目(实际 ${picker.n} 个)`)
  ok(picker.firstIsDefault && picker.saysDefault, `最上面那个该是默认并标出来(实际 ${JSON.stringify(picker)}）`)
  eq(picker.stillTyped, '手机上新开的第一句', '还没挑完之前,输入框里那句话要原封不动')
  await phone.click('[data-sendproj]')
  await phone.waitForFunction(() => document.getElementById('sendproj').hidden === true, null, { timeout: 8000 })
  eq(await phone.evaluate(() => document.getElementById('say').value), '', '挑完那一下才清框(不然会发两遍)')

  // 手机上当场进了那一段(并说清落在哪个项目里)
  await phone.waitForFunction(() => !!document.getElementById('chat'), null, { timeout: 8000 })
  ok((await phoneText()).includes('新对话 · 在「'), '要讲清楚落在哪个项目里')

  // 电脑那边 tabs[] 真的多了一条(渲染层认领 → store:save)
  await until(async () => (await api(C.page, () => window.api.store.load())).tabs.length === before + 1, {
    timeout: 10000,
    label: '电脑上多出一条对话'
  })
  const t = (await api(C.page, () => window.api.store.load())).tabs.at(-1)
  ok(/^tab-r-/.test(t.id), `id 该是远程发的号(实际 ${t.id}）`)
  ok(!!t.projectId, '要落在某个项目里')
})

await check('MC5', '回到列表:新那段在里面,而且按项目分组', async () => {
  if (!phone) return ok(false, '手机端没起来')
  await phone.click('#back')
  await phone.waitForFunction(() => document.querySelectorAll('.crow').length > 0, null, { timeout: 8000 })
  // 种子里那段和新开那段都在;别的项目的会带上「在「X」里」的节头
  ok((await phoneText()).includes('给老板做个落地页'), '原来那段还在')
})

await check('MC3', '从手机说一句,电脑那边收得到(走的是同一条会话)', async () => {
  if (!phone) return ok(false, '手机端没起来')
  // ⚠️ 得先**真的进到那一段**才行。输入框(#say)现在是常驻节点、只是在列表页 hidden,
  //    所以不能拿它当"进去了"的判据 —— 那样会在列表页就往下走,而在列表页发消息
  //    等于新开一段,runId 当然对不上(这条断言因此假失败过一次)。
  await phone.click('.crow__go[data-open="tab-cold"]')
  await phone.waitForFunction(() => !!document.getElementById('chat'), null, { timeout: 8000 })
  const heard = []
  await C.page.evaluate(() => {
    window.__mainHeard = []
    window.api.agent.onEvent((ev) => {
      if (ev.kind === 'user') window.__mainHeard.push(`${ev.runId}:${ev.text}`)
    })
  })
  const line = '从手机说给主对话的一句'
  await phone.evaluate((t) => {
    const box = document.getElementById('say')
    box.value = t
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  }, line)
  await until(async () => (await C.page.evaluate(() => window.__mainHeard)).some((x) => x === `tab-cold:${line}`), {
    timeout: 10000,
    label: '桌面收到手机说给主对话的那句'
  })
  ok(true, `runId 对得上(${heard.length >= 0})`)
})

// ★ 版式定稿里最容易被"顺手改回去"的三条,各钉一条:
//   ① 列表页**也能直接打字**(2026-08-04 拍板;原型阶段那儿只有语音球,而"只能说话"
//      在开会时、在安静的地方等于这一屏用不了);
//   ② 语音那一排**定高** —— 状态文字曾经挂在球下面,一出现整排就抬高、输入框和球跟着跳;
//   ③ 值班条**没事就整行不渲染**,不是留空位。
// ★ 用户实测报的:"新建的能看到,历史很多看不到" —— 我原先把 `chat.list`(电脑上**开着的
//   标签页**)当成了全部,而历史会话在 `~/.claude/projects` 里,桌面上是另一个地方(左侧
//   「历史」)。这条守住"两节都在、历史那节是只读的"。
// ★ 装到主屏(PWA)。⚠️ 我一度判断这条路走不通(standalone 点不了自签证书警告页)——
//   **用户实测证伪了**,装到桌面照常能用。这条守住那三样东西真的发得出去,别哪天被
//   静态资源的白名单挡掉了都没人发现。
await check('MP1', '装到主屏要的东西都在:manifest / 图标 / apple meta', async () => {
  const m = await httpsGet('/manifest.webmanifest')
  ok(m.ok && m.code === 200, `manifest 取得到(${m.code ?? m.err}）`)
  const j = JSON.parse(m.body)
  eq(j.display, 'standalone', 'display')
  ok(Array.isArray(j.icons) && j.icons.length >= 2, '至少两档图标')
  // ★ 180 是 iPhone @3x 主屏图标的原生尺寸。以前只有 192、让 iOS 自己缩。
  const icons = await Promise.all(['/icon-180.png', '/icon-192.png', '/icon-512.png'].map(httpsGet))
  for (const [i, got] of icons.entries()) {
    ok(got.ok && got.code === 200, `第 ${i + 1} 档图标取得到(${got.code ?? got.err}）`)
  }
  // ★ **这条是 2026-08-05「加到主屏没带图标」那次留下的。** 图标和 manifest 一度和别的响应
  //   一样吃 `no-store` —— 而"装到主屏"恰恰要 iOS 把图标**存进书签库**。这个头对这两类的
  //   安全收益是 0(能连上端口就能 GET),所以放开;别哪天为了统一又把它们扫回 no-store。
  for (const p of ['/icon-180.png', '/manifest.webmanifest']) {
    const cc = await httpsHeaders(p, 'cache-control')
    ok(!cc.includes('no-store'), `${p} 不是 no-store(实际 "${cc}"）`)
  }
  const html = await httpsGet('/')
  // ⚠️ **先把注释剥掉再找。** index.html 里那几段注释本身就在讲 manifest / apple-touch-icon /
  //   `sizes="180x180"` —— 而 vite 把 HTML 注释原样留在产物里,于是 `includes()` 会被**注释**
  //   满足。2026-08-05 加"180 那一档"这条断言时被这个骗过一次:把那行 `<link>` 整行删掉,
  //   探针照样全绿(变异验证当场抓到的)。同一个坑对上面两条老断言也成立,一起收进来。
  const doc = html.body.replace(/<!--[\s\S]*?-->/g, '')
  ok(doc.includes('manifest.webmanifest'), 'html 里引了 manifest')
  ok(doc.includes('apple-touch-icon'), 'html 里有 apple-touch-icon')
  ok(doc.includes('sizes="180x180"'), 'apple-touch-icon 报了 180 这一档')
  // ★ 少了这条 iOS 拿不到 manifest —— 而症状是"加到主屏之后图标是网页截图、还带地址栏"
  ok((await httpsHeaders('/')).includes('manifest-src'), 'CSP 放行了 manifest')
})

await check('MH1', '「以前的对话」自成一节,而且明说只能看', async () => {
  if (!phone) return ok(false, '手机端没起来')
  await phone.evaluate(() => {
    const t = document.querySelector('[data-tab="chat"]')
    t.click()
    if (!document.querySelector('[data-hist]')) t.click()
  })
  await phone.waitForFunction(() => !!document.querySelector('[data-hist]'), null, { timeout: 8000 })
  const t = await phoneText()
  // 临时 profile 里没有真历史,所以只断言"这两件事是分开的" —— 有历史时才出那一节。
  ok(t.includes('全部对话'), '开着的那节在')
  const hist = await api(C.page, () => window.api.agent.sessions()).catch(() => [])
  if (!Array.isArray(hist) || hist.length === 0) return ok(true, '这个 profile 没有历史,分节契约由上一条覆盖')
  await phone.click('[data-hist]')
  await phone.waitForFunction(() => document.querySelectorAll('[data-hopen]').length > 0, null, { timeout: 8000 })
  await phone.click('[data-hopen]')
  await phone.waitForFunction(() => document.body.innerText.includes('只能看'), null, { timeout: 8000 })
  ok(true, '历史那段明说只读')
})

// ⚠️ **必须排在 MU1 之前**。MU1 装假麦克风真按住录一次,而那一段静音识别不出来 ⇒
//    `voiceMsg` 留在那儿 ⇒ paintVoice 把 `#say` 整个让位给状态盒子(hidden)。而 `focus()`
//    对 hidden 的元素是**静默空操作** —— 排在后面时这条会以 "waitForFunction 超时" 变红,
//    而那个红看着像"多行态没做成",其实是前置状态不对。已经栽过一次,别再挪回去。
await check('MU6', '★ 聚焦 = 多行态:输入框摊满键盘上面那片,语音球换成发送键', async () => {
  if (!phone) return ok(false, '手机端没起来')
  // 先把这一屏摆到会话列表上(和 MU1 同一个起点),否则 pane-chat 可能是详情页。
  await phone.evaluate(() => {
    const t = document.querySelector('[data-tab="chat"]')
    t.click()
    if (!document.querySelector('[data-hist]')) t.click()
  })
  await phone.waitForFunction(() => !!document.querySelector('[data-hist]'), null, { timeout: 8000 })
  // 2026-08-12 用户拍板的那两条。判据全**量盒子**,不看类名 —— 类挂上了而样式没吃到
  // (被别的规则盖掉、或者壳还是 grid 于是 flex:1 无效)是这一带最典型的假绿。
  const before = await phone.evaluate(() => ({
    hidden: !!document.getElementById('say').hidden,
    voice: Math.round(document.querySelector('.voice').getBoundingClientRect().height),
    pane: Math.round(document.getElementById('pane-chat').getBoundingClientRect().height),
    label: document.getElementById('orb').getAttribute('aria-label'),
    send: document.getElementById('orb').classList.contains('is-send'),
    tag: document.getElementById('say').tagName,
    pickHidden: !!document.getElementById('pick').hidden,
    // 收起态:「＋」在输入框**左边**(这一版没动它,所以这条同时是"别把收起态改坏了"的看门人)
    pickRight: Math.round(document.getElementById('pick').getBoundingClientRect().right),
    sayLeft: Math.round(document.getElementById('say').getBoundingClientRect().left)
  }))
  eq(before.tag, 'TEXTAREA', '输入框得是 textarea —— input 压根摊不成多行')
  // 前提写成断言:hidden 的框 focus() 不了,而那时下面的超时会伪装成"多行态没做成"(见上面那段)。
  eq(before.hidden, false, '前提:输入框此刻得是露着的(hidden 的框 focus() 是空操作)')
  ok(!before.send, '前提:没聚焦时那颗键是语音球')
  eq(before.label, '按住说话', '前提:没聚焦时的名字')
  ok(before.pane > before.voice, `前提:平时内容区比输入排高(实际 ${before.pane} vs ${before.voice})`)
  eq(before.pickHidden, false, '前提:这一屏「＋」得露着(待办屏它整个 hidden,量不到盒子)')
  ok(
    before.pickRight <= before.sayLeft,
    `收起态「＋」该还在输入框左边(右缘 ${before.pickRight} vs 框左缘 ${before.sayLeft})`
  )

  await phone.evaluate(() => document.getElementById('say').focus())
  await phone.waitForFunction(() => document.querySelector('.shell')?.classList.contains('is-compose'), null, {
    timeout: 5000
  })
  const on = await phone.evaluate(() => ({
    voice: Math.round(document.querySelector('.voice').getBoundingClientRect().height),
    pane: Math.round(document.getElementById('pane-chat').getBoundingClientRect().height),
    box: Math.round(document.getElementById('say').getBoundingClientRect().height),
    label: document.getElementById('orb').getAttribute('aria-label'),
    send: document.getElementById('orb').classList.contains('is-send'),
    // 摊开之后按钮该沉在底边(和收起时同一个位置),不该飘到框的半空里
    orbBottom: Math.round(document.getElementById('orb').getBoundingClientRect().bottom),
    voiceBottom: Math.round(document.querySelector('.voice').getBoundingClientRect().bottom),
    // 「＋」跳到右列顶上(2026-08-12 用户拍板)。量三件事:在框右边、和框顶齐、和发送键同一列。
    pick: (() => {
      const r = document.getElementById('pick').getBoundingClientRect()
      return { left: Math.round(r.left), top: Math.round(r.top), cx: Math.round(r.left + r.width / 2) }
    })(),
    sayRight: Math.round(document.getElementById('say').getBoundingClientRect().right),
    sayTop: Math.round(document.getElementById('say').getBoundingClientRect().top),
    orbCx: (() => {
      const r = document.getElementById('orb').getBoundingClientRect()
      return Math.round(r.left + r.width / 2)
    })()
  }))
  // ⚠️ 收尾放 `finally`:上面任何一条断言红了都会**抛**(harness 里 ok(false) 就地终止这一条),
  //    而多行态一留在那儿,后面每一条"按住语音球"的检查都会挂 —— 那颗键此刻是发送键,
  //    pointerdown 压根不进录音。已经栽过一次:MU6 一红,MU1 和 M6 跟着超时变红,
  //    看着像三处坏了,其实只坏了一处。
  try {
    ok(on.voice > before.voice * 2, `摊开后输入排该高得多(${before.voice} → ${on.voice})`)
    ok(on.pane <= 1, `内容区该让位到 0(实际 ${on.pane})`)
    ok(on.box > 100, `输入框自己也得跟着长高,不只是那一排(实际 ${on.box})`)
    ok(on.label === '发送' && on.send, `那颗键该变成发送(class ${on.send} / 名字「${on.label}」)`)
    ok(on.voiceBottom - on.orbBottom <= 14, `发送键该沉在底边(距底 ${on.voiceBottom - on.orbBottom}px)`)
    // ★ 多行态下「＋」的位置。三条都量盒子:少了任何一条,"挂上了 grid 但某一格放错"都能装成绿。
    ok(on.pick.left >= on.sayRight, `「＋」该在输入框右边(左缘 ${on.pick.left} vs 框右缘 ${on.sayRight})`)
    ok(
      Math.abs(on.pick.top - on.sayTop) <= 1,
      `「＋」该和输入框顶部对齐(键顶 ${on.pick.top} vs 框顶 ${on.sayTop})`
    )
    ok(
      Math.abs(on.pick.cx - on.orbCx) <= 1,
      `「＋」该和发送键同一列(中线 ${on.pick.cx} vs ${on.orbCx})`
    )
  } finally {
    await phone.evaluate(() => document.getElementById('say').blur())
    await phone
      .waitForFunction(() => !document.querySelector('.shell')?.classList.contains('is-compose'), null, {
        timeout: 5000
      })
      .catch(() => {})
  }
  const off = await phone.evaluate(() => ({
    voice: Math.round(document.querySelector('.voice').getBoundingClientRect().height),
    label: document.getElementById('orb').getAttribute('aria-label')
  }))
  eq(off.voice, before.voice, '失焦后整排高度要**逐像素**回到原样')
  eq(off.label, '按住说话', '失焦后那颗键回到语音球')
})

// ⚠️ 同 MU6:必须排在 MU1 之前(录一次之后 `#say` 会让位给状态盒子,focus() 变空操作)。
//
// 2026-08-12 用户实测的那个 bug:多行态下点「＋」→「立即回到首页状态,并没有触发选择图片的
// 对话框」。原因是那一下先把输入框的焦点抢走 ⇒ blur ⇒ `is-compose` 掉 ⇒ 整排从占满一屏缩回
// 58px、这颗键从右上角跳到左下角 ⇒ `click` 落在共同祖先上,压根没进 handler(见 main.ts)。
// 所以这条**必须用真实指针**(mouse.click 走 CDP,焦点转移、preventDefault 都是真的),
// 用 `pick.click()` 那种 JS 调用一律绿 —— 它压根不产生 pointerdown,验不到这个 bug。
await check('MU7', '★ 多行态下点「＋」:真的去开选图对话框,而且这一屏不塌回去', async () => {
  if (!phone) return ok(false, '手机端没起来')
  await phone.evaluate(() => document.getElementById('say').focus())
  await phone.waitForFunction(() => document.querySelector('.shell')?.classList.contains('is-compose'), null, {
    timeout: 5000
  })
  // 把 `#file.click` 换成一个计数器:真让它弹的话,原生选文件对话框会把这台"手机"卡死。
  // 换掉的是**方法本身**而不是监听 click:后者拦不住 `.click()` 的默认行为,一样有弹窗风险。
  await phone.evaluate(() => {
    const f = document.getElementById('file')
    window.__realPickClick = f.click.bind(f)
    window.__pickClicks = 0
    f.click = () => {
      window.__pickClicks++
    }
  })
  try {
    const box = await phone.evaluate(() => {
      const r = document.getElementById('pick').getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    })
    await phone.mouse.click(box.x, box.y)
    const after = await phone.evaluate(() => ({
      clicks: window.__pickClicks,
      compose: !!document.querySelector('.shell')?.classList.contains('is-compose'),
      focused: document.activeElement?.id ?? ''
    }))
    // 恰好一次:pointerup 开一次、后面那记合成 click(detail=1)不该再开一次(重复弹窗)。
    eq(after.clicks, 1, '选图对话框该正好被叫起一次')
    ok(after.compose, '点「＋」不该把多行态弄掉(掉了就是焦点被抢走,那颗键当场从手指底下跑了)')
    eq(after.focused, 'say', '焦点该还在输入框上 —— 键盘不该收起来')
  } finally {
    await phone.evaluate(() => {
      const f = document.getElementById('file')
      if (window.__realPickClick) f.click = window.__realPickClick
      document.getElementById('say').blur()
    })
    await phone
      .waitForFunction(() => !document.querySelector('.shell')?.classList.contains('is-compose'), null, {
        timeout: 5000
      })
      .catch(() => {})
  }
})

await check('MU1', '列表页也能直接打字,而且语音那排按住前后不跳', async () => {
  if (!phone) return ok(false, '手机端没起来')
  await phone.evaluate(() => {
    const t = document.querySelector('[data-tab="chat"]')
    t.click()
    // 已经在对话里的话再点一下回列表(iOS 惯例的 tap-to-pop)
    if (!document.querySelector('[data-hist]')) t.click()
  })
  await phone.waitForFunction(() => !!document.querySelector('[data-hist]'), null, { timeout: 8000 })
  // ★ 2026-08-04 拍板改的:原型阶段这一层刻意**没有**输入框("在列表上打字没有收件人"),
  //   而用户实测说"只能输语音"—— 收件人其实是确定的(发出去就新开一段)。这条钉住它是可见的,
  //   而且占位符**说清落在哪个项目里**(那件事不能悄悄发生)。
  const say = await phone.evaluate(() => {
    const i = document.getElementById('say')
    return { hidden: !!i?.hidden, ph: i?.placeholder ?? '' }
  })
  eq(say.hidden, false, '列表页的输入框该看得见')
  ok(/说点什么/.test(say.ph), `占位符该说这句话会去哪(实际:「${say.ph}」)`)

  const h0 = await phone.evaluate(() => Math.round(document.querySelector('.voice').getBoundingClientRect().height))
  // 装个假麦克风,真按住一次
  await fakeMic(phone)
  const box = await (await phone.$('#orb')).boundingBox()
  await phone.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await phone.mouse.down()
  await phone.waitForFunction(() => document.getElementById('orb')?.classList.contains('is-listen'), null, { timeout: 5000 })
  const h1 = await phone.evaluate(() => Math.round(document.querySelector('.voice').getBoundingClientRect().height))
  await phone.mouse.up()
  await phone.waitForFunction(() => !document.getElementById('orb')?.classList.contains('is-listen'), null, { timeout: 15000 })
  const h2 = await phone.evaluate(() => Math.round(document.querySelector('.voice').getBoundingClientRect().height))
  eq(`${h1}/${h2}`, `${h0}/${h0}`, `按住前后整排高度(基准 ${h0}）`)
})

// ★ 2026-08-05 用户拍板:三屏顶上那个值班条胶囊全部去掉(太占地方),"她正在工作"改由
//   品牌条带表达。这条原来钉的是「值班条没事整行不渲染」—— 现在钉**它真的不在了**:
//   那 34px 是从 590px 的内容区里抢回来的,而"顺手又加一行顶栏文字"是最容易悄悄发生的回退。
await check('MU2', '三屏顶上都没有值班条胶囊了(那 34px 还给内容)', async () => {
  if (!phone) return ok(false, '手机端没起来')
  for (const tab of ['tasks', 'butler', 'chat']) {
    await phone.evaluate((t) => document.querySelector(`[data-tab="${t}"]`).click(), tab)
    // 等这一屏画完(内容区非空)再量,免得量在切换的空档上
    await until(async () => phone.evaluate((t) => (document.getElementById(`pane-${t}`)?.textContent ?? '').length > 0, tab), {
      timeout: 8000,
      label: `${tab} 屏画出来`
    })
    const m = await phone.evaluate(() => ({
      duty: !!document.getElementById('duty') || !!document.querySelector('.duty'),
      // 顶栏和内容区之间**只该有那条 2px 的发丝**。它的高度顺带钉住"没人在这儿又塞了一行字"。
      brand: Math.round(document.getElementById('brand')?.getBoundingClientRect().height ?? -1)
    }))
    ok(!m.duty, `${tab} 屏没有值班条`)
    eq(m.brand, 2, `${tab} 屏顶栏底下就是那条 2px 发丝`)
  }
})

// ★ 2026-08-05 用户:"表达正在工作的状态用那个品牌条带来实现,做成流光或者呼吸效果"。
//   电平的**取值**由单测钉(mobile 的 busy.test.ts);这儿钉的是另一半 —— **那个 class 到
//   CSS 之间的接线**。改个 keyframes 名、或者哪天把 `.brandline--work` 那条规则删掉,单测
//   照样全绿、界面照样长得对,只是**不动了** —— 只有量计算样式才看得见。
await check('MU5', '她在干活时品牌条带真的在流光(class 和 keyframes 接上了)', async () => {
  if (!phone) return ok(false, '手机端没起来')
  const m = await phone.evaluate(() => {
    const brand = document.getElementById('brand')
    if (!brand) return null
    const was = brand.className
    const read = (cls) => {
      brand.className = cls
      const s = getComputedStyle(brand)
      return { anim: s.animationName, layers: s.backgroundImage.split('linear-gradient').length - 1 }
    }
    const work = read('brandline brandline--work')
    const idle = read('brandline')
    brand.className = was
    // ⚠️ **`animationName` 只是"声明了什么名字",不代表那段 keyframes 真的存在。**
    //    把 `@keyframes sel-flow` 改个名(引用不动),上面两行照样全绿而界面**完全不动**
    //    —— 值班条那版的变异验证当场抓到过。所以还要从 CSSOM 里点一遍名字真的在。
    const frames = []
    for (const sheet of document.styleSheets) {
      let rules
      try { rules = sheet.cssRules } catch { continue }
      for (const r of rules) if (r.type === CSSRule.KEYFRAMES_RULE) frames.push(r.name)
    }
    return { work, idle, frames }
  })
  ok(!!m, '品牌条带在')
  eq(m.work.anim, 'sel-flow', '在干活 ⇒ 条带流光')
  ok(m.frames.includes('sel-flow'), `sel-flow 那段 keyframes 真的在(实际有 ${JSON.stringify(m.frames)}）`)
  // ★ 高光是**叠在**原来那道紫→金渐变上面的第二层 —— 只有两层都在,品牌痕迹才没被动效顶掉。
  //   `color-mix` 那层要是被整条声明作废(Safari < 16.2),这里会掉回 1 层,而那正是我们想知道的。
  eq(m.work.layers, 2, '在干活 ⇒ 底图那道渐变还在,高光叠在它上面')
  // ★ 闲着的时候**一动不动**。这条发丝是常驻元素,平时动着等于给界面加了个永久噪音源。
  eq(m.idle.anim, 'none', '闲着 ⇒ 条带不动')
  eq(m.idle.layers, 1, '闲着 ⇒ 只有那道静态渐变')
})

// ★ 2026-08-04 那一批版式改动。三条都是"改回去也不会有人立刻发现"的那种,所以各钉一条。
await check('MU3', '底部导航:照原生竖排,图标够大,按钮过 44pt 最小点击尺寸', async () => {
  if (!phone) return ok(false, '手机端没起来')
  const m = await phone.evaluate(() => {
    const btn = document.querySelector('.tabs__btn')
    const ic = btn?.querySelector('span')
    if (!btn || !ic) return null
    const b = btn.getBoundingClientRect()
    const i = ic.getBoundingClientRect()
    return {
      // 竖排的判据:图标的**垂直中线明显在按钮中线之上**(横排时两者基本重合)。
      col: b.top + b.height / 2 - (i.top + i.height / 2) > 4,
      h: Math.round(b.height),
      // 图标自己的大小 —— 这才是"菜单看着比原生小"的真正来源(见下面那段)。
      ic: Math.round(i.height)
    }
  })
  ok(!!m, '底部导航在')
  // ⚠️ **2026-08-05 从横排改回竖排**,08-03 那条"图标和文字横排"的断言已作废。
  //   换的理由不是横排算错了,是用户要"和其他 iPhone 原生 app 的菜单一样大" —— 原生 tab bar
  //   就是竖排(图标 25pt 在上、标签 10pt 在下),而横排里图标要和文字挤同一行、只能给 17px,
  //   **比原生小一半**。所以真正让人觉得小的是图标,不是文字。
  ok(m.col, '图标该在文字上面(不是和它挤同一行)')
  ok(m.ic >= 22, `图标要在原生那个量级上(25pt 左右,实际 ${m.ic}px)`)
  // ⚠️ 高度这条判据 08-05 换过两次:最早是 `h <= 46`("整排不占竖向空间"),后来去掉
  //   viewport-fit=cover 让安全区归零、那排塌回真正的 40px 低于 44pt,用户报「菜单太小、
  //   容易误触底部的系统按钮」。现在钉的是**最小点击尺寸**(44pt,这是它变大的理由),
  //   上限只用来拦"一路加码加成半屏高"。
  ok(m.h >= 44, `按钮高度要过 iOS 的 44pt 最小点击尺寸(实际 ${m.h}px)`)
  ok(m.h <= 72, `但别一路加码(实际 ${m.h}px)`)
})

await check('MU4', '助理屏底下没有「解除配对」那颗键', async () => {
  if (!phone) return ok(false, '手机端没起来')
  await phone.evaluate(() => document.querySelector('[data-tab="butler"]').click())
  await phone.waitForFunction(() => !!document.getElementById('butlerchat'), null, { timeout: 8000 })
  // ★ 不可逆的一下 + 手指最常划到的位置 = 误触的代价远大于省下的两步。
  //   解除/吊销一律回电脑上做(设置 → 手机 → 已配对的设备)。
  eq(await phone.evaluate(() => !!document.getElementById('unpair')), false, '「解除这台手机的配对」')
  ok(!(await phoneText()).includes('解除这台手机的配对'), '文案也不该还在')
})

await check('MC6', '对话列表写出"多久以前",而且拿不到时间时那一格是空的', async () => {
  if (!phone) return ok(false, '手机端没起来')

  // 造一份**真的**会话记录文件 —— 不造的话这条断言是空转的:种子里的段落没有记录文件,
  // 那一格全是空的,而"永远是空的"照样能让 `every()` 通过(那正是这个功能会静默失效的样子)。
  //
  // 位置由项目注册表说了算(`~/.claude/projects/<把非字母数字全压成 - 的 cwd>/<id>.jsonl`),
  // 而 harness 把 HOME 指到了 profile —— 所以这一步全部发生在临时目录里,碰不到真实的 ~/.claude。
  // ⚠️ 目录名**正着算**(从注册表里的 dir 算 slug),不去反解:那个编码是有损的。
  const reg = JSON.parse(readFileSync(join(C.profile, 'projects.json'), 'utf8'))
  const general = reg.projects.find((p) => p.kind === 'general')
  ok(!!general?.dir, `注册表里该有日常工作台(实际 ${JSON.stringify(reg.projects?.map((p) => p.kind))}）`)
  const slugDir = join(C.profile, '.claude', 'projects', general.dir.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(slugDir, { recursive: true })
  writeFileSync(join(slugDir, 'sess-timed-1.jsonl'), '{"type":"user","message":{"content":"随便说一句"}}\n')

  await phone.evaluate(() => {
    const t = document.querySelector('[data-tab="chat"]')
    t.click()
    if (!document.querySelector('[data-hist]')) t.click()
  })
  // 重新拉一次列表(刚写的那个文件要被 stat 到)
  await phone.evaluate(() => document.querySelector('[data-tab="chat"]').click())
  await until(
    async () =>
      phone.evaluate(() => document.querySelector('.crow__go[data-open="tab-timed"] .crow__at')?.textContent?.length > 0),
    { timeout: 8000, label: '有记录文件的那段显示出时间' }
  )

  const rows = await phone.evaluate(() =>
    Object.fromEntries(
      Array.from(document.querySelectorAll('.crow__go[data-open]'), (n) => [
        n.dataset.open,
        n.querySelector('.crow__at')?.textContent ?? '(没有那一格)'
      ])
    )
  )
  // 刚写的文件 ⇒ 相对时间(和电脑端左侧「历史」同一个算法:刚刚 / N 分钟前 / …)
  ok(/刚刚|分钟前|小时前|天前|周前/.test(rows['tab-timed']), `有记录的那段(实际「${rows['tab-timed']}」)`)
  // ★ 而没有记录文件的那段**是空的,不是 1970、也不是「刚刚」** —— 不知道就别显示。
  eq(rows['tab-cold'], '', `没有记录的那段该空着(实际「${rows['tab-cold']}」)`)

  // ★ 顺带钉住排序:动过的那段排在没动过的前面(手机上你找的几乎总是刚才那段,
  //   而 `tabs[]` 的顺序是标签条的摆放顺序,和"最近"没关系)。
  const order = await phone.evaluate(() => Array.from(document.querySelectorAll('.crow__go[data-open]'), (n) => n.dataset.open))
  ok(
    order.indexOf('tab-timed') < order.indexOf('tab-cold'),
    `新动过的该排前面(实际 ${JSON.stringify(order)}）`
  )
})

// ★ 2026-08-09 用户要的「会话增加关闭按钮,等同桌面端关 tab」。
//   为什么必须在**真的两个进程之间**验:关一段是两半的事 —— `tabs[]` 只有渲染层写得动
//   (main 往 `selena-state.json` 里塞会被下一次 `store:save` 整块覆写掉),SDK 子进程只有
//   main 关得掉。单测各自钉住了自己那一半,而"这两半接上了没有"只有这儿看得见。
//   ⚠️ 这条**放在所有用到 tab-cold 的检查之后** —— 它是破坏性的。
await check('MC7', '手机上关掉一段 = 电脑上那个标签页也没了(而且记录还在)', async () => {
  if (!phone) return ok(false, '手机端没起来')
  await phone.evaluate(() => document.querySelector('[data-tab="chat"]').click())
  await phone.waitForFunction(() => !!document.querySelector('.crow__x[data-close="tab-cold"]'), null, { timeout: 8000 })
  // ⚠️ **不能用 `phone.click()`** —— 那颗按钮平时是被跟手层**盖住**的(左滑才露出来,
  //    swipe-row.ts 的正题就是这个),playwright 的命中检测会一直等到超时,报的却是
  //    「元素可见可用但有东西挡着」,读起来像界面坏了。这儿直接 `.click()`:手势那一段
  //    (划开 / 一划到底 / 敞着时点标题只收起)由 phone-swipe-close-probe 的 SW1–SW9
  //    专门量,这一条要验的是**它按下去之后跨进程那一半**。
  //    此刻没有行敞着 ⇒ 不会被 capture 阶段那道「敞着时点别处只收起」吞掉。
  await phone.evaluate(() => document.querySelector('.crow__x[data-close="tab-cold"]').click())

  // ① 手机上当场就没了(先上屏再等回包 —— 一次往返里那行还杵着会被读成"没生效")
  await until(async () => phone.evaluate(() => !document.querySelector('[data-open="tab-cold"]')), {
    timeout: 8000,
    label: '那一行当场从手机列表上消失'
  })

  // ② 电脑那边**真的**少了一条 —— 不是只在手机上藏起来了。
  //    `store.load()` 读的是渲染层落盘的那份,所以这一条同时钉住了广播 → closeTab → 落盘整条链。
  await until(
    async () => (await api(C.page, () => window.api.store.load())).tabs.every((t) => t.id !== 'tab-cold'),
    { timeout: 10000, label: '电脑上的 tabs[] 里也没有它了' }
  )

  // ③ ★ **关掉 ≠ 删掉。** 会话记录还在磁盘上,「以前的对话」那一节仍然翻得到 ——
  //    这条一旦破了,手机上一次误点就是永久丢一段对话。
  //    路径正着算(同 MC6:从注册表里的 dir 算 slug,那个编码是有损的、不去反解)。
  const reg2 = JSON.parse(readFileSync(join(C.profile, 'projects.json'), 'utf8'))
  const dir2 = reg2.projects.find((p) => p.kind === 'general')?.dir ?? ''
  const rec = join(C.profile, '.claude', 'projects', dir2.replace(/[^a-zA-Z0-9]/g, '-'), 'sess-timed-1.jsonl')
  ok(existsSync(rec), '会话记录文件仍在(关的是标签页,不是记录)')
})

await check('M6', '推话键:说的话真的走到了主进程的识别入口', async () => {
  if (!phone) return ok(false, '手机端没起来')
  await fakeMic(phone)
  await phone.evaluate(() => { window.__fed = 0; window.__sent = 0 })
  const btn = await phone.$('#orb')
  ok(!!btn, '语音球在')
  const box = await btn.boundingBox()
  await phone.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await phone.mouse.down()
  await phone.waitForFunction(() => document.getElementById('orb')?.classList.contains('is-listen'), null, { timeout: 5000 })
  await phone.waitForTimeout(400) // 说 ~0.4 秒(假麦克风每 20ms 一帧)
  await phone.mouse.up()
  // ⚠️ 等的是**识别结束**,不是"盒子里有字" —— 那个盒子现在是常驻节点,识别中它写着
  //    「识别中…」,一上来就非空(这条因此假失败过一次)。
  await phone.waitForFunction(() => !document.getElementById('orb')?.classList.contains('is-busy'), null, { timeout: 15000 })
  const msg = await phone.evaluate(() => document.querySelector('.voice__box')?.textContent ?? '')
  // 主进程 stt.ts 在没密钥时的原话 —— 换成"太短了/没对上"就说明根本没走到那儿
  ok(/语音密钥|语音输入/.test(msg), `应是识别入口给的回话(实际:${msg}）`)
  ok(!/太短|没对上|还没连上/.test(msg), `不该在半路就被挡掉(实际:${msg}）`)
  // ★ 48k→16k 真的降了:发上线的字节 ≈ 喂进去的采样数 ÷ 3 × 2。不降的话是 3 倍,
  //   而那种坏法在识别端表现为"说什么都识别错",没人查得到这一层。
  const { fed, sent } = await phone.evaluate(() => ({ fed: window.__fed, sent: window.__sent }))
  ok(sent > 0, '真有 PCM 上线')
  const ratio = sent / (fed * 2)
  ok(Math.abs(ratio - 1 / 3) < 0.02, `重采样比例应约 1/3(实际 ${ratio.toFixed(3)}:${sent} 字节 / 喂了 ${fed} 采样)`)
  // 失败之后音频要留着 —— 用户的网络会间歇性黑洞,让他重说一遍是最糟的补救
  ok(await phone.evaluate(() => !!document.getElementById('vretry')), '应给「重发」')
  // ★ 主路径是**手机直连火山**,中继只是兜底。这个 profile 里没配密钥 ⇒ `stt.creds` 回 null
  //   ⇒ 安静回落到中继(上面那几条断言正是中继那条路走通的证据)。这里再钉一下"真的先问过
  //   直连" —— 否则接线断掉的样子就是"一切照常绿",而手机永远在走那条要跟 VPN 搏斗的老路。
  //   (审计在 runRemoteOp 里是**先记后办**,所以回 null 也留痕,正是我们要的:机密出门要有账。)
  const audit = await api(C.page, () => window.api.audit.list())
  ok(
    audit.some((e) => e.tool === 'stt.creds'),
    '手机应先问过一次语音凭据(直连优先),审计里要有 stt.creds'
  )
})

await check('M5', '吊销:手机立刻掉线,而且回到配对页', async () => {
  if (!phone) return ok(false, '手机端没起来')
  const st = await api(C.page, () => window.api.remote.status())
  const id = st.devices[st.devices.length - 1].id
  await api(C.page, (d) => window.api.remote.revoke(d), id)
  await phone.waitForFunction(() => document.body.innerText.includes('配对'), null, { timeout: 10000 })
  const t = await phoneText()
  ok(t.includes('配对'), `应回到配对页(实际:${t.replace(/\s+/g, ' ').slice(0, 100)}）`)
  // ★ 令牌也要被清掉 —— 留着一个已失效的凭据只会让下次启动白连一轮
  eq(await phone.evaluate(() => localStorage.getItem('selena.remote.auth')), null, 'localStorage 里的令牌')
})

// ★ M5 管的是「手机在场时被吊销」—— 服务端当场发 4001,一个明确的答案。
//   这一条是**另一半**,也正是原来会永远重连的那一半:手机不在场的时候被吊销(在兜里、
//   锁屏、ZeroTier 掉线、电脑重启),它回来时握手被 401 拒 —— 而浏览器交给页面的只有
//   `CloseEvent{code:1006}`,和"网断了"**一模一样**(HTTP 状态码规范上不暴露)。
//   没有 `/auth/check` 那次问询,它就一直退避重连、屏幕上一句「断开了」,人以为是网不好。
//
//   两端接起来只有 e2e 证得了:单测各证了一半(服务端那个端点、手机端那套判断),
//   而"关掉服务 → 期间吊销 → 重开 → 手机自己回来撞上 401"这条时序没有第二处能验。
await check('M5b', '手机不在场时被吊销:回来自动落到配对页,而且不再重连', async () => {
  if (!phone) return ok(false, '手机端没起来')

  // ① 先重新配对(M5 刚把令牌清了)。这次走**手输那 20 个字符**那条兜底路 ——
  //    扫码那条 M1 已经真跑过,两条各跑一次,谁坏了都看得见。
  const offer = await api(C.page, () => window.api.remote.pair())
  ok(offer && offer.code, '拿到新配对码')
  await phone.waitForSelector('#code', { timeout: 8000 })
  await phone.fill('#code', offer.code)
  await phone.click('#go')
  await phone.waitForFunction(() => document.querySelector('.shell')?.getAttribute('data-conn') === 'open', null, {
    timeout: 15000
  })
  const id = (await api(C.page, () => window.api.remote.status())).connectedIds[0]
  ok(!!id, '电脑侧看得见这台在线')

  // ② 制造"手机不在场":把服务关掉。手机于是进退避重连,而这期间**令牌一个字都不许动** ——
  //    探不通 ≠ 被吊销。清令牌是不可逆的一下(要走回电脑前重新生成配对码),
  //    在电脑只是睡了一觉的时候干这件事是这条链路上最气人的失效。
  await api(C.page, () => window.api.remote.setConfig({ enabled: false }))
  await until(async () => (await portOpen(PORT)) === false, { timeout: 8000, label: '端口关掉' })
  await phone.waitForFunction(() => document.querySelector('.shell')?.getAttribute('data-conn') !== 'open', null, {
    timeout: 10000
  })
  ok(await phone.evaluate(() => !!localStorage.getItem('selena.remote.auth')), '只是连不上时,令牌必须还在')
  ok(!(await phoneText()).includes('吊销'), '连不上不该被说成"被吊销"')

  // ③ 就在这期间吊销它(删记录不依赖服务在跑),然后把服务重新打开 —— 于是它回来时
  //    拿的是一张已经不存在的令牌,握手必被 401 拒。
  await api(C.page, (d) => window.api.remote.revoke(d), id)
  const back = await api(C.page, () => window.api.remote.setConfig({ enabled: true }))
  eq(back.state, 'running', `服务要重新起来(实际 ${back.state}:${back.message ?? ''}）`)

  // ④ 手机自己回来(退避上限 10s)→ 1006 → 问一次 /auth/check → 落到配对页。
  //    判据是**页面上说出了原因**:一个凭空出现的配对页只会让人以为 app 坏了。
  await phone.waitForFunction(() => document.body.innerText.includes('吊销'), null, { timeout: 30000 })
  ok(!!(await phone.$('#scan')), '应落在配对页(扫码那颗键在)')
  eq(await phone.evaluate(() => localStorage.getItem('selena.remote.auth')), null, '令牌被清掉')

  // ⑤ ★ 这一条是整件事的意义所在:重连必须**真的停了**,不是"慢了一点"。退避上限是 10s
  //    且此刻已经顶到上限,所以 12 秒里一条新 socket 都不该出现。判据用 CDP 看得见的
  //    真 WebSocket —— 问页面自己等于自问自答。
  let tries = 0
  const count = () => tries++
  phone.on('websocket', count)

  // ⚠️ **先证明这个判据活着。** "12 秒里 0 条"和"这个事件根本不上报"长得一模一样,而后者
  //    是一条永远绿的断言 —— 这次变异验证真撞上了:把 `giveUp` 退回改动前的样子,M5b 照样
  //    全绿(停止重连在 main.ts 那层还有一重 `conn.close()`),于是下面那条到底敏不敏感
  //    根本没被证过。所以先手动开一条(注定被 401 拒的)裸 socket,看计数动不动。
  await phone.evaluate(() => {
    new WebSocket(location.origin.replace(/^http/, 'ws') + '/ws', ['selena.v1'])
  })
  await until(async () => tries > 0, { timeout: 5000, label: 'websocket 事件真的上报' })
  tries = 0

  await phone.waitForTimeout(12_000)
  phone.off('websocket', count)
  eq(tries, 0, `被吊销之后不该再开 WebSocket(实际开了 ${tries} 条)`)
  eq((await api(C.page, () => window.api.remote.status())).connected, 0, '电脑侧在线数')
})

// ★ 手输那 20 个字符是**兜底**,不是主路径:纯随机大写字母数字,在手机上输错一次就得从头来。
//   (相机 App 扫码只在第一次好用 —— 之后页面装在主屏上,从图标进来的人够不到那条路。)
await check('MQ1', '配对页给了扫码那条路,而且解码器不进冷启动', async () => {
  if (!phone) return ok(false, '手机端没起来')
  // 上一条(M5 吊销)之后手机已经回到配对页了。
  await phone.waitForFunction(() => !!document.getElementById('scan'), null, { timeout: 8000 })
  ok(await phone.evaluate(() => !!document.getElementById('code')), '手输那条兜底路还在')
  ok(await phone.evaluate(() => document.getElementById('scanwrap')?.hidden === true), '取景框默认收起')
  // ★ `camera=()` 会让 getUserMedia 被浏览器**直接拒掉**,而报错长得像"用户没允许" ——
  //   能查很久。这一行是那个坑的看门狗。
  const pp = await httpsHeaders('/', 'permissions-policy')
  ok(/camera=\(self\)/.test(pp), `响应头该放行本页面用相机(实际 permissions-policy:「${pp}」)`)
  // ★ jsQR 130kB,**按需加载** —— 冷启动那个 <script> 里不许出现它。
  const html = (await httpsGet('/')).body
  const eager = [...html.matchAll(/assets\/([^"]+\.js)/g)].map((m) => m[1])
  ok(eager.length > 0, 'index.html 里该引到入口 JS')
  ok(!eager.some((f) => /jsQR/i.test(f)), `解码器不该在冷启动里(实际引了 ${JSON.stringify(eager)}）`)
})

group('手机远程 · 设置页')

await check('R6', '设置里有「手机」页,六个锚点都在', async () => {
  await openSettings(C.page, '手机')
  await C.page.waitForSelector('#set-remote', { timeout: 5000 })
  for (const a of ['remote', 'remote-pair', 'remote-cert', 'remote-devices', 'remote-network', 'remote-auto']) {
    ok(await C.page.$(`#set-${a}`), `锚点 #set-${a}`)
  }
})

await check('R7', '搜索「二维码」「iPhone」都能找到这一页', async () => {
  for (const q of ['二维码', 'iPhone', '配对']) {
    await C.page.fill('.settings__search', q)
    await C.page.waitForTimeout(120)
    const hits = await C.page.$$eval('.settings__navitem', (bs) => bs.map((b) => b.textContent))
    ok(hits.some((t) => t.includes('手机')), `搜「${q}」应命中「手机」页(实际 ${JSON.stringify(hits)}）`)
  }
  await C.page.fill('.settings__search', '')
  await closeOverlay(C.page)
})

group('手机远程 · 中继入口收窄')

/** 带 SNI 的一次请求,顺带取对端证书的 SAN。`agent:false`:每次新握手,别复用别的 SNI 的连接。 */
function tlsProbe(path, servername) {
  const ca = readFileSync(join(C.profile, 'remote-tls', 'ca.crt'))
  return new Promise((resolve) => {
    const r = httpsRequest({ host: ADDR, port: PORT, path, ca, agent: false, timeout: 6000, ...(servername ? { servername } : {}) }, (res) => {
      const san = res.socket.getPeerCertificate().subjectaltname ?? ''
      res.resume()
      res.on('end', () => resolve({ ok: true, code: res.statusCode, san }))
    })
    r.on('timeout', () => { r.destroy(); resolve({ ok: false, err: 'timeout' }) })
    r.on('error', (e) => resolve({ ok: false, err: `${e.code ?? ''} ${e.message}`.trim() }))
    r.end()
  })
}

// ★ 单测(phone-server.test.ts)是自己手搓 deps 把两张证书递进去的 —— phone-ipc 那条"签中继那张、
//   一起递给服务端"的接线只有在真应用里走 setConfig 才验得到。漏递的症状:中继 SNI 上落回直连那张,
//   握手按主机名校验失败。
await check('R7b', '配了中继:中继 SNI 上只给中继域名那张证书、/health 404;直连照旧', async () => {
  if (!ran) return ok(false, '服务没起来,跳不过去')
  const RELAY_HOST = 'relay.probe.cn'
  const s = await api(C.page, (r) => window.api.remote.setConfig({ relayHosts: [r] }), `${RELAY_HOST}:443`)
  eq(s.state, 'running', `改中继后要重启回来(实际 ${s.state}:${s.message ?? ''}）`)
  ok(existsSync(join(C.profile, 'remote-tls', 'relay-leaf.crt')), '签出了 relay-leaf.crt')
  const viaRelay = await tlsProbe('/health', RELAY_HOST)
  ok(viaRelay.ok, `中继 SNI 握手要成(实际:${viaRelay.err ?? ''}）`)
  if (viaRelay.ok) {
    eq(viaRelay.san, `DNS:${RELAY_HOST}`, '中继 SNI 上的证书 SAN')
    eq(viaRelay.code, 404, '中继上 /health 不放行')
  }
  const auth = await tlsProbe('/auth/check', RELAY_HOST)
  eq(auth.code, 401, '中继上 /auth/check 走到了鉴权(不是被闸挡掉)')
  const direct = await tlsProbe('/health')
  eq(direct.code, 200, '直连 /health')
  ok(!String(direct.san).includes(RELAY_HOST), `直连那张不含中继名字(实际 ${direct.san})`)
  const back = await api(C.page, () => window.api.remote.setConfig({ relayHosts: [] }))
  eq(back.state, 'running', '撤掉中继后照常跑')
})

group('手机远程 · 关掉是真关掉')

await check('R8', '关掉开关:端口立刻没了', async () => {
  if (!ran) return ok(false, '服务没起来,跳不过去')
  const s = await api(C.page, () => window.api.remote.setConfig({ enabled: false }))
  eq(s.state, 'off', '状态')
  eq(s.url, '', 'URL 清空')
  // ★ 判据是端口,不是那个布尔 —— 只翻开关不关 socket 是最容易犯、也最难发现的半吊子。
  eq(await portOpen(PORT), false, '端口')
})

// ⚠️ report() 不收参数、也不负责关应用 —— 照既有探针的收尾来,否则进程挂着不退
// (第一次就是这么"跑了 420 秒没输出"的:它跑完了,只是没退)。
await C.app.close()
rmSync(C.profile, { recursive: true, force: true })
process.exit(report() ? 0 : 1)
