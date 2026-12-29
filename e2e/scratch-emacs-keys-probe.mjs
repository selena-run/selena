// 草稿纸照 Emacs 走的那几件事,真 Electron 里过一遍:
//   · ⌃X ⌃S 存完清空,⌃/ 拿得回来(连主进程那份、落盘的文件一起核);
//   · ⌥M b s 收起再打开,光标 / 滚动 / 半屏 / 撤销历史都是离开时的样子;露着但光标在外面时是过去;
//   · ⌃X 1 直接铺满、再按还原;TAB / ⇧TAB 缩进;
//   · 结果抽屉:⌃X o 进去,n p TAB ⌥W v q;⌃X 0 只收它;Esc 先收它;
//   · ⌃X ⌃E 算一行。**只有真 build 验得到**:打包那份 CSP 不许 `Function`,单测和 dev 里却都能跑。
//
// 键一律走 webContents.sendInputEvent(主进程的 before-input-event 先看),和人按的是同一条路。
// `macKeys: true`:光标族和 ⌃X 根只有 darwin 有默认键位。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/scratch-emacs-keys-probe.mjs
// mac 上要前台跑(SE8 看的是键盘归谁,窗口得真的激活):SELENA_E2E_FOREGROUND=1 node e2e/scratch-emacs-keys-probe.mjs

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { api, butlerPage, check, eq, group, has, launchApp, MAC_SELECTION, ok, report, shot, sleep, until } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('草稿纸照 Emacs 走')

const M = await launchApp({ macKeys: true, chromeArgs: MAC_SELECTION, seed: { ...defaultSeed() } })
const DELAY = 150
await api(M.page, (d) => localStorage.setItem('selena.leaderDelayMs', String(d)), DELAY)
await M.page.reload()
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(400)

const CODES = { Tab: 'Tab', Return: 'Enter', Escape: 'Escape', '/': 'Slash' }
const MODS = { C: 'control', M: 'alt', S: 'shift', s: 'meta' }
/** Emacs 写法的一串键:`C-x C-s`、`M-m b s`、`S-Tab`、`s-S-f`。`into` = 送进网址是它的那一页,不给就是主窗口。 */
async function keys(seq, into = '') {
  for (const chord of seq.split(' ')) {
    const parts = chord.split('-')
    const k = parts.pop()
    const code = CODES[k] ?? (/\d/.test(k) ? `Digit${k}` : `Key${k.toUpperCase()}`)
    const ev = { keyCode: k, code, modifiers: parts.map((m) => MODS[m]) }
    await M.app.evaluate(
      ({ BrowserWindow, webContents }, [e, url]) => {
        const wc = url ? webContents.getAllWebContents().find((w) => w.getURL() === url) : BrowserWindow.getAllWindows()[0].webContents
        wc.sendInputEvent({ type: 'keyDown', ...e })
        wc.sendInputEvent({ type: 'keyUp', ...e })
      },
      [ev, into]
    )
    await sleep(chord === 'M-m' || chord === 'C-x' ? DELAY + 150 : 120)
  }
  await sleep(250)
}

const TA = '.scratch__ta'
const pad = () =>
  api(M.page, () => {
    const ta = document.querySelector('.scratch__ta')
    const at = document.activeElement
    return {
      open: !!ta,
      text: ta?.value ?? null,
      sel: ta ? [ta.selectionStart, ta.selectionEnd] : null,
      top: ta?.scrollTop ?? null,
      in: at === ta,
      region: at?.closest('[data-focus-region]')?.getAttribute('data-focus-region') ?? '',
      half: ['is-left', 'is-right'].find((c) => document.querySelector(`.scratch.${c}`)) ?? 'full',
      drawer: !!document.querySelector('.scratch__resultdrawer'),
      row: at?.closest('.jtree__row')?.textContent ?? null
    }
  })
const echo = () => api(M.page, () => document.querySelector('.echobar__note')?.textContent ?? '')
const put = async (text, from, to = from) => {
  await M.page.locator(TA).fill(text)
  await api(
    M.page,
    ([a, b]) => {
      const el = document.querySelector('.scratch__ta')
      el.focus()
      el.setSelectionRange(a, b)
    },
    [from, to]
  )
}
/** 主进程手里那份。 */
const inMain = () => api(M.page, async () => (await window.api.scratch.get()).text)
const clip = () => api(M.page, () => window.api.clipboard.readText())

await keys('M-m b s')

await check('SE1', '★★ ⌃X ⌃S 存成文件、纸清空,⌃/ 一步拿回来,主进程那份也回来', async () => {
  const text = '一段笔记\n第二行'
  await put(text, 3)
  await until(async () => (await inMain()) === text, { label: '主进程收到这份字' })
  await keys('C-x C-s')
  await until(async () => (await pad()).text === '', { label: '纸清空' })
  const said = await echo()
  has(said, '存好了:')
  has(said, '拿回来')
  const cut = await api(M.page, () => {
    const el = document.querySelector('.echobar__note')
    return el.scrollWidth - el.clientWidth
  })
  ok(cut <= 1, `底栏那句要看得全,被截掉了 ${cut}px:${said}`)
  await shot(M.page, 'scratch-keys-saved')
  const dir = join(M.profile, 'Documents', 'selena-junk')
  const files = readdirSync(dir)
  eq(files.length, 1, '落盘的文件数')
  eq(readFileSync(join(dir, files[0]), 'utf8').trimEnd(), text, '文件里的字')
  await keys('C-/')
  const back = await pad()
  eq([back.text, back.sel, back.in], [text, [3, 3], true], '拿回来的字、光标')
  await until(async () => (await inMain()) === text, { label: '主进程那份也回来' })
})

await check('SE2', '★★ 半屏里收起再打开:光标、滚动、半屏、撤销历史都还在', async () => {
  await put(Array.from({ length: 200 }, (_, i) => `第 ${i} 行`).join('\n'), 900)
  await M.page.keyboard.type('XY')
  await keys('s-S-f')
  await api(M.page, () => (document.querySelector('.scratch__ta').scrollTop = 1200))
  await sleep(200)
  const before = await pad()
  ok(before.half !== 'full', '⌘⇧F 之后是半屏')
  await keys('M-m b s')
  eq((await pad()).open, false, '光标在里面:收起')
  await keys('M-m b s')
  await sleep(300)
  eq(await pad(), before, '再打开')
  await keys('C-/')
  ok(!(await pad()).text.includes('XY'), '收起之前打的字,打开之后照样撤得掉')
})

await check('SE3', '★ 半屏露着、光标在输入框里:⌥M b s 是过去,不是收起;⌃X 1 铺满再还原', async () => {
  const half = (await pad()).half
  await api(M.page, () => document.querySelector('[data-focus-region="composer"] textarea').focus())
  eq((await pad()).region, 'composer', '光标先到输入框')
  await keys('M-m b s')
  const p = await pad()
  eq([p.open, p.in], [true, true], '还开着,光标过去了')
  await keys('C-x 1')
  eq((await pad()).half, 'full', '⌃X 1')
  await keys('C-x 1')
  eq((await pad()).half, half, '再按一次')
  await keys('M-m w m')
  eq((await pad()).half, 'full', '⌥M w m')
})

await check('SE4', '★ TAB 对齐上一行、已对齐补两格;选着一段整段挪;⇧TAB 往回退;一步撤一下', async () => {
  await put('    foo\nbar', 9)
  await keys('Tab')
  let p = await pad()
  eq([p.text, p.in], ['    foo\n    bar', true], '和上一行对齐,焦点没走')
  await keys('Tab')
  eq((await pad()).text, '    foo\n      bar', '已对齐补两格')
  await keys('S-Tab')
  eq((await pad()).text, '    foo\n    bar', '⇧TAB')
  await put('a\nb\nc', 0, 3)
  await keys('Tab')
  p = await pad()
  eq([p.text, p.sel], ['  a\n  b\nc', [0, 7]], '整段')
  await keys('C-/')
  eq((await pad()).text, 'a\nb\nc', '一步撤回')
})

const openDrawer = async () => {
  await put('{"a":{"b":[1,2]},"n":"甲 乙"}', 0)
  await api(M.page, () => document.querySelector('.scratch__ta').select())
  await keys('s-k')
  await M.page.locator('.scratch__toolitem', { hasText: '可视化' }).click()
  await M.page.waitForSelector('.jtree__row')
}

await check('SE5', '★★ ⌃X o 进结果抽屉:n / TAB / ⌥W / v,再 ⌃X o 回正文;q 收起', async () => {
  await openDrawer()
  ok((await pad()).in, '摊开之后光标还在正文')
  await keys('C-x o')
  let p = await pad()
  eq([p.region, !!p.row], ['scratch-result', true], '落在抽屉的一行上')
  await keys('n')
  has((await pad()).row, 'a: ')
  await shot(M.page, 'scratch-keys-drawer')
  const rows = () => M.page.locator('.jtree__row').count()
  const all = await rows()
  await keys('Tab')
  eq(await rows(), all - 1, 'TAB 收起一段')
  await keys('Return')
  eq(await rows(), all, '⏎ 展开')
  await keys('n n')
  has((await pad()).row, 'n: ')
  await keys('M-w')
  eq(await clip(), '甲 乙', '⌥W 拿到的是值')
  await keys('v')
  p = await pad()
  eq([p.region, p.row], ['scratch-result', null], '换成图形,光标还在抽屉里')
  await keys('v')
  await keys('C-x o')
  p = await pad()
  eq([p.in, p.drawer], [true, true], '⌃X o 回正文')
  await keys('C-x o')
  await keys('q')
  p = await pad()
  eq([p.in, p.drawer, p.open], [true, false, true], 'q 收起抽屉,光标回正文')
})

await check('SE6', '★ ⌃X 0 和 ⌃X k 只收抽屉;光标在正文里时 Esc 先收抽屉,不收纸', async () => {
  for (const k of ['C-x 0', 'C-x k']) {
    await openDrawer()
    await keys('C-x o')
    await keys(k)
    const p = await pad()
    eq([p.open, p.drawer, p.in], [true, false, true], k)
  }
  await openDrawer()
  await keys('Escape')
  const p = await pad()
  eq([p.open, p.drawer], [true, false], 'Esc')
})

await check('SE7', '★★ ⌃X ⌃E:结果在底栏;⌃U 写上去、撤得回来;工具菜单里的「计算」也算得出', async () => {
  const csp = await api(
    M.page,
    () =>
      new Promise((r) =>
        setTimeout(() => {
          try {
            Function('return 1')()
            r('放行')
          } catch (e) {
            r(e.name)
          }
        })
      )
  )
  eq(csp, 'EvalError', '这份 build 不许求值 —— 算式得自己拆(这条变了,下面几条就没有分辨力)')
  await put('买菜\n3 * (4 + 5)\n完', 5)
  await keys('C-x C-e')
  eq(await echo(), '3 * (4 + 5) = 27')
  eq((await pad()).text, '买菜\n3 * (4 + 5)\n完', '不带 ⌃U 不改字')
  await keys('C-u C-x C-e')
  eq((await pad()).text, '买菜\n3 * (4 + 5) = 27\n完', '带 ⌃U')
  await keys('C-/')
  eq((await pad()).text, '买菜\n3 * (4 + 5)\n完', '撤回')
  await put('一共 3 份', 0)
  await keys('C-x C-e')
  has(await echo(), '认不出来')
  await put('2 ** 10', 0, 7)
  await keys('s-k')
  await M.page.locator('.scratch__toolitem', { hasText: '计算表达式' }).click()
  await until(async () => (await pad()).text === '1024', { label: '工具菜单里的计算' })
})

await check('SE8', '★ 光标停在纸上、人在助理面板里:⌥M b s 是回到纸上,不是收起', async () => {
  await put('甲', 1)
  await M.page.locator('.titlebar__butler-btn').click()
  const url = (await butlerPage(M.app)).url()
  await api(M.page, () => document.querySelector('.scratch__ta').focus())
  await keys('M-m b s', url)
  let p = await pad()
  eq([p.open, p.in], [true, true], '还开着,光标在纸上')
  const [main, butler] = await M.app.evaluate(
    ({ BrowserWindow, webContents }, u) => [
      BrowserWindow.getAllWindows()[0].webContents.isFocused(),
      webContents.getAllWebContents().find((w) => w.getURL() === u).isFocused()
    ],
    url
  )
  eq([main, butler], [true, false], '键盘归主窗口')
  await keys('M-m b s')
  p = await pad()
  eq(p.open, false, '在纸上再按一次才收')
})

await M.app.close()
process.exit(report() ? 0 : 1)
