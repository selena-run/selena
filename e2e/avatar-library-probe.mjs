// 上传过的头像会**留住历史**、和内置预设同等地位、能一张张叉掉 —— 的专项验收。
//
// 为什么要真跑(静态读代码说得通的部分我不重复验):
//   1. ✕ 是与磁贴**并列**的第二颗 button(嵌套 button 是非法 HTML)。这件事的失败方式很阴:
//      DOM 里两颗按钮都在、看着也对,但点 ✕ 会连带触发外层的"选中它" —— 于是"删一张"变成
//      "删完又把它选回来",而这只有真点一下才看得见。
//   2. ✕ 默认 opacity:0、悬停才出现。CSS 选择器写错(比如挂在错的祖先上)时它**永远不出现**,
//      而单测和类型检查都看不见这件事 —— 界面上就是"说好的叉呢"。
//   3. 删掉正在用的那张要回落到默认预设。落在主进程,但要验的是"界面上那张脸真的换了"。
//   4. (B7,2026-09-09 补)点阵皮 / 青绿皮下这排磁贴**不能**被秘书头像的强制替换盖掉,
//      否则每格长得一模一样、根本挑不动。这条失败起来 DOM 是对的、只有 CSS 不对 —— 见 B7
//      那段注释。它换皮重启两次,所以这个文件跑起来是三次启动。
//
// 跑法:node e2e/avatar-library-probe.mjs(需要先 npx electron-vite build)

import { createHash } from 'node:crypto'
import { launchApp, api, group, check, report, ok, eq, openSettings, until, sleep, shot, skip } from './harness.mjs'
import { defaultSeed, butler, repoSkins } from './seeds.mjs'

group('上传过的头像:留住历史 + 可叉删')

/** 两张长得不一样的图(颜色不同 → sha 不同 → 两个 id)。内容寻址:文件名必须是内容的 sha256。 */
const svgOf = (fill) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="64" height="64"><circle cx="12" cy="12" r="10" fill="${fill}"/></svg>`
const SVG_A = svgOf('#c9a227')
const SVG_B = svgOf('#3b7dd8')
const idOf = (svg) => `${createHash('sha256').update(Buffer.from(svg)).digest('hex')}.svg`
const ID_A = idOf(SVG_A)
const ID_B = idOf(SVG_B)

/** `skinId` 不传 = 走默认皮(存档里没这个字段)。B7 那组换皮重跑时才带。 */
const seedFor = (skinId) => ({
  ...defaultSeed({
    // 按上传顺序、新的在后(= addAvatarImage 的口径):先传的 A 在第 1 格,后传的 B 在第 2 格,
    // 当前用的是 B。
    'butler.json': butler({
      profile: { name: '秘书', avatar: { kind: 'image', id: ID_B } },
      avatarLibrary: [ID_A, ID_B]
    }),
    ...(skinId ? { 'selena-state.json': { version: 1, allowLocationWeather: false, skinId } } : {})
  }),
  [`images/${ID_A}`]: SVG_A,
  [`images/${ID_B}`]: SVG_B
})

const M = await launchApp({ seed: seedFor() })

await openSettings(M.page, '助理')
await M.page.waitForSelector('.butler-avatar-grid', { timeout: 5_000 })
await sleep(400) // <img> 要一轮真正的取文件时间

await check('B1', '两张上传过的头像都作为磁贴出现,而且都真画出来了', async () => {
  const g = await M.page.evaluate(() => {
    const tiles = [...document.querySelectorAll('.butler-avatar-tile')]
    const imgs = tiles.map((t) => t.querySelector('img')).filter(Boolean)
    return {
      tiles: tiles.length,
      painted: imgs.filter((i) => i.complete && i.naturalWidth > 0).length,
      // 每格都得有一颗 ✕,而且它是磁贴的**兄弟**不是嵌在里面(嵌套 button:点 ✕ 会连带选中)
      dels: tiles.filter((t) => t.querySelector(':scope > .butler-avatar-tile__del')).length,
      nested: tiles.filter((t) => t.querySelector('.butler-avatar-opt .butler-avatar-tile__del')).length,
      // 上传按钮仍在,而且不再顶着当前头像(它回归成一颗纯粹的「+」)
      uploadImgs: document.querySelectorAll('.butler-avatar-opt--upload img').length
    }
  })
  eq(g.tiles, 2, '上传过的头像磁贴数')
  eq(g.painted, 2, '画出来的张数')
  eq(g.dels, 2, '带 ✕ 的格数')
  eq(g.nested, 0, '嵌套在磁贴按钮里的 ✕ 个数(必须为 0)')
  eq(g.uploadImgs, 0, '上传按钮里的 <img> 个数(必须为 0)')
  // 断言管不了"这排东西好不好看"(磁贴对不对齐、✕ 会不会盖住脸)—— 留一张图给人看。
  await shot(M.page, 'avatar-library')
})

await check('B2', '✕ 默认不占视觉,悬停那一格才出现', async () => {
  const opacityOf = async () =>
    Number(
      await M.page.evaluate(() => getComputedStyle(document.querySelector('.butler-avatar-tile__del')).opacity)
    )
  eq(await opacityOf(), 0, '静置时 ✕ 的 opacity')
  await M.page.locator('.butler-avatar-tile').first().hover()
  await until(async () => (await opacityOf()) === 1, { label: '悬停后 ✕ 显出来' })
  // ✕ 是个 -5px 探到格子外的角标 —— 会不会被裁掉、会不会盖住脸,只有图说得清。
  await shot(M.page, 'avatar-library-hover')
})

await check('B3', '磁贴的顺序 = 上传顺序;点第一格就换脸,历史一张不少("只能上传一张"的回归)', async () => {
  // 库是 [A, B](A 先传),当前用 B → 点第一格,选中的必须是 A = avatarLibrary[0]。
  // 这条同时钉住**次序**:如果哪天又改回"新的插到最前",第一格就变成 B,这里立刻变红。
  await M.page.locator('.butler-avatar-tile .butler-avatar-opt').first().click()
  await until(
    async () => {
      const s = await api(M.page, async () => await window.api.butler.get())
      return s.profile.avatar.kind === 'image' && s.profile.avatar.id === s.avatarLibrary[0]
    },
    { label: '头像切到第一格那张' }
  )
  const s = await api(M.page, async () => await window.api.butler.get())
  eq(s.avatarLibrary.length, 2, '切换头像后库里的张数')
  eq(s.avatarLibrary[0], ID_A, '第一格该是先上传的那张(A)')
  eq(s.avatarLibrary[1], ID_B, '第二格该是后上传的那张(B)')
  eq(s.profile.avatar.id, ID_A, '当前头像')
})

await check('B4', '叉掉正在用的那张:出库 + 头像回落默认预设(点 ✕ 不会连带把它选回来)', async () => {
  const before = await api(M.page, async () => (await window.api.butler.get()).avatarLibrary)
  const victim = before[0] // 上一步刚选中的就是它
  await M.page.locator('.butler-avatar-tile').first().hover()
  await M.page.locator('.butler-avatar-tile').first().locator('.butler-avatar-tile__del').click()
  await until(
    async () => (await api(M.page, async () => (await window.api.butler.get()).avatarLibrary)).length === 1,
    { label: '库里少一张' }
  )
  const s = await api(M.page, async () => await window.api.butler.get())
  eq(s.avatarLibrary, [before[1]], '剩下的那张')
  ok(!s.avatarLibrary.includes(victim), '被叉掉的那张不该还在库里')
  // 关键:被删的正是在用的那张 → 回落默认预设,而不是"删了又被选回来"
  eq(s.profile.avatar, { kind: 'preset', id: 'attendant' }, '删掉在用的那张后的头像')
  const tiles = await M.page.evaluate(() => document.querySelectorAll('.butler-avatar-tile').length)
  eq(tiles, 1, '界面上剩下的磁贴数')
})

await check('B5', '叉掉不在用的那张:只出库,不动当前头像', async () => {
  await M.page.locator('.butler-avatar-tile').first().hover()
  await M.page.locator('.butler-avatar-tile__del').first().click()
  await until(
    async () => (await api(M.page, async () => (await window.api.butler.get()).avatarLibrary)).length === 0,
    { label: '库空了' }
  )
  const s = await api(M.page, async () => await window.api.butler.get())
  eq(s.profile.avatar, { kind: 'preset', id: 'attendant' }, '头像应保持不变')
  const grid = await M.page.evaluate(() => ({
    tiles: document.querySelectorAll('.butler-avatar-tile').length,
    upload: document.querySelectorAll('.butler-avatar-opt--upload').length
  }))
  eq(grid.tiles, 0, '磁贴数')
  eq(grid.upload, 1, '上传按钮仍在(空库时它是唯一入口)')
})

await check('B6', '全程零 CSP 违规、零页面错误', async () => {
  eq(M.cspErrors.length, 0, `CSP 违规${M.cspErrors.length ? `:${M.cspErrors[0]}` : ''}`)
  eq(M.pageErrors.length, 0, `页面错误${M.pageErrors.length ? `:${M.pageErrors[0]}` : ''}`)
})

await M.app.close()

// ── 换皮之后这排磁贴还挑不挑得动 ──────────────────────────────────────────────
// 2026-09-09 修的一条存量 bug 的护栏(来龙去脉:设计文档 §17.3)。点阵皮 / 青绿皮
// 对秘书头像做的是**无条件强制替换**(各换成那套皮自己的形象),而选择器里的每一格
// 走的也是同一个 `<Avatar>` —— 于是每格都被盖成同一张图,传五张也只看得见五个一样的格子。
// 修法是给 `AvatarSite` 加第三档 `'picker'`:只渲染真身,而且**连 `avatar--selena` 这个类
// 都不挂**(挂了就得在每套皮的 CSS 里各补一条反选,以后加第四套皮漏一条这排就又全瞎)。
//
// 为什么这条必须真跑:失败方式是纯 CSS 的 —— `<img>` 一直都在 DOM 里,tsc 和单测全绿,
// 屏幕上却要么 `display:none`、要么被后面那张 svg 盖住。只有真窗口取 computedStyle 看得见。
group('换皮之后:头像选择器仍然画每张图本身')

// 每套外观插件皮都过一遍(会强制替换头像的那几套是靶子,不替换的当对照);仓库里一套都没有就不跑这段。
const PLUGIN_SKINS = repoSkins().filter((id) => id !== 'selena')
if (!PLUGIN_SKINS.length) skip('B7', '换皮之后头像选择器仍然画每张图本身', '这份仓库里没装外观插件皮')
for (const skinId of PLUGIN_SKINS) {
  const S = await launchApp({ seed: seedFor(skinId) })
  await openSettings(S.page, '助理')
  await S.page.waitForSelector('.butler-avatar-grid', { timeout: 5_000 })
  await sleep(400) // 同 B1:<img> 要一轮真正的取文件时间
  await check(`B7-${skinId}`, `${skinId} 皮下两格各显各的图,没被强制替换盖掉`, async () => {
    const g = await S.page.evaluate(() => {
      const grid = document.querySelector('.butler-avatar-grid')
      const imgs = [...grid.querySelectorAll('.butler-avatar-tile img')]
      return {
        skin: document.documentElement.dataset.skin ?? '',
        imgs: imgs.length,
        shown: imgs.filter((i) => getComputedStyle(i).display !== 'none' && i.getBoundingClientRect().width > 0).length,
        painted: imgs.filter((i) => i.complete && i.naturalWidth > 0).length,
        srcs: new Set(imgs.map((i) => i.getAttribute('src'))).size,
        // 磁贴**不许带图形槽位**:皮是按 `data-slot="butler-avatar"` 换头像的(shared/glyph-slots.ts),
        // 带上了就会被盖成同一张。`site='picker'` 直接不挂这个属性 —— 断言 0 而不是"没被换掉",
        // 是因为"挂着但这套皮恰好没换"只差一条 CSS 就会翻脸。
        forced: grid.querySelectorAll('[data-slot]').length
      }
    })
    eq(g.skin, skinId, '<html data-skin>')
    eq(g.imgs, 2, '磁贴里的 <img> 数')
    eq(g.shown, 2, '真正显形(display 不是 none 且宽度非 0)的张数')
    eq(g.painted, 2, '画出来的张数')
    eq(g.srcs, 2, '两格的 src 必须不同(相同 = 又被盖成同一张了)')
    eq(g.forced, 0, `选择器里带图形槽位的元素数(${skinId} 皮下必须为 0)`)
    // 断言管不了"这排在这套皮下好不好看"——留一张图给人看。
    await shot(S.page, `avatar-library-${skinId}`)
  })
  await S.app.close()
}

report()
