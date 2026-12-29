// 编辑键与真 Emacs 对跑:scripts/emacs-oracle/cases.mjs 的每条用例,在真 Chromium 的输入框和代码编辑器里
// 各按一遍,与 golden.json 比文字、光标、选区、杀死环。产品源码直接打包进一张空页面,不起整个应用。
//
//   node e2e/emacs-oracle-probe.mjs [--only=用例id前缀] [--surf=field|ed]   两侧分开跑各约 35 秒
//
// 看不到的:主进程那一跳(前缀键,⌃X 开头的由这里直接调命令)、mac 系统自己处理的键
// (⌃F ⌃B ⌃N ⌃P 在输入框里用 Selection.modify 顶替,那几条是桩)。
import { build } from 'esbuild'
import { writeFileSync, readFileSync } from 'fs'
import { join, resolve } from 'path'
import { _electron as electron } from 'playwright-core'
import { probeSandbox } from './probe-sandbox.mjs'
import { CASES } from '../scripts/emacs-oracle/cases.mjs'
import { EXEMPT } from '../scripts/emacs-oracle/exempt.mjs'

const root = resolve(import.meta.dirname, '..')
const oracle = join(root, 'scripts/emacs-oracle')
const arg = (k) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3)
const golden = new Map(JSON.parse(readFileSync(join(oracle, 'golden.json'), 'utf8')).map((g) => [g.id, g]))
const sbx = probeSandbox({ linkClaude: false, label: 'emacs-oracle' })

await build({
  entryPoints: [join(oracle, 'page.ts')],
  bundle: true,
  outfile: join(sbx.dir, 'page.js'),
  format: 'iife',
  logLevel: 'error',
  loader: { '.ttf': 'dataurl', '.css': 'css', '.svg': 'dataurl' },
  define: { 'import.meta.hot': 'undefined', 'process.env.NODE_ENV': '"production"' },
  nodePaths: [join(root, 'node_modules')],
  plugins: [
    {
      name: 'stub',
      setup(b) {
        b.onResolve({ filter: /(^|\/)ui-shared$/ }, () => ({ path: join(oracle, 'ui-shared-stub.ts') }))
        b.onResolve({ filter: /^\.\.\/monaco$/ }, () => ({ path: join(oracle, 'monaco-stub.ts') }))
        const dir = (p) => (a) => b.resolve(join(root, p, a.path.slice(3)), { kind: a.kind, resolveDir: root })
        b.onResolve({ filter: /^@r\// }, dir('src/renderer/src'))
        b.onResolve({ filter: /^@s\// }, dir('src/shared'))
      }
    }
  ]
})
writeFileSync(
  join(sbx.dir, 'page.html'),
  `<!doctype html><meta charset="utf-8"><link rel=stylesheet href=page.css>
<style>body{margin:0;font:14px/20px monospace} #host textarea{width:900px;height:300px;font:14px/20px monospace} #ed{width:900px;height:400px}</style>
<div id=host></div><div id=ed></div>
<script>window.MonacoEnvironment={getWorker(){return new Worker(URL.createObjectURL(new Blob([''],{type:'text/javascript'})))}};
window.__clip='';window.__leader=[];window.__passed=[];window.api={platform:'darwin',clipboard:{readText:async()=>window.__clip,writeText:(t)=>{window.__clip=t},readImage:async()=>null},shortcuts:{noteLocalCommand(){},onRepeat(){},onLeader(f){window.__leader.push(f);return()=>{}},setCapture(){}}};</script>
<script src=page.js></script>`
)
writeFileSync(join(sbx.dir, 'package.json'), JSON.stringify({ name: 'emacs-oracle', main: 'main.cjs' }))
// 不露窗口;userAgent 报 mac,键位才走 darwin 那一套
writeFileSync(
  join(sbx.dir, 'main.cjs'),
  `const { app, BrowserWindow, Menu } = require('electron')
Menu.setApplicationMenu(null)
app.whenReady().then(() => { const w = new BrowserWindow({ width: 1000, height: 800, show: false, webPreferences: { backgroundThrottling: false } })
  w.webContents.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36')
  w.loadFile(require('path').join(__dirname, 'page.html')) })
app.on('window-all-closed', () => app.quit())`
)

const app = await electron.launch({ args: ['--no-sandbox', sbx.dir], cwd: sbx.cwd, env: sbx.env })
const page = await app.firstWindow()
const pageErrors = []
page.on('pageerror', (e) => pageErrors.push((e.stack ?? e.message).slice(0, 900)))
await page.waitForFunction(() => !!window.R)
await page.evaluate(() => {
  const R = window.R
  R.configureKillRingUi(async () => window.__answer) // ⌥Z 在底栏问的那个字
  const native = {
    'forward-char': ['forward', 'character'],
    'backward-char': ['backward', 'character'],
    'next-line': ['forward', 'line'],
    'previous-line': ['backward', 'line'],
    'beginning-of-line': ['backward', 'paragraphboundary'],
    'end-of-line': ['forward', 'paragraphboundary']
  }
  // 清完参数要重新挂上:resetPrefixArg 连「下一记键就把上一条的数忘掉」那个监听一起摘了
  const reset = () => (R.resetKillRing(), R.resetPrefixArg(), R.startCommandArgs(), R.clearMessage(), (window.__clip = ''))
  window.addEventListener('keydown', (e) => R.shouldSwallowAltGlyph(e, R.kbRef.current) && e.preventDefault())
  window.newField = (text, at) => {
    reset()
    const host = document.getElementById('host')
    host.innerHTML = ''
    const t = document.createElement('textarea')
    host.append(t)
    t.value = text
    t.focus()
    t.setSelectionRange(at, at)
    window.__passed = []
    t.addEventListener('keydown', (e) => {
      if (R.consumeArgDigit(e)) return e.preventDefault()
      const cmd = R.emacsCommandFor(e, 'composer')
      if (cmd) {
        const done = R.runEmacsInField(cmd, t)
        e.preventDefault()
        if (!done && native[cmd]) getSelection().modify('move', ...native[cmd])
        else if (!done) window.__passed.push(cmd)
      } else if (R.runBrowserKey(e, t)) e.preventDefault()
      else if ((e.ctrlKey || e.altKey) && !/^(Alt|Control|Shift|Meta)$/.test(e.key)) {
        e.preventDefault()
        window.__passed.push('没绑 ' + e.key)
      }
    })
  }
  window.showField = () => {
    const t = document.querySelector('#host textarea')
    const [a, b] = [t.selectionStart, t.selectionEnd]
    const p = t.selectionDirection === 'backward' ? a : b
    return { out: t.value.slice(0, p) + '|' + t.value.slice(p), region: a === b ? null : t.value.slice(a, b), ring: [...R.ringSnapshot().entries], passed: window.__passed }
  }
  // js 用例只要认得出行尾注释(⌃E 的第二下要退到它前面),不必装整套语法
  R.monaco.languages.register({ id: 'js' })
  R.monaco.languages.setMonarchTokensProvider('js', { tokenizer: { root: [[/\/\/.*/, 'comment']] } })
  window.newEd = (text, at, mode) => {
    reset()
    window.__ea?.dispose()
    window.__ed?.dispose() // 模型晚几十条再销毁:Monaco 自己还有异步计算要读它,当场销毁会报「Model is disposed」
    for (const m of R.monaco.editor.getModels().slice(0, -40)) m.dispose()
    const host = document.getElementById('ed')
    host.innerHTML = ''
    const ed = R.monaco.editor.create(host, { model: R.monaco.editor.createModel(text, mode === 'js' || mode === 'c' ? 'js' : 'plaintext'), minimap: { enabled: false }, scrollBeyondLastLine: false, tabSize: 2, fontSize: 14, wordWrap: 'off' })
    window.__ed = ed
    window.__ea = R.attachEmacsKeys(ed)
    ed.setPosition(ed.getModel().getPositionAt(at))
    ed.focus()
  }
  window.showEd = () => {
    const ed = window.__ed
    const m = ed.getModel()
    const v = m.getValue()
    const p = m.getOffsetAt(ed.getPosition())
    const s = ed.getSelection()
    return { out: v.slice(0, p) + '|' + v.slice(p), region: s.isEmpty() ? null : m.getValueInRange(s), ring: [...R.ringSnapshot().entries], passed: [] }
  }
})

const NAMED = { SPC: 'Space', '/': 'Slash', '{': 'Shift+BracketLeft', '}': 'Shift+BracketRight', '<': 'Shift+Comma', '>': 'Shift+Period', DEL: 'Backspace', _: 'Shift+Minus', '%': 'Shift+Digit5', '^': 'Shift+Digit6', '\\': 'Backslash' }
const PREFIXED = { 'C-x': 'exchange-point-and-mark', h: 'mark-whole-buffer', 'C-o': 'delete-blank-lines', 'C-t': 'transpose-lines', 'C-u': 'upcase-region' }
// 「⌥M x a (」这种后面几格按的真键
const TYPED = { '%': 'Shift+Digit5', '&': 'Shift+Digit7', '(': 'Shift+Digit9', ')': 'Shift+Digit0', ':': 'Shift+Semicolon', ';': 'Semicolon', '{': 'Shift+BracketLeft', '}': 'Shift+BracketRight', '|': 'Shift+Backslash', _: 'Shift+Minus', ',': 'Comma', '.': 'Period', '=': 'Equal', '-': 'Minus', '[': 'BracketLeft', ']': 'BracketRight', '\\': 'Backslash', TAB: 'Tab', 'S-<left>': 'Shift+ArrowLeft', 'S-<right>': 'Shift+ArrowRight' }
const typed = (k) => TYPED[k] ?? PLAIN[k] ?? (/^[A-Z]$/.test(k) ? 'Shift+Key' + k : k)
const PLAIN = { DEL: 'Backspace', '<deletechar>': 'Delete', '<right>': 'ArrowRight', '<left>': 'ArrowLeft', '<up>': 'ArrowUp', '<down>': 'ArrowDown', RET: 'Enter', SPC: 'Space', TAB: 'Tab', ESC: 'Escape' }
async function press(keys, surf) {
  const ks = keys.split(' ')
  for (let i = 0; i < ks.length; i++) {
    const k = ks[i]
    // 前缀:后面几格由页面里替主进程站着的那段接(scripts/emacs-oracle/page.ts)。align-repeat 在底栏问的先备好
    if (k === 'M-m') {
      if (ks[i + 2] === 'a' && ks[i + 3] === 'r') await page.evaluate((re) => (window.__answer = re), ks.splice(i + 4, ks.indexOf('RET', i) - i - 3).slice(0, -1).join(' '))
      await page.evaluate(() => window.R.startPrefix())
      continue
    }
    if (k === 'M-z') await page.evaluate((ch) => (window.__answer = ch), ks[++i])
    if (k === 'C-x' && ks[i + 1] === 'SPC') {
      await page.keyboard.press('Control+Space') // 那边按列排序要矩形选择,这边普通选着就行
      i++
    } else if (k === 'C-x' && PREFIXED[ks[i + 1]]) {
      await page.evaluate((id) => window.R.runLocalCommandAtFocus(id, window.R.takeFullArg()), PREFIXED[ks[++i]])
    } else if (k === 'C-g' && surf === 'field' && ks[i - 1] !== 'C-q') {
      await page.evaluate(() => window.R.cancelArg() || window.R.clearTextMark(document.activeElement))
    } else if (k === 'M-_') {
      await page.keyboard.press('Control+Shift+Slash') // 他的重做键
    } else if (k.startsWith('C-M-')) {
      await page.keyboard.press('Control+Alt+' + (NAMED[k.slice(4)] ?? k.slice(4)))
    } else if (/^[CM]-/.test(k)) {
      const b = k.slice(2)
      await page.keyboard.press((k[0] === 'C' ? 'Control+' : 'Alt+') + (NAMED[b] ?? b))
    } else await page.keyboard.press(typed(k))
    await page.evaluate(() => new Promise((r) => setTimeout(r, 0)))
  }
}

const q = JSON.stringify
let bad = 0
for (const surf of ['field', 'ed'].filter((s) => !arg('surf') || arg('surf') === s)) {
  let same = 0
  let exempt = 0
  let ran = 0
  for (const c of CASES.filter((c) => !arg('only') || c.id.startsWith(arg('only')))) {
    const g = golden.get(c.id)
    if (!g) throw new Error(`golden.json 里没有 ${c.id} —— 先跑 scripts/emacs-oracle/run.sh`)
    ran++
    const at = c.text.indexOf('|')
    await page.evaluate(([s, t, a, m]) => (s === 'field' ? window.newField(t, a) : window.newEd(t, a, m)), [surf, c.text.slice(0, at) + c.text.slice(at + 1), at, c.mode])
    await press(c.keys, surf)
    const s = await page.evaluate((x) => (x === 'field' ? window.showField() : window.showEd()), surf)
    const want = { out: g.out, region: g.active ? g.region : null, ring: g.ring }
    const ok = q(want) === q({ out: s.out, region: s.region || null, ring: s.ring })
    const ex = EXEMPT[c.id]
    const exempted = ex && (ex[0] === 'both' || ex[0] === surf)
    if (ok && exempted) {
      bad++
      console.log(`  ❌ ${surf} ${c.id}:已经和 Emacs 一致,把它从 exempt.mjs 里删掉`)
    } else if (ok) same++
    else if (exempted) exempt++
    else {
      bad++
      const line = (r) => `${q(r.out)}${r.region ? ' 选中 ' + q(r.region) : ''} 环 ${q(r.ring)}`
      console.log(`  ❌ ${surf} ${c.id} [${c.keys}] ${q(c.text).slice(0, 80)}\n       Emacs  ${line(want)}\n       Selena ${line(s)}${s.passed.length ? ' 没处理:' + s.passed : ''}`)
    }
  }
  console.log(`${surf === 'field' ? '输入框' : '编辑器'}:一致 ${same} / 有意不同 ${exempt} / 共 ${ran}`)
}
for (const e of pageErrors) console.log('  ❌ 页面报错', e)
await app.close()
process.exit(bad || pageErrors.length ? 1 : 0)
