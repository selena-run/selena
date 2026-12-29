// 挂在按钮上的小菜单开着时,键盘把人带去别处 ⇒ 焦点留在那儿,不被拽回按钮(B7,2026-11-07)。
//
// `node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/popover-refocus-probe.mjs`
// 或 `node e2e/run-all.mjs --only popover-refocus`
//
// 症状(修之前):开着编辑器工具栏上的「预览配色」菜单按 ⌥M b s,草稿纸弹出来了、菜单也收了,
// 可接下来打的字一个都没进草稿纸。`AnchoredPopover`(ui-shared.tsx)「焦点去了别处就收」走的是
// 调用方的 onClose,而这颗按钮的 close() 原来无条件 `btnRef.focus()` —— 草稿纸刚拿到的焦点
// 被当场拽回了按钮。
// session-files-probe 的 S8 测过"浮层收不收",但那颗(本对话文件)的 onClose 本来就不回焦,
// 所以它一直绿;「会回焦的调用方 + 焦点被带去外面」这一格之前没人测。
//
//   RF1 ★ 菜单开着(先等过 ui-shared 的 FOCUS_SETTLE_MS = 300ms)按 ⌥M b s ⇒ 菜单收起、
//         page.keyboard 打的一串字进了草稿纸、焦点不在按钮上。同一条里两个对照:
//           · 不开菜单直接 ⌥M b s ⇒ 字照样进草稿纸 —— ★ 红的时候先排除"草稿纸自己坏了";
//           · Esc 关菜单 ⇒ 焦点回到按钮 —— 键盘用户要靠它接着走,修的时候不能一刀切把回焦删了。
//
// ⚠️ 发键两条路**不混用**:leader 序列(⌥M b s)走 sendInputEvent(键位路由挂在 before-input-event
//    上,page.keyboard 到不了);打字走 page.keyboard.type(要落进 textarea 的 value)。混用的结果是
//    一个没有报错的假红。
// ⚠️ ⌥M 是 darwin 的 leader 根键(别处是 ⌃M),这支跑在 Linux xvfb 里也要按 ⌥M,所以带 macKeys。
// ⚠️ SettingsPicker(设置页那颗)是同一个 close() 写法,但它在设置模态里,现实里的触发面更窄,
//    只在 jsdom 里钉(src/renderer/src/popover-refocus.test.tsx),这里不起设置页。

import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { api, check, eq, launchApp, ok, report, sleep, until, clickPanelToggle, panelOpen } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'
import { trackTemp } from './cleanup.mjs'

const dir = trackTemp(mkdtempSync(join(tmpdir(), 'selena-e2e-refocus-')))
writeFileSync(join(dir, 'a.md'), '# 标题\n\n正文一段。\n')

const EDITOR = '.editor[data-project="pR"]'
const BTN = `${EDITOR} .editor__bar button[aria-haspopup="menu"][aria-label^="预览配色"]`
const MENU = '.prevtheme__menu'
const SCRATCH_TA = '.scratch:not(.is-leaving) textarea.scratch__ta'

const M = await launchApp({
  noThrottle: true,
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'projects.json': { projects: [{ id: 'pR', name: '回焦', kind: 'opened', dir }], currentProjectId: 'pR' },
    'selena-state.json': { version: 1, tabs: [], activeTabId: null }
  }
})
const page = M.page

await api(page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['pR'])))
await page.reload()
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(800)
if (!(await panelOpen(page, 'right'))) await clickPanelToggle(page, '展开预览')
await page.locator('.tab--code').first().click()
await page.waitForSelector(EDITOR, { timeout: 20_000 })
const row = page.locator(`${EDITOR} .ftree__row`, { hasText: 'a.md' }).first()
await row.waitFor({ timeout: 20_000 })
await row.click()
await page.waitForSelector(`${EDITOR} .editor__mdzoom`, { timeout: 15_000 })
await sleep(500)

// leader 序列必须走 sendInputEvent —— 见文件头第一条 ⚠️。
const send = (ev) => M.app.evaluate(({ BrowserWindow }, e) => BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e), ev)
const press = async (keyCode, code, modifiers = []) => {
  await send({ type: 'keyDown', keyCode, code, modifiers })
  await send({ type: 'keyUp', keyCode, code, modifiers })
}
const openScratchByLeader = async () => {
  await press('m', 'KeyM', ['alt'])
  await sleep(220)
  await press('b', 'KeyB')
  await sleep(150)
  await press('s', 'KeyS')
}

/** 焦点此刻在哪 + 草稿纸里的字。红的时候整份打出来,一眼看得出焦点被拽去了哪。 */
const where = () =>
  page.evaluate(
    ({ btnSel, taSel, menuSel }) => {
      const a = document.activeElement
      const ta = document.querySelector(taSel)
      return {
        active: a ? `${a.tagName.toLowerCase()}.${String(a.className).split(' ').filter(Boolean).slice(0, 2).join('.')}` : 'null',
        inScratch: !!a?.closest('.scratch'),
        onThemeBtn: !!a && a === document.querySelector(btnSel),
        menuOpen: document.querySelectorAll(menuSel).length,
        taVal: ta ? ta.value : null
      }
    },
    { btnSel: BTN, taSel: SCRATCH_TA, menuSel: MENU }
  )

const openMenuSettled = async () => {
  await page.locator(BTN).click()
  await page.waitForSelector(`${MENU}[data-anchored="placed"]`, { timeout: 5_000 })
  // 复现条件:等过 FOCUS_SETTLE_MS(300ms)。窗口内的焦点变动不算"去了别处",菜单不会收,
  // 那样测的就不是这条路了。
  await sleep(500)
  eq((await where()).menuOpen, 1, '开稳之后菜单还开着')
}

/** ⌥M b s 开草稿纸、等它出来、打一串字,回打完那一刻的读数。 */
const leaderScratchAndType = async (mark) => {
  await openScratchByLeader()
  await until(async () => (await page.locator(SCRATCH_TA).count()) > 0, { label: '草稿纸开了', timeout: 5_000 })
  // 不 until「焦点进了草稿纸」:修之前那正是不会发生的事,等它只会等满超时、报一句没信息量的话。
  await sleep(400)
  const mid = await where()
  await page.keyboard.type(mark, { delay: 30 })
  await sleep(300)
  return { mid, after: await where() }
}

const closeScratch = async () => {
  if ((await page.locator(SCRATCH_TA).count()) === 0) return
  await page.locator(SCRATCH_TA).focus()
  await page.keyboard.press('Escape')
  await until(async () => (await page.locator('.scratch:not(.is-leaving)').count()) === 0, { label: '草稿纸收起', timeout: 5_000 })
  await sleep(300)
}

await check('RF1', '★ 预览配色菜单开着按 ⌥M b s ⇒ 打的字进草稿纸、焦点不被拽回按钮;Esc 关菜单照旧回到按钮', async () => {
  // ── 对照组:不开菜单 ──
  await page.locator(`${EDITOR} .editor__mdzoom`).click()
  await sleep(300)
  const off = await leaderScratchAndType('zq1')
  ok(
    typeof off.after.taVal === 'string' && off.after.taVal.includes('zq1'),
    `对照组(不开菜单)字就没进草稿纸 —— 是草稿纸 / 发键自己的问题,不是这条要测的:${JSON.stringify(off)}`
  )
  await closeScratch()

  // ── ★ 菜单开着 ──
  await openMenuSettled()
  const on = await leaderScratchAndType('zq2')
  eq(on.after.menuOpen, 0, '焦点去了草稿纸 ⇒ 菜单收起')
  ok(!on.mid.onThemeBtn, `草稿纸开出来之后焦点被拽回了「预览配色」按钮:${JSON.stringify(on.mid)}`)
  ok(on.mid.inScratch, `草稿纸开出来之后焦点不在草稿纸里:${JSON.stringify(on.mid)}`)
  ok(typeof on.after.taVal === 'string' && on.after.taVal.includes('zq2'), `打的字没进草稿纸:${JSON.stringify(on.after)}`)
  await closeScratch()

  // ── 对照:Esc 关菜单 ⇒ 回到按钮 ──
  await openMenuSettled()
  await page.keyboard.press('Escape')
  await until(async () => (await where()).menuOpen === 0, { label: 'Esc 收起菜单', timeout: 5_000 })
  const esc = await where()
  ok(esc.onThemeBtn, `Esc 关菜单后焦点没回到按钮:${JSON.stringify(esc)}`)
})

report()
await Promise.race([M.app.close(), sleep(5_000)])
process.exit(process.exitCode ?? 0)
