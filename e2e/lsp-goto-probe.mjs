// ⌥. 跳到定义 —— 渲染层这一半的端到端验收。
//
// 方案 设计文档。单测(src/main/lsp-real.test.ts)已经把
// 主进程那一半焊死:真起子进程、真分帧、真跳转。这支探针补的是单测摸不到的那段:
//
//   渲染层 Monaco provider → preload → IPC → 主进程 → 真起的 server 子进程 → 回来之后
//   **编辑器真的换了文件、光标真的落在那一行**。
//
// ⚠️ 必须用 webContents.sendInputEvent 发 ⌥. —— `page.keyboard.press` 不走
//    `before-input-event`,而 goto-definition 是 `global` 层、整条路由挂在那上面
//    (shortcut-router.ts:221)。同 avy-probe.mjs 文件头的告诫。
//
// ⚠️ `goto-definition` 默认键是 `alt+.`,这一条**不按平台分叉**(store.ts:1388 没有
//    `platform === 'darwin' ? … : …`,和 leader/run-command 那几条不一样),所以这支探针
//    不需要 `macKeys: true`——Linux 上出厂就是 alt+.。
//
// FAKE_SERVER 原样搬自 src/main/lsp-real.test.ts:真按 Content-Length 分帧、真回
// JSON-RPC、真按 buffer 内容算答案(找 "def <word>" 那一行)。夹具布局(wave.root 标记 +
// .selena/lsp.json + node_modules/.bin/wave-lsp)也照抄那份单测。
//
// ─────────────────────────────────────────────────────────────────────────────
// P1⑤(2026-10-21)接着补三条新路:找引用(⌥⇧/)、跳符号(⌥M j s)、hover(鼠标)。
// 同一支探针接着写,不另起一份——FAKE_SERVER 因此多了三个请求的真实现
// (references/documentSymbol/hover),下面 L6/L7/H1/H2 钉的都是**具体内容**
// (哪个文件、第几行、hover 卡片里写的是哪一句),不是"有结果就算过"。
//
// ## 触发方式怎么选的(store.ts / leader.ts 核过)
//
//  · **找引用**:两个入口都有(`alt+shift+/` 直接键 store.ts:1410,`⌥M j r` 前缀路径
//    leader.ts:373)。这支用**直接键**——它和 ⌥. 同样是 `global`,同样靠
//    `sendInputEvent`,复用现成的 `send()` 最省;leader 路径已经由「跳符号」那条验过
//    「⌥M → j → s」整条前缀树通不通,两条都测是在重复同一件事。
//  · **跳符号**:两条前缀路径(`⌥M j s`、`⌥G i`),没有直接键(用户原话:「emacs 里 imenu
//    没有出厂全局键,先不占一个键」)。这支走 `⌥M j s`。它按光标在哪儿列不同的东西
//    (renderer 的 outline.ts):光标在对话或输入框里列的是我的提问 —— 所以按之前焦点得
//    不在那两处,`openFile` 点完文件树正好满足。
//  · **hover**:没有键位,鼠标停留触发(~300ms 去抖,monaco-editor 默认的
//    `editor.hover.delay`)。因此触发方式和前两条不是同一类——既不是 `sendInputEvent`
//    也不是 `page.keyboard`,是 `page.mouse.move` 真实挪指针:Monaco 的 hover 监听的是
//    DOM 原生 mousemove,不挂在 Electron 的 `before-input-event` 上,CDP 指针事件打得到。
//
// ## leader 路径 `⌥M j s` 要不要 `macKeys: true`——核过,要
//
// `goto-definition`(⌥.)和 `find-references`(⌥⇧/)的默认键位**都不按平台分叉**
// (store.ts:1403/1410,没有 `platform === 'darwin' ? … : …`),这是原来这支探针一直
// 不用开 `macKeys` 的原因。但 **leader 根键本身是分叉的**(store.ts:1311
// `platform === 'darwin' ? 'alt+m' : '${mod}+m'`,非 darwin 上 `mod` 是 `ctrl`)——
// 这支探针跑在 Linux(xvfb)里,不开 `macKeys` 的话 `⌥M` 根本打不开 leader。加
// `macKeys: true` 统一用文档记法的 `⌥M`,**不影响 L1–L5**:`alt+.` 在两个平台上的值
// 相同,灌一份 darwin 键位进来对它是空操作(同 helm-ag-probe 的先例)。
//
// ## hover 的失败语义和另外两条不一样——读完 monaco-lsp.ts / code-nav.ts 的结论
//
// hover 走 `silentOptIn`(main/lsp/ask.ts 的 `askHover`),渲染层那头
// (monaco-lsp.ts 的 `provideHover`)把全部 problem 一律 `console.debug`,**一个字不回显**
// ——这和 ⌥./⌥⇧/ 出问题时回显区会说一句具体的话(§11)是两种行为。界面上能看见的唯一
// 差别因此是「卡片出不出来」,不是「说了哪句话」。H2 对照的就是这件事:复用 L3 那个
// 「光标停在空行」的夹具——⌥. 在那儿会说「这里没有定义」,鼠标停在同一个位置上什么都
// 不出、回显区也不该因为这次悬停发生任何变化。
//
// ─────────────────────────────────────────────────────────────────────────────
// P3-c1(2026-10-22)接着补改名(⌥⇧R,emacs 的 `M-x lsp-rename`)。整条语言服务里
// **唯一**一个会改文件的动作,FAKE_SERVER 因此再多两个请求的真实现
// (prepareRename/rename),能力位加一条 `renameProvider`(**必须是对象形**,原因见
// 下面 R1 那段注释)。R1~R6 钉的是五步(prepareRename→问名字→问清单→确认→两条落盘路)
// 加一条撤销,其中 R5 是「两条落盘路真的分流」唯一的直接证据——落点在两条用例之前的
// ⚠️⚠️ 段落里。
//
// ─────────────────────────────────────────────────────────────────────────────
// P3-c2-1(2026-10-23)最后接上 D 组:**诊断**(红波浪线)。这一组和上面全部用例是
// 两种模型 —— 上面都是「他按一下 → 我去问 → 我回答」,诊断**没有"按一下"的时刻**,
// server 什么时候吐我们什么时候收。D 组因此一次键都不按在「触发」上,只做三件事:
// 开文件、打字、在红线上方插一行。
//
// FAKE_SERVER 为此多了一个 `publishDiagnostics(uri)`:didOpen/didChange 一来就按两条
// 死规矩重报一包(有 PIN0 ⇒ 只报第 1 行;否则每行的 BAD 各报一条)。PIN0 那一支是
// **D3 的对照组**,不是凑数的 —— 理由写在 D4 的注释里。
//
// D 组存在的根本原因:§17.6 当初只量了数据层那一半,「红线跟不跟着脏 buffer 挪」这件
// 事只能在真 Monaco 里量。D3 就是补的那次量,它读数的**时机**(300ms 节流窗口内)和
// D4 的对照组缺一不可。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/lsp-goto-probe.mjs

import { mkdirSync, writeFileSync, chmodSync, readFileSync } from 'fs'
import { join } from 'path'
import { check, closeOverlay, eq, group, launchApp, ok, openSettings, report, sleep, until, clickPanelToggle } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('LSP 跳到定义(⌥.)—— 真 server + 真编辑器')

const P = projects()

// ── 真 LSP server(照抄 src/main/lsp-real.test.ts 的 FAKE_SERVER,一字不改)───────────
const FAKE_SERVER = `#!/usr/bin/env node
'use strict'
const fs = require('fs')
const path = require('path')
const url = require('url')

let root = process.cwd()
const docs = new Map()
let buf = Buffer.alloc(0)

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8')
  process.stdout.write('Content-Length: ' + body.length + '\\r\\n\\r\\n')
  process.stdout.write(body)
}

function wordAt(text, line, character) {
  const l = (text.split('\\n')[line] ?? '')
  let s = character
  let e = character
  const ok = (c) => /[A-Za-z0-9_]/.test(c)
  while (s > 0 && ok(l[s - 1])) s--
  while (e < l.length && ok(l[e])) e++
  return l.slice(s, e)
}

/**
 * 同 wordAt,但回 [起列, 止列](0based,半开区间)而不是切好的那个词 —— R1(prepareRename)
 * 要靠它给出 range,光标不在任何标识符上回 null。
 */
function wordRangeAt(text, line, character) {
  const l = (text.split('\\n')[line] ?? '')
  let s = character
  let e = character
  const ok = (c) => /[A-Za-z0-9_]/.test(c)
  while (s > 0 && ok(l[s - 1])) s--
  while (e < l.length && ok(l[e])) e++
  return e > s ? [s, e] : null
}

/** 在 root 下所有 .wave 文件里找 "def <word>" 那一行。回 [绝对路径, 行(0based), 列(0based)]。 */
function findDef(word) {
  const stack = [root]
  while (stack.length) {
    const dir = stack.pop()
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      const p = path.join(dir, ent.name)
      if (ent.isDirectory()) { if (ent.name !== 'node_modules' && ent.name !== '.selena') stack.push(p); continue }
      if (!p.endsWith('.wave')) continue
      const lines = fs.readFileSync(p, 'utf8').split('\\n')
      for (let i = 0; i < lines.length; i++) {
        const col = lines[i].indexOf('def ' + word)
        if (col >= 0) return [p, i, col + 4]
      }
    }
  }
  return null
}

/**
 * **找引用**的假实现——在 root 下所有 .wave 文件里找 word 参数的每一处整词匹配(含定义
 * 那一行自己,xref-find-references 本来就该带上声明)。回 [绝对路径, 行(0based),
 * 列起(0based)] 的数组,**不去重、不排序**——排序是主进程 askReferences 的活
 * (main/lsp/ask.ts:446),这支假 server 只负责"老实报出它看见的每一处"。
 *
 * ⚠️ 这整段都在 FAKE_SERVER 那个外层模板字符串**里面**——函数体本身别用反引号(哪怕是
 *    注释里的),反引号会把外层模板字符串提前截断,表现是一个离这儿很远的 SyntaxError,
 *    读起来完全看不出是这儿的问题(第一版就是这么栽的)。
 */
function findRefs(word) {
  if (!word) return []
  const out = []
  // word 只可能由 wordAt() 的 /[A-Za-z0-9_]/ 产出——不含任何正则元字符,不用转义。
  // (曾经在这儿写过一版转义用的字符类,结果字符类里那两个"反斜杠+右方括号"被外层模板字符串的
  //  "反斜杠+不认识的字符 ⇒ 丢掉反斜杠" 规则吞掉,正则在生成的脚本里裂开。删繁就简。)
  // ⚠️ 这儿要四个反斜杠:外层模板字符串先吃一层(\\\\ → \\),生成的脚本源码里留下
  //    两个反斜杠(\\b)才会被**那份脚本自己的** JS 引擎解析成字符串值 "\b"(反斜杠+b
  //    两个字符),喂给 new RegExp() 才是词边界元字符。写成两个反斜杠(\\b)的话,外层模板
  //    就会先把它吃成一个反斜杠,生成脚本里留下 '\b',而 \b 恰好是 JS 认识的单字符转义
  //    (退格符 0x08)——正则变成找一个退格符,永远不命中,踩过一次才发现。
  const re = new RegExp('\\\\b' + word + '\\\\b', 'g')
  const stack = [root]
  while (stack.length) {
    const dir = stack.pop()
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      const p = path.join(dir, ent.name)
      if (ent.isDirectory()) { if (ent.name !== 'node_modules' && ent.name !== '.selena') stack.push(p); continue }
      if (!p.endsWith('.wave')) continue
      const lines = fs.readFileSync(p, 'utf8').split('\\n')
      for (let i = 0; i < lines.length; i++) {
        re.lastIndex = 0
        let m
        while ((m = re.exec(lines[i]))) out.push([p, i, m.index])
      }
    }
  }
  return out
}

// P3-c2-1(2026-10-23):诊断。真 server 是"手上这份文档变了就重新分析、主动吐一包",
// 这里的"分析"是两条死规矩:
//   · 文本里有 PIN0 这个词 ⇒ **只**报一条,钉死在第 1 行(0-based 0),message = PINNED。
//   · 否则每一行里的 BAD 各报一条,message = 'BAD@' + 1-based 行号。
// PIN0 那一支不是凑数:D3 要证明"红线自己跟着脏 buffer 挪了",就必须有一个对照 ——
// server 后来重报的那一包**落在别处**,所以"挪对了"不可能是 server 重报出来的。
function publishDiagnostics(uri) {
  const text = docs.get(uri)
  if (text === undefined) return
  const lines = text.split('\\n')
  const items = []
  if (lines.some((l) => l.indexOf('PIN0') >= 0)) {
    items.push({
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
      severity: 1,
      code: 'W000',
      source: 'wave',
      message: 'PINNED'
    })
  } else {
    for (let i = 0; i < lines.length; i++) {
      const c = lines[i].indexOf('BAD')
      if (c < 0) continue
      items.push({
        range: { start: { line: i, character: c }, end: { line: i, character: c + 3 } },
        severity: 1,
        code: 'W001',
        source: 'wave',
        message: 'BAD@' + (i + 1)
      })
    }
  }
  send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: uri, diagnostics: items } })
}

function onMessage(msg) {
  if (msg.method === 'initialize') {
    if (msg.params && msg.params.rootPath) root = msg.params.rootPath
    // P1⑤ 加的三个能力位——不开的话 client.ts 的 hasReferencesProvider /
    // hasDocumentSymbolProvider / hasHoverProvider 全是 false,三条新请求压根不会发出去,
    // 三条新用例会在"根本没问"这一步就假绿(问题出在能力位,断言却读不到这么细)。
    //
    // P3-c1(2026-10-22)再加一个:renameProvider。⚠️ **必须是对象形**
    // { prepareProvider: true },不是 true —— client.ts 的 hasRenameProvider 认
    // 任何真值,但 hasPrepareRenameProvider **只认对象里的 prepareProvider === true**
    // (见那两个 getter 的注释)。回 true 的话 R1 会在"问不问得到 prepareRename"这一步
    // 就假绿:canRename 恒为 true(askPrepareRename 的"没问到任何 server"分支),
    // placeholder 恒为 null —— 看着像"正常工作",其实整条 prepareRename 请求压根没发出去。
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        capabilities: {
          textDocumentSync: 1,
          definitionProvider: true,
          referencesProvider: true,
          documentSymbolProvider: true,
          hoverProvider: true,
          renameProvider: { prepareProvider: true }
        }
      }
    })
    return
  }
  if (msg.method === 'textDocument/didOpen') {
    docs.set(msg.params.textDocument.uri, msg.params.textDocument.text)
    publishDiagnostics(msg.params.textDocument.uri)
    return
  }
  if (msg.method === 'textDocument/didChange') {
    docs.set(msg.params.textDocument.uri, msg.params.contentChanges[0].text)
    publishDiagnostics(msg.params.textDocument.uri)
    return
  }
  if (msg.method === 'textDocument/definition') {
    const uri = msg.params.textDocument.uri
    const text = docs.get(uri)
    // 没 didOpen 过就说不知道 —— 这正是"buffer 没送到"时该看到的读数。
    if (text === undefined) { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
    const word = wordAt(text, msg.params.position.line, msg.params.position.character)
    // 光标落在空白/不存在的行上 ⇒ 说不知道。真 server 也是这样 ——
    // 而且不这么写的话,下面 findDef('') 会拿 'def ' 去匹配,**随便撞上一个定义**,
    // 于是"文本根本没同步过来"这种坏情况反而能跳转成功,断言全失去分辨力。
    if (!word) { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
    if (word === 'outsideThing') {
      send({ jsonrpc: '2.0', id: msg.id, result: {
        uri: url.pathToFileURL(path.join(path.dirname(root), 'outside-lib', 'lib.wave')).toString(),
        range: { start: { line: 2, character: 0 }, end: { line: 2, character: 3 } }
      } })
      return
    }
    const hit = findDef(word)
    if (!hit) { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
    // LocationLink 形状(linkSupport: true 时真 server 回的就是这个)。
    send({ jsonrpc: '2.0', id: msg.id, result: [{
      targetUri: url.pathToFileURL(hit[0]).toString(),
      targetRange: { start: { line: hit[1], character: 0 }, end: { line: hit[1], character: 99 } },
      targetSelectionRange: { start: { line: hit[1], character: hit[2] }, end: { line: hit[1], character: hit[2] + word.length } }
    }] })
    return
  }
  if (msg.method === 'textDocument/references') {
    const uri = msg.params.textDocument.uri
    const text = docs.get(uri)
    if (text === undefined) { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
    const word = wordAt(text, msg.params.position.line, msg.params.position.character)
    if (!word) { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
    const hits = findRefs(word)
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: hits.map(([p, line, col]) => ({
        uri: url.pathToFileURL(p).toString(),
        range: { start: { line, character: col }, end: { line, character: col + word.length } }
      }))
    })
    return
  }
  if (msg.method === 'textDocument/documentSymbol') {
    const uri = msg.params.textDocument.uri
    const text = docs.get(uri)
    if (text === undefined) { send({ jsonrpc: '2.0', id: msg.id, result: [] }); return }
    // 假的 imenu:每一行顶格的 "def <name>(" 就是一个符号,kind 固定 12(Function)。
    // 够用——L7 要验的是"内容对不对、落点对不对",不是 server 怎么分析语法。
    const lines = text.split('\\n')
    const symbols = []
    for (let i = 0; i < lines.length; i++) {
      const m = /^def (\\w+)\\(/.exec(lines[i])
      if (!m) continue
      const name = m[1]
      const col = lines[i].indexOf(name, 4)
      symbols.push({
        name,
        kind: 12,
        range: { start: { line: i, character: 0 }, end: { line: i, character: lines[i].length } },
        selectionRange: { start: { line: i, character: col }, end: { line: i, character: col + name.length } }
      })
    }
    send({ jsonrpc: '2.0', id: msg.id, result: symbols })
    return
  }
  if (msg.method === 'textDocument/hover') {
    const uri = msg.params.textDocument.uri
    const text = docs.get(uri)
    if (text === undefined) { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
    const word = wordAt(text, msg.params.position.line, msg.params.position.character)
    // 空白处(光标没落在任何标识符上)⇒ 没什么可说的,同 definition 那条判据。
    if (!word) { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
    const hit = findDef(word)
    // markdown 里写上"定义在哪"——这样 H1 的断言能钉住一个具体、可预测、和 L1 用的是
    // 同一个 findDef 算出来的落点(b.wave:3),不是随便一句"这是个标识符"就算过。
    // ⚠️ 这儿不能用反引号(markdown 代码块那种写法)——这整段代码本身是外层 FAKE_SERVER
    //    模板字符串的一部分,任何反引号字符(哪怕包在单引号字符串里)都会把外层字符串
    //    提前截断(同上面 findRefs 注释那条 ⚠️),所以干脆不用代码块,一律用 + 拼接。
    const md = hit
      ? '**' + word + '** —— 定义在 ' + path.relative(root, hit[0]) + ':' + (hit[1] + 1)
      : '**' + word + '** —— 没找到定义'
    send({ jsonrpc: '2.0', id: msg.id, result: { contents: { kind: 'markdown', value: md } } })
    return
  }
  // ── 改名(R1~R6)—— 两步:prepareRename 答「这儿能不能改/预填什么」,rename 答
  // 一份还没落盘的 WorkspaceEdit。整条链上**唯一**会改文件的动作,见 code-nav.ts 的
  // renameSymbol 顶注。这支假 server 这儿**不**夹带 lsp-node-probe 那份(项目外编辑 +
  // 文件级操作)——那两条有节点那边的 R3/R4 守着,这儿 R1~R6 钉的是另一件事(两条落盘路
  // 怎么分流),夹带进来只会分散断言、不增加覆盖。
  if (msg.method === 'textDocument/prepareRename') {
    const uri = msg.params.textDocument.uri
    const text = docs.get(uri)
    if (text === undefined) { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
    const r = wordRangeAt(text, msg.params.position.line, msg.params.position.character)
    // 光标没落在任何标识符上 ⇒ server 说"这儿不能改"(canRename: false 的唯一来源)。
    if (!r) { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        range: {
          start: { line: msg.params.position.line, character: r[0] },
          end: { line: msg.params.position.line, character: r[1] }
        },
        // R1 钉的就是这个字段——它得是光标底下那个词本身,不是随便一个非空串。
        placeholder: text.split('\\n')[msg.params.position.line].slice(r[0], r[1])
      }
    })
    return
  }
  if (msg.method === 'textDocument/rename') {
    const uri = msg.params.textDocument.uri
    const text = docs.get(uri)
    if (text === undefined) { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
    const word = wordAt(text, msg.params.position.line, msg.params.position.character)
    if (!word) { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
    // 复用 findRefs——三处 addTwo(a/b/c 三个文件)和 L6「找引用」问的是同一件事,
    // 这正是 R2 断言里"和 L6 的三处交叉验证"的来由。
    const byFile = new Map()
    for (const ref of findRefs(word)) {
      const u = url.pathToFileURL(ref[0]).toString()
      const list = byFile.get(u)
      const edit = {
        range: { start: { line: ref[1], character: ref[2] }, end: { line: ref[1], character: ref[2] + word.length } },
        newText: msg.params.newName
      }
      if (list) list.push(edit)
      else byFile.set(u, [edit])
    }
    const changes = []
    for (const [u, edits] of byFile) changes.push({ textDocument: { uri: u, version: null }, edits })
    send({ jsonrpc: '2.0', id: msg.id, result: { documentChanges: changes } })
    return
  }
  if (msg.method === 'shutdown') { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
  if (msg.method === 'exit') { process.exit(0) }
  // 其余请求照回一个 null —— 不回的话对面可能一直等(client.ts 里 onRequest 那段同理)。
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: null })
}

process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk])
  for (;;) {
    const sep = buf.indexOf('\\r\\n\\r\\n')
    if (sep < 0) return
    const header = buf.slice(0, sep).toString('utf8')
    const m = /Content-Length:\\s*(\\d+)/i.exec(header)
    if (!m) { buf = buf.slice(sep + 4); continue }
    const len = Number(m[1])
    if (buf.length < sep + 4 + len) return
    const body = buf.slice(sep + 4, sep + 4 + len).toString('utf8')
    buf = buf.slice(sep + 4 + len)
    try { onMessage(JSON.parse(body)) } catch { /* 坏帧忽略 */ }
  }
})
`

// ── 项目夹具(都落在 projects() 的 mkdtemp 临时目录 P.dirA 里,不碰仓库)───────────────
//
// dirA 的根同时就是 server 的 root —— wave.root 这个标记文件直接放在这儿,四档发现链的
// "project"那一档(`<root>/node_modules/.bin/<cmd>`)因此命中 dirA/node_modules/.bin。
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

// a.wave:
//   第 1 行 —— L1 的调用点(`addTwo`,定义在 b.wave,跨文件)
//   第 2 行 —— L2 的调用点(`localFn`,定义就在下面第 3 行,同一个文件)
//   第 3/4 行 —— `localFn` 的定义(**只**出现在 a.wave 里,b.wave 没有同名定义 ——
//                这样 FAKE_SERVER 的 findDef 不管先扫哪个文件,命中的都只能是这一处,
//                跨文件/同文件两条用例不会因为扫描顺序互相干扰)
//   第 5 行 —— 空行,L3 用:光标停在这儿,wordAt 取出空串,server 回 null
// 提成常量:L4/L5 收尾要把磁盘上这份**写回原样**(见 resetAWave),两处必须是同一份内容 ——
// 抄一遍的话哪天改了夹具只改一处,表现是下一条用例的前置莫名其妙不成立。
const A_WAVE_SRC = [
  'addTwo(1, 2)',
  'localFn(5)',
  'def localFn(x)',
  '  x + 1',
  '',
  '// 下面这行故意留空给 L3 用',
  ''
].join('\n')
writeFileSync(join(P.dirA, 'a.wave'), A_WAVE_SRC)
// b.wave:L1 的落点。行号布局照抄 lsp-real.test.ts 的 lib.wave 夹具 ——
// `def addTwo` 在第 3 行(0-based 2),和那份单测的断言对得上。
// 提成常量(同 A_WAVE_SRC 的理由):R4 会真的把 "addTwo" 改成 "plusTwo" 写进磁盘,
// R 那组收尾要把它写回原样,必须是同一份内容,不能另抄一遍。
const B_WAVE_SRC = ['// lib', '', 'def addTwo(a, b)', '  a + b', '', 'def subOne(a)', '  a - 1', ''].join('\n')
writeFileSync(join(P.dirA, 'b.wave'), B_WAVE_SRC)
// c.wave:L6(找引用)用的第三处 `addTwo` —— 专门为了让「用到它的地方」那张单子跨
// **三个**文件(a/b/c),不是两个。只有两个文件时,"排序对不对""选中间一条还是选
// 两头一条"这两件事区分不开(两条怎么排都只有一种会被当成"选中间");三个文件、选
// 中间那个(b.wave),才真正验到排序 + 选中正确一条这两件事。
const C_WAVE_SRC = 'addTwo(9, 9)\n'
writeFileSync(join(P.dirA, 'c.wave'), C_WAVE_SRC)
// d.wave:D 组(诊断)专用。**不和 a/b/c 共用**——那三份的行号被 L1~R6 十几条断言钉死了,
// 在里面塞一行 BAD 会把它们整体挪一行。
//   第 1 行 —— 干净的一行,D3 要往它前面插 PIN0,插完 BAD 会被顶到第 4 行
//   第 3 行 —— 唯一一处 BAD(0-based 2),D1 的红线落点
// 刻意**没有**任何 `def`/调用 —— 这份文件从头到尾不参与跳转,D 组验的是推送那条路。
// 刻意**没有**结尾换行:D1 要精确比对"渲染出来是哪四行",多一个空的第 5 行会让那条
// 断言从"四行"变成"四行加一个看不见的空行",读起来像是哪儿出了错。
const D_WAVE_SRC = ['ok one', 'ok two', 'BAD here', 'ok four'].join('\n')
writeFileSync(join(P.dirA, 'd.wave'), D_WAVE_SRC)

const M = await launchApp({
  // leader 根键按平台分叉(store.ts:1311:`platform === 'darwin' ? 'alt+m' : '${mod}+m'`,
  // 非 darwin 上 `mod` 是 `ctrl`)——这支探针跑在 Linux(xvfb),不开 macKeys 的话
  // `⌥M j s`(跳符号)按不出来。对 L1–L5 是空操作:`alt+.` 两个平台同值。
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'projects.json': {
      ...P.registry,
      // 就地在项目条目上把 wave 这个 server 开好 —— 不依赖「按两下」那条 opt-in 路,
      // 这支探针验的是跳转本身,不是 opt-in UI(那条有单测 code-nav.test.ts 的 D 组守着)。
      projects: P.registry.projects.map((p) =>
        p.id === 'pA' ? { ...p, lsp: { enabled: true, servers: { wave: true } } } : p
      ),
      currentProjectId: 'pA'
    },
    'selena-state.json': { version: 1, tabs: [], activeTabId: null }
  }
})
const { app, page } = M
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

// ── 按键注入(照 avy-probe.mjs 的三个小工具)──────────────────────────────────────
// ⌥. 必须走 webContents.sendInputEvent —— 见文件头的告诫。
const send = (ev) =>
  app.evaluate(({ BrowserWindow }, e) => {
    const w = BrowserWindow.getAllWindows()[0]
    w.webContents.sendInputEvent(e)
  }, ev)

async function pressAltPeriod() {
  await send({ type: 'keyDown', keyCode: '.', code: 'Period', modifiers: ['alt'] })
  await send({ type: 'keyUp', keyCode: '.', code: 'Period', modifiers: ['alt'] })
}

/** 一记按键(down+up),走 sendInputEvent —— leader 序列的每一步都要这样发,见文件头 ⚠️ ①。 */
async function press(keyCode, code, modifiers = []) {
  await send({ type: 'keyDown', keyCode, code, modifiers })
  await send({ type: 'keyUp', keyCode, code, modifiers })
}

/** ⌥⇧/ —— 找引用的直接键(store.ts:1410)。`code: 'Slash'` 才是签名真正认的那个字段 ——
 *  按住 shift 时 `key` 会变成 `?`(见 store.ts:1723 那条实测记录),回取签名靠的是 `code`。 */
async function pressFindReferences() {
  await press('/', 'Slash', ['alt', 'shift'])
}

/** ⌥⇧R —— 改名的直接键(store.ts:1450)。同 ⌥⇧/ 一样是 `global` 层,同样靠 sendInputEvent。 */
async function pressRenameSymbol() {
  await press('r', 'KeyR', ['alt', 'shift'])
}

/** ⌥M j s —— 跳符号(没有直接键)。
 *  三记分开发,中间留出等前缀树状态落地的时间(照抄 helm-ag-probe 的 openAg 节奏)。 */
async function pressGotoSymbolViaLeader() {
  await press('m', 'KeyM', ['alt'])
  await sleep(220)
  await press('j', 'KeyJ')
  await sleep(150)
  await press('s', 'KeyS')
}

/**
 * hover 的触发不走键盘——鼠标停在 Monaco 光标此刻所在的那个字符上。
 *
 * 不用"文字匹配找 view-line"这条路(逐字比较 textContent 对空白/特殊渲染很脆),改用
 * **光标自己的 DOM 元素**(`.cursors-layer .cursor`,真的会被 monaco-editor 画出来):
 * 先用键盘(Home + N × →,和 L1/L3 同一套)把光标钉到目标字符前,再读那个元素的
 * `boundingBox()`,鼠标移到它右侧几像素——那正好落在光标后面那个字符的字形范围内。
 * dx/dy 两个参数都给了默认值,调用方一般不用传。
 */
async function hoverAtCursor(dx = 6, dy = 2) {
  const box = await page.locator('.editor__monaco .monaco-editor .cursors-layer .cursor').first().boundingBox()
  if (!box) throw new Error('hoverAtCursor:光标的 DOM 节点没找到(.cursors-layer .cursor)')
  const x = box.x + box.width + dx
  const y = box.y + box.height / 2 + dy
  // 挪两步而不是一步:Monaco 的 hover 去抖计时器是"收到 mousemove 就重置",第一次 move
  // 本身也会触发一次,紧接着移到同一点确保计时器是从"停止移动"的那一刻算起,不多算一拍。
  await page.mouse.move(x - 2, y)
  await page.mouse.move(x, y)
}

// ── 打开「代码」tab + 点文件树里的一个文件(照抄 monaco-contrib-probe.mjs 的 openFile)───
await clickPanelToggle(page, '展开预览')
await page.waitForSelector('.pane--preview .tab--code.is-active', { timeout: 10_000 })

/** 点文件树里的一行,等 Monaco 真的挂上去,把光标钉在第 1 行第 1 列。
 *  几何坑(点 `.view-lines` 而不是第一个 `.view-line`)同 monaco-contrib-probe,照抄。 */
async function openFile(name) {
  await page.click(`.ftree__row:has-text("${name}")`)
  await sleep(300)
  await page.waitForSelector('.editor__monaco .monaco-editor', { timeout: 15_000 })
  // 首帧之后还要一拍,worker/model 才接好(同 monaco-contrib-probe 的 JS4 注释)。
  await sleep(800)
  await page.locator('.editor__monaco .view-line').first().click()
  await page.keyboard.press('Home')
}

/** 此刻编辑器在编辑哪个文件 —— `data-doc-path`,CodeEditor 的 path prop 原样写在这个属性上
 *  (monaco-views.tsx:380)。换文件时 React 重渲染,这个属性跟着换,不是挂载时定死的。 */
const currentPath = () => page.locator('.editor__monaco').first().getAttribute('data-doc-path')

/** 光标此刻在哪一行 —— Monaco margin 里被 cursor 命中的那个 line-number 元素会多一个
 *  `active-line-number` 类(monaco-editor 的 LineNumbersOverlay,见
 *  node_modules/monaco-editor/esm/vs/editor/browser/viewParts/lineNumbers/lineNumbers.js),
 *  文本内容就是 1-based 的行号。`editor.revealLineInCenter()` 保证这一行此刻在可视区域内
 *  (monaco-views.tsx 的 applyGoto),所以这个元素此刻一定渲染着。 */
const currentLine = async () => {
  const t = await page.locator('.line-numbers.active-line-number').first().textContent()
  return Number(t)
}

/** 回显区(emacs echo area)此刻说的那句话;没说话就是 null —— `.echobar` 只在 echo 非空
 *  且 minibuffer 没开时才渲染(App.tsx:8902)。 */
const echoText = async () => {
  const n = await page.locator('.echobar__note').count()
  return n ? await page.locator('.echobar__note').textContent() : null
}

// ─────────────────────────────────────────────────────────────────────────────
// L1 ★★ 跨文件跳转:a.wave 的 addTwo 调用 ⇒ b.wave 第 3 行
// ─────────────────────────────────────────────────────────────────────────────
await check('L1', '★★ 跨文件跳转:光标放在 addTwo 调用上按 ⌥.,编辑器换成 b.wave、光标落在第 3 行', async () => {
  await openFile('a.wave')
  eq(await currentPath(), 'a.wave', '前置:此刻开着的是 a.wave')
  // 光标挪到 addTwo 中间(列 3,同 lsp-real.test.ts 的夹具:这一列落在 "ad|dTwo" 里)。
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  await pressAltPeriod()
  // 真起一个子进程 + 真握手 + 真问一次定义,给够时间。
  await until(async () => (await currentPath()) === 'b.wave', {
    label: '编辑器换成 b.wave',
    timeout: 10_000
  })
  eq(await currentPath(), 'b.wave', '跳转后打开的文件(data-doc-path)')
  // ⚠️ 只验文件名换了不够(0-based/1-based 錯了也照样绿)—— 这一条才是真正钉死行号的判据。
  eq(await currentLine(), 3, '光标落的行号(b.wave 里 def addTwo 在第 3 行)')
})

// ─────────────────────────────────────────────────────────────────────────────
// L2 ★ 同文件内跳转:a.wave 的 localFn 调用 ⇒ 同一个文件第 3 行,文件不换
// ─────────────────────────────────────────────────────────────────────────────
await check('L2', '★ 同文件内跳转:定义就在当前文件时,文件不换,光标移到定义那一行', async () => {
  // 重新点开 a.wave(此刻编辑器停在 L1 跳过去的 b.wave 上)—— 光标回到第 1 行第 1 列。
  await openFile('a.wave')
  eq(await currentPath(), 'a.wave', '前置:重新开的是 a.wave')
  // 挪到第 2 行(localFn 调用),列 3。
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  await pressAltPeriod()
  await until(async () => (await currentLine()) === 3, {
    label: '光标移到 def localFn 那一行',
    timeout: 10_000
  })
  eq(await currentPath(), 'a.wave', '跳转后仍然是 a.wave —— 文件没换')
  eq(await currentLine(), 3, '光标落的行号(def localFn 在同一个文件第 3 行)')
})

// ─────────────────────────────────────────────────────────────────────────────
// L3 ★ 跳不到时要说话:光标停在没有标识符的位置,回显区要说一句具体的话
// ─────────────────────────────────────────────────────────────────────────────
await check('L3', '★ 跳不到定义时回显区出现「这里没有定义」,不是静默无反应', async () => {
  await openFile('a.wave')
  eq(await currentPath(), 'a.wave', '前置:重新开的是 a.wave')
  // 挪到第 5 行(空行,wordAt 在这儿取出空串,server 回 null)。
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  // 光标挪动是即时的,但 margin 里 active-line-number 那个 DOM 类是 Monaco 自己的渲染节拍,
  // 跟键盘事件不同步 —— 直接读一次会撞见"按完了但还没画完"的半拍,得像 L1/L2 的跳转结果
  // 那样 poll 着等,不能当成同步状态读。
  await until(async () => (await currentLine()) === 5, {
    label: '光标挪到第 5 行(空行)',
    timeout: 5_000
  })
  eq(await currentLine(), 5, '前置:光标此刻在第 5 行(空行)')
  ok((await echoText()) === null, '前置:回显区此刻没有话')
  await pressAltPeriod()
  await until(async () => (await echoText()) !== null, {
    label: '回显区出现一句话',
    timeout: 10_000
  })
  eq(await echoText(), '这里没有定义', '回显区文案(explainProblem/explain,code-nav.ts)')
  // 没跳过去的话,文件和光标都不该变 —— 这不是要求,但顺手验一下。
  eq(await currentPath(), 'a.wave', '没跳成:文件没变')
  eq(await currentLine(), 5, '没跳成:光标留在原地')
})

// ─────────────────────────────────────────────────────────────────────────────
// L4/L5 —— 守一个**真的发生过**的 bug,2026-10-21 由这支探针测出来、当天修掉。
//
// 【当时的症状,四个读数】同文件 ⌥. 跳转时 buffer 若是脏的:跳转照常发生,敲进去的标记
// 文本**从编辑器里消失**,磁盘上**也从没出现过**(不是"存了又读回来",是真的丢了),
// 而且**一句提示都没有**。自动保存开着也一样 —— 两档读数一模一样。
//
// 【根因,两处】
//   ① `openFile()`(editor/index.tsx)拦脏 buffer 的闸带着 `selRef.current !== rel`,
//      同文件时整个 if 恒假,直接落到 `doOpen()` —— 它无条件 setContent(磁盘内容)
//      + setDirty(false)。`autoSave` 的检查写在那道闸**里面**,闸不开就轮不到它,
//      这就是为什么开自动保存也救不了。
//   ② ⌥. 的同文件跳转本来就**不该**重开文件。修法是给 `CodeNavSite` 加 `reveal()`,
//      同文件时就地挪光标 —— 和 Monaco 自己那条入口(⌘点 / F12 对同文件
//      `return false` 走原生路)行为对齐。
//
// 所以下面这两条现在钉的是**修好之后**的行为:改动留着、无横幅、光标照样到位。
//
// ⚠️ 为什么每条末尾都要 `resetAWave()`:修好之前,bug 自己顺手把脏 buffer "清理"了,
//    所以 L4 不会污染 L5;修好之后改动**真的留着**,不收拾就会漏进下一条
//    (第一次跑修复版时 L5 就是红在「前置:磁盘此刻还没有标记文本」上的)。
// ─────────────────────────────────────────────────────────────────────────────

const aPath = join(P.dirA, 'a.wave')
const MARKER = 'MARKER_DIRTY_1'

/** 编辑器此刻渲染出来的全部文本 —— 靶子只有个位数行,不会被虚拟化截断
 *(同 e2e/editor-watcher-probe.mjs 的 `shown()`)。 */
const editorText = () =>
  page.evaluate(() => {
    const el = document.querySelector('.editor__monaco .monaco-editor .view-lines')
    return el ? [...el.querySelectorAll('.view-line')].map((l) => l.textContent).join('\n') : null
  })
  // ⚠️ P3-c1 加的这一刀:Monaco 画 `.view-line` 时把普通空格排成 U+00A0(不断行空格,
  //   保证等宽字体下空格不会被相邻 inline 元素吃掉宽度),**不是** U+0020 —— buffer 真实
  //   内容里那个空格仍是普通空格。R3/R6 第一次拿这个函数的返回值去跟带空格的字面量做
  //   精确 `===` 比较(L1~L7/H1~H2 之前只比对没有空格的词或整段 includes,从没撞上这一条),
  //   撞上就是「肉眼看着一模一样,字符串比较却死活是 false」——`until()` polling 20 次全部
  //   原地卡死,活脱脱一个"假超时"。归一化成普通空格,比的就是真实 buffer 内容。
  .then((s) => s?.replace(/\u00a0/g, ' ') ?? s)

/** 磁盘上这一刻 a.wave 的内容。 */
const diskText = () => readFileSync(aPath, 'utf8')

/** 「保存并打开 / 不保存 / 取消」那张卡此刻在不在(editor__guard,aria-label 见 index.tsx:2528)。*/
const guardBannerCount = () => page.locator('.editor__guard[aria-label="未保存的改动"]').count()

/**
 * 打开 a.wave,敲一行 MARKER 把 buffer 弄脏 —— 钉在文档**末尾**(Control+End 之后另起一行),
 * 不挪前 7 行的行号(L1/L2/L3 的落点、以及 localFn 调用/定义都在那儿),再把光标挪回
 * localFn 调用处(同 L2 的落点:第 2 行列 3)。
 *
 * ⚠️ 挪光标走纯键盘(Control+Home + 两下方向键)——**不点文件树**:再点一次 a.wave 那一行
 *    本身会调用 openFile(a.wave),等于把要测的那个动作提前触发了一次,把实验搅了。
 *
 * 返回**最后一个字敲下去**那一刻的时间戳 —— 自动保存的去抖从那一刻起算,调用方拿它去量距按
 * ⌥. 过了多久(L5 要验证的就是「在 800ms 去抖窗口**内**按下去」这件事有没有真的发生)。
 * ⚠️ 别改成「确认字已经出现」之后再取:中间隔着一次轮询,量出来的会比真的少一截 —— 读数写着
 *    550ms、其实已经过了 800ms,自动保存先存了盘,读数③ 就把它算到 ⌥. 头上。轮询间隔调小同理。
 */
async function dirtyAWaveAtCallSite() {
  await openFile('a.wave')
  eq(await currentPath(), 'a.wave', '前置:此刻开着的是 a.wave')
  ok(!diskText().includes(MARKER), '前置:磁盘此刻还没有标记文本')
  await page.keyboard.press('Control+End')
  await page.keyboard.press('Enter')
  await page.keyboard.type(MARKER)
  const typedAt = Date.now()
  await until(async () => (await editorText())?.includes(MARKER), {
    label: '标记文本敲进编辑器',
    timeout: 5_000,
    interval: 20
  })
  ok((await page.locator('.editor__path').first().textContent())?.includes('•'), '前置:脏点出现(buffer 进脏态)')
  await page.keyboard.press('Control+Home')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  await until(async () => (await currentLine()) === 2, { label: '光标回到 localFn 调用处(第 2 行)', timeout: 5_000, interval: 20 })
  return typedAt
}

/**
 * 把 a.wave 收拾回原样 —— 编辑器里的脏 buffer 丢掉,磁盘上的内容写回去。
 *
 * 走的是**产品自己的丢弃路**:切到 b.wave 触发「未保存的改动」那张卡,点「不保存」。
 * (自动保存开着时根本不弹卡,它会静默落盘 —— 所以磁盘那一侧必须另外写回去,
 * 不能假设"没弹卡就等于没存过"。)
 */
async function resetAWave() {
  await page.click('.ftree__row:has-text("b.wave")')
  const discard = page.locator('.editor__guard[aria-label="未保存的改动"] button:has-text("不保存")')
  // 卡要等一拍才挂上来;等不到就是自动保存那一档,没有卡可点,直接往下走。
  await discard.waitFor({ timeout: 2_000 }).catch(() => {})
  if (await discard.count()) await discard.click()
  await until(async () => (await currentPath()) === 'b.wave', { label: '离开 a.wave', timeout: 10_000 })
  writeFileSync(aPath, A_WAVE_SRC)
  await until(() => !diskText().includes(MARKER), { label: '磁盘上的 a.wave 复原', timeout: 5_000 })
}

/**
 * autoSave 开关 —— 走设置面板真点一下,不直接写 localStorage:`editorAutoSave` 是
 * App.tsx 挂载时的 lazy useState(`localStorage.getItem('selena.editorAutoSave') !== '0'`),
 * 挂载之后再写 localStorage 不会反映到已经渲染的那份状态。
 */
async function setAutoSave(on) {
  await openSettings(page, '编辑器')
  const cb = page.locator('label:has-text("自动保存(推荐开启)") input[type="checkbox"]')
  await cb.waitFor({ timeout: 5_000 })
  if ((await cb.isChecked()) !== on) await cb.click()
  eq(await cb.isChecked(), on, `前置:自动保存开关此刻是「${on ? '开' : '关'}」`)
  await closeOverlay(page)
}

// ─────────────────────────────────────────────────────────────────────────────
// L4 ★★ 自动保存**关**着:同文件 ⌥. 跳转,脏 buffer 必须毫发无损
// ─────────────────────────────────────────────────────────────────────────────
await check('L4', '★★ 自动保存关:同文件 ⌥. 跳转,没保存的改动留着、光标照样到位、不弹横幅', async () => {
  await setAutoSave(false)
  await dirtyAWaveAtCallSite()

  await pressAltPeriod()
  // 给 IPC 往返(definition 请求)+ doOpen 的重渲染留够时间 —— L1 那条真跨进程跳转也在这个
  // 量级内完成,这里故意多留一倍。
  await sleep(2_000)

  const line = await currentLine()
  const jumped = line === 3
  const editorHasMarker = (await editorText())?.includes(MARKER) ?? false
  const diskHasMarker = diskText().includes(MARKER)
  const bannerShown = (await guardBannerCount()) > 0

  console.log(
    `  [L4 读数] 跳转发生=${jumped}(光标落在第 ${line} 行)` +
      ` · 编辑器里还有 MARKER=${editorHasMarker} · 磁盘上有 MARKER=${diskHasMarker}` +
      ` · 出现「未保存的改动」提示=${bannerShown}`
  )

  eq(jumped, true, 'L4 读数①:跳转发生了(光标落在第 3 行 def localFn)')
  // ⭐ 这一条就是 bug 本体。修之前它是 false。
  eq(editorHasMarker, true, 'L4 读数②:编辑器里 MARKER 还在(没保存的改动没被吞)')
  eq(diskHasMarker, false, 'L4 读数③:磁盘上没有 MARKER(没手动存、没自动保存,就不该落盘)')
  // ⚠️ 不弹横幅**不是**"这条没验到",正是要的结果:同文件跳转压根不该重开文件,
  //    所以那道闸根本轮不到。弹出来反而说明走的还是 openFile 那条路。
  eq(bannerShown, false, 'L4 读数④:没有「保存并打开/不保存/取消」横幅(就地挪光标,不重开文件)')
  await resetAWave()
})

// ─────────────────────────────────────────────────────────────────────────────
// L5 ★★ 自动保存**开**着,在 800ms 去抖窗口**内**按 ⌥. —— 同样毫发无损
//
// 这一档单独要一条,是因为当初的 bug **和 autoSave 无关**(那道闸压根没问过它),
// 两档读数一模一样。只验开着的那一档,会让人以为"自动保存救得了",而它救不了。
// ─────────────────────────────────────────────────────────────────────────────
await check('L5', '★★ 自动保存开(去抖窗口内就按 ⌥.):没保存的改动一样留着,且没落盘', async () => {
  await setAutoSave(true)
  const typedAt = await dirtyAWaveAtCallSite()

  const elapsedBeforeAltPeriod = Date.now() - typedAt
  await pressAltPeriod()
  // ⚠️ **不能** `sleep(2000)` 之后再读。第一版就是那么写的,结果读数③恒为 true ——
  //    那 2 秒里 autoSave 的 800ms 去抖早就响了,磁盘上那个 MARKER 是**自动保存**写的,
  //    跟 ⌥. 一点关系没有。等固定时长会让这条读数**没有分辨力**:不管跳转有没有顺手存盘,
  //    读出来都一样。改成等「跳转真的落地」,然后把那一刻的时间戳一起记下来。
  await until(async () => (await currentLine()) === 3, { label: '跳转落地(光标到第 3 行)', timeout: 10_000, interval: 20 })
  const landedAt = Date.now() - typedAt
  console.log(
    `  [L5 计时] 敲完标记 → 按下 ⌥. 过了 ${elapsedBeforeAltPeriod}ms,` +
      `→ 跳转落地过了 ${landedAt}ms(自动保存去抖窗口 800ms)`
  )

  const line = await currentLine()
  const jumped = line === 3
  const editorHasMarker = (await editorText())?.includes(MARKER) ?? false
  const diskHasMarker = diskText().includes(MARKER)
  const bannerShown = (await guardBannerCount()) > 0

  console.log(
    `  [L5 读数] 跳转发生=${jumped}(光标落在第 ${line} 行)` +
      ` · 编辑器里还有 MARKER=${editorHasMarker} · 磁盘上有 MARKER=${diskHasMarker}` +
      ` · 出现「未保存的改动」提示=${bannerShown}`
  )

  // ⚠️ 这条前置**是下面两条读数的分辨力本身**,不是走过场:
  //  · 整段实验(敲字 → 按 ⌥. → 跳转落地 → 读数)必须全在 800ms 去抖窗口**内**完成。
  //  · 出了窗口,autoSave 会把 MARKER 写进磁盘,于是读数③恒 true(白读);而且就算带着
  //    老 bug,doOpen 从磁盘读回来的也已经**含**MARKER 了,读数② 也会恒 true —— 两条
  //    读数同时失去分辨力,用例全绿但什么都没证明。
  //  · 所以这条红了不是"环境慢",是"这次采样作废" —— 要的是作废,不是放过。
  ok(landedAt < 800, `L5 前置:整段实验落在 800ms 去抖窗口内(按键 ${elapsedBeforeAltPeriod}ms · 落地 ${landedAt}ms)`)
  eq(jumped, true, 'L5 读数①:跳转发生了(光标落在第 3 行 def localFn)')
  // ⭐ 同 L4 读数②。修之前这一条也是 false —— 自动保存开着一样救不了。
  eq(editorHasMarker, true, 'L5 读数②:编辑器里 MARKER 还在(autoSave 开着也不该被吞)')
  // ⚠️ 这一条量的是「⌥. 自己没去碰磁盘」。上面那条前置保证了 autoSave 的定时器还没响,
  //    所以磁盘上出现 MARKER 只有一种解释:跳转这条路自己把文件存了 —— 那正是修掉的
  //    那条 openFile 老路(它在 autoSave 开着时会先 save() 再 doOpen)。
  eq(diskHasMarker, false, 'L5 读数③:磁盘上没有 MARKER(⌥. 没有顺手触发一次保存)')
  eq(bannerShown, false, 'L5 读数④:没有「保存并打开/不保存/取消」横幅')
  await resetAWave()
})

// ─────────────────────────────────────────────────────────────────────────────
// L6 ★★ 找引用(⌥⇧/):三个文件各一处 `addTwo`,单子按路径排序,选中间那条真的跳过去
// ─────────────────────────────────────────────────────────────────────────────
//
// 「有结果就算过」在这条路上最容易假绿——回 0 条和回 3 条里混进 1 条长得都像"有东西"。
// 下面钉的是**具体内容**:三行分别是哪三句代码、排序对不对、选中间那条(不是首尾,
// 首尾各自都有「其实只是没变」蒙混过关的空子)之后真的落在 c.wave 第 1 行。
await check('L6', '★★ ⌥⇧/:三处 addTwo(a/b/c 三个文件)按路径排序列出,选 b.wave 那条真的跳过去', async () => {
  await openFile('a.wave')
  eq(await currentPath(), 'a.wave', '前置:此刻开着的是 a.wave')
  // 光标挪到 addTwo 中间,同 L1。
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')

  eq(await page.locator('.helm').count(), 0, '前置:还没有任何 helm 面板开着')
  await pressFindReferences()
  await page.waitForSelector('.helm__prompt', { timeout: 8000 })
  eq(await page.locator('.helm__prompt').textContent(), '用到它的地方', '面板自报的名字')

  // 真·跨进程请求,给够时间——等到的是"内容变成期望的样子",不是固定 sleep。
  await until(async () => (await page.locator('.helm__row').count()) === 3, {
    label: '三处引用都落地',
    timeout: 10_000
  })
  const mains = await page.locator('.helm__row .helm__main').allTextContents()
  eq(
    JSON.stringify(mains.map((m) => m.trim())),
    JSON.stringify(['addTwo(1, 2)', 'def addTwo(a, b)', 'addTwo(9, 9)']),
    '三行主文本——各自是那一处磁盘上真实的代码(a/b/c 三个文件,按路径排序)'
  )
  // meta 是 `baseName:行号`,和 main 分别钉住"文件"和"行号"两件事——只验 main 的话,
  // 把三处的行号全错位(比如整体 +1)主文本还是那三句话,照样会绿。
  const metas = await page.locator('.helm__row .helm__meta').allTextContents()
  eq(
    JSON.stringify(metas),
    JSON.stringify(['a.wave:1', 'b.wave:3', 'c.wave:1']),
    '三行的 meta(文件:行号)'
  )

  // 选中间那条(b.wave)——不是首尾:首/尾各自只要「单子没变」就可能蒙混过关
  // (比如 go 永远传 cs[0],选第一条看起来也会跳对;选最后一条又可能被"长度算对了
  // 但越界截断"这类 bug 蒙混)。选中间那条才同时验到"排序对"和"选中正确的那一条"。
  await page.keyboard.press('ArrowDown')
  const active = await page.locator('.helm__row.is-active .helm__main').textContent()
  eq(active?.trim(), 'def addTwo(a, b)', '前置:↓ 一次之后高亮落在 b.wave 那一条')

  await page.keyboard.press('Enter')
  await page.waitForSelector('.helm', { state: 'detached', timeout: 4000 })
  // ⚠️ 路径和行号是**两步分开落地**的(openInEditor 先换文件,光标位置后到)——只等
  // path 对了就读 line,会撞上"文件已经换了、光标还没挪到"那个中间态,读数时有时无
  // (实测复现过一次:path===b.wave 时 line 还是 1)。两个都等到位才算数。
  await until(async () => (await currentPath()) === 'b.wave' && (await currentLine()) === 3, {
    label: '跳到 b.wave 第 3 行',
    timeout: 10_000
  })
  eq(await currentPath(), 'b.wave', '跳转后打开的文件')
  eq(await currentLine(), 3, '光标落的行号(b.wave 里 def addTwo 在第 3 行)')
})

// ─────────────────────────────────────────────────────────────────────────────
// L7 ★★ 跳符号(⌥M j s):b.wave 里两个符号,顺序对、行号对,就地挪光标不重开文件
// ─────────────────────────────────────────────────────────────────────────────
//
// 专挑 b.wave 的第二个符号(subOne,第 6 行)而不是第一个(addTwo,第 3 行)——
// 只验第一条的话,"落点永远停在文件开头"这类 bug 会被当成"对了"(文件刚打开光标
// 本来就在第 1 行附近)。subOne 在文件中段,只有真的按选中的那一条跳,才会落在那儿。
//
// ⚠️⚠️ 这一条**是这支探针挖出来的一个真 bug**(2026-10-21 当天修掉),别把中间那句
//    `↓ 一次之后高亮落在 subOne 上` 当成走过场的前置删掉 —— 它就是那个 bug 的报警器。
//
//    原状:`symbolSource`(helm-sources.ts)把 `preview`/`followAuto` 接到了
//    `CodeNavSite.reveal`(monaco-views.tsx),而那个 reveal 收尾无条件 `editor.focus()`
//    (对 ⌥. 本身是对的:L1/L2 就指着它抢回焦点)。于是 helm 面板一开,第 0 条
//    (addTwo)立刻当一次 preview 触发,焦点当场从 `.helm__input` 被 Monaco 的隐藏输入
//    (`native-edit-context`)抢走 —— `page.evaluate(() => document.activeElement)`
//    现场量过:面板刚出现、一个键都还没按,焦点就已经在 Monaco 那边了。后面的 ↓/Enter
//    全进了编辑器,Enter 在代码里插了个换行,面板还永远关不掉。
//    `referenceSource`/`definitionSource` 的 preview 走的是 `openInEditor`,旁边写着
//    「follow 不抢焦点」—— `symbolSource` 漏了同一处处理。
//
//    修法:`CodeNavSite.reveal` 收一个 `{ focus }`,预览那一趟传 `false`,回车真跳那一趟
//    照旧抢。三段各有量具:转发在 code-nav.test.ts,传没传 false 在 App.tsx,
//    「false 时真的不 focus」只有这一条验得到 —— 所以它不能删。
await check('L7', '★★ ⌥M j s:b.wave 的符号表顺序/行号对,选第二个(subOne)就地跳到第 6 行', async () => {
  await openFile('b.wave')
  eq(await currentPath(), 'b.wave', '前置:此刻开着的是 b.wave')

  eq(await page.locator('.helm').count(), 0, '前置:还没有任何 helm 面板开着')
  await pressGotoSymbolViaLeader()
  await page.waitForSelector('.helm__prompt', { timeout: 8000 })
  eq(await page.locator('.helm__prompt').textContent(), '这份文件里的符号', '面板自报的名字')

  await until(async () => (await page.locator('.helm__row').count()) === 2, {
    label: '两个符号都落地',
    timeout: 10_000
  })
  const names = await page.locator('.helm__row .helm__main').allTextContents()
  eq(JSON.stringify(names), JSON.stringify(['addTwo', 'subOne']), '符号名、顺序(文件里出现的先后)')
  const metas = await page.locator('.helm__row .helm__meta').allTextContents()
  eq(JSON.stringify(metas), JSON.stringify(['第 3 行', '第 6 行']), '各自的行号(meta,顶层符号没有 container)')

  await page.keyboard.press('ArrowDown')
  const active = await page.locator('.helm__row.is-active .helm__main').textContent()
  eq(active, 'subOne', '前置:↓ 一次之后高亮落在 subOne 上')

  await page.keyboard.press('Enter')
  await page.waitForSelector('.helm', { state: 'detached', timeout: 4000 })
  await until(async () => (await currentLine()) === 6, { label: '光标挪到第 6 行(def subOne)', timeout: 10_000 })
  // ⚠️ 落点是 reveal(就地挪光标),不是重开文件——同 L2 的判据:path 不变 + 没有横幅。
  eq(await currentPath(), 'b.wave', '文件没换(符号表路径的落点规矩同 ⌥. 的同文件分支)')
  eq(await currentLine(), 6, '光标落的行号(def subOne 在 b.wave 第 6 行,不是第 1 行)')
})

// ─────────────────────────────────────────────────────────────────────────────
// H1 ★★ hover:鼠标停在 addTwo 上,卡片真的出现,而且内容钉住"定义在 b.wave:3"
// ─────────────────────────────────────────────────────────────────────────────
//
// 不验"卡片出现"就收工——卡片可以出现但内容是空的、或者是上一次悬停留下的旧内容。
// 断言直接读 FAKE_SERVER 回的那句话里能预测的那部分(词本身 + findDef 算出来的落点),
// 这个落点和 L1 用的是同一个 findDef,等于顺手又交叉验证了一次"b.wave:3"这个坐标。
await check('H1', '★★ 鼠标停在 addTwo 上:hover 卡片出现,内容里有「addTwo」和「b.wave:3」', async () => {
  // 防御性收尾,不是在遮红:L7 红的时候很可能 helm 面板根本没关(见 L7 旁边那条 ⚠️⚠️ ——
  // 焦点被编辑器抢走之后,回车进的是代码不是 helm,面板就卡在那儿)。那个 bug 已经修了,
  // 但这段留着:它保证不管 L7 红没红,H1/H2 都从一个干净的起点开始,读到的是它们自己
  // 那条信号,不是被上一条拖下水的假红。
  if ((await page.locator('.helm').count()) > 0) {
    await page.keyboard.press('Escape')
    await page.waitForSelector('.helm', { state: 'detached', timeout: 3_000 }).catch(() => {})
  }
  await openFile('a.wave')
  eq(await currentPath(), 'a.wave', '前置:此刻开着的是 a.wave')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  // ⚠️ 不能只认 `.monaco-hover` 这个类存在——实测过(现场 evaluateAll 读 outerHTML):
  //    Monaco 给每个编辑器常驻挂着**两个** `.monaco-hover` 容器(内容卡片 + glyph margin
  //    那个 `editor.contrib.modesGlyphHoverWidget`),编辑器一创建它们就在 DOM 里,从来
  //    不会被真的移除,靠加/摘一个 `hidden` 类来切"看不看得见"。只验 `.count()` 的话,
  //    不管真实 hover 出没出现,数到的永远是 2——这条断言之前是摆设(count>0 从一开始就
  //    成立),H2 的"没有卡片"也因为同一个理由**恒假**(实际读数永远是 2,不是 0)。
  //    一律改成 `:not(.hidden)`,只数**真正可见**的那个。
  const visibleHover = () => page.locator('.monaco-hover:not(.hidden)')
  eq(await visibleHover().count(), 0, '前置:还没有 hover 卡片')

  await hoverAtCursor()
  // ~300ms 去抖 + 真·跨进程请求,给够时间;等的是"卡片真的挂上来"不是固定 sleep。
  await until(async () => (await visibleHover().count()) > 0, {
    label: 'hover 卡片出现',
    timeout: 8000
  })
  const text = (await visibleHover().first().textContent()) ?? ''
  ok(/addTwo/.test(text), `卡片里提到 addTwo(实际「${text}」)`)
  ok(/b\.wave:3/.test(text), `卡片里写着定义落点 b.wave:3(实际「${text}」)`)
  // 收尾:挪开鼠标,别让卡片赖在屏幕上影响 H2 的前置。节点不会真的 detached(同上),
  // 等的是它重新戴上 `hidden`。
  await page.mouse.move(2, 2)
  await until(async () => (await visibleHover().count()) === 0, { label: 'hover 卡片收起', timeout: 4_000 }).catch(
    () => {}
  )
})

// ─────────────────────────────────────────────────────────────────────────────
// H2 ★★ hover 的失败是**静默**的——复用 L3 那个空行,对照 ⌥. 在同一个位置的说法
// ─────────────────────────────────────────────────────────────────────────────
//
// L3 已经验过:⌥. 停在这一行,回显区会说「这里没有定义」。这儿验的是反过来那一半——
// hover 在**完全相同的位置**上,problems/空结果一律 `console.debug`(monaco-lsp.ts 的
// provideHover),界面上不该有任何动静。断言不是"回显区是 null"(它可能刚好正是 null
// 这个巧合值,没有分辨力),而是"这次悬停前后回显区的内容没有变化"——不管悬停之前
// 那儿写的是什么,hover 都不该去碰它。
await check('H2', '★★ 鼠标停在空行(同 L3 的位置):没有 hover 卡片,回显区也不因此改变', async () => {
  await openFile('a.wave')
  eq(await currentPath(), 'a.wave', '前置:此刻开着的是 a.wave')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await until(async () => (await currentLine()) === 5, { label: '光标挪到第 5 行(空行)', timeout: 5_000 })

  const before = await echoText()
  // 同 H1 那条 ⚠️:Monaco 的 `.monaco-hover` 容器常驻 DOM,只摘/戴 `hidden` 类,
  // 永远不会真的消失——只数"没加 hidden"的那个才是"真的看得见"。
  const visibleHover = () => page.locator('.monaco-hover:not(.hidden)')
  eq(await visibleHover().count(), 0, '前置:还没有 hover 卡片')

  await hoverAtCursor()
  // 给够和 H1 同量级的时间,让"万一它本该出现"这件事有机会发生,而不是因为等得太短
  // 才没等到——没出现要是"真的不出现",不是"还没来得及出现"。
  await sleep(2_000)

  eq(await visibleHover().count(), 0, '空行上没有 hover 卡片(wordAt 取出空串,FAKE_SERVER 回 null)')
  eq(await echoText(), before, '回显区没有因为这次悬停发生任何变化(对比 L3:⌥. 在同一个位置会说「这里没有定义」)')
})

// ─────────────────────────────────────────────────────────────────────────────
// R1~R6 ★★ 改名(⌥⇧R)—— 整套语言服务里**唯一**一个会改文件的动作,P3-c1(2026-10-22)
// ─────────────────────────────────────────────────────────────────────────────
//
// 落盘分两条路(editor/code-nav.ts 的 applyRenameEdits):
//   · **开着的 buffer**(a.wave——这支探针这会儿正在「代码」tab 里开着它)
//     → Monaco 的 `executeEdits`:留在脏 buffer 里,⌘Z 撤得回来,不落盘。
//   · **没开的文件**(b.wave / c.wave——这支探针从头到尾没在编辑器里开过它们)
//     → `lsp:apply-rename` 这条 IPC:主进程读、改、写磁盘。
// R5 是这两条路分流的**唯一**直接证据:a.wave 改完之后,磁盘上那份原样没动。
//
// 五步(renameSymbol 的顶注):① prepareRename(R1)② 问新名字(R2 打字那一半)
// ③ rename 问出清单(R2 单子那一半)④ 看一眼确认(R3 之前的回车)⑤ 两条落盘路
// (R3/R4/R5)。R6 另验一条独立的纪律:这是会改文件的动作,必须撤得回来。
//
// ⚠️⚠️ 六条**必须**先关掉自动保存。开着的话,a.wave 进脏态之后 800ms 的去抖会自己把它
//    存盘——那时候磁盘上冒出 "plusTwo" 是自动保存干的,不是改名这条路自己顺手存的,
//    但 R5 的断言分不出这两种来源,会把"巧合"读成"两条路其实是一条"。L4/L5 已经验过
//    ⌥. 那条路和 autoSave 无关,这儿借用同一个 `setAutoSave(false)`(定义在 L4 上面)。
//
// ⚠️⚠️ 选中输入框里的旧名字**不能用 Control+a**:这支探针开着 `macKeys: true`(文件头
//    L1 上面那条 ⚠️ 解释过为什么要开),而 darwin 键位表里 `beginning-of-line` 的默认键
//    正是 `ctrl+a`(shared/store.ts:1538)。这条绑定在 `minibuffer` 这一层**照样生效**——
//    `beginning-of-line` 在 `POINT_LINE_OK` 名单里(shared/store.ts:620),层集展开成
//    `['text', 'text-line']` 的全部后代(shared/commands.ts 的 layersOf),而
//    `minibuffer` 的 `parents` 正是 `['text-line']`(shared/layers.ts)。于是 Ctrl+A 在
//    这个输入框里按下去的实际效果是「把光标挪到行首」,**不选中任何字符**——不清空直接
//    打字会拿到 `plusTwoaddTwo`(新字符插在光标处,也就是旧名字前面),比文件头反复
//    警告的"拼在后面"更隐蔽,肉眼一瞥容易当成"选中了、打对了"。
//    改用 `End` + `Shift+Home`:这两个按键组合在整张键位表里没有任何一条 emacs 动作认领
//    (`shared/store.ts` 里能单独匹配 `shift+` 的只有 `cycle-mode: 'shift+tab'`,和 Home/End
//    不相关),于是 `emacsCommandFor` 对它们恒回 null,原样走到浏览器对单行输入框的原生
//    选区语义——先挪到行尾,再按住 Shift 选回行首,整行进选区,这才是真的"全选"。
const bPath = join(P.dirA, 'b.wave')
const cPath = join(P.dirA, 'c.wave')

await check('R1', '★★ ⌥⇧R:minibuffer 开着,prompt 是「改成什么名字」,框里预填的是 addTwo', async () => {
  // 改名会真的落盘(R3/R4),必须先确认自动保存关着——理由见上面那段 ⚠️⚠️。
  await setAutoSave(false)
  await openFile('a.wave')
  eq(await currentPath(), 'a.wave', '前置:此刻开着的是 a.wave')
  // 光标挪到 addTwo 中间,同 L1/L6:列 3,"ad|dTwo"。
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  eq(await page.locator('.minibuf').count(), 0, '前置:minibuffer 还没开')
  await pressRenameSymbol()
  await page.waitForSelector('.minibuf__input', { timeout: 8000 })
  eq(
    await page.locator('.minibuf__prompt').textContent(),
    '改成什么名字:',
    'minibuffer 的提示文案(code-nav.ts 里 deps.ask 传的 title,冒号是 UI 自己加的)'
  )
  // ⭐ 这一条钉的是 prepareRename **真的**回答了,不是前端自己从 buffer 里猜出来的。
  //   FAKE_SERVER 的 prepareRename 靠 wordRangeAt 算 range、靠 range 切出 placeholder;
  //   能力位(renameProvider 必须是对象形)或者这个 handler 任何一处写错,这条会读到
  //   sliceRange 兜底切出来的值或者空串,不会凑巧也等于 "addTwo"。
  eq(await page.locator('.minibuf__input').inputValue(), 'addTwo', '框里预填的旧名字')
})

await check('R2', '★★ 打 plusTwo 回车:「这一刀会改这些地方」单子开着,列出 3 处,标好各自走哪条落盘路', async () => {
  await page.keyboard.press('End')
  await page.keyboard.press('Shift+Home')
  await page.keyboard.type('plusTwo')
  eq(
    await page.locator('.minibuf__input').inputValue(),
    'plusTwo',
    '前置:框里已经换成新名字,不是拼接在旧名字前后(见上面那段 ⚠️⚠️)'
  )
  eq(await page.locator('.helm').count(), 0, '前置:还没有任何 helm 面板开着')
  await page.keyboard.press('Enter')

  await page.waitForSelector('.helm__prompt', { timeout: 8000 })
  // ⚠️ 面板左上角常驻的那个名字是 `openHelm({ name })`(App.tsx:2163 的 '改名预览'),
  //   不是 `renameEditSource` 自己的 `title`('这一刀会改这些地方,helm-sources.ts:581)——
  //   后者画在列表里源抬头那一行(`.helm__group .nm`,helm.tsx:667),两个字段渲染到
  //   两个不同的 DOM 位置。头一版探针把这两个字段的落点搞反了,照 DOM 结构改过来。
  eq(await page.locator('.helm__prompt').textContent(), '改名预览', '面板常驻名字(openHelm 的 name)')
  eq(
    await page.locator('.helm__group .nm').first().textContent(),
    '这一刀会改这些地方',
    '源抬头(renameEditSource 的 title——这才是"这一刀会改这些地方"落脚的地方)'
  )

  // 真·跨进程请求(textDocument/rename),给够时间;等的是"内容变成期望的样子"。
  await until(async () => (await page.locator('.helm__row').count()) === 3, {
    label: '三处改动都落地',
    timeout: 10_000
  })
  const mains = await page.locator('.helm__row .helm__main').allTextContents()
  eq(
    JSON.stringify(mains),
    JSON.stringify(['a.wave:1', 'b.wave:3', 'c.wave:1']),
    '三行主文本(文件:行号)——和 L6「找引用」问的是同一份 findRefs,应该是同一组落点'
  )
  const metas = await page.locator('.helm__row .helm__meta').allTextContents()
  eq(
    JSON.stringify(metas),
    JSON.stringify(['plusTwo', 'plusTwo', 'plusTwo']),
    '三行 meta——改完之后的新文本(renameEditSource 的 meta 字段)'
  )
  // ⭐ 这一条就是 R2 要钉的"标好落盘路":a.wave 此刻开在「代码」tab 里走编辑器,
  //   b.wave / c.wave 这支探针从没开过它们,走磁盘。
  const keys = await page.locator('.helm__row .helm__key').allTextContents()
  eq(
    JSON.stringify(keys),
    JSON.stringify(['编辑器', '磁盘', '磁盘']),
    '三行各自标的落盘路(renameEditSource 的 key 字段,来自 info.isOpen)'
  )
})

await check(
  'R3',
  '★★ 回车确认:编辑器里 a.wave 第 1 行变成 plusTwo(1, 2),buffer 是脏的(executeEdits,不是重开文件)',
  async () => {
    // helm 只有一个 action(「全改(3 处)」),回车语义是 actions[0](helm.tsx:560)——
    // 回车就是确认,这张单子不需要"选哪一条",整份清单一起执行。
    await page.keyboard.press('Enter')
    await page.waitForSelector('.helm', { state: 'detached', timeout: 4000 })
    await until(async () => (await editorText())?.split('\n')[0] === 'plusTwo(1, 2)', {
      label: '编辑器里第 1 行变成 plusTwo(1, 2)',
      timeout: 10_000
    })
    eq((await editorText())?.split('\n')[0], 'plusTwo(1, 2)', '编辑器里 a.wave 第 1 行此刻的内容')
    eq(await currentPath(), 'a.wave', '还是 a.wave——没有被重开成别的路径(reveal 就地挪,不走 openFile)')
    ok(
      (await page.locator('.editor__path').first().textContent())?.includes('•'),
      'buffer 是脏的(走 executeEdits,不是"落盘后重读"那条路——那条路会让脏点消失)'
    )
  }
)

await check('R4', '★★ 磁盘上:没开着的 b.wave / c.wave 真的写进去了', async () => {
  await until(() => readFileSync(bPath, 'utf8').includes('plusTwo'), { label: 'b.wave 落盘', timeout: 5_000 })
  await until(() => readFileSync(cPath, 'utf8').includes('plusTwo'), { label: 'c.wave 落盘', timeout: 5_000 })
  eq(readFileSync(bPath, 'utf8').split('\n')[2], 'def plusTwo(a, b)', 'b.wave 第 3 行(磁盘上,不是编辑器里)')
  eq(readFileSync(cPath, 'utf8').split('\n')[0], 'plusTwo(9, 9)', 'c.wave 第 1 行(磁盘上)')
})

await check('R5', '★ 磁盘上的 a.wave 还是 addTwo(1, 2)——开着的那份没走磁盘那条路', async () => {
  eq(
    readFileSync(aPath, 'utf8').split('\n')[0],
    'addTwo(1, 2)',
    '磁盘上 a.wave 第 1 行原样——这是两条落盘路分流的唯一直接证据(前提:R1 已经关掉自动保存)'
  )
})

await check(
  'R6',
  '★ Control+z(这台是 Linux,⌘Z 的等价键):编辑器里退回 addTwo(1, 2)——改名是会改文件的动作,撤不回来是不可接受的',
  async () => {
    await page.locator('.editor__monaco .view-line').first().click()
    await page.keyboard.press('Control+z')
    await until(async () => (await editorText())?.split('\n')[0] === 'addTwo(1, 2)', {
      label: '撤销落地:第 1 行回到 addTwo(1, 2)',
      timeout: 5_000
    })
    eq((await editorText())?.split('\n')[0], 'addTwo(1, 2)', '撤销之后编辑器里 a.wave 第 1 行的内容')
  }
)

// ── 收尾:三份夹具写回原样 ──────────────────────────────────────────────────
// b.wave / c.wave 这支探针之后不会再碰它们,但不收拾的话它们会带着这次改名的痕迹一路
// 留到进程退出——磁盘不像 a.wave 那样有撤销这条路可退。resetAWave() 走的是产品自己的
// 丢弃路(切到另一个文件 → 「不保存」),同 L4/L5 收尾。
writeFileSync(bPath, B_WAVE_SRC)
writeFileSync(cPath, C_WAVE_SRC)
await resetAWave()

// ─────────────────────────────────────────────────────────────────────────────
// D 组 ★★ 诊断(P3-c2-1,方案 §17)—— 推送模型,渲染层这一半
//
// 和上面全部用例反过来:**没有"按一下"的那个时刻**。D 组因此一次 ⌥. 都不按,靠的是
// L1 那会儿起来的那个 wave 实例一直活着(池没有空闲回收,budgetBytes 默认 null)——
// 这正是决策 ㉓ 的"搭便车":诊断**只**往已经活着的实例上同步,自己从不 acquire。
//
// ⚠️ §17.6 当初只量了数据层(主进程那一半)。D 组补的是没量过的那一半:**红线在真
//    Monaco 里跟不跟着脏 buffer 挪**。D3 是那次补量,D4 是它的对照组 —— 没有 D4 的话
//    "挪对了"完全可能是 server 又重报了一遍造成的,D3 什么都没证明。
//
// 红线怎么读:不猜 Monaco 把 squiggly 画成 inline span 还是 overlay div,**按几何认**——
// 扫 `.monaco-editor` 下所有 class 里带 squiggly 的元素,拿它的竖直中点去撞 `.view-line`
// 的矩形,撞上哪一行就算画在哪一行上。换 Monaco 版本、换渲染策略都不影响这个读法。
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 红线此刻画在哪几行上(按几何算),外加编辑器此刻的全部行文本。
 *
 * ⚠️ 先等两帧再量。Monaco 改完 model 不会同步重画 `.view-line`,它排在 rAF 上 ——
 *    D3 那一记 Enter 之后立刻读,读到的是**上一帧**的 DOM(实测:`lines[0]` 还是
 *    'ok one',空行根本没出现),三趟全红。等一帧不够(第一帧只是被调度到),等两帧
 *    才保证"上一帧已经画完"。代价是每次读多 ~32ms —— D3 的 300ms 预算吃得起,
 *    而且那条 `dt < 300` 的断言会替我盯着这笔开销没有失控。
 */
const squigglyReport = () =>
  page.evaluate(async () => {
    await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)))
    const ed = document.querySelector('.editor__monaco .monaco-editor')
    if (!ed) return null
    const lines = [...ed.querySelectorAll('.view-lines .view-line')]
      .map((el) => {
        const r = el.getBoundingClientRect()
        return { text: (el.textContent || '').replace(/\u00a0/g, ' '), top: r.top, bottom: r.bottom }
      })
      .sort((a, b) => a.top - b.top)
    const marks = [...ed.querySelectorAll('[class*="squiggly"]')]
      .map((el) => {
        const r = el.getBoundingClientRect()
        const mid = (r.top + r.bottom) / 2
        const hit = lines.find((l) => mid >= l.top && mid <= l.bottom)
        return {
          cls: (el.getAttribute('class') || '')
            .split(/\s+/)
            .filter((c) => c.includes('squiggly'))
            .join(' '),
          w: Math.round(r.width),
          // 屏幕上的绝对纵坐标 —— D3 要拿它量"整整往下挪了一行高"这个**数**,
          // 不是只看"还贴在那行文本上"这个布尔。
          y: Math.round(r.top),
          line: hit ? hit.text : null
        }
      })
      // 宽度 0 的不算 —— 那是没覆盖到任何字符的残留节点,肉眼看不见。
      .filter((m) => m.w > 0)
    // 行高:相邻两行 view-line 的纵距。不读 CSS,直接量 —— 同一个坐标系才能和上面的 y 相减。
    const lh = lines.length > 1 ? Math.round(lines[1].top - lines[0].top) : 0
    return { lines: lines.map((l) => l.text), marks, lh }
  })

/** 此刻被画了红线的那几行的**文本**(去重、按出现顺序)。 */
const markedLines = async () => {
  const r = await squigglyReport()
  return [...new Set((r?.marks ?? []).map((m) => m.line))]
}

await check('D1', '★★ 一次 ⌥. 都不按:打开 d.wave,BAD 那一行自己长出红波浪线(搭便车,决策 ㉓)', async () => {
  await setAutoSave(false)
  await openFile('d.wave')
  eq(await currentPath(), 'd.wave', '前置:此刻开着的是 d.wave')
  await until(async () => (await markedLines()).length > 0, {
    label: '红线出现(server 主动吐的 publishDiagnostics 一路走到 Monaco)',
    timeout: 10_000
  })
  const r = await squigglyReport()
  console.log('  [D1] squigglyReport =', JSON.stringify(r))
  eq(JSON.stringify(r.lines), JSON.stringify(['ok one', 'ok two', 'BAD here', 'ok four']), 'd.wave 此刻渲染出来的四行')
  eq(JSON.stringify([...new Set(r.marks.map((m) => m.line))]), JSON.stringify(['BAD here']), '红线画在哪一行上')
  ok(
    r.marks.every((m) => m.cls.includes('squiggly-error')),
    `红线是 error 档(severity 映射没搞反方向)——实际 class:${r.marks.map((m) => m.cls).join(' / ')}`
  )
})

await check('D2', '★★ 打字:新敲一行 BAD,节流窗口过去之后红线变成两条', async () => {
  await page.keyboard.press('Control+End')
  await page.keyboard.press('Enter')
  await page.keyboard.type('BAD two')
  await until(async () => (await markedLines()).length === 2, {
    label: '第二条红线出现(didChange 真的把新文本推到了 server)',
    timeout: 10_000
  })
  eq(JSON.stringify(await markedLines()), JSON.stringify(['BAD here', 'BAD two']), '两条红线各自落在哪一行上')
  ok((await page.locator('.editor__path').first().textContent())?.includes('•'), 'buffer 是脏的(推的是没落盘的内容)')
})

await check(
  'D3',
  '★★ §17.6 欠的那次补量:在红线**上方**插一行,红线立刻跟着 BAD 那一行往下挪 —— 而且是在节流窗口内读的,server 还没来得及重报',
  async () => {
    const before = await squigglyReport()
    eq(
      JSON.stringify([...new Set(before.marks.map((m) => m.line))]),
      JSON.stringify(['BAD here', 'BAD two']),
      '前置:此刻两条红线的落点'
    )
    const yBefore = before.marks.find((m) => m.line === 'BAD here')?.y ?? null
    ok(typeof yBefore === 'number', '前置:量到了 BAD here 那条红线此刻的纵坐标')

    // 这一刻起算:整个文档状态是"稳的"(D2 的最后一次 didChange 早过了 300ms),
    // 所以节流计时器此刻一定是空的,下面这记 Enter 才是新窗口的第一记。
    await page.keyboard.press('Control+Home')
    const t0 = Date.now()
    await page.keyboard.press('Enter') // 顶上插一个空行,BAD here 从第 3 行挪到第 4 行
    const r = await squigglyReport()
    const dt = Date.now() - t0

    // ⚠️ 这条断言是整个 D3 的前提,不是陪衬:读得慢了(超过 300ms 节流窗口)就可能
    //    已经吃到了 server 重报的那一包,那样读到"挪对了"什么也证明不了。
    ok(dt < 300, `读数必须落在 300ms 节流窗口**内**才算数 —— 实测插入到读完用了 ${dt}ms`)
    eq(r.lines[0], '', '插进去的空行在第 1 行(文档确实挪了)')
    eq(JSON.stringify(r.lines.slice(0, 4)), JSON.stringify(['', 'ok one', 'ok two', 'BAD here']), '挪位之后的前四行')
    eq(
      JSON.stringify([...new Set(r.marks.map((m) => m.line))]),
      JSON.stringify(['BAD here', 'BAD two']),
      '红线仍然贴在原来那两行文本上 —— 这就是「跟着脏 buffer 走」(Monaco 自己把 marker 当 decoration 跟踪)'
    )

    // ⚠️ 上面那条是布尔,这条是**数**:分辨力在这儿。不跟着走的实现(marker 钉死在
    //    绝对行号 3 上)在上面那条会读到 'ok two',在这条会读到 Δy = 0。两条都钉,
    //    "红线没动"和"红线动对了"才区分得开。
    const yAfter = r.marks.find((m) => m.line === 'BAD here')?.y ?? null
    const dy = typeof yAfter === 'number' && typeof yBefore === 'number' ? yAfter - yBefore : null
    console.log(`  [D3 读数] 红线 Δy=${dy}px · 行高=${r.lh}px · 插入到读完 ${dt}ms(节流窗口 300ms)`)
    ok(
      dy !== null && r.lh > 0 && Math.abs(dy - r.lh) <= 1,
      `红线整整往下挪了一行高 —— 实测 Δy=${dy}px,行高=${r.lh}px(插了一行,就该差这么多)`
    )
  }
)

await check(
  'D4',
  '★ D3 的对照组:把 PIN0 敲进第 1 行,server 重报的那一包**落在别处**,红线换成一条 —— 证明 D3 读到的不是 server 重报出来的',
  async () => {
    // FAKE_SERVER 的规矩:文本里有 PIN0 就**只**报第 1 行一条。所以 server 一重报,
    // 红线必然从 BAD 那两行搬到第 1 行 —— D3 那一刻读到的"还在 BAD 行上"因此只可能
    // 是 Monaco 自己挪的,不可能是重报的结果。
    //
    // ⚠️ D3 那记 Enter 把光标**留在了第 2 行行首**(回车后光标跟着内容走),直接敲
    //    PIN0 会敲成 'PIN0ok one'。先 ArrowUp 回第 1 行 —— 方向键不改内容,不会多出
    //    一次 didChange,不影响 D3 刚读完的那个状态。
    await page.keyboard.press('ArrowUp')
    await page.keyboard.type('PIN0')
    await until(async () => JSON.stringify(await markedLines()) === JSON.stringify(['PIN0']), {
      label: '红线换成 PIN0 那一行唯一一条(server 的重报真的到了)',
      timeout: 10_000
    })
    const r = await squigglyReport()
    eq(JSON.stringify(r.lines.slice(0, 4)), JSON.stringify(['PIN0', 'ok one', 'ok two', 'BAD here']), '此刻的前四行')
    eq(r.marks.length, 1, '红线只剩一条(整组覆盖:setModelMarkers 是按 owner 整组换,不是往上叠)')
    eq(r.marks[0].line, 'PIN0', '唯一那条红线落在第 1 行')
  }
)

// 收尾:d.wave 的脏 buffer 丢掉(自动保存此刻是关的,磁盘上那份没被动过)。
await page.click('.ftree__row:has-text("b.wave")')
const dDiscard = page.locator('.editor__guard[aria-label="未保存的改动"] button:has-text("不保存")')
await dDiscard.waitFor({ timeout: 2_000 }).catch(() => {})
if (await dDiscard.count()) await dDiscard.click()

await app.close()
process.exit(report() ? 0 : 1)
