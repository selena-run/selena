// 手机端对话列表:那颗「关闭」是不是**真的藏起来了**,左滑是不是真能把它划出来,
// 以及**一划到底**能不能当场关掉 —— 用户 2026-08-09 报「关闭会话当前是一个关闭按钮,
// 容易误点」,随后要了 full-swipe。
//
// 为什么必须是 e2e:这次改动的风险几乎全在 jsdom 答不了的那一半上 ——
//  · 「藏起来」是两件事叠出来的:动作区贴在行的右边,被**不透明的跟手层**盖着,再由
//    `.crow` 的 `overflow: hidden` 裁掉划出去的部分。jsdom 里所有矩形都是 0×0、
//    也没有层叠 —— "盖没盖住"在那儿根本不存在。⚠️ 第一版把动作区摆在 `left: 100%`
//    (框外),结果是 class 加上了、看着敞开了,而按钮**一动不动**(平移的是跟手层,
//    `left: 100%` 是相对行算的)。这份探针当场抓到:行右沿 374,按钮右沿 458;
//  · 跟手那层要**不透明**才盖得住底下的按钮 —— 透了的话「关闭」平时就隐隐透出来,
//    单测看不见颜色;
//  · 划开之后那颗按钮得**整颗在屏幕里**(不能只露半截),这要求真实宽度;
//  · 「敞着的时候点标题只收起、不进那段对话」是这次改动的**正题**(它要避开的就是误触),
//    而那一下的判定发生在真实的 click capture 链上。
// 所以这份既量矩形、也走完整的"划开 → 点关闭 → 真的关掉了"这条路。
//
// ⚠️ 触摸事件是**手工造的 TouchEvent**(Chromium 里能 new)。playwright 的 touchscreen
//    只给得出 tap,划不出来;而 `.pane` 上那条 touchmove 是 `passive:false` 的,
//    必须让它拿到真的 TouchEvent 才走得到 preventDefault 那一句。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/phone-swipe-close-probe.mjs

import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, api, check, group, report, ok, eq, until } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const PORT = 47408
const ADDR = '127.0.0.1'

const N = 6
const state = {
  version: 1,
  activeTabId: 'tab-0',
  tabs: Array.from({ length: N }, (_, i) => ({
    id: `tab-${i}`,
    title: `第 ${i + 1} 段对话`,
    // 给一句问一句答 —— 有 preview 的行才是列表里真实的行高。
    log: [
      { id: 1, kind: 'user', text: `第 ${i + 1} 段我问的那句话` },
      { id: 2, kind: 'assistant', text: `第 ${i + 1} 段她答的那句话,写长一点好让预览那行满出来。` }
    ]
  }))
}

const M = await launchApp({ seed: { ...defaultSeed(), 'selena-state.json': state } })

group('手机端:左滑才露出「关闭」')

const ran = await api(M.page, ({ addr, port }) => window.api.remote.setConfig({ address: addr, port, enabled: true }), {
  addr: ADDR,
  port: PORT
})
ok(ran && ran.state === 'running', `服务起来了(实际 ${JSON.stringify(ran)})`)
const offer = await api(M.page, () => window.api.remote.pair())
ok(offer && offer.url, '拿到配对地址')

// 假手机 = 同一个 Electron 里另开的窗(照 phone-list-scroll-probe 那份)。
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
        partition: 'persist:selena-e2e-phone-swipeclose'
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
await phone.waitForFunction((n) => document.querySelectorAll('.crow[data-swipe]').length >= n, N, { timeout: 15000 })

/**
 * 在页面里造一段触摸。`dx` 向右为正,分 6 步走完 —— 一步到位的话方向判定那段
 * (AXIS_MIN)读到的是一次跳变,跟真手指划过去不是一回事。
 */
const drag = (nth, dx, dy = 0, steps = 6) =>
  phone.evaluate(
    async ({ nth, dx, dy, steps }) => {
      const row = document.querySelectorAll('.crow[data-swipe]')[nth]
      const el = row.querySelector('[data-swipe-slide]')
      const r = el.getBoundingClientRect()
      const x0 = r.left + r.width * 0.6
      const y0 = r.top + r.height / 2
      const fire = (type, x, y) => {
        const t = new Touch({ identifier: 1, target: el, clientX: x, clientY: y })
        el.dispatchEvent(
          new TouchEvent(type, {
            bubbles: true,
            cancelable: true,
            touches: type === 'touchend' ? [] : [t],
            changedTouches: [t]
          })
        )
      }
      fire('touchstart', x0, y0)
      for (let i = 1; i <= steps; i++) {
        fire('touchmove', x0 + (dx * i) / steps, y0 + (dy * i) / steps)
        await new Promise((r) => requestAnimationFrame(r))
      }
      fire('touchend', x0 + dx, y0 + dy)
      // 吸附动画 .22s —— 等它停下再量。
      await new Promise((r) => setTimeout(r, 320))
    },
    { nth, dx, dy, steps }
  )

/**
 * 划一下但**不松手**,并当场量一把 —— 一划到底的"预告"(按钮长满整行)只在跟手那一刻
 * 存在,松手之后行已经飞出去了,再量什么都晚了。手指停在那儿,由 `release()` 抬起来。
 *
 * ⚠️ 拆成两次 evaluate 是有意的:中间要给主进程留一个截图的机会(手指按着的那一帧)。
 *    触摸事件全是手工 dispatch 的,浏览器并不维护什么"真实触摸状态",分两次完全可以。
 */
const dragPeek = (nth, dx, steps = 8) =>
  phone.evaluate(
    async ({ nth, dx, steps }) => {
      const row = document.querySelectorAll('.crow[data-swipe]')[nth]
      const el = row.querySelector('[data-swipe-slide]')
      const r = el.getBoundingClientRect()
      const x0 = r.left + r.width * 0.9
      const y0 = r.top + r.height / 2
      const fire = (type, x, y) => {
        const t = new Touch({ identifier: 1, target: el, clientX: x, clientY: y })
        el.dispatchEvent(
          new TouchEvent(type, {
            bubbles: true,
            cancelable: true,
            touches: type === 'touchend' ? [] : [t],
            changedTouches: [t]
          })
        )
      }
      fire('touchstart', x0, y0)
      for (let i = 1; i <= steps; i++) {
        fire('touchmove', x0 + (dx * i) / steps, y0)
        await new Promise((r) => requestAnimationFrame(r))
      }
      // ⚠️ 手指**还按着**,但要等那条 width 过渡跑完(.18s)再量 —— 越过门槛的瞬间量到的
      //    是动画中途的宽度(实测 144px,而不是铺满的 358px),那不是"预告没出来"。
      await new Promise((r) => setTimeout(r, 240))
      // ★ 手指还没抬起来的这一刻:预告出来了没有?
      const peek = {
        full: row.classList.contains('is-full'),
        actW: Math.round(row.querySelector('[data-swipe-act]').getBoundingClientRect().width),
        rowW: Math.round(row.getBoundingClientRect().width)
      }
      // 手指停在这儿,坐标留给 release() —— ⚠️ 它不能自己去量 rect:那一层已经被平移过了,
      // 再按 rect 算起点就会把位移凭空多算一份。
      globalThis.__hold = { el, x: x0 + dx, y: y0 }
      return peek
    },
    { nth, dx, steps }
  )

/** 把手指抬起来(接在 `dragPeek` 后面)。 */
const release = () =>
  phone.evaluate(async () => {
    const h = globalThis.__hold
    const t = new Touch({ identifier: 1, target: h.el, clientX: h.x, clientY: h.y })
    h.el.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], changedTouches: [t] }))
    await new Promise((r) => setTimeout(r, 400))
  })

/** 第 nth 行的一份读数:行框 / 「关闭」的框 / 跟手层的底色。 */
const measure = (nth = 0) =>
  phone.evaluate((nth) => {
    const row = document.querySelectorAll('.crow[data-swipe]')[nth]
    const btn = row.querySelector('[data-close]')
    const slide = row.querySelector('[data-swipe-slide]')
    const r = row.getBoundingClientRect()
    const b = btn.getBoundingClientRect()
    // ★ 「藏起来」的判据是**点不着**,不是"矩形在框外" —— 它就贴在行的右边,只是被跟手层
    //   盖着。问一句"这个坐标上的最上层是谁"才是人手指落下去会碰到的那个东西。
    const at = document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2)
    return {
      rows: document.querySelectorAll('.crow[data-swipe]').length,
      title: row.querySelector('.crow__t')?.textContent,
      rowLeft: Math.round(r.left),
      rowRight: Math.round(r.right),
      btnLeft: Math.round(b.left),
      btnRight: Math.round(b.right),
      btnW: Math.round(b.width),
      rowH: Math.round(r.height),
      btnH: Math.round(b.height),
      swiped: row.classList.contains('is-swiped'),
      full: row.classList.contains('is-full'),
      /** 动作区那层此刻多宽 —— 一划到底的预告就是它长满整行。 */
      actW: Math.round(row.querySelector('[data-swipe-act]').getBoundingClientRect().width),
      /** 按钮那块地方,手指真正会碰到的是谁。 */
      hit: at === btn || btn.contains(at) ? 'close' : (at?.className ?? at?.tagName ?? 'nothing'),
      slideBg: getComputedStyle(slide).backgroundColor,
      // 整屏有没有被这块动作区撑宽 —— 手机上横向溢出是灾难(界面开始左右晃)。
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
    }
  }, nth)

let idle
await check('SW1', '★ 平时:那颗「关闭」被盖着 —— 点那块地方碰到的是这一行本身', async () => {
  idle = await measure(0)
  eq(idle.rows, N, `该有 ${N} 行`)
  ok(idle.hit !== 'close', `不该点得到那颗「关闭」(实际碰到的是 ${idle.hit})`)
  eq(idle.docOverflow, 0, '不该把整页撑出横向滚动')
  // ★ 跟手那层必须不透明,否则底下的按钮会隐隐透出来 —— "藏"就成了"淡一点"。
  ok(
    !/transparent|rgba\(0, 0, 0, 0\)/.test(idle.slideBg),
    `跟手层该有不透明底色(实际 ${idle.slideBg})`
  )
})

// ★ 这条是**回归闸**,不是新功能:`.crow` 行间那条 inset 分隔线画在它自己的背景层上,
//   被新加的那层不透明跟手层整个盖掉了 —— 第一版的列表一条线都不剩(截图上看出来的)。
//   量的是"第二行往上那条线还在不在"。
await check('SW1b', '★ 行与行之间那条分隔线还在(别让跟手层把它盖没了)', async () => {
  const sh = await phone.evaluate(() => {
    const second = document.querySelectorAll('.crow[data-swipe]')[1]
    const s = getComputedStyle(second.querySelector('[data-swipe-slide]')).boxShadow
    const own = getComputedStyle(second).boxShadow
    return { slide: s, own }
  })
  ok(sh.slide !== 'none', `跟手层上该有那条线(实际 ${sh.slide})`)
  ok(sh.own !== 'none', `行自己那条也留着(历史那一节的行还在用它,实际 ${sh.own})`)
})

await check('SW2', '★ 左滑:整颗按钮划进屏幕,而且高度铺满这一行', async () => {
  await drag(0, -110)
  const m = await measure(0)
  ok(m.swiped, '这一行该标成 is-swiped')
  // ★ 这一条是第一版栽的地方:class 加上了、看着"敞开了",而按钮还在行框外一动不动。
  eq(m.hit, 'close', '这时候点那块地方该真的碰到「关闭」')
  ok(m.btnRight <= m.rowRight + 1, `按钮右沿该在行内(行右沿 ${m.rowRight},按钮右沿 ${m.btnRight})`)
  ok(m.btnLeft >= m.rowLeft, `按钮左沿不该越过行左沿(实际 ${m.btnLeft} vs ${m.rowLeft})`)
  ok(m.btnW >= 70, `按钮该有足够宽度好按(实际 ${m.btnW}px)`)
  ok(Math.abs(m.btnH - m.rowH) <= 1, `该铺满这一行的高度(行 ${m.rowH}px,按钮 ${m.btnH}px)`)
  eq(m.docOverflow, 0, '划开也不该把整页撑出横向滚动')
})

// 出一张图给人看观感(断言量得出矩形,量不出"好不好看")。
// ⚠️ 不能用 `phone.screenshot()` —— 假手机窗是 opacity:0,那条路在不可见窗口上不返回。
const snap = async (name) => {
  await new Promise((r) => setTimeout(r, 300))
  const dataUrl = await M.app.evaluate(async () => (await globalThis.__phone.webContents.capturePage()).toDataURL())
  const f = join(process.cwd(), 'e2e', 'shots', name)
  writeFileSync(f, Buffer.from(dataUrl.split(',')[1], 'base64'))
  console.log('截图:', f)
}
await snap('phone-swipe-close.png')

await check('SW3', '★ 敞着的时候点标题:只收起,不进那段对话', async () => {
  await phone.evaluate(() => document.querySelector('.crow[data-swipe] [data-open]').click())
  await new Promise((r) => setTimeout(r, 320))
  const m = await measure(0)
  ok(!m.swiped, '该收起来了')
  ok(m.hit !== 'close', `按钮该被盖回去(实际碰到的是 ${m.hit})`)
  const inChat = await phone.evaluate(() => document.querySelectorAll('.msg').length > 0)
  ok(!inChat, '不该进到那段对话里(这正是这次改动要避开的那一下)')
})

await check('SW4', '收起来之后再点标题 ⇒ 照常进得去', async () => {
  await phone.evaluate(() => document.querySelector('.crow[data-swipe] [data-open]').click())
  await phone.waitForFunction(() => document.querySelectorAll('.msg').length > 0, null, { timeout: 10000 })
  await phone.evaluate(() => document.getElementById('back')?.click())
  await phone.waitForFunction((n) => document.querySelectorAll('.crow[data-swipe]').length >= n, N, { timeout: 10000 })
})

await check('SW5', '★ 竖着滚列表:不许把行拽歪', async () => {
  await drag(1, -12, -140)
  const m = await measure(1)
  ok(!m.swiped, '不该敞开')
  ok(m.hit !== 'close', `按钮该还盖着(实际碰到的是 ${m.hit})`)
})

await check('SW6', '★ 划开再点「关闭」:这一段真的关掉了', async () => {
  const before = await measure(0)
  await drag(0, -110)
  // 照真人的节奏来:划开 → **看见**按钮 → 再点。紧贴着松手那一下会被当成"浏览器补的"
  // 而吞掉(TAP_AFTER_SWIPE_MS),那是有意的 —— 但人不会那么快。
  await new Promise((r) => setTimeout(r, 400))
  await phone.evaluate(() => document.querySelector('.crow[data-swipe] [data-close]').click())
  await phone.waitForFunction((n) => document.querySelectorAll('.crow[data-swipe]').length === n, N - 1, {
    timeout: 10000
  })
  const after = await measure(0)
  eq(after.rows, N - 1, '列表该少一行')
  ok(after.title !== before.title, `第一行该换人了(之前「${before.title}」,现在「${after.title}」)`)
  // 关完之后列表整片重画 —— 新的第一行不该继承上一行敞开的状态。
  ok(!after.swiped, '重画之后不该有行还敞着')
  // ★ 电脑那头也得真的关掉,不然手机上只是"看不见了"。
  // ⚠️ 这条原来问的是 `window.api.chat?.list?.()` —— **那个 api 根本不存在**(preload 上
  //    只有 store/agent/remote… 没有 chat),于是 `?.` 一路吞成 null、再被 `if` 跳过:
  //    一条**永远不会执行**的断言,看着却像验过了。改成读渲染层落盘的那份 `tabs[]`,
  //    顺带把广播 → closeTab → 落盘整条链钉住。
  //    落盘是去抖的,所以要等一下,不能读一次就判。
  await until(
    async () => (await api(M.page, () => window.api.store.load())).tabs.length === N - 1,
    { timeout: 10000, label: '电脑那头的标签页也少了一个' }
  )
})

await check('SW7', '往回推能收上(敞开之后不是只能靠点别处)', async () => {
  await drag(0, -110)
  ok((await measure(0)).swiped, '先敞开')
  await drag(0, 80)
  const m = await measure(0)
  ok(!m.swiped, '往回推该收上')
  ok(m.hit !== 'close', `按钮该被盖回去(实际碰到的是 ${m.hit})`)
})

// ── 一划到底 ────────────────────────────────────────────────────────────────
// 门槛是**半个行宽**(390 的屏上约 195px),jsdom 里量不到行宽所以这几条只能在这儿测。

await check('SW8', '★ 划过半行:跟手时就预告(按钮长满整行),松手当场关掉这一段', async () => {
  const before = await measure(0)
  const peek = await dragPeek(0, -280)
  ok(peek.full, '跟手到那儿时就该标成 is-full(这一下变形就是"松手即执行"的预告)')
  ok(
    peek.actW > peek.rowW * 0.9,
    `预告时那块底该长满整行(行宽 ${peek.rowW},动作区 ${peek.actW})`
  )
  // 手指还按着 —— 把这一帧留下来给人看(断言量得出宽度,量不出"这一下够不够像个预告")。
  await snap('phone-swipe-full.png')
  await release()
  await phone.waitForFunction((t) => {
    const first = document.querySelector('.crow[data-swipe] .crow__t')
    return first && first.textContent !== t
  }, before.title, { timeout: 10000 })
  const after = await measure(0)
  ok(after.title !== before.title, `「${before.title}」该没了(现在第一行是「${after.title}」)`)
  ok(!after.full && !after.swiped, '重画之后不该有行还挂着这两个状态')
})

// ★★ full-swipe 的安全闸:别的判定都是"位移**或**速度够一样就算",只有它必须真的划过去。
//    不然快甩一下就关掉一段对话 —— 和这次改动要修的误触是同一类事故。
await check('SW9', '★ 快甩没划够 ⇒ 只是敞开,绝不当场关掉', async () => {
  const before = await measure(0)
  await drag(0, -150, 0, 3) // 3 步走完 150px = 甩得很快,但没到半行
  const m = await measure(0)
  ok(m.swiped, '该敞开')
  ok(!m.full, '不该预告要执行')
  eq(m.rows, before.rows, '一行都不该少')
  eq(m.title, before.title, `第一行该还是「${before.title}」`)
  // 收拾干净,别把状态留给后面的断言。
  await drag(0, 120)
})

ok(errs.length === 0, `手机端不该有控制台报错(实际 ${JSON.stringify(errs.slice(0, 3))})`)

await api(M.page, () => window.api.remote.setConfig({ enabled: false }))
await M.app.close()
if (process.env.SELENA_E2E_KEEP !== '1') rmSync(M.profile, { recursive: true, force: true })
process.exit(report() ? 0 : 1)
