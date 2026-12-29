// 手机端改档位(模型 / 用心程度 / 编辑模式,2026-08-09 用户要的)。
//
// 为什么这件事**必须**有一份 e2e,单测钉不住:
//
//  ① **两半都要落。** 档位有两个副本:活着的 SDK 会话,和渲染层 `tabs[]` 里那一条(桌面
//     每一轮都把后者随消息发下去)。只改会话的话,你回到电脑上再发一句就被打回去了 ——
//     而屏幕上一点痕迹都没有。这条只有"在手机上点一下,去看电脑那半边"才验得到:
//     单测里那两半在两个进程、各自被 mock 掉了。
//  ② **几何。** 那张面板是 `position: fixed` + 一个手算的 `bottom` 偏移(要让开底部导航 +
//     输入排 + 胶囊自己那一行)。算少了就是面板压住输入框(读作"这是个模态"),而 DOM、
//     类名、文本全都是对的 —— jsdom 里所有矩形恒等于 0,没有分辨力。
//  ③ **画出来了 ≠ 点得着。** 六颗 chip 挤在一行里,命中区要真的落在自己身上。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/phone-opts-probe.mjs

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, api, check, group, report, ok, eq, until } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

const PORT = 47411
const ADDR = '127.0.0.1'

const P = projects()

// 一段对话就够(这份探针要的是"改它的档位",不是列表形状)。**开局刻意是默认档**
// (model 空 / high / edit)—— 三样各改一次之后,三处都得看得出变化。
const state = {
  version: 1,
  activeTabId: 'tab-00',
  tabs: [
    {
      id: 'tab-00',
      title: '改预览',
      projectId: 'pA',
      model: '',
      effort: 'high',
      mode: 'edit',
      log: [
        { id: 1, kind: 'user', text: '把首页那张图换掉' },
        { id: 2, kind: 'assistant', text: '好,我看一下现在用的是哪张。' }
      ]
    }
  ]
}

const M = await launchApp({
  seed: { ...defaultSeed(), 'selena-state.json': state, 'projects.json': P.registry }
})

group('手机端:改这一段的档位')

const ran = await api(M.page, ({ addr, port }) => window.api.remote.setConfig({ address: addr, port, enabled: true }), {
  addr: ADDR,
  port: PORT
})
ok(ran && ran.state === 'running', `服务起来了(实际 ${JSON.stringify(ran)})`)
const offer = await api(M.page, () => window.api.remote.pair())
ok(offer && offer.url, '拿到配对地址')

// 假手机 = 同一个 Electron 里另开的窗(照别的 phone-* 探针那份做法)。
const phone = await (async () => {
  await M.app.evaluate(({ app, BrowserWindow }, u) => {
    app.on('certificate-error', (e, _wc, _u, _err, _cert, cb) => {
      e.preventDefault()
      cb(true)
    })
    const w = new BrowserWindow({
      width: 390,
      height: 700,
      show: true,
      opacity: 0,
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        partition: 'persist:selena-e2e-phone-opts'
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

const rect = (sel) =>
  phone.evaluate((s) => {
    const el = document.querySelector(s)
    if (!el || el.hidden) return null
    const b = el.getBoundingClientRect()
    return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) }
  }, sel)

/** 电脑那半边此刻显示的档位 —— 读的是 composer 上那两颗按钮(和人眼看到的同一处)。 */
const desktopOpts = () =>
  api(M.page, () => ({
    model: document.querySelector('.picker__btn-name')?.textContent?.trim() ?? '',
    effort: document.querySelector('.picker__btn-effort')?.textContent?.trim() ?? '',
    mode: document.querySelector('.mode-btn__name')?.textContent?.trim() ?? ''
  }))

const openSheet = async () => {
  await phone.evaluate(() => document.getElementById('optbar')?.click())
  await phone.waitForFunction(() => !document.getElementById('optsmenu')?.hidden, null, { timeout: 5000 })
}

await check('PO1', '停在列表上时没有那颗胶囊(那儿没有收件人)', async () => {
  await phone.waitForFunction(() => document.querySelector('[data-open="tab-00"]'), null, { timeout: 10000 })
  eq(await rect('#optbar'), null, '列表这一层不该出现档位胶囊')
})

await check('PO2', '进了某一段 ⇒ 胶囊出现,三段都在,而且开局是默认档', async () => {
  await phone.evaluate(() => document.querySelector('[data-open="tab-00"]')?.click())
  await phone.waitForFunction(() => document.getElementById('optbar') && !document.getElementById('optbar').hidden, null, {
    timeout: 10000
  })
  const t = await phone.evaluate(() => document.getElementById('optbar')?.textContent?.replace(/\s+/g, ' ').trim())
  ok((t ?? '').includes('仔细'), `该写着当前的用心程度(实际「${t}」)`)
  ok((t ?? '').includes('放手做'), `该写着当前的编辑模式(实际「${t}」)`)
  const r = await rect('#optbar')
  ok(r && r.h >= 20, `这一行要真的有高度(实际 ${JSON.stringify(r)})`)
})

await check('PO3', '★ 面板不许压住输入排,也不许压住胶囊自己(它是收起的唯一把手)', async () => {
  await openSheet()
  const [menu, voice, bar] = [await rect('.optsmenu'), await rect('.voice'), await rect('#optbar')]
  ok(menu && menu.h > 100, `面板要真的展开(实际 ${JSON.stringify(menu)})`)
  // 面板底边必须在输入排**和胶囊**上面 —— 这一条就是那个手算偏移的验收。
  ok(menu.y + menu.h <= voice.y, `面板底边(${menu.y + menu.h})不许越过输入排顶边(${voice.y})`)
  ok(menu.y + menu.h <= bar.y, `面板底边(${menu.y + menu.h})不许压住胶囊(顶边 ${bar.y})`)
  // 也不能高得把整屏吃掉:上面要留着看得见对话内容(不然它就是个模态)。
  ok(menu.y > 80, `面板顶边要给对话留出地方(实际 y=${menu.y})`)
})

await check('PO4', '六颗 chip 排得下,而且每一颗的中心点都点得着', async () => {
  const hits = await phone.evaluate(() =>
    Array.from(document.querySelectorAll('#optsmenu [data-opteffort]')).map((btn) => {
      const b = btn.getBoundingClientRect()
      const top = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)
      return {
        id: btn.dataset.opteffort,
        hit: !!top && (top === btn || btn.contains(top)),
        h: Math.round(b.height),
        inView: b.x >= 0 && b.x + b.width <= window.innerWidth
      }
    })
  )
  eq(hits.length, 6, `六档一个不少(实际 ${hits.length})`)
  for (const h of hits) {
    ok(h.hit, `「${h.id}」点得着`)
    ok(h.h >= 36, `「${h.id}」够得着(实际高 ${h.h}px)`)
    // ★ 六颗**一颗都不许被切掉**。第一版那排是横滚的,真机上「极致」正好卡在屏幕边上
    //   露出一半 —— 读起来像画坏了,而且没有任何"还能往右滑"的提示。改成换行之后
    //   这条断言才是真的(窄屏上它会变成两行,但六颗都在视野里)。
    ok(h.inView, `「${h.id}」整颗都在视野里(不许被屏幕边切掉)`)
  }
})

await check('PO5', '★★ 改用心程度:手机上点一下,电脑那半边跟着变(两半都落了)', async () => {
  await phone.evaluate(() => document.querySelector('#optsmenu [data-opteffort="max"]')?.click())
  // 胶囊当场就变(乐观上屏),而且转金 —— 会花钱的那两档不看面板也得看得出来。
  await phone.waitForFunction(() => document.querySelector('#optbar .optbar__effort.is-hot'), null, { timeout: 5000 })
  // 用心程度那一档**刻意不收起面板**(要连着点几下比对手感,同电脑端那条取舍)。
  eq(await phone.evaluate(() => document.getElementById('optsmenu').hidden), false, '改用心程度不该收起面板')
  // ⚠️ 电脑那颗按钮上写的是 **label**(`尽力`),不是 `Max`。2026-08-11 定的界线:
  //    「标签一律中文,`name`(Max / High / Auto …)只在说明行里以括注出现」——
  //    agent-choices.ts:88 那段注释写着「别改回去」。PO5–PO7 三条照旧写着英文 name,
  //    于是 until 恒等不到、10 秒超时。改的是探针读到的**同一个档位**的另一种叫法,
  //    被测行为一个字没动(手机点一下 → 两半都落)。
  const d = await until(async () => {
    const o = await desktopOpts()
    return o.effort === '尽力' ? o : null
  }, { label: '电脑那边的用心程度变成「尽力」(max)' })
  eq(d.effort, '尽力', '电脑上那颗按钮该跟着变')
})

await check('PO6', '★★ 改编辑模式:同样两半都落,而且这一样点完就收起面板', async () => {
  await phone.evaluate(() => document.querySelector('#optsmenu [data-optmode="auto"]')?.click())
  await phone.waitForFunction(() => document.getElementById('optsmenu').hidden === true, null, { timeout: 5000 })
  const t = await phone.evaluate(() => document.getElementById('optbar')?.textContent ?? '')
  ok(t.includes('智能'), `胶囊该写着新模式(实际「${t.replace(/\s+/g, ' ').trim()}」)`)
  // 同 PO5:模式键上也是 label —— auto 写作「智能」(agent-choices.ts:125)。
  const d = await until(async () => {
    const o = await desktopOpts()
    return o.mode === '智能' ? o : null
  }, { label: '电脑那边的模式变成「智能」(auto)' })
  eq(d.mode, '智能', '电脑上那颗模式键该跟着变')
  // 上一样改的不能被这一样冲掉 —— **缺席 = 别动它**,一条一条发就是为了这个。
  eq(d.effort, '尽力', '刚改的用心程度不许被这一下打回去')
})

await check('PO7', '★ 改模型:单子里那一行「不指定模型」的 id 是空串,也点得动', async () => {
  await openSheet()
  const ids = await phone.evaluate(() =>
    Array.from(document.querySelectorAll('#optsmenu [data-optmodel]')).map((b) => b.dataset.optmodel)
  )
  ok(ids.includes(''), `单子里必须有「不指定模型」那一行(实际 ${JSON.stringify(ids)})`)
  const pick = ids.find((x) => x) ?? ''
  await phone.evaluate((id) => document.querySelector(`#optsmenu [data-optmodel="${id}"]`)?.click(), pick)
  await phone.waitForFunction(() => document.getElementById('optsmenu').hidden === true, null, { timeout: 5000 })
  // 「不指定模型」那一行的名字也中文化了(`默认(推荐)`,agent-choices.ts:41)——
  // 专名 Opus / Fable / Sonnet / Haiku 保留英文,所以下面只需要认这一行的中文名。
  const d = await until(async () => {
    const o = await desktopOpts()
    return o.model && o.model !== '默认(推荐)' ? o : null
  }, { label: '电脑那边的模型名变了' })
  ok(d.model.length > 0, `电脑上该显示新模型(实际「${d.model}」)`)
  eq(d.effort, '尽力', '前面两样仍然是刚改过的那个')
  eq(d.mode, '智能', '前面两样仍然是刚改过的那个')
})

await check('PO8', '退回列表 ⇒ 胶囊和面板一起收掉(那一层不给改)', async () => {
  await phone.evaluate(() => document.getElementById('back')?.click())
  await phone.waitForFunction(() => document.querySelector('#pane-chat [data-hist]'), null, { timeout: 10000 })
  eq(await rect('#optbar'), null, '列表这一层不该有胶囊')
  eq(await phone.evaluate(() => document.getElementById('optsmenu').hidden), true, '面板也该收掉')
})

await check('PO9', '整条路上没有控制台报错', () => {
  eq(errs.length, 0, `控制台应干净(实际 ${JSON.stringify(errs.slice(0, 3))})`)
})

// 出一张图给人看观感 —— 断言说不出"这张面板读起来顺不顺"。
await phone.evaluate(() => document.querySelector('[data-open="tab-00"]')?.click())
await phone.waitForFunction(() => document.getElementById('optbar') && !document.getElementById('optbar').hidden, null, {
  timeout: 10000
})
await openSheet()
await new Promise((r) => setTimeout(r, 400))
const dataUrl = await M.app.evaluate(async () => (await globalThis.__phone.webContents.capturePage()).toDataURL())
const shotPath = process.env.PROBE_SHOT ?? join(M.profile, 'phone-opts.png')
writeFileSync(shotPath, Buffer.from(dataUrl.split(',')[1], 'base64'))
console.log('截图:', shotPath)

// ⚠️ **一定要关掉**:不关的话那个远程端口会一直被占着,而下一次跑这份探针会死在
//    「这个端口被别的程序占着了」—— 那句报错读起来像功能坏了,其实是上一次没收摊。
await M.app.close()

report()
