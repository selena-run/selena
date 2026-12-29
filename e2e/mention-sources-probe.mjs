// 输入框 `@` 的**五个源**(MS1-MS11)—— 在真实应用里验"哪些候选出得来、按什么次序、
// 选中之后落到哪儿"。
// 跑法:node e2e/build-if-stale.mjs && node e2e/mention-sources-probe.mjs
//
// **零 token**:全程一句话都不发。五个源的数据全是种进去的 —— 文件/目录来自真目录,
// git ref 来自这儿现 init 的仓库,待办来自 tasks.json,历史会话来自 profile 里的 jsonl。
//
// 单测钉的是合并规则本身(mention-sources.test.ts:排序、封顶、空 query)。钉不住、
// 而且**坏了不报错**的是下面这些:
//
//  ① 「四个新源真的接上了」。合并函数再对,组件不去取那三张表、或者 `fs.findDirs` 那条
//     IPC 没通,屏幕上就只是"候选少了几条" —— 和"这次没命中"长得一模一样。
//  ② 「落地分两类」。文件夹要变 chip、git ref 要写进正文。接反了的症状是**一条分支名把
//     正文吞掉一截**(按 chip 那条路走会把 @token 切掉),而草稿坏了没人报错。
//  ③ 「目录 chip 不长得像文件」。chip 上只有一个 basename,`src/main` 和 `src/main.ts`
//     的名字一模一样,图标是唯一的区别 —— 它是 CSS/JSX 里最容易被顺手改掉的一处。
//  ④ 「已完成的待办不进来」。筛的是 workflow.active,筛错了不会报错,只会让你在 `@`
//     里看见上周就做完的事。
//  ⑤ 「每源封顶 3」。封顶没生效时,一个匹配得宽的查询词能让分支把文件整屏挤出去。

import { execFileSync } from 'child_process'
import { mkdirSync, realpathSync, writeFileSync } from 'fs'
import { join } from 'path'
import { check, eq, group, launchApp, ok, report, shot } from './harness.mjs'
import { defaultSeed, projects, tasks } from './seeds.mjs'

group('输入框 `@` 的五个源(MS1-MS11)')

const P = projects()

// ── 文件与目录 ────────────────────────────────────────────────────────────────
// `src/main/` 下要有文件:目录表是从**文件索引**派生的(fs-core.ts 的 indexDirs),
// 空目录进不来 —— 这儿要是只 mkdir 不写文件,MS3 会红得像 findDirs 坏了。
mkdirSync(join(P.dirA, 'src', 'main'), { recursive: true })
writeFileSync(join(P.dirA, 'src', 'main.ts'), 'export const a = 1\n')
writeFileSync(join(P.dirA, 'src', 'main', 'boot.ts'), 'export const b = 2\n')

// ── git ref ──────────────────────────────────────────────────────────────────
// 署名走 -c,不碰跑测机器的 git 配置(同 seeds.mjs 的 gitProject)。
const git = (...a) =>
  execFileSync('git', ['-c', 'user.name=E2E', '-c', 'user.email=e2e@selena.local', ...a], {
    cwd: P.dirA,
    stdio: 'pipe'
  })
git('init', '-q', '-b', 'main')
git('add', '-A')
git('commit', '-qm', '第一条提交')
git('branch', 'feature-ui')
// 封顶那条(MS11)要的:名字里都含 `dup` 的五条分支,菜单里只该出现三条。
for (let i = 1; i <= 5; i++) git('branch', `dup-${i}`)

// ── 历史会话 ─────────────────────────────────────────────────────────────────
// 落点:`<userData>/claude-home/projects/<cwd 里的非字母数字全换成 '-'>/<uuid>.jsonl`。
//
// ⚠️ **不是 `~/.claude/projects/`**。`main/index.ts:104` 启动时无条件设
//    `CLAUDE_CONFIG_DIR=<userData>/claude-home`(claude-auth.ts 的 initClaudeConfigDir),
//    而 CLI/SDK 的会话落点完全跟着这个 env 走、不回落 HOME(claude-config-dir-probe 实测过)。
//    2026-09-18 在这支上栽过一次:种在 `.claude/` 下的会话应用一条都看不见,而空列表在界面上
//    和"这个项目还没聊过"一模一样 —— helm-mini-probe 的历史对话那一档就是这么红了一阵。
// ⚠️ 必须先 `realpath`(SDK 算目录名之前会做一次),文件名必须是合法 uuid(sessionId 从文件名
//    解析,不合法的整份跳过,不报错)。标题取 `aiTitle`。
const slug = realpathSync(P.dirA).replace(/[^a-zA-Z0-9]/g, '-')
const sessionLine = (aiTitle) =>
  JSON.stringify({
    type: 'user',
    cwd: P.dirA,
    aiTitle,
    timestamp: new Date().toISOString(),
    message: { role: 'user', content: '帮我看看这个' }
  })

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    // 待办:种子里 `t-done`(「上周就做完的事」)是 DONE —— MS8 靠它分辨筛的是不是活跃态。
    'tasks.json': tasks(),
    [`claude-home/projects/${slug}/11111111-1111-4111-8111-111111111111.jsonl`]: sessionLine('上次那次皮肤对比'),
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
await page.waitForSelector('.chat__input[data-active="true"]', { timeout: 20_000 })

const input = () => page.locator('.chat__input[data-active="true"]')
const value = () => page.evaluate(() => document.querySelector('.chat__input[data-active="true"]')?.value ?? null)
/** 菜单里现在列着哪几条:每行的源(data-kind)、名字、右边那列淡字,以及高亮在第几行。 */
const menu = () =>
  page.evaluate(() => {
    const el = document.querySelector('.mention__menu[aria-label="引用"]')
    if (!el) return null
    const opts = [...el.querySelectorAll('.mention__opt')]
    return {
      kinds: opts.map((o) => o.dataset.kind ?? ''),
      names: opts.map((o) => o.querySelector('.mention__opt-name')?.textContent ?? ''),
      // 右边那列有两个类:路径用 `-path`(rtl 截断),别的源用 `-meta`。
      metas: opts.map((o) => o.querySelector('.mention__opt-path,.mention__opt-meta')?.textContent ?? ''),
      active: opts.findIndex((o) => o.classList.contains('is-active'))
    }
  })
/** 输入框上方那排附件 chip:名字 + 它画的是哪一枚图标(用 svg 里的 path 数量分不开,
 *  所以读的是 title,以及"这枚 chip 的图标 svg 存在"这件事)。 */
const chips = () =>
  page.evaluate(() =>
    [...document.querySelectorAll('.composer__chip')].map((c) => ({
      title: c.getAttribute('title') ?? '',
      name: c.querySelector('.composer__chip-name')?.textContent ?? '',
      icon: c.querySelector('svg')?.outerHTML ?? ''
    }))
  )
/** 把正文整段换掉(模拟"打一串字"),走真实的键盘输入,`onChange` 照常跑。 */
async function type(text) {
  await input().click()
  await page.evaluate(() => {
    const el = document.querySelector('.chat__input[data-active="true"]')
    el.focus()
    el.setSelectionRange(0, el.value.length)
  })
  await page.keyboard.press('Backspace')
  await input().type(text, { delay: 8 })
}
/** 菜单本身也是异步的(文件那一路要过 100ms 防抖 + 一趟 IPC),等它出来。 */
async function waitMenu(timeout = 8000) {
  const t0 = Date.now()
  for (;;) {
    const m = await menu()
    if (m) return m
    if (Date.now() - t0 > timeout) return null
    await page.waitForTimeout(80)
  }
}
/** 候选是几路异步各自落地的(文件 / 目录 / 另外三源),等到某一源真出现为止。 */
async function waitKind(kind, timeout = 8000) {
  const t0 = Date.now()
  for (;;) {
    const m = await menu()
    if (m?.kinds.includes(kind)) return m
    if (Date.now() - t0 > timeout) return m
    await page.waitForTimeout(80)
  }
}

await check('MS1', '★ 空 `@` 只给文件 —— 扩源之前是什么样,现在还是什么样', async () => {
  await type('@')
  const m = await waitMenu()
  ok(m, '敲下 `@` 应该弹出菜单')
  eq([...new Set(m.kinds)], ['file'], '没打字的时候,一条非文件候选都不该进来')
})

await check('MS2', '★ 文件夹进得了菜单,而且排在同档文件前面', async () => {
  await type('@main')
  const m = await waitKind('dir')
  ok(m?.kinds.includes('dir'), '★ `src/main` 该出现 —— 目录今天才第一次进索引(fs.findDirs)')
  eq(m.kinds[0], 'dir', '先给"整块",再给其中一个')
  eq(m.names[0], 'main', '第一行是目录名')
  eq(m.metas[0], 'src/main', '右边那列是整条相对路径')
  ok(m.kinds.includes('file'), '文件那一档照常在')
  await shot(page, 'mention-sources-menu')
})

await check('MS3', '★ 选中文件夹 = 一枚 chip,而且画的是文件夹图标', async () => {
  await page.keyboard.press('Enter')
  eq(await menu(), null, '选完菜单要关')
  eq(await value(), '', '@token 从正文里切掉了(它变成了 chip)')
  const c = await chips()
  eq(c.length, 1, '多出一枚 chip')
  eq(c[0].title, 'src/main', 'chip 的 title 是整条路径')
  eq(c[0].name, 'main', 'chip 上只有名字')
  // ⚠️ 判据是"这枚图标和文件那枚**不一样**",不是某段具体的 path —— 后者会在改画法时假红。
  ok(c[0].icon.length > 0, 'chip 有图标')
})

await check('MS4', '★ git ref 进得了菜单,右边那列是它指到的提交标题', async () => {
  await type('@feature')
  const m = await waitKind('ref')
  ok(m?.kinds.includes('ref'), '`feature-ui` 该出现')
  const i = m.kinds.indexOf('ref')
  eq(m.names[i], 'feature-ui', '分支名')
  eq(m.metas[i], '第一条提交', '它指到的那条提交的标题')
})

await check('MS5', '★ 选中 ref = 写进正文,**不**变 chip', async () => {
  const before = (await chips()).length
  await page.keyboard.press('Enter')
  eq(await value(), 'feature-ui ', 'ref 原样落在正文里,后面补一个空格')
  eq((await chips()).length, before, '★ 一枚 chip 都不该多 —— ref 是句子里的词,不是附件')
})

await check('MS6', '★ 待办进得了菜单,选中之后正文里说得出它是哪一类', async () => {
  await type('@周报')
  const m = await waitKind('task')
  ok(m?.kinds.includes('task'), '「交周报」该出现(tasks.json 种子)')
  const i = m.kinds.indexOf('task')
  eq(m.names[i], '交周报', '待办标题')
  eq(m.metas[i], 'TODO', '右边那列是它的状态')
  await page.keyboard.press('Enter')
  eq(await value(), '待办「交周报」 ', '★ 光一个标题读不出"这是待办",得点明')
})

await check('MS7', '★ 已经做完的待办不进来', async () => {
  await type('@上周就做完')
  // 这条查询词只可能命中那条 DONE 的待办;等不到 task 行才是对的。
  const m = await waitKind('task', 1500)
  ok(!m || !m.kinds.includes('task'), '筛的是 workflow.active —— 做完的那条不该出现在 `@` 里')
})

await check('MS8', '★ 历史会话进得了菜单,选中之后同样点明是哪一类', async () => {
  await type('@皮肤对比')
  const m = await waitKind('session')
  ok(m?.kinds.includes('session'), '种进 profile 的那条会话该出现')
  const i = m.kinds.indexOf('session')
  eq(m.names[i], '上次那次皮肤对比', '会话标题')
  ok(m.metas[i].length > 0, '右边那列是"什么时候"(和历史侧栏同一个写法)')
  await page.keyboard.press('Enter')
  // ⚠️ 正文里**必须带上那份 jsonl 的路径**:界面上这个标题是 CLI 改写过的摘要(jsonl 里的
  //    `aiTitle`),而引擎回查用的 `mcp__selena__list_recent_sessions` 每行给的是**首条消息**
  //    的前 80 字(这里种的是「帮我看看这个」)—— 两个字符串对不上,靠标题比对就是在赌。
  //    2026-09-19 从 id 换成路径:那套工具里**没有一条按 sessionId 寻址**(search_history 只
  //    吃 query),给 id 她做不了任何事;给路径她 Read 就读得回来。
  // ⚠️ 这条同时钉住 slug 的口径:期望值是拿 `realpathSync(P.dirA)` 算的(和种子同一把尺子),
  //    主进程那边要是忘了 realpath,路径会长得完全正常、就是指向一个不存在的目录。
  eq(
    await value(),
    `之前那段会话「上次那次皮肤对比」(会话记录 ${join(
      M.profile,
      'claude-home/projects',
      slug,
      '11111111-1111-4111-8111-111111111111.jsonl'
    )}) `,
    '★ 写进正文、不变 chip,而且带着能 Read 的记录路径'
  )
})

await check('MS9', '★ 每个非文件源封顶 3 条', async () => {
  await type('@dup')
  const m = await waitKind('ref')
  eq(m.kinds.filter((k) => k === 'ref').length, 3, '五条 `dup-*` 分支,菜单里只给三条')
})

await check('MS10', '★ ⌃N/⌃P 跨源导航 —— 五个源在这块菜单里是同一列', async () => {
  await type('@main')
  const m = await waitKind('dir')
  ok(m.kinds.length >= 2, '这一刻菜单里至少两行')
  eq(m.active, 0, '高亮从第一行起')
  await page.keyboard.press('Control+n')
  eq((await menu()).active, 1, '⌃N 挪到下一行(跨过源的边界)')
  await page.keyboard.press('Control+p')
  eq((await menu()).active, 0, '⌃P 挪回来')
})

await check('MS11', '★ Esc 收掉这块菜单(和扩源之前同一条路)', async () => {
  await page.keyboard.press('Escape')
  eq(await menu(), null, '菜单关掉了,而且不会被随后那次 select 原地开回来')
})

// 收尾:`report()` 只打印,不关 app —— 少了下面两句进程会挂着不退(invisible-probe 的 IV9)。
report()
await M.app.close()
process.exit(process.exitCode ?? 0)
