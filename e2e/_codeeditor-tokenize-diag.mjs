// 诊断(不是守卫):代码标签 CodeEditor 打开 / 换文件之后,首屏语法着色要多久才到。
//
// `node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a env TD_IDLE=never node e2e/_codeeditor-tokenize-diag.mjs`
//
// 和 _tooldetail-tokenize-diag.mjs 是一对,那份测的是对话里的 diff 弹窗。背景见
// 设计文档。CodeEditor 只建一次编辑器,换文件走
// setValue + setModelLanguage(不是 setModel),所以三种入口分开测:
//   首次挂载(a.py)· 同语言换文件(b.py)· 换语言(c.ts)· 换回(a.py)
// 每 50ms 采一次可见行里出现了几种 mtk 颜色类:只有 1 种 = 没着色。
//
// TD_IDLE=never:不带 timeout 的 rIC 一律不执行 —— 等价于"滚完 2s 内永远等不到 idle"的
// 最坏情况,看首屏颜色是不是**只**靠后台着色。不设 = 正常 rIC。
// TD_WHEEL=<ms>:每次点文件前先在编辑器上滚一下滚轮,隔 <ms> 再点(真实场景)。

import { writeFileSync } from 'fs'
import { join } from 'path'
import { launchApp, sleep, clickPanelToggle } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

const P = projects()
const pySrc = (tag) =>
  Array.from({ length: 120 }, (_, i) =>
    i % 5 === 0
      ? `# ${tag} comment line ${i}`
      : i % 5 === 1
        ? `def fn_${tag}_${i}(x, y=None):`
        : i % 5 === 2
          ? `    if x is not None and y:`
          : i % 5 === 3
            ? `        return "${tag}-%d" % (x + ${i})`
            : `    for k in range(${i}): pass`
  ).join('\n')
const tsSrc = Array.from({ length: 120 }, (_, i) =>
  i % 4 === 0
    ? `// c comment ${i}`
    : i % 4 === 1
      ? `export function f${i}(x: number): string {`
      : i % 4 === 2
        ? `  return "v" + (x + ${i}).toFixed(2)`
        : `}`
).join('\n')
writeFileSync(join(P.dirA, 'a.py'), pySrc('a'))
writeFileSync(join(P.dirA, 'b.py'), pySrc('b'))
writeFileSync(join(P.dirA, 'c.ts'), tsSrc)

const L = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': { version: 1, tabs: [], activeTabId: null }
  }
})
const { page } = L
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

const mode = process.env.TD_IDLE || ''
await page.evaluate((mode) => {
  const orig = window.requestIdleCallback.bind(window)
  window.requestIdleCallback = (cb, opts) => {
    if (mode === 'never' && !(opts && opts.timeout)) return 0
    return orig(cb, opts)
  }
}, mode)

await clickPanelToggle(page, '展开预览')
await page.waitForSelector('.pane--preview .tab--code.is-active', { timeout: 10_000 })

// 换文件时 DOM 里可能短暂还是上一份 —— 拿第一行文字认人,认到了才开始算"着色"。
const sample = (needle) =>
  page.evaluate((needle) => {
    const ed = document.querySelector('.pane--preview .editor__monaco')
    const lines = ed ? [...ed.querySelectorAll('.view-line')] : []
    // Monaco 把空格画成 \u00a0
    const mine = lines.some((l) => l.textContent.replace(/\u00a0/g, ' ').includes(needle))
    const cls = new Set(
      lines.flatMap((l) => [...l.querySelectorAll('span span')].flatMap((s) => s.className.match(/\bmtk\d+/g) ?? []))
    )
    return { lines: lines.length, mine, kinds: cls.size, names: [...cls].sort().join(' ') }
  }, needle)

async function openAndWatch(name, needle, label) {
  if (process.env.TD_WHEEL) {
    const ed = page.locator('.pane--preview .editor__monaco')
    if (await ed.count()) {
      const box = await ed.boundingBox()
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await page.mouse.wheel(0, 30)
      await sleep(30)
      await page.mouse.wheel(0, -30)
      await sleep(Number(process.env.TD_WHEEL))
    }
  }
  const t0 = Date.now()
  await page.click(`.ftree__row:has-text("${name}")`)
  let firstMine = null
  let firstColored = null
  const timeline = []
  let last = ''
  while (Date.now() - t0 < 6000) {
    const s = await sample(needle)
    const t = Date.now() - t0
    const key = `${s.lines}|${s.mine}|${s.kinds}`
    if (key !== last) timeline.push(`${t}ms lines=${s.lines} mine=${s.mine} kinds=${s.kinds} [${s.names}]`)
    last = key
    if (firstMine === null && s.mine) firstMine = t
    if (firstColored === null && s.mine && s.kinds >= 3) firstColored = t
    if (firstColored !== null && t - firstColored > 300) break
    await sleep(50)
  }
  console.log(`\n[${label}] shown@${firstMine}ms colored@${firstColored}ms`)
  for (const l of timeline) console.log('   ', l)
  await sleep(600)
}

console.log(`TD_IDLE=${mode || '(正常)'} TD_WHEEL=${process.env.TD_WHEEL || '-'}`)
await openAndWatch('a.py', 'a comment line 0', '首次挂载 a.py')
await openAndWatch('b.py', 'b comment line 0', '同语言换文件 b.py')
await openAndWatch('c.ts', 'c comment 0', '换语言 c.ts')
await openAndWatch('a.py', 'a comment line 0', '换回 a.py')
await L.app.close().catch(() => {})
process.exit(0)
