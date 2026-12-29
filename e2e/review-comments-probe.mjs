// 「在 diff / 方案上逐行评论,攒一批一次发回」—— 真 Electron。
//
// `node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/review-comments-probe.mjs`
// 换皮截图:`RC_SKIN=<皮 id> RC_THEME=dark …`(截图名带上皮名;断言不变)。
//
// 单测(review-ui.test / plan-review.test / review-comments.test)把每一层各自钉过了;这一支补的是
// **接缝**,那几层各自全绿、拼起来照样可能是哑的:
//   RC1 时间线 Edit 卡:+ 只在鼠标进行时才出现(CSS :hover),点开就地写,卡片落在那行底下;
//       输入框上方那条篮子跟着出现;选中 / 有评论的那一行看得出来(倒影皮下 --bw=0 也得看得出)。
//   RC2 长卡被 ClampBody 裁着:开了框整张摊开(框不能落在被裁掉的那截里),Esc 收框后裁回去。
//   RC3 「这一轮的改动」弹窗:行号栏、评论;底边数的是**整篮**(RC1 那条也在),「发给 AI」走 App 给的
//       ReviewSendCtx,两条评论拼成一条消息(在主进程 `agent:send` 上截到原文)。
//   RC4 输入框发一句话:新留的评论拼在后面一起出去,篮子清空。
//   RC5 方案:悬停一块冒 +(落在正文左边留白里),评论插在那块底下;有评论时不让批准;
//       「让 AI 调整」把备注 + 评论拼成一段走 `agent:permission-response`。
//
// `agent:send` 的主进程监听**整个摘掉**换成记录器:这支不验 agent 跑不跑,只验发出去的是什么;
// 留着真监听会去起一个真会话。

import { execFileSync } from 'child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  check,
  clickPanelToggle,
  eq,
  launchApp,
  ok,
  panelOpen,
  pushAgentEvent,
  pushPermission,
  report,
  section,
  shot,
  sleep,
  until
} from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const TAB = 'e2e-review'
const SKIN = process.env.RC_SKIN ? { skinId: process.env.RC_SKIN, theme: process.env.RC_THEME ?? 'dark' } : null
const shotName = (s) => (SKIN ? `${s}-${SKIN.skinId}` : s)

// ── 一个真仓库 + 一轮改动的两个快照(给 RC4 的弹窗用,做法同 turn-diff-probe)──
const dir = mkdtempSync(join(tmpdir(), 'selena-e2e-review-'))
const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: 'pipe' })
git('init', '-q', '-b', 'main')
git('config', 'user.name', 'E2E')
git('config', 'user.email', 'e2e@selena.local')
git('config', 'commit.gpgsign', 'false')
const BASE = Array.from({ length: 30 }, (_, i) => `line${i + 1}`).join('\n') + '\n'
const NEXT = BASE.replace('line2\n', 'MARK_A\n').replace('line20\n', 'MARK_B\n')
writeFileSync(join(dir, 'f.txt'), BASE)
git('add', '-A')
git('commit', '-qm', 'init')
const FROM = git('rev-parse', 'HEAD').trim()
writeFileSync(join(dir, 'f.txt'), NEXT)
let TO
{
  const env = { ...process.env, GIT_INDEX_FILE: join(dir, '.git', 'probe-index') }
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: 'pipe', env })
  g('read-tree', 'HEAD')
  g('add', '-A')
  TO = g('commit-tree', g('write-tree').trim(), '-p', 'HEAD', '-m', 'probe snapshot').trim()
}

const LONG_OLD = Array.from({ length: 40 }, (_, i) => `old_${i + 1}`).join('\n')
const LONG_NEW = Array.from({ length: 40 }, (_, i) => `new_${i + 1}`).join('\n')
let n = 1
const log = [
  { id: n++, kind: 'user', text: '把标记改上' },
  {
    id: n,
    kind: 'tool',
    toolUseId: `rc-tu-${n++}`,
    label: 'Edit',
    tool: 'Edit',
    done: true,
    change: { filePath: join(dir, 'f.txt'), hunks: [{ oldText: 'line2', newText: 'MARK_A' }] }
  },
  {
    id: n,
    kind: 'tool',
    toolUseId: `rc-tu-${n++}`,
    label: 'Edit',
    tool: 'Edit',
    done: true,
    change: { filePath: join(dir, 'long.txt'), hunks: [{ oldText: LONG_OLD, newText: LONG_NEW }] }
  },
  { id: n, kind: 'assistant', text: Array.from({ length: 80 }, (_, i) => `第 ${i + 1} 条说明。`).join('\n\n') }
]

const PLAN_MD = '## 步骤一\n\n先改 A 文件。\n\n- 项一\n- 项二\n\n## 步骤二\n\n再跑测试。\n'

await section('逐行评论(RC1-RC5)', async () => {
  const L = await launchApp({
    noThrottle: true,
    seed: {
      ...defaultSeed(),
      'projects.json': { projects: [{ id: 'pR', name: '评论', kind: 'opened', dir }], currentProjectId: 'pR' },
      'selena-state.json': {
        version: 1,
        ...(SKIN ?? {}),
        tabs: [{ id: TAB, title: '评论', model: '', effort: 'medium', mode: 'manual', projectId: 'pR', sessionId: null, log }],
        activeTabId: TAB
      }
    }
  })
  const { page, app } = L
  await page.waitForSelector('.chat__body .msg--user', { timeout: 15_000 })
  await app.evaluate(({ ipcMain }) => {
    globalThis.__sends = []
    globalThis.__perms = []
    ipcMain.removeAllListeners('agent:send')
    ipcMain.on('agent:send', (_e, tabId, prompt) => globalThis.__sends.push({ tabId, prompt }))
    ipcMain.on('agent:permission-response', (_e, id, decision) => globalThis.__perms.push({ id, decision }))
  })
  const sends = () => app.evaluate(() => globalThis.__sends)
  const perms = () => app.evaluate(() => globalThis.__perms)
  const idle = () => pushAgentEvent(app, { kind: 'busy', runId: TAB, busy: false })

  const cardOf = (file) => page.locator('.chat__body .toolitem', { hasText: file })
  const rowIn = (scope, text) => scope.locator('.diffrow', { has: page.locator('.diffrow__text', { hasText: new RegExp(`^${text}$`) }) }).first()
  const plusDisplay = (row) => row.locator('.diffrow__plus').evaluate((el) => getComputedStyle(el).display)
  const editor = () => page.locator('.rvedit__input')
  // 前一条中途红了会留一个开着的框(后面 `editor().count() === 1` 就数成 2,一处红连成一片)。
  // 独立的几条开头先收拾掉;RC3/RC4 本来就接着 RC1 的篮子,不收拾。
  const tidy = async () => {
    for (let i = 0; i < 4 && ((await editor().count()) > 0 || (await page.locator('.tooldetail').count()) > 0); i++) {
      await page.keyboard.press('Escape')
      await sleep(100)
    }
  }
  const focusedIsEditor = () => page.evaluate(() => document.activeElement?.classList.contains('rvedit__input') ?? false)

  await check('RC1', '时间线 Edit 卡:悬停才冒 +,就地写,卡片落在那一行底下,篮子出现', async () => {
    // diff 主题属性是 effect 里落上的(默认 dark)。它那几条 `background` 简写会盖掉竖条 ——
    // 不等它落上就判,判的是没有主题的那一帧,修没修都绿(第一趟就是这么假绿的)。
    await until(async () => (await page.evaluate(() => document.documentElement.dataset.diffTheme)) === 'dark', {
      label: 'data-diff-theme 落上'
    })
    const card = cardOf('f.txt')
    await card.scrollIntoViewIfNeeded()
    const row = rowIn(card, 'MARK_A')
    eq(await plusDisplay(row), 'none', '没悬停时 + 不占地方')
    await row.hover()
    eq(await plusDisplay(row), 'flex', '悬停时 + 出现')
    await row.locator('.diffrow__plus').click()
    await until(async () => (await editor().count()) === 1, { label: '编辑框出现' })
    ok(await focusedIsEditor(), '焦点直接在编辑框里')
    const picked = await row.evaluate((el) => ({ cls: el.className, bg: getComputedStyle(el).backgroundImage }))
    ok(picked.cls.includes('is-picked') && picked.bg !== 'none', `选中的行有竖条(${picked.bg.slice(0, 60)})`)
    await page.keyboard.type('改成常量')
    await page.keyboard.press('Enter')
    await until(async () => (await editor().count()) === 0, { label: '编辑框收起' })
    const next = await row.evaluate((el) => el.nextElementSibling?.className ?? '')
    ok(next.includes('rvcard'), `卡片紧跟在那一行后面(下一个兄弟是 ${next})`)
    ok((await card.locator('.rvcard__text').textContent()) === '改成常量', '卡片写的是那句')
    const commented = await row.evaluate((el) => getComputedStyle(el).backgroundImage)
    ok(commented !== 'none', '有评论的行留着竖条')
    eq(await page.locator('.rvbasket__count').textContent(), '1 条评论', '输入框上方的篮子')
    await sleep(200)
    await shot(page, shotName('review-timeline'))
  })

  await check('RC2', '被裁着的长卡:开框就整张摊开,Esc 收框后裁回去', async () => {
    await tidy()
    const card = cardOf('long.txt')
    await card.scrollIntoViewIfNeeded()
    const body = card.locator('.toolbody').first()
    ok((await body.getAttribute('class')).includes('is-clipped'), '长卡一开始是裁着的')
    const row = rowIn(card, 'old_1')
    await row.hover()
    await row.locator('.diffrow__plus').click()
    await until(async () => (await editor().count()) === 1, { label: '编辑框出现' })
    await until(async () => !(await body.getAttribute('class')).includes('is-clipped'), { label: '整张摊开' })
    // ⚠️ 判**算出来的**值 + 有没有藏起来的内容,不判内联 style:`.toolbody__clip` 的 214px 是静态 CSS,
    //    内联为 '' 时它照样生效 —— 原先这条断言 `style.maxHeight === ''` 判的正是 bug 本身的状态(假绿);
    //    下面的几何断言又挑了第一行开框,框落在前 214px 里,裁没裁都过。
    const clip = await body.locator('.toolbody__clip').evaluate((el) => ({
      max: getComputedStyle(el).maxHeight,
      hidden: el.scrollHeight - el.clientHeight
    }))
    eq(clip.max, 'none', '裁剪高度撤掉了(computed max-height)')
    ok(clip.hidden <= 1, `没有被藏起来的内容(scrollHeight − clientHeight = ${clip.hidden})`)
    // 框在可视区里、没被裁:框底边不超过裁剪层的底边
    const g = await page.evaluate(() => {
      const ed = document.querySelector('.rvedit')?.getBoundingClientRect()
      const cl = document.querySelector('.rvedit')?.closest('.toolbody__clip')?.getBoundingClientRect()
      return ed && cl ? { edBottom: ed.bottom, clipBottom: cl.bottom } : null
    })
    ok(g && g.edBottom <= g.clipBottom + 0.5, `编辑框整个在卡片里(${JSON.stringify(g)})`)
    await page.keyboard.type('这一段先别动')
    await shot(page, shotName('review-timeline-editor'))
    await page.keyboard.press('Escape')
    await until(async () => (await editor().count()) === 0, { label: 'Esc 收框' })
    await until(async () => (await body.getAttribute('class')).includes('is-clipped'), { label: '又裁回去' })
    // 罩子让开以后,「整块点了就展开」不能丢:点行上的字(不是 +)照样开详情弹窗。
    await rowIn(card, 'old_3').locator('.diffrow__text').click()
    await until(async () => (await page.locator('.tooldetail').count()) === 1, { label: '点行打开详情' })
    eq(await editor().count(), 0, '点字不开评论框')
    await page.keyboard.press('Escape')
    await until(async () => (await page.locator('.tooldetail').count()) === 0, { label: '详情收起' })
    await card.locator('.toolbody__more-label').click()
    await until(async () => (await page.locator('.tooldetail').count()) === 1, { label: '底边那条照样能点' })
    await page.keyboard.press('Escape')
    await until(async () => (await page.locator('.tooldetail').count()) === 0, { label: '详情收起' })
  })

  await check('RC2b', '短卡里把评论框右下角拖大:框整个看得见,不被卡片裁掉', async () => {
    // 用户 2026-11-20 报的:短卡本来没裁(没有「展开全部」),框拖高超过 214px 后下半截被切掉。
    await tidy()
    const card = cardOf('f.txt')
    await card.scrollIntoViewIfNeeded()
    const row = rowIn(card, 'MARK_A')
    await row.hover()
    await row.locator('.diffrow__plus').click()
    await until(async () => (await editor().count()) === 1, { label: '编辑框出现' })
    // 原生 resize 手柄拖不了(xvfb 下没有可靠的命中),直接写高度 —— 和拖完的终态一样是内联 height。
    await editor().evaluate((el) => (el.style.height = '400px'))
    await sleep(100)
    const g = await page.evaluate(() => {
      const ed = document.querySelector('.rvedit')
      const cl = ed?.closest('.toolbody__clip')
      if (!ed || !cl) return null
      return {
        edBottom: ed.getBoundingClientRect().bottom,
        clipBottom: cl.getBoundingClientRect().bottom,
        hidden: cl.scrollHeight - cl.clientHeight,
        edH: ed.getBoundingClientRect().height
      }
    })
    ok(g && g.edH > 400, `框真的被撑大了(${g?.edH})`)
    ok(g && g.edBottom <= g.clipBottom + 0.5 && g.hidden <= 1, `框底边没出卡片(${JSON.stringify(g)})`)
    await page.keyboard.press('Escape')
    await until(async () => (await editor().count()) === 0, { label: 'Esc 收框' })
  })

  await check('RC3', '「这一轮的改动」弹窗:行号 + 评论;底边数的是整篮,「发给 AI」两条一起出去', async () => {
    // 必须排在输入框发送之前:轮次快照挂在「最后那条提问」上,先发一句的话它就挂到新提问去了,
    // 横条指的却还是这一轮,⛁ 里就没有「逐块看」。
    await pushAgentEvent(app, { kind: 'turn-snapshot', runId: TAB, edge: 'start', sha: FROM })
    await pushAgentEvent(app, { kind: 'turn-snapshot', runId: TAB, edge: 'end', sha: TO })
    await sleep(200)
    await page.locator('.chat__body').evaluate((el) => (el.scrollTop = el.scrollHeight))
    await until(async () => (await page.locator('.turnhud__files').count()) === 1, { label: '横条上 ⛁ 那格' })
    await page.locator('.turnhud__files').click()
    await until(async () => (await page.locator('.turnhud__pop[data-anchored="placed"]').count()) === 1, { label: '⛁ 浮层落位' })
    await page.locator('.turnhud__pop .turnfiles__all', { hasText: '逐块看' }).click()
    await until(async () => (await page.locator('.turndiff__hunk').count()) >= 1, { label: '块画出来', timeout: 15_000 })
    const modal = page.locator('.turndiff')
    eq(await page.locator('.turndiff__footcount').textContent(), '1 条评论待发', '一打开底边就数着时间线上那条')
    const row = rowIn(modal, 'MARK_B')
    eq((await row.locator('.diffrow__num').textContent()).trim(), '20', 'MARK_B 的行号')
    await row.hover()
    await row.locator('.diffrow__plus').click()
    await until(async () => (await editor().count()) === 1, { label: '编辑框出现' })
    ok((await page.locator('.rvedit__where').textContent()).includes('f.txt:20'), '框顶上写着 f.txt:20')
    await page.keyboard.type('B 也改')
    await page.keyboard.press('Enter')
    await until(async () => (await page.locator('.turndiff__footcount').textContent()) === '2 条评论待发', { label: '底边 2 条' })
    await page.mouse.move(0, 0)
    await sleep(200)
    await shot(page, shotName('review-turndiff'))
    await page.locator('.turndiff__foot').getByRole('button', { name: '发给 AI' }).click()
    await until(async () => (await page.locator('.turndiff').count()) === 0, { label: '弹窗收掉' })
    await until(async () => (await sends()).length === 1, { label: 'agent:send 收到一条' })
    const [s] = await sends()
    eq(s.tabId, TAB, '发给这条会话')
    eq(
      s.prompt,
      [
        '我在改动上留了 2 条评论,请逐条处理:',
        '',
        '1. f.txt',
        '> + MARK_A',
        '改成常量',
        '',
        '2. f.txt:20',
        '> + MARK_B',
        'B 也改'
      ].join('\n'),
      '一条消息两条评论,按留的先后'
    )
    await until(async () => (await page.locator('.rvbasket').count()) === 0, { label: '篮子清空' })
    await idle()
  })

  await check('RC4', '输入框发一句话:新留的评论拼在后面一起出去,篮子清空', async () => {
    const card = cardOf('f.txt')
    await card.scrollIntoViewIfNeeded()
    eq(await card.locator('.rvcard').count(), 0, '发出去的评论从卡上撤掉了')
    const row = rowIn(card, 'line2')
    await row.hover()
    await row.locator('.diffrow__plus').click()
    await until(async () => (await editor().count()) === 1, { label: '编辑框出现' })
    await page.keyboard.type('这行别删')
    await page.keyboard.press('Enter')
    await until(async () => (await page.locator('.rvbasket__count').count()) === 1, { label: '篮子出现' })
    const input = page.locator('.chat__input[data-active="true"]')
    await input.click()
    await input.fill('按这些改')
    await page.keyboard.press('Enter')
    await until(async () => (await sends()).length === 2, { label: 'agent:send 收到第二条' })
    const s = (await sends())[1]
    eq(s.prompt, ['按这些改', '', '我在改动上留了 1 条评论,请逐条处理:', '', '1. f.txt', '> - line2', '这行别删'].join('\n'), '发出去的原文')
    await until(async () => (await page.locator('.rvbasket').count()) === 0, { label: '篮子清空' })
    const bubble = await page.locator('.chat__body .msg--user').last().textContent()
    ok(bubble.includes('这行别删'), '气泡里看得到评论')
    await idle()
  })

  await check('RC5', '方案:悬停冒 +、评论插在那块底下;不让批准;「让 AI 调整」带上评论', async () => {
    await tidy()
    if (!(await panelOpen(page, 'right'))) await clickPanelToggle(page, '展开预览')
    await page.waitForSelector('.pane--preview .tabbar', { timeout: 10_000 })
    await pushPermission(app, {
      runId: TAB,
      requestId: 'perm-plan-rc',
      tool: 'ExitPlanMode',
      title: '查看执行方案',
      summary: 'AI 已经规划好接下来的步骤,确认后就开始动手。',
      danger: 'normal',
      technical: PLAN_MD,
      allowAlways: false
    })
    await sleep(500)
    if ((await page.locator('.planview__doc').count()) === 0) await page.locator('.planpeek').click()
    await page.waitForSelector('.planview__doc', { timeout: 10_000 })
    const doc = page.locator('.planview__doc')
    const p = doc.locator('p', { hasText: '先改 A 文件' })
    await p.hover()
    await until(async () => (await page.locator('.rvplan__plus').count()) === 1, { label: '+ 冒出来' })
    const geo = await page.evaluate(() => {
      const plus = document.querySelector('.rvplan__plus').getBoundingClientRect()
      const d = document.querySelector('.planview__doc').getBoundingClientRect()
      const para = [...document.querySelectorAll('.planview__doc p')].find((x) => x.textContent.includes('先改')).getBoundingClientRect()
      return { plusL: plus.left, plusR: plus.right, plusT: plus.top, docL: d.left, paraL: para.left, paraT: para.top }
    })
    ok(geo.plusL >= geo.docL && geo.plusR <= geo.paraL, `+ 落在正文左边留白里,不压字(${JSON.stringify(geo)})`)
    ok(Math.abs(geo.plusT - geo.paraT) < 4, '+ 和那一块顶边对齐')
    await page.locator('.rvplan__plus').click()
    await until(async () => (await editor().count()) === 1, { label: '编辑框出现' })
    ok(await focusedIsEditor(), '焦点在编辑框里')
    const slotAfter = await p.evaluate((el) => el.nextElementSibling?.className ?? '')
    eq(slotAfter, 'rvplan-slot', '框插在那段正下方')
    await page.keyboard.type('先改 B')
    await page.keyboard.press('Enter')
    await until(async () => (await page.locator('.rvplan-slot .rvcard').count()) === 1, { label: '卡片出现' })
    const mark = await p.evaluate((el) => getComputedStyle(el).backgroundColor)
    ok(mark !== 'rgba(0, 0, 0, 0)' && mark !== 'transparent', `有评论的那块看得出来(${mark})`)
    const approve = page.locator('.planview__actions .btn:not(.btn--ghost)')
    ok(await approve.isDisabled(), '有评论没发时「批准方案」锁着')
    await page.locator('.planview__note').fill('整体再简单点')
    await page.mouse.move(0, 0)
    await sleep(200)
    await shot(page, shotName('review-plan'))
    await page.locator('.planview__actions .btn--ghost').click()
    await until(async () => (await perms()).length === 1, { label: 'permission-response 收到一条' })
    const [r] = await perms()
    eq(r.id, 'perm-plan-rc', '答的是这份方案')
    eq(r.decision.behavior, 'deny', '是「调整」')
    eq(
      r.decision.message,
      ['整体再简单点', '', '我在方案上留了 1 条评论,请逐条处理:', '', '1. 方案 · 步骤一', '> 先改 A 文件。', '先改 B'].join('\n'),
      '发出去的原文'
    )
    await until(async () => (await page.locator('.planview__decided').count()) === 1, { label: '方案标成已调整' })
    eq(await page.locator('.planview .rvbasket').count(), 0, '篮子清空(没有滞留的评论)')
  })

  await L.app.close()
})

rmSync(dir, { recursive: true, force: true })
report()
