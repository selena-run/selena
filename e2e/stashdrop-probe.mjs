// 「放一边的改动」那一行上的「丢掉」—— 观感亲验(平时 / hover / 举起三态)。
//
// 为什么要单跑一个 probe:S1-S3(offline.mjs)钉的是**行为**——两步才落地、丢的是举起的
// 那一条、回执给得出 sha。行为对了不代表看得下去:这一列只有 **240px**(`.editor__tree`
// 是死宽,用户拖不动),行里塞的是「一句 WIP on … 的说明 + 取回 + 丢掉」三样东西,挤不挤
// 只能量。而「举起来那一下有没有变红」更是纯视觉,断言里根本没有颜色。
//
// ⚠️ hover 用 **CDP 的 CSS.forcePseudoState**,不是 mouse.move:后台窗口里 CDP 的鼠标事件
//    不产生真 `:hover`(设计文档 里「今天」那一行的键踩过同一个坑,量到的全是未 hover 的值)。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/stashdrop-probe.mjs
//       截图落在 e2e/shots/stashdrop-*.png

import { execFileSync } from 'child_process'
import { writeFileSync } from 'fs'
import { join } from 'path'
import { mkdirSync } from 'fs'
import { launchApp, api, group, check, report, ok, eq, has, sleep, clickPanelToggle } from './harness.mjs'
import { defaultSeed, gitProject } from './seeds.mjs'

group('「丢掉」的观感(D1-D5)')

const SHOTS = join(process.cwd(), 'e2e', 'shots')
mkdirSync(SHOTS, { recursive: true })

// 两条 stash:下面那条是 gitProject 造的 41 处真改动,上面那条是随手放的一个文件。
// 刻意让两条的说明**长得几乎一样**(都是 `WIP on main: <hash> 第二次提交(空)`)——
// 那正是用户面对的现场:光看文字分不出哪条是哪条,所以「丢掉」不能一步到位。
const G = gitProject()
const git = (...a) =>
  execFileSync('git', ['-c', 'user.name=E2E', '-c', 'user.email=e2e@selena.local', ...a], {
    cwd: G.dir,
    stdio: 'pipe'
  })
git('stash', 'push', '-u')
writeFileSync(join(G.dir, 'junk.txt'), 'junk\n')
git('stash', 'push', '-u')

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': G.registry,
    'selena-state.json': { version: 1, tabs: [], activeTabId: null }
  }
})
// 这里原本有一句 `localStorage.setItem('selena.gitUi', 'classic')`,把 magit 摁回经典两栏
// 面板,好让下面量得到 `.gitstash` 那一行的几何与颜色。那个逃生阀 2026-08-16 删了(见
// editor/index「Git 界面两套并存」),而这个探针**不受影响** —— 它是用**鼠标**点开代码库管理的,
// 而鼠标那几个入口本来就不带 `opts.magit`,一律停在经典面板上(见 editor/index 的 openGit)。
// 实测:删掉那一行之后仍是 5/5。会跟着变的是键盘那条路,那一族在 whichkey-probe 里。
await api(M.page, () => {
  localStorage.setItem('selena.openProjects', JSON.stringify(['pG']))
})
await M.page.reload()
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await clickPanelToggle(M.page, '展开预览')
await M.page.locator('.tab--code').first().click()
await M.page.waitForSelector('.editor[data-project="pG"]', { timeout: 20_000 })
await M.page.locator('.editor__treemode-btn[title^="代码库管理"]').click()
await M.page.waitForSelector('.gitstash', { timeout: 20_000 })
await sleep(400)

/** 一行 stash 的几何 + 三样东西的颜色/字重(全是**算出来的样式**,不是类名)。 */
const measure = () =>
  api(M.page, () => {
    const row = document.querySelector('.gitstash')
    const msg = row.querySelector('.gitstash__msg')
    const acts = [...row.querySelectorAll('.gitpanel__secact')]
    const r = (el) => {
      const b = el.getBoundingClientRect()
      return { x: +b.x.toFixed(1), right: +b.right.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1) }
    }
    const col = document.querySelector('.editor__tree').getBoundingClientRect()
    const drop = acts.find((b) => /丢掉/.test(b.textContent))
    const cs = getComputedStyle(drop)
    return {
      colW: +col.width.toFixed(1),
      colRight: +col.right.toFixed(1),
      row: r(row),
      msg: { ...r(msg), text: msg.textContent, clipped: msg.scrollWidth > msg.clientWidth + 1 },
      acts: acts.map((b) => ({ text: b.textContent, ...r(b) })),
      drop: { text: drop.textContent, color: cs.color, weight: cs.fontWeight, size: cs.fontSize, ...r(drop) },
      // 主题里的删除色 —— 拿它当"变红了没有"的地面真相,而不是硬写一个 rgb 字面量
      del: getComputedStyle(document.documentElement).getPropertyValue('--scm-del').trim()
    }
  })

/**
 * CSS.forcePseudoState:后台窗口里唯一能真正点亮 `:hover` 的办法。
 *
 * ⚠️ 会话**必须一直挂着**:`detach()` 会把强制上去的伪类一起清掉,于是紧接着量到的是
 * 未 hover 的值 —— 第一版就这么假红了一轮(量到的是 accent 紫,不是删除色)。
 *
 * ⚠️ **解除时必须用点亮时的那个 nodeId**,所以这里把它记下来。`DOM.getDocument` 每调一次
 * 就把全套 nodeId 重新分配一遍(实测 root 1→46、目标 44→89)——解除那一下要是再取一次,
 * 清的是一枚刚发下来的新 id,44 上的 hover 从没被取下来。表现是「移开了还是红的」,而它
 * 骂的是产品代码 —— CSS 明明写着 `:hover` 才变色。更糟的是这条断言因此是**恒假**的:
 * 哪天真回归成"平时就红",它给出的还是同一句话,没人分得出来。
 */
const cdp = await M.page.context().newCDPSession(M.page)
await cdp.send('DOM.enable')
await cdp.send('CSS.enable')
/** 上一次点亮 hover 用的那枚 nodeId —— 解除时认它,不重新取。 */
let hoverNode = null
const forceHover = async (on) => {
  if (on) {
    // 点亮时才重新取:上面那次点击会让 React 重渲染,旧 nodeId 可能已经不认了。
    const { root } = await cdp.send('DOM.getDocument')
    const hit = await cdp.send('DOM.querySelector', {
      nodeId: root.nodeId,
      selector: '.gitstash .gitpanel__drop'
    })
    hoverNode = hit.nodeId
  }
  if (!hoverNode) return
  await cdp.send('CSS.forcePseudoState', { nodeId: hoverNode, forcedPseudoClasses: on ? ['hover'] : [] })
  await sleep(150)
}

/** '#cf222e' → 'rgb(207, 34, 46)'(computed color 一律是 rgb 形式)。 */
const toRgb = (hex) => {
  const h = hex.replace('#', '')
  const n = parseInt(h.length === 3 ? [...h].map((c) => c + c).join('') : h, 16)
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`
}

const shot = (name) => M.page.locator('.editor__tree').screenshot({ path: join(SHOTS, `stashdrop-${name}.png`) })

let idle = null
await check('D1', '两条说明长得一样 —— 「丢掉」必须两步的现场依据', async () => {
  idle = await measure()
  const msgs = await api(M.page, () => [...document.querySelectorAll('.gitstash__msg')].map((m) => m.textContent))
  eq(msgs.length, 2, '两条放一边的改动')
  has(msgs[0], 'WIP on main', '第一条的说明')
  eq(msgs[0], msgs[1], '两条的说明一字不差(光看文字分不出来)')
  await shot('idle')
})

await check('D2', '240px 的列里三样东西都进得去 —— 挤的是说明,不是按钮', async () => {
  eq(idle.colW, 240, '左列宽度(死宽,用户拖不动)')
  for (const a of idle.acts) ok(a.right <= idle.colRight - 6, `「${a.text}」右边没顶出列外(${a.right} ≤ ${idle.colRight - 6})`)
  ok(idle.msg.clipped, '说明被省略号截断(该让位的是它)')
  ok(idle.msg.w > 60, `说明仍留得下一截可读(${idle.msg.w}px)`)
  const [pop, drop] = idle.acts
  ok(drop.x - pop.right >= 4, `两颗键之间有缝(${(drop.x - pop.right).toFixed(1)}px)`)
  ok(idle.row.h <= 24, `行高没被撑高(${idle.row.h}px)`)
  console.log(
    `   列 ${idle.colW}px · 说明 ${idle.msg.w}px(截断)· ${idle.acts.map((a) => `${a.text} ${a.w}px`).join(' · ')} · 行高 ${idle.row.h}px`
  )
})

await check('D3', '★ 平时比「取回」淡一档 —— 可逆与不可逆不该长得一样显眼', async () => {
  eq(idle.drop.text, '丢掉', '平时的字样')
  const pop = await api(M.page, () =>
    getComputedStyle(
      [...document.querySelectorAll('.gitstash .gitpanel__secact')].find((b) => /取回/.test(b.textContent))
    ).color
  )
  ok(idle.drop.color !== pop, `和「取回」不同色(取回 ${pop} / 丢掉 ${idle.drop.color})`)
  eq(idle.drop.color, await api(M.page, () => getComputedStyle(document.querySelector('.gitpanel__empty')).color), '就是 muted 那一档')
  ok(idle.drop.color !== toRgb(idle.del), `平时也不是删除色(实际 ${idle.drop.color})`)
  eq(idle.drop.weight, '500', '字重与兄弟一致(淡的是颜色,不是分量)')
})

await check('D4', 'hover 才转成删除色', async () => {
  await forceHover(true)
  const on = await measure()
  eq(on.drop.color, toRgb(on.del), `hover 时是删除色 ${on.del}`)
  await shot('hover')
  await forceHover(false)
  const off = await measure()
  eq(off.drop.color, idle.drop.color, '移开就还原')
})

await check('D5', '举起来:变「确认丢掉」、红且加粗,而且不把兄弟挤出列外', async () => {
  await M.page.locator('.gitstash .gitpanel__drop').first().click()
  await sleep(200)
  const armed = await measure()
  eq(armed.drop.text, '确认丢掉', '举起来的字样')
  eq(armed.drop.color, toRgb(armed.del), '红')
  eq(armed.drop.weight, '600', '加粗')
  // 字多了两个 ⇒ 整行更挤。让位的仍然只能是说明。
  ok(armed.acts.every((a) => a.right <= armed.colRight - 6), '举起后按钮仍在列内')
  ok(armed.msg.w > 40, `举起后说明仍留得下一截(${armed.msg.w}px)`)
  eq(armed.row.h, idle.row.h, '行高不变(不换行)')
  await shot('armed')
  console.log(`   举起后:说明 ${armed.msg.w}px · 确认丢掉 ${armed.drop.w}px · 行高 ${armed.row.h}px`)

  // ⚠️ 3s 回弹有**两种**结果,取决于焦点在哪(2026-08-11 随前缀键那批加的规矩,见
  //    git-shared.ts 的 useGitOps)。原来这里只验了一种,而 Playwright 的 `.click()` 恰好
  //    把焦点留在按钮上 —— 这条断言因此从那天起一直是**红的**,只是这个探针不在
  //    `npm run e2e` 里、没人再跑过它。两种都验:

  // ① 「点歪了就走开」—— 焦点不在按钮上,3s 后自己放下。这才是那 3 秒防的东西。
  await api(M.page, () => document.activeElement?.blur?.())
  await sleep(3400)
  eq((await measure()).drop.text, '丢掉', '焦点不在按钮上 ⇒ 3s 后自己弹回去')

  // ② 人正对着它读那行字 —— 焦点停在按钮上就**不回弹**,而且是「只跳过这一次、不重排」:
  //    过了那 3 秒之后它会一直举着,由人自己决定什么时候按。这一条同样要钉住 ——
  //    改成"重排一个新计时器"会把确认从他手里抽走,而那个改动看起来完全合理。
  await M.page.locator('.gitstash .gitpanel__drop').first().click()
  await sleep(3400)
  eq((await measure()).drop.text, '确认丢掉', '焦点还停在按钮上 ⇒ 一直举着')

  eq(await M.page.locator('.gitstash').count(), 2, '从头到尾一条都没少')
})

await cdp.detach()
ok(M.cspErrors.length === 0, `CSP 违规:${M.cspErrors.join(' | ')}`)
await M.app.close()
report()
