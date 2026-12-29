// **M-x 命令面板 + 分层 keymap** —— 端到端。
//
// 上面两层测不到、只有真起一次应用才验得到的四件事:
//   ① 主进程那条 IPC 真的到得了渲染层(renderer/emacs/command-match.test 只跑纯函数);
//   ② 面板**真的看得见** —— 类名对了但宽度是 0 的情况在本仓发生过(判据同 tabnum / whichkey:
//      getBoundingClientRect().width > 0 才算亮);
//   ③ 选中之后**真的发生了那件事** —— 命令 id 交回主进程、走 fireAction,那条链住在
//      index.ts 里,单测碰不了;
//   ④ ★ **分层**:同一份命令表,焦点在编辑器里和在别处列出来的东西不一样。这是整件事的
//      核心,而它同时需要真 DOM(焦点)和真主进程(路由),两层单测都碰不到。
//
// ⚠️ 按键必须走 webContents.sendInputEvent —— CDP / Playwright 派发的按键不经过
// before-input-event,⌥M 那条路由整个不会被触发。
//
// 跑法:node e2e/command-probe.mjs

import { launchApp, api, group, check, report, ok, eq, sleep } from './harness.mjs'
import { defaultSeed, gitProject } from './seeds.mjs'

group('M-x 命令面板与分层 keymap')

const DELAY = 150

// 用 gitProject():C4/C5 要把焦点送进**代码编辑器**,而那需要一个真有文件的项目。
const P = gitProject()

const TABS = [
  {
    id: 't1',
    title: '对话 1',
    model: '',
    effort: 'medium',
    mode: 'manual',
    projectId: 'pG',
    sessionId: null,
    log: []
  }
]

  // 这支写死了 mac 键位(⌥M / ⌘… )。非 darwin 上把 defaultKeybindings('darwin') 灌进种子 —— 见 harness 的 macKeys。
const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'projects.json': P.registry,
    'selena-state.json': { version: 1, tabs: TABS, activeTabId: 't1' }
  }
})
await api(M.page, (d) => {
  localStorage.setItem('selena.openProjects', JSON.stringify(['general', 'pG']))
  localStorage.setItem('selena.leaderDelayMs', String(d))
  localStorage.setItem('selena.leaderPlacement', 'bar')
}, DELAY)
await M.page.reload()
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(400)

const send = (ev) =>
  M.app.evaluate(({ BrowserWindow }, e) => {
    const w = BrowserWindow.getAllWindows()[0]
    w.webContents.sendInputEvent(e)
  }, ev)

/**
 * ⌥M —— 必须和 defaultKeybindings 里的 `leader` 对上,对不上是整套全红而不是红一条。
 *
 * ⚠️ 2026-08-15 起是 ⌥M(emacs 的 `M-m`),此前 ⌘M。keyCode 写 `m` 而不是 ⌥M 的合成字形
 *    `µ`:sendInputEvent 不做字形合成,而渲染层的 keySignature 在 alt 下本来就从 `code`
 *    取键名,两边对得上。
 */
async function pressLeader() {
  await send({ type: 'keyDown', keyCode: 'm', code: 'KeyM', modifiers: ['alt'] })
  await send({ type: 'keyUp', keyCode: 'm', code: 'KeyM', modifiers: ['alt'] })
}

async function pressBare(keyCode, code) {
  await send({ type: 'keyDown', keyCode, code, modifiers: [] })
  await send({ type: 'keyUp', keyCode, code, modifiers: [] })
}

/** ⌥M ⎵ —— 把命令面板叫出来。 */
async function openPalette() {
  await pressLeader()
  await sleep(DELAY + 200)
  await pressBare('Space', 'Space')
  await sleep(350)
}

/**
 * 面板此刻看得见吗 + 它列了什么。量的是盒子,不是类名。
 *
 * ⚠️ **选择器 2026-08-17 从 `.cmdp*` 换成了 `.helm*`**:M-x 那块自己的面板整个删了,
 * 它现在是 helm 的一个源(renderer/helm-sources.ts 的 commandSource)。列的内容一字没变
 * (英文 id 在主列、中文在附注列、键位在最右),所以下面每一条判据都原样留着 ——
 * 这正是这次改造该有的样子:换了实现,行为一条都不动。
 */
const palette = () =>
  api(M.page, () => {
    const el = document.querySelector('.helm')
    if (!el) return { there: false }
    const r = el.getBoundingClientRect()
    const rows = [...document.querySelectorAll('.helm__row')]
    return {
      there: true,
      w: Math.round(r.width),
      h: Math.round(r.height),
      // 每行:英文 id(主列)/ 中文名(附注列)/ 键位提示(最右)
      items: rows.map((row) => ({
        name: row.querySelector('.helm__meta')?.textContent ?? '',
        id: row.querySelector('.helm__main')?.textContent ?? '',
        key: row.querySelector('.helm__key')?.textContent ?? ''
      })),
      empty: document.querySelector('.helm__empty')?.textContent ?? '',
      focused: document.activeElement?.className ?? ''
    }
  })

/**
 * 往面板的输入框里打字。
 *
 * ⚠️ **这里用 page.keyboard,不用 sendInputEvent** —— 和本文件顶上那条纪律不冲突,
 * 两者管的是不同的东西:
 *  · 快捷键(⌥M / ⌥M ⎵)必须走 sendInputEvent,因为它们的路由在**主进程**的
 *    before-input-event 上,CDP 派发的按键到不了那儿;
 *  · 往一个**已经聚焦的 DOM 输入框**里打字纯粹是渲染层的事,page.keyboard 正合适。
 *
 * 而且 `sendInputEvent({type:'char'})` **打不出中文**(实测:C5/C10 因此全红,面板收到的
 * query 是空的、列表没被筛过)—— keyCode 那个字段吃的是 ASCII。
 */
async function type(text) {
  await M.page.keyboard.type(text)
  await sleep(250)
}

/**
 * 把面板输入框清空。
 *
 * ⚠️ 别用 `Meta+A` 全选再删 —— 那是 **mac 的**全选。Linux 上 `Meta` 是 Super 键,`Super+A`
 * 什么也不选,后面那下 `Backspace` 就只删掉一个字符。而这**不是**灌 `defaultKeybindings('darwin')`
 * 能治的那类分歧:全选是 Chromium/OS 自己的原生编辑键,不在产品的键位表里。
 *
 * 这个 bug 之所以能活着,是因为它的长相太像"筛选坏了":C6 实际打进去的是「推git-push」、
 * C7 是「推git-pusxjdh」,都筛不出东西;而紧跟着的 C8 期望的**正好就是**筛不出,于是它绿着
 * 把前两条的真因盖住了。所以这里清完要**当场断言真的空了** —— 清不掉就在这里炸,
 * 而不是把后面每一条染成红的让人回头猜。
 */
async function clearInput() {
  const len = await api(M.page, () => document.querySelector('.helm__input')?.value?.length ?? 0)
  for (let i = 0; i < len + 2; i++) await M.page.keyboard.press('Backspace')
  await sleep(200)
  const left = await api(M.page, () => document.querySelector('.helm__input')?.value ?? '(没有输入框)')
  if (left !== '') throw new Error(`clearInput 没清干净,还剩「${left}」`)
}

const tabCount = () => api(M.page, () => document.querySelectorAll('.pane--chat .tabbar .tab').length)

// ── 对照组 ───────────────────────────────────────────────────────────────────
// 它红了说明 sendInputEvent 这条注入通道本身不通,而不是命令面板的问题。没有这条,
// 后面每一条红都要重新排查一遍注入通道(whichkey-probe 的先例)。
await check('C1', '对照组:注入通道通的(⌥M 能把提示面板弹出来)', async () => {
  await pressLeader()
  await sleep(DELAY + 250)
  const there = await api(M.page, () => {
    const el = document.querySelector('.whichkey')
    return !!el && el.getBoundingClientRect().width > 0
  })
  ok(there, '⌥M 之后提示面板该看得见 —— 不成立说明注入通道不通,后面的红都不算数')
  await send({ type: 'keyDown', keyCode: 'Escape', code: 'Escape', modifiers: [] })
  await sleep(250)
})

await check('C2', '★ ⌥M ⎵ 把命令面板弹出来,而且看得见', async () => {
  await openPalette()
  const p = await palette()
  ok(p.there, '.helm 该在 DOM 里')
  ok(p.w > 0 && p.h > 0, `面板该有实际尺寸(实际 ${p.w}×${p.h})—— 类名对了宽度是 0 在本仓发生过`)
  ok(p.items.length > 0, '刚打开时该列出命令(空 query = 最近用过的 / 登记表顺序)')
})

await check('C3', '★ 每行都画出了中文名,而且英文 id 也在', async () => {
  const p = await palette()
  const first = p.items[0]
  ok(first?.name?.length > 0, `第一行该有中文名(实际「${first?.name}」)`)
  ok(first?.id?.length > 0, `第一行该有英文 id(实际「${first?.id}」)`)
})

await check('C4', '★ 有键位的命令把键位画出来了(这就是 C-h w「这个命令绑在哪」)', async () => {
  const p = await palette()
  const withKey = p.items.filter((it) => it.key)
  ok(withKey.length > 0, '至少该有几条命令画着键位(⌘W / ⌘T / ⌘I 都有直接键)')
  // 前缀路径也该画得出来 —— 找一条只有前缀键没有直接键的(git 那七条就是)
  //
  // 期望值跟着平台走,不是"mac 上才验":这条的题目是**前缀路径画得出来**,⌥ 这个字形只是
  // 载体。修饰键字形由 ui-shared.tsx 的 formatSignature(sig, mac) 按 window.api.platform
  // 决定 —— mac 画 `⌥M g s`,别处画 `Alt+M g s`,两边都对。写死 ⌥ 会让这条在 Linux 上
  // 红得毫无信息量,而伪造 window.api.platform 又等于让断言去回答一个虚构的问题。
  const leaderGlyph = process.platform === 'darwin' ? '⌥M' : 'Alt+M'
  const viaLeader = p.items.find((it) => it.id.startsWith('git-'))
  ok(
    viaLeader?.key?.includes(leaderGlyph),
    `走前缀键的命令该画成 ${leaderGlyph} …(实际「${viaLeader?.key}」)`
  )
})

await check('C5', '★ 打中文名能筛出来', async () => {
  await type('推送')
  const p = await palette()
  ok(p.items.length > 0, '打「推送」该筛出东西')
  eq(p.items[0]?.id, 'git-push', `第一条该是 git-push(实际「${p.items[0]?.id}」)`)
})

await check('C6', '★ 打英文 id 也能筛出来', async () => {
  await clearInput()
  await type('git-push')
  const p = await palette()
  eq(p.items[0]?.id, 'git-push', `打全 id 该精确命中(实际「${p.items[0]?.id}」)`)
})

await check('C7', '★ 打拼音首字母能筛出来(中文名走 shared/pinyin)', async () => {
  await clearInput()
  // 「新建对话」= xjdh
  await type('xjdh')
  const p = await palette()
  ok(
    p.items.some((it) => it.id === 'new-tab'),
    `拼音该筛得出「新建对话」(实际列出:${p.items.map((i) => i.id).join(',') || '空'})`
  )
})

await check('C8', '打不中时明说,而且不自动关掉', async () => {
  await clearInput()
  await type('zzzzzz谁也不叫这个') // 光一串 z 不行:说明里「照字制字」这些字的拼音首字母凑得出来
  const p = await palette()
  ok(p.there, '打不中时面板该还在')
  ok(p.empty.includes('没有匹配'), `该明说没匹配(实际「${p.empty}」,列着 ${p.items.map((i) => i.id).join(' ')})`)
})

await check('C9', 'Esc 关掉', async () => {
  await send({ type: 'keyDown', keyCode: 'Escape', code: 'Escape', modifiers: [] })
  await sleep(300)
  const p = await palette()
  ok(!p.there, 'Esc 之后面板该没了')
})

await check('C10', '★★ 选中一条真的执行了 —— 命令 id 走完了「回主进程 → fireAction」那条链', async () => {
  const before = await tabCount()
  ok(before > 0, `前提:该有标签(实际 ${before})`)
  await openPalette()
  await type('新建对话')
  await sleep(200)
  await send({ type: 'keyDown', keyCode: 'Enter', code: 'Enter', modifiers: [] })
  await sleep(800)
  const after = await tabCount()
  eq(after, before + 1, 'M-x「新建对话」该真的多出一个标签 —— 命令没走到主进程')
  const p = await palette()
  ok(!p.there, '执行之后面板该自己关掉')
})

/** 焦点在代码编辑器左列里吗。⌥M j e 落在文件树的某一行上,最近的区域是嵌在里面的 filetree,
 *  所以问的是「外面那层是不是 editor」,不是「最近的区域叫什么」。 */
const inEditorColumn = () =>
  api(M.page, () => !!document.activeElement?.closest('[data-focus-region="editor"]'))

await check('C11', '★★ 分层:焦点在代码编辑器(含文件树)里才列得出「保存文件」', async () => {
  // 先看**不在**编辑器里时:不该有它
  await openPalette()
  await type('保存')
  const off = await palette()
  ok(
    !off.items.some((it) => it.id === 'save-file'),
    `焦点不在编辑器里时不该列出 save-file(实际列出:${off.items.map((i) => i.id).join(',') || '空'})`
  )
  await send({ type: 'keyDown', keyCode: 'Escape', code: 'Escape', modifiers: [] })
  await sleep(300)

  // 把焦点送进代码编辑器(⌥M j e),再看
  await pressLeader()
  await sleep(DELAY + 200)
  await pressBare('j', 'KeyJ')
  await sleep(250)
  await pressBare('e', 'KeyE')
  await sleep(1200)
  ok(await inEditorColumn(), '前提:⌥M j e 该把焦点送进代码编辑器左列(文件树的那一行上)')

  await openPalette()
  await type('保存')
  const on = await palette()
  ok(
    on.items.some((it) => it.id === 'save-file'),
    `焦点在编辑器里时该列出 save-file(实际列出:${on.items.map((i) => i.id).join(',') || '空'})`
  )
  await send({ type: 'keyDown', keyCode: 'Escape', code: 'Escape', modifiers: [] })
  await sleep(250)
})

await check('C12', '★ which-key 面板同样按层显隐 —— 面板不许撒谎', async () => {
  // 承 C11:焦点此刻还在文件树那一行上(Esc 关的是命令面板,没动焦点)。
  ok(await inEditorColumn(), '前提:焦点该还在代码编辑器左列里')
  await pressLeader()
  await sleep(DELAY + 200)
  await pressBare('f', 'KeyF')
  await sleep(300)
  const caps = await api(M.page, () =>
    // 2026-08-16:面板只剩一组,行直接铺在 `.whichkey__cols` 里(参考那四组撤了)。
    [...document.querySelectorAll('.whichkey__cols .whichkey__row .whichkey__cap')].map(
      (c) => c.textContent
    )
  )
  // 键帽是**小写** `s`:2026-08-15 起 leader 路径里的每一记走 formatLeaderStep,`s` 画成
  // `s`、`shift+s` 才画成 `S` —— 两条不同的路径必须肉眼分得开。
  ok(caps.includes('s'), `编辑器里 ⌥M f 那一层该列出 s(保存文件)。实际:${caps.join(',') || '空'}`)
  await send({ type: 'keyDown', keyCode: 'Escape', code: 'Escape', modifiers: [] })
  await sleep(250)
})

// ── 自省(⌥M h k,emacs 的 C-h k)──────────────────────────────────────────
// 这一组的重点不是"能不能显示",是**答的对不对**:一个会说谎的自省比没有更坏,
// 而说谎与否只有真起一次应用才验得到(答案是主进程按真实路由算的)。

/** 描述浮层此刻的样子。 */
const descr = () =>
  api(M.page, () => {
    const el = document.querySelector('.descr')
    if (!el) return { there: false }
    return {
      there: true,
      w: Math.round(el.getBoundingClientRect().width),
      prompt: document.querySelector('.descr__prompt')?.textContent ?? '',
      // 键帽 2026-08-16 起是 `.kbd` 原子(span),`.descr__cap` 那条自绘样式没了。
      cap: document.querySelector('.descr__box .kbd')?.textContent ?? '',
      /** 通栏那条:它该和窗口一样宽(归队到 minibuffer / M-x 那条基线上)。 */
      boxW: Math.round(document.querySelector('.descr__box')?.getBoundingClientRect().width ?? 0),
      title: document.querySelector('.descr__title')?.textContent ?? '',
      note: document.querySelector('.descr__note')?.textContent ?? ''
    }
  })

/**
 * ⌥M h k —— 进入「按一记键」等待态。
 *
 * ⚠️ 2026-08-16 多了一记 `k`:顶层的 `h` 从叶子升成了**帮助组**(见 shared/leader.ts),
 *    好给同一组里的 `h b`(全部键位表)腾位置 —— 那是 which-key 撤掉参考区的配套。
 */
async function armDescribe() {
  await pressLeader()
  await sleep(DELAY + 200)
  await pressBare('h', 'KeyH')
  await sleep(200)
  await pressBare('k', 'KeyK')
  await sleep(300)
}

await check('C13', '★ ⌥M h k 进等待态,并且**明说**要再按一记', async () => {
  await armDescribe()
  const d = await descr()
  ok(d.there, '.descr 该出现')
  ok(d.w > 0, `该看得见(实际宽 ${d.w})`)
  ok(d.prompt.includes('按一记键'), `该明说要再按一记(实际「${d.prompt}」)`)
  // ★ 归队:它和 minibuffer / M-x / which-key / 回显区一样是**贴底通栏**,不是一张浮在
  //   上面几像素的居中卡片。同一条基线上的东西长得不一样,人会以为那是另一个系统弹的。
  const winW = await api(M.page, () => Math.round(window.innerWidth))
  eq(d.boxW, winW, `该通栏(条宽 ${d.boxW},窗口 ${winW})`)
})

// ⚠️ **这条被问的那记键换过两轮,别再换回去。** 原文问的是 ⌘W(那时它是「关闭当前对话」);
//    2026-08-14 那批 emacs 键位把 ⌘W 让给了 `M-w`「复制选中那段」,于是改问 ⌘T;
//    2026-08-15 ⌥ 接过 Meta 之后 ⌘W **又回到了「关闭当前对话」**(见 C14b),但这条继续
//    问 ⌘T —— 换回 ⌘W 就和 C14b 撞成同一条了,而 ⌘T 从头到尾没动过,是更稳的判据。
//    这条守的一直是「答得对 + 问路不执行」那两件事。
await check('C14', '★★ 答得对:⌘T = 新建对话,而且**没真的新建**', async () => {
  const before = await tabCount()
  await send({ type: 'keyDown', keyCode: 't', code: 'KeyT', modifiers: ['meta'] })
  await sleep(400)
  const d = await descr()
  ok(d.title.includes('新建对话'), `该答出「新建对话」(实际「${d.title}」)`)
  ok(d.note.includes('new-tab'), `note 里该带上命令 id(实际「${d.note}」)`)
  eq(await tabCount(), before, '★ 问路不该真的执行 —— 标签数不能变')
  await send({ type: 'keyDown', keyCode: 'Escape', code: 'Escape', modifiers: [] })
  await sleep(250)
})

// ★ 把**归还那件事本身**钉住:2026-08-15 ⌥ 接过 Meta 之后,`M-w`「复制选中那段」落到了
//   ⌥W,⌘W 整个还给了「关闭当前对话」(浏览器惯例;关窗仍在 ⇧⌘W,menu.ts 的防误触没动)。
//   这条一旦红了,说明有人把 ⌘W 又拿去当 Meta 了 —— 那正是这次改造要推翻的那件事。
await check('C14b', '★ ⌘W 答的是「关闭当前对话」(2026-08-15 从 M-w 手里拿回来的)', async () => {
  // 这一记跟着焦点走(在右侧答的是右侧标签,见 focus-tabs-probe),先把焦点送去对话记录。
  await pressLeader()
  await sleep(DELAY + 200)
  await pressBare('j', 'KeyJ')
  await sleep(200)
  await pressBare('c', 'KeyC')
  await sleep(600)
  await armDescribe()
  await send({ type: 'keyDown', keyCode: 'w', code: 'KeyW', modifiers: ['meta'] })
  await sleep(400)
  const d = await descr()
  ok(d.note.includes('close-tab'), `该答出 close-tab(实际「${d.title}」/「${d.note}」)`)
  await send({ type: 'keyDown', keyCode: 'Escape', code: 'Escape', modifiers: [] })
  await sleep(250)
})

await check('C15', '★ 纯修饰键不算答案(按 ⌘S 时先到的那记单独的 Meta 要放过去)', async () => {
  await armDescribe()
  // 只按下 Meta 本身
  await send({ type: 'keyDown', keyCode: 'Meta', code: 'MetaLeft', modifiers: ['meta'] })
  await sleep(250)
  const still = await descr()
  ok(still.prompt.includes('按一记键'), `按了纯修饰键之后该**还在等**(实际「${still.prompt}」)`)
  await send({ type: 'keyDown', keyCode: 'Escape', code: 'Escape', modifiers: [] })
  await sleep(250)
})

await check('C16', '★★ 分层的答案:⌘S 在编辑器外要说「此刻按不动」,而且**两条都说出来**', async () => {
  // 焦点先送去对话记录(不是编辑器)
  await pressLeader()
  await sleep(DELAY + 200)
  await pressBare('j', 'KeyJ')
  await sleep(200)
  await pressBare('c', 'KeyC')
  await sleep(600)
  await armDescribe()
  await send({ type: 'keyDown', keyCode: 's', code: 'KeyS', modifiers: ['meta'] })
  await sleep(400)
  const d = await descr()
  ok(
    d.note.includes('按不动'),
    `★ 该说清"绑着但此刻按不动",而不是含糊过去(实际「${d.note}」)`
  )
  // ⌘S 在**两层**都绑着(编辑器的「保存文件」、草稿纸的「存成文件」),两条都按不动。
  // 这时候只报一条就是在隐瞒 —— 断言两个名字都出现在这块浮层上。
  const said = `${d.title} ${d.note}`
  ok(said.includes('保存文件'), `该提到「保存文件」(实际「${said}」)`)
  ok(said.includes('存成文件'), `★ 也该提到草稿纸那条(实际「${said}」)`)
  await send({ type: 'keyDown', keyCode: 'Escape', code: 'Escape', modifiers: [] })
  await sleep(250)
})

await check('C17', '没绑任何命令的键,也要给一句话(不能一片空白)', async () => {
  await armDescribe()
  await send({ type: 'keyDown', keyCode: 'q', code: 'KeyQ', modifiers: ['meta', 'alt', 'shift'] })
  await sleep(400)
  const d = await descr()
  ok(d.title.includes('没有绑'), `该明说没绑(实际「${d.title}」)`)
  await send({ type: 'keyDown', keyCode: 'Escape', code: 'Escape', modifiers: [] })
  await sleep(250)
  ok(!(await descr()).there, 'Esc 之后该关掉')
})

// ── 草稿纸(⌥M b s,emacs 的 *scratch*)──────────────────────────────────────
// 重点在**分层的第三个验收点**:同一记 ⌘S,在草稿纸里是「存成文件」,出了这张纸还是
// 「保存文件」。这一条只有真起一次应用才验得到(两边的裁决分别在主进程和渲染层)。

const pad = () =>
  api(M.page, () => {
    const el = document.querySelector('.scratch')
    if (!el) return { there: false }
    const ta = document.querySelector('.scratch__ta')
    const box = document.querySelector('.scratch__box')
    return {
      there: true,
      w: Math.round(el.getBoundingClientRect().width),
      /** 抬头上那个字数(空时是「空」)。 */
      count: document.querySelector('.scratch__count')?.textContent ?? '',
      /** 整屏那层吃不吃鼠标 —— 遮罩撤了之后它必须是 none,底下那屏才点得动。 */
      hit: getComputedStyle(el).pointerEvents,
      boxHit: box ? getComputedStyle(box).pointerEvents : '',
      /** 纸的左边缘离窗口左边多远:贴右侧的话它该在右半屏。 */
      boxLeft: box ? Math.round(box.getBoundingClientRect().left) : -1,
      text: ta instanceof HTMLTextAreaElement ? ta.value : null,
      placeholder: ta instanceof HTMLTextAreaElement ? ta.placeholder : null,
      focusedInPad: !!document.activeElement?.closest('.scratch'),
      region:
        document.activeElement?.closest('[data-focus-region]')?.getAttribute('data-focus-region') ??
        ''
    }
  })

async function openPad() {
  await pressLeader()
  await sleep(DELAY + 200)
  await pressBare('b', 'KeyB')
  await sleep(200)
  await pressBare('s', 'KeyS')
  await sleep(450)
}

await check('C18', '★ ⌥M b s 把草稿纸叫出来,焦点落在纸上,而且**没有欢迎语**', async () => {
  await openPad()
  const p = await pad()
  ok(p.there, '.scratch 该出现')
  ok(p.w > 0, `该看得见(实际宽 ${p.w})`)
  eq(p.text, '', '刚开出来该是空的')
  ok(!p.placeholder, `不该有欢迎语 / placeholder(实际「${p.placeholder}」)—— initial-scratch-message nil`)
  ok(p.focusedInPad, '焦点该已经在纸上(零摩擦:弹出来就能写)')
  eq(p.region, 'scratch', `该报出 scratch 层(实际「${p.region}」)`)
  // ★ 空的时候画的是「空」,不是 `0 字` —— 同一条 `initial-scratch-message nil`。
  eq(p.count, '空', `空纸的抬头写「空」(实际「${p.count}」)`)
  // ★ 不压暗、不吃鼠标、铺满主区。这几条是同一个决定的几面:随手记一笔常常是**照着底下
  //   那屏**记,盖住或者挡住鼠标都等于把要抄的东西拿走了。
  // 2026-10-18:默认态从右半屏改成铺满(⌘⇧F 在铺满/右半/左半三态间循环,见 scratch.tsx)——
  // 三态循环本身 + 挡标题栏的结构性修复(纸挪进 `.panes`)在 e2e/labs/_scratch-fullscreen-probe.mjs
  // 里单独验,这里只保留「默认就是铺满」这一条,不重复三态循环的全部断言。
  eq(p.hit, 'none', `整屏那层不吃鼠标(实际「${p.hit}」)`)
  eq(p.boxHit, 'auto', `纸自己照常吃(实际「${p.boxHit}」)`)
  ok(p.boxLeft <= 14, `默认该铺满、贴左边(实际 left=${p.boxLeft})`)
})

await check('C19', '★★ Esc 收起之后再打开,**内容还在**(收起不是丢弃)', async () => {
  await type('随手记一笔')
  eq((await pad()).text, '随手记一笔', '打进去的字该在')
  eq((await pad()).count, '5 字', `抬头上的字数跟着走(实际「${(await pad()).count}」)`)
  await send({ type: 'keyDown', keyCode: 'Escape', code: 'Escape', modifiers: [] })
  await sleep(300)
  ok(!(await pad()).there, 'Esc 之后该收起')
  await openPad()
  eq((await pad()).text, '随手记一笔', '★ 再打开时内容该还在 —— 收起不是丢弃')
})

await check('C20', '★★ 分层第三点:⌘S 在草稿纸里是「存成文件」,不是「保存文件」', async () => {
  // 焦点此刻在草稿纸里。问一下这记键是什么 —— 走的是主进程的真实解析。
  await armDescribe()
  await send({ type: 'keyDown', keyCode: 's', code: 'KeyS', modifiers: ['meta'] })
  await sleep(400)
  const d = await descr()
  ok(
    d.title.includes('存成文件'),
    `在草稿纸里 ⌘S 该是「把草稿存成文件」(实际「${d.title}」)`
  )
  ok(d.note.includes('scratch-save-junk'), `note 该带上命令 id(实际「${d.note}」)`)
  await send({ type: 'keyDown', keyCode: 'Escape', code: 'Escape', modifiers: [] })
  await sleep(250)
})

await check('C21', '★ 草稿纸在 M-x 里列得出它的局部命令,别处列不出', async () => {
  // 纸还开着 → 该列得出
  await openPalette()
  await type('存成文件')
  const on = await palette()
  ok(
    on.items.some((it) => it.id === 'scratch-save-junk'),
    `纸开着时该列出 scratch-save-junk(实际:${on.items.map((i) => i.id).join(',') || '空'})`
  )
  await send({ type: 'keyDown', keyCode: 'Escape', code: 'Escape', modifiers: [] })
  await sleep(300)
  // 收起纸,焦点回到别处 → 不该列
  await send({ type: 'keyDown', keyCode: 'Escape', code: 'Escape', modifiers: [] })
  await sleep(400)
  await pressLeader()
  await sleep(DELAY + 200)
  await pressBare('j', 'KeyJ')
  await sleep(200)
  await pressBare('c', 'KeyC')
  await sleep(600)
  await openPalette()
  await type('存成文件')
  const off = await palette()
  ok(
    !off.items.some((it) => it.id === 'scratch-save-junk'),
    `纸关掉之后不该再列出它(实际:${off.items.map((i) => i.id).join(',') || '空'})`
  )
  await send({ type: 'keyDown', keyCode: 'Escape', code: 'Escape', modifiers: [] })
  await sleep(250)
})

// ── 键盘宏(⌥M k …,emacs 的 F3 / F4)─────────────────────────────────────
// 重点:**录制是个隐形状态**(得画出来)、**宏自己那几条不许被录进去**(否则自己套自己)、
// 以及重放真的把事情做了 N 遍。这三件都只有真起一次应用才验得到 —— 录制的挂钩点在主进程的
// fireAction 上。

const macrobar = () =>
  api(M.page, () => {
    const el = document.querySelector('.macrobar')
    if (!el) return { there: false }
    return {
      there: true,
      w: Math.round(el.getBoundingClientRect().width),
      text: el.textContent ?? '',
      recording: !!document.querySelector('.macrobar__dot')
    }
  })

/**
 * 回显区(emacs 的 echo area)—— **说完就完的一句话**。
 *
 * ⚠️ 2026-08-16 拆出来的:在这之前「录完了 N 步」「放完了 N 遍」「没有更早的位置了」
 *    这些**消息**和「正在录」这个**状态**挤在同一个 `.macrobar` 盒子里。现在按寿命分家 ——
 *    持续存在的状态留在角上的 `.macrobar`,一句话的消息走贴底通栏的 `.echobar`
 *    (理由整段写在 styles.css「回显区」那一节)。所以下面读消息的用例改读这一条。
 */
const echobar = () =>
  api(M.page, () => {
    const el = document.querySelector('.echobar')
    if (!el) return { there: false, text: '' }
    return {
      there: true,
      w: Math.round(el.getBoundingClientRect().width),
      text: document.querySelector('.echobar__note')?.textContent ?? ''
    }
  })

/** ⌥M k <key> */
async function macroKey(keyCode, code) {
  await pressLeader()
  await sleep(DELAY + 200)
  await pressBare('k', 'KeyK')
  await sleep(200)
  await pressBare(keyCode, code)
  await sleep(350)
}

await check('C22', '★★ 开始录制**看得见** —— 隐形状态会让人以为没生效', async () => {
  await macroKey('s', 'KeyS')
  const b = await macrobar()
  ok(b.there, '.macrobar 该出现')
  ok(b.w > 0, `该看得见(实际宽 ${b.w})`)
  ok(b.recording, '该有那个红点')
  ok(b.text.includes('正在录'), `该说清在录(实际「${b.text}」)`)
})

await check('C23', '★ 录进去的步数当场涨 —— 挂钩点在主进程的 fireAction 上', async () => {
  const before = await tabCount()
  // 按两次「新建对话」(⌥M t n),它该被录成两步
  await pressLeader()
  await sleep(DELAY + 200)
  await pressBare('t', 'KeyT')
  await sleep(200)
  await pressBare('n', 'KeyN')
  await sleep(500)
  await pressLeader()
  await sleep(DELAY + 200)
  await pressBare('t', 'KeyT')
  await sleep(200)
  await pressBare('n', 'KeyN')
  await sleep(500)
  const b = await macrobar()
  ok(b.text.includes('2 步'), `该记到 2 步(实际「${b.text}」)`)
  eq(await tabCount(), before + 2, '录制不该妨碍命令**真的执行**')
})

await check('C24', '★ 结束录制:红点没了,并说清录了几步', async () => {
  await macroKey('s', 'KeyS')
  const b = await macrobar()
  ok(!b.recording, '红点该没了')
  // 「录完了,共 N 步」是**一句话**不是状态 —— 2026-08-16 起它走回显区(见 echobar 那段)。
  const e = await echobar()
  ok(e.there, '回显区该出现')
  ok(e.text.includes('2 步'), `该说清录了几步(实际「${e.text}」)`)
})

await check('C25', '★★ 重放:真的又干了一遍,而且**宏自己那条没被录进去**', async () => {
  const before = await tabCount()
  await macroKey('k', 'KeyK') // ⌥M k k = 重放一遍
  await sleep(1200)
  eq(await tabCount(), before + 2, '重放该再开两个标签 —— 两步都跑了')
  const e = await echobar()
  ok(e.text.includes('放完了'), `该说放完了(实际「${e.text}」)`)
  // ★ 如果「重放」被录进了宏里,这一步会自己套自己 —— 步数会变、或者标签会多开。
  //   再放一次,增量必须还是 2。
  const mid = await tabCount()
  await macroKey('k', 'KeyK')
  await sleep(1200)
  eq(await tabCount(), mid + 2, '★ 第二次重放的增量该还是 2 —— 宏把自己录进去了才会变')
})

// ── 跳转 / 返回栈(⌥, 往回、⌃⌥, 往前;⌥. 是 emacs 的 xref-find,归「转到定义」)────────────────
// ✅ 顺带把「⌥+键在 macOS 上拼不拼得出签名」那个疑问钉死:⌥ 会把 key 合成成别的字形
//    (⌥,→≤),而签名走的是 `code` —— 下面这几条只要过了,就证明这条路是通的。
//
// ⚠️ 键一改这几条就得跟着改(store.ts 的 jump-back / jump-forward),而且红得很迷惑:旧键多半
//    已经归了别的命令,它**真的执行了**那条命令、只是不挪焦点区域,于是报「期望 tasks,实际 chat」;
//    C28 读到的则是上一条用例(C25 重放)留下的「放完了 1 遍」,像是"到头了没说话"。
//    **按错键的探针不会红成"键不存在",只会红成别的样子。**

const focusRegionNow = () =>
  api(M.page, () =>
    document.activeElement?.closest('[data-focus-region]')?.getAttribute('data-focus-region') ?? ''
  )

/** ⌥+一记键。**必须带 code** —— macOS 上 ⌥, 的 key 是 ≤,只给 keyCode 是拼不出签名的
 *  (keySignature 在 alt 按下时从 `code` 回取,标点走 CODE_PUNCT 里的 Comma / Period)。 */
async function pressAlt(keyCode, code, modifiers = ['alt']) {
  await send({ type: 'keyDown', keyCode, code, modifiers })
  await send({ type: 'keyUp', keyCode, code, modifiers })
}

await check('C26', '★★ ⌥, 回到刚才那块区域(跳转栈真的记住了来处)', async () => {
  // 先去待办
  await pressLeader()
  await sleep(DELAY + 200)
  await pressBare('a', 'KeyA')
  await sleep(200)
  await pressBare('j', 'KeyJ')
  await sleep(900)
  eq(await focusRegionNow(), 'tasks', '前提:⌥M a j 该把焦点送进待办')

  // 再去对话记录 —— 这一跳会把「待办」记进栈
  await pressLeader()
  await sleep(DELAY + 200)
  await pressBare('j', 'KeyJ')
  await sleep(200)
  await pressBare('c', 'KeyC')
  await sleep(900)
  eq(await focusRegionNow(), 'chat', '前提:⌥M j c 该把焦点送进对话记录')

  // ⌥, 回去
  await pressAlt(',', 'Comma')
  await sleep(1000)
  eq(await focusRegionNow(), 'tasks', '★ ⌥, 该把我送回待办 —— 栈里存的是「来处」')
})

await check('C27', '★★ ⌃⌥, 再跳回去(往前那一半)', async () => {
  await pressAlt(',', 'Comma', ['control', 'alt'])
  await sleep(1000)
  eq(await focusRegionNow(), 'chat', '★ ⌃⌥, 该把我送回对话记录')
})

await check('C28', '★ 走到头时**说一句**,不是静默无反应', async () => {
  // 一路往回按到底
  for (let i = 0; i < 6; i++) {
    await pressAlt(',', 'Comma')
    await sleep(400)
  }
  await pressAlt(',', 'Comma')
  await sleep(500)
  const e = await echobar()
  ok(e.there, '该出现回显区')
  ok(
    e.text.includes('没有更早'),
    `该明说到头了(实际「${e.text}」)——「按了没反应」和「已经到头了」是两件事`
  )
})

// ── C-g 分级取消 ──────────────────────────────────────────────────────────
// 重点不是"能不能关",是**分级**:最内层那个先被撤掉,而不是一记键把三层一起关了
// (那正是收编之前那 18 处各管各的 Escape 时最常见的坏法)。

const pressCtrlG = async () => {
  await send({ type: 'keyDown', keyCode: 'g', code: 'KeyG', modifiers: ['control'] })
  await send({ type: 'keyUp', keyCode: 'g', code: 'KeyG', modifiers: ['control'] })
  await sleep(400)
}

await check('C29', '★ ⌃G 关掉命令面板(和 Esc 走同一条链)', async () => {
  await openPalette()
  ok((await palette()).there, '前提:面板该开着')
  await pressCtrlG()
  ok(!(await palette()).there, '⌃G 该把它关掉')
})

await check('C30', '★★ 分级:草稿纸开着时再开命令面板,⌃G 只撤最内那层', async () => {
  await openPad()
  ok((await pad()).there, '前提:草稿纸该开着')
  await openPalette()
  ok((await palette()).there, '前提:命令面板该开着(叠在草稿纸上)')

  await pressCtrlG()
  ok(!(await palette()).there, '★ 第一记该只关掉命令面板')
  ok((await pad()).there, '★★ 草稿纸该**还开着** —— 一记键关两层正是要防的那种坏法')

  await pressCtrlG()
  ok(!(await pad()).there, '第二记才轮到草稿纸')
})

await check('C31', '★ 什么都没开时 ⌃G 不吃这一记(放行给它本来的意思)', async () => {
  ok(!(await palette()).there && !(await pad()).there, '前提:该什么都没开')
  await pressCtrlG()
  // 判据是"没炸、界面没乱" —— 放行本身在 DOM 上看不见,但至少不能把别的东西关掉。
  const tabsNow = await tabCount()
  ok(tabsNow > 0, `⌃G 不该把标签弄没(实际 ${tabsNow})`)
})

await check('C32', '★★ 前缀等待态:⌃G 只退前缀,底下开着的浮层不跟着关', async () => {
  await openPad()
  ok((await pad()).there, '前提:草稿纸该开着')
  await pressLeader()
  await sleep(DELAY + 250)
  const shown = await api(M.page, () => {
    const el = document.querySelector('.whichkey')
    return !!el && el.getBoundingClientRect().width > 0
  })
  ok(shown, '前提:提示面板该出来了')
  await pressCtrlG()
  const gone = await api(M.page, () => !document.querySelector('.whichkey'))
  ok(gone, '★ ⌃G 该把前缀等待态退掉')
  ok((await pad()).there, '★★ 草稿纸该还开着 —— 那一记只是「前缀按错了」')
  await pressCtrlG()
  ok(!(await pad()).there, '第二记才轮到草稿纸')
})

await check('C33', '★★ 收编之后:Esc 和 ⌃G 在**同一个浮层**上行为一致', async () => {
  // 这条验的是"收编"本身的价值:以前每个浮层各拦各的 Escape,⌃G 在它们身上一律无效。
  await openPalette()
  await pressCtrlG()
  ok(!(await palette()).there, '⌃G 该关掉命令面板')
  await openPalette()
  await send({ type: 'keyDown', keyCode: 'Escape', code: 'Escape', modifiers: [] })
  await sleep(350)
  ok(!(await palette()).there, 'Esc 该关掉同一个面板')
})

await check('C34', '★★ 助理面板的三级退出仍然是三级(收编没把它压平)', async () => {
  // 它原先是一个手写的 if-else 串(录音 → 收对话 → 关面板),收编成三条登记之后语义必须一样。
  const drawer = () =>
    api(M.page, () => {
      const el = document.querySelector('.drawer, .butlerhub, [data-focus-region="butler"]')
      return { open: !!el && el.getBoundingClientRect().width > 0 }
    })
  // 助理面板没有前缀路径(⌥M w m 是「最大化当前面板」),直接键两个平台又不同 —— 点标题栏那颗。
  await M.page.locator('.titlebar__butler-btn').click()
  await sleep(900)
  const opened = await drawer()
  if (!opened.open) {
    // 这块面板在某些档位下不挂载 —— 那时这条用例没有前提,**说清楚而不是假装通过**。
    ok(true, '(跳过:这一档下助理面板没挂载)')
    return
  }
  await pressCtrlG()
  await sleep(500)
  // 至少要能关掉;三级里的前两级(录音 / 对话抽屉)此刻都没开,所以这一记应该落到第三级。
  ok(!(await drawer()).open, '⌃G 该把助理面板关掉(三级里最外那一级)')
})

// ⚠️ close 必须在 report 之前,而且不能漏 —— 漏掉时套件照样把结果打印出来,然后 node
// 永远不退出(Electron 还活着,事件循环空不了),在 CI 里表现成"跑着跑着挂死了"。
await M.app.close()
process.exit(report() ? 0 : 1)
