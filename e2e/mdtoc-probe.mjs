// ─────────────────────────────────────────────────────────────────────────────
// md 预览的悬浮目录(md-toc.tsx)—— 真机探针
// ─────────────────────────────────────────────────────────────────────────────
//
// 2026-08-31 用户:「给 md 的预览增加一个悬浮(光标放上再展示,默认收起)的目录索引」。
//
// 为什么单测不够:md-toc.test.tsx 跑在 jsdom 里,而 jsdom **不做布局** —— 所有
// getBoundingClientRect 都是 0、没有 overflow、没有 :hover。于是这个功能里最容易坏的
// 那几件事在那儿一条都验不到:
//
//   · 目录到底浮在正文右缘,还是被 `overflow: auto` 裁掉了 / 跟着正文滚走了;
//   · 光标移上去**真的**展开吗(`:hover` + opacity 过渡);
//   · 点一条目录项,正文**真的**滚到那个标题吗(jsdom 里 scrollIntoView 只是个替身);
//   · 滚动时高亮跟不跟着走(scroll spy 要量真实位置);
//   · 那层新包的 `.mdview-wrap` 有没有把 flex 拉伸接住 —— 少一个 `min-height: 0`
//     长文档会把整块面板顶出容器,而那是**只有真布局才看得见**的坏法。
//
// 用法:node e2e/build-if-stale.mjs && node e2e/mdtoc-probe.mjs
//       (不需要 xvfb-run 前缀 —— harness.mjs 自己 import 了 xvfb.mjs)

import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { api, check, eq, launchApp, ok, report, shot, sleep, until, clickPanelToggle } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const dir = mkdtempSync(join(tmpdir(), 'selena-mdtoc-'))

/** 靶子:12 个标题 + 每节都够长(必须真的能滚,scroll spy 才有东西可量)。 */
const SECTIONS = ['开头', '第一章', '第一节', '第二节', '第二章', '第三节', '第四节', '第三章', '第五节', '第六节', '收尾']
const md = [
  '# 目录探针靶子',
  '',
  ...SECTIONS.flatMap((s, i) => [
    `${i % 3 === 2 ? '###' : '##'} ${s}`,
    '',
    // ⚠️ **最后一节必须比一屏长**。不然滚到底的时候,它的标题还在容器上沿**下面** ——
    //    那时 activeHeading 认定"还没到它",高亮停在倒数第二条。那不是 bug(定义就是
    //    「最后一个已经滚过去的」),但会让 T5 那条断言无从写起。第一版就栽在这儿。
    ...Array.from(
      { length: i === SECTIONS.length - 1 ? 45 : 12 },
      (_, k) => `${s} 的第 ${k + 1} 行正文,用来把这一节撑到一屏以上。`
    ),
    ''
  ])
].join('\n')
writeFileSync(join(dir, 'doc.md'), md)

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': {
      projects: [{ id: 'pT', name: '目录', kind: 'opened', dir }],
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
const TOC = `${EDITOR} .mdtoc`

await page.locator(`${EDITOR} .ftree__row`, { hasText: 'doc.md' }).first().click()
await page.waitForSelector(VIEW, { timeout: 15_000 })
await until(async () => (await page.locator(`${TOC} .mdtoc__item`).count()) === SECTIONS.length + 1, {
  label: '目录扫出全部标题'
})

/** 那块正文的滚动状态 + 目录的可见性,一次读回来。 */
const state = () =>
  api(page, () => {
    const view = document.querySelector('.editor .editor__mdview')
    const list = document.querySelector('.editor .mdtoc__list')
    const rail = document.querySelector('.editor .mdtoc__rail')
    const active = document.querySelector('.editor .mdtoc__item.is-active')
    const tick = document.querySelector('.editor .mdtoc__tick.is-active')
    const ticks = Array.from(document.querySelectorAll('.editor .mdtoc__tick'))
    return {
      scrollTop: view?.scrollTop ?? -1,
      scrollHeight: view?.scrollHeight ?? -1,
      clientHeight: view?.clientHeight ?? -1,
      listOpacity: Number(getComputedStyle(list).opacity),
      listRight: list?.getBoundingClientRect().right ?? -1,
      listWidth: list?.getBoundingClientRect().width ?? -1,
      listCenterY: list ? list.getBoundingClientRect().top + list.getBoundingClientRect().height / 2 : -1,
      railCenterY: rail ? rail.getBoundingClientRect().top + rail.getBoundingClientRect().height / 2 : -1,
      viewRight: view?.getBoundingClientRect().right ?? -1,
      viewWidth: view?.getBoundingClientRect().width ?? -1,
      railOpacity: Number(getComputedStyle(rail).opacity),
      activeText: active?.textContent ?? null,
      activeTick: tick ? ticks.indexOf(tick) : -1,
      tickCount: ticks.length
    }
  })

/**
 * 等滚动**停稳**(连着两次采样同一个 scrollTop)。
 *
 * ⚠️ 少了这一步整条探针会假绿:跳转走的是 `scrollIntoView({ behavior: 'smooth' })`,
 * 那是个**异步动画** —— 「scrollTop > 0」在动画刚起步的那一帧就成立了,那时量位置
 * 量到的是半路上的数(第一版就栽在这儿:期望 ≈0,实际 1481px)。
 */
async function settleScroll() {
  let last = -1
  await until(
    async () => {
      const now = (await state()).scrollTop
      const same = now === last
      last = now
      return same
    },
    { label: '滚动停稳', interval: 120, timeout: 5000 }
  )
}

/**
 * 把指针移到那条刻度上(= 人打开这块目录的那一下)。
 *
 * ⚠️ **不用 `locator.hover()`。** 它瞄的是元素中心,而 2026-09-03 菜单改成竖直居中之后,
 *    刻度的中心正好落在展开后的菜单底下(菜单是 absolute,压在刻度上面一层):Playwright
 *    先命中刻度、移过去、`:hover` 成立、菜单接管那一点 ⇒ 它报「被别的元素截胡」并一直重试
 *    到超时。那**不是** bug —— 收起态的菜单 pointer-events: none,这一下照样落在刻度上;
 *    开了之后指针停在菜单里正是要的效果(`:hover` 挂在共同的 .mdtoc 上,不会断)。
 *    只是自动化不能用「移之前和移之后必须是同一个命中目标」那套判据,于是走裸 mouse.move。
 */
async function hoverRail() {
  const box = await page.locator(`${TOC} .mdtoc__rail`).boundingBox()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
}

/**
 * 回到收起态:指针撤回正文里,**只移动、不点**。
 *
 * ⚠️ 「不点」是判据的一部分。2026-09-03 之前点过目录项后焦点留在那个 `<a>` 上,
 *    `:focus-within` 撑着面板不收,鼠标移开也没用 —— 必须回正文点一下才收得掉。
 *    现在 md-toc.tsx 的 clickItem 在**鼠标点**的那一下把焦点撤走了,所以移开就该收。
 *    这个函数要是偷偷补一下点击,那条修复退回去也照样绿。
 */
async function leaveToc() {
  const box = await page.locator(VIEW).boundingBox()
  await page.mouse.move(box.x + box.width / 3, box.y + box.height / 2)
  await until(async () => (await state()).listOpacity === 0, { label: '目录收回去' })
}

await check('T0', '正文真的在滚动容器里,而且真的能滚(靶子够长)', async () => {
  const s = await state()
  ok(s.clientHeight > 0, `面板高度 ${s.clientHeight}px`)
  ok(s.scrollHeight > s.clientHeight * 2, `内容 ${s.scrollHeight}px 远高于面板 ${s.clientHeight}px`)
  // 这一条守的是 `.mdview-wrap` 的 `min-height: 0`:少了它,flex item 的最小尺寸是内容
  // 高度 ⇒ 面板被顶到和内容一样高、外层才出滚动条,这里就会看到 scrollHeight ≈ clientHeight。
  ok(s.scrollHeight - s.clientHeight > 200, '滚动条在**这块正文**上,没被顶出容器')
})

await check('T1', '★ 默认收起:刻度看得见,目录浮层不可见', async () => {
  const s = await state()
  eq(s.tickCount, SECTIONS.length + 1, '刻度条数 = 标题数')
  ok(s.railOpacity > 0.2, `刻度 opacity=${s.railOpacity}`)
  eq(s.listOpacity, 0, '目录浮层 opacity=0')
  await shot(page, 'mdtoc-collapsed')
})

await check('T2', '目录浮在正文右缘之内,而且**有正常宽度**', async () => {
  const s = await state()
  ok(Math.abs(s.listRight - s.viewRight) < 40, `目录右缘 ${s.listRight} vs 正文右缘 ${s.viewRight}`)
  // ★ 宽度这一条是**补上来的**:第一版只对了右缘,而那时 `.mdtoc` 没钉 left ⇒ 浮层的
  //   `width: min(272px, 60%)` 里那 60% 是相对 26px 的刻度条算的 ⇒ 实际宽 16px,
  //   展开出来是一条只露半个字的竖缝 —— 右缘却依然对齐,所以那条断言照样绿。
  //   只有截图看出来了(mdtoc-expanded.png)。判据得同时管住宽度。
  ok(s.listWidth > 160, `目录宽 ${Math.round(s.listWidth)}px`)
  ok(s.listWidth < s.viewWidth * 0.75, `没盖掉整幅正文(面板 ${Math.round(s.viewWidth)}px)`)
  // ★ 竖直上要和**触发器**对齐(2026-09-03「菜单在右上方,很容易消失」):
  //   刻度居中、菜单贴顶的话,指针得斜着跨过中间那片 pointer-events: none 的空档,
  //   路上 :hover 一断菜单就收了。两者中心线对齐 = 那段路是横着走的。
  //   量的是中心而不是 top:菜单比刻度矮时 top 本来就该不一样。
  ok(
    Math.abs(s.listCenterY - s.railCenterY) < 24,
    `菜单中心 ${Math.round(s.listCenterY)} vs 刻度中心 ${Math.round(s.railCenterY)}`
  )
})

await check('T3', '★ 光标移上去就展开(纯 CSS 的 :hover,不靠 JS 管显隐)', async () => {
  await hoverRail()
  await until(async () => (await state()).listOpacity === 1, { label: '目录浮层展开到 opacity=1' })
  const s = await state()
  ok(s.railOpacity < 0.1, `展开时刻度让位(opacity=${s.railOpacity})`)
  await shot(page, 'mdtoc-expanded')
})

await check('T4', '★ 点一条目录项,正文真的滚到那个标题', async () => {
  eq((await state()).scrollTop, 0, '出发时在顶部')
  await page.locator(`${TOC} .mdtoc__item`, { hasText: '第三章' }).first().click()
  await until(async () => (await state()).scrollTop > 100, { label: '正文滚下去了' })
  await settleScroll() // 平滑滚动是动画,量之前必须等它停
  // 那个标题应该停在面板顶部附近(scrollIntoView({block:'start'}) 的语义)。
  const gap = await api(page, () => {
    const view = document.querySelector('.editor .editor__mdview')
    const h = Array.from(view.querySelectorAll('h1,h2,h3')).find((e) => e.textContent.trim() === '第三章')
    return h.getBoundingClientRect().top - view.getBoundingClientRect().top
  })
  ok(Math.abs(gap) < 60, `「第三章」离面板顶 ${Math.round(gap)}px`)
})

await check('T5', '★ 滚动时高亮跟着走(scroll spy 量的是真实位置)', async () => {
  const before = await state()
  eq(before.activeText, '第三章', `刚跳过去,高亮在「${before.activeText}」`)
  // 刻度和目录项是同一份表 —— 高亮的那道刻度必须是同一个序号(h1 在最前,所以 +1)。
  eq(before.activeTick, SECTIONS.indexOf('第三章') + 1, '高亮的刻度序号')
  // ★ 高亮**不能只是换个字色**。2026-09-17 用户:「缩略情况下有当前菜单的概念,展开后
  //   却没有高亮」—— 那时 `.mdtoc__item.is-active` 只有一句 `color: var(--accent)`,
  //   而倒影皮夜篇的 muted/accent/text 是同一支淡天蓝的三档明度(实测文字色 ΔE 只有
  //   40.5,默认皮是 82.6),于是"当前项"在那套皮下肉眼读不出。
  //   判据因此挑**不依赖色觉**的那两样:有底色、字更重。少了它们这条探针会照旧绿 ——
  //   `is-active` 那个类一直都挂对了,坏的从来只是它长什么样。
  const look = await api(page, () => {
    const cur = document.querySelector('.editor .mdtoc__item.is-active')
    const items = Array.from(document.querySelectorAll('.editor .mdtoc__item'))
    const nb = items[items.indexOf(cur) + 1] ?? items[items.indexOf(cur) - 1]
    const bg = (el) => getComputedStyle(el).backgroundColor
    return {
      有底色: !/rgba\(.*,\s*0\)$/.test(bg(cur)) && bg(cur) !== 'transparent',
      邻居有底色: !/rgba\(.*,\s*0\)$/.test(bg(nb)) && bg(nb) !== 'transparent',
      字重: Number(getComputedStyle(cur).fontWeight),
      邻居字重: Number(getComputedStyle(nb).fontWeight)
    }
  })
  ok(look.有底色 && !look.邻居有底色, `当前项有底色、邻居没有(${JSON.stringify(look)})`)
  ok(look.字重 > look.邻居字重, `当前项字更重(${look.字重} vs ${look.邻居字重})`)
  // 往回滚到最顶上 —— 高亮必须回到第一条。
  await api(page, () => {
    document.querySelector('.editor .editor__mdview').scrollTo({ top: 0 })
  })
  await until(async () => (await state()).activeText === '目录探针靶子', { label: '高亮回到第一条' })
  // 再滚到底 —— 高亮必须落在最后一条。
  await api(page, () => {
    const v = document.querySelector('.editor .editor__mdview')
    v.scrollTo({ top: v.scrollHeight })
  })
  await until(async () => (await state()).activeText === '收尾', { label: '高亮落到最后一条' })
})

await check('T6', '收起态不吃指针 —— 正文最右边那一列字仍然选得动', async () => {
  // 目录那层壳铺满整个右缘。它要是吃指针,在正文里从右往左拖选就会被截断,
  // 而这种坏法只有真机能发现(pointer-events 在 jsdom 里没有语义)。
  //
  // ⚠️ 先确认指针不在目录上(上一条结束时已经撤走了,这里只是不依赖它)。
  await leaveToc()
  const hit = await api(page, () => {
    const view = document.querySelector('.editor .editor__mdview')
    const r = view.getBoundingClientRect()
    // 正文右缘往里 30px、竖向中点:那儿是正文,不该是目录接住这一下。
    const el = document.elementFromPoint(r.right - 30, r.top + r.height / 2)
    return { tag: el?.tagName ?? null, inToc: Boolean(el?.closest('.mdtoc')) }
  })
  eq(hit.inToc, false, `那一点命中的是 ${hit.tag},不是目录`)
})

await check('T7', '没有标题的 md 不出现这条目录', async () => {
  writeFileSync(join(dir, 'flat.md'), '一段纯正文,没有任何标题。\n\n第二段。\n')
  await page.locator(`${EDITOR} .ftree__row`, { hasText: 'flat.md' }).first().click()
  await until(async () => (await page.locator(`${TOC}`).count()) === 0, { label: '目录消失' })
  eq(await page.locator(VIEW).count(), 1, '正文照常渲染')
})

await check('T8', '★ 标题特别多的文档:目录项不被压扁,该出滚动条就出', async () => {
  // 2026-09-03 用户:「有些 md 文档的菜单完全看不到文字」。病因是 flex:
  // `.mdtoc__list` 是 column 方向的 flex,子项默认 `flex-shrink: 1` ⇒ 80 条塞进一屏时
  // 每条被压到 6px 高,再叠上 `.mdtoc__item` 的 `overflow: hidden` = **一整片底色**。
  //
  // ⚠️ 这条**必须量高度**,不能只量"文字在不在 DOM 里":压扁的时候 textContent 一字不少,
  //    截图上却什么都没有。同理不能只量颜色 —— 前景/背景的对比度那时也是满分。
  writeFileSync(
    join(dir, 'many.md'),
    Array.from({ length: 80 }, (_, i) => `## 第 ${i + 1} 节\n\n正文。\n`).join('\n')
  )
  await page.locator(`${EDITOR} .ftree__row`, { hasText: 'many.md' }).first().click()
  await until(async () => (await page.locator(`${TOC} .mdtoc__item`).count()) === 80, { label: '目录扫出 80 条' })
  await hoverRail()
  await until(async () => (await state()).listOpacity === 1, { label: '目录展开' })
  const m = await api(page, () => {
    const list = document.querySelector('.editor .mdtoc__list')
    const items = Array.from(document.querySelectorAll('.editor .mdtoc__item'))
    const hs = items.map((e) => e.getBoundingClientRect().height)
    return {
      minH: Math.min(...hs),
      panelH: list.clientHeight,
      scrollH: list.scrollHeight,
      // 第一条的字真的画出来了吗 —— 行高够不够放下 font-size
      fs: parseFloat(getComputedStyle(items[0]).fontSize)
    }
  })
  ok(m.minH >= m.fs, `最矮的一条 ${Math.round(m.minH)}px ≥ 字号 ${m.fs}px(压扁时是 6px)`)
  // 装不下就该真的溢出 —— 压扁的表现正是"内容刚好装得下",滚动条被骗没了。
  ok(m.scrollH > m.panelH * 1.5, `内容 ${m.scrollH}px 高于面板 ${m.panelH}px,滚动条在`)
  await shot(page, 'mdtoc-many')
})

await check('T9', '★ 鼠标点完一条就该让开;键盘点完不能让开', async () => {
  // 2026-09-03 用户:点完目录项面板一直开着,盖住的正是刚跳过去那一段。
  // 病根是**点击给了那个 `<a>` 焦点** ⇒ `:focus-within` 成立 ⇒ 鼠标移开也不收。
  //
  // ① 鼠标那一下:点完把指针移回正文(**不点**),面板必须自己收。
  await hoverRail()
  await until(async () => (await state()).listOpacity === 1, { label: '目录展开' })
  await page.locator(`${TOC} .mdtoc__item`).nth(2).click()
  await leaveToc() // 里面就是「只移动 + 等 opacity 归 0」
  const focusAfterMouse = await api(page, () => document.activeElement?.className ?? '')
  ok(!focusAfterMouse.includes('mdtoc__item'), `焦点已经不在目录项上(${focusAfterMouse || 'body'})`)

  // ② 键盘那一下:焦点在目录项上敲 Enter,面板**必须还开着**、焦点**必须还在原处** ——
  //    否则跳一条就得从整个文档的头上重新 Tab 一遍。指针此刻在正文里,所以这一条量的
  //    确实是 `:focus-within`,不是 hover 顺手撑着(hoverRail 之后量就没有意义了)。
  await api(page, () => {
    const items = document.querySelectorAll('.editor .mdtoc__item')
    items[3].focus()
  })
  await until(async () => (await state()).listOpacity === 1, { label: '键盘聚焦也展开' })
  await page.keyboard.press('Enter')
  await sleep(300)
  const kb = await api(page, () => ({
    cls: document.activeElement?.className ?? '',
    text: document.activeElement?.textContent ?? '',
    opacity: Number(getComputedStyle(document.querySelector('.editor .mdtoc__list')).opacity)
  }))
  ok(kb.cls.includes('mdtoc__item'), `焦点还在目录项上(${kb.cls || 'body'} · 「${kb.text}」)`)
  eq(kb.opacity, 1, '键盘敲完面板还开着')
  // 收拾干净:焦点撤走 + 指针移开,后面几条按收起态量。
  await api(page, () => document.activeElement?.blur())
  await leaveToc()
})

report()
await M.app.close()
