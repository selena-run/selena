// helm-ag(⌥M /)—— **在这个项目里按内容搜**。这支探针守的是"源集合本身随查询串变"
// 这条新路子(`HelmSession.sourcesFor`),以及它带出来的那几件只有真渲染才看得见的事。
//
// 为什么必须真跑(单测覆盖不到的那几件):
//   ① **`sourcesFor` 这条异步路真的通**。别的入口里"有哪几个源"是开面板那一刻定死的,
//      这一块是**一次搜索回来才知道**。helm-sources.test.ts 只喂给 `agSource` 一个现成的
//      命中数组,它证明不了"App 里那条 fs.search → agSource → setGroups 的链子接上了" ——
//      断一处的表现是面板永远停在「正在找…」或者永远空着,一句报错都没有。
//   ② **一张平铺的单子**(照 helm-do-ag,2026-12-25):每行 `文件:行号` + 那一行正文,← / →
//      按文件跳。分组边界算错的表现是"按了 → 高亮动了一行",看着像普通的 ↓。
//   ③ **一条都不截**:以前每个文件最多列 8 处。
//   ④ **回车真的跳到编辑器**。这条动作横跨 helm → App.openInEditor → 编辑器面板 → Monaco,
//      中间任何一段断了都是"按下去什么都不发生"。判据取 `.editor__path` 的 title(它就是
//      `selected`)和 Monaco 的 `.active-line-number`。
//   ⑤ **「只搜这个目录」把查询串一起带过去**。动作的 hint 就是这么写的;不带的话它等于
//      "清空重来",而那正是它想省掉的一步(动作的 `run` 拿不到 q,App 那边专门记了一份
//      `lastQ` —— 这条断言就是那份 `lastQ` 的唯一守卫)。
//   ⑥ **同一个文件里标了几处,@ 进对话只挂一次**。附件的单位是文件。挂三份一模一样的
//      附件是纯噪音,而且没有任何报错。
//
// ⚠️ 入口一律走 `app.evaluate + webContents.sendInputEvent`:前缀键在**主进程**的
//    before-input-event 上,page.keyboard(CDP)那条路根本到不了它(见 emacs-keys-probe 文件头)。
//    往已经聚焦的输入框里打字才用 page.keyboard。
//
// ⚠️ **不断言文件与文件之间的先后**。顺序 = 后端走目录树的顺序,而 `readdirSync` 在 APFS 上
//    并不保证字典序 —— 断言次序就是把一条本该稳的检查押在文件系统的实现细节上。
//    "顺序就是后端给的顺序"这条不变式由 helm-sources.test.ts 钉住(它喂的是定序数组)。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/helm-ag-probe.mjs

import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { api, check, eq, group, launchApp, ok, report, settleAnimations, sleep, until } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('helm-ag · 在这个项目里搜内容')

const P = projects()

// ── 造命中 ───────────────────────────────────────────────────────────────────
//
// 三个标记词各管一件事,**互不重叠**(重叠的话某条用例筛出来的源会多一档,断言量到的
// 就不是它想量的东西):
//   · NORTHSTAR —— 三个文件都有 ⇒ 验平铺和 ← / →。
//   · SOLITUDE  —— 只有 src/alpha.ts 有,三处 ⇒ 验回车跳转和"标两处只挂一个附件"(单源,
//                  所以高亮一定落在它身上,不必猜后端先走到哪个目录)。
//   · POLARIS   —— 只在 src/ 底下的两个文件里 ⇒ 验「只搜这个目录」,而且不管高亮落在
//                  两者中的哪一个,dirName 都是 'src',判据因此与遍历顺序无关。
mkdirSync(join(P.dirA, 'src'), { recursive: true })
mkdirSync(join(P.dirA, 'deep'), { recursive: true })
writeFileSync(
  join(P.dirA, 'src', 'alpha.ts'),
  [
    "export const one = 'NORTHSTAR'",
    "export const two = 'NORTHSTAR POLARIS'",
    "export const three = 'NORTHSTAR'",
    "export const s1 = 'SOLITUDE'", // ← 第 4 行:G4 回车要停在这儿
    "export const s2 = 'SOLITUDE'",
    "export const s3 = 'SOLITUDE'"
  ].join('\n') + '\n'
)
writeFileSync(join(P.dirA, 'src', 'beta.ts'), "export const b = 'NORTHSTAR POLARIS'\n")
// 多词查询(2026-11-11,emacs helm-ag 的规则)。两个词 lantern / ORCHID 只在这个文件里,
// 和上面三个标记词互不重叠。第 6 行是大小写对照:全小写的查询串该中它,带大写的不该。
writeFileSync(
  join(P.dirA, 'multi.ts'),
  [
    '// lantern ORCHID', //        1 两个都有
    '// ORCHID only', //           2
    '// lantern only', //          3
    '// ORCHID then lantern', //   4 两个都有,顺序反
    '// lantern ORCHID skipme', // 5 两个都有 + 反向词
    '// LANTERN orchid' //         6 大小写不同
  ].join('\n') + '\n'
)
// 批量编辑专用(E1–E4)。FORGE 两个文件共 5 处;行首缩进和行尾空格是故意的 ——
// `SearchHit.preview` 掐过头尾,拿它写回的话这两样会丢。crlf.txt 守行尾不被改写。
const FORGE_A = '  const a1 = "FORGE"  \nkeep a\n  const a2 = "FORGE"\n\tconst a3 = "FORGE"\n'
const FORGE_B = 'FORGE b1\r\nkeep b\r\nFORGE b2\r\n'
const forgeA = join(P.dirA, 'forge-a.ts')
const forgeB = join(P.dirA, 'forge-b.txt')
writeFileSync(forgeA, FORGE_A)
writeFileSync(forgeB, FORGE_B)
// 12 处:比以前那个「每个文件最多 8 处」多,G3 靠它验"不截"。
writeFileSync(
  join(P.dirA, 'deep', 'gamma.ts'),
  Array.from({ length: 12 }, (_, i) => `export const g${i} = 'NORTHSTAR'`).join('\n') + '\n'
)

  // 这支写死了 mac 键位(⌥M / ⌘… )。非 darwin 上把 defaultKeybindings('darwin') 灌进种子 —— 见 harness 的 macKeys。
const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': {
      version: 1,
      tabs: [
        {
          id: 't1',
          title: '对话 1',
          model: '',
          effort: 'medium',
          mode: 'manual',
          projectId: 'pA',
          sessionId: null,
          log: []
        }
      ],
      activeTabId: 't1',
    }
  }
})
const page = M.page
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

// ── 注入通道 ─────────────────────────────────────────────────────────────────

const send = (ev) =>
  M.app.evaluate(({ BrowserWindow }, e) => {
    BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e)
  }, ev)

async function press(keyCode, code, modifiers = []) {
  await send({ type: 'keyDown', keyCode, code, modifiers })
  await send({ type: 'keyUp', keyCode, code, modifiers })
  await sleep(40)
}

/** 关干净。一记 Escape 不一定够 —— Esc 在 helm 里是两档的(动作态先退回候选)。 */
async function closeHelm() {
  for (let i = 0; i < 4 && (await page.locator('.helm').count()); i++) {
    await page.keyboard.press('Escape')
    await sleep(150)
  }
  await eq(await page.locator('.helm').count(), 0, '前置:上一条用例的面板已经关干净')
}

/** ⌥M / —— 开 helm-ag(2026-11-11 前是 ⌥M p s)。 */
async function openAg() {
  await closeHelm()
  await press('m', 'KeyM', ['alt'])
  await sleep(220)
  await press('/', 'Slash')
  await page.waitForSelector('.helm__input', { timeout: 8000 })
  await settleAnimations(page, '.helm')
}

/**
 * 打一个查询串并等到结果落地。
 *
 * ⚠️ 等的判据是「不再是『正在找…』」,不是一个死 sleep:防抖 180ms + 一趟真遍历,
 *    在慢机器上会晃。死 sleep 要么假红要么把整套拖慢一倍。
 */
async function typeQuery(q) {
  await page.locator('.helm__input').fill('')
  await page.locator('.helm__input').type(q)
  await until(
    async () => (await api(page, () => document.querySelector('.helm__empty')?.textContent ?? '')) !== '正在找…',
    { label: `搜「${q}」落地`, timeout: 15_000 }
  )
  // 落地那一帧和"源都画出来了"差一次 setState。
  await sleep(200)
}

/** 从上到下每行的 `路径:行号`。 */
const locs = () => api(page, () => [...document.querySelectorAll('.helm__row .helm__main')].map((e) => e.textContent.trim()))
/** 命中了哪几个文件(去重、排过序 —— 次序由后端说了算,见文件头)。 */
const files = async () => [...new Set((await locs()).map((l) => l.replace(/:\d+$/, '')))].sort()
/** 高亮那一行的 `路径:行号`。 */
const activeMain = () =>
  api(page, () => document.querySelector('.helm__row.is-active .helm__main')?.textContent.trim() ?? null)
const fileOf = (loc) => (loc ?? '').replace(/:\d+$/, '')

// ─────────────────────────────────────────────────────────────────────────────
// G1 对照组 —— ⌥M / 开出 helm-ag,而且空查询串时说的是"还没开始找"
// ─────────────────────────────────────────────────────────────────────────────
//
// 这一条红了说明注入通道 / 前缀树 / 通道分发里有一处断了,下面每一条都不用看。永远放第一条。
// 顺带守 idleHint:默认那句「这儿什么都没有」对这一档是**错的** —— 它空查询串本来就一条
// 不列,那不是"这个项目里什么都没有",是"还没开始找"。
await check('G1', '对照组:⌥M / 开出 helm-ag,空查询串时是「还没开始找」那句', async () => {
  await openAg()
  eq(await page.locator('.helm__prompt').textContent(), 'helm-ag', '输入行最左那个名字')
  eq(await page.locator('.helm__row').count(), 0, '还没打字,一条都不列')
  const empty = await page.locator('.helm__empty').textContent()
  ok(/搜的是文件内容/.test(empty), `空态那句话(实际「${empty}」)`)
})

// ─────────────────────────────────────────────────────────────────────────────
// G2 ★★ 平铺,→ / ← 按文件跳(helm-ag 的 next/previous-file)
// ─────────────────────────────────────────────────────────────────────────────
await check('G2', '★★ 三个文件的命中排成一张单子;→ 跳到下一个文件的第一处,← 跳回来', async () => {
  await openAg()
  await typeQuery('NORTHSTAR')
  eq(JSON.stringify(await files()), JSON.stringify(['deep/gamma.ts', 'src/alpha.ts', 'src/beta.ts']), '命中的文件')
  eq(await page.locator('.helm__src').count(), 1, '只有一个抬头')
  const all = await locs()
  const first = await activeMain()
  eq(first, all[0], '一开始停在第一条')
  await page.keyboard.press('ArrowRight')
  await sleep(200)
  const second = await activeMain()
  eq(second, all.find((l) => fileOf(l) !== fileOf(first)), '→ 停在下一个文件的第一处')
  await page.keyboard.press('ArrowLeft')
  await sleep(200)
  eq(fileOf(await activeMain()), fileOf(first), '← 回到上一个文件')
})

// ─────────────────────────────────────────────────────────────────────────────
// G3 ★★ 不按文件截;不够三个宽度不搜
// ─────────────────────────────────────────────────────────────────────────────
await check('G3', '★★ gamma 里 12 处全列;「NO」两个字符不搜,而且说得出为什么', async () => {
  await openAg()
  await typeQuery('NORTHSTAR')
  eq((await locs()).filter((l) => l.startsWith('deep/gamma.ts:')).length, 12, 'gamma 的行数')
  eq((await locs()).length, 16, '总行数')
  await typeQuery('NO')
  eq((await locs()).length, 0, '两个字符不搜')
  const empty = await page.locator('.helm__empty').textContent()
  ok(empty !== '没有匹配的' && empty !== '', `空态说的是还不够长(实际「${empty}」)`)
})

// ─────────────────────────────────────────────────────────────────────────────
// G4 ★★ 回车真的跳过去 —— 打开那个文件,并且停在那一行
// ─────────────────────────────────────────────────────────────────────────────
//
// 横跨 helm → App.openInEditor → 编辑器面板 → Monaco。**行号必须一起验**:只验"打开了
// 这个文件"的话,把 `run` 写成 `deps.open(h.path, 1)` 也能绿,而那时这一档就退化成一个
// 更难用的「找文件」。
await check('G4', '★★ 回车:在「代码」里打开 src/alpha.ts 并停在第 4 行', async () => {
  await openAg()
  await typeQuery('SOLITUDE')
  eq(await activeMain(), 'src/alpha.ts:4', '前置:高亮落在第一处(第 4 行)')

  await page.keyboard.press('Enter')
  await page.waitForSelector('.helm', { state: 'detached', timeout: 4000 })
  await page.waitForSelector('.editor[data-project="pA"] .monaco-editor', { timeout: 30_000 })
  eq(
    await page.locator('.editor[data-project="pA"] .editor__path').first().getAttribute('title').then((t) => t?.split('\n')[0]),
    'src/alpha.ts',
    '编辑器里打开的是哪个文件'
  )
  // Monaco 的当前行:光标所在那一格行号会挂上 active-line-number(setPosition 的直接痕迹)。
  await until(
    async () =>
      (await api(page, () =>
        document
          .querySelector('.editor[data-project="pA"] .monaco-editor .line-numbers.active-line-number')
          ?.textContent.trim()
      )) === '4',
    { label: '光标停在第 4 行', timeout: 15_000 }
  )
})

// ─────────────────────────────────────────────────────────────────────────────
// G5 ★★ 「只搜这个目录」—— 连**正在打的那个查询串**一起带过去
// ─────────────────────────────────────────────────────────────────────────────
//
// 动作的 `run` 拿不到 q(只有 `render` 拿得到),App 那边为此专门记了一份 `lastQ`。
// 不验查询串的话,把 narrow 写成"开一块空的 helm-ag"也能绿 —— 而那正是这条动作
// 想替用户省掉的那一步。
await check('G5', '★★ ⌃Z → 筛到「只搜这个目录」→ 回车:重开一块只搜 src/,查询串跟着过来;⌃L 放大回去', async () => {
  await openAg()
  await typeQuery('POLARIS')
  eq(
    JSON.stringify(await files()),
    JSON.stringify(['src/alpha.ts', 'src/beta.ts']),
    '前置:POLARIS 只在 src/ 底下(所以不管高亮在哪一个,目录都是 src)'
  )

  await page.keyboard.press('Control+z')
  await sleep(250)
  const acts = await api(page, () =>
    [...document.querySelectorAll('.helm__act')].map((e) => e.querySelector('.an').textContent.trim())
  )
  eq(
    JSON.stringify(acts),
    JSON.stringify(['跳过去', '@ 进对话', '复制 路径:行号', '只搜这个目录', '批量编辑']),
    '这一档的动作串(回车 = 第一条,纪律 ②)'
  )

  await page.keyboard.type('目录')
  await sleep(150)
  await page.keyboard.press('Enter')
  await page.waitForSelector('.helm__input', { timeout: 8000 })
  await sleep(300)
  eq(await page.locator('.helm__prompt').textContent(), 'helm-ag · src', '开回来的那块自报家门带着目录')
  eq(await page.locator('.helm__input').inputValue(), 'POLARIS', '查询串一起带过来了')
  await until(
    async () => (await files()).length === 2,
    { label: '收窄之后仍是 src 底下那两个文件', timeout: 15_000 }
  )
  eq(
    JSON.stringify(await files()),
    JSON.stringify(['src/alpha.ts', 'src/beta.ts']),
    '收窄之后的命中(路径仍是**项目**相对的 —— 点一条才打得开)'
  )
  await page.keyboard.press('Control+l')
  await until(async () => (await page.locator('.helm__prompt').textContent().catch(() => '')) === 'helm-ag', {
    label: '⌃L 放大到整个项目'
  })
  eq(await page.locator('.helm__input').inputValue(), 'POLARIS', '⌃L 之后查询串还在')
})

// ─────────────────────────────────────────────────────────────────────────────
// G6 ★ 同一个文件里标了两处,@ 进对话只挂一个附件
// ─────────────────────────────────────────────────────────────────────────────
//
// 附件的单位是文件,不是行。挂三份一模一样的附件是纯噪音 —— 而且没有任何报错。
await check('G6', '★ 标两处 → F2:同一个文件只挂一个附件', async () => {
  await openAg()
  await typeQuery('SOLITUDE')
  eq((await locs()).length, 3, '前置:同一个文件里三处')

  // ⌃⎵ 标一条并自动走到下一条 —— 连标两条就是两下同一个键。
  await page.keyboard.press('Control+Space')
  await sleep(120)
  await page.keyboard.press('Control+Space')
  await sleep(200)
  eq(await page.locator('.helm__row.is-marked').count(), 2, '标上了两条')
  ok(
    /对已标的 2 条执行/.test(await page.locator('.helm__foot').textContent()),
    '页脚把"回车的语义变了"写出来了'
  )

  await page.keyboard.press('F2')
  await page.waitForSelector('.helm', { state: 'detached', timeout: 4000 })
  await sleep(300)
  const chips = await api(page, () =>
    [...document.querySelectorAll('.composer__chip')]
      .filter((e) => e.getBoundingClientRect().width > 0)
      .map((e) => e.getAttribute('title'))
  )
  eq(JSON.stringify(chips), JSON.stringify(['src/alpha.ts']), '挂上去的附件')
})

// ─────────────────────────────────────────────────────────────────────────────
// G7 ★ 搜不到就说搜不到 —— 和「还没开始找」是两句话
// ─────────────────────────────────────────────────────────────────────────────
//
// 三种空态在同一个位置画:「还没开始找」(G1)、「正在找…」、「没有匹配的」。
// 混成一句的话,人会在还在搜的时候就以为搜完了。
await check('G7', '★ 搜一个不存在的词:说的是「没有匹配的」', async () => {
  await openAg()
  await typeQuery('ZZZ-NOT-IN-THIS-PROJECT')
  eq(await page.locator('.helm__row').count(), 0, '一条都不列')
  eq(await page.locator('.helm__empty').textContent(), '没有匹配的', '空态那句话')
  await closeHelm()
})

// ─────────────────────────────────────────────────────────────────────────────
// G8 ★★ 多个词 = 同一行都得有(emacs helm-ag 的规则,用户截图里「selena Agent」搜不出来那件事)
// ─────────────────────────────────────────────────────────────────────────────
//
// 判据是**行号集合**,不是"有没有结果":改之前整串当一个字面子串去搜,`lantern ORCHID`
// 恰好也能中第 1、5 行(那两行里它们挨着),只看"有结果"的话旧实现也是绿的。
// 第 4 行(顺序反过来)才是只有新规则才中的那一行。
const linesOf = async (name) => (await locs()).filter((l) => fileOf(l) === name).map((l) => l.slice(name.length + 1))

await check('G8', '★★ 「lantern ORCHID」:两个词同一行、顺序不限;!排除;带大写才分大小写', async () => {
  await openAg()
  await typeQuery('lantern ORCHID')
  eq(JSON.stringify(await linesOf('multi.ts')), JSON.stringify(['1', '4', '5']), '命中行(第 4 行顺序是反的)')
  // 第 4 行两个词都要亮 —— 亮的和后端匹配的是同一份解析结果。
  const lit = await api(page, () => {
    const row = [...document.querySelectorAll('.helm__row')].find((r) => r.querySelector('.helm__main')?.textContent.trim() === 'multi.ts:4')
    return row ? [...row.querySelectorAll('.helm__meta .hit')].map((e) => e.textContent) : null
  })
  eq(JSON.stringify(lit), JSON.stringify(['ORCHID', 'lantern']), '第 4 行亮的两段')

  await typeQuery('lantern ORCHID !skipme')
  eq(JSON.stringify(await linesOf('multi.ts')), JSON.stringify(['1', '4']), '!skipme 把第 5 行排掉')

  await typeQuery('lantern orchid')
  eq(JSON.stringify(await linesOf('multi.ts')), JSON.stringify(['1', '4', '5', '6']), '全小写不分大小写,第 6 行也中')
  await closeHelm()
})

// ─────────────────────────────────────────────────────────────────────────────
// G9 ★ 正则写坏了要说出来,不是一句「没有匹配的」糊过去
// ─────────────────────────────────────────────────────────────────────────────
await check('G9', '★ 「lantern (」:回显区说正则无效', async () => {
  await openAg()
  await typeQuery('lantern (')
  eq(await page.locator('.helm__row').count(), 0, '一条都不列')
  const note = await api(page, () => document.querySelector('.echobar__note')?.textContent ?? '')
  ok(note.includes('不是有效的正则'), `回显区(实际「${note}」)`)
  await closeHelm()
})

// ─────────────────────────────────────────────────────────────────────────────
// G10 ★★ ⇥ = 看一眼:打开那一处、停在那一行,**面板不关**,接着 ⌃N ⇥ 再看下一处
// ─────────────────────────────────────────────────────────────────────────────
//
// Spacemacs 的 TAB(helm-execute-persistent-action)。2026-11-11 之前 ⇥ 在这儿弹动作菜单。
// 停第 5 行而不是第 4 行:G4 刚把同一个文件开在第 4 行,停第 4 行的话"⇥ 什么都没做"也能绿。
// 还要验焦点仍在输入框 —— 看完一眼接着打字/挪高亮是这一记键存在的全部理由,
// 焦点被编辑器抢走的话 ⌃N 会落进 Monaco。
await check('G10', '★★ ⇥:在「代码」里停到第 5 行、面板还开着;⌃N ⇥ 再停到第 6 行', async () => {
  await openAg()
  await typeQuery('SOLITUDE')
  await page.keyboard.press('Control+n')
  await sleep(150)
  eq(await activeMain(), 'src/alpha.ts:5', '前置:高亮挪到了第二处(第 5 行)')

  const activeLine = () =>
    api(page, () =>
      document
        .querySelector('.editor[data-project="pA"] .monaco-editor .line-numbers.active-line-number')
        ?.textContent.trim()
    )
  await page.keyboard.press('Tab')
  await until(async () => (await activeLine()) === '5', { label: '光标停在第 5 行', timeout: 15_000 })
  eq(
    await page.locator('.editor[data-project="pA"] .editor__path').first().getAttribute('title').then((t) => t?.split('\n')[0]),
    'src/alpha.ts',
    '编辑器里打开的是哪个文件'
  )
  eq(await page.locator('.helm').count(), 1, '面板还开着')
  eq(await page.locator('.helm__act').count(), 0, '没弹动作菜单')
  ok(
    await api(page, () => document.activeElement?.classList.contains('helm__input') ?? false),
    '焦点仍在 helm 输入框'
  )

  await page.keyboard.press('Control+n')
  await sleep(150)
  await page.keyboard.press('Tab')
  await until(async () => (await activeLine()) === '6', { label: '再 ⌃N ⇥ 停到第 6 行', timeout: 15_000 })
  eq(await page.locator('.helm').count(), 1, '面板仍开着')
  await closeHelm()
})

// ─────────────────────────────────────────────────────────────────────────────
// E1–E4 ★★ 批量编辑(helm-ag-edit):⌃C ⌃E 摊开 → 改 → ⌃C ⌃C 写回
// ─────────────────────────────────────────────────────────────────────────────
//
// 判据落在**盘上的字节**,不是面板里看起来改了没有。
const pane = page.locator('.agedit')
const gutters = () =>
  api(page, () =>
    [...document.querySelectorAll('.agedit .line-numbers')]
      .map((e) => [e.getBoundingClientRect().top, e.textContent.trim()])
      .sort((a, b) => a[0] - b[0])
      .map((x) => x[1])
      .filter(Boolean)
  )
const editNote = async () => (await page.locator('.agedit__note').textContent()).trim()
const editCount = async () => (await page.locator('.agedit__count').textContent()).trim()
const cc = async (k) => {
  await page.keyboard.press('Control+c')
  await page.keyboard.press(`Control+${k}`)
  await sleep(200)
}
async function openEdit(q) {
  await openAg()
  await typeQuery(q)
  await cc('e')
  await page.waitForSelector('.agedit .monaco-editor .view-line', { timeout: 30_000 })
  await until(() => api(page, () => !!document.activeElement?.closest('.agedit .monaco-editor')), { label: '焦点在正文里' })
}
/** 光标挪到标着 `loc` 的那一行行首。 */
async function gotoRow(loc) {
  const n = (await gutters()).indexOf(loc)
  ok(n >= 0, `有 ${loc} 这一行`)
  await page.keyboard.press('Meta+ArrowUp')
  await page.keyboard.press('Control+Home')
  for (let i = 0; i < n; i++) await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Home')
}

await check('E1', '★★ 标了两处就只摊开那两处;Esc 没改动时直接关', async () => {
  await openAg()
  await typeQuery('FORGE')
  eq((await locs()).length, 5, '前置:五处')
  await page.keyboard.press('Control+Space')
  await sleep(120)
  await page.keyboard.press('Control+Space')
  await sleep(150)
  const marked = await api(page, () =>
    [...document.querySelectorAll('.helm__row.is-marked .helm__main')].map((e) => e.textContent.trim())
  )
  await cc('e')
  await page.waitForSelector('.agedit .monaco-editor .view-line', { timeout: 30_000 })
  await sleep(300)
  eq(await page.locator('.helm').count(), 0, 'helm 面板收了')
  eq(JSON.stringify(await gutters()), JSON.stringify(marked), '行号栏里是标的那两处')
  await page.keyboard.press('Escape')
  await pane.waitFor({ state: 'detached', timeout: 4000 })
})

await check('E2', '★★ 没标记 = 全部;回车加行被撤回;改字 + 标删 → ⌃C ⌃C 落到盘上,缩进/行尾原样', async () => {
  await openEdit('FORGE')
  eq((await gutters()).length, 5, '五处全在')
  // 文件名里的连字符是断行点:折了就和下一行叠在一起(textContent 看不出来,得数文字占了几行)。
  eq(
    await api(page, () =>
      [...document.querySelectorAll('.agedit .line-numbers')].filter((e) => {
        const r = document.createRange()
        r.selectNodeContents(e)
        return new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size > 1
      }).length
    ),
    0,
    '行号栏一条都没折行'
  )
  await gotoRow('forge-a.ts:1')
  await page.keyboard.press('Enter')
  await sleep(250)
  ok((await editNote()).includes('不能多也不能少'), `说了为什么(实际「${await editNote()}」)`)
  eq((await gutters()).length, 5, '还是五行')
  eq(await editCount(), '5 行 · 2 个文件', '撤干净了,不算改动')

  await gotoRow('forge-a.ts:1')
  await page.keyboard.type('X')
  await gotoRow('forge-b.txt:3')
  await page.keyboard.type('Y')
  await gotoRow('forge-a.ts:3')
  await cc('d')
  eq(await editCount(), '3 / 5 行有改动 · 2 个文件', '计数')
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT })
  await cc('c')
  await pane.waitFor({ state: 'detached', timeout: 8000 })
  const a = readFileSync(forgeA, 'utf8')
  const wantA = ['X  const a1 = "FORGE"  ', '  Xconst a1 = "FORGE"  '].map((l) => `${l}\nkeep a\n\tconst a3 = "FORGE"\n`)
  ok(wantA.includes(a), `forge-a.ts 的字节(实际 ${JSON.stringify(a)})`)
  eq(readFileSync(forgeB, 'utf8'), 'FORGE b1\r\nkeep b\r\nYFORGE b2\r\n', 'forge-b.txt:CRLF 没被改写')
})

await check('E3', '★★ 有改动时 Esc 不丢字;⌃C ⌃K 先问,n 留下、y 放弃,盘上不动', async () => {
  const before = readFileSync(forgeB, 'utf8')
  await openEdit('FORGE')
  await gotoRow('forge-b.txt:1')
  await page.keyboard.type('Z')
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press('Escape')
    await sleep(120)
  }
  eq(await pane.count(), 1, 'Esc 三下还在')
  ok((await editNote()).includes('还没写回'), '说了还没写回')
  await cc('k')
  eq(await page.locator('.agedit__ask').count(), 1, '先问')
  await page.keyboard.press('n')
  await sleep(150)
  ok((await editCount()).startsWith('1 / '), 'n:改动还在')
  await cc('k')
  await page.keyboard.press('y')
  await pane.waitFor({ state: 'detached', timeout: 4000 })
  eq(readFileSync(forgeB, 'utf8'), before, '盘上没动')
})

await check('E4', '★★ 摊开之后文件被别处改了:那一行不写、留在面板里说明;⌘S 也是写回', async () => {
  await openEdit('FORGE b')
  await gotoRow('forge-b.txt:1')
  await page.keyboard.type('W')
  writeFileSync(forgeB, 'CHANGED ELSEWHERE\r\nkeep b\r\nYFORGE b2\r\n')
  await press('s', 'KeyS', ['meta'])
  await until(async () => (await editNote().catch(() => '')).includes('行改不了'), { label: '留下来说明', timeout: 8000 })
  eq(await pane.count(), 1, '没写成的那一行还在面板里')
  ok(/^CHANGED ELSEWHERE/.test(readFileSync(forgeB, 'utf8')), '别处写的字没被盖掉')
  await cc('k')
  await page.keyboard.press('y')
  await pane.waitFor({ state: 'detached', timeout: 4000 })
})

await check('E5', '★ 「代码」里正开着的文件,写回之后跟着刷新', async () => {
  await openAg()
  await typeQuery('const a3')
  await page.keyboard.press('Enter')
  const shown = () => api(page, () => document.querySelector('.editor[data-project="pA"] .view-lines')?.textContent ?? '')
  await until(async () => (await shown()).includes('a3'), { label: '编辑器开着 forge-a.ts', timeout: 15_000 })
  await openEdit('const a3')
  await page.keyboard.press('End')
  await page.keyboard.type('QQ')
  await cc('c')
  await pane.waitFor({ state: 'detached', timeout: 8000 })
  await until(async () => (await shown()).includes('QQ'), { label: '底下那块编辑器里也是新的', timeout: 10_000 })
})

await M.app.close()
process.exit(report() ? 0 : 1)
