// ⌃S 在**输入框 / 代码编辑器 / 草稿纸 / 文档预览**里都是 swoop(2026-12-25 用户要的)。
//
// 对话记录里那一块归 swoop-probe。这里钉的是这几处各自的落点,jsdom 一条都验不了:
//   · 预览真的滚到了**面板上方**(文件末尾、只有几行的纸也一样),而输入框还收得进字;
//   · Esc 之后光标、滚动、焦点和按 ⌃S 之前一模一样,接着打的字落在原处;
//   · 回车之后光标落在命中的字上、焦点也在,接着打的字落在那儿;
//   · ⌃R 是逐字搜索,不开面板(输入框、纸上、编辑器里都是)。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/swoop-text-probe.mjs

import { writeFileSync } from 'fs'
import { join } from 'path'
import { api, check, clickPanelToggle, eq, group, launchApp, ok, report, sleep, until, DOC_TOP, DOC_END } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('swoop · 输入框 / 编辑器 / 草稿纸 / 文档预览的 ⌃S')

const P = projects()
// 200 行:needle 在第 3 / 100 / 199 行。199 是关键的一档 —— 不放开"末行之后还能滚"的话,
// 它只能停在编辑器最底下,正好被面板盖着。
const N = 200
const code = Array.from({ length: N }, (_, i) =>
  i === 2 || i === 99 || i === 198 ? `  const needle${i + 1} = call(a, b)` : `const row${i + 1} = ${i + 1}`
)
writeFileSync(join(P.dirA, 'long.ts'), code.join('\n'))
// 最后一段才有「北极星」:不把正文收到面板顶边,它滚不上来。
writeFileSync(join(P.dirA, 'long.md'), Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 段,**加粗**${i === 59 ? '的北极星' : ''}`).join('\n\n'))

const log = []
for (let t = 0; t < 30; t++) {
  log.push({ id: log.length + 1, kind: 'user', text: `问题 ${t}` })
  log.push({ id: log.length + 1, kind: 'assistant', text: t === 15 ? '这里有北极星' : `回答 ${t}\n\n第二段 ${t}` })
}

const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': {
      version: 1,
      tabs: [{ id: 't1', title: '对话 1', model: '', effort: 'medium', mode: 'manual', projectId: 'pA', sessionId: null, log }],
      activeTabId: 't1'
    }
  }
})
const page = M.page
const LEADER_DELAY = 150
await page.evaluate((d) => localStorage.setItem('selena.leaderDelayMs', String(d)), LEADER_DELAY)
await page.reload()
await page.waitForSelector('.chat__log[data-focus-region="chat"] .chat__row', { timeout: 15_000 })
await sleep(600)

const press = (k) => page.keyboard.press(k)
async function open() {
  await press('Control+s')
  await page.waitForSelector('.helm__input', { timeout: 6000 })
  await sleep(350)
}
async function closed() {
  await page.waitForSelector('.helm', { state: 'detached', timeout: 4000 })
  await sleep(250)
}
async function clean() {
  for (let i = 0; i < 4 && (await page.locator('.helm').count()); i++) {
    await press('Escape')
    await sleep(150)
  }
}
/** 逐键打(不能 fill:坏掉的那种情形正是"第二个键进不去")。 */
async function type(s) {
  for (const ch of s) {
    await page.keyboard.type(ch)
    await sleep(60)
  }
  await sleep(350)
}
const input = () => page.locator('.helm__input').inputValue()
const title = () => page.locator('.helm__src .nm').first().textContent()
const active = () => api(page, () => document.querySelector('.helm__row.is-active .helm__main')?.textContent.trim())

// ── 输入框 ──────────────────────────────────────────────────────────────────
const box = () => page.locator('textarea.chat__input[data-active="true"]')

await check('T1', '★★ 输入框里 ⌃S 搜的是当前对话;Esc 之后接着打字,落在原来的光标处', async () => {
  await box().click()
  await page.keyboard.type('草稿半句')
  await press('ArrowLeft')
  await open()
  eq(await page.locator('.helm__prompt').textContent(), 'swoop', '开的是 swoop')
  eq(await title(), '对话', '搜的是对话记录')
  eq(await input(), '', '不替他预填')
  await type('北极星')
  eq(await input(), '北极星', '逐键都进得去')
  eq(await active(), '这里有北极星', '搜到对话里那一句')
  await press('Escape')
  await closed()
  await page.keyboard.type('X')
  eq(await box().inputValue(), '草稿半X句', '接着打的字落在原来的光标处')
})

await check('T1b', '★★ 人在最底下、要找的就是最后一条:命中也露在面板上方;回车之后焦点在对话记录里', async () => {
  await clean()
  await box().click()
  await open()
  await type('第二段 29')
  const g = await api(page, () => {
    const hl = CSS.highlights.get('selena-swoop')
    const b = hl ? [...hl][0].getBoundingClientRect() : null
    return b && { bottom: b.bottom, panel: document.querySelector('.helm__box').getBoundingClientRect().top }
  })
  ok(g, '命中点亮了')
  ok(g.bottom <= g.panel, `最后一条露在面板上方(底边 ${Math.round(g.bottom)},面板顶 ${Math.round(g.panel)})`)
  await press('Enter')
  await closed()
  ok(await api(page, () => !!document.activeElement?.closest('.chat__log')), '焦点在对话记录里')
})

await check('T1c', '★ 最底下 Esc / 复制之后:正文滚回原处,末尾没多出空白', async () => {
  const view = () =>
    api(page, () => {
      const log = document.querySelector('.chat__log[data-focus-region="chat"]')
      const v = log.closest('.chat__body')
      return [Math.round(v.scrollTop), v.scrollHeight, log.style.marginBottom]
    })
  await clean()
  await box().click()
  await api(page, () => {
    const v = document.querySelector('.chat__log[data-focus-region="chat"]').closest('.chat__body')
    v.scrollTop = v.scrollHeight
  })
  await sleep(300)
  const before = await view()
  for (const [how, key] of [['Esc', 'Escape'], ['复制这一行', 'F2']]) {
    await open()
    await type('第二段 29')
    ok((await view())[2] !== '', `${how}:前置,预览垫出了余量`)
    await press(key)
    await closed()
    eq(await view(), before, `${how} 之后的滚动位置、总高、垫高`)
    eq(await api(page, () => CSS.highlights.has('selena-swoop')), false, `${how}:高亮摘掉了`)
  }
})

await check('T2', '输入框里 ⌃R 仍是逐字搜索,不开面板', async () => {
  await clean()
  await box().click()
  await press('Control+r')
  await sleep(300)
  eq(await page.locator('.helm').count(), 0, '没有面板')
  await press('Control+g')
  await press('Escape')
  await sleep(200)
})

// ── 编辑器 ──────────────────────────────────────────────────────────────────
const ED = '.editor__monaco .monaco-editor'
const line = () => api(page, (s) => Number(document.querySelector(`${s} .line-numbers.active-line-number`)?.textContent), ED)
const edTop = () => api(page, () => Number(document.querySelector('.editor__monaco')?.getAttribute('data-doc-scroll')))
const inEditor = () => api(page, (s) => !!document.activeElement?.closest(s), ED)
const hit = () =>
  api(page, () => {
    const h = document.querySelector('.editor__monaco .swoop-hit')
    if (!h) return null
    const r = h.getBoundingClientRect()
    const e = document.querySelector('.editor__monaco').getBoundingClientRect()
    const cs = getComputedStyle(h)
    const probe = document.createElement('i')
    probe.style.color = 'var(--on-accent)'
    document.body.append(probe)
    const want = getComputedStyle(probe).color
    probe.remove()
    return { y: r.top + r.height / 2, bottom: r.bottom, text: h.textContent, color: cs.color, want, edTop: e.top, edBottom: e.bottom, panel: document.querySelector('.helm__box')?.getBoundingClientRect().top ?? null }
  })

await clickPanelToggle(page, '展开预览')
await page.waitForSelector('.pane--preview .tab--code.is-active', { timeout: 10_000 })
await page.click('.ftree__row:has-text("long.ts")')
await page.waitForSelector(ED, { timeout: 20_000 })
await sleep(900)

/** 光标摆到第 n 行行首(从文件头按 ↓ 太慢,走 ⌥G 又多一层依赖)。 */
async function caretAtTop() {
  await page.locator('.editor__monaco').click() // 滚过之后第一行可能半截压在顶条底下,点正中
  await press(DOC_TOP)
  await sleep(200)
}

await check('T3', '★★ 编辑器里 ⌃S 搜当前文件;文件末尾那处也露在面板上方,一直能打字', async () => {
  await clean()
  await caretAtTop()
  await open()
  eq(await title(), 'long.ts', '源抬头是文件名')
  eq(await page.locator('.find-widget.visible').count(), 0, 'Monaco 的查找框没跟着弹出来')
  eq(await input(), 'const', '预填光标处的词')
  await type('needle199')
  eq(await input(), 'needle199', '打字换掉预填,逐键都进得去')
  eq(await active(), 'const needle199 = call(a, b)', '搜到第 199 行')
  const g = await hit()
  ok(g, '命中点亮了')
  eq(g.text, 'needle199', '亮的正好是那几个字')
  eq(g.color, g.want, '亮起来的字色(没被 Monaco 的词色盖掉)')
  ok(g.bottom < g.panel && g.y > g.edTop, `露在面板上方(y=${Math.round(g.y)},面板顶 ${Math.round(g.panel)})`)
  const mid = (g.edTop + Math.min(g.panel, g.edBottom)) / 2
  ok(Math.abs(g.y - mid) < 40, `在那块的正中附近(正中 ${Math.round(mid)})`)
})

await check('T4', '★★ Esc:光标、滚动、焦点都回到按 ⌃S 之前,痕迹收干净', async () => {
  await clean()
  await caretAtTop()
  for (let i = 0; i < 4; i++) await press('ArrowDown')
  await until(async () => (await line()) === 5, { label: '光标到第 5 行' })
  const before = [await line(), await edTop()]
  await open()
  await type('needle199')
  ok((await edTop()) > 100, '前置:预览确实滚走了')
  await press('Escape')
  await closed()
  eq([await line(), await edTop()], before, '光标行和滚动位置')
  ok(await inEditor(), '焦点回到编辑器')
  eq(await page.locator('.editor__monaco .swoop-hit').count(), 0, '高亮摘掉了')
  // 末尾不能多出一截空白:滚到底时最后一行该贴着底边。
  await press(DOC_END)
  await sleep(500)
  const gap = await api(page, () => {
    const e = document.querySelector('.editor__monaco').getBoundingClientRect()
    return e.bottom - Math.max(...[...document.querySelectorAll('.editor__monaco .view-line')].map((l) => l.getBoundingClientRect().bottom))
  })
  ok(gap < 60, `文件末尾没留下一截空白(${Math.round(gap)}px)`)
})

await check('T5', '★★ 回车:光标落在命中的字上,接着打的字就进在那儿;⌥, 的环不影响落点', async () => {
  await clean()
  await caretAtTop()
  await open()
  await type('needle100')
  await press('Enter')
  await closed()
  eq(await line(), 100, '光标所在行')
  ok(await inEditor(), '焦点在编辑器里')
  await page.keyboard.type('Z')
  await sleep(200)
  const text = await api(page, () =>
    [...document.querySelectorAll('.editor__monaco .view-line')].map((l) => l.textContent.replace(/\u00a0/g, ' ')).find((t) => t.includes('needle100'))
  )
  eq(text, '  const Zneedle100 = call(a, b)', '打的字落在命中的字前面')
  await press('Backspace')
  const vis = await hit()
  eq(vis, null, '高亮摘掉了')
})

await check('T6', '选中一段再按 ⌃S:按字面搜那一段(括号、空格不当语法)', async () => {
  await clean()
  // 光标此刻在第 100 行 needle100 前面;选到行尾 = `needle100 = call(a, b)`。
  await press('Shift+End')
  await open()
  eq(await page.locator('.helm__row').count(), 1, '只有这一行')
  eq(await active(), 'const needle100 = call(a, b)', '就是它')
  await press('Escape')
  await closed()
})

await check('T6b', '「复制这一行」不是取消,也得回到原处、收掉高亮', async () => {
  await clean()
  await caretAtTop()
  await open()
  await type('needle199')
  await press('F2') // 第二个动作
  await closed()
  eq(await edTop(), 0, '滚回原处')
  eq(await line(), 1, '光标回到原处')
  eq(await page.locator('.editor__monaco .swoop-hit').count(), 0, '高亮摘掉了')
  ok(await inEditor(), '焦点回到编辑器')
})

await check('T7', '★ 编辑器里 ⌃R 是逐字搜索:光标跟着命中走,⌃G 回到原处', async () => {
  await clean()
  await press(DOC_END)
  await sleep(300)
  const before = [await line(), await edTop()]
  await press('Control+r')
  await type('needle')
  eq(await line(), 199, '往上第一处')
  await press('Control+r')
  await sleep(200)
  eq(await line(), 100, '再按 ⌃R:再往上一处')
  eq(await page.locator('.helm').count(), 0, '没有 swoop 面板')
  eq(await page.locator('.find-widget.visible').count(), 0, '也没有查找框')
  await press('Control+g')
  await sleep(300)
  eq([await line(), await edTop()], before, '⌃G 回到按 ⌃R 之前')
  ok(await inEditor(), '焦点还在编辑器')
})

// ── 文档预览 ────────────────────────────────────────────────────────────────
await check('T7b', '★★ md 预览里 ⌃S 搜正文;末尾那处也露在面板上方;Esc 滚回原处,回车留在那儿、焦点在正文', async () => {
  await clean()
  await page.click('.ftree__row:has-text("long.md")')
  await page.waitForSelector('.editor__mdview', { timeout: 15_000 })
  await sleep(500)
  await page.locator('.editor__mdview p').first().click()
  const doc = () => api(page, () => {
    const v = document.querySelector('.editor__mdview')
    return [Math.round(v.scrollTop), v.clientHeight, v.style.marginBottom]
  })
  const lit = () => api(page, () => {
    const hl = CSS.highlights.get('selena-swoop')
    const r = hl ? [...hl][0] : null
    return r && { text: String(r), bottom: r.getBoundingClientRect().bottom, panel: document.querySelector('.helm__box')?.getBoundingClientRect().top ?? null }
  })
  const before = await doc()
  await open()
  eq(await title(), 'long.md', '源抬头是文件名')
  await type('北极星')
  eq(await active(), '第 60 段,加粗的北极星', '列的是渲染出来的字')
  const g = await lit()
  eq(g?.text, '北极星', '命中点亮了')
  ok(g.bottom <= g.panel, `露在面板上方(底边 ${Math.round(g.bottom)},面板顶 ${Math.round(g.panel)})`)
  await press('Escape')
  await closed()
  eq(await doc(), before, '滚动、高度都还回去了')
  eq(await lit(), null, '高亮摘掉了')
  await open()
  await type('北极星')
  await press('Enter')
  await closed()
  ok((await doc())[0] > before[0], '停在那一段')
  eq((await doc()).slice(1), before.slice(1), '正文恢复原来的高度')
  ok(await api(page, () => !!document.activeElement?.closest('[data-focus-region="doc"]')), '焦点在正文里')
  await until(async () => (await lit()) === null, { label: '亮一下就收', timeout: 4000 })
})

// ── 草稿纸 ──────────────────────────────────────────────────────────────────
const send = (ev) =>
  M.app.evaluate(({ BrowserWindow }, e) => {
    BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e)
  }, ev)
for (const [k, c, m] of [['m', 'KeyM', ['alt']], ['b', 'KeyB', []], ['s', 'KeyS', []]]) {
  await send({ type: 'keyDown', keyCode: k, code: c, modifiers: m })
  await send({ type: 'keyUp', keyCode: k, code: c, modifiers: m })
  await sleep(LEADER_DELAY + 200)
}
await page.waitForSelector('.scratch__ta', { timeout: 10_000 })
await sleep(300)

const pad = () =>
  api(page, () => {
    const ta = document.querySelector('.scratch__ta')
    return { sel: [ta.selectionStart, ta.selectionEnd], top: Math.round(ta.scrollTop), focus: document.activeElement === ta, h: ta.clientHeight, value: ta.value }
  })
async function setPad(text, at) {
  await page.locator('.scratch__ta').fill(text)
  await api(page, (a) => {
    const el = document.querySelector('.scratch__ta')
    el.focus()
    el.setSelectionRange(a, a)
    el.scrollTop = 0
  }, at)
  await sleep(150)
}
const padHit = () =>
  api(page, () => {
    const hl = CSS.highlights.get('selena-swoop')
    const r = hl ? [...hl][0] : null
    if (!r) return null
    const b = r.getBoundingClientRect()
    return { text: r.toString(), top: b.top, bottom: b.bottom, padTop: document.querySelector('.scratch__ta').getBoundingClientRect().top, panel: document.querySelector('.helm__box')?.getBoundingClientRect().top ?? null }
  })
const LONG = Array.from({ length: 120 }, (_, i) => (i === 118 ? '  末尾的北极星在这' : `第 ${i + 1} 行`)).join('\n')
// 一屏装得下、最后几行却正好在面板底下的那种纸 —— 光靠滚动是滚不上来的。
const SHORT = Array.from({ length: 24 }, (_, i) => (i === 23 ? '短纸的北极星' : `第 ${i + 1} 行`)).join('\n')

await check('T8', '★★ 草稿纸 ⌃S 搜这张纸;长纸末尾、短纸底部的命中都露在面板上方', async () => {
  for (const [name, text] of [['长纸', LONG], ['短纸', SHORT]]) {
    await clean()
    await setPad(text, 0)
    await open()
    eq(await title(), '草稿纸', `${name}:源抬头`)
    await type('北极星')
    eq(await input(), '北极星', `${name}:逐键都进得去`)
    const g = await padHit()
    ok(g, `${name}:命中点亮了`)
    eq(g.text, '北极星', `${name}:亮的正好是那几个字`)
    ok(g.top > g.padTop && g.bottom < g.panel, `${name}:露在面板上方(${Math.round(g.top)}–${Math.round(g.bottom)},面板顶 ${Math.round(g.panel)})`)
  }
})

await check('T9', '★★ 草稿纸 Esc 原样还回去;回车则光标落在命中的字上,接着打字', async () => {
  await clean()
  await setPad(LONG, 3)
  const before = await pad()
  await open()
  await type('北极星')
  ok((await pad()).top > 100, '前置:预览确实滚走了')
  await press('Escape')
  await closed()
  eq(await pad(), before, '光标、滚动、焦点、高度、内容')
  eq(await padHit(), null, '高亮摘掉了')

  await open()
  await type('北极星')
  await press('Enter')
  await closed()
  const p = await pad()
  const at = LONG.indexOf('北极星')
  eq(p.sel, [at, at], '光标落点')
  ok(p.focus, '焦点在纸上')
  eq(p.h, before.h, '纸恢复原来的高度')
  await page.keyboard.type('Z')
  ok((await pad()).value.includes('末尾的Z北极星在这'), '打的字落在命中的字前面')
})

await check('T10', '草稿纸 ⌃R 仍是逐字搜索,不开面板', async () => {
  await press('Control+r')
  await sleep(300)
  eq(await page.locator('.helm').count(), 0, '没有面板')
  await press('Control+g')
})

await M.app.close()
process.exit(report() ? 0 : 1)
