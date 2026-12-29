// 代码诊断:顶栏那一枚(`.projbar__diag`)+ 底部「诊断」tab(`.docktab--diag`)+ 详情面板
// (`.diagpanel`)—— 真 Electron 端到端验收。P3-c2-4,方案 设计文档 §18。
//
// 这支探针原来验的是 c2-3 那行状态字(`.docktabs__diag`,§17.7)。c2-4 把它拆了,换成「点 + 数」的
// 顶栏指示 + 一个真 tab + 一块列到每一条的面板;同一个文件、同一个 FAKE_SERVER,断言整个换掉。
//
// ## 为什么非要真 Electron 跑一趟
//
// 2026-10-23 在 marker 那一半踩过:渲染层 `CodeEditor` 的 `projectId` prop 是**可选**的,「代码」tab 里
// 那块主编辑器根本不传,于是 `docSync.open` 建的条目键是 `'\0path'`;而主进程推回来的是解析后的真 id
// (`'pA'`)。两边对不上,整条功能在真应用里一个字都不画,而单测全绿。`diag-status.ts` 的 `entriesForPush`
// 已经按通配规则修过 —— 这支探针去真应用里确认它真的生效,并且确认顶栏 / dock tab / 面板三处读的是同一份账。
//
// ## 分组(每组都带对照组,断言才有可能红)
//
//   G1  没有开着的文件 ⇒ 顶栏那一枚和 dock 上的「诊断」tab 都不存在(对照:开了文件之后两者都在)
//   G7  开着「诊断」tab 时把最后一份文件关掉 ⇒ dock 退回终端,不是一片空白
//   G2  已知夹具 ⇒ 顶栏的点和数(read data-kind + .diagdot__n + 点的算出色,两类颜色必须不同)
//   G6  tooltip 带口径声明
//   G3  点顶栏 ⇒ dock 打开、tab 选中、面板出现,面板条数 == 顶栏数字之和,逐文件对夹具真值
//   G4  点一条 ⇒ Monaco 光标真的挪到那一行(对照:换一条落点就不同)
//   G2b 提示类:info + hint 都算「提示」,顺序 error → warning → notice
//   C   各皮下的截图 + 点的真实像素 / 颜色(落到 `.selena-out/diag-c2-4/`)
//   G5  改文件 ⇒ 数跟着变;全清零 ⇒ 一枚 `ok` 点、没有数
//   D   DETAIL_CAP:100 / 500 / 2000 条下从「server 推」到「行画完」的耗时(轮换顺序、各三遍)
//
// ## FAKE_SERVER 的规矩(只看文本)
//
//   · 文本里有 SILENT                  ⇒ 一包都不推
//   · 每行含 BAD / WARN / NOTE / HINT  ⇒ 各一条 error / warning / information / hint(消息 `<词>@<行号>`)
//   · 一条都没有                       ⇒ 照样推一包 items: []
//   · 每次推送往 pushlog 追加一行 {t:epoch ms, uri, n} —— D 组拿它当「推」的时间戳(同机同钟)。
//
// ⚠️ 诊断是搭便车(决策 ㉓):只往已经活着的实例送。所以先按一次 ⌥. 把 server 拉起来。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/lsp-diag-status-probe.mjs

import { mkdirSync, writeFileSync, chmodSync, readFileSync } from 'fs'
import { execFileSync } from 'child_process'
import { join, resolve } from 'path'
import { check, closeOverlay, decodePng, eq, group, launchApp, ok, openSettings, report, sleep, until, clickPanelToggle, DOC_TOP } from './harness.mjs'
import { defaultSeed, projects, skinNamed } from './seeds.mjs'

group('LSP 诊断(顶栏一枚 + 「诊断」tab + 面板)—— 真 server + 真编辑器 + 真 DOM')

const P = projects()
const OUT = resolve(import.meta.dirname, '..', '.selena-out', 'diag-c2-4')
mkdirSync(OUT, { recursive: true })
const PUSHLOG = join(P.dirA, '..', 'pushlog.ndjson')
writeFileSync(PUSHLOG, '')

// ── 真 LSP server ────────────────────────────────────────────────────────────────────────
function serverMain() {
  'use strict'
  const fs = require('fs')
  const LOG = '__PUSHLOG__'
  const docs = new Map()
  let buf = Buffer.alloc(0)
  const MARK = [
    ['BAD', 1, 'E001'],
    ['WARN', 2, 'W001'],
    ['NOTE', 3, 'N001'],
    ['HINT', 4, 'H001']
  ]

  function send(msg) {
    const body = Buffer.from(JSON.stringify(msg), 'utf8')
    process.stdout.write('Content-Length: ' + body.length + '\r\n\r\n')
    process.stdout.write(body)
  }

  function publish(uri) {
    const text = docs.get(uri)
    if (text === undefined) return
    if (text.indexOf('SILENT') >= 0) return // 永远不吭声
    const lines = text.split('\n')
    const items = []
    for (let i = 0; i < lines.length; i++) {
      for (const m of MARK) {
        const at = lines[i].indexOf(m[0])
        if (at < 0) continue
        items.push({
          range: { start: { line: i, character: at }, end: { line: i, character: at + m[0].length } },
          severity: m[1],
          code: m[2],
          source: 'wave',
          message: m[0] + '@' + (i + 1)
        })
      }
    }
    try {
      fs.appendFileSync(LOG, JSON.stringify({ t: Date.now(), uri: uri, n: items.length }) + '\n')
    } catch {
      /* 日志写不进去不影响推送 */
    }
    send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: uri, diagnostics: items } })
  }

  function onMessage(msg) {
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { textDocumentSync: 1, definitionProvider: true } } })
      return
    }
    if (msg.method === 'textDocument/didOpen') {
      docs.set(msg.params.textDocument.uri, msg.params.textDocument.text)
      publish(msg.params.textDocument.uri)
      return
    }
    if (msg.method === 'textDocument/didChange') {
      docs.set(msg.params.textDocument.uri, msg.params.contentChanges[0].text)
      publish(msg.params.textDocument.uri)
      return
    }
    if (msg.method === 'shutdown') {
      send({ jsonrpc: '2.0', id: msg.id, result: null })
      return
    }
    if (msg.method === 'exit') process.exit(0)
    if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: null })
  }

  process.stdin.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk])
    for (;;) {
      const sep = buf.indexOf('\r\n\r\n')
      if (sep < 0) return
      const header = buf.slice(0, sep).toString('utf8')
      const m = /Content-Length:\s*(\d+)/i.exec(header)
      if (!m) {
        buf = buf.slice(sep + 4)
        continue
      }
      const len = Number(m[1])
      if (buf.length < sep + 4 + len) return
      const body = buf.slice(sep + 4, sep + 4 + len).toString('utf8')
      buf = buf.slice(sep + 4 + len)
      try {
        onMessage(JSON.parse(body))
      } catch {
        /* 坏帧忽略 */
      }
    }
  })
}
const FAKE_SERVER =
  '#!/usr/bin/env node\n(' + serverMain.toString().replace("'__PUSHLOG__'", JSON.stringify(PUSHLOG)) + ')()\n'

// ── 项目夹具 ──────────────────────────────────────────────────────────────────────────────
writeFileSync(join(P.dirA, 'wave.root'), '')
mkdirSync(join(P.dirA, '.selena'), { recursive: true })
mkdirSync(join(P.dirA, 'node_modules', '.bin'), { recursive: true })
writeFileSync(
  join(P.dirA, '.selena', 'lsp.json'),
  JSON.stringify({
    servers: [
      {
        id: 'wave',
        name: 'Wave',
        languages: ['wave'],
        fileMatch: ['.wave'],
        rootMarkers: ['wave.root'],
        command: { argv: ['wave-lsp'] }
      }
    ]
  })
)
const bin = join(P.dirA, 'node_modules', '.bin', 'wave-lsp')
writeFileSync(bin, FAKE_SERVER)
chmodSync(bin, 0o755)

const manyText = (n) => Array.from({ length: n }, (_, i) => `WARN row ${i + 1}`).join('\n') + '\n'
/** 每份夹具的真值写在这儿 —— 屏幕 / 面板该有几条不从屏幕上读,从这儿算(truthRows)。 */
const FIX = {
  'silent.wave': 'SILENT\nok two\n',
  // 2 个 error(第 2、4 行)+ 1 个 warning(第 5 行)。
  'bad.wave': 'ok one\nBAD two\nok three\nBAD four\nWARN five\n',
  // 1 个 error,在第 3 行第 4 列(前面 3 个空格 —— 好让「列」不是恒为 1)。
  'bad2.wave': 'ok one\nok two\n   BAD three\n',
  // 1 error + 1 warning + 1 information + 1 hint(后两个都算「提示」)。
  'mixed.wave': 'BAD m1\nWARN m2\nNOTE m3\nHINT m4\nok five\n',
  'clean.wave': 'ok one\nok two\n',
  'hello.swift': 'print("hi")\n',
  'plain.zzz': 'nothing claims this\n',
  'many100.wave': manyText(100),
  'many500.wave': manyText(500),
  'many2000.wave': manyText(2000)
}
for (const [name, text] of Object.entries(FIX)) writeFileSync(join(P.dirA, name), text)

// 让 `.projbar__status`(git 状态那一枚)出现 —— 好验「诊断那一枚紧跟在它后面」。只提交 wave.root,
// 其余全是未跟踪 ⇒ 状态条有东西可画。
try {
  const git = (...a) => execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@e2e.local', ...a], { cwd: P.dirA, stdio: 'ignore' })
  git('init', '-q', '-b', 'main')
  git('add', 'wave.root')
  git('commit', '-q', '-m', 'init')
} catch (e) {
  console.log(`  [准备] git init 失败(${e.message}),G1 的「紧跟 git 状态」那条会读到 statusExists=false`)
}

// ── 夹具真值(逐条)─────────────────────────────────────────────────────────────────────
const MARKS = [
  ['BAD', 'error', 'E001'],
  ['WARN', 'warning', 'W001'],
  ['NOTE', 'info', 'N001'],
  ['HINT', 'hint', 'H001']
]
/** 按 FAKE_SERVER 的规矩(只看文本)算出面板里该有的每一行,已按行:列排好。 */
function truthRows(text) {
  if (text.includes('SILENT')) return []
  const rows = []
  text.split('\n').forEach((l, i) => {
    for (const [w, sev, code] of MARKS) {
      const at = l.indexOf(w)
      if (at >= 0) rows.push({ line: i + 1, col: at + 1, pos: `${i + 1}:${at + 1}`, msg: `${w}@${i + 1}`, src: `wave(${code})`, sev })
    }
  })
  return rows.sort((a, b) => a.line - b.line || a.col - b.col)
}
const KIND_OF = { error: 'error', warning: 'warning', info: 'notice', hint: 'notice' }
/** 一组行 → 顶栏该读出的串,如 `error:3 warning:1`(0 的类不画;全 0 = `ok`)。 */
function barTruth(rowSets) {
  const c = { error: 0, warning: 0, notice: 0 }
  for (const rows of rowSets) for (const r of rows) c[KIND_OF[r.sev]]++
  const s = ['error', 'warning', 'notice'].filter((k) => c[k]).map((k) => `${k}:${c[k]}`)
  return s.length ? s.join(' ') : 'ok'
}
const rowsLite = (rows) => rows.map((r) => ({ pos: r.pos, msg: r.msg, src: r.src, sev: r.sev }))
/** 磁盘夹具之外,探针自己改过的 buffer 内容(没存盘)—— 真值得跟着 buffer 走。 */
const BUF = { ...FIX }

const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'projects.json': {
      ...P.registry,
      projects: P.registry.projects.map((p) => (p.id === 'pA' ? { ...p, lsp: { enabled: true, servers: { wave: true } } } : p)),
      currentProjectId: 'pA'
    },
    'selena-state.json': { version: 1, tabs: [], activeTabId: null }
  }
})
const { app, page } = M
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

// ── 小工具 ────────────────────────────────────────────────────────────────────────────────
const send = (ev) =>
  app.evaluate(({ BrowserWindow }, e) => {
    BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e)
  }, ev)
async function pressAltPeriod() {
  await send({ type: 'keyDown', keyCode: '.', code: 'Period', modifiers: ['alt'] })
  await send({ type: 'keyUp', keyCode: '.', code: 'Period', modifiers: ['alt'] })
}
const MAIN_ED = '.editor[data-project="pA"] .editor__monaco'
const mainPath = () => page.locator(MAIN_ED).first().getAttribute('data-doc-path').catch(() => null)
const echoText = async () => {
  const n = await page.locator('.echobar__note').count()
  return n ? await page.locator('.echobar__note').textContent() : null
}

/** 顶栏那一枚的真实 DOM 读数。 */
const readBar = () =>
  page.evaluate(() => {
    const btns = [...document.querySelectorAll('.projbar__diag')]
    const status = document.querySelector('.projbar__status')
    const b = btns[0]
    if (!b) return { n: 0, statusExists: !!status }
    const dots = [...b.querySelectorAll('.diagdots > .diagdot')].map((d) => {
      const pip = d.querySelector('.diagdot__pip')
      const cs = getComputedStyle(pip)
      const nEl = d.querySelector('.diagdot__n')
      const r = pip.getBoundingClientRect()
      return {
        kind: d.getAttribute('data-kind'),
        n: nEl ? nEl.textContent : null,
        color: cs.color,
        bg: cs.backgroundColor,
        shadow: cs.boxShadow,
        w: r.width,
        h: r.height
      }
    })
    return {
      n: btns.length,
      title: b.getAttribute('title'),
      aria: b.getAttribute('aria-label'),
      dots,
      statusExists: !!status,
      afterStatus: !!document.querySelector('.projbar__status + .projbar__diag')
    }
  })
const dotStr = (dots) => (dots ?? []).map((d) => d.kind + (d.n !== null ? ':' + d.n : '')).join(' ')
const barStr = (b) => (b.n ? dotStr(b.dots) : '(无)')

/** dock 这一侧的读数。 */
const readDock = () =>
  page.evaluate(() => {
    const tab = document.querySelector('.docktab--diag')
    const dock = document.querySelector('.termdock')
    const r = dock?.getBoundingClientRect()
    const panel = document.querySelector('.diagpanel')
    const pr = panel?.getBoundingClientRect()
    const termTab = [...document.querySelectorAll('.docktabs > .docktab')].find((e) => e.textContent.trim() === '终端')
    const xterm = document.querySelector('.termdock .xterm, .termdock .termpanel')
    const xr = xterm?.getBoundingClientRect()
    return {
      tab: !!tab,
      tabActive: tab ? tab.classList.contains('is-active') : null,
      tabSel: tab ? tab.getAttribute('aria-selected') : null,
      tabTitle: tab ? tab.getAttribute('title') : null,
      tabDots: tab ? [...tab.querySelectorAll('.diagdot')].map((d) => d.getAttribute('data-kind') + (d.querySelector('.diagdot__n') ? ':' + d.querySelector('.diagdot__n').textContent : '')).join(' ') : null,
      tabLabel: tab ? tab.querySelector('.docktab__label')?.textContent : null,
      order: [...document.querySelectorAll('.docktabs > .docktab')].map((e) => (e.querySelector('.docktab__label')?.textContent || e.textContent).trim().slice(0, 8)),
      oldStatusSpan: document.querySelectorAll('.docktabs__diag').length,
      dockExists: !!dock,
      dockHidden: dock ? dock.classList.contains('termdock--hidden') : null,
      dockVisible: !!r && r.width > 0 && r.height > 0,
      panel: !!panel,
      panelVisible: !!pr && pr.width > 0 && pr.height > 0,
      termTabActive: termTab ? termTab.classList.contains('is-active') : null,
      termVisible: !!xr && xr.width > 0 && xr.height > 0
    }
  })

/** 面板的读数:每份文件一节,节里每一行。 */
const readPanel = () =>
  page.evaluate(() =>
    [...document.querySelectorAll('.diagpanel__file')].map((s) => ({
      path: s.querySelector('.diagpanel__path')?.textContent,
      expanded: s.querySelector('.diagpanel__head')?.getAttribute('aria-expanded') ?? null,
      say: s.querySelector('.diagpanel__say')?.textContent ?? null,
      dots: [...s.querySelectorAll('.diagpanel__head .diagdot')].map((d) => d.getAttribute('data-kind') + (d.querySelector('.diagdot__n') ? ':' + d.querySelector('.diagdot__n').textContent : '')).join(' '),
      rows: [...s.querySelectorAll('.diagpanel__item')].map((b) => ({
        pos: b.querySelector('.diagpanel__pos').textContent,
        msg: b.querySelector('.diagpanel__msg').textContent,
        src: b.querySelector('.diagpanel__src').textContent,
        sev: b.querySelector('.diagdot')?.getAttribute('aria-label')
      })),
      more: s.querySelector('.diagpanel__more')?.textContent ?? null
    }))
  )
const panelRowCount = (files) => files.reduce((s, f) => s + f.rows.length, 0)
const barSum = (b) => (b.dots ?? []).reduce((s, d) => s + (d.n === null ? 0 : Number(d.n)), 0)

async function barUntil(pred, label, timeout = 12_000) {
  let last = null
  try {
    await until(async () => pred((last = await readBar())), { label, timeout, interval: 150 })
  } catch (e) {
    throw new Error(`${e.message}\n    最后一次读数:${last ? barStr(last) : 'null'}`, { cause: e })
  }
  return last
}

/** 「代码」tab 里的 Monaco 光标行 —— margin 里 `.active-line-number` 的文本。按文件路径定位那一块编辑器。 */
const cursorLine = (path) =>
  page.evaluate((p) => {
    const ed = document.querySelector(`.editor__monaco[data-doc-path="${p}"]`)
    const el = ed?.querySelector('.line-numbers.active-line-number')
    return el ? Number(el.textContent) : null
  }, path)
/** 光标的列(1 起):光标竖线相对行首的 x / 等宽字的字宽。 */
const cursorCol = (path) =>
  page.evaluate((p) => {
    const ed = document.querySelector(`.editor__monaco[data-doc-path="${p}"]`)
    const cur = ed?.querySelector('.cursors-layer .cursor')
    const line = ed?.querySelector('.view-lines .view-line')
    if (!cur || !line) return null
    const span = line.querySelector('span')
    const rg = document.createRange()
    rg.selectNodeContents(span)
    const txt = (span.textContent || '').length
    const cw = rg.getBoundingClientRect().width / txt
    return Math.round((cur.getBoundingClientRect().left - line.getBoundingClientRect().left) / cw) + 1
  }, path)

async function showCodeTab() {
  if (!(await page.locator('.pane--preview .tab--code.is-active').count())) await page.locator('.pane--preview .tab--code').first().click()
  await page.waitForSelector('.pane--preview .tab--code.is-active', { timeout: 10_000 })
  await page.waitForSelector('.ftree__row', { timeout: 10_000 })
}

/** 点文件树 → 等主编辑器换成它 → 钉光标到第 1 行行首。 */
async function openFile(name) {
  await showCodeTab()
  await page.click(`.ftree__row:has-text("${name}")`)
  const discard = page.locator('.editor__guard[aria-label="未保存的改动"] button:has-text("不保存")')
  await discard.waitFor({ timeout: 1_200 }).catch(() => {})
  if (await discard.count()) await discard.click()
  await until(async () => (await mainPath()) === name, { label: `主编辑器换成 ${name}`, timeout: 10_000 })
  await page.waitForSelector(`${MAIN_ED} .monaco-editor`, { timeout: 15_000 })
  await sleep(800)
  await page.locator(`${MAIN_ED} .view-line`).first().click()
  await page.keyboard.press(DOC_TOP)
  BUF[name] = FIX[name] // 重开 = 丢掉没存的改动(自动保存是关着的)
}
/** 右键 →「在新标签页中打开」:单独摊成右侧标签(这份文件和主编辑器里那份是**两块**编辑器)。 */
async function openAsTab(name) {
  await showCodeTab()
  await page.locator('.ftree__row', { hasText: name }).first().click({ button: 'right' })
  await page.getByText('在新标签页中打开', { exact: true }).click()
  await page.waitForSelector(`.editor__monaco[data-doc-path="${name}"]`, { timeout: 15_000 })
  await sleep(600)
}
const SELECT_TO_END = process.platform === 'darwin' ? 'Meta+Shift+ArrowDown' : 'Control+Shift+End'
/** 在主编辑器里整份换成 text(Selena 的 Ctrl+A 是行首,所以从文首圈到文末)。 */
async function replaceMain(name, text) {
  await page.locator(`${MAIN_ED} .view-line`).first().click()
  await page.keyboard.press(DOC_TOP)
  await page.keyboard.press(SELECT_TO_END)
  await page.keyboard.type(text)
  BUF[name] = text
}

const toggleDock = () => clickPanelToggle(page, '底部终端')
async function dockShown() {
  return (await readDock()).dockVisible
}
async function setDock(open) {
  if ((await dockShown()) === open) return
  await toggleDock()
  await until(async () => (await dockShown()) === open, { label: `dock ${open ? '展开' : '收起'}`, timeout: 8_000 })
}

// ── 颜色小工具(sRGB → Lab → ΔE76 / CIEDE2000)────────────────────────────────────────
const parseRgb = (s) => {
  const m = String(s).match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0]
  return [m[0], m[1], m[2], m.length > 3 ? m[3] : 1]
}
const lin = (c) => ((c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
function toLab([r, g, b]) {
  const R = lin(r),
    G = lin(g),
    B = lin(b)
  const x = (0.4124564 * R + 0.3575761 * G + 0.1804375 * B) / 0.95047
  const y = 0.2126729 * R + 0.7151522 * G + 0.072175 * B
  const z = (0.0193339 * R + 0.119192 * G + 0.9503041 * B) / 1.08883
  const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : ((24389 / 27) * t + 16) / 116)
  const fx = f(x),
    fy = f(y),
    fz = f(z)
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)]
}
const de76 = (a, b) => Math.hypot(...toLab(a).map((v, i) => v - toLab(b)[i]))
function de00(c1, c2) {
  const [L1, a1, b1] = toLab(c1),
    [L2, a2, b2] = toLab(c2)
  const rad = Math.PI / 180,
    deg = 180 / Math.PI
  const C1 = Math.hypot(a1, b1),
    C2 = Math.hypot(a2, b2),
    Cm = (C1 + C2) / 2
  const G = 0.5 * (1 - Math.sqrt(Cm ** 7 / (Cm ** 7 + 25 ** 7)))
  const a1p = (1 + G) * a1,
    a2p = (1 + G) * a2
  const C1p = Math.hypot(a1p, b1),
    C2p = Math.hypot(a2p, b2)
  const h1p = (Math.atan2(b1, a1p) * deg + 360) % 360,
    h2p = (Math.atan2(b2, a2p) * deg + 360) % 360
  const dLp = L2 - L1,
    dCp = C2p - C1p
  let dhp = 0
  if (C1p * C2p !== 0) {
    dhp = h2p - h1p
    if (dhp > 180) dhp -= 360
    else if (dhp < -180) dhp += 360
  }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin((dhp * rad) / 2)
  const Lpm = (L1 + L2) / 2,
    Cpm = (C1p + C2p) / 2
  let hpm
  if (C1p * C2p === 0) hpm = h1p + h2p
  else if (Math.abs(h1p - h2p) <= 180) hpm = (h1p + h2p) / 2
  else hpm = (h1p + h2p + (h1p + h2p < 360 ? 360 : -360)) / 2
  const T = 1 - 0.17 * Math.cos((hpm - 30) * rad) + 0.24 * Math.cos(2 * hpm * rad) + 0.32 * Math.cos((3 * hpm + 6) * rad) - 0.2 * Math.cos((4 * hpm - 63) * rad)
  const dTheta = 30 * Math.exp(-(((hpm - 275) / 25) ** 2))
  const Rc = 2 * Math.sqrt(Cpm ** 7 / (Cpm ** 7 + 25 ** 7))
  const Sl = 1 + (0.015 * (Lpm - 50) ** 2) / Math.sqrt(20 + (Lpm - 50) ** 2)
  const Sc = 1 + 0.045 * Cpm,
    Sh = 1 + 0.015 * Cpm * T
  const Rt = -Math.sin(2 * dTheta * rad) * Rc
  return Math.sqrt((dLp / Sl) ** 2 + (dCp / Sc) ** 2 + (dHp / Sh) ** 2 + Rt * (dCp / Sc) * (dHp / Sh))
}
const hex = ([r, g, b]) => '#' + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')

// ═════════════════════════════════════════════════════════════════════════════
// 起手:关自动保存(否则 G5 敲进去的字会落盘污染夹具)、打开「代码」tab
// ═════════════════════════════════════════════════════════════════════════════
{
  await openSettings(page, '编辑器')
  const cb = page.locator('label:has-text("自动保存(推荐开启)") input[type="checkbox"]')
  await cb.waitFor({ timeout: 5_000 })
  if (await cb.isChecked()) await cb.click()
  eq(await cb.isChecked(), false, '前置:自动保存关着')
  await closeOverlay(page)
}
await clickPanelToggle(page, '展开预览')
await page.waitForSelector('.pane--preview .tab--code.is-active', { timeout: 10_000 })
await page.waitForSelector('.ftree__row', { timeout: 15_000 })
await page.waitForSelector('.projbar__status', { timeout: 10_000 }).catch(() => {})

// ═════════════════════════════════════════════════════════════════════════════
// G1 —— 没有开着的文件 ⇒ 两处都不存在
// ═════════════════════════════════════════════════════════════════════════════
await check('G1a', '★ 一份文件都没开:顶栏没有 .projbar__diag、没有 .docktab--diag、旧的 .docktabs__diag 也没有', async () => {
  const bar = await readBar()
  const dock = await readDock()
  console.log(`  [G1a 读数] 顶栏=${barStr(bar)} 条存在 .projbar__status=${bar.statusExists} · dock 存在=${dock.dockExists} 诊断tab=${dock.tab} 旧状态字=${dock.oldStatusSpan}`)
  ok(await page.locator('.projbar').count(), '前置:.projbar 本身在(否则"不存在"证明不了什么)')
  ok(bar.statusExists, '前置:git 状态那一枚(.projbar__status)在 —— 后面好验"紧跟其后"')
  eq(bar.n, 0, '.projbar__diag 个数')
  eq(dock.tab, false, '.docktab--diag')
  eq(dock.oldStatusSpan, 0, '旧的 .docktabs__diag 已删')
})

await check('G1b', '终端面板挂出来之后(没文件):「诊断」tab 仍然不存在;收起面板', async () => {
  await toggleDock()
  await page.waitForSelector('.termdock:not(.termdock--hidden)', { timeout: 10_000 })
  const dock = await readDock()
  console.log(`  [G1b 读数] dock 可见=${dock.dockVisible} tab 序=${JSON.stringify(dock.order)} 诊断tab=${dock.tab}`)
  eq(dock.tab, false, '.docktab--diag(没文件)')
  eq(dock.panel, false, '.diagpanel(没文件)')
  await setDock(false)
  eq((await readDock()).dockHidden, true, '收起后 .termdock--hidden')
})

// ═════════════════════════════════════════════════════════════════════════════
// G7 —— 「诊断」tab 开着时把最后一份文件关掉 ⇒ 退回终端。同时当 G1 的对照:开了一份文件两处就都出现。
//   (server 此刻还没被拉起来 ⇒ 这份文件是 wait 档,但它是「已知处境」,该有一枚点。)
// ═════════════════════════════════════════════════════════════════════════════
await check('G1c', '★ 对照:单独摊开一份 silent.wave(只开它)⇒ 顶栏那一枚和 dock 的「诊断」tab 都出现', async () => {
  await openAsTab('silent.wave')
  const bar = await barUntil((b) => b.n === 1, '顶栏出现')
  const dock = await readDock()
  console.log(`  [G1c 读数] 顶栏=${barStr(bar)} · dock tab=${dock.tab} 序=${JSON.stringify(dock.order)}`)
  eq(dotStr(bar.dots), 'wait', 'server 还没起、文件被认领 ⇒ 一枚 wait(空心圈),没有数')
  eq(bar.dots[0].n, null, 'wait 档不带数')
  eq(dock.tab, true, '.docktab--diag 出现了(对照组)')
  eq(dock.dotsEq ?? dock.tabDots, 'wait', 'dock tab 上的点和顶栏同一个')
})

await check('G7', '★★ 点顶栏打开「诊断」tab,再把唯一开着的文件关掉 ⇒ 指示和 tab 都消失,dock 退回终端(不是一片空白)', async () => {
  eq((await readDock()).panel, false, '前置:面板还没出现(dock 收着)')
  await page.click('.projbar__diag')
  await until(async () => (await readDock()).panel, { label: '面板出现', timeout: 8_000 })
  const before = await readDock()
  console.log(`  [G7 读数·关之前] tabActive=${before.tabActive} panel=${before.panel} termTabActive=${before.termTabActive}`)
  eq(before.tabActive, true, '前置:诊断 tab 是选中的')
  await page.locator('.pane--preview .tab:has-text("silent.wave") .tab__close').click()
  await until(async () => (await readBar()).n === 0, { label: '顶栏那一枚消失', timeout: 8_000 })
  await sleep(300)
  const after = await readDock()
  console.log(`  [G7 读数·关之后] tab=${after.tab} panel=${after.panel} termTabActive=${after.termTabActive} termVisible=${after.termVisible} dockVisible=${after.dockVisible} 序=${JSON.stringify(after.order)}`)
  eq(after.tab, false, '.docktab--diag 消失')
  eq(after.panel, false, '.diagpanel 消失')
  eq(after.dockVisible, true, 'dock 还开着')
  ok(after.termVisible, 'dock 里有一块看得见的终端面板(宽高非零),不是空白')
  // tab 条此刻可能整条都不画(只有终端、没命令、没诊断 ⇒ 判据为假)—— 那是已有行为;画了就必须是终端选中。
  if (after.order.length) eq(after.termTabActive, true, '终端 tab 选中')
  await setDock(false)
})

// ═════════════════════════════════════════════════════════════════════════════
// 观察:无语言服务 / 没启用的后缀 —— 照 spec 它们是「已知处境」,各一枚无数的点。
// ═════════════════════════════════════════════════════════════════════════════
await check('G1d', '(观察+断言)没有 server 认领的后缀:.zzz ⇒ 一枚 off 点、无数;.swift(没表态)⇒ 一枚 wait 点', async () => {
  await openFile('plain.zzz')
  const z = await barUntil((b) => b.n === 1, '.zzz 的指示出现')
  console.log(`  [G1d 读数] .zzz ⇒ ${barStr(z)} · title=${JSON.stringify(z.title)}`)
  eq(dotStr(z.dots), 'off', '.zzz')
  await openFile('hello.swift')
  const s = await barUntil((b) => b.n === 1 && b.dots[0].kind !== 'off', '.swift 的指示出现')
  console.log(`  [G1d 读数] .swift ⇒ ${barStr(s)}`)
  eq(dotStr(s.dots), 'wait', '.swift')
})

// 拉起 server(搭便车:只往活着的实例送)。silent.wave 它永远不吭声,正好当"拉起"用。
await check('BOOT', '把 server 拉起来(在 silent.wave 上按 ⌥.),silent.wave 此刻仍是 wait 点(不会自己变成"没有问题")', async () => {
  await openFile('silent.wave')
  ok((await echoText()) === null, '前置:回显区没有话')
  await pressAltPeriod()
  await until(async () => (await echoText()) !== null, { label: '⌥. 走完一个来回', timeout: 15_000 })
  await sleep(1_500)
  const bar = await readBar()
  console.log(`  [BOOT 读数] ⌥. 回显=「${await echoText()}」 顶栏=${barStr(bar)}`)
  eq(dotStr(bar.dots), 'wait', 'server 活着但对这份从不推 ⇒ 仍是 wait')
})

// ═════════════════════════════════════════════════════════════════════════════
// G2 —— 已知夹具的点和数:主编辑器 bad.wave(2 BAD + 1 WARN)+ 右侧标签 bad2.wave(1 BAD)
// ═════════════════════════════════════════════════════════════════════════════
let barG2 = null
await check('G2', '★★ bad.wave + bad2.wave:顶栏 error=3、warning=1(读 data-kind、数字、点的算出色),且两类颜色不同、紧跟 git 状态', async () => {
  await openFile('bad.wave')
  await barUntil((b) => dotStr(b.dots) === 'error:2 warning:1', 'bad.wave 单独时是 error:2 warning:1')
  await openAsTab('bad2.wave')
  const want = barTruth([truthRows(BUF['bad.wave']), truthRows(BUF['bad2.wave'])])
  barG2 = await barUntil((b) => dotStr(b.dots) === want, `顶栏变成「${want}」`)
  console.log(`  [G2 读数] 顶栏 ${barStr(barG2)} · 夹具真值 ${want}`)
  for (const d of barG2.dots) console.log(`      ${d.kind.padEnd(8)} n=${d.n} color=${d.color} bg=${d.bg} pip=${d.w}x${d.h}`)
  eq(dotStr(barG2.dots), 'error:3 warning:1', '数字(夹具:bad.wave 2 + bad2.wave 1 = 3 个 error;1 个 warning)')
  eq(barG2.dots.map((d) => d.kind).join(','), 'error,warning', 'DOM 顺序 error → warning')
  ok(barG2.dots[0].color !== barG2.dots[1].color, `两类点的 color 不同 —— error=${barG2.dots[0].color} warning=${barG2.dots[1].color}`)
  ok(barG2.dots.every((d) => d.w >= 6 && d.h >= 6), `点有尺寸 —— ${barG2.dots.map((d) => d.w + 'x' + d.h)}`)
  ok(barG2.afterStatus, '.projbar__diag 紧跟在 .projbar__status 后面(兄弟选择器 `.projbar__status + .projbar__diag`)')
  ok(/代码诊断:3 个错误,1 个警告/.test(barG2.aria), `aria-label 说人话 —— ${barG2.aria}`)
})

await check('G6', '★ tooltip:顶栏那一枚和 dock tab 的 title 都带口径声明「只统计此刻开着的文件 —— 没打开过的文件不会被分析。」', async () => {
  const NOTE = '只统计此刻开着的文件 —— 没打开过的文件不会被分析。'
  const bar = await readBar()
  const dock = await readDock()
  console.log(`  [G6 读数] 顶栏 title=${JSON.stringify(bar.title)}\n            dock  title=${JSON.stringify(dock.tabTitle)}`)
  ok(bar.title.includes(NOTE), '顶栏 title 含口径声明')
  ok(dock.tabTitle?.includes(NOTE), 'dock tab title 含口径声明')
  ok(bar.title.includes('2 份开着的文件') && bar.title.includes('bad.wave:2 个错误 · 1 个警告') && bar.title.includes('bad2.wave:1 个错误'), 'title 逐份列出每份文件的结论')
  // 对照:口径声明不该出现在一个没有 title 的元素上 —— 随手拿"文件"那一行比一下
  ok(!(await page.locator('.diagpanel').count()), '(对照)面板还没挂出来,口径声明是 tooltip 里的而不是面板里的字')
})

// ═════════════════════════════════════════════════════════════════════════════
// G3 —— 点顶栏 ⇒ 打开 dock、选中诊断 tab、面板出现;条数对账
// ═════════════════════════════════════════════════════════════════════════════
await check('G3', '★★ dock 收着时没有面板;点顶栏 ⇒ dock 展开、诊断 tab 选中、面板条数 == 顶栏数字之和,逐文件对夹具真值', async () => {
  await setDock(false)
  const pre = await readDock()
  console.log(`  [G3 读数·点之前] dockHidden=${pre.dockHidden} panel=${pre.panel} tab=${pre.tab}`)
  eq(pre.dockHidden, true, '前置:dock 是收着的')
  eq(pre.panel, false, '对照:点之前 .diagpanel 不存在')
  await page.click('.projbar__diag')
  await until(async () => (await readDock()).panelVisible, { label: '面板出现且可见', timeout: 8_000 })
  const dock = await readDock()
  const bar = await readBar()
  const files = await readPanel()
  console.log(`  [G3 读数·点之后] dock 可见=${dock.dockVisible} 诊断tab active=${dock.tabActive} aria-selected=${dock.tabSel} 序=${JSON.stringify(dock.order)} tab点=${dock.tabDots}`)
  console.log(`  [G3 读数] 面板:${JSON.stringify(files.map((f) => [f.path, f.expanded, f.dots, f.rows.length]))} 顶栏=${barStr(bar)}`)
  eq(dock.dockVisible, true, 'dock 展开')
  eq(dock.tabActive, true, 'tab 有 is-active')
  eq(dock.tabSel, 'true', 'aria-selected')
  eq(dock.order.slice(0, 2).join(','), '终端,诊断', '诊断 tab 紧跟在「终端」后面')
  eq(dock.tabLabel, '诊断', 'tab 文案')
  eq(dock.tabDots, dotStr(bar.dots), 'dock tab 上的点数 == 顶栏上的(同一个组件)')
  eq(files.map((f) => f.path).join(','), 'bad.wave,bad2.wave', '每份开着的文件一节,按路径排')
  ok(files.every((f) => f.expanded === 'true'), `默认全展开 —— ${files.map((f) => f.expanded)}`)
  eq(panelRowCount(files), barSum(bar), '★ 不变式:面板里的行数 == 顶栏数字之和')
  for (const f of files) {
    const truth = rowsLite(truthRows(BUF[f.path]))
    eq(JSON.stringify(f.rows), JSON.stringify(truth), `${f.path} 的行(pos / 消息 / 来源 / 严重度)逐条对夹具真值`)
    eq(f.dots, barTruth([truthRows(BUF[f.path])]), `${f.path} 那一行文件头上的点数`)
  }
})

await check('G3b', '面板只在「诊断」tab 选中时挂:点「终端」⇒ .diagpanel 消失(对照),点回「诊断」⇒ 回来;文件头可折叠', async () => {
  await page.locator('.docktabs > .docktab', { hasText: '终端' }).click()
  await until(async () => !(await readDock()).panel, { label: '面板卸载', timeout: 5_000 })
  const t = await readDock()
  console.log(`  [G3b 读数] 选终端:panel=${t.panel} termTabActive=${t.termTabActive} diagTabActive=${t.tabActive} termVisible=${t.termVisible}`)
  eq(t.tabActive, false, '诊断 tab 不再选中')
  eq(t.termTabActive, true, '终端 tab 选中')
  await page.click('.docktab--diag')
  await until(async () => (await readDock()).panel, { label: '面板回来', timeout: 5_000 })
  // 折叠:点 bad.wave 的文件头
  const rowsAll = (await readPanel()).reduce((s, f) => s + f.rows.length, 0)
  await page.locator('.diagpanel__head', { hasText: 'bad.wave' }).first().click()
  const f1 = await readPanel()
  console.log(`  [G3b 读数] 折叠 bad.wave 后:${JSON.stringify(f1.map((f) => [f.path, f.expanded, f.rows.length]))}(折叠前共 ${rowsAll} 行)`)
  eq(f1[0].expanded, 'false', 'bad.wave aria-expanded=false')
  eq(f1[0].rows.length, 0, 'bad.wave 的行收起')
  eq(f1[1].rows.length, 1, '对照:bad2.wave 的行还在')
  eq(barSum(await readBar()), 4, '顶栏数字不随折叠变(它数的是诊断,不是可见行)')
  await page.locator('.diagpanel__head', { hasText: 'bad.wave' }).first().click()
  eq(panelRowCount(await readPanel()), rowsAll, '再点一下展开,行数回到折叠前')
})

// ═════════════════════════════════════════════════════════════════════════════
// G4 —— 点一条 ⇒ Monaco 光标真的挪到那一行
//   起点:右侧标签(bad2.wave)正显示着,它是最后有过焦点的那块编辑器。
// ═════════════════════════════════════════════════════════════════════════════
await check('G4a', '★★ 点 bad2.wave 的那一条(最后聚焦的就是这块编辑器)⇒ 就地 reveal:光标 1 → 第 3 行第 4 列,不换文件', async () => {
  await page.locator(`.editor__monaco[data-doc-path="bad2.wave"] .view-line`).first().click()
  await page.keyboard.press(DOC_TOP)
  const l0 = await cursorLine('bad2.wave')
  const c0 = await cursorCol('bad2.wave')
  console.log(`  [G4a 读数] 点之前 光标 行=${l0} 列=${c0}`)
  eq(l0, 1, '前置:光标在第 1 行(对照起点)')
  const filesBefore = (await readPanel()).map((f) => f.path).join(',')
  await page.locator('.diagpanel__item', { hasText: 'BAD@3' }).click()
  await until(async () => (await cursorLine('bad2.wave')) === 3, { label: 'bad2 光标到第 3 行', timeout: 5_000 }).catch(() => {})
  const l1 = await cursorLine('bad2.wave')
  const c1 = await cursorCol('bad2.wave')
  const filesAfter = (await readPanel()).map((f) => f.path).join(',')
  console.log(`  [G4a 读数] 点之后 光标 行=${l1} 列=${c1} · 面板文件 ${filesBefore} → ${filesAfter}`)
  eq(l1, 3, '光标行')
  eq(c1, 4, '光标列(BAD 前有 3 个空格 ⇒ 第 4 列)')
  eq(filesAfter, filesBefore, '就地 reveal 没有换文件(面板里还是这两份)')
})

await check('G4b', '★★ 点另一份文件(bad.wave,不是最后聚焦的)的 4:1 ⇒ 主编辑器出来、光标落在第 4 行;再点 2:1、5:1 ⇒ 各落各的行(对照)', async () => {
  const seq = [4, 2, 5]
  for (const ln of seq) {
    const before = await cursorLine('bad.wave')
    await page.locator('.diagpanel__item', { hasText: `BAD@${ln}` }).or(page.locator('.diagpanel__item', { hasText: `WARN@${ln}` })).first().click()
    await until(async () => (await cursorLine('bad.wave')) === ln, { label: `bad.wave 光标到第 ${ln} 行`, timeout: 6_000 }).catch(() => {})
    const after = await cursorLine('bad.wave')
    const visible = await page.evaluate(() => {
      const r = document.querySelector('.editor__monaco[data-doc-path="bad.wave"]')?.getBoundingClientRect()
      return !!r && r.width > 0
    })
    console.log(`  [G4b 读数] 点 ${ln}:1 前 光标行=${before} → 后=${after} · bad.wave 编辑器可见=${visible}`)
    eq(after, ln, `点 ${ln}:1 后光标行`)
    ok(before !== after || ln === seq[0], '落点和上一次不同(对照:换一条 ⇒ 光标换一行)')
    ok(visible, 'bad.wave 那块编辑器此刻看得见(光标挪过去了,人也看得见)')
  }
  const files = (await readPanel()).map((f) => f.path)
  console.log(`  [G4b 观察] 切到「代码」tab 后,右侧 bad2.wave 标签被卸载 ⇒ 面板现在列的文件:${JSON.stringify(files)}`)
})

// ═════════════════════════════════════════════════════════════════════════════
// G2b —— 提示类:information + hint 都算「提示」;顺序 error → warning → notice
// ═════════════════════════════════════════════════════════════════════════════
await check('G2b', '★★ mixed.wave(1 BAD + 1 WARN + 1 NOTE + 1 HINT):顶栏 error:1 warning:1 notice:2(info + hint 合并),三类颜色两两不同,面板 4 行', async () => {
  await openFile('mixed.wave')
  const want = barTruth([truthRows(BUF['mixed.wave'])])
  const bar = await barUntil((b) => dotStr(b.dots) === want, `顶栏变成「${want}」`)
  console.log(`  [G2b 读数] ${barStr(bar)}`)
  for (const d of bar.dots) console.log(`      ${d.kind.padEnd(8)} n=${d.n} color=${d.color}`)
  eq(dotStr(bar.dots), 'error:1 warning:1 notice:2', '顶栏')
  eq(bar.dots.map((d) => d.kind).join(','), 'error,warning,notice', 'DOM 顺序')
  eq(new Set(bar.dots.map((d) => d.color)).size, 3, '三类点的 color 两两不同')
  await setDock(true)
  if (!(await readDock()).panel) await page.click('.docktab--diag')
  await until(async () => (await readDock()).panel, { label: '面板', timeout: 6_000 })
  const files = await readPanel()
  console.log(`  [G2b 读数] 面板=${JSON.stringify(files.map((f) => [f.path, f.rows.map((r) => r.sev + '@' + r.pos)]))}`)
  eq(files.map((f) => f.path).join(','), 'mixed.wave', '只剩 mixed.wave(bad / bad2 都不在开着的编辑器里了)')
  eq(files[0].rows.map((r) => r.sev).join(','), 'error,warning,info,hint', '面板里的严重度顺序(按行)')
  eq(panelRowCount(files), barSum(bar), '不变式:行数 == 顶栏数字之和')
  eq(JSON.stringify(files[0].rows), JSON.stringify(rowsLite(truthRows(BUF['mixed.wave']))), '逐条对夹具真值')
})

// ═════════════════════════════════════════════════════════════════════════════
// C —— 各皮截图 + 点的真实像素 / 颜色
// ═════════════════════════════════════════════════════════════════════════════
const HOVER = [] // 悬停反馈(信息项)
const COLOR_TABLE = [] // { skin, theme, kind, color, bgPx, centerPx, de00bg, de76bg, area, rect }
const PAIRS = []

/** 在 `.diagpanel` 里临时挂四个 `ok/bad/off/wait` 点(这几档在真数据里一时凑不齐),量完摘掉。 */
async function mountSyntheticDots() {
  await page.evaluate(() => {
    const host = document.querySelector('.diagpanel')
    const w = document.createElement('div')
    w.id = '__synthdots'
    w.style.cssText = 'display:flex;gap:18px;padding:8px 14px;'
    for (const k of ['ok', 'bad', 'off', 'wait']) {
      const s = document.createElement('span')
      s.className = `diagdot diagdot--${k}`
      s.setAttribute('data-synth', k)
      s.innerHTML = '<i class="diagdot__pip"></i>'
      w.appendChild(s)
    }
    host.appendChild(w)
  })
}
const unmountSyntheticDots = () => page.evaluate(() => document.getElementById('__synthdots')?.remove())

/** 取一批点(选择器 → 每个点的 rect + 算出色),再对每个点截一块带边的图、读中心像素与背景像素。 */
async function measureDots(where, sel) {
  const list = await page.evaluate((sel) => {
    return [...document.querySelectorAll(sel)].map((pip) => {
      const cs = getComputedStyle(pip)
      const r = pip.getBoundingClientRect()
      const holder = pip.closest('[data-kind],[data-synth],.diagdot')
      const kind = holder?.getAttribute('data-kind') || holder?.getAttribute('data-synth') || [...holder.classList].find((c) => c.startsWith('diagdot--'))?.slice(9)
      return { kind, x: r.x, y: r.y, w: r.width, h: r.height, color: cs.color, bg: cs.backgroundColor, shadow: cs.boxShadow, opacity: cs.opacity, radius: cs.borderRadius }
    })
  }, sel)
  const out = []
  for (const d of list) {
    const pad = 5
    const clip = { x: Math.max(0, Math.floor(d.x) - pad), y: Math.max(0, Math.floor(d.y) - pad), width: Math.ceil(d.w) + 2 * pad + 1, height: Math.ceil(d.h) + 2 * pad + 1 }
    const img = decodePng(await page.screenshot({ clip }))
    // 截图按设备像素出,Retina 上一格是两个像素
    const k = img.width / clip.width
    const cx = Math.round((d.x + d.w / 2 - clip.x) * k)
    const cy = Math.round((d.y + d.h / 2 - clip.y) * k)
    const center = img.px(cx, cy).slice(0, 3)
    const bgPx = img.px(0, cy).slice(0, 3)
    const want = parseRgb(d.color).slice(0, 3)
    let area = 0
    for (let yy = 0; yy < img.height; yy++) for (let xx = 0; xx < img.width; xx++) if (de00(img.px(xx, yy).slice(0, 3), want) < 6) area++
    area = Math.round(area / (k * k)) // 换回 CSS 像素,门槛才是同一个数
    out.push({ where, ...d, center, bgPx, want, de00bg: de00(center, bgPx), de76bg: de76(center, bgPx), area, imgW: img.width })
  }
  return out
}

async function setSkin(skinName, skinId) {
  await openSettings(page, '外观')
  await page.locator('[aria-label="风格包"] button', { hasText: skinName }).first().click()
  await sleep(400)
  eq(await page.evaluate(() => document.documentElement.dataset.skin), skinId, `设置里切到 ${skinId}`)
  await closeOverlay(page)
  await sleep(400)
}
const setTheme = (t) => page.evaluate((t) => { document.documentElement.dataset.theme = t; window.dispatchEvent(new Event('selena:themechange')) }, t)

async function ensureDiagDock() {
  const bar = await readBar()
  if (bar.n === 0) throw new Error('指示不在了')
  await setDock(true)
  if (!(await readDock()).panel) await page.click('.docktab--diag')
  await until(async () => (await readDock()).panel, { label: '面板', timeout: 6_000 })
}

// 倒影(零描边、同色相三档)是最容易把点画没的皮;没装就只验 Selena。
const DIAG_SKINS = [['Selena', 'selena'], ...['倒影'].map((n) => [n, skinNamed(n)]).filter(([, id]) => id)]
for (const [skinName, skinId] of DIAG_SKINS) {
  await check(`C-${skinId}`, `★ ${skinId} 皮:顶栏 + dock 面板截图;error / warning / notice 的点用真实像素量(不吃 --bw),三类两两可分`, async () => {
    // 软断言:先把两档主题的读数全收齐再一起报,免得第一条红就丢掉后面的数据。
    const fails = []
    const soft = (cond, msg) => {
      if (!cond) fails.push(msg)
    }
    if (skinId !== 'selena') await setSkin(skinName, skinId)
    else eq(await page.evaluate(() => document.documentElement.dataset.skin), 'selena', '起点就是 selena')
    for (const theme of ['light', 'dark']) {
      await setTheme(theme)
      await sleep(500)
      await ensureDiagDock()
      const barDots = await readBar()
      eq(dotStr(barDots.dots), 'error:1 warning:1 notice:2', `${skinId}/${theme}:场景还在(顶栏读数)`)
      await page.locator('.projbar').screenshot({ path: join(OUT, `${skinId}-${theme}-projbar.png`) })
      await page.locator('.termdock').screenshot({ path: join(OUT, `${skinId}-${theme}-termdock.png`) })
      await page.locator('.projbar__diag').screenshot({ path: join(OUT, `${skinId}-${theme}-projbar-diag-only.png`) })
      for (const sel of ['.projbar__diag', '.projbar__status']) {
        // 悬停有没有**看得见的**反馈。截图逐像素比这条路走不通(实测:连 :hover 已命中、1px 边从透明变成实色的
        // selena 皮下也读到 0 个变化像素 ⇒ 量具本身分辨不了悬停),所以改读算出样式:按钮和它所有后代的
        // 字色 / 底色 / 边色(仅当边宽>0)/ 阴影,闲置 vs 悬停,数有几项变了。`.projbar__status` 当对照 ——
        // 方案说顶栏这一枚「语汇照抄」它,两者的悬停反馈该是同一档。
        const btn = page.locator(sel).first()
        const snap = () =>
          btn.evaluate((e) => {
            const out = { hover: e.matches(':hover'), cues: {} }
            for (const el of [e, ...e.querySelectorAll('*')]) {
              const cs = getComputedStyle(el)
              const key = el === e ? 'btn' : el.className || el.tagName
              out.cues[key + '#' + [...e.querySelectorAll('*')].indexOf(el)] = [cs.color, cs.backgroundColor, parseFloat(cs.borderTopWidth) > 0 ? cs.borderTopColor : '-', cs.boxShadow].join('|')
            }
            return out
          })
        await page.mouse.move(3, 3)
        await sleep(200)
        const s0 = await snap()
        await btn.hover()
        await sleep(400)
        const s1 = await snap()
        await page.mouse.move(3, 3)
        const diff = Object.keys(s0.cues).filter((k) => s0.cues[k] !== s1.cues[k])
        HOVER.push({ skin: skinId, theme, sel, hoverMatched: s1.hover, idleMatched: s0.hover, nChanged: diff.length, changed: diff.map((k) => k.split('#')[0]) })
      }
      const tb = await measureDots('顶栏', '.projbar__diag .diagdot__pip')
      const row = await measureDots('面板行', '.diagpanel__item .diagdot__pip')
      await mountSyntheticDots()
      const syn = await measureDots('合成', '#__synthdots .diagdot__pip')
      await unmountSyntheticDots()
      const byKind = Object.fromEntries(tb.map((d) => [d.kind, d]))
      const firstOfKind = row.filter((r, i, a) => a.findIndex((x) => x.kind === r.kind) === i)
      for (const d of [...tb, ...firstOfKind, ...syn]) {
        COLOR_TABLE.push({ skin: skinId, theme, where: d.where, kind: d.kind, color: hex(parseRgb(d.color)), center: hex(d.center), bg: hex(d.bgPx), de00bg: d.de00bg, de76bg: d.de76bg, area: d.area, size: `${d.w}x${d.h}`, shadow: d.shadow, radius: d.radius })
      }
      // ① 真的画出来了:中心像素 ≈ 算出色,且有面积(不是只有 DOM 在)。off 带透明度、wait 是空心圈,不在此列。
      for (const d of [...tb, ...syn.filter((s) => s.kind === 'ok' || s.kind === 'bad')]) {
        const near = de00(d.center, d.want)
        soft(near < 8, `${skinId}/${theme} ${d.where}·${d.kind}:中心像素 ${hex(d.center)} 偏离算出色 ${hex(d.want)}(ΔE00=${near.toFixed(1)})`)
        soft(d.area >= 20, `${skinId}/${theme} ${d.where}·${d.kind}:与算出色同色的像素只有 ${d.area} 个(7x7 圆应约 38)`)
      }
      // ② 点对背景可见
      for (const d of tb) soft(d.de00bg >= 10, `${skinId}/${theme} 顶栏·${d.kind}:点对背景 ΔE00=${d.de00bg.toFixed(1)} < 10`)
      // ③ 三类两两可分
      const ek = ['error', 'warning', 'notice']
      for (let i = 0; i < 3; i++)
        for (let j = i + 1; j < 3; j++) {
          const a = byKind[ek[i]],
            b = byKind[ek[j]]
          const d00 = de00(a.center, b.center),
            d76 = de76(a.center, b.center)
          PAIRS.push({ skin: skinId, theme, pair: `${ek[i]}~${ek[j]}`, d00, d76 })
          soft(d00 >= 10, `${skinId}/${theme} ${ek[i]} vs ${ek[j]}:ΔE00=${d00.toFixed(1)} ΔE76=${d76.toFixed(1)} < 10,不够可分`)
        }
      // ④ 面板行里的点和顶栏同类同色
      for (const r of row) {
        const t = byKind[r.kind]
        soft(!t || de00(r.center, t.center) <= 3, `${skinId}/${theme} 面板行点 ${r.kind} ${hex(r.center)} ≠ 顶栏 ${t && hex(t.center)}`)
      }
    }
    ok(fails.length === 0, `\n      ` + fails.join('\n      '))
  })
}
await setTheme('light')
await setSkin('Selena', 'selena')
console.log('\n  [C 颜色表] 点的算出色 / 截图中心像素 / 背景像素 / ΔE00(对背景)/ 同色像素数 / 尺寸')
for (const r of COLOR_TABLE) console.log(`   ${r.skin.padEnd(8)} ${r.theme.padEnd(5)} ${r.where.padEnd(4)} ${String(r.kind).padEnd(8)} 算出=${r.color} 像素=${r.center} 背景=${r.bg} ΔE00bg=${r.de00bg.toFixed(1).padStart(5)} 面积=${String(r.area).padStart(3)} ${r.size} shadow=${r.shadow === 'none' ? '-' : r.shadow.slice(0, 40)}`)
console.log('\n  [C 两两 ΔE] error/warning/notice(顶栏点中心像素)')
for (const p of PAIRS) console.log(`   ${p.skin.padEnd(8)} ${p.theme.padEnd(5)} ${p.pair.padEnd(16)} ΔE00=${p.d00.toFixed(1).padStart(5)}  ΔE76=${p.d76.toFixed(1).padStart(5)}`)
console.log('\n  [C 悬停] 鼠标放上去:按钮及其后代的算出样式(字色/底色/边色(边宽>0)/阴影)有几项变了')
for (const h of HOVER) console.log(`   ${h.skin.padEnd(8)} ${h.theme.padEnd(5)} ${h.sel.padEnd(17)} 变了 ${h.nChanged} 项 ${JSON.stringify(h.changed)} :hover命中=${h.hoverMatched}(闲置时=${h.idleMatched})`)
writeFileSync(join(OUT, 'colors.json'), JSON.stringify({ COLOR_TABLE, PAIRS, HOVER }, null, 1))

// 回到有场景的状态(换皮后编辑器还在,但保险起见)
await openFile('mixed.wave')
await barUntil((b) => dotStr(b.dots) === 'error:1 warning:1 notice:2', '场景回到 mixed')
await setDock(true)

// ═════════════════════════════════════════════════════════════════════════════
// G5 —— 改文件 ⇒ 数跟着变;全清零 ⇒ 一枚 ok 点、没有数
// ═════════════════════════════════════════════════════════════════════════════
await check('G5a', '★★ 把 mixed.wave 里的 BAD 行去掉:顶栏 error 那一枚消失(warning:1 notice:2),面板 3 行(对照:改前 4 行)', async () => {
  const before = panelRowCount(await readPanel())
  const next = 'WARN m2\nNOTE m3\nHINT m4\nok five\n'
  // 只按键、不敲字:敲 `\n` 会在补全浮窗开着时把回车当成「采纳建议」。删掉第一行 = Ctrl+Home、Shift+↓、Delete。
  await page.locator(`${MAIN_ED} .view-line`).first().click()
  await page.keyboard.press(DOC_TOP)
  await page.keyboard.press('Shift+ArrowDown')
  await page.keyboard.press('Delete')
  BUF['mixed.wave'] = next
  const want = barTruth([truthRows(next)])
  const bar = await barUntil((b) => dotStr(b.dots) === want, `顶栏变成「${want}」`, 12_000)
  await until(async () => panelRowCount(await readPanel()) === 3, { label: '面板 3 行', timeout: 6_000 })
  const files = await readPanel()
  console.log(`  [G5a 读数] 顶栏=${barStr(bar)} · 面板行数 ${before} → ${panelRowCount(files)} · 文件头点=${files[0].dots}`)
  eq(dotStr(bar.dots), 'warning:1 notice:2', '顶栏')
  eq(bar.dots.some((d) => d.kind === 'error'), false, 'error 那一枚没了(不是写着 0)')
  eq(panelRowCount(files), barSum(bar), '不变式')
  eq(JSON.stringify(files[0].rows), JSON.stringify(rowsLite(truthRows(next))), '逐条对 buffer 的真值')
})

await check('G5b', '★★ 再把全文换成无错文本:顶栏收成单独一枚 ok 点、没有数字;面板没有行、那一节说「没有问题」', async () => {
  const next = 'all fine now\n'
  await replaceMain('mixed.wave', next)
  const bar = await barUntil((b) => dotStr(b.dots) === 'ok', '顶栏变成单独一枚 ok', 12_000)
  await sleep(300)
  const dock = await readDock()
  const files = await readPanel()
  console.log(`  [G5b 读数] 顶栏=${barStr(bar)} color=${bar.dots[0]?.color} · dock tab 点=${dock.tabDots} · 面板=${JSON.stringify(files.map((f) => [f.path, f.say, f.rows.length, f.dots]))}`)
  eq(bar.dots.length, 1, '只有一枚点')
  eq(bar.dots[0].n, null, 'ok 档不带数')
  eq(await page.locator('.projbar__diag .diagdot__n').count(), 0, 'DOM 里没有 .diagdot__n')
  eq(dock.tabDots, 'ok', 'dock tab 上同样是单独一枚 ok')
  eq(panelRowCount(files), 0, '面板没有行')
  eq(files[0].say, '没有问题', '那一节说「没有问题」')
  ok(bar.dots[0].color !== barG2.dots[0].color && bar.dots[0].color !== barG2.dots[1].color, `ok 点的颜色(${bar.dots[0].color})不同于 error / warning`)
})

// ═════════════════════════════════════════════════════════════════════════════
// D —— DETAIL_CAP 的渲染代价:server 推 → 行画完
// ═════════════════════════════════════════════════════════════════════════════
const readPush = (name) =>
  readFileSync(PUSHLOG, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((e) => e.uri.endsWith('/' + name))
const D = [] // { N, rep, pushToBar, pushToRows, pushToPaint, long, rows, more }

async function measureLoad(N, rep) {
  const name = `many${N}.wave`
  await openFile('clean.wave')
  await barUntil((b) => dotStr(b.dots) === 'ok', '先落到 clean(0→N 的起点)', 10_000)
  await setDock(true)
  if (!(await readDock()).panel) await page.click('.docktab--diag')
  await until(async () => (await readDock()).panel, { label: '面板在(D 要量的就是面板)', timeout: 6_000 })
  await sleep(400)
  const t0 = await page.evaluate(
    ({ N, name }) => {
      const want = Math.min(N, 500)
      const st = (window.__ld = { want, t0: Date.now(), barAt: null, rowsAt: null, paintAt: null, longMs: 0, longN: 0, muts: 0 })
      try {
        new PerformanceObserver((l) => {
          for (const e of l.getEntries()) {
            st.longMs += e.duration
            st.longN++
          }
        }).observe({ type: 'longtask' })
      } catch {
        /* 没有 longtask 就是 0 */
      }
      const check = () => {
        st.muts++
        const bar = document.querySelector('.projbar__diag .diagdot--warning .diagdot__n')
        if (st.barAt === null && bar && bar.textContent === String(N)) st.barAt = Date.now()
        const paths = [...document.querySelectorAll('.diagpanel__path')].map((e) => e.textContent)
        const rows = document.querySelectorAll('.diagpanel__item').length
        if (st.rowsAt === null && paths.includes(name) && rows === want) {
          st.rowsAt = Date.now()
          requestAnimationFrame(() => requestAnimationFrame(() => (st.paintAt = Date.now())))
        }
      }
      window.__ldObs = new MutationObserver(check)
      window.__ldObs.observe(document.body, { subtree: true, childList: true, characterData: true })
      return st.t0
    },
    { N, name }
  )
  await openFile(name)
  await until(async () => (await page.evaluate(() => window.__ld.paintAt)) !== null, { label: `${name} 的行画完`, timeout: 30_000, interval: 100 })
  await sleep(600)
  const st = await page.evaluate(() => {
    window.__ldObs.disconnect()
    return window.__ld
  })
  const files = await readPanel()
  const f = files.find((x) => x.path === name)
  const push = readPush(name).find((e) => e.t >= t0 - 20)
  if (!push) throw new Error(`pushlog 里找不到 ${name} 在 ${t0} 之后的推送`)
  const bar = await readBar()
  const r = {
    N,
    rep,
    pushToBar: st.barAt === null ? null : st.barAt - push.t,
    pushToRows: st.rowsAt - push.t,
    pushToPaint: st.paintAt - push.t,
    long: Math.round(st.longMs),
    longN: st.longN,
    rows: f?.rows.length ?? -1,
    more: f?.more ?? null,
    barN: bar.dots.find((d) => d.kind === 'warning')?.n,
    pushed: push.n,
    muts: st.muts
  }
  return r
}

if (!process.env.DIAG_SKIP_D) await check('D', '★ DETAIL_CAP:100 / 500 / 2000 条 —— 行数、「还有 N 条」那句、推 → 画完的耗时(先暖机一轮,再轮换顺序各 3 遍)', async () => {
  // 暖机:第一次开 2000 行文件会付 Monaco 冷启动的钱,不该算进数字里。
  const warm = []
  for (const N of [100, 500, 2000]) warm.push(await measureLoad(N, 0))
  console.log('  [D 暖机(不入表)]', warm.map((w) => `${w.N}:${w.pushToPaint}ms`).join(' '))
  const orders = [
    [100, 500, 2000],
    [500, 2000, 100],
    [2000, 100, 500]
  ]
  for (let rep = 1; rep <= 3; rep++) for (const N of orders[rep - 1]) D.push(await measureLoad(N, rep))
  for (const d of D) console.log(`   rep${d.rep} N=${String(d.N).padStart(4)}  推→顶栏数字 ${String(d.pushToBar).padStart(5)}ms  推→行进 DOM ${String(d.pushToRows).padStart(5)}ms  推→画完 ${String(d.pushToPaint).padStart(5)}ms  longtask ${d.long}ms×${d.longN}  rows=${d.rows} more=${JSON.stringify(d.more)} 顶栏=${d.barN} 推的条数=${d.pushed} 变动数=${d.muts}`)
  const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]
  console.log('\n  [D 汇总] N | 面板行数 | 「还有」句 | 推→画完 min / 中位 / max (ms) | 推→顶栏数字 中位')
  for (const N of [100, 500, 2000]) {
    const xs = D.filter((d) => d.N === N)
    const p = xs.map((x) => x.pushToPaint)
    console.log(`   ${String(N).padStart(4)} | ${xs[0].rows} | ${xs[0].more ?? '(无)'} | ${Math.min(...p)} / ${med(p)} / ${Math.max(...p)} | ${med(xs.map((x) => x.pushToBar ?? NaN))}`)
  }
  for (const d of D) {
    eq(d.pushed, d.N, `服务端确实推了 ${d.N} 条`)
    eq(d.barN, String(d.N), `${d.N}:顶栏数字 == 推的条数(顶栏数的是诊断,不受面板封顶影响)`)
    eq(d.rows, Math.min(d.N, 500), `${d.N}:面板行数(封顶 500)`)
    if (d.N > 500) ok(d.more && d.more.includes(String(d.N - 500)), `${d.N}:「还有 ${d.N - 500} 条没列出来」那句 —— 实际 ${JSON.stringify(d.more)}`)
    else eq(d.more, null, `${d.N}:没超过封顶,不该有「还有 N 条」(对照)`)
  }
})

await Promise.race([app.close().catch(() => {}), sleep(15_000)])
process.exit(report() ? 0 : 1)
