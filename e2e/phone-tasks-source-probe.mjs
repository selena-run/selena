// 手机端待办屏:行首那枚**来源图标**(2026-08-07 用户提「pwa 待办前加上来源图标,使用电脑端
// 相同图标」)。
//
// 为什么必须是 e2e:这枚图标只有几个失效模式,jsdom 一个都答不了 ——
//   ① svg 是拼进 innerHTML 的字符串。DOM 里有 `<svg>` 节点 ≠ 屏幕上有图 —— 属性名写错
//      (`stroke-width` 写成 `strokeWidth`)、viewBox 丢了,元素照样在,画出来是个空盒子;
//   ② 颜色走 class → CSS 变量。class 挂上了但 `--info` 没定义,读到的是继承来的正文色 ——
//      三种来源在屏幕上全长一个样,而单测只看 className 会全绿(同「chev 挂了 class 但
//      CSS 没生效」那条教训);
//   ③ 这一格是**插进 `.row` 那条 flex 的**,`gap:10px` 会把标题左缘整体推走 26px。手机上
//      一行就那么宽,吃掉的全是标题 —— 值不值只能量。
//
// 单测(src/mobile/src/tasks-view.test.ts 的「来源图标」一节)钉的是另一半:每行都有、色档
// class 对不对、读屏读得出名字、副行不再复述来源。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/phone-tasks-source-probe.mjs

import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, api, check, group, report, ok, eq } from './harness.mjs'
import { defaultSeed, tasks, noAttention } from './seeds.mjs'

const PORT = 47406
const ADDR = '127.0.0.1'

const at = (dayOffset, h) => {
  const d = new Date()
  d.setDate(d.getDate() + dayOffset)
  d.setHours(h, 0, 0, 0)
  return d.toISOString()
}
const task = (id, title, kind, recurrence = null) => ({
  id,
  title,
  state: 'TODO',
  tags: [],
  recurrence,
  createdAt: at(-3, 9),
  // ⚠️ 全都排在**今天 12:00**,不是「现在 + N 分钟」:bucketOf 只和午夜比,"现在 +1 小时"
  //    夜里跑会跨到明天、掉进默认收起的「以后」,这一屏当场一行都没有(种子里那条老坑)。
  scheduled: at(0, 12),
  source: { kind }
})

// 五种来源各一条 —— 它们是**同一组**,只跟彼此比,所以必须同屏。
const seed = defaultSeed({
  'butler.json': noAttention(),
  'tasks.json': tasks({
    tasks: [
      task('t-cal', '和设计组对一版', 'feishu-calendar'),
      task('t-msg', '回小王那条消息', 'feishu-message'),
      task('t-butler', '助理替我记的那件事', 'butler'),
      task('t-manual', '自己敲进去的一件事', 'manual'),
      task('t-alien', '没登记过的来源', 'from-mars'),
      // 会重复的那条 —— 标题后面该跟一枚 ↻(和电脑端同一枚图形)
      task('t-rec', '每周一的巡检', 'manual', { every: 1, unit: 'week', from: 'scheduled', catchUp: false })
    ]
  })
})

const M = await launchApp({ seed })

group('待办来源图标(手机)')

const ran = await api(M.page, ({ addr, port }) => window.api.remote.setConfig({ address: addr, port, enabled: true }), {
  addr: ADDR,
  port: PORT
})
ok(ran && ran.state === 'running', `服务起来了(实际 ${JSON.stringify(ran)})`)
const offer = await api(M.page, () => window.api.remote.pair())
ok(offer && offer.url, '拿到配对地址')

// 假手机 = 同一个 Electron 里另开的窗(照 phone-tasks-fold-probe 那份:放行自签证书 /
// show:true + opacity:0 / 不给 preload)。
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
        partition: 'persist:selena-e2e-phone-src'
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

const measure = () =>
  phone.evaluate(() => {
    // ⚠️ 一切从 `#pane-tasks` 里找 —— 另外两屏是 `display:none` 留在 DOM 里的。
    const pane = document.getElementById('pane-tasks')
    const rows = Array.from(pane.querySelectorAll('.row'))
    return {
      rows: rows.map((row) => {
        const src = row.querySelector('.row__src')
        const svg = src?.querySelector('svg')
        const title = row.querySelector('.row__t')
        const chk = row.querySelector('.chk')
        const b = src?.getBoundingClientRect()
        const sb = svg?.getBoundingClientRect()
        return {
          title: title?.textContent ?? '',
          cls: src?.className ?? '',
          label: src?.getAttribute('aria-label') ?? '',
          // 图标那一格的实际盒子(写死 16 是为了让标题左缘每行都在同一处)
          w: b ? +b.width.toFixed(2) : 0,
          h: b ? +b.height.toFixed(2) : 0,
          // svg 自己画出来了没有 —— 空盒子在这里会是 0
          svgW: sb ? +sb.width.toFixed(2) : 0,
          svgH: sb ? +sb.height.toFixed(2) : 0,
          shapes: svg ? svg.children.length : 0,
          // ★ 颜色是从 class → CSS 变量拿的。变量没定义就会落回继承的正文色
          color: src ? getComputedStyle(src).color : '',
          titleColor: title ? getComputedStyle(title).color : '',
          titleLeft: title ? +title.getBoundingClientRect().left.toFixed(2) : 0,
          // ⚠️ 量"吃掉多少"必须用**相对量**(✓ 的右缘 → 标题左缘),不能拿 titleLeft 减一串
          //    常数:`.pane` 左右各 16px 内边距,第一版就是漏了它、把 36 当成了 CSS 的错。
          gapBefore: b && chk ? +(b.left - chk.getBoundingClientRect().right).toFixed(2) : 0,
          gapAfter: b && title ? +(title.getBoundingClientRect().left - b.right).toFixed(2) : 0,
          // 标题右边还剩多少 —— "插一格值不值"的判据
          titleW: title ? +title.getBoundingClientRect().width.toFixed(2) : 0,
          // 每行都要有 —— 「有 ↻ 的那行有没有被顶高」是拿它和别的行比出来的
          titleH: title ? +title.getBoundingClientRect().height.toFixed(2) : 0,
          // ↻(会重复)—— 这一枚是 **inline** 塞在标题里的,所以要量的是"它有没有把行撑高"
          // 和"它和字对没对齐",这两件事 jsdom 一件都答不了。
          rec: (() => {
            const el = row.querySelector('.row__rec')
            if (!el) return null
            const r = el.getBoundingClientRect()
            const tb = title.getBoundingClientRect()
            return {
              w: +r.width.toFixed(2),
              h: +r.height.toFixed(2),
              shapes: el.querySelector('svg')?.children.length ?? 0,
              color: getComputedStyle(el).color,
              // 图标中线 - 标题行中线。差得多就是"浮在字上面"或"沉到字下面"
              offCenter: +(r.top + r.height / 2 - (tb.top + tb.height / 2)).toFixed(2)
            }
          })()
        }
      }),
      // 副行里还有没有在复述来源
      subs: Array.from(pane.querySelectorAll('.row__s')).map((e) => (e.textContent ?? '').trim()),
      paneW: pane.getBoundingClientRect().width
    }
  })

let m
await check('TS1', '五种来源同屏:每行都画出了一枚真的 svg(不是空盒子)', async () => {
  await phone.evaluate(() => document.querySelector('[data-tab="tasks"]')?.click())
  await phone.waitForSelector('#pane-tasks .row__src', { timeout: 10000 })
  m = await measure()
  eq(m.rows.length, 6, `该有 6 行(实际 ${m.rows.length})`)
  for (const r of m.rows) {
    // ① 槽位写死 16 —— 五枚图标墨量不同,不定宽标题左缘会一行一个位置
    eq(r.w, 16, `「${r.title}」那一格该是 16px 宽(实际 ${r.w})`)
    eq(r.h, 16, `「${r.title}」那一格该是 16px 高(实际 ${r.h})`)
    // ② svg 真的占了地方,而且里面有形状
    ok(r.svgW === 16 && r.svgH === 16, `「${r.title}」的 svg 该是 16×16(实际 ${r.svgW}×${r.svgH})`)
    ok(r.shapes > 0, `「${r.title}」的 svg 里该有形状(实际 ${r.shapes} 个)`)
  }
})

await check('TS2', '★ 三档色真的落到了屏幕上,而且和正文色不是一个色', async () => {
  const byTitle = Object.fromEntries(m.rows.map((r) => [r.title, r]))
  const cal = byTitle['和设计组对一版']
  const msg = byTitle['回小王那条消息']
  const butler = byTitle['助理替我记的那件事']
  const manual = byTitle['自己敲进去的一件事']
  const alien = byTitle['没登记过的来源']
  // 日历和 IM 两种同为「info」蓝 —— 它们本来就该同色(靠图形分开,见 shared 里 bubbles 的注释)
  eq(cal.cls, 'row__src row__src--info', '日历会议该是 info 档')
  eq(msg.cls, 'row__src row__src--info', 'IM 消息该是 info 档')
  eq(cal.color, msg.color, '同一档色该真的同色')
  // ★ 这条才是"CSS 变量在不在"的判据:class 挂了但变量没定义 ⇒ 落回正文色
  ok(cal.color !== cal.titleColor, `来源色该和正文色不同(都是 ${cal.color} 就说明 --info 没定义)`)
  eq(butler.cls, 'row__src row__src--brand-gold', '助理该是金档')
  ok(butler.color !== cal.color, `助理的金和日历/IM 的蓝该分得开(实际 ${butler.color} / ${cal.color})`)
  eq(manual.cls, 'row__src row__src--muted', '手工该是灰档')
  ok(manual.color !== cal.color && manual.color !== butler.color, `灰该和另两档分得开(实际 ${manual.color})`)
  // 没登记的 kind 走兜底:灰的小圆,而且名字就是 kind 本身
  eq(alien.cls, 'row__src row__src--muted', '没登记的该走兜底灰')
  eq(alien.label, 'from-mars', '兜底的名字就是 kind 本身')
  eq(alien.shapes, 1, '兜底是一个空心小圆(一个形状)')
})

await check('TS3', '★ 标题左缘每行都在同一处,而且没被这一格吃掉太多宽度', async () => {
  const lefts = [...new Set(m.rows.map((r) => r.titleLeft))]
  eq(lefts.length, 1, `五行标题该从同一个 x 开始(实际 ${JSON.stringify(lefts)})`)
  // 插一格 = 16px 图标 + 两道 gap。`.row` 的 gap 是 10px,CSS 里给这一格左右各 -3px 把两道
  // gap 都收到 7px —— 于是标题左缘只后退 16+7+7-10 = 20px 而不是 26px。负边距没生效的话
  // 这两个数会是 10。
  const r0 = m.rows[0]
  eq(r0.gapBefore, 7, `✓ 和图标之间该是 7px(实际 ${r0.gapBefore};10 = 那两条负边距没生效)`)
  eq(r0.gapAfter, 7, `图标和标题之间该是 7px(实际 ${r0.gapAfter})`)
  // 标题本身还得占着这一行的大头
  ok(m.rows[0].titleW > m.paneW * 0.5, `标题该还占得下半行(实际 ${m.rows[0].titleW} / 面板 ${m.paneW})`)
})

await check('TS4', '副行不再复述来源(同一个事实两个说法只会占地方)', async () => {
  ok(!m.subs.some((s) => s.includes('飞书会议')), `副行不该再写「飞书会议」(实际 ${JSON.stringify(m.subs)})`)
})

await check('TS5', '★ ↻ 只画在会重复的那条上,而且是跟着字走、没把行撑高', async () => {
  const withRec = m.rows.filter((r) => r.rec)
  eq(withRec.length, 1, `只该有一行画 ↻(实际 ${withRec.length} 行)`)
  const r = withRec[0]
  eq(r.title.replace(/\s+/g, ''), '每周一的巡检', `该是那条重复的(实际「${r.title}」)`)
  // 和电脑端同一枚:四条 path 的方环(两截箭头)
  eq(r.rec.shapes, 4, `↻ 该是四条 path(实际 ${r.rec.shapes})`)
  ok(r.rec.w === 16 && r.rec.h === 16, `↻ 该是 16×16(实际 ${r.rec.w}×${r.rec.h})`)
  // ★ inline 元素的基线:不下沉的话它整个浮在字上方。±3px 是"看着在一条线上"的容差
  ok(Math.abs(r.rec.offCenter) <= 3, `↻ 该和标题的字对齐(中线差 ${r.rec.offCenter}px)`)
  // ★ 16px 图标塞进 20px 的行高不该把行顶高 —— 顶高了每一条重复待办都比别人高一截
  const plain = m.rows.find((x) => !x.rec)
  ok(plain && Math.abs(r.titleH - plain.titleH) < 0.5, `有 ↻ 的那行标题不该变高(实际 ${r.titleH} vs 别的 ${plain?.titleH})`)
  // 次要色:它是属性不是主角。和来源那枚灰同档,但和正文色分得开
  ok(r.rec.color !== r.titleColor, `↻ 该是次要色(和正文同为 ${r.rec.color} 就是没生效)`)
})

ok(errs.length === 0, `手机端不该有控制台报错(实际 ${JSON.stringify(errs.slice(0, 3))})`)

// 出图给人看观感 —— 断言量得出 16px 和颜色,量不出"五枚放一起分不分得开"。
// ⚠️ 不能用 `phone.screenshot()`:假手机窗是 opacity:0,那条路在不可见窗口上不返回。
const snap = async (name) => {
  await new Promise((r) => setTimeout(r, 400))
  const dataUrl = await M.app.evaluate(async () => (await globalThis.__phone.webContents.capturePage()).toDataURL())
  const f = join(process.cwd(), 'e2e', 'shots', name)
  writeFileSync(f, Buffer.from(dataUrl.split(',')[1], 'base64'))
  console.log('截图:', f)
}
await snap('phone-tasks-source.png')

await api(M.page, () => window.api.remote.setConfig({ enabled: false }))
await M.app.close()
if (process.env.SELENA_E2E_KEEP !== '1') rmSync(M.profile, { recursive: true, force: true })
process.exit(report() ? 0 : 1)
