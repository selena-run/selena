// 右侧面板标签「常驻」——专项验收(design: docs 无,方案见对话 smooth-spinning-pelican)。
//
// 为什么非要真跑 —— 这条功能的核心风险全在渲染层的状态推导和真实拖放上,单测
// (project-strip.test.ts / useRightPane.test.tsx)已经把纯函数和 hook 的分支逻辑
// 手工构造着验过一遍,但没有一处真的挂载过 App.tsx 的 JSX、真的派发过 DragEvent:
//   ① 分隔线只在**正在拖拽**时才挂进 DOM(2026-09-23 改的:第一版"有常驻标签就常显"
//      被用户实测反馈"平时不该一直挂着"),`drop` 一落地这条线就该消失——这条"什么时候
//      该出现/消失"的判据,只有真渲染才能看见时序对不对(`tab-dnd.ts` 的 `dropOn` 是
//      先 `dragEnd()` 清 `dragId` 再回调 `onDrop`,单测的 Probe 组件走不到这个真实顺序)。
//   ② 跨区拖放走的是真实 HTML5 Drag & Drop(tab-dnd.ts),`dragover` 漏掉一次
//      `preventDefault()` 整条手势就悄无声息地失效——这条 project-order-probe 已经踩过。
//   ③ `activeRight` 的推导要在"切会话 / 点常驻标签 / 点会话标签"来回切好几轮都不错位,
//      这是"标签高亮了但下面内容没换"那类 bug 的地盘,单测里的 Probe 组件模拟不出真实的
//      点击 + 重渲染时序。
//   ④ `closeProject` 清理 `pinnedTabs`/`pinnedFocus` 这两本新增字典——回归的表现是
//      "关掉项目、从「+」菜单重新打开,常驻标签又冒出来了",这只有真的关掉再开一次才验得到。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/right-pin-probe.mjs
//
// 范围说明:只驱动 `site` 这一种 kind——`useRightPane.ts`/`App.tsx` 里没有任何一处按
// `rt.kind` 分支处理常驻逻辑(`pinnedTabs`/`mergeZone`/`patchTab` 全部是对 `RightTab`
// 联合类型整体操作),所以这条探针跑通的是 `doc`/`file` 两种 kind 共用的那条底层管线。
// `doc`/`file` 各自的标签**创建**入口(方案文档面板 / 文件树右键"新标签打开")没有单独
// 驱动——那是各自入口的 UI 走查,不是这个功能本身的风险。

import { check, eq, group, launchApp, mountAllSkinCss, ok, openPreviewTab, report, sleep, clickPanelToggle, panelOpen } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('右侧面板「常驻」标签')

const P = projects()

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': {
      version: 1,
      tabs: [
        { id: 't1', title: '对话1', model: '', effort: 'medium', mode: 'manual', projectId: 'pA', sessionId: null, log: [] },
        { id: 't2', title: '对话2', model: '', effort: 'medium', mode: 'manual', projectId: 'pA', sessionId: null, log: [] }
      ],
      activeTabId: 't1',
    }
  }
})
const page = M.page
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

if (!(await panelOpen(page, 'right'))) await clickPanelToggle(page, '展开预览')

const chatTab = (title) => page.locator('.pane--chat .tabbar .tab', { hasText: title })
const previewSiteTabs = () => page.locator('.pane--preview .tabbar .tab[title^="预览"]')
const pinSep = () => page.locator('.pane--preview .tabbar__pin-sep-wrap')
const pinSepBefore = () => page.locator('.pane--preview .tabbar__pin-sep-hit--before')
const pinSepAfter = () => page.locator('.pane--preview .tabbar__pin-sep-hit--after')
const codeTab = () => page.locator('.pane--preview .tab--code')
const codeTabSel = '.pane--preview .tab--code'
const notesTab = () => page.locator('.pane--preview .tab--notes')
const notesTabSel = '.pane--preview .tab--notes'
const toolbar = () => page.locator('.preview-site__toolbar')
const tabByFlip = (id) => page.locator(`.pane--preview .tabbar .tab[data-flip="${id}"]`)

/** 拖拽第一步:在源标签上按下(共用同一个 DataTransfer,存进 window 好跨 evaluate 调用复用)。 */
async function dragStart(sel) {
  await page.evaluate((s) => {
    const el = document.querySelector(s)
    if (!el) throw new Error('找不到拖拽源:' + s)
    const dt = new DataTransfer()
    window.__pinDt = dt
    el.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }))
  }, sel)
}

/** 悬停在目标标签(或分隔线)的左半边(after=false)/右半边(after=true)——只到 `dragover`,
 *  不提交。落点(分隔线)只在这一步之后才会出现在 DOM 里,所以"位置对不对"只能在这个
 *  时间点检查——`drop` 一落地 `tab-dnd.ts` 的 `dropOn` 就已经 `dragEnd()` 把它摘了。 */
async function dragHover(targetSel, after) {
  await page.waitForSelector(targetSel, { timeout: 5_000 })
  await page.evaluate(
    ([sel, isAfter]) => {
      const dt = window.__pinDt
      const dst = document.querySelector(sel)
      if (!dst) throw new Error('找不到落点:' + sel)
      const r = dst.getBoundingClientRect()
      const clientX = isAfter ? r.left + r.width * 0.8 : r.left + r.width * 0.2
      const over = new DragEvent('dragover', {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
        clientX,
        clientY: r.top + r.height / 2
      })
      dst.dispatchEvent(over)
      if (!over.defaultPrevented) throw new Error('dragover 没有 preventDefault ⇒ 浏览器判定"这里不收"')
    },
    [targetSel, after]
  )
}

/** 提交:在当前悬停的目标上落下,然后在源标签上补一发 `dragend` 收尾(真实拖放里浏览器
 *  自己发的那一下,`dropOn` 已经在 `drop` 里自己 `dragEnd()` 过一次了,这里是保险)。 */
async function dragCommit(targetSel, srcSel) {
  await page.evaluate((sel) => {
    const dt = window.__pinDt
    const dst = document.querySelector(sel)
    if (!dst) throw new Error('找不到落点:' + sel)
    dst.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
  }, targetSel)
  await page.evaluate((s) => {
    const el = document.querySelector(s)
    el?.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: window.__pinDt }))
  }, srcSel)
}

/** 悬停 + 提交的组合,给不需要检查中间落点位置的场景用。 */
async function dragDrop(targetSel, after, srcSel) {
  await dragHover(targetSel, after)
  await dragCommit(targetSel, srcSel)
}

await check('PIN1', '起手没有常驻标签 —— 分隔线不画', async () => {
  eq(await pinSep().count(), 0)
})

await openPreviewTab(page)
const rtId = await previewSiteTabs().first().getAttribute('data-flip')
ok(typeof rtId === 'string' && rtId.length > 0, `拿到新建 site 标签的 id:${rtId}`)
const rtSel = `.pane--preview .tabbar .tab[data-flip="${rtId}"]`

await check('PIN2', '刚建出来的 site 标签挂在会话区,还没有分隔线', async () => {
  eq(await previewSiteTabs().count(), 1, '对话1 下的 site 标签数')
  eq(await pinSep().count(), 0, '没在拖 ⇒ 不画线')
})

/** 现在正在拖着的这一刻,`rtId` 那一枚在分隔线的**哪一侧** —— 这是"到底钉住了没有"的
 *  直接判据(常驻区在分隔线左边,会话区在右边)。类名/月牙都只能证明"画对了",证明不了
 *  落位:2026-09-29 用户报的那个 bug 就是月牙照亮、松手没进常驻区。 */
async function zoneOfWhileDragging(flipId) {
  return page.evaluate((id) => {
    const bar = document.querySelector('.pane--preview .tabbar')
    const sep = bar?.querySelector('.tabbar__pin-sep-wrap')
    const tab = bar?.querySelector(`.tab[data-flip="${id}"]`)
    if (!bar || !sep || !tab) return 'no-sep'
    // compareDocumentPosition:FOLLOWING(4)= sep 在 tab 之后 ⇒ tab 在常驻区。
    return tab.compareDocumentPosition(sep) & Node.DOCUMENT_POSITION_FOLLOWING ? 'pinned' : 'session'
  }, flipId)
}

await check('PIN3', '拖到「代码」tab 上 —— 左右半边都判 after,松手真的钉住(2026-09-29 那个"月牙亮了钉不住")', async () => {
  // 2026-09-29:「代码」不再是"顶替分隔线前侧占位区"的补丁,它就是**常驻区的第 0 枚**
  // (pinnedVisibleIds 含 CODE_ID)。它永远排第一 ⇒ "插到它前面"这个落点不存在 ⇒ 落点
  // 恒 `after`,月牙一律画在它右边缘。
  //
  // 旧版按「代码」自己那个窄矩形的中点判 before/after:拖到它**右半边**(紧挨着下一枚
  // 标签的那道缝,手最自然落的地方)判出来是"不常驻",月牙照亮、松手却钉不住 —— 这条
  // 用例的靶子就是那一下,所以下面**先左后右**各验一次,再提交在右半边。
  //
  // 2026-11-14:月牙从「代码」右沿挪到「记忆」右沿 —— 钉住的标签真正落在「记忆」后面。
  await dragStart(rtSel)
  await dragHover(codeTabSel, false)
  const clsLeft = await notesTab().getAttribute('class')
  ok(clsLeft?.includes('is-drop-after'), `悬停左半边也判 after,「记忆」类名却是 ${clsLeft}`)
  ok(!(await codeTab().getAttribute('class'))?.includes('is-drop'), '「代码」上不再画月牙(那道缝不是落点)')

  await dragHover(codeTabSel, true)
  eq(await pinSep().count(), 1, '正在拖 ⇒ 分隔线浮现(装饰用的点列还在)')
  eq(await pinSepBefore().count(), 0, '「代码」就是常驻区第 0 枚 ⇒ 常驻区不可能空 ⇒ 前侧占位区不画')
  eq(await pinSepAfter().count(), 0, '会话区非空(这一个 site 标签还没挪区)⇒ 后侧占位区也不必画')
  const clsRight = await notesTab().getAttribute('class')
  ok(clsRight?.includes('is-drop-after'), `悬停右半边(用户报的那一下)「记忆」类名是 ${clsRight}`)
  eq(await zoneOfWhileDragging(rtId), 'session', '还没松手 ⇒ 它还在会话区')

  await dragCommit(codeTabSel, rtSel)
  await sleep(300)
  eq(await pinSep().count(), 0, '松手不再拖 ⇒ 分隔线收起(哪怕常驻区非空)')
  eq(await tabByFlip(rtId).count(), 1, '还是同一个 RightTab 对象(id 没变、也没多出一份)')
  // ★ 真正的判据:它现在在分隔线的**左**边。
  await dragStart(rtSel)
  eq(await zoneOfWhileDragging(rtId), 'pinned', '月牙亮了但没钉住 —— 正是 2026-09-29 报的那个 bug')
  await page.evaluate((s) => {
    document
      .querySelector(s)
      ?.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: window.__pinDt }))
  }, rtSel)
  await sleep(150)
})

// ⚠️ 这一条是**补窟窿**的(2026-09-23)。上面 PIN3 只验了"分隔线在不在 DOM 里"、
// "落点类名对不对" —— 这两条在**线根本没画出来**的时候照样全绿:第一版用
// `border-left: var(--bw)` 画线,而倒影皮是 `--bw: 0`(全界面零描边的设计),
// 于是元素在、命中正常、类名也对,屏幕上一个像素都没有,用户当场报「拖动时没看到分隔符」。
// 判据因此必须落到**真的画了多宽、什么颜色**上,而且要四套皮逐个过 —— 只测默认皮
// 正是漏掉它的原因。2026-09-25 分隔线选定「把手点」样式后,画法重新回到 `::before`
// (两个堆叠的圆点,`.tabbar__pin-sep-line` 本体只是定位容器),这条改验 `::before` 的
// 宽高/颜色,再连带验"两侧触发区(`-wrap`)命中盒有没有面积"。
await check('PIN3b', '每套皮下分隔线都真的画得出来(不吃 --bw,零描边的皮是靶子)', async () => {
  await dragStart(rtSel)
  await dragHover('.pane--preview .tabbar__pin-sep-wrap', false)
  // 插件皮的 CSS 先全挂上,逐皮改 data-skin 才量得到那套皮。
  for (const skin of await mountAllSkinCss(page)) {
    const paint = await page.evaluate((s) => {
      document.documentElement.dataset.skin = s
      const line = document.querySelector('.pane--preview .tabbar__pin-sep-line')
      const wrap = document.querySelector('.pane--preview .tabbar__pin-sep-wrap')
      if (!line || !wrap) return null
      const dot = getComputedStyle(line, '::before')
      const box = wrap.getBoundingClientRect()
      return { w: dot.width, bg: dot.backgroundColor, boxW: box.width, boxH: box.height }
    }, skin)
    ok(paint !== null, `${skin}:分隔线不在 DOM 里`)
    ok(
      paint.w !== '0px' && paint.w !== 'auto',
      `${skin}:点宽是 ${paint.w} —— 画不出来(第一版 border-left: var(--bw) 就死在这儿)`
    )
    // 透明 = 没画。rgba(…, 0) / transparent 两种写法都要拦。
    ok(
      !/rgba\(.*,\s*0\)$/.test(paint.bg) && paint.bg !== 'transparent',
      `${skin}:点色是 ${paint.bg} —— 透明的,等于没画`
    )
    // 两侧触发区加起来的命中盒也得有面积,否则拖过去够不着。
    ok(paint.boxW > 0 && paint.boxH > 0, `${skin}:命中盒是 ${paint.boxW}×${paint.boxH},拖过去够不着`)
  }
  await page.evaluate(() => {
    document.documentElement.dataset.skin = 'selena'
  })
  await dragCommit('.pane--preview .tabbar__pin-sep-wrap', rtSel)
  await sleep(300)
})

// 2026-11-14 用户报「拖到『记忆』上月牙不亮、松手钉不住」。这条走的是最坏的事件序:
// 悬停之后补一发子元素冒上来的 dragleave(relatedTarget 仍在「记忆」里面)、**不再**补
// dragover 就直接 drop —— 旧版 dragleave 无条件清落点,drop 拿到空落点直接 return。
await check('PIN3c', '拖到「记忆」上 —— 子元素 dragleave 不抹月牙,松手钉进常驻区', async () => {
  // 先把它挪回会话区,好让这一枚有东西可钉(PIN3b 末尾把它落在了分隔线左侧 = 仍是常驻)。
  await dragStart(rtSel)
  await dragDrop('.pane--preview .tabbar__pin-sep-wrap', true, rtSel)
  await sleep(300)
  await dragStart(rtSel)
  eq(await zoneOfWhileDragging(rtId), 'session', '前置:它在会话区')
  await dragHover(notesTabSel, false)
  await page.evaluate((sel) => {
    const tab = document.querySelector(sel)
    const title = tab.querySelector('.tab__title')
    title.dispatchEvent(new DragEvent('dragleave', { bubbles: true, dataTransfer: window.__pinDt, relatedTarget: tab }))
  }, notesTabSel)
  await sleep(50)
  const cls = await notesTab().getAttribute('class')
  ok(cls?.includes('is-drop-after'), `子元素 dragleave 之后月牙还该亮着,「记忆」类名是 ${cls}`)
  // 再来一发离开到外面(relatedTarget = 标签条本身):这回月牙该灭,但 drop 照样要钉得住。
  await page.evaluate((sel) => {
    const tab = document.querySelector(sel)
    tab.dispatchEvent(
      new DragEvent('dragleave', { bubbles: true, dataTransfer: window.__pinDt, relatedTarget: tab.parentElement })
    )
  }, notesTabSel)
  await sleep(50)
  ok(!(await notesTab().getAttribute('class'))?.includes('is-drop'), '真离开 ⇒ 月牙灭')
  await dragCommit(notesTabSel, rtSel)
  await sleep(300)
  await dragStart(rtSel)
  eq(await zoneOfWhileDragging(rtId), 'pinned', '松手在「记忆」上 ⇒ 钉进常驻区')
  await page.evaluate((s) => {
    document
      .querySelector(s)
      ?.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: window.__pinDt }))
  }, rtSel)
  await sleep(150)
})

await check('PIN4', '切到没有这标签的对话2 —— 常驻标签仍然可见、可点(不在拖 ⇒ 分隔线不画)', async () => {
  await chatTab('对话2').click()
  await sleep(300)
  eq(await previewSiteTabs().count(), 1, '对话2 自己没开过 site 标签,这一个是常驻区借的')
  eq(await pinSep().count(), 0, '没在拖 ⇒ 分隔线不画')

  await tabByFlip(rtId).click()
  await page.waitForSelector('.preview-site__toolbar', { timeout: 5_000 })
  eq(await toolbar().count(), 1, '点常驻标签 ⇒ 工具条跟着显示')

  await codeTab().click()
  await sleep(150)
  eq(await toolbar().count(), 0, '切回代码 ⇒ 工具条消失')
  ok((await codeTab().getAttribute('class'))?.includes('is-active'), '代码 tab 高亮')

  await tabByFlip(rtId).click()
  await page.waitForSelector('.preview-site__toolbar', { timeout: 5_000 })
  eq(await toolbar().count(), 1, '再点回常驻标签 ⇒ 工具条重新出现(来回切不错位)')
})

await check('PIN5', '切回对话1 —— 常驻标签还在,对话1 自己的 rightTabs 已经空了(标签搬走了,不是复制)', async () => {
  await chatTab('对话1').click()
  await sleep(300)
  eq(await previewSiteTabs().count(), 1, '对话1 下只剩这一个常驻标签,没有自己的 site 标签')
})

await check('PIN6', '在对话2 下把常驻标签拖到分隔线右半边 ⇒ 取消常驻,挂到当前会话(对话2)', async () => {
  await chatTab('对话2').click()
  await sleep(200)
  await dragStart(rtSel)
  await dragHover('.pane--preview .tabbar__pin-sep-wrap', true)
  eq(
    await pinSepAfter().getAttribute('class'),
    'tabbar__pin-sep-hit tabbar__pin-sep-hit--after is-drop-target',
    '悬停右半边 ⇒ 退路高亮落在右侧区域上'
  )
  // 2026-09-25 第三轮:挪到「+」按钮上——比分隔线自己的命中盒更靠右、够不着任何具体标签
  // 的空白处。验证 .tabbar 容器级兜底(没被 .tab/.tabbar__pin-sep-wrap 接住时,由 .tabbar
  // 自己的 onDragOver 按 clientX 相对分隔线的位置兜底算落点)照样能点亮同一侧高亮,不需要
  // 精确落进那个专属的小命中盒。
  await dragHover('.pane--preview .tab__new', true)
  eq(
    await pinSepAfter().getAttribute('class'),
    'tabbar__pin-sep-hit tabbar__pin-sep-hit--after is-drop-target',
    '落在「+」按钮上(容器级兜底,不是分隔线自己的命中盒)⇒ 退路高亮照样点在右侧区域上'
  )
  await dragCommit('.pane--preview .tab__new', rtSel)
  await sleep(300)
  eq(await pinSep().count(), 0, '不在拖了 ⇒ 分隔线消失')
  eq(await previewSiteTabs().count(), 1, '标签还在,只是换了归属')
})

await check('PIN7', '切回对话1 —— 标签没跟过去(证明挂的是对话2,不是原来的对话1)', async () => {
  await chatTab('对话1').click()
  await sleep(300)
  eq(await previewSiteTabs().count(), 0, '对话1 下这一个都没有了')
})

await check('PIN8', '切回对话2 —— 标签还在,能正常点开', async () => {
  await chatTab('对话2').click()
  await sleep(300)
  eq(await previewSiteTabs().count(), 1)
  await tabByFlip(rtId).click()
  await page.waitForSelector('.preview-site__toolbar', { timeout: 5_000 })
  eq(await toolbar().count(), 1)
  await codeTab().click()
})

await check('PIN9', '关闭项目(常驻区非空时)⇒ 重新打开后常驻标签不会复活', async () => {
  // 再钉一次,好让"关项目"这一下有真东西可清。
  await dragStart(rtSel)
  await dragDrop('.pane--preview .tabbar__pin-sep-wrap', false, rtSel)
  await sleep(300)
  eq(await pinSep().count(), 0, '钉完、不在拖了 ⇒ 分隔线又收起')

  await page
    .locator('.ptabs__tab:not(.ptabs__tab--daily)', { has: page.locator('[aria-label="项目 项目A"]') })
    .locator('.ptabs__close')
    .click()
  await sleep(600)
  eq(await page.locator('.ptabs__pick[aria-label="项目 项目A"]').count(), 0, '项目A 从标签条上消失(关闭,不是移出)')

  // 从「+」菜单重新打开——对话保留,右侧常驻状态应该已经清空。
  await page.locator('.ptabs__add').click()
  await sleep(300)
  // AnchoredPopover 是 portal 到 `document.body` 的(躲 `.titlebar` 自己的层叠上下文,
  // 见 App.tsx addBtnRef 那段注释)——不长在 `.ptabs__more` 底下。
  await page.locator('.ptabs-picker .picker__opt', { hasText: '项目A' }).first().click()
  await sleep(700)
  await page.locator('.ptabs__pick[aria-label="项目 项目A"]').click()
  await sleep(300)

  eq(await chatTab('对话1').count(), 1, '对话1 还在(关项目不删对话)')
  eq(await chatTab('对话2').count(), 1, '对话2 还在')
  eq(await pinSep().count(), 0, '没有常驻标签了 ⇒ 分隔线不画')
  eq(await previewSiteTabs().count(), 0, '常驻标签没有复活(pinnedTabs[pA] 被清空了)')
})

await M.app.close()
report()
