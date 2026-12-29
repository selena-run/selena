// 前缀键(⌥M)与提示面板 —— 端到端。
//
// 上面两层测不到、只有真起一次应用才验得到的三件事:
//   ① 主进程那条 IPC 真的到得了渲染层(shared/leader.test 只跑纯函数,which-key.test 用的是假桥);
//   ② 面板**真的看得见** —— 类名对了但宽度是 0 的情况在本仓发生过(判据同 tabnum-probe:
//      getBoundingClientRect().width > 0 才算亮);
//   ③ 按下去**真的发生了那件事**(fireAction 住在 index.ts 里,它要 WebContents,单测碰不了)。
//
// ⚠️ 按键必须走 webContents.sendInputEvent —— CDP / Playwright 派发的按键不经过
// before-input-event,整台前缀状态机在那条路上根本不会被触发。
//
// 跑法:node e2e/whichkey-probe.mjs

import { execFileSync } from 'node:child_process'
import { launchApp, api, group, check, report, ok, eq, sleep } from './harness.mjs'
import { defaultSeed, gitProject } from './seeds.mjs'

group('前缀键 ⌥M 与快捷键提示面板')

/** 探针把停顿调短一点,免得每条用例都干等 400ms。 */
const DELAY = 150

// ⚠️ 用 gitProject() 而不是 projects():跳转那几条要验「⌥M j g 之后焦点落在**改动列表**里」,
// 而 projects() 造的目录**不是 git 仓库** —— 那时面板显示的是「这里不是 git 仓库」,压根没有
// 改动列表这个元素,断言会红在一个和跳转无关的原因上。gitProject 自带 40 个改动。
const P = gitProject()
// gitProject() 只有一条 main,而 main 就是当前分支 —— 分支菜单里唯一那行是 disabled 的,
// "↑↓ 能在分支之间走"就无从验起。多造两条,而且**在这儿造不改 seeds.mjs**:那份种子是
// 好几个探针共用的,加一条分支可能让别人数分支的断言变红。
// 名字带 zz- 前缀是为了让它们排在 main 后面(git branch 按字典序),这样"第一个可切的分支"
// 是确定的一个 —— 探针里最忌讳的就是判据依赖一个会变的顺序。
for (const b of ['zz-feature-a', 'zz-feature-b'])
  execFileSync('git', ['branch', b], { cwd: P.dir, stdio: 'pipe' })
// 每个标签都种一段**真的**对话:c 组那两条命令(复制这条回答 / 这条消息的分叉回退)作用在
// 消息上,空对话里它们无从判起。三个标签种同一份 —— W5 会关掉一个标签,谁最后是活跃的
// 不该影响后面几条。
//
// `rewindUuid` 不能省:没有它,问题气泡上那颗分叉/回退按钮压根不渲染(见 App 的
// UserTurnBubble),而 ⌥M c f 要点的就是它。
const LOG = [
  { id: 1, kind: 'user', text: '把首页那张图换掉', rewindUuid: 'u-1' },
  { id: 2, kind: 'assistant', text: '好的,我先看看现在用的是哪一张。' },
  { id: 3, kind: 'user', text: '换成 hero-v2.png', rewindUuid: 'u-2' },
  { id: 4, kind: 'assistant', text: '换好了 —— `public/img/hero-v2.png`。' }
]
const TABS = ['t1', 't2', 't3'].map((id, i) => ({
  id,
  title: `对话 ${i + 1}`,
  model: '',
  effort: 'medium',
  mode: 'manual',
  projectId: 'pG',
  sessionId: null,
  log: LOG.map((m) => ({ ...m }))
}))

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
  // ── 这里原本有一句 `localStorage.setItem('selena.gitUi', 'classic')`(2026-08-16 删)──
  // 它把 magit 摁回经典两栏面板,好让下面 j 组与 g 组那几条继续量 `.gitfile` 的选中行、
  // `.gitpanel__syncbtn` 的两步确认。那个逃生阀连同这一行一起没了(理由见 editor/index
  // 「Git 界面两套并存」:它唯一还在起作用的地方就是把**键盘**那条路一票否决掉)。
  //
  // 于是这几条按当初注释里写的「到那时要跟着搬」搬了:键盘来的 git 命令一律带
  // `{magit:true}`(App.tsx 的 onGitCommand),落点是 magit 的 transient
  // (magit/magit.tsx 的 ENTRY:commit/branch/push/pull/fetch 各一张菜单)。
  // 判据因此从经典面板的 DOM 换成 `.magit__transient[data-menu=…]` 与 `.mg-cur` 那一行。
  // 经典面板那套观感仍有人守着 —— git-panel-probe 走的是**鼠标**入口,那条路本来就不弹 magit。
}, DELAY)
await M.page.reload()
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(400)

const send = (ev) =>
  M.app.evaluate(({ BrowserWindow }, e) => {
    const w = BrowserWindow.getAllWindows()[0]
    w.webContents.sendInputEvent(e)
  }, ev)

/** ⌥M:按下再松开。松开那记走不走得到无所谓 —— 等待态只由 keyDown 驱动。 */
async function pressLeader() {
  // ⚠️ 这一记必须和 defaultKeybindings 里的 `leader` 对上(2026-08-15 起是 ⌥M = emacs 的
  //    `M-m`;此前 ⌘M,更早 ⌘K)。对不上的表现不是红一条,而是**整套 W 全红**:一记不认识
  //    的组合被原样放行,等待态压根没进过 —— 所以改默认前缀键时这儿是必须跟着改的第二处。
  //    ⚠️ keyCode 写 `m` 而不是 ⌥M 的合成字形 `µ`:sendInputEvent 不做字形合成,
  //    而渲染层的 keySignature 在 alt 下本来就从 `code` 取键名,两边都对得上。
  await send({ type: 'keyDown', keyCode: 'm', code: 'KeyM', modifiers: ['alt'] })
  await send({ type: 'keyUp', keyCode: 'm', code: 'KeyM', modifiers: ['alt'] })
}

/** 抬头里前缀键那一截。画法按平台走(formatSignature 认 window.api.platform),写死 ⌥M 在 Linux 上必红。 */
const hasLeaderCap = (head) => head.includes('⌥M') || head.includes('Alt+M')

/** 一记裸键(等待态里的后续键)。 */
async function pressBare(keyCode, code) {
  await send({ type: 'keyDown', keyCode, code, modifiers: [] })
  await send({ type: 'keyUp', keyCode, code, modifiers: [] })
}

/** 面板此刻**看得见**吗 —— 量的是盒子,不是类名。 */
const panel = () =>
  api(M.page, () => {
    const el = document.querySelector('.whichkey')
    if (!el) return { there: false }
    const r = el.getBoundingClientRect()
    // 2026-08-16:面板只剩一组(参考那四组撤了),行直接铺在 `.whichkey__cols` 里 ——
    // 原先那个 `.whichkey__group--live` 的容器连同组标题一起没了。
    const rows = [...document.querySelectorAll('.whichkey__cols .whichkey__row')]
    return {
      there: true,
      w: Math.round(r.width),
      h: Math.round(r.height),
      pointer: getComputedStyle(el).pointerEvents,
      head: document.querySelector('.whichkey__prefix')?.textContent ?? '',
      live: rows.length,
      // 这一层每一行:键帽 / 名字 / 是不是组
      items: rows.map((row) => ({
        cap: row.querySelector('.whichkey__cap')?.textContent ?? '',
        name: row.querySelector('.whichkey__name')?.textContent ?? '',
        group: row.classList.contains('is-group')
      })),
      // 底下那一句指路(`h b 全部键位表`)。它顶掉了原先的「还有 N 条被砍了」——
      // 面板不再砍任何东西,而全表挪去了 ⌥M h b。
      foot: document.querySelector('.whichkey__foot')?.textContent ?? ''
    }
  })

const tabCount = () => api(M.page, () => document.querySelectorAll('.pane--chat .tabbar .tab').length)

const echoNote = () => api(M.page, () => document.querySelector('.echobar__note')?.textContent ?? '')

/** 亮着的标签编号个数(坑① 的观测点,判据同 tabnum-probe)。 */
const litNumbers = () =>
  api(M.page, () =>
    [...document.querySelectorAll('.pane--chat .tabnum')].filter((n) => n.getBoundingClientRect().width > 0 && +getComputedStyle(n).opacity > 0.5).length
  )

/** 收拾干净:不管上一条用例把等待态留成什么样。 */
async function reset() {
  await send({ type: 'keyDown', keyCode: 'Escape', code: 'Escape', modifiers: [] })
  await sleep(120)
}

await check('W1', '按下 ⌥M 之后**先什么都不画** —— 那段停顿是真的,不是画完再藏', async () => {
  await pressLeader()
  await sleep(DELAY / 3)
  const p = await panel()
  ok(!p.there, `停顿没走完就画出来了(此时面板 ${JSON.stringify(p)})`)
  await reset()
})

await check('W2', '停顿走完,面板浮出来而且**看得见**', async () => {
  await pressLeader()
  await sleep(DELAY + 250)
  const p = await panel()
  ok(p.there, '面板没出现')
  ok(p.w > 0 && p.h > 0, `面板得有实际尺寸(实际 ${p.w}x${p.h})`)
  await reset()
})

await check('W3', '抬头写着 ⌥M,能按的那几条真的有东西', async () => {
  await pressLeader()
  await sleep(DELAY + 250)
  const p = await panel()
  ok(hasLeaderCap(p.head), `抬头该写着前缀键(实际「${p.head}」)`)
  ok(p.live > 0, `能按的那几条不该是空的(实际 ${p.live} 条)`)
  // ★ 2026-08-16 改判据:参考那四组撤了(见 shared/keybinds 的 buildLeaderView),
  //   顶层只画前缀树第一层。撤掉的**前提**是全表仍按得出来 —— 所以底下那一句必须在。
  ok(p.foot.includes('全部键位表'), `底下该有指向全表的那一句(实际「${p.foot}」)`)
  await reset()
})

// ── 多级前缀树:这一段是「⌥M 之后只能按一记」和「能一层层下沉」的分界线 ──────────────
await check('W3a', '★ 顶层列的是**组**,写成 +面板 而且和叶子分得开', async () => {
  await pressLeader()
  await sleep(DELAY + 250)
  const p = await panel()
  // ⚠️ 键帽是**小写** `w` —— 2026-08-15 起 leader 路径里的每一记走 formatLeaderStep 而不是
  //    formatSignature:`w` 画成 `w`、`shift+w` 才画成 `W`。两条不同的路径必须肉眼分得开。
  const w = p.items.find((i) => i.cap === 'w')
  ok(w, `顶层该有一个 w 键(实际:${p.items.map((i) => i.cap).join(' ')})`)
  eq(w.name, '+面板', 'w 那一行的名字')
  ok(w.group, 'w 那一行没标成组 —— 视觉上和叶子分不开')
  const leaf = p.items.find((i) => !i.group)
  ok(leaf, `同一层也该有叶子(实际:${JSON.stringify(p.items)})`)
  await reset()
})

await check('W3b', '★ 按下 w 下沉一层:面板换成面板组,抬头带出走过的路', async () => {
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('w', 'KeyW')
  await sleep(300)
  const p = await panel()
  ok(p.there, '下沉之后面板该还在(而不是执行了什么然后消失)')
  // 抬头 = 前缀键本身 + 走过的每一记。**两截画法不同**:`⌥M` 是个完整签名(走
  // formatSignature),`w` 是路径里的一记(走 formatLeaderStep,小写照原样)。
  ok(hasLeaderCap(p.head) && p.head.includes('w'), `抬头该写着走过的路(实际「${p.head}」)`)
  const caps = p.items.map((i) => i.cap)
  ok(
    ['t', 'b', 'l', 'r', 'm'].every((k) => caps.includes(k)),
    `面板组里该有 t/b/l/r/m(实际 ${caps.join(' ')})`
  )
  ok(!caps.includes('n'), `「新建对话」在对话标签组里,不该出现在面板组(实际 ${caps.join(' ')})`)
  await reset()
})

// ⌫ 与 Esc 是**两件事**:Esc 是「算了」,⌫ 是「按错了那一记」。这条量的是后者真的活着 ——
// 它整条路都在主进程(resolveLeaderKey 的分支 ②b → LeaderState.ascend),渲染层只画那句提示。
await check('W3b2', '★ 下沉之后按 ⌫:退回顶层,而不是整个取消', async () => {
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('w', 'KeyW')
  await sleep(300)
  const inner = await panel()
  ok(inner.there && inner.head.includes('w'), `前提:该已经在 w 那一层(实际「${inner.head}」)`)
  await pressBare('Backspace', 'Backspace')
  await sleep(300)
  const top = await panel()
  ok(top.there, '★ ⌫ 该退一层,不是把等待态整个撤掉')
  ok(!top.head.includes('w'), `抬头该回到顶层(实际「${top.head}」)`)
  // 顶层才有那句指路 —— 它在,就说明真的回到了顶层而不是停在某个空层上。
  ok(top.foot.includes('全部键位表'), `顶层那句指路该回来了(实际「${top.foot}」)`)
  // 再按一记 ⌫:退无可退 = 取消(僵在那儿等一记永远不来的键是最坏的一种"没反应")。
  await pressBare('Backspace', 'Backspace')
  await sleep(300)
  ok(!(await panel()).there, '★ 顶层再按 ⌫ 该整个退出')
  await reset()
})

await check('W3c', '★ ⌥M w t:两层走到底,工具条真的收放了', async () => {
  const before = await api(M.page, () => document.querySelectorAll('.projbar').length > 0)
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('w', 'KeyW')
  await sleep(250)
  await pressBare('t', 'KeyT')
  await sleep(450)
  const after = await api(M.page, () => document.querySelectorAll('.projbar').length > 0)
  ok(before !== after, `⌥M w t 该收放项目工具条(前 ${before} → 后 ${after})`)
  ok(!(await panel()).there, '执行之后面板该消失')
  // 复原,免得影响后面的用例
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('w', 'KeyW')
  await sleep(250)
  await pressBare('t', 'KeyT')
  await sleep(450)
})

await check('W3d', '★ 组里按了不存在的键:整个退出(不是退一层),底栏说清是哪一串没绑', async () => {
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('w', 'KeyW')
  await sleep(250)
  ok((await panel()).there, '前提:已经下沉到面板组')
  await pressBare('y', 'KeyY') // 面板组里没人用的字母;`z` 是「面板铺满」
  await sleep(300)
  ok(!(await panel()).there, '不认识的键该让整个等待态结束')
  const note = await echoNote()
  ok(/M w y 没有绑定$/.test(note), `底栏该写出整串(实际「${note}」)`)
})

// 裸字母漏不漏看 W8;这条量的是带 ⌃ 的 —— 它在输入框里本来就有事做(剪到行尾),漏过去
// 是**真的动字**,不是多打一个字母。
await check('W3e', '★ 没绑的 ⌃ 组合也吞掉 + 回显,不漏给底下的输入框', async () => {
  const box = M.page.locator('.composer__box textarea').first()
  await box.fill('这一行不许少')
  await box.press('Home')
  await pressLeader()
  await sleep(DELAY + 250)
  await send({ type: 'keyDown', keyCode: 'k', code: 'KeyK', modifiers: ['control'] })
  await send({ type: 'keyUp', keyCode: 'k', code: 'KeyK', modifiers: ['control'] })
  await sleep(300)
  ok(!(await panel()).there, '等待态该结束')
  const note = await echoNote()
  ok(/M (⌃|Ctrl\+)K 没有绑定$/.test(note), `底栏该写出整串(实际「${note}」)`)
  eq(await box.inputValue(), '这一行不许少', '⌃K 漏过去了')
  await box.fill('')
})

// 掉了这条,底部横条会吃掉输入框的点击 —— 一个用户报出来只会说「输入框点不着了」的 bug。
await check('W4', '★ 面板不吃鼠标(pointer-events: none)', async () => {
  await pressLeader()
  await sleep(DELAY + 250)
  const p = await panel()
  eq(p.pointer, 'none', '面板的 pointer-events')
  await reset()
})

// fireAction 里 viaLeader 那条分支:前缀键下的数字**必须吞掉**(它没有修饰键,不吞就打进
// 输入框)。直接键 ⌘1 那条恰恰相反 —— 它不能吞,否则标签编号熄不掉(N14)。两条纪律写在同一个
// 函数里、方向相反,所以两边都得有闸:这条管前缀键,tabnum-probe 管直接键。
//
// ⚠️ 排在 W5 之前:W5 会关掉一个标签,那之后只剩 2 个,按 3 会被 clamp 到最后一个,这条就
// 验不出「切到第 3 个」了。
await check('W5a', '★ ⌥M t 3:切到第 3 个对话,而且 3 没打进输入框', async () => {
  await api(M.page, () => {
    const el = document.querySelector('.composer textarea, textarea')
    if (el) el.value = ''
  })
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('t', 'KeyT')
  await sleep(250)
  await pressBare('3', 'Digit3')
  await sleep(400)
  const st = await api(M.page, () => {
    const active = document.querySelector('.pane--chat .tabbar .tab.is-active')
    const el = document.querySelector('.composer textarea, textarea')
    return { title: active ? active.textContent.trim() : '', typed: el ? el.value : '' }
  })
  ok(st.title.includes('3'), `该切到第 3 个对话(实际当前标签「${st.title}」)`)
  eq(st.typed, '', '输入框里不该多出一个 3')
  ok(!(await panel()).there, '执行之后面板该消失')
})

await check('W5', '⌥M t w:标签**真的关了**,面板同时消失', async () => {
  const before = await tabCount()
  ok(before >= 2, `前提:得有多个标签(实际 ${before})`)
  await pressLeader()
  await sleep(DELAY + 250)
  ok((await panel()).there, '前提:面板已经出来了')
  await pressBare('t', 'KeyT')
  await sleep(250)
  await pressBare('w', 'KeyW')
  await sleep(400)
  eq(await tabCount(), before - 1, '按完 t w 之后的标签数')
  ok(!(await panel()).there, '执行之后面板该消失')
})

// ── 跳转组:「切出来了」和「焦点真的进去了」是两件事 ────────────────────────────
// 这一段判据一律用 **document.activeElement**,不用类名 —— 面板切出来但焦点没进去,正是
// 这一族要治的病,而那种情况下类名断言全是绿的。
await check('W11', '★ ⌥M j g:Git 状态页(magit)切出来,而且**焦点真的落在里面**', async () => {
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('j', 'KeyJ')
  await sleep(250)
  await pressBare('g', 'KeyG')
  await sleep(900) // 开面板 → 挂载编辑器 → 切 git 模式 → focusRegion 重试,给足时间
  const st = await api(M.page, () => ({
    there: !!document.querySelector('[data-focus-region="magit"]'),
    focused: document.activeElement?.getAttribute?.('data-focus-region') ?? null,
    tag: document.activeElement?.tagName ?? ''
  }))
  ok(st.there, 'Git 状态页没被切出来')
  eq(st.focused, 'magit', `焦点该落在 Git 状态页里(实际停在 <${st.tag}>)`)
})

await check('W12', '★ 跳进去之后 ↓ 能换光标行(命令能触发,但光标不动 = 白做)', async () => {
  // 键盘进来的落点是 magit(见文件头那段),所以量的是 section 树的光标行,不是 `.gitfile`
  // 的选中行。
  const rowsOf = () =>
    api(M.page, () => ({
      cur: document.querySelector('.mg-cur')?.closest('.mg-row').dataset.row ?? null,
      sids: [...document.querySelectorAll('.mg-row')].map((r) => r.dataset.row)
    }))
  const before = await rowsOf()
  ok(before.sids.length >= 2, `前提:magit 里该有至少两行(实际 ${before.sids.length})`)
  // ⚠️ 这一记**刻意走 CDP**(page.keyboard),不走 sendInputEvent。
  //
  // 别的按键必须走 sendInputEvent 是因为它们要经过主进程的 before-input-event(CDP 的按键
  // 不经那儿);而 ↓ 在这里是一记**纯 DOM 事件** —— 它落在已经拿到焦点的那块 buffer 上,
  // 由 React 的 onKeyDown 接住,主进程全程不参与。CDP 直接派发给焦点元素,更贴近真实情形。
  // (顺带:Electron sendInputEvent 的 keyCode 用的是 Accelerator 名 'Down',不是 'ArrowDown'。)
  await M.page.keyboard.press('ArrowDown')
  await sleep(300)
  const after = await rowsOf()
  ok(after.cur, '按了 ↓ 之后该有一行是光标行')
  ok(after.cur !== before.cur, `↓ 该换一行(前 ${before.cur} → 后 ${after.cur})`)
  // 走的是**下一行**,不是跳回段首 —— 序号在这一句里是安全的(中间没有折叠动作)。
  eq(
    after.sids.indexOf(after.cur),
    before.sids.indexOf(before.cur) + 1,
    '该走到紧挨着的下一行'
  )
})

// 2026-12-18 从 j k 搬出,12-19 定在 a j(待办组 a:a a 记待办、a j 跳到待办)。
await check('W13', '⌥M a j:跳到待办,焦点也要进去', async () => {
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('a', 'KeyA')
  await sleep(250)
  await pressBare('j', 'KeyJ')
  await sleep(900)
  // 焦点落在待办里具体的一行上,不是那块区域的外框 —— 往上找。
  const focused = await api(M.page, () => document.activeElement?.closest?.('[data-focus-region]')?.getAttribute('data-focus-region') ?? null)
  eq(focused, 'tasks', '焦点该落在待办区域')
})

// ── 代码库组:命令要跨**两跳**才到得了 magit ─────────────────────────────────
// App(收 IPC、`openGitFor` 里被 `openMagitFor` 截走、setMagitFor)→ MagitOverlay(挂载、
// 读回仓库状态、消费 pending 槽、开菜单 + 抢焦点)。
// ★★ 2026-08-17 这段少了一跳:magit 那一层从 EditorPane 里提到了 App 根
//    (editor/magit-overlay.tsx),原先中间那一跳(EditorPane 切左列到 git、EditorPane 自己
//    那个 pending 槽)连同它的注释一起没了。用户报的毛病是「⌥M g s 若右侧面板没打开,会
//    先打开右侧面板」—— 那一跳正是副作用的来源。现在只剩 App 上一对 ref
//    (magitCmdRef / magitPendingCmdRef)。
// 「⌥M g c 什么都没发生」仍然是那个槽漏掉时的样子,所以 W15 照旧从**magit 没挂载**起跳。
await check('W14', '★ ⌥M g:代码库组列出七条命令(面板画的和树上是同一份)', async () => {
  await reset()
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('g', 'KeyG')
  await sleep(300)
  const p = await panel()
  ok(p.there, '⌥M g 之后面板该还在 —— g 是组,不是叶子')
  const caps = p.items.map((i) => i.cap)
  for (const c of ['s', 'S', 'c', 'p', 'l', 'f', 'b'])
    ok(caps.includes(c), `代码库组缺了 ${c}(实际 ${caps.join(' ')})`)
  await reset()
})

/** transient 浮层此刻的样子(没开时 menu 是 null)。 */
const transient = () =>
  api(M.page, () => {
    const t = document.querySelector('.magit__transient')
    return {
      menu: t?.getAttribute('data-menu') ?? null,
      rows: t ? t.querySelectorAll('.mg-item').length : 0,
      cls: document.activeElement?.className ?? '',
      tag: document.activeElement?.tagName ?? ''
    }
  })

await check('W15', '★ ⌥M g c:magit 没挂载也走得通(两跳 + App 那个 pending 槽),落点是提交菜单', async () => {
  // 先按 `q` 把那块 buffer 埋掉(emacs 的 magit-mode-bury-buffer)—— 它因此**卸载**,这一记
  // 命令必须自己把它请回来。这正是 pending 槽存在的理由:命令到达时,收命令的那个组件还不存在。
  //
  // ★★ 2026-08-17 换过做法。原先这儿是「把左列切回『文件』」—— 那时 magit 长在 EditorPane
  //    里、跟着左列的档位一起卸载。现在它是 App 根上独立的一层,**左列切成什么都跟它无关**
  //    (那个"切走 git 档就收掉"的 effect 已经删了,理由在 editor/index.tsx 那段长注释里),
  //    所以那一记点击不再能造出"没挂载"的前提。改用 `q`:它是这一层唯一的退出口,而且顺手
  //    把 `onQuit → setMagitFor(null)` 那条链也验了。
  //
  // ⚠️ 按 `q` 之前得先**把焦点点回那块 buffer**。W14 最后那记 Esc 之后焦点已经不在 magit 上
  //    了(前缀键是主进程路由的,不经过 DOM 焦点),而 `q` 是 buffer 自己 onKeyDown 上的裸键 ——
  //    焦点不在,这一记就打进了别处,magit 稳稳地留在 DOM 里(2026-08-17 实测:少了这一下,
  //    下面那条前提就是不成立)。点一行是最贴近真实的做法(rootRef 会拿到焦点)。
  await M.page.locator('.mg-row').first().click()
  await sleep(150)
  await M.page.keyboard.press('q')
  await sleep(400)
  const gone = await api(M.page, () => !document.querySelector('.magit'))
  ok(gone, '前提:magit 此刻不该在 DOM 里(刚按 q 埋掉了)')
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('g', 'KeyG')
  await sleep(250)
  await pressBare('c', 'KeyC')
  // setMagitFor → 懒加载那个 chunk → 挂载 magit → 读回仓库状态 → 开菜单 + 抢焦点。
  // 最后那一段是异步 IPC(git status),给足时间。(右侧面板**一个字都不碰**,那是这次搬家的目的。)
  await sleep(1400)
  const st = await transient()
  eq(st.menu, 'magit-commit', `⌥M g c 该摆出提交的 transient(实际菜单 ${st.menu})`)
  ok(st.rows >= 1, `菜单该有内容(实际 ${st.rows} 行)`)
  // ★ 焦点必须被抢回那块 buffer:这条路进来时焦点在别处(前缀键是主进程路由的),
  //   不抢的话菜单画出来了、而下一个字母打进了别的框。
  ok(
    st.cls.includes('magit'),
    `焦点该落回 magit buffer(实际 <${st.tag} class="${st.cls}">)`
  )
})

await check('W16', '★ ⌥M g p:推送**先摆菜单**(magit 的两段式),不会一按就推出去', async () => {
  await reset() // 上一条留下的提交菜单由这记 Esc 收走
  const before = await transient()
  eq(before.menu, null, `前提:此刻不该有菜单开着(实际 ${before.menu})`)
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('g', 'KeyG')
  await sleep(250)
  await pressBare('p', 'KeyP')
  await sleep(600)
  const after = await transient()
  // ★ 这条守的东西一个字没变,变的只是它长什么样:经典面板下是那颗按钮的两步确认,
  //   magit 下是 transient —— **摆出菜单本身就意味着还没推**,真推要再按菜单里那记键。
  eq(after.menu, 'magit-push', '⌥M g p 该摆出推送的 transient(而不是直接推,也不是什么都没发生)')
  ok(after.rows >= 1, `菜单该有内容(实际 ${after.rows} 行)`)
  // ★ 焦点必须跟过去 —— 否则"第二下"打不进菜单,而是落进别的框。
  ok(
    after.cls.includes('magit'),
    `焦点该落回 magit buffer,下一记键才是菜单的键(实际 <${after.tag} class="${after.cls}">)`
  )
})

await check('W27', '★ ⌥M g b:分支菜单摆出来,而且**下一记键真的进得去**', async () => {
  await reset()
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('g', 'KeyG')
  await sleep(250)
  await pressBare('b', 'KeyB')
  await sleep(800)
  const st = await transient()
  eq(st.menu, 'magit-branch', `⌥M g b 该摆出分支的 transient(实际菜单 ${st.menu})`)
  ok(st.rows >= 2, `分支菜单该有几条(实际 ${st.rows} 行)`)

  // ★ 「焦点落进去了」和「键真的走菜单那条路」是两件事,而后者才是这条用例的价值:
  //    经典面板那版用 ↑↓ 换行来证明它,magit 的 transient 不是列表(按字母选),换一个
  //    零副作用的证据 —— 按一记这张菜单**不认识**的键。
  //
  //    菜单必须把它**吞掉且自己不关**:不吞的话它落回 buffer 的裸键,而那边的字母是真会
  //    动仓库的(magit 里 `k` 就是丢弃)。选 `9` 是因为 magit 的裸键里 `1..4` 有意义
  //    (折叠层级),`9` 两边都不认 —— 万一漏下去也只是什么都不发生。
  await M.page.keyboard.press('9')
  await sleep(250)
  const still = await transient()
  eq(still.menu, 'magit-branch', '不认识的键该被吞掉,菜单不许关(关了说明这一记漏回了 buffer)')

  // 收摊:Esc 关掉菜单,再退出 git 模式 —— 后面那一族(模型/用心程度)量的是**聊天区**的
  // 下拉,magit 是抢焦点的(每次开菜单都 rootRef.focus()),留着它会把那些用例一起带红。
  await M.page.keyboard.press('Escape')
  await sleep(200)
  await M.page.keyboard.press('q') // magit 的退出键:回文件树
  await sleep(400)
  const left = await api(M.page, () => !document.querySelector('.magit'))
  ok(left, 'q 该退出 git 模式(留着 magit 会把后面几条的焦点断言全带红)')
  await reset()
  await sleep(200)
})

// ╔═══════════════════════════════════════════════════════════════════════════════════════╗
// ║ 📌 模型/用心程度/工作方式这一族 **8 条** 的事故记录 —— 别把这段删了,它是这些用例存在   ║
// ║    的理由:W17 W18 W29(下面这一段) + W28 W25 W26 W30 W31(消息组之后那一段)。          ║
// ║                                                                                       ║
// ║ 2026-08-17 → 08-21 这 8 条被**整段注释掉**过,因为它们在 HEAD 上就是红的(基线 28/36),  ║
// ║ 而当时判成的症状是「菜单摆出来了,焦点没跟进去」—— 那个判断**看错了一半**:             ║
// ║   `st.open` 为真,是因为 `document.querySelector('.picker__menu--model')` 抓到的是      ║
// ║   **另一个标签**那份藏起来的输入区里的菜单(输入区每个会话一份,不活跃的 display:none)。║
// ║   W30 说的「locator 能 resolve、只是 not visible」正是同一件事的另一种说法。           ║
// ║ 真正的根因在产品代码:`runUiCommand` 用裸 querySelector 找 `[data-cmd="model"]`,       ║
// ║ 拿到的是 DOM 里第一份 —— 合成 click 照样把那份**藏着的**下拉打开,而 focus() 落在       ║
// ║ display:none 的元素上什么都不做。用户那边的表现是「⌥M m m 时好时坏」。                 ║
// ║ 08-21 修法:Composer 根节点挂 `data-active`,三条命令的选择器全部收进                   ║
// ║ `.pane__footer[data-active="true"]`(见 App.tsx 的 ACTIVE_COMPOSER)。                  ║
// ║                                                                                       ║
// ║ ⚠️ 留给后来人的两条:                                                                  ║
// ║  ① 这一族的失效方式是**截图上一切正常**,只有 activeElement 会说实话 —— 所以每条都要   ║
// ║     同时断言"菜单在不在"和"焦点是不是它里面的",少一条就抓不到这个 bug。               ║
// ║  ② 这些用例跑在**切换过标签之后**(W4/W5 动过 t n / t w / t l / t h),活跃标签因此不是  ║
// ║     最左那个 —— 这正是它们当初能抓到这个 bug 的原因。别去"整理"成一开始就复位。        ║
// ╚═══════════════════════════════════════════════════════════════════════════════════════╝
// ── 模型组:命令 = 点界面上那颗真实按钮 + 把焦点送进它打开的东西 ──────────────────
// 这一族的失效方式很特别:按钮点了(下拉真的开了)、焦点却没跟过去 —— 那时用键盘选不中
// 任何一项,而截图上一切正常。所以两条判据都要:菜单在不在,以及 activeElement 是不是它里面的。
await check('W17', '★ ⌥M m m:模型单子摆出来,而且焦点落在**当前那个模型**上', async () => {
  await reset()
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('m', 'KeyM')
  await sleep(250)
  await pressBare('m', 'KeyM')
  await sleep(700)
  const st = await api(M.page, () => {
    const menu = document.querySelector('.picker__menu--model')
    return {
      open: !!menu,
      inside: !!(menu && document.activeElement && menu.contains(document.activeElement)),
      active: document.activeElement?.className ?? ''
    }
  })
  ok(st.open, '模型单子没摆出来')
  ok(st.inside, `焦点该落在单子里(实际 class="${st.active}")`)
  ok(st.active.includes('is-active'), `焦点该落在当前那个模型上(实际 class="${st.active}")`)
  await reset()
  await sleep(200)
})

await check('W18', '⌥M m e:同一颗下拉,但焦点落到用心程度轨道的当前档', async () => {
  // 上一条按了 Esc,下拉可能还开着 —— 点一下别处收干净,免得这条的"打开"其实是"关闭"。
  await api(M.page, () => document.querySelector('.chat__log')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
  await api(M.page, () => document.body.click())
  await sleep(250)
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('m', 'KeyM')
  await sleep(250)
  await pressBare('e', 'KeyE')
  await sleep(700)
  const cls = await api(M.page, () => document.activeElement?.className ?? '')
  ok(cls.includes('effort__dot') && cls.includes('is-current'), `焦点该落在用心程度的当前档上(实际 "${cls}")`)
  await api(M.page, () => document.body.click())
  await sleep(200)
})

// 用户 2026-08-11 的第二次报障:两组之间**有去无回**(轨道 ⌃P 出得去,列表 ⌃N 进不来)。
// jsdom 那份验的是规则本身;这条验的是真界面上的一来一回 —— 而且要盯住"回来时档位没被改掉"。
// 后者只有在真会话里才成立:当前档来自这条对话的状态,假 DOM 里没有"当前"这回事。
await check('W29', '★ 模型单子 ⇄ 用心程度:⌃N/⌃P 两个方向都通,而且来回一趟不改档位', async () => {
  await reset()
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('m', 'KeyM')
  await sleep(250)
  await pressBare('m', 'KeyM')
  await sleep(700)
  const before = await api(M.page, () => {
    const dots = [...document.querySelectorAll('.modes__effort .effort__dot')]
    const opts = [...document.querySelectorAll('.picker__menu--model .picker__opt')]
    return { effort: dots.findIndex((d) => d.classList.contains('is-current')), n: opts.length }
  })
  ok(before.n >= 1 && before.effort >= 0, `前提:模型单子和档位轨都该在(实际 ${JSON.stringify(before)})`)
  // ⌃N 一路按到底 —— 走到列表尽头之后该**顺势进轨道**,而不是夹在最后一项上。
  // 进了轨道就停手:轨道下面还有工作方式、狂飙模式,多按一记就走过去了。
  for (let i = 0; i < before.n + 2; i++) {
    await M.page.keyboard.press('Control+n')
    await sleep(80)
    if (await api(M.page, () => !!document.activeElement?.closest?.('.modes__effort'))) break
  }
  const inTrack = await api(M.page, () => {
    const dots = [...document.querySelectorAll('.modes__effort .effort__dot')]
    return { at: dots.indexOf(document.activeElement), cur: dots.findIndex((d) => d.classList.contains('is-current')) }
  })
  ok(inTrack.at >= 0, '⌃N 按到底之后该走进用心程度那条轨(这就是"进不来"那一半)')
  eq(inTrack.at, inTrack.cur, '★ 走进来该落在**当前档**上 —— 落在边上时下一记 ⌃F 会偷偷改档位')
  eq(inTrack.cur, before.effort, '只是走过去看看,档位不该变')
  // 再 ⌃P 出去:这一半原本就是通的,一起验是为了锁住"对称"这件事本身。
  await M.page.keyboard.press('Control+p')
  await sleep(250)
  const back = await api(M.page, () => {
    const opts = [...document.querySelectorAll('.picker__menu--model .picker__opt')]
    const dots = [...document.querySelectorAll('.modes__effort .effort__dot')]
    return { at: opts.indexOf(document.activeElement), cur: dots.findIndex((d) => d.classList.contains('is-current')) }
  })
  ok(back.at >= 0, '⌃P 该走回模型单子里')
  eq(back.cur, before.effort, '来回一趟,档位仍然是原来那一档')
  await reset()
  await sleep(200)
})

// ── 消息组:先要有光标 ───────────────────────────────────────────────────────────
// c 组那两条作用在"光标所在那条消息"上,而光标就是焦点。没有这一步,它们只能永远作用在
// 最后一条 —— 那样的话"消息级操作"这个名字就是假的。
// ⚠️ 光标的单位是 **`.chat__row`(一个气泡的最外层盒子)**,2026-08-12 用户拍板从「一整轮」
// (`.chat__section`)改过来的。这条探针守着两头,两头都是真栽过的:
//   ① 不许退回 `.msg--user, .msg--assistant` —— 那只框得住气泡**里面**正文那一层,
//      表现就是用户 2026-08-11 报的「选中的内容只是第一部分」(下面 L2 那条断言就是它的闸)。
//   ② 不许退回 `.chat__section` —— 那是一整轮十几块一起框住(L1 那条断言按"一格里不该再有
//      第二格"判,整轮当场变红)。
await check('W19', '★ ⌥M j c 之后 ↑ 能在**一个气泡一个气泡**之间走(光标就是焦点)', async () => {
  await reset()
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('j', 'KeyJ')
  await sleep(250)
  await pressBare('c', 'KeyC')
  await sleep(700)
  const seen = await api(M.page, () => {
    const log = document.querySelector('.chat__log[data-focus-region="chat"]')
    return {
      rows: log?.querySelectorAll('.chat__row').length ?? 0,
      turns: log?.querySelectorAll('.chat__section').length ?? 0
    }
  })
  ok(seen.turns >= 2, `前提:这条会话该有几轮(实际 ${seen.turns})`)
  // ★ 格子数必须**多于**轮数 —— 种子里每一轮都有问有答,所以按气泡切一定比按轮切格子多。
  //   这一条单独把"单位退回整轮"钉死:那时两个数相等。
  ok(
    seen.rows > seen.turns,
    `气泡格子(${seen.rows})该多于轮数(${seen.turns})—— 一样多 = 单位退回"一整轮"了`
  )
  // ↑ 是一记纯 DOM 事件(落在已经拿到焦点的 .chat__log 上,主进程不参与),所以走 CDP ——
  // 同 W12 那条的理由。
  await M.page.keyboard.press('ArrowUp')
  await sleep(300)
  const first = await api(M.page, () => document.activeElement?.className ?? '')
  ok(/chat__row/.test(first), `↑ 之后焦点该落在一个气泡上(实际 "${first}")`)
  // 再按一记:光标要**真的往上走一格**,不是停在原地(停在原地时上一条断言照样绿)。
  await M.page.keyboard.press('ArrowUp')
  await sleep(250)
  const moved = await api(M.page, () => {
    const rows2 = [...document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')]
    return rows2.indexOf(document.activeElement)
  })
  ok(
    moved >= 0 && moved === seen.rows - 2,
    `两记 ↑ 该正好走两格(该停在第 ${seen.rows - 2} 格,实际第 ${moved} 格,共 ${seen.rows} 格)`
  )
  // ★ L1:一格里**不该再套着另一格** —— 套着就说明单位是整轮(轮里每块各是一格)。
  const nested = await api(M.page, () => document.activeElement?.querySelectorAll('.chat__row').length ?? -1)
  eq(nested, 0, '光标这一格里还套着别的格子 —— 单位退回"一整轮"了')
  // ★ L2:框住的是气泡的**最外层盒子**,不是正文那一层。合法形状只有两种:提问气泡自己
  //   (`.msg--user`),或者她那边一整块 `.tl`(含时间线节点 + 里面那颗 .msg)。
  //   退回 `.msg--assistant` 当选择器时两种都不匹配 —— 那正是「只选中第一部分」那次的形状。
  const shape = await api(M.page, () => {
    const a = document.activeElement
    if (!a) return 'none'
    if (a.matches('.msg--user')) return 'question'
    if (a.matches('.tl') && a.querySelector('.tl__node') && a.querySelector('.msg')) return 'block'
    return `other:${a.className}`
  })
  ok(shape === 'question' || shape === 'block', `光标该框在气泡最外层,实际是「${shape}」`)
})

await check('W20', '★ ⌥M c c:复制**光标所在**那条回答(走它自己那颗按钮,拿到的是原始 markdown)', async () => {
  // 承接 W19:光标此刻停在倒数第二格。往下挪一格,落到最后一格(= 最后那条回答)上。
  await M.page.keyboard.press('ArrowDown')
  await sleep(250)
  const on = await api(M.page, () => {
    const rows2 = [...document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')]
    return rows2.indexOf(document.activeElement) === rows2.length - 1
  })
  ok(on, '前提:光标该停在最后一格气泡上')
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('c', 'KeyC')
  await sleep(250)
  await pressBare('c', 'KeyC')
  await sleep(500)
  // 判据是那颗按钮**自己**的成功态(复制完图标换成对勾、title 变「已复制」)——
  // 读剪贴板要权限,而且读到的内容也证明不了"是这一条"。
  const copied = await api(M.page, () => {
    const rows2 = [...document.querySelectorAll('.chat__log[data-focus-region="chat"] .msg--assistant')]
    return rows2.map((r) => !!r.querySelector('.msg__copy.is-copied'))
  })
  ok(copied.some(Boolean), '没有任何一条回答的复制按钮进入已复制态')
  eq(copied.filter(Boolean).length, 1, '只该有一条被复制')
  ok(copied[copied.length - 1], `复制的该是光标所在那条(最后一条),实际 ${JSON.stringify(copied)}`)
})

await check('W21', '★ ⌥M c f:摆出这条消息的分叉/回退菜单(不直接执行 —— 回退会动项目文件)', async () => {
  await reset()
  // 把光标挪到最后一轮的**提问气泡**上 —— 分叉/回退那颗按钮就长在它身上。
  // ⚠️ 不能再 focus 那层 `.chat__section`:2026-08-12 起它没有 tabIndex 了(光标单位是气泡),
  //    focus() 会静默失效,焦点留在 body 上 —— 那时 pickAtCursor 走的是"没有光标"那条路,
  //    这条探针就在验一个它没打算验的场景。
  await api(M.page, () => {
    const last = [...document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__section')].pop()
    last?.querySelector('.msg--user')?.focus()
  })
  await sleep(200)
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('c', 'KeyC')
  await sleep(250)
  await pressBare('f', 'KeyF')
  await sleep(700)
  const st = await api(M.page, () => {
    const menu = document.querySelector('.rewind__menu')
    return {
      open: !!menu,
      items: menu ? menu.querySelectorAll('.rewind__item').length : 0,
      inside: !!(menu && document.activeElement && menu.contains(document.activeElement))
    }
  })
  ok(st.open, '分叉/回退菜单没摆出来')
  eq(st.items, 3, '菜单里该有三项(分叉 / 回退代码 / 分叉并回退)')
  ok(st.inside, '焦点该落进菜单里 —— 否则键盘选不中任何一项')
  // ★ 焦点"在里面"还不够:方向键得能走。用户 2026-08-11 报的「没把焦点给至分叉菜单」,
  // 实际情况是焦点送到了、但既没有可见的框、按 ↓ 也不动 —— 那两件事合起来就读作"没给"。
  await M.page.keyboard.press('ArrowDown')
  await sleep(200)
  const at = await api(M.page, () => {
    const items = [...document.querySelectorAll('.rewind__menu .rewind__item')]
    return items.indexOf(document.activeElement)
  })
  eq(at, 1, '↓ 该把焦点挪到菜单第二项')
  await reset()
  await sleep(200)
})

// W28 W25 W26 W30 W31 —— 和上面那三条同一族、同一个根因(2026-08-21 一起修好放出来的,
// 事故记录在文件上半部分那个方框里)。
await check('W28', '⌥M m p:工作方式那一行摆出来,焦点落在当前那一档,→ 能换', async () => {
  await reset()
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('m', 'KeyM')
  await sleep(250)
  await pressBare('p', 'KeyP')
  await sleep(700)
  const st = await api(M.page, () => {
    const opts = [...document.querySelectorAll('.modeseg .modeseg__b')]
    return {
      open: !!document.querySelector('.modeseg'),
      n: opts.length,
      at: opts.indexOf(document.activeElement),
      active: opts.findIndex((o) => o.classList.contains('is-active'))
    }
  })
  ok(st.open, '工作方式那一行没摆出来')
  ok(st.n >= 2, `前提:该有几种工作方式(实际 ${st.n})`)
  eq(st.at, st.active, '焦点该落在**当前**这一档上,而不是头一档上')
  await M.page.keyboard.press('ArrowRight')
  await sleep(250)
  const moved = await api(M.page, () => {
    const opts = [...document.querySelectorAll('.modeseg .modeseg__b')]
    return opts.indexOf(document.activeElement)
  })
  ok(moved >= 0 && moved !== st.at, `→ 该换一档(原来第 ${st.at} 档,现在第 ${moved} 档)`)
  await reset()
  await sleep(200)
})

await check('W25', '★ 菜单开着时 Tab 被锁在里面 —— 不许把焦点送出窗口', async () => {
  await reset()
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('m', 'KeyM')
  await sleep(250)
  await pressBare('m', 'KeyM')
  await sleep(700)
  const n = await api(M.page, () => document.querySelectorAll('.picker__menu--model .picker__opt').length)
  ok(n > 0, `前提:模型单子该有几项(实际 ${n})`)
  // 按到超过一整圈:没有陷阱的话早就走出这块弹层了(Electron 里下一站就是窗口外)。
  for (let i = 0; i < n + 3; i++) {
    await M.page.keyboard.press('Tab')
    await sleep(60)
  }
  const still = await api(M.page, () => {
    const picker = document.querySelector('.picker__menu--model')?.closest('.picker')
    return !!(picker && document.activeElement && picker.contains(document.activeElement))
  })
  ok(still, `连按 ${n + 3} 记 Tab 之后焦点跑出弹层了 —— 焦点陷阱没生效`)
  await reset()
  await sleep(200)
})

// 用心程度和模型选择**同一套**:⌃F/⌃B 只挪焦点,回车才换档(用户 2026-08-11 要求 ——
// 两组长在同一张面板上,一组"挪就改"、另一组要按回车,手记不住这种区别)。
// 这条用例的形状就是那个语义:挪完先断言**没变**,再回车,再断言变了。
// 尾巴上还压着第二条规矩:**回车不收摊** —— 选完还能接着改,出口只有 Esc,而 Esc 必须
// 把焦点还给触发按钮(面板一关那颗 dot 就没了,不还就掉回 body = 键盘断线)。
await check('W26', '★ ⌥M m e 之后 ⌃F 只挪焦点,回车才真的换档(且面板不关)', async () => {
  await reset()
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('m', 'KeyM')
  await sleep(250)
  await pressBare('e', 'KeyE')
  await sleep(700)
  const before = await api(M.page, () => {
    const dots = [...document.querySelectorAll('.modes__effort .effort__dot')]
    return { at: dots.findIndex((d) => d.classList.contains('is-current')), n: dots.length }
  })
  ok(before.n > 1, `前提:轨道该有几档(实际 ${before.n})`)
  ok(before.at >= 0, '前提:该有一档是当前档')
  // 往低了走一格 —— 往高了走可能已经在顶上(Ultracode),那样断言会假阴。
  const dir = before.at > 0 ? 'Control+b' : 'Control+f'
  const want = before.at > 0 ? before.at - 1 : before.at + 1
  await M.page.keyboard.press(dir)
  await sleep(400)
  const moved = await api(M.page, () => {
    const dots = [...document.querySelectorAll('.modes__effort .effort__dot')]
    return {
      cur: dots.findIndex((d) => d.classList.contains('is-current')),
      focused: dots.indexOf(document.activeElement)
    }
  })
  eq(moved.focused, want, `${dir} 该把焦点挪一格(原来第 ${before.at} 档)`)
  eq(moved.cur, before.at, '★ 挪一格**不该**换档 —— 生效只认回车')
  await M.page.keyboard.press('Enter')
  await sleep(500)
  const done = await api(M.page, () => {
    const dots = [...document.querySelectorAll('.modes__effort .effort__dot')]
    return {
      open: !!document.querySelector('.picker__menu--model'),
      cur: dots.findIndex((d) => d.classList.contains('is-current')),
      focused: dots.indexOf(document.activeElement)
    }
  })
  eq(done.cur, want, '回车该让焦点停的那一格真的生效')
  ok(done.open, '★ 回车之后面板该**还开着** —— 出口只有 Esc(用户 2026-08-11 定的)')
  eq(done.focused, want, '回车不该把焦点弄丢 —— 用户还要接着改下一档')
  // ★ Esc 才是出口,而且焦点必须还给触发按钮。面板一关,刚才那颗 dot 就被卸载,不还的话
  // 焦点掉回 body —— 键盘从此无处可去,而这正是这几轮一直在修的那类死胡同。
  await M.page.keyboard.press('Escape')
  await sleep(400)
  const gone = await api(M.page, () => ({
    open: !!document.querySelector('.picker__menu--model'),
    onBtn: !!document.activeElement?.closest?.('[data-cmd="model"]')
  }))
  ok(!gone.open, '★ Esc 该关掉面板')
  ok(gone.onBtn, '焦点该还给模型那颗按钮,而不是掉回 body')
  // 再开一次,确认档位真的落在了刚才那一格(而不是"关了但没改")。
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('m', 'KeyM')
  await sleep(250)
  await pressBare('e', 'KeyE')
  await sleep(700)
  const after = await api(M.page, () => {
    const dots = [...document.querySelectorAll('.modes__effort .effort__dot')]
    return dots.findIndex((d) => d.classList.contains('is-current'))
  })
  eq(after, want, '重开之后当前档该是回车时焦点停的那一格')
  await reset()
  await sleep(200)
})

// 键盘和鼠标是**同一条路**:上一条验回车那一半,这条验鼠标那一半 —— 两边都是"生效但不关"。
// 这条曾经是"按手势分"的下半截(回车关、鼠标不关),用户 2026-08-11 把上半截也改成不关之后,
// 它就从"验差异"变成了"验一致",留着是因为鼠标那条路只有它走得到。
// ⚠️ 必须用 Playwright 的**真鼠标**(M.page.click)。`api(page, () => dot.click())` 那种
// 程序化点击的 MouseEvent.detail 是 0,分不出是不是真手点的。
await check('W30', '★ 鼠标点档位:生效、且**不关面板**(和回车同一条路)', async () => {
  await reset()
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('m', 'KeyM')
  await sleep(250)
  await pressBare('e', 'KeyE')
  await sleep(700)
  const before = await api(M.page, () => {
    const dots = [...document.querySelectorAll('.modes__effort .effort__dot')]
    return { at: dots.findIndex((d) => d.classList.contains('is-current')), n: dots.length }
  })
  ok(before.n > 1 && before.at >= 0, `前提:轨道该在、该有当前档(实际 ${JSON.stringify(before)})`)
  // 点一颗**不是**当前档的:点当前档的话"档位变了没"这条断言恒真恒假都说不清。
  const target = before.at === 0 ? 1 : 0
  await M.page.click(`.modes__effort .effort__dot:nth-of-type(${target + 1})`)
  await sleep(400)
  const after2 = await api(M.page, () => {
    const dots = [...document.querySelectorAll('.modes__effort .effort__dot')]
    return {
      open: !!document.querySelector('.picker__menu--model'),
      cur: dots.findIndex((d) => d.classList.contains('is-current'))
    }
  })
  ok(after2.open, '★ 鼠标点完面板该还开着 —— 和回车同一条路')
  eq(after2.cur, target, '档位该跟着鼠标那一下变了(不关面板 ≠ 不生效)')
  await reset()
  await sleep(200)
})

// 上面两条验的都是用心程度那根轨道。这条补上同一张面板里的另外两组,它们的出口不一样:
//   模型:回车 = 选定、收摊、焦点直接回输入框(接着打字);Esc = 看了眼没选,焦点退回按钮。
//   工作方式:回车只让这一档生效,面板留着,出口只有 Esc。
// 三条出路都盯焦点 —— 面板一关,焦点掉到 body 就等于键盘断线。
await check('W31', '★ 选模型回车收摊、焦点进输入框;选工作方式面板留着,Esc 才走', async () => {
  const openVia = async (key, code) => {
    await reset()
    await pressLeader()
    await sleep(DELAY + 250)
    await pressBare('m', 'KeyM')
    await sleep(250)
    await pressBare(key, code)
    await sleep(700)
  }
  const look = () =>
    api(M.page, () => ({
      open: !!document.querySelector('.picker__menu--model'),
      inSeg: !!document.activeElement?.closest?.('.modeseg'),
      onBtn: !!document.activeElement?.closest?.('[data-cmd="model"]'),
      inInput: !!document.activeElement?.matches?.('.chat__input')
    }))
  await openVia('m', 'KeyM')
  ok((await look()).open, '前提:模型单子该摆出来')
  await M.page.keyboard.press('Enter')
  await sleep(400)
  const m1 = await look()
  ok(!m1.open, '★ 回车选定模型之后该收摊')
  ok(m1.inInput, '★ 焦点该直接进输入框 —— 选完模型下一步就是打字')

  await openVia('m', 'KeyM')
  await M.page.keyboard.press('Escape')
  await sleep(400)
  const m2 = await look()
  ok(!m2.open, '★ Esc 该关掉模型面板')
  ok(m2.onBtn, '焦点该还给模型那颗按钮,而不是掉回 body')

  await openVia('p', 'KeyP')
  ok((await look()).inSeg, '前提:焦点该落在工作方式那一行')
  await M.page.keyboard.press('Enter')
  await sleep(400)
  const p1 = await look()
  ok(p1.open && p1.inSeg, '★ 选完工作方式面板该还开着,焦点还在那一行')
  await M.page.keyboard.press('Escape')
  await sleep(400)
  const p2 = await look()
  ok(!p2.open, '★ Esc 该关掉面板')
  ok(p2.onBtn, '焦点该还给那颗按钮,而不是掉回 body')
  await reset()
  await sleep(200)
})

// 坑① 的第三次发作预防 —— **2026-08-15 之后发作路径变了,用例跟着加强了一次**:
//
//   旧(前缀键 = ⌘M):它自己带着 ⌘,而 ⌘ 正是对话标签编号那一族的修饰键
//     (`select-tab` = `meta+num`)。于是「按住 ⌘ → 编号亮 → 那记 M 被 preventDefault →
//     Meta 的 keyUp 再也不来 → 编号赖在屏幕上」是一条一按就中的路径。
//   新(前缀键 = ⌥M):`alt+num` 是让给 magit 的(M-1–M-4),
//     familyForMods 查它查不到任何一族 ⇒ **光按 ⌥ 编号根本不会亮**,旧路径不再发作。
//     但闸不能拆:进了等待态之后**再按住 ⌘** 照样撞上 trackMods 里那道 `leader.active`,
//     而那一刻的 1-9 是后续键、不是标签号。
//
// 所以这条现在**自带对照组**:先证明 litNumbers() 真的会非 0,否则下面那几个 0 是永远成立
// 的废话 —— ⌥M 换上来之后,不加对照组这条用例就悄悄退化成了一条不会红的测试。
await check('W6', '★ 等待态里标签编号一律是灭的(哪怕手按着 ⌘)', async () => {
  // 对照组。这一步红了说明是判据/种子坏了,不是闸坏了 —— 两种红要能分得开。
  await send({ type: 'keyDown', keyCode: 'Meta', modifiers: ['meta'] })
  await sleep(600) // 按住满 150ms 才亮(tab-numbers.tsx 的 SHOW_DELAY_MS)+ 过渡
  ok((await litNumbers()) > 0, '对照组:等待态之外按住 ⌘ 时编号该亮')
  await send({ type: 'keyUp', keyCode: 'Meta', modifiers: [] })
  await sleep(250)
  eq(await litNumbers(), 0, '松开 ⌘ 之后编号该灭')

  await reset()
  await sleep(150)
  await pressLeader()
  await sleep(DELAY + 250)
  // ★ 第三种红:等待态压根没进来。少了这一句,下面那些 0 到底是"闸拦住了"还是"leader
  //   根本没起来"分不清 —— 而这两种红的修法在两个不同的文件里。
  ok((await panel()).there, '前提:⌥M 真的进了等待态(面板出来了)')
  eq(await litNumbers(), 0, '进入等待态后残留的标签编号')
  // 等待态里按住 ⌘。裸修饰键走 resolveLeaderKey 的 ①(stay,而且**不 preventDefault**),
  // 所以等待态还在、keyUp 通道也还通 —— 编号该不该亮完全取决于 trackMods 那道闸。
  await send({ type: 'keyDown', keyCode: 'Meta', modifiers: ['meta'] })
  await sleep(600) // 同对照组等满 150ms 门槛 —— 只等 100 的话这个 0 是延迟给的,不是闸给的
  eq(await litNumbers(), 0, '等待态里按住 ⌘ 时点亮的标签编号')
  await send({ type: 'keyUp', keyCode: 'Meta', modifiers: [] })
  await reset()
  await sleep(150)
  eq(await litNumbers(), 0, '退出等待态后残留的标签编号')
})

await check('W7', 'Esc 取消:面板消失,而且没有副作用', async () => {
  const before = await tabCount()
  await pressLeader()
  await sleep(DELAY + 250)
  ok((await panel()).there, '前提:面板已经出来了')
  await send({ type: 'keyDown', keyCode: 'Escape', code: 'Escape', modifiers: [] })
  await sleep(300)
  ok(!(await panel()).there, 'Esc 之后面板该消失')
  eq(await tabCount(), before, 'Esc 不该动到标签')
})

await check('W8', '不认识的键:退出等待态,而且**没打进输入框**', async () => {
  await api(M.page, () => {
    const el = document.querySelector('.composer textarea, textarea')
    if (el) el.value = ''
  })
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('q', 'KeyQ')
  await sleep(300)
  ok(!(await panel()).there, '面板该消失')
  const typed = await api(M.page, () => {
    const el = document.querySelector('.composer textarea, textarea')
    return el ? el.value : ''
  })
  eq(typed, '', '输入框里不该多出一个 q')
})

// portal + z-index 那两条纪律的闸:壁纸模式的 backdrop-filter 会让面板成为 fixed 的包含块,
// 不 portal 的话底部横条会贴在某块 pane 的底边、还压不过秘书抽屉。
await check('W9', '★ 助理面板开着时,提示面板照样看得见', async () => {
  await send({ type: 'keyDown', keyCode: '.', code: 'Period', modifiers: ['meta'] })
  await sleep(500)
  await pressLeader()
  await sleep(DELAY + 250)
  const p = await panel()
  ok(p.there && p.w > 0, `被助理面板盖住了(实际 ${JSON.stringify(p)})`)
  await reset()
  await send({ type: 'keyDown', keyCode: '.', code: 'Period', modifiers: ['meta'] })
  await sleep(300)
})

await check('W10', '鼠标点一下就让路', async () => {
  await pressLeader()
  await sleep(DELAY + 250)
  ok((await panel()).there, '前提:面板已经出来了')
  await M.page.mouse.click(400, 300)
  await sleep(300)
  ok(!(await panel()).there, '点了鼠标之后面板该消失')
})

// ── 录制器:设置页里录一条**多段**前缀路径 ──────────────────────────────────────
// 放在最后,因为它会改掉一条真实键位 —— 前面那些用例读的都是默认树。
//
// 这一段是整套里活动件最多的一处:录制期间主进程的路由被 setCapture 停住,渲染层的
// tab-numbers 也让路,按键要一路穿到设置页那个捕获阶段的监听器上;而"攒了几段"住在 ref 里
// (放 state 会让监听器每按一记就重挂一次 —— 那期间 setCapture 是关着的,录到一半的 ⌘W
// 会真的关掉一个标签)。这些只有真起一次应用才验得到。
const kbRow = (action, what) =>
  api(
    M.page,
    ([a, w]) => {
      const row = document.querySelector(`.kb__row[data-action="${a}"]`)
      if (!row) return null
      const btn = row.querySelector('.kb__keys--leader')
      if (w === 'click') {
        btn?.click()
        return true
      }
      return btn?.textContent ?? null
    },
    [action, what]
  )

await check('W22', '★ 设置页能录一条多段前缀路径(⌫ 删一记 · Enter 保存)', async () => {
  await reset()
  // ⌥M , 打开设置 —— 顺带把顶层那条叶子也走一遍。
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare(',', 'Comma')
  await sleep(900)
  // ⚠️ 设置页**只渲染当前那一类**(见 settings.tsx 的 `cat === 'input'`),所以要先切到「输入」
  // —— 不切的话 .kb__row 压根不在 DOM 里,断言会红在一个和录制器无关的原因上。
  await api(M.page, () => {
    const nav = [...document.querySelectorAll('.settings__navitem')].find((n) => n.textContent?.trim() === '输入')
    nav?.click()
  })
  await sleep(500)
  const there = await kbRow('close-tab', 'read')
  ok(there !== null, '设置里没找到「关闭当前对话」那一行(设置没打开?)')
  // ⚠️ **小写** —— 2026-08-15 起这一列走 formatLeaderStep(见 settings.tsx 的 leaderText):
  //    `t` 画成 `t`、`shift+t` 才画成 `T`。整条路径都跟着变了,下面几处同理。
  eq(there, 't w', `前提:它此刻的前缀路径该是默认的 t w(实际「${there}」)`)
  await kbRow('close-tab', 'click')
  await sleep(300)
  // 故意多按一记再删掉 —— ⌫ 走的是 ref 那条路,而 ref 写错时表现是"删了但没删"。
  //
  // ⚠️ **首段必须挑一个 DEFAULT_LEADER_KEYS 里没占的字母**(顶层的叶子后面不能再接一记,
  // 录制器会按 prefix 冲突当场拒掉;落进一个已有的组又可能撞上组里的键)。
  // `q` 正好(顶层没人要;`z` 是缩放组、`k` 留给键盘宏、`s` 是搜索组)。
  await pressBare('q', 'KeyQ')
  await sleep(150)
  await pressBare('n', 'KeyN')
  await sleep(150)
  await send({ type: 'keyDown', keyCode: 'Backspace', code: 'Backspace', modifiers: [] })
  await sleep(150)
  await pressBare('y', 'KeyY')
  await sleep(150)
  const mid = await kbRow('close-tab', 'read')
  ok(mid?.includes('q') && mid?.includes('y') && !mid?.includes('n'), `录到一半该显示 q y(实际「${mid}」)`)
  await send({ type: 'keyDown', keyCode: 'Enter', code: 'Enter', modifiers: [] })
  await sleep(400)
  eq(await kbRow('close-tab', 'read'), 'q y', '保存之后那一列该是新路径')
})

await check('W23', '★ 冲突当场拒掉 —— 一个键不能既是分组又是命令', async () => {
  await kbRow('close-tab', 'click')
  await sleep(300)
  // `w` 是面板组 —— 把它录成一条命令就等于让 w 既是组又是叶子。
  await pressBare('w', 'KeyW')
  await sleep(150)
  await send({ type: 'keyDown', keyCode: 'Enter', code: 'Enter', modifiers: [] })
  await sleep(400)
  const st = await api(M.page, () => ({
    err: document.querySelector('.kb__err')?.textContent ?? '',
    still: document.querySelector('.kb__row[data-action="close-tab"] .kb__keys--leader')?.textContent ?? ''
  }))
  ok(st.err.includes('分组'), `该说清楚撞的是分组(实际「${st.err}」)`)
  ok(st.still.includes('▸'), '被拒之后该**留在录制态**,而不是把冲突的那条存下去')
  await send({ type: 'keyDown', keyCode: 'Escape', code: 'Escape', modifiers: [] })
  await sleep(300)
  eq(await kbRow('close-tab', 'read'), 'q y', 'Esc 之后该回到上一条录成功的路径')
})

/**
 * ★ 2026-08-17。用户把 leader 录成 ⌘M 之后报「无警告」—— 而警告一直都发出来了,
 *   它画在**整张表的末尾**,表有近 30 行,人根本看不见。
 *
 * ⚠️ 这是同一个坑的**第二次**:2026-08-11 `err` 就是这么被报成「冲突并没有报冲突消息」的,
 *    那次把 err 搬进了行内,**warn 漏了没跟着搬**。所以这一条守的不是"有没有这句话",
 *    是"这句话画在哪儿" —— 只断言文本存在的话,搬回末尾照样绿。
 */
// 被系统占着的键两个平台各一张表(store.ts 的 RESERVED_SIGNATURES),得挑本机那张里有的。
const TAKEN =
  process.platform === 'darwin'
    ? { ev: { keyCode: 'm', code: 'KeyM', modifiers: ['meta'] }, cap: '⌘M', what: '最小化' }
    : { ev: { keyCode: 'i', code: 'KeyI', modifiers: ['control', 'shift'] }, cap: 'Ctrl+Shift+I', what: '开发者工具' }

await check('W23b', '★★ 录一个系统占着的键 ⇒ 警告画在**那一行下面**(不是整张表末尾)', async () => {
  const startRecording = () => api(M.page, () => {
    // 直接键那一列(kb__keys 但不是 --leader),leader 这一行的第一记就是它自己。
    const row = document.querySelector('.kb__row[data-action="leader"]')
    const btn = [...(row?.querySelectorAll('.kb__keys') ?? [])].find(
      (b) => !b.classList.contains('kb__keys--leader')
    )
    btn?.click()
    return !!btn
  })
  ok(await startRecording(), '设置里该有 leader 那一行的直接键按钮')
  await sleep(300)
  await send({ type: 'keyDown', ...TAKEN.ev })
  await sleep(500)
  const st = await api(M.page, () => {
    const row = document.querySelector('.kb__row[data-action="leader"]')
    const next = row?.nextElementSibling
    return {
      // ★ 判据是**位置**:紧跟在这一行后面的那个元素是不是警告。
      inline: next?.classList.contains('kb__warn') ? (next.textContent ?? '') : null,
      total: document.querySelectorAll('.kb__warn').length,
      keys: [...(row?.querySelectorAll('.kb__keys') ?? [])]
        .find((b) => !b.classList.contains('kb__keys--leader'))
        ?.textContent ?? ''
    }
  })
  console.log(`   录 ${TAKEN.cap} 之后: ${JSON.stringify(st)}`)
  ok(st.inline, `警告该紧跟在 leader 那一行下面(此刻页面上共有 ${st.total} 条警告)`)
  ok(st.inline?.includes(TAKEN.what), `该说清代价是盖掉「${TAKEN.what}」(实际「${st.inline}」)`)
  // 「照录不误」那一半也要守着 —— RESERVED_SIGNATURES 是警告不是禁止。
  ok(st.keys.includes(TAKEN.cap), `${TAKEN.cap} 该真的存下去了(那一列此刻是「${st.keys}」)`)
  // 收摊:重录成 ⌥M,后面几条还要用前缀键。不点「恢复默认」—— 默认值按平台走,Linux 上是 ⌃M。
  await startRecording()
  await sleep(300)
  await send({ type: 'keyDown', keyCode: 'm', code: 'KeyM', modifiers: ['alt'] })
  await sleep(400)
})

await check('W24', '★ 刚录的 ⌥M q y 真的按得出来(路径一路走到了主进程)', async () => {
  // 关掉设置。⌥M , 是开关式的,但此刻焦点在设置里 —— 用 Esc 更稳。
  await send({ type: 'keyDown', keyCode: 'Escape', code: 'Escape', modifiers: [] })
  await sleep(600)
  const before = await tabCount()
  ok(before > 0, `前提:该还有标签(实际 ${before})`)
  await pressLeader()
  await sleep(DELAY + 250)
  await pressBare('q', 'KeyQ')
  await sleep(250)
  ok((await panel()).there, 'q 该是一个分组,面板要留着等下一记')
  await pressBare('y', 'KeyY')
  await sleep(600)
  eq(await tabCount(), before - 1, '⌥M q y 该关掉一个标签 —— 新录的路径没到主进程')
})

// ⚠️ close 必须在 report 之前,而且**不能漏** —— report() 不接参数、也不关应用(它只统计)。
// 漏掉这一句时套件照样把 21/21 打印出来,然后 node 就**永远不退出**(Electron 还活着,
// 事件循环空不了),在 CI 里表现成"这个探针跑着跑着挂死了",而它其实早就跑完了。
await M.app.close()
process.exit(report() ? 0 : 1)
