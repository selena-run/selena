// 设置 →「记忆」这一页的高度分账 —— **零 token**。
//
// 用户 2026-08-06 看图报:这一页整个糊成一团 —— 「沉淀的技能」的标题压在记忆的说明文字上、
// 搜索框和技能卡叠在一起。根因是 `.settings__field--fill`(flex:1 + min-height:0)让记忆那块
// **可以被压到比内容还矮**,而 `.settings__field` 的 overflow 是 visible:一旦同页还有第二块
// (LearnedSkillsPanel)来抢高度,记忆的内容就直接画到它身上。
//
// ⚠️ 判据只能量,而且**不能只量 getBoundingClientRect**:溢出的内容压根不在那个盒子里,
// 两块的 rect 看起来仍然不相交。真正的证据是 `scrollHeight - clientHeight`(内容比盒子高)
// 和「最后一行记忆的底 vs 技能标题的顶」这两笔。
//
// 末尾还有一组**横扫每一页**的检查:同一个坏法(某个字段被压到比内容矮、于是画到隔壁身上)
// 在别的页会不会也犯。它测的是不变式,不是记忆这一页 —— 以后新加设置页也一起兜住。
import { launchApp, check, group, report, ok, openSettings, shot } from './harness.mjs'
import { atRule, butler, gatewayAccounts, modelConfig, tasks } from './seeds.mjs'

const iso = (daysAgo) => new Date(Date.now() - daysAgo * 86_400_000).toISOString()

/** 16 条生效 + 2 条待过目的记忆 —— 刚好过 `activeAll > 12` 那道搜索框的门槛(它也参与占高)。 */
const memorySeed = () => ({
  version: 1,
  items: [
    ...Array.from({ length: 16 }, (_, i) => ({
      id: `m-seed-${i}`,
      text: `第 ${i + 1} 条长期记住的事:她应该记得这一条,而且这行字够长,长到会在面板里换行占两行高度。`,
      kind: 'preference',
      scope: 'global',
      status: 'active',
      source: 'user',
      createdAt: iso(i + 1)
    })),
    ...Array.from({ length: 2 }, (_, i) => ({
      id: `m-pend-${i}`,
      text: `她自己想记住的第 ${i + 1} 条(还等你过目)。`,
      kind: 'fact',
      scope: 'global',
      status: 'pending',
      source: 'inferred',
      createdAt: iso(0)
    }))
  ],
  feedback: []
})

/** 技能是**文件**不是 JSON 字段:4 份已批准 + 2 份草稿(草稿那栏还多两颗按钮,更占高)。 */
const skillFiles = () => {
  const files = {}
  const doc = (slug, desc) =>
    `---\nname: ${slug}\ndescription: ${JSON.stringify(desc)}\n---\n\n这是 ${slug} 的正文,写清楚这类事怎么做。\n`
  for (let i = 0; i < 4; i += 1)
    files[`learned-skills/skills/seeded-skill-${i}/SKILL.md`] = doc(
      `seeded-skill-${i}`,
      `第 ${i + 1} 份已经在用的技能,说明也写得挺长,长到会在面板里占满一行还多。`
    )
  for (let i = 0; i < 2; i += 1)
    files[`learned-skills/pending/draft-skill-${i}.md`] = doc(
      `draft-skill-${i}`,
      `第 ${i + 1} 份刚学到的草稿,等你点「用起来」。`
    )
  return files
}

/** 这一页的几何:两块各自的盒子、内容溢出、以及两块之间真实的间隙。 */
const geometry = (page) =>
  page.evaluate(() => {
    const panel = document.querySelector('.settings__panel')
    const mem = document.querySelector('#set-memory')
    const skills = document.querySelector('#set-skills')
    const round = (n) => Math.round(n * 10) / 10
    const rect = (el) => (el ? { top: round(el.getBoundingClientRect().top), bottom: round(el.getBoundingClientRect().bottom) } : null)
    // 记忆块里**最后一个**看得见的元素:内容溢出时它会跑到自己盒子外面去。
    const rows = document.querySelectorAll('#set-memory .butler__item')
    const lastRow = rows.length ? rows[rows.length - 1] : null
    const skillLabel = skills?.querySelector('.settings__label')
    return {
      panel: { ...rect(panel), scroll: round(panel.scrollHeight), client: round(panel.clientHeight) },
      mem: { ...rect(mem), overflow: round(mem.scrollHeight - mem.clientHeight) },
      skills: rect(skills),
      skillLabelTop: skillLabel ? round(skillLabel.getBoundingClientRect().top) : null,
      lastRowBottom: lastRow ? round(lastRow.getBoundingClientRect().bottom) : null,
      rows: rows.length,
      // 记忆的表头(添加 + 搜索):滚动之后它还看得见吗(粘住了没)。
      addrowTop: round(document.querySelector('#set-memory .butler__addrow').getBoundingClientRect().top),
      headTop: round(document.querySelector('.mem__head').getBoundingClientRect().top),
      // 粘住那块**上面**还露不露出滚过去的行 —— 有缝的话字会从缝里穿过去(半截字)。
      //
      // ⚠️ 算的是行盒与**缝那段区间**`[panel.top, head.top]` 的交集高度,不是
      //    「b.top < head.top && b.bottom > panel.top」。后者是区间相交的经典误写:它拿行
      //    去比两条**不同**的线,缝为 0(head.top === panel.top,正是修好之后的样子)时,
      //    任何一行只要跨过面板上沿就同时满足两个不等式 —— 于是 S5 在"缝已经是 0"的情况下
      //    照样数出 1 行,报「有 1 行露出来(表头顶 161.3 vs 面板顶 161.3)」这种自相矛盾的话。
      //    (那条 sticky 的 `top: -18px` 修复本身是好的,见 styles.css:4009 那段。)
      leak: [...rows].filter((r) => {
        const b = r.getBoundingClientRect()
        const head = document.querySelector('.mem__head').getBoundingClientRect()
        const top = panel.getBoundingClientRect().top
        return Math.min(b.bottom, head.top) - Math.max(b.top, top) > 1
      }).length,
      // 缝本身也直接量一份 —— leak 为 0 可能是"没缝",也可能是"缝在行与行之间正好错开"。
      gap: round(document.querySelector('.mem__head').getBoundingClientRect().top - panel.getBoundingClientRect().top)
    }
  })

group('设置 → 记忆:两块内容的高度分账')

const { app, page } = await launchApp({
  seed: { 'model-config.json': modelConfig(), 'accounts.json': gatewayAccounts(), 'memory.json': memorySeed(), ...skillFiles() }
})

await openSettings(page, '记忆')
await page.waitForSelector('#set-memory')
await page.waitForSelector('#set-skills')
const g = await geometry(page)
await shot(page, 'settings-memory')

await check('S1', '记忆那块不溢出自己的盒子(溢出=内容画到「沉淀的技能」上)', async () => {
  ok(g.mem.overflow <= 1, `记忆块内容比盒子高 ${g.mem.overflow}px —— ${JSON.stringify(g.mem)}`)
})

await check('S2', '最后一条记忆的底 在「沉淀的技能」标题之上', async () => {
  ok(g.rows > 0, '压根没渲染出记忆行')
  ok(
    g.lastRowBottom <= g.skillLabelTop,
    `最后一行底 ${g.lastRowBottom} > 技能标题顶 ${g.skillLabelTop}(差 ${Math.round(g.lastRowBottom - g.skillLabelTop)}px = 重叠量)`
  )
})

await check('S3', '两块顺序排开,技能块在记忆块下面', async () => {
  ok(g.skills.top >= g.mem.bottom - 1, `技能块顶 ${g.skills.top} 跑到了记忆块底 ${g.mem.bottom} 之上`)
})

await check('S4', '面板自己是那个唯一的滚动条(内容长就能滚下去)', async () => {
  ok(g.panel.scroll > g.panel.client + 1, `面板不滚(scroll ${g.panel.scroll} vs client ${g.panel.client}),那内容都去哪了`)
})

await check('S5', '滚下去之后「添加/搜索」还在视野里(表头粘住)', async () => {
  await page.evaluate(() => document.querySelector('.settings__panel').scrollTo({ top: 240 }))
  await page.waitForTimeout(120)
  const after = await geometry(page)
  // 粘住那块必须是**不透明**的(底下的行从它身下过)—— 这一点只有看图才判得出,截图留档。
  await shot(page, 'settings-memory-scrolled')
  ok(
    after.addrowTop >= after.panel.top - 1 && after.addrowTop <= after.panel.bottom,
    `滚了 240px 之后输入框跑到 ${after.addrowTop}(面板 ${after.panel.top}~${after.panel.bottom})`
  )
  // 粘住那块和滚动区上沿之间**不能留缝**:留了就会有半截字从缝里穿过去。
  ok(
    after.leak === 0,
    `有 ${after.leak} 行从粘住那块上面的缝里露出来(表头顶 ${after.headTop} vs 面板顶 ${after.panel.top})`
  )
  // 缝本身 ≤1px —— 这条才是 styles.css:4014 那个 `top: -18px` 的直接闸(leak 是它的后果)。
  ok(after.gap <= 1, `表头和面板上沿之间还留着 ${after.gap}px 的缝`)
})

await check('S6', '一路滚到底,「沉淀的技能」整块都进得了视野(设置搜索跳它才有意义)', async () => {
  await page.evaluate(() => {
    const p = document.querySelector('.settings__panel')
    p.scrollTo({ top: p.scrollHeight })
  })
  await page.waitForTimeout(120)
  const bottom = await geometry(page)
  await shot(page, 'settings-memory-bottom')
  ok(
    bottom.skills.bottom <= bottom.panel.bottom + 1,
    `技能块底 ${bottom.skills.bottom} 还在面板底 ${bottom.panel.bottom} 之外 —— 滚到底都看不全`
  )
  // 粘住的表头只该在**记忆自己那一段**里粘着:滚到技能那块时它必须跟着记忆一起出画,
  // 否则「添加记忆」的输入框会浮在技能列表上面。
  ok(
    bottom.headTop < bottom.panel.top,
    `滚到底了记忆的输入框还浮在 ${bottom.headTop}(面板顶 ${bottom.panel.top})—— 它跟着技能那块一起显示了`
  )
})

await app.close()

// ── 横扫每一页 ────────────────────────────────────────────────────────────────
// 不变式:`.settings__panel` 的每个直接子字段都**不该**比自己的内容矮(矮了就意味着它被 flex
// 压过,而 `.settings__field` 的 overflow 是 visible,内容会画到隔壁字段身上),相邻两块也不该
// 相交。⚠️ 覆盖面有边界:各集成插件/MCP 这些页在这个干净 profile 里基本是空的,空页压根
// 挤不起来 —— 这一组守的是"以后谁再给某一页加 flex 填充就当场红",不是"每页都灌满了内容"。
group('设置 → 逐页横扫:没有第二个被压扁的字段')

const sweep = await launchApp({
  seed: {
    'model-config.json': modelConfig(),
    'accounts.json': gatewayAccounts(),
    'butler.json': butler({ rules: [atRule()] }),
    'tasks.json': tasks(),
    'memory.json': memorySeed(),
    ...skillFiles()
  }
})

await openSettings(sweep.page)
const cats = await sweep.page.$$eval('.settings__navitem', (els) => els.map((e) => e.textContent.trim()))
const bad = []
for (let i = 0; i < cats.length; i += 1) {
  await sweep.page.locator('.settings__navitem').nth(i).click()
  await sweep.page.waitForTimeout(80)
  const m = await sweep.page.evaluate(() => {
    const panel = document.querySelector('.settings__panel')
    const fields = [...panel.children].filter((el) => el.classList.contains('settings__field'))
    let overflow = 0
    let overlap = 0
    for (let k = 0; k < fields.length; k += 1) {
      overflow = Math.max(overflow, Math.round(fields[k].scrollHeight - fields[k].clientHeight))
      if (k === 0) continue
      const a = fields[k - 1].getBoundingClientRect()
      const b = fields[k].getBoundingClientRect()
      overlap = Math.max(overlap, Math.round(a.bottom - b.top))
    }
    return { fields: fields.length, overflow, overlap }
  })
  if (m.overflow > 1 || m.overlap > 1) bad.push(`${cats[i]}(溢出 ${m.overflow}px / 相交 ${m.overlap}px)`)
}

await check('S7', `${cats.length} 页逐个打开,没有字段被压扁或和隔壁相交`, async () => {
  ok(cats.length >= 10, `只找到 ${cats.length} 个分类,导航没渲染全?`)
  ok(bad.length === 0, `这些页有问题:${bad.join('、')}`)
})

await sweep.app.close()
report()
