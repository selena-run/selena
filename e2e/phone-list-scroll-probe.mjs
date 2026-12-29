// 手机端对话列表:点进一段再返回,**回到原来那个位置**吗 —— 用户 2026-08-08 报
// 「返回时默认显示列表底部」。
//
// 为什么必须是 e2e:这条 bug 的机制整个在**布局**里,jsdom 一个字都答不出 ——
// 列表和对话**共用同一个滚动容器**(`.pane`),点进去时对话那一屏还强制贴了底
// (chat-view 的 jumpToEnd),返回时列表虽然重画了,浏览器只把 `scrollTop` 夹进新的
// `scrollHeight`,于是列表停在底部附近。判据只能是真实的 scrollTop / 行的视口坐标,
// 而这两样都要求有真实高度 —— 单测里 scrollHeight 恒等于 0,这个 bug 在那儿不存在。
//
// 断言刻意钉两样:①`scrollTop` 回到原值;②点走的那一行仍在**视口里同一个高度上**
// (只钉 scrollTop 的话,列表若重排了,数字对了人看到的仍然不是原来那块)。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/phone-list-scroll-probe.mjs

import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, api, check, group, report, ok, eq } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const PORT = 47407
const ADDR = '127.0.0.1'

// 30 段 —— 要的就是"列表长到滚得动"(390×844 的屏上一行约 64px,30 行 ≈ 1900px)。
// 每段都给一句问一句答:没有 preview 的行会矮一截,而行高正是这份探针的量具。
const N = 30
const state = {
  version: 1,
  activeTabId: 'tab-00',
  tabs: Array.from({ length: N }, (_, i) => ({
    id: `tab-${String(i).padStart(2, '0')}`,
    title: `第 ${i + 1} 段对话`,
    // 每段 12 轮 —— **详情页必须滚得动**,不然点进去 scrollTop 停在 0,返回时列表看着
    // 也在原位,这份探针就成了永远绿的假测(第一版就是这样,一轮问答撑不满一屏)。
    log: Array.from({ length: 12 }, (_, k) => [
      { id: k * 2 + 1, kind: 'user', text: `第 ${i + 1} 段第 ${k + 1} 轮我问的那句话` },
      { id: k * 2 + 2, kind: 'assistant', text: `第 ${i + 1} 段第 ${k + 1} 轮她答的那句话,写长一点。`.repeat(6) }
    ]).flat()
  }))
}

const M = await launchApp({ seed: { ...defaultSeed(), 'selena-state.json': state } })

group('手机端:从一段对话返回,列表回到原位')

const ran = await api(M.page, ({ addr, port }) => window.api.remote.setConfig({ address: addr, port, enabled: true }), {
  addr: ADDR,
  port: PORT
})
ok(ran && ran.state === 'running', `服务起来了(实际 ${JSON.stringify(ran)})`)
const offer = await api(M.page, () => window.api.remote.pair())
ok(offer && offer.url, '拿到配对地址')

// 假手机 = 同一个 Electron 里另开的窗(照 phone-markdown-probe 那份;三条注意事项同那儿:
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
        partition: 'persist:selena-e2e-phone-listscroll'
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

/** 这一屏的一份读数。`maxScroll` 用来证明"回到的不是底部"这件事有意义。 */
const measure = () =>
  phone.evaluate(() => {
    const pane = document.getElementById('pane-chat')
    const rows = Array.from(pane.querySelectorAll('[data-open]'))
    const paneTop = pane.getBoundingClientRect().top
    return {
      rows: rows.length,
      scrollTop: pane.scrollTop,
      maxScroll: pane.scrollHeight - pane.clientHeight,
      // 每一行相对**内容区上沿**的位置 —— 绝对坐标带着顶栏高度,读起来没有意义。
      tops: Object.fromEntries(
        rows.map((r) => [r.querySelector('.crow__t')?.textContent ?? '?', r.getBoundingClientRect().top - paneTop])
      )
    }
  })

await check('PS1', '列表长到滚得动(不然这份探针什么都没测)', async () => {
  await phone.waitForFunction((n) => document.querySelectorAll('[data-open]').length >= n, N, { timeout: 10000 })
  const m = await measure()
  eq(m.rows, N, `该有 ${N} 行`)
  ok(m.maxScroll > 800, `列表该明显溢出(实际可滚 ${m.maxScroll}px)`)
  eq(m.scrollTop, 0, '刚进来该在顶上')
})

// 滚到中间,记下此刻在视口上沿的是哪一行、它在哪个高度。
let before
let target
await check('PS2', '往下滚一段,点开当中那一行', async () => {
  await phone.evaluate(() => {
    document.getElementById('pane-chat').scrollTop = 700
  })
  await new Promise((r) => setTimeout(r, 120))
  before = await measure()
  ok(before.scrollTop > 600, `该真的滚下去了(实际 ${before.scrollTop}px)`)
  ok(before.maxScroll - before.scrollTop > 300, `刻意不停在底部(离底还有 ${before.maxScroll - before.scrollTop}px)`)
  // 挑一行**此刻看得见的**点进去 —— 视口里 0~200px 之间那一行。
  target = Object.entries(before.tops).find(([, top]) => top > 0 && top < 200)?.[0]
  ok(!!target, `该找得到一行可见的(实际 ${JSON.stringify(before.tops).slice(0, 200)})`)
  await phone.evaluate((t) => {
    const row = Array.from(document.querySelectorAll('[data-open]')).find(
      (r) => r.querySelector('.crow__t')?.textContent === t
    )
    row.click()
  }, target)
  await phone.waitForFunction(() => document.querySelectorAll('.msg').length > 0, null, { timeout: 10000 })
})

await check('PS3', '进去这一下照旧贴底(别把"打开看最新那句"修坏了)', async () => {
  await new Promise((r) => setTimeout(r, 200))
  const m = await phone.evaluate(() => {
    const pane = document.getElementById('pane-chat')
    return { scrollTop: pane.scrollTop, max: pane.scrollHeight - pane.clientHeight }
  })
  ok(m.max > 100, `详情该滚得动(实际可滚 ${m.max}px)`)
  ok(m.max - m.scrollTop <= 2, `该贴在底部(离底 ${m.max - m.scrollTop}px)`)
})

await check('PS4', '★ 返回:回到点走时那个位置,而不是列表底部', async () => {
  await phone.evaluate(() => document.getElementById('back')?.click())
  await phone.waitForFunction((n) => document.querySelectorAll('[data-open]').length >= n, N, { timeout: 10000 })
  await new Promise((r) => setTimeout(r, 200))
  const after = await measure()
  ok(
    Math.abs(after.scrollTop - before.scrollTop) <= 2,
    `scrollTop 该回到 ${before.scrollTop}(实际 ${after.scrollTop};底部是 ${after.maxScroll})`
  )
  // ★ 光看数字不够:列表要是重排了,数字对了人看到的仍然不是原来那块。
  ok(
    Math.abs((after.tops[target] ?? -9999) - before.tops[target]) <= 2,
    `「${target}」该还在视口同一个高度(之前 ${before.tops[target]},现在 ${after.tops[target]})`
  )
  // 这条是"这次修的到底是什么"的反面证据:旧代码在这儿读到的就是 maxScroll。
  ok(after.maxScroll - after.scrollTop > 300, `不该是列表底部(离底 ${after.maxScroll - after.scrollTop}px)`)
})

await check('PS5', '再来一次(状态是一次性的,不会把之后的普通重画也拽走)', async () => {
  await phone.evaluate(() => {
    document.getElementById('pane-chat').scrollTop = 200
  })
  await new Promise((r) => setTimeout(r, 120))
  // 换个项目/重画列表这类事不该跳 —— 这里用"展开以前的对话"那一下代劳(它会重画整屏)。
  await phone.evaluate(() => document.querySelector('[data-hist]')?.click())
  await new Promise((r) => setTimeout(r, 200))
  const m = await measure()
  ok(Math.abs(m.scrollTop - 200) <= 2, `列表里的普通重画不该动视口(实际 ${m.scrollTop})`)
})

ok(errs.length === 0, `手机端不该有控制台报错(实际 ${JSON.stringify(errs.slice(0, 3))})`)

// 出一张图给人看观感(断言看不出"回来的是不是那一块")。
// ⚠️ 不能用 `phone.screenshot()` —— 假手机窗是 opacity:0,那条路在不可见窗口上不返回。
const snap = async (name) => {
  await new Promise((r) => setTimeout(r, 400))
  const dataUrl = await M.app.evaluate(async () => (await globalThis.__phone.webContents.capturePage()).toDataURL())
  const f = join(process.cwd(), 'e2e', 'shots', name)
  writeFileSync(f, Buffer.from(dataUrl.split(',')[1], 'base64'))
  console.log('截图:', f)
}
await snap('phone-list-scroll-back.png')

await api(M.page, () => window.api.remote.setConfig({ enabled: false }))
await M.app.close()
if (process.env.SELENA_E2E_KEEP !== '1') rmSync(M.profile, { recursive: true, force: true })
process.exit(report() ? 0 : 1)
