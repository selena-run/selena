// ─────────────────────────────────────────────────────────────────────────────
// **点光标(point)能不能在只读 DOM 上走** —— 阶段 1 动手之前的路线探针
// ─────────────────────────────────────────────────────────────────────────────
//
// 它回答一个问题,而这个问题决定 renderer/point.ts 怎么写:
//
//   Chromium 的 `Selection.modify()` 在**不可编辑**的内容上到底动不动?
//
// 两条路线,代价差得很远:
//   ① **能动** ⇒ 直接用 `selection.modify(alter, direction, granularity)`。粒度
//      (character / word / line / lineboundary / documentboundary)由浏览器算,
//      换行、中日文、emoji、`white-space: pre-wrap` 的软换行全都不用我们操心。
//   ② **不能动** ⇒ 退到 `document.caretRangeFromPoint(x, y ± 行高)` 自己算。那条路
//      **反而更贴 emacs**(天然带 temporary-goal-column:上下移动时保住列),但换行、
//      RTL、以及"这一行到底多高"全得自己判。
//
// ⚠️ **为什么不用 e2e/harness.mjs 起 Selena**:这个问题跟 Selena 一个字的关系都没有,
//    它问的是**这一版 Chromium 的行为**。起整个应用要先 build `out/`,而 `out/` 是与
//    另一条会话共用的资源。一个五十行的空白页给出同样的答案,还不用碰任何人的东西。
//
// ⚠️ 铁律 7(harness 文首):直接起 Electron 的脚本一律从 probe-sandbox 取 cwd/env。
//    这个探针不起 SDK、不写会话,但规矩是机制不是判断 —— 照走。
//
// 跑:`node e2e/point-probe.mjs`

import { _electron as electron } from 'playwright-core'
import { writeFileSync } from 'fs'
import { join } from 'path'
import { probeSandbox } from './probe-sandbox.mjs'

const sbx = probeSandbox({ linkClaude: false, label: 'point' })

// 一个**尽量像对话记录**的只读页面:多个气泡、软换行、中英混排、一段代码块。
// 软换行是重点 —— 「上一行 / 下一行」在 emacs 里是逻辑行,在浏览器里 `line` 粒度走的是
// **视觉行**,而对话正文全是软换行。这两者不一样,得当场看清楚。
const PAGE = `<!doctype html>
<meta charset="utf-8">
<style>
  body { margin: 0; font: 14px/1.6 -apple-system, sans-serif; }
  .chat__log { width: 380px; padding: 12px; }
  .chat__row { padding: 6px 0; white-space: pre-wrap; }
  pre { background: #eee; padding: 6px; margin: 4px 0; }
</style>
<div class="chat__log">
  <div class="chat__row" id="r1">第一个气泡。这一段刻意写得长一点,好让它在三百八十像素宽的容器里软换行,这样才量得出 line 粒度走的是视觉行还是逻辑行。</div>
  <div class="chat__row" id="r2">第二个气泡 with some English words mixed in.
第二行是硬换行。
<pre>const x = 1
const y = 2</pre></div>
  <div class="chat__row" id="r3">第三个气泡,短的。</div>
  <div class="chat__row" id="g1">abcdefghijklmnopqrst</div>
  <div class="chat__row" id="g2">ab</div>
  <div class="chat__row" id="g3">abcdefghijklmnopqrst</div>
  <div class="chat__row" id="w1">${'一二三四五六七八九十'.repeat(12)}</div>
</div>`

writeFileSync(join(sbx.dir, 'page.html'), PAGE)
writeFileSync(
  join(sbx.dir, 'package.json'),
  JSON.stringify({ name: 'point-probe', main: 'main.cjs' })
)
writeFileSync(
  join(sbx.dir, 'main.cjs'),
  `const { app, BrowserWindow } = require('electron')
app.whenReady().then(() => {
  const w = new BrowserWindow({ width: 500, height: 700, show: false })
  w.loadFile(require('path').join(__dirname, 'page.html'))
})
app.on('window-all-closed', () => app.quit())`
)

const rows = []
const note = (name, got, verdict) => rows.push({ name, got, verdict })

const app = await electron.launch({ args: [sbx.dir], cwd: sbx.cwd, env: sbx.env })
const page = await app.firstWindow()
await page.waitForLoadState('domcontentloaded')

// 页面里的小工具:把 point 放到某个气泡的开头,然后按粒度走 N 步,报告落点。
await page.evaluate(() => {
  /** 一个 Range 的可读地址:落在哪个 .chat__row、该行文本里的第几个字符、前后各几个字。 */
  window.__where = () => {
    const s = getSelection()
    if (!s || s.rangeCount === 0) return { row: null, offset: -1, text: '(没有选区)' }
    const r = s.getRangeAt(0)
    const el = r.startContainer.nodeType === 3 ? r.startContainer.parentElement : r.startContainer
    const row = el?.closest?.('.chat__row')
    const t = r.startContainer.textContent ?? ''
    return {
      row: row?.id ?? null,
      offset: r.startOffset,
      collapsed: r.collapsed,
      // 落点前后各 8 个字 —— 光看 offset 判断不了"它到底走到哪儿了"
      around: `${t.slice(Math.max(0, r.startOffset - 8), r.startOffset)}⟨${t.slice(r.startOffset, r.startOffset + 8)}`,
      selected: s.toString().slice(0, 40)
    }
  }
  /** 把 point 塞进 #<id> 的第一个文本节点的第 off 个字符处。 */
  window.__put = (id, off) => {
    const el = document.getElementById(id)
    const tn = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode()
    const s = getSelection()
    s.removeAllRanges()
    const r = document.createRange()
    r.setStart(tn, off)
    r.collapse(true)
    s.addRange(r)
    return window.__where()
  }
  window.__mod = (alter, dir, gran, n = 1) => {
    const s = getSelection()
    for (let i = 0; i < n; i++) s.modify(alter, dir, gran)
    return window.__where()
  }
  /** 把选区原样重摆一遍(point.ts 的 restore 就是这么摆的)。`clear` = 先清掉。 */
  window.__again = (clear = true) => {
    const s = getSelection()
    const [a, ao, f, fo] = [s.anchorNode, s.anchorOffset, s.focusNode, s.focusOffset]
    if (clear) s.removeAllRanges()
    s.setBaseAndExtent(a, ao, f, fo)
  }
  window.__focus = () => getSelection().focusOffset
})

// ── ① 只读内容里塞得进一个折叠选区吗 ────────────────────────────────────────
{
  const at = await page.evaluate(() => window.__put('r1', 0))
  note(
    '① 只读 div 里放得下一个折叠 point',
    JSON.stringify(at),
    at.row === 'r1' && at.offset === 0 && at.collapsed ? 'PASS' : 'FAIL'
  )
}

// ── ② modify('move', …, 'character') 动不动 ─────────────────────────────────
{
  await page.evaluate(() => window.__put('r1', 0))
  const at = await page.evaluate(() => window.__mod('move', 'forward', 'character', 3))
  note(
    "② move × character × 3",
    JSON.stringify(at),
    at.offset === 3 ? 'PASS' : 'FAIL —— 折叠选区在只读内容里不动,要走 caretRangeFromPoint'
  )
}

// ── ③ 'line' 粒度:走的是视觉行还是逻辑行 ───────────────────────────────────
//    对话正文全是软换行,这一条决定 ⌃N 的手感。
{
  await page.evaluate(() => window.__put('r1', 0))
  const at = await page.evaluate(() => window.__mod('move', 'forward', 'line', 1))
  note(
    "③ move × line × 1(r1 是软换行的长段)",
    JSON.stringify(at),
    at.offset > 0 && at.row === 'r1'
      ? 'PASS(视觉行 —— 停在同一个气泡内部)'
      : at.row && at.row !== 'r1'
        ? '注意:一步就跨出了这个气泡'
        : 'FAIL —— line 粒度不动'
  )
}

// ── ④ 走到气泡末尾之后,会不会自己跨进下一个气泡 ───────────────────────────
//    这条决定「⌃N 一直按下去」是不是能顺着对话往下走,还是要我们自己接。
{
  await page.evaluate(() => window.__put('r1', 0))
  const at = await page.evaluate(() => window.__mod('move', 'forward', 'line', 12))
  note(
    '④ move × line × 12(要走出 r1)',
    JSON.stringify(at),
    at.row && at.row !== 'r1' ? `PASS(自己跨到了 ${at.row})` : '要自己接跨气泡'
  )
}

// ── ⑤ extend:mark 之后移动能不能长出选区(「用命令选文字」的地基)─────────
{
  await page.evaluate(() => window.__put('r1', 0))
  const at = await page.evaluate(() => window.__mod('extend', 'forward', 'character', 6))
  note(
    '⑤ extend × character × 6',
    JSON.stringify(at),
    at.selected.length === 6 ? `PASS(选中「${at.selected}」)` : `FAIL —— 只读内容上 extend 不长选区`
  )
}

// ── ⑥ extend × line:整行整行地选 ───────────────────────────────────────────
{
  await page.evaluate(() => window.__put('r1', 0))
  const at = await page.evaluate(() => window.__mod('extend', 'forward', 'line', 2))
  note('⑥ extend × line × 2', JSON.stringify(at), at.selected.length > 6 ? 'PASS' : 'FAIL')
}

// ── ⑦ lineboundary(⌃A / ⌃E)─────────────────────────────────────────────────
{
  await page.evaluate(() => window.__put('r1', 20))
  const home = await page.evaluate(() => window.__mod('move', 'backward', 'lineboundary'))
  const end = await page.evaluate(() => window.__mod('move', 'forward', 'lineboundary'))
  note(
    '⑦ lineboundary 前/后(⌃A / ⌃E)',
    `行首→${home.offset} 行尾→${end.offset}`,
    end.offset > home.offset ? 'PASS' : 'FAIL'
  )
}

// ── ⑧ word(⌥F / ⌥B):中英混排下的表现 ─────────────────────────────────────
{
  await page.evaluate(() => window.__put('r2', 0))
  const at = await page.evaluate(() => window.__mod('move', 'forward', 'word', 3))
  note('⑧ move × word × 3(中英混排)', JSON.stringify(at), at.offset > 0 ? 'PASS' : 'FAIL')
}

// ── ⑨ 光标画不画得出来:一个折叠 Range 有没有可用的 client rect ─────────────
//    只读内容里浏览器**不画**插入符,所以我们要自己画一根 1px 的竖条 —— 前提是
//    量得到它的位置。getClientRects() 对折叠 Range 常常返回空列表,那时得退到
//    getBoundingClientRect(),而后者对折叠 Range 也可能是全零。
{
  const box = await page.evaluate(() => {
    window.__put('r1', 10)
    const r = getSelection().getRangeAt(0)
    const rects = [...r.getClientRects()]
    const b = r.getBoundingClientRect()
    return {
      rectCount: rects.length,
      first: rects[0] ? { x: Math.round(rects[0].x), y: Math.round(rects[0].y), h: Math.round(rects[0].height) } : null,
      bounding: { x: Math.round(b.x), y: Math.round(b.y), h: Math.round(b.height) }
    }
  })
  note(
    '⑨ 折叠 Range 量得到位置吗(自绘光标的前提)',
    JSON.stringify(box),
    box.bounding.h > 0 || box.first ? 'PASS' : 'FAIL —— 要靠 setEnd(+1 字符) 撑出一个矩形再取'
  )
}

// ── ⑩ caretRangeFromPoint 兜底路线通不通 ───────────────────────────────────
{
  const ok = await page.evaluate(() => {
    window.__put('r1', 10)
    const b = getSelection().getRangeAt(0).getBoundingClientRect()
    const r = document.caretRangeFromPoint(b.x + 1, b.y + b.height + 10)
    if (!r) return null
    const el = r.startContainer.nodeType === 3 ? r.startContainer.parentElement : r.startContainer
    return { row: el?.closest?.('.chat__row')?.id ?? null, offset: r.startOffset }
  })
  note(
    '⑩ caretRangeFromPoint(兜底路线)',
    JSON.stringify(ok),
    ok && ok.offset >= 0 ? 'PASS' : 'FAIL —— 两条路都不通,得换设计'
  )
}

// ── ⑪ 上下走的那一列谁记着、什么时候忘 ──────────────────────────────────────
//    g1 第 12 列往下走两行,中间隔着只有两个字的 g2。选区不动它,列就还在;清掉重摆就忘;
//    正选着时不清、原样重摆,它当没摆过 —— 所以要它忘就得先清。
{
  const col = (alter, between) =>
    page.evaluate(
      ([alter, between]) => {
        window.__put('g1', 12)
        window.__mod(alter, 'forward', 'line')
        if (between === 'again') window.__again()
        if (between === 'again-no-clear') window.__again(false)
        if (between === 'char') {
          window.__mod(alter, 'backward', 'character')
          window.__mod(alter, 'forward', 'character')
        }
        window.__mod(alter, 'forward', 'line')
        return window.__focus()
      },
      [alter, between]
    )
  const got = []
  for (const alter of ['move', 'extend']) for (const b of ['', 'again', 'char']) got.push(await col(alter, b))
  got.push(await col('extend', 'again-no-clear'))
  note(
    '⑪ 列:不碰 / 清掉重摆 / 左右挪过(移动、选中各一遍)/ 选中时不清重摆',
    JSON.stringify(got),
    JSON.stringify(got) === '[12,2,2,12,2,2,12]' ? 'PASS' : 'FAIL —— point.ts 的 KEEPS_SEL 靠的就是这几条'
  )
}

// ── ⑫ 软换行处:选区一重摆,「这一行末尾」就变成「下一行开头」 ─────────────────
//    连按三下 ⌃E:不碰选区就钉在第一行末尾,每次重摆就一行行往下掉。
{
  const ends = (again) =>
    page.evaluate((again) => {
      window.__put('r1', 2)
      return [1, 2, 3].map(() => {
        window.__mod('move', 'forward', 'lineboundary')
        const at = window.__focus()
        if (again) window.__again()
        return at
      })
    }, again)
  const [keep, lose] = [await ends(false), await ends(true)]
  note(
    '⑫ 软换行的行尾连按 ⌃E:不碰 / 每次重摆',
    `${JSON.stringify(keep)} / ${JSON.stringify(lose)}`,
    new Set(keep).size === 1 && lose[1] > lose[0] ? 'PASS' : 'FAIL —— point.ts 的 tail 靠的就是这一条'
  )
}

// ── ⑬ 软换行处:一个地址两个框,浏览器自己记着算哪一行 ─────────────────────────
//    w1 通篇是字,折行的地方前一行末尾和后一行开头是同一个位置。它不往外说算哪一行,接着按一记 ⌃E
//    就看得出来:不动 = 算上一行末尾,往下掉 = 算下一行开头。正选着时它不记,只看光标在选区哪一头。
{
  const got = await page.evaluate(() => {
    const put = (at) => window.__put('w1', at)
    const go = (alter, dir, gran) => window.__mod(alter, dir, gran) && window.__focus()
    const tail = (alter = 'move') => {
      const at = window.__focus()
      return go(alter, 'forward', 'lineboundary') === at
    }
    put(2)
    const line = go('move', 'forward', 'lineboundary')
    const tops = [...getSelection().getRangeAt(0).getClientRects()].map((r) => r.top)
    const out = { '两个框,一上一下': tops.length === 2 && tops[1] > tops[0], '⌃E 算行尾': tail() }
    put(line)
    out['放上去算行首'] = !tail()
    put(line + 1)
    go('move', 'backward', 'character')
    out['左右走到算行首'] = !tail()
    put(0)
    go('move', 'forward', 'line')
    out['从行首往下走算行首'] = window.__focus() === line && !tail()
    put(2)
    go('move', 'forward', 'lineboundary')
    go('move', 'forward', 'line')
    go('move', 'backward', 'line')
    out['从行尾走回来算行尾'] = window.__focus() === line && tail()
    put(0)
    go('extend', 'forward', 'line')
    out['往下选着:行首也被当成行尾,⌃E 走不动'] = window.__focus() === line && tail('extend')
    put(line * 3)
    const ups = [go('extend', 'backward', 'line'), go('extend', 'backward', 'line')]
    out['往上选着:⌃P 漏走一行'] = JSON.stringify(ups) === JSON.stringify([line * 2, 0])
    return out
  })
  const bad = Object.keys(got).filter((k) => !got[k])
  note(
    '⑬ 软换行处算哪一行',
    bad.length ? `不符:${bad.join(' / ')}` : Object.keys(got).join(' / '),
    bad.length ? 'FAIL —— point.ts 的 noteSide / torn 靠的就是这几条' : 'PASS'
  )
}

await app.close()

const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - String(s).length))
console.log('\n点光标路线探针 —— Chromium 在只读 DOM 上的行为\n')
for (const r of rows) console.log(`  ${pad(r.name, 46)} ${pad(r.verdict, 12)} ${r.got}`)

const fails = rows.filter((r) => String(r.verdict).startsWith('FAIL'))
console.log(
  fails.length === 0
    ? '\n结论:走 Selection.modify(路线①)。\n'
    : `\n结论:${fails.length} 条不通 —— 看上面每条 FAIL 后面那句,决定退到哪条路。\n`
)
