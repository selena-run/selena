// 顶部项目标签条的**顺序**:默认按打开时间(最后打开的排最后),外加拖拽手动改。
//
// 为什么值得一支探针 —— 这两件事的判据都不在渲染层能自证的地方:
//   ① 顺序的真相是 `userData/projects.json` 的数组顺序(src/main/projects.ts)。渲染层只是
//      照着画,所以「拖完看起来变了」不等于「重启后还这样」——只有回读那个文件才算数。
//   ② HTML5 拖放这条路没有任何单测覆盖:`dragover` 里漏掉 `preventDefault()`,浏览器就判定
//      "这里不收",`drop` 一次都不触发 —— 界面上表现为"拖了个寂寞",一行报错都没有。
//   ③「打开置尾」只在项目**从关着变成打开**时发生;标签之间来回切**不许**重排(否则标签会在
//      鼠标底下跳位、⌘⌥N 的编号每切一次换一次含义)。这条负向断言比正向那条更容易被改坏。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/project-order-probe.mjs

import { readFileSync } from 'fs'
import { join } from 'path'
import { launchApp, api, group, check, report, eq, sleep } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('项目标签条的顺序')

const P = projects()
// 三个项目才验得到"落在中间"和"落到末尾"的区别 —— 两个的话前后左右是同一件事。
P.registry.projects.push({ id: 'pC', name: '项目C', kind: 'opened', dir: P.dirB })

const M = await launchApp({
  seed: { ...defaultSeed(), 'projects.json': P.registry }
})
await api(M.page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['general', 'pA', 'pB', 'pC'])))
await M.page.reload()
await M.page.waitForSelector('.ptabs__tab', { timeout: 15_000 })
await sleep(400)

/** 磁盘上的顺序 —— 唯一算数的那个。 */
const onDisk = () => JSON.parse(readFileSync(join(M.profile, 'projects.json'), 'utf8')).projects.map((p) => p.id)
/** 屏幕上的顺序(日常那颗是 `.ptabs__tab--daily`,没有 aria-label,单独排除)。 */
const onScreen = () =>
  M.page.$$eval('.ptabs__tab:not(.ptabs__tab--daily) .ptabs__pick', (els) =>
    els.map((e) => e.getAttribute('aria-label').replace('项目 ', ''))
  )

/**
 * 真拖一次。Playwright 的 dragTo 走的是鼠标事件,驱动不了 HTML5 拖放,所以这里在页面里手工
 * 派发三件套 —— **共用同一个 DataTransfer**(每个事件各造一个的话 dragstart 写进去的数据在
 * drop 时读不到,而那正是真实浏览器的行为)。
 */
const drag = (fromName, toName, after) =>
  M.page.evaluate(
    ([from, to, isAfter]) => {
      const tabOf = (name) =>
        [...document.querySelectorAll('.ptabs__tab:not(.ptabs__tab--daily)')].find(
          (el) => el.querySelector('.ptabs__pick')?.getAttribute('aria-label') === `项目 ${name}`
        )
      const src = tabOf(from)
      const dst = tabOf(to)
      if (!src || !dst) throw new Error(`找不到标签:${from} / ${to}`)
      const dt = new DataTransfer()
      const fire = (el, type, extra = {}) =>
        el.dispatchEvent(Object.assign(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }), extra))
      fire(src, 'dragstart')
      const r = dst.getBoundingClientRect()
      // 左半 / 右半决定落在目标的前面还是后面 —— 探针要按真实像素给,不是给个布尔。
      const clientX = isAfter ? r.left + r.width * 0.8 : r.left + r.width * 0.2
      const over = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientX, clientY: r.top + r.height / 2 })
      dst.dispatchEvent(over)
      if (!over.defaultPrevented) throw new Error('dragover 没有 preventDefault ⇒ 浏览器判定"这里不收",drop 永远不会来')
      fire(dst, 'drop')
      fire(src, 'dragend')
    },
    [fromName, toName, after]
  )

await check('PO1', '起手就是注册表顺序(日常钉在最前)', async () => {
  eq(onDisk(), ['general', 'pA', 'pB', 'pC'])
  eq(await onScreen(), ['项目A', '项目B', '项目C'])
})

await check('PO2', '把 A 拖到 C 后面 —— 屏幕和 projects.json 一起变', async () => {
  await drag('项目A', '项目C', true)
  await sleep(500)
  eq(await onScreen(), ['项目B', '项目C', '项目A'])
  eq(onDisk(), ['general', 'pB', 'pC', 'pA'], 'projects.json')
})

await check('PO3', '往左拖、落在目标前面', async () => {
  await drag('项目A', '项目B', false)
  await sleep(500)
  eq(await onScreen(), ['项目A', '项目B', '项目C'])
  eq(onDisk(), ['general', 'pA', 'pB', 'pC'], 'projects.json')
})

await check('PO4', '拖动不改变当前项目(拖一下标签不该把你带走)', async () => {
  const before = await api(M.page, () => window.api.project.list().then((l) => l.currentProjectId))
  await drag('项目C', '项目A', false)
  await sleep(500)
  eq(await api(M.page, () => window.api.project.list().then((l) => l.currentProjectId)), before, 'currentProjectId')
  await drag('项目C', '项目B', true) // 复原
  await sleep(500)
})

await check('PO5', '切到另一个已经打开的标签 ⇒ 顺序**不动**', async () => {
  const before = onDisk()
  await M.page.locator('.ptabs__pick[aria-label="项目 项目A"]').click()
  await sleep(500)
  eq(onDisk(), before, 'projects.json')
  eq(await onScreen(), ['项目A', '项目B', '项目C'])
})

await check('PO6', '关掉 A 再重新打开 ⇒ 它排到最后(最后打开的在最后)', async () => {
  await M.page.locator('.ptabs__tab:not(.ptabs__tab--daily)', { has: M.page.locator('[aria-label="项目 项目A"]') })
    .locator('.ptabs__close')
    .click()
  await sleep(600)
  eq(await onScreen(), ['项目B', '项目C'], '关掉之后的标签条')
  // 从「+」菜单里把它重新打开。
  await M.page.locator('.ptabs__add').click()
  await sleep(200)
  await M.page.locator('.ptabs__more .picker__opt', { hasText: '项目A' }).first().click()
  await sleep(700)
  eq(await onScreen(), ['项目B', '项目C', '项目A'], '重开之后的标签条')
  eq(onDisk(), ['general', 'pB', 'pC', 'pA'], 'projects.json')
})

await M.app.close()
report()
