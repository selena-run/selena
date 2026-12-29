// PWA 上那份清单是不是全的 —— 用户 2026-08-13 报「电脑端 21/22,手机上 8/8」。
//
// 为什么必须是 e2e:坏掉的那条链有一半在 **CSS** 上,jsdom 一条都答不了 ——
//  · 收起时第 9 条起是不是真的看不见(单测只能证明它带了 `is-more` 这个类);
//  · 「还有 14 条 · 点一下看全」那行有没有真的画在屏幕上 —— 少了它,「摊到第 8 条就没了」
//    和「这份清单只有 8 条」在屏幕上长得一模一样,而后者正是用户看到的那个假象;
//  · 点下去那一下走的是委托(`wireToolToggles`),原来它只认 `.tl--tool`,清单卡点了没反应。
// 顺带把同一次改动的另外两件也验了:复制键改成按位置反查之后**复制到的是不是那一条**,
// 以及 `MAX_LINES` 从 200 抬到 800 之后长对话的首屏是不是真的都画出来了。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/phone-todos-probe.mjs

import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, api, check, group, report, ok, eq } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const PORT = 47409
const ADDR = '127.0.0.1'
const TAB = 'tab-todos'

/** 就是截图里那份:22 条,做完 21 条,最后一条在办。 */
const TODOS = [
  ...Array.from({ length: 21 }, (_, i) => ({ content: `第 ${i + 1} 件事`, status: 'completed' })),
  { content: '补 a/v 从提交应用到工作区', status: 'in_progress' }
]

const FIRST = '第一句回话 —— **带个粗体**,这样它有复制键。'
const SECOND = '第二句回话 —— 复制键要复制到的是这一句,不是上面那句。'

// 一段**1300 条**的对话 —— 用户报的那段有 4300 条,而手机一屏只给 800(见 chat-lines 的
// MAX_LINES)。于是这份 seed 同时喂两组断言:
//  · 清单和两句回话垫在**最后**,落在第一屏里(PT2–PT5);
//  · 开头那句在 1300 条之外,只有往前翻两次才见得到(PT6–PT9)。
// 数字是算准的:第一屏 = log[500..1299],翻一页 = log[100..499](400 条),再翻 = log[0..99]。
const FILLER = Array.from({ length: 1296 }, (_, i) => ({ id: 100 + i, kind: 'assistant', text: `垫场第 ${i} 句` }))

const state = {
  version: 1,
  activeTabId: TAB,
  tabs: [
    {
      id: TAB,
      title: '清单显示不全',
      log: [
        { id: 1, kind: 'user', text: '第一句话 —— 它是这段对话的开头' },
        ...FILLER,
        { id: 2, kind: 'assistant', text: FIRST },
        { id: 3, kind: 'todos', todos: TODOS },
        { id: 4, kind: 'assistant', text: SECOND }
      ]
    }
  ]
}

const M = await launchApp({ seed: { ...defaultSeed(), 'selena-state.json': state } })

group('手机上的步骤清单')

const ran = await api(M.page, ({ addr, port }) => window.api.remote.setConfig({ address: addr, port, enabled: true }), {
  addr: ADDR,
  port: PORT
})
ok(ran && ran.state === 'running', `服务起来了(实际 ${JSON.stringify(ran)})`)
const offer = await api(M.page, () => window.api.remote.pair())
ok(offer && offer.url, '拿到配对地址')

// 假手机 = 同一个 Electron 里另开的窗(三条注意事项同 phone-markdown-probe:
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
        partition: 'persist:selena-e2e-phone-todos'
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

await check('PT1', '点进那一段', async () => {
  await phone.waitForFunction(() => document.querySelectorAll('.crow').length > 0, null, { timeout: 10000 })
  await phone.evaluate(() => document.querySelector('.crow__go')?.click())
  await phone.waitForFunction(() => document.querySelectorAll('.tl--todos').length > 0, null, { timeout: 10000 })
})

// ★★ 就是用户报的那件事。分子分母**都**要是全量的 —— 8/8 之所以比"少几行"坏得多,
//     是因为它读起来是「全做完了」。
await check('PT2', '★★ 头上是 21/22,不是 8/8', async () => {
  const got = await phone.evaluate(() => {
    const card = document.querySelector('.tl--todos')
    return {
      count: card.querySelector('.tl__name')?.textContent ?? '',
      rows: card.querySelectorAll('.tl__todo').length,
      // 真的看得见的有几条 —— 这一问才是 CSS 那半(单测只答得了"带没带 is-more")
      shown: Array.from(card.querySelectorAll('.tl__todo')).filter((e) => getComputedStyle(e).display !== 'none').length,
      more: card.querySelector('.tl__todo-more')?.textContent?.trim() ?? '',
      moreShown: card.querySelector('.tl__todo-more')
        ? getComputedStyle(card.querySelector('.tl__todo-more')).display !== 'none'
        : false
    }
  })
  eq(got.count, '21/22', '进度条那个数')
  eq(got.rows, 22, 'DOM 里应该有全部 22 条')
  eq(got.shown, 8, '收起时看得见 8 条')
  ok(got.more.includes('还有 14 条'), `应说清还有多少条(实际「${got.more}」)`)
  ok(got.moreShown, '那句提示必须真的画在屏幕上')
})

// ★ 点开那一下走的是和工具卡同一条委托。它原来只认 `.tl--tool` —— 清单卡点了没反应,
//   于是剩下那 14 条谁也看不到。
await check('PT3', '★ 点一下就全摊开', async () => {
  await phone.evaluate(() => document.querySelector('.tl--todos .tl__todo-more')?.click())
  await new Promise((r) => setTimeout(r, 120))
  const got = await phone.evaluate(() => {
    const card = document.querySelector('.tl--todos')
    return {
      open: card.classList.contains('is-open'),
      shown: Array.from(card.querySelectorAll('.tl__todo')).filter((e) => getComputedStyle(e).display !== 'none').length,
      moreShown: card.querySelector('.tl__todo-more')
        ? getComputedStyle(card.querySelector('.tl__todo-more')).display !== 'none'
        : false,
      // 办完的那些划掉了没有(整行不能被线穿过,只划文字那一段)
      lineThrough: getComputedStyle(card.querySelector('.tl__todo.is-done .tl__todo-t')).textDecorationLine,
      markLine: getComputedStyle(card.querySelector('.tl__todo.is-done .tl__todo-m')).textDecorationLine
    }
  })
  ok(got.open, '卡上应该有 is-open')
  eq(got.shown, 22, '全摊开之后 22 条都看得见')
  eq(got.moreShown, false, '摊开之后那句提示该收起来')
  ok(got.lineThrough.includes('line-through'), `办完的文字该划掉(实际 ${got.lineThrough})`)
  ok(!got.markLine.includes('line-through'), `圆点不该被划(实际 ${got.markLine})`)
})

// ★★ 复制键上不再带下标(带了会毁掉增量重画),于是"这颗键属于哪一句"改成从 DOM 上数。
//     数错了就是**复制到别人的话** —— 剪贴板里是另一条,而屏幕上什么都看不出来。
await check('PT4', '★★ 复制键复制到的是它自己那一句', async () => {
  const got = await phone.evaluate(async () => {
    // 桩掉剪贴板:真机上这一步会弹权限,而这里要问的只是"取到的是哪段文字"。
    const seen = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: (s) => (seen.push(s), Promise.resolve()) }
    })
    const btns = Array.from(document.querySelectorAll('.msgcopy'))
    // 最后一颗 = 最后一句回话那颗。
    btns[btns.length - 1].click()
    await new Promise((r) => setTimeout(r, 150))
    return { n: btns.length, seen }
  })
  ok(got.n >= 2, `至少两句回话该有复制键(实际 ${got.n})`)
  eq(got.seen[0], '第二句回话 —— 复制键要复制到的是这一句,不是上面那句。', '复制到的原话')
})

// ★ 第一屏给 800 行(MAX_LINES 从 200 抬上来的那个数)。
await check('PT5', '★ 第一屏是 800 行,不是 200', async () => {
  const got = await phone.evaluate(() => ({
    rows: document.querySelectorAll('#chat > *').length,
    first: document.querySelector('#chat > *')?.textContent?.trim() ?? '',
    // 整页不许横向溢出(长清单里有很长的条目)
    doc: document.documentElement.scrollWidth,
    win: window.innerWidth
  }))
  eq(got.rows, 800, '第一屏的行数')
  ok(got.first.includes('垫场第 499 句'), `第一屏该从第 500 条起(实际「${got.first.slice(0, 20)}」)`)
  eq(got.doc, got.win, `整页不许横向溢出(文档 ${got.doc} / 视口 ${got.win})`)
})

// ── 再往前翻 ────────────────────────────────────────────────────────────────
//
// 这一段总共 1100 条,第一屏只给最后 800 条 —— 开头那句得靠往前翻才见得到。
// (这三条里最值钱的是 PT8:「点完屏幕不跳」在真浏览器里才成立,jsdom 没有布局。)
await check('PT6', '★ 前面还有 ⇒ 有那颗按钮,而且写清一次翻多少', async () => {
  const got = await phone.evaluate(() => ({
    btn: document.querySelector('.earlier__btn')?.textContent?.trim() ?? '',
    first: document.querySelector('#chat > *')?.textContent?.trim() ?? ''
  }))
  ok(got.btn.includes('400'), `按钮上要写清一次翻多少(实际「${got.btn}」)`)
  ok(!got.first.includes('这段对话的开头'), '开头那句这会儿还看不到')
})

await check('PT7', '★★ 点一下:更早的接在前面,一条不重不漏', async () => {
  await phone.evaluate(() => document.querySelector('.earlier__btn')?.click())
  await phone.waitForFunction(() => document.querySelectorAll('#chat > *').length > 800, null, { timeout: 10000 })
  const got = await phone.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('#chat > *')).map((e) => e.textContent ?? '')
    return { n: rows.length, head: rows[0], seam: rows.slice(398, 402) }
  })
  eq(got.n, 1200, '翻完一页之后的行数')
  ok(got.head.includes('垫场第 99 句'), `最前面该是更早的那条(实际「${got.head.slice(0, 16)}」)`)
  // 接缝:翻回来那 400 条的最后一条(第 399 个),和原来第一屏的第一条,序号必须连得上。
  ok(
    got.seam[1].includes('垫场第 498 句') && got.seam[2].includes('垫场第 499 句'),
    `接缝处不该重也不该漏(实际 ${JSON.stringify(got.seam)})`
  )
})

// ★★ jsdom 答不了的那件:插了 400 行到**上面**之后,同一个 scrollTop 指向的已经是别的地方。
//    不补那一下,点完按钮屏幕会"啪"地跳到几百行之前 —— 而人正想接着往上读。
await check('PT8', '★★ 点完之后,眼睛盯着的那一行没跳走', async () => {
  const got = await phone.evaluate(async () => {
    const pane = document.querySelector('.pane')
    // 找一个此刻在视口里的行,记下它的位置
    const rows = Array.from(document.querySelectorAll('#chat > *'))
    const anchor = rows.find((e) => {
      const r = e.getBoundingClientRect()
      return r.top > 100 && r.bottom < window.innerHeight - 100
    })
    if (!anchor) return { err: '找不到视口里的行' }
    const before = anchor.getBoundingClientRect().top
    const scrollBefore = pane.scrollTop
    const hBefore = pane.scrollHeight
    const wasAtBottom = pane.scrollHeight - pane.scrollTop - pane.clientHeight <= 80
    document.querySelector('.earlier__btn')?.click()
    for (let i = 0; i < 60 && document.querySelectorAll('#chat > *').length <= 1200; i++)
      await new Promise((r) => setTimeout(r, 50))
    await new Promise((r) => setTimeout(r, 100))
    return {
      n: document.querySelectorAll('#chat > *').length,
      moved: Math.abs(anchor.getBoundingClientRect().top - before),
      scrolled: pane.scrollTop - scrollBefore,
      connected: anchor.isConnected,
      dbg: {
        wasAtBottom,
        scroll: `${scrollBefore} → ${pane.scrollTop}`,
        h: `${hBefore} → ${pane.scrollHeight}`,
        grew: pane.scrollHeight - hBefore,
        scrolledBy: pane.scrollTop - scrollBefore
      }
    }
  })
  ok(!got.err, got.err ?? '')
  eq(got.n, 1300, '又翻了一页(这一段一共 1100 条 log,到头了)')
  // ⚠️ 这一条同时钉住"老节点没被重建"(isConnected)—— 重建过的话上面那个 anchor 早就
  //    脱离文档了,而它的 getBoundingClientRect 会全是 0,反而"看着没动"。
  ok(got.connected, '原来那些行不该被重建')
  ok(got.moved <= 2, `盯着的那一行不该动(实际挪了 ${got.moved}px · ${JSON.stringify(got.dbg)})`)
  ok(got.scrolled > 0, `滚动位置应该跟着内容一起往下补(实际 ${got.scrolled}px)`)
})

await check('PT9', '★ 翻到头:按钮换成一句话,不是留一颗点了没用的键', async () => {
  const got = await phone.evaluate(() => ({
    btn: !!document.querySelector('.earlier__btn'),
    note: document.querySelector('.earlier__note')?.textContent?.trim() ?? '',
    first: document.querySelector('#chat > *')?.textContent?.trim() ?? ''
  }))
  eq(got.btn, false, '前面没有了就不该还留着那颗按钮')
  ok(got.note.includes('从这儿开始'), `要说清已经到头了(实际「${got.note}」)`)
  ok(got.first.includes('这段对话的开头'), `最前面该是开头那句(实际「${got.first.slice(0, 20)}」)`)
})

ok(errs.length === 0, `手机端不该有控制台报错(实际 ${JSON.stringify(errs.slice(0, 3))})`)

// 出一张图给人看观感(断言看不出"读起来对不对")。
// ⚠️ 不能用 `phone.screenshot()` —— 假手机窗是 opacity:0,那条路在不可见窗口上不返回。
await new Promise((r) => setTimeout(r, 400))
const shot = process.env.PROBE_SHOT ?? join(M.profile, 'phone-todos.png')
const dataUrl = await M.app.evaluate(async () => (await globalThis.__phone.webContents.capturePage()).toDataURL())
writeFileSync(shot, Buffer.from(dataUrl.split(',')[1], 'base64'))
console.log('截图:', shot)

await api(M.page, () => window.api.remote.setConfig({ enabled: false }))
await M.app.close()
rmSync(M.profile, { recursive: true, force: true })
process.exit(report() ? 0 : 1)
