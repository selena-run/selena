// 后台模式(e2e/自动化)**一帧都不上屏**这条,只能在源码层守。
//
// 为什么不是运行期断言:让窗口看不见的几种做法里,`minimize()`/`hide()` 会把 WebContents 标成
// hidden(rAF 停摆、合成不再提交),而"从来没 show 过"不会 —— 这个差别**在有调试器时观测不到**。
// 已实测:Playwright 的 CDP 连接一挂上,最小化的窗口照样报 `visibilityState: 'visible'`、rAF
// 照样 60/s;关掉 `Emulation.setFocusEmulationEnabled`、detach 掉额外的 CDP session 都改不了
// (主连接本身就是驱动通道,拆了就没法驱动)。于是 e2e 里的 IV2/IV3 对这类回归是**空虚的**
// (真做过变异验证:把 showInactive+minimize 加回去,那两条照样全绿)。
//
// 而这条回归的代价是纯用户体感:一轮套件二十几次冷启动,窗口就在你正在工作的桌面上闪二十几次
// —— 没有任何断言会红,只有人会烦。所以宁可用一条源码文本测试钉住,也不留一个抓不到的洞。
// 范式同 notify.test.ts 的「约定」与 butler-sections.test.ts(项目没有 eslint)。
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'

const SRC = readFileSync(new URL('./index.ts', import.meta.url), 'utf8')

/** src/main 下的全部真代码(不含测试)。 */
const MAIN_FILES = readdirSync(new URL('.', import.meta.url))
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
  .map((f) => ({ f, src: readFileSync(new URL(`./${f}`, import.meta.url), 'utf8') }))

/** 真代码行(注释里提得起这些 API —— 本仓的注释密度下,不滤掉就全是误报)。 */
const codeLines = (src: string): { n: number; l: string }[] =>
  src
    .split('\n')
    .map((l, i) => ({ n: i + 1, l }))
    .filter(({ l }) => {
      const t = l.trimStart()
      return t && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
    })

/** index.ts 里 `mainWindow.on('close')` 处理器的行号区间(含首尾)。 */
function closeHandlerRange(): [number, number] {
  const lines = SRC.split('\n')
  // 必须滤注释:本仓的注释里也提得起 `mainWindow.on('close')`(677 / 695 行各一处),
  // 不滤就会把区间圈到几百行之外 —— 那样上面那条豁免会白送一大片代码。
  const start = lines.findIndex((l) => l.includes("mainWindow.on('close'") && !l.trimStart().startsWith('//'))
  expect(start, "index.ts 里没有 close 处理器了 —— 它搬家了就把这条一起搬走").toBeGreaterThan(-1)
  const end = lines.findIndex((l, i) => i > start && l === '  })')
  expect(end).toBeGreaterThan(start)
  return [start + 1, end + 1]
}

/** `ready-to-show` 处理器的函数体(声明处 → 缩进两格的收尾 `})`)。 */
function readyToShowBody(): string {
  const start = SRC.indexOf("mainWindow.on('ready-to-show'")
  expect(start, "index.ts 里没有 ready-to-show 处理器了 —— 它搬家了就把这个测试一起搬走").toBeGreaterThan(-1)
  const end = SRC.indexOf('\n  })', start)
  expect(end).toBeGreaterThan(start)
  return SRC.slice(start, end)
}

describe('后台模式:一帧都不上屏', () => {
  it('ready-to-show 里唯一的上屏动作被 !BACKGROUND_MODE 挡着', () => {
    const body = readyToShowBody()
    expect(body).toMatch(/if\s*\(!BACKGROUND_MODE\)\s*mainWindow\.show\(\)/)
    // 反面:后台分支里不许再出现"把窗口弄上屏"的调用。`show()` 本身允许出现一次(上面那句),
    // 所以这里数的是它的出现次数 —— 多一次就说明有人在别的条件下也 show 了。
    expect(body.match(/mainWindow\.show\(\)/g) ?? [], 'ready-to-show 里只该有一次 show()').toHaveLength(1)
  })

  it('Linux 上 did-finish-load 兜底上屏:ready-to-show 在 Wayland 下可能永远不来', () => {
    const start = SRC.indexOf("mainWindow.webContents.once('did-finish-load'")
    expect(start).toBeGreaterThan(-1)
    const body = SRC.slice(start, SRC.indexOf('\n  })', start))
    expect(body).toMatch(/if \(process\.platform !== 'linux' \|\| mainWindow\.isVisible\(\)\) return/)
    expect(body).toMatch(/if \(!BACKGROUND_MODE\) mainWindow\.show\(\)/)
  })

  it('整个 index.ts 都不许 showInactive / minimize / hide 主窗口', () => {
    // 这三个是"想让它看不见"时最容易顺手写下的:showInactive 仍会真画到屏幕上(只是不抢焦点),
    // minimize 会放一段缩进 Dock 的动画,hide 则把渲染标成 hidden。
    for (const bad of ['showInactive(', '.minimize()', '.hide()']) {
      const lines = SRC.split('\n')
        .map((l, i) => ({ l, i: i + 1 }))
        // 注释里提得起(上面那段就在讲它们为什么被否),只看真代码;
        // `app.dock.hide()` 是**要的那一下**(后台模式摘掉 Dock 图标),不在此列。
        .filter(({ l }) => l.includes(bad) && !l.trimStart().startsWith('//') && !l.trimStart().startsWith('*'))
        .filter(({ l }) => !l.includes('dock.hide()'))
      expect(lines.map((x) => `${x.i}: ${x.l.trim()}`), `不该出现 ${bad}`).toEqual([])
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 上面那两条只看 index.ts。2026-08-18 盘账发现**这正是漏洞所在**:主进程里会把东西弄上屏的
// 地方不止一处,而守卫只在 index.ts 里。当时找到两条谁都没守的路:
//   · browser.ts 的内置浏览器窗 —— `new BrowserWindow({ width: 1024, … })`,连 `show` 这个键
//     都没写,默认就是 true。跑测时哪支探针点开一条 http 链接,人的桌面上就弹一扇窗。
//   · nav.ts 的 `navigateTo` —— `show()` + `app.focus({ steal: true })` + `focus()` 三连,
//     当时的保险栓在**另一个文件**(notify.ts 的静默)里。
// 所以判据换成**在整个 src/main 上点名**:凡是能把窗口弄上屏/抢焦点的调用,只许出现在下面
// 这张表里的位置,而那几个位置各自挨着后台判据。新加一处 ⇒ 这条当场红。
// ─────────────────────────────────────────────────────────────────────────────
describe('后台模式:整个主进程都不许偷偷上屏 / 抢焦点', () => {
  it('每一扇 BrowserWindow 的 show 都受后台模式管', () => {
    let windows = 0
    for (const { f, src } of MAIN_FILES) {
      for (const m of src.matchAll(/new BrowserWindow\(\{[\s\S]*?\n\s*\}\)/g)) {
        windows++
        // ⚠️ 必须先剥注释再匹配。第一版没剥,而 browser.ts 那段 options 里恰好有一句
        //    「别改成 `show: false` 一刀切」的告诫 —— **注释自己把正则喂饱了**。变异验证
        //    当场照出来:把 `show: !backgroundMode(),` 整行删掉(= 回到出 bug 的样子),
        //    这条照样全绿。空断言比没断言更坏,它还占着"这里有人看着"的名分。
        const body = m[0]
          .split('\n')
          .filter((l) => !l.trimStart().startsWith('//') && !l.trimStart().startsWith('*'))
          .join('\n')
        // 要么显式 `show: false`,要么把判据接进去(`show: !backgroundMode()`)。
        // **不写 `show` 这个键就是失败** —— Electron 的默认值是 true,而"忘了写"和"决定要
        // 上屏"在代码里长得一模一样,这条测试要能分开它们。整行锚定,别再被半句话喂饱。
        expect(body, `${f}: new BrowserWindow 的 show 不受后台模式管(不写这个键 = 默认上屏)`).toMatch(
          /^\s*show: (false|!backgroundMode\(\)),?$/m
        )
      }
    }
    // 判据要有效:主窗口(index.ts)+ 内置浏览器窗(browser.ts)至少两扇。正则哪天匹配不上了
    // (options 写法一变就可能),上面那个 for 会一次都不进,而测试照样绿。
    expect(windows, '一扇 BrowserWindow 都没扫到 ⇒ 上面的正则失效了,这条测试是空的').toBeGreaterThanOrEqual(2)
  })

  it('.show() / .restore() / app.focus() 只出现在三个受守卫的落点上', () => {
    // 允许的三处,各自的守卫形式在下面两条测试里验:
    //   · index.ts  `if (!BACKGROUND_MODE) mainWindow.show()`
    //   · index.ts  close 处理器里的 `mainWindow.restore()` —— handler 第一句就早退
    //   · nav.ts    `bringToFront()` —— 函数第一行就是 `if (backgroundMode()) return`
    const [closeFrom, closeTo] = closeHandlerRange()
    const offenders: string[] = []
    for (const { f, src } of MAIN_FILES) {
      const inBringToFront = (n: number): boolean => {
        if (f !== 'nav.ts') return false
        const lines = src.split('\n')
        const start = lines.findIndex((l) => l.includes('function bringToFront'))
        if (start < 0) return false
        const end = lines.findIndex((l, i) => i > start && l === '}')
        return n > start && n <= end + 1
      }
      for (const { n, l } of codeLines(src)) {
        // `app.dock.hide()` / `n.show()`(Notification)不在此列 —— 前者是后台模式**要的**
        // 那一下,后者由 notify.ts 自己的静默守着(notify.test.ts 钉死)。
        if (/\bapp\.dock\b/.test(l) || /^\s*n\.show\(\)/.test(l)) continue
        const hits = /\.show\(\)|\.restore\(\)|app\.focus\(/.test(l)
        if (!hits) continue
        if (f === 'index.ts' && /if\s*\(!BACKGROUND_MODE\)\s*mainWindow\.show\(\)/.test(l)) continue
        if (f === 'index.ts' && n >= closeFrom && n <= closeTo) continue
        if (inBringToFront(n)) continue
        offenders.push(`${f}:${n}  ${l.trim()}`)
      }
    }
    expect(offenders, '这些地方会把窗口弄上屏/把应用抢到前台,却不在受守卫的两个落点里').toEqual([])
  })

  it('close 处理器第一句就在后台模式下早退(它里面有个 restore)', () => {
    // 上一条给这个 handler 开了整段豁免,豁免的正当性全在这一句上:handler 的**第一句**
    // 就是 `if (BACKGROUND_MODE || …) return`,后面那句 `mainWindow.restore()`(缩在 Dock 里
    // 时把窗口摆正好画确认框)在后台模式下根本走不到。守卫要是挪走或被塞到 restore 之后,
    // 上一条的豁免就变成了一个洞 —— 所以在这儿单独钉一次。
    const [from] = closeHandlerRange()
    const lines = SRC.split('\n')
    const first = lines.slice(from).find((l) => l.trim() && !l.trimStart().startsWith('//'))
    expect(first?.trim(), 'close 处理器的第一句必须是后台模式早退').toMatch(/^if \(BACKGROUND_MODE\b.*\) return$/)
  })

  it('nav.ts 的 bringToFront 第一件事就是查后台模式', () => {
    const nav = MAIN_FILES.find((x) => x.f === 'nav.ts')
    expect(nav, 'nav.ts 不见了 —— 它搬家了就把这条一起搬走').toBeTruthy()
    // 函数体的**第一行**必须是守卫。写在第二行都不行:上面允许它含 show/focus,全靠这道早退。
    expect(nav!.src).toMatch(/function bringToFront\([^)]*\): void \{\n\s*if \(backgroundMode\(\)\) return/)
  })

  it('后台判据只有一份(别再抄一遍 env 读取)', () => {
    // 抄一遍的代价已经付过一次:index.ts 和 notify.ts 各写了一份,而 browser.ts / nav.ts
    // 两处**根本没写** —— 判据一分家,"还有谁没守"就没人数得清了。
    const dupes = MAIN_FILES.filter((x) => x.f !== 'background.ts')
      .filter((x) => codeLines(x.src).some(({ l }) => l.includes("process.env['SELENA_BACKGROUND']")))
      .map((x) => x.f)
    expect(dupes, 'SELENA_BACKGROUND 只该在 background.ts 里读一次,别处 import backgroundMode()').toEqual([])
  })
})
