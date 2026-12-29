// ─────────────────────────────────────────────────────────────────────────────
// md 预览里点任务框改源文件(「预览页可编辑」阶段 0)—— 真机探针
// ─────────────────────────────────────────────────────────────────────────────
//
// 2026-09-24 用户:「我希望 md 的预览页面可以编辑」。第一档只接任务框
// (`- [ ] 写完` 点一下勾上,直接改磁盘上那份 .md)。
//
// 为什么单测不够:md-task-click.test.tsx 跑在 jsdom 里,验到的只是「onEdit 收到了什么」。
// 这条链路真正的后半段一个字都没进那份测试:
//
//   · onEdit → setContent/setDirty → **auto-save 800ms** → IPC → 磁盘。中间任何一环没接上,
//     屏幕上都照样勾着 —— 这正是最坏的那种"看起来成功了"(reloading 之后才发现没存)。
//   · 点完之后正文的 innerHTML 会被 React 整片重写。**滚动位置**能不能保住只有真布局知道
//     (jsdom 里 scrollTop 永远是 0)。保不住的表现是"点一下,文档弹回顶上"。
//   · 那个 layout effect 故意没写依赖数组,靠"每次渲染后重跑"把 `disabled=false` 补回去。
//     补不上的表现是"第一下能点,第二下点不动了"。
//
// 用法:node e2e/build-if-stale.mjs && node e2e/md-task-toggle-probe.mjs
//       (不需要 xvfb-run 前缀 —— harness.mjs 自己 import 了 xvfb.mjs)

import { mkdtempSync, writeFileSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { api, check, eq, launchApp, ok, report, sleep, until, clickPanelToggle } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const dir = mkdtempSync(join(tmpdir(), 'selena-mdtask-'))
const DOC = join(dir, 'doc.md')

/**
 * 靶子:三个任务框,**第三个必须在一屏以下** —— 滚动位置保不保得住只有滚下去之后才量得出来。
 * 中间夹一段代码块里的假任务框:扫描器要是把它算进去,后面每个框的 offset 都会串位,
 * 而串位之后点第三个改的是第二个 —— 那一条正是这支探针存在的理由。
 */
const MD = [
  '# 任务框探针靶子',
  '',
  '- [ ] 第一件',
  '- [x] 第二件(一开始就勾着)',
  '',
  '```md',
  '- [ ] 代码块里的假框(不该被算进去)',
  '```',
  '',
  ...Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 行垫场正文,用来把下面那个框推到一屏以下。\n`),
  '## 靠下的一节',
  '',
  '- [ ] 第三件',
  ''
].join('\n')
writeFileSync(DOC, MD)

/** 磁盘上**此刻**那份 doc.md。功能的全部意义都在这个函数的返回值里。 */
const disk = () => readFileSync(DOC, 'utf8')

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': {
      projects: [{ id: 'pT', name: '任务框', kind: 'opened', dir }],
      currentProjectId: 'pT'
    },
    'selena-state.json': { version: 1, tabs: [], activeTabId: null }
  }
})
const page = M.page

await api(page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['pT'])))
await page.reload()
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(800)
await clickPanelToggle(page, '展开预览')
await page.locator('.tab--code').first().click()
await page.waitForSelector('.editor[data-project="pT"]', { timeout: 20_000 })

const EDITOR = '.editor[data-project="pT"]'
const VIEW = `${EDITOR} .editor__mdview`
const BOX = `${VIEW} input[type="checkbox"]`

await page.locator(`${EDITOR} .ftree__row`, { hasText: 'doc.md' }).first().click()
await page.waitForSelector(VIEW, { timeout: 15_000 })
await until(async () => (await page.locator(BOX).count()) === 3, { label: '预览里渲出三个任务框' })

/**
 * **所有**框的状态一次读回来,不是"当前那一个"。
 * 碰撞/错位类的东西只量一个会连着几轮假绿(采样口径那条老教训)。
 */
const boxes = () =>
  api(page, () =>
    Array.from(document.querySelectorAll('.editor .editor__mdview input[type="checkbox"]')).map((b) => ({
      checked: b.checked,
      disabled: b.disabled,
      src: b.dataset.taskSrc ?? null,
      cursor: getComputedStyle(b).cursor
    }))
  )

const scrollTop = () => api(page, () => document.querySelector('.editor .editor__mdview')?.scrollTop ?? -1)

await check('MDT-1', '三个框都可点:去了 disabled、打上了源文本下标、光标是手', async () => {
  const b = await boxes()
  eq(
    b.map((x) => x.disabled),
    [false, false, false],
    'disabled'
  )
  eq(
    b.map((x) => x.checked),
    [false, true, false],
    '初始勾选状态(要和源文本一致)'
  )
  eq(
    b.map((x) => x.cursor),
    ['pointer', 'pointer', 'pointer'],
    'cursor'
  )
  // 打上去的下标必须真的指着源文本里方括号中间那个字符 —— 这是"改到别处去"的最后一道防线。
  for (const x of b) {
    ok(x.src !== null, '每个框都打了 data-task-src')
    const at = Number(x.src)
    ok(/^\[[ x]\]$/.test(MD.slice(at - 1, at + 2)), `下标 ${at} 指着方括号(实际「${MD.slice(at - 1, at + 2)}」)`)
  }
  // 代码块里那个假框被正确跳过了 = 三个下标都落在真框上(上面那条已经逐个验过),
  // 而且第三个的下标必须在代码块**之后**。
  ok(Number(b[2].src) > MD.indexOf('```md'), '第三个框的下标在代码块之后(没被假框顶偏)')
})

await check('MDT-2', '点第一个 ⇒ 磁盘上那份 .md 真的改了,而且只改了那一个字符', async () => {
  await page.locator(BOX).nth(0).click()
  await until(async () => disk() !== MD, { label: 'auto-save 把改动落到磁盘', timeout: 8_000 })
  const now = disk()
  eq(now.length, MD.length, '长度不变(只翻了一个字符)')
  const diff = [...MD].map((ch, i) => (ch === now[i] ? null : i)).filter((i) => i !== null)
  eq(diff.length, 1, '只有一个字节不同')
  eq(now.slice(diff[0] - 1, diff[0] + 2), '[x]', '那个字节翻成了 x')
  eq(now.split('\n')[2], '- [x] 第一件', '改的是第一件')
})

await check('MDT-3', '再点一次 ⇒ 文件逐字节回到最初(不是"看起来一样")', async () => {
  await page.locator(BOX).nth(0).click()
  await until(async () => disk() === MD, { label: '取消勾选也落盘', timeout: 8_000 })
  const b = await boxes()
  eq(
    b.map((x) => x.checked),
    [false, true, false],
    '画面也回到最初'
  )
  // 第二下还点得动 = 重渲染之后 `disabled=false` 被补回来了(那个 effect 没写依赖数组的理由)。
  eq(
    b.map((x) => x.disabled),
    [false, false, false],
    '点完之后仍然可点'
  )
})

await check('MDT-4', '点靠下那个框,视口不跳 —— 正文被整片重写但滚动位置保住了', async () => {
  await page.locator(BOX).nth(2).scrollIntoViewIfNeeded()
  await sleep(300)
  const before = await scrollTop()
  ok(before > 100, `先真的滚下去了(scrollTop=${before})`)
  await page.locator(BOX).nth(2).click()
  await until(async () => disk().includes('- [x] 第三件'), { label: '第三件落盘', timeout: 8_000 })
  await sleep(300)
  const after = await scrollTop()
  ok(Math.abs(after - before) <= 2, `滚动位置没跳(${before} → ${after})`)
  // 顺带钉死"改的是第三件不是第二件"——串位最容易在这儿露头。
  eq(disk().split('\n')[3], '- [x] 第二件(一开始就勾着)', '第二件没被动')
})

// 「切回源码档也是改过的内容」这一条**故意没写**:那验的是同一个 `content` state,而落盘走的
// 就是它 —— MDT-2/3/4 已经隔着磁盘把它验过一遍了。再写一条只会多一个要维护的 Monaco 选择器。

report()
await M.app.close()
