// 「逐块看这一轮的 diff」—— 横条 ⛁ 浮层里的出口 + 弹窗 + 按块暂存 / 丢弃,真 Electron、真 git。
//
// `node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/turn-diff-probe.mjs`
// 换皮截图:`TD_SKIN=<皮 id> TD_THEME=dark …`(截图名带上皮名;断言不变)。
//
// 单测已经分别钉过:主进程快照与贴补丁(turn-snapshot.test / git-apply.test,真 git)、事件挂到哪条
// 气泡(turn-snap.test)、弹窗发出去的请求形状(turn-diff.test,mock 的 window.api)。这一支补的是
// **它们之间的接缝** —— 那几层各自全绿、拼起来照样可能是哑的:
//   T1 `turn-snapshot` 事件真的过得了 preload 的类型守卫(AGENT_EVENT_KINDS 漏一个就静默丢),
//      挂到了最后那条提问上,⛁ 浮层里因此长出「逐块看这一轮的 diff →」。
//   T2 弹窗:`git:turn-pair` → commitDetail → commitDiff 这条 IPC 链真的通,文件和块数对得上。
//   T3 点「暂存」:**真仓库的索引**里只多了那一块,工作区一个字节没动 —— 验的是 IPC 那层
//      (git-ipc/diff.ts)真把 `target` 透传了;透传丢了的话它会去改工作区,而界面照样报成功。
//   T4 点「丢弃」这一轮**新建**的文件:盘上真没了;撤销:原样回来(`sourceIsBackup` 透传)。
//   T5 窄到放不下两栏:左边索引整列收掉(容器查询),截图两张落 .selena-out/e2e-shots/。
//   T6 Esc 收掉。
//   T7 标签正在跑 ⇒ 出口换成一句「还在跑」,不可点。
//   T8 快照随会话落盘(selena-state.json 里那条提问带着两个 sha)。

import { execFileSync } from 'child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { check, eq, launchApp, ok, pushAgentEvent, report, section, shot, sleep, until } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const TAB = 'e2e-turndiff'
const SKIN = process.env.TD_SKIN ? { skinId: process.env.TD_SKIN, theme: process.env.TD_THEME ?? 'dark' } : null
const shotName = (s) => (SKIN ? `${s}-${SKIN.skinId}` : s)
const dir = mkdtempSync(join(tmpdir(), 'selena-e2e-turndiff-'))
const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: 'pipe' })
git('init', '-q', '-b', 'main')
git('config', 'user.name', 'E2E')
git('config', 'user.email', 'e2e@selena.local')
git('config', 'commit.gpgsign', 'false')
const TEN = Array.from({ length: 30 }, (_, i) => `line${i + 1}`).join('\n') + '\n'
const TWO = TEN.replace('line2\n', 'MARK_A\n').replace('line20\n', 'MARK_B\n')
writeFileSync(join(dir, 'f.txt'), TEN)
git('add', '-A')
git('commit', '-qm', 'init')
// 起点快照:这一轮开始时工作区是干净的 ⇒ 直接用 HEAD(turnPairCommit 只要求它是条提交)。
const FROM = git('rev-parse', 'HEAD').trim()
// 「这一轮」:改两处 + 新建一个文件。
writeFileSync(join(dir, 'f.txt'), TWO)
writeFileSync(join(dir, 'n.txt'), 'fresh\n')
// 终点快照:照 main/turn-snapshot.ts 的路数,走私有索引,不碰真索引。
{
  const env = { ...process.env, GIT_INDEX_FILE: join(dir, '.git', 'probe-index') }
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: 'pipe', env })
  g('read-tree', 'HEAD')
  g('add', '-A')
  const tree = g('write-tree').trim()
  var TO = g('commit-tree', tree, '-p', 'HEAD', '-m', 'probe snapshot').trim()
}

let n = 1
const log = []
for (let i = 1; i <= 3; i++) {
  log.push({ id: n++, kind: 'user', text: `第 ${i} 个问题` })
  log.push({ id: n++, kind: 'assistant', text: `第 ${i} 段回答。`.repeat(60) })
}
log.push({ id: n++, kind: 'user', text: '把两处标记改上,再建个 n.txt' })
for (const [p, created] of [
  ['f.txt', false],
  ['n.txt', true]
]) {
  log.push({
    id: n,
    kind: 'tool',
    toolUseId: `td-tu-${n++}`,
    label: created ? 'Write' : 'Edit',
    tool: created ? 'Write' : 'Edit',
    done: true,
    change: { filePath: join(dir, p), ...(created ? { created: true } : {}), hunks: [{ oldText: 'line2', newText: 'MARK_A' }] }
  })
}
// 最后这一段要够长:横条指的是「段首已经滚过停靠线的最后一段」,段后内容不够一屏的话
// 滚到底它的段首也过不了线,横条会一直指着上一轮(第一趟就红在这上面)。
log.push({ id: n, kind: 'assistant', text: Array.from({ length: 80 }, (_, i) => `第 ${i + 1} 条说明。`).join('\n\n') })

await section('逐块看这一轮的 diff(T1-T8)', async () => {
  const L = await launchApp({
    noThrottle: true,
    seed: {
      ...defaultSeed(),
      'projects.json': { projects: [{ id: 'pT', name: '轮次 diff', kind: 'opened', dir }], currentProjectId: 'pT' },
      'selena-state.json': {
        version: 1,
        ...(SKIN ?? {}),
        tabs: [{ id: TAB, title: '轮次 diff', model: '', effort: 'medium', mode: 'manual', projectId: 'pT', sessionId: null, log }],
        activeTabId: TAB
      }
    }
  })
  const { page } = L
  await page.waitForSelector('.chat__body .msg--user', { timeout: 15_000 })
  const toBottom = () => page.locator('.chat__body').evaluate((el) => (el.scrollTop = el.scrollHeight))
  const openFiles = async () => {
    await toBottom()
    await until(async () => (await page.locator('.turnhud__files').count()) === 1, { label: '横条上 ⛁ 那格' })
    await page.locator('.turnhud__files').click()
    await until(async () => (await page.locator('.turnhud__pop[data-anchored="placed"]').count()) === 1, { label: '⛁ 浮层落位' })
  }
  const closePop = async () => {
    if ((await page.locator('.turnhud__pop').count()) === 0) return
    // 按 Esc 而不是再点一下钮:浮层落位有时正好盖住那颗钮,点击会被浮层自己拦下(第三趟红过)。
    await page.keyboard.press('Escape')
    await until(async () => (await page.locator('.turnhud__pop').count()) === 0, { label: '⛁ 浮层收起' })
  }
  const exits = () => page.locator('.turnhud__pop .turnfiles__all').allTextContents()
  const hunk = (i) => page.locator('.turndiff__hunk').nth(i)
  const cached = () => git('diff', '--cached')

  await check('T1', 'turn-snapshot 事件过得了守卫、挂到最后那条提问上 ⇒ ⛁ 浮层里出现出口', async () => {
    await openFiles()
    const before = await exits()
    ok(!before.some((t) => t.includes('逐块看')), `还没有快照时没有这条出口(现在是 ${JSON.stringify(before)})`)
    await closePop()
    await pushAgentEvent(L.app, { kind: 'turn-snapshot', runId: TAB, edge: 'start', sha: FROM })
    await pushAgentEvent(L.app, { kind: 'turn-snapshot', runId: TAB, edge: 'end', sha: TO })
    await sleep(200)
    await openFiles()
    const after = await exits()
    eq(after[0]?.trim(), '逐块看这一轮的 diff →', '出口排在「整个对话的文件」前面')
    eq(after.length, 2, '两条出口')
  })

  await check('T2', '弹窗:IPC 链通,2 个文件 3 块', async () => {
    await page.locator('.turnhud__pop .turnfiles__all', { hasText: '逐块看' }).click()
    await until(async () => (await page.locator('.turndiff__hunk').count()) === 3, { label: '三块都画出来', timeout: 15_000 })
    eq(await page.locator('.turnhud__pop').count(), 0, '⛁ 浮层收掉了')
    ok((await page.locator('.turndiff .tooldetail__head').textContent()).includes('2 个文件'), '标题栏写着 2 个文件')
    const files = await page.locator('.turndiff__path').allTextContents()
    eq(files.join(','), 'f.txt,n.txt', '文件顺序')
    ok((await hunk(0).textContent()).includes('MARK_A'), '第一块是 MARK_A')
    await sleep(300)
    await shot(page, shotName('turn-diff-wide'))
  })

  await check('T3', '暂存一块:真索引里只多了这一块,工作区没动', async () => {
    await hunk(0).getByRole('button', { name: '暂存', exact: true }).click()
    await until(async () => (await hunk(0).getAttribute('class')).includes('is-staged'), { label: '块变成已暂存' })
    const c = cached()
    ok(c.includes('+MARK_A'), `索引里有 MARK_A:\n${c}`)
    ok(!c.includes('MARK_B'), '索引里没有 MARK_B')
    eq(readFileSync(join(dir, 'f.txt'), 'utf8'), TWO, '工作区 f.txt 原样')
    await sleep(200)
    await shot(page, shotName('turn-diff-staged'))
    // 撤销暂存
    await hunk(0).getByRole('button', { name: '撤销', exact: true }).click()
    await until(async () => !(await hunk(0).getAttribute('class')).includes('is-staged'), { label: '撤销暂存' })
    eq(cached(), '', '索引回到干净')
  })

  await check('T4', '丢弃这一轮新建的文件:盘上没了;撤销:原样回来', async () => {
    await hunk(2).getByRole('button', { name: '丢弃', exact: true }).click()
    await until(async () => (await hunk(2).getAttribute('class')).includes('is-discarded'), { label: '块变成已丢弃' })
    ok(!existsSync(join(dir, 'n.txt')), 'n.txt 从工作区消失')
    ok((await page.locator('.turndiff__note').textContent()).includes('撤销'), '提示里说了能撤销')
    await hunk(2).getByRole('button', { name: '撤销', exact: true }).click()
    await until(async () => existsSync(join(dir, 'n.txt')), { label: 'n.txt 回来' })
    eq(readFileSync(join(dir, 'n.txt'), 'utf8'), 'fresh\n', '内容原样')
  })

  await check('T5', '窄到放不下两栏:索引整列收掉', async () => {
    const wide = await page.locator('.turndiff__index').evaluate((el) => getComputedStyle(el).display)
    ok(wide !== 'none', `宽的时候索引在(display=${wide})`)
    // ⚠️ Electron 下 page.viewportSize() 是 null(没走 Playwright 的视口模拟),量窗口自己。
    const vp = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
    await page.setViewportSize({ width: 560, height: vp.height })
    await sleep(400)
    const narrow = await page.locator('.turndiff__index').evaluate((el) => getComputedStyle(el).display)
    eq(narrow, 'none', '窄的时候索引收掉')
    await shot(page, shotName('turn-diff-narrow'))
    await page.setViewportSize(vp)
    await sleep(300)
  })

  await check('T6', 'Esc 收掉', async () => {
    await page.keyboard.press('Escape')
    await until(async () => (await page.locator('.turndiff').count()) === 0, { label: '弹窗收掉' })
  })

  await check('T7', '标签正在跑:出口换成一句「还在跑」,不可点', async () => {
    await pushAgentEvent(L.app, { kind: 'busy', runId: TAB, busy: true })
    await sleep(200)
    await openFiles()
    const off = await page.locator('.turnhud__pop .turnfiles__all.is-off').textContent()
    ok(off.includes('还在跑'), `说的是还在跑(现在是「${off}」)`)
    eq(await page.locator('.turnhud__pop button.turnfiles__all', { hasText: '逐块看' }).count(), 0, '没有可点的那颗')
    await closePop()
    await pushAgentEvent(L.app, { kind: 'busy', runId: TAB, busy: false })
  })

  await check('T8', '快照随会话落盘', async () => {
    // 聊天记录 2026-12-15 起在 tab-cold/ 里每 tab 一份(main/tab-cold.ts),不在 selena-state.json 了。
    const dir = join(L.profile, 'tab-cold')
    await until(
      async () => {
        const s = existsSync(dir) ? readdirSync(dir).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n') : ''
        return s.includes(FROM) && s.includes(TO)
      },
      { label: 'tab-cold/ 里有两个 sha', timeout: 15_000 }
    )
  })

  await L.app.close()
})

rmSync(dir, { recursive: true, force: true })
report()
