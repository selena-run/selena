// 阶段 6(聊天虚拟滚动)—— swoop(⌃S 全文查找跳转)跨虚拟化窗口的真机验收。
//
// 阶段 0 上线时这条也留了退化行为:swoop 选中一条候选之后要把原文滚到那一行、`placeAt`
// 把点光标摆上去——如果命中那一行根本没挂载(`document.querySelector('[data-row]')` 数不到
// 它),这两步全部静默失败:预览什么都不高亮,回车也落不了地。老版 `swoop-probe.mjs` 那组
// 用例(S1-S7)特意把对话长度压在 `CHAT_VIRTUALIZE_MIN=900` 以下,验证的是"swoop 本身对不
// 对",从没让虚拟化插过手——这支探针补的正是"跨虚拟化窗口"这一半。
//
// 阶段 6 的修法:`swoop.ts` 不认虚拟化(`PointScope` 是通用的 `HTMLElement`,composer/scratch
// 将来也可能用它,不该被聊天的虚拟化细节污染),靠依赖注入的 `EnsureRowMounted` 参数,由
// `App.tsx` 的 `ensureRowMounted` 实现真正干活的两段式(`chatPre`+`chatScrollToIndex` 粗调
// scrollTop 进窗口 → 逐帧轮询等目标行挂载,预算 `CHAT_ROW_SETTLE_FRAMES` 帧同阶段 5)。
//
// 这支探针要证的核心:命中那一行隔着几百行没挂载,**预览(follow)** 和**回车落定(commit,
// run 里的 'g' 动作)** 两条路径都真的把它滚出来、点光标摆上去了——不是"反正命中离得近,
// 侥幸也能找到"。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/chat-virtualize-swoopjump-probe.mjs

import { launchApp, api, group, check, report, ok, eq, until, sleep, settleAnimations } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('#1 阶段6 —— swoop 查找跳转两段式改造:命中不在挂载窗口里也能跳过去')

// ── 大对话:单个 section 装 950 条 body,ids 1..951 连续,和阶段 5 探针同一个形状。
// 「首页星标」只出现在第一行(提问那一行),「尾页星标」只出现在最后一行——各自唯一命中,
// 保证 swoop 打完字之后候选列表只有一条,follow 会自动预览它(不用再按 ⌃N 选)。
const BIG_BODY = 950
const hugeLog = (() => {
  const log = []
  let n = 1
  log.push({ id: n++, kind: 'user', text: '首页星标问题在这一问里,巨大的一轮后面跟着几百条说明。' })
  for (let b = 0; b < BIG_BODY - 1; b++) {
    log.push({ id: n++, kind: 'assistant', text: `第 1 轮第 ${b} 段说明,交代这一步做了什么。` })
  }
  log.push({ id: n, kind: 'assistant', text: '尾页星标标记就在这最后一段里。' })
  return log
})()
const TOTAL_ROWS = 1 + BIG_BODY // = 951
const FIRST_ID = 1
const LAST_ID = TOTAL_ROWS
console.log(
  `  \x1b[2m(合成历史:单 section 装 ${BIG_BODY} 条 body,展开后 ${TOTAL_ROWS} 行 > CHAT_VIRTUALIZE_MIN=900,` +
    `「首页星标」在 id=${FIRST_ID},「尾页星标」在 id=${LAST_ID})\x1b[0m`
)

// 阈值以下的对照组——8 轮 × 15 body,总行数 128 < 900,全量挂载,老的直接挂载路径
// (`ensureRowMounted` 里 `chatRows` 为空、直接 `done()` 放行那条分支)不该被这次改动带崩。
const MED_SECTIONS = 8
const MED_BODY = 15
const smallLog = (() => {
  const log = []
  let n = 1
  for (let s = 1; s <= MED_SECTIONS; s++) {
    log.push({ id: n++, kind: 'user', text: `第 ${s} 问:处理一下第 ${s} 项。` })
    for (let b = 0; b < MED_BODY; b++) {
      const text =
        s === 4 && b === 7
          ? '阈值以下星标就在这一段里。'
          : `第 ${s} 轮第 ${b} 段说明,交代这一步做了什么。`.repeat(3)
      log.push({ id: n++, kind: 'assistant', text })
    }
  }
  return log
})()

const mkTab = (id, title, log) => ({
  id,
  title,
  model: '',
  effort: 'medium',
  mode: 'manual',
  projectId: 'general',
  sessionId: null,
  log
})

const TABS = [mkTab('small', '中对话(阈值以下)', smallLog), mkTab('huge', '大对话', hugeLog)]

// 这支写死了 mac 键位(⌃S 开 swoop)。非 darwin 上把 defaultKeybindings('darwin') 灌进种子——
// 见 harness 的 macKeys(swoop-probe.mjs 同样的道理:⌃S 在 darwin 之外默认是空绑定)。
const { app, page } = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'selena-state.json': { version: 1, tabs: TABS, activeTabId: 'small' }
  }
})

const switchTo = (id) => page.click(`.pane--chat .tabbar .tab[data-flip="${id}"] .tab__title`)

const geom = () =>
  api(page, () => {
    const el = document.querySelector('.chat__body')
    if (!el) return null
    return { top: Math.round(el.scrollTop), scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }
  })

/** 某个 data-row 值的气泡是否挂在活跃的 `.chat__log` 里。 */
const rowMounted = (id) =>
  api(
    page,
    (v) => !!document.querySelector(`.chat__log[data-focus-region="chat"] .chat__row[data-row="${v}"]`),
    id
  )

/**
 * 预览高亮起来的那一段:文字 + 它落在哪一行。
 *
 * ⚠️ 2026-11-11(4122c886)起 swoop 预览**不再借浏览器选区**:follow 改成 `setPoint` +
 *    `CSS.highlights` 的 `selena-swoop` 层自绘(搬选区会抢走 helm 输入框的插入点,第二个字
 *    打不进去)。所以这里读的是那一层的 Range,不是 `getSelection()` —— 后者在预览期间本来
 *    就该是空的,照旧读它会三条全红,而产品是好的(swoop-probe.mjs 那次已同步改过,这支漏了)。
 */
const swoopHit = () =>
  api(page, () => {
    const hl = CSS.highlights?.get('selena-swoop')
    const range = hl ? [...hl][0] : null
    if (!range) return { text: '', row: null }
    const el = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement
    return { text: range.toString(), row: el?.closest('.chat__row')?.getAttribute('data-row') ?? null }
  })

/** 关干净。Esc 在 helm 里是两档的(动作态先退回候选),所以按到它真没了为止。 */
async function closeSwoop() {
  for (let i = 0; i < 4 && (await page.locator('.helm').count()); i++) {
    await page.keyboard.press('Escape')
    await sleep(150)
  }
  eq(await page.locator('.helm').count(), 0, '前置:上一条用例的面板已经关干净')
}

/** 把焦点放到 `.chat__log` 容器本身——⌃S 的入口就在这块区域上。 */
async function focusChat() {
  await api(page, () =>
    document.querySelector('.chat__log[data-focus-region="chat"]').focus({ preventScroll: true })
  )
}

async function openSwoop() {
  await closeSwoop()
  await focusChat()
  await page.keyboard.press('Control+s')
  await page.waitForSelector('.helm__input', { timeout: 8000 })
  await settleAnimations(page, '.helm')
}

await until(async () => (await geom()) !== null, { label: '小对话先起来' })

// ══════════════════════ 大对话:单 section 950 条 body ══════════════════════════
await switchTo('huge')
await until(async () => (await rowMounted(FIRST_ID)) || (await rowMounted(LAST_ID)) || true, {
  timeout: 20_000,
  label: '大对话先挂出点什么'
})
await until(
  async () => {
    const a = await geom()
    await sleep(150)
    const b = await geom()
    return a?.scrollHeight === b?.scrollHeight
  },
  { timeout: 5000, label: '大对话滚动高度收敛' }
)

/** 滚到内容正中间——这时候第一行、最后一行按理都不在挂载窗口里。 */
async function scrollToMiddle() {
  const g = await geom()
  const mid = Math.round((g.scrollHeight - g.clientHeight) * 0.5)
  await api(page, (y) => { document.querySelector('.chat__body').scrollTop = y }, mid)
  await sleep(300)
}

await check(
  'SW-0',
  '前置条件:滚到中段之后,第一行(id=1)和最后一行(id=951)都不在挂载窗口里',
  async () => {
    await scrollToMiddle()
    ok(!(await rowMounted(FIRST_ID)), `第一行(id=${FIRST_ID})这时候应该还没挂载`)
    ok(!(await rowMounted(LAST_ID)), `最后一行(id=${LAST_ID})这时候应该还没挂载`)
  }
)

await check(
  'SW-1',
  '★ 预览(follow):搜「首页星标」,命中隔着几百行没挂载,预览也能把它滚出来、摆上点光标',
  async () => {
    await openSwoop()
    await page.locator('.helm__input').type('首页星标')
    await sleep(500)
    eq(await page.locator('.helm__row').count(), 1, '「首页星标」应该唯一命中一条')
    await until(async () => await rowMounted(FIRST_ID), {
      timeout: 3000,
      label: '预览之后第一行应该被两段式拽出来挂载了'
    })
    const hit = await swoopHit()
    eq(hit.text, '首页星标', '预览高亮起来的那一段文字')
    eq(hit.row, String(FIRST_ID), '高亮落在第一行上')
    const g = await geom()
    ok(g.top < g.scrollHeight * 0.15, `落点该在内容顶部附近,实际 scrollTop ${g.top}px / scrollHeight ${g.scrollHeight}px`)
  }
)

await check(
  'SW-2',
  '★ 预览(follow):搜「尾页星标」,命中隔着几百行没挂载,预览也能把它滚出来、摆上点光标',
  async () => {
    // 上一条用完 Esc 关掉——按 swoop-probe.mjs 的道理,Esc 还的是"出发的地址",会退回
    // SW-0 滚到的中段位置,正好是这一条需要的起点(第一行、最后一行仍然都没挂载)。
    await closeSwoop()
    ok(!(await rowMounted(LAST_ID)), '前置:关面板回到中段之后,最后一行应该还没挂载')

    await openSwoop()
    await page.locator('.helm__input').type('尾页星标')
    await sleep(500)
    eq(await page.locator('.helm__row').count(), 1, '「尾页星标」应该唯一命中一条')
    await until(async () => await rowMounted(LAST_ID), {
      timeout: 3000,
      label: '预览之后最后一行应该被两段式拽出来挂载了'
    })
    const hit = await swoopHit()
    eq(hit.text, '尾页星标', '预览高亮起来的那一段文字')
    eq(hit.row, String(LAST_ID), '高亮落在最后一行上')
    const g = await geom()
    ok(g.top > g.scrollHeight * 0.85, `落点该在内容尾部附近,实际 scrollTop ${g.top}px / scrollHeight ${g.scrollHeight}px`)
  }
)

await check(
  'SW-3',
  '★ 回车落定(commit,run 里的「g」动作):跳到的地方留住,不像 Esc 那样弹回出发点',
  async () => {
    // 接着 SW-2 的预览态(「尾页星标」还高亮着),回车落定。
    await page.keyboard.press('Enter')
    await page.waitForSelector('.helm', { state: 'detached', timeout: 4000 })
    await sleep(400)
    ok(await rowMounted(LAST_ID), '落定之后最后一行应该仍然挂载着')
    const g = await geom()
    ok(g.top > g.scrollHeight * 0.85, `落定之后仍该停在尾部附近,实际 scrollTop ${g.top}px / scrollHeight ${g.scrollHeight}px`)
  }
)

// ══════════════════ 中对话(阈值以下):非虚拟化,老的直接挂载快路径不能被带崩 ══════
await check(
  'SW-4',
  '阈值以下(未虚拟化):swoop 找词、预览、回车落定,老路径原样可用',
  async () => {
    await switchTo('small')
    await until(async () => (await geom()) !== null, { label: '中对话先起来' })
    await openSwoop()
    await page.locator('.helm__input').type('阈值以下星标')
    await sleep(500)
    eq(await page.locator('.helm__row').count(), 1, '「阈值以下星标」应该唯一命中一条')
    const hit = await swoopHit()
    eq(hit.text, '阈值以下星标', '预览高亮起来的那一段文字')
    await page.keyboard.press('Enter')
    await page.waitForSelector('.helm', { state: 'detached', timeout: 4000 })
  }
)

await app.close()
report()
