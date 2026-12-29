// 输入框里放了 mark 之后,⌃F/⌃B/⌃N/⌃P/⌃A/⌃E 拉得出选区(2026-11-22)—— 真 Electron 核对。
//
// 背景:这六条在 textarea 里原本**整条放行给浏览器**(mac 原生就有这组 emacs 键),而浏览器
// 不知道 text-mark.ts 里那个 mark,于是 ⌃⎵/⌃@ 之后按 ⌃F 只会收起选区挪一格。
// 修法是放了 mark 时改走 `Selection.modify('extend', …)`(point.ts 的 EXTEND_WHEN_MARKED)。
// 单测(point.test.ts)只验分发 —— jsdom 没有 Selection.modify,选区真实怎么动只能在这儿量。
//
// 被测的落点:草稿纸(`.scratch__ta`,scratch.tsx 里 emacsCommandFor + runEmacsInField)。
// 它和对话输入框 / minibuffer / helm 走同一个 runTextPointCommand,测一处即测那条共用路径。
//
// ⚠️ 按键分两路(e2e 记忆「探针里发键有两条路」):叫出草稿纸的 ⌥M b s 是**主进程** leader,
//    走 sendInputEvent;纸里的 ⌃⎵/⌃F 这些是渲染层 keydown,走 page.keyboard。
// ⚠️ `macKeys: true`:光标族只有 darwin 有默认键位,这台 Linux 不灌就全是"键没绑"的假红。
//    Linux 的 Chromium textarea 里 ⌃F/⌃N 原生什么都不做 —— 所以"没 mark 时放行"那条在这儿
//    只能验"没被我们吞掉、选区没被拉开",验不了 mac 原生的那一格移动。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/scratch-mark-extend-probe.mjs

import { launchApp, check, group, report, ok, eq, MAC_SELECTION } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('草稿纸 —— 放了 mark 之后 ⌃ 那半边拉选区')

const M = await launchApp({ macKeys: true, chromeArgs: MAC_SELECTION, seed: { ...defaultSeed() } })
const LEADER_DELAY = 150
await M.page.evaluate((d) => localStorage.setItem('selena.leaderDelayMs', String(d)), LEADER_DELAY)
await M.page.reload()
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

const send = (ev) =>
  M.app.evaluate(({ BrowserWindow }, e) => {
    BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e)
  }, ev)
async function openPad() {
  await send({ type: 'keyDown', keyCode: 'm', code: 'KeyM', modifiers: ['alt'] })
  await send({ type: 'keyUp', keyCode: 'm', code: 'KeyM', modifiers: ['alt'] })
  await M.page.waitForTimeout(LEADER_DELAY + 200)
  await send({ type: 'keyDown', keyCode: 'b', code: 'KeyB', modifiers: [] })
  await send({ type: 'keyUp', keyCode: 'b', code: 'KeyB', modifiers: [] })
  await M.page.waitForTimeout(200)
  await send({ type: 'keyDown', keyCode: 's', code: 'KeyS', modifiers: [] })
  await send({ type: 'keyUp', keyCode: 's', code: 'KeyS', modifiers: [] })
  await M.page.waitForSelector('.scratch__ta', { timeout: 10_000 })
  await M.page.waitForTimeout(200)
}

const ta = () => M.page.locator('.scratch__ta')
/** 换一段内容、把光标摆在 `at`、焦点给纸。 */
async function setPad(text, at) {
  await ta().fill(text)
  await M.page.evaluate((a) => {
    const el = document.querySelector('.scratch__ta')
    el.focus()
    el.setSelectionRange(a, a)
  }, at)
}
const sel = () =>
  M.page.evaluate(() => {
    const el = document.querySelector('.scratch__ta')
    return [el.selectionStart, el.selectionEnd, el.selectionDirection, document.activeElement === el]
  })
const press = (k) => M.page.keyboard.press(k)

await openPad()

await check('SM0', '纸开着、焦点在纸上', async () => {
  await setPad('hello world', 0)
  const s = await sel()
  ok(s[3], '焦点该在 .scratch__ta 上')
})

await check('SM1', '★ ⌃⎵ 之后 ⌃F 两下 = 选中两个字;⌃B 一下缩回一个', async () => {
  await setPad('hello world', 2)
  await press('Control+Space')
  await press('Control+f')
  await press('Control+f')
  const a = await sel()
  eq(a.slice(0, 2), [2, 4], '⌃F×2 后的选区')
  await press('Control+b')
  const b = await sel()
  eq(b.slice(0, 2), [2, 3], '⌃B 之后的选区')
})

await check('SM2', '★ ⌃@(⌃⇧2)放的 mark 同样认', async () => {
  await setPad('hello world', 6)
  await press('Control+Shift+Digit2')
  await press('Control+f')
  await press('Control+f')
  await press('Control+f')
  eq((await sel()).slice(0, 2), [6, 9], '⌃@ 后 ⌃F×3 的选区')
})

await check('SM3', '★ ⌃N 走视觉行(软换行):选区停在同一逻辑行里,不跳过 \\n', async () => {
  const long = Array.from({ length: 120 }, (_, i) => `w${i}`).join(' ') // 远超纸宽,必然软换行
  const text = long + '\nsecond'
  await setPad(text, 2)
  await press('Control+Space')
  await press('Control+n')
  const [s, e] = await sel()
  eq(s, 2, '锚点(mark)该留在 2')
  ok(e > 2 && e < long.length, `终点该落在第一逻辑行内部(视觉行),实际 ${e},逻辑行长 ${long.length}`)
  await press('Control+p')
  eq((await sel()).slice(0, 2), [2, 2], '⌃P 回到 mark —— 选区收成一点')
})

await check('SM4', '★ 连按 ⌃N 穿过短行,列不漂(目标列保住)', async () => {
  const L = 'abcdefghijklmnopqrst' // 20 字,不会软换行
  const text = `${L}\nxy\n${L}`
  await setPad(text, 10)
  await press('Control+Space')
  await press('Control+n') // 落到短行 "xy" 末尾
  await press('Control+n') // 应回到第 3 行第 10 列
  const [s, e, dir] = await sel()
  eq([s, e, dir], [10, 21 + 3 + 10, 'forward'], '两次 ⌃N 之后的选区(第 3 行第 10 列 = 34)')
})

await check('SM5', '★ ⌃E / ⌃A 走逻辑行(paragraphboundary)', async () => {
  const text = 'first line\nsecond line\nthird'
  await setPad(text, 14) // second 里的 'o' 前
  await press('Control+Space')
  await press('Control+e')
  eq((await sel()).slice(0, 3), [14, 22, 'forward'], '⌃E 拉到 second line 末尾')
  await press('Control+a')
  eq((await sel()).slice(0, 3), [11, 14, 'backward'], '⌃A 越过 mark 拉到 second line 行首(反向)')
})

await check('SM8', '★ ⌃N / ⌃P 一步跨过 mark:不会先在 mark 上停一下', async () => {
  // Mac 上浏览器自己的规矩是「选着一段按行走,越过另一头就停在那儿」,照它走得多按一下。
  const text = 'first\nsecond line\nthird'
  const go = async (...keys) => {
    await setPad(text, 9)
    await press('Control+Space')
    for (const k of keys) await press(k)
    return (await sel()).slice(0, 3)
  }
  eq(await go('Control+e', 'Control+p'), [5, 9, 'backward'], '⌃E 再 ⌃P:到上一行行尾')
  eq(await go('Control+a', 'Control+n'), [9, 18, 'forward'], '⌃A 再 ⌃N:到下一行行首')
  eq(await go('Control+n', 'Control+a', 'Control+p'), [6, 9, 'backward'], '⌃N ⌃A 再 ⌃P:到 mark 那一行的行首')
})

await check('SM9', '★ ⌃N 到短行、⌃P 正好回到 mark,再往下走列也没忘', async () => {
  const L = 'abcdefghijklmnopqrst'
  await setPad(`${L}\nxy\n${L}`, 8)
  await press('Control+Space')
  await press('Control+n')
  await press('Control+p')
  eq((await sel()).slice(0, 2), [8, 8], '⌃P 回到 mark')
  await press('Control+n')
  await press('Control+n')
  eq((await sel()).slice(0, 3), [8, 21 + 3 + 8, 'forward'], '再 ⌃N 两下:第 3 行还是第 8 列')
})

await check('SM6', '没放 mark 时不接管:⌃F 不会凭空拉出选区', async () => {
  await setPad('hello world', 3)
  await press('Control+f')
  const [s, e] = await sel()
  eq(s, e, `没 mark 时选区该是一点(实际 [${s},${e}])`)
})

await check('SM7', '取消 mark 后又不接管', async () => {
  await setPad('hello world', 3)
  await press('Control+Space')
  await press('Control+Space')
  await press('Control+f')
  const [s, e] = await sel()
  eq(s, e, `取消之后 ⌃F 不该拉选区(实际 [${s},${e}])`)
})

await M.app.close()
process.exit(report() ? 0 : 1)
