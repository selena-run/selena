// 手打地址框前面那颗 ▾(PortPicker)的专项验收 —— 在**真实应用**里。
//
// 背景(2026-09-23 用户原话):「预览页面目前只能加载新建的 html 文件,无法打开已经打开
// 的端口」。「载入最新产物」扫的是 html 文件(preview-htmlpick-probe.mjs 已经验过),
// 但工具条上跑起来的 dev server 只能靠自动嗅探(main/dev-url.ts)自己开一格 —— 嗅探
// 成功那一刻就自动开走了,用户没有一个"回头再挑一次已经在跑的端口"的入口。
//
// 这支验的是新加的那颗入口:手打地址框(`.preview__url`)前面的 ▾,数据源是
// `terminal.list(projectId)` 里带 `.url` 的那些条目,选中直接走 `openManualUrl` 那条闸
// (App.tsx 的 `PortPicker` + useRightPane.ts 的 `openManualUrl(pick)`)。
//
// 为什么非要真起 pty(不能只测 UI 组件本身):数据源是主进程那张 pty 表的真实回包,
// 单纯在渲染层里 mock `window.api.terminal.list` 测不出"嗅探真的把 url 记进了 main 那条
// 命令,`terminal.list` 真的能读回来"这一段——preview-chain-probe.mjs 已经验过嗅探本身,
// 这支接着验"嗅到之后,能不能从列表里再挑回来"。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/preview-portpicker-probe.mjs

import { writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { spawn } from 'child_process'
import { connect } from 'net'
import { api, check, eq, group, has, lacks, launchApp, report, shot, sleep, until, clickPanelToggle, panelOpen } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

const PORT = 48920 // 工具条那一路;PP7/PP8 用 +1(项目里)/+2(项目外对照)

group('预览 · 手打地址框前的端口选择器(PortPicker)')

const P = projects()

// ── 夹具:一个假 dev server(照 preview-chain-probe.mjs 的样子,ANSI 加粗端口号)。
const FIXTURE = `import { createServer } from 'node:http'
const [host, port] = process.argv.slice(2)
const line = (h, p) => \`  \\x1b[32m➜\\x1b[39m  \\x1b[1mLocal\\x1b[22m:   \\x1b[36mhttp://\${h}:\\x1b[1m\${p}\\x1b[22m/\\x1b[39m\`
createServer((q, res) => res.end('SELENA-E2E ' + q.url)).listen(Number(port), host, () => console.log(line(host, port)))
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

if (!(await panelOpen(page, 'right'))) await clickPanelToggle(page, '展开预览')
await page.waitForSelector('.pane--preview .tabbar .tab--code', { timeout: 10_000 })

const siteTabs = () => page.locator('.pane--preview .tabbar .tab:not(.tab--code):not(.tab--notes):not(.tab__new)')
const activeSiteClose = () => page.locator('.pane--preview .tabbar .tab.is-active:not(.tab--code):not(.tab--notes) .tab__close')
const nameCell = () => page.locator('.preview-site__name')
const barBtn = (text) => page.locator('.projbar__btn', { hasText: text }).first()
const portBtn = () => page.locator('.portpick__btn')
const portMenu = () => page.locator('.portpick__menu')
const portOpts = () => page.locator('.portpick__menu .picker__opt')

// ── 加一条 dev 命令(走用户真走的那条 UI:浮层里的「添加」)──────────────────
const openPop = async () => {
  const entry = (await page.locator('.projbar__link').count()) > 0 ? page.locator('.projbar__link') : page.locator('.projbar__more')
  await entry.click()
  await page.waitForSelector('.runpop', { timeout: 5000 })
}
const customIds = () =>
  page.$$eval('.runpop__row[data-cmd-id^="custom:"]', (ns) => ns.map((n) => n.getAttribute('data-cmd-id')))
const addCommand = async (name, exec) => {
  await openPop()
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

const DEV = await addCommand('dev 本地服务', `node fake-dev.mjs 127.0.0.1 ${PORT}`)

await check('PP1', '★ 起服务,嗅探自动开一格预览(前提:后面测的是"嗅到之后能不能再挑回来")', async () => {
  eq(await siteTabs().count(), 0, '起之前的预览标签数')
  await barBtn(DEV.label).click()
  await page.waitForSelector('.pane--preview .tabbar .tab.is-active:not(.tab--code):not(.tab--notes)', { timeout: 40_000 })
  eq(await siteTabs().count(), 1, '开出来的预览标签数')
  has(await nameCell().innerText(), `● 在跑 127.0.0.1:${PORT}`, '预览工具条那格')
})

await check('PP2', '关掉这一格 —— 服务还在跑,只是**这一刻没有任何 tab 显示它**', async () => {
  await activeSiteClose().click()
  await sleep(200)
  eq(await siteTabs().count(), 0, '关掉之后的预览标签数')
  // pty 没死,main 那张表里 url 还在——`terminal.list` 应该仍然能读到。
  const list = await api(page, () => window.api.terminal.list('pA'))
  const withUrl = list.filter((t) => t.url)
  eq(withUrl.length, 1, '还活着且带 url 的那一路')
  has(withUrl[0].url, String(PORT), 'terminal.list 里的地址')
})

await check('PP3', '新开一格空预览 —— 手打地址框和它前面的 ▾ 都在', async () => {
  await page.locator('.pane--preview .tab__new').click()
  await page.waitForSelector('.preview__url-input', { timeout: 10_000 })
  eq(await portBtn().count(), 1, '▾ 按钮')
})

await check('PP4', '★ 点 ▾,菜单里出现刚才那条已经在跑的命令(不是扫 html,是探到的端口)', async () => {
  await portBtn().click()
  await page.waitForSelector('.portpick__menu .picker__opt', { timeout: 5_000 })
  const rows = await portOpts().evaluateAll((ns) => ns.map((n) => n.textContent))
  eq(rows.length, 1, '候选条数')
  has(rows[0], DEV.label, '候选里的命令名')
  has(rows[0], `127.0.0.1:${PORT}`, '候选里的地址')
  await shot(page, 'preview-portpicker')
  await page.keyboard.press('Escape')
  await sleep(150)
})

await check('PP5', '★ 选中之后,这一格立刻载入该地址(且不冒充「在跑」)', async () => {
  // ⚠️ 特意**不**重启命令:PP1 那一路服务从头到尾没停过,PP2 只是关了显示它的那个 tab,
  // 这个地址此刻只有"要挑它的那一格"一个消费者。重启会跟自动嗅探再开一格新 tab 抢同一个
  // URL,两边同时去连同一个地址,是另一件事,不该混进这条断言里。
  await portBtn().click()
  await page.waitForSelector('.portpick__menu .picker__opt', { timeout: 5_000 })
  await portOpts().first().click()
  eq(await portMenu().count(), 0, '选完菜单应关掉')

  await page.waitForFunction(
    (p) => (document.querySelector('.preview-site__name')?.textContent ?? '').includes(`127.0.0.1:${p}`),
    PORT,
    { timeout: 10_000 }
  )
  // 这一格背后没有 termId(走的是 openManualUrl 那条闸),不该冒充「● 在跑」——同 PC7 的判据。
  lacks(await nameCell().innerText(), '● 在跑', '选中之后这一格的状态点')
  eq(await page.locator('.preview__url-input').count(), 0, '空态占位让位给页面了')

  // 主进程侧再确认一遍:这个地址真的有一个 webContents 在渲染,正文对得上。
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
      }, `http://127.0.0.1:${PORT}/`),
    { label: '★ 预览视图里真载出了那一页', timeout: 20_000 }
  )
  has(body, 'SELENA-E2E /', '预览视图里的正文')
  // ⚠️ 不能直接数 `.heal`——这个 class 是通用的横幅样式,登录态的「Claude 账号没连上」
  // 也用它(这套 e2e 夹具没真登录,那条横幅本来就会在够长的等待之后自己出现,跟这一格
  // 预览有没有报错毫无关系)。只认文案。
  const healTexts = (await page.locator('.heal__text').allTextContents()).join(' | ')
  lacks(healTexts, '预览里的页面报错了', '横幅文案(不该弹预览报错)')
  lacks(healTexts, '试了几次还是没修好', '横幅文案(不该弹重试耗尽)')
})

await check('PP6', '关掉这一路(停止命令)之后,菜单应该是空的 —— 列表跟着 terminal.list 现拉,不缓存', async () => {
  // 停止按钮仍然在工具条上(同 PC6:长驻命令跑起来之后那颗按钮本身就变成「停止…」)。
  await barBtn(`停止${DEV.label}`).click()
  await until(
    async () => {
      const list = await api(page, () => window.api.terminal.list('pA'))
      return list.filter((t) => t.url).length === 0
    },
    { label: '命令停掉之后 terminal.list 里不再有带 url 的条目', timeout: 15_000 }
  )
  // 新开一格空预览再挑——上一步选中的那一格现在有 loadedName,不会再渲染这颗 ▾。
  await page.locator('.pane--preview .tab__new').click()
  await page.locator('.preview__url-input').waitFor({ timeout: 10_000 })
  await portBtn().click()
  // 菜单先渲出空壳(标题「扫描中…」),`terminal.list` 回来之后才换成空态文案 ——
  // 光等 `.portpick__menu` 出现不够(同 preview-htmlpick-probe.mjs 的 H4 那条注释),
  // 要等的是文案本身**变成**空态,不是"扫描中"那一瞬间。
  await page.waitForFunction(
    () => (document.querySelector('.portpick__menu')?.textContent ?? '').includes('没有探到在监听的服务'),
    { timeout: 5_000 }
  )
  has(await portMenu().textContent(), '没有探到在监听的服务', '空态文案')
  await page.keyboard.press('Escape')
  await sleep(150)
})

// ── 2026-12-03:不经工具条起的服务 ─────────────────────────────────────────────
// 真机场景:agent 用 Bash 后台起的、或者外部终端起的 dev server —— 不经过任何 pty,
// `terminal.list` 里永远没有它,▾ 说「没有探到」。现在第二个数据源 `preview.listPorts`
// 按「监听进程的 cwd 在项目目录里」认它(main/listening-ports.ts)。
// 这里用探针自己的 node spawn 一个服务,模拟"Selena 不知道是谁起的":它根本不是 Selena 的子进程。
// 对照组:同样的服务、cwd 在项目**外面**,不该出现 —— 不然"按 cwd 归属"这句话没被验。
const EXT_IN = PORT + 1
const EXT_OUT = PORT + 2
const spawnExt = (cwd, port) =>
  spawn(process.execPath, [join(P.dirA, 'fake-dev.mjs'), '127.0.0.1', String(port)], { cwd, stdio: 'ignore' })
const extIn = spawnExt(P.dirA, EXT_IN)
const extOut = spawnExt(tmpdir(), EXT_OUT)
process.on('exit', () => {
  extIn.kill()
  extOut.kill()
})

await check('PP7', '★ 外部起、cwd 在项目里的服务出现在 ▾ 里;cwd 在项目外的不出现', async () => {
  // 等两个服务都真在听(主进程侧直接问 listPorts,同时拿到对照组那一半的证据)
  await until(
    async () => {
      const ports = await api(page, () => window.api.preview.listPorts('pA'))
      return ports.some((p) => p.port === 48921) ? ports : null
    },
    { label: 'listPorts 认出 cwd 在项目里的那个外部服务', timeout: 15_000 }
  )
  // 对照组得先**真在听**,"不出现"才有意义 —— 用 net 连一下确认
  await until(
    () =>
      new Promise((r) => {
        const s = connect(EXT_OUT, '127.0.0.1', () => (s.destroy(), r(true)))
        s.on('error', () => r(false))
      }),
    { label: '对照组服务在听', timeout: 15_000 }
  )
  const ports = await api(page, () => window.api.preview.listPorts('pA'))
  eq(ports.some((p) => p.port === 48922), false, 'cwd 在项目外的对照组不该被列出')

  await portBtn().click()
  await page.waitForFunction(
    () => document.querySelectorAll('.portpick__menu .picker__opt').length > 0,
    { timeout: 5_000 }
  )
  const rows = await portOpts().evaluateAll((ns) => ns.map((n) => n.textContent))
  eq(rows.length, 1, '候选条数(只有项目里那一个)')
  has(rows[0], `127.0.0.1:${EXT_IN}`, '候选里的地址')
  has(rows[0], 'node', '候选名是进程名')
  await shot(page, 'preview-portpicker-external')
})

await check('PP8', '★ 选中外部服务,这一格载入它', async () => {
  await portOpts().first().click()
  await page.waitForFunction(
    (p) => (document.querySelector('.preview-site__name')?.textContent ?? '').includes(`127.0.0.1:${p}`),
    EXT_IN,
    { timeout: 10_000 }
  )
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
      }, `http://127.0.0.1:${EXT_IN}/`),
    { label: '预览视图里真载出了外部服务那一页', timeout: 20_000 }
  )
  has(body, 'SELENA-E2E /', '预览视图里的正文')
})

await api(page, () => undefined)
report()
await M.app.close()
process.exit(process.exitCode ?? 0)
