// magit 界面 —— 单测够不到的那几件:真键盘事件、真 IPC、焦点、浮层、虚拟滚动、编辑器桥。
//
// 每条命令落到 git 上的 argv 由 src/main/magit/commands.test.ts 和真 magit 4.5.0 逐条对过,
// 每一屏的字由 render.test.ts 逐字节对过;这里不重复那些,只走「人坐在屏幕前」的那条路。
//
// 跑法:npm run e2e:magit

import { existsSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { api, group, report, ok, eq, sleep, until } from './harness.mjs'
import { driver, launch, magitRepo, openByMouse } from './magit-page.mjs'

group('magit 界面')

const LONG = 3000
const R = magitRepo(), { git } = R
const M = await launch(R), { page } = M
const log = []
page.on('pageerror', (e) => log.push(e.message))
for (const o of [M.app.process().stdout, M.app.process().stderr])
  o?.on('data', (d) => log.push(...String(d).split('\n').filter((l) => l.includes('[magit]'))))
await openByMouse(page)
const { keys, snap, wait, goto, step } = driver(page)
const rect = (sel) => api(page, (s) => { const r = document.querySelector(s).getBoundingClientRect(); return [Math.round(r.left), Math.round(r.right)].join() }, sel)

// ── 这一层本身 ───────────────────────────────────────────────────────────────
await step('A1', '铺满整块 .panes,底下那层照常挂着', async () => {
  eq(await rect('.magit'), await rect('.panes'), '左右缘')
  ok(await page.locator('.editor__tree').count(), '左列还在')
  ok((await snap()).focus, '键盘焦点在这一层里')
})

// `backdrop-filter` 会成为 absolute 的包含块:这一层要是挂回右侧面板里,开着壁纸就缩进右半屏。
await step('A2', '开着壁纸时仍然铺满,不缩回右半屏', async () => {
  await api(page, () => { document.documentElement.dataset.wallpaper = 'on' })
  const [a, b] = [await rect('.magit'), await rect('.panes')]
  await api(page, () => { delete document.documentElement.dataset.wallpaper })
  eq(a, b, '左右缘')
})

await step('A3', '状态页:头几行与各段都在,名字和条数照 magit 写', async () => {
  const { rows } = (await snap()).on
  for (const t of ['Head:     main Local commit', 'Merge:    origin/main Upstream only commit', 'Push:     fork/main', 'Tag:      v1.0', 'Untracked files (2)', 'Unstaged changes (4)', 'Staged changes (4)', 'Stashes (1)'])
    ok(rows.some((r) => r.startsWith(t)), `少了「${t}」:${JSON.stringify(rows.slice(0, 30))}`)
})

// ── 光标与折叠 ───────────────────────────────────────────────────────────────
await step('B1', '单击只挪光标,不展开也不跳走', async () => {
  const n = (await snap()).on.rows.length
  await page.locator('.mg-row', { hasText: 'local.txt' }).first().click({ position: { x: 60, y: 8 } })
  const s = await wait((x) => x.on.cur.includes('local.txt'), '光标落在 local.txt')
  eq(s.on.rows.length, n, '行数')
})

await step('B2', 'n / p / ↓ 走段与行;M-n / M-p 走同级,到头了会说', async () => {
  await goto('Untracked files')
  await keys('M-n')
  eq((await snap()).on.cur, 'Unstaged changes (4)')
  await keys('M-p')
  eq((await snap()).on.cur, 'Untracked files (2)')
  await keys('n')
  ok(!(await snap()).on.cur.startsWith('Untracked files'), 'n 进了段里')
  await keys('p DOWN')
  ok(!(await snap()).on.cur.startsWith('Untracked files'), '↓ 走了一行')
  await goto('Unpulled from')
  await keys('M-n')
  eq((await snap()).note, 'No next section')
})

await step('B3', 'TAB 折 / 展一段;裸 1 / 2 只动当前段,M-1 / M-2 动整屏', async () => {
  await goto('Unstaged changes')
  await keys('TAB')
  ok(!(await snap()).on.rows.some((r) => r.includes('mode.sh')), '折起来了')
  await keys('TAB')
  ok((await snap()).on.rows.some((r) => r.includes('mode.sh')), '又回来了')
  await keys('1')
  ok((await snap()).on.rows.some((r) => r.includes('local.txt')), '1 没动别的段')
  await keys('M-1')
  ok(!(await snap()).on.rows.some((r) => r.includes('local.txt')), 'M-1 把所有段都折了')
  await keys('M-2')
  const { rows } = (await snap()).on
  ok(rows.some((r) => r.includes('local.txt')) && rows.some((r) => r.includes('mode.sh')), 'M-2 全展到文件')
})

await step('B4', '没绑命令的键照 emacs 说 undefined,不是没反应', async () => {
  await keys('"')
  ok(/" is undefined/.test((await snap()).note), (await snap()).note)
})

await step('B5', '外面改了文件会自己刷新,光标不动', async () => {
  await goto('b.js')
  const was = (await snap()).on.cur
  writeFileSync(join(R.dir, 'aaa-outside.txt'), 'x\n')
  const s = await wait((x) => x.on.rows.some((r) => r === 'aaa-outside.txt'), '新文件冒出来')
  eq(s.on.cur, was, '光标那一行')
})

// ── 暂存 / 丢弃 ──────────────────────────────────────────────────────────────
await step('C1', '★ 选中 hunk 里几行按 s:索引里只有那几行', async () => {
  await goto('a.txt')
  await keys('TAB')
  await wait((x) => x.on.rows.includes('-line 3'), 'diff 展开')
  await goto('-line 3')
  await keys('C-SPC C-n s')
  await until(async () => git('diff', '--cached', '--', 'a.txt') !== '', { label: '索引里有了' })
  const d = git('diff', '--cached', '-U0', '--', 'a.txt').split('\n').slice(4).filter((l) => /^[+-]/.test(l))
  eq(d.join('|'), '-line 3|+line three')
})

await step('C2', '★ k 先问一句,n 不丢、y 才丢', async () => {
  const had = readFileSync(join(R.dir, 'b.js'), 'utf8')
  await goto('b.js')
  await keys('k')
  ok(/Discard unstaged changes in "b\.js"\?/.test((await snap()).echo), (await snap()).echo)
  await keys('n')
  eq((await snap()).echo, '', '问话收掉')
  eq(readFileSync(join(R.dir, 'b.js'), 'utf8'), had, '文件没动')
  await keys('k y')
  await until(async () => git('diff', '--', 'b.js') === '', { label: 'b.js 的改动丢掉' })
})

// ── 菜单 ─────────────────────────────────────────────────────────────────────
await step('D1', '★ ? 打开总菜单,里头再开子菜单;C-g 退回上一层,不是整个关掉', async () => {
  await keys('?')
  await wait((x) => x.menu === 'magit-dispatch', '总菜单')
  await keys('l')
  const s = await wait((x) => x.menu === 'magit-log', '子菜单')
  ok(/Limit number of commits/.test(s.menuText), '子菜单带参数')
  await keys('C-g')
  eq((await snap()).menu, 'magit-dispatch')
  await keys('ESC')
  eq((await snap()).menu, null, 'Esc 也是一层一层退')
})

await step('D2', '★ - 开头的参数点亮,菜单不关;不认识的键不会落到底下那一屏', async () => {
  await keys('c - a')
  ok(await page.locator('.mg-item .f-transient-argument', { hasText: '--all' }).count(), '--all 亮了')
  const before = git('status', '--porcelain')
  await keys('k')
  const s = await snap()
  eq(s.menu, 'magit-commit', '菜单还开着')
  eq(s.echo, '', '没有冒出丢弃的问话')
  eq(git('status', '--porcelain'), before)
  await keys('C-g')
})

await step('D3', '★ 参数的值在 minibuffer 里问,提示照原样;问完焦点回到菜单', async () => {
  await keys('l - n') // 第一下清掉默认的 -n256
  await keys('- n')
  await page.waitForSelector('.minibuf', { timeout: 5000 })
  eq((await snap()).ask, '-n:')
  await page.keyboard.type('2')
  await keys('RET')
  ok((await snap()).focus, '焦点回来了')
  await keys('l')
  const s = await wait((x) => /^magit-log/.test(x.on.title), '历史打开')
  eq(s.on.rows.filter((r) => /^[0-9a-f]{7}/.test(r)).length, 2, '只列两条')
  await keys('q')
  ok(/^magit:/.test((await snap()).on.title), 'q 回状态页')
})

// ── 提交 ─────────────────────────────────────────────────────────────────────
await step('E1', '★ c c 打开说明编辑器,旁边摆着这次的 diff;C-c C-c 才真的提交', async () => {
  const head = git('rev-parse', 'HEAD')
  await keys('c c')
  const s = await wait((x) => x.on?.text != null, '编辑器打开')
  eq(s.panes.length, 2, '两个窗口')
  ok(s.panes.some((p) => p.rows.some((r) => r.includes('line three'))), '另一个窗口是暂存的 diff')
  await page.keyboard.type('Probe commit')
  await sleep(200)
  eq(git('rev-parse', 'HEAD'), head, '还没提交')
  await keys('C-c C-c')
  await until(async () => git('log', '-1', '--format=%s') === 'Probe commit', { label: '提交落地' })
  const t = await wait((x) => x.on.rows.some((r) => r.includes('main Probe commit')), '状态页跟着刷新')
  ok(t.focus && t.on.text === null, '编辑器收掉、焦点回来')
})

await step('E2', 'C-c C-k 放弃,仓库一动不动', async () => {
  const head = git('rev-parse', 'HEAD')
  await keys('c w')
  await wait((x) => x.on?.text?.startsWith('Probe commit'), '带着原说明打开')
  await page.keyboard.type('XX ')
  await keys('C-c C-k')
  await wait((x) => x.on?.text == null, '编辑器收掉')
  eq(git('rev-parse', 'HEAD'), head)
})

// ── 变基 ─────────────────────────────────────────────────────────────────────
await step('F1', '★ r i:清单停在那儿等人排,M-n 挪一行、k 划掉一行,C-c C-c 才跑', async () => {
  git('stash', '-q', '-u')
  for (const n of [1, 2, 3]) {
    writeFileSync(join(R.dir, `r${n}.txt`), `${n}\n`)
    git('add', '.')
    git('commit', '-qm', `Rebase ${n}`)
  }
  await keys('g l l')
  await wait((x) => x.on.rows.some((r) => r.includes('Rebase 3')), '历史里有新提交')
  await goto('Rebase 1')
  await keys('r i')
  const s = await wait((x) => x.on.rows.some((r) => /^pick [0-9a-f]+ .*Rebase 1/.test(r)), '清单打开')
  ok(s.on.rows.findIndex((r) => r.includes('Rebase 1')) < s.on.rows.findIndex((r) => r.includes('Rebase 3')), '从旧到新')
  await keys('M-n')
  await goto('Rebase 3')
  await keys('C-k')
  await keys('C-c C-c')
  await until(async () => !existsSync(join(R.dir, '.git/rebase-merge')) && !git('log', '-3', '--format=%s').includes('Rebase 3'), { label: '变基跑完' })
  eq(git('log', '-2', '--format=%s').replace('\n', '|'), 'Rebase 1|Rebase 2')
  await keys('q')
})

// ── 虚拟滚动 ─────────────────────────────────────────────────────────────────
await step('G1', `★ ${LONG} 行的 diff:DOM 里只挂一窗,滚动条按全长算,M-> 真到最后一行`, async () => {
  git('stash', 'pop', '-q')
  writeFileSync(join(R.dir, 'zlong.txt'), Array.from({ length: LONG }, (_, i) => `row ${i + 1}\n`).join(''))
  git('add', 'zlong.txt')
  await keys('g')
  await goto('zlong.txt')
  await keys('TAB')
  const s = await wait((x) => x.on.rows.includes('+row 1'), '长 diff 展开')
  ok(s.on.rows.length < 200, `挂了 ${s.on.rows.length} 行`)
  ok(s.on.height > LONG * 15, `全长 ${s.on.height}px`)
  await goto(`@@ -0,0 +1,${LONG} @@`)
  await keys('n')
  const e = await wait((x) => !x.on.rows.includes('+row 1') && x.on.curRow > LONG, '跳过整个 hunk')
  ok(e.on.rows.includes(`+row ${LONG}`), '最后一行挂出来了')
  await goto('zlong.txt')
  await keys('TAB')
})

await step('G2', '★ 翻到底、C-l 把末行顶到上沿:首行贴着上沿,空的只会在下面', async () => {
  // 屏幕上真看得见的行(不是 DOM 里挂着的):第一行离上沿多远、一共几行、光标在不在里头。
  const seen = () => api(page, () => {
    const p = document.querySelector('.mg-pane.is-on'), b = p.querySelector('.mg-body').getBoundingClientRect()
    const l = [...p.querySelectorAll('.mg-row')].filter((r) => { const x = r.getBoundingClientRect(); return x.bottom > b.top + 1 && x.top < b.bottom - 1 })
    return { gap: l.length ? Math.round(l[0].getBoundingClientRect().top - b.top) : 9999, n: l.length, cur: l.some((r) => r.querySelector('.mg-cur')) }
  })
  await goto('zlong.txt')
  await keys('TAB')
  await wait((x) => x.on.rows.includes('+row 1'), '长 diff 展开')
  await keys('M-> M-v')
  let s
  for (let i = 0; i < 6; i++) { await keys('C-v'); s = await snap(); if (s.note === 'End of buffer') break }
  eq(s.note, 'End of buffer', '翻到底')
  const end = await seen()
  ok(end.gap <= 0 && end.cur, `翻到底:${JSON.stringify(end)}`)
  await keys('M-> C-l C-l')
  const top = await seen()
  ok(top.gap <= 0 && top.cur && top.n === 1, `末行顶到上沿:${JSON.stringify(top)}`)
  await keys('M-v')
  const back = await seen()
  ok(back.gap <= 0 && back.cur && back.n > 10, `再翻回来:${JSON.stringify(back)}`)
  await goto('zlong.txt')
  await keys('TAB')
})

// ── 其余几屏 ─────────────────────────────────────────────────────────────────
await step('H1', '$ 列出真跑过的 git;q 关掉它,不退出 magit', async () => {
  await keys('$')
  const s = await wait((x) => /^magit-process/.test(x.on.title), '进程屏')
  ok(s.on.rows.some((r) => /git .*stash|git .*rebase/.test(r)), s.on.rows.slice(0, 6).join(' / '))
  await keys('q')
  ok(/^magit:/.test((await snap()).on.title), '回状态页')
})

await step('H2', '★ C-w 复制光标处的东西:停在提交上是完整 sha', async () => {
  await goto('Rebase 2')
  await keys('C-w')
  const s = await snap()
  eq(s.note, git('log', '-1', '--format=%H', '--grep=Rebase 2'), '回显')
  eq(await M.app.evaluate(({ clipboard }) => clipboard.readText()), s.note, '剪贴板')
})

await step('H3', 'y 列出引用,RET 进分支的历史', async () => {
  await keys('y y')
  const s = await wait((x) => /^magit-refs/.test(x.on.title), '引用屏')
  ok(s.on.rows.some((r) => r.startsWith('Branches')) && s.on.rows.some((r) => r.includes('origin/main') || r.startsWith('Remote fork')), s.on.rows.join(' / '))
  await keys('q')
})

// ── 出口 ─────────────────────────────────────────────────────────────────────
await step('I1', '★ q 收掉整层,焦点落回经典面板;再打开,光标和折叠原样', async () => {
  await goto('Stashes')
  await keys('TAB')
  const was = (await snap()).on
  await keys('q')
  await wait((x) => !x.open, '收掉')
  await page.waitForSelector('.gitpanel__magit')
  await page.locator('.gitpanel__magit').click()
  const s = await wait((x) => x.on?.rows.length > 5, '重开')
  eq(s.on.cur, was.cur, '光标')
  eq(s.on.top, was.top, '滚动位置')
  eq(s.on.rows.at(-1), was.rows.at(-1), '折叠')
})

await step('I2', 'RET 停在文件上:收掉这一层,编辑器打开那个文件', async () => {
  await goto('a.txt')
  await keys('RET')
  await wait((x) => !x.open, '收掉')
  await page.locator('.editor .view-line', { hasText: 'line 2' }).first().waitFor({ timeout: 10_000 })
})

ok(M.cspErrors.length === 0, `CSP 违规:${M.cspErrors.join(' | ')}`)
await step('Z1', '全程没有渲染报错,主进程也没拒过一条命令', () => eq([...new Set(log)].join(' | '), ''))
await M.app.close()
process.exit(report() ? 0 : 1)
