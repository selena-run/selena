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
//
// 「手机」由探针自己扮:照 iOS 端 `Net/` 那套走 —— 钉 CA 的 HTTPS 配对、令牌走 subprotocol 的
// WebSocket、断线带游标重连。这里验的是**电脑这一侧**在真应用里的接线;屏幕上的事归
// `ios/SelenaTests` 和 `ios/SelenaUITests`。

import { connect } from 'node:net'
import { rmSync, readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { request as httpsRequest } from 'node:https'
import WebSocket from 'ws'
import { launchApp, api, check, group, report, eq, ok, until, openSettings, closeOverlay } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const PORT = 47399
const ADDR = '127.0.0.1'

/** 手机钉的就是这一张(二维码里带着它的指纹)。 */
const caPem = () => readFileSync(join(C.profile, 'remote-tls', 'ca.crt'))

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
function httpsGet(path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve) => {
    const r = httpsRequest({ host: ADDR, port: PORT, path, method, headers, ca: caPem(), timeout: 6000 }, (res) => {
      let b = ''
      res.on('data', (d) => (b += d))
      res.on('end', () => resolve({ ok: true, code: res.statusCode, body: b, headers: res.headers }))
    })
    r.on('timeout', () => { r.destroy(); resolve({ ok: false, err: 'timeout' }) })
    r.on('error', (e) => resolve({ ok: false, err: `${e.code ?? ''} ${e.message}`.trim() }))
    r.end(body)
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
// 没窗口时手机上接回来、还没被认领的那段(MC8b)。记录文件刻意不造:临时 profile 的路径要起来才知道。
seed['remote-tabs.json'] = [
  { id: 'tab-r-claimed', projectId: 'general', createdAt: new Date().toISOString(), title: '开窗前接回的', sessionId: 'sess-gone', past: { sessionId: 'sess-gone', items: 2 } }
]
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

group('手机远程 · 设置页')

// ⚠️ 排在发消息的那些前面:这个 profile 没登录,一发消息桌面就弹「登录 Claude」,盖住设置按钮。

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

group('手机远程 · 当一回手机,真跑一遍')

/** 用配对码换令牌(iOS 端 `Pairing.swift` 走的就是这一步)。 */
async function claim(code) {
  const r = await httpsGet('/pair/claim', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'Selena/1 CFNetwork Darwin (iPhone)' },
    body: JSON.stringify({ code, label: '探针手机' })
  })
  return { ...r, json: r.ok && r.body ? JSON.parse(r.body) : null }
}

/**
 * 一条手机连接。`evs` 是连上以来收到的全部广播,`seq` 是游标(断线后拿它重连)。
 * 握手被拒时 `opened` 解成 HTTP 状态码,连上时解成 'open'。
 */
function connectPhone(token, since) {
  const p = { evs: [], seq: 0, resumed: null, closed: null }
  const waits = new Map()
  const ws = new WebSocket(`wss://${ADDR}:${PORT}/ws`, ['selena.v1', `tok.${token}`], { ca: caPem() })
  p.ws = ws
  p.opened = new Promise((resolve) => {
    ws.on('unexpected-response', (_q, res) => resolve(res.statusCode))
    ws.on('error', (e) => resolve(`${e.code ?? ''} ${e.message}`.trim()))
    ws.on('message', (data) => {
      const m = JSON.parse(String(data))
      if (m.t === 'welcome') {
        p.welcome = m
        ws.send(JSON.stringify({ t: 'hello', proto: 1, ...(since ? { since } : {}) }))
      } else if (m.t === 'resumed') {
        p.resumed = m
        p.seq = m.seq
        resolve('open')
      } else if (m.t === 'ev') {
        p.evs.push(m)
        p.seq = m.seq
      } else if (m.t === 'res') {
        waits.get(m.id)?.(m)
        waits.delete(m.id)
      }
    })
  })
  ws.on('close', (code) => (p.closed = code))
  let n = 0
  /** 发一条请求,等同 id 的回包;`ms` 内没人理 ⇒ `null`(服务端静默丢弃)。 */
  p.raw = (msg, ms = 15000) =>
    new Promise((resolve) => {
      const id = `p${++n}`
      const t = setTimeout(() => resolve(null), ms)
      waits.set(id, (m) => {
        clearTimeout(t)
        resolve(m)
      })
      if (typeof msg === 'function') msg(id)
      else ws.send(JSON.stringify({ ...msg, id }))
    })
  p.req = async (op, arg) => {
    const m = await p.raw({ t: 'req', op, arg })
    if (!m) throw new Error(`${op} 没有回包`)
    if (!m.ok) throw new Error(`${op} 被拒:${m.error}`)
    return m.data
  }
  /** 收到过某条对话事件吗。 */
  p.heard = (runId, text) =>
    p.evs.filter((e) => e.channel === 'agent:event' && e.payload.runId === runId && e.payload.kind === 'user' && e.payload.text === text)
      .length
  return p
}

let phone = null
let token = ''
const BUTLER = '__butler__' // = shared/butler.ts 的 BUTLER_RUN_ID

await check('M1', '拿配对码换到令牌、连上 WebSocket,电脑看得见是哪一台', async () => {
  if (!ran) return ok(false, '服务没起来,跳不过去')
  const offer = await api(C.page, () => window.api.remote.pair())
  const got = await claim(offer.code)
  eq(got.code, 200, `配对(实际 ${got.err ?? got.body}）`)
  token = got.json.token
  eq(token.length, 43, '令牌长度')
  ok(Array.isArray(got.json.hosts) && got.json.hosts.length > 0, '回包带候选地址(手机赛马用)')
  // 码是一次性的:同一个码再来一次必须不认。
  ok((await claim(offer.code)).code !== 200, '用过的码不能再配一台')
  // 落盘的只有哈希。
  for (const f of ['remote-config.json', 'remote-secrets.json']) {
    ok(!readFileSync(join(C.profile, f), 'utf8').includes(token), `${f} 里不许出现明文令牌`)
  }

  const p = connectPhone(token)
  eq(await p.opened, 'open', 'WebSocket 握手')
  phone = p
  ok(phone.welcome.hosts.length > 0, 'welcome 里带着直连地址')
  const st = await api(C.page, () => window.api.remote.status())
  eq(st.connected, 1, '电脑侧在线设备数')
  // 「哪一台」也要对得上,不只是「几台」—— 设备列表上那个在线圆点全靠它,
  // 标错行 = 吊销时按错行。
  eq(st.connectedIds.length, 1, '在线设备 id 列表长度')
  eq(st.connectedIds[0], got.json.deviceId, '在线的就是刚配的那台')
  ok(st.devices.some((d) => d.id === got.json.deviceId), '设备已入册')
})

await check('M2', '没有网页可看:根路径和静态文件一律 404,鉴权路由要令牌', async () => {
  if (!phone) return ok(false, '手机没连上')
  for (const p of ['/', '/index.html', '/manifest.webmanifest', '/assets/index.js']) {
    const r = await httpsGet(p)
    eq(r.code, 404, p)
    eq(r.body, '', `${p} 不该有内容`)
  }
  eq((await httpsGet('/auth/check')).code, 401, '没带令牌')
  eq((await httpsGet('/auth/check', { headers: { authorization: `Bearer ${token}` } })).code, 200, '带着令牌')
  const ca = await httpsGet('/ca.crt')
  eq(ca.body.trim(), String(caPem()).trim(), '手机取到的 CA 就是盘上那张')
})

await check('M4', '电脑上加一条待办,手机收到广播,清单里也有了', async () => {
  if (!phone) return ok(false, '手机没连上')
  const title = '远程推送探针'
  const has = async () => (await phone.req('tasks.list')).tasks.some((t) => t.title === title)
  eq(await has(), false, '开始时不该有这一条')
  const n = phone.evs.length
  await api(C.page, (t) => window.api.tasks.add({ title: t }), title)
  await until(async () => phone.evs.slice(n).some((e) => e.channel === 'tasks:event'), { timeout: 8000, label: '广播到了' })
  eq(await has(), true, '重新拉的清单里有它')
})

await check('M4b', '手机上办掉一件,电脑那边真的变了', async () => {
  if (!phone) return ok(false, '手机没连上')
  const list = async () => (await api(C.page, () => window.api.tasks.list())).tasks
  const target = (await list()).find((t) => !['DONE', 'CANCELLED'].includes(t.state))
  ok(!!target, '得有一条没办完的')
  await phone.req('tasks.complete', { id: target.id })
  const after = (await list()).find((t) => t.id === target.id)
  ok(['DONE', 'CANCELLED'].includes(after?.state), `主进程侧应已完成(实际 ${after?.state}）`)
})

// ★ 白名单是"默认拒绝"。删除**刻意不在表里** —— 远程的正常路径全都可逆。
await check('M4c', '表外的操作被静默丢弃,一条都不少', async () => {
  if (!phone) return ok(false, '手机没连上')
  const before = (await api(C.page, () => window.api.tasks.list())).tasks
  eq(await phone.raw({ t: 'req', op: 'tasks.remove', arg: { id: before[0].id } }, 1500), null, '表外的 op 不该有回包')
  eq((await api(C.page, () => window.api.tasks.list())).tasks.length, before.length, '待办条数')
  // 连接没因此断掉 —— 否则上面那个"没回包"可能只是线断了。
  ok(await phone.req('tasks.list'), '同一条连接照常能用')
})

await check('M7', '助理:待裁决列得出来,「加入清单」真的进了待办', async () => {
  if (!phone) return ok(false, '手机没连上')
  const snap = await phone.req('butler.snapshot')
  ok(snap.proposals.some((p) => p.id === 'p1'), `种子里那条候选在(实际 ${JSON.stringify(snap.proposals.map((p) => p.id))}）`)
  const before = (await api(C.page, () => window.api.tasks.list())).tasks.length
  await phone.req('butler.accept-proposal', { id: 'p1' })
  eq((await api(C.page, () => window.api.tasks.list())).tasks.length, before + 1, '待办条数')
  const left = (await api(C.page, () => window.api.butler.get())).proposals
  ok(!left.some((p) => p.id === 'p1'), '裁决过的候选应离开待裁决')
})

// ⚠️ 这里**刻意不发 `butler.send-reply`**:那一下会拿本机真实的 IM 凭据去发一条消息,不属于
//   零 token 套件。"发的是改过的那一版"由单测覆盖两半。
await check('M9', '回复草稿:原话和正文都带给手机,「不发了」真能收回', async () => {
  if (!phone) return ok(false, '手机没连上')
  const d = (await phone.req('butler.snapshot')).replyDrafts.find((x) => x.id === 'rd-1')
  eq(d?.quote, '这个阈值你什么时候给我', '在回哪一句')
  eq(d?.chatName, '架构运维组', '回给谁')
  eq(d?.text, '我下午给你', '正文')
  await phone.req('butler.discard-reply', { id: 'rd-1' })
  eq((await api(C.page, () => window.api.butler.get())).replyDrafts.length, 0, '草稿被丢掉')
})

// ★ 全 app **只有一段**秘书对话 —— 手机上说的话桌面也看得见,反过来也是。
//   ⚠️ 种子里模型地址是死的,所以她不会回话 —— 这里验的是 `user` 事件那一半。
await check('MB1', '助理对话是同一段:桌面发一句,手机收得到,历史里也有', async () => {
  if (!phone) return ok(false, '手机没连上')
  const line = '从电脑上说的一句话'
  await C.page.evaluate((t) => window.api.butler.send(t), line)
  await until(async () => phone.heard(BUTLER, line) === 1, { timeout: 10000, label: '手机收到桌面说的那句' })
  // 秘书那一屏靠这条打底:冷启动游标是 0,服务端不补,没有它整屏空白。
  const h = await phone.req('butler.history')
  ok(JSON.stringify(h.lines).includes(line), '历史里有这一句')
})

/** 桌面那一侧收到的 `user` 事件(`runId:text`)。 */
await C.page.evaluate(() => {
  window.__heard = []
  window.api.agent.onEvent((ev) => {
    if (ev.kind === 'user') window.__heard.push(`${ev.runId}:${ev.text}`)
  })
})
const desktopHeard = async (runId, text) => (await C.page.evaluate(() => window.__heard)).includes(`${runId}:${text}`)

await check('MB2', '反过来也成立:手机上说一句,桌面收得到,手机自己只收到一遍回声', async () => {
  if (!phone) return ok(false, '手机没连上')
  const line = '从手机上说的一句话'
  await phone.req('butler.send', { text: line })
  await until(() => desktopHeard(BUTLER, line), { timeout: 10000, label: '桌面收到手机说的那句' })
  // 手机那行是先乐观画上、再拿回声对掉的,回声多一条就会显示两遍。等一会儿再数:立刻数红不了。
  await new Promise((r) => setTimeout(r, 1000))
  eq(phone.heard(BUTLER, line), 1, '手机收到的回声条数')
})

// ★ 手机切后台 socket 就会被系统掐掉;这期间 agent 可能干完了一整轮活。没有续传的话,回来看到的
//   是一片空白 + 之后的零星事件,读起来像"她什么都没做"。
await check('MB3', '断线期间发生的事,带着游标重连后补得回来,而且不从头补', async () => {
  if (!phone) return ok(false, '手机没连上')
  const since = phone.seq
  ok(since > 0, `断线前该有游标(实际 ${since}）`)
  await api(C.page, () => window.api.remote.setConfig({ enabled: false }))
  await until(async () => phone.closed !== null, { timeout: 8000, label: '手机掉线' })
  const missed = '手机不在的时候说的那句'
  await C.page.evaluate((t) => window.api.butler.send(t), missed)
  await until(() => desktopHeard(BUTLER, missed), { timeout: 8000, label: '那句确实发生了' })
  await api(C.page, () => window.api.remote.setConfig({ enabled: true }))

  const p = connectPhone(token, since)
  eq(await p.opened, 'open', '重连')
  phone = p
  eq(p.resumed.gap, false, '没有断档')
  // 补齐的必须在 `resumed` 之前到(和实时帧不交叉)—— opened 是在 resumed 时解开的。
  eq(p.heard(BUTLER, missed), 1, '错过的那句补回来了')
  eq(p.heard(BUTLER, '从电脑上说的一句话'), 0, '游标之前的不重发')
  ok(p.seq > since, `游标应前进(${since} → ${p.seq}）`)
})

// ★ 历史来自磁盘上的冷底稿(`tab-cold/`)—— 不要求有窗口、不要求会话还活着。
await check('MC1', '主对话:列出电脑上的对话,打开看得见历史', async () => {
  if (!phone) return ok(false, '手机没连上')
  const rows = await phone.req('chat.list')
  ok(rows.some((r) => r.id === 'tab-cold' && r.title === '给老板做个落地页'), `列表里应有那段(实际 ${JSON.stringify(rows).slice(0, 200)}）`)
  // ★ 冷底稿存的 kind 是 `assistant`,事件流里是 `assistant-text` —— 混起来的后果是整段历史空白。
  const c = await phone.req('chat.open', { id: 'tab-cold' })
  const s = JSON.stringify(c.lines)
  for (const t of ['帮我做个落地页', '新建文件', '做好了,你看看右边']) ok(s.includes(t), `历史里该有「${t}」`)
  eq(c.lines.length, 3, '行数')
})

/** 临时 profile 里会话记录文件的位置。目录名从注册表里的 dir **正着算**(那个编码有损,不能反解)。 */
function recordFile(sessionId) {
  const reg = JSON.parse(readFileSync(join(C.profile, 'projects.json'), 'utf8'))
  const dir = reg.projects.find((p) => p.kind === 'general')?.dir ?? ''
  ok(!!dir, '注册表里该有日常工作台')
  return join(C.profile, 'claude-home', 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`)
}

// 排在发消息之前:一发消息 tab-cold 就有了会话记录,「没有记录」那一半就没得验了。
await check('MC6', '对话列表带"最后什么时候动过",没有记录文件的那段不瞎给', async () => {
  if (!phone) return ok(false, '手机没连上')
  // 造一份**真的**会话记录文件 —— 不造的话那一格全是空的,"永远是空的"这种坏法就测不出来。
  const f = recordFile('sess-timed-1')
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(f, '{"type":"user","message":{"content":"随便说一句"}}\n')
  const rows = await phone.req('chat.list')
  const at = (id) => rows.find((r) => r.id === id)?.at
  ok(Math.abs(Date.now() - at('tab-timed')) < 120_000, `有记录的那段该是刚才(实际 ${at('tab-timed')}）`)
  ok(!at('tab-cold'), `没有记录的那段该空着(实际 ${at('tab-cold')}）`)
})

await check('MC2', '电脑上新说的话当场推到手机,历史仍在', async () => {
  if (!phone) return ok(false, '手机没连上')
  const line = '再加一个报名表单'
  await C.page.evaluate((t) => window.api.agent.send('tab-cold', t, { projectId: 'general', displayText: t }), line)
  await until(async () => phone.heard('tab-cold', line) === 1, { timeout: 10000, label: '手机收到那句' })
  // 活着的对话,第一页只给权威日志里的那几行;更早的要拿游标再问一次才切回冷底稿
  // (iOS 的 `hasEarlierPages` 就是这么走的)。少了这一跳,会话开头永远翻不到。
  const c = await phone.req('chat.open', { id: 'tab-cold' })
  ok(JSON.stringify(c.lines).includes(line), '重新打开,新那句在')
  eq(c.isLogCursor, true, '第一页给的是日志游标')
  // 冷底稿落盘有去抖:新那句还没进盘时接缝会少给一行(chat-lines.ts 的 coldIndexForLastLines
  // 写明了,宁少勿重),所以等到齐。
  let s = ''
  const whole = async () => {
    s = JSON.stringify((await phone.req('chat.earlier', { id: 'tab-cold', cursor: 0, isLogCursor: true })).lines)
    return s.includes('帮我做个落地页') && s.includes('做好了,你看看右边')
  }
  await until(whole, { timeout: 10000, label: '往前翻得到完整的旧历史' })
  ok(!s.includes(line), '两页不重叠')
})

await check('MC3', '从手机说一句,电脑那边收得到(走的是同一条会话)', async () => {
  if (!phone) return ok(false, '手机没连上')
  const line = '从手机说给主对话的一句'
  await phone.req('chat.send', { id: 'tab-cold', text: line })
  await until(() => desktopHeard('tab-cold', line), { timeout: 10000, label: '桌面收到手机说给主对话的那句' })
})

// ★ 难点不在生成 id,在于 `tabs[]` **只有渲染层能写** —— main 只记存根,窗口开着走广播、
//   没窗口攒着等认领。这条验的是有窗口那条路真的落地了。
await check('MC4', '手机上新开一段,电脑那边真的多出一条对话', async () => {
  if (!phone) return ok(false, '手机没连上')
  const tabs = async () => (await api(C.page, () => window.api.store.load())).tabs
  const before = (await tabs()).length
  await phone.req('chat.new', { projectId: 'general' })
  await until(async () => (await tabs()).length === before + 1, { timeout: 10000, label: '电脑上多出一条对话' })
  const t = (await tabs()).at(-1)
  ok(/^tab-r-/.test(t.id), `id 该是远程发的号(实际 ${t.id}）`)
  eq(t.projectId, 'general', '落在哪个项目')
})

await check('MC7', '手机上关掉一段 = 电脑上那个标签页也没了,而会话记录还在', async () => {
  if (!phone) return ok(false, '手机没连上')
  await phone.req('chat.close', { id: 'tab-timed' })
  await until(async () => (await api(C.page, () => window.api.store.load())).tabs.every((t) => t.id !== 'tab-timed'), {
    timeout: 10000,
    label: '电脑上的 tabs[] 里也没有它了'
  })
  ok(!(await phone.req('chat.list')).some((r) => r.id === 'tab-timed'), '手机的列表里也没了')
  // ★ **关掉 ≠ 删掉。** 这条一旦破了,手机上一次误点就是永久丢一段对话。
  ok(existsSync(recordFile('sess-timed-1')), '会话记录文件仍在')
})

// ★ 手机上接着问旧对话:列得出、接成一条标签页、两边都看得见旧内容,再点一次回同一条。
await check('MC8', '历史会话:手机上接回来,电脑和手机都看得见旧内容,只开一条标签页', async () => {
  if (!phone) return ok(false, '手机没连上')
  const sid = '5e1e0a00-0000-4000-8000-000000000001'
  const f = recordFile(sid)
  mkdirSync(dirname(f), { recursive: true })
  const said = ['上周问的第一句', '上周的第一个回答', '上周问的第二句', '上周的第二个回答']
  const uuid = (i) => `5e1e0a00-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`
  const rows = said.map((text, i) => {
    const user = i % 2 === 0
    return JSON.stringify({
      parentUuid: i ? uuid(i - 1) : null,
      isSidechain: false,
      uuid: uuid(i),
      sessionId: sid,
      timestamp: new Date(Date.now() - 86_400_000 + i * 1000).toISOString(),
      type: user ? 'user' : 'assistant',
      message: user ? { role: 'user', content: text } : { role: 'assistant', content: [{ type: 'text', text }] }
    })
  })
  writeFileSync(f, rows.join('\n') + '\n')
  const hist = await phone.req('chat.history', { limit: 30 })
  const mine = hist.sessions.find((h) => h.id === sid)
  ok(mine && mine.projectId === 'general', `历史里该有那段(实际 ${JSON.stringify(hist).slice(0, 300)}）`)

  const [a, b] = await Promise.all([phone.req('chat.resume-session', { id: sid }), phone.req('chat.resume-session', { id: sid })])
  eq(b.id, a.id, '连点两下是同一条')
  const seen = (lines) => said.filter((t) => JSON.stringify(lines).split(t).length === 2).length
  eq(seen((await phone.req('chat.open', { id: a.id })).lines), 4, '手机上打开,旧的四句各一遍')

  const tabs = async () => (await api(C.page, () => window.api.store.load())).tabs.filter((t) => t.sessionId === sid)
  await until(async () => seen((await tabs())[0]?.log ?? []) === 4, { timeout: 10000, label: '电脑那条标签页里补出旧的四句' })
  eq((await tabs()).length, 1, '电脑上只有一条')
  // 落了盘之后再来一遍:认的是 tabs[] 里那条,不再是内存表。
  eq((await phone.req('chat.resume-session', { id: sid })).id, a.id, '再点一次还是那条')
  eq(seen((await phone.req('chat.open', { id: a.id })).lines), 4, '落盘后再打开,仍然各一遍')

  const line = '隔了一周接着问'
  await phone.req('chat.send', { id: a.id, text: line })
  await until(() => desktopHeard(a.id, line), { timeout: 10000, label: '桌面收到接着问的那句' })
  ok(/没找到/.test(await phone.req('chat.resume-session', { id: 'sess-none' }).then(() => '', (e) => String(e?.message ?? e))), '没有的那段说得清')
})

await check('MC8b', '开窗前接回的历史:认领成标签页,没读到旧记录也留了话', async () => {
  const t = (await api(C.page, () => window.api.store.load())).tabs.find((x) => x.id === 'tab-r-claimed')
  eq(t?.sessionId, 'sess-gone', '认领来的那条带着会话 id')
  ok(/没找到这次对话的历史记录|没能载入/.test(JSON.stringify(t?.log)), `该有一句说明(实际 ${JSON.stringify(t?.log)}）`)
})

// ★ 临时 profile 里没配火山密钥,所以 stt 会**立刻**回一句"还没配置密钥" —— 零 token、不联网,
//   而那句话本身就是"PCM 真的走到了识别那一步"的证据。
await check('M6', '语音:二进制 PCM 真的走到主进程的识别入口,要凭据有留痕', async () => {
  if (!phone) return ok(false, '手机没连上')
  const say = (bytes) =>
    phone.raw((id) => {
      phone.ws.send(JSON.stringify({ t: 'voice-begin', id }))
      for (let i = 0; i < bytes; i += 3200) phone.ws.send(Buffer.alloc(Math.min(3200, bytes - i), 7))
      phone.ws.send(JSON.stringify({ t: 'voice-end', id }))
    })
  const r = await say(16000) // 0.5 秒
  eq(r?.ok, false, '没配密钥该是失败')
  ok(/语音密钥|语音输入/.test(r.error), `应是识别入口给的回话(实际:${r.error}）`)
  // 对照:太短的在半路就被挡掉 —— 证明上面那句确实来自识别入口。
  ok(/太短/.test((await say(1600))?.error ?? ''), '太短的那段该在半路被挡')
  // 手机优先直连识别,先来问一次凭据;没配就回 null。机密出门要有账,回 null 也留痕。
  eq((await phone.req('stt.creds')) ?? null, null, '没配密钥时的凭据')
  const audit = await api(C.page, () => window.api.audit.list())
  ok(audit.some((e) => e.tool === 'stt.creds'), '审计里要有 stt.creds')
})

await check('M5', '在场时被吊销:当场以 4001 断开,旧令牌再也连不上', async () => {
  if (!phone) return ok(false, '手机没连上')
  const id = (await api(C.page, () => window.api.remote.status())).connectedIds[0]
  await api(C.page, (d) => window.api.remote.revoke(d), id)
  await until(async () => phone.closed !== null, { timeout: 8000, label: '手机掉线' })
  eq(phone.closed, 4001, '关闭码(手机据此回配对页)')
  eq(await connectPhone(token).opened, 401, '旧令牌重连')
})

// ★ M5 的另一半:手机不在场(锁屏、电脑重启)时被吊销。握手被拒在手机上和"网断了"长得一样,
//   靠 `/auth/check` 的 401 把两件事分开 —— 答错了手机就永远退避重连。
await check('M5b', '不在场时被吊销:服务回来后 /auth/check 答 401,没吊销时答 200', async () => {
  const offer = await api(C.page, () => window.api.remote.pair())
  const got = await claim(offer.code)
  eq(got.code, 200, '重新配对')
  const auth = { headers: { authorization: `Bearer ${got.json.token}` } }
  eq((await httpsGet('/auth/check', auth)).code, 200, '吊销前')
  await api(C.page, () => window.api.remote.setConfig({ enabled: false }))
  await until(async () => (await portOpen(PORT)) === false, { timeout: 8000, label: '端口关掉' })
  await api(C.page, (d) => window.api.remote.revoke(d), got.json.deviceId)
  const back = await api(C.page, () => window.api.remote.setConfig({ enabled: true }))
  eq(back.state, 'running', `服务要重新起来(实际 ${back.state}:${back.message ?? ''}）`)
  eq((await httpsGet('/auth/check', auth)).code, 401, '吊销后')
  eq(await connectPhone(got.json.token).opened, 401, '握手')
  eq((await api(C.page, () => window.api.remote.status())).connected, 0, '电脑侧在线数')
})

group('手机远程 · 中继入口收窄')

/** 带 SNI 的一次请求,顺带取对端证书的 SAN。`agent:false`:每次新握手,别复用别的 SNI 的连接。 */
function tlsProbe(path, servername) {
  const ca = caPem()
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
