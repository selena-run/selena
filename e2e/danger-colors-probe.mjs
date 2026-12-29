// 危险色与 git 状态色 —— 在**真实应用**里量一遍(此前只在比稿页那张合成页上量过)。
//
// 三组,各自答一个只有真跑才能答的问题:
//   ① 停止按钮的填充色两个主题**同值**吗、白图标在两边都读得出吗
//      (`--danger` 刻意不跟主题翻,因为压在它上面的白图标不翻)。
//   ② 录音脉冲在暗色下**会不会读成一道暗环**。
//      ⚠️ 这条**必须逐像素量,不能算**:`blur` 让边缘强度不再等于「alpha 直接合成到底色」,
//         而"成不成环"问的是**亮度排序**(填充 vs 光晕),对比度公式里根本没有这个信息。
//   ③ `--git-*` 那五档在两个主题下都过 4.5:1 吗、两两分得开吗
//      (文件名是要读的正文文字;而"分得开"是**色相距离**的事,对比度答不了 ——
//       两个色可以对白底同样是 5:1 却撞成一个颜色。用 CIELAB 的 ΔE76,阈值 25。)
//
// 为什么要造一个探针元素而不是去点真的麦克风:录音态要真拿到音频权限。而 CSS 规则
// (`.composer__mic.is-recording`)不依赖祖先,把同样类名的元素放进一个 `background: var(--panel)`
// 的盒子里,量到的就是真实那一颗的像素 —— 底色也对得上(输入区自己没有底色,画在 --panel 上)。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/danger-colors-probe.mjs

import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { check, eq, group, launchApp, ok, report, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const SHOTS = join(process.cwd(), 'e2e', 'shots')
const { app, page } = await launchApp({ seed: defaultSeed(), dpr: 2 })

// ── 工具:WCAG 相对亮度 / CIELAB ─────────────────────────────────────────────
const lin = (c) => {
  const s = c / 255
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}
const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
const cr = (a, b) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p)
  return (x + 0.05) / (y + 0.05)
}
const lab = (rgb) => {
  const [r, g, b] = rgb.map(lin)
  const X = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047
  const Y = 0.2126 * r + 0.7152 * g + 0.0722 * b
  const Z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116)
  const [fx, fy, fz] = [X, Y, Z].map(f)
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)]
}
const deltaE = (a, b) => {
  const [l1, a1, b1] = lab(a)
  const [l2, a2, b2] = lab(b)
  return Math.hypot(l1 - l2, a1 - a2, b1 - b2)
}
const f2 = (n) => n.toFixed(2)

/** 把 <html data-theme> 打成某个主题。 */
async function setTheme(t) {
  await page.evaluate((v) => document.documentElement.setAttribute('data-theme', v), t)
  await sleep(80)
}

/**
 * 造探针台:一个 `background: var(--panel)` 的盒子(复现输入区真实的底色),里面放
 * 停止按钮、录音中的麦克风、以及五个 git 状态色的色样。
 * 动画**定格在 55% 那一帧**(负 delay + paused)—— 那正是光最满的一刻。
 */
async function mountStage() {
  await page.evaluate(() => {
    document.getElementById('__probe')?.remove()
    const box = document.createElement('div')
    box.id = '__probe'
    // z-index 用一个荒谬的大数:这里刻意**不**走 --z-* 那张表 —— 探针不是界面的一部分,
    // 让它参与分层只会污染 css-layers-probe 的第三组断言。
    box.style.cssText =
      'position:fixed;left:24px;top:120px;z-index:999999;display:flex;gap:40px;' +
      'align-items:center;padding:30px 34px;background:var(--panel)'
    box.innerHTML =
      '<button id="__stop" class="composer__send is-stop" type="button"><span style="display:block;width:12px;height:12px;background:#fff"></span></button>' +
      '<button id="__mic" class="composer__mic is-recording" type="button"><span style="display:block;width:12px;height:12px;border:2px solid #fff;border-radius:50%"></span></button>' +
      ['m', 'a', 'u', 'd', 'r']
        .map((k) => `<span id="__git-${k}" style="color:var(--git-${k});font:700 12px monospace">${k.toUpperCase()}文件名</span>`)
        .join('')
    document.body.appendChild(box)
    const mic = box.querySelector('#__mic')
    // 55% × 1.2s = 0.66s。负 delay 把时间轴推到那一点,paused 冻在那儿。
    mic.style.animationDelay = '-0.66s'
    mic.style.animationPlayState = 'paused'
  })
  await sleep(150)
}

/** 沿元素竖直中线往右横切一行,逐像素取 RGB(主进程 capturePage → BGRA 位图)。 */
async function scanRow(sel, pad = 14) {
  const b = await page.evaluate((s) => {
    const r = document.querySelector(s).getBoundingClientRect()
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }
  }, sel)
  return app.evaluate(
    async ({ BrowserWindow }, { b, pad }) => {
      const wc = BrowserWindow.getAllWindows()[0].webContents
      const img = await wc.capturePage({ x: b.x - pad, y: b.y - pad, width: b.w + pad * 2, height: b.h + pad * 2 })
      const size = img.getSize()
      const bmp = img.getBitmap() // BGRA
      const scale = size.width / (b.w + pad * 2)
      const rowY = Math.round((pad + b.h / 2) * scale)
      const row = []
      for (let px = 0; px < size.width; px++) {
        const k = (rowY * size.width + px) * 4
        row.push([bmp[k + 2], bmp[k + 1], bmp[k]])
      }
      return { row, scale, padPx: Math.round(pad * scale), btnW: Math.round(b.w * scale) }
    },
    { b, pad }
  )
}

/** 让浏览器把一个 CSS 颜色值求值成 rgb 三元组(未注册的自定义属性只做 var() 代换,**不求值颜色函数**)。 */
const resolved = (sel, prop) =>
  page.evaluate(
    ([s, p]) => {
      const v = getComputedStyle(document.querySelector(s))[p]
      const m = v.match(/-?[\d.]+/g) || []
      return [+m[0] || 0, +m[1] || 0, +m[2] || 0]
    },
    [sel, prop]
  )

const results = {}
for (const theme of ['light', 'dark']) {
  await setTheme(theme)
  await mountStage()
  const panel = await resolved('#__probe', 'backgroundColor')
  const stop = await resolved('#__stop', 'backgroundColor')
  const mic = await scanRow('#__mic')
  // 填充:按钮右缘往内 3px(躲开图标与抗锯齿);光晕:按钮右缘往外 2px
  const fill = mic.row[mic.padPx + mic.btnW - Math.round(3 * mic.scale)]
  const glow = mic.row[mic.padPx + mic.btnW + Math.round(2 * mic.scale)]
  const git = {}
  for (const k of ['m', 'a', 'u', 'd', 'r']) git[k] = await resolved(`#__git-${k}`, 'color')
  results[theme] = { panel, stop, fill, glow, git }
}

// ── ① 填充档 ────────────────────────────────────────────────────────────────
group('① 停止/录音的填充色 —— 刻意**不**跟主题翻')

await check('D1', '--danger 两个主题同值', () => {
  eq(
    results.light.stop,
    results.dark.stop,
    '填充色不该跟主题翻:压在它上面的白图标不翻,翻了只会让图标在一边看不清'
  )
  eq(results.light.stop, [204, 58, 46], '--danger 应为 #cc3a2e')
})

for (const theme of ['light', 'dark']) {
  await check(`D2·${theme}`, `${theme}:白图标压在填充上 ≥3:1(WCAG 1.4.11 非文本)`, () => {
    const v = cr([255, 255, 255], results[theme].stop)
    // 顺手记一下它也过了正文的 4.5 —— 那是"免费的保险":以后真给按钮配上文字标签不用回头调色。
    ok(v >= 3, `白图标对填充只有 ${f2(v)}:1`)
    console.log(`      \x1b[2m白图标 ${f2(v)}:1(顺带过了正文的 4.5)\x1b[0m`)
  })
}

// ── ② 录音脉冲 ──────────────────────────────────────────────────────────────
group('② 录音脉冲的亮度剖面 —— 会不会读成一道暗环')

for (const theme of ['light', 'dark']) {
  const { fill, glow, panel } = results[theme]
  await check(`D3·${theme}`, `${theme}:亮度从底色到填充**单调**(没有可读成一道环的反转)`, () => {
    const pl = lum(panel)
    const gl = lum(glow)
    const fl = lum(fill)
    console.log(
      `      \x1b[2m底色 ${pl.toFixed(4)} → 光晕 rgb(${glow}) ${gl.toFixed(4)} → 填充 rgb(${fill}) ${fl.toFixed(4)}` +
        ` · 光晕对底 ${f2(cr(glow, panel))}:1\x1b[0m`
    )
    // 判据是**单调**,不是"填充 ≥ 光晕"。第一版写成后者,于是浅色一定假红:
    // 浅色下这三个数是 1.0 → 0.48 → 0.16,一路往下 —— 那是"白底上一颗深红按钮带一层柔影",
    // 完全正常。真正会读成一道环的是**先升后降**:被否掉的硬边环那一档是
    // 0.0152 → 0.2416 → 0.1535,光晕比背景亮很多、又比填充亮 ⇒ 中间出现一道可读的边界。
    // 软光的性质就是从填充向外单调衰减,所以两个主题各自单调、方向相反,都不成环。
    const mono = (pl <= gl + 0.005 && gl <= fl + 0.005) || (pl >= gl - 0.005 && gl >= fl - 0.005)
    ok(mono, `亮度序列不单调:${pl.toFixed(4)} → ${gl.toFixed(4)} → ${fl.toFixed(4)} —— 中间那道反转就是「露黑」`)
  })
}

await check('D4', '暗色下光晕对底色 ≥2.5:1(看得出"它在动")', () => {
  const v = cr(results.dark.glow, results.dark.panel)
  ok(v >= 2.5, `只有 ${f2(v)}:1`)
})

await check('D5', '浅色下光晕比白底**暗** ⇒ 读作阴影(浅色天然不成环)', () => {
  // 这就是"为什么浅色从来没人报露黑":那一边光晕是往下沉的,不是往上跳的。
  const gl = lum(results.light.glow)
  const pl = lum(results.light.panel)
  ok(gl < pl, `光晕亮度 ${gl.toFixed(4)} 不低于底色 ${pl.toFixed(4)}`)
})

// ── ③ git 状态色 ────────────────────────────────────────────────────────────
group('③ git 状态色 —— 两个主题都过 4.5:1,且两两分得开')

const SLOT = { m: 'M 已修改', a: 'A 新增', u: 'U 未跟踪', d: 'D 删除', r: 'R 重命名' }
for (const theme of ['light', 'dark']) {
  await check(`D6·${theme}`, `${theme}:五档全部 ≥4.5:1(文件名是正文文字,WCAG 1.4.3)`, () => {
    const { git, panel } = results[theme]
    const line = Object.keys(SLOT).map((k) => `${k.toUpperCase()} ${f2(cr(git[k], panel))}`).join(' · ')
    console.log(`      \x1b[2m${line}\x1b[0m`)
    const bad = Object.keys(SLOT).filter((k) => cr(git[k], panel) < 4.5).map((k) => `${SLOT[k]} ${f2(cr(git[k], panel))}`)
    eq(bad, [], '这些档过不了 4.5:1')
  })

  await check(`D7·${theme}`, `${theme}:两两 ΔE76 ≥25(对比度答不了"分得开吗")`, () => {
    const { git } = results[theme]
    const ks = Object.keys(SLOT)
    const pairs = []
    let worst = [Infinity, '']
    for (let i = 0; i < ks.length; i++)
      for (let j = i + 1; j < ks.length; j++) {
        const d = deltaE(git[ks[i]], git[ks[j]])
        if (d < worst[0]) worst = [d, `${ks[i].toUpperCase()}↔${ks[j].toUpperCase()}`]
        if (d < 25) pairs.push(`${ks[i].toUpperCase()}↔${ks[j].toUpperCase()} ΔE ${d.toFixed(1)}`)
      }
    console.log(`      \x1b[2m最近一对 ${worst[1]} ΔE ${worst[0].toFixed(1)}\x1b[0m`)
    eq(pairs, [], '这几对撞色了(参照:修之前 A↔U 和 D↔C 的 ΔE 都是 0,即完全同色)')
  })
}

await check('D9', '★ SCM 面板里**文件名**也上色(不只是那个字母 badge)', async () => {
  // 定的是「染文件名」那条路 —— 只给字母上色等于只走了一半:一列字母只在你逐行读时才有用,
  // 扫一眼"哪些文件动了"靠的是颜色。
  // ⚠️ 名字的颜色靠**兄弟选择器**从 badge 的状态类推出来(状态类只存在 badge 上,不重复存一份)。
  //    兄弟选择器最容易被"顺手调整 DOM 顺序"弄坏,而那种坏法在 review 里看不出来 —— 所以这里
  //    造一份真实结构的行来验它,而不是只读 CSS 文本。
  const got = await page.evaluate(() => {
    const host = document.createElement('div')
    host.style.cssText = 'position:fixed;left:-9999px;top:0'
    host.innerHTML = ['M', 'A', 'U', 'D', 'R', 'C']
      .map(
        (s) =>
          `<button class="gitfile"><span class="gitfile__badge gitfile__badge--${s}">${s}</span>` +
          `<span class="gitfile__name" id="nm-${s}">a.ts</span><span class="gitfile__dir">src</span></button>`
      )
      .join('')
    document.body.appendChild(host)
    const probe = document.createElement('span')
    document.body.appendChild(probe)
    const tok = (v) => {
      probe.style.color = v
      return getComputedStyle(probe).color
    }
    const out = {}
    for (const s of ['M', 'A', 'U', 'D', 'R', 'C']) out[s] = getComputedStyle(host.querySelector(`#nm-${s}`)).color
    const want = { M: tok('var(--git-m)'), A: tok('var(--git-a)'), U: tok('var(--git-u)'), D: tok('var(--git-d)'), R: tok('var(--git-r)') }
    want.C = want.D // C 刻意与 D 同色
    const dir = getComputedStyle(host.querySelector('.gitfile__dir')).color
    const muted = tok('var(--muted)')
    host.remove()
    probe.remove()
    return { out, want, dir, muted }
  })
  const bad = Object.keys(got.want).filter((s) => got.out[s] !== got.want[s]).map((s) => `${s}: ${got.out[s]} ≠ ${got.want[s]}`)
  eq(bad, [], '这些状态的文件名没跟着上色(兄弟选择器可能被 DOM 顺序弄坏了)')
  // 路径那半截刻意**不**上色:一行里两段都有色就没有主次,而你要扫的是文件名。
  eq(got.dir, got.muted, '路径那半截应保持 --muted')
})

await check('D8', 'A(新增)与 U(未跟踪)不再是同一个颜色', () => {
  // 这是 B9 ② 的正面回归闸:修之前两者共用 #3fb950,ΔE = 0,颜色这一路编码等于白给。
  for (const theme of ['light', 'dark']) {
    const d = deltaE(results[theme].git.a, results[theme].git.u)
    ok(d >= 25, `${theme} 下 A↔U 只有 ΔE ${d.toFixed(1)}`)
  }
})

// ── 存图 ────────────────────────────────────────────────────────────────────
mkdirSync(SHOTS, { recursive: true })
for (const theme of ['light', 'dark']) {
  await setTheme(theme)
  await mountStage()
  const png = await app.evaluate(async ({ BrowserWindow }) => {
    const img = await BrowserWindow.getAllWindows()[0].webContents.capturePage({
      x: 0,
      y: 100,
      width: 900,
      height: 140
    })
    return img.resize({ width: 1800, quality: 'best' }).toPNG().toString('base64')
  })
  writeFileSync(join(SHOTS, `danger-colors-${theme}.png`), Buffer.from(png, 'base64'))
}
console.log(`\n放大图:${SHOTS}/danger-colors-{light,dark}.png`)

await page.evaluate(() => document.getElementById('__probe')?.remove())
await app.close()
process.exit(report() ? 0 : 1)
