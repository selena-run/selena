// 阶段 8(聊天虚拟滚动)—— RESIDENT_TAB_CAP 交互 + 全量回归清单里剩下没被别的探针接住的三条。
//
// 设计稿 ### 阶段 8 的回归清单列了 8 项;其中 4 项已经被别的探针接住了(长会话首次打开→
// chat-virtualize-cost-probe.mjs 的 CV-0/1/3,swoop 跳转→chat-virtualize-swoopjump-probe.mjs,
// ⌖ 定位来回跳→chat-virtualize-gotosec-probe.mjs);另有 3 项读实现代码就能确认"结构上不需要
// 改动"(不是跳过没测,是记在设计文档里的确认):
//
//   · 6 个常驻标签各自独立的测量缓存/隐藏标签不消耗虚拟化重算——`ChatTimeline` 每个标签一份
//     组件实例(`key={t.id}`),`virtualize = active && totalRows >= CHAT_VIRTUALIZE_MIN` 这条
//     判据一路级联到 `chatRows`/`chatPre`/`chatRowIndex`(全部 `virtualize ? … : null`)、
//     滚动/ResizeObserver 订阅 effect(`if (!virtualize) return`)、`measureRef` 的挂载
//     (`virtualize ? measureRef(id) : undefined`)——不活跃的标签这条链路处处提前短路,
//     一次真实的 ResizeObserver.observe 都不会发生,阶段 2 上线时就是这么写的,不是阶段 8
//     新补的。
//   · DEV 模式重复 key 检测(`findDupSectionKeys`)——纯数据层函数,吃 `sections` 数组、
//     不摸 DOM(`chat-log.test.ts` 已经单测过),阶段 2-7 也没碰过 `groupSections`/这个函数
//     本身,和虚拟化没有交互面。
//   · 权限卡/澄清卡末尾渲染——`active &&`(不是 `virtualize &&`)在控制它们的显隐,这条阻断
//     和"这个标签是不是过阈值"完全无关,`chatSpacer` 之后无条件画,窗口化生效与否它一视同仁。
//
// 这支探针补的是剩下 3 条真正需要真机跑一遍才能信的动态交互:
//
//   RC-0 ★ RESIDENT_TAB_CAP(=6)溢出淘汰:切够 7 个标签,第 1 个被挤出常驻集之后再切回去——
//          它这时候是**真卸载后重新挂载**(不是 display:none 那种"热切回"),阶段 2 的
//          cost-probe 只验过"6 个以内的热切回",没验过"真被挤出去过一次"这条路径干不干净。
//   RC-1 ★ 流式回答中途切标签再切回:超阈值会话贴底之后切走(标签仍在常驻集里,display:none,
//          不是真卸载),这时候 `pushAgentEvent` 往它头上追加内容,切回来要看到新内容且仍然
//          贴底——cost-probe 的 CV-6 只验过"追加时人正看着"这一种时序,没验过"追加发生在
//          它被藏起来的时候"。
//   RC-2 ★ C1 改写提问后的 `dimFrom` 压暗范围跨虚拟化窗口:压暗判据是纯下标比较
//          (`sections.findIndex` 之于 `g.sectionIndex`),不是查 DOM——但没在真机上验过
//          "编辑一条**早已挂载**的提问之后,滚到一个当时还没挂载的深处 section,它挂出来的
//          那一刻是不是带着 `is-dim`"。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/chat-virtualize-residentcap-probe.mjs

import { launchApp, api, group, check, report, ok, eq, until, sleep, pushAgentEvent } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('#1 阶段8 —— RESIDENT_TAB_CAP 溢出 / 隐藏时流式追加 / dimFrom 跨窗口压暗')

const mkTab = (id, title, log) => ({
  id,
  title,
  model: '',
  effort: 'medium',
  mode: 'manual',
  projectId: 'general',
  sessionId: null,
  log
})

// ── RC-0 用:7 个小对话(内容各不相同,靠一句独有的话核对"切回来是不是同一份内容") ──────
const RC0_TABS = Array.from({ length: 7 }, (_, i) => {
  const n = i + 1
  return mkTab(`rc0-t${n}`, `对话 ${n}`, [
    { id: 1, kind: 'user', text: `RC0 独有标记问题第 ${n} 号` },
    { id: 2, kind: 'assistant', text: `RC0 独有标记回答第 ${n} 号` }
  ])
})

// ── RC-1 用:单 section 巨量 body(950 条),先贴底,再在切走(display:none)期间追加 ──────
const RC1_BODY = 950
const rc1Log = (() => {
  const log = [{ id: 1, kind: 'user', text: 'RC1:巨大的一轮,后面跟着几百条说明。' }]
  for (let b = 0; b < RC1_BODY; b++) log.push({ id: b + 2, kind: 'assistant', text: `RC1 第 ${b} 段说明,交代这一步做了什么。` })
  return log
})()
const RC1_TOTAL = 1 + RC1_BODY

// ── RC-2 用:小 section(带 rewindUuid,等下编辑它)+ 后面紧跟一个巨量 body 的大 section ──
const RC2_BODY = 950
const rc2Log = (() => {
  const log = [
    { id: 1, kind: 'user', text: 'RC2:待会编辑这一条。', rewindUuid: 'rc2-edit-me' },
    { id: 2, kind: 'assistant', text: 'RC2:这条回答编辑之后该被压暗(userDim 不算,这条算)。' },
    { id: 3, kind: 'user', text: 'RC2:第二轮,巨大的一轮,后面跟着几百条说明。' }
  ]
  let n = 4
  for (let b = 0; b < RC2_BODY; b++) log.push({ id: n++, kind: 'assistant', text: `RC2 第 ${b} 段说明,交代这一步做了什么。` })
  return log
})()
const RC2_TOTAL = 3 + RC2_BODY
const RC2_DEEP_ROW_ID = 3 + RC2_BODY // 巨量 section 里最后一条 body 的 id——挑一个必然在初始挂载窗口之外的深处目标

const TABS = [...RC0_TABS, mkTab('rc1', 'RC1 大对话', rc1Log), mkTab('rc2', 'RC2 大对话', rc2Log)]

const { app, page, pageErrors } = await launchApp({
  seed: {
    ...defaultSeed(),
    'selena-state.json': { version: 1, tabs: TABS, activeTabId: 'rc0-t1' }
  }
})

const switchTo = (id) => page.click(`.pane--chat .tabbar .tab[data-flip="${id}"] .tab__title`)

const geom = () =>
  api(page, () => {
    const el = document.querySelector('.chat__body')
    if (!el) return null
    return { top: Math.round(el.scrollTop), scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }
  })

/** 活跃时间线里,某句独有标记文字是不是真的画出来了(不是数下标,是数内容——防止"挂了别的标签的行"这种假阳性)。 */
const activeLogHasText = (needle) =>
  api(
    page,
    (v) => {
      const log = document.querySelector('.chat__log[data-focus-region="chat"]')
      return !!log && [...log.querySelectorAll('.msg__text, .msg')].some((el) => el.textContent?.includes(v))
    },
    needle
  )

const rowMounted = (id) =>
  api(
    page,
    (v) => !!document.querySelector(`.chat__log[data-focus-region="chat"] .chat__row[data-row="${v}"]`),
    id
  )

await until(async () => (await geom()) !== null, { label: '第一个标签先起来' })

// ═══════════════════════════ RC-0:RESIDENT_TAB_CAP 溢出淘汰 ═══════════════════════════
await check(
  'RC-0',
  '★ 切够 7 个标签(常驻上限 6)挤出第 1 个之后再切回去,内容干净、没有残留报错',
  async () => {
    const before = pageErrors.length
    for (let n = 2; n <= 7; n++) {
      await switchTo(`rc0-t${n}`)
      await until(async () => await activeLogHasText(`RC0 独有标记问题第 ${n} 号`), {
        timeout: 3000,
        label: `切到对话 ${n} 应该看到它自己的内容`
      })
    }
    // 这时候 rc0-t1 理论上已经被挤出常驻集(LRU,切过 t2..t7 共 6 个不同标签,cap=6)。
    await switchTo('rc0-t1')
    await until(async () => await activeLogHasText('RC0 独有标记问题第 1 号'), {
      timeout: 3000,
      label: '被挤出去之后切回对话1,应该重新挂出它自己的内容(冷重挂载)'
    })
    // 没有串内容——不该看到别的标签的标记文字混进来。
    ok(!(await activeLogHasText('RC0 独有标记问题第 2 号')), '切回对话1不该看到对话2的内容混进来')
    ok(pageErrors.length === before, `这一轮切换不该新增控制台报错(切换前 ${before} 条,现在 ${pageErrors.length} 条)`)
  }
)

// ═══════════════════════════ RC-1:隐藏时流式追加,切回来要跟得上 ═══════════════════════
//
// ⚠️ 这条一开始按"切回来应该仍贴底"写,真机跑直接超时——读代码才发现自己想错了:
// 2026-08-31 那条产品拍板(App.tsx L3272 附近)明确写着"离开时贴着底的也照这条走…现在一律
// 停在离开时那一屏,新说的那几段算未读"——也就是说切回来**不该**自动跟到新底部,该停在
// 离开时那一屏、右下角「回到最新」带着未读角标出现,点一下才真正跟过去。这不是虚拟化引入的
// 缺陷,是应用本来就有的产品行为;这里验的是"隐藏期间被追加内容"这个时序没有把它带崩
// (角标数字对得上、点了确实到底、到底之后仍然是窗口化的)。
await check(
  'RC-1',
  '★ 超阈值会话贴底后切走(display:none,非真卸载),隐藏期间流式追加,切回来停在原处、「回到最新」亮起,点了才真正跟过去',
  async () => {
    await switchTo('rc1')
    await until(async () => (await geom())?.scrollHeight > 0, { timeout: 5000, label: 'rc1 先起来' })
    await api(page, () => { document.querySelector('.chat__body').scrollTop = 999_999 })
    await sleep(300)
    const before = await geom()
    ok(before.scrollHeight - before.top - before.clientHeight <= 4, `前置:贴底基线没贴住(离底 ${before.scrollHeight - before.top - before.clientHeight}px)`)

    // 切走——rc1 仍在常驻集里(这一轮只切了 rc0-t1,常驻集里还有 rc0-t7..t2 + rc1,没到 cap),
    // 是 display:none,不是真卸载。
    await switchTo('rc0-t1')
    await sleep(200)
    for (let i = 0; i < 6; i++) {
      await pushAgentEvent(app, {
        kind: 'assistant-text',
        runId: 'rc1',
        text: `RC1 隐藏期间追加验证 · 第 ${i + 1} 段。`.repeat(15)
      })
      await sleep(60)
    }
    await sleep(300)

    await switchTo('rc1')
    await until(async () => await activeLogHasText('RC1 隐藏期间追加验证 · 第 6 段'), {
      timeout: 3000,
      label: '切回来应该看到隐藏期间追加的最后一段(内容确实到了,只是没自动跟)'
    })
    await sleep(300)
    // ⚠️ 这里**没有**未读角标可验:`seenMsgRef` 只在"活跃时错过"才计数,切标签这个动作本身
    // 就把基线一次性拨到"此刻的全部"(App.tsx `[activeId]` 那个 effect:
    // `seenMsgRef.current = saidCount(itemsRef.current); setUnread(0)`)——不区分"这条内容是
    // 活跃时来的还是藏着时来的",切换 = 全部标记已读。真正能验的只有"没自动跟到新底部,
    // 按钮亮着"这一半。
    const back = await api(page, () => ({
      shown: document.querySelector('.jumplatest')?.classList.contains('is-shown') ?? false
    }))
    ok(back.shown, '切回来应该看到「回到最新」露出来——落在旧锚点上、没有自动跟到新内容的底部')

    // 点「回到最新」——这时候才应该真正跟到新底部。
    await page.click('.jumplatest')
    await until(
      async () => {
        const g = await geom()
        return g.scrollHeight - g.top - g.clientHeight <= 4
      },
      { timeout: 3000, label: '点「回到最新」之后应该真正贴到新底部' }
    )
    const rowCount = await api(page, () =>
      document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row').length
    )
    ok(rowCount < RC1_TOTAL * 0.2, `到底之后仍该是窗口化的(挂载 ${rowCount} 行 vs 展开后 ${RC1_TOTAL} 行)`)
  }
)

// ═══════════════════════════ RC-2:dimFrom 压暗跨虚拟化窗口 ═══════════════════════════
await check(
  'RC-2',
  '★ 编辑一条已挂载的提问之后,滚到一个当时还没挂载的深处 section,它挂出来时带着 is-dim',
  async () => {
    await switchTo('rc2')
    await until(async () => (await geom())?.scrollHeight > 0, { timeout: 5000, label: 'rc2 先起来' })
    // 编辑前先确认目标深处那一行这时候还没挂载——不然这条用例证明不了"跨窗口"这件事。
    await api(page, () => { document.querySelector('.chat__body').scrollTop = 0 })
    await sleep(200)
    ok(!(await rowMounted(RC2_DEEP_ROW_ID)), `前置:编辑之前,深处那一行(id=${RC2_DEEP_ROW_ID})应该还没挂载`)

    // 点 ✎——这一条此刻在第一屏,挂载着。
    await page.locator('.chat__log[data-focus-region="chat"] .msg--user[data-row="1"] .qedit').click()
    await sleep(200)

    // 滚到底部,把深处那个 section 拽出来挂载。
    await api(page, () => { document.querySelector('.chat__body').scrollTop = 999_999 })
    await until(async () => await rowMounted(RC2_DEEP_ROW_ID), {
      timeout: 3000,
      label: '滚到底部应该能挂出深处那一行'
    })
    const dimmed = await api(
      page,
      (v) => {
        const row = document.querySelector(`.chat__log[data-focus-region="chat"] .chat__row[data-row="${v}"]`)
        return !!row?.closest('.chat__section')?.classList.contains('is-dim')
      },
      RC2_DEEP_ROW_ID
    )
    ok(dimmed, `深处 section 挂出来时应该带着 is-dim(编辑了第一条提问之后,后面的 section 都该压暗)`)
  }
)

await app.close()
report()
