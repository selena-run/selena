// 「在 md 预览里选中一段评论」—— 真 Electron。
//
// `node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/doc-text-comment-probe.mjs`
// 换皮截图:`CT_SKIN=<皮 id> …`(截图落在 .selena-out/dt-<步骤>-<皮>.png;断言不变)。
//
// 单测(doc-comment.test / md-source-line.test)在 jsdom 里把锚点、行号、重写后跟着走钉过了;
// 这儿验只有真渲染才有的:
//   DT1 「代码」标签里的预览:真鼠标拖选 → 浮钮 → 开框 → Enter;图已经从代码块换成 SVG、代码块
//       已经被 shiki 切碎之后,行号还是准的。
//   DT2 高亮过的代码块里选一行 ⇒ 报那一行;表格里选一格 ⇒ 卡片在整张表底下。
//   DT3 有卡片在:双击卡片不开块编辑,双击正文照样开、照样写对那一块。
//   DT4 盘上的文件被改了(AI 干的事):正写着的框不丢字、不丢焦点,行号跟着挪。
//   DT5 右侧标签条上的文件预览也能评;切走再切回来没写完的还在。
//   DT6 发出去的原文。

import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { check, clickPanelToggle, eq, launchApp, ok, panelOpen, report, section, settleAnimations, sleep, until } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

const SKIN = process.env.CT_SKIN || 'selena'
const P = projects()
const TAB = 'e2e-dt'
const FILE = join(P.dirA, 'doc.md')
const MD = [
  '# 同步服务改造', // 1
  '', // 2
  '节点和客户端之间走一条长连接,断线后按游标续传。', // 3
  '', // 4
  '```mermaid', // 5
  'flowchart LR', // 6
  '  客户端 --> 节点', // 7
  '```', // 8
  '', // 9
  '## 端口', // 10
  '', // 11
  '默认监听 8790 端口,同一台机器上只跑一个实例。', // 12
  '', // 13
  '```ts', // 14
  'const port = 8790', // 15
  'const host = "127.0.0.1"', // 16
  '```', // 17
  '', // 18
  '| 场景 | 处理 |', // 19
  '| --- | --- |', // 20
  '| 断线 | 退避重连 |', // 21
  '', // 22
  '重连间隔固定 5 秒,最多重试 20 次。', // 23
  ''
].join('\n')
writeFileSync(FILE, MD)

await section(`md 预览里选中评论(DT1-DT6)· ${SKIN}`, async () => {
  const { page, app } = await launchApp({
    noThrottle: true,
    seed: {
      ...defaultSeed(),
      'projects.json': { ...P.registry, currentProjectId: 'pA' },
      'selena-state.json': {
        version: 1,
        skinId: SKIN,
        theme: 'dark',
        tabs: [{ id: TAB, title: '改造方案', model: '', effort: 'high', mode: 'edit', projectId: 'pA', sessionId: null, log: [{ id: 1, kind: 'user', text: '看下 doc.md' }] }],
        activeTabId: TAB,
        uiMode: 'expert'
      }
    }
  })
  await page.waitForSelector('.titlebar .layoutpick__btn', { timeout: 20_000 })
  await page.setViewportSize({ width: 1400, height: 900 })
  await app.evaluate(({ ipcMain }) => {
    globalThis.__sends = []
    ipcMain.removeAllListeners('agent:send')
    ipcMain.on('agent:send', (_e, tabId, prompt) => globalThis.__sends.push({ tabId, prompt }))
  })
  if (!(await panelOpen(page, 'preview'))) await clickPanelToggle(page, '展开预览')
  await page.locator('.tab--code').first().click()
  const ED = '.editor[data-project="pA"]'
  await page.waitForSelector(ED, { timeout: 20_000 })
  await page.locator(`${ED} .ftree__row`, { hasText: 'doc.md' }).first().click()
  const ready = (pane) =>
    until(
      async () => (await page.locator(`${pane} .md-mermaid svg`).count()) === 1 && (await page.locator(`${pane} pre span[style]`).count()) > 0,
      { label: '图画完、代码上完色', timeout: 30_000 }
    )
  await ready(ED)
  await settleAnimations(page)
  const snap = async (name) => writeFileSync(`.selena-out/dt-${name}-${SKIN}.png`, await page.screenshot())

  /** 真鼠标拖选 `needle`(可以跨文字节点)。 */
  const drag = async (needle, pane) => {
    const e = await page.evaluate(
      ({ needle, pane }) => {
        const root = document.querySelector(`${pane} [data-find-doc]`)
        const ns = []
        const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
        for (let t; (t = w.nextNode()); ) if (!t.parentElement.closest('.rvchat-slot, .md-mermaid, button')) ns.push(t)
        const all = ns.map((t) => t.data).join('')
        const i = all.indexOf(needle)
        if (i < 0) return null
        const box = (k) => {
          let acc = 0
          for (const t of ns) {
            if (k < acc + t.length) {
              const r = document.createRange()
              r.setStart(t, k - acc)
              r.setEnd(t, k - acc + 1)
              t.parentElement.scrollIntoView({ block: 'center' })
              return r
            }
            acc += t.length
          }
        }
        const ra = box(i)
        const rb = box(i + needle.length - 1)
        const a = ra.getBoundingClientRect()
        const b = rb.getBoundingClientRect()
        return { x0: a.left + 1, y0: a.top + a.height / 2, x1: b.right - 1, y1: b.top + b.height / 2 }
      },
      { needle, pane }
    )
    if (!e) throw new Error(`没找到 ${needle}`)
    await page.mouse.move(e.x0, e.y0)
    await page.mouse.down()
    await page.mouse.move((e.x0 + e.x1) / 2, (e.y0 + e.y1) / 2, { steps: 4 })
    await page.mouse.move(e.x1, e.y1, { steps: 4 })
    await page.mouse.up()
    eq(await page.evaluate(() => getSelection().toString()), needle, '真鼠标选中的字')
    await until(async () => (await page.locator('.rvsel').count()) === 1, { label: '浮钮出现' })
  }
  const box = (pane) => page.locator(`${pane} .rvchat-slot .rvedit__input`)
  const openOn = async (needle, pane) => {
    await drag(needle, pane)
    await page.locator('.rvsel__btn').click()
    await until(async () => (await box(pane).count()) === 1, { label: '框开了' })
    ok(await page.evaluate(() => document.activeElement?.classList.contains('rvedit__input')), '焦点进了评论框')
  }
  const cards = (pane) => page.locator(`${pane} .rvcard`).count()
  const where = (pane) => page.locator(`${pane} .rvedit__where`).textContent()
  const prevOf = (pane, sel) =>
    page.evaluate(({ pane, sel }) => document.querySelector(`${pane} ${sel}`).closest('.rvchat-slot').previousElementSibling.tagName, { pane, sel })

  await check('DT1', '拖选 → 浮钮 → 框在那一段底下,写着 path:line · 小节 → Enter 存下', async () => {
    await drag('8790 端口', ED)
    await snap('1-select')
    await page.locator('.rvsel__btn').click()
    await until(async () => (await box(ED).count()) === 1, { label: '框开了' })
    eq(await where(ED), 'doc.md:12 · 端口 · 「8790 端口」 · 重新拖选可以改范围', '框顶上那行')
    eq(await prevOf(ED, '.rvedit'), 'P', '框插在那一段底下')
    await page.keyboard.type('端口要能配置,别写死。')
    await snap('2-edit')
    await page.keyboard.press('Enter')
    await until(async () => (await cards(ED)) === 1, { label: '卡片' })
    eq(await page.evaluate(() => [...CSS.highlights.get('rvc-commented')].map(String)), ['8790 端口'], '已评高亮')
    eq((await page.locator('.rvbasket__count').textContent()).trim(), '1 条评论', '进了当前对话的篮子')
    ok(await page.evaluate(() => document.activeElement?.matches('[data-focus-region="doc"]')), '框关了焦点还给文档面板')
  })

  await check('DT2', '上过色的代码块报到那一行;表格的卡在整张表底下', async () => {
    await openOn('const host = "127.0.0.1"', ED)
    ok((await where(ED)).startsWith('doc.md:16 · 端口'), `代码行:${await where(ED)}`)
    await page.keyboard.press('Escape')
    await until(async () => (await box(ED).count()) === 0, { label: 'Esc 收框' })
    await openOn('退避重连', ED)
    ok((await where(ED)).startsWith('doc.md:21 · 端口'), `表格行:${await where(ED)}`)
    eq(await prevOf(ED, '.rvedit'), 'TABLE', '插在整张表后面')
    await page.keyboard.type('退避的上限是多少?')
    await page.keyboard.press('Enter')
    await until(async () => (await cards(ED)) === 2, { label: '第二张卡' })
    await sleep(150)
    await snap('3-saved')
  })

  await check('DT3', '双击卡片不开块编辑;双击正文照样改对那一块', async () => {
    await page.locator(`${ED} .rvcard__text`).first().dblclick()
    await sleep(200)
    eq(await page.locator('.mdview-edit').count(), 0, '卡片上双击')
    await page.locator(`${ED} [data-find-doc] > p`).last().dblclick()
    await page.waitForSelector('.mdview-edit__input', { timeout: 5_000 })
    eq(await page.locator('.mdview-edit__input').inputValue(), '重连间隔固定 5 秒,最多重试 20 次。', '开的是那一块')
    await page.keyboard.press('Escape')
    await until(async () => (await page.locator('.mdview-edit').count()) === 0, { label: '收起' })
  })

  await check('DT4', '盘上改了:正写着的框不丢字不丢焦点,行号跟着挪', async () => {
    await openOn('最多重试 20 次', ED)
    ok((await where(ED)).startsWith('doc.md:23 '), `改之前:${await where(ED)}`)
    await page.keyboard.type('写到一半')
    writeFileSync(FILE, readFileSync(FILE, 'utf8').replace('## 端口', '中间插进来的一段。\n\n## 端口'))
    await until(async () => (await page.locator(`${ED} [data-find-doc]`).textContent()).includes('中间插进来的一段'), {
      label: '预览跟上盘上的改动',
      timeout: 15_000
    })
    await until(async () => (await where(ED)).startsWith('doc.md:25 '), { label: '行号挪到 25' })
    await page.keyboard.type(',接着写')
    eq(await box(ED).inputValue(), '写到一半,接着写', '框里的字')
    await page.keyboard.press('Enter')
    await until(async () => (await cards(ED)) === 3, { label: '三张卡都在' })
  })

  const pane = '.pane--preview .editor:not([data-project])'
  await check('DT5', '右侧标签里的文件预览:同一批卡片都在;没写完的切走再回来还在', async () => {
    await page.locator(`${ED} .ftree__row`, { hasText: 'doc.md' }).first().click({ button: 'right' })
    await page.getByText('在新标签页中打开', { exact: true }).click()
    await ready(pane)
    await until(async () => (await cards(pane)) === 3, { label: '三张卡' })
    await openOn('断线后按游标续传', pane)
    ok((await where(pane)).startsWith('doc.md:3 · 同步服务改造'), `位置:${await where(pane)}`)
    await page.keyboard.type('游标存在哪?')
    await sleep(150)
    await snap('4-tab')
    await page.locator('.tab--code').first().click()
    await until(async () => (await page.locator(`${ED} .rvedit__input`).count()) === 1, { label: '代码里那份接着写' })
    eq(await box(ED).inputValue(), '游标存在哪?', '没写完的字')
    await box(ED).click()
    await page.keyboard.press('Enter')
    await until(async () => (await cards(ED)) === 4, { label: '四张卡' })
  })

  await check('DT6', '现在就发:原文、发给当前对话、卡片清掉', async () => {
    await page.locator('.rvbasket .rvbtn.is-primary').click()
    const sends = () => app.evaluate(() => globalThis.__sends)
    await until(async () => (await sends()).length === 1, { label: 'agent:send' })
    const [s] = await sends()
    eq(s.tabId, TAB, 'tab')
    eq(
      s.prompt,
      `我在文档上留了 4 条评论,请逐条处理:

1. doc.md:14 · 端口
> 8790 端口
端口要能配置,别写死。

2. doc.md:23 · 端口
> 退避重连
退避的上限是多少?

3. doc.md:25 · 端口
> 最多重试 20 次
写到一半,接着写

4. doc.md:3 · 同步服务改造
> 断线后按游标续传
游标存在哪?`,
      '发出去的原文'
    )
    await until(async () => (await cards(ED)) === 0, { label: '卡片清掉' })
    eq(await page.evaluate(() => CSS.highlights.get('rvc-commented')?.size ?? 0), 0, '高亮清掉')
  })

  await app.close().catch(() => {})
})

report()
