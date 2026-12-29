// helm 那块面板**自己的**契约:候选 × 动作(⌃Z)、标记批量(⌃⎵)、Esc 两档、输入行不跳。
//
// 为什么必须真跑:
//   ① `renderer/emacs/helm.ts` 那 18 条单测覆盖的是**纯函数**(压平、⌃O 到头、picksFor)。
//      「按 ⌃Z 之后列表整块换成动作、位置不动」这类事只有真 DOM 量得出来。
//   ② **输入行不跳**是这一批的起因(用户 2026-08-17 报的:「M-x 面板输入的位置会随着
//      筛选项的变化而跳动」)。判据只能是"筛之前和筛之后,输入框的 y 是同一个数" ——
//      jsdom 没有布局,量不了。
//   ③ Esc 两档(动作态 → 退回候选;候选态 → 关面板)是**状态机 × 取消链**的交界,
//      两边各自有单测,而它们接得对不对没有别的地方看得见。
//
// ⚠️ 开面板走 channel,不走键盘:page.keyboard 到不了主进程的 before-input-event(见
//    e2e/emacs-keys-probe 顶上那段)。`⌃X ⌃F` 那条链路由 emacs-keys-probe 的 E1b 守着。
//
// 两块面板:H 开头的用「项目里找文件」(⌥M p f,三档),F 开头的用「找文件」(⌃X ⌃F,逐级走
// 目录)。期望的行为来自真 helm:设计文档。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/helm-probe.mjs

import { existsSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { api, check, eq, group, launchApp, ok, report, settleAnimations, sleep, until } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('helm · 候选 × 动作 · 标记批量')

const P = projects()
// 五个名字里都带 `zeta` 的文件 + 一堆别的:好让"打字筛下去"是可观察的变化,
// 而且筛完之后**行数明显变少** —— 输入行不跳那条就是靠这个落差量出来的。
mkdirSync(join(P.dirA, 'src', 'deep'), { recursive: true })
for (let i = 0; i < 5; i++) writeFileSync(join(P.dirA, 'src', `zeta-${i}.ts`), `export const z = ${i}\n`)
for (let i = 0; i < 20; i++) writeFileSync(join(P.dirA, 'src', 'deep', `other-${i}.ts`), `// ${i}\n`)

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': {
      version: 1,
      tabs: [
        {
          id: 't1',
          title: '对话 1',
          model: '',
          effort: 'medium',
          mode: 'manual',
          projectId: 'pA',
          sessionId: null,
          log: []
        }
      ],
      activeTabId: 't1',
    }
  }
})
const page = M.page
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

/**
 * 关干净。
 *
 * ⚠️ **一记 Escape 不一定关得掉** —— Esc 在 helm 里是两档的(动作态先退回候选)。
 * 上一条用例如果停在动作态,单按一下只是退回来,面板还在。2026-08-17 H4 那条红就是
 * 这么来的:报错指向"等 .helm 消失超时",看着像"第二记 Esc 关不掉面板",实际是**上一条
 * 用例的残留**被这里的清理吞了一下。所以按到它真没了为止,而不是假定按一下就行。
 */
async function closeHelm() {
  for (let i = 0; i < 4 && (await page.locator('.helm').count()); i++) {
    await page.keyboard.press('Escape')
    await sleep(150)
  }
  await eq(await page.locator('.helm').count(), 0, '前置:上一条用例的面板已经关干净')
}

/**
 * 把「项目里找文件」开出来(见文件头:走 channel,不走键盘)。
 *
 * ⚠️ 收尾那记 `settleAnimations` 不是保险,是**必需**:`.helm` 有 `overlay-in`/`layer-in`,
 * 动画途中盒子还在往上走 —— 那会儿量到的 447 和稳定之后的 443 差 4px,于是"打字前后 y
 * 不等"就成了假红(2026-08-17 H2/H3 都是栽在这里)。
 */
async function openHelm() {
  await closeHelm()
  await M.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.send('shortcut:quick-open')
  })
  await page.waitForSelector('.helm__input', { timeout: 8000 })
  await page.waitForSelector('.helm__row', { timeout: 8000 })
  await settleAnimations(page, '.helm')
}

/** 输入行此刻的 y(取整:亚像素抖动不是"跳")。 */
const inputY = () =>
  api(page, () => Math.round(document.querySelector('.helm__input').getBoundingClientRect().top))

const rowCount = () => page.locator('.helm__row').count()

// ─────────────────────────────────────────────────────────────────────────────
// H1 对照组 —— 面板开得出来,而且列得出东西
// ─────────────────────────────────────────────────────────────────────────────
await check('H1', '对照组:面板开出来并列出了文件', async () => {
  await openHelm()
  const n = await rowCount()
  ok(n > 5, `列出了 ${n} 行`)
  eq(await page.locator('.helm__prompt').textContent(), '项目里找文件', '输入行最左那个名字')
})

// ─────────────────────────────────────────────────────────────────────────────
// H2 ★★ 输入行不跳 —— 这一批的起因
// ─────────────────────────────────────────────────────────────────────────────
//
// 用户原话:「当前 M-x 面板输入的位置会随着筛选项的变化而跳动,很不舒服」。
// 根因是 `max-height` + 贴底:候选少了盒子就矮,而盒子贴着窗口下缘 ⇒ 顶边往下走。
// 修法是**把高度写死**(见 styles.css 的 .helm__box)。
//
// ⚠️ 判据必须是 y **完全相等**,不是"差得不多":这条量的是布局模型,不是手感。
await check('H2', '★★ 打字把候选筛掉一大半,输入行的 y 一个像素都不动', async () => {
  await openHelm()
  const before = await inputY()
  const n0 = await rowCount()

  await page.locator('.helm__input').type('zeta')
  await sleep(300)
  const n1 = await rowCount()
  ok(n1 < n0, `前置:筛完该少很多(${n0} → ${n1})`)
  ok(n1 > 0, `前置:不能筛成 0 条(那样量的就不是同一件事了)`)
  eq(await inputY(), before, '输入行的 y')

  // 反向再来一次:删回去,y 还是那个数。
  for (let i = 0; i < 4; i++) await page.keyboard.press('Backspace')
  await sleep(300)
  eq(await inputY(), before, '删回去之后输入行的 y')
})

// ─────────────────────────────────────────────────────────────────────────────
// H3 ★ ⌃Z = 「这一条还能怎么用」(2026-11-11 之前是 ⇥,⇥ 让给了「看一眼」)
// ─────────────────────────────────────────────────────────────────────────────
//
// 位置不动、列表整块换掉、抬头改写成"你正在对哪一条选动作" —— 弹二级菜单的话它会盖住
// 候选,而"我刚才选的是哪一条"必须一直看得见。
await check('H3', '★ ⌃Z 把列表整块换成动作,而且输入行仍然不动', async () => {
  await openHelm()
  const y = await inputY()
  await page.locator('.helm__input').type('zeta')
  await sleep(300)

  await page.keyboard.press('Control+z')
  await sleep(200)
  const acts = await page.locator('.helm__act').count()
  eq(acts, 7, '「文件」源的动作条数(打开 / @ / 复制路径 / 搜目录 / 改名 / 复制到 / 回收站)')
  eq(await rowCount(), 0, '动作态下候选行数 —— 是**换掉**不是**盖住**')
  const line = await page.locator('.helm__actline').textContent()
  ok(line.includes('zeta'), `抬头要点出是对哪一条(实际「${line}」)`)
  eq(await inputY(), y, '动作态下输入行的 y')

  // 同一记 ⌃Z 退回来 —— 进出是同一个键。
  await page.keyboard.press('Control+z')
  await sleep(200)
  eq(await page.locator('.helm__act').count(), 0, '再按 ⌃Z 退出动作态')
  ok((await rowCount()) > 0, '候选回来了')
  eq(await page.locator('.helm__input').inputValue(), 'zeta', '查询串还在')

  // 对照组:「文件」源没有「看一眼」,⇥ 保留原来的行为(多种用法 ⇒ 摆菜单)。
  // 这条红了说明 ⇥ 被无条件改成了 follow,在没东西可看的源上成了死键。
  await page.keyboard.press('Tab')
  await sleep(200)
  eq(await page.locator('.helm__act').count(), 7, '没有 follow 的源上 ⇥ 仍摆动作菜单')
  await page.keyboard.press('Escape')
  await sleep(150)
})

// ─────────────────────────────────────────────────────────────────────────────
// H4 ★★ Esc 两档:动作态先退回候选,再按才关
// ─────────────────────────────────────────────────────────────────────────────
//
// helm 的 C-g 在 action buffer 里也是退回来。"我刚才选的是哪一条"不该被一记 Esc 连同
// 面板一起丢掉 —— 而且退回来之后**查询串还在**(退的是动作菜单,不是这次搜索)。
await check('H4', '★★ Esc 第一下退回候选(查询串还在),第二下才关面板', async () => {
  await openHelm()
  await page.locator('.helm__input').type('zeta')
  await sleep(300)
  await page.keyboard.press('Control+z')
  await sleep(200)
  ok((await page.locator('.helm__act').count()) > 0, '前置:此刻在动作态')

  await page.keyboard.press('Escape')
  await sleep(200)
  eq(await page.locator('.helm__act').count(), 0, '第一下之后动作菜单没了')
  ok((await rowCount()) > 0, '候选回来了')
  eq(await page.locator('.helm__input').inputValue(), 'zeta', '查询串还在')

  await page.keyboard.press('Escape')
  await page.waitForSelector('.helm', { state: 'detached', timeout: 4000 })
  eq(await page.locator('.helm').count(), 0, '第二下之后面板关了')
})

// ─────────────────────────────────────────────────────────────────────────────
// H5 ★ ⌃⎵ 标记 —— 本仓的第一个多选
// ─────────────────────────────────────────────────────────────────────────────
//
// 两件事一起验:标完**自动下移一条**(helm 的 C-SPC 就是这样,连标三条是三下同一个键),
// 以及标记槽**恒占位**(那一列没标时透明但仍占宽 —— 不占位的话标一条整个列表横跳一格)。
await check('H5', '★ ⌃⎵ 连按三下标三条,而且列表不横跳', async () => {
  await openHelm()
  await page.locator('.helm__input').type('zeta')
  await sleep(300)
  const x0 = await api(page, () =>
    Math.round(document.querySelector('.helm__main').getBoundingClientRect().left)
  )

  for (let i = 0; i < 3; i++) {
    await page.keyboard.press('Control+ ')
    await sleep(120)
  }
  eq(await page.locator('.helm__row.is-marked').count(), 3, '标上的行数')
  const x1 = await api(page, () =>
    Math.round(document.querySelector('.helm__main').getBoundingClientRect().left)
  )
  eq(x1, x0, '主列的左边缘 —— 标记槽恒占位,标了不该横跳')

  // 页脚要把"这一下会作用在几条上"说出来 —— 那是标记态唯一的安全绳。
  const foot = await page.locator('.helm__marked').textContent()
  ok(foot.includes('3'), `页脚该写着 3 条(实际「${foot}」)`)
})

// ─────────────────────────────────────────────────────────────────────────────
// H6 ★★ 标记 + 动作 = 批量:三条一次 @ 进对话
// ─────────────────────────────────────────────────────────────────────────────
//
// 这是 helm 相对 vertico / ivy 的**全部差别**落地的那一下。判据取的是最终产物
// (composer 上挂了几个附件),不是中间状态 —— 中间状态对不对不重要,东西到没到才重要。
await check('H6', '★★ 标三条 → ⌃Z → 打字筛到「@ 进对话」→ 回车:三个文件一次挂进对话', async () => {
  await openHelm()
  await page.locator('.helm__input').type('zeta')
  await sleep(300)
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press('Control+ ')
    await sleep(120)
  }
  await page.keyboard.press('Control+z')
  await sleep(200)
  // 照 helm:动作菜单里打字是**筛动作**,回车才执行。
  await page.keyboard.type('@')
  await sleep(150)
  eq(await page.locator('.helm__act').count(), 1, '打「@」之后只剩一条动作')
  ok(await page.locator('.helm').count(), '打字不执行')
  await page.keyboard.press('Enter')
  await page.waitForSelector('.helm', { state: 'detached', timeout: 4000 })
  await sleep(400)

  const names = await api(page, () =>
    [...document.querySelectorAll('.composer__attachments .composer__chip')].map((e) =>
      (e.getAttribute('title') ?? '').trim()
    )
  )
  eq(names.length, 3, `挂上的附件数(实际:${JSON.stringify(names)})`)
  ok(
    names.every((n) => n.includes('zeta')),
    `挂上的该都是 zeta-*(实际:${JSON.stringify(names)})`
  )
})

// ─────────────────────────────────────────────────────────────────────────────
// H7 ⌃O / ⌥O 换源**绕回**(helm-move-selection-always-previous/next-source)
// ─────────────────────────────────────────────────────────────────────────────
const activeAt = () =>
  api(page, () => [...document.querySelectorAll('.helm__row')].findIndex((r) => r.classList.contains('is-active')))
await check('H7', '⌃O 只有一个源时绕回到它自己的第一条', async () => {
  await openHelm()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await sleep(150)
  eq(await activeAt(), 2, '前置:高亮走到第 3 行')
  await page.keyboard.press('Control+o')
  await sleep(200)
  eq(await activeAt(), 0, '⌃O 之后高亮的行号')
})

await check('H8', '★ F2 直接执行第 2 个动作;⌃K 清空整条;动作态 ⌃G 整块关', async () => {
  await openHelm()
  await page.keyboard.type('zeta-1')
  await sleep(300)
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('Control+k')
  await sleep(200)
  eq(await page.locator('.helm__input').inputValue(), '', '⌃K 清的是整条,不是光标往后')

  await page.keyboard.press('Control+z')
  await sleep(150)
  ok((await page.locator('.helm__act').count()) > 0, '前置:动作态')
  await page.keyboard.press('Control+g')
  await sleep(300)
  eq(await page.locator('.helm').count(), 0, '动作态 ⌃G 一下就整块关掉')

  const before = await page.locator('.composer__attachments .composer__chip').count()
  await openHelm()
  await page.keyboard.type('plain.txt')
  await sleep(300)
  await page.keyboard.press('F2')
  await page.waitForSelector('.helm', { state: 'detached', timeout: 4000 })
  await sleep(300)
  eq(await page.locator('.composer__attachments .composer__chip').count(), before + 1, 'F2 = @ 进对话')
})

// ═════════════════════════════════════════════════════════════════════════════
// F 组:⌃X ⌃F 逐级走目录
// ═════════════════════════════════════════════════════════════════════════════
async function openFind() {
  await closeHelm()
  await M.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.send('shortcut:helm-command', 'find-file')
  })
  await page.waitForSelector('.helm__row', { timeout: 8000 })
  await settleAnimations(page, '.helm')
}
const val = () => page.locator('.helm__input').inputValue()
const mains = () => api(page, () => [...document.querySelectorAll('.helm__row .helm__main')].map((e) => e.textContent.trim()))
const activeMain = () => api(page, () => document.querySelector('.helm__row.is-active .helm__main')?.textContent.trim() ?? null)
const inInput = () => api(page, () => document.activeElement?.classList.contains('helm__input') ?? false)
const openedPath = () =>
  api(page, () => document.querySelector('.editor[data-project="pA"] .editor__path')?.getAttribute('title')?.split('\n')[0] ?? null)

await check('F1', '★ 回车走进目录(面板不关),⌃L 退回上一级、停在刚离开的那个上', async () => {
  await openFind()
  eq(await page.locator('.helm__prompt').textContent(), '找文件', '面板名')
  eq(await val(), '', '没打开过文件 ⇒ 从项目根起步')
  eq(JSON.stringify(await mains()), JSON.stringify(['.', 'notes.md', 'plain.txt', 'src']), '根下没有 ..')
  await page.keyboard.type('src')
  await sleep(250)
  await page.keyboard.press('Enter')
  await sleep(300)
  eq(await val(), 'src/', '走进去之后的输入框')
  eq(
    JSON.stringify(await mains()),
    JSON.stringify(['.', '..', 'deep', ...[0, 1, 2, 3, 4].map((i) => `zeta-${i}.ts`)]),
    '里面那一级:. 和 .. 在最前,其余按字母'
  )
  await page.keyboard.press('Control+l')
  await sleep(300)
  eq(await val(), '', '⌃L 之后的输入框')
  eq(await activeMain(), 'src', '⌃L 之后停在刚离开的目录上')
})

await check('F2', '★★ ⇥ 第一次补全、第二次打开而面板不关,焦点还在输入框', async () => {
  await openFind()
  await page.keyboard.type('src/zeta-3')
  await sleep(300)
  await page.keyboard.press('Tab')
  await sleep(250)
  eq(await val(), 'src/zeta-3.ts', '第一次 ⇥ 补全')
  await page.keyboard.press('Tab')
  await until(async () => (await openedPath()) === 'src/zeta-3.ts', { label: '第二次 ⇥ 打开文件', timeout: 15_000 })
  await sleep(500)
  eq(await page.locator('.helm').count(), 1, '面板还开着')
  ok(await inInput(), '焦点还在 helm 输入框(编辑器打开文件时会抢)')
  await page.keyboard.type('x')
  await sleep(200)
  eq(await val(), 'src/zeta-3.tsx', '接着打字进得去')
})

await check('F3', '★ 再开时从手上那个文件的目录起步,并停在它身上', async () => {
  await openFind()
  eq(await val(), 'src/', '起点目录')
  eq(await activeMain(), 'zeta-3.ts', '停在手上那个文件')
  const [n, at] = [(await mains()).length, await activeAt()]
  ok(at === n - 2, `高亮在第 ${at} 行(共 ${n})`)
})

await check('F4', '★★ 没有同名的就给「新建」,连同还没有的目录一起建', async () => {
  await openFind()
  await page.keyboard.type('fresh/a/new.ts')
  await sleep(400)
  const heads = await api(page, () => [...document.querySelectorAll('.helm__src .nm')].map((e) => e.textContent.trim()))
  eq(JSON.stringify(heads), JSON.stringify(['新建']), '此刻只有「新建」那一档')
  await page.keyboard.press('Enter')
  await until(async () => (await openedPath()) === 'src/fresh/a/new.ts', { label: '建好并打开', timeout: 15_000 })
  ok(existsSync(join(P.dirA, 'src/fresh/a/new.ts')), '盘上真有这个文件')
})

await check('F5', '★★ ⌥⇧D 先列出来问:Esc 一个都不动,回车才进回收站', async () => {
  const gone = [0, 1].map((i) => join(P.dirA, 'src', `zeta-${i}.ts`))
  // 跑 e2e 的 Linux 没有系统回收站,shell.trashItem 恒失败 —— 换成真删,量的是"问了没有、动了哪几个"。
  await M.app.evaluate(({ shell }) => {
    shell.trashItem = async (p) => process.getBuiltinModule('fs').rmSync(p, { recursive: true })
  })
  const mark = async () => {
    await openFind()
    await page.keyboard.press('Control+k')
    await page.keyboard.type('src/zeta')
    await sleep(300)
    await page.keyboard.press('Control+ ')
    await sleep(100)
    await page.keyboard.press('Control+ ')
    await sleep(100)
    await page.keyboard.press('Alt+Shift+D')
    await until(async () => (await page.locator('.helm__prompt').textContent().catch(() => '')) !== '找文件', { label: '确认单' })
    await sleep(200)
    eq(JSON.stringify(await mains()), JSON.stringify(['src/zeta-0.ts', 'src/zeta-1.ts']), '确认单上列的')
  }
  await mark()
  await page.keyboard.press('Escape')
  await sleep(400)
  ok(gone.every((p) => existsSync(p)), 'Esc:两个文件都还在')
  await mark()
  await page.keyboard.press('Enter')
  await until(async () => gone.every((p) => !existsSync(p)), { label: '两个都进了回收站', timeout: 8000 })
  ok(existsSync(join(P.dirA, 'src', 'zeta-2.ts')), '没标的那个还在')
})

await M.app.close()
process.exit(report() ? 0 : 1)
