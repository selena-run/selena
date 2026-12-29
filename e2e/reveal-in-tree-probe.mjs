// ─────────────────────────────────────────────────────────────────────────────
// 在文件树中定位当前文件 —— 真机探针(2026-12-14)
// ─────────────────────────────────────────────────────────────────────────────
//
// 两件事:
//   ① 打开一个深层文件时的**自动**定位。从前 doOpen 只等一个 rAF 就去找那一行,而祖先目录
//      每一层都要各自 fs.list 一次才长出下一层 —— 那一刻行还不在 DOM 里,树一动不动。
//   ② 三个**手动**入口:树头的准星、点编辑器顶栏的路径、⌥M f t。
//
// jsdom 测不了这件事:它没有布局,"在不在可视区"恒真。判据一律是几何 ——
// 行的 rect 整个落在「树盒子的下沿」和「sticky 头条的下沿」之间。
//
// 夹具:60 个顶层目录(每个里放一个文件)把树撑得比视口长,目标藏在排在最后的
// `zz/a/b/c/d/target.ts`,五层深、开局一层都没展开 —— 不滚就一定看不见(R0 先钉这个前提)。
//
// 用法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/reveal-in-tree-probe.mjs

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { api, check, launchApp, ok, report, sleep, until, clickPanelToggle } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const dir = mkdtempSync(join(tmpdir(), 'selena-reveal-'))
for (let i = 0; i < 60; i++) {
  const d = join(dir, `d${String(i).padStart(2, '0')}`)
  mkdirSync(d)
  writeFileSync(join(d, 'f.txt'), 'x\n')
}
const DEEP = 'zz/a/b/c/d'
mkdirSync(join(dir, DEEP), { recursive: true })
writeFileSync(join(dir, DEEP, 'target.ts'), 'export const target = 1\n')
writeFileSync(join(dir, DEEP, 'other.ts'), 'export const other = 2\n')
const TARGET = `${DEEP}/target.ts`

const PID = 'pR'
// macKeys:R4 写死了 mac 键位(⌥M f t)。非 mac 上前缀键整族默认不绑,不加的话 ⌥M 什么都不做。
const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'projects.json': {
      projects: [{ id: PID, name: '定位', kind: 'opened', dir }],
      currentProjectId: PID
    },
    'selena-state.json': { version: 1, tabs: [], activeTabId: null }
  }
})
const page = M.page
const EDITOR = `.editor[data-project="${PID}"]`

// 开局:上次打开的文件 = 深层那个(进代码 tab 时走"恢复上次那个文件",就是 doOpen 那条漏斗),
// 展开集清空 —— 五层祖先一层都没摊开。树宽钉 240(默认宽),窄宽那条在 R5 单独量。
await api(
  page,
  ({ pid, target }) => {
    localStorage.setItem('selena.openProjects', JSON.stringify([pid]))
    localStorage.setItem(`selena.ed.${pid}.file`, target)
    localStorage.setItem(`selena.ed.${pid}.expanded`, '[]')
    localStorage.setItem('selena.editorTreeW', '240')
    localStorage.removeItem('selena.editorTreeCollapsed')
  },
  { pid: PID, target: TARGET }
)
await page.reload()
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(800)
await clickPanelToggle(page, '展开预览')
await page.locator('.tab--code').first().click()
await page.waitForSelector(EDITOR, { timeout: 20_000 })

/** 目标行的几何 + 树的状态。行不存在给 row: null。 */
const probe = (rel = TARGET) =>
  api(
    page,
    ({ ed, rel }) => {
      const root = document.querySelector(ed)
      const box = root?.querySelector('.editor__tree')
      if (!box) return null
      const head = box.querySelector('.editor__tree-head')
      const b = box.getBoundingClientRect()
      const top = head ? head.getBoundingClientRect().bottom : b.top
      const row = box.querySelector(`.ftree__row[data-rel="${CSS.escape(rel)}"]`)
      const r = row?.getBoundingClientRect()
      const mode = box.querySelector('.editor__treemode-btn.is-active')?.textContent?.trim() ?? null
      return {
        row: r ? { top: r.top, bottom: r.bottom } : null,
        inView: r ? r.top >= top && r.bottom <= b.bottom : false,
        focused: !!row && document.activeElement === row,
        located: !!row?.classList.contains('is-located'),
        selected: !!row?.classList.contains('is-selected'),
        scrollTop: box.scrollTop,
        scrollable: box.scrollHeight > box.clientHeight + 50,
        mode,
        filter: box.querySelector('.ftree__filter-input')?.value ?? null,
        path: root.querySelector('.editor__path')?.textContent ?? null
      }
    },
    { ed: EDITOR, rel }
  )

/** 把树滚回顶上,并确认目标此刻确实看不见 —— 每条手动用例的起点。 */
async function scrollTreeTop() {
  await api(page, (ed) => {
    const box = document.querySelector(`${ed} .editor__tree`)
    if (box) box.scrollTop = 0
  }, EDITOR)
  await sleep(150)
  const p = await probe()
  ok(p && !p.inView, `起点不成立:树滚回顶上之后目标仍看得见 ${JSON.stringify(p)}`)
}

/** 等目标行进到可视区,最多 4s。返回最后一次读数。 */
async function waitInView(label) {
  let last = null
  try {
    await until(async () => (last = await probe())?.inView === true, { timeout: 4000, interval: 100, label })
  } catch {
    /* 落到下面的断言上,带着最后一次读数 */
  }
  return last
}

// ─── R0 前提:目标五层深、排在最后,树比视口长 ───────────────────────────────
// 这条不成立的话,下面每一条"在可视区里"都可能是夹具送的。
await until(async () => (await probe())?.path?.includes('target.ts'), { timeout: 15_000, label: '目标文件打开' })

// ─── R1 自动定位(恢复上次那个文件 → doOpen 那条漏斗)─────────────────────────
await check('R1', '★ 打开一个五层深、祖先都没展开的文件:树自己滚到它那一行', async () => {
  const p = await waitInView('自动定位')
  ok(p?.row, `目标行根本没长出来(祖先没摊开?)${JSON.stringify(p)}`)
  ok(p.scrollable, `树没比视口长,这条断言没有分辨力 ${JSON.stringify(p)}`)
  ok(p.inView, `目标行不在可视区 ${JSON.stringify(p)}`)
  ok(p.scrollTop > 0, `树没动过(scrollTop=0)却"看得见"—— 夹具不够长 ${JSON.stringify(p)}`)
  ok(p.selected, '目标行没有选中底色')
})

// ─── R2 树头准星:从「搜索」档出发 ─────────────────────────────────────────
await check('R2', '★ 树头准星:切回文件档、滚到正中、焦点落到那一行、闪一下', async () => {
  await scrollTreeTop()
  await page.locator(`${EDITOR} .editor__treemode-btn`, { hasText: '搜索' }).click()
  await sleep(200)
  const btn = page.locator(`${EDITOR} .editor__tree-locate-btn`)
  ok((await btn.count()) === 1, '搜索档下准星不在头条上')
  await btn.click()
  const p = await waitInView('准星定位')
  ok(p?.mode === '文件', `没切回文件档:${p?.mode}`)
  ok(p.inView, `目标行不在可视区 ${JSON.stringify(p)}`)
  ok(p.focused, '焦点没落到目标行上')
  ok(p.located, '没有闪(is-located 不在)')
})

// ─── R3 点编辑器顶栏的路径:过滤词把目标藏掉的情况 ─────────────────────────
await check('R3', '★ 点顶栏路径:清掉藏住目标的过滤词,定位过去', async () => {
  await page.locator(`${EDITOR} .ftree__filter-input`).fill('d0')
  await sleep(600)
  const hidden = await probe()
  ok(!hidden?.row, `过滤 d0 之后目标行还在 —— 起点不成立 ${JSON.stringify(hidden)}`)
  await page.locator(`${EDITOR} .editor__path--reveal`).click()
  const p = await waitInView('路径定位')
  ok(p?.filter === '', `过滤词没清掉:${JSON.stringify(p?.filter)}`)
  ok(p.inView, `目标行不在可视区 ${JSON.stringify(p)}`)
})

// ─── R4 ⌥M f t(主进程路由 → IPC → 编辑器桥)──────────────────────────────
// ⚠️ 走 sendInputEvent,不是 page.keyboard:前缀键要过主进程的 before-input-event
//    (见 memory「探针里发键有两条路」)。焦点先放进编辑器正文,层栈才是 editor。
const send = (ev) =>
  M.app.evaluate(({ BrowserWindow }, e) => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (w.webContents.getURL().includes('butler')) continue
      w.webContents.sendInputEvent(e)
      return
    }
  }, ev)
async function press(keyCode, code, modifiers = []) {
  await send({ type: 'keyDown', keyCode, code, modifiers })
  await send({ type: 'keyUp', keyCode, code, modifiers })
  await sleep(40)
}
/** ⌥M j e。先把焦点丢掉:前面几条留下的焦点就在树行上,不丢的话"落对了"是上一条送的。 */
async function jumpToEditor() {
  await api(page, () => document.activeElement?.blur?.())
  await press('m', 'KeyM', ['alt'])
  await sleep(220)
  await press('j', 'KeyJ')
  await sleep(200)
  await press('e', 'KeyE')
  await sleep(300)
}
await check('R4', '★ ⌥M f t:焦点在编辑器区(⌥M j e 送进去)时按,定位过去', async () => {
  await scrollTreeTop()
  // 这条走 ⌥M j e(和 command-probe 的 C11 同一个起点);从 Monaco 正文里按是 R6。
  await jumpToEditor()
  const region = await api(page, () =>
    document.activeElement?.closest('[data-focus-region]')?.getAttribute('data-focus-region') ?? ''
  )
  ok(region === 'editor' || region === 'filetree', `前提:焦点该在编辑器区里(实际「${region}」)`)
  await press('m', 'KeyM', ['alt'])
  await sleep(220)
  await press('f', 'KeyF')
  // 对照:which-key 面板上 ⌥M f 那一层该列出 t —— 不列的话是路由表没认这条,不是定位坏了。
  // 面板有出现延迟(设置里的 delayMs),轮询等它,别拿固定 sleep 赌。
  const readCaps = () =>
    api(page, () =>
      [...document.querySelectorAll('.whichkey__cols .whichkey__row .whichkey__cap')].map((c) => c.textContent)
    )
  let caps = []
  await until(async () => (caps = await readCaps()).length > 0, { timeout: 3000, interval: 100, label: 'which-key 面板' }).catch(() => {})
  ok(caps.includes('t'), `⌥M f 那一层没列出 t。实际:${caps.join(',') || '空(面板没出来 = 键没送到)'}`)
  await press('t', 'KeyT')
  const p = await waitInView('⌥M f t 定位')
  ok(p?.inView, `目标行不在可视区 ${JSON.stringify(p)}`)
  ok(p.focused, '焦点没落到目标行上')
})

// ─── R7 ⌥M j e 落在行上,n / p 接着就走 ───────────────────────────────────────
// 目标是整棵树的最后一行,所以先 p 往上一行、再 n 回来 —— 两个方向都量到,也不会撞在末行不动。
await check('R7', '★ ⌥M j e 落在打开着的那一行;接着 p / n 逐行走', async () => {
  await scrollTreeTop()
  await jumpToEditor()
  const p = await probe()
  ok(p?.focused, `焦点没落到打开着的那一行上 ${JSON.stringify(p)}`)
  ok(p.inView, `落到了但看不见 ${JSON.stringify(p)}`)
  await press('p', 'KeyP')
  const up = await probe(`${DEEP}/other.ts`)
  ok(up?.focused, `按 p 没走到上一行 ${JSON.stringify(up)}`)
  await press('n', 'KeyN')
  ok((await probe())?.focused, '按 n 没走回下一行')
})

// ─── R6 焦点在 Monaco 正文里 ──────────────────────────────────────────────────
// 2026-12-14 之前 Monaco 外面没有区域锚点,一点进正文层栈就塌成 ['global'],editor 层那几条
// 前缀键(f s / f n / f t)全都路由不到。现在挂了 `code` 锚点 → editor 层。
// 反过来也得钉:Monaco 自己的键(打字)不能被主进程截走 —— 字照样进缓冲区。
const readCapsNow = () =>
  api(page, () => [...document.querySelectorAll('.whichkey__cols .whichkey__row .whichkey__cap')].map((c) => c.textContent))
const inMonaco = () => api(page, () => !!document.activeElement?.closest('.monaco-editor'))
async function focusMonaco() {
  await page.locator(`${EDITOR} .editor__monaco .view-lines`).first().click()
  await until(inMonaco, { timeout: 3000, interval: 50, label: '焦点进 Monaco' })
}
async function leaderF() {
  await press('m', 'KeyM', ['alt'])
  await sleep(220)
  await press('f', 'KeyF')
  let caps = []
  await until(async () => (caps = await readCapsNow()).length > 0, { timeout: 3000, interval: 100, label: 'which-key 面板' }).catch(() => {})
  return caps
}
await check('R6', '★ 焦点在 Monaco 里:打字照常进缓冲区,⌥M f s 存盘、⌥M f t 定位', async () => {
  await scrollTreeTop()
  await focusMonaco()
  const region = await api(page, () =>
    document.activeElement?.closest('[data-focus-region]')?.getAttribute('data-focus-region') ?? ''
  )
  ok(region === 'code', `焦点在 Monaco 里时区域该是 code(实际「${region}」)`)

  // ① 打字:走和前缀键同一条 sendInputEvent 路(过主进程 before-input-event)。
  await send({ type: 'keyDown', keyCode: 'q', code: 'KeyQ' })
  await send({ type: 'char', keyCode: 'q' })
  await send({ type: 'keyUp', keyCode: 'q', code: 'KeyQ' })
  await sleep(200)
  const text = await api(page, (ed) => document.querySelector(`${ed} .editor__monaco .view-lines`)?.textContent ?? '', EDITOR)
  ok(text.includes('q'), `打的 q 没进 Monaco:${JSON.stringify(text)}`)

  // ② ⌥M f s:which-key 列得出 editor 层那三条,按 s 存盘。焦点得一直在 Monaco 里 ——
  //    离开会触发失焦自动保存,那样"盘上有 q"就不是这条命令存的了。
  const caps = await leaderF()
  for (const k of ['s', 'n', 't']) ok(caps.includes(k), `⌥M f 那一层没列出 ${k}(层栈没进 editor?)实际:${caps.join(',') || '空'}`)
  await press('s', 'KeyS')
  let disk = ''
  await until(async () => (disk = readFileSync(join(dir, TARGET), 'utf8')).includes('q'), { timeout: 3000, interval: 100, label: '存盘' }).catch(() => {})
  ok(disk.includes('q'), `⌥M f s 没存盘:${JSON.stringify(disk)}`)
  ok(await inMonaco(), '存盘时焦点已经离开 Monaco —— 盘上那个 q 可能是失焦自动保存存的')

  // ③ ⌥M f t
  const caps2 = await leaderF()
  ok(caps2.includes('t'), `第二次 ⌥M f 没列出 t:${caps2.join(',') || '空'}`)
  await press('t', 'KeyT')
  const p = await waitInView('Monaco 里 ⌥M f t')
  ok(p?.inView, `目标行不在可视区 ${JSON.stringify(p)}`)
  ok(p.focused, '焦点没落到目标行上')
  ok(p.located, '没有闪(is-located 不在)')
})

// ─── R5 头条宽度:准星不能把分段挤出头条 ───────────────────────────────────
// 量每个宽度下分段控件的右沿有没有越过下一颗按钮的左沿,以及准星画没画出来。
const headAt = async (w, fourth = false) => {
  await api(page, (w) => localStorage.setItem('selena.editorTreeW', String(w)), w)
  await page.reload()
  await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
  await sleep(600)
  await page.locator('.tab--code').first().click()
  await page.waitForSelector(`${EDITOR} .editor__tree-head`, { timeout: 20_000 })
  await until(async () => (await probe())?.path?.includes('target.ts'), { timeout: 15_000, label: '文件打开' })
  await sleep(300)
  return api(page, ({ ed, fourth }) => {
    const head = document.querySelector(`${ed} .editor__tree-head`)
    const seg = head.querySelector('.editor__treemode')
    // 第四档「验证」只在有宿主镜像的项目上出现,夹具造不出来 —— 克隆一颗「搜索」改字顶替,
    // 宽度同字数同 padding,量的是"分段多一档时头条还放不放得下"。
    if (fourth && seg.children.length === 3) {
      const b = seg.children[1].cloneNode(true)
      b.classList.remove('is-active')
      b.removeAttribute('data-seg-on')
      b.textContent = '验证'
      seg.appendChild(b)
    }
    const loc = head.querySelector('.editor__tree-locate-btn')
    const col = head.querySelector('.editor__tree-collapse-btn:not(.editor__tree-locate-btn)')
    const vis = loc && getComputedStyle(loc).display !== 'none'
    const segR = seg.getBoundingClientRect().right
    const next = vis ? loc.getBoundingClientRect().left : col.getBoundingClientRect().left
    return {
      treeW: document.querySelector(`${ed} .editor__tree`).getBoundingClientRect().width,
      locVisible: !!vis,
      overlap: Math.round((segR - next) * 10) / 10,
      colInside: col.getBoundingClientRect().right <= head.getBoundingClientRect().right + 0.5
    }
  }, { ed: EDITOR, fourth })
}
await check('R5', '头条:每个宽度下分段都不压按钮;240 默认宽准星在', async () => {
  const rows = []
  for (const w of [180, 200, 210, 220, 230, 240]) rows.push({ w, tabs: 3, ...(await headAt(w)) })
  for (const w of [220, 230, 240, 250, 260]) rows.push({ w, tabs: 4, ...(await headAt(w, true)) })
  console.log('    宽度扫描:', JSON.stringify(rows))
  for (const r of rows) ok(r.overlap <= -2, `${r.tabs} 档、宽 ${r.w}:分段右沿压到了按钮(间距 ${-r.overlap}px)`)
  for (const r of rows) ok(r.colInside, `${r.tabs} 档、宽 ${r.w}:收起按钮被挤出头条`)
  ok(rows.find((r) => r.w === 240 && r.tabs === 3).locVisible, '三档、默认宽 240 下准星没画出来')
  // 阈值按内容盒写(styles.css 那段),这里按外宽给:外宽 ≥ 阈值 + 边框 + 滚动条那几 px 就该在。
  ok(rows.find((r) => r.w === 230 && r.tabs === 3).locVisible, '三档、宽 230 下准星没画出来')
  ok(rows.find((r) => r.w === 250 && r.tabs === 4).locVisible, '四档、宽 250 下准星没画出来')
})

report()
await M.app.close()
