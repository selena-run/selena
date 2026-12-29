// 「绕按钮那一株藤」改绕**头像**的**视觉预览器**(不是验收脚本 —— 验收在 butler-hanger-probe.mjs)。
//
// 起因:2026-08-06 秘书按钮幽灵化(只剩一张 18px 的脸),而藤还照着旧的 30×26 按钮盒
// 外扩 4.2 画,主茎离头像边缘 8~10px ⇒ 读成「绕着一团空气转」。
// 候选由 e2e/butler-crown-face-gen.py 生成;这里在**真应用**里逐版换上去拍图,拍完即撤,
// 一个字都不进仓库 —— 定稿那一版才折回 butler-crown-gen.py 并整段替换 butler-hanger.tsx。
//
// 为什么不写个 HTML mockup:藤的读感取决于它和**真头像字形 + 那圈 outline + 真标题栏底色**
// 的关系,mockup 复刻不出来,拿它拍板必翻车(butler-head-preview.mjs 同一条经验)。
//
// 跑法:node e2e/tools/butler-crown-preview.mjs(需要先 npx electron-vite build)
// 产物:e2e/shots/crown-*.png + crown-compare.png

import { mkdirSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, openDrawer, sleep } from '../harness.mjs'
import { defaultSeed } from '../seeds.mjs'

const OUT = join(process.cwd(), 'e2e', 'shots')
mkdirSync(OUT, { recursive: true })

// 生成器出的是**给 TSX 贴的**片段(`className=`),注进真 DOM 前要换回 `class=` ——
// 不换的话 SVG 是画得出来的,但一个 class 都不生效,整株变成默认黑色填充(踩过)。
const cand = (name) => {
  const c = join(OUT, `crown-${name}-crown.svg.txt`)
  const l = join(OUT, `crown-${name}-link.svg.txt`)
  if (!existsSync(c)) throw new Error(`缺 ${c} —— 先跑 python3 e2e/tools/butler-crown-gen.py`)
  const dom = (s) => readFileSync(s, 'utf8').replaceAll('className=', 'class=')
  return { crown: dom(c), link: dom(l) }
}

// 藤一开,头像自己那圈 outline(1.5px @ offset 2 ⇒ 外沿半径 12.5)就和主茎抢同一圈位置。
// 贴得近的两版把它撤掉:藤本身就是「面板开着」的信号,两圈叠着是噪音。
const NO_RING = `:root[data-hanger='v3'] .titlebar__butler-btn.is-active .titlebar__butler-face { outline: none; }`
// 呼吸(她正在办事)那一帧:2.6s 的 butler-btn-breathe,负延时 −1.3s + 暂停 = 停在 50%,
// 也就是 scale(1.1) + 光晕最浓的**峰值**。要卡的就是这一帧 —— 茎离脸最近的时候。
const BREATHE_PEAK = `.titlebar__butler-btn.is-working .titlebar__butler-face {
  animation-delay: -1.3s !important; animation-play-state: paused !important; }`

const VARIANTS = [
  // ⓪ 不注入任何东西 = 仓库里**当前落地**的那一株。改完拿它和 ② 对一眼,确认贴进 TSX 的
  //    那段死路径和生成器出的是同一个东西(手工整段替换,值得花一次截图去证)。
  ['0-now', '⓪ 落地后的现状(butler-hanger.tsx 里那段死路径,不注入)', null, '', false],
  ['0-now-breathe', '⓪ 落地后 + 呼吸峰值 —— 头像 scale(1.1) + 光晕,茎内缘 10.70 vs 峰值 9.9', null, BREATHE_PEAK, true],
  ['1-ring', '① 贴圈 —— 从下巴兜过去、沿左脸爬到头顶,整株仍在 outline 外面(离脸 4.4px),一片脸都不碰', 'ring', '', false],
  ['2-hug', '② 抱头(选定)—— 主茎贴到离脸 2.6px,3 片小叶搭在她的轮廓上;outline 撤掉', 'hug', NO_RING, false],
  ['2-hug-breathe', '② 呼吸峰值 —— 她正在办事:头像 scale(1.1) + 光晕。茎内缘 10.70 vs 峰值 9.9,净空 0.8px', 'hug', NO_RING + BREATHE_PEAK, true],
  ['3-wrap', '③ 缠绕 —— ② 再加:9 点那一段主茎真的横过左脸(最深进去 4.3px);outline 撤掉', 'wrap', NO_RING, false]
]

const M = await launchApp({ seed: defaultSeed(), dpr: 3 })
const errs = []
M.page.on('pageerror', (e) => errs.push('PAGEERROR: ' + e.message))
await openDrawer(M.page)
await sleep(900)

// 走真实设置界面切到「青藤铺满」(和 butler-hanger-probe.mjs 同一条路)
await M.page.locator('.titlebar__icon-btn[aria-label="设置"]').click()
await M.page.waitForSelector('.settings', { timeout: 8000 })
await M.page.locator('.settings__nav .settings__navitem', { hasText: '助理' }).first().click()
await M.page.waitForSelector('[id$="hanger"]', { timeout: 8000 })
await M.page.getByRole('radio', { name: '青藤铺满', exact: true }).click()
await M.page.getByRole('radio', { name: '摆落', exact: true }).click()
await sleep(300)
await M.page.locator('.perm-overlay[aria-label="设置"] .settings__x').click()
await M.page.waitForSelector('.perm-overlay[aria-label="设置"]', { state: 'detached', timeout: 8000 })
await sleep(700)

const geo = await M.page.evaluate(() => {
  const b = document.querySelector('.titlebar__butler-btn').getBoundingClientRect()
  const f = document.querySelector('.titlebar__butler-face').getBoundingClientRect()
  const c = document.querySelector('.bhang__crown')
  return {
    btn: { cx: +(b.x + b.width / 2).toFixed(1), bottom: +b.bottom.toFixed(1), w: b.width, h: b.height },
    face: { w: +f.width.toFixed(1), h: +f.height.toFixed(1), cx: +(f.x + f.width / 2).toFixed(1), cy: +(f.y + f.height / 2).toFixed(1) },
    crown: c ? getComputedStyle(c).display : 'MISSING'
  }
})
console.log('按钮盒', geo.btn.w + '×' + geo.btn.h, ' 头像', geo.face.w + '×' + geo.face.h, ' 藤层', geo.crown)
if (geo.crown !== 'block') throw new Error('没切到青藤档,crown 不可见')

for (const [name, , key, css, working] of VARIANTS) {
  await M.page.evaluate(
    ({ v, extra, working }) => {
      document.getElementById('__preview')?.remove()
      if (extra) {
        const el = document.createElement('style')
        el.id = '__preview'
        el.textContent = extra
        document.head.appendChild(el)
      }
      document.querySelector('.titlebar__butler-btn').classList.toggle('is-working', working)
      const crown = document.querySelector('.bhang__crown')
      const link = document.querySelector('.bhang__link')
      // 头一次进来先把原样存起来,做 ⓪ 对照用
      if (!window.__orig) window.__orig = { crown: crown.innerHTML, link: link.innerHTML }
      const parse = (s) => new DOMParser().parseFromString(s, 'image/svg+xml').documentElement.innerHTML
      crown.innerHTML = v ? parse(v.crown) : window.__orig.crown
      link.innerHTML = v ? parse(v.link) : window.__orig.link
    },
    { v: key ? cand(key) : null, extra: css, working }
  )
  await sleep(450)
  // 只裁按钮那一带:头像上下各留一截,连面板顶边一起看(藤是从那儿搭上来的)
  await M.page.screenshot({
    path: join(OUT, `crown-${name}.png`),
    clip: { x: geo.btn.cx - 48, y: 0, width: 96, height: 72 }
  })
  console.log(`  ✓ crown-${name}.png`)
}

// ── 拼对比大图 ───────────────────────────────────────────────────────────────
// data: URI 内联,不用 file://(渲染层 CSP 是 `img-src 'self' data: selena-img:`)。
// 只拼这几格(全部五格是 3 行,一定超出窗口高度 —— 覆盖层 overflow:auto,超出的部分是**滚**
// 出去的、不在布局里,clip 怎么算都拍不到)。SHEET_ONLY=2-hug,2-hug-breathe 就能放大看两格。
const ONLY = process.env.SHEET_ONLY ? process.env.SHEET_ONLY.split(',') : null
const sheet = VARIANTS.filter(([name]) => !ONLY || ONLY.includes(name)).map(([name, label]) => ({
  label,
  data: readFileSync(join(OUT, `crown-${name}.png`)).toString('base64')
}))
await M.page.evaluate((items) => {
  const wrap = document.createElement('div')
  wrap.id = '__sheet'
  wrap.style.cssText = `position:fixed;inset:0;z-index:99999;background:#f2f2f4;padding:18px;
    display:grid;grid-template-columns:repeat(2,440px);gap:14px 20px;justify-content:start;align-content:start;
    font:13px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;color:#16151c;overflow:hidden`
  wrap.innerHTML = items
    .map(
      (it) =>
        `<div><div style="font-weight:600;margin:0 0 6px 2px">${it.label}</div>` +
        `<div style="background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 2px 10px -4px rgba(0,0,0,.3)">` +
        `<img src="data:image/png;base64,${it.data}" style="width:440px;display:block;image-rendering:auto"></div></div>`
    )
    .join('')
  document.body.appendChild(wrap)
}, sheet)
await sleep(600)
const box = await M.page.evaluate(() => {
  const last = document.querySelector('#__sheet > div:last-child').getBoundingClientRect()
  return { bottom: Math.ceil(last.bottom), vh: window.innerHeight, vw: window.innerWidth }
})
if (box.bottom + 18 > box.vh) console.log(`  ⚠️ 拼图超出窗口(${box.bottom + 18} > ${box.vh})`)
await M.page.screenshot({
  path: join(OUT, 'crown-compare.png'),
  clip: { x: 0, y: 0, width: Math.min(936, box.vw), height: Math.min(box.bottom + 18, box.vh) }
})
console.log('  ✓ crown-compare.png(对比大图)')
console.log('page errors:', errs.length ? errs : '(none)')
await M.app.close()
