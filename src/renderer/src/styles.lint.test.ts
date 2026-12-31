import { describe, it, expect } from 'vitest'
import { ROW } from './magit/model'
import { CHAT_ROW_GAP } from './chat-rows'
// 皮的清单从**注册表 + 插件清单**读,不在这份测试里手抄一份 —— 手抄的清单会烂(新加一套皮忘了同步,
// 这里就静默少测一套,正是下面那几组断言要挡的事)。CSS 那句 import 在 vitest 里是空模块
// (`environment: 'node'` + 默认 `css: false`),不影响。
import { BUILTIN_SKINS } from './skins'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'
import { bgInBlock, resolveSkinBg } from '../../shared/skin-css-bg'
import { fileURLToPath } from 'node:url'
// e2e/ 不在 tsconfig.web.json 的 include 里(那批是 .mjs 探针,不走这份工程引用),
// tsc 因此找不到它的声明文件。relative-path 的 `declare module` 在 TS 里是「增补」不是
// 「新建」,对没有任何声明的模块不成立(TS2665)——干脆按运行时真实形状转一次类型。
// @ts-expect-error e2e/*.mjs 没有走这份工程引用,没有声明文件
import { leakTotals as leakTotalsUntyped } from '../../../e2e/skin-leak-audit.mjs'
const leakTotals = leakTotalsUntyped as Record<string, number>
// @ts-expect-error e2e/*.mjs 没有走这份工程引用,没有声明文件
import { readinessBad as readinessBadUntyped } from '../../../e2e/butler-skin-readiness.mjs'
const readinessBad = readinessBadUntyped as Array<{ key: string }>

/**
 * `styles.css` 的**约定单测** —— 挡住三类"没有报错的坏法"。
 *
 * 起因:一次审查里查出 **8 个变量被引用但从未定义**,连带一批声明被浏览器静默丢弃
 * (秘书面板有 6 张卡片因此根本没有底色、1 处 hover 完全没反馈)。这种坏法没有任何报错 ——
 * `var()` 解析失败时 CSS 的规矩是「整条声明变 unset」,控制台一个字都不打。
 * ⚠️ 人工 grep 当时数出 21 条,这个扫描数出 **31 条**(E1 28 + E2 3)——
 *    多出来的 10 条(:1565 / :2074 / :2192 / :2879 / :11803 等)是人眼漏的。这就是要立机制的理由。
 *
 * 为什么是**源码文本**测试,不是 jsdom:
 *   jsdom 不实现自定义属性的 `var()` 层叠解析,拿它去问「--hover 解析出什么」永远是空 ——
 *   假绿。而要断言的事实(「这个名字在这份文件里定义过吗」)本来就是源码层面的。
 *   真实浏览器里的解析结果由 `e2e/css-tokens-probe.mjs` 负责,两层分工。
 *   (和 csp.test.ts / butler-sections.test.ts 同一个路子。)
 *
 * 四条设计取舍,写错任何一条这个测试就会变成噪音、然后被人 skip 掉:
 *   ① 去注释**必须保留行号** —— 把注释整段删掉,报错行号就全错,没人会去修。
 *      所以是「把注释里的非换行字符换成空格」。顺带这也是必要的:`styles.css` 的注释里
 *      本来就写着 `var(--hover)` 这样的字样(在讲这个 bug),不去注释会误报。
 *   ② `var()` 用**手写括号配平**扫,不用正则 —— 文件里有 `var(--a, var(--b))` 两级嵌套
 *      和上百处 `color-mix(...)`,正则会截错然后产生假阳性,然后有人把测试关掉。
 *   ③ JS 注入的白名单**从 tsx 自动扫**,不许手写 —— 手写的白名单会烂:下一个人加一个
 *      `setProperty('--foo')` 忘了同步,这里就误报一条"未定义"。
 *   ④ 度量那组是**棘轮**不是禁令:只许降。加一条新的字面值当场变红,但可以「同时收掉一条
 *      旧的」或「显式把基线调大并说明理由」—— 后者那一行改动在 review 里非常显眼。
 */

const HERE = fileURLToPath(new URL('.', import.meta.url))

/**
 * 要过这份测试的每一套皮:内置的(`skins/<id>.css`)+ 仓库里 plugins/ 下的外观插件
 * (清单 `skins` 段,源码在 `src/<id>.css`),「每支皮的 CSS 都要…」的断言照样盯着它们。
 * 样例(清单 `category: "sample"`)不过这份风格棘轮;没有别的外观插件时,那一半是空的。
 * `bootBg` 一起带上:插件皮的开机底色写在清单里,判据和内置皮同一份。
 */
type SkinSrc = { id: string; path: string; bootBg: { light: string; dark: string } }
/** plugins/ 各组下的插件目录(样例除外),跨组按目录名排。 */
function pluginDirs(): string[] {
  const base = join(HERE, '..', '..', '..', 'plugins')
  return readdirSync(base, { withFileTypes: true })
    .filter((g) => g.isDirectory())
    .flatMap((g) => readdirSync(join(base, g.name)).map((d) => ({ d, path: join(base, g.name, d) })))
    .filter(({ path }) => {
      const mf = join(path, 'selena-plugin.json')
      return existsSync(mf) && (JSON.parse(readFileSync(mf, 'utf8')) as { category?: string }).category !== 'sample'
    })
    .sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0))
    .map((x) => x.path)
}
const SKINS: SkinSrc[] = [
  ...BUILTIN_SKINS.map((s) => ({ id: s.id, path: join(HERE, 'skins', `${s.id}.css`), bootBg: s.bootBg })),
  ...(() => {
    const out: SkinSrc[] = []
    for (const dir of pluginDirs()) {
      const mf = join(dir, 'selena-plugin.json')
      if (!existsSync(mf)) continue
      const m = JSON.parse(readFileSync(mf, 'utf8')) as { skins?: Array<{ id: string; bootBg: SkinSrc['bootBg'] }> }
      for (const k of m.skins ?? []) {
        const path = join(dir, 'src', `${k.id}.css`)
        if (existsSync(path)) out.push({ id: k.id, path, bootBg: k.bootBg })
      }
    }
    return out
  })()
]
/** 那套皮自己的 CSS 原文;文件不存在返回 null(selena 就没有覆盖,空文件也算有)。 */
const skinRaw = (s: SkinSrc): string | null => {
  try {
    return readFileSync(s.path, 'utf8')
  } catch {
    return null
  }
}
const CSS_PATH = join(HERE, 'styles.css')
const RAW = readFileSync(CSS_PATH, 'utf8')

/** 去注释但**保留行号与列号**(注释里的非换行字符换成空格)。见取舍 ①。 */
const SRC = RAW.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))

const lineOf = (idx: number) => SRC.slice(0, idx).split('\n').length

// ── 定义面 ────────────────────────────────────────────────────────────────────

/**
 * 这份文件里定义过的自定义属性名。
 *
 * ⚠️ **必须限定在声明位置**(前面是 `{` 或 `;`),不能只认「名字 + 冒号」——
 * 这份 CSS 里有 `.sidebar__act--danger:hover` / `.gitmenu__item--danger` 这类 BEM 类名,
 * 松写法会把 `--danger:hover` 里的 `--danger` 当成一条定义,于是 `var(--danger, …)`
 * 被判成"已定义" ⇒ **假绿**(第一版就是这么漏掉 `--danger` 的,它正是 A1 清单里的一个)。
 * 反过来 `var()` 里的名字后面只会跟 `,` 或 `)`,不会跟 `:`,所以不必再解析规则块嵌套。
 *
 * ⚠️ 第二条来源:`@property --x { … }`。它是**注册**而不是声明,名字后面跟的是 `{` 不是 `:`,
 * 上面那条正则收不到。今天文件里两个注册属性(`--butler-seam`)之所以没被误报 E1,靠的是
 * `@keyframes` 里恰好还有一条 `--butler-seam: 30%` 的赋值 —— 那是**巧合**:一个只注册、只由
 * JS 或 `initial-value` 提供值的属性会被判成未定义 ⇒ 假红。所以单独收一遍。
 */
const DEFINED = new Set<string>()
for (const m of SRC.matchAll(/(?:^|[;{])\s*(--[\w-]+)\s*:/gm)) DEFINED.add(m[1])
for (const m of SRC.matchAll(/@property\s+(--[\w-]+)/g)) DEFINED.add(m[1])

/** JS 注入的属性(渲染层用 setProperty / style 对象字面量塞进来的),见取舍 ③。 */
function scanInjected(): Map<string, string> {
  const out = new Map<string, string>()
  const walk = (dir: string) => {
    for (const e of readdirSync(dir)) {
      const p = join(dir, e)
      if (statSync(p).isDirectory()) {
        if (e === 'node_modules') continue
        walk(p)
        continue
      }
      if (!/\.tsx?$/.test(e) || /\.test\.tsx?$/.test(e)) continue
      const src = readFileSync(p, 'utf8')
      // 三种写法都要认:setProperty('--x' / ['--x' as string] / 对象字面量 '--x':
      // `setRootVar('--x'` 是 butler-hanger.tsx 里「值没变就不写」的 setProperty 包装,同一回事。
      for (const m of src.matchAll(/(?:setProperty|setRootVar)\(\s*['"`](--[\w-]+)['"`]/g)) out.set(m[1], e)
      for (const m of src.matchAll(/\[\s*['"`](--[\w-]+)['"`]\s*(?:as\s+\w+\s*)?\]/g)) out.set(m[1], e)
      // 对象字面量那种(`style={{ '--vlab-s': scale }}`)必须**限定在同一行里出现
      // style/CSSProperties** —— 否则「引号包着的 `--xxx` 后面跟冒号」会把普通的选项对象
      // 也扫进来(实测撞到了 git 面板的 `'--force-with-lease': …`,那是命令行参数不是样式)。
      for (const line of src.split('\n')) {
        if (!/style|CSSProperties/.test(line)) continue
        for (const m of line.matchAll(/['"`](--[\w-]+)['"`]\s*:/g)) out.set(m[1], e)
      }
    }
  }
  walk(HERE)
  return out
}
const INJECTED = scanInjected()

const isKnown = (name: string) => DEFINED.has(name) || INJECTED.has(name)

// ── 引用面:手写括号配平 ──────────────────────────────────────────────────────

type Use = { name: string; fallback: string; line: number }

/**
 * 从 `open` 处那一对括号往后找配平的收尾;返回括号内的原文与结束位置。
 *
 * ⚠️ **圆括号和花括号必须分开数。** 第一版只写了一个数 `()` 的版本,然后拿它去截规则块
 * (`{ … }`)—— 于是 `blockAfter(':root')` 在遇到第一个 `color-mix(…)` 的收尾时就返回了,
 * T2「两块暗色 token 表逐字一致」实际只比到那一行为止。两边被**同样地**截短,所以它一直是绿的
 * —— 一条只验了前十几行却看起来在验整块的断言,比没有这条断言更坏。
 */
function balancedBy(open: string, close: string) {
  return (src: string, at: number): { inner: string; end: number } => {
    let depth = 0
    for (let i = at; i < src.length; i++) {
      const c = src[i]
      if (c === open) depth++
      else if (c === close) {
        depth--
        if (depth === 0) return { inner: src.slice(at + 1, i), end: i }
      }
    }
    // 不配平 = 文件坏了,当场喊出来比返回一个截错的片段好。
    throw new Error(`styles.css:${lineOf(at)} 处的 ${open}${close} 不配平`)
  }
}
const balanced = balancedBy('(', ')')
const balancedBlock = balancedBy('{', '}')

/** 按**顶层**逗号切分(不切进嵌套的 `var()` / `color-mix()`)。 */
function topSplit(s: string): string[] {
  const out: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '(') depth++
    else if (c === ')') depth--
    else if (c === ',' && depth === 0) {
      out.push(s.slice(start, i))
      start = i + 1
    }
  }
  out.push(s.slice(start))
  return out
}

/** 全部 `var()` 引用(含嵌套在别的 `var()` fallback 里的那些)。 */
const USES: Use[] = []
for (let i = SRC.indexOf('var('); i !== -1; i = SRC.indexOf('var(', i + 1)) {
  // `--wallpaper-var(` 之类不存在,但 `avar(` 这种词边界还是防一下。
  if (i > 0 && /[\w-]/.test(SRC[i - 1])) continue
  const { inner } = balanced(SRC, i + 3)
  const parts = topSplit(inner)
  const name = parts[0].trim()
  if (!name.startsWith('--')) continue
  USES.push({ name, fallback: parts.slice(1).join(',').trim(), line: lineOf(i) })
}

/** fallback 是不是「只有一个 var()」(链式,没有真正的字面兜底)。 */
const fallbackIsPureVar = (fb: string) => /^var\(\s*--[\w-]+\s*(?:,[\s\S]*)?\)$/.test(fb.trim())

/** 链式 fallback 里出现的所有名字。 */
function chainNames(fb: string): string[] {
  const names: string[] = []
  for (let i = fb.indexOf('var('); i !== -1; i = fb.indexOf('var(', i + 1)) {
    const { inner } = balanced(fb, i + 3)
    const n = topSplit(inner)[0].trim()
    if (n.startsWith('--')) names.push(n)
  }
  return names
}

/**
 * 断言的是**名字集合**,不是 `file:line` 清单 —— 后者每改一行 CSS 都会整片漂移,于是修 bug 的
 * 人得顺手改一串行号,几次之后就没人再信这个测试了。行号只进报错信息(要修的人一眼能定位)。
 */
const names = (us: Use[]) => [...new Set(us.map((u) => u.name))].sort()
const where = (us: Use[]) =>
  '\n' + us.map((u) => `  styles.css:${u.line}  var(${u.name}${u.fallback ? ', …' : ''})`).join('\n')

// ── E1 / E2 / W1:失效清单 ────────────────────────────────────────────────────
//
// 这三个数组**现在是空的,并且必须一直是空的**。
//
// 留成变量而不是把 `[]` 写进 expect,是因为它们当初是**存量清单**:护栏落地时里面装着
// 8 个未定义的 token(E1 4 个 / E2 1 个 / W1 3 个),阶段 1 的每个 commit 从这里删掉一个
// —— 那样每一步都是绿的。一个一上来就红的护栏活不过两天。
// ⚠️ 往回加名字 = 把一个静默失效的 token 声明为"允许存在"。别这么干:去 :root 里定义它。
//    真要临时挂一个,在那一行写清为什么、以及谁来收。
const TODO_E1: string[] = []
const TODO_E2: string[] = []
const TODO_W1: string[] = []

describe('styles.css · 变量引用完整性', () => {
  it('E1 无 fallback 且未定义 → 整条声明被浏览器丢弃', () => {
    const bad = USES.filter((u) => !u.fallback && !isKnown(u.name))
    expect(
      names(bad),
      '这些 var() 解析失败,CSS 规矩是「整条声明变 unset」—— 控制台不报错、样式静默消失。' +
        '在 :root 里定义它们,或改成引用已有 token。' +
        where(bad)
    ).toEqual(TODO_E1)
  })

  it('E2 链式 fallback 全部未定义 → 同样被丢弃', () => {
    const bad = USES.filter((u) => {
      if (isKnown(u.name)) return false
      if (!u.fallback || !fallbackIsPureVar(u.fallback)) return false
      return chainNames(u.fallback).every((n) => !isKnown(n))
    })
    expect(names(bad), 'var(--a, var(--b)) 两级都没定义 = 和 E1 一样静默失效,只是更难看出来' + where(bad)).toEqual(
      TODO_E2
    )
  })

  it('W1 假活:未定义但兜着一个字面值', () => {
    // 这类能跑,所以最难发现,但兜的是**离色板的写死值** —— 主题一翻就不跟着走(`--line` 兜
    // rgba(0,0,0,0.08),暗色主题下那条边框等于不存在)。lint 必须同时抓 E1 和 W1,否则
    // 修完硬失效,假活会继续烂着。
    const bad = USES.filter((u) => !isKnown(u.name) && u.fallback && !fallbackIsPureVar(u.fallback))
    expect(names(bad), '新增一个「未定义 + 字面兜底」的 token 就会让这条红 —— 请在 :root 里定义它' + where(bad)).toEqual(
      TODO_W1
    )
  })

  it('自动扫出来的 JS 注入白名单还在(手写白名单会烂,见取舍 ③)', () => {
    // 这几个是**故意**只在 JS 里赋值的:壁纸 URL、git 图缩进、待办折线点数、秘书挂钩坐标、
    // 藤线实验室缩放、分段控件指示条的位置。它们在 CSS 里只被 var() 读。若某个改了名而
    // CSS 侧忘了同步,E1 会先红;这条只是把「白名单确实扫到了」钉住,防扫描正则被改坏后
    // E1 变成假绿。
    //
    // `--seg-*` 那四个只能在 JS 里算:分段控件的格子**不等宽**(「文件/搜索/Git」字数不同),
    // 纯 CSS 的 `calc(序号 * 100%)` 那招用不了,只能量(`motion.ts` 的 `useSegIndicator`)。
    // `--tab-ind-*` 那四个同理:标签条里的标签宽度也不等,量的是当前活动标签的
    // offsetLeft/Top/Width/Height(`motion.ts` 的 `useTabIndicator`),喂给标签条(`.tabbar`)
    // 滑动指示条的 `::before`/`::after`(styles.css「标签条的滑动指示条」+ 倒影皮插件的 CSS 的
    // 竖条)。跟 `--seg-*` 是两套独立变量,没有混用(理由见 useTabIndicator 头注)。
    expect([...INJECTED.keys()].sort()).toEqual([
      // 插件皮开机那一小段的行内底色(main.tsx 用 boot.bg 盖,skins/inject.ts 注入完摘掉)。
      // CSS 里本来就有定义,只是 JS 也会临时写它 —— 见 inject.ts 头注 ③。
      '--bg',
      // 挂钩「联机线」那两支动画的时长。只能在 JS 里给:它是 `trackFor(anim, gap).dur` 按
      // 当前动画 + 挂距算出来的(butler-hanger.tsx:114),而 CSS 侧只 `var()` 读它 ——
      // 0.62 / 0.86 这两个数在 styles.css 里已经各躺了六处,再抄一遍必然漂。
      // ⚠️ 它的**唯一** CSS 使用处在 点阵皮插件的 CSS(不在 styles.css 里),所以 E1 抓不到
      //    它改名 —— 这条断言是那种情况下唯一的哨兵。
      '--bh-cable-dur',
      // 吊挂装饰的几个锚点。本来全有 styles.css 的 `:root` 兜底值(E1/W1 抓得到改名),
      // 2026-10-04 起**两套坐标系各写一份**:主窗口那半边(`useHangerAnchor`)写的是窗口
      // 视口坐标、只喂 `.bhang__crown`;秘书那半边(`applyHangerLocal`)写的是那块原生 view
      // 自己的视口坐标,喂搬进去的绳身/顶篷/联机线。整段理由见 butler-hanger.tsx 的文件头。
      '--bh-canopy-off',
      // `--bh-gap` 在 styles.css 里本来是 `calc(--butler-top − --bh-top)` 算出来的,秘书那份
      // 文档必须**改成直接盖真值**:`--butler-top` 有工具条两态 58/77,而 main 的 TOP_MARGIN
      // 是常量 58、卡压根不跟着下去,照 CSS 算会得到一道屏幕上不存在的 35.5px 缝。
      '--bh-gap',
      '--bh-hang',
      '--bh-top',
      '--bh-x',
      // 秘书原生 view 的出血余量(2026-10-04)。只能在 JS 里给:它是**落法的函数**
      // (`butlerBleedFor(anim)`,shared/butler-bleed.ts),而且必须和 main 进程给 view 定
      // bounds 用的是同一份数 —— 在 CSS 里再写一份字面值就等于开了第二个真源,两边一漂,
      // 卡就会偏出血那么多。`.butler-drawer` 的 top/right 带 `0px` 兜底,所以 E1/W1 抓不到
      // 它改名,这条断言是哨兵。
      '--butler-bleed-right',
      '--butler-bleed-top',
      // 主窗口内容区的真实宽高(Stage 3e 漏补的两个,2026-10-04 一并收编)。只能在 JS 里给:
      // `.butler-drawer` 的宽高上限要按**主窗口**算,而秘书是一块独立 view —— 它自己的
      // 100vw/100vh 指向的是自己的 bounds,而 bounds 又由这份文档量出来的尺寸反过来决定,
      // 直接用就会一路塌缩到 0(死锁的完整说明见 channels.ts `hostSize` 头注)。
      '--butler-vh-ref',
      '--butler-vw-ref',
      // 待办排期(2026-11-09,tasks-sched.css):`--c` 设置页项目色板那几颗色块各自的颜色、
      // `--pc` 项目色(胶囊 / 卡片左边色条 / 容量条那一段)—— 颜色来自用户的项目表,只能在
      // JS 里给;`--dx` 理由气泡入场动画的方向(气泡翻到卡片左边时反过来)。
      '--c',
      // 容量条(task-sched-ui.tsx 的 CapBar,2026-12-12):`--cap-w` 容量落在条上的位置、`--cap-hr`
      // 一小时占容量宽的百分比。只能在 JS 里给:条的比例尺 = max(容量, 已用) × 1.04,每天不一样。
      // ⚠️ 基座 CSS 不读它们,**唯一**使用处在 手账皮插件的 CSS(打卡格的外框和小时刻度),
      //    E1 抓不到改名 —— 这条断言是哨兵。
      '--cap-hr',
      '--cap-w',
      // csv 表格视图的列宽模板(2026-10-26)。只能在 JS 里给:每列多宽是按这份文件的内容
      // 估出来的(csv-table.ts 的 columnWidthsCh),表头行和每一行数据都读同一个 var,
      // 才保证上下对得齐。
      '--csv-cols',
      // 全屏阅读(2026-12-04/05,editor/html-doc-bridge.ts + doc-fullscreen.tsx):`--doc-bg/fg`
      // 是 html 页面经预览桥报上来的自身底色 / 字色(只有页面那边知道);`--docbar-h` 是量出来的
      // 工具条实际高度(mac 上给红绿灯让位,和别的平台不一样高)。
      '--doc-bg',
      '--doc-fg',
      '--docbar-h',
      '--dx',
      // `--dx` 之外的另一半:重置券礼盒到账时七片彩纸各自飞向哪(reset-gift.tsx 的 BURST)。
      // 只能在 JS 里给:七片方向各不相同,CSS 里写七条 :nth-child 是把数据抄成样式。
      '--dy',
      // 改动列表树状视图里那一行的**层深**(0/1/2…)。只能在 JS 里给:缩进 = 层深 × --git-step,
      // 而"这一行在第几层"是摊平可见行时算出来的(git-file-tree.ts 的 flattenVisible)。
      '--git-depth',
      '--git-indent',
      // 设置→通用里的名字(CSS 字符串)。只能在 JS 里给:它是用户数据,不是样式;
      // 手账皮气泡上方的署名是伪元素 `content`,只能从变量里拿(use-profile.ts)。
      '--me-name',
      '--pc',
      // 清单行首项目列的宽度:设置 › 待办 › 项目与容量 里的「项目列宽」滑块(TaskSchedPrefs.pcolEm),
      // tasks.tsx 挂在 .tv-sect-list 上;CSS 侧只有 var(--pcol-w, 7.2em) 的兜底读。
      '--pcol-w',
      // 草稿纸左/右半屏时四周的留白,量的是「顶部面板(标题栏+项目工具条)渲染高度」
      // (`.app`/`.workarea` 的高度差,scratch.tsx 的 useLayoutEffect)。2026-10-18 新增,
      // 换皮/开关项目工具条都会变,写死在 CSS 里就对不上了。
      '--scratch-pad',
      '--seg-h',
      '--seg-w',
      '--seg-x',
      '--seg-y',
      '--tab-ind-h',
      '--tab-ind-w',
      '--tab-ind-x',
      '--tab-ind-y',
      // mac 红绿灯组的右缘(2026-12-03,main.tsx):按系统实际灯组尺寸量出来的,横向让位跟着它走。
      '--tl-right',
      '--vlab-s',
      '--wallpaper',
      '--wallpaper-blur',
      '--wallpaper-pane',
      '--wallpaper-veil'
    ])
  })
})

// ── T2:受检冗余 ──────────────────────────────────────────────────────────────

/**
 * 取一个规则块的声明正文(从 `sel` 之后第一个 `{` 到配平的 `}`),归一化空白。
 *
 * CSS 无法把一份 token 表跨 `@media` 边界共享(媒体条件折不进选择器列表),所以暗色调色板
 * 必然有两份、毛玻璃也必然有两份。**不去重,改成受检冗余** —— 让「两份必须逐字一致」变成
 * 机器断言,而不是文件顶上那句「keep them in sync」的口头约定。
 */
function blockAfter(sel: string): string {
  const at = SRC.indexOf(sel)
  expect(at, `找不到选择器 ${sel} —— 它改名或搬家了,把这个测试一起改`).toBeGreaterThan(-1)
  const open = SRC.indexOf('{', at)
  const { inner } = balancedBlock(SRC, open)
  return inner
    .split(';')
    .map((d) => d.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(';\n')
}

describe('styles.css · 双写一致(T2)', () => {
  it('两块暗色调色板逐字一致', () => {
    const media = blockAfter(":root:not([data-theme='light'])")
    const forced = blockAfter(":root[data-theme='dark']")
    expect(forced, 'OS 暗 + auto 与「强制暗」必须是同一套值,否则两种走法下的界面会不一样').toBe(media)
  })

  it('两块暗色毛玻璃逐字一致', () => {
    const media = blockAfter(":root[data-platform='darwin']:not([data-theme='light'])")
    const forced = blockAfter(":root[data-platform='darwin'][data-theme='dark']")
    expect(forced).toBe(media)
  })

  it('默认皮的两块助理夜色逐字一致', () => {
    const media = blockAfter(":root[data-skin='selena']:not([data-theme='light']) .butler-drawer")
    const forced = blockAfter(":root[data-skin='selena'][data-theme='dark'] .butler-drawer")
    expect(forced).toBe(media)
  })
})

// ── T5:同一个规则块里的重名声明 ───────────────────────────────────────────────

/**
 * 同一个规则块里**不许**把同一个属性写两遍。
 *
 * 起因是一处真的坏了两天的动画(2026-08-11 → 08-13):`.butler-drawer__badges` 里先写了
 * `transition: height 2s …`(想要的,和看板/抽屉同步),块尾又留着一条漏删的
 * `transition: height 0.26s …` —— 同名声明**后写的赢**,于是徽章行按 .26s 跑、别人按 2s。
 * 表现是秘书面板展开时先窜高 28px 再慢慢爬,用户报「一顿一顿」。
 *
 * 这类坏法和 E1(引用未定义的变量)是同一族:**没有任何报错**,浏览器照规矩执行,而人读
 * 代码时眼睛会停在写着期望值的那一条上 —— 上面那段注释解释了 2s 的道理,道理是对的,
 * 只是那条声明从来没生效过。所以只能立机制。
 *
 * ⚠️ 判据是**全属性**,不只 transition。写这条时全文件 0 处命中,所以门槛按 0 立;
 *    这也是 CSS 里"渐进增强双写"(`background: red; background: linear-gradient(…)`)在这份
 *    文件里从未被用过的证据。将来真要用那个手法,不是把这条测试关掉,而是往 ALLOW 里加一行
 *    并写清为什么 —— 那一行改动在 review 里非常显眼(同取舍 ④ 的棘轮)。
 */
const DUP_ALLOW = new Set<string>()

describe('styles.css · 同块重名声明(T5)', () => {
  it('没有任何属性在同一个规则块里被写两遍', () => {
    const hits: string[] = []
    for (let i = 0; i < SRC.length; i++) {
      if (SRC[i] !== '{') continue
      const close = SRC.indexOf('}', i)
      if (close === -1) break
      const nextOpen = SRC.indexOf('{', i + 1)
      // 不是叶子块(里面还套着 @media / 选择器)—— 跳过,外层循环自己会走到里面那些。
      if (nextOpen !== -1 && nextOpen < close) continue
      const inner = SRC.slice(i + 1, close)
      // 按**顶层**分号切(`transition: a .3s, b .3s` 里没有分号,但 `url(data:…)` 之类有)。
      const seen = new Map<string, number>()
      let depth = 0
      let start = 0
      for (let k = 0; k <= inner.length; k++) {
        const c = inner[k]
        if (c === '(') depth++
        else if (c === ')') depth--
        else if ((c === ';' || k === inner.length) && depth === 0) {
          const off = i + 1 + start
          const m = /^\s*([-a-zA-Z][\w-]*)\s*:/.exec(inner.slice(start, k))
          start = k + 1
          if (!m) continue
          const prop = m[1].toLowerCase()
          if (DUP_ALLOW.has(prop)) continue
          const first = seen.get(prop)
          if (first !== undefined) hits.push(`${prop} —— :${lineOf(first)} 那条被 :${lineOf(off)} 盖掉了`)
          else seen.set(prop, off)
        }
      }
      i = close
    }
    expect(hits, `同一块里写了两遍的声明(后写的赢,前面那条连注释一起变成谎话):\n  ${hits.join('\n  ')}`).toEqual([])
  })
})

// ── 定点几何:会被"顺手改一个数"破掉的算式 ────────────────────────────────────

describe('styles.css · 「展开全部」的让位算式', () => {
  /** 取某条规则里某个属性的字面 px 值。 */
  const pxOf = (sel: string, prop: string): number => {
    const at = SRC.indexOf(sel + ' {')
    expect(at, `找不到 ${sel}`).toBeGreaterThan(-1)
    const open = SRC.indexOf('{', at)
    const { inner } = balancedBlock(SRC, open)
    const m = new RegExp(`${prop}\\s*:\\s*(-?[\\d.]+)px`).exec(inner)
    expect(m, `${sel} 里没有字面 px 的 ${prop}`).not.toBeNull()
    return Number(m![1])
  }

  it('clip 上限 + footer 让位 = 240(卡片高度的**上界**)', () => {
    // footer 是 `position: absolute; inset: 0` 贴在**外层**的底缘,而它是**实底**(不再是渐变)
    // —— 不给外层留出这 26px,它就直接盖在最后一行上。两个数是一对:改一个不改另一个,
    // 要么又开始吃字,要么卡片凭空长/缩 26px。
    // ⚠️ 240 现在是**上界**而不是定值:渲染时 `App.tsx` 的 `snapToLine` 会把 clip 往下吸附到
    //    整数行(见那儿的注释:固定 214 会切出半行,而汉字被切一半是看得见的),所以实际总高
    //    在 [240 − 一行, 240] 之间。这条断言守的是"上界这一对数字没被拆开"。
    expect(pxOf('.toolbody__clip', 'max-height') + pxOf('.toolbody.is-clipped', 'padding-bottom')).toBe(240)
  })

  it('让位挂在外层,不是挂在 clip 自己身上(那样是 no-op)', () => {
    // `overflow: hidden` 的裁剪边是 **padding box** 而不是 content box:给 clip 加
    // padding-bottom,溢出的内容会照常流进 padding 区、一直画到 max-height 才被切掉,
    // 裁剪高度纹丝不动。这条断言就是钉住"别把它挪回 clip 上"。
    const at = SRC.indexOf('.toolbody__clip {')
    const { inner } = balancedBlock(SRC, SRC.indexOf('{', at))
    expect(inner, '.toolbody__clip 上不该有 padding-bottom —— 它对裁剪没有任何作用').not.toMatch(/padding-bottom/)
  })
})

describe('styles.css · magit 的行高只有一个来源', () => {
  // 虚拟滚动按「序号 × ROW」纯算,不量 DOM。两边对不上时滚动条长度和实际内容差一截、
  // 光标越滚越偏,而且**不报错**。
  it('★ :root 上的 --magit-row-h 与 magit/model.ts 的 ROW 是同一个数', () => {
    const { inner } = balancedBlock(SRC, SRC.indexOf('{', SRC.indexOf(':root {')))
    expect(Number(/--magit-row-h\s*:\s*(\d+)px/.exec(inner)?.[1])).toBe(ROW)
  })

  it('.mg-row 的 height / line-height 都走那个 var,没有第二个字面值', () => {
    const at = SRC.indexOf('.mg-row {')
    expect(at, '找不到 .mg-row').toBeGreaterThan(-1)
    const { inner } = balancedBlock(SRC, SRC.indexOf('{', at))
    expect(inner).toMatch(/height:\s*var\(--magit-row-h\)/)
    expect(inner).toMatch(/line-height:\s*var\(--magit-row-h\)/)
  })
})

describe('styles.css · 聊天时间线的行间距与 chat-rows 的 CHAT_ROW_GAP 是同一个数', () => {
  // 聊天虚拟滚动(阶段2,设计文档)按行算像素
  // 前缀和,`.chat__log`/`.chat__section` 这两层 `gap` 就是相邻两行之间的那条视觉缝隙——
  // 两处 CSS 写法与 chat-rows.ts 的 `CHAT_ROW_GAP` 是同一个事实的三处写法,任何一处漂了,
  // 表现都是"滚动条长度跟实际内容差一截,越滚越偏",而且不报错。
  it('★ .chat__log 的 gap 与 CHAT_ROW_GAP 是同一个数', () => {
    const at = SRC.indexOf('.chat__log {')
    expect(at, '找不到 .chat__log').toBeGreaterThan(-1)
    const { inner } = balancedBlock(SRC, SRC.indexOf('{', at))
    const m = /gap:\s*(\d+)px/.exec(inner)
    expect(m, `.chat__log 必须有字面 px 的 gap(实际:${inner.slice(0, 80)})`).toBeTruthy()
    expect(Number(m![1])).toBe(CHAT_ROW_GAP)
  })

  it('★ .chat__section 的 gap 与 CHAT_ROW_GAP 是同一个数(同一 section 内相邻两行的缝)', () => {
    const at = SRC.indexOf('.chat__section {')
    expect(at, '找不到 .chat__section').toBeGreaterThan(-1)
    const { inner } = balancedBlock(SRC, SRC.indexOf('{', at))
    const m = /gap:\s*(\d+)px/.exec(inner)
    expect(m, `.chat__section 必须有字面 px 的 gap(实际:${inner.slice(0, 80)})`).toBeTruthy()
    expect(Number(m![1])).toBe(CHAT_ROW_GAP)
  })
})

// ── T4:度量棘轮 ──────────────────────────────────────────────────────────────

/** 某个属性的字面 px 值出现了几次(值里带 `var(` 的不算)。 */
function literalPx(prop: RegExp): number {
  let n = 0
  for (const m of SRC.matchAll(new RegExp(`(?:^|[;{}])\\s*(${prop.source})\\s*:([^;{}]*)`, 'g'))) {
    const value = m[2]
    if (value.includes('var(')) continue
    if (/-?\d*\.?\d+px/.test(value)) n++
  }
  return n
}

/**
 * `transition` 一族里**不走 `var()`** 的字面时长出现了几次。
 *
 * 为什么只数 `transition` 不数 `animation` —— 不是漏了,是这两类东西的性质不同:
 *
 *  · `transition` 就是「转场」本身。它该跟着 `--dur-*` 走,于是也才跟得上
 *    `:root[data-motion]` 那个开关(设置 → 外观 → 动效)。写死一个数 = 那一处永远不受
 *    用户的选择控制,而且**不报错** —— 正是这条棘轮要挡的坏法。
 *
 *  · `animation` 里现存 70 条,几乎全是**本来就该写字面值**的两类:
 *      ① 秘书面板那 17 条(`bh-*` / `butler-*`)—— 2026-08-14 起是禁区,它的节奏是逐帧调
 *        出来的(判据见 e2e/butler-morph-probe.mjs),不许顺手收进公共 token;
 *      ② 转圈 / 脉冲 / 呼吸这类**「正在进行」的状态指示**(`selena-spin`、`mic-pulse`、
 *        `tl-pulse`…)—— 它们不是转场。时长归零 = 图标停住 = 读成"卡死了",而那正是它们
 *        要否认的事(理由写在 styles.css 的 `@keyframes selena-spin` 上面)。
 *    把这 70 条一起数进来的话,棘轮的读数几乎全由"本来就不该动的东西"构成,
 *    加一条新的转场也未必顶破基线 —— 那样它就不叫棘轮了。
 *
 * ⚠️ 别改成复用 `literalPx()`:那个数的是 `px`。这里要数的是 `s` / `ms`,而且一条
 *    `transition: opacity .12s, transform .12s` 里有**两个**时长,两个都得算。
 */
function literalDur(): number {
  let n = 0
  for (const m of SRC.matchAll(/(?:^|[;{}])\s*(transition|transition-duration)\s*:([^;{}]*)/g)) {
    const value = m[2]
    if (value.includes('var(')) continue
    n += (value.match(/(?:^|[\s,])-?\d*\.?\d+m?s\b/g) ?? []).length
  }
  return n
}

/** gap / padding 里离 2px 网格的取值(3px / 5px / 7px / 9px …)出现了几次。 */
function offGrid(): number {
  let n = 0
  for (const m of SRC.matchAll(/(?:^|[;{}])\s*(gap|row-gap|column-gap|padding(?:-\w+)?)\s*:([^;{}]*)/g)) {
    const value = m[2]
    if (value.includes('var(')) continue
    for (const px of value.matchAll(/(-?\d*\.?\d+)px/g)) {
      const v = Math.abs(Number(px[1]))
      if (v > 0 && v % 2 !== 0) n++
    }
  }
  return n
}

describe('styles.css · 度量棘轮(T4:只许降)', () => {
  // ⚠️ 这四个数是**基线**,不是目标。降了就把这里的数字一起改小(那是好事)。
  // 想调大必须在这一行写清理由 —— 改动在 review 里非常显眼,这是刻意的。
  // 基线变更记录:落地时是 256 / 60 / 24 / 240;把 `999px` 与 11/12/13/14px 的字号字面量
  // 收进 --r-pill / --fs-* 之后降到 130 / 45 / 21 / 240(那一批 121 处替换是零像素的,
  // 证明方式见那个 commit:对改动前的文件做同样的正向替换,结果与改动后逐字节一致)。
  it.each([
    // 130 → 131:2026-08-27 多引擎那批界面(引擎弹层 `.engpop__*`、项目工具条的
    // `.projbar__where`、坞标签的 `.docktab__mark`)。净增就这一条 `font-size: 9px` ——
    // 它比 `--fs-xs` 还小一档,而这一档**没有 token**:同一个数今天已经在
    // `.runpop__tag` / `.linkmenu__pin` / `.skill__caret` / `.tv-when-chev` 上出现过(都在基线里)。
    // 新加的这一处是抄它们的,不是新立一档字号。要收的话该一次把这 5+ 处一起收进
    // `--fs-2xs`,那是独立任务(会动到别的界面,需要视觉验收)。
    ['字面 px 字号', () => literalPx(/font-size/), 131],
    // 46 → 42:2026-09-20 把「小号 code/tag 徽标」这一档的 4 处字面 `border-radius: 3px`
    // (`.runpop__foot code` / `.runpop__tag` / `.engpop__hint code` / `.docktab__x`)
    // 收进新 token `--r-2xs: 3px`——零像素,数值原样不变,只是不再是字面量。
    // (中间那笔 45 → 46 的历史:2026-08-24 `1e67d208` 引擎药丸给 `.engpop__hint code`
    // 加的就是这第 4 处,当时该红没有红,是立基线之后一直没人重跑过这条测试。)
    ['字面 px 圆角', () => literalPx(/border-radius/), 42],
    // 21 → 23:2026-08-11 按用户验收复活了秘书抽屉的「分区发光线」,它的两道光晕
    // (`0 ±1px 10px -6px rgba(179,157,255,.8)`)各算一条字面 px 阴影。这是**有意加回**的两条,
    // 不是漂移 —— 见 styles.css 里那段(线 + 光晕合起来才是这个效果,少哪一半都不是)。
    // 23 → 24:2026-08-12 对话改成底部抽屉(`.butler-drawer__sheet`),它需要一道**朝上**的
    // 投影(`0 -8px 24px`)才读得出"浮在看板之上" —— 抽屉这个隐喻全靠它,只留 border-top 会
    // 读成又一条分隔线。净增就这一条:同批加的假输入框那道 inset 高光已经删掉(在半透明玻璃
    // 上本来也几乎看不见),圆角/字号/网格外 padding 三项则全部收进了 var(),没占额度。
    // 24 → 25:2026-08-12 magit 阶段 3 的 transient 菜单与 minibuffer。它们**浮在 buffer 上**,
    // 而底下就是一片同色的等宽文本 —— 只有边框的话读出来是"又一段 section",投影是这个隐喻的
    // 全部。净增只有一条:两块的外壳已经合成同一条规则(它们在概念上就是同一层),而这一批新
    // 样式里的圆角、字号、网格外 padding 全部收进了 var() / 偶数网格,一格额度都没占。
    // 25 → 26:2026-08-14 magit 从"独占右半屏"改成**一层弹窗**(`.magit-overlay__panel`)。
    // 它需要一道比别处都重的投影(`0 24px 64px`)才读得出"浮在整块主区之上" —— 底下那层是
    // 完整的编辑器(文件树 + 代码库管理面板),投影轻了会读成"面板换了一块内容"而不是
    // "上面盖了一层"。净增就这一条:这一批新样式里的圆角、内外边距全部收进了 var() / 偶数
    // 网格,一格额度都没占。
    // 26 → 25:2026-08-17 magit 那一层从居中弹窗改成**铺满整块主区**,上面那道
    // `0 24px 64px` 连同 border / border-radius 一起删了 —— 它说的是"我浮在别的东西上面",
    // 而这一层现在**就是**主区。再有人想给它加回投影,先想清它浮在谁上面。
    // ⚠️ 想自己数一遍的话:必须**先去注释再数**(`SRC` 就是去过注释的 `RAW`)。拿原文数会
    //    少 2 条 —— 那两条声明的同一行前半截是块注释,`(?:^|[;{}])` 那个前导判据在原文里
    //    对不上,注释换成空格之后才对得上。落地这次就先信了少数的那份,把基线写成 23,
    //    被这条断言当场按住(它比手数的脚本可靠,这正是它存在的理由)。
    // 25 → 26:2026-08-27 引擎面板。净增一条,来自 `.harness__record.is-open` 与
    // `.harness__danger` 的 `inset 2px 0 0 var(--accent|--err)` —— 那**不是投影,是左侧那道
    // 强调条**:用 box-shadow 而不是 border-left,是因为 border 会把整块内容往右推 2px,
    // 展开/收起时行首就会跳一下。同批的浮层投影 `0 8px 20px` 顶掉了两条被删的老的,
    // 圆角/字号则全部走了 var(),没占额度。
    ['字面 px 阴影', () => literalPx(/box-shadow/), 26],
    // 240 → 243:2026-08-27 引擎弹层。三条,全部是**逐字抄它的孪生组件**:
    // `.engpop__tag` / `.engpop__chip--warn` 的 `padding: 1px 6px`(同 `.runpop__tag` /
    // `.runpop__chip` / `.magit__chip`)、`.engpop__conn` 的 `gap: 5px`(同 `.runpop__name`)。
    // 引擎弹层和运行弹层是同一种东西的两块(工具条上并排的两颗按钮各弹一块),
    // 度量对不上会当场被看出来。⚠️ 这三条**不是新立的度量**,所以要收的话得连同已在基线里的
    // 那几条一起收 —— 只改新的这三条,结果是两块并排的弹层高度差 2px。
    // 243 → 244:2026-09-17 `/` 斜杠命令菜单。一条,`.mention__opt-line` 的 `gap: 7px` ——
    // 它是**逐字抄 `.mention__opt` 自己的 gap**:命令那种两行候选项里,`/名字` 和参数提示的
    // 横向关系,就是单行候选项里文件名和路径的那个关系,两块菜单还占屏幕上的同一格
    // (`.mention__menu`,同一时刻只开一块)。改成 6/8px 就是在同一个菜单里立第二套度量。
    // ⚠️ 同批新样式里其余的数全部压回了偶数网格或直接继承:`.mention__opt--two` 不重写
    //    padding(继承 6px 8px)、`.composer__slash-hint` 是 `gap: 8px` / `padding: 2px 2px 6px`。
    // 244 → 245:097bc0f(常驻区/会话区拖拽分隔线)加了一条 `gap: 3px`,当时没人跑这条测试
    //   (该红没红,漂了一版没被抓到)。
    // 245 → 248:2026-09-29 待办回收站。两条,同样是**逐字抄孪生组件**:`.tv-trashbtn` 的
    //   `gap: 5px`(同 `.tv-filtbtn`——回收站按钮要和筛选按钮长一个样,同一排同一档重要性),
    //   `.tv-trash__restore`/`__wipe`/`__empty` 的 `padding: 3px 9px`(同 `.tv-d-del`——都是
    //   行内文字按钮,`3px 9px` 出现两次(3 和 9 都是奇数)所以净增 3 条而不是 2 条)。
    // 248 → 249:2026-10-18 草稿纸三态布局这一轮验证时发现 HEAD 已经是 249(`git show
    //   d667ffd` 之前就是——是「历史侧栏加载更多」提交加的 `padding: 5px 10px`,和本轮草稿纸
    //   改动无关,本轮自己新加的 padding 全走 `var(--scratch-pad, 12px)`,被 offGrid() 的
    //   `var(` 判断跳过)。该红没红漂过去的一条,先如实记账,不在这轮里替别的功能找补。
    ['离 2px 网格的 gap/padding', offGrid, 249],
    // 2026-08-14 新立的第五条。基线 76 = 立这条时 `transition` 里还没收进 `var(--dur-*)` 的
    // 字面时长条数(51 条声明,一条里可以有好几个时长)。
    //
    // 它和上面四条的性质**不完全一样**:那四条是"别再漂了",这条还带一个**方向** ——
    // 这 76 个数是历史欠账(9 种时长 × 3 种单位写法混着写),它们每收一条进 `var(--dur-*)`,
    // 那一处就同时接上了「设置 → 外观 → 动效」那个开关。所以这个数**应该一路降到接近 0**,
    // 降下来就把这里改小。剩得下来的只该是**有理由**的:那种"这一处的节奏和别处就是不同,
    // 理由写在旁边"的字面值。
    //
    // ⚠️ 秘书面板与转圈/脉冲那两类不在这条的射程里(它们是 `animation` 不是 `transition`),
    //    理由见 literalDur() 上面那段。
    // 76 → 77 → 35 的账:
    // · 76→77(2026-08-14 立基线后 ~ 2026-08-23):HEAD 本身漂到 77(某 UI 提交往 transition
    //   塞了一条字面时长没同步这里)。曾一度把基线抬到 77 放行回归 —— 那是**绕过**,债没还。
    // · 77→35(2026-08-23):真还债。把 26 条**整条纯精确**的声明(42 个字面时长,全是
    //   120ms/0.12s=--dur-1、180ms=--dur-2)收进 `var(--dur-*)`,逐字节等值、零视觉变化。
    //   剩下的 35 个是**有理由留字面**的:① 150ms×8 卡在 120/180 正中间,归并任一边都差 30ms
    //   (1.8 帧)可感知,得等一次带视觉验证的动效统一才收;② 混合声明(L9662/L13120/L13636)
    //   里的 0.12s —— 一旦给同声明引一个 var,literalDur 会整条跳过、把同声明的 0.16s/0.22s
    //   藏起来**假降**,所以整条留字面;③ 0.01ms !important / 1ms / 0.01s 是 reduce-motion 与
    //   近瞬时的极端值,本就该字面;④ 其余 0.1/0.16/0.2/0.22/0.3/0.5/.26s 是零散非 token 值。
    //   **方向仍是只降**:进一步收 ①② 那批需要动效归并(有 20~50ms 视觉变化),是独立任务。
    ['transition 里的字面时长', literalDur, 35]
  ])('%s 不超过基线', (_label, count, baseline) => {
    expect(count(), '加了新的字面值就会红。要么同时收掉一条旧的,要么把这里的基线调大并在这一行写清理由').toBeLessThanOrEqual(
      baseline
    )
  })
})

describe('styles.css · skin 泄漏棘轮(设计文档 §10 / §11 阶段 0 的 0.8)', () => {
  // 判据、分类逻辑全在 e2e/skin-leak-audit.mjs 里(`leakTotals` 是它的 --json 输出同一份
  // 数据),这里只做棘轮比较——和上面 T4 是同一条纪律(只许降),但**判据来源不同**:
  // T4 是这份测试自己数的(font-size/radius/shadow/gap/transition 五类硬编码正则),这里
  // 是「skin 换了它会不会跟着变」那条判据(声明属性名是否以 `--` 开头)——审计脚本的
  // `RULES` 记了 10 类,§10 说的「九类」不含 `motion`(它自己的 note 写着「和 skin 关系
  // 较弱」),这里索性连它一起按基线文件里有的 key 逐条 it.each,不用在两处分别维护
  // 「到底是几类」这个数字。基线落在
  // e2e/skin-leak-baseline.json——**不放这个文件里当字面量**是因为九个数字改动频率和
  // 阶段 0 的循环强绑定,放一份能被 `--json` 直接生成/核对的文件,比每次手抄九个数字进
  // 测试源码可靠(核对基线时跑一条命令就行,不用眼睛去比对两处数字有没有抄错)。
  //
  // ⚠️ 2026-08-31 立基线那天数的是:color 166 / radius 45 / radiuspct 40 / shadow 0 /
  //    borderw 100 / blur 4 / tracking 29 / fontsize 2 / fontfamily 45 / motion 69——
  //    这是 §11 阶段 0 的 0.1–0.7 做完之后的现状,不是「方案设想中最终应该收到」的数。
  //
  // ⚠️ 2026-09-06 重录成:color 124(styles.css 治理期间收窄的,见 P3-7)/ radius 45 /
  //    radiuspct 40 / shadow 0 / borderw 96(而不是抬到 104——8 处 box-shadow 画的
  //    `0 0 0 1px` 焦点环/强调条字面 `1px` 换成 `var(--bw)`,和它语义完全一致的
  //    1px 描边宽度 token,逐像素零差异)/ blur 4 / tracking 30(29→30 是新对话空态
  //    「推荐仓库/大模型资讯」两块卡片新增的一处同款光学微调,见 styles.css 里
  //    `--tracking` 那条注——不强行套 token,和其余 29 处一样是设计决定)/ fontsize 2 /
  //    fontfamily 45 / motion 71(69→71 也是同一次新增卡片:一个骨架呼吸动画 + 复用
  //    `selena-spin` 转圈——motion 这一类本就「和 skin 关系较弱」,見 skin-leak-audit.mjs
  //    对应 RULES 项的 note,不勉强套 `--dur-*`)。中间这一个月 styles.css 被其余
  //    ~40 条互不相关的 feature/fix 提交动过,borderw/tracking/motion 三类各自涨了
  //    4/1/2,逐条核对过(用 a3ea157 的快照按 `(选择器, 属性, 值)` 三元组做差集)确认
  //    不是同一次改动堆出来的、也不是同一处反复漂移。
  //
  // ⚠️ 2026-09-08 青绿皮全量落地重录成:fontfamily 45 → 46,其余九个数字逐位不变
  //    (跑 `node e2e/skin-leak-audit.mjs --json` 核对过)。新增的这一条是
  //    青绿皮插件的 CSS 的 `--font-display: 'Songti SC', 'STSong', 'Kaiti SC',
  //    'STKaiti', serif`——这套皮的品牌字标要用宋体/楷体的东方观感,和 selena/点阵皮
  //    两套已有 `--font-display` 字面值同一个理由(每套皮的字体本来就该不同,这类字面值
  //    天生没法收进 token,涨这一条是「新增一套皮」本身的必然代价,不是漏收敛)。
  //
  // ⚠️ 2026-09-11 重录成:radiuspct 40 → 41,其余九个数字逐位不变。新增的是
  //    `.tab__dot { border-radius: 50% }`——会话标签「有对话在等你回答」的提醒从一枚月牙
  //    图标(`IconMoonGlyph`)统一成圆点,和项目标签条早就在用的 `.ptabs__dot--attention`
  //    同一个形状、同一条决定(同一件事不该有两种形状)。`radiuspct` 这一类本就是「画圆(头像/圆点)」,规则自己的
  //    note 写着「设计决定,非机械」,不强行收进 token。
  //
  // ⚠️ 2026-09-20 只改 radius:45 → 46 → 42,其余字段这次没有重录(实测 color 120 /
  //    tracking 29 都比基线低,还是绿的,不在这次要改的范围里)。45 → 46 是补记
  //    2026-08-24(`1e67d208`)新增的 `.engpop__hint code` 那处字面 `border-radius: 3px`
  //    (立基线之后一直没人重跑过这条测试,该红没红);46 → 42 是同一天把这处连同另外
  //    3 处同档字面 3px 圆角一起收进新 token `--r-2xs`——理由和 T4 度量棘轮那条 42 是
  //    同一件事,这里不重复贴。
  // ⚠️ 2026-09-24 md 预览的就地编辑(`.mdview-edit` / `.mdview-undo`)一度把 borderw 顶到
  //    97 —— 那两处都是「投影 + 一圈 1px 的环」,而环必须画得出来(倒影皮 `--bw: 0`,
  //    吃 `--bw` 的描边在那套皮下会原地消失)。**基线最后没动**:把手写的投影换成 `--elev-1`
  //    / `--elev-2` 之后整条声明就被规则豁免了(hit 里 `var(--elev` 那一支),顺带还把两个
  //    字面色收掉了。留这段是因为下一个人多半会重新想一遍「环能不能不画」—— 能画,换 token
  //    就行,别去动基线。
  // ⚠️ 2026-09-29 补记:31acd72(编辑内联块删除按钮改 × 符号)给 `.mdview-edit` 那颗按钮加了
  //    `font-family: inherit`,fontfamily 46 → 47,当时也没人跑这条测试(该红没红)。同一天
  //    待办回收站这批本来会再加 3 条同款 `inherit`(`.tv-trashbtn`/`.tv-danger__ok`/
  //    `.tv-danger__no`),改成直接写 `var(--font-ui)` 避开了 —— 所以这次基线只补 31acd72
  //    那一条的账,46 → 47,不是这批新加的功能欠的债。
  //
  // ⚠️ 2026-10-22 顶栏布局预设三键展开(`.layoutpick__seg`)重录成:borderw 96 → 97,
  //    其余九个数字逐位不变。新增的是 `.layoutpick__seg:focus-visible { outline: 2px
  //    solid var(--accent-ring); outline-offset: 2px }`——和它正上方 `.layoutpick__btn
  //    :focus-visible`(早就在基线里)、以及 `.titlebar__icon-btn:focus-visible` /
  //    `.taskcheck:focus-visible` 逐字一样的焦点环写法。2026-09-24 那条注记的「换
  //    `--elev-*` 能避开」只对 box-shadow 画的环成立;这里是真正的 `outline` 属性,
  //    没有对应的 `--elev-*`/`--bw` token 可换(`--bw` 是边框宽度语义,不是焦点环宽度),
  //    全仓库所有 `:focus-visible` 焦点环都是这个字面 `2px`,属于「新增一个和已有模式
  //    完全同构的按钮」的必然代价,不是漏收敛。
  //
  // ⚠️ 2026-10-22 下载许可卡(`.lsp__consent`)重录成:borderw 97 → 98,其余九个数字逐位
  //    不变。新增的是 `box-shadow: inset 2px 0 0 var(--accent)` —— 和 `.mcp__row.is-open`
  //    / `.harness__record.is-open`(两条都早在基线里)**逐字一样**的那道「左侧强调竖条」。
  //    这里**不能换成 `border-left`**:倒影皮把 `--bw` 定成 0,吃 `--bw` 的描边在那套皮下
  //    原地消失,而这道竖条是「这张卡在等你点头」的唯一视觉记号,消失了就是静默失效
  //    (那条「月历今日圆环在零描边皮下消失」的记忆已经踩过两次)。2026-09-24 那条注记说的
  //    「换 `--elev-*` 能避开」对这里不成立:`--elev-*` 是外投影,画不出 inset 的实心竖条。
  //    属于「新增一张和已有卡片完全同构的卡」的必然代价。
  const BASELINE_PATH = join(HERE, '..', '..', '..', 'e2e', 'skin-leak-baseline.json')
  const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as { totals: Record<string, number> }

  it.each(Object.entries(baseline.totals))('%s 类字面值不超过基线(%i)', (key, max) => {
    expect(
      leakTotals[key],
      `${key} 类字面值涨到了 ${leakTotals[key]}(基线 ${max})——加了新的字面值就会红。` +
        '要么同时收掉一条旧的,要么跑 `node e2e/skin-leak-audit.mjs --json > e2e/skin-leak-baseline.json` 重录基线并在这一行写清理由'
    ).toBeLessThanOrEqual(max)
  })
})

describe('styles.css · 秘书抽屉新皮就绪度棘轮(2026-09-04)', () => {
  // 起因:待办领域卡 `.butler__taskcard` 的底写着 `var(--panel-alt, var(--hover))`——
  // `--panel-alt` 全局有定义,fallback 是死代码,深色主题下拿到 #232631 压着抽屉写死的
  // 近黑墨水,实测 1.20:1。那一轮把 14 处同类病都改成读 `--butler-*`,但改完追问的是
  // 「这类错误的**机制**关掉了没有,还是只是缝好了这一批洞」——答案是没有,抽屉里借用的
  // 通用组件(composer 芯片/缩略图、settings__btn、reply 草稿卡…)一个都没登记进 `--butler-*`
  // 表。这条棘轮就是把"机制关没关"变成机器盯着的东西,不是"这一批洞缝没缝"。
  //
  // 判据、层叠裁决全在 e2e/butler-skin-readiness.mjs 里(`readinessBad` 是它的 --json
  // 输出同一份数据):抽屉是全仓唯一「极性由 skin 定、不跟应用明暗主题走」的区域,所以
  // 抽屉里任何颜色使用处,只要**胜出**的那条声明读了 `:root` 的两态 token(--muted /
  // --accent / --err / --panel-alt…),就必然有一档应用主题极性反掉 —— 与"这次改没改"
  // 无关,是几何事实。
  //
  // 比 skin-leak 那条**严一档**:基线记的是
  // 「选择器::属性 → 是否欠着」而不是一个总数——
  //   · 基线里没有的 key 上榜         ⇒ 红(新欠账:改动引入了新的两态 token 读取)
  //   · 基线里有、但已经不上榜了       ⇒ 红(基线该收紧了 —— 修好一条却不把它从基线删掉,
  //     下一个人就会以为它还欠着)
  //
  // ⚠️ 2026-09-04 立基线那天记的是 23 处,全部是「抽屉借用的通用组件没有抽屉档」这一类
  //    (composer__chip* / composer__thumb / settings__btn / reply__text / reply__err /
  //    .tl__node / .butler__attn-row / .butler__stop 平时态…),清单见基线文件本身。
  const BASELINE_PATH = join(HERE, '..', '..', '..', 'e2e', 'butler-skin-readiness-baseline.json')
  const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as { items: string[] }
  const baselineSet = new Set(baseline.items)
  const currentSet = new Set(readinessBad.map((f) => f.key))

  it('没有基线之外的新欠账', () => {
    const added = readinessBad.map((f) => f.key).filter((k) => !baselineSet.has(k))
    expect(
      added,
      `这些选择器的胜出声明新读到了 :root 的两态 token,抽屉里会有一档主题极性反掉:\n` +
        added.map((k) => `  ${k}`).join('\n') +
        '\n要么给它在 `.butler-drawer` 下补一条读 `--butler-*` 的覆盖,要么(如果确认它不在' +
        '抽屉可见范围内)跑 `node e2e/butler-skin-readiness.mjs --json > e2e/butler-skin-readiness-baseline.json` 重录基线并写清理由'
    ).toEqual([])
  })

  it('基线里没有已经修好、忘了摘掉的旧欠账', () => {
    const stale = baseline.items.filter((k) => !currentSet.has(k))
    expect(
      stale,
      `这些 key 在基线里,但探针已经不报它们了(八成是已经修好):\n` +
        stale.map((k) => `  ${k}`).join('\n') +
        '\n把它们从 e2e/butler-skin-readiness-baseline.json 里删掉,不然下一个人会以为这处还欠着'
    ).toEqual([])
  })
})

// ── 开机底色:主进程那张色表不许和 CSS 漂 ─────────────────────────────────────

/**
 * 每套皮清单里的 `bootBg`(`shared/skin-catalog.ts`)必须逐个等于 CSS 里真正的 `--bg`。
 *
 * 为什么会有这张抄出来的表:`BrowserWindow.backgroundColor` 在**渲染层画第一帧之前**就要
 * 定下来,而主进程读不到 CSS。不抄的代价是启动闪一段错色(选了点阵皮却先铺 Selena 的
 * `#f5f6f8`),那正是这张表要修的 bug —— 所以只能抄一份,然后用这条断言盯着它。
 *
 * ⚠️ 这类"同一个值躺在两处"的坏法,这份仓库的立场一直是**受检冗余**而不是口头同步
 *    (同 T2 两块暗色表)。漏改的表现是"启动那一下颜色不对",没有任何报错,而且只在
 *    冷启动的一两帧里出现 —— 人肉几乎抓不到。
 */
describe('开机底色 bootBg 和 CSS 的 --bg 逐个一致', () => {
  /** 那套皮自己的 CSS(去注释、保行数)。文件不存在或整份是空的都返回 '' —— 见 selena.css。 */
  const skinCss = (s: SkinSrc): string => (skinRaw(s) ?? '').replace(/\/\*[\s\S]*?\*\//g, '')

  /**
   * 浏览器最终会取到的 `--bg`。四级层叠的推导和两处刻意(扫所有同名块取最后一个、找不到不报错)
   * 都写在 `shared/skin-css-bg.ts` 头注里 —— 那份函数**同时**是插件皮加载闸 G4 的判据
   * (main/skins/gate.ts),判据只有一份。这里给的 ③④ 两级从 styles.css 解。
   */
  const resolveBg = (s: SkinSrc, dark: boolean): string | undefined =>
    resolveSkinBg(skinCss(s), s.id, dark, (d) => (d ? bgInBlock(SRC, ":root[data-theme='dark'] {") : undefined) ?? bgInBlock(SRC, ':root {'))

  it('仓库里每个外观插件的皮都进了名单(源码不在 `src/<id>.css` 的会被静默漏掉,下面就少测一套)', () => {
    const declared = pluginDirs().flatMap((d) => {
      const mf = join(d, 'selena-plugin.json')
      return existsSync(mf) ? ((JSON.parse(readFileSync(mf, 'utf8')) as { skins?: Array<{ id: string }> }).skins ?? []).map((k) => k.id) : []
    })
    const have = SKINS.map((s) => s.id)
    expect(declared.filter((id) => !have.includes(id))).toEqual([])
  })

  it.each(SKINS.map((s) => [s.id, s] as const))('%s 的明暗两档都等于 CSS 算出来的值', (id, skin) => {
    for (const dark of [false, true]) {
      const want = resolveBg(skin, dark)
      expect(want, `CSS 里解不出 ${id} 的 --bg —— 上面 resolveBg 那四级都没命中`).toBeTruthy()
      expect(
        skin.bootBg[dark ? 'dark' : 'light'],
        `${id} 清单里的 bootBg.${dark ? 'dark' : 'light'} 和 CSS 漂了。清单在 shared/skin-catalog.ts(插件皮在 selena-plugin.json),` +
          '症状是冷启动闪一两帧错色、没有任何报错'
      ).toBe(want)
    }
  })
})

// ── 抽屉 scope 的覆盖完整性:被 `.butler-drawer` 基线抢走的变体色 ──────────────

/**
 * 时间线节点(`.tl__node`)在**秘书抽屉**里的覆盖完整性(T6)。
 *
 * 起因(2026-09-01,用户在真机截图上圈出来的):"新会话"那颗分隔点在抽屉里比周围所有点都重。
 * `.butler-drawer .tl > .tl__node` 是 (0,3,0),而 `.tl--boundary > .tl__node` 只有 (0,2,0) ——
 * background 被抢走、填成近黑实心,而它自己那条 `box-shadow` 没人覆盖、1px 环还在,于是成了
 * 一颗"带圈的黑点":本该是这条轨上最轻的一颗(空心 = 这儿什么都没发生),结果成了最抢眼的
 * 一颗,读反了。同一条基线还顺手把 `.tl--meta` 的金色吃成了墨色。
 *
 * ⚠️ `styles.css` 里那段注释("两条都要写全,不能只覆盖一条")早就警告过这个坑,但**注释拦不住
 *    第三条** —— 当年补 tool/result 时漏了 boundary/meta,漏了半年没人看出来(err/warn 那两条
 *    是特指度相等 + 写在基线后面,靠源码顺序侥幸赢的,不是有人想到了)。所以立机制。
 *
 * 判据不是"抽屉里必须把每条都重写一遍",而是**只挑真正被遮住的**:某条变体规则的特指度低于
 * 基线(或相等但写在基线前面 ⇒ 源码顺序输),且它设的属性基线也设了 ⇒ 这个属性在抽屉里根本
 * 没生效 ⇒ 抽屉 scope 必须有一条同变体、同属性、压得过基线的规则接住它。
 *
 * 和 E1/T5 同一族:**没有任何报错**,浏览器照规矩层叠,而人读代码时眼睛停在写着期望值的那一条
 * 上(那条还配着一整段解释它为什么该是空心的注释)。
 */
describe('styles.css · 秘书抽屉里的时间线节点覆盖完整(T6)', () => {
  /** 基线:抽屉给"正文那颗"重指颜色的规则,它的特指度就是这套 scope 的地板。 */
  const BASE_SEL = '.butler-drawer .tl > .tl__node'
  /**
   * 故意让基线吃掉的两条,加一条要写清为什么:
   *   `.tl__node`          —— 基础规则,基线存在的**理由**就是覆盖它(暗色 --accent 压在浅玻璃上发虚)。
   *   `.tl--thinking …`    —— 它想要 currentColor 78%,被吃成 85%。差 7% 肉眼分辨不出来,而"秘书说的
   *                           话"在抽屉里本来就该按正文那一档读,不值得为它多写一条。
   */
  const ALLOW = new Set(['.tl__node', '.tl--thinking > .tl__node'])

  type NodeRule = { sel: string; classes: string[]; spec: number; at: number; props: Set<string> }

  /** 扫出所有给 `.tl__node` 设色的叶子规则(选择器逐条拆开,各自算特指度)。 */
  const rules: NodeRule[] = []
  for (let i = 0; i < SRC.length; i++) {
    if (SRC[i] !== '{') continue
    const close = SRC.indexOf('}', i)
    if (close === -1) break
    const nextOpen = SRC.indexOf('{', i + 1)
    // 不是叶子块(里面还套着 @media / 选择器)—— 跳过,循环自己会走到里面那些。
    if (nextOpen !== -1 && nextOpen < close) continue
    const prev = Math.max(SRC.lastIndexOf('}', i - 1), SRC.lastIndexOf('{', i - 1))
    const selList = SRC.slice(prev + 1, i)
    const inner = SRC.slice(i + 1, close)
    i = close
    if (!selList.includes('.tl__node')) continue
    // 属性名只从每段开头取,所以按裸分号切就够(这批声明里没有 `url(data:…;…)` 那种内嵌分号)。
    const props = new Set(
      inner
        .split(';')
        .map((d) => /^\s*([-a-zA-Z][\w-]*)\s*:/.exec(d)?.[1]?.toLowerCase())
        .filter((p): p is string => !!p)
    )
    for (const raw of topSplit(selList)) {
      const sel = raw.trim().replace(/\s+/g, ' ')
      if (!sel.includes('.tl__node')) continue
      const classes = (sel.match(/\.[\w-]+/g) ?? []).map((c) => c.slice(1))
      rules.push({ sel, classes, spec: classes.length, at: prev + 1, props })
    }
  }

  it('特指度按「只数 class」算得准 —— 这批选择器里没有 id / 属性 / 伪类', () => {
    // 这条不是形式主义:下面整个判据用 `classes.length` 当特指度。哪天有人往这批选择器里写了
    // `:hover` 或 `[data-…]`,那个算法会**静默算低**,于是"被遮住"判错、测试变成假绿。
    const odd = rules.filter((r) => /[#[:]/.test(r.sel)).map((r) => `:${lineOf(r.at)} ${r.sel}`)
    expect(odd, `出现了 class 之外的简单选择器,`
      + `得先把 specOf 补成真正的 (a,b,c) 三元组再谈下面那条:\n  ${odd.join('\n  ')}`).toEqual([])
  })

  it('没有变体节点的颜色被抽屉基线静默吃掉', () => {
    const base = rules.find((r) => r.sel === BASE_SEL)
    expect(base, `找不到基线规则 ${BASE_SEL} —— 它要是改名/删了,这条测试就在守一个不存在的东西`).toBeTruthy()
    if (!base) return

    /** r 的这个属性会不会被 base 压掉:特指度更低,或相等但写在 base 前面(后写的赢)。 */
    const loses = (r: NodeRule) => r.spec < base.spec || (r.spec === base.spec && r.at < base.at)
    const inDrawer = rules.filter((r) => r.classes.includes('butler-drawer'))

    const hits: string[] = []
    for (const r of rules) {
      if (r.classes.includes('butler-drawer') || ALLOW.has(r.sel) || !loses(r)) continue
      for (const prop of r.props) {
        if (!base.props.has(prop)) continue // 基线没碰这个属性 ⇒ 它照常生效
        // 接得住的条件:同一个变体(类集合是超集)、设了同一个属性、且自己压得过基线。
        const covered = inDrawer.some(
          (d) => r.classes.every((c) => d.classes.includes(c)) && d.props.has(prop) && !loses(d)
        )
        if (!covered) hits.push(`:${lineOf(r.at)} \`${r.sel}\` 的 ${prop} 被 ${BASE_SEL}(:${lineOf(base.at)})吃掉了`)
      }
    }
    expect(
      hits,
      '这些声明在助理抽屉里从来没生效过(浏览器不会报错,而它们各自的注释还在解释自己应该长什么样)。\n' +
        '要么在 .butler-drawer scope 里补一条同变体同属性的覆盖,要么把它加进 ALLOW 并写清为什么:\n  ' +
        hits.join('\n  ')
    ).toEqual([])
  })
})

describe('github-markdown-css 必须留在入口,且必须锁在 github 这个 cascade layer 里', () => {
  // 起因(2026-09-03):`import 'github-markdown-css/github-markdown-light.css'` 写在
  // `App.tsx` 里,而 App 是 main.tsx 用**动态 import** 拉进来的 —— 于是它被打进 `App-*.css`
  // 分包,由 Vite 在运行时往 <head> 追加 <link>,排在入口 CSS(styles.css + skins)**后面**。
  //
  // 那时候 styles.css 里那一批 `.markdown-body { color: var(--text) }` 和 github 那份表
  // **同特异度**(都是光一个 .markdown-body),靠的纯粹是「谁在后面谁赢」。顺序一反,那批
  // token 覆盖**一条都不生效**,md 预览在任何 skin 下都是白纸黑字——而且不报错、不 warning。
  // 实测 6/6 全被盖掉,数字记在 main.tsx 那句 import 上面。
  //
  // P3-7 ①(见 设计文档,2026-09-06):`vendor-github-markdown.css`
  // 把 github 的表收进 `@layer github`——CSS 的规则是**未分层规则永远赢过任何分层规则,
  // 不论谁先出现**,styles.css 留在未分层状态,于是"谁在后面谁赢"这条硬顶顺序的前提没了,
  // 上面那条"两句都在入口也不够,还得排对顺序"的老断言跟着退役。但两条纪律还在,理由变了:
  //   ① 只能经 vendor-github-markdown.css 这一个入口引用那个包——直接裸 import 就绕开了
  //      layer 包装,重新变回同特异度硬顶顺序的老样子;
  //   ② 只有 main.tsx import 这份 wrapper——挪进被动态 import 的模块,就又是"入口先渲染、
  //      分包 <link> 还没到"那半秒闪烁,这跟层没关系,是**加载时机**问题。
  const SRC_ROOT = join(HERE)
  const WRAPPER = 'vendor-github-markdown.css'
  const walkCode = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => {
      const p = join(dir, n)
      if (statSync(p).isDirectory()) return walkCode(p)
      // 跳过测试文件本身 —— 这个文件里就写着那个包名(在解释为什么要挡),会自己命中自己。
      return /\.(tsx?|jsx?)$/.test(n) && !/\.(test|spec)\.[jt]sx?$/.test(n) ? [p] : []
    })

  it('只有 vendor-github-markdown.css 裸 import 那个包,只有 main.tsx import 这份 wrapper', () => {
    const rawImporters = walkCode(SRC_ROOT).filter((p) =>
      /['"]github-markdown-css/.test(readFileSync(p, 'utf8'))
    )
    expect(
      rawImporters.map((p) => p.slice(SRC_ROOT.length)),
      'github-markdown-css 这个包只能在 vendor-github-markdown.css 里被 @import —— 别处' +
        '(不管静态还是动态 import 的模块)直接引用它就绕开了 @layer 包装。'
    ).toEqual([])

    const wrapperImporters = walkCode(SRC_ROOT).filter((p) =>
      new RegExp(`['"]\\./${WRAPPER}['"]`).test(readFileSync(p, 'utf8'))
    )
    expect(
      wrapperImporters.map((p) => p.slice(SRC_ROOT.length)),
      `${WRAPPER} 只能在入口 main.tsx 里 import。任何**被动态 import 的模块**` +
        '(App.tsx 及其依赖链)一旦 import 它,它就进分包、在运行时追加到 <head>,' +
        '入口先渲染的那一刻它还没到,md 预览会有一闪而过的"github 默认样式"。'
    ).toEqual(['main.tsx'])
  })

  it(`${WRAPPER} 里那句 @import 必须带 layer(github)`, () => {
    const css = readFileSync(join(SRC_ROOT, WRAPPER), 'utf8')
    expect(
      /@import\s+['"]github-markdown-css\/github-markdown-light\.css['"]\s+layer\(github\)\s*;/.test(
        css
      ),
      '这句 @import 一旦丢了 layer(github),github 的表就变回未分层规则——和 styles.css 又要' +
        '靠"谁先谁后"硬顶,回到 6/6 token 被盖掉那次事故的前提。'
    ).toBe(true)
  })
})

// ── 转圈:轨道必须从转头派生,不许是第二个独立 token ──────────────────────────

/**
 * **这条挡的是第 29/35 轮同一个坑的第三次复发。**
 *
 * 转圈这个部件传的信息全在「转头相对**轨道**」那一圈亮暗差上 —— 它不是一个圆环,是环上有
 * 一段更亮的弧在跑。而它历史上的写法是**两个互不相干的 token**:
 *
 *     border: 2px solid var(--border);      ← 轨道
 *     border-top-color: var(--accent);      ← 转头
 *
 * 两个 token 各自都能过"对底色 ≥ 3",而**它们之间**没有任何人在看:
 *   · 第 29 轮点阵皮活动标签改成 accent 实底 ⇒ 转头 `--accent` 和底色逐位相同(0.00)。
 *     那一轮的修法是 `border-top-color: var(--on-accent)`,量了"转头对底 7.83""轨道对底
 *     4.39"两个数,两个都过 —— 而转头对轨道是 **1.78**,用户第 35 轮报的就是它。
 *   · 换句话说:**只改转头的补丁一定漏掉这一半**,而漏掉的方式是静默的。
 *
 * 治法是把轨道变成转头的**函数**,而不是另一个名字:
 *
 *     --spin-ink: var(--accent);
 *     border: 2px solid color-mix(in srgb, var(--spin-ink) 35%, transparent);
 *     border-top-color: var(--spin-ink);
 *
 * 这样一支皮想改这枚转圈只有 `--spin-ink` 一个旋钮,两档色的差**结构上**改不没了。
 * 35% 是量出来的:四种场景下转头:轨道 3.09~3.71(都过 WCAG 1.4.11 的 3),轨道:底 1.62~1.73
 * (再淡轨道自己就看不见了)。真值见 `e2e/labs/_spinner-shot.mjs`。
 *
 * 判据挂在**机制**上,不挂在名单上:
 *   ① 基座里凡是「引用了 `selena-spin` 且有 `border-top-color`」的规则(= 一枚圆环转圈),
 *      三条都必须齐:自带 `--spin-ink`、转头写 `var(--spin-ink)`、轨道写那个 color-mix。
 *      以后新加第五枚转圈,只要它用那个共享关键帧就自动被盯上。
 *   ② 每一支皮的 CSS 里,凡是选择器碰到这几枚转圈的规则,**不许再声明边框颜色** ——
 *      唯一合法的旋钮是 `--spin-ink`。`border: 0`(点阵皮把圆环整个换成金币,要清掉边框)
 *      是允许的:它去掉的是轨道这个**零件**,不是给轨道另指一个颜色。
 *      这一条才是"后续 skin 不踩坑"的真正保险 —— ① 只管基座,② 管所有皮。
 *
 * ⚠️ 不能用 `border-top-color` 单独当机制的指纹:styles.css 里另有 4 处
 *    (markdown 表格行、脚注分割线、diff hunk 分隔)拿它画**分割线**,和转圈无关。
 *    共享关键帧 `selena-spin` 才是这个部件的唯一身份证。
 * ⚠️ 第五枚转圈 `.chat__empty-refresh .spin` 是**转一枚 svg 图标**,没有 border ⇒ ① 会自然
 *    跳过它,这是对的(它没有轨道这个概念),不是漏测。
 *
 * 2026-10-31(U3)起四枚圆环的画法收进了 `.spin--ring` 一处(关键帧在 `.spin` 上),消费者
 * 只拨 `--spin-size`/`--spin-bw`/`--spin-ink`。于是 ① 的筛子补上「`.spin--ring` 本身」,
 * ② 的类名表改从 tsx 里扫「和 `spin--ring` 挂在同一个元素上的类」—— 皮层覆盖挂的是那些原类名。
 */
describe('转圈:轨道从 --spin-ink 派生,不许是第二个独立 token', () => {
  /** 规则块:[选择器, 声明体, 在 SRC 里的下标]。`@keyframes` 里的 `0% { … }` 也会被扫进来,
   *  但它们既没有 `animation:` 也没有 `border-top-color`,自然落不进下面的筛子。 */
  const blocksOf = (css: string): Array<{ sel: string; body: string; at: number }> =>
    [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: m[1].trim(), body: m[2], at: m.index ?? 0 }))

  /** 基座里的圆环转圈 = 有一条转头色,而且要么就是 `.spin--ring`,要么自己引用了共享关键帧
   *  (后者 = 有人绕开 `.spin--ring` 另画了一枚,照样要守同一条纪律)。 */
  const RINGS = blocksOf(SRC).filter(
    (b) =>
      /border-top-color\s*:/.test(b.body) && (b.sel === '.spin--ring' || /animation:[^;]*selena-spin/.test(b.body))
  )

  /** tsx 里和 `spin--ring` 挂在同一个元素上的类(去掉 `spin` / `spin--ring` / `--` 修饰类)。 */
  const RING_CONSUMERS = (() => {
    const out = new Set<string>()
    const walk = (dir: string): void => {
      for (const n of readdirSync(dir)) {
        const p = join(dir, n)
        if (statSync(p).isDirectory()) walk(p)
        else if (/\.tsx$/.test(n) && !/\.test\./.test(n))
          for (const m of readFileSync(p, 'utf8').matchAll(/className="([^"]*\bspin--ring\b[^"]*)"/g))
            for (const c of m[1].split(/\s+/)) if (c && c !== 'spin' && c !== 'spin--ring' && !c.includes('--')) out.add(`.${c}`)
      }
    }
    walk(HERE)
    return [...out]
  })()

  it('基座里扫到 `.spin--ring`,tsx 里扫到 4 枚圆环的消费者(否则下面的 it.each 是空转)', () => {
    expect(RINGS.map((r) => r.sel)).toContain('.spin--ring')
    expect(RING_CONSUMERS).toEqual(
      expect.arrayContaining(['.tab__loader', '.toolitem__spin', '.statusbar__spin', '.projbar__spin'])
    )
  })

  it.each(RINGS.map((r) => [r.sel, r] as const))('%s 的转头/轨道都挂在 --spin-ink 上', (sel, r) => {
    const where = `styles.css:${lineOf(r.at)}(${sel})`
    expect(/--spin-ink\s*:/.test(r.body), `${where} 没有自己声明 --spin-ink`).toBe(true)
    expect(
      /border-top-color\s*:\s*var\(--spin-ink\)/.test(r.body),
      `${where} 的转头不是 \`var(--spin-ink)\`。转头和轨道必须同源,否则一支皮把两个 token\n` +
        '挪到一起时没有任何人会发现(第 29 轮就是这么漏的,详见这个 describe 的头注)。'
    ).toBe(true)
    expect(
      /color-mix\(\s*in srgb\s*,\s*var\(--spin-ink\)\s*35%\s*,\s*transparent\s*\)/.test(r.body),
      `${where} 的轨道不是 \`color-mix(in srgb, var(--spin-ink) 35%, transparent)\`。\n` +
        '轨道不许是一个独立 token —— 它必须是转头兑 35%。兑的是 `transparent` 而不是某个\n' +
        '具体底色:这几枚转圈压在标签/状态栏/项目条/工具行四种底上,写死任何一个都会在别处露馅。'
    ).toBe(true)
  })

  // ── ② 皮层:只许拨 --spin-ink ──────────────────────────────────────────────
  const SPIN_CLASSES = [
    ...new Set([...RINGS.map((r) => r.sel.trim()).filter((s) => /^\.[\w-]+$/.test(s)), ...RING_CONSUMERS])
  ]
  /** 独立指定边框颜色的写法。`border: 0` / `border-width: 0` 不算(那是拆零件,不是改色)。 */
  const setsBorderColor = (body: string): string | null => {
    for (const m of body.matchAll(/(border(?:-(?:top|right|bottom|left))?(?:-color)?)\s*:\s*([^;]+)/g)) {
      const [, prop, val] = m
      if (/-color$/.test(prop)) return `${prop}: ${val.trim()}`
      // border / border-top 这类简写:带颜色才算(`var(`、`#`、`rgb(`、`color-mix(`、颜色关键字)
      if (/var\(|#[0-9a-f]{3}|rgba?\(|color-mix\(|currentcolor|\b(?:transparent|white|black)\b/i.test(val))
        return `${prop}: ${val.trim()}`
    }
    return null
  }

  it.each(SKINS.map((s) => [s.id, s] as const))('%s 的 CSS 没有给转圈另指边框颜色', (id, skin) => {
    let css = skinRaw(skin)
    if (css === null) return // 这支皮没有自己的 CSS 文件 ⇒ 无从违规
    css = css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    const bad: string[] = []
    for (const b of blocksOf(css)) {
      if (!SPIN_CLASSES.some((c) => b.sel.includes(c))) continue
      const hit = setsBorderColor(b.body)
      if (hit) bad.push(`  ${id}.css:${css.slice(0, b.at).split('\n').length}  ${b.sel}  →  ${hit}`)
    }
    expect(
      bad.join('\n'),
      `${id}.css 给转圈单独指定了边框颜色:\n\n${bad.join('\n')}\n\n` +
        '一支皮要改转圈的颜色,唯一合法的旋钮是 `--spin-ink`:\n\n' +
        `    :root[data-skin='${id}'] … .tab__loader { --spin-ink: var(--on-accent); }\n\n` +
        '拨它,轨道会按基座那条 35% 自动跟过去。只改 `border-top-color` 的话轨道留在原地,\n' +
        '于是"转头对底"过了、"转头对轨道"没人看 —— 那正是用户第 35 轮报的那个 bug\n' +
        '(1.78:1,一个几乎不转的圈)。要拆掉整个圆环换别的形,写 `border: 0` 是允许的。'
    ).toBe('')
  })
})

/**
 * 标签上那枚转圈的**时长旋钮**:凡是给 `.tab__loader` 写 `animation` 的地方,时长都必须读
 * `var(--spin-dur, …)`。
 *
 * 守的是什么:第三档状态位(`.tab__loader--bg`,"主循环闲着但还有活在后台跑")靠**放慢**同一枚
 * 转圈来和前台那档区分,而放慢这件事只有 `--spin-dur` 一个开关。某支皮把这枚换成自己的动画、
 * 顺手把时长写死 —— 那条 `--spin-dur: 2.4s` 当场变成空拨,可屏幕上转圈照转不误,只是"后台在跑"
 * 和"前台在跑"在那支皮下从此**长得一样**。没有报错,单看截图也看不出来:正是这种失效要立机制。
 * (`opacity` 那一档仍然成立,所以不是全瞎,但区分度掉到只剩一个淡。)
 *
 * 只管 `.tab__loader` 这一枚:另外三处转圈(toolitem / statusbar / projbar)没有"后台"这一档,
 * 要求它们也读这个变量是无谓的束缚。`animation: none`(点阵皮把动画整个挪去 ::before)放行 ——
 * 它撤掉的是动画这个零件,不是给时长另指一个死数。
 */
describe('.tab__loader 的动画时长必须走 --spin-dur(后台那一档靠它放慢)', () => {
  const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
  const files: Array<{ name: string; css: string }> = [{ name: 'styles.css', css: SRC }]
  for (const s of SKINS) {
    const raw = skinRaw(s)
    if (raw !== null) files.push({ name: `${s.id}.css`, css: stripComments(raw) })
  }

  it.each(files.map((f) => [f.name, f] as const))('%s 里写给 .tab__loader 的 animation', (name, f) => {
    const bad: string[] = []
    for (const m of f.css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const sel = m[1].trim()
      // 2026-10-31(U3)起基座的关键帧挂在 `.spin` 上(`.tab__loader` 自己不再写 animation),
      // 所以 `.spin` 那条也归这组管 —— 它写死时长,后台档同样放不慢。
      if (!sel.includes('.tab__loader') && !/\.spin(?![\w-])/.test(sel)) continue
      const anim = /animation\s*:\s*([^;]+)/.exec(m[2])
      if (!anim) continue
      const val = anim[1].trim()
      if (val === 'none' || val.includes('var(--spin-dur')) continue
      bad.push(`  ${name}:${f.css.slice(0, m.index ?? 0).split('\n').length}  ${sel}  →  animation: ${val}`)
    }
    expect(
      bad.join('\n'),
      `${name} 给 .tab__loader 的动画写死了时长:\n\n${bad.join('\n')}\n\n` +
        '改成读那个旋钮(默认值填这支皮原来的时长,行为一个字都不变):\n\n' +
        '    animation: <那个关键帧> var(--spin-dur, 0.8s) …;\n\n' +
        '否则 `.tab__loader--bg`(后台那一档)在这支皮下放不慢,和前台那档长得一模一样。'
    ).toBe('')
  })
})

// ── 抽象没漏:src/ 里不许按 skin id 分支 ──────────────────────────────────────

/**
 * **这条是"再加一款皮不用动框架代码"这句话的机器判据。**
 *
 * 第 31 轮之前,src/ 里散着 9 处按皮 id 写死的 `skinId === …` / `!== …` 分支:顶栏字标和标语、
 * 新会话页两句问候、秘书面板头两行、秘书外壳搬家的四个落点、以及那颗金币的条件渲染。
 * 每一处的代价都一样 —— **新增一套皮必须回来改这里**,而漏改的表现是"新皮长着 Selena 的
 * 脸的一半",没有任何报错。收法是两条纪律:
 *
 *   · **文字**进注册表(`skins/index.ts` 的 `SkinManifest.brand`、`butlerShell`),消费方读
 *     `brandOf(skinId)` / `butlerShellOf(skinId)` —— 缺字段回落到 selena 那份,所以新皮的
 *     manifest 可以只写想改的那几句。
 *   · **图形**走槽位(2026-12-21 皮肤插件化第 3/4 期起):核心只画 selena 那一份,svg 上挂
 *     `data-glyph` / `data-slot` 名字(`shared/glyph-slots.ts`),外观插件在自己的 CSS 里按名字换图。
 *
 * 光有纪律不够:注释拦不住第十处。所以这条断言直接扫源码。
 *
 * 插件皮进来以后(skin-plugin 方案 §5.1)这条更要紧:`SkinId` 成了 `string`,tsc 不再拦
 * 「和一个不存在的 id 比」,而任何按 id 写死的分支对插件皮都是 bug。所以右值不再限于目录里
 * 现有的 id,**任何字符串字面量**都算。
 *
 * ⚠️ 豁免的只有清单自己(`shared/skin-catalog.ts` 的内置表、`skins/index.ts`)
 *    —— 那里出现 id 字面量是它的本职。
 */
describe('skin 分支只许待在注册表里', () => {
  const SRC_DIR = join(HERE, '..', '..')
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => {
      const p = join(dir, n)
      if (statSync(p).isDirectory()) return walk(p)
      return /\.tsx?$/.test(n) && !/\.(test|spec)\.tsx?$/.test(n) ? [p] : []
    })

  /** 注册表自己。豁免理由见上面 ⚠️。 */
  const ALLOW = new Set(['renderer/src/skins/index.ts', 'shared/skin-catalog.ts'])

  /**
   * 去注释、**保住行号**(同文件顶部取舍①)。
   * 顺序是块注释先、行注释后:src/ 里现在就有四五处注释在**讲**这些分支为什么被收掉
   * ,不去注释就是一堆误报。
   * 行注释切到行尾会顺手切掉 `'http://…'` 之后的东西 —— 那只会漏报不会误报,可以接受。
   */
  const strip = (src: string): string =>
    src
      .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
      .replace(/\/\/[^\n]*/g, (m) => ' '.repeat(m.length))

  it('没有 `skinId === \'<id>\'` 这类字面量分支', () => {
    // ⚠️ 排除 `typeof x.skinId === 'string'`:那是类型守卫,不是分支(preload/index.ts 就有一句)。
    const PATTERNS: [RegExp, string][] = [
      [/(?<!typeof\s+[\w.?]*)\bskin(?:Id)?\s*[!=]==?\s*['"`]/, '和字符串字面量比'],
      [/['"`]\s*[!=]==?\s*\w*[sS]kin(?:Id)?\b/, '字面量写在左边'],
      [/\bswitch\s*\(\s*\w*[sS]kin(?:Id)?\s*\)/, 'switch (skinId)']
    ]
    const hits: string[] = []
    for (const f of walk(SRC_DIR)) {
      const rel = f.slice(SRC_DIR.length + 1).split(sep).join('/')
      if (ALLOW.has(rel)) continue
      strip(readFileSync(f, 'utf8'))
        .split('\n')
        .forEach((line, i) => {
          for (const [re, why] of PATTERNS) {
            if (re.test(line)) hits.push(`${rel}:${i + 1} (${why}) ${line.trim().slice(0, 90)}`)
          }
        })
    }
    expect(
      hits,
      '按 skin id 分支的代码只许待在皮肤清单里(shared/skin-catalog.ts、skins/index.ts)。要加的东西是**文字** ⇒ 进 ' +
        '`SkinManifest.brand`,消费方读 `brandOf(skinId)`;是**形态选择** ⇒ 像 `butlerShell` ' +
        '那样在 manifest 上加一个枚举;是**图形** ⇒ 给那颗 svg 一个 `data-glyph` / `data-slot` 名' +
        '(shared/glyph-slots.ts),外观插件按名字换图(不能进 manifest,会和 glyphs.tsx 成环)。' +
        '这三条路都不通再来改这条断言,并在这儿写清为什么。\n' +
        hits.join('\n')
    ).toEqual([])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 铺满的右侧面板(`.pane--preview.is-max`,2026-09-04)
// ─────────────────────────────────────────────────────────────────────────────
//
// 这一层的失败模式**只有一种,而且是静默的**:z-index 挑高了。挑到 `--z-modal` 或更上,
// 铺满状态下开 magit / 待办 / 权限弹窗,会看到那几层被压在下面 —— 界面还在动、按键也
// 有反应,只是"看不见你正在操作的东西"。这在真机上要摆出那个组合才复现得了,而单测里
// 一行字符串比较就钉死了。
//
// 第二条钉的是**锚**:它必须靠 `.panes` 的 `position: relative` 定位(和 magit / 待办
// 同一条),写成 `fixed` 就会连标题栏一起盖住 —— 而标题栏上挂着项目切换和用量药丸。
describe('styles.css · 铺满的右侧面板', () => {
  const block = SRC.match(/\.pane--preview\.is-max\s*\{([^}]*)\}/)?.[1] ?? ''

  it('规则存在,而且是 absolute + inset:0(锚在 .panes,不是 fixed)', () => {
    expect(block, '找不到 `.pane--preview.is-max` 这条规则').not.toBe('')
    expect(block).toMatch(/position:\s*absolute/)
    expect(block).toMatch(/inset:\s*0/)
    // fixed 会盖住标题栏 —— 同 .magit-overlay 顶上那段 ⚠️。
    expect(block).not.toMatch(/position:\s*fixed/)
  })

  it('z-index 严格低于 --z-modal —— magit / 待办 / 权限弹窗必须仍然盖得住它', () => {
    const tok = block.match(/z-index:\s*var\(\s*(--[\w-]+)\s*\)/)?.[1]
    expect(tok, '铺满那条的 z-index 必须走 token,不许写字面数字').toBeTruthy()
    const valueOf = (name: string): number => {
      const m = SRC.match(new RegExp(`${name}:\\s*(\\d+)`))
      return m ? Number(m[1]) : NaN
    }
    const mine = valueOf(tok as string)
    const modal = valueOf('--z-modal')
    expect(Number.isFinite(mine) && Number.isFinite(modal)).toBe(true)
    expect(
      mine,
      `${tok}(${mine})必须 < --z-modal(${modal}):铺满的预览面板盖住 magit / 待办 / ` +
        '权限弹窗时,那几层照样在响应键盘,只是看不见 —— 那正是本仓最忌的"看得见、按不动"的反面。'
    ).toBeLessThan(modal)
  })
})
