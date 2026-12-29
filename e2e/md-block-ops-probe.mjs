// ─────────────────────────────────────────────────────────────────────────────
// md 预览的块操作(「预览页可编辑」阶段 2)—— 真机探针
// ─────────────────────────────────────────────────────────────────────────────
//
// 阶段 1 的探针(md-block-edit-probe.mjs)钉的是"框盖得准不准";这一份钉的是**写**:
// 删一块、换个位、改一格,磁盘上到底变成了什么,以及撤销回得去回不去。
//
// jsdom 那边(md-block-edit.test.tsx)一条都验不到的三件事:
//
//   · **按钮会不会被失焦吃掉**。操作条上那三个按钮长在 textarea 旁边,鼠标按下去的第一件事
//     是 textarea 失焦 ⇒ onBlur ⇒ commit() 把框关了,等 click 派到时 `edit` 已经是 null。
//     挡它的是按钮上那记 `onMouseDown` + preventDefault —— 而 jsdom 根本不做焦点转移,
//     那边只能验"preventDefault 被调用了",验不到"所以框还在"。下面每条点按钮的检查
//     都是这条的活证据:被吃掉的话磁盘一个字节都不会变。
//   · 撤销条**看不看得见**。它是这一笔写操作唯一的退路,而这套皮里倒影皮把 `--bw`
//     设成 0 —— 所以它的边界走的是 box-shadow。DOM 在不在证明不了这个,得量真实样式。
//   · 单元格编辑框盖没盖在**那一格**上。jsdom 里所有 rect 都是 0,断言恒真。
//
// ⚠️ 2026-10-14 重构过一次状态管理:每条用例的**起点由 `resetDoc()` 自己拨好**,不再靠上一条
//    结尾那记撤销。撤销这条路由 `MBO-2` 一条守(它自己造浮条、立刻点掉)。动这支探针之前
//    先读 `resetDoc` 上面那段 —— 把 6 秒寿命的浮条当 16 条用例的状态机,是上一版真实踩过的坑。
//
// 用法:node e2e/build-if-stale.mjs && node e2e/md-block-ops-probe.mjs

import { mkdtempSync, writeFileSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { api, check, eq, launchApp, ok, report, sleep, until, clickPanelToggle } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const dir = mkdtempSync(join(tmpdir(), 'selena-mdops-'))
const DOC = join(dir, 'ops.md')

// 末尾那段列表是 2026-09-25 用户报的那份文档的结构:表格**缩进在列表项里**。
// 它的顶层块是 list,不是 table —— 格子那一层原来按顶层块类型判,于是整个没接上。
const MD = [
  '# 块操作探针靶子',
  '',
  '第一段。',
  '',
  '第二段。',
  '',
  '| 列一 | 列二 |',
  '| --- | :-: |',
  '| 1 | 2 |',
  '',
  '- **A 过滤降噪**:剔除静态资源',
  '- **B 分类打标**:',
  '',
  '  | 判定 | 输出 |',
  '  | --- | --- |',
  '  | URI 写操作 | `httpDo.log` |',
  '',
  '- **C LLM 分级研判**',
  '  - 子项一',
  '  - 子项二',
  ''
].join('\n')
writeFileSync(DOC, MD)

const disk = () => readFileSync(DOC, 'utf8')

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': {
      projects: [{ id: 'pO', name: '块操作', kind: 'opened', dir }],
      currentProjectId: 'pO'
    },
    'selena-state.json': { version: 1, tabs: [], activeTabId: null }
  }
})
const page = M.page

await api(page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['pO'])))
await page.reload()
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(800)
await clickPanelToggle(page, '展开预览')
await page.locator('.tab--code').first().click()
await page.waitForSelector('.editor[data-project="pO"]', { timeout: 20_000 })

const EDITOR = '.editor[data-project="pO"]'
const VIEW = `${EDITOR} .editor__mdview`
const BOX = `${EDITOR} .mdview-edit`
const INPUT = `${BOX} .mdview-edit__input`
const UNDO = '.mdview-undo'

await page.locator(`${EDITOR} .ftree__row`, { hasText: 'ops.md' }).first().click()
await page.waitForSelector(VIEW, { timeout: 15_000 })

const dblclick = (sel) => page.locator(sel).first().dblclick()
const value = () => api(page, () => document.querySelector('.editor .mdview-edit__input')?.value ?? null)
/** 点操作条上的按钮。**真点** —— 被失焦吃掉的话这一下什么都不会发生。 */
const clickOp = (title) => page.locator(`${BOX} .mdview-edit__op[title="${title}"]`).click()
/**
 * 正文此刻渲染出来的纯文字 —— **浮层的字不算**。
 *
 * ⚠️ 撤销浮条和编辑框都住在**滚动容器里面**(`ui-shared.tsx` 的 `{overlay}` / `{undoBar}`,
 *    2026-09-25 浮条从外面那层 `.mdview-wrap` 挪进来之后就是这个层级),而它们自己带汉字
 *    (「下移了」「撤回」「保存」「取消」)。直接读滚动容器的 `textContent` 会把这些算进正文:
 *    浮条活着的那 6 秒里判据恒不成立 —— 表现成「枯等 6 秒才过」,或者干脆超时。
 * ⚠️ 正文那一层**没有**稳定的自有容器可以直接选:`zoom` 没值时 `dangerouslySetInnerHTML`
 *    直接挂在滚动容器上(`.mdview-zoom` 只在 zoom 有值那一支才存在)。所以克隆一份、把浮层
 *    摘掉再读,这是唯一对两个分支都成立的写法。
 */
const viewText = () =>
  api(
    page,
    (s) => {
      const el = document.querySelector(s)
      if (!el) return ''
      const c = el.cloneNode(true)
      c.querySelectorAll('.mdview-undo, .mdview-edit').forEach((n) => n.remove())
      return c.textContent ?? ''
    },
    VIEW
  )
/**
 * 只留字母/数字/汉字。两边都这么碾一遍之后,「正文渲染的是不是这份源文本」就能**逐字**比:
 * markdown 记号(`#` `|` `-` `*` 反引号 空格 换行)和表格对齐行(`:-:`)在源里被抹掉,在渲染
 * 结果里本来就不存在;反引号包起来的 `` `httpDo.log` `` 两边都碾成 `httpDolog`。
 * 2026-10-14 在 `labs/_mbo-hit-probe.mjs` 里量过:对这份靶子,两边 squash 之后恒等。
 */
const squash = (s) => s.replace(/[^\p{L}\p{N}]/gu, '')

/**
 * 把靶子**和视图一起**拨回 `want`,不经过撤销浮条。每条「自带 dblclick 的头」开跑前调一次。
 *
 * ── 为什么要有它(2026-10-14)──────────────────────────────────────────────────
 * `check()` 的语义是「记一笔红,接着跑下一条」。而这支探针原先有 15 条用例靠**上一条**结尾那记
 * `undoTo(MD)` 把文档拨回原文,于是任何一条中途炸掉 = 后面全部跟着塌。实测一次掉到 4/16,
 * 真正坏的只有一条 —— 这种读数没有分辨力,查起来还会把人引到错的地方去。
 *
 * ⚠️ 那次红的**真实根因是机器负载**,不是产品坏了:空载跑同一份产物是 16/16(当时另一个
 *    session 在跑 HEAD 树 typecheck,吃掉 1.5GB)。但下面这条结构缺陷跟谁在占机器无关 ——
 *    撤销浮条只活 6 秒(`md-block-edit.tsx` 里那记 `setTimeout(…, 6000)`),而原先每条的次序是
 *
 *        点按钮(浮条出生) → 等落盘(空载 ≈1.0s,自动保存的防抖) → 比磁盘 → 点撤销
 *
 *    满载时「等落盘」实测能超过 6s(那趟 `MBO-1` 总耗时 14749ms,而它自己的 `until(落盘)` 是
 *    过了的 ⇒ 落盘确实吃掉了大半),等走到「点撤销」浮条早自己没了,Playwright 对着空气默默
 *    等满 30s 才报超时。**拿一个 6 秒的 UI 计时器当 16 条用例的状态机,本来就不成立。**
 *
 * ── 为什么走外部写文件 ─────────────────────────────────────────────────────────
 * 写文件 + 等 editor/index.tsx 的 watcher 把它接上,实测 255~285ms —— 比走撤销那条(≈1.0s,
 * 还得指望浮条没走)又快又稳,而且**不依赖任何 UI 状态**。
 *
 * ⚠️ 那撤销这条路谁来守?`MBO-2` 一条就够:`undo` 的载荷全仓只有一个赋值点
 *    (`md-block-edit.tsx` 的 `write()` 里 `setMsg({ undo: before })`,`before` 就是改之前的整份
 *    源文本),改一格 / 改一条 / 删一块 / 插一段走的是**同一套机械**。逐类型再验一遍撤销是按构造
 *    冗余的 —— 原先那 15 处 `undoTo` 是「复位」披着「断言」的皮。
 *
 * ⚠️ 2026-09-25 修掉的那个 watcher 缺陷(回调**不重查 dirty**,拿上一次的磁盘内容把窗口里刚改的
 *    一笔冲掉)正好长在这条路上 —— 它要是回来,这里会等不到视图接上而超时,那是对的红。
 */
const resetDoc = async (want = MD) => {
  // 上一条可能留着个开着的框(它一开就吃键盘,下一条的 dblclick 会落在 textarea 上)。
  if ((await page.locator(BOX).count()) > 0) {
    await page.keyboard.press('Escape')
    await until(async () => (await page.locator(BOX).count()) === 0, { label: '收掉上一条留下的框' })
  }
  if (disk() !== want) writeFileSync(DOC, want)
  const target = squash(want)
  await until(async () => disk() === want && squash(await viewText()) === target, {
    label: '靶子和视图都回到基准',
    timeout: 15_000
  })
}

await check('MBO-1', '双击一段 → 点「下移一格」⇒ 和下一块换位,落到磁盘上', async () => {
  await resetDoc()
  await dblclick(`${VIEW} p:nth-of-type(1)`)
  await page.waitForSelector(INPUT, { timeout: 5_000 })
  eq(await value(), '第一段。', '框里是那一块的原文')
  await clickOp('下移一格')
  await until(async () => disk() !== MD, { label: '落盘', timeout: 12_000 })
  eq(disk(), MD.replace('第一段。\n\n第二段。', '第二段。\n\n第一段。'), '整份文件')
  eq(await page.locator(BOX).count(), 0, '框收了(块挪了位置,框的几何是量死的)')
})

// ⚠️ 这是全支**唯一**验撤销浮条的用例(理由见 resetDoc 上面那段:undo 载荷只有一个赋值点)。
//    它自己造浮条、自己点掉,中间**不插任何等磁盘的步骤** —— 浮条只活 6 秒,把一次落盘往返
//    (空载 1.0s、满载可以超 6s)塞进「出生」和「点它」之间,就是把这条用例押在机器负载上。
//
// ⚠️ 这也是全支唯一「连着两笔写」的地方(改一笔 + 撤销一笔),**别在这儿挂 `sleep`**。
//    2026-09-24 到 09-25 之间这里挂过一记 `sleep(1200)`,绕的是 editor/index.tsx 那个 watcher
//    回调**不重查 dirty** 的缺陷(落盘 → watcher 那一跳在路上 → 窗口里人又改一笔 → 回调拿上
//    一次的磁盘内容把它冲掉,自动保存再写回去,磁盘看着一动不动)。缺陷 09-25 修掉了
//    (`fs.read(p).then` 里补了 `selRef` / `dirtyRef` 的二次确认),那记 sleep 跟着拆了 ——
//    连着两笔写现在必须自己站得住,它站不住就该在这儿红。
await check('MBO-2', '★ 撤销条看得见(不只是在 DOM 里)、点一下正文逐字回到原样', async () => {
  await resetDoc()
  await dblclick(`${VIEW} p:nth-of-type(1)`)
  await page.waitForSelector(INPUT, { timeout: 5_000 })
  await clickOp('下移一格')
  await page.waitForSelector(UNDO, { timeout: 5_000 })
  const look = await api(page, () => {
    const el = document.querySelector('.mdview-undo')
    if (!el) return null
    const cs = getComputedStyle(el)
    const r = el.getBoundingClientRect()
    return { shadow: cs.boxShadow, w: r.width, h: r.height, opacity: +cs.opacity, vis: cs.visibility }
  })
  // ⚠️ 倒影皮 `--bw: 0` —— 边界必须走 box-shadow。只验"节点在不在"会在那套皮下全绿。
  ok(look.shadow && look.shadow !== 'none', `有描边/投影(${look.shadow?.slice(0, 40)})`)
  ok(look.w > 40 && look.h > 16, `真占了地方(${Math.round(look.w)}×${Math.round(look.h)})`)
  ok(look.opacity === 1 && look.vis === 'visible', `没被藏起来(opacity=${look.opacity} ${look.vis})`)
  // 先钉住「那一笔真的改到了正文」—— 不钉的话下面「撤回去了」那条就是恒真(正文压根没变过,
  // 它当然等于原文)。量渲染层、不等盘:这一步必须是毫秒级的,它正夹在浮条那 6 秒里。
  const moved = MD.replace('第一段。\n\n第二段。', '第二段。\n\n第一段。')
  await until(async () => squash(await viewText()) === squash(moved), { label: '正文真的换位了', timeout: 5_000 })
  await page.locator(`${UNDO} button`).click()
  await until(async () => squash(await viewText()) === squash(MD), { label: '正文逐字回到原样', timeout: 5_000 })
  // 磁盘这一条是**收尾**不是判据:两笔写都落完之后盘上该是原文。改动真不真由上面两条钉(它们
  // 在渲染层分辨得出来),这一笔落盘本身的正确性由 MBO-1/3/4 各自的 `eq(disk(), …)` 守。
  await until(async () => disk() === MD, { label: '撤销落盘', timeout: 12_000 })
})

await check('MBO-3', '删一块 ⇒ 那一块整个没了,前后的空行被规整(不留 \\n\\n\\n)', async () => {
  await resetDoc()
  await dblclick(`${VIEW} p:nth-of-type(1)`)
  await page.waitForSelector(INPUT, { timeout: 5_000 })
  await clickOp('删掉这一块')
  await until(async () => disk() !== MD, { label: '落盘', timeout: 12_000 })
  eq(disk(), MD.replace('第一段。\n\n', ''), '整份文件')
  await resetDoc()
})

await check('MBO-4', '★ 删标题 ⇒ 文档不以空行开头(标题的 raw 不含尾换行,是最容易漏的那一支)', async () => {
  await resetDoc()
  await dblclick(`${VIEW} h1`)
  await page.waitForSelector(INPUT, { timeout: 5_000 })
  eq(await value(), '# 块操作探针靶子', '框里是标题原文')
  await clickOp('删掉这一块')
  await until(async () => disk() !== MD, { label: '落盘', timeout: 12_000 })
  ok(!disk().startsWith('\n'), `开头没留空行(前 6 个字符:${JSON.stringify(disk().slice(0, 6))})`)
  eq(disk(), MD.replace('# 块操作探针靶子\n\n', ''), '整份文件')
  await resetDoc()
})

await check('MBO-5', '双击表格的一格 ⇒ 框正好盖在**那一格**上(±1px),里面只有那一格', async () => {
  await resetDoc()
  await dblclick(`${VIEW} tbody td:nth-child(2)`)
  await page.waitForSelector(INPUT, { timeout: 5_000 })
  eq(await value(), '2', '框里只有那一格')
  eq(await page.locator(`${BOX} .mdview-edit__op`).count(), 0, '格子模式不给块操作按钮')
  const d = await api(page, () => {
    const box = document.querySelector('.editor .mdview-edit')
    const td = document.querySelector('.editor .editor__mdview tbody td:nth-child(2)')
    if (!box || !td) return null
    const a = box.getBoundingClientRect()
    const b = td.getBoundingClientRect()
    return { dx: a.left - b.left, dy: a.top - b.top, dw: a.width - b.width }
  })
  ok(Math.abs(d.dx) <= 1, `左缘对齐(dx=${d.dx})`)
  ok(Math.abs(d.dy) <= 1, `上缘对齐(dy=${d.dy})`)
  ok(Math.abs(d.dw) <= 1, `宽度一致(dw=${d.dw})`)
})

await check('MBO-6', '改一格 + 光秃秃的 ↩ ⇒ 只有那一格的字节变了', async () => {
  await page.locator(INPUT).press('Control+a')
  await page.locator(INPUT).type('改过')
  await page.keyboard.press('Enter')
  await until(async () => disk() !== MD, { label: '落盘', timeout: 12_000 })
  eq(disk(), MD.replace('| 1 | 2 |', '| 1 | 改过 |'), '整份文件')
  await resetDoc()
})

await check('MBO-7', '★ 敲裸 `|` 会被转义 —— 不然它在原地多切一格,整张表的列就错位了', async () => {
  await resetDoc()
  await dblclick(`${VIEW} tbody td:nth-child(1)`)
  await page.waitForSelector(INPUT, { timeout: 5_000 })
  await page.locator(INPUT).press('Control+a')
  await page.locator(INPUT).type('a|b')
  await page.keyboard.press('Enter')
  await until(async () => disk() !== MD, { label: '落盘', timeout: 12_000 })
  eq(disk(), MD.replace('| 1 | 2 |', '| a\\|b | 2 |'), '整份文件')
  // 列没错位:还是两列。⚠️ 必须**圈到第一张表**再数 —— 这份靶子里还有一张缩在列表项里的
  // 表(MBO-8 用的),不圈的话数到的是两张表的格子加起来,这条判据永远不成立。
  await until(
    async () =>
      (await page
        .locator(`${VIEW} table`)
        .first()
        .locator('tbody tr:first-child td')
        .count()) === 2,
    { label: '表格还是两列' }
  )
  await resetDoc()
})

// ── 2026-09-25 用户报的那一条:表格缩在列表项里,双击一格编辑的是整个列表 ────────────
// jsdom 那边(B28-B31)已经钉住了"框里是哪一格";这里钉的是真渲染下**还配得上**:
// 源里的表格区间靠文档序和 DOM 里的 <table> 配对,而 DOM 这一侧是浏览器解析 innerHTML
// 得到的 —— 配错的表现不是报错,是"改了第一张表的那一格"。所以下面量的是磁盘。
const NESTED_TD = `${VIEW} li table tbody td:nth-child(2)`

await check('MBO-8', '★ 列表项里缩进的表格,双击一格 ⇒ 框只盖那一格、里面也只有那一格', async () => {
  await resetDoc()
  eq(await page.locator(`${VIEW} table`).count(), 2, '这份文档有两张表(配对是按文档序)')
  await dblclick(NESTED_TD)
  await page.waitForSelector(INPUT, { timeout: 5_000 })
  eq(await value(), '`httpDo.log`', '框里只有那一格(不是整个列表)')
  eq(await page.locator(`${BOX} .mdview-edit__op`).count(), 0, '格子模式不给块操作按钮')
  const d = await api(page, () => {
    const box = document.querySelector('.editor .mdview-edit')
    const td = document.querySelector('.editor .editor__mdview li table tbody td:nth-child(2)')
    if (!box || !td) return null
    const a = box.getBoundingClientRect()
    const b = td.getBoundingClientRect()
    return { dx: a.left - b.left, dy: a.top - b.top, dw: a.width - b.width }
  })
  ok(Math.abs(d.dx) <= 1, `左缘对齐(dx=${d.dx})`)
  ok(Math.abs(d.dy) <= 1, `上缘对齐(dy=${d.dy})`)
  ok(Math.abs(d.dw) <= 1, `宽度一致(dw=${d.dw})`)
})

await check('MBO-9', '★ 改它 ⇒ 只有那一格的字节变,列表的缩进和第一张表一个字都没动', async () => {
  await page.locator(INPUT).press('Control+a')
  await page.locator(INPUT).type('`access.log`')
  await page.keyboard.press('Enter')
  await until(async () => disk() !== MD, { label: '落盘', timeout: 12_000 })
  eq(disk(), MD.replace('`httpDo.log`', '`access.log`'), '整份文件')
  await resetDoc()
})

await check('MBO-10', '★ 那一条里还嵌着张表(不止一行)⇒ 退回整块编辑,操作条回来', async () => {
  await resetDoc()
  // B 那一条底下缩着一张表 ⇒ 项级那一层给 null。只给半条会更糟:框里是 `**B 分类打标**:`,
  // 而屏幕上那一条明明还带着一张表。
  await dblclick(`${VIEW} li:nth-child(2) > p`)
  await page.waitForSelector(INPUT, { timeout: 5_000 })
  ok((await value())?.startsWith('- **A 过滤降噪**'), `框里是整个列表(拿到:${JSON.stringify((await value())?.slice(0, 20))})`)
  eq(await page.locator(`${BOX} .mdview-edit__op`).count(), 5, '块操作按钮在(↑ ↓ +↑ +↓ 删除)')
  await page.keyboard.press('Escape')
  await until(async () => (await page.locator(BOX).count()) === 0, { label: '框收起' })
  eq(disk(), MD, '一个字节没动')
})

// ── 插新块 ───────────────────────────────────────────────────────────────────────
// jsdom 那边(B32-B36)验的是"插出来的文本对不对、选没选中";这里验的是**框开在了新块上** ——
// 那一块在点按钮的那一刻还不存在,框的几何只能等父组件把新文本渲染完再量(pendingRef 那条路)。
// 而"量得准不准"在 jsdom 里恒真。

await check('MBO-11', '★ 在下面插一段 ⇒ 文档多一块,框自动开在**新那一块**上(±1px)、整段选中', async () => {
  await resetDoc()
  await dblclick(`${VIEW} p:nth-of-type(1)`)
  await page.waitForSelector(INPUT, { timeout: 5_000 })
  await clickOp('在下面插一段')
  await until(async () => disk() !== MD, { label: '落盘', timeout: 12_000 })
  eq(disk(), MD.replace('第一段。\n', '第一段。\n\n新的一段\n'), '整份文件')
  // 框得自己回来(点按钮时它是被收掉的)
  await page.waitForSelector(INPUT, { timeout: 5_000 })
  eq(await value(), '新的一段', '框里是那段占位文字')
  const sel = await api(page, () => {
    const el = document.querySelector('.editor .mdview-edit__input')
    return el ? [el.selectionStart, el.selectionEnd, el.value.length] : null
  })
  ok(sel[0] === 0 && sel[1] === sel[2], `整段选中(${sel[0]}..${sel[1]} / ${sel[2]})`)
  const d = await api(page, () => {
    const box = document.querySelector('.editor .mdview-edit')
    const p = document.querySelector('.editor .editor__mdview p:nth-of-type(2)')
    if (!box || !p) return null
    const a = box.getBoundingClientRect()
    const b = p.getBoundingClientRect()
    return { dx: a.left - b.left, dy: a.top - b.top, dw: a.width - b.width, txt: p.textContent }
  })
  eq(d.txt, '新的一段', '量的是新插进来那一块')
  ok(Math.abs(d.dx) <= 1, `左缘对齐(dx=${d.dx})`)
  ok(Math.abs(d.dy) <= 1, `上缘对齐(dy=${d.dy})`)
  ok(Math.abs(d.dw) <= 1, `宽度一致(dw=${d.dw})`)
})

await check('MBO-12', '接着敲字 ⇒ 占位文字被顶掉(选中状态是真的,不用先全选)', async () => {
  await page.locator(INPUT).type('真正想写的东西。')
  await page.keyboard.press('Control+Enter')
  await until(async () => disk().includes('真正想写的东西。'), { label: '落盘', timeout: 12_000 })
  eq(disk(), MD.replace('第一段。\n', '第一段。\n\n真正想写的东西。\n'), '整份文件')
  // 把靶子拨回「刚插完、还没改字」那一刻,再把插进来的那一块删掉收尾 —— 顺带验了一把
  // "插进来的块和别的块一样能删"。
  // ⚠️ 2026-10-14 之前这里是 `undoTo(那个中间态)`,靠的是插入那一笔留下的浮条;而那条浮条早就
  //    被上面这一笔改字顶掉了 —— 原来这一步其实是**撤销「改字」那一笔**才碰巧回到中间态的。
  //    现在直接写那个中间态,意思一样但不绕。
  await resetDoc(MD.replace('第一段。\n', '第一段。\n\n新的一段\n'))
  await dblclick(`${VIEW} p:nth-of-type(2)`)
  await page.waitForSelector(INPUT, { timeout: 5_000 })
  eq(await value(), '新的一段', '开在插进来那一块上')
  await clickOp('删掉这一块')
  await until(async () => disk() === MD, { label: '删回原样', timeout: 12_000 })
})

// ── 列表:双击一条只改那一条 ──────────────────────────────────────────────────────
// jsdom 那边(B37-B43)验的是"框里是哪一条、写出去是什么";这里验的是**框盖住了哪一块地方** ——
// 尤其父项:它的 `<li>` 把整棵子树都包在里面,拿 li 的 rect 会把子列表一起罩住,而框里明明
// 只有父项那一行的字。挡它的是 `ownRect` 里那段 Range,而 jsdom 根本没实现 Range 的 rect。

await check('MBO-13', '★ 双击一条 ⇒ 框只有那一条的内容、盖在那一行上(±1px)', async () => {
  await resetDoc()
  await dblclick(`${VIEW} li:first-child > p`)
  await page.waitForSelector(INPUT, { timeout: 5_000 })
  eq(await value(), '**A 过滤降噪**:剔除静态资源', '框里只有那一条(不含 `- ` 标记)')
  eq(await page.locator(`${BOX} .mdview-edit__op`).count(), 0, '单条模式不给块操作按钮')
  const d = await api(page, () => {
    const box = document.querySelector('.editor .mdview-edit')
    const li = document.querySelector('.editor .editor__mdview li:first-child')
    if (!box || !li) return null
    const a = box.getBoundingClientRect()
    const b = li.getBoundingClientRect()
    return { dx: a.left - b.left, dy: a.top - b.top, dw: a.width - b.width }
  })
  ok(Math.abs(d.dx) <= 1, `左缘对齐(dx=${d.dx})`)
  ok(Math.abs(d.dy) <= 1, `上缘对齐(dy=${d.dy})`)
  ok(Math.abs(d.dw) <= 1, `宽度一致(dw=${d.dw})`)
})

await check('MBO-14', '改它 + 光秃秃的 ↩ ⇒ 只有那一条的字节变了', async () => {
  await page.locator(INPUT).press('Control+a')
  await page.locator(INPUT).type('**A 过滤降噪**:只留正文')
  await page.keyboard.press('Enter')
  await until(async () => disk() !== MD, { label: '落盘', timeout: 12_000 })
  eq(disk(), MD.replace('剔除静态资源', '只留正文'), '整份文件')
  await resetDoc()
})

await check('MBO-15', '★ 父项里嵌着子列表 ⇒ 框只盖父项自己那一行,不把子列表一起罩住', async () => {
  await resetDoc()
  await dblclick(`${VIEW} li:nth-child(3) > p`)
  await page.waitForSelector(INPUT, { timeout: 5_000 })
  eq(await value(), '**C LLM 分级研判**', '框里只有父项那一行')
  const m = await api(page, () => {
    const box = document.querySelector('.editor .mdview-edit')
    const inp = document.querySelector('.editor .mdview-edit__input')
    const li = document.querySelector('.editor .editor__mdview li:nth-child(3)')
    const own = li?.querySelector('p')
    if (!box || !inp || !li || !own) return null
    return {
      h: inp.getBoundingClientRect().height,
      top: box.getBoundingClientRect().top,
      li: li.getBoundingClientRect().height,
      own: own.getBoundingClientRect()
    }
  })
  // 量的是**输入框**不是整个 .mdview-edit —— 后者底下永远挂着那条提示条(「↩ 保存 · Esc 取消」),
  // 它本来就该探出一点。要钉的是"框是按父项那一行量的,不是按整棵子树"。
  ok(m.li - m.h > 10, `框比整条矮一截(框 ${Math.round(m.h)}px / 整条 ${Math.round(m.li)}px)`)
  ok(Math.abs(m.top - m.own.top) <= 1, `上缘贴着父项那一行(dy=${(m.top - m.own.top).toFixed(1)})`)
  // 28px 是单条/单格模式的下限(见 md-block-edit.tsx 的 style.height),一行字撑不到那么高。
  ok(m.h <= Math.max(m.own.height, 28) + 1, `高度按父项那一行算(${Math.round(m.h)} vs 那一行 ${Math.round(m.own.height)})`)
  await page.keyboard.press('Escape')
  await until(async () => (await page.locator(BOX).count()) === 0, { label: '框收起' })
})

await check('MBO-16', '双击子项 ⇒ 改的是子项,父项那一行一个字没动', async () => {
  await resetDoc()
  await dblclick(`${VIEW} li ul li:nth-child(2)`)
  await page.waitForSelector(INPUT, { timeout: 5_000 })
  eq(await value(), '子项二', '框里是子项')
  await page.locator(INPUT).press('Control+a')
  await page.locator(INPUT).type('子项二改过')
  await page.keyboard.press('Enter')
  await until(async () => disk() !== MD, { label: '落盘', timeout: 12_000 })
  eq(disk(), MD.replace('  - 子项二', '  - 子项二改过'), '整份文件(缩进也没动)')
  await resetDoc()
})

report()
await M.app.close()
