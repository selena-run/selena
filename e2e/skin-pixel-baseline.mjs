// skin 逐像素基线探针 —— §11 阶段 0 的 0.0。
//
// 要接住的问题:0.1–0.7 每一步的验收标准都是同一句「Selena skin 逐像素零差异」,而
// 2026-08-31 清点发现这句话今天不可执行 —— 仓库里没有 pixelmatch/pngjs/sharp/jimp,
// `e2e/` 下 40 多个截图探针全是出图给人看的,没有一个做真正的像素比对。这份探针补的
// 就是这一件事:启动真 app、在几个固定路由 + 固定视口下截图,和 `e2e/shots/baseline/`
// 下的基线逐像素比,报出差异像素数。
//
// ⚠️ 0.6 加 `butler-drawer` 路由后从「容差 0」松到了「每通道容差 3」——原因和判据见下面
// `PIXEL_TOLERANCE` 那条注,不是随手放宽。
//
// ⚠️ 没有加 pixelmatch / pngjs 这两个包(设计文档 §11 阶段 0 原先建议加)——
//    `harness.mjs` 里已经有一个手写的 8bit PNG 解码器(`decodePng`,给 `sampleColors`
//    的采点比色用的),这里直接复用,只多写一个「两张已解码的图逐像素比」的小函数。
//    理由和 `sampleColors` 那条注释是同一条:「仓库里没有图像依赖,也不该为一条断言
//    引一个」。设计文档 §11 阶段 0 的表格已经同步改了「一个依赖」这句。
//
// 用法:
//   node e2e/build-if-stale.mjs && node e2e/skin-pixel-baseline.mjs                跟基线逐像素比(selena)
//   node e2e/build-if-stale.mjs && node e2e/skin-pixel-baseline.mjs --update       重录基线(selena)
//   node e2e/build-if-stale.mjs && node e2e/skin-pixel-baseline.mjs --skin=<皮 id>   同上,换一个 skinId
//
// `--skin=<id>`(默认 `selena`)按 §11 阶段 0 的 0.2 加的:每一步(0.3–0.7)完工后都要
// 「切到另一套空皮复验一次」(§11 阶段 0 那张依赖图的虚线),所以基线按 skin 分目录
// (`e2e/shots/baseline/<skin>/`),Selena 和别的皮各一组、互不覆盖。
//
// 基线文件在 `e2e/shots/baseline/`,和 `e2e/baselines/`(css-tokens-probe 那份)同理由
// 进了 `.gitignore`:字号/抗锯齿取决于这台机器的系统字体、DPR,不是跨机器可比的产物,
// 每台机器第一次跑都要自己 `--update` 一遍。
//
// ⚠️⚠️ **`butler-drawer` 这张脸几乎不覆盖抽屉的内容**,别把它的「零差异」读成「抽屉颜色没变」。
//    种子是 `tasks({ tasks: [] })` + `butler({ proposals: [] })`(见下面那段),而且没有等
//    异步简报 —— 于是这张脸里 `.butler__today-*`、`.butler-brief__*`、状态点一个都不在。
//    2026-09-02 实测到底:那一轮改了点阵皮抽屉七八个颜色 token,三张脸**全部零像素差异**。
//    (头像那处零差异另有原因:点阵皮下可见的头像 svg fill 是硬编码的,见点阵皮插件的 CSS 里头像那段。)
//    为什么不补内容:这张脸是**逐像素**基线,而抽屉里凡是有内容的地方都带相对时间文字
//    (文首③那条约束),塞进来就是把一条硬基线换成一条闪烁基线 —— 对护栏来说是最坏的结果。
//    抽屉的颜色由另外三支对比度探针守(`butler-zone-probe` / `pixel-contrast-probe` /
//    `skin-contrast-static-probe`,设计文档 §10),不由这里守。
//
// 路由 0.6 起有三条(首页空态 + 设置页 + 秘书抽屉)—— 够验证「机制通不通」,不是穷举。
// §11 阶段 0 的循环是「碰到一块新表面就补一条」:0.7 动顶栏徽章时补 `titlebar`,不是这一步
// 一次性列完(范围由循环产出,不是一次划定 —— §15 ⑦)。
//
// 它自己的验收(0.0 唯一要过的东西,详见 设计文档 §11 阶段 0 那条警告):
//   ① 对同一份代码连续跑两次,diff 像素数必须是 0 —— 证明没有随机噪声(光标闪烁 / 动画
//      中间帧 / 时间戳)。跑第一版时**真的**跑出过两个假红,记在这儿别人别再踩:
//        · 顶栏那条项目 pill 显示的是 `launchApp` 自己 `mkdtempSync` 出来的 profile 路径
//          (`.../selena-e2e-<随机>/...`),每次启动都不一样 —— 于是先固定用一个**字面量**
//          profile 路径(见下面 `PROFILE`),不再让 mkdtemp 的随机后缀混进截图。
//        · 登录预检(`auth:precheck`)是异步的,`authOk` 从 `null`→`false` 之间有一段
//          真实的时间窗;固定的 `sleep(300)` 有时踩在它落定之前、有时之后,那条「Claude
//          账号没连上」的横幅时有时无,拖动了下面一整页布局。改成显式
//          `waitForSelector('.heal')`(等不到就算了,见下方)先等它落定,而不是猜一个够长的睡眠。
//        · 首页「每日灵感」默认开着「根据位置和天气生成每日建议」——会真的打一次网络地理
//          定位 + 天气查询(和 DEAD_GATEWAY 挡的模型调用是两条路,挡不住它)。这次查询有没有
//          在截图前赶回来是纯网络时延的运气,实测同一份代码连跑几次里就有一次天气问候行
//          "🌂 星期一 · 桐乡 中雨 34°C" 突然多出来、把下面的建议卡片顶低一整行。这不是「小
//          概率可以忽略」的抖动,是外部网络请求的真实到达时间,等多久都不能保证消除,只能
//          从种子里把这个开关关掉(`allowLocationWeather: false`),让首页压根不发这次请求。
//        · 0.6 加 `butler-drawer` 路由后又踩了一个:`seeds.mjs` 的 `tasks()` 默认给的待办用
//          `laterToday(60/70/…)` 算 scheduled 时间——那是「录基线那一刻的钟面时间 + 偏移」,
//          隔几分钟再跑 compare 模式,文字必然是另一个钟点,607 像素的诊断稳定复现在同一行
//          文字上。改法:这条路由的种子把 `tasks`/`proposals` 都清空,秘书今天的清单空着,
//          没有依赖「现在几点」的文字可画。
//        · 2026-09-03 又踩到同一条路由上的第二个:抽屉的**简报块**(那排抽出来的快捷 chips
//          + 异步到货的简报)。种子是「当天日期|时段」,跨一天就换一批,4690 像素稳定红。
//          处置和上面几条同构 —— 从这张脸里把噪声区掐掉,见 ROUTES 里 `hide` 那段注。
//        · 2026-09-04 第二天就证明上一条**只修了一半**:同一批 chips 在点阵皮下压根不在
//          `.butler-brief` 里,而是被渲染成游戏机方向键四个臂上的文字 ⇒ 点阵皮那张脸照旧
//          每天红一次(890 像素)。同一个数据源、两套皮两个落点,`hide` 因此是两个选择器。
//          **这类噪声要按"数据从哪来"排查,不是按"它长在哪个盒子里"。**
//      每张截图前还统一做了两件事:强制 `blur()` 掉当前焦点(消掉输入框的光标闪烁)、
//      `settleAnimations` 等掉一切 WAAPI 动画。
//   ② 故意改一个 `border-radius` 再跑,必须报出非零 —— 证明它真的在比,不是空转。
//   这两条不是猜的,是跑出来的结论 —— 交接记录见 设计文档 §11 阶段 0 的 0.0 那一行。

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { butlerPage, check, closeOverlay, decodePng, group, launchApp, openDrawer, openSettings, report, settleAnimations, sleep } from './harness.mjs'
import { butler, defaultSeed, tasks } from './seeds.mjs'

const UPDATE = process.argv.includes('--update')
const SKIN = process.argv.find((a) => a.startsWith('--skin='))?.slice('--skin='.length) || 'selena'
const BASELINE_DIR = join(process.cwd(), 'e2e', 'shots', 'baseline', SKIN)
// 字面量,不用 mkdtemp —— 见文首①。每次跑都先删干净再起,既保证路径文字跨运行不变,
// 也保证不会有上一轮残留的会话/localStorage 状态混进这一轮的截图。按 skin 分开 profile,
// 避免两组跑串了(理论上种子每次都会覆写 skinId,但分开成本为零,不用赌覆写逻辑不出错)。
const PROFILE = join(tmpdir(), `selena-e2e-skinpx-fixed-${SKIN}`)
rmSync(PROFILE, { recursive: true, force: true })

/** 固定路由清单:{ name, goto }。`goto` 从首页空态出发,把页面带到要截的那个状态。 */
const ROUTES = [
  { name: 'home', goto: async () => {} },
  { name: 'settings', goto: async (page) => openSettings(page) },
  // 0.6 动了秘书抽屉的字面色(--butler-*)——补这条路由,§11 阶段 0 的依赖图要求
  // 「0.6 动秘书抽屉时补 butler-drawer 路由」。
  {
    name: 'butler-drawer',
    goto: async (page) => openDrawer(app, page),
    // ⚠️ 2026-10-04 秘书摘成独立 WebContentsView 后,`.butler-drawer` 不再长在主窗口这份
    //    文档里 —— `page.screenshot()` 截的是主窗口自己的合成结果,截不到秘书那个原生子视图
    //    的像素(这块是 OS/Electron 层合成,不在 CDP 的单一 WebContents 截图范围内,和
    //    `butler-zone-probe.mjs` 踩过的是同一个坑)。这条路由因此改成截秘书自己的 `bp`,
    //    画面范围也从「全窗口」变成「秘书自己的视口」——旧基线按全窗口录的,这次改动后
    //    必须重新 `--update` 一遍,不是值可以直接拿旧基线比的 bug。
    shootFrom: 'butler',
    // ⚠️ 抽屉里的**简报块**是这张脸剩下的噪声源,截图前藏掉 —— 2026-09-03 实测撞上的,
    //    和文首①那三条同类(profile 路径 / authOk / 天气),不是防御性写法:
    //     · 那排快捷 chips 是**抽**出来的,种子 = `当天日期|时段`(`butler-chips.ts` 的
    //       `chipSeedOf`)⇒ 跨一天或跨一个时段就换一批。实测 4690/1024000 像素红,全挤在
    //       y 121~195 这一带(chips 那一行 + 它上面那块骨架),最大通道差 198。
    //     · 简报本身是异步到货的,骨架块在不在取决于这一次的时延。
    //    用 `visibility` 而不是 `display`:后者会让抽屉塌高,下面那条输入排的位置就不再被
    //    基线守着了 —— 掐噪声不该顺带丢掉还能守的东西。
    //    这块的颜色由另外三支对比度探针守(见文首 ⚠️⚠️ 那段),不由这里守。
    //
    // ⚠️⚠️ **两个选择器,因为同一批 chips 在两套皮下落在两个完全不同的地方。** 2026-09-04
    //    踩到的:只写 `.butler-brief` 时 selena 那张脸绿了、点阵皮那张照旧每天红一次 ——
    //    点阵皮下秘书面板是台游戏机(当年 `settings.tsx` 里按皮 id 写死的分支,第 1 期起改由皮肤声明的 `butlerShell: 'console'` 决定),
    //    chips 被渲染成**方向键四个臂上的文字**(`settings.tsx:1462` 的 `dpadLabel`),
    //    压根不在 `.butler-brief` 里面。诊断出来是 890 像素、两块 30×21 的方块钉在
    //    up / right 两个臂上 —— 一开始还以为是那一轮的图标改动干的。
    //    教训:**掐噪声源要按"数据从哪来"掐,不是按"它现在长在哪个盒子里"掐。**
    hide: '.butler-brief, .butler-drawer__dpad'
  }
]

// 每通道容差。0.0/0.1–0.4 的两条路由(home/settings)全是纯色块 + 文字,容差 0 稳定跑了
// 几十次。0.6 加 butler-drawer 之后**真的**撞上了当初留的那句话——头像那圈
// radial-gradient(`--butler-avatar-sheen`)是斜的软边,GPU 合成在圆弧抗锯齿处有真实的
// ±1~2 浮点舍入抖动(同一份代码连跑 5 次里出现过 1 次、342 像素、每通道最大差 2,位置钉在
// 头像圆弧那几行,不随机漂移到别处)。这不是「小概率可以忽略」的内容差异——换一个字面色/
// border-radius 造出的 diff 是成百上千像素、每通道差经常 >50;抗锯齿抖动是几百像素、每通道
// 差 ≤2。两者数量级不同,容差 3 卡得住前者、让得开后者。
const PIXEL_TOLERANCE = 3

/**
 * 逐像素比较两张 `decodePng` 解出来的图。见上面 `PIXEL_TOLERANCE` 的注——纯色块/文字的路由
 * 目前实测仍是精确到 0,容差只在真正撞到抗锯齿抖动时才会用到。
 */
function diffImages(want, got) {
  if (want.width !== got.width || want.height !== got.height) {
    return {
      diffPixels: Infinity,
      total: 0,
      reason: `尺寸不同:基线 ${want.width}x${want.height},实测 ${got.width}x${got.height}`
    }
  }
  let diffPixels = 0
  const samples = []
  for (let y = 0; y < want.height; y++) {
    for (let x = 0; x < want.width; x++) {
      const a = want.px(x, y)
      const b = got.px(x, y)
      const d = Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]), Math.abs(a[3] - b[3]))
      if (d > PIXEL_TOLERANCE) {
        diffPixels++
        if (samples.length < 5) samples.push({ x, y, want: a, got: b })
      }
    }
  }
  return { diffPixels, total: want.width * want.height, samples }
}

mkdirSync(BASELINE_DIR, { recursive: true })

const { app, page } = await launchApp({
  profile: PROFILE,
  seed: defaultSeed({
    'selena-state.json': { version: 1, allowLocationWeather: false, skinId: SKIN },
    // 见文首③:秘书今天的清单不能带「现在几点 + 偏移」这种相对时间的文字。
    'tasks.json': tasks({ tasks: [] }),
    'butler.json': butler({ proposals: [] })
  })
})
await sleep(300)
// 登录预检落定前不截图 —— 见文首②。等不到就算了(说明这台机器上它压根不会弹,不用等满)。
await page.waitForSelector('.heal', { timeout: 5_000 }).catch(() => {})

if (!UPDATE) group(`skin 逐像素基线 · ${SKIN}`)

for (const route of ROUTES) {
  // 路由之间先按 Esc 收掉上一条留下的浮层(比如 settings 的弹窗)——三条路由共用同一个
  // page,不清空前一条的状态,下一条点按钮会被浮层挡住(真出过这个问题,不是防御性写法)。
  await closeOverlay(page)
  await route.goto(page)
  // `shootFrom: 'butler'` 的路由要截秘书自己那份 WebContentsView,不是主窗口 —— 见
  // ROUTES 里 butler-drawer 那条注。
  const target = route.shootFrom === 'butler' ? await butlerPage(app) : page
  // 这条路由自己点名的噪声区(见 ROUTES 里那段注)。用带 id 的 <style>、截完就撤,
  // 免得漏到后面的路由上 —— 现在 butler-drawer 是最后一条,但顺序不该是正确性的前提。
  if (route.hide) {
    await target.evaluate((sel) => {
      const st = document.createElement('style')
      st.id = '__px_hide__'
      st.textContent = `${sel} { visibility: hidden !important; }`
      document.head.appendChild(st)
    }, route.hide)
  }
  await settleAnimations(target)
  // 光标闪烁是文首警告点名的噪声源之一 —— 截图前一律失焦,不管这条路由本来会不会聚焦到输入框。
  await target.evaluate(() => document.activeElement?.blur?.())
  await sleep(150)
  const buf = await target.screenshot()
  if (route.hide) await target.evaluate(() => document.getElementById('__px_hide__')?.remove())
  const baselinePath = join(BASELINE_DIR, `${route.name}.png`)

  if (UPDATE) {
    writeFileSync(baselinePath, buf)
    console.log(`  ↻ 已录制 ${route.name}.png`)
    continue
  }

  await check(`PX-${SKIN}-${route.name}`, `${SKIN}/${route.name} 逐像素零差异`, () => {
    if (!existsSync(baselinePath)) {
      throw new Error(
        `没有基线 —— 先跑 \`node e2e/skin-pixel-baseline.mjs --update${SKIN === 'selena' ? '' : ` --skin=${SKIN}`}\` 录制:${baselinePath}`
      )
    }
    const got = decodePng(buf)
    const want = decodePng(readFileSync(baselinePath))
    const d = diffImages(want, got)
    if (d.reason) throw new Error(d.reason)
    if (d.diffPixels > 0) {
      // 现场存一份「实测」在基线旁边,方便直接拿两张图对比着看。
      const actualPath = join(BASELINE_DIR, `${route.name}.actual.png`)
      writeFileSync(actualPath, buf)
      const at = d.samples
        .map((s) => `(${s.x},${s.y}) 基线${JSON.stringify(s.want)} vs 实测${JSON.stringify(s.got)}`)
        .join('; ')
      throw new Error(
        `${d.diffPixels}/${d.total} 像素不同 —— 实测存了 ${actualPath},前 ${d.samples.length} 处:${at}`
      )
    }
  })
}

await app.close()

if (UPDATE) {
  console.log(`\n基线已录制到 ${BASELINE_DIR}`)
  process.exit(0)
}
process.exit(report() ? 0 : 1)
