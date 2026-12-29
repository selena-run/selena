// ─────────────────────────────────────────────────────────────────────────────
// 磁盘变了之后编辑器怎么跟 —— `refreshFromDisk` 那条路的真机探针
// ─────────────────────────────────────────────────────────────────────────────
//
// `editor/index.tsx` 的 watcher 回调在**发 `fs.read` 之前**查了一次 `dirty`(别冲掉没存的
// 改动),但 `fs.read` 是异步的:请求在路上的那段时间里人完全可能又改了一笔。那时候
// `.then` 里拿回来的是**上一次**的磁盘内容,`setContent` 下去就把刚改的冲掉了,而 800ms 后
// 自动保存再把被冲掉的版本写回磁盘 —— 表现是"改了,文件却一个字节没变",没有任何报错。
//
// 代码视图里人手速度撞不上这个窗口(敲一个字到下一个字之间隔着几十毫秒,而且不会自动连着
// 存两次);md 预览里点两下按钮就是连着两笔写,撞得到 —— 2026-09-24 md-block-ops-probe 的
// MBO-6 就是这么红的(等了 8s 没落盘),当时在探针里加了一记 sleep 绕过去。
//
// 这一份钉三件事,缺一不可:
//   · EW-1 不脏的时候磁盘变了**要**跟(修这个缺陷最容易顺手堵死的就是这条正路);
//   · EW-2 脏的时候磁盘变了**不许**跟(既有的那道闸,代码视图靠它);
//   · EW-3 连着两笔写,第二笔不许被冲掉(缺陷本身)。
//
// 用法:node e2e/build-if-stale.mjs && node e2e/editor-watcher-probe.mjs

import { mkdtempSync, writeFileSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { api, check, eq, launchApp, ok, report, sleep, until, clickPanelToggle } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const dir = mkdtempSync(join(tmpdir(), 'selena-edwatch-'))
const TXT = join(dir, 'code.txt')
const DOC = join(dir, 'doc.md')

const TXT0 = '第一行\n第二行\n'
const MD = ['# 靶子', '', '| 列一 | 列二 |', '| --- | --- |', '| 甲 | 乙 |', ''].join('\n')
writeFileSync(TXT, TXT0)
writeFileSync(DOC, MD)

const disk = (p) => readFileSync(p, 'utf8')

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': {
      projects: [{ id: 'pW', name: '磁盘跟随', kind: 'opened', dir }],
      currentProjectId: 'pW'
    },
    'selena-state.json': { version: 1, tabs: [], activeTabId: null }
  }
})
const page = M.page

await api(page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['pW'])))
await page.reload()
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(800)
await clickPanelToggle(page, '展开预览')
await page.locator('.tab--code').first().click()
await page.waitForSelector('.editor[data-project="pW"]', { timeout: 20_000 })

const EDITOR = '.editor[data-project="pW"]'
const VIEW = `${EDITOR} .editor__mdview`
const BOX = `${EDITOR} .mdview-edit`
const INPUT = `${BOX} .mdview-edit__input`

const open = (name) => page.locator(`${EDITOR} .ftree__row`, { hasText: name }).first().click()
/** monaco 里现在显示的文本。靶子只有两行,不会被虚拟化截断。 */
const shown = () =>
  api(page, () => {
    const el = document.querySelector('.editor .monaco-editor .view-lines')
    // 每个 .view-line 是一行;monaco 用不换行的 span,行之间得自己补 \n
    return el ? [...el.querySelectorAll('.view-line')].map((l) => l.textContent).join('\n') : null
  })

// ── 缺陷本身 ────────────────────────────────────────────────────────────────────
// 预览里连着两笔写。第一笔落盘 → watcher 那一跳在路上 → 这中间第二笔写下去 →
// 修之前:`.then` 拿着**第一笔之后**的磁盘内容 setContent,把第二笔冲掉,自动保存再把
// 被冲掉的版本写回去,磁盘看着只有第一笔。
await check('EW-3', '★ 连着两笔写 ⇒ 两笔都在磁盘上(watcher 不许拿路上的旧内容回冲)', async () => {
  await open('doc.md')
  await page.waitForSelector(VIEW, { timeout: 15_000 })
  const cell = (n) => `${VIEW} tbody td:nth-child(${n})`

  await page.locator(cell(1)).first().dblclick()
  await page.waitForSelector(INPUT, { timeout: 5_000 })
  await page.locator(INPUT).press('Control+a')
  await page.locator(INPUT).type('甲改过')
  await page.keyboard.press('Enter')
  await until(async () => disk(DOC) !== MD, { label: '第一笔落盘', timeout: 12_000 })

  // ⚠️ 这里**故意不等** —— 等的话就是在绕开缺陷,而不是在验它。
  await page.locator(cell(2)).first().dblclick()
  await page.waitForSelector(INPUT, { timeout: 5_000 })
  await page.locator(INPUT).press('Control+a')
  await page.locator(INPUT).type('乙改过')
  await page.keyboard.press('Enter')
  await until(async () => disk(DOC).includes('乙改过'), { label: '第二笔落盘', timeout: 12_000 })

  // 两笔都得在。修之前这里是"第一笔在、第二笔没了"。
  await sleep(1500) // 让 watcher 那一跳彻底走完,再看最终态
  eq(disk(DOC), MD.replace('| 甲 | 乙 |', '| 甲改过 | 乙改过 |'), '整份文件')
})

await open('code.txt')
await page.waitForSelector(`${EDITOR} .monaco-editor`, { timeout: 20_000 })
await until(async () => (await shown())?.includes('第一行'), { label: '文件打开了', timeout: 15_000 })

await check('EW-1', '★ 没有未存改动时,别人改了磁盘 ⇒ 编辑器跟着换成新内容', async () => {
  writeFileSync(TXT, '别人改过的第一行\n第二行\n')
  await until(async () => (await shown())?.includes('别人改过的第一行'), {
    label: '编辑器跟上了',
    timeout: 15_000
  })
  eq(await page.locator(`${EDITOR} .editor__dot`).count(), 0, '不该被标成脏的(这是磁盘版本,不是人改的)')
})

await check('EW-2', '有未存改动时,别人改了磁盘 ⇒ **不许**冲掉人敲的字', async () => {
  await page.locator(`${EDITOR} .monaco-editor .view-lines`).click()
  await page.keyboard.press('Control+End')
  await page.keyboard.type('我敲的一行')
  await until(async () => (await shown())?.includes('我敲的一行'), { label: '敲进去了' })
  writeFileSync(TXT, '第三方又改了一次\n第二行\n')
  // 给 watcher 足够的时间跳完(主进程 150ms 去抖 + 渲染端那层)
  await sleep(1500)
  ok((await shown())?.includes('我敲的一行'), '人敲的字还在')
  ok(!(await shown())?.includes('第三方又改了一次'), '磁盘那版没被灌进来')
})

report()
await M.app.close()
