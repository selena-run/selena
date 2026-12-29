// 「在 AI 回答上选中一段评论」—— 真 Electron。
//
// `node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/chat-text-comment-probe.mjs`
// 换皮截图:`CT_SKIN=<皮 id> …`(截图落在 .selena-out/ct-<步骤>-<皮>.png;断言不变)。
//
// 单测(chat-comment.test)在 jsdom 里把选区 → 锚点 → 插槽钉过了;jsdom 没有的这几样只能在这儿验:
//   CT1 真鼠标拖选 → 松手浮起「评论」,浮在选区**上方**;点它就地开框,框在那一段底下、焦点进框,
//       选区改由 ::highlight(rvc-picked) 接着标(真 Chromium 的 CSS Custom Highlight API)。
//   CT2 Enter 存下:卡片带引文行、正文换成 rvc-commented 高亮、输入框上方的篮子出现。
//   CT3 键盘那条路:⌃⇧M(Linux;mac 是 ⌘⇧M)走得到渲染层 —— 主进程的 before-input-event 没吞它。
//   CT4 提问气泡里拖选 ⇒ 不浮「评论」。
//   CT5 篮子展开写成「回答 · 小节」;「现在就发」拼成的那段原文(在主进程 `agent:send` 上截)。
//
// `agent:send` 的主进程监听整个摘掉换成记录器(同 review-comments-probe):只验发出去的是什么。

import { writeFileSync } from 'fs'
import { check, eq, launchApp, ok, report, section, settleAnimations, sleep, until } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

const SKIN = process.env.CT_SKIN || 'selena'
const P = projects()
const TAB = 'e2e-ct'

const ANSWER = `## 原因

\`mapLimit\` 是按**场景**并发的:每个场景里 arm 是串行跑的,但每条 arm 的完整 transcript 都留在内存里,直到整个场景跑完才释放。8 个场景 × 6 条 arm,峰值大概是 48 份 transcript 同时驻留。

这台机器只有 7GB,node 默认堆是 2096MB,跑到第 5 个场景左右就撑爆了。

## 两种改法

1. **并发单位改成 (场景, arm) 对**:CONCURRENCY 控的就是真正同时在跑的数量,峰值变成 CONCURRENCY 份。
2. **每条 arm 跑完立刻落盘**,内存里只留摘要。改动更小,但并发度还是按场景算,慢的场景会拖住整批。

我倾向第 1 种,顺手把结果改成 \`Map<sceneId, Map<armId, Result>>\`,下游的汇总不用动。`

const Q1 = '峰值大概是 48 份 transcript 同时驻留'
const C1 = '48 份是怎么算的?arm 是串行的,同一时刻一个场景里只有一份在跑才对 —— 先确认是不是哪里没释放,再决定改不改并发。'
const Q2 = '改动更小,但并发度还是按场景算'
const C2 = '我选这个。慢场景拖住整批可以接受,别动 mapLimit 的结构。'

const SENT = `我在你的回答上留了 2 条评论,请逐条处理:

1. 回答 · 原因
> ${Q1}
${C1}

2. 回答 · 两种改法
> ${Q2}
${C2}`

await section(`回答上选中评论(CT1-CT5)· ${SKIN}`, async () => {
  const L = await launchApp({
    noThrottle: true,
    seed: {
      ...defaultSeed(),
      'projects.json': { ...P.registry, currentProjectId: 'pA' },
      'selena-state.json': {
        version: 1,
        skinId: SKIN,
        theme: 'dark',
        tabs: [
          {
            id: TAB,
            title: '实跑探测脚本',
            model: '',
            effort: 'high',
            mode: 'edit',
            projectId: 'pA',
            sessionId: null,
            log: [
              { id: 1, kind: 'user', text: 'B 方案的探测脚本跑一半就 OOM 了,怎么回事?' },
              { id: 2, kind: 'assistant', text: ANSWER }
            ]
          }
        ],
        activeTabId: TAB,
        uiMode: 'expert'
      }
    }
  })
  const { page, app } = L
  await page.waitForSelector('.chat__body .msg--assistant', { timeout: 20_000 })
  await page.setViewportSize({ width: 1100, height: 860 })
  await settleAnimations(page)
  await sleep(400)
  await app.evaluate(({ ipcMain }) => {
    globalThis.__sends = []
    ipcMain.removeAllListeners('agent:send')
    ipcMain.on('agent:send', (_e, tabId, prompt) => globalThis.__sends.push({ tabId, prompt }))
  })
  const sends = () => app.evaluate(() => globalThis.__sends)
  const snap = async (name) => writeFileSync(`.selena-out/ct-${name}-${SKIN}.png`, await page.screenshot())

  /** 一段字在屏幕上的首字左缘 / 末字右缘(都取那个字竖直方向的中线)。 */
  const ends = (needle, sel = '.msg--assistant') =>
    page.evaluate(
      ({ needle, sel }) => {
        const root = [...document.querySelectorAll(sel)].at(-1)
        const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
        for (let t; (t = w.nextNode()); ) {
          const i = t.data.indexOf(needle)
          if (i < 0) continue
          const r = document.createRange()
          r.setStart(t, i)
          r.setEnd(t, i + 1)
          const a = r.getBoundingClientRect()
          r.setStart(t, i + needle.length - 1)
          r.setEnd(t, i + needle.length)
          const b = r.getBoundingClientRect()
          return { x0: a.left + 1, y0: a.top + a.height / 2, x1: b.right - 1, y1: b.top + b.height / 2, top: a.top }
        }
        return null
      },
      { needle, sel }
    )
  const drag = async (needle, sel) => {
    const e = await ends(needle, sel)
    if (!e) throw new Error(`没找到 ${needle}`)
    await page.mouse.move(e.x0, e.y0)
    await page.mouse.down()
    await page.mouse.move((e.x0 + e.x1) / 2, (e.y0 + e.y1) / 2, { steps: 4 })
    await page.mouse.move(e.x1, e.y1, { steps: 4 })
    await page.mouse.up()
    await sleep(150)
    return e
  }
  const hl = (name) =>
    page.evaluate((n) => {
      const h = CSS.highlights.get(n)
      return h ? [...h].map((r) => r.toString()) : []
    }, name)

  await check('CT1', '拖选 → 上方浮起「评论」→ 点开就地开框,选区改由高亮接着标', async () => {
    const e = await drag(Q1)
    eq(await page.evaluate(() => getSelection().toString()), Q1, '真鼠标选中的字')
    await until(async () => (await page.locator('.rvsel').count()) === 1, { label: '浮钮出现' })
    const bar = await page.locator('.rvsel').boundingBox()
    ok(bar.y + bar.height <= e.top + 1, `浮钮在选区上方(浮钮下沿 ${bar.y + bar.height} ≤ 选区上沿 ${e.top})`)
    await snap('1-select')
    await page.locator('.rvsel__btn').click()
    await until(async () => (await page.locator('.rvchat-slot .rvedit__input').count()) === 1, { label: '框开了' })
    const where = await page.locator('.rvedit__where').textContent()
    eq(where, `回答 · 原因 · 「${Q1.slice(0, 40)}」 · 重新拖选可以改范围`, '框顶上那行')
    ok(
      await page.evaluate(() => document.activeElement?.classList.contains('rvedit__input')),
      '焦点进了评论框'
    )
    ok(
      await page.evaluate(() => document.querySelector('.rvchat-slot').previousElementSibling.textContent.includes('48 份')),
      '框插在那一段底下'
    )
    eq(await hl('rvc-picked'), [Q1], 'picked 高亮')
    eq(await page.locator('.rvsel').count(), 0, '开了框浮钮收掉')
    await page.keyboard.type(C1)
    await sleep(100)
    await snap('2-edit')
  })

  await check('CT2', 'Enter 存下:卡片带引文、正文换成已评高亮、篮子出现', async () => {
    await page.keyboard.press('Enter')
    await until(async () => (await page.locator('.rvchat-slot .rvcard').count()) === 1, { label: '卡片' })
    eq(await page.locator('.rvcard__quote').textContent(), `「${Q1}」`, '引文行')
    eq(await hl('rvc-picked'), [], 'picked 清空')
    eq(await hl('rvc-commented'), [Q1], 'commented 高亮')
    eq((await page.locator('.rvbasket__count').textContent()).trim(), '1 条评论', '篮子')
  })

  await check('CT3', '⌃⇧M 走得到渲染层:有选区就直接开框', async () => {
    await page.evaluate((q) => {
      const root = document.querySelector('.msg--assistant')
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      for (let t; (t = w.nextNode()); ) {
        const i = t.data.indexOf(q)
        if (i < 0 || t.parentElement.closest('.rvchat-slot')) continue
        const r = document.createRange()
        r.setStart(t, i)
        r.setEnd(t, i + q.length)
        getSelection().removeAllRanges()
        getSelection().addRange(r)
        return
      }
    }, Q2)
    await page.keyboard.press('Control+Shift+M')
    await until(async () => (await page.locator('.rvchat-slot .rvedit__input').count()) === 1, { label: '⌃⇧M 开框' })
    ok((await page.locator('.rvedit__where').textContent()).startsWith('回答 · 两种改法'), '小节是「两种改法」')
    await page.keyboard.type(C2)
    await page.keyboard.press('Enter')
    await until(async () => (await page.locator('.rvcard').count()) === 2, { label: '第二张卡' })
    eq((await hl('rvc-commented')).sort(), [Q1, Q2].sort(), '两段都高亮')
    await page.mouse.click(5, 400) // 把焦点挪开,截图里不留框的焦点环
    await sleep(200)
    await snap('3-saved')
  })

  await check('CT4', '提问气泡里拖选 ⇒ 不浮「评论」', async () => {
    await drag('探测脚本跑一半', '.msg--user')
    await sleep(200)
    ok((await page.evaluate(() => getSelection().toString())).length > 0, '确实选中了')
    eq(await page.locator('.rvsel').count(), 0, '浮钮')
    await page.evaluate(() => getSelection().removeAllRanges())
  })

  await check('CT5', '篮子写「回答 · 小节」;现在就发拼出的原文', async () => {
    await page.locator('.rvbasket__toggle').click()
    await sleep(150)
    eq(await page.locator('.rvbasket__where').allTextContents(), ['回答 · 原因', '回答 · 两种改法'], '篮子位置')
    await snap('4-basket')
    await page.locator('.rvbasket .rvbtn.is-primary').click()
    await until(async () => (await sends()).length === 1, { label: 'agent:send' })
    const [s] = await sends()
    eq(s.tabId, TAB, 'tab')
    eq(s.prompt, SENT, '发出去的原文')
    await until(async () => (await page.locator('.rvbasket').count()) === 0, { label: '篮子清空' })
    eq(await page.locator('.rvcard').count(), 0, '卡片跟着清掉')
    eq(await hl('rvc-commented'), [], '高亮跟着清掉')
  })

  await app.close().catch(() => {})
})

report()
