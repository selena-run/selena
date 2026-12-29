// 「拖动选择文字,实际选中的范围要大得多」的**第二半**(2026-09-16 用户报"修完还是有问题")——
// 扩容之后谁在抢滚动条。
//
// 姊妹探针 `chat-virtualize-selectjump-probe.mjs` 守的是第一半:虚拟化临时扩容(chat-views.tsx
// 的 `selectExpand`)那一帧,上方垫片从估高换成真实高度,内容跳走上万像素。那一半修完之后用户
// 实测仍然不对 —— 因为补偿**被撤销**了:
//
//   `.chat__log` 高度大变 ⇒ App.tsx 那个 RO 的 `settle` 回调 ⇒ 第 2 步「随时按住最新记忆」
//   拿**旧** `scrollMemoRef` 调 `applyChatAnchor`,把刚补好的 scrollTop 拽回去。
//
// 那段代码的头注写着"真滚动一次 `onLogScroll` 会先把记忆更新成新位置,不会跟手抢" —— 对**人**
// 的滚动成立,对**程序**写 `scrollTop` 不成立:scroll 事件下一帧才派发,RO 回调抢在它前面。
// 修在 App.tsx 的 `pressing`(人的手还按在上面时,第 2 步也停手)。
//
// ⚠️ 会话形状必须是**工具卡**,不能照搬姊妹探针的纯 markdown 代码块 —— 卡的高度不是一帧算出来
//    的(`ClampBody` 先渲染再量、再吸附成 `maxHeight`),扩容后要好几帧才收敛,RO 因此会多回调
//    几轮,`applyChatAnchor` 的撤销才稳定复现。纯代码块那种一帧落定,这个竞态窗口太窄。
//
// ⚠️ 判据不止"漂移是不是 0":真正的证据是**拦下 `.chat__body.scrollTop` 的 setter**,把每一次
//    写入连调用栈一起印出来。第一次跑出来的三行(`fix` 48577→49008、`fix` 49008→52216、
//    `applyChatAnchor` 52216→49008)直接指认了元凶 —— 光看"漂移还剩 3208px"只会误判成"补偿
//    量算错了",那条歧路白走了一轮。
//
// ⓘ 对照组在 `e2e/labs/_chat-select-small-probe.mjs`:20 条消息(不过 900 ⇒ 不虚拟化)拖选
//   完全正常。整条缺陷链的前提就是"虚拟化开着",那支探针把这一点钉死了。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/chat-virtualize-selectfight-probe.mjs

import { launchApp, api, group, check, report, ok, until, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('会话拖选 —— 扩容之后谁在抢滚动条(全是 host-exec 工具卡的长会话)')

const CMD = Array.from(
  { length: 40 },
  (_, i) => `log show --start "$T0" --info --debug --predicate 'process == "SelenaWidget${i}"' 2>/dev/null \\`
).join('\n')
const OUT = Array.from({ length: 60 }, (_, i) => `2026-09-16 07:12:${String(i).padStart(2, '0')} SelenaWidget[${1000 + i}]: bootstrap 阶段 ${i},等待 WidgetHost 应答`).join('\n')

const BODY = 1000
const hugeLog = (() => {
  const l = []
  let n = 1
  l.push({ id: n++, kind: 'user', text: '我还是没有看到 selena 小组件' })
  for (let b = 0; b < BODY; b++) {
    l.push(
      b % 4 === 0
        ? {
            id: n++,
            kind: 'tool',
            toolUseId: `tu-${b}`,
            label: '宿主执行',
            tool: 'mcp__selena_host__run_on_host',
            detail: `bash <<'SH'\n${CMD}\nSH`,
            output: OUT,
            done: true,
            brief: `[host-exec] 第 ${b} 轮`
          }
        : { id: n++, kind: 'assistant', text: `第${b}段说明,交代这一步做了什么。` }
    )
  }
  return l
})()

const TABS = [
  { id: 'huge', title: '长会话', model: '', effort: 'medium', mode: 'manual', projectId: 'general', sessionId: null, log: hugeLog }
]

const { app, page } = await launchApp({
  seed: { ...defaultSeed(), 'selena-state.json': { version: 1, tabs: TABS, activeTabId: 'huge' } }
})

const rowCount = () =>
  api(page, () => document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row').length)

const geom = () =>
  api(page, () => {
    const el = document.querySelector('.chat__body')
    return el ? { top: Math.round(el.scrollTop), scrollHeight: el.scrollHeight } : null
  })

const rowAtCenter = () =>
  api(page, () => {
    const box = document.querySelector('.chat__body')
    const v = box.getBoundingClientRect()
    const midY = v.top + v.height / 2
    let best = null
    for (const el of document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')) {
      const r = el.getBoundingClientRect()
      if (r.height <= 0) continue
      const d = Math.abs((r.top + r.bottom) / 2 - midY)
      if (!best || d < best.d) best = { d, id: el.getAttribute('data-row'), top: Math.round(r.top), left: Math.round(r.left), h: Math.round(r.height) }
    }
    return best
  })

/** 锚点行的 top + 此刻的 scrollTop/scrollHeight —— 三个一起采才分得清"内容在变高"和"有人在滚"。 */
const rowTop = (id) =>
  api(page, (v) => {
    const el = document.querySelector(`.chat__log[data-focus-region="chat"] .chat__row[data-row="${v}"]`)
    const box = document.querySelector('.chat__body')
    return {
      top: el ? Math.round(el.getBoundingClientRect().top) : null,
      st: Math.round(box.scrollTop),
      sh: box.scrollHeight
    }
  }, id)

const selInfo = () =>
  api(page, () => {
    const s = document.getSelection()
    if (!s || s.rangeCount === 0) return { len: 0, h: 0 }
    const r = s.getRangeAt(0).getBoundingClientRect()
    const rowOf = (node) => {
      const el = node?.nodeType === 3 ? node.parentElement : node
      return el?.closest?.('.chat__row')?.getAttribute('data-row') ?? null
    }
    return { len: s.toString().length, h: Math.round(r.height), anchorRow: rowOf(s.anchorNode), focusRow: rowOf(s.focusNode) }
  })

await until(async () => (await rowCount()) > 0, { timeout: 40_000, label: '长会话先挂出来' })
await until(
  async () => {
    const a = await geom()
    await sleep(250)
    const b = await geom()
    return a && b && a.scrollHeight === b.scrollHeight
  },
  { timeout: 30_000, label: '滚动高度收敛' }
)
await api(page, () => {
  const box = document.querySelector('.chat__body')
  box.scrollTop = Math.round(box.scrollHeight * 0.55)
})
await sleep(800)

const before = await geom()
const anchor = await rowAtCenter()
const baseRows = await rowCount()
console.log(`  \x1b[2m滚到中段:scrollTop=${before.top}/${before.scrollHeight},挂载 ${baseRows} 行,锚点行 ${anchor?.id} top=${anchor?.top}\x1b[0m`)

// ── 谁在写 `.chat__body` 的 scrollTop —— 把原型上的 setter 包一层,记下每次写入的值和调用栈。
//    不改 src 就能看清"补偿到底跑没跑、补了多少、之后被谁改回去了"。
await api(page, () => {
  const d = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
  window.__writes = []
  Object.defineProperty(Element.prototype, 'scrollTop', {
    configurable: true,
    get: d.get,
    set(v) {
      if (this.classList?.contains('chat__body')) {
        const before = Math.round(d.get.call(this))
        d.set.call(this, v)
        window.__writes.push({
          want: Math.round(v),
          before,
          after: Math.round(d.get.call(this)),
          sh: this.scrollHeight,
          ch: this.clientHeight,
          at: (new Error().stack || '').split('\n').slice(2, 4).join(' ⟵ ').replace(/https?:\/\/[^)]*\//g, '')
        })
        return
      }
      d.set.call(this, v)
    }
  })
})

await check('T-1', '★ 扩容之后锚点行不该再动 —— 补偿不许被别人撤销(曲线该是 0 线)', async () => {
  ok(anchor, '前置:量得到锚点行')
  const x = anchor.left + 12
  const y = anchor.top + Math.min(10, Math.max(2, Math.round(anchor.h / 2)))
  await page.mouse.move(x, y)
  await page.mouse.down()
  await sleep(30)
  await page.mouse.move(x + 20, y + 20, { steps: 4 })
  await until(async () => (await rowCount()) > baseRows * 3, { timeout: 10_000, label: '扩容生效' })

  // ── 扩容之后每 100ms 量一次:补一次就够的话,这条曲线从头到尾都是 0。
  const curve = []
  for (let i = 0; i < 25; i++) {
    await sleep(100)
    curve.push(await rowTop(anchor.id))
  }
  const drift = curve.map((c) => (c.top == null ? null : c.top - anchor.top))
  console.log(`  \x1b[2m锚点行相对按下时的漂移(每 100ms 一采,共 2.5s):`)
  console.log(`  ${JSON.stringify(drift)}`)
  console.log(`  同期 scrollTop:${JSON.stringify(curve.map((c) => c.st))}`)
  console.log(`  同期 scrollHeight:${JSON.stringify([...new Set(curve.map((c) => c.sh))])}\x1b[0m`)
  const worst = Math.max(...drift.filter((d) => d != null).map(Math.abs))
  console.log(`  \x1b[2m最大漂移 ${worst}px,末值 ${drift[drift.length - 1]}px\x1b[0m`)
  const writes = await api(page, () => window.__writes ?? [])
  console.log(`  \x1b[2m对 .chat__body.scrollTop 的写入共 ${writes.length} 次:\x1b[0m`)
  for (const w of writes.slice(0, 12)) {
    console.log(`  \x1b[2m  ${w.before} → 想写 ${w.want} → 实到 ${w.after}(上界 ${w.sh - w.ch})  @ ${w.at}\x1b[0m`)
  }
  // ★ 最直接的那条判据:拖选这段时间里,`applyChatAnchor` 一次都不该出手。只看"漂移是 0"会
  //   漏掉"它出手了但恰好摆回同一处"那种侥幸绿。
  const fought = writes.filter((w) => w.at.includes('applyChatAnchor'))
  ok(
    fought.length === 0,
    `人按着鼠标时 applyChatAnchor 不该抢滚动条(实际出手 ${fought.length} 次:${fought.map((w) => `${w.before}→${w.after}`).join(', ')})`
  )
  ok(worst <= 8, `全程漂移都该压住(最大 ${worst}px)`)
})

await check('T-2', '★ 松手后选中的量该和拖过的距离相称', async () => {
  await page.mouse.up()
  await sleep(400)
  const s = await selInfo()
  console.log(`  \x1b[2m选区:${s.len} 字,矩形高 ${s.h}px,anchor行=${s.anchorRow} focus行=${s.focusRow}(拖了 20px)\x1b[0m`)
  ok(s.h <= 200, `选区矩形高该在拖过的距离量级(实际 ${s.h}px,选中 ${s.len} 字)`)
})

await app.close()
report()
