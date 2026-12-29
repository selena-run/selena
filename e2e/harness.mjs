// E2E harness —— 启动打包后的应用(out/,即 `npm start` 的最终形态)并驱动它。
// 方案与踩过的坑见 设计文档;这里只放机制,断言在 offline.mjs / live.mjs。
//
// 六条铁律:
//   1. 每次都用 mkdtemp 出来的临时 profile(`--user-data-dir`)—— 已实测它会重定向
//      app.getPath('userData'),所以用户真实的 tasks.json / butler.json 绝不会被碰。
//   2. 启动前必须 `delete env.ELECTRON_RUN_AS_NODE` —— agent shell 里有这个变量,不删则
//      electron 当普通 node 跑,`electron.app` 是 undefined、主进程秒崩(报错还没信息量)。
//   3. 默认种子把模型指向一个死地址 → 零 token、零真实调用;降级路径本身就是验收项。
//   4. 启动前把 `CLAUDE_CODE_*` **全摘掉** —— 从 Claude Code 的 shell 里跑测试时,环境里带着
//      `CLAUDE_CODE_ENTRYPOINT` / `CLAUDE_CODE_ENABLE_TASKS=0` 这些,而 CLI 拿其中一些当
//      **功能门**(ENABLE_TASKS=0 会让 TodoWrite 顶掉 TaskCreate 那一组)。用户真实启动的 Selena 里一个
//      都没有 ⇒ 不摘就是拿 Claude Code 的功能门在测 Selena,会得到假绿(2026-08-01 实测被骗)。
//   5. 启动前把 `ELECTRON_RENDERER_URL` / `NODE_ENV*` 也摘掉 —— 铁律 4 的**同一个坑第二次发作**
//      (2026-08-02 实测):只要这个 shell 里跑过或起过 `electron-vite dev`,环境里就留着
//      `ELECTRON_RENDERER_URL=http://localhost:5173`,而 index.ts 见到它就去**加载 dev server 的
//      渲染层**(electron-vite 的约定)。后果是整套 e2e 测的根本不是 `npm run build` 出来的
//      `out/`:改了渲染层代码却不 build 照样"绿"、生产 CSP 那一组量的是宽松的 dev 策略 ——
//      `npm run e2e` 里那句 build 完全白跑。发现它纯属意外(L2 报"页面被导航到 localhost:5173")。
//      ⚠️ 教训同铁律 4:`const env = { ...process.env }` 这一行是个持续的污染入口,凡是
//      **会改变应用形态**的继承变量都得在这里显式摘掉,而不是指望跑测试的人有个干净 shell。
//   6. 起应用前查一次 **out/ 是不是这份 src 的产物**(见 assertBuildFresh)—— 又是同一个坑
//      第三次发作(2026-08-03):`build-if-stale` 只在 build 成功时写 stamp,而失败时 out/ 里
//      留着**上一次**的产物,套件照样跑得动、跑出一片绿。做变异验证时真被骗过一轮:两个变异
//      都过不了 typecheck,build 抛错(输出恰好被重定向掉了),两条本该变红的断言全绿 ——
//      险些据此认定"探针不敏感"。⚠️ 由此还得出一条**做变异验证时的纪律**:绝不要把 build
//      的输出重定向掉;变异要挑**能过 typecheck** 的写法(把 `x = a / b` 改成 `x = 1` 会让
//      参数变成 unused,`noUnusedParameters` 直接拦下,于是根本没换过产物)。
//   7. **测试绝不能往用户真实的对话历史里写会话。** 会话 JSONL 的落点是
//      `~/.claude/projects/${slugFor(cwd)}/` —— 由 **cwd** 决定,与 HOME 无关。这里靠
//      `SELENA_HOME=<profile>` 把日常工作台挪进 profile,所以 `launchApp` 起的应用一律安全,
//      `realHome:true` 也安全(那个开关只管 HOME)。**漏过的是不走 harness 的临时探针**:
//      照着 `createSession` 逐字抄选项时 cwd 也被抄成真实 `~/Selena`,于是 2026-08-01 漏了
//      6 条「hi」、更早漏过一批「你好」,两次都是**几天后由用户发现**的。
//      ⇒ 任何直接起 SDK/CLI/Electron 的脚本都用 `e2e/probe-sandbox.mjs` 取 cwd 与 env;
//        兜底是 `armCleanup` 的收尾报告(真实历史里多一条就当场喊出来)。

// ⚠️ **必须是第一个 import**:它在 Linux 上会把整个进程用 xvfb-run 重新 exec 一遍,
//    所以要排在任何有副作用的 import(armCleanup 装退出钩子、mkdtemp…)之前。
import './xvfb.mjs'
import { _electron as electron } from 'playwright-core'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, existsSync, readdirSync } from 'fs'
import { execFileSync } from 'child_process'
import { homedir, tmpdir } from 'os'
import { inflateSync } from 'zlib'
import { dirname, join } from 'path'
import { createRequire } from 'module'
import { armCleanup, isTestTempName, trackTemp } from './cleanup.mjs'
import { buildFreshness, skewNote } from './build-if-stale.mjs'
import { migrateUserData } from '../scripts/migrate-state-split.mjs'

const SHOT_DIR = join(process.cwd(), 'e2e', 'shots')

// ── 跑完自动清理 ──────────────────────────────────────────────────────────────
//
// 机制整体搬去 cleanup.mjs 了(`armCleanup`)—— 清理逻辑归清理模块,这样临时探针脚本
// (probe-sandbox.mjs)也能一行接上,不必把整个 harness 拖进来。这里只负责调它。
//
// 它做三件事:开跑先扫上一轮的迟到残留 → 取真实历史的基线 → 退出时清本轮临时目录、
// 并把「真实历史里凭空多出来的会话」喊出来。想留下现场排查:`SELENA_E2E_KEEP=1`。

// ── 收尾清理崩掉时的兜底 ──────────────────────────────────────────────────────
//
// 探针**最后一行**的 `rmSync(profile)` 抛出时,后面的 `process.exit(report() ? 0 : 1)`
// 根本不会执行:进程以未捕获异常退出(code 1),前面全绿的断言一起被判红。2026-08-18
// 并发跑全量时中过两次,成因见 cleanup.mjs 的 `rmTemp` 注释(macOS 上删被占着的目录返回
// EACCES,`force`/`maxRetries` 都不管)。
//
// 这里只接管**证据确凿是清理动作**的那一种:syscall 是 rm/rmdir/unlink,且路径指向本轮的
// 临时目录(`isTestTempName`)。其余异常原样抛回去 —— 探针崩了就该红。
//
// ⚠️ 这是兜底,不是许可证:**中途**的清理点必须改用 `rmTemp`。走到这儿说明模块求值已经
//    中断,那一行之后的段落一条都没跑,而 `report()` 只会报已经跑过的 —— 静默漏测比假红更坏。
//    所以下面除了沿用 `process.exitCode`,还会把"崩在哪一行"整段打出来。
/** `report()` 打过分没有。兜底退出时要靠它区分"清理失败"和"整轮结果被吞了"。 */
let reported = false
process.on('uncaughtException', (err) => {
  const cleanup = /^(rm|rmdir|unlink)$/.test(err?.syscall ?? '') && isTestTempName(String(err?.path ?? '').split('/').pop() ?? '')
  if (!cleanup) throw err
  console.log(
    `\n\x1b[33m⚑ 收尾清理临时目录失败(已忽略):${err.code} ${err.path}\x1b[0m\n` +
      `  \x1b[2m${String(err.stack ?? err).split('\n').slice(1, 3).join('\n  ')}\n` +
      `  若这一行**不是**探针的最后一句,它后面的段落这一轮全没跑 —— 把那处改成 cleanup.mjs 的 rmTemp。\x1b[0m`
  )
  // ⚠️ 还没打过分就在这儿退,等于**吞掉整轮结果**:run-all 看到 `exit=0` 且输出里没有红叉,
  //    会把这一支记成通过 —— 一支"什么都没跑"的假绿,比一支红危险得多。而这条路很好走:
  //    仓库里有 18 支探针把 `rmSync(X.profile)` 写在 `report()` 的**前一行**(
  //    butler-copy / butler-morph / butler-summon / notice-badge / notify-goto / remote /
  //    12 支 phone-*),它们一旦撞上 EACCES 就正好落进这儿。
  //    所以先补打一次分,再按**真实**的判定退出;清理失败本身仍然只是一句黄字。
  if (!reported) {
    process.exit(report() ? 0 : 1)
  }
  process.exit(process.exitCode ?? 0)
})

/**
 * 起一个应用实例。`seed` = { '文件名.json': 对象 };`profile` 传入则复用(测重启持久化)。
 *
 * `noThrottle`:逐帧分析(frames.mjs)必需 —— 默认后台起的窗口会被 Chromium 判为遮挡,
 * requestAnimationFrame 掉到 ~5fps,一段 200ms 的动画只采到 1~2 帧,"没抓到闪动"根本
 * 不能当"没有闪动"。这三个开关只关掉后台节流,不改渲染行为。
 *
 * `dpr`:后台起的窗口**实测 devicePixelRatio 恒为 1**,而用户用的是 Retina(2)——
 * 两档的抗锯齿完全不同(1px 的线在 1 倍屏占 1 个物理像素、2 倍屏占 2 个),只验 1 倍
 * 等于没验用户真正看到的那一版。传 `dpr: 2` 就起一个 2 倍像素网格的实例。
 * ⚠️ 别拿 `webContents.setZoomFactor(2)` 代替:缩放后 `getBoundingClientRect` 与
 * `capturePage` 的坐标空间对不上,量到的是一片纯底色(踩过)。
 */
/**
 * 铁律 6:**out/ 必须是这份 src 的产物,否则一步都别往下走。**
 *
 * `build-if-stale` 只在 build **成功**时写 stamp,而失败时 out/ 里留着上一次的产物 ——
 * 那时套件照样跑得动、跑出一片绿,绿的是上一版代码。2026-08-03 做变异验证时真被骗过一轮:
 * 两个变异都过不了 typecheck,build 抛错(输出恰好被重定向掉了),探针拿旧 bundle 跑,
 * 两条本该变红的断言全绿 —— 险些据此认定"探针不敏感"。
 *
 * 和铁律 4/5 是同一类问题(测的东西不是你以为的那个),所以也用同一种解法:做成机制,
 * 起应用那一刻查,人怎么串命令都绕不过去。
 */
function assertBuildFresh() {
  const info = buildFreshness()
  const { fresh, srcNewest, stamped } = info
  if (fresh) return
  const gap = stamped ? `src 改动于 ${new Date(srcNewest).toLocaleTimeString()},上次成功 build 在 ${new Date(stamped).toLocaleTimeString()}` : 'out/ 里没有成功 build 的记录'
  // 「stamp 落在未来」那一档:上面那句 gap 读起来是"build 比源码还新却说不新",自相矛盾 ——
  // 不补这一句的话,人第一反应是这道闸坏了,而真相是 stamp 脏(整段在 buildFreshness 的 ⚠️⚠️)。
  const skew = skewNote(info)
  throw new Error(
    `out/ 不是这份 src 的产物(${gap})。${skew ? `\n⚠ ${skew}\n` : ''}先跑 \`npm run build\` —— 直接跑测试只会拿旧产物给你一片绿。`
  )
}

/**
 * `defaultKeybindings('darwin')` —— **产品自己那个函数**算出来的那份表,不是抄的。
 *
 * 由来(2026-08-31,把 e2e 搬进 colima VM):`shared/store.ts` 的 defaultKeybindings 按平台
 * 分叉,实测 **95 个动作里 57 个不一样**,而且整套 emacs 键位(kill-line / isearch-* /
 * forward-char …)在 darwin 之外是**空串 = 根本没绑**。于是写死 ⌥M / ⌘W 的探针在 Linux 上
 * 不是红一条,是整支红 —— 实测 whichkey 2/38、helm-ag 0/7、helm-mini 0/8、emacs-keys 1/11。
 *
 * 为什么是 esbuild 内存转译而不是在 e2e 里放一份表:放一份表的问题不是抄错,是它会在**某次
 * 改默认键位之后静默地变成另一份现实** —— 那时探针照样绿,绿的是一份不存在的键位。
 * 这条和铁律 4/5/6 是同一类(测的东西不是你以为的那个)。转译不落文件(data: URL),
 * 一个探针进程只做一次(~100ms)。
 *
 * ★ **这不会把闸拆掉**,这一点值得写清楚 —— 曾经担心过。探针里写死的仍然是 ⌥M,而灌进去的
 *   是 `defaultKeybindings('darwin').leader` 的**当下值**;谁把 mac 的前缀键从 ⌥M 改成别的,
 *   探针照样整支红。`command-probe.mjs` 顶上那句「⌥M 必须和 defaultKeybindings 里的 leader
 *   对上,对不上是整套全红」在这之后**一字不变地继续成立**。
 */
let macKeysCache = null
async function macKeybindings() {
  if (macKeysCache) return macKeysCache
  // 整套连跑时见过四次拿到的 buildSync 是 undefined(具名导出、default 各出过),单独重跑又好,连着
  // 起一千七百次也没复现,原因不明。再碰上就把当时各导出的样子打出来,再从头加载一遍接着跑。
  let { buildSync } = (await import('esbuild')).default
  if (typeof buildSync !== 'function') {
    const require = createRequire(import.meta.url)
    const file = require.resolve('esbuild')
    const m = require.cache[file]
    const seen = m && Object.keys(m.exports).map((k) => `${k}:${typeof m.exports[k]}`).join(' ')
    console.error(`[harness] esbuild 的 buildSync 是 ${typeof buildSync};缓存里 loaded=${m?.loaded} ${seen}`)
    delete require.cache[file]
    ;({ buildSync } = require(file))
  }
  const code = buildSync({
    entryPoints: ['src/shared/store.ts'],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral'
  }).outputFiles[0].text
  const store = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
  macKeysCache = store.defaultKeybindings('darwin')
  return macKeysCache
}

/**
 * 起一个应用实例。`seed` = { '文件名.json': 对象 };`profile` 传入则复用(测重启持久化)。
 *
 * `macKeys: true`:**这支探针写死了 mac 键位**(⌥M / ⌘W / ⌃N …)。在 darwin 上是一句
 * 空操作;在别处则把 `defaultKeybindings('darwin')` 整份灌进种子的 `keybindings`。
 * 灌得动是因为 main 与 renderer 拿有效键位的方式是同一个形状 ——
 * `{ ...defaultKeybindings(platform), ...state.keybindings }`(main/store.ts:273 与
 * renderer/App.tsx:1155),所以两条路(主进程 before-input-event 的路由、渲染层 keymap)
 * 会同时变成 mac 行为。2026-08-31 在 Xvfb 里逐条验过:⌥M 拉得起 whichkey、⌘T 真开出标签、
 * 而 Linux 原生的 Ctrl+M **不再**有反应(是覆盖不是叠加 —— 少了最后这条,前两条绿得没意义)。
 *
 * ⚠️ 刻意是**显式开关**而不是"非 darwin 就自动灌"。自动灌有两处会咬人:① 探针若原本不种
 *    `selena-state.json`,凭空多一个状态文件就不再是首启;② 设置页那几支要看"哪些键位是
 *    用户改过的"(settings.tsx:5666 拿 defaults 比对),整份灌进去等于每一条都成了覆盖。
 *    忘了加的代价只是"在 Linux 上照旧红",不会是一片假绿 —— 这个方向的错是可以接受的。
 *
 * `noThrottle`:逐帧分析(frames.mjs)必需 —— 默认后台起的窗口会被 Chromium 判为遮挡,
 * requestAnimationFrame 掉到 ~5fps,一段 200ms 的动画只采到 1~2 帧,"没抓到闪动"根本
 * 不能当"没有闪动"。这三个开关只关掉后台节流,不改渲染行为。
 *
 * `dpr`:后台起的窗口**实测 devicePixelRatio 恒为 1**,而用户用的是 Retina(2)——
 * 两档的抗锯齿完全不同(1px 的线在 1 倍屏占 1 个物理像素、2 倍屏占 2 个),只验 1 倍
 * 等于没验用户真正看到的那一版。传 `dpr: 2` 就起一个 2 倍像素网格的实例。
 * ⚠️ 别拿 `webContents.setZoomFactor(2)` 代替:缩放后 `getBoundingClientRect` 与
 * `capturePage` 的坐标空间对不上,量到的是一片纯底色(踩过)。
 */
export async function launchApp({ seed = {}, profile: reuse, noThrottle = false, dpr, realHome = false, homeLinks = [], macKeys = false, chromeArgs = [], appDir } = {}) {
  assertBuildFresh()
  armCleanup() // ← 先扫上一轮残留,再 mkdtemp(顺序不能反,见 armCleanup 注释)
  const profile = trackTemp(reuse ?? mkdtempSync(join(tmpdir(), 'selena-e2e-')))
  if (macKeys && process.platform !== 'darwin') {
    const st = seed['selena-state.json']
    // 字符串种子是**故意写坏的 JSON**(测读档容错那几支)。往里塞字段等于把那条用例改掉了。
    if (typeof st === 'string') throw new Error('macKeys 与字符串形式的 selena-state.json 种子不能同用(那份种子是故意写坏的)')
    seed = {
      ...seed,
      // 探针自己写的 keybindings 优先 —— 它可能正要测某一条被改绑之后的样子。
      'selena-state.json': { version: 1, ...st, keybindings: { ...(await macKeybindings()), ...(st?.keybindings ?? {}) } }
    }
  }
  for (const [file, data] of Object.entries(seed)) {
    const target = join(profile, file)
    // 允许嵌套路径(`learned-skills/pending/x.md`)与非 JSON 内容:技能是**文件**,不是 JSON
    // 字段,而"草稿在 skills/ 之外所以 SDK 发现不了"这条只有真放一个文件进去才验得到。
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, typeof data === 'string' ? data : JSON.stringify(data, null, 2))
  }
  // `SELENA_E2E_PLUGIN_PKGS=<目录>`:目录里每个插件包(.tgz,顶层一层 <id>/)解进 `<profile>/plugins/` ——
  // 那正是设置页「从 .tgz 安装」装完落盘的位置,插件来源因此是「已安装」而不是自带。配 `SELENA_E2E_APP_DIR`
  // 用(下面),验「干净检出 + 另装的插件包」。复用 profile 时已经在的不覆盖。
  const pkgDir = process.env.SELENA_E2E_PLUGIN_PKGS
  if (pkgDir) {
    const into = join(profile, 'plugins')
    mkdirSync(into, { recursive: true })
    for (const f of readdirSync(pkgDir).filter((n) => /\.(tgz|tar\.gz)$/.test(n))) {
      const id = f.replace(/-\d[^-]*\.(tgz|tar\.gz)$/, '')
      if (!existsSync(join(into, id))) execFileSync('tar', ['-xzf', join(pkgDir, f), '-C', into])
    }
  }
  // 种子(和复用的 profile)里的 selena-state.json 还是旧形状:聊天记录内联在 tabs[].log。
  // 应用本身不认旧格式(见到就拒绝启动,main/index.ts),所以这里先跑一次**和用户同一份**迁移脚本
  // —— 探针种子不用改,而且每支带日志的探针都顺带把迁移走了一遍。已经是新格式时它什么都不做。
  // 不留 .pre-split 备份(临时 profile,白占盘);不查 SingletonLock(上一个实例已经 close 过)。
  // 故意写坏的字符串种子 JSON.parse 会抛 —— 那几支测的是应用的读档容错,原样交给应用。
  try {
    migrateUserData(profile, { backup: false, checkRunning: false })
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err
  }
  // `homeLinks` 是 `realHome` 的**精确版**:只把真实家目录下点名的这几棵软链进 profile。
  // 由来(H4h,2026-08-23):colima harness 用 `homedir()` 拼 `~/.colima/_lima/colima/ssh.config`
  // (colima 自己生成、Port 随 VM 重启变),HOME 一隔离 ssh 就 "Can't open user config file",
  // 承载起不来 —— 而失败表现是**回合干等到超时**,查了两轮才看见这句。改用 `realHome:true` 能
  // 治,但会顺带把真实 `~/.claude/projects`(开发机 600+ JSONL)露给历史索引,那正是铁律 1
  // 要挡的。所以只开这一条缝。⚠️ 只放**配置**,别拿它去露 `~/.claude`(那就等于 realHome)。
  for (const name of homeLinks) {
    const link = join(profile, name)
    if (!existsSync(link)) symlinkSync(join(homedir(), name), link)
  }
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE // ← 别删这行,见文首铁律 2
  // 把 `CLAUDE_CODE_*` 全摘掉(文首铁律 4)—— **让测试测的是 Selena 而不是 Claude Code**。
  // 从 Claude Code 的 shell 里跑测试时,环境里带着 `CLAUDE_CODE_ENTRYPOINT`、
  // `CLAUDE_CODE_ENABLE_TASKS=0`、`CLAUDE_CODE_SESSION_ID` 这些;它们会被子进程继承,而 CLI
  // 拿其中一些当**功能门**(实测:ENABLE_TASKS=0 会让 TodoWrite 顶掉 TaskCreate 那一组)。
  // 用户真实启动的 Selena 环境里一个都没有,所以不摘就是**假绿/假红**。
  for (const k of Object.keys(env)) if (k.startsWith('CLAUDE_CODE_')) delete env[k]
  // 铁律 5:不摘这几个就是在测 dev server 上的渲染层,而不是 out/ 里那一份。
  // 顺带摘 npm_ 那批(`npm_lifecycle_script=electron-vite dev` 之类),它们没有已知危害,
  // 但同属"这个 shell 恰好从哪儿起的"这类噪音,留着只会让下一次排查多一层干扰。
  delete env.ELECTRON_RENDERER_URL
  delete env.NODE_ENV
  delete env.NODE_ENV_ELECTRON_VITE
  for (const k of Object.keys(env)) if (k.startsWith('npm_')) delete env[k]
  // 铁律 1 的补丁:`--user-data-dir` 只重定向 userData,`getPath('home')` 还是真实家目录,
  // 于是「日常工作台」(~/Selena)的会话记录会落进用户真实的对话历史里。把 home 也指进
  // profile,测试造的会话才跟着 profile 一起被清掉。见 src/main/projects.ts generalDir()。
  env.SELENA_HOME = profile
  // 铁律 1 的第二个缺口:`SELENA_HOME` 只管应用自己的数据,而 `homedir()` 仍是真实家目录 ——
  // 历史索引读的就是它(transcript.ts `join(homedir(), '.claude', 'projects')`)。于是 M3 一直在
  // 索引**这台机器上真实的 Claude Code 会话记录**(开发机 600+ 个 JSONL,跑满 4s 预算才收手):
  // 既碰了不该碰的数据,又让这条用例的耗时取决于"你最近跟 Claude Code 聊了多少"(实测在
  // 18.5s / 16.4s / 8.5s 之间飘)。隔离之后 **204ms**。
  //
  // `realHome` 是给**确实需要真实 ~/.claude 的用例**留的口子:第 7 条(坏地址看门狗)测的是
  // "CLI 子进程活着静默重试"这个真实行为,而没有登录态时 CLI 走的是另一条路(实测:隔离 HOME
  // 后它根本不重试,看门狗等不到);live.mjs 更是整套都要真模型的登录态。
  if (!realHome) env.HOME = profile
  // 加速时钟(src/main/test-clock.ts):注意力重算 30s→2s、首响应看门狗 20s→3s、待办到期扫描
  // 45s→1.5s。这三个节拍此前是整套里最大的一笔纯等待(~80s / 3 条用例)。
  // ⚠️ 缩了节拍,这里就不再守"那个点是 30 秒后" —— 那一半在单测里(test-clock.test.ts 及
  // 三个调用点各自的假时钟用例)。想按真实节拍跑一遍(比如怀疑 fast 档掩盖了什么),
  // `SELENA_E2E_REAL_CLOCK=1 npm run e2e`。
  if (process.env.SELENA_E2E_REAL_CLOCK !== '1') env.SELENA_E2E_FAST_CLOCK = '1'
  // 后台模式:窗口**一帧都不上屏**(main 里压根不 show;macOS 上再摘掉 Dock 图标)——
  // 跑测试时你还在别的窗口干活,而一轮套件二十几次冷启动。渲染没有打折:CDP 派发的键鼠事件
  // 不经过 OS 焦点,截图/像素采样照旧(证据与回归闸见 e2e/invisible-probe.mjs)。
  // 另一条投递路(`webContents.sendInputEvent`,键位路由挂在 `before-input-event` 上,见
  // command-probe.mjs 文首)同样不要焦点 —— 2026-08-31 在 colima VM 的 Xvfb 里做过 A/B:
  // 窗口 `isVisible()`/`isFocused()` 都是 false 时,一记 `Ctrl+M` 照样把 `.whichkey` 拉起来。
  // 记在这儿是因为"没 show 过的窗口收不到键"是个很自然的猜测,而它是**错的**,别再去补 show()。
  // 系统通知横幅同时也静默(src/main/notify.ts)—— 那也是会落在你桌面上的东西。
  // 想亲眼看着测试跑,`SELENA_E2E_FOREGROUND=1 npm run e2e`。
  //
  // ⚠️ **只有 macOS 默认走后台。** 后台模式换来的是"别打扰你正在用的桌面",而在 colima VM
  //    的 Xvfb 里根本没有那样一张桌面 —— 那边它是纯亏本:窗口没上屏,Chromium 就把它判成
  //    遮挡,requestAnimationFrame **实测从 61.3/s 掉到 1.3/s**(2026-08-31 量的,前台/后台
  //    各两档)。于是 frames.mjs 那一类逐帧分析在 VM 里会一致地量到"没有动画" —— 一种绿着
  //    的假话。`--disable-backgrounding-occluded-windows` 救不回来(带不带这三个开关都是 1.3)。
  //    要验后台那条路本身的探针(invisible-probe)显式设 `SELENA_E2E_BACKGROUND=1` 要回去。
  const wantBackground =
    process.env.SELENA_E2E_BACKGROUND === '1' ||
    (process.platform === 'darwin' && process.env.SELENA_E2E_FOREGROUND !== '1')
  if (wantBackground) env.SELENA_BACKGROUND = '1'
  // ⌘Q 那道确认(main/quit-guard.ts,UX-2 ①)在测试里**默认关掉**:探针收尾的 `app.close()`
  // 走的就是 app.quit(),和 ⌘Q 同一条路 —— 收尾时输入框里留着字 / 对话还在跑,就会弹一个没人按的
  // 原生框,整支挂死。⚠️ 这一行**不能**只靠 SELENA_BACKGROUND 兜:Linux 上 harness 默认不开后台档。
  // 专门验那道确认的探针(quit-confirm-probe.mjs)在 import 本文件之前设
  // `process.env.SELENA_E2E_QUIT_GUARD = '1'` 把它打开(同 SELENA_E2E_FOREGROUND 那套写法)。
  env.SELENA_QUIT_GUARD = process.env.SELENA_E2E_QUIT_GUARD === '1' ? '1' : '0'
  // `SELENA_E2E_EXECUTABLE=/Applications/Selena.app/Contents/MacOS/Selena`:诊断用,跑**打包版**
  // 二进制而不是仓库 out/ —— 区分"打包版代码不一样"和"运行时状态不一样"。默认不设。
  const exe = process.env.SELENA_E2E_EXECUTABLE
  const args = [...(exe ? [] : ['.']), `--user-data-dir=${profile}`]
  if (dpr) args.push(`--force-device-scale-factor=${dpr}`)
  // 额外的 Chromium 开关。目前唯一的用户是 plotly 探针:xvfb 下 WebGL 在黑名单里,要
  // `--use-angle=swiftshader --enable-unsafe-swiftshader --ignore-gpu-blocklist` 才有软件 WebGL。
  args.push(...chromeArgs)
  if (noThrottle)
    args.push(
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding'
    )
  const launchT0 = Date.now()
  // `appDir`:拿另一个目录当 app 根(`app.getAppPath()`)。用途:搭一份少了某个顶层目录的根
  // (其余全是软链回仓库),验「那部分整个不在」时核心照常。
  // `SELENA_E2E_APP_DIR`:同一件事的整支版 —— 探针没点名 appDir 时都用它(拿另一份干净检出当根)。
  // ⚠️ 上面 assertBuildFresh 量的仍是**本仓库**的 out/;那份根自己的产物新不新,由跑的人先在那边 build-if-stale。
  const root = appDir ?? process.env.SELENA_E2E_APP_DIR ?? process.cwd()
  const app = await electron.launch({ args, cwd: root, env, ...(exe ? { executablePath: exe } : {}) })
  // 人一直「在」。合成按键不重置系统空闲时长,没人碰电脑时跑探针,「离开就停表」会把刚开的计时收掉。
  await app.evaluate(({ powerMonitor }) => {
    powerMonitor.getSystemIdleTime = () => 0
    powerMonitor.getSystemIdleState = () => 'active'
  })
  // 打包版(SELENA_E2E_EXECUTABLE)**不认** SELENA_QUIT_GUARD=0 —— src/main/index.ts 的 QUIT_GUARD_TEST_EXEMPT
  // 打包时一律不豁免(双击启动的用户永远走不到豁免)。于是 app.close() 撞上 ⌘Q 确认,永远没人答
  // (5.4 在打包版上跑私有探针时整支挂死)。这一档的收尾改成在主进程里:
  //   ① 把 dialog.showMessageBox 打桩成「点了右边那颗」(⌘Q 确认是 ['取消', '退出'],QUIT_CONFIRM_INDEX = 1);
  //   ② 窗口 destroy() 掉 —— 不触发关窗守卫;没了界面端口,⌘Q 确认直接走原生框(界面里那张卡等的是渲染层回话,桩不到);
  //   ③ 只发**一次**退出(非 mac 由关窗带出,mac 补 app.quit())—— before-quit 照常,插件的 quitHook 也跑
  //      (插件退出钩子那支探针验的就是它)。
  // 进程退了再让 Playwright 收连接(先收连接的话 ①~③ 的 evaluate 会静默失败)。20s 没退就 SIGKILL,不挂到外层 timeout。
  if (exe) {
    const proc = app.process()
    const realClose = app.close.bind(app)
    app.close = async () => {
      const gone = new Promise((r) => (proc.exitCode !== null || proc.signalCode !== null ? r() : proc.once('exit', r)))
      await app
        .evaluate(({ app: a, BrowserWindow, dialog }) => {
          dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
          for (const w of BrowserWindow.getAllWindows()) w.destroy()
          // 非 mac 上关掉最后一扇窗自己就退(window-all-closed → quitWithoutAsking)。**不能再补一次 app.quit()**:
          // 退出钩子还在跑时来的第二次 before-quit 不再拦,进程当场退、钩子被腰斩(这么红过)。
          if (process.platform === 'darwin') setTimeout(() => a.quit(), 0)
        })
        .catch(() => {})
      const late = await Promise.race([gone.then(() => false), new Promise((r) => setTimeout(() => r(true), 20_000))])
      if (late) {
        console.warn('[harness] 打包版 20s 没退出,SIGKILL 兜底(退出钩子可能没跑完)')
        proc.kill('SIGKILL')
        await gone
      }
      await realClose().catch(() => {})
    }
  }
  const page = await app.firstWindow()
  const cspErrors = []
  const pageErrors = []
  page.on('console', (m) => {
    if (m.type() !== 'error') return
    const text = m.text()
    if (/Content Security Policy/i.test(text)) cspErrors.push(text)
    pageErrors.push(text)
  })
  await page.waitForLoadState('domcontentloaded')
  await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
  await armPageSink(page)
  launches.push({ ms: Date.now() - launchT0, group: sink()?.group ?? currentGroup, reuse: Boolean(reuse), dpr: dpr ?? 1 })
  return { app, page, profile, cspErrors, pageErrors }
}

/**
 * 事件旁路:把渲染层收到的每条 agent:event 记进 `window.__evs`,断言时直接读。
 * 权限弹窗也记一份(`__perms`):"allow 名单让它不再弹确认框"这类项要直接数它。
 *
 * ⚠️ `launchApp` 会自动装,但 **`page.reload()` 之后必须自己再装一次** —— 那两个数组住在
 *    页面里,刷新就没了。丢了不会当场报错,而是等到下一个 `settle()`(它读
 *    `window.__evs.length`)才炸出一句和现场毫无关系的
 *    「TypeError: Cannot read properties of undefined (reading 'length')」——
 *    2026-08-18 RP4 就是这么排了半天,栈里只有 `eval at evaluate`,一个字都没提刷新。
 */
export const armPageSink = (page) =>
  page.evaluate(() => {
    window.__evs = []
    window.__perms = []
    window.api.agent.onEvent((e) => window.__evs.push(e))
    window.api.agent.onPermissionRequest((r) => window.__perms.push(r))
  })

/** 每次冷启动的耗时 —— 整套里最大的一笔固定开销,report() 末尾会汇总。 */
const launches = []

/** 渲染层里跑一段代码(打 window.api 契约,不必经过 DOM)。 */
export const api = (page, fn, arg) => page.evaluate(fn, arg)

/**
 * 从**主进程**取一个 URL 的正文 —— 渲染层的 CSP 和跨源都管不到这一层。
 *
 * 由来(2026-08-27):`selena-preview://` 出错时交给 iframe 的那几句人话是**响应正文**
 * (`main/html-preview.ts:170 errText`:「节点太旧」/「隧道不通」/「没有这个文件」)。
 * 页面里读不到它 —— 生产 CSP 是 `connect-src 'self'`,而那个 iframe 又是 opaque origin
 * (`monaco-views.tsx:697` 只给 `allow-scripts`,故意不给 `allow-same-origin`)。于是这类
 * 条目一度被判成"只能人眼看"。**判错了**:`protocol.handle` 挂在默认 session 上,主进程的
 * `net.fetch` 走的是同一个 handler、拿到的是同一份字节,而主进程没有 CSP 这回事。
 * (scheme 那侧的前提也已经满足:`index.ts:101` 声明了 `supportFetchAPI: true`。)
 *
 * ⚠️ 它断的是「这句话真的被发出去了」,**不是**「它真的被画在屏幕上」。后半用下面那个
 *    `frameDom()` —— 2026-09-21 起那条路通了,别再拿这一条冒充那一条。
 *
 * 永不抛:机制自己坏掉(net.fetch 不认这个 scheme、handler 里抛了)回 `{ err }`,
 * 让调用方能把"探针的问题"和"产品的问题"分开说 —— 这两种在报告里长得太像了。
 */
export async function mainFetch(app, url) {
  return app.evaluate(async ({ net }, u) => {
    try {
      const res = await net.fetch(u)
      return {
        status: res.status,
        body: await res.text(),
        type: res.headers.get('content-type') ?? ''
      }
    } catch (e) {
      return { err: String((e && e.message) || e) }
    }
  }, url)
}

/**
 * 读主窗口里**某个 iframe** 的 DOM,按 URL 前缀找。给 `selena-preview://` 那块预览 iframe 用。
 *
 * ★ 这是 `mainFetch()` 缺的那后半跳:它断「这句话被发出去了」,这个断「它真的被 Chromium
 *   画进了那块 iframe」。
 *
 * ── 为什么这条能成立(2026-09-21 实测,`labs/_webframe-opaque-origin-lab.mjs` 4/4)────
 * 那个 iframe 是 `sandbox="allow-scripts"`、**故意不给** `allow-same-origin`
 * (`monaco-views.tsx:817`)⇒ opaque origin,而且 Chromium 把它放进了**独立渲染进程**
 * (OOPIF,主框架 pid=5 / 它 pid=6)。两条都不是闸:`WebFrameMain.executeJavaScript`
 * 是主进程 → 渲染进程的 IPC,不走同源策略。实测 `f.origin === 'null'`(opaque 的确凿证据)
 * 而 `executeJavaScript('document.body.innerText')` 回的是**活的 DOM** —— 靶子页面里
 * 那行"只有脚本跑过才存在"的文字读得到,所以不是从磁盘/协议层拿的文件内容。
 *
 * ⚠️ `executeJavaScriptInIsolatedWorld` **不在** `WebFrameMain` 上(它在 `webContents` 上)。
 *    别去找那条备胎,主路是通的。
 *
 * 永不抛,理由同 `mainFetch`:机制坏了回 `{ err }` / `{ found: false }`,好让报告里分得清
 * "探针的问题"和"产品的问题"。`urls` 一并回,找不到时才知道当时页面上到底有哪些帧。
 */
export async function frameDom(app, urlPrefix) {
  return app.evaluate(async ({ BrowserWindow }, prefix) => {
    const wc = BrowserWindow.getAllWindows()[0]?.webContents
    if (!wc) return { found: false, text: '', urls: [] }
    const urls = []
    const find = (f) => {
      if (!f) return null
      urls.push(f.url || '')
      if ((f.url || '').startsWith(prefix)) return f
      for (const c of f.frames ?? []) {
        const hit = find(c)
        if (hit) return hit
      }
      return null
    }
    const f = find(wc.mainFrame)
    if (!f) return { found: false, text: '', urls }
    try {
      const text = await f.executeJavaScript('document.body ? document.body.innerText : ""')
      return { found: true, text, origin: f.origin, urls }
    } catch (e) {
      return { found: true, err: String((e && e.message) || e), text: '', urls }
    }
  }, urlPrefix)
}

/**
 * 读一块**原生预览视图**(`main/preview.ts` 的 WebContentsView)里的 DOM。
 *
 * 它自带 webContents ⇒ 主进程 `executeJavaScript` 直接进得去,不受渲染层那层 CSP/跨源管。
 * 这是「预览里真的画出了东西」唯一能自动化的判据。
 *
 * ⚠️ 为什么读 DOM 而不是 `capturePage()`:探针不点 UI,这块 view 没被 `preview:sync` 摆过
 *    位置(rect 全 0),截图必然是一片空白 —— 而 DOM 该有就有。真要像素得先同步 rect。
 *
 * 按 origin 匹配,不按整串:`loadURL` 会把 `http://127.0.0.1:6081` 补成带 `/` 的形式。
 */
export async function previewViewDom(app, url) {
  return app.evaluate(
    async ({ webContents }, o) => {
      const all = webContents.getAllWebContents().filter((w) => !w.isDestroyed())
      const wc = all.find((w) => w.getURL().startsWith(o))
      if (!wc) return { found: false, text: '', title: '', urls: all.map((w) => w.getURL()) }
      try {
        const r = await wc.executeJavaScript(
          '({ text: document.body ? document.body.innerText : "", title: document.title })'
        )
        return { found: true, ...r }
      } catch (e) {
        return { found: true, err: String((e && e.message) || e), text: '', title: '' }
      }
    },
    new URL(url).origin
  )
}

/** 收到的权限弹窗请求(渲染层被问了几次)。 */
export const permRequests = (page) => page.evaluate(() => window.__perms)

/** 收到的事件流(可按 kind 过滤)。 */
export const events = (page, kind) =>
  page.evaluate((k) => (k ? window.__evs.filter((e) => e.kind === k) : window.__evs), kind ?? null)

/**
 * 从**主进程**合成一条 agent:event —— 主进程本来就是这么推的,所以渲染层无从分辨。
 * 秘书的工具卡/领域卡靠这个测成确定性的(否则要真模型去调工具)。
 *
 * ⚠️ 2026-10-04:秘书摘成独立 `WebContentsView`(Stage 3e)之后只发给
 * `BrowserWindow.getAllWindows()[0]` 就只到得了主窗口——秘书自己那份 `webContents` 不在这个
 * 列表里,`<ButlerHub>` 的 `onEvent` 订阅永远收不到。改用 `webContents.getAllWebContents()`
 * 发给进程里**所有** webContents(含秘书、不含没监听这个 channel 的预览页——没人听的 send
 * 是空操作),和生产代码 `fanout.ts broadcast()` 现在的覆盖范围对齐。
 */
export async function pushAgentEvent(app, event) {
  await app.evaluate(({ webContents }, ev) => {
    for (const wc of webContents.getAllWebContents()) {
      if (!wc.isDestroyed()) wc.send('agent:event', ev)
    }
  }, event)
}

/**
 * 从**主进程**合成一条 `agent:permission-request` —— 主进程本来就是这么推的(ipc-context.ts
 * 的 park),渲染层无从分辨。要真等 SDK 调一次 ExitPlanMode 就得花 token 跑一轮 plan 模式。
 *
 * ⚠️ 合成的这条在主进程里**没有对应的 pending**,所以「批准/调整」点下去只是把卡收掉,
 *    不会有回执 —— 验的是渲染层这一侧的状态机,别拿它当"回答真的送达了"的证据。
 */
export async function pushPermission(app, request) {
  await app.evaluate(({ BrowserWindow }, req) => {
    const w = BrowserWindow.getAllWindows()[0]
    if (w && !w.webContents.isDestroyed()) w.webContents.send('agent:permission-request', req)
  }, request)
}

/**
 * 从**主进程**合成一条 `run:url` —— 「工具条上那条命令在 pty 里跑起来了,输出里嗅到了监听
 * 地址」。真跑一个 dev server 要 npm install + 一个有 dev script 的真项目(慢,且破"零 token /
 * 不碰网络"的前提),而被测的是**渲染层**对这个边沿的反应(`openRunUrl`:现开一个预览标签、
 * 只在用户没自己选过档时切过去)。主进程本来就是这么推的(terminal.ts:265),渲染层无从分辨。
 *
 * ⚠️ 这个 helper 2026-08-18 从 `pushDevStatus` 改过来。**`preview:dev-status` 那条通道连同
 *    DevServerManager 一起被 I4 删干净了**(preview-ipc.ts:116 写着两条理由),src/ 里
 *    `grep preview:dev-status` 一条不剩 —— 也就是说改之前 RP2/RP3/RP4 推的事件**没有任何人
 *    在听**:正向那条(RP2)红着,两条负向的("不该切")反而恒绿,是最坏的那种假绿。
 *
 * 前半条链(命令判成 dev → 才装 sniffer → 真输出被嗅出地址)由 `preview-chain-probe.mjs`
 * 走真 pty 覆盖(2026-08-19)。这个 helper 跳过的正是那一段,别拿它当"整条验过了"。
 *
 * ⚠️ `projectId` 必须是**注册表里真有**、而且**有一条会话 tab**的项目:`openRunUrl` 找不到
 *    落脚的 tab 就直接 return(那个项目此刻根本不在屏幕上),这条事件会静默没反应。
 */
export async function pushRunUrl(app, { projectId, url, termId = 'e2e-term', commandId = 'e2e-cmd', label = '预览' }) {
  await app.evaluate(({ BrowserWindow }, ev) => {
    const w = BrowserWindow.getAllWindows()[0]
    if (w && !w.webContents.isDestroyed()) w.webContents.send('run:url', ev)
  }, { projectId, commandId, label, termId, url })
}

/**
 * 等 `sel`(默认整页)**这棵子树上**的动画/过渡跑完再往下走。
 *
 * 为什么必须有这么一个共用件、而不是各处 `sleep(一个数)`:那个数一定会过期。2026-08-12
 * 把秘书看板的收起从 .26s 放慢到 2s 之后,五处 `sleep(320)` 的注释还都写着「.26s 的开合
 * 过渡」,于是 `[H2]` 那条量到的是**动画中途** —— 报出来的是"滚到顶时节头的 top:期望 469,
 * 实际 259",看着像一个功能 bug,实际上差的 210px 正好是还没让完位的看板高度。
 * 详细记账见 设计文档 §1。
 *
 * 两个参数都是**有代价换来的**,别自己重推一遍(原始版本在 `butler-split-probe.mjs` 的
 * `geometry()`,`75b6709`):
 *
 *  ① `subtree: true` —— 过渡通常长在**后代**上(`__sheet` / `__info` / `__badges`),
 *     不带它的 `getAnimations()` 只返回容器自己那一条,这一等就等了个寂寞。
 *
 *  ② 两类动画必须**滤掉**,它们的 `finished` 永远不 resolve,不滤就是整条探针挂死
 *     (实测挂了 15 分钟没动):
 *       · 无限循环 —— 办事时输入区那条扫光 `butler-seam-flow` 是 infinite;
 *       · **滚动驱动** —— 抽屉的滚动阴影伪元素挂着 `animation-timeline: scroll(nearest)`,
 *         它按滚动进度走、根本没有"结束"这回事,而 `iterations` 读出来是 **1**,
 *         只滤 Infinity 拦不住它。判据得用时间轴本身:`a.timeline === document.timeline`。
 *
 * ⚠️ 因此:**新加的动画一律用有限次的**。往界面上加一条 `infinite` 就等于给所有用这个
 *    helper 的探针埋一颗雷 —— 表现是挂死,不是失败。
 *
 * ⚠️⚠️ **必须先让出几帧,而且必须循环** —— 这两条是第一版漏掉、被 e2e 当场抓到的
 * (2026-08-14,`[33]` `[34]` `[43]` 三条同时变红,报错都是
 *  「`.butler-drawer__sheetbar-hit` intercepts pointer events」= 抽屉还停在收起的中途):
 *
 *  ① `getAnimations()` 只返回**此刻已经在跑**的动画。秘书那张卡的高度是由 React 的
 *     **layout effect** 用 WAAPI 启动的(settings.tsx),而 `waitForSelector` 一看到类名就
 *     返回了 —— 那一瞬间动画还没登记上,列表是**空的**,于是这个函数直接 resolve、
 *     整个成了 no-op。第一版就是这样:它看起来在等,其实一帧都没等。
 *     (原先那句 `sleep(320)` 的数早就不对了,但它至少真的等了 320ms,所以那三条一直是绿的
 *     —— 换成一个"精确但等了个空"的实现反而更糟。)
 *
 *  ② 动画是**成链的**:卡先动高度,徽章行跟着动;一条跑完可能触发下一条。等完一批就返回
 *     的话,停在链子中间。所以循环到"让出两帧之后列表仍然是空的"才算真安静。
 *
 *  上限 20 轮是**防挂死的兜底**,不是判据:秘书那个 morph effect 没有依赖数组、每次渲染都跑,
 *  万一哪天它退化成"每次都重开一条新动画"(它现在靠"终点没变就续跑"挡着,见 settings.tsx),
 *  没有上限就是一个安静的死循环。撞到上限时**不报错**、照常往下走 —— 那时该红的是调用方
 *  自己的断言,由它给出说得清的失败信息,而不是在这里抛一句"等动画超时"。
 */
export async function settleAnimations(page, sel = 'body') {
  await page.evaluate(
    async (s) => {
      const raf = () => new Promise((r) => requestAnimationFrame(() => r()))
      for (let round = 0; round < 20; round++) {
        // 两帧:一帧让 React 提交 + 跑完 layout effect,一帧让新起的动画进到 getAnimations()。
        await raf()
        await raf()
        const host = document.querySelector(s) ?? document.body
        const live = host
          .getAnimations({ subtree: true })
          .filter((a) => a.timeline === document.timeline && a.effect?.getComputedTiming().iterations !== Infinity)
        if (!live.length) return
        await Promise.all(live.map((a) => a.finished.catch(() => {})))
      }
    },
    sel
  )
}

/**
 * 在 `app.windows()` 里找秘书面板那一个 page —— Stage 3e(2026-10-01)把 `<ButlerHub>`
 * 摘出主窗口 DOM、改成独立透明 `WebContentsView` 之后,`.butler-drawer`/`.butler-brief`
 * 活在秘书自己的文档里,不在主窗口的 `page` 里了。
 *
 * 好消息:实测确认 Playwright 的 Electron 支持是按 `webContents-created` 建 `Page` 的,
 * 不是只认 `BrowserWindow`——秘书这块原生 view 一样会被当成一个全功能的 `Page` 暴露在
 * `app.windows()` 里(`locator`/`click`/`waitForSelector` 全都能用),不需要退化成只能用
 * `app.evaluate` + `executeJavaScript` 字符串摸它(那是 `_butler-standalone-smoke-probe.mjs`
 * 在秘书还没真正显示出来、测的是"组件树挂没挂上"这件事时的权宜写法,这里有真实可见的面板,
 * 应该用真 Page)。
 *
 * 秘书 view 是懒创建的(第一次 `sync(true)` 才 `attach()`),轮询等它出现,不是一次性探测——
 * 调用方通常刚点过标题栏按钮触发创建,这中间有一段异步延迟。
 */
export async function butlerPage(app, { timeout = 15_000 } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    for (const w of app.windows()) {
      try {
        if ((await w.locator('.butler-drawer').count()) > 0) return w
      } catch {
        /* 窗口可能正在关闭/还没导航完,下一轮再试,别让单次探测炸整个轮询 */
      }
    }
    if (Date.now() > deadline) throw new Error(`butlerPage(): 等了 ${timeout}ms 还没找到助理 view 的 page`)
    await sleep(100)
  }
}

/**
 * 打开秘书抽屉(单击即开,内容全在 —— 原先的「紧凑态」已删,别再点第二下,那是关)。
 *
 * ⚠️ 15s 的理由和 `openSettings` 完全一样,**不是**"抽屉要开 15 秒":成功路径下
 *    waitForSelector 一命中就返回,一毫秒都不多花。原先写的 5s 在四槽并发的全量里是薄冰 ——
 *    2026-08-18 实测 offline.mjs 的 G6/G6b/SRC4/K1 四条并发时报「resolved to hidden
 *    `.butler-drawer.is-hidden`」全红,单独跑一条不落全绿。抽屉是**常驻挂载**的
 *    (收起 = `display:none`,见 useButler.ts:176),所以点击没生效和"还没画完"在
 *    waitForSelector 眼里长得一模一样,只能靠给足时间来区分。
 *
 * ⚠️ 2026-10-01 起签名多了一个 `app` 参数——`.butler-drawer`/`.butler-brief` 要去
 *    `butlerPage(app)` 找,见那段头注。点按钮那一下仍然在主窗口的 `page` 上(标题栏按钮
 *    没挪地方)。
 */
export async function openDrawer(app, page, { timeout = 15_000 } = {}) {
  // ⚠️ 2026-08-21 起这里**不再先按 Esc 收待办**(原先是 `await closeTasksStage(page)`)——
  //    「叫她出来 = 离开铺满主区的那两层」已经是产品行为了(App.tsx 那条 effect,全文理由在
  //    `butlerShown` 底下)。探针不再替 app 做这件事,于是**这一整支就是那条行为的回归测试**:
  //    它一旦坏掉,下面那句 `.butler-brief` 的 waitForSelector 等的是"可见",而抽屉会钉在
  //    `display:none` —— 2026-08-18 咬掉的那 15 条会原样再红一遍。
  // `timeout` 默认还是这 15s;`G6`/`G6b` 满载下连这个都不够,由它们自己传更大的值——
  // 别在这儿把默认值也调大,那会拖慢其余几十个调用点侦测"真挂了"的速度
  // (见 设计文档)。
  await page.locator('.titlebar__butler-btn').click({ timeout })
  const bp = await butlerPage(app, { timeout })
  await bp.waitForSelector('.butler-drawer', { timeout })
  await bp.waitForSelector('.butler-brief', { timeout })
}

/**
 * 收掉待办那一层(`.tasks-stage`)。没开着就是 no-op。
 *
 * ⚠️ **2026-08-21:`openDrawer` 不再调它了**,但这段病历留着,因为它记的是一个还在的形状 ——
 *    2026-08-18(G 组)待办从右面板里的一个标签搬成了**铺满主区的一层**,并且进了 `modalUp`。
 *    那时只要它开着,`butlerShown` 恒假、抽屉钉在 `is-hidden`(`display:none`):点标题栏那颗
 *    头像只把 `butlerOpen` 置真,屏幕上什么都不动,于是 `openDrawer` 只能等满 15 秒再抛一句
 *    「resolved to hidden .butler-drawer」—— 说的是现象,一个字都没提真正的原因。实测这一件事
 *    在 offline.mjs 里咬掉了 15 条(35/H1/H2/33/34/43/41/37/38/39/G6/G6b + SRC4/K1/K3)。
 *
 *    当时是拿这个函数**在探针侧绕开**的;用户 2026-08-21 报的「magit 和待办打开时秘书抽屉出
 *    不来」正是同一件事在真人手底下的样子 —— 探针能先按 Esc,人不能。所以修在了 app 里
 *    (App.tsx `butlerShown` 底下那条 effect:叫她出来就等于离开那两层)。
 *
 *    互斥的**另一半**照旧另有专人守着 —— 35 条点完「看全部 →」直接断言
 *    `.butler-drawer.is-hidden`(秘书是这一层的门,不是它的容器)。
 *
 *    Esc 是这一层**唯一**的出口(head 上那颗 ✕ 同一天撤掉了,见 App.tsx:3571)。
 *
 * ⚠️ **光标在搜标题的框里时要按两记**(2026-11-07 补)。2026-09-24 起框里那一记 Esc 是「把焦点
 *    交给清单」(tasks.tsx 的 INLINE 那记),**不关面板**;只按一记的老写法遇上这种起点,会等满
 *    下面 8 秒再抛一句「waiting for .tasks-stage.is-hidden」—— 说的是现象不是原因。TF10 就这么
 *    被盖过:它 finally 里的 `.fill('')` 把焦点放回框里,收尾这 8 秒的超时把真正断在哪一句吞了。
 *    不写成「盲按两记」:焦点本来就在清单上时,第二记会落到面板关掉之后的那一层(秘书 / 别的
 *    浮层),顺手把不相干的东西也关了。所以先看焦点在不在框里,在才多按那一记、并等它真的出框。
 *    (详情开着时 Esc 先收详情那一档,这里没管 —— 现有调用点没有那种起点。)
 */
export async function closeTasksStage(page) {
  if (!(await page.locator('.tasks-stage:not(.is-hidden)').count())) return
  const inSearch = () => page.evaluate(() => document.activeElement?.closest('.tv-search--head') != null)
  if (await inSearch()) {
    await page.keyboard.press('Escape')
    await until(async () => !(await inSearch()), {
      timeout: 3_000,
      label: '待办搜索框里按 Esc 之后焦点没交给清单(tasks.tsx 的 INLINE 那记没接住?)'
    })
  }
  await page.keyboard.press('Escape')
  // ⚠️ `state: 'attached'` 是必须的:这一层**常驻挂载**,收起就是 `is-hidden`(display:none)——
  //    默认的 'visible' 等的是"它显示出来",而我们要的恰恰是反面,那个等法永远等不到
  //    (实测 8s 里轮询 17 次,每次都报 resolved to hidden)。
  await page.waitForSelector('.tasks-stage.is-hidden', { state: 'attached', timeout: 8_000 })
}

// 2026-08-12:对话改成了底部抽屉,面板打开时是**看板态** —— 对话收成一条 56px 的 bar。
// 于是"要操作对话内容"(领域卡、消息里的链接、时间线…)的用例必须先把它拉开;而同一个 page
// 后面还有点看板的用例时,又必须收回去 —— 对话态下看板是 height: 0,点它会撞上
// 「.butler-drawer__composer intercepts pointer events」(元素在,只是高度为零)。
/**
 * 拉开秘书抽屉的对话。已经开着就是 no-op。
 *
 * ⚠️ 2026-10-01 起接 `app` 不接 `page`——这个函数全程操作的 `.butler-drawer__*` 都在
 *    秘书自己的 `WebContentsView` 里(见 `butlerPage()` 头注),没有哪一步需要主窗口的 page。
 */
export async function expandButlerChat(app) {
  const page = await butlerPage(app)
  if (await page.locator('.butler-drawer.is-chat').count()) return
  // ⚠️ 抓手**只在有历史消息时**才长出来(2026-08-12 定稿:空对话拉开只能看到一句引导语)。
  //    没有它时 `.click()` 会安静地等满 30 秒,然后抛一句只说"locator 超时"的话 —— 而
  //    section 是并行跑的,一处抛异常**整轮就没有结果了**(2026-08-12 实测:170 条跑完了、
  //    一个总数都没打出来)。所以这里自己先看一眼,把 30 秒的哑等换成一句说得出下一步的话。
  if (!(await page.locator('.butler-drawer__grip').count())) {
    throw new Error('抽屉里没有抓手 —— 空对话不长它。先 pushAgentEvent 推一条消息,再拉开。')
  }
  await page.locator('.butler-drawer__grip').click()
  await page.waitForSelector('.butler-drawer.is-chat', { timeout: 5_000 })
  // ⚠️ 这里原本是 `sleep(320)`,注释写着「.26s 的开合过渡」—— 那个数 2026-08-12 起就不对了
  //    (卡的高度由一条 .55s 的 WAAPI 动画驱动)。所有调用点都在动画走完之前就往下跑,
  //    目前没炸只是因为它们后面量的东西恰好不受看板高度影响。见 settleAnimations 的说明。
  await settleAnimations(page, '.butler-drawer')
}
/** 收回看板态。已经收着就是 no-op。签名理由同 `expandButlerChat`。 */
export async function collapseButlerChat(app) {
  const page = await butlerPage(app)
  if (!(await page.locator('.butler-drawer.is-chat').count())) return
  await page.locator('.butler-drawer__sheetbar').click()
  await page.waitForSelector('.butler-drawer.is-open:not(.is-chat)', { timeout: 5_000 })
  await settleAnimations(page, '.butler-drawer')
}

/**
 * 打开设置并切到某个分类(按可见文本)。
 *
 * ⚠️ 这里的 15s **不是**"设置页要开 15 秒",而是等待上限:成功路径下它一毫秒都不多花
 * (waitForSelector 一命中就返回)。原先写的 5s 在**四路并发段**里是薄冰 —— 那时机器上同时
 * 有四五个 Electron 在冷启动,一次 React 首帧被挤到 5s 开外就是一条"莫名其妙红了"的抖动,
 * 而它测的根本不是设置页的速度。想量开页速度得用专门的计时探针,不是靠一个入口函数的超时兜。
 */
export async function openSettings(page, catName) {
  await page.locator('[aria-label="设置"]').click()
  await page.waitForSelector('.settings__navitem', { timeout: 15_000 })
  if (catName) {
    // 先认整名,没有再退回子串:插件页按插件名占页之后「飞书」和「飞书项目」同在左栏、先后看登记顺序,
    // 只认子串会点进另一页;「插件」这种老写法(页名现在是「插件管理」)靠退回子串照样认。
    const items = page.locator('.settings__navitem')
    const exact = items.filter({ hasText: new RegExp(`^\\s*${catName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`) })
    await ((await exact.count()) > 0 ? exact : items.filter({ hasText: catName })).first().click()
  }
}

/**
 * 设置 → 插件管理的 ⋯ 菜单点一项(12-21 方案 B 起「从目录安装 / 从 .tgz 安装 / 添加本地开发目录 /
 * 插件源 / 刷新市场列表 / 重启插件进程」都收在这里,不再是页面上的按钮)。
 * `item` = 菜单项的 data-plugins-menu:'dir' | 'archive' | 'dev' | 'sources' | 'refresh' | 'restart'。
 * 详情页 / 插件源子页上没有 ⋯,先点「‹ 全部插件」回列表。
 */
export async function pluginsMenu(page, item) {
  const back = page.locator('[data-plugins-back]')
  if (await back.count()) await back.first().click()
  await page.locator('[data-plugins-more]').click()
  await page.locator(`[data-plugins-menu="${item}"]`).click()
}

/**
 * 点一块面板的开关 —— 2026-11-04 起四颗开关**不在标题栏上了**,收进了标题栏那颗「布局」
 * 按钮(`.layoutpick__btn`)的浮层里(App.tsx 的 LayoutPicker)。在那之前几十支探针都直接写
 *     await page.locator('[aria-label="展开预览"]').click()
 * 现在统一走这里:开浮层 → 点那一行 → 把浮层关回去。
 *
 * `label` 沿用开关还在标题栏时的可访问名(浮层里那四行原样保留了它们):
 * '项目工具条' / '底部终端' / '对话历史' / '展开预览' / '收起预览'。右侧那颗的名字随状态变,
 * 所以「展开预览」在右侧已经开着时找不到 —— 和改之前一样,那就是调用方把状态搞错了。
 *
 * ⚠️ 点完**必须把浮层关掉**:它开着的时候右侧那块原生预览是让位(隐藏)的
 *    (use-dismiss 的 coversPreview),留着它等于把被测的预览藏起来。关法是再点一次按钮,
 *    不按 Esc —— Esc 会先过一遍全局的取消栈,别的浮层/草稿纸可能先把它吃掉。
 *    调用前浮层若已经开着(调用方自己打开的),就原样留着,不替它关。
 */
export async function clickPanelToggle(page, label, { timeout } = {}) {
  const btn = page.locator('.titlebar .layoutpick__btn')
  const menu = page.locator('.layoutpick__menu')
  const wasOpen = (await menu.count()) > 0
  if (!wasOpen) {
    await btn.click({ timeout })
    await menu.waitFor({ timeout: 5_000 })
  }
  await menu.locator(`[aria-label="${label}"]`).click({ timeout })
  if (!wasOpen) {
    await btn.click()
    await menu.waitFor({ state: 'detached', timeout: 5_000 })
  }
}

/**
 * 某块面板此刻开没开 —— 读「布局」按钮上的 `data-panel-<id>`,不用为此打开浮层
 * (理由同上:浮层一开预览就让位,读个状态不该扰动现场)。
 * id 是 shared/panels.ts 的 PanelId:'toolbar' | 'terminal' | 'history' | 'right'。
 */
export async function panelOpen(page, id) {
  return (await page.locator('.titlebar .layoutpick__btn').getAttribute(`data-panel-${id}`)) === '1'
}

/**
 * 把右面板切到一个「预览」标签上(没有就先造一个),并等工具条出来。
 *
 * ⚠️ 2026-08-18(c10fccf「预览走'抓到端口才开 tab'」)之后,**预览标签不再默认存在**。
 * 在那之前 rightStrip 里恒有一格「预览」,于是四支探针都直接写
 *     await page.locator('.pane--preview .tabbar .tab[title^="预览"]').click()
 * 改完这句就是死等 30 秒然后抛 TimeoutError —— 而这四支当时一支都不在 `e2e:all` 里,
 * 所以那次改动没收到任何反馈,红了两个多月没人看见。
 *
 * 现在预览标签有三个来源:pty 抓到监听端口、AI 写完 html 自动开、以及标签条末尾那颗
 * `+`(`.tab__new`,`addSiteTab`)。探针要的是"有一格空预览可以往里载东西",所以走第三条。
 * 已经有一格(前两条路开出来的)就直接点它,别再造第二格 —— auto-preview 那支会数标签个数。
 */
export async function openPreviewTab(page) {
  const tabs = page.locator('.pane--preview .tabbar .tab[title^="预览"]')
  if ((await tabs.count()) === 0) {
    await page.locator('.pane--preview .tab__new').click()
    await page.waitForSelector('.pane--preview .tabbar .tab[title^="预览"]', { timeout: 10_000 })
  }
  await tabs.first().click()
  await page.waitForSelector('.preview-site__toolbar', { timeout: 15_000 })
}

/**
 * 关掉当前开着的浮层。**2026-09-20 之前这里只是「按一下 Escape、睡 200ms」** —— 不检查
 * 浮层真的关没关。200ms 不够时,下一个调用点会在还没关掉的浮层上接着摸,自己判绿,
 * 把红甩给**下一条**无关的检查(完整因果链见 设计文档;`4b` 那次
 * 只在一个调用点手打了 `waitFor detached` 止血,这里是补全)。
 *
 * 按 Esc **之前**先看这一刻已知的浮层根选择器里哪几个真的匹配上了元素,按完之后只等
 * 那几个变成"不匹配"——不要求元素真的从 DOM 里卸载:`.butler-drawer` 这种常驻面板是靠
 * 摘掉 `.is-open` 类隐藏的,`waitForSelector(..., {state:'detached'})` 对复合类选择器
 * 一样管用(选择器不再命中任何元素就算数),这个仓库自己在 `offline.mjs` 的 `BR2` 用例里
 * 已经这么用过一次。
 *
 * ⚠️ `KNOWN_OVERLAY_SELECTORS` 只收「现在真的有 `closeOverlay()` 调用点在关」的那几种
 * (`.perm-overlay` 那批模态、秘书抽屉)——不是这个仓库所有浮层的穷举(草稿纸/待办/magit/
 * which-key/minibuffer 都不在里面)。哪天有新的浮层类型开始用这个函数关,先把它的根选择器
 * 加进这张表,别指望这个函数自己会认出没见过的浮层——没在表里的浮层,这个函数的行为退回成
 * "按一下就返回",和改之前一模一样。
 *
 * ⚠️ 秘书抽屉那一项 2026-10-01 起不写 `.butler-drawer.is-open` 了——那个类现在活在秘书
 * 自己的 `WebContentsView` 里,这个函数接的 `page` 是主窗口的,查不到(见 `butlerPage()`
 * 头注)。改用 `html[data-butler-state="open"]`:这个属性是主窗口自己的 `App.tsx` 写在
 * `document.documentElement` 上的(同一个 `butlerShown` 状态驱动,和 `.is-open` 类严格
 * 同步翻转),不需要 `closeOverlay()` 额外接一个 `app` 参数去找秘书的 page。
 */
const KNOWN_OVERLAY_SELECTORS = ['.perm-overlay', 'html[data-butler-state="open"]']

export async function closeOverlay(page, { timeout = 5_000 } = {}) {
  const present = []
  for (const sel of KNOWN_OVERLAY_SELECTORS) {
    if ((await page.locator(sel).count()) > 0) present.push(sel)
  }
  await page.keyboard.press('Escape')
  await Promise.all(present.map((sel) => page.waitForSelector(sel, { state: 'detached', timeout })))
}

/**
 * 把这份仓库里**每一套**插件皮的 CSS 都挂进 `page` 这份文档(各一个 `<style data-e2e-skin-css>`),
 * 回实际挂上的皮 id(selena 在前)。给「同一个页面里逐皮改 `data-skin` 量 computed style」的探针用。
 *
 * 为什么要它:插件皮的 CSS 只注入**当前生效的那一套**(skins/inject.ts)。只改属性的话,其余几套
 * 量到的是 Selena 的样式 —— 照样有数、照样绿,量的却不是那套皮。加载闸 G1 保证每套皮的规则都限定在
 * `:root[data-skin='<id>']` 下,所以全挂上互不干扰,和皮还在核心 bundle 里时的条件一样。
 * 仓库里声明了、目录里却取不到 CSS 的(插件被种子关了、没过加载闸)直接抛,不静默少量一套。
 */
export async function mountAllSkinCss(page) {
  const { repoSkins } = await import('./seeds.mjs')
  const want = repoSkins().filter((id) => id !== 'selena')
  const got = await page.evaluate(async (ids) => {
    const out = []
    for (const id of ids) {
      const css = await window.api.skins.css(id)
      if (!css) continue
      document.head.querySelector(`style[data-e2e-skin-css="${id}"]`)?.remove()
      const el = document.createElement('style')
      el.dataset.e2eSkinCss = id
      el.textContent = css
      document.head.appendChild(el)
      out.push(id)
    }
    return out
  }, want)
  const missing = want.filter((id) => !got.includes(id))
  if (missing.length) throw new Error(`mountAllSkinCss:这几套皮取不到 CSS(插件被种子关了 / 没过加载闸?):${missing.join(', ')}`)
  return ['selena', ...got]
}

export async function shot(page, name) {
  mkdirSync(SHOT_DIR, { recursive: true })
  await page.screenshot({ path: join(SHOT_DIR, `${name}.png`) })
}

// ── 采点比色 ────────────────────────────────────────────────────────────────
//
// 由来(2026-08-27):手测 5.1「点开带 <link>/<img> 的 html ⇒ 图和样式都出来」一直挂在
// 人眼那一档,理由是那个 iframe 跨源、读不到 DOM。**跨源管不到像素** —— 截图走的是合成器,
// 和同源策略是两条路。于是判据换成:让靶子的**颜色只能来自被测的那一跳**(背景色只写在外链
// css 里、图是一块纯色),截图之后按坐标采点比色。没取到 css 就是白的,没取到图就是碎图,
// 两种失败在像素上都和成功差得很远。
//
// 为什么自己解 PNG:仓库里没有图像依赖,也不该为一条断言引一个。解码器只覆盖 Chromium
// 截图会产出的那一档(8bit、非隔行),遇到别的格式**明确抛**,不猜。

/** 解 PNG(只认 8bit、非隔行;颜色类型 2=RGB / 6=RGBA / 0=灰 / 4=灰+A)。 */
export function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG')
  let p = 8
  let ihdr = null
  const idat = []
  while (p < buf.length) {
    const len = buf.readUInt32BE(p)
    const type = buf.toString('latin1', p + 4, p + 8)
    const d = buf.subarray(p + 8, p + 8 + len)
    if (type === 'IHDR') {
      ihdr = {
        w: d.readUInt32BE(0),
        h: d.readUInt32BE(4),
        depth: d[8],
        color: d[9],
        interlace: d[12]
      }
    } else if (type === 'IDAT') idat.push(d)
    else if (type === 'IEND') break
    p += 12 + len
  }
  if (!ihdr) throw new Error('PNG 缺 IHDR')
  if (ihdr.depth !== 8) throw new Error(`只解 8bit 的 PNG(这张是 ${ihdr.depth}bit)`)
  if (ihdr.interlace !== 0) throw new Error('隔行 PNG 不解')
  const CH = { 0: 1, 2: 3, 4: 2, 6: 4 }[ihdr.color]
  if (!CH) throw new Error(`不认识的颜色类型 ${ihdr.color}`)

  const raw = inflateSync(Buffer.concat(idat))
  const stride = ihdr.w * CH
  const out = Buffer.alloc(stride * ihdr.h)
  // 逐行反滤波。PNG 的五种 filter 都要实现 —— 只做 0 号的话遇到别的行会静默画出噪声,
  // 而噪声在"比色"这种判据下会变成看不懂的假红。
  for (let y = 0; y < ihdr.h; y++) {
    const ft = raw[y * (stride + 1)]
    const line = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride)
    const cur = out.subarray(y * stride, (y + 1) * stride)
    const prev = y ? out.subarray((y - 1) * stride, y * stride) : null
    for (let i = 0; i < stride; i++) {
      const a = i >= CH ? cur[i - CH] : 0
      const b = prev ? prev[i] : 0
      const c = prev && i >= CH ? prev[i - CH] : 0
      let v = line[i]
      if (ft === 1) v += a
      else if (ft === 2) v += b
      else if (ft === 3) v += (a + b) >> 1
      else if (ft === 4) {
        const pa = Math.abs(b - c),
          pb = Math.abs(a - c),
          pc = Math.abs(a + b - 2 * c)
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      } else if (ft !== 0) throw new Error(`第 ${y} 行的 filter 是 ${ft},不认识`)
      cur[i] = v & 0xff
    }
  }
  return {
    width: ihdr.w,
    height: ihdr.h,
    /** 取一个像素,回 [r,g,b,a]。灰度会展开成三个相同分量。 */
    px(x, y) {
      const o = y * stride + x * CH
      if (ihdr.color === 0) return [out[o], out[o], out[o], 255]
      if (ihdr.color === 4) return [out[o], out[o], out[o], out[o + 1]]
      if (ihdr.color === 2) return [out[o], out[o + 1], out[o + 2], 255]
      return [out[o], out[o + 1], out[o + 2], out[o + 3]]
    }
  }
}

/**
 * 截一个元素、按**CSS 像素**坐标采样(自动折算 devicePixelRatio)。
 *
 * `points` = `{ 名字: [x, y] }`。回 `{ 名字: {rgb, hex, nearest, dist} }`。
 *
 * `palette` 给的是"这一点可能长成的几种样子"(要验的颜色 + 几种失败态,比如白=没取到样式、
 * 黑=什么都没画)。判据用**最近邻**而不是"和目标差多少":mac 上截图会经过显示器色域
 * (P3)的转换,饱和色偏个二三十很正常,写死容差会假红;而"离目标比离白/黑都近"这件事
 * 在真出问题时(白屏、碎图)一定不成立。`dist` 一并回给调用方打印,便于事后判断偏了多少。
 */
export async function sampleColors(locator, points, palette) {
  const box = await locator.boundingBox()
  if (!box) throw new Error('这个元素没有 boundingBox(没上屏?)')
  const img = decodePng(await locator.screenshot())
  const sx = img.width / box.width
  const sy = img.height / box.height
  const hex = ([r, g, b]) => '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')
  const parse = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16))
  const out = {}
  for (const [name, [x, y]] of Object.entries(points)) {
    const px = Math.min(img.width - 1, Math.round(x * sx))
    const py = Math.min(img.height - 1, Math.round(y * sy))
    const rgb = img.px(px, py)
    let nearest = null
    let dist = Infinity
    for (const [k, v] of Object.entries(palette)) {
      const t = parse(v)
      const d = Math.hypot(rgb[0] - t[0], rgb[1] - t[1], rgb[2] - t[2])
      if (d < dist) {
        dist = d
        nearest = k
      }
    }
    out[name] = { rgb, hex: hex(rgb), nearest, dist: Math.round(dist), at: [px, py] }
  }
  return out
}

/**
 * 给 `launchApp({ chromeArgs })`:在 Linux 上也按 Mac 的规矩拉选区 —— 选着一段再走到行首 / 行尾只往外撑、
 * 按行走不越过锚点。不带它,只在 Mac 上才有的选区毛病在 Linux 上一直是绿的。
 */
export const MAC_SELECTION = ['--blink-settings=editingBehaviorType=0']
/** 到文首 / 文末。mac 上的 Monaco 不认 Control+Home / Control+End,按了光标不动、也不报错。 */
export const [DOC_TOP, DOC_END] = process.platform === 'darwin' ? ['Meta+ArrowUp', 'Meta+ArrowDown'] : ['Control+Home', 'Control+End']
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 等事件流安静下来(quiescence)。
 *
 * 为什么需要:改秘书权限档会**异步拆掉在跑的会话**,拆除时 `finally` 补一条 `busy:false` ——
 * 它可能晚于紧接着新发出的那一轮的 `busy:true` 到达,于是"等回合结束"被这条陈旧事件骗到。
 * 在改档之后、发下一轮之前先 settle 一下,把这些尾巴收干净。
 */
export async function settle(page, quietMs = 1500, { timeout = 15_000 } = {}) {
  const t0 = Date.now()
  let last = -1
  let lastChange = Date.now()
  for (;;) {
    const n = (await page.evaluate(() => window.__evs.length)) ?? 0
    if (n !== last) {
      last = n
      lastChange = Date.now()
    } else if (Date.now() - lastChange >= quietMs) {
      return
    }
    if (Date.now() - t0 > timeout) return
    await sleep(200)
  }
}

/** 轮询等一个条件成立(比死等更稳,也比 waitForSelector 通用)。 */
export async function until(fn, { timeout = 10_000, interval = 250, label = 'condition' } = {}) {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > timeout) throw new Error(`等超时(${timeout}ms):${label}`)
    await sleep(interval)
  }
}

// ── 极简跑测器(刻意不引 @playwright/test:只为了 test/expect 拉一个框架不值) ──────

const results = []
let currentGroup = ''
/** 整套的墙钟起点(模块被 import 的那一刻 ≈ 进程起点)。 */
const suiteT0 = Date.now()

/**
 * 只跑一部分(`--group <子串>` / `--grep <正则>`,见 offline.mjs 顶部的解析)。
 *
 * ⚠️ **它跳过的是断言,不是实例启动** —— 独立块的 `launchApp` 写在 `group()` 外面的裸块里,
 * 这一层够不着。所以过滤后省下的是"断言合计"那一半(实测 108s / 147s),冷启动那 47s 照付。
 * 想连启动一起省,得先把每个独立块抽成函数 —— 那正是分片并行要做的事,到那时这里自然升级。
 * 在此之前别把 `--group` 当成"只花 3 秒" —— 它是把 147s 变成 50s 左右,不是变成 5s。
 */
let filter = null

/**
 * 前 9 组**共用主实例、且带状态**(2 组改权限名单、3 组改秘书权限档、6 组开抽屉切标签页),
 * 单独跑中间任何一组,起始状态都和全量跑时不同 —— 假失败还算好的,假绿更麻烦。
 * 所以选中链里任何一组 = 整条链一起跑。用**前缀**匹配(组名后半截常改,编号不改)。
 */
const MAIN_CHAIN = ['0 组', '1 组', '2 组', '3 组', '5 组', '6 组', '补充 · 触发扫飞书', '7 组', '重启后仍在']

const inMainChain = (name) => MAIN_CHAIN.some((p) => name.startsWith(p))

/** `spec` = { group?: string(子串), grep?: string(正则,配 id) }。null = 全跑。 */
export function setFilter(spec) {
  if (!spec || (!spec.group && !spec.grep)) return
  filter = { group: spec.group ?? null, grep: spec.grep ? new RegExp(spec.grep) : null }
  // 目标落在主链里 ⇒ 整条链都得跑,否则测的是另一个起始状态。
  filter.wholeChain = Boolean(filter.group && inMainChain(filter.group))
  const what = [filter.group && `组含「${filter.group}」`, filter.grep && `id 配 /${filter.grep.source}/`]
    .filter(Boolean)
    .join(' 且 ')
  console.log(`\x1b[33m⚑ 只跑:${what}\x1b[0m`)
  if (filter.wholeChain)
    console.log(
      '\x1b[33m  (这一组在主实例链上 —— 前面几组会连带跑完:它们共用一个实例且改过设置,' +
        '跳过就等于换了个起始状态)\x1b[0m'
    )
}

/** 这一条要不要真跑。 */
function selected(id) {
  if (!filter) return true
  const g = sink()?.group ?? currentGroup
  if (filter.wholeChain && inMainChain(g)) return true
  if (filter.group && !g.includes(filter.group)) return false
  if (filter.grep && !filter.grep.test(String(id))) return false
  return true
}

export function group(name) {
  // 在并发段里就记到本段的上下文(一个段内可以有好几个 group,比如多项目那块有三个);
  // 段外照旧走全局 —— 主链那些还没搬过来的因此一行都不用改。
  const ctx = sink()
  if (ctx) {
    ctx.group = name
    ctx.lines.push(`\n\x1b[1m${name}\x1b[0m`)
    return
  }
  currentGroup = name
  console.log(`\n\x1b[1m${name}\x1b[0m`)
}

// ── 可并发的独立段 ────────────────────────────────────────────────────────────
//
// 冷启动是整套剩下的最大一笔(26 次 46.9s / 总 110.8s)。这些段各自起实例、各自收尾,彼此
// 没有顺序依赖 —— 天然能并发。三个障碍各自的解法:
//   ① `currentGroup` 是模块级全局,并发时会互相覆盖(断言记到别人组里)⇒ 用 AsyncLocalStorage
//      给每段一份自己的上下文;`check()` 优先读它,读不到才回退全局(主链那些还没 section 化
//      的照旧工作,所以这是个**增量**改造,不必一次改完 2400 行)。
//   ② 输出会交错成一团乱麻 ⇒ 每段把自己的行攒起来,段结束时一次性吐出。
//   ③ profile 互删 —— **这条本来就不存在**:cleanup.mjs 的 `sweepStale` 早有 `freshMs`
//      10 分钟闸(注释写明就是防"两轮 e2e 撞在一起"),而 `armCleanup` 一个进程只扫一次。
//
// ⚠️ 像素/逐帧那几组**不要**放进并发:它们量的正是渲染时序和物理像素,CPU 一争抢就 flaky。
import { AsyncLocalStorage } from 'async_hooks'
const als = new AsyncLocalStorage()

/**
 * 一个独立段:自己起实例、自己收尾,可以和别的段同时跑。
 *
 * `label` 只是这段的兜底组名与调度时的可读标识 —— **组名照旧由段内的 `group()` 打**,
 * 所以把一个现成的块搬进来时,块里那些 `group()` 一行都不用动。
 */
export async function section(label, fn) {
  const ctx = { group: label, lines: [] }
  try {
    return await als.run(ctx, fn)
  } finally {
    if (ctx.lines.length) console.log(ctx.lines.join('\n'))
  }
}

/** 并发跑若干段,最多同时 `concurrency` 个。返回值顺序与传入一致。 */
export async function parallelSections(thunks, { concurrency = 4 } = {}) {
  const out = new Array(thunks.length)
  let next = 0
  const worker = async () => {
    for (;;) {
      const i = next++
      if (i >= thunks.length) return
      out[i] = await thunks[i]()
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, thunks.length) }, worker))
  return out
}

/** 这一条记到哪个组、往哪儿打印 —— 在段里就走段自己的,否则走全局(主链)。 */
const sink = () => als.getStore()
const emitLine = (line) => {
  const ctx = sink()
  if (ctx) ctx.lines.push(line)
  else console.log(line)
}

/** 一条验收项。`id` 用 设计文档 §5 的编号,好和人工清单对齐。 */
export async function check(id, name, fn) {
  const group = sink()?.group ?? currentGroup
  if (!selected(id)) {
    results.push({ id, name, group, ok: true, filtered: true, ms: 0 })
    return
  }
  const t0 = Date.now()
  try {
    await fn()
    const ms = Date.now() - t0
    results.push({ id, name, group, ok: true, ms })
    emitLine(`  \x1b[32m✓\x1b[0m [${id}] ${name} \x1b[2m${ms}ms\x1b[0m`)
  } catch (err) {
    const ms = Date.now() - t0
    const msg = err instanceof Error ? err.message : String(err)
    results.push({ id, name, group, ok: false, ms, msg })
    emitLine(`  \x1b[31m✗\x1b[0m [${id}] ${name}\n      \x1b[31m${msg}\x1b[0m`)
  }
}

/**
 * 「整支只在 macOS 上跑」—— **在 `launchApp` 之前**调,不满足就打一行黄字、`exit 0`。
 *
 * 这是 2026-08-31 把 e2e 搬进 colima VM(Linux + Xvfb)之后需要的东西:大部分探针在 VM 里
 * 原样就绿,但有一小撮**本质上**验的是 macOS 那一份现实,搬不动也不该搬。目前两类:
 *
 *   ① **真实 UI 字体** —— `styles.css` 的 body 栈是
 *      `-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', …`,Linux 上**一支都没有**,
 *      整条塌到 DejaVu Sans(中文再逐字回退 Noto CJK)。实测差:拉丁宽 −3.1%、数字宽 −11%、
 *      `line-height: normal` 18→19。于是"这条标签条在 820px 下装不装得下"这类判据在 VM 里
 *      量的是另一支字体的答案 —— 绿了也不算数。
 *      ⚠️ 别拿"给 e2e 注入一份统一字体"去糊:那样断言就不再回答"用户那台机器上会不会溢出"。
 *      (`--font-mono-cjk` 那一族不在此列 —— Sarasa 两边都装了,实测 advance 逐字相等;
 *       裸 `ui-monospace,…,Menlo,monospace` 也不在 —— mac 落 Menlo / Linux 落 DejaVu Sans Mono,
 *       两者同出 Bitstream Vera,`hmtx` 一模一样,实测 13px 下 `M` 都是 7.828125。)
 *
 *   ② **macOS 键位** —— `shared/store.ts` 的 defaultKeybindings 按平台分叉:前缀键在
 *      darwin 是 `alt+m`、别处是 `ctrl+m`;`run-command` 在别处**根本没有默认键**(空串)。
 *      写死 ⌥M / ⌥X 的探针在 Linux 上会整支红在"对照组"那一条上,看着像应用坏了。
 *
 * `exit 0` 是刻意的:`e2e:all` 是一串 `&&`,跳过不能把链子掐断。
 */
export function macOnly(why) {
  if (process.platform === 'darwin') return
  console.log(
    `\x1b[33m∘ 整支跳过:只在 macOS 上跑(当前 ${process.platform})\x1b[0m\n  \x1b[2m${why}\x1b[0m`
  )
  process.exit(0)
}

/** 跳过一条(不算失败):live 里"模型自己就没去试"这类无法强求的情况。 */
export function skip(id, name, reason) {
  const group = sink()?.group ?? currentGroup
  results.push({ id, name, group, ok: true, skipped: true, ms: 0, msg: reason })
  emitLine(`  \x1b[33m∘\x1b[0m [${id}] ${name} \x1b[2m(跳过:${reason})\x1b[0m`)
}

/**
 * 打印结果,并**把红传给退出码**。返回值仍是「全绿吗」,老调用方(`process.exit(report() ? 0 : 1)`)
 * 一个字都不用改。
 *
 * ⚠️ `process.exitCode` 这一句是 2026-08-18 补的,补的是一个漏了很久的洞:全仓 36 支探针
 *    (icons / errboundary / invisible / toolbar / git-panel / usage-detail / tabnum ……)调完
 *    `report()` 就结束了,**从不 `process.exit`** —— 于是它们的退出码恒为 0。后果是
 *    `e2e:all` 里那一长串 `&&` 对这 36 支**完全无效**:断言全红照样一路串下去、最后整条命令
 *    还报成功。查这件事的当天就撞到活证:invisible-probe 的 IV6 当时正红着,而 `npm run e2e:all`
 *    从没因此失败过。
 *
 *    修在这儿而不是去 36 个文件各补一行 `process.exit(...)`,理由和铁律 4/5/6 同源:**做成机制**,
 *    以后新写的探针不必记得这条纪律。用 `exitCode` 而不是 `exit()` 是因为好几支在 `report()`
 *    之后还有收尾(`app.close()`、打印统计),立刻 exit 会把它们砍掉。
 */
export function report() {
  reported = true
  // 被过滤掉的**不算通过** —— 混进分母里,`--group` 跑一次就会显示"116/116 通过",
  // 而其中一百多条根本没执行。那种数字比没有数字更坏。
  const filtered = results.filter((r) => r.filtered)
  const ran = results.filter((r) => !r.filtered)
  const bad = ran.filter((r) => !r.ok)
  const skipped = ran.filter((r) => r.skipped)
  const total = ran.length
  console.log(
    `\n\x1b[1m结果:${total - bad.length - skipped.length}/${total} 通过\x1b[0m` +
      (skipped.length ? `,${skipped.length} 跳过` : '') +
      (filtered.length ? `\x1b[33m,${filtered.length} 条被 --group/--grep 滤掉(没跑)\x1b[0m` : '')
  )
  if (bad.length) {
    console.log('\n未通过:')
    for (const b of bad) console.log(`  [${b.id}] ${b.name}\n      ${b.msg}`)
  }
  timing()
  // 只置不清:一支探针里 report() 可能被调好几次(magit / whichkey / emacs-keys 都是分段报),
  // 前一段红了不能被后一段的绿抹掉。
  if (bad.length) process.exitCode = 1
  return bad.length === 0
}

/**
 * 钱花在哪。**优化这套件之前先看这一段** —— 2026-08-02 那次优化就是先凭结构猜"贵在冷启动",
 * 量完才发现同一量级的另一半在**等应用内部的定时器**(注意力 30s / 看门狗 20s / 到期扫描 45s),
 * 而那几秒全集中在三条用例里。靠读代码是排不出这个序的。
 *
 * 三个数分别对应三种优化手段:单条耗时 → 该条自己等太久;启动合计 → 该分片并行;
 * 断言合计与总墙钟的差 → 花在了套件之外(build、清理、进程退出)。
 */
function timing() {
  const secs = (ms) => `${(ms / 1000).toFixed(1)}s`
  const wall = Date.now() - suiteT0
  const checksMs = results.reduce((s, r) => s + r.ms, 0)
  const launchMs = launches.reduce((s, l) => s + l.ms, 0)

  console.log(
    `\n\x1b[1m耗时\x1b[0m 总墙钟 ${secs(wall)} · 断言合计 ${secs(checksMs)} · ` +
      `冷启动 ${launches.length} 次合计 ${secs(launchMs)}(均 ${Math.round(launchMs / (launches.length || 1))}ms)` +
      (process.env.SELENA_E2E_REAL_CLOCK === '1' ? ' · \x1b[33m真实时钟档\x1b[0m' : ' · 加速时钟档')
  )

  const top = [...results].filter((r) => !r.filtered).sort((a, b) => b.ms - a.ms).slice(0, 12)
  if (!top.length) return
  const width = Math.max(...top.map((r) => r.ms), 1)
  console.log('\n\x1b[2m最贵的 12 条:\x1b[0m')
  for (const r of top) {
    const bar = '█'.repeat(Math.max(1, Math.round((r.ms / width) * 24)))
    console.log(`  \x1b[2m${String(r.ms).padStart(6)}ms\x1b[0m ${bar} [${r.id}] ${r.name.slice(0, 42)}`)
  }
}

// ── 断言 ──────────────────────────────────────────────────────────────────────

export function eq(actual, expected, what = '值') {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) throw new Error(`${what}:期望 ${e},实际 ${a}`)
}
export function ok(cond, what = '条件') {
  if (!cond) throw new Error(`${what}:不成立`)
}
export function has(str, sub, what = '文本') {
  if (typeof str !== 'string' || !str.includes(sub)) throw new Error(`${what}:期望包含「${sub}」,实际「${String(str).slice(0, 300)}」`)
}
export function lacks(str, sub, what = '文本') {
  if (typeof str === 'string' && str.includes(sub)) throw new Error(`${what}:不该包含「${sub}」`)
}
