// 「跑测试时别打扰我」的证据探针 —— `npm run e2e:invisible`
//
// 后台模式(harness 默认)要同时成立两件事,缺一件这功能就不成立:
//   ① 屏幕上一个像素都没有 —— 拿 CoreGraphics 的窗口列表问,不是靠读代码推。
//   ② 渲染一点没打折 —— 让窗口"看不见"的几种做法里有真会掉帧的(offscreen 渲染;脱开调试器
//      时 minimize/hide 也会把 WebContents 标成 hidden、rAF 停摆),那时整套断言里靠帧的那些
//      (逐帧分析、像素采样、瞬时界面态截图)会静静地测在陈旧的帧上 —— 没有报错,只有假绿。
//
// ⚠️ **②抓不到"谁把 minimize 加回去"** —— 这一点做过变异验证,别再误以为它能:Playwright 的
// CDP 连接一挂上,最小化的窗口照样报 visible、rAF 照样 60/s(关焦点模拟、detach 额外 session
// 都改不了,主连接就是驱动通道),于是把旧做法加回去这里照样全绿。那道闸只能在源码层,见
// src/main/background-window.test.ts。②在这儿的作用是另一种:守住"看不见"这件事**没有**以
// 掉帧为代价(比如哪天有人换成 offscreen 渲染,或 Electron/Playwright 不再遮这层)。
// 真正会在这里变红的回归是**漏了个 `show()`**:那时窗口真在屏幕上,①红。
//
// ⚠️ ①的非空虚证明:先断言"整机 onscreen 的窗口 > 0"(说明这个判据本身有效、拿得到数据),
// 再断言"本应用名下一个都不在屏幕上"。少了前半句,`swift` 出错回空数组也会让后半句"通过"。
// 想在**同一个 pid 上**再验一次灵敏度(真 show 一下,看判据是否立刻翻成 onscreen):
// `SELENA_PROBE_FLASH=1 npm run e2e:invisible` —— 那会在你屏幕上闪一下窗口,所以默认不跑。
import { execFileSync } from 'child_process'
// 这支的题目**就是**后台那条路,所以要把它要回来 —— 2026-08-31 起 harness 在非 darwin 上
// 默认走前台(理由见 harness 里 wantBackground 那段:VM 里后台会让 rAF 掉到 1.3/s)。
// 不设这一句的话,下面每一条"看不见时……"量的都是一个**看得见**的窗口,会绿得毫无意义。
process.env.SELENA_E2E_BACKGROUND = '1'

import { launchApp, check, report, ok, eq, sleep, skip } from './harness.mjs'

const SWIFT = 'e2e/onscreen.swift'

/**
 * 源码层检查(IV6~IV9)要扫的 `.mjs`:`e2e/` 下的,加上可选的本地目录 `private/e2e/` 下的(清单目录表同 run-all,
 * 来自 probes.mjs 的 probeSets)。返回 `{ f, dir }[]`,`f` 是文件名。
 */
async function probeMjs() {
  const { readdirSync } = await import('fs')
  const { probeSets } = await import('./probes.mjs')
  return (await probeSets()).flatMap(({ dir }) => readdirSync(dir).filter((f) => f.endsWith('.mjs')).map((f) => ({ f, dir })))
}

/** 窗口列表(不传 pid = 整机)。`swift` 不在就返回 null,让调用方 skip 而不是判失败。 */
function windows(pid) {
  try {
    const out = execFileSync('swift', pid ? [SWIFT, String(pid)] : [SWIFT], {
      encoding: 'utf8',
      timeout: 60_000,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    return JSON.parse(out.trim())
  } catch {
    return null
  }
}

const onscreen = (ws) => ws.filter((w) => w.onscreen)

const { app, page } = await launchApp({})
const pid = await app.evaluate(() => process.pid)

// ── ① 屏幕上有没有它 ─────────────────────────────────────────────────────────
const all = windows()
if (!all) {
  skip('IV1', '后台模式下屏幕上一个窗口都没有', '这台机器上没有 swift(Xcode 命令行工具),拿不到窗口列表')
} else {
  await check('IV1', '后台模式下屏幕上一个窗口都没有', async () => {
    ok(onscreen(all).length > 0, `判据本身要有效:整机 onscreen 的窗口数 > 0(实测 ${onscreen(all).length})`)
    const mine = windows(pid) ?? []
    const shown = onscreen(mine)
    eq(shown.length, 0, `本应用在屏幕上的窗口数(总窗口 ${mine.length} 个)`)
  })
}

// ── ② 看不见,但渲染一点没打折 ────────────────────────────────────────────────
//
// ⚠️ **这一节只在 macOS 上成立,不是探针的毛病。** 2026-08-31 在 colima VM(Linux + Xvfb,
//    没有窗管)里量过四档:窗口不上屏时 rAF = **1.3/s**,上屏则是 61.3/s —— Chromium 把
//    没上屏的窗口判成遮挡就停帧,`--disable-backgrounding-occluded-windows` 也救不回来
//    (带不带那三个开关都是 1.3)。macOS 上则不上屏也满帧,这一节说的正是这件事。
//    所以在别的平台上这三条**跳过而不是红** —— 它们量的是 mac 那份现实。
//    (VM 里逐帧分析并没有因此没救:harness 在非 darwin 上默认走前台,那边没有桌面要保护。
//     这支是唯一显式要回后台档的,见文首那句 SELENA_E2E_BACKGROUND。)
const RENDER_WHY = '后台窗口满帧渲染是 macOS 的行为;Linux/Xvfb 里不上屏 = 被判遮挡,rAF 实测 1.3/s'
if (process.platform !== 'darwin') {
  skip('IV2', '看不见,但页面仍算可见、rAF 没停', RENDER_WHY)
  skip('IV3', 'capturePage 拿到的是当下这一帧,不是上一帧', RENDER_WHY)
  skip('IV4', '看不见也照样驱动得动(截图 + CDP 点击)', RENDER_WHY)
} else {
await check('IV2', '看不见,但页面仍算可见、rAF 没停', async () => {
  eq(await page.evaluate(() => document.visibilityState), 'visible', 'document.visibilityState')
  eq(await page.evaluate(() => document.hidden), false, 'document.hidden')
  await page.evaluate(() => {
    window.__raf = 0
    const loop = () => {
      window.__raf++
      requestAnimationFrame(loop)
    }
    requestAnimationFrame(loop)
  })
  await sleep(800)
  const fps = (await page.evaluate(() => window.__raf)) / 0.8
  ok(fps >= 30, `rAF 帧率 ${fps.toFixed(1)}/s(真会掉帧的做法在这里是 0)`)
})

await check('IV3', 'capturePage 拿到的是当下这一帧,不是上一帧', async () => {
  // 脱开调试器量的话,minimize 在这里会**差一步**(要红时给的是变红之前那一帧);挂着 CDP 时
  // 两种做法都跟得上。所以这条守的是"没有掉进真正会掉帧的做法(offscreen 之类)",不是 minimize。
  const tint = async (css) => {
    await page.evaluate((c) => {
      let el = document.getElementById('__probe_tint')
      if (!el) {
        el = document.createElement('div')
        el.id = '__probe_tint'
        el.style.cssText = 'position:fixed;inset:0;z-index:99999'
        document.body.appendChild(el)
      }
      el.style.background = c
    }, css)
    await sleep(450)
    return app.evaluate(async ({ BrowserWindow }) => {
      const img = await BrowserWindow.getAllWindows()[0].webContents.capturePage()
      const b = img.getBitmap()
      let r = 0
      let bl = 0
      let n = 0
      for (let i = 0; i < b.length; i += 4 * 53) {
        bl += b[i]
        r += b[i + 2]
        n++
      }
      return { r: r / n, b: bl / n }
    })
  }
  const red = await tint('rgb(255,0,0)')
  ok(red.r > red.b + 60, `染红后截图应偏红(r=${red.r.toFixed(0)} b=${red.b.toFixed(0)})`)
  const blue = await tint('rgb(0,0,255)')
  ok(blue.b > blue.r + 60, `染蓝后截图应偏蓝(r=${blue.r.toFixed(0)} b=${blue.b.toFixed(0)})`)
  await page.evaluate(() => document.getElementById('__probe_tint')?.remove())
})

await check('IV4', '看不见也照样驱动得动(截图 + CDP 点击)', async () => {
  const buf = await page.screenshot({ timeout: 8000 })
  ok(buf.length > 5000, `page.screenshot 拿到 ${buf.length} 字节`)
  await page.locator('.titlebar__butler-btn').click()
  // Stage 3e 起秘书面板挪进了独立的 WebContentsView,`.butler-drawer` 不在这份文档里了 ——
  // 这条只验"开没开"这个状态,用主窗口自己的 data-butler-state 代理就够,不必跨进 butlerPage()。
  await page.waitForSelector('html[data-butler-state="open"]', { timeout: 5000 })
  ok(true, '点助理头像 → 面板真的开了')
})
} // ← 上面那个 `if (process.platform !== 'darwin')` 的另一半(IV2/IV3/IV4 三条)

// ── 别的入口有没有绕过后台模式(源码层,不起应用)────────────────────────────
//
// 这条守的是一类**没有断言会红**的回归:某个探针自己 `electron.launch` 却忘了后台模式,
// 或者自己 `new BrowserWindow` 而没让它透明 —— 于是别人跑那个探针时,窗口就在他正在工作
// 的桌面上弹,而套件照样一片绿(2026-08-04 就是这么漏掉 smoke.mjs 和 remote-probe 的假手机)。
// 运行期测不了(要真跑每个探针、还要有人看着屏幕),所以判据放源码里。
await check('IV6', '每个 e2e 入口都走后台模式(没人绕过去)', async () => {
  const { readFileSync } = await import('fs')
  // `_` 前缀 = 一次性草稿探针(约定:查完就删)。它们常常跑**自己**的 main 脚本而不是
  // Selena,所以"要走 harness/cleanEnv"这条规则对它们不适用 —— 但它们照样会在你桌面上
  // 弹自己的窗口,所以不判失败、**列出来**让人看见。
  // 扫 e2e/ 和可选的本地目录 private/e2e/(本地插件的探针放那儿,后台模式这道检查不能跟着丢)。
  const all = (await probeMjs()).filter((x) => x.f !== 'invisible-probe.mjs')
  const files = all.filter((x) => !x.f.startsWith('_')).map((x) => ({ ...x, src: readFileSync(`${x.dir}/${x.f}`, 'utf8') }))
  const scratch = all.filter((x) => x.f.startsWith('_') && /electron\.launch\(/.test(readFileSync(`${x.dir}/${x.f}`, 'utf8'))).map((x) => x.f)
  if (scratch.length) console.log(`      \x1b[33m注意\x1b[0m 一次性草稿探针会自己起窗口(不在本条约束内):${scratch.join(', ')}`)

  /**
   * 自带一个最小 main 的探针(起的不是 Selena,所以 `SELENA_BACKGROUND` 对它没有意义):
   * 只要那份 main 里的窗口**每一扇都 `show: false`**,桌面上就见不到它。
   *
   * ⚠️ 这一条是 2026-08-18 补的,补的是**判据本身的退化**:原先只认 `cleanEnv` 这个字面量,
   * 于是 `point-probe.mjs`(走 `probeSandbox`,内部就是 cleanEnv)和 `sw-probe-selfcheck.mjs`
   * (自带 `sw-probe-main.cjs`,里面写着 `show: false`)双双被判红 —— 两支实际上一个像素都
   * 不上屏。一条长期红着的闸和没有闸是一回事:人会开始跳过它,真漏进来的那个也就没人看见了。
   */
  const ownMainNeverShows = (x) => {
    const bodies = [x.src]
    for (const m of x.src.matchAll(/e2e\/([\w.-]+\.cjs)/g)) {
      try {
        bodies.push(readFileSync(`e2e/${m[1]}`, 'utf8'))
      } catch {
        /* 引到的 main 不在仓库里就当没有 —— 那种情况下面那句 wins.length 会兜住 */
      }
    }
    const wins = bodies.flatMap((b) => [...b.matchAll(/new BrowserWindow\(\{[\s\S]*?\}\)/g)].map((m) => m[0]))
    return wins.length > 0 && wins.every((w) => /show:\s*false/.test(w))
  }

  // ① 自己起 Electron 的:要么走 harness(它设后台),要么用 cleanEnv/probeSandbox(它们也设),
  //    要么自带一个从不 show 窗口的 main。
  const launchers = files.filter((x) => /electron\.launch\(/.test(x.src))
  ok(launchers.length > 0, '判据要有效:至少该找到一个起 Electron 的文件')
  const bad = launchers.filter(
    (x) =>
      x.f !== 'harness.mjs' &&
      !/from '(\.\/|\.\.\/\.\.\/e2e\/)harness\.mjs'/.test(x.src) &&
      !/cleanEnv|probeSandbox/.test(x.src) &&
      !ownMainNeverShows(x)
  )
  eq(
    bad.map((x) => x.f).join(',') || '(无)',
    '(无)',
    '这些文件自己起 Electron 却没经过 harness / cleanEnv,自带的 main 也会 show 窗口'
  )
  ok(/SELENA_BACKGROUND/.test(files.find((x) => x.f === 'harness.mjs').src), 'harness 自己那份后台开关还在')
  ok(
    /SELENA_BACKGROUND/.test(files.find((x) => x.f === 'probe-sandbox.mjs').src),
    'cleanEnv 里的后台默认还在 —— 少了它,用 probeSandbox 的探针都会弹窗'
  )

  // ② 自己 new BrowserWindow 的:每一扇要么 `opacity: 0`(Playwright 要 show:true 才看得见
  //    这扇窗,人不必看见),要么干脆 `show: false`(自带 main 的那几支就是这么写的)。
  //    判据按**窗口**算而不是按文件算:一个文件里开两扇、只给其中一扇配 opacity 的漏法,
  //    按文件算是看不出来的。
  for (const x of files.filter((y) => /new BrowserWindow\(/.test(y.src))) {
    for (const w of x.src.matchAll(/new BrowserWindow\(\{[\s\S]*?\}\)/g)) {
      ok(
        /opacity:\s*0/.test(w[0]) || /show:\s*false/.test(w[0]),
        `${x.f} 自己开了窗口,要配 opacity: 0 或 show: false 才不会出现在桌面上`
      )
    }
  }
})

// ── 谁**主动**掀翻后台模式(这一条是 IV6 漏掉的那半边)────────────────────────
//
// IV6 守的是"起窗口的入口都走后台模式",但后台模式有两个合法的**出口**,它一个都拦不住:
//   · `process.env.SELENA_E2E_FOREGROUND = '1'` —— harness 见到就不设 BACKGROUND_MODE;
//   · `app.focus({ steal: true })` —— 窗口没 show 也照样把整个 app 顶到前台。
// 两者都不会让任何断言变红,只会让人正在工作的桌面上凭空弹一扇窗、丢一次焦点。
// 2026-08-17 就这么漏了一支:`magit-leader-probe.mjs` 建的时候从 close-window-probe
// 抄了那一行,而它全程只用 sendInputEvent + DOM 断言,后台模式一样 4/4 绿。
//
// 于是判据是**白名单**:确实要前台的写进来并说明理由,别的一律红。名单短是刻意的 ——
// 它长起来的时候就是这个功能在失守。
const FOREGROUND_OK = {
  'close-window-probe.mjs': 'close 守卫在 BACKGROUND_MODE 下第一行就 return,后台跑到的是假绿',
  'leader-minimize-probe.mjs': '量的是「⌘M 会不会把窗口缩进 Dock」—— 没上屏的窗口 minimize 是空操作',
  'deadkey-probe.mjs': '走 System Events 发真键(CGEvent),它发给当时的前台 app',
  'nsmenu-probe.mjs': '同上:量 NSMenu 加速键,sendInputEvent 到不了',
  'realkeys.mjs': '不是探针,是发真键那几支共用的一层:抢前台只在它这一处',
  'key-gate-probe.mjs': '同上:验的就是发真键之前看前台的那道闸',
  'ime-keys-probe.mjs': '同上:真输入法只认 CGEvent',
  'key-arrival-probe.mjs': '同上:量哪些键被输入法、系统、别的软件拿走',
  'notify-click-probe.mjs': '在桌面上真弹横幅再按下去 —— 被测的就是 OS 画的那张横幅',
  'auth-expiry-demo.mjs': '这是演示脚本,本来就是给人看的',
  // 只在 PROBE_REAL_MOUSE=1(仅 macOS、手动跑的诊断)那一档才抢;清单里登记的默认档全程后台。
  'chat-virtualize-thumbdrag-probe.mjs': 'PROBE_REAL_MOUSE=1 那一档用 CGEventPost 发真鼠标,窗口得真上屏;默认档不碰前台',
  // touchesBanner 认字面串不认注释——这支只在一行注释里提了句"NotificationCenter 从
  // 3236 起刻意排除"(指 .perm-overlay > .settings.butler 那块 DOM 取样范围,不是 OS 的
  // NSNotificationCenter/桌面横幅),文件本身既不弹通知也不抢前台。
  'butler-skin-readiness.mjs': '"NotificationCenter" 只出现在注释里(取样范围说明),不是真弹横幅'
}

await check('IV7', '没人偷偷把后台模式掀了(前台/抢焦点要在白名单里)', async () => {
  const { readFileSync } = await import('fs')
  const files = (await probeMjs())
    .filter((x) => !x.f.startsWith('_') && x.f !== 'invisible-probe.mjs')
    .map((x) => ({ ...x, src: readFileSync(`${x.dir}/${x.f}`, 'utf8') }))
  // 只认**赋值**,不认读取 —— harness.mjs / probe-sandbox.mjs 读它是机制本身。
  const setsForeground = (s) => /SELENA_E2E_FOREGROUND\s*=\s*['"]1['"]/.test(s)
  const stealsFocus = (s) => /\.focus\(\s*\{[^}]*steal\s*:\s*true/.test(s)
  // 第三种打扰法(2026-08-19 补):**不开窗、不抢焦点,但在桌面右上角真弹一张横幅**。
  // notify-click-probe 就是这样 —— 前两个判据一个都不匹配,而它对人的打扰和弹窗同级
  // (还会 AXPress 一下,顺带把发通知那个 app 顶到前台)。判据认 NotificationCenter:
  // 要按 OS 画的横幅,绕不开它。
  const touchesBanner = (s) => /NotificationCenter/.test(s)
  ok(
    setsForeground(readFileSync('e2e/close-window-probe.mjs', 'utf8')),
    '判据要有效:close-window-probe 是明确要前台的那一支,这里必须认得出它'
  )
  ok(
    touchesBanner(readFileSync('e2e/notify-click-probe.mjs', 'utf8')),
    '判据要有效:notify-click-probe 是明确要弹真横幅的那一支,这里必须认得出它'
  )
  const offenders = files
    .filter((x) => setsForeground(x.src) || stealsFocus(x.src) || touchesBanner(x.src))
    .filter((x) => !FOREGROUND_OK[x.f])
    .map((x) => x.f)
  eq(
    offenders.join(',') || '(无)',
    '(无)',
    '这些探针会弹窗/抢焦点却不在白名单里(真需要就写进 FOREGROUND_OK 并说明理由)'
  )
})

// ── 全量清单的完整性(这一条守的是"跑全量"这件事本身)────────────────────────
//
// 2026-08-18 盘账:仓库里 82 支 `*-probe.mjs`,而 `e2e:all` 那条手写命令只串了 21 支。
// 剩下 61 支不是被判定为"不用跑",是**没人想起来** —— 新写一支探针要回去改一条 300 字的
// 命令行,漏改没有任何反馈。于是把"跑什么"搬进 probes.mjs,再用这一条把漏登记变成红。
//
// 判据刻意是**双向**的:漏登记要红(新探针不会静静地不跑),登记了却文件不在也要红
// (清单里躺着一个删掉的名字 ⇒ run-all 每轮都少跑一支而没人知道)。
await check('IV8', '每支探针都在全量清单里(漏登记 = 从此不跑,而且没人会发现)', async () => {
  const { readdirSync } = await import('fs')
  const { probeSets } = await import('./probes.mjs')
  const sets = await probeSets()
  // 两份清单(e2e/、可选的 private/e2e/)各管各的目录,逐份双向核对;下面两条按合起来的看。
  const PROBES = Object.assign({}, ...sets.map((x) => x.probes))

  // 先把每份的漏登记 / 幽灵都收齐再判 —— 逐份 eq 的话 e2e/ 那份一红就抛,private/e2e/ 那份根本核不到。
  const missing = []
  const ghosts = []
  for (const { dir, probes } of sets) {
    // `_` 前缀 = 一次性草稿(约定:查完就删),不进清单。别的 `*-probe.mjs` 一个都不许漏。
    const onDisk = readdirSync(dir).filter((f) => f.endsWith('-probe.mjs') && !f.startsWith('_'))
    if (dir === 'e2e') ok(onDisk.length > 50, `判据要有效:磁盘上该有几十支探针(实测 ${onDisk.length})`)
    const files = readdirSync(dir)
    missing.push(...onDisk.filter((f) => !probes[f]).map((f) => `${dir}/${f}`))
    ghosts.push(...Object.keys(probes).filter((f) => !files.includes(f)).map((f) => `${dir}/${f}`))
  }
  eq(missing.join(',') || '(无)', '(无)', '这些探针没在所在目录的 probes.mjs 里登记 ⇒ 全量跑不到它们')
  eq(ghosts.join(',') || '(无)', '(无)', '清单里登记了但文件已经不在')

  // 不跑的那几档必须留下理由。一个没写理由的 `manual` 半年后没人敢删也没人敢开。
  const noWhy = Object.entries(PROBES)
    .filter(([, v]) => v.group !== 'suite' && !v.why)
    .map(([f]) => f)
  eq(noWhy.join(',') || '(无)', '(无)', '非 suite 档必须写清为什么(不跑的测试要留下不跑的理由)')

  // 两份名单说的是同一件事,必须对得上:probes.mjs 的 foreground 档 ⊆ 上面那张 FOREGROUND_OK。
  // 分家的样子是"清单里说它要前台、白名单里没有" ⇒ IV7 会把它判成偷偷抢焦点。
  const fg = Object.entries(PROBES).filter(([, v]) => v.group === 'foreground').map(([f]) => f)
  const orphan = fg.filter((f) => !FOREGROUND_OK[f])
  eq(orphan.join(',') || '(无)', '(无)', 'probes.mjs 说这几支要前台,但 IV7 的 FOREGROUND_OK 里没有它们')
})

await check('IV9', '每支探针都收得了摊子(不然它不是"红",是挂在那儿不退)', async () => {
  const { readFileSync } = await import('fs')

  // ── 这条在补什么 ────────────────────────────────────────────────────────────
  // `report()` **只打印,不关 app**。少了收尾那一句,断言可以全绿、汇总可以打完,而 node
  // 因为 Electron 的连接还挂在事件环上**永不退出**。2026-08-18 第一次真跑全量当场兑现:
  // align / composer-big / phone-newproj 三支各挂了 14~21 分钟,而且它们把整轮也拖死了 ——
  // solo 档排在队尾要等 `load === 0`,那一刻永远不会到。
  //
  // 为什么四支全是"从没进过旧 e2e:all 那 21 支名单"的:没被自动跑过的探针,人手跑一次
  // 看完输出就 ⌃C 了,挂不挂根本看不出来。这正是"漏跑"的第二层代价。
  //
  // run-all 那边的超时闸(SIGKILL)是**兜底**,不是修复:撞上它意味着白等 300 秒。
  const probes = (await probeMjs()).filter((x) => x.f.endsWith('-probe.mjs') && !x.f.startsWith('_'))
  const stuck = probes.map((x) => `${x.dir}/${x.f}`).filter((path) => {
    const src = readFileSync(path, 'utf8')
    if (!src.includes('launchApp(')) return false // 不起应用的,天然会退
    return !src.includes('process.exit') && !/\.close\(\)/.test(src)
  })
  eq(stuck.join(',') || '(无)', '(无)', '这些探针起了应用却没有任何收尾(app.close / process.exit)⇒ 跑完不退')
})

// ── 灵敏度(默认不跑:会在你屏幕上闪一下)────────────────────────────────────
if (process.env['SELENA_PROBE_FLASH'] === '1' && all) {
  await check('IV5', '灵敏度:同一个 pid 真 show 一下,判据立刻翻成 onscreen', async () => {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].showInactive())
    await sleep(900)
    const shown = onscreen(windows(pid) ?? [])
    ok(shown.length > 0, '真 show 之后本应用应有窗口在屏幕上 —— 否则 IV1 是空虚通过')
  })
} else if (all) {
  skip('IV5', '灵敏度:真 show 一下判据要能翻', '默认不跑(会闪一下窗口)。要跑:SELENA_PROBE_FLASH=1')
}

await app.close().catch(() => {})
report()
