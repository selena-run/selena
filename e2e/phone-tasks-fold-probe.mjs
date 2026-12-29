// 手机端待办屏:「以后」那一节**默认收起、点一下展开**吗 —— 用户 2026-08-05 提。
//
// 为什么必须是 e2e:这条改动值不值,全在**布局**里,而那三件事 jsdom 一件都答不了 ——
//   ① 节头当按钮之后,点击区是不是真的过了 iOS 的 44pt(底部导航那排从 40px 提到 54px
//      就是栽在这条上:当时靠 `env(safe-area-inset-bottom)` 凑出来的高度,安全区一归零
//      整排塌回 40px,而 CSS 里一个字都没变);
//   ② 那颗箭头是不是**真的转了**——`.chev--open` 挂上了但 CSS 没生效,单测照样全绿而屏幕上
//      箭头一直朝右(同「animationName 只是声明了名字、不代表 keyframes 存在」那条教训);
//   ③ **收起来到底省下了什么** —— 这条改动的理由是"以后那十几条把逾期/今天挤出首屏",
//      判据只能是"收起时这一屏滚不动、展开后才滚得动"。
//
// 单测(src/mobile/src/tasks-view.test.ts)钉的是另一半:默认值、计数、广播重画后状态不丢。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/phone-tasks-fold-probe.mjs

import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, api, check, group, report, ok, eq } from './harness.mjs'
import { defaultSeed, tasks, noAttention } from './seeds.mjs'

const PORT = 47404
const ADDR = '127.0.0.1'

const at = (dayOffset, h) => {
  const d = new Date()
  d.setDate(d.getDate() + dayOffset)
  d.setHours(h, 0, 0, 0)
  return d.toISOString()
}
const task = (id, title, scheduled) => ({
  id,
  title,
  state: 'TODO',
  tags: [],
  recurrence: null,
  createdAt: at(-3, 9),
  scheduled,
  source: { kind: 'manual' }
})

// ⚠️ 「今天」那两条用**今天 12:00**,不是「现在 + N 分钟」:bucketOf 只和午夜比,今天之内
//    任何时刻都算今天,而"现在 + 1 小时"夜里跑会跨到明天、掉进「以后」(种子里那条老坑)。
// 「以后」给 14 条 —— 要的就是"摊开着这一屏必须滚得动、收起来就不用滚"。
const seed = defaultSeed({
  // 会议/待办的主动提醒会往「需要你关注」里塞行、还会把桌面端抽屉推开,与这套断言无关。
  'butler.json': noAttention(),
  'tasks.json': tasks({
    tasks: [
      task('t-over', '交周报', at(-1, 9)),
      task('t-today-1', '和设计组对一版', at(0, 12)),
      task('t-today-2', '回邮件', at(0, 12)),
      ...Array.from({ length: 14 }, (_, i) => task(`t-later-${i}`, `以后再说的第 ${i + 1} 件事`, at(3 + i, 10)))
    ]
  })
})

const M = await launchApp({ seed })

group('待办「以后」默认折叠(手机)')

const ran = await api(M.page, ({ addr, port }) => window.api.remote.setConfig({ address: addr, port, enabled: true }), {
  addr: ADDR,
  port: PORT
})
ok(ran && ran.state === 'running', `服务起来了(实际 ${JSON.stringify(ran)})`)
const offer = await api(M.page, () => window.api.remote.pair())
ok(offer && offer.url, '拿到配对地址')

// 假手机 = 同一个 Electron 里另开的窗(照 phone-image-probe 那份;三条注意事项同那儿:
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
        partition: 'persist:selena-e2e-phone-fold'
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

/** 这一屏的一份读数。`scrollable` 才是"收起来省下了什么"的判据。 */
const measure = () =>
  phone.evaluate(() => {
    // ⚠️ 一切都从 `#pane-tasks` 里找。另外两屏是 `display:none` **留在 DOM 里**的,
    //    `document.querySelectorAll('.card')` 会把会话列表那张卡也数进来(第一版就是这么
    //    多数出一张、断言红得莫名其妙)。
    const pane = document.getElementById('pane-tasks')
    const btn = pane.querySelector('.sec__head--fold')
    const chev = pane.querySelector('.chev')
    const plainHead = pane.querySelector('.sec__head:not(.sec__head--fold)')
    const cs = btn ? getComputedStyle(btn) : null
    const ps = plainHead ? getComputedStyle(plainHead) : null
    return {
      heads: Array.from(pane.querySelectorAll('.sec__head')).map((e) => e.tagName + ':' + (e.textContent ?? '').trim()),
      rows: Array.from(pane.querySelectorAll('.row__t')).map((e) => e.textContent),
      cards: pane.querySelectorAll('.card').length,
      dones: pane.querySelectorAll('[data-act="done"]').length,
      expanded: btn?.getAttribute('aria-expanded') ?? null,
      count: btn?.querySelector('b')?.textContent?.trim() ?? '',
      // 点击区:整行的实际高度(不取整 —— 44 那道线上下差半个像素就是过没过)
      btnH: btn ? btn.getBoundingClientRect().height : 0,
      btnW: btn ? btn.getBoundingClientRect().width : 0,
      // 参照宽度取**另一节的节头**,不是 pane 自己的框:`.pane` 左右各 16px 内边距,
      // 拿 390 去比永远不成立(踩过一次)。
      headW: plainHead ? plainHead.getBoundingClientRect().width : 0,
      plainH: plainHead ? plainHead.getBoundingClientRect().height : 0,
      // ★ button 不继承字族。掉回系统 UI 字体的话这两个值会和旁边那两节的节头不一样。
      font: cs ? `${cs.fontFamily}|${cs.fontSize}|${cs.letterSpacing}|${cs.textTransform}|${cs.color}` : '',
      plainFont: ps ? `${ps.fontFamily}|${ps.fontSize}|${ps.letterSpacing}|${ps.textTransform}|${ps.color}` : '',
      chevTransform: chev ? getComputedStyle(chev).transform : '',
      chevGlyph: chev ? getComputedStyle(chev, '::before').content : '',
      chevW: chev ? chev.getBoundingClientRect().width : 0,
      scrollable: pane.scrollHeight - pane.clientHeight
    }
  })

const tap = async () => {
  await phone.evaluate(() => document.querySelector('.sec__head--fold')?.click())
  // 点一下走的是 render()(整节 innerHTML 重写),同一帧就完事;给一帧让布局落定。
  await new Promise((r) => setTimeout(r, 120))
}

let folded
await check('TF1', '进待办屏:「以后」收着 —— 14 条一行都不画,计数还在节头上', async () => {
  await phone.evaluate(() => document.querySelector('[data-tab="tasks"]')?.click())
  await phone.waitForSelector('.sec__head--fold', { timeout: 10000 })
  folded = await measure()
  eq(folded.expanded, 'false', '默认该是收着的')
  eq(folded.count, '14', `计数该说 14(实际「${folded.count}」)`)
  // 逾期 1 条 + 今天 2 条照画;「以后」那 14 条一条都不在
  eq(folded.rows.length, 3, `只该画逾期和今天那 3 行(实际 ${JSON.stringify(folded.rows)})`)
  ok(!folded.rows.some((t) => (t ?? '').includes('以后再说')), '「以后」那些标题一个都不该出现')
  eq(folded.cards, 2, '收着的时候那张卡也不渲染(只剩逾期/今天两张)')
  // ★ 不是 hidden:行不在 DOM 里,那颗 ✓ 就不可能被误按
  eq(folded.dones, 3, '只有逾期/今天那 3 颗 ✓ 在 DOM 里')
  // 只有「以后」是按钮 —— 逾期/今天做成可点等于白送一个把它们误触收掉的机会
  eq(folded.heads.filter((h) => h.startsWith('BUTTON')).length, 1, '只该有一个可点的节头')
  ok(
    folded.heads.filter((h) => h.startsWith('DIV')).length === 2,
    `逾期/今天的节头该是死的 DIV(实际 ${JSON.stringify(folded.heads)})`
  )
})

await check('TF2', '★ 那颗按钮的点击区过 44pt,而且字和旁边两节的节头是同一套', async () => {
  ok(folded.btnH >= 44, `点击区该 ≥44px(实际 ${folded.btnH.toFixed(2)}px)`)
  // 整行都能点:11px 的小标题自己点不中,所以宽度必须和另一节的节头一样满
  ok(folded.btnW >= folded.headW - 1, `该占满整行宽(按钮 ${folded.btnW.toFixed(1)} / 节头 ${folded.headW.toFixed(1)})`)
  // 撑高确实是它自己的事:另外两节的节头没跟着变高(那会把整屏都推松)
  ok(folded.plainH < 30, `不可折叠的节头该维持原来的矮(实际 ${folded.plainH.toFixed(2)}px)`)
  // ⚠️ button 不继承 font-family。不写 `font-family: inherit` 就掉回系统 UI 字体 ——
  //    界面不报错,只是这一节的标题和另外两节一眼看出不是一套字。
  eq(folded.font, folded.plainFont, '和不可折叠的节头该是同一套字/字距/大小/颜色')
  // 箭头得**真的画出来**(content 写错就是个零宽的空元素)
  ok(/›|›/.test(folded.chevGlyph), `箭头该有字形(实际 ${JSON.stringify(folded.chevGlyph)})`)
  ok(folded.chevW > 2, `箭头该占得下宽度(实际 ${folded.chevW.toFixed(2)}px)`)
  // 收着时朝右 = 不旋转
  ok(
    folded.chevTransform === 'none' || folded.chevTransform === 'matrix(1, 0, 0, 1, 0, 0)',
    `收着时不该转(实际 ${folded.chevTransform})`
  )
})

let open
await check('TF3', '点一下展开:14 行出来了,箭头真的转了 90°', async () => {
  await tap()
  open = await measure()
  eq(open.expanded, 'true', '该展开了')
  eq(open.rows.length, 17, `该画出全部 17 行(实际 ${open.rows.length})`)
  eq(open.cards, 3, '三张卡')
  // ★ class 挂上了不等于 CSS 生效。rotate(90deg) 的计算值就是这个矩阵。
  eq(open.chevTransform, 'matrix(0, 1, -1, 0, 0, 0)', '箭头该真的转 90°')
})

await check('TF4', '★ 收起来省下的是首屏:收着时这一屏滚不动,展开后才滚得动', async () => {
  ok(open.scrollable > 200, `展开后该明显滚得动(实际溢出 ${open.scrollable}px)`)
  ok(folded.scrollable <= 0, `收着时该一屏放得下、滚不动(实际溢出 ${folded.scrollable}px)`)
})

await check('TF5', '再点一下收回去(状态机没卡死)', async () => {
  await tap()
  const again = await measure()
  eq(again.expanded, 'false', '该收回去了')
  eq(again.rows.length, 3, '又只剩 3 行')
  ok(again.chevTransform === 'none' || again.chevTransform === 'matrix(1, 0, 0, 1, 0, 0)', '箭头该转回去')
})

ok(errs.length === 0, `手机端不该有控制台报错(实际 ${JSON.stringify(errs.slice(0, 3))})`)

// 出图给人看观感(断言看不出"读起来对不对"):收着 / 展开各一张。
// ⚠️ 不能用 `phone.screenshot()` —— 假手机窗是 opacity:0,那条路在不可见窗口上不返回。
//    存进 e2e/shots(不是 profile —— 收尾会把 profile 整个删掉,图跟着没)。
const snap = async (name) => {
  await new Promise((r) => setTimeout(r, 400))
  const dataUrl = await M.app.evaluate(async () => (await globalThis.__phone.webContents.capturePage()).toDataURL())
  const f = join(process.cwd(), 'e2e', 'shots', name)
  writeFileSync(f, Buffer.from(dataUrl.split(',')[1], 'base64'))
  console.log('截图:', f)
}
await snap('phone-tasks-folded.png')
await tap()
await snap('phone-tasks-open.png')

await api(M.page, () => window.api.remote.setConfig({ enabled: false }))
await M.app.close()
if (process.env.SELENA_E2E_KEEP !== '1') rmSync(M.profile, { recursive: true, force: true })
process.exit(report() ? 0 : 1)
