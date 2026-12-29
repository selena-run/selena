// 「工具条起一路服务 → 输出里嗅到监听地址 → 右边自己长出一格预览」的**整条**验收。
//
// 为什么非要真起 pty(现有三层测试各自缺的那一段):
//   · `src/main/dev-url.test.ts` 只验纯函数 —— 给它一段字符串,问它认不认得出地址;
//   · `offline.mjs` 的 RP2-RP4 用 harness 的 `pushRunUrl` **从主进程合成** `run:url`,
//     验的是渲染层对这个边沿的反应(开标签、切不切档)。合成的那一刻,前面半条链
//     (kind 判成不是 dev ⇒ 压根不 watchUrl ⇒ 永远没有这条事件)已经被跳过去了;
//   · `toolbar-probe.mjs` 真跑命令,但跑的是一次性命令,只看退出码和终端 tab。
//
// 于是这一段没有任何测试走过:`classify` 把名字判成 dev → `KIND_INFO.dev.longRunning`
// → `startCommand` 才带上 `watchUrl`(run-ipc.ts:127)→ `createUrlSniffer` 装在这一路
// pty 上(terminal.ts:244)→ 真输出被逐块喂进去 → `run:url` → 预览标签。**中间任何一环
// 改坏了,产品表现都是"服务起来了,预览死活不出现",而全套测试一片绿。**
// 2026-08-18 的覆盖分析把它排在窟窿第一位(设计文档 §9.3),这支就是来堵它的。
//
// 还有一条只有真 pty 才到得了的路:命令退出时把那格标签标成「服务已停」
// (App.tsx:4085,判据是 `termId` + `terminal:exit`)。合成事件永远走不到。
//
// PC7 验的是这条链**失手时**的逃生门(空预览里手打地址,2026-08-21 补的)。它和上面几条是
// 一对:嗅探是主路径,手打是它认不出来时唯一的出路 —— 而那次真机 bug 里,这条出路压根不存在。
//
// ── 端口 ──────────────────────────────────────────────────────────────────────
// 只有 `PORT` 真的 listen,而且**只听回环**。另外三个号只是被 echo 出来的字面量,不监听 ——
// 尤其 `PORT_WILDCARD` 那条打印的是 `0.0.0.0`:真去 listen("0.0.0.0") 会让 macOS 的应用
// 防火墙弹一个「是否允许接受传入连接」的系统框(ad-hoc 签名的进程不会被自动放行),那玩意
// 会抢焦点、还会让这支在没人看着的时候永远卡住。要验的是 `normalizeLocalUrl` 有没有在
// **pty 那一侧**生效,打印出来就够了。
//
// ⚠️ `run-all.mjs` 是从源码里 `^const PORT = (\d+)` 读端口做互斥的(只读第一个),所以
//    真监听的那个必须叫 `PORT` 并写在最前面。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/preview-chain-probe.mjs

import { existsSync, writeFileSync } from 'fs'
import { join } from 'path'
import { api, check, eq, group, has, lacks, launchApp, ok, report, sleep, until, clickPanelToggle, panelOpen } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

const PORT = 47421 // 唯一真 listen 的(回环)
const PORT_SECOND = 47431 // 同一路 pty 在 1.5 秒后又打印的第二条地址 —— 验「只抓第一条」
const PORT_WILDCARD = 47432 // 0.0.0.0 那条,验重写成 127.0.0.1
const PORT_BUILD = 47433 // 非长驻命令打印的地址 —— 不该被嗅

group('预览链路 · pty 嗅到端口 → 右边长出一格')

const P = projects()

// ── 夹具:一个假 dev server ───────────────────────────────────────────────────
// 写成文件而不是塞进 exec 一长串 `node -e "…"`:命令要过 `zsh -i -l -c`(terminal.ts:131),
// 引号和 `=>` 在那一层再转一手,出了问题极难分辨是"嗅探没工作"还是"shell 把命令拆散了"。
//
// 打印的行照 vite 的样子(前导空格 + `➜` + 多个空格),这正是 `LOCAL_URL_RE` 要在真实噪音
// 里认出来的形状。**行尾必须还有字符**(`console.log` 的换行就够)—— sniffer 对"命中紧贴块尾"
// 的一律不算数,那是防止端口被切在两块之间读成假端口的那道闸(dev-url.ts 的 ②)。
// 参数:`mode host port markPath [laterPort]`。
//
// ⚠️ **那些 `\x1b[…m` 是必须的,别"清理"掉。** 2026-08-21 真机上「点了预览、服务起来了、
//    右边一片空」的根因就在这儿:vite 的 colorUrl 把**端口号单独加粗**,真流过 pty 的是
//    `http://localhost:\x1b[1m4173\x1b[22m/` —— `:` 后面紧跟的是 ESC 而不是数字,整条 URL
//    失配。而这支探针当时喂的是**纯文本**(picocolors 只在 stdout 是 TTY 时上色,管道里
//    没色),于是从单测到 e2e 全绿、唯独真机不行。夹具照真机的字节来,这条路才算真被走过。
//    (剥色在 main/dev-url.ts 的 stripAnsi;那儿另有纯文本和切块的单测。)
//
// `markPath` 是**这一路把该打的地址全打完了**的信号 —— 打完最后一行才落盘,探针拿它当证据。
// 为什么不去读终端里的字:xterm 的 DOM 不是输出的可靠副本(只渲染可视区、还受渲染后端
// 影响),实测等 30 秒都等不到那一行,而同一时刻双变异版本早就跳过去了 —— 也就是说"读不到"
// 和"没打印"分不开,那样的证据不如没有。同「验输出读 replay 别读 xterm 的 DOM」。
const FIXTURE = `// e2e 夹具:假的 dev server。用法见 preview-chain-probe.mjs。
import { writeFileSync } from 'node:fs'
const [mode, host, port, mark, later] = process.argv.slice(2)
// 照 vite 7 的 colorUrl 上色:整条 cyan、**端口号再单独 bold**(见探针头注那段 ⚠️)。
const line = (h, p) => \`  \\x1b[32m➜\\x1b[39m  \\x1b[1mLocal\\x1b[22m:   \\x1b[36mhttp://\${h}:\\x1b[1m\${p}\\x1b[22m/\\x1b[39m\`
const done = () => { if (mark) writeFileSync(mark, 'printed') }
if (mode === 'listen') {
  const { createServer } = await import('node:http')
  // 把 path 回显出来 —— PC7 靠它区分「手打那格真载出来了」和「找到的其实是 PC2 那格」
  // (两格接的是同一个 host:port,只有 path 不同)。
  createServer((q, res) => res.end('SELENA-E2E ' + q.url)).listen(Number(port), host, () => {
    console.log(line(host, port))
    // 同一路 pty 后来又打印一条**别的**地址(dev server 重启时真会这样)。只认第一条。
    if (later) setTimeout(() => { console.log(line(host, later)); done() }, 1500)
    else done()
  })
} else {
  console.log(line(host, port))
  done()
  // 不退出 —— 长驻命令的按钮要停在「停止」态,后面那条才停得掉。
  setInterval(() => {}, 1 << 30)
}
`
writeFileSync(join(P.dirA, 'fake-dev.mjs'), FIXTURE)

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': {
      version: 1,
      tabs: [
        { id: 't1', title: '对话 1', model: '', effort: 'medium', mode: 'manual', projectId: 'pA', sessionId: null, log: [] }
      ],
      activeTabId: 't1',
    }
  }
})
const page = M.page
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

// 右侧面板默认收起,收起时整条标签栏都不渲染(RP 组踩过)。`openRunUrl` 刻意**不**替你展开
// 面板(那是你上一秒自己的选择),所以先手动展开,后面才看得见它开出来的那一格。
if (!(await panelOpen(page, 'right'))) await clickPanelToggle(page, '展开预览')
await page.waitForSelector('.pane--preview .tabbar .tab--code', { timeout: 10_000 })

// ── 选择器 ───────────────────────────────────────────────────────────────────
const siteTabs = () => page.locator('.pane--preview .tabbar .tab:not(.tab--code):not(.tab__new)')
const activeSite = () => page.locator('.pane--preview .tabbar .tab.is-active:not(.tab--code)')
const codeActive = () => page.locator('.pane--preview .tabbar .tab--code.is-active')
/** 预览工具条里那格名字。`● 在跑 host:port` / `○ 服务已停 …` / 纯地址。 */
const nameCell = () => page.locator('.preview-site__name')
const barBtn = (text) => page.locator('.projbar__btn', { hasText: text }).first()

// ── 加三条命令(走用户真走的那条 UI:浮层里的「添加」)───────────────────────
// 项目 A 里没有 Makefile / package.json ⇒ 发现结果为空,条上是空态那句话 + 一个「添加」链接;
// 加完第一条之后入口就变成右边的「全部 N」了。
const openPop = async () => {
  const entry = (await page.locator('.projbar__link').count()) > 0 ? page.locator('.projbar__link') : page.locator('.projbar__more')
  await entry.click()
  await page.waitForSelector('.runpop', { timeout: 5000 })
}
const customIds = () =>
  page.$$eval('.runpop__row[data-cmd-id^="custom:"]', (ns) => ns.map((n) => n.getAttribute('data-cmd-id')))
/**
 * 加一条,返回它在界面上的**真实** id 与 label。
 *
 * ⚠️ 按钮上写的不是你填的那个名字 —— 自己加的命令一样要过第 4 级词表合成(run-labels.ts),
 * 「dev 本地服务」出来是「开发 本地服务」。所以这里不按文字等,而是等"多出一条 `custom:` 行",
 * 再把那行的 label 读回来交给调用方定位按钮。第一版按填进去的名字等,超时 5 秒红在这儿。
 */
const addCommand = async (name, exec) => {
  await openPop()
  // ⚠️ 存量必须在**浮层打开之后**数:浮层一关整棵子树就没了,关着的时候数出来恒为 0,
  // 于是第二条起等的是"总数 == 1",而实际已经是 2 —— 永远等不到(第一版就红在这儿)。
  const before = new Set(await customIds())
  await page.locator('.runpop__add-open').click()
  const ins = page.locator('.runpop__add-in')
  await ins.nth(0).fill(name)
  await ins.nth(1).fill(exec)
  await page.locator('.runpop__add-ok').click()
  await page.waitForFunction(
    (n) => document.querySelectorAll('.runpop__row[data-cmd-id^="custom:"]').length === n,
    before.size + 1,
    { timeout: 5000 }
  )
  const id = (await customIds()).find((x) => !before.has(x))
  const label = await page.locator(`[data-cmd-id="${id}"] .runpop__label`).textContent()
  await page.keyboard.press('Escape')
  await sleep(150)
  return { id, label }
}

// 名字里的 `dev` / `build` 就是档位的全部依据(classify 只按词切名字,中文整段被切掉)。
/** 「地址已经打进 pty 了」的证据文件,两条负向断言(PC3 / PC5)各用一个。 */
const mark = (name) => join(P.dirA, `${name}-printed.txt`)
const SECOND_MARK = mark('second')
const BUILD_MARK = mark('build')
const DEV = await addCommand(
  'dev 本地服务',
  `node fake-dev.mjs listen 127.0.0.1 ${PORT} "${SECOND_MARK}" ${PORT_SECOND}`
)
const WILD = await addCommand('dev 通配地址', `node fake-dev.mjs print 0.0.0.0 ${PORT_WILDCARD} ""`)
const BUILD = await addCommand('build 打包', `node fake-dev.mjs print 127.0.0.1 ${PORT_BUILD} "${BUILD_MARK}"`)

await check('PC1', '★ 档位判对了才会去嗅端口 —— dev 是长驻、build 不是', async () => {
  const list = await api(page, () => window.api.run.list('pA'))
  const kindOf = (id) => list.find((c) => c.id === id)?.kind
  eq(kindOf(DEV.id), 'dev', `「${DEV.label}」的档`)
  eq(kindOf(WILD.id), 'dev', `「${WILD.label}」的档`)
  // 这一条是负向断言(PC5)的**前提**:build 不是长驻 ⇒ startCommand 不给它装 sniffer。
  eq(kindOf(BUILD.id), 'build', `「${BUILD.label}」的档`)
})

await check('PC2', '★ 真起一路 pty,输出里嗅到监听地址 → 现开一格预览并切过去', async () => {
  eq(await siteTabs().count(), 0, '起之前的预览标签数')
  await barBtn(DEV.label).click()
  // 交互 login shell(`zsh -i -l -c`)起来要读 ~/.zshrc,慢的机器上好几秒 —— 给足。
  await page.waitForSelector('.pane--preview .tabbar .tab.is-active:not(.tab--code)', { timeout: 40_000 })
  eq(await siteTabs().count(), 1, '开出来的预览标签数')
  eq(await codeActive().count(), 0, '代码 tab 让位了')
  // `● 在跑` 这半句只有**真 pty**给得出:判据是标签上的 termId 且没被标 stopped(App.tsx:3498)。
  has(await nameCell().innerText(), `● 在跑 127.0.0.1:${PORT}`, '预览工具条那格')
})

await check('PC3', '★ 同一路后来又打印一条地址 —— 不跟着跳(只认第一条)', async () => {
  // 「只认第一条」在源码里是**两道闸叠着**:`createUrlSniffer` 闭包里的 `done`(dev-url.ts:74)
  // 和 terminal.ts:260 的 `!term.url`。实测(2026-08-19 变异验证)单拆任何一道这条都还是绿的
  // —— 另一道兜住了;两道一起拆才红成「● 在跑 …:47431」。这条断言守的就是**合起来的行为**,
  // 不是某一道闸,别照着它去推断某一行代码有没有被测到。
  //
  // ⚠️ 先等证据,再判断。少了这一步,"夹具压根没打印第二条地址"和"打印了但没跟着跳"
  // 在结果上长得一模一样,而前者是恒绿(PC5 那条注释里同一个坑)。
  await until(() => existsSync(SECOND_MARK), { label: '夹具打完了第二条地址', timeout: 30_000 })
  eq(await siteTabs().count(), 1, '标签数(没被第二条地址再开一格)')
  has(await nameCell().innerText(), `127.0.0.1:${PORT}`, '仍然是第一条地址')
})

await check('PC4', '★ 打印 0.0.0.0 的服务,预览接的是 127.0.0.1(那道闸只认回环)', async () => {
  await barBtn(WILD.label).click()
  await page.waitForFunction(
    () => document.querySelectorAll('.pane--preview .tabbar .tab:not(.tab--code):not(.tab__new)').length === 2,
    { timeout: 40_000 }
  )
  // 新开的那格会被切过去(rightMode 只在你**显式**选过之后才锁,这里没选过)。
  has(await nameCell().innerText(), `127.0.0.1:${PORT_WILDCARD}`, '重写后的地址')
})

await check('PC5', '★ 非长驻命令打印同样的行 —— 一个字都不嗅(有证据:那一行确实进了 pty)', async () => {
  const before = await siteTabs().count()
  await barBtn(BUILD.label).click()
  // ⚠️ 负向断言必须先证明"它真的跑了、也真的把那一行打进了 pty",否则这条恒绿(RP4 的教训)。
  await until(() => existsSync(BUILD_MARK), { label: '★ build 那条确实打印了监听地址', timeout: 40_000 })
  await page.waitForFunction(
    (name) => [...document.querySelectorAll('.docktab')].some((n) => n.textContent.includes(name)),
    BUILD.label,
    { timeout: 20_000 }
  )
  // 地址已经进了 pty,再给"如果嗅了"一点时间露出来。
  await sleep(1500)
  eq(await siteTabs().count(), before, '预览标签数(没有多出来一格)')
})

// ⚠️ PC7 必须排在 PC6 **前面** —— PC6 会把 DEV 那路停掉,`PORT` 从那一刻起就没人听了,
//    而 PC7 要的正是「真载入成功」这个证据。
await check('PC7', '★ 嗅探失手时的逃生门:空预览里手打地址 → 那一页真的载进来了', async () => {
  // 这条守的是 2026-08-21 那次真机 bug 的**第二半**:自动嗅探认不出来的时候,界面上
  // 一个手动入口都没有(工具条只有「载入最新产物」,那是扫 html 文件,不是开地址)。
  // 逃生门自己坏掉是最糟的一种坏 —— 所以它也要有一条。
  const before = await siteTabs().count()
  await page.locator('.pane--preview .tab__new').click()
  await page.waitForFunction(
    (n) => document.querySelectorAll('.pane--preview .tabbar .tab:not(.tab--code):not(.tab__new)').length === n,
    before + 1,
    { timeout: 10_000 }
  )
  const input = page.locator('.preview__url-input')
  await input.waitFor({ timeout: 10_000 })

  // 先走一遍负向:非本机地址当场被拦,且**没有**因此开始导航。
  await input.fill('example.com')
  await page.locator('.preview__url button').click()
  await page.waitForFunction(
    () => (document.querySelector('.preview__hint')?.textContent ?? '').includes('只能填本机地址'),
    { timeout: 5000 }
  )
  eq(await input.count(), 1, '被拦下之后输入框还在(没当成载入成功)')

  // ⚠️ 刻意带上 `/manual` 这条 path,两个用处:
  //  ① PC2 那格接的是同一个 `host:port`(还活着)—— 不带 path 的话下面那段"去主进程找那个
  //     WebContentsView"会**找到它**,PC7 就成了一条恒绿;
  //  ② 顺手验了手打地址的 path 没被砍掉(`localhost:8080/app/` 砍成 `/` 就打开错的页面)。
  await input.fill(`127.0.0.1:${PORT}/manual`)
  await input.press('Enter')
  await page.waitForFunction(
    (p) => (document.querySelector('.preview-site__name')?.textContent ?? '').includes(`127.0.0.1:${p}/manual`),
    PORT,
    { timeout: 20_000 }
  )
  // 手打的那格**不**冒充「● 在跑」:它背后没有 termId,谁也停不掉它,说成在跑就是撒谎。
  lacks(await nameCell().innerText(), '● 在跑', '手打那格的状态点')
  eq(await page.locator('.preview__url-input').count(), 0, '空态占位(连输入框)让位给页面了')

  // ⚠️ 上面全是渲染层自己的乐观状态(loadedName 是提交那一刻就写进去的)—— 光看它,
  //    「地址填进去了」和「那一页真的载出来了」分不开。所以直接问主进程要那个
  //    WebContentsView 的正文:夹具的 http server 把 path 回显出来,`/manual` 才是它。
  const body = await until(
    async () =>
      await M.app.evaluate(async ({ webContents }, u) => {
        const wc = webContents.getAllWebContents().find((w) => w.getURL() === u)
        if (!wc || wc.isLoading()) return null
        try {
          return await wc.executeJavaScript('document.body.innerText')
        } catch {
          return null
        }
      }, `http://127.0.0.1:${PORT}/manual`),
    { label: '★ 预览视图里真载出了那一页', timeout: 20_000 }
  )
  has(body, 'SELENA-E2E /manual', '预览视图里的正文')
  ok(await page.locator('.heal').count() === 0, '没有弹「预览里的页面报错了」')
})

await check('PC6', '★ 命令停掉 → 那格标签自己变成「服务已停」', async () => {
  // 长驻命令的按钮跑起来之后是「停止…」,点它就是 run:stop → pty 死 → terminal:exit
  // → 渲染层按 termId 找到那格标签标上 stopped(App.tsx:4085)。整段只有真 pty 走得到。
  await page.locator('.pane--preview .tabbar .tab:not(.tab--code):not(.tab__new)').first().click()
  await page.waitForSelector('.preview-site__toolbar', { timeout: 10_000 })
  has(await nameCell().innerText(), '● 在跑', '停之前那格')
  await barBtn(`停止${DEV.label}`).click()
  await page.waitForFunction(
    () => (document.querySelector('.preview-site__name')?.textContent ?? '').includes('○ 服务已停'),
    { timeout: 30_000 }
  )
  has(await nameCell().innerText(), `127.0.0.1:${PORT}`, '停了之后地址还留着(那一页不擦)')
  ok(
    await page
      .locator('.pane--preview .tabbar .tab:not(.tab--code):not(.tab__new)')
      .first()
      .evaluate((el) => el.classList.contains('is-stopped')),
    '标签自己也带上了停了的样式'
  )
})

await M.app.close()
report()
