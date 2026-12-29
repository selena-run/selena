// 现场复现:「翻到会话历史某处,选中文字,再点输入框,就回到底部」(2026-11-17 用户报)。
//
// 假设:拖选时 `selectExpand`(chat-views.tsx)把虚拟化时间线换成全量渲染,扩容那一帧有锚点
// 补偿;但**收回**那一下(点输入框 ⇒ 选区变空 ⇒ `selectionchange` ⇒ `setSelectExpand(false)`)
// 没有任何补偿。窗口化时上方垫片按 `CHAT_ROW_H_FALLBACK = 80px`/行估,会话里有长代码块/长回复
// 时估出来的总高远小于真实总高 ⇒ `scrollHeight` 一下缩水,原来的 `scrollTop` 超出新上界,
// 浏览器把它夹到新的底 ⇒ 人看到的就是"回到底部"。随后 scroll 事件让 App.tsx 的 syncStick
// 判成贴底,吸底态就此成立,后面的流式内容还会继续把他往下带。
//
// 量的是:点输入框之前视口顶边压着的那一行,点完之后还在不在、在屏幕上挪了多少。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/chat-virtualize-selectcollapse-probe.mjs

import { launchApp, api, group, check, report, ok, until, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('会话拖选 —— 选区清空收回扩容那一下,不该把画面甩到底')

// 同 chat-virtualize-selectjump-probe 的形状:1000 条 body,每 10 条一段 40 行代码块。
// 行高不均匀才让 80px 估算失真 —— 全是短行的话两套坐标系差不多,这个缺陷看不见。
const BODY = 1000
const CODE = Array.from({ length: 40 }, (_, i) => `log show --start "$T0" --info --debug --predicate 'process == "X${i}"' 2>/dev/null \\`).join('\n')
const hugeLog = (() => {
  const log = []
  let n = 1
  log.push({ id: n++, kind: 'user', text: '第1问:一轮很长的排查,中间夹着大段 host-exec 输出。' })
  for (let b = 0; b < BODY; b++) {
    const text = b % 10 === 0 ? `第${b}段:\n\n\`\`\`bash\n${CODE}\n\`\`\`` : `第${b}段说明,交代这一步做了什么。`
    log.push({ id: n++, kind: 'assistant', text })
  }
  return log
})()

const TABS = [
  { id: 'huge', title: '长会话', model: '', effort: 'medium', mode: 'manual', projectId: 'general', sessionId: null, log: hugeLog }
]

const { app, page } = await launchApp({
  seed: { ...defaultSeed(), 'selena-state.json': { version: 1, tabs: TABS, activeTabId: 'huge' } }
})

const ROWS = '.chat__log[data-focus-region="chat"] .chat__row'
const rowCount = () => api(page, (s) => document.querySelectorAll(s).length, ROWS)

const geom = () =>
  api(page, () => {
    const el = document.querySelector('.chat__body')
    if (!el) return null
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight
    return { top: Math.round(el.scrollTop), scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, gap: Math.round(gap) }
  })

/** 视口顶边压着的那一行(和 App.tsx 的 chatAnchor 同一个口径:第一个底边越过视口顶的行)。 */
const topRow = () =>
  api(
    page,
    (s) => {
      const box = document.querySelector('.chat__body')
      const v = box.getBoundingClientRect()
      for (const el of document.querySelectorAll(s)) {
        const r = el.getBoundingClientRect()
        if (r.height > 0 && r.bottom > v.top) return { id: el.getAttribute('data-row'), top: Math.round(r.top) }
      }
      return null
    },
    ROWS
  )

const rowTop = (id) =>
  api(
    page,
    ({ s, id }) => {
      const el = document.querySelector(`${s}[data-row="${id}"]`)
      return el ? Math.round(el.getBoundingClientRect().top) : null
    },
    { s: ROWS, id }
  )

const selLen = () => api(page, () => document.getSelection()?.toString().length ?? 0)

await until(async () => (await rowCount()) > 0, { timeout: 30_000, label: '长会话先挂出来' })
await until(
  async () => {
    const a = await geom()
    await sleep(200)
    const b = await geom()
    return a && b && a.scrollHeight === b.scrollHeight
  },
  { timeout: 20_000, label: '滚动高度收敛' }
)
const windowed = await rowCount()
ok(windowed < 500, `前置:这条会话要走虚拟化(挂载 ${windowed} 行,远小于 ${BODY + 1})`)

/** 滚到 `frac` 处,往下拖选 120px,松手。返回扩容后的挂载行数。 */
const dragSelectAt = async (frac) => {
  await api(page, () => document.getSelection()?.removeAllRanges())
  await api(page, (f) => {
    const box = document.querySelector('.chat__body')
    box.scrollTop = Math.round((box.scrollHeight - box.clientHeight) * f)
  }, frac)
  await sleep(700)
  const v = await api(page, () => {
    const r = document.querySelector('.chat__body').getBoundingClientRect()
    return { top: Math.round(r.top), h: Math.round(r.height) }
  })
  const x = 260
  const y = v.top + Math.round(v.h * 0.4)
  await page.mouse.move(x, y)
  await page.mouse.down()
  await sleep(40)
  await page.mouse.move(x + 60, y + 120, { steps: 10 })
  await sleep(300)
  await page.mouse.up()
  await sleep(600) // 扩容补偿的 rAF 循环(CALM_FRAMES=20)跑完
  return rowCount()
}

for (const [name, frac] of [
  ['C-1', 0.4],
  ['C-2', 0.75]
]) {
  await check(name, `★ 停在 ${Math.round(frac * 100)}% 处拖选,再点输入框:画面不该被甩走`, async () => {
    const expanded = await dragSelectAt(frac)
    const len = await selLen()
    ok(expanded > windowed * 2, `前置:拖选要真触发扩容(挂载 ${windowed} → ${expanded})`)
    ok(len > 0, `前置:要真有选区(选中 ${len} 字)`)
    const before = await geom()
    const anchor = await topRow()
    await page.click('.composer__box textarea')
    await sleep(800)
    const after = await geom()
    const afterRows = await rowCount()
    const topAfter = anchor ? await rowTop(anchor.id) : null
    const focusInComposer = await api(page, () => !!document.activeElement?.closest?.('.composer__box'))
    console.log(
      `  \x1b[2m点输入框前:scrollTop=${before.top} / scrollHeight=${before.scrollHeight} / 离底 ${before.gap}px,顶行 row=${anchor?.id} top=${anchor?.top}\n` +
        `   点输入框后:scrollTop=${after.top} / scrollHeight=${after.scrollHeight} / 离底 ${after.gap}px,挂载 ${expanded} → ${afterRows} 行\n` +
        `   顶行 row=${anchor?.id} 现在 top=${topAfter}(${topAfter === null ? '已不在 DOM 里' : `挪了 ${topAfter - anchor.top}px`}),焦点在输入框=${focusInComposer}\x1b[0m`
    )
    ok(focusInComposer, '前置:焦点要真落进输入框')
    ok(before.gap > 2000, `前置:点之前人确实在历史中段(离底 ${before.gap}px)`)
    ok(after.gap > 2000, `点完不该回到底部(离底 ${before.gap} → ${after.gap}px)`)
    ok(topAfter !== null && Math.abs(topAfter - anchor.top) <= 30, `顶行不该跑(row=${anchor?.id}: ${anchor?.top} → ${topAfter})`)
  })
}

await app.close()
report()
