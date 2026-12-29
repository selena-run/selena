// 手机端秘书屏:**简报钉在顶上**吗 —— 用户报「会话太长滑动时会将简报滑出屏幕,我希望常驻」。
//
// 为什么必须是 e2e:这条毛病和它的修法**全在布局里**。要验的三件事 jsdom 一件都答不了 ——
// 「钉住时它是不是真的贴着内容区上沿」「收紧之后问候是不是真的没了、meta 是不是真的被截了」
// 「收紧的那一刻下面的内容有没有往上跳」。最后一条是这次唯一真正危险的地方:sticky 的元素
// **仍然占着流内高度**,一收紧就会把下面的内容整体上拽一截,而那正发生在手指滑动的途中。
// 修法是把矮掉的那点补成 margin-bottom(见 butler-view.applyPin),这里量的就是那条不变式:
// **流内总高在紧凑/完整两态下必须一模一样**。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/phone-brief-pin-probe.mjs

import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, api, check, group, report, ok, eq } from './harness.mjs'
import { defaultSeed, tasks, laterToday, noAttention } from './seeds.mjs'

const PORT = 47403
const ADDR = '127.0.0.1'

const yesterday9 = (() => {
  const d = new Date()
  d.setDate(d.getDate() - 1)
  d.setHours(9, 0, 0, 0)
  return d.toISOString()
})()

const task = (id, title, scheduled) => ({
  id,
  title,
  state: 'TODO',
  tags: [],
  recurrence: null,
  createdAt: yesterday9,
  scheduled,
  source: { kind: 'manual' }
})

// 简报要**满配**:一句问候(死网关 ⇒ 降级成按时段的模板句)+ 三条,其中一条的 meta 长到
// 换行 —— 那条正是"收紧 = meta 收成单行截断"的判据。
const LONG = '沙丘 dune-admin 导出接口 nginx 超时调大到 300s 并回归验证一遍'
const seed = defaultSeed({
  // ⚠️ 用 `noAttention`:会议/待办的主动提醒会往「需要你关注」里塞行,那一节排在简报**上面**,
  //    行数一变,"滑多少才钉住"就跟着变 —— 而这套断言只关心简报本身。
  'butler.json': noAttention({
    // 下面要有**滚得动**的内容:8 条待裁决 + 2 份草稿,足够把这一屏撑过一屏半。
    proposals: Array.from({ length: 8 }, (_, i) => ({
      id: `p${i}`,
      title: `待裁决第 ${i + 1} 条`,
      source: 'butler-scan',
      createdAt: yesterday9
    })),
    replyDrafts: [1, 2].map((n) => ({
      id: `d${n}`,
      chatId: `oc_${n}`,
      messageId: `om_${n}`,
      chatName: `产品组 ${n}`,
      quote: '这个接口今天能上吗',
      text: '今天下午我先把导出那条链路压测一遍,通了就上。',
      createdAt: yesterday9
    }))
  }),
  // ⚠️ 长标题要放在**今天还没到点**那件事上,不是逾期那件:简报里带 meta 的是「今天有 N 件事」
  //    那条,meta = `时刻 · 今天最早那件的标题`。逾期那条只有一句话、没有 meta。
  'tasks.json': tasks({ tasks: [task('t-overdue', '交周报', yesterday9), task('t-a', LONG, laterToday(60))] })
})

const M = await launchApp({ seed })

group('简报常驻(手机)')

const ran = await api(M.page, ({ addr, port }) => window.api.remote.setConfig({ address: addr, port, enabled: true }), {
  addr: ADDR,
  port: PORT
})
ok(ran && ran.state === 'running', `服务起来了(实际 ${JSON.stringify(ran)})`)
const offer = await api(M.page, () => window.api.remote.pair())
ok(offer && offer.url, '拿到配对地址')

// 假手机 = 同一个 Electron 里另开的窗(照 phone-image-probe 那份;三条注意事项同那儿)。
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
        partition: 'persist:selena-e2e-phone-pin'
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

/** 那条带 meta 的简报行:正文和 meta 是上下两行,还是左右两半。 */
const rowShape = () =>
  phone.evaluate(() => {
    const row = Array.from(document.querySelectorAll('.pin .row')).find((r) => r.querySelector('.row__s'))
    const t = row.querySelector('.row__t').getBoundingClientRect()
    const s = row.querySelector('.row__s').getBoundingClientRect()
    return { stacked: s.top >= t.bottom - 1, sameLine: s.left > t.right - 1, tW: t.width, rowW: row.getBoundingClientRect().width }
  })

// 页面里量一份读数。**`flow` 是关键的那个**:参照元素在**文档**里的位置(屏上位置 + 已滚距离)
// —— 它跨滚动位置可比,所以"下面的内容有没有跳"可以在同一个滚动位置上、只切紧凑/完整两态来验。
const measure = () =>
  phone.evaluate(() => {
    const pane = document.getElementById('pane-butler')
    const pin = document.querySelector('.pin')
    const brief = document.querySelector('.pin .brief')
    const meta = document.querySelector('.pin .row__s--wrap')
    // 参照元素:简报**下面**的第一节(草稿那一节的节头)。它必须一动不动。
    const ref = Array.from(document.querySelectorAll('#butlerBody .sec__head')).find((e) => e.textContent.includes('等你发的回复'))
    const r = (e) => (e ? e.getBoundingClientRect() : null)
    // ⚠️ 高度/位置**不取整**:补偿量本来就是分数像素,取整之后 1px 以内的抖动就看不见了 ——
    //    而这套断言要守的正是那个量级(见 butler-view.applyPin 那条注释)。
    return {
      scrollTop: pane.scrollTop,
      scrollHeight: pane.scrollHeight,
      stuck: !!pin?.classList.contains('is-stuck'),
      open: !!pin?.classList.contains('is-open'),
      // 钉住时它停在**内容盒**上沿 = pane 上边 + 那档上留白;头上那条缝由 pin 自己的实心投影盖住
      gap: Math.round(r(pin).top - r(pane).top),
      padTop: Math.round(parseFloat(getComputedStyle(pane).paddingTop)),
      shadow: getComputedStyle(pin).boxShadow,
      pinH: r(pin).height,
      margin: parseFloat(getComputedStyle(pin).marginBottom),
      greetH: brief ? Math.round(r(brief).height) : 0,
      metaWrap: meta ? getComputedStyle(meta).whiteSpace : '',
      metaClipped: meta ? meta.scrollWidth > meta.clientWidth + 1 : false,
      // ★ 参照元素在文档里的位置
      flow: r(ref).top + pane.scrollTop,
      // 钉住的那块必须**盖住**下面滑过去的内容(不能透)
      pinBg: getComputedStyle(pin).backgroundColor,
      z: getComputedStyle(pin).zIndex
    }
  })

await check('BP1', '进助理屏:简报有 3 条,没滑动时是完整的(问候在、meta 换行)', async () => {
  await phone.evaluate(() => document.querySelector('[data-tab="butler"]')?.click())
  await phone.waitForSelector('.pin', { timeout: 10000 })
  // 简报是异步生成的(问候那句要等模型超时降级),条目齐了才开始量
  await phone.waitForFunction(() => document.querySelectorAll('.pin .row').length >= 3, null, { timeout: 15000 })
  const m = await measure()
  ok(!m.stuck, `顶上时不该是钉住态(实际 ${JSON.stringify(m)})`)
  ok(m.greetH > 0, '问候那句该在')
  eq(m.metaWrap, 'normal', 'meta 该是换行的(完整态)')
  // ★ 完整态里 meta 在正文**下面一行**,不是右边半格 —— 长 meta 挤在同一行会把正文压成窄条
  //   (那层 `.row__main` 曾经漏掉过,注释和真页面对不上)。
  const shape = await rowShape()
  ok(shape.stacked, `完整态该是上下两行(实际 ${JSON.stringify(shape)})`)
  ok(shape.tW > shape.rowW * 0.8, `正文该占满整行宽(实际 ${shape.tW.toFixed(1)} / ${shape.rowW.toFixed(1)})`)
  ok(m.scrollHeight - 600 > 200, `这一屏得真的滚得动(scrollHeight=${m.scrollHeight})`)
})

let compact
await check('BP2', '滑下去 ⇒ 简报贴在内容区上沿、收紧(问候没了、meta 收成单行截断)', async () => {
  await phone.evaluate(() => {
    document.getElementById('pane-butler').scrollTop = 320
  })
  await phone.waitForFunction(() => document.querySelector('.pin')?.classList.contains('is-stuck'), null, { timeout: 5000 })
  compact = await measure()
  eq(compact.gap, compact.padTop, `钉住时该停在内容盒上沿(= pane 上留白 ${compact.padTop}px)`)
  // 它头上那条上留白必须被盖住 —— 内容是从它底下滑过去的,那条缝里会露出正在滑过的字。
  // 判据是那块**向上偏移的实心投影**(不参与布局,所以不影响高度补偿)。
  ok(
    new RegExp(`0px -${compact.padTop}px 0px 0px`).test(compact.shadow),
    `钉住时该有一块向上 ${compact.padTop}px 的实心投影盖住那条缝(实际 ${compact.shadow})`
  )
  eq(compact.greetH, 0, '收紧后问候那句该没了')
  eq(compact.metaWrap, 'nowrap', 'meta 该收成单行')
  ok(compact.metaClipped, '那条长 meta 该真的被截了(不是刚好放得下)')
  // 盖住:内容是从它**底下**滑过去的,透了就是两层字叠在一起
  ok(!/rgba\(0, 0, 0, 0\)|transparent/.test(compact.pinBg), `钉住的那块得有底色(实际 ${compact.pinBg})`)
  ok(Number(compact.z) >= 1, `得压在滑过去的内容上面(z-index=${compact.z})`)
})

await check('BP2b', '收紧时让位的是 meta,正文一个字都不能被吃掉', async () => {
  // ⚠️ 判据是 **Range 量出来的文字精确宽度**,不是 `scrollWidth > clientWidth` —— 后者取整,
  //    看不出"只差 0.03px、于是最后一个字变成省略号"这种(踩过:正文显示成「今天有 1 件…」,
  //    而 scrollWidth 和 clientWidth 都报 90)。
  const got = await phone.evaluate(() => {
    const row = Array.from(document.querySelectorAll('.pin .row')).find((r) => r.querySelector('.row__s'))
    const textW = (e) => {
      const r = document.createRange()
      r.selectNodeContents(e)
      return r.getBoundingClientRect().width
    }
    const t = row.querySelector('.row__t')
    const s = row.querySelector('.row__s')
    return { tBox: t.getBoundingClientRect().width, tText: textW(t), sBox: s.getBoundingClientRect().width, sText: textW(s) }
  })
  ok(got.tBox + 0.5 >= got.tText, `正文该整句放得下(框 ${got.tBox.toFixed(2)} vs 文字 ${got.tText.toFixed(2)})`)
  ok(got.sText > got.sBox + 1, `那条长 meta 该是被截的那个(框 ${got.sBox.toFixed(2)} vs 文字 ${got.sText.toFixed(2)})`)
  // 紧凑态是"上下两行"的**故意例外**:钉住时摆回同一行,一条只占一行
  const shape = await rowShape()
  ok(shape.sameLine, `紧凑态该摆回同一行(实际 ${JSON.stringify(shape)})`)
})

await check('BP3', '★ 收紧没把下面的内容拽上去:流内总高与参照元素的文档位置都不变', async () => {
  // 同一个滚动位置上点开成完整态 —— 两态的**流内**读数必须一致。
  await phone.evaluate(() => document.querySelector('.pin')?.click())
  await phone.waitForFunction(() => document.querySelector('.pin')?.classList.contains('is-open'), null, { timeout: 5000 })
  const open = await measure()
  const near = (a, b, slack = 0.5) => Math.abs(a - b) < slack
  ok(open.greetH > 0, '点开后问候该回来')
  ok(open.pinH > compact.pinH + 10, `点开该明显比紧凑态高(${open.pinH} vs ${compact.pinH})`)
  // ★ 这三条就是"不跳"本身。亚像素容差:布局本身是分数像素,差半个像素以内不构成"跳"
  //   (而 1px 以上就会被 scroll anchoring 放大成看得见的抖动 —— 那正是补偿量必须带小数的原因)。
  ok(near(open.scrollTop, compact.scrollTop), `点开不该改变滚动位置(${compact.scrollTop} → ${open.scrollTop})`)
  ok(near(open.scrollHeight, compact.scrollHeight), `流内总高该恒定(紧凑 ${compact.scrollHeight} / 完整 ${open.scrollHeight})`)
  ok(near(open.flow, compact.flow), `下面那一节在文档里的位置该恒定(紧凑 ${compact.flow} / 完整 ${open.flow})`)
  // 补偿量必须真的在干活:紧凑态补一大截,而两态的**流内**高度(自己的高 + 补偿)必须相等。
  ok(compact.margin > 10, `紧凑态该补上 margin(实际 ${compact.margin}px)`)
  ok(
    near(compact.pinH + compact.margin, open.pinH + open.margin),
    `两态的流内高度该相等(紧凑 ${compact.pinH}+${compact.margin} / 完整 ${open.pinH}+${open.margin})`
  )
})

await check('BP4', '再点一下收回;滑回顶部 ⇒ 恢复完整,而且手动展开那一下作废', async () => {
  await phone.evaluate(() => document.querySelector('.pin')?.click())
  await phone.waitForFunction(() => !document.querySelector('.pin')?.classList.contains('is-open'), null, { timeout: 5000 })
  await phone.evaluate(() => document.querySelector('.pin')?.click()) // 展开着,看它会不会被滑回顶部清掉
  await phone.evaluate(() => {
    document.getElementById('pane-butler').scrollTop = 0
  })
  await phone.waitForFunction(() => !document.querySelector('.pin')?.classList.contains('is-stuck'), null, { timeout: 5000 })
  const m = await measure()
  ok(m.greetH > 0, '回到顶部该是完整态')
  ok(!m.open, '手动展开那一下该作废(下次滑下去照样先收紧)')
  eq(m.margin, 0, '不钉住就不该有补偿 margin')
  // 再滑下去还得照样钉住(状态机没卡死)
  await phone.evaluate(() => {
    document.getElementById('pane-butler').scrollTop = 320
  })
  await phone.waitForFunction(() => document.querySelector('.pin')?.classList.contains('is-stuck'), null, { timeout: 5000 })
})

await check('BP5', '切去待办再切回来:不该以紧凑态开场(root 高 0 那条坑)', async () => {
  await phone.evaluate(() => {
    document.getElementById('pane-butler').scrollTop = 0
  })
  await phone.waitForFunction(() => !document.querySelector('.pin')?.classList.contains('is-stuck'), null, { timeout: 5000 })
  await phone.evaluate(() => document.querySelector('[data-tab="tasks"]')?.click())
  await new Promise((r) => setTimeout(r, 500))
  await phone.evaluate(() => document.querySelector('[data-tab="butler"]')?.click())
  await new Promise((r) => setTimeout(r, 500))
  const m = await measure()
  ok(!m.stuck, `切回来该是完整态(实际 ${JSON.stringify(m)})`)
  ok(m.greetH > 0, '问候该在')
})

ok(errs.length === 0, `手机端不该有控制台报错(实际 ${JSON.stringify(errs.slice(0, 3))})`)

// 出图给人看观感(断言看不出"读起来对不对")。**两态各一张** —— 这条改动的全部争议都在
// "钉住那块占多大、读起来还完整吗",一张图答不了。
// ⚠️ 不能用 `phone.screenshot()` —— 假手机窗是 opacity:0,那条路在不可见窗口上不返回。
// 存进 e2e/shots(不是 profile —— 收尾会把 profile 整个删掉,图跟着没)
const shotDir = join(process.cwd(), 'e2e', 'shots')
const snap = async (name) => {
  await new Promise((r) => setTimeout(r, 400))
  const dataUrl = await M.app.evaluate(async () => (await globalThis.__phone.webContents.capturePage()).toDataURL())
  const f = join(shotDir, name)
  writeFileSync(f, Buffer.from(dataUrl.split(',')[1], 'base64'))
  console.log('截图:', f)
}
await phone.evaluate(() => {
  document.getElementById('pane-butler').scrollTop = 0
})
await phone.waitForFunction(() => !document.querySelector('.pin')?.classList.contains('is-stuck'), null, { timeout: 5000 })
await snap('phone-brief-full.png')
await phone.evaluate(() => {
  document.getElementById('pane-butler').scrollTop = 320
})
await phone.waitForFunction(() => document.querySelector('.pin')?.classList.contains('is-stuck'), null, { timeout: 5000 })
await snap('phone-brief-pin.png')

await api(M.page, () => window.api.remote.setConfig({ enabled: false }))
await M.app.close()
if (process.env.SELENA_E2E_KEEP !== '1') rmSync(M.profile, { recursive: true, force: true })
process.exit(report() ? 0 : 1)
