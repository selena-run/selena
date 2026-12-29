// 「项目里找文件」(`⌥M p f`)的三档:「新文件」→「最近打开」→「文件」(计划 设计文档)。
//
// 起因是这么一件事:她刚写完一份方案,你要去看它,却得回聊天记录里找那个文件链接 ——
// 因为这块面板空查询串时给的是**走目录树的顺序**。
//
// 为什么非要真跑(renderer/frecency.ts 的 24 条单测 + helm-sources 那 7 条覆盖不到的):
//   ① 整条链跨三个进程:主进程推 `agent:event`(带 `change.created`)→ 渲染层归一化成项目
//      相对路径 → 存进两张表 → `store:save` 到主进程 → coerce → 落盘。任一环把绝对路径漏
//      过去、或把字段吃掉,**都不报错** —— 表照样在长,只是那一档永远空。这类失效没有声音。
//   ② **落盘**这件事只有回读那个文件才算数。2026-09-08 就是在写这支探针时发现主进程的
//      `coerce()` 是白名单、压根没带 `recentFiles`(连 recentCommands / macros /
//      minibufferHistory 一起被吃了三个)—— 内存里一切正常,重启才看得出来。闸现在有两道:
//      这里的 F4/F5,以及 src/main/store.test.ts「不透明字段必须原样带过」那一组。
//   ③ **去重**是两档"真的源"和第三档那道 exclude 配合出来的(App.tsx 的 `shown`),而
//      "同一个文件在面板上出现两次"是这个功能最容易犯、也最难在单测里看见的坏法。
//   ④ 最右那列画的是**相对时间**(「刚刚」),而那一格平时画键帽 —— 少了 `keyProse` 它会被
//      画成一个看着能按的框。DOM 上只有一个 class 的差别,量得到,肉眼在截图上也就将信将疑。
//
// ⚠️ 开面板走 `webContents.send('shortcut:quick-open')`,不走键盘(理由见 helm-probe 文首:
//    前缀键那条链由 emacs-keys-probe 守着)。
// ⚠️ 「她新建了一个文件」这件事是**合成**的(harness 的 pushAgentEvent,主进程本来就是这么
//    推的,渲染层无从分辨),所以整支不花 token、不碰网络。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/recent-files-probe.mjs

import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { api, check, eq, group, launchApp, ok, pushAgentEvent, report, settleAnimations, sleep } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('⌥M p f · 新文件 / 最近打开 两档')

const P = projects()
mkdirSync(join(P.dirA, 'src'), { recursive: true })
// 一堆填充文件:好让第三档「文件」真的有东西可列(不然"分了三档"和"只有一档"看着一样)。
for (let i = 0; i < 24; i += 1) writeFileSync(join(P.dirA, 'src', `filler-${String(i).padStart(2, '0')}.ts`), `// ${i}\n`)
// **启动前就在**的两个:所以它们进得了那份全量索引(第三档的池子)。
//   · gen-beta   —— 去重那条的靶子:它同时在「新文件」表里和索引里。
//   · open-me    —— 「最近打开」那条的靶子(名字好打,不跟 filler-* 撞)。
writeFileSync(join(P.dirA, 'src', 'gen-beta.ts'), 'export const b = 1\n')
writeFileSync(join(P.dirA, 'src', 'open-me.ts'), 'export const o = 1\n')

const tabSeed = () => ({
  version: 1,
  tabs: [{ id: 't1', title: '对话 1', model: '', effort: 'medium', mode: 'manual', projectId: 'pA', sessionId: null, log: [] }],
  activeTabId: 't1',
})

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': tabSeed()
  }
})

// 启动**之后**才落盘的那个:它压根不在那份缓存索引里 —— 而这正是整个功能的正主
// (她 30 秒前刚建的文件)。「新文件」那一档不问索引,所以它照样列得出来;第三档列不出。
// 这也是 App.tsx 那段「两档都不拿全量索引过滤」的现场证据。
writeFileSync(join(P.dirA, 'src', 'gen-alpha.ts'), 'export const a = 1\n')

/** 「她新建了一个文件」——`change.created` 的 tool start,和主进程 fileChangeFor 出来的形状一致。 */
let seq = 0
const wrote = (app, rel) =>
  pushAgentEvent(app, {
    kind: 'tool',
    runId: 't1', // ← 记到**这条对话所属的项目**名下(不是"当前项目",见 noteWrittenFileRef)
    toolUseId: `tu${(seq += 1)}`,
    tool: 'Write',
    status: 'start',
    label: '写文件…',
    change: { filePath: join(P.dirA, rel), created: true, hunks: [{ oldText: '', newText: 'x' }] }
  })

/** 面板此刻的样子:每一档的抬头、右端那个数、以及每行的路径 / 最右那格。 */
const panel = (page) =>
  api(page, () =>
    [...document.querySelectorAll('.helm__group')].map((g) => ({
      title: g.querySelector('.helm__src .nm')?.textContent ?? '',
      n: g.querySelector('.helm__src .n')?.textContent ?? '',
      rows: [...g.querySelectorAll('.helm__row')].map((r) => {
        const k = r.querySelector('.helm__key')
        return {
          // 行的 title 是**整条项目相对路径**(fileSource 的 render 就是这么给的)。
          path: r.getAttribute('title') ?? '',
          when: k?.textContent ?? '',
          prose: k?.classList.contains('is-prose') ?? false,
          kbd: !!k?.querySelector('.kbd')
        }
      })
    }))
  )

/**
 * 最右那格该长什么样。
 *
 * ⚠️ **不钉「刚刚」这三个字**:relTime 的第一档只有 60 秒,而这支探针整轮几十秒、还要关掉
 *    应用再起一次 —— 钉死它的话这条断言是在赌 CI 那天跑得够快(第一版就是这么红的:F5 量到
 *    「4 分钟前」)。要守的本来也不是"哪三个字",是**这一格画的是时间而不是键帽**,以及
 *    它跟着表里的时间戳走、不跟着这次启动走(重启后仍是分钟级,不是回到「刚刚」)。
 */
const TIMEISH = /^(刚刚|\d+ 分钟前)$/

/** 开面板。收尾那两句都是必需的:异步源在飞时抬头写着「正在找…」,那会儿量到的是半张面板。 */
async function openPanel(page, app) {
  for (let i = 0; i < 4 && (await page.locator('.helm').count()); i += 1) {
    await page.keyboard.press('Escape')
    await sleep(150)
  }
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.send('shortcut:quick-open')
  })
  await page.waitForSelector('.helm__input', { timeout: 8000 })
  await page.waitForSelector('.helm__row', { timeout: 8000 })
  await page.waitForFunction(
    () => [...document.querySelectorAll('.helm__src .n')].every((e) => !(e.textContent ?? '').includes('正在找')),
    null,
    { timeout: 8000 }
  )
  await settleAnimations(page, '.helm')
}

/** 盘上那份 `recentFiles`(唯一算数的那个)。写是 ~250ms 去抖的,所以调用方要轮询。 */
const onDisk = (profile) => {
  try {
    return JSON.parse(readFileSync(join(profile, 'selena-state.json'), 'utf8')).recentFiles ?? null
  } catch {
    return null
  }
}
const waitOnDisk = async (profile, pred, ms = 6000) => {
  const t0 = Date.now()
  for (;;) {
    const v = onDisk(profile)
    if (v && pred(v)) return v
    if (Date.now() - t0 > ms) return v
    await sleep(150)
  }
}

const page = M.page
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

// 两条「她新建了文件」。**先 beta 后 alpha** —— 于是 alpha 更新,该排在最前。
await wrote(M.app, 'src/gen-beta.ts')
await sleep(120)
await wrote(M.app, 'src/gen-alpha.ts')
await sleep(400) // 事件流是 FLUSH_MS 攒批提交的

// ─────────────────────────────────────────────────────────────────────────────
// F1 ★★ 她刚写的那个文件,一开面板就是第一行
// ─────────────────────────────────────────────────────────────────────────────
await check('F1', '★★ 「新文件」是第一档,最近写的那个在第一行(而且它压根不在索引里)', async () => {
  await openPanel(page, M.app)
  const g = await panel(page)
  eq(g[0]?.title, '新文件', `第一档的抬头(实际分档:${JSON.stringify(g.map((x) => x.title))})`)
  eq(g[0]?.rows[0]?.path, 'src/gen-alpha.ts', '第一行')
  eq(g[0]?.rows.length, 2, '「新文件」这一档的行数(beta 也在里面)')
  // 这一条是「两档不拿索引过滤」的证据:gen-alpha 建在启动之后,那份缓存索引里没有它 ——
  // 所以第三档「文件」列不出它,而第一档照样列得出。
  const inFileTier = (g.find((x) => x.title === '文件')?.rows ?? []).some((r) => r.path === 'src/gen-alpha.ts')
  ok(!inFileTier, 'gen-alpha 不该出现在第三档(它不在缓存索引里)—— 出现了说明这条断言的前提变了')
  // 「最近打开」还没有内容,那一档连抬头都不该占(空源不画,见 App.tsx 的 tier())。
  ok(!g.some((x) => x.title === '最近打开'), `还没打开过任何文件,不该有这一档:${JSON.stringify(g.map((x) => x.title))}`)
})

// ─────────────────────────────────────────────────────────────────────────────
// F2 最右那列是**相对时间**,不是键帽
// ─────────────────────────────────────────────────────────────────────────────
//
// 那一格平时画 `.kbd`(一个框)。少了 `keyProse`,「刚刚」会被画成一个看着能按的键 ——
// 而"这一行还能按什么"和"这个文件是什么时候的"是两件完全不同的事。
await check('F2', '两档的行在最右那格画相对时间(is-prose,不是键帽)', async () => {
  await openPanel(page, M.app)
  const g = await panel(page)
  const r = g[0].rows[0]
  ok(TIMEISH.test(r.when), `刚写的那个文件那一格该是相对时间(实际「${r.when}」)`)
  ok(r.prose, '该带 is-prose')
  ok(!r.kbd, '不该带 kbd(那会画出一个空框来)')
  // 第三档「文件」那些没碰过的,那一格是空的 —— 不然整张列表右边一片时间,反倒没了信号。
  const other = (g.find((x) => x.title === '文件')?.rows ?? []).find((x) => x.path.includes('filler-'))
  eq(other?.when, '', `没碰过的文件那一格该是空的(实际「${other?.when}」)`)
})

// ─────────────────────────────────────────────────────────────────────────────
// F3 ★★ 去重:打全名字,它只出现一次
// ─────────────────────────────────────────────────────────────────────────────
//
// gen-beta **同时**在「新文件」表里和全量索引里。第三档减掉的是前两档**能列的全部路径**
// (不只是这一帧画出来的那几行),所以它在整块面板上恰好一行。
// ⚠️ 顺带守住另一半:打了字之后前两档**不许再有上限**(用户:「最近打开和新方案我不希望
//    隐藏」)—— 有上限就会出现"命中了、这档没画、第三档又减掉了",那个文件哪儿都不在。
await check('F3', '★★ 打「gen-beta」,整块面板上它只有一行', async () => {
  await openPanel(page, M.app)
  await page.locator('.helm__input').type('gen-beta')
  await sleep(400)
  const g = await panel(page)
  const hits = g.flatMap((x) => x.rows.filter((r) => r.path === 'src/gen-beta.ts').map(() => x.title))
  eq(hits.length, 1, `出现的次数(在这些档里:${JSON.stringify(hits)})`)
  eq(hits[0], '新文件', '它该由「新文件」那一档认领(第三档减掉)')
})

// ─────────────────────────────────────────────────────────────────────────────
// F4 ★★ 你自己打开一个文件 → 它落进「最近打开」,而且真落了盘
// ─────────────────────────────────────────────────────────────────────────────
//
// 走的是真路:回车 = 这个源的 actions[0] = 打开 → openProjectFile → 编辑器的 doOpen
// (所有打开路径的漏斗)→ onFileOpened。**她自己 Read 过的不采**,那一半没有埋点可验,
// 反过来说也就是这里采到的每一条都必须是人点出来的。
await check('F4', '★★ 回车打开一个文件 → 出现「最近打开」档,两张表都落到了盘上', async () => {
  await openPanel(page, M.app)
  await page.locator('.helm__input').type('open-me')
  await sleep(400)
  const before = await panel(page)
  eq(before[0]?.rows[0]?.path, 'src/open-me.ts', `回车前第一行(实际 ${JSON.stringify(before.map((x) => x.rows[0]?.path))})`)
  await page.keyboard.press('Enter')
  await page.waitForSelector('.helm', { state: 'detached', timeout: 4000 })

  // 盘上那份才算数(~250ms 去抖 + 编辑器要先真把文件读出来)。
  const files = await waitOnDisk(M.profile, (v) => (v.opened?.pA ?? []).length > 0)
  ok(files !== null, '盘上压根没有 recentFiles 字段 —— 主进程的 coerce 把它吃了?')
  eq((files.opened?.pA ?? []).map((f) => f.path).join(','), 'src/open-me.ts', '`opened` 表(项目相对路径)')
  eq(
    (files.written?.pA ?? []).map((f) => f.path).join(','),
    'src/gen-alpha.ts,src/gen-beta.ts',
    '`written` 表(最近的在最前)'
  )
  // 绝对路径一条都不许进表 —— 进了就是面板里一条点了打不开的行,而且它会一直躺在存档里。
  const all = [...(files.opened?.pA ?? []), ...(files.written?.pA ?? [])]
  ok(
    all.every((f) => !f.path.startsWith('/')),
    `表里有绝对路径:${JSON.stringify(all.map((f) => f.path))}`
  )

  await openPanel(page, M.app)
  const g = await panel(page)
  eq(g.map((x) => x.title).join(' · '), '新文件 · 最近打开 · 文件', '三档的抬头与顺序')
  eq(g[1].rows[0].path, 'src/open-me.ts', '「最近打开」的第一行')
  ok(TIMEISH.test(g[1].rows[0].when), `它那一格的相对时间(实际「${g[1].rows[0].when}」)`)
})

const profile = M.profile
await M.app.close()

// ─────────────────────────────────────────────────────────────────────────────
// F5 ★★ 重启之后两张表还在(§9 第 2 步的第一条真机验收)
// ─────────────────────────────────────────────────────────────────────────────
//
// 复用**同一个** profile 再起一次 —— 这就是"关掉 Selena 明天再打开"的真实形态。
// 内存里的表对不对不重要,活过一次重启才叫持久化。
group('重启之后两张表还在')
const R = await launchApp({ profile })
await R.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await check('F5', '★★ 重开应用,「新文件」/「最近打开」两档原样还在', async () => {
  await openPanel(R.page, R.app)
  const g = await panel(R.page)
  eq(g.map((x) => x.title).join(' · '), '新文件 · 最近打开 · 文件', '三档的抬头与顺序')
  eq(g[0].rows[0].path, 'src/gen-alpha.ts', '「新文件」的第一行')
  eq(g[1].rows[0].path, 'src/open-me.ts', '「最近打开」的第一行')
  // 1 小时滑动窗口是**读的时候**算的,所以重启后它仍在窗口内(不是"重启就当新的一小时")。
  // 这一格跟着表里的时间戳走 —— 跟着启动走的话重启后会退回「刚刚」。
  ok(TIMEISH.test(g[0].rows[0].when), `相对时间跟着时间戳走,不是跟着这次启动(实际「${g[0].rows[0].when}」)`)
})
await R.app.close()

// ─────────────────────────────────────────────────────────────────────────────
// F6 ★ 存档被改坏:面板照常开,坏条目被丢掉(§9 第 2 步的第二条)
// ─────────────────────────────────────────────────────────────────────────────
//
// 这个文件是用户可编辑的,而且跨版本/跨机器同步过 —— 「存档是不可信输入」在这儿是字面意思。
// 四种真实的脏法一次上齐:绝对路径、根本不是对象的条目、坏时间戳、以及**整张表形状不对**
// (`written` 给成数组)。判据是"照常开 + 干净的那条还在",不是"报个错"。
group('存档被改坏:面板照常开')
const NOW = Date.now()
const C = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': {
      ...tabSeed(),
      recentFiles: {
        opened: {
          pA: [
            { path: '/etc/passwd', at: NOW }, // 绝对路径:进了表就是一条点了打不开的行
            7, // 压根不是对象
            { path: 'src/filler-03.ts', at: NOW }, // ← 唯一干净的那条
            { path: 'src/filler-04.ts', at: '刚刚' } // 时间戳是字符串:会让排序整体乱掉
          ]
        },
        written: [1, 2, 3] // 整张表形状不对(该是 projectId → 数组)
      }
    }
  }
})
await C.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await check('F6', '★ 改坏的 recentFiles:面板照常开,只留下干净的那一条', async () => {
  await openPanel(C.page, C.app)
  const g = await panel(C.page)
  // `written` 整张作废 ⇒ 「新文件」那一档空着 ⇒ 连抬头都不占。
  eq(g.map((x) => x.title).join(' · '), '最近打开 · 文件', '还剩哪几档')
  eq(g[0].rows.map((r) => r.path).join(','), 'src/filler-03.ts', '「最近打开」里剩下的行')
})
await C.app.close()

process.exit(report() ? 0 : 1)
