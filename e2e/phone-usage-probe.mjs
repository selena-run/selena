// 手机顶栏那颗账号用量。
//
// **为什么这条要 e2e**:它的两个坏法单测都够不着,而且都不报错 ——
//  ① **顶栏挤塌**。那一行里已经有标题、连接状态、项目切换器,再塞两格百分比。挤成什么样
//     只有真布局说了算(pillHtml 返回的字符串永远是"对"的)。这里量的是真实几何:标题还
//     剩多少宽、pill 有没有被推到第二行、有没有把项目切换器顶出屏幕。
//  ② **冷启动那一眼**。PWA 从主屏图标进来每次都是新的 browsing context,内存里一个字都
//     不留 —— 这颗 pill 全靠 localStorage 打底。"缓存没读上"的表现是顶栏空着,而它和
//     "这个账号本来就没有套餐窗口"长得一模一样。
//
// 刻意**不依赖真实账号数据**:`account.usage` 在这台机器上会去问真的 Claude Code(没有活
// 会话时还会自己起一段 idle 会话探测),e2e 里既慢又不可控。所以这里灌一份缓存进去,验的
// 恰好是"取不到真数时它还能不能好好活着"—— 那正是手机上最常发生的一种情况(锁屏回来、
// 电脑睡着、VPN 抖一下)。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/phone-usage-probe.mjs

import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, api, check, group, report, ok, eq } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const PORT = 47405
const ADDR = '127.0.0.1'

/** 灌进手机 localStorage 的那份"上一次的数"。5 小时快满了(要验变色那条)。 */
const CACHED = {
  available: true,
  subscriptionType: 'max',
  windows: [
    { key: 'five_hour', label: 'Session · 5 小时', utilization: 92, resetsAt: new Date(Date.now() + 41 * 60_000).toISOString() },
    { key: 'seven_day', label: 'Weekly · 7 天', utilization: 45, resetsAt: new Date(Date.now() + 51 * 3600_000).toISOString() },
    // per-model 的周窗口:**pill 上不占格子,面板里要列出来**。
    { key: 'model:Fable', label: 'Weekly · Fable', utilization: 3, resetsAt: null }
  ]
}

const M = await launchApp({ seed: defaultSeed() })

group('手机顶栏的账号用量')

const ran = await api(M.page, ({ addr, port }) => window.api.remote.setConfig({ address: addr, port, enabled: true }), {
  addr: ADDR,
  port: PORT
})
ok(ran && ran.state === 'running', `服务起来了(实际 ${JSON.stringify(ran)})`)

const offer = await api(M.page, () => window.api.remote.pair())
ok(offer && offer.url, '拿到配对地址')

// 假手机 —— 同 phone-file-probe 那三条(放行自签证书 / show:true+opacity:0 / 不给 preload)。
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
        partition: 'persist:selena-e2e-phone-usage'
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

// 灌缓存 → 重载。**必须是重载,不是直接调内部函数**:要验的就是"新的一次冷启动第一帧
// 有没有东西",而 UsageBar 只在构造时读一次缓存。
await check('PU1', '冷启动:上一次的数从 localStorage 里回来了', async () => {
  await phone.evaluate((u) => localStorage.setItem('selena.usage', JSON.stringify(u)), CACHED)
  await phone.reload()
  await phone.waitForFunction(() => document.getElementById('usage') && !document.getElementById('usage').hidden, null, {
    timeout: 15000
  })
  const got = await phone.evaluate(() => ({
    text: document.getElementById('usage')?.textContent?.replace(/\s+/g, ' ').trim(),
    label: document.getElementById('usage')?.getAttribute('aria-label'),
    legs: document.querySelectorAll('#usage .usage__leg').length
  }))
  eq(got.legs, 2, `pill 上就两格,per-model 的不占位(实际「${got.text}」)`)
  ok(/5h 92%/.test(got.text ?? ''), `5 小时那格在前(实际「${got.text}」)`)
  ok(/7d 45%/.test(got.text ?? ''), `7 天那格在后(实际「${got.text}」)`)
  ok((got.label ?? '').includes('5 小时 92%'), `无障碍那一句要念得出谁是谁(实际「${got.label}」)`)
})

// ★ 这条是整个探针的正主:单测断言不了"挤没挤塌"。
await check('PU2', '顶栏没被挤塌:钉在正中,标题还看得见', async () => {
  const box = await phone.evaluate(() => {
    const r = (sel) => {
      const e = document.querySelector(sel)
      if (!e || e.hidden) return null
      const b = e.getBoundingClientRect()
      return { x: Math.round(b.x), right: Math.round(b.right), w: Math.round(b.width), top: Math.round(b.top), h: Math.round(b.height) }
    }
    return { row: r('.topbar__row'), title: r('#title'), usage: r('#usage'), proj: r('#proj'), vw: innerWidth }
  })
  ok(box.usage, 'pill 要在')
  // 同一行:两者的顶边差不该超过一行的高度。换行的话 pill 会掉到标题下面。
  ok(Math.abs(box.usage.top - box.title.top) < box.title.h, `pill 和标题应在同一行(usage.top=${box.usage.top} title.top=${box.title.top})`)
  ok(box.usage.right <= box.vw, `pill 不能出屏(right=${box.usage.right} vw=${box.vw})`)
  // ★ 2026-08-08 用户拍板:这颗要**居中**。判据是屏幕正中,不是"剩余空间的正中" ——
  //   后者(flex + auto margin)会让它跟着标题长短左右漂,而漂动的东西读起来就是不稳。
  //   ±2px 容差留给亚像素。
  const mid = (box.usage.x + box.usage.right) / 2
  ok(Math.abs(mid - box.vw / 2) <= 2, `pill 应钉在屏幕正中(中点 ${mid}px / 半屏 ${box.vw / 2}px)`)
  // 标题被压得只剩一点点的话,会话标题就一个字都读不出来了。
  // **110px 是量出来的底线,不是拍的**:21px 字号下约 5 个汉字 + 省略号。
  // ⚠️ 居中之前这里是 140px(pill 靠右,标题吃掉所有剩余)。`1fr auto 1fr` 之后两侧等宽,
  //    标题少了约 20px —— 那是"钉在正中"的标价,用户拍板要的就是它。
  ok(box.title.w >= 110, `标题至少还剩 110px(实际 ${box.title.w}px / 屏宽 ${box.vw}px)`)
  // 项目切换器在 pill 右边,而且没被顶出去。
  if (box.proj) {
    ok(box.proj.x >= box.usage.right, `项目切换器应在 pill 右边(usage.right=${box.usage.right} proj.x=${box.proj.x})`)
    ok(box.proj.right <= box.vw, `项目切换器不能被顶出屏(right=${box.proj.right} vw=${box.vw})`)
  }
})

// ★ 三列 grid 最容易静默坏掉的一处:中间那格空出来时,右边那组会**自动流进中间列** ——
//   表现是项目切换器时不时跑到屏幕正中,而 CSS 一声不吭。防它的是三条显式 grid-column,
//   而那三行删掉之后单测、typecheck、lint 全绿,只有真布局看得出来。
await check('PU6', '用量取不到时,右边那组不许滑到中间去', async () => {
  const got = await phone.evaluate(() => {
    const u = document.getElementById('usage')
    const proj = document.getElementById('proj')
    const before = Math.round(proj.getBoundingClientRect().right)
    u.hidden = true // 取不到数 / 这个账号没有套餐窗口,paint() 就是这么做的
    const after = Math.round(proj.getBoundingClientRect().right)
    u.hidden = false
    return { before, after, vw: innerWidth }
  })
  // 右上角那颗**一步都不该动**:它在第 3 列,中间列宽度归零不关它的事。
  ok(Math.abs(got.after - got.before) <= 1, `pill 隐藏后项目切换器不该移位(前 ${got.before}px → 后 ${got.after}px)`)
  ok(got.after > got.vw / 2, `它必须还在右半边(right=${got.after} 半屏=${got.vw / 2})`)
})

await check('PU3', '快满了看得出来:92% 那格变红,条也跟着长', async () => {
  const got = await phone.evaluate(() => {
    const legs = Array.from(document.querySelectorAll('#usage .usage__leg'))
    return legs.map((l) => ({
      high: l.classList.contains('is-high'),
      color: getComputedStyle(l).color,
      barW: l.querySelector('.usage__bar')?.getBoundingClientRect().width ?? 0,
      fillW: l.querySelector('.usage__bar > i')?.getBoundingClientRect().width ?? 0
    }))
  })
  eq(got[0].high, true, '92% 应该进高位')
  eq(got[1].high, false, '45% 不该')
  ok(got[0].color !== got[1].color, `高位那格要换色(实际 ${got[0].color} vs ${got[1].color})`)
  // 条宽是按百分比算的,量一下比例对不对(±6% 容差:两格各自 round 过,宽度也就十几像素)。
  const ratio = got[0].fillW / got[0].barW
  ok(Math.abs(ratio - 0.92) < 0.06, `条长要对得上数字(实际 ${(ratio * 100).toFixed(0)}%)`)
})

await check('PU4', '点开:每个窗口都列上,还写着几点重置', async () => {
  await phone.evaluate(() => document.getElementById('usage')?.click())
  await phone.waitForFunction(() => !document.getElementById('usagemenu')?.hidden, null, { timeout: 5000 })
  const got = await phone.evaluate(() => {
    const m = document.getElementById('usagemenu')
    const b = m.getBoundingClientRect()
    return {
      rows: m.querySelectorAll('.usagemenu__row').length,
      text: m.textContent.replace(/\s+/g, ' ').trim(),
      right: Math.round(b.right),
      left: Math.round(b.left),
      vw: innerWidth
    }
  })
  eq(got.rows, 3, `三个窗口一个都不少(pill 上只有两格是因为放不下)(实际「${got.text}」)`)
  ok(got.text.includes('Weekly · Fable'), 'per-model 的周窗口要在面板里')
  // ⚠️ **只钉精度分档,不钉具体数字** —— harness 跑在加速时钟档上,node 这边算好的
  //    「41 分钟后」到手机那边渲染时已经走掉几分钟了。数字对不对是 shared/usage.test.ts
  //    的地盘(纯函数、假时钟);这儿要证的是"两格用了不同精度、而且真的画在行里"。
  ok(/\d+ 分钟后重置/.test(got.text), `5 小时那格精确到分钟(实际「${got.text}」)`)
  ok(/\d+ 天( \d+ 小时)?后重置/.test(got.text), `7 天那格给到天/小时(实际「${got.text}」)`)
  // ★ 手上这份是从缓存里捞的、还没跟电脑对上号 —— 必须明说。不说的话,一个断了网的手机
  //   就在拿着几小时前的数字装成实时的,而人正是靠它决定还能不能再甩一件事下去。
  ok(got.text.includes('上一次的数'), `旧数要明说(实际「${got.text}」)`)
  ok(got.left >= 0 && got.right <= got.vw, `面板不能出屏(left=${got.left} right=${got.right} vw=${got.vw})`)
})

await check('PU5', '整条路上没有控制台报错', () => {
  eq(errs.length, 0, `控制台应干净(实际 ${JSON.stringify(errs.slice(0, 3))})`)
})

// 出一张图给人看观感 —— 断言说不出"这一行读起来挤不挤"。
await new Promise((r) => setTimeout(r, 400))
const dataUrl = await M.app.evaluate(async () => (await globalThis.__phone.webContents.capturePage()).toDataURL())
const shotPath = process.env.PROBE_SHOT ?? join(M.profile, 'phone-usage.png')
writeFileSync(shotPath, Buffer.from(dataUrl.split(',')[1], 'base64'))
console.log('截图:', shotPath)

await api(M.page, () => window.api.remote.setConfig({ enabled: false }))
await M.app.close()
rmSync(M.profile, { recursive: true, force: true })
process.exit(report() ? 0 : 1)
