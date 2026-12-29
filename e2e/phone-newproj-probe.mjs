// 手机端「开一段新对话」那条路。2026-08-10 改版之后它只有一个入口:**底下那个输入框**。
// 顶上那颗「＋ 新对话」(和它摊出来的那张单子)拆了 —— 那颗键开出来的是一段空对话,
// 手机上开完还得再打一次字;而"开在哪个项目"这个问题输入框照样会问:
//   · 顶栏筛到某个项目 ⇒ 直接开在那儿,不问第二遍;
//   · 停在「全部」⇒ 按发送**弹一张单子**(#sendproj),默认勾着最上面那个。
//
// 为什么这份必须是 e2e(三件事单测都没有分辨力):
//  ① **那张单子真的看得见**。上一版它是摊在列表里的(.newproj),在长列表下被 flex 压成
//     0 高:DOM 里那几个按钮一个不少、`innerHTML` 断言全绿,而屏幕上什么都没有
//     (2026-08-09 用户实测)。现在它改成了贴底的浮层,结构上碰不到那件事 —— 但判据仍然
//     只能是**真实布局下的高度** + `elementFromPoint`("画出来了"和"点得着"不是一回事),
//     jsdom 里所有高度恒等于 0。
//  ② **项目的先后 = 屏幕上那几节的先后**(2026-08-10 用户要的)。这条要三处对齐:单子、
//     顶栏下拉、列表分节 —— 而"顺序"这种事只有把三份真的读出来比一遍才算数。
//  ③ **取消是一条真路径**:单子敞着时一个字都不许清,否则"点了取消,刚打的话没了"。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/phone-newproj-probe.mjs

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, api, check, group, report, ok, eq } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

const PORT = 47409
const ADDR = '127.0.0.1'

// 三个真项目(general / 项目A / 项目B)—— 单子上该有三行。
const P = projects()

// 30 段 —— 要的就是"列表长到溢出"。①**只在溢出时才犯**:短列表下那张单子好端端的
// (实测 390×600:长列表 0px / 短列表 278px),所以行数不够这份探针就是永远绿的假测。
const N = 30
const state = {
  version: 1,
  activeTabId: 'tab-00',
  // 轮流挂在两个项目下 ⇒「全部」时列表按项目分节,和用户手机上看到的形状一样。
  tabs: Array.from({ length: N }, (_, i) => ({
    id: `tab-${String(i).padStart(2, '0')}`,
    title: `第 ${i + 1} 段对话`,
    projectId: i % 2 ? 'pA' : 'pB',
    log: [
      { id: 1, kind: 'user', text: `第 ${i + 1} 段我问的那句` },
      { id: 2, kind: 'assistant', text: `第 ${i + 1} 段她答的那句` }
    ]
  }))
}

// ⚠️ **电脑那头刻意停在 pB**(注册表里它排最后)。手机的列表是电脑排好的:当前项目那一组
//    在最前(见 main/remote-chat.ts 的 listChats)—— 于是屏幕上第一节是「项目B」,而注册表
//    顺序是 [日常工作台, 项目A, 项目B]。②那条要的正是这种"屏幕的先后和注册表的先后完全
//    不一样"的局面:两者一致的话,顺序读错了也测不出来。
const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'selena-state.json': state,
    'projects.json': { ...P.registry, currentProjectId: 'pB' }
  }
})

group('手机端:新对话开在哪个项目')

const ran = await api(M.page, ({ addr, port }) => window.api.remote.setConfig({ address: addr, port, enabled: true }), {
  addr: ADDR,
  port: PORT
})
ok(ran && ran.state === 'running', `服务起来了(实际 ${JSON.stringify(ran)})`)
const offer = await api(M.page, () => window.api.remote.pair())
ok(offer && offer.url, '拿到配对地址')

// 假手机 = 同一个 Electron 里另开的窗(照 phone-list-scroll-probe 那份:放行自签证书 /
// show:true+opacity:0 / 不给 preload)。⚠️ **窗高刻意矮一档(700)** —— ①的判据是"内容溢出",
// 矮一点让这件事更稳,也更接近半屏/小屏那种最容易犯的极端。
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
        partition: 'persist:selena-e2e-phone-newproj'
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

/** 在输入框里打一句话并按发送 —— 这是现在开一段新对话**唯一**的入口。 */
const sendLine = (text) =>
  phone.evaluate((t) => {
    const box = document.getElementById('say')
    box.value = t
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  }, text)
const backToList = async () => {
  await phone.evaluate(() => document.getElementById('back')?.click())
  await phone.waitForFunction(() => document.querySelector('#pane-chat [data-hist]'), null, { timeout: 10000 })
}
/** 顶栏下拉换项目 —— 走真页面那条路(不是调内部方法):要验的正是这两处的接线。 */
const pickProject = async (name) => {
  await phone.evaluate(() => document.getElementById('proj')?.click())
  await phone.waitForFunction(() => !document.getElementById('projmenu')?.hidden, null, { timeout: 5000 })
  await phone.evaluate((n) => {
    const b = Array.from(document.querySelectorAll('#projmenu [data-proj]')).find((x) => x.textContent.includes(n))
    b?.click()
  }, name)
  await phone.waitForFunction((n) => document.getElementById('proj')?.textContent?.includes(n), name, { timeout: 5000 })
}

await check('PN1', '前提:停在「全部」、列表长到溢出;顶上那颗「＋ 新对话」真的没了', async () => {
  await phone.waitForFunction((n) => document.querySelectorAll('[data-open]').length >= n, N, { timeout: 10000 })
  const m = await phone.evaluate(() => {
    const pane = document.getElementById('pane-chat')
    return {
      rows: pane.querySelectorAll('[data-open]').length,
      overflow: pane.scrollHeight - pane.clientHeight,
      proj: document.getElementById('proj')?.textContent?.trim(),
      newBtn: pane.querySelectorAll('[data-new]').length,
      ph: document.getElementById('say')?.placeholder ?? ''
    }
  })
  eq(m.rows, N, `该有 ${N} 行`)
  // ★ 这一条是整份探针的**有效性前提**:不溢出的话①那条 bug 根本不出现,后面全是假绿。
  ok(m.overflow > 200, `列表必须真的溢出(实际可滚 ${m.overflow}px)`)
  ok((m.proj ?? '').startsWith('全部'), `顶栏该停在「全部」(实际「${m.proj}」)`)
  // ★ 那颗键必须是真的没了:留着一个入口不改,就是两个地方开新对话、规矩还不一样。
  eq(m.newBtn, 0, '列表顶上不该再有「＋ 新对话」')
  ok(/发送时挑项目/.test(m.ph), `占位符要提前说"按下去会问一句"(实际「${m.ph}」)`)
})

await check('PN2', '★「全部」时按发送:单子弹出来,而且**真的有高度**', async () => {
  await sendLine('这一句该问我开在哪')
  await phone.waitForFunction(() => document.querySelectorAll('[data-sendproj]').length > 0, null, { timeout: 5000 })
  const m = await phone.evaluate(() => {
    const card = document.getElementById('sendproj')
    const btns = Array.from(card.querySelectorAll('[data-sendproj]'))
    const r = card.getBoundingClientRect()
    const voice = document.querySelector('.voice').getBoundingClientRect()
    return {
      h: Math.round(r.height),
      natural: card.scrollHeight,
      bottom: Math.round(r.bottom),
      voiceTop: Math.round(voice.top),
      names: btns.map((x) => x.textContent.replace(/\s+/g, ' ').trim()),
      btnH: Math.round(btns[0].getBoundingClientRect().height),
      cancel: !!card.querySelector('[data-sendcancel]'),
      typed: document.getElementById('say').value
    }
  })
  eq(m.names.length, 3, `三个项目一行不少(实际 ${JSON.stringify(m.names)})`)
  // ★ 正主:被压扁时这里是 **0**,而 DOM、类名、文本全都是对的。
  ok(m.h >= m.natural - 2, `单子不许被压扁(实际高 ${m.h}px / 自然高 ${m.natural}px)`)
  ok(m.btnH >= 44, `每行仍够 iOS 的 44pt 点击尺寸(实际 ${m.btnH}px)`)
  // ★ **不许压住输入排** —— 压住了它就读作模态,而这张单子是可以取消回去接着改那句话的。
  ok(m.bottom <= m.voiceTop, `单子底边要在输入排上面(单子 ${m.bottom} / 输入排 ${m.voiceTop})`)
  ok(m.cancel, '要有一条「取消」的路')
  // ★ ③:还没挑完,那句话必须原封不动待在框里。
  eq(m.typed, '这一句该问我开在哪', '单子敞着时一个字都不许清')
})

await check('PN3', '画出来了 ≠ 点得着:那三行的中心点确实落在自己身上', async () => {
  const hits = await phone.evaluate(() =>
    Array.from(document.querySelectorAll('[data-sendproj]')).map((btn) => {
      const b = btn.getBoundingClientRect()
      const top = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)
      return { id: btn.dataset.sendproj, hit: !!top && (top === btn || btn.contains(top)), y: Math.round(b.y) }
    })
  )
  for (const h of hits) ok(h.hit, `「${h.id}」那行点得着(中心 y=${h.y})`)
})

await check('PN4', '★ 三处的项目顺序是同一份:单子 = 顶栏下拉 = 卡上的标签', async () => {
  const m = await phone.evaluate(() => {
    const clean = (s) => s.replace(/\s+/g, ' ').replace(/[✓]/g, '').replace('默认', '').trim()
    const picks = Array.from(document.querySelectorAll('[data-sendproj]')).map((b) => clean(b.textContent))
    // 屏幕上的分组现在由**卡上那枚标签**说(项目名不再是第二层节头)。
    const secs = Array.from(document.querySelectorAll('#pane-chat .card__tag')).map((s) => s.textContent.trim())
    return { picks, secs, firstDefault: document.querySelector('[data-sendproj]')?.className ?? '' }
  })
  // 电脑那头停在 pB ⇒ 屏幕第一组是「项目B」,而注册表里它排最后 ——
  // 这条一破,"默认那个"和"最上面那组"就不是同一个项目了。
  eq(m.secs[0], '项目B', `屏幕第一组该是项目B(实际 ${JSON.stringify(m.secs)})`)
  eq(m.picks.slice(0, m.secs.length).join('|'), m.secs.join('|'), '单子的先后要和屏幕上那几组一致')
  ok(m.firstDefault.includes('is-on'), '第一行就是默认(打着勾)')

  await phone.evaluate(() => document.getElementById('proj')?.click())
  await phone.waitForFunction(() => !document.getElementById('projmenu')?.hidden, null, { timeout: 5000 })
  const menu = await phone.evaluate(() =>
    Array.from(document.querySelectorAll('#projmenu [data-proj]')).map((b) =>
      b.textContent.replace(/\s+/g, ' ').replace(/✓|\d+ 段/g, '').trim()
    )
  )
  await phone.evaluate(() => document.getElementById('proj')?.click())
  eq(menu[0], '全部', '下拉第一行是「全部」(它不是项目)')
  eq(menu.slice(1).join('|'), m.picks.join('|'), '下拉里项目的先后要和单子一致')
})

await check('PN5', '★ 取消 = 什么都没发生:字还在,再按一次单子照样出来', async () => {
  await phone.evaluate(() => document.querySelector('[data-sendcancel]')?.click())
  await phone.waitForFunction(() => document.getElementById('sendproj').hidden === true, null, { timeout: 5000 })
  const after = await phone.evaluate(() => ({
    typed: document.getElementById('say').value,
    inChat: !!document.getElementById('chat')
  }))
  eq(after.typed, '这一句该问我开在哪', '取消之后那句话要原封不动')
  eq(after.inChat, false, '取消不该把人带进任何一段对话')
  await sendLine('这一句该问我开在哪')
  await phone.waitForFunction(() => document.querySelectorAll('[data-sendproj]').length > 0, null, { timeout: 5000 })
  ok(true, '再按一次照样问')
})

await check('PN6', '挑一个项目 ⇒ 开在那儿、那句话一起发出去、框清空', async () => {
  // 装个探针收桌面那头的 `agent:event` —— "发出去了"必须在**另一块屏**上成立。
  await M.page.evaluate(() => {
    window.__heard = []
    window.api.agent.onEvent((ev) => {
      if (ev.kind === 'user') window.__heard.push(ev.text)
    })
  })
  await phone.evaluate(() => document.querySelector('[data-sendproj="pA"]')?.click())
  await phone.waitForFunction(() => document.getElementById('back') && !document.getElementById('back').hidden, null, {
    timeout: 10000
  })
  const note = await phone.evaluate(() => document.getElementById('pane-chat')?.textContent?.replace(/\s+/g, ' ').trim())
  ok((note ?? '').includes('在「项目A」里'), `新对话要直说开在哪(实际「${(note ?? '').slice(0, 60)}」)`)
  eq(await phone.evaluate(() => document.getElementById('say').value), '', '挑完那一下才清框(不然会发两遍)')
  eq(await phone.evaluate(() => document.getElementById('sendproj').hidden), true, '单子跟着收起来')
  for (let i = 0; i < 40 && !(await M.page.evaluate(() => window.__heard.includes('这一句该问我开在哪'))); i++) {
    await new Promise((r) => setTimeout(r, 250))
  }
  ok(
    await M.page.evaluate(() => window.__heard.includes('这一句该问我开在哪')),
    '那句话真的发出去了(电脑那头收得到)'
  )
  await backToList()
})

await check('PN7', '★ 顶栏筛到某个项目之后:直接开,不再问一遍', async () => {
  await pickProject('项目A')
  const ph = await phone.evaluate(() => document.getElementById('say').placeholder)
  ok(/开在「项目A」/.test(ph), `筛过之后占位符要直说去处(实际「${ph}」)`)
  await sendLine('筛过了,别再问我')
  await phone.waitForFunction(() => document.getElementById('back') && !document.getElementById('back').hidden, null, {
    timeout: 10000
  })
  // ⚠️ 两个判据都要:`hidden` 是"这一屏此刻在不在问",节点数是"收起来 = 一颗都不剩"
  //    (探针第一版只数节点,而收起来的单子还留着上一次的三行 —— 在一张早就关了的单子上翻红)。
  const quiet = await phone.evaluate(() => ({
    hidden: document.getElementById('sendproj').hidden,
    n: document.querySelectorAll('[data-sendproj]').length
  }))
  eq(quiet, { hidden: true, n: 0 }, '不该再弹单子')
  const note = await phone.evaluate(() => document.getElementById('pane-chat')?.textContent?.replace(/\s+/g, ' ').trim())
  ok((note ?? '').includes('在「项目A」里'), `该直接开在筛着的那个项目里(实际「${(note ?? '').slice(0, 60)}」)`)
  await backToList()
})

// ★ 层级:节头只有一层(而且和别的屏共用同一套),项目名是**贴在卡上的标签**
//   (2026-08-10 用户实测:"大小基本一致" → 先试过把一级调重,定稿改成把二级从节头里拿掉)。
//   这条只有真布局下才验得到:jsdom 里 getComputedStyle 拿不到样式表算出来的字号,而
//   "两层长得一样"、"标签被卡裁掉一半"都不会报任何错。
await check('PN9', '★ 节头只剩一层且三屏同款;项目名是卡上那枚标签,没被裁掉', async () => {
  await pickProject('全部')
  await phone.waitForFunction(() => document.querySelector('#pane-chat .card__tag'), null, { timeout: 8000 })
  const m = await phone.evaluate(() => {
    const head = document.querySelector('#pane-chat .sec__head')
    const tag = document.querySelector('#pane-chat .card__tag')
    const card = tag.closest('.card')
    const hs = getComputedStyle(head)
    const ts = getComputedStyle(tag)
    // 参照物:在**另一屏**里现挂一个光秃秃的 .sec__head。会话屏那个必须和它逐项相等 ——
    // 这条抓的正是"有人为了分层给会话屏加了一条只对这一屏生效的覆盖"。
    // ⚠️ 不去读待办屏现成的节头:那一屏的内容要等一次往返才画得出来,种子里没有待办时
    //    它根本不存在(第一版就是这么空转的)。现挂一个不依赖任何数据。
    const ref = document.createElement('div')
    ref.className = 'sec__head'
    ref.innerHTML = '<span>参照</span>'
    document.getElementById('pane-tasks').appendChild(ref)
    const os = getComputedStyle(ref)
    const other = { size: os.fontSize, weight: os.fontWeight, color: os.color, track: os.letterSpacing }
    ref.remove()
    const t = tag.getBoundingClientRect()
    const c = card.getBoundingClientRect()
    return {
      head: { size: hs.fontSize, weight: hs.fontWeight, color: hs.color, track: hs.letterSpacing },
      other,
      headClass: head.className,
      tag: { size: parseFloat(ts.fontSize), weight: parseInt(ts.fontWeight, 10), color: ts.color, radius: parseFloat(ts.borderRadius) },
      // 标签必须整个落在卡里面(卡是 overflow:hidden,挂在外面会被裁掉一半)
      inside: t.left >= c.left && t.right <= c.right && t.top >= c.top - 0.5,
      firstInCard: card.firstElementChild === tag,
      headText: head.textContent.replace(/\s+/g, ' ').trim(),
      tagText: tag.textContent.trim()
    }
  })
  eq(m.headText, '全部对话', '第一行节头还是「全部对话」')
  eq(m.tagText, '项目B', '卡上贴着的是项目名')
  // ★ 一级和别处那个光秃秃的 .sec__head 逐项相等 —— 这就是"和其他面板保持一致"的判据。
  eq(m.headClass, 'sec__head', '一级节头上不该再挂任何这一屏专用的修饰类')
  eq(m.head, m.other, '会话屏的节头要和别的面板完全同款')
  // 标签是另一类东西:更小、更重、有圆角、用主色 —— 它不是缩小版的节头。
  ok(m.tag.size < parseFloat(m.head.size), `标签该比节头小(标签 ${m.tag.size}px / 节头 ${m.head.size})`)
  ok(m.tag.radius >= 8, `标签该是个药丸形(实际圆角 ${m.tag.radius}px)`)
  ok(m.tag.color !== m.head.color, `标签的颜色该和节头不一样(都是 ${m.tag.color})`)
  ok(m.inside, '标签必须整个落在卡里(卡是 overflow:hidden,挂在外面会被裁掉)')
  ok(m.firstInCard, '标签是卡里的第一个孩子 —— 它是这张卡的名字,不能夹在两行对话中间')
})

await check('PN8', '整条路上没有控制台报错', () => {
  eq(errs.length, 0, `控制台应干净(实际 ${JSON.stringify(errs.slice(0, 3))})`)
})

// 出两张图给人看观感 —— 断言说不出"这几层读起来分不分得开、这张单子顺不顺"。
// 第一张是**光秃秃的列表**(两层节头就靠它看),第二张是弹着单子的样子。
await pickProject('全部')
await new Promise((r) => setTimeout(r, 300))
const listShot = await M.app.evaluate(async () => (await globalThis.__phone.webContents.capturePage()).toDataURL())
const listPath = process.env.PROBE_SHOT_LIST ?? join(M.profile, 'phone-chatlist.png')
writeFileSync(listPath, Buffer.from(listShot.split(',')[1], 'base64'))
console.log('截图(列表):', listPath)

await sendLine('看看这张单子好不好看')
await phone.waitForFunction(() => document.querySelectorAll('[data-sendproj]').length > 0, null, { timeout: 5000 })
await new Promise((r) => setTimeout(r, 400))
const dataUrl = await M.app.evaluate(async () => (await globalThis.__phone.webContents.capturePage()).toDataURL())
const shotPath = process.env.PROBE_SHOT ?? join(M.profile, 'phone-newproj.png')
writeFileSync(shotPath, Buffer.from(dataUrl.split(',')[1], 'base64'))
console.log('截图:', shotPath)

// 收尾见 align-probe 尾部那段:`report()` 只打印,不关 app —— 少了下面两句进程会挂着不退。
report()
await M.app.close()
process.exit(process.exitCode ?? 0)
