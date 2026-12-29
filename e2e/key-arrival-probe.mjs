// 默认的键在他这台机器上到不到得了:逐个真按一遍,列出被输入法、系统或别的软件拿走的那些。
//
// 只出清单,**不判红绿**:一记键被谁占着是那台机器的事,改键还是改那边的设置由用户定。红的只有两种:
// 前提不成立(这扇窗收不到真键、输入法没在收字),那样的清单不能信;半路停下了,清单不全。
//
// 键从源码里现取:mac 默认键位、附加键、前缀根,加上前缀路径里带修饰键的那几段。发到一扇只记录按键的
// 空窗里:主进程的 before-input-event 记一份,页面的 keydown 记一份,然后全部吃掉,谁都不会被触发。
// 他当前的输入法下一遍,ABC 下一遍 —— 只在前一列没到的,多半就是输入法拿的。
//
// ⚠️ 空窗里得有一个框、焦点得在它上面。没有能打字的地方,macOS 就不把按键交给输入法,前一列会和 ABC
//    一模一样,看着像「输入法什么都没拿」。所以他用的是输入法的话,先真按 n、i 看它开没开始组字。
// ⚠️ 看不到的:键盘硬件那一层。F3 F4 真按下去默认是调度中心和聚焦,而这里发的是「按着 fn 的 F3」;
//    Karabiner 这类改键也在更下面。输入法「没拦、但自己也动了」的键(顺手切了中英文)这里算「到」。
// ⚠️ 他装的软件的全局快捷键会真的被触发一次。前台因此换了人就停下,并说刚按的是哪一记;
//    确认是它之后用 --skip 跳过它再跑。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/key-arrival-probe.mjs [--skip=ctrl+alt+a,alt+space]
// 在 Linux 上排练脚本本身:SELENA_E2E_REHEARSE=1 SELENA_E2E_XVFB=1 xvfb-run -a node e2e/key-arrival-probe.mjs

process.env.SELENA_E2E_FOREGROUND = '1'

import { buildSync } from 'esbuild'
import { check, eq, group, launchApp, macOnly, ok, report, skip, sleep } from './harness.mjs'
import { arrivalKeys, arrivalReport, landed, pretty } from './key-arrival-list.mjs'
import { ABC, openStage, REHEARSE } from './realkeys.mjs'
import { defaultSeed } from './seeds.mjs'

if (!REHEARSE) macOnly('量的是输入法、系统和别的软件拿走了哪些键,要发真 CGEvent —— Linux 上没有这层')

// ── 要按的键,从源码里现取 ────────────────────────────────────────────────────

const src = buildSync({
  stdin: {
    contents: `
      export { defaultKeybindings, keySignature } from './src/shared/store'
      export { KEYBIND_LABELS } from './src/shared/keybinds'
      export { DIRECT_ALIASES, PATH_ALIASES } from './src/shared/key-aliases'
      export { DEFAULT_LEADER_KEYS, LEADER_ROOTS } from './src/shared/leader'`,
    resolveDir: process.cwd()
  },
  bundle: true,
  format: 'esm',
  write: false,
  platform: 'neutral'
}).outputFiles[0].text
const S = await import('data:text/javascript;base64,' + Buffer.from(src).toString('base64'))

const skipped = new Set((process.argv.find((a) => a.startsWith('--skip='))?.slice(7) ?? '').split(',').filter(Boolean))
const keys = arrivalKeys({
  direct: S.defaultKeybindings('darwin'),
  aliases: S.DIRECT_ALIASES,
  roots: S.LEADER_ROOTS,
  paths: [...Object.values(S.DEFAULT_LEADER_KEYS), ...S.PATH_ALIASES.map((a) => a.path)],
  name: (id) => S.KEYBIND_LABELS[id] ?? id
}).filter((k) => !skipped.has(k.sig))

// ── 开场 ────────────────────────────────────────────────────────────────────

group(`${keys.length} 记默认键,到不到得了`)

const seen = { his: new Map(), abc: new Map() }
let hisName = ''
const cols = () => [...(hisName ? [{ name: hisName, seen: seen.his }] : []), { name: 'ABC', seen: seen.abc }]
/** 清单和 report 绑在一起:半路停下也得把量过的打出来。 */
const finish = () => {
  if (seen.his.size + seen.abc.size) {
    console.log(`\n\x1b[1m清单\x1b[0m\n${arrivalReport(keys, cols())}`)
    if (skipped.size) console.log(`\n按你说的跳过了:${[...skipped].map(pretty).join('  ')}`)
    console.log('\n看不到的:F3 F4 在键盘上默认要按着 fn;Karabiner 这类改键;输入法没拦、但自己也跟着动了的键。\n')
  }
  return report()
}
const stage = await openStage({ seconds: 170, cap: 390, report: finish })

const M = await launchApp({ seed: defaultSeed() })
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

const PAGE = `<!doctype html><meta charset="utf-8"><title>按键记录</title>
<style>body{margin:0;padding:40px;font:16px/1.6 -apple-system,sans-serif;background:#fff;color:#222}textarea{width:90%;height:80px;font:inherit}</style>
<p>正在逐个试按键,过一会儿自己关掉。请别碰键盘鼠标。</p><textarea id="box"></textarea>
<script>
  const got = []
  let started = 0
  addEventListener('compositionstart', () => started++, true)
  addEventListener('keydown', (e) => {
    if (/^(Meta|Control|Alt|Shift)/.test(e.code)) return
    const composing = e.isComposing || e.keyCode === 229
    got.push({ key: e.key, code: e.code, meta: e.metaKey, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, composing })
    if (!composing) e.preventDefault()
  }, true)
  const take = () => got.splice(0)
  const ready = () => { box.value = ''; box.focus(); return document.activeElement === box }
</script>`

// 开的是 Selena 自己进程里的一扇新窗:菜单栏还是 Selena 那条,菜单拿走的键才量得到。它的按键不进主窗口
// 那条路由,命令不会真的执行。先 `show: false` 建好,页面备齐了再亮出来。
const win = await M.app.evaluate(async ({ BrowserWindow }, html) => {
  const w = new BrowserWindow({ width: 640, height: 320, show: false, webPreferences: { sandbox: true } })
  await w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
  w.show()
  return w.id
}, PAGE)
const inPage = (js) => M.app.evaluate(({ BrowserWindow }, [id, s]) => BrowserWindow.fromId(id).webContents.executeJavaScript(s), [win, js])

let last = ''
const kb = await stage.keyboard(M, {
  win,
  stop: (why) =>
    stage.abort(
      last ? `${why}。刚按过的是 ${pretty(last)}:要么是它叫出了别的窗口,要么是你切走了。确定是它的话,加 --skip=${[...skipped, last].join(',')} 再跑` : why
    )
})

// ── 按一记,看它落在哪儿 ─────────────────────────────────────────────────────

const sigOf = (k) => k && S.keySignature({ ...k, ...(k.mods && { meta: k.mods.includes('meta'), ctrl: k.mods.includes('ctrl'), alt: k.mods.includes('alt'), shift: k.mods.includes('shift') }) })
const source = () => stage.source?.current() ?? ''

const once = async (sig) => {
  await kb.arrived()
  await inPage('take()')
  // 要的键里只有 ⌘W 归「按错窗口收不回来」那一类;到得了这儿的都已经过了闸。
  await kb.press(sig, { danger: sig === 'meta+w', wait: 0 })
  last = sig // 发出去了才算:没发成的话,抢走焦点的是上一记
  let main, page
  for (let i = 0; i < 12 && !(main && page); i++) {
    await sleep(40)
    main ??= (await kb.arrived())[0]
    page ??= (await inPage('take()'))[0]
  }
  return { main: sigOf(main), page: sigOf(page), composing: !!(page?.composing || main?.composing) }
}

/** 按一记并记下来。整记都没到就再按一次:真键偶尔会丢。它要是把输入法切走了、弹了浮窗,就不按第二次。 */
const probe = async (sig, id) => {
  let r = await once(sig)
  const side = async () => ({ source: source() === id ? '' : source(), lost: !(await kb.isKey()) && !REHEARSE })
  let after = await side()
  if (!r.main && !r.page && !after.source && !after.lost) {
    r = await once(sig)
    after = await side()
  }
  if (after.source) await use(id)
  if (r.composing) await inPage('box.blur(); ready()')
  return landed(sig, { ...r, ...after })
}

/** 换到这个输入法,焦点放回框里。 */
const use = async (id) => {
  if (source() !== id) {
    stage.source.select(id)
    await kb.refocus()
  }
  ok(await inPage('ready()'), '焦点放得进那个框')
}

// ── 先校准,再按 ─────────────────────────────────────────────────────────────

const from = stage.source?.from ?? '(排练)'
const isIme = from.includes('inputmethod')
if (from !== ABC) hisName = from.split('.').slice(-2).join('.')

let usable = false
await check('K1', '对照:没人用的 F16,主进程和页面都收得到', async () => {
  await use(REHEARSE ? '' : from)
  await kb.press('f16', { sure: true })
  await sleep(100)
  eq((await inPage('take()')).map((k) => k.code), ['F16'], '页面收到的')
  usable = true
})
if (!usable) await stage.abort('这扇窗收不到真键,没量成')

if (isIme) {
  await check('K2', '他当前的输入法在这个框里真的在收字(不然前一列等于没开输入法)', async () => {
    await kb.press('n')
    await kb.press('i')
    await sleep(200)
    const started = await inPage('started')
    for (let i = 0; i < 2; i++) await kb.press('backspace')
    await inPage('box.blur(); ready()')
    ok(started > 0, `按 n、i 没有开始组字 —— ${from} 多半停在英文状态。切到中文再跑;下面前一列这一趟不作数`)
  })
} else skip('K2', '他当前的输入法在这个框里真的在收字', REHEARSE ? '排练没有输入法' : `现在的输入源 ${from} 不是输入法`)

// 会叫出别的窗口的那几记两边都放最后:真停在那儿,别的已经量完了。
const rounds = hisName ? [['his', false], ['abc', false], ['abc', true], ['his', true]] : [['abc', false], ['abc', true]]
for (const [who, risky] of rounds) {
  const id = REHEARSE ? '' : who === 'his' ? from : ABC
  await use(id)
  for (const k of keys.filter((x) => x.risky === risky)) seen[who].set(k.sig, await probe(k.sig, id))
}
if (!hisName) console.log('  · 现在的输入源就是 ABC,只有一列。想看鼠须管那一列,先切过去再跑')

await stage.close()
process.exit(finish() ? 0 : 1)
