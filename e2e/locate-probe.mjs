// 会话导航条 `.turnhud` —— `npm run e2e:locate`
//
// ⚠️ 这个探针原来测的是**吸顶提问左上角那枚准星徽标**(`.locate`)。2026-08-18(A 组)那枚
//    徽标连同吸顶气泡、两只 1px 哨兵一起删了,「你在哪一轮 + 回到那一轮」改由会话区顶上
//    一根常驻的横条 `.turnhud` 承担。断言全部重写,但**守的还是同三件事** —— 那三件事是
//    用户先后报过三次的真 bug,换了实现不等于换了风险:
//   ① **16px 错位**:判定线必须取滚动区的 **content box** 上沿(padding 之内),不是
//      padding box。差这一个 padding-top(实测 92 vs 108)时,段首落在这 16px 带里,
//      看着已经进入下一轮了、判据却还说没有。现在这条线由 App.tsx 的 `parkLine` 给出。
//   ② **判据只看段首就永远成立**:老实现里每一段自己判自己,于是每条更早的提问都自称
//      吸附中,徽标长在早已滚出屏幕的气泡上(实测 top:-599)。新实现全局取**最后一个**
//      越过线的段,按构造只有一个赢家 —— L1 直接对着"横条上写的是哪一轮"验,比验 class
//      硬得多:指错轮次会当场读出错的提问文本。
//   ③ **一步跳过整屏就漏判**(用户第二次报"右上角回退键在、左上角准星没了"):判据当年挂在
//      IntersectionObserver 的相交**事件**上,而"从屏下方一步跨到屏上方"两头都是
//      not-intersecting、阈值索引都是 0 —— 一次回调都不派发。切对话、点「回到最新」、开旧
//      对话吸底走的全是这条路。现在事件只负责踢一下、位置每次**现量**(watchPark)。L4 守这条。
//
// 所以这里的断言仍是**扫描式**的:只在一个滚动位置上采样、或者只查"DOM 里有没有 .turnhud",
// 当年一直是绿的 —— 那种断言一条都不留。
//
// ⚠️ `noThrottle` 是必需的:位置由 rAF 驱动(scroll / RO / MO 都只是把它踢起来),而窗口被
//    别的窗口盖住时 Chromium 判它 occluded、把 rAF 压到 ~5fps。不强开前台,跑的时候屏幕上
//    不会弹窗口。⚠️ 谁要是把判据改回 IntersectionObserver,这条得跟着改回去。

import { check, eq, launchApp, ok, report, section, until } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const TAB = 'e2e-locate'
/** D 组种子里那三个文件(第 4/8/12 轮各改一次)。第三个**故意没有 diff 卡** —— 只有检查点
 *  知道它被改过(真实世界里那是 Bash 里的 `sed -i` / 跑生成脚本干的)。 */
const D_ALPHA = '/proj/src/alpha.ts'
const D_BETA = '/proj/src/beta.ts'
const D_GEN = '/proj/gen/out.json'
/** 只挂在**第 8 轮**上的一条长路径(也是只有检查点知道的那种)。D5 靠它把浮层撑到 max-width:
 *  短路径的清单只有 240px 宽,压根摊不出会话区(实测 spill −209px)⇒ "会不会被右侧面板盖住"
 *  无从谈起。UUID 目录不是编的,真实项目里 `.cache/<uuid>/` 一抓一大把(见 `.turnhud__pop`
 *  的 max-width 那段注释:460 → 560 就是为这种路径调的)。 */
const D_LONG = '/proj/.cache/2650616e-8fa0-4f17-a157-c211f995ab21/generated/turnfiles-width.json'
/** 一张 Edit 卡。`change.hunks` 是行数的**唯一**来源(见 turn-changes.ts 头注)。 */
const editCard = (id, filePath, oldText, newText) => ({
  id,
  kind: 'tool',
  toolUseId: `e2e-tu-${id}`,
  label: 'Edit',
  tool: 'Edit',
  done: true,
  change: { filePath, hunks: [{ oldText, newText }] }
})
/** 长问答 ≈ 几屏高:要真的能滚,才谈得上"上一轮已经滚出去了"。 */
const buildLog = (rounds) => {
  const log = []
  let n = 1
  for (let i = 1; i <= rounds; i++) {
    // `rewindUuid` 是真实会话里由 SDK 的 checkpoint 事件回填到提问上的(chat-log.ts:412);
    // 种子里直接给,横条上那颗 ↩ 才有东西可挂 —— 没有它整组回退/分叉能力是哑的。
    log.push({ id: n++, kind: 'user', text: `第 ${i} 个问题`, rewindUuid: `e2e-uuid-${i}` })
    // 每三轮塞一份步骤清单:横条上进度那一格要有真数据才验得动(L5),而且
    // "有的轮次有、有的没有"正是 L5 要覆盖的形状(没有的轮次整格不画)。
    if (i % 3 === 0)
      log.push({
        id: n++,
        kind: 'todos',
        todos: [
          { content: `第 ${i} 轮第一步`, status: 'completed' },
          { content: `第 ${i} 轮第二步`, status: 'in_progress', activeForm: `正在做第 ${i} 轮第二步` },
          { content: `第 ${i} 轮第三步`, status: 'pending' }
        ]
      })
    log.push({ id: n++, kind: 'assistant', text: `第 ${i} 段回答。`.repeat(40) })
    // D 组:每 4 轮改一次文件。两张卡(算得出 +x −y)+ 一个只有检查点知道的文件。
    if (i % 4 === 0) {
      log.push(editCard(n++, D_ALPHA, '一\n二\n三', '甲\n乙'))
      log.push(editCard(n++, D_BETA, 'x', 'y'))
      // 第 8 轮多一条长路径(只给 D5 用,见 D_LONG)。别加到第 4 轮上 —— D2/D3 对那一轮的
      // 条数、行序、"还有 N 个"逐字断言过。
      const files = i === 8 ? [D_ALPHA, D_BETA, D_GEN, D_LONG] : [D_ALPHA, D_BETA, D_GEN]
      log.push({ id: n++, kind: 'checkpoint', uuid: `e2e-ck-${i}`, fileCount: files.length, files })
    }
    // 第 5 轮是**老会话的形状**:检查点自报改了 5 个文件,但没存名单(2026-08-18 之前落盘的
    // 记录都是这样)。清单只列得出有卡的那一个,剩下 4 个要如实说"没列出来"。
    if (i === 5) {
      log.push(editCard(n++, D_ALPHA, '旧', '新'))
      log.push({ id: n++, kind: 'checkpoint', uuid: `e2e-ck-old-${i}`, fileCount: 5 })
    }
  }
  return log
}
const launch = (rounds = 12) =>
  launchApp({
    // 窗口被盖住 → Chromium 判 occluded → 停合成 → rAF 掉到 5fps。见文件头。
    noThrottle: true,
    seed: {
      ...defaultSeed(),
      'selena-state.json': {
        version: 1,
        tabs: [
          {
            id: TAB,
            title: '定位',
            model: '',
            effort: 'medium',
            mode: 'manual',
            projectId: 'general',
            sessionId: null,
            log: buildLog(rounds)
          }
        ],
        activeTabId: TAB
      }
    }
  })

/**
 * 当前这一屏的实况。
 *
 * `wantIdx` 是**独立算一遍**的地面真相:停靠线取滚动区 content box 上沿(①那条)、往下
 * 放宽 LEAD,然后取最后一个段首已经越过它的段。刻意不读组件的任何 state / class ——
 * 否则就是拿被测状态当标准答案,①②那两类"看着对、判据说不对"的毛病永远测不出来。
 *
 * ⚠️ LEAD 是这份"地面真相"里**唯一一个约定量**,必须跟 App.tsx 的 `HUD_LEAD` 对上
 *    (含义:段首从横条底下露出来就算进入了这一轮)。它不是白写的常量 —— L3 会用一条
 *    **不含公式**的几何断言(跳过去的提问必须整个落在横条下边缘之下)把它和 CSS 的
 *    scroll-margin-top 一起钉住,两个数谁单独改了都会红。
 */
const LEAD = 40
const surveyIn = (page) =>
  page.evaluate((lead) => {
    const root = document.querySelector('.chat__body')
    const rb = root.getBoundingClientRect()
    const contentTop = rb.top + parseFloat(getComputedStyle(root).paddingTop)
    const log = document.querySelector('.chat__log[data-focus-region="chat"]')
    const secs = [...log.querySelectorAll(':scope > .chat__section')]
    let wantIdx = null
    secs.forEach((s, i) => {
      if (s.getBoundingClientRect().top < contentTop + lead) wantIdx = i
    })

    const bar = document.querySelector('.turnhud')
    let hud = null
    if (bar) {
      const br = bar.getBoundingClientRect()
      const ico = bar.querySelector('.turnhud__ico')
      const q = ico.getBoundingClientRect()
      const el = document.elementFromPoint(q.left + q.width / 2, q.top + q.height / 2)
      const prog = bar.querySelector('.turnhud__prog')
      const files = bar.querySelector('.turnhud__files')
      hud = {
        // ⌖ 在滚动区可视范围内 + 那一点上命中的就是它自己(没被标签栏之类盖住)
        icoOk: q.top >= rb.top && q.bottom <= rb.bottom && Boolean(el && ico.contains(el)),
        icoTop: Math.round(q.top),
        bottom: Math.round(br.bottom),
        hit: el ? `${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0]}` : 'null',
        summary: bar.querySelector('.turnhud__sum .turnhud__label')?.textContent ?? '',
        hasRewind: Boolean(bar.querySelector('.turnhud__rw .rewind__btn')),
        prog: prog
          ? {
              count: prog.querySelector('.turnhud__count')?.textContent ?? '',
              label: prog.querySelector('.turnhud__label')?.textContent ?? ''
            }
          : null,
        /** ⛁ 那格也一并报回来:L5 要验"这一轮没改文件就整格不画"。 */
        hasFiles: Boolean(files),
        /**
         * 横条上**占了宽度却什么都看不见**的格子。
         *
         * ⚠️ 不能靠"横条右沿减最后一格右沿"来量:留位那种写法是 `visibility: hidden`,
         *    **照旧占布局**,右沿就贴在它身上,量出来的缝隙和没空格子时一模一样。
         *    所以逐个格子看:有宽度、但既没有可见文字也没有 svg ⇒ 就是一块空白。
         */
        blanks: [...bar.children]
          .filter((c) => {
            if (c.getBoundingClientRect().width <= 0) return false
            // 整棵子树里找一处"看得见的墨":可见 + 不透明 + (是 svg 或自己带文字)。
            // 一处都没有 ⇒ 这格占着宽度画了个空。
            return ![c, ...c.querySelectorAll('*')].some((n) => {
              const cs = getComputedStyle(n)
              if (cs.visibility !== 'visible' || cs.opacity === '0') return false
              if (n.tagName.toLowerCase() === 'svg') return true
              return [...n.childNodes].some((t) => t.nodeType === 3 && t.textContent.trim())
            })
          })
          .map((c) => String(c.className).split(' ')[0] || c.tagName.toLowerCase())
      }
    }
    const bubble = wantIdx == null ? null : secs[wantIdx].querySelector('.msg--user')
    return {
      rootTop: Math.round(rb.top),
      rootBottom: Math.round(rb.bottom),
      contentTop: Math.round(contentTop),
      scrollTop: Math.round(root.scrollTop),
      viewH: Math.round(root.clientHeight),
      range: Math.round(root.scrollHeight - root.clientHeight),
      secCount: secs.length,
      wantIdx,
      /** 地面真相那一轮的提问文本 —— 横条上写的必须是它。 */
      wantText: bubble ? (bubble.querySelector('.msg__clip')?.textContent ?? '').trim() : null,
      /** 那一轮的提问气泡此刻在哪儿(L3 拿它验 ⌖ 的落点没被横条盖住)。 */
      wantTop: bubble ? Math.round(bubble.getBoundingClientRect().top) : null,
      hud
    }
  }, LEAD)

await section('会话导航条 · 指对轮次、⌖ 点得着(L1-L3, L5)', async () => {
  const L = await launch()
  const body = L.page.locator('.chat__body')
  await L.page.waitForSelector('.chat__body .msg--user', { timeout: 15_000 })

  /** 滚到可滚范围的百分比处(0=顶,100=底),并给状态一点收敛时间。 */
  const scrollTo = async (pct) => {
    await body.evaluate((el, p) => (el.scrollTop = Math.round(((el.scrollHeight - el.clientHeight) * p) / 100)), pct)
    await L.page.waitForTimeout(500)
  }
  const survey = () => surveyIn(L.page)

  const PCTS = Array.from({ length: 19 }, (_, k) => (k + 1) * 5) // 5% … 95%

  await check('L1', '**扫一遍滚动位置**:横条在、⌖ 点得着、而且写的就是几何上该指的那一轮', async () => {
    const bad = []
    let seen = 0
    for (const pct of PCTS) {
      await scrollTo(pct)
      const s = await survey()
      // 会话开头那 24px 里横条按设计不画(HUD_TOP_QUIET),那一档归 L2 管。5% 已经远在其外,
      // 这行是防呆:哪天有人把种子改短、5% 落进静默区,这里会跳过而不是报一条假红。
      if (s.scrollTop < 24 || s.wantIdx == null) continue
      seen++
      if (!s.hud) {
        bad.push(`${pct}%(该指第 ${s.wantIdx} 轮,横条整个没画)`)
        continue
      }
      if (!s.hud.icoOk) bad.push(`${pct}%(⌖ 点不着:上沿 ${s.hud.icoTop},滚动区 ${s.rootTop}~${s.rootBottom},那一点上命中 ${s.hud.hit})`)
      // ② 那条老毛病换成了正面断言:指错轮次会在这里读出**别的**提问文本。
      if (s.hud.summary !== s.wantText) bad.push(`${pct}%(该指第 ${s.wantIdx} 轮「${s.wantText}」,横条上写的是「${s.hud.summary}」)`)
      if (!s.hud.hasRewind) bad.push(`${pct}%(第 ${s.wantIdx} 轮的 ↩ 回退/分叉没挂上)`)
    }
    ok(seen >= 14, `样本要够:量到 ${seen} 个"已经进入某一轮"的位置`)
    ok(bad.length === 0, `这些位置上横条不对:${bad.join(' | ')}`)
  })

  await check('L2', '停在会话开头时横条不画 —— 第一条提问就在眼前,没什么可定位的,画出来正好盖住它的上沿', async () => {
    await body.evaluate((el) => (el.scrollTop = 0))
    await L.page.waitForTimeout(500)
    eq(await L.page.locator('.turnhud').count(), 0, '停在最顶上:横条不在')
    // 手指蹭一下(3px)不该让横条啪地弹出来盖住第一句 —— 这条守的是 HUD_TOP_QUIET 那 24px。
    await body.evaluate((el) => (el.scrollTop = 3))
    await L.page.waitForTimeout(400)
    eq(await L.page.locator('.turnhud').count(), 0, '蹭 3px:横条仍然不画')
    // 真的开始滚了就必须有 —— 否则上面两条用"横条永远不画"也能骗过去。
    await body.evaluate((el) => (el.scrollTop = 120))
    await until(async () => (await L.page.locator('.turnhud').count()) === 1, { label: '滚起来之后横条出现' })
  })

  await check('L3', '点 ⌖ 回到这一轮的原位:提问要整个落在横条**下面**,而且横条还指着同一轮', async () => {
    await scrollTo(45)
    const before = await survey()
    ok(before.hud, '先得有横条可点')
    const beforeTop = before.scrollTop
    // ⚠️ 按 aria-label 选,不能按 `.turnhud__ico` —— C 组之后横条上有**两颗**同款圆钮
    //    (⌖ 定位 与 ✎ 改写提问),按类名选会 strict mode violation。
    await L.page.getByRole('button', { name: '回到这一轮提问的位置' }).click()
    await until(async () => (await body.evaluate((el) => el.scrollTop)) < beforeTop, { label: '往上滚回去了' })
    await L.page.waitForTimeout(600) // 平滑滚动收尾
    const after = await survey()
    // 这两条**不含公式**,钉的是 CSS 的 `.chat__section { scroll-margin-top }` 与 App.tsx 的
    // `HUD_LEAD` 这一对数(它俩必须配对,注释里互相点了名):
    //  · 落点太高 ⇒ 提问藏在横条背后,定位完看不见自己定位到哪儿(scroll-margin 不够);
    //  · 落点太低 ⇒ 越出放宽带,横条退回**上一轮** —— 眼前是第 5 个问题、横条上写第 4 个
    //    (2026-08-18 实测过这个 off-by-one,scroll-margin 24px 时必现)。
    ok(after.hud, '定位过去之后横条还在(它上面的 ↩ / 进度 / 摘要不该跟着消失)')
    eq(after.hud.summary, before.hud.summary, '还指着同一轮')
    ok(
      after.wantTop >= after.hud.bottom,
      `提问要落在横条下边缘之下:提问上沿 ${after.wantTop},横条下沿 ${after.hud.bottom}`
    )
    ok(
      after.wantTop - after.hud.bottom <= 24,
      `又不能掉太下面(白扔一块屏):现在差 ${after.wantTop - after.hud.bottom}px`
    )
  })

  // ⚠️ 这条原来断言的是**相反**的行为(「没清单的轮次留位不显示,横条右沿不许一轮一跳」)。
  //    2026-08-18 用户否掉了留位:留位换来的是横条右段常年挂一块空白。现在验的是
  //    「没内容就整格不画」+「横条上一格空白都不许有」。
  await check('L5', '进度那一格:有清单的轮次显数、没清单的轮次**整格不画**(横条上不许有空格子)', async () => {
    const withTodos = []
    const without = []
    for (const pct of PCTS) {
      await scrollTo(pct)
      const s = await survey()
      if (!s.hud) continue
      // 种子里每 3 轮一份清单(3/3 completed=1、in_progress=1),所以两种轮次都会扫到。
      ok(
        s.hud.blanks.length === 0,
        `第 ${s.wantIdx} 轮(${pct}%):横条上有占宽度却什么都不显示的格子 —— ${s.hud.blanks.join(', ')}`
      )
      if (s.hud.prog) withTodos.push({ pct, ...s.hud.prog })
      else without.push({ pct, idx: s.wantIdx })
    }
    ok(withTodos.length >= 2, `要扫到带清单的轮次:${withTodos.length} 个`)
    ok(without.length >= 2, `也要扫到不带清单的轮次(验整格不画):${without.length} 个`)
    const wrong = withTodos.filter((p) => p.count !== '1/3' || !p.label.includes('第二步'))
    ok(wrong.length === 0, `这些位置的进度读数不对:${wrong.map((p) => `${p.pct}%(${p.count} / ${p.label})`).join(' | ')}`)
  })

  ok(L.cspErrors.length === 0, `CSP 违规:${L.cspErrors.join(' | ')}`)
  await L.app.close()
})

// ⚠️ 另起一个实例:L1 那种 5% 一步的扫描**会把状态养好**,在同一个页面里测不出这条。
//    IntersectionObserver 只在"阈值被跨过"时派发,而 5% 一小步不足一屏 —— 段首是慢慢穿过
//    滚动区的,穿过程中必有若干帧采到"相交",于是判据一路都对。
await section('会话导航条 · 一步跳过整屏之后仍然指对(L4)', async () => {
  // 40 轮:得有好几屏可滚,这样"一步跳"才跳得过一整屏(12 轮时实测跳 25%/45% 都不足一屏)。
  const L = await launch(40)
  const body = L.page.locator('.chat__body')
  await L.page.waitForSelector('.chat__body .msg--user', { timeout: 15_000 })
  const jumpTo = async (px) => {
    await body.evaluate((el, y) => (el.scrollTop = y), px)
    await L.page.waitForTimeout(600)
  }
  const geo = await L.page.evaluate(() => {
    const el = document.querySelector('.chat__body')
    return { viewH: el.clientHeight, range: el.scrollHeight - el.clientHeight }
  })

  await check('L4', '**一步跳过整屏**之后(切对话、点「回到最新」、开旧对话吸底走的都是这条),横条也得指对', async () => {
    // 落点按**整屏为单位**取,而不是按百分比 —— 要的就是"一跳跨过整个滚动区"这件事本身。
    // 每个落点再撒几个零头,好让其中一些落在轮次中间(整屏的倍数容易正好落在轮次交界处)。
    const targets = []
    for (const k of [1.35, 2.1, 2.85, 3.6]) for (const off of [0, 37]) targets.push(Math.round(geo.viewH * k) + off)
    const usable = targets.filter((y) => y <= geo.range && y > geo.viewH)
    ok(usable.length >= 4, `可滚范围要够:视口 ${geo.viewH}px,可滚 ${geo.range}px,能用的落点 ${usable.length} 个`)
    const bad = []
    let seen = 0
    for (const y of usable) {
      await jumpTo(0) // 先回最顶,让这一跳真的是"从屏外一步跨进来"
      await jumpTo(y)
      const s = await surveyIn(L.page)
      if (s.wantIdx == null) continue
      seen++
      if (!s.hud) bad.push(`一步跳到 ${y}px(该指第 ${s.wantIdx} 轮,横条整个没画)`)
      else if (!s.hud.icoOk) bad.push(`一步跳到 ${y}px(⌖ 点不着,上沿 ${s.hud.icoTop},命中 ${s.hud.hit})`)
      else if (s.hud.summary !== s.wantText) bad.push(`一步跳到 ${y}px(该指「${s.wantText}」,横条上写的是「${s.hud.summary}」)`)
    }
    ok(seen >= 2, `样本要够:量到 ${seen} 个"一步跳过去、且已进入某一轮"的位置`)
    // 老代码这里是 0/N 全红:判据只认 IntersectionObserver 的相交事件,而"从屏下方一步跨到
    // 屏上方"两头都是 not-intersecting、阈值索引都是 0 —— 一次回调都不派发。用户看到的就是
    // "右上角回退键在,左上角准星没了"。
    ok(bad.length === 0, `这些一步跳位之后横条不对:${bad.join(' | ')}`)
  })

  ok(L.cspErrors.length === 0, `CSP 违规:${L.cspErrors.join(' | ')}`)
  await L.app.close()
})

// ── D 组:横条上那枚 ⛁「这一轮改了什么」 ────────────────────────────────────────
//
// 守的是三件在真实会话里出过错、光看代码看不出来的事:
//  ① 条数的**地面真相是检查点**,不是 diff 卡 —— 只数卡的话,Bash 改的文件会凭空消失;
//  ② 行数**只能**来自卡,没有卡的文件必须显式地"不知道"(一横),不能画成 `+0 −0`;
//  ③ 老会话(检查点没存名单)不能装作只改了列得出来的那几个 —— 差额要如实说出来。
await section('会话导航条 · ⛁ 这一轮改了什么(D1-D4)', async () => {
  const L = await launch()
  const page = L.page
  await page.waitForSelector('.chat__body .msg--user', { timeout: 15_000 })

  /** 滚到第 n 轮(种子里第 n 轮 = 第 n-1 段),并确认横条真的指着它。 */
  const gotoRound = async (n) => {
    await page.evaluate((i) => {
      const log = document.querySelector('.chat__log[data-focus-region="chat"]')
      log.querySelectorAll(':scope > .chat__section')[i].scrollIntoView({ block: 'start' })
    }, n - 1)
    await page.waitForTimeout(500)
    const s = await surveyIn(page)
    eq(s.hud?.summary, `第 ${n} 个问题`, `横条指着第 ${n} 轮`)
  }
  /** 横条上 ⛁ 那一格 + (开着的话)浮层里那份清单的实况。
   *  ⚠️ 浮层**不在** `.turnhud` 里面 —— 它 portal 到 `document.body`(2026-08-18:摊开后被
   *     右侧代码面板盖住,改走 `AnchoredPopover`,见 App.tsx `TurnHudPop` 的头注)。所以
   *     这里对 pop 一律从 `document` 查,只有那一格 chip 还在横条上。往 `bar` 里查的话
   *     rows 恒为空、`pops` 恒为 0,D2/D3 会变成一组永远绿的空断言。 */
  const filesNow = () =>
    page.evaluate(() => {
      const bar = document.querySelector('.turnhud')
      const chip = bar?.querySelector('.turnhud__files')
      if (!chip) return { chip: null, pops: document.querySelectorAll('.turnhud__pop').length }
      return {
        chip: {
          count: chip.querySelector('.turnhud__count')?.textContent ?? '',
          label: chip.querySelector('.turnhud__label')?.textContent ?? '',
          title: chip.getAttribute('title')
        },
        // 一个横条同一时刻只该有一个浮层摊开(pop 是单选的),这个数就是拿来钉它的。
        pops: document.querySelectorAll('.turnhud__pop').length,
        rows: [...document.querySelectorAll('.turnhud__pop .turnfiles__row')].map((r) => ({
          name: r.querySelector('.turnfiles__name')?.textContent ?? '',
          dir: r.querySelector('.turnfiles__dir')?.textContent ?? '',
          // 两个数分开读:它们是相邻的两个 <b>,靠 flex gap 分开、DOM 里中间**没有空白**,
          // 连在一起读会得到 "+2−3" 这种一看就像笔误的串。
          add: r.querySelector('.turnfiles__stat .is-add')?.textContent ?? '',
          del: r.querySelector('.turnfiles__stat .is-del')?.textContent ?? '',
          stat: (r.querySelector('.turnfiles__stat')?.textContent ?? '').replace(/\s+/g, ' ').trim(),
          unknown: Boolean(r.querySelector('.turnfiles__stat.is-unknown')),
          full: r.getAttribute('title')
        })),
        more: document.querySelector('.turnhud__pop .turnfiles__more')?.textContent ?? ''
      }
    })

  await check('D1', '改过文件的轮次才有 ⛁ —— 只问了一句的轮次横条上不多这一格', async () => {
    await gotoRound(4)
    ok((await filesNow()).chip, '第 4 轮改了文件:⛁ 在')
    for (const n of [3, 7]) {
      await gotoRound(n)
      const f = await filesNow()
      ok(!f.chip, `第 ${n} 轮没改文件:⛁ 不该出现(现在 count=${f.chip?.count})`)
    }
  })

  await check('D2', '摊开清单:条数按检查点(含没有卡的那个)、行数只按卡、没有卡的那行画一横', async () => {
    await gotoRound(4)
    let f = await filesNow()
    // 三个文件里只有两个有卡 —— 数字要是 2,说明条数又去数卡了(①)。
    eq(f.chip.count, '3', '⛁ 上的条数 = 检查点自报的 3(alpha + beta + 只有它知道的 out.json)')
    eq(f.chip.label, '+3 −4', '⛁ 上的行数 = 两张卡合计(+2−3 与 +1−1)')
    eq(f.rows.length, 0, '没点开之前清单不摊开')

    await page.locator('.turnhud__files').click()
    await page.waitForTimeout(200)
    f = await filesNow()
    eq(f.pops, 1, '同一时刻只有一个浮层摊开')
    eq(
      f.rows.map((r) => r.name).join(','),
      'alpha.ts,beta.ts,out.json',
      '一行一个文件,顺序 = 第一次出现的顺序(有卡的在前,只有检查点知道的补在后)'
    )
    eq(`${f.rows[0].add}${f.rows[0].del}`, '+2−3', 'alpha.ts 的行数从它那张卡的 hunks 现算')
    eq(`${f.rows[1].add}${f.rows[1].del}`, '+1−1', 'beta.ts 同理')
    // ②:没有卡就没有 old→new 文本可数,必须显式"不知道";画成 +0 −0 会被读成"改了个寂寞"。
    ok(f.rows[2].unknown, 'out.json 没有卡 ⇒ 那一行是「不知道」的一横,不是 +0 −0')
    ok(!f.rows[2].stat.includes('+0'), `out.json 不许画成 +0 −0(现在是「${f.rows[2].stat}」)`)
    eq(f.rows[2].full, D_GEN, '全路径留在 title 里(行上只显示文件名 + 目录尾巴)')
    eq(f.more, '', '名单是全的 ⇒ 不该有"还有 N 个"那一行')
  })

  await check('D3', '老会话(检查点没存名单):列得出来的照列,差额如实说"还有 N 个没列出来"', async () => {
    await gotoRound(5)
    const f0 = await filesNow()
    // ③:名单只有 1 个、检查点说 5 个 ⇒ 报 5。报 1 就是拿"我能列出来的"冒充"这一轮改了的"。
    eq(f0.chip.count, '5', '⛁ 上的条数按检查点自报的 5')
    await page.locator('.turnhud__files').click()
    await page.waitForTimeout(200)
    const f = await filesNow()
    eq(f.rows.length, 1, '列得出来的只有有卡的那一个')
    eq(f.more, '还有 4 个文件没列出来', '差额要如实说')
  })

  await check('D4', '点清单里的一行:右侧代码面板打开,浮层自己收掉', async () => {
    eq(await page.locator('.pane--preview').count(), 0, '一开始右侧面板是收着的')
    await gotoRound(8)
    await page.locator('.turnhud__files').click()
    await page.waitForTimeout(200)
    await page.locator('.turnhud__pop .turnfiles__row').first().click()
    await until(async () => (await page.locator('.pane--preview').count()) === 1, { label: '右侧面板打开' })
    await page.waitForTimeout(200)
    eq(await page.locator('.turnhud__pop').count(), 0, '眼睛去右边看代码了,浮层不该还盖在会话上')
  })

  // ⚠️ D5 守的是 2026-08-18 用户报的第二个 bug:「⛁ 文件变更 / ○ 步骤清单 摊开后往右摊出
  //    会话区,被右侧代码面板盖住,文件路径右半截看不见」。三条判据分别对着三条根因:
  //    ① 浮层原先是 `.turnhud__slot` 里的 `absolute`,而 `.turnhud` 长在 `.chat__bodywrap`
  //       上、那层**没有 overflow** ⇒ 不是被裁一刀,是整片压到右边面板上;
  //    ② 壁纸模式给 `.pane--preview` 加的 `backdrop-filter` 建立层叠上下文,把会话区里那点
  //       z-index **困在局部** ⇒ 谁在后面谁赢,浮层压不过右侧面板(这条只在开壁纸的机器上
  //       才现形,所以必须用 `elementFromPoint` 去问"这一点上到底是谁",而不是查 z-index);
  //    ③ 原来一条横向 clamp 都没有。
  //    ⚠️ 变异验证(2026-08-18):把 `TurnHudPopBody` 退回修前那个「slot 里的裸 div + CSS
  //       absolute」,这条红在**症状**上 —— `摊出会话区 74px,那一点上是 DIV.editor__tree-head`,
  //       正是用户截图里"路径右半截被右侧面板吃掉"。三个前提缺一条就红不了(都实测过):
  //       开壁纸、窗口 1180px、第 8 轮那条 UUID 长路径。
  //    ⚠️ 刻意**不**断言"浮层不许越过会话区右沿" —— 那是修法里明确留下的取舍:文件路径需要
  //       宽度,盖住右侧面板一角是可以的(`.runpop` 460px 早就这么盖着)。要守的是"落在**窗口**
  //       里"+"这一点上命中的是它自己"。写成"不许出会话区"会把这个取舍反过来钉死。
  await check('D5', '★ 摊开的清单 portal 到 body、整片落在窗口里,而且没被右侧代码面板盖住', async () => {
    eq(await page.locator('.pane--preview').count(), 1, '前提:D4 把右侧代码面板留着开(会话区被挤窄,才测得出这条)')
    // ⚠️ **壁纸强开**。根因②(`backdrop-filter` 把 z-index 困在局部)只在开了壁纸的机器上
    //    现形 —— 而那正是用户的机器。CSS 只认 `:root[data-wallpaper='on']` 这个属性(见
    //    styles.css「wallpaper mode」那一段),所以直接写属性就够,不必往种子里塞一张图。
    //    ⚠️ 别删这一行:关着壁纸时右侧面板不是层叠上下文,浮层照样画在上面 ⇒ 下面那几条
    //       `elementFromPoint` 判据会变成一组永远绿的空断言(实测:2026-08-18 变异验证里
    //       没开壁纸那一版,浮层退回 slot 内的 absolute 之后 hit 三条**全是绿的**)。
    await page.evaluate(() => {
      document.documentElement.dataset.wallpaper = 'on'
    })
    // ⚠️ **把窗口缩到笔记本那个尺寸**。用户是在 14" 上报的这个 bug,而探针默认的窗口宽到
    //    连 560px 的浮层都摊不出会话区(实测 spill −209px)。缩窗口必须在**开浮层之前** ——
    //    `AnchoredPopover` 把 window 的 resize 当"关掉"(见 ui-shared.tsx),先开后缩会
    //    量到一个已经关掉的浮层。
    await L.app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].setSize(1180, 800)
    })
    await page.waitForTimeout(300)
    // 第 8 轮:那一轮的清单里有 D_LONG,浮层会被撑到 max-width。
    await gotoRound(8)
    await page.locator('.turnhud__files').click()
    await page.waitForSelector('.turnhud__pop', { timeout: 5000 })
    // 等 AnchoredPopover 那个两阶段落位跑完(先渲染到 -9999 量尺寸,再 setPos)。
    await until(async () => (await page.locator('.turnhud__pop[data-anchored="placed"]').count()) === 1, {
      label: '浮层量完锚点落位'
    })
    const g = await page.evaluate(() => {
      const pop = document.querySelector('.turnhud__pop')
      const r = pop.getBoundingClientRect()
      const wrap = document.querySelector('.chat__bodywrap').getBoundingClientRect()
      /** 这一点上 `elementFromPoint` 命中的是不是浮层自己 —— 被谁盖住都会翻。 */
      const at = (x, y) => {
        const el = document.elementFromPoint(x, y)
        return { self: Boolean(el && pop.contains(el)), who: el ? `${el.tagName}.${el.className}` : 'null' }
      }
      return {
        toBody: pop.parentElement === document.body,
        inBar: document.querySelectorAll('.turnhud .turnhud__pop').length,
        left: Math.round(r.left),
        right: Math.round(r.right),
        top: Math.round(r.top),
        bottom: Math.round(r.bottom),
        winW: window.innerWidth,
        winH: window.innerHeight,
        // 摊出会话区多少 —— 只进报错文本,**不判**(见上面的取舍)。
        spill: Math.round(r.right - wrap.right),
        hitL: at(r.left + 8, r.top + 12),
        hitR: at(r.right - 8, r.top + 12),
        hitB: at(r.left + r.width / 2, r.bottom - 8)
      }
    })
    // 前提:浮层得**真的**摊出会话区右沿,不然"会不会被右边那块盖住"根本无从谈起。
    // 摊不出去了就是种子/窗口变了(路径变短、窗口变宽),把 D 组的路径加长,别删这条。
    ok(g.spill > 0, `浮层压根没摊出会话区(spill ${g.spill}px)—— 这条测不到遮挡了`)
    // ⚠️ **症状在前、结构在后**。红的时候下一个人先读到的该是"用户看见了什么"(被谁盖住了、
    //    溢出多少),而不是"你没 portal" —— 后者是修法,不是 bug。
    ok(g.hitR.self, `★ 浮层右半边被盖住了(摊出会话区 ${g.spill}px),那一点上是 ${g.hitR.who} —— 文件路径右半截又看不见了`)
    ok(g.hitL.self, `浮层左半边被盖住了,那一点上是 ${g.hitL.who}`)
    ok(g.hitB.self, `浮层下半边被盖住了,那一点上是 ${g.hitB.who}`)
    ok(g.left >= 0, `浮层左沿 ${g.left} 跑到窗口左边外面去了`)
    ok(g.right <= g.winW, `浮层右沿 ${g.right} 越过窗口右沿 ${g.winW}(横向 clamp 没生效,溢出 ${g.right - g.winW}px)`)
    ok(g.top >= 0 && g.bottom <= g.winH, `浮层竖向出窗口了(top ${g.top} / bottom ${g.bottom} / 窗高 ${g.winH})`)
    ok(g.toBody, '浮层必须 portal 到 body —— 留在 `.turnhud__slot` 里就会被面板的 backdrop-filter 困住 z-index')
    eq(g.inBar, 0, '`.turnhud` 里不该再有浮层(留一份在里面 = 两套定位并存,以后必有一套被忘掉)')
    await page.keyboard.press('Escape')
    await page.waitForTimeout(200)
    eq(await page.locator('.turnhud__pop').count(), 0, 'Esc 关掉浮层(走取消链;两套 dismiss 并存的话这一记会穿两层)')
  })

  ok(L.cspErrors.length === 0, `CSP 违规:${L.cspErrors.join(' | ')}`)
  await L.app.close()
})

// ── ↩ 的那片菜单摊在哪儿(2026-08-18 用户报:提问一短,菜单就跑到会话区外面去了)────
//
// `.rewind__menu` 的 `right: 0`(贴着按钮往左摊 260px)当年是给**气泡右上角那颗角标**写的:
// 气泡右对齐、紧贴会话区右沿,往左摊怎么摊都还在区内。横条的前提正好反过来 —— 它
// `width: max-content` 靠左排,**提问一短整条就短**,↩ 离会话区左沿只剩一百来 px,往左摊
// 260 就摊出去了。而 `.turnhud` 是 absolute 在 `.chat__bodywrap` 上、那层**没有 overflow**
// ⇒ 不是被裁一刀,是整片压到左边那个面板上(用户截图里从菜单左边露出来的正是被压住的编辑器)。
//
// 断言全部是**几何**的:量菜单的 boundingClientRect 落没落在会话区里。刻意不查 CSS 属性 ——
// 断言 `left: 0` 的话,谁把定位锚点换个元素(这次的修法恰恰就是换锚点)就又能悄悄跑出去。
//
// 种子里的提问是「第 N 个问题」,本来就短 —— 这一组测的就是那个形状。
await section('↩ 的菜单不许摊出会话区(R1-R3)', async () => {
  const L = await launch()
  const page = L.page
  await page.waitForSelector('.chat__body .msg--user', { timeout: 15_000 })

  /** 菜单此刻的矩形 vs 会话区的矩形。两个数都往外量一格 —— 贴边不算越界。 */
  const boxes = () =>
    page.evaluate(() => {
      const menu = document.querySelector('.rewind__menu')
      if (!menu) return null
      const m = menu.getBoundingClientRect()
      // 会话区那层不滚动的壳:横条(absolute)与气泡菜单(在滚动区里)共用同一条左右边界。
      const w = document.querySelector('.chat__bodywrap').getBoundingClientRect()
      return {
        left: Math.round(m.left),
        right: Math.round(m.right),
        top: Math.round(m.top),
        bottom: Math.round(m.bottom),
        w: { left: Math.round(w.left), right: Math.round(w.right), bottom: Math.round(w.bottom) },
        /** 菜单正中那一点上命中的是不是它自己 —— 溢出到别的面板上时这条也会翻。 */
        hitSelf: (() => {
          const el = document.elementFromPoint(m.left + m.width / 2, m.top + 12)
          return Boolean(el && menu.contains(el))
        })()
      }
    })
  /** 菜单没摊出会话区。`where` 只进报错文本。 */
  const inPane = (b, where) => {
    ok(b, `${where}:菜单要在场`)
    ok(b.left >= b.w.left, `${where}:菜单左沿 ${b.left} 不许越过会话区左沿 ${b.w.left}(差 ${b.w.left - b.left}px)`)
    ok(b.right <= b.w.right, `${where}:菜单右沿 ${b.right} 不许越过会话区右沿 ${b.w.right}(差 ${b.right - b.w.right}px)`)
    ok(b.bottom <= b.w.bottom, `${where}:菜单下沿 ${b.bottom} 越过了会话区下沿 ${b.w.bottom}`)
    ok(b.hitSelf, `${where}:菜单被别的东西盖住了`)
  }

  await page.evaluate(() => {
    const log = document.querySelector('.chat__log[data-focus-region="chat"]')
    log.querySelectorAll(':scope > .chat__section')[3].scrollIntoView({ block: 'start' })
  })
  await page.waitForTimeout(500)

  await check('R1', '横条上的 ↩:三项菜单整片落在会话区里(提问短、横条也短的那个形状)', async () => {
    const s = await surveyIn(page)
    ok(s.hud?.hasRewind, '先得有横条上那颗 ↩')
    // 横条真的短才测得出这条 —— 横条要是宽到 260px 以上,往左摊也不会出界,断言就成了摆设。
    const barW = await page.evaluate(() => Math.round(document.querySelector('.turnhud').getBoundingClientRect().width))
    ok(barW < 420, `横条得是"短提问"那个形状(现在 ${barW}px)`)
    await page.locator('.turnhud__rw .rewind__btn').click()
    await page.waitForSelector('.rewind__menu', { timeout: 5000 })
    eq(await page.locator('.rewind__item').count(), 3, '三项都在')
    inPane(await boxes(), '横条 · 三项菜单')
  })

  await check('R2', '选完一项换成确认页,那一片也不许摊出去(它和菜单共用同一个盒子)', async () => {
    // 「对话从这里分叉」不做 dry-run,确认页立刻就画得出来 —— 另两项要等 git,量到的会是加载态。
    await page.locator('.rewind__item').first().click()
    await page.waitForSelector('.rewind__confirm', { timeout: 5000 })
    inPane(await boxes(), '横条 · 确认页')
    await page.keyboard.press('Escape')
    await page.waitForTimeout(200)
  })

  await check('R3', '气泡右上角那颗角标的菜单**照旧往左摊**,而且也在区内', async () => {
    // 这条守的是修法的边界:横条那一处换了锚点,气泡这一处的 `right: 0` 不许被顺手一起改掉。
    // 气泡右对齐紧贴会话区右沿,往左摊才是对的 —— 改成往右摊会直接撞上滚动条。
    // ⚠️ 选择器必须是 `.rewind .rewind__btn`,**不能只写 `.rewind__btn`** —— C 组那颗
    //    「改写这条提问」是 `.qedit.rewind__btn`(借的同一套按钮皮,不在 `.rewind` 里面),
    //    气泡上于是有两颗同类名的按钮,只写类名会撞 Playwright 的 strict mode。
    // ⚠️ 先 hover:角标常态 `opacity: 0`,只在气泡被 hover 或菜单开着时现身。Playwright
    //    的可见性判定不看 opacity(不 hover 也点得着),但 hover 一下才是人真实的走法。
    const msg = page.locator('.chat__body .msg--user').first()
    await msg.scrollIntoViewIfNeeded()
    await msg.hover()
    await msg.locator('.rewind .rewind__btn').click()
    await page.waitForTimeout(300)
    // 没开就把 DOM 的实况读出来 —— 光一句 "waitForSelector 超时" 说不清是没挂载、没展开,
    // 还是展开了但被判成不可见。
    const diag = await page.evaluate(() => {
      const btns = [...document.querySelectorAll('.msg--user .rewind .rewind__btn')]
      const roots = [...document.querySelectorAll('.msg--user .rewind')]
      return {
        btns: btns.length,
        roots: roots.length,
        openRoots: roots.filter((r) => r.classList.contains('is-open')).length,
        expanded: btns.map((b) => b.getAttribute('aria-expanded')).join(','),
        menus: document.querySelectorAll('.rewind__menu').length
      }
    })
    ok(diag.menus > 0, `点了角标菜单要出来 —— 实况:${JSON.stringify(diag)}`)
    const b = await boxes()
    inPane(b, '气泡角标 · 三项菜单')
    // 往左摊:菜单右沿贴着会话区右沿那一带(气泡角标本身就在那儿),不在左半边。
    ok(b.right > (b.w.left + b.w.right) / 2, `气泡的菜单该挂在右半边(右沿 ${b.right},会话区 ${b.w.left}~${b.w.right})`)
  })

  ok(L.cspErrors.length === 0, `CSP 违规:${L.cspErrors.join(' | ')}`)
  await L.app.close()
})
report()
