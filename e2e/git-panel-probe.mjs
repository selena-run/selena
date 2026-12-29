// 经典 Git 面板(VSCode 风格那一套)的**新增能力** —— 中间态横幅 + 标签/远端/工作树三段。
//
// 为什么单开一支探针而不是塞进 offline.mjs:这几条都要**先把仓库摆成一个特定的样子**
// (停在半路的 rebase、几个标签、一棵 linked worktree),而 offline 的 git 那一组共用一个
// 仓库、一路往下改状态 —— 往里插一次 `rebase --abort` 会把后面几条的起始状态换掉。
//
// 跑法:npm run e2e:gitpanel
//
// ## 这里钉的四件事,每一件都对应一种"不报错的坏"
//
// ① **中间态横幅存在**。停在半路的 rebase 里,这块面板从前一个字都不说 —— 屏幕上只有一堆
//    冲突文件,而"我在一次 rebase 里、解完要按继续"只有 magit 那边看得到。用鼠标停在
//    这块面板上的人卡在这儿只能去终端。
// ② **按钮集合 == `sequencerActions`**,不是界面自己按 kind 猜。猜错的表现是按钮亮着、
//    按下去撞一句 git 的拒绝,而拒绝来得比灰掉晚得多。
// ③ **三段默认折起、展开才读**。左列只有 ~230px,三个常驻标题会把天天看的「改动」挤下去;
//    而折着还去跑 git 等于每 300ms 白白多三条命令。
// ④ **危险动作两步确认**。第一下只是"举起来",列表里那一条必须**还在** —— 一步到位的删除
//    在这一列里尤其危险:标签名长得都差不多。
// ⑤ **右键菜单**(P15–P19,2026-08-17 加)。条目**在 render 时才算**,不是右键那一刻算好存进
//    state —— 存下来的那份会过期(菜单开着时暂存状态一变,点下去就落空)。P15 用同一行在
//    两侧给出**两组不同的条目**来钉这件事;P18 钉「…」那几条点完**不关**菜单(关了的话
//    表单永远出不来,表现是"点了没反应")。

import { execFileSync } from 'child_process'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { launchApp, api, group, check, report, ok, eq, sleep, until, clickPanelToggle } from './harness.mjs'
import { defaultSeed, gitProject } from './seeds.mjs'

group('经典 Git 面板:中间态 + 标签/远端/工作树')

const G = gitProject()
const git = (...a) =>
  execFileSync('git', ['-c', 'user.name=E2E', '-c', 'user.email=e2e@selena.local', ...a], {
    cwd: G.dir,
    stdio: 'pipe',
    encoding: 'utf8'
  })

// 摆好仓库:两个标签、一个远端(指向一个真的裸仓库,这样 prune 之类不会因为地址不存在而
// 在别的地方失败)。⚠️ 工作区本来就是脏的(seed 造的),所以这里**不做**任何要求干净的操作。
git('tag', 'v0.1.0')
git('tag', 'v0.2.0')
const bare = mkdtempSync(join(tmpdir(), 'selena-e2e-bare-'))
execFileSync('git', ['init', '-q', '--bare', bare], { stdio: 'pipe' })
git('remote', 'add', 'origin', bare)

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': G.registry,
    'selena-state.json': { version: 1, tabs: [], activeTabId: null }
  }
})
await api(M.page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['pG'])))
await M.page.reload()
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await clickPanelToggle(M.page, '展开预览')
await M.page.locator('.tab--code').first().click()
await M.page.waitForSelector('.editor[data-project="pG"]', { timeout: 20_000 })
await M.page.locator('.editor__treemode-btn[title^="代码库管理"]').click()
// ⚠️ 2026-08-16:点这颗**直接就落在经典面板上** —— magit 不再跟着 treeMode 自己弹出来
//    (见 editor/index 的 magitOpen)。所以这儿不用再按 `q` 把它收掉了;`q` 落回经典面板
//    那条产品行为改由 P1 自己开一次 magit 再验(它本来就在验这个)。
//    **不用 `selena.gitUi=classic` 那个逃生阀** —— 它注明了「阶段 5 验收后连同这一行一起
//    删」,钉在一个准备删掉的开关上等于给自己埋一颗定时炸弹。
//    (后来它 2026-08-16 真的删了,而这个探针一行都没改 —— 当初这个判断是对的。)
await M.page.waitForSelector('.gitpanel', { timeout: 10_000 })
await sleep(300)

/** 面板此刻的形状 —— 只读 DOM,不碰仓库。 */
const snap = () =>
  api(M.page, () => {
    const sect = (title) =>
      [...document.querySelectorAll('.gitpanel__sectbtn')].find((b) => b.textContent.includes(title)) ?? null
    const rowsUnder = (title) => {
      const b = sect(title)
      if (!b) return []
      // 一段的行都排在它的标题之后、下一个标题之前。标题是 sticky 的兄弟节点,所以按 DOM
      // 顺序往后走到下一个 .gitpanel__section 为止。
      let n = b.closest('.gitpanel__section')?.nextElementSibling ?? null
      const out = []
      while (n && !n.classList.contains('gitpanel__section')) {
        out.push(...[...n.querySelectorAll('.gitref-row')].map((r) => r.textContent))
        n = n.nextElementSibling
      }
      return out
    }
    const seq = document.querySelector('.gitseq')
    return {
      hasPanel: !!document.querySelector('.gitpanel'),
      hasMagit: !!document.querySelector('.magit'),
      sects: [...document.querySelectorAll('.gitpanel__sectbtn')].map((b) => ({
        text: b.textContent.trim(),
        open: b.getAttribute('aria-expanded') === 'true'
      })),
      tags: rowsUnder('标签'),
      remotes: rowsUnder('远端'),
      worktrees: rowsUnder('工作树'),
      /** 工作树那一段里每行有没有「×」(主工作树那行不该有)。 */
      wtHasX: (() => {
        const b = [...document.querySelectorAll('.gitpanel__sectbtn')].find((x) => x.textContent.includes('工作树'))
        if (!b) return []
        let n = b.closest('.gitpanel__section')?.nextElementSibling ?? null
        const out = []
        while (n && !n.classList.contains('gitpanel__section')) {
          for (const r of n.querySelectorAll('.gitref-row'))
            out.push([...r.querySelectorAll('button')].some((x) => x.textContent.includes('×')))
          n = n.nextElementSibling
        }
        return out
      })(),
      seq: seq
        ? {
            title: seq.querySelector('.gitseq__title')?.textContent ?? '',
            step: seq.querySelector('.gitseq__step')?.textContent ?? '',
            acts: [...seq.querySelectorAll('.gitseq__act')].map((b) => b.textContent.trim())
          }
        : null,
      note: document.querySelector('.gitpanel__note')?.textContent ?? '',
      error: document.querySelector('.gitpanel__error')?.textContent ?? ''
    }
  })

/** 点某一段的标题(展开 / 收起)。 */
const clickSect = async (title) => {
  await M.page.locator('.gitpanel__sectbtn', { hasText: title }).click()
  await sleep(400)
}

/**
 * 让面板把仓库重读一遍 —— 下面好几条都是从**外面**改仓库(`git reset` / `stash` /
 * `rebase` 只动 `.git`,编辑器的 fs-watch 未必看得到),不逼它重读就还画着旧的。
 *
 * ⚠️ 2026-08-18 之前这里点的是头上那颗 `.gitpanel__refresh`,那颗按钮已经去掉了
 *    (它承诺的事 fs-watch 本来就在做,于是长得像颗死按钮 —— 见 git.tsx 那处注释)。
 *    手动重读的入口现在只剩段标题右键单子里的「刷新」,走的是同一个 `bump()`。
 *
 * 落点挑「改动」那一段是**唯一**能任何时候都点到的:它无条件画(git.tsx:1920 —— 工作区
 * 干净时也在,写着「改动 · 0」),而「已暂存」「放一边的改动」两段都是空就整个不画。
 * `.first()` 不能省 —— hasText '改动' 同时也命中「放一边的改动 · N」那一段。
 */
const refreshPanel = async () => {
  await M.page.locator('.gitpanel__section', { hasText: '改动' }).first().click({ button: 'right' })
  const item = M.page.locator('.gitmenu__item[data-act="refresh-w"]')
  await item.waitFor({ timeout: 5_000 })
  await item.click()
  await sleep(200)
}

// ── ① 鼠标点「Git」= 经典面板;开了 magit 之后 q 又落回它 ─────────────────────
await check('P1', '★ 鼠标点「Git」不弹 magit;⌨ 开了之后 q 落回经典面板(不是回文件树)', async () => {
  const s0 = await snap()
  ok(s0.hasPanel, '.gitpanel 在')
  // ★ 2026-08-16 的产品行为:**鼠标进来只给 SCM 面板**。magit 是纯键盘 buffer,自己弹出来
  //   等于把拿鼠标的人锁进一个四十个裸键的界面里。
  ok(!s0.hasMagit, '点完「Git」magit 没有自己弹出来')
  // ⌨ 那颗是**明写着要 magit** 的鼠标入口,它照旧管用。
  await M.page.locator('.gitpanel__magit').click()
  await M.page.waitForSelector('.mg-row', { timeout: 20_000 })
  ok((await snap()).hasMagit, '⌨ 把 magit 开出来了')
  await M.page.locator('.magit').press('q')
  await M.page.waitForSelector('.gitpanel', { timeout: 10_000 })
  await sleep(300)
  const s1 = await snap()
  ok(s1.hasPanel && !s1.hasMagit, 'q 之后落在经典面板上')
})

await check('P1a', '★ 经典面板的改动列表里按 q:离开这一列,焦点回到来处(输入框)', async () => {
  const input = M.page.locator('.chat__input[data-active="true"]')
  await input.focus()
  const before = await input.inputValue()
  await M.page.locator('.gitpanel__scroll').focus()
  await M.page.keyboard.press('q')
  ok(await input.evaluate((el) => el === document.activeElement), '焦点在输入框里')
  eq(await input.inputValue(), before, 'q 没打进输入框')
  ok((await snap()).hasPanel, '面板留着,离开不等于收起')

  const msg = M.page.locator('.gitcommit__msg')
  await msg.focus()
  await M.page.keyboard.type('q?')
  eq(await msg.inputValue(), 'q?', '(对照)提交说明里它们就是两个字')
  await msg.fill('')
})

// ── ①b 点这一层外面 = 退出(2026-08-16)──────────────────────────────────────
// ⚠️ 2026-08-17 这一层改成**铺满整块 `.panes`**(用户要求),于是「外面」只剩**标题栏**那一条 ——
//    从前点的是那圈半透明遮罩,现在 `.panes` 里已经没有一个点是在面板之外的。行为本身一个字
//    都没改(判据一直是 `closest('.magit-overlay__panel')`,监听挂在 window 捕获阶段),
//    改的只是这条探针的落点。它钉的东西比从前更值钱:标题栏正是**唯一**还点得到、还能把焦点
//    带走的地方,而焦点不在自己身上的 magit 是一块会撒谎的界面(裸键全打进背后的输入框)。
// ⚠️ 落点得**当场算**,不能写死坐标 —— 标题栏里挂着一排随窗宽移动的按钮。判据是
//    `elementFromPoint` 落在一个**没有可交互祖先**的节点上(容器自己的空白),这样这一记既到得了
//    window 的监听,又不会顺手触发别的什么。
// ⚠️ 从左缘 +120px 起扫,不从 0 起:x≈2 那一带在 macOS 上正是**红绿灯**(见 main/index.ts 的
//    trafficLightPosition)。Playwright 的合成点击会穿过去落到 renderer 上、测起来是绿的,
//    但那等于在钉"点关窗按钮会收掉 magit"——一句没有意义的话。跳过那一段之后落到的是项目
//    标签条 / 右侧按钮组自己的空白,那才是真人会点、也点得到的"外面"。
// ⚠️ 标题栏整条是 `-webkit-app-region: drag`。**这不妨事**(2026-08-17 实测三种落点都能关掉):
//    原生的拖窗口拦截发生在浏览器进程处理真实鼠标事件那一层,而 CDP 注入的事件直接进 renderer
//    的输入管线。所以这里不必费劲去找 `no-drag` 的那几块。
await check('P1b', '★ magit 开着时点这一层外面(标题栏)→ 退出(不留一块焦点不在自己身上的面板)', async () => {
  await M.page.locator('.gitpanel__magit').click()
  await M.page.waitForSelector('.mg-row', { timeout: 20_000 })
  const pt = await api(M.page, () => {
    const tb = document.querySelector('.titlebar')
    if (!tb) return null
    const r = tb.getBoundingClientRect()
    const y = Math.round(r.top + r.height / 2)
    for (let x = Math.round(r.left) + 120; x < r.right; x += 4) {
      const el = document.elementFromPoint(x, y)
      if (!el || el.closest('button,input,a,label,select,textarea,[role="button"]')) continue
      return { x, y, tag: `${el.tagName.toLowerCase()}.${(el.className || '').toString().split(' ')[0]}` }
    }
    return null
  })
  ok(pt !== null, `在标题栏上找到一处点得着的空白:${JSON.stringify(pt)}`)
  await M.page.mouse.click(pt.x, pt.y)
  await sleep(400)
  const s = await snap()
  ok(!s.hasMagit, 'magit 收掉了')
  ok(s.hasPanel, '落回经典面板')
})

// ── ② 三段默认折起 ──────────────────────────────────────────────────────────
await check('P2', '★ 标签/远端/工作树三段默认折起,而且折着时一行都不画', async () => {
  const s = await snap()
  const names = s.sects.map((x) => x.text)
  ok(
    ['标签', '远端', '工作树'].every((t) => names.some((n) => n.includes(t))),
    `三段的标题都在:${names.join(' | ')}`
  )
  for (const t of ['标签', '远端', '工作树']) {
    const it = s.sects.find((x) => x.text.includes(t))
    eq(it.open, false, `${t} 默认折起`)
    // ★ 折着时**连数字都不画** —— 那个数字要真读一次 git 才知道,而这一段的全部意义就是
    //   "没展开就一次 git 都不跑"。画个 0 出来等于撒谎(而且是往"你没有标签"那个方向撒)。
    ok(!/·\s*\d/.test(it.text), `${t} 折着时不画计数:${it.text}`)
  }
  eq(s.tags.length, 0, '折着时标签一行都不画')
})

// ── ③ 展开才读 ──────────────────────────────────────────────────────────────
await check('P3', '★ 展开「标签」才去读 —— 读回来的是仓库里真的那两个', async () => {
  await clickSect('标签')
  await until(async () => (await snap()).tags.length > 0, { label: '标签读回来' })
  const s = await snap()
  ok(
    s.tags.some((t) => t.includes('v0.1.0')) && s.tags.some((t) => t.includes('v0.2.0')),
    `列出了:${s.tags.join(' / ')}`
  )
  const it = s.sects.find((x) => x.text.includes('标签'))
  ok(/·\s*2/.test(it.text), `标题上带计数:${it.text}`)
})

await check('P4', '在 HEAD 上打一个标签:仓库里真的多了一个,列表当场对得上', async () => {
  await M.page.locator('.gitpanel__section', { hasText: '标签' }).locator('.gitpanel__secact').click()
  await M.page.locator('.gitbranches__input').fill('v9.9.9')
  await M.page.locator('.gitbranches__form button[type=submit]').click()
  await until(async () => (await snap()).tags.some((t) => t.includes('v9.9.9')), { label: '新标签出现' })
  // ★ 判据是**仓库**,不是界面:界面画出来了而 git 里没有,是最难查的一类假绿。
  ok(git('tag', '-l').split('\n').includes('v9.9.9'), `git tag -l:${git('tag', '-l').replace(/\n/g, ' ')}`)
})

// ── ④ 危险动作两步确认 ──────────────────────────────────────────────────────
await check('P5', '★ 删标签要两下:第一下只是举起来,那个标签**还在**', async () => {
  const row = M.page.locator('.gitref-row', { hasText: 'v9.9.9' })
  await row.locator('button', { hasText: '×' }).click()
  await sleep(200)
  // 第一下之后:按钮变成「确认删除」,而标签在 git 里一个字没动。
  ok(await row.locator('button', { hasText: '确认删除' }).count(), '按钮举起来了')
  ok(git('tag', '-l').split('\n').includes('v9.9.9'), '★ 第一下之后标签还在')
  await row.locator('button', { hasText: '确认删除' }).click()
  await until(async () => !git('tag', '-l').split('\n').includes('v9.9.9'), { label: '第二下才真删' })
})

// ── ⑤ 远端 ──────────────────────────────────────────────────────────────────
await check('P6', '远端那一段列出 origin,而且带地址', async () => {
  await clickSect('远端')
  await until(async () => (await snap()).remotes.length > 0, { label: '远端读回来' })
  const s = await snap()
  ok(s.remotes.some((r) => r.includes('origin')), `列出了:${s.remotes.join(' / ')}`)
  ok(s.remotes.some((r) => r.includes(bare)), '地址也画出来了(不然同名的两个远端分不开)')
})

// ── ⑥ 工作树:主工作树那一行不给删 ──────────────────────────────────────────
await check('P7', '★ 工作树:主工作树那一行没有「×」(git 也会拒绝,但按下去必然失败的按钮更糟)', async () => {
  const wt = mkdtempSync(join(tmpdir(), 'selena-e2e-wt-'))
  rmSync(wt, { recursive: true, force: true }) // worktree add 要求目标不存在
  git('worktree', 'add', '-q', '-b', 'wt-probe', wt)
  await clickSect('工作树')
  await until(async () => (await snap()).worktrees.length >= 2, { label: '两棵工作树都读回来' })
  const s = await snap()
  eq(s.wtHasX[0], false, '第一条(主工作树)没有 ×')
  ok(
    s.wtHasX.slice(1).every((x) => x === true),
    `其余每条都有 ×:${JSON.stringify(s.wtHasX)}`
  )
  rmSync(wt, { recursive: true, force: true })
  git('worktree', 'prune')
})

// ── ⑦ 停在半路的 rebase:横幅 + 按钮集合 ────────────────────────────────────
await check('P8', '★★ 停在半路的 rebase:横幅说出「在做什么、第几步」,而且按钮就是那几个能做的', async () => {
  // 造一次**一定会停下来**的 rebase:两条分支各改同一行 ⇒ 冲突。
  // ⚠️ 先把脏工作区收起来 —— rebase 拒绝在脏工作区上开跑,而 seed 造的仓库本来就是脏的。
  git('stash', 'push', '-u', '-q', '-m', 'probe-park')
  git('checkout', '-q', '-b', 'topic')
  execFileSync('sh', ['-c', `printf 'topic\\n' > conflict.txt`], { cwd: G.dir })
  git('add', 'conflict.txt')
  git('commit', '-qm', 'topic 那一条')
  git('checkout', '-q', 'main')
  execFileSync('sh', ['-c', `printf 'main\\n' > conflict.txt`], { cwd: G.dir })
  git('add', 'conflict.txt')
  git('commit', '-qm', 'main 那一条')
  git('checkout', '-q', 'topic')
  try {
    git('rebase', 'main')
  } catch {
    // 意料之中:它就该在冲突上停下来。
  }
  ok(/rebase/.test(git('status')), `前提:git 自己认为在 rebase 里 —— ${git('status').split('\n')[0]}`)
  // 界面这边刷新一下(面板每次写操作后自己 bump,这里是从外面改的仓库,所以逼它重读)。
  await refreshPanel()
  await until(async () => (await snap()).seq !== null, { label: '中间态横幅出现', timeout: 15_000 })
  const s = await snap()
  ok(s.seq.title.includes('变基'), `说出在做什么:${s.seq.title}`)
  ok(/^\d+\/\d+$/.test(s.seq.step), `说出第几步:${s.seq.step}`)
  // ★ 按钮集合要和主进程推导出来的 sequencerActions **一模一样** —— 界面不许自己按 kind 猜。
  const acts = await api(M.page, async () => (await window.api.git.repoState('pG')).sequencerActions)
  const want = [
    acts.canContinue && '继续',
    acts.canSkip && '跳过这一条',
    acts.canAbort && '放弃,退回起点',
    acts.canQuit && '退出,留在原地'
  ].filter(Boolean)
  eq(s.seq.acts.join(' | '), want.join(' | '), '画出来的按钮 == 主进程说能做的')
})

await check('P9', '★ 「放弃」也要两下,而且第二下之后真的回到了起点', async () => {
  const before = git('rev-parse', 'topic').trim()
  await M.page.locator('.gitseq__act', { hasText: '放弃' }).click()
  await sleep(200)
  ok(/rebase/.test(git('status')), '★ 第一下之后还在 rebase 里(只是举起来了)')
  await M.page.locator('.gitseq__act', { hasText: '确认放弃' }).click()
  await until(() => !/rebase/.test(git('status')), { label: 'rebase 退出去了', timeout: 15_000 })
  // 回到起点 = topic 还指着它原来那条(rebase 一条都没落下)。
  eq(git('rev-parse', 'topic').trim(), before, 'topic 回到 rebase 之前那一条')
  await until(async () => (await snap()).seq === null, { label: '横幅跟着消失' })
})

// ── ⑧ 「⋯」更多操作 ────────────────────────────────────────────────────────
//
// 这一组钉的是 #37 那条约束的**可观测那一半**:经典面板只做「按下去就发生」的那几条,
// 参数多的一律交给 magit —— 而"交给"必须真的把那张菜单打开(打不开的表现是点了没反应,
// 没有任何报错)。另外三条(灰掉的条件、两步确认、确认之后 HEAD 真的动了)同 P5/P9。

/** 打开「⋯」并读出里面每一条的形状。`data-act` 认人,不按中文标签找。 */
const openMore = async () => {
  if ((await M.page.locator('.gitmore').count()) === 0) await M.page.locator('.gitpanel__more').click()
  await M.page.waitForSelector('.gitmore', { timeout: 5_000 })
  await sleep(150)
  return api(M.page, () =>
    [...document.querySelectorAll('.gitmore__item')].map((b) => ({
      act: b.dataset.act,
      text: b.textContent.trim(),
      disabled: b.disabled,
      handoff: b.classList.contains('gitmore__item--handoff')
    }))
  )
}
/** 收起「⋯」,再让面板重读(下面几条都是从**外面**改的仓库)。 */
const closeMoreAndRefresh = async () => {
  if (await M.page.locator('.gitmore').count()) await M.page.locator('.gitpanel__more').click()
  await refreshPanel()
  await sleep(300)
}

await check('P10', '★ 「⋯」里两组:上面是按下去就发生的,下面是交给 magit 的', async () => {
  const items = await openMore()
  const own = items.filter((i) => !i.handoff).map((i) => i.act)
  const off = items.filter((i) => i.handoff).map((i) => i.act)
  eq(own.join(','), 'undo-soft,undo-mixed,undo-hard,amend,snapshot', '自己执行的那一组')
  // ★ 参数多的那几条**一条都不许**在这边执行 —— 全走 magit:id 前缀就是这个约束的形状。
  ok(off.length >= 6 && off.every((a) => a.startsWith('magit:')), `交给 magit 的:${off.join(' / ')}`)
  ok(off.includes('magit:magit-rebase') && off.includes('magit:magit-merge'), '变基/合并都在交办那一组里')
  await closeMoreAndRefresh()
})

await check('P11', '★ 灰掉的条件跟着仓库走:没暂存就并不进去,工作区干净就没快照可存', async () => {
  // 此刻:P8 把脏东西 stash 走了,rebase 也 abort 了 ⇒ 工作区干净、暂存区空。
  let items = await openMore()
  const by = (a) => items.find((i) => i.act === a)
  eq(by('amend').disabled, true, '暂存区空 ⇒「并进上一条」灰着')
  eq(by('snapshot').disabled, true, '工作区干净 ⇒「存个快照」灰着')
  eq(by('undo-soft').disabled, false, 'topic 上不止一条提交 ⇒「撤销上一条」可按')
  await closeMoreAndRefresh()

  execFileSync('sh', ['-c', `printf 'more\\n' > more-probe.txt`], { cwd: G.dir })
  await closeMoreAndRefresh()
  items = await openMore()
  eq(by('snapshot').disabled, false, '有改动了 ⇒ 快照可按')
  eq(by('amend').disabled, true, '★ 但还没 add ⇒ amend 仍旧灰着(它并的是**暂存区**)')
  await closeMoreAndRefresh()

  git('add', 'more-probe.txt')
  await closeMoreAndRefresh()
  items = await openMore()
  eq(by('amend').disabled, false, 'add 之后 amend 才亮')
  await closeMoreAndRefresh()
})

await check('P12', '★★ 「连改动一起丢」要两下,第一下 HEAD 一个字没动', async () => {
  // 先把 P11 造的那点东西收干净 —— 免得 hard reset 顺手把它一起丢了,那样这一条的判据
  // (HEAD 动没动)会和"文件没了"混在一起。
  git('reset', '-q', 'HEAD', '--', 'more-probe.txt')
  rmSync(join(G.dir, 'more-probe.txt'), { force: true })
  await closeMoreAndRefresh()

  const head = git('rev-parse', 'HEAD').trim()
  const parent = git('rev-parse', 'HEAD~1').trim()
  await openMore()
  const item = M.page.locator('.gitmore__item[data-act="undo-hard"]')
  await item.click()
  await sleep(200)
  ok((await item.textContent()).startsWith('确认'), `第一下只是举起来:${await item.textContent()}`)
  eq(git('rev-parse', 'HEAD').trim(), head, '★ 第一下之后 HEAD 一个字没动')
  await item.click()
  await until(() => git('rev-parse', 'HEAD').trim() === parent, { label: '第二下才真回退', timeout: 15_000 })
  // ★ 回退之后必须留下退路 —— `previous` 是动手之前那颗 sha,不打出来就真找不回来了。
  // HEAD 先动、那句话后画(中间隔着一趟 IPC 回程),得等。
  await until(async () => (await snap()).note.includes(head.slice(0, 7)), { label: '事后那句话里带着原来那颗 sha', timeout: 5_000 })
})

await check('P13', '★★ 「变基…」不在这边执行,而是把 magit 的 rebase 菜单打开', async () => {
  await openMore()
  await M.page.locator('.gitmore__item[data-act="magit:magit-rebase"]').click()
  // ★ 判据是**那张菜单**,不只是"magit 开了" —— 开了但停在状态视图,等于这一条什么也没交办。
  await M.page.waitForSelector('.magit__transient[data-menu="magit-rebase"]', { timeout: 15_000 })
  ok(true, 'magit 起来了,而且直接停在 rebase 那张菜单上')
  // Esc 关菜单、q 关 magit ⇒ 回到经典面板。
  await M.page.locator('.magit').press('Escape')
  await sleep(200)
  await M.page.locator('.magit').press('q')
  await M.page.waitForSelector('.gitpanel', { timeout: 10_000 })
})

await check('P14', '★ 再单点一次 ⌨:magit 停在状态视图,**不该**自己带出上回那张菜单', async () => {
  // 走面板里那颗 ⌨(而不是顶上那颗切换视图的按钮)—— 它就是 `onOpenMagit()` 不带菜单的那条路。
  await M.page.locator('.gitpanel__magit').click()
  await M.page.waitForSelector('.mg-row', { timeout: 20_000 })
  await sleep(300)
  // ★ pendingMenu 那个槽读完必须清空。不清的表现:人没按前缀键,却凭空开着一张菜单。
  eq(await M.page.locator('.magit__transient').count(), 0, '没有残留的菜单')
  await M.page.locator('.magit').press('q')
  await M.page.waitForSelector('.gitpanel', { timeout: 10_000 })
})

// ── ⑨ 右键菜单(VSCode SCM 的那一套)────────────────────────────────────────
//
// 八种落点共用一张单子(ScmMenu / menuGroups)。这里钉的是**它们各自不一样的那部分**,
// 以及三种"不报错的坏":
//  ① 条目**在 render 时才算** —— 存进 state 的话,菜单开着时暂存状态一变,点下去就落空;
//  ② 危险条目**两步**,第一下之后盘上/仓库里一个字没动(同 P5/P9/P12 的契约);
//  ③ 「…」那几条(就地起名)点完**不关**菜单 —— 关了的话 openForm 的 setMenu 拿到 null,
//     表现就是"点了『在此新建分支…』什么都没发生"。

/** 右键某一行,读出单子里每一条的形状(`data-act` 认人,不按中文标签找)。 */
const openCtx = async (locator, button = 'right') => {
  await locator.click({ button })
  await M.page.waitForSelector('.gitmenu', { timeout: 5_000 })
  await sleep(150)
  return api(M.page, () =>
    [...document.querySelectorAll('.gitmenu__item')].map((b) => ({
      act: b.dataset.act,
      text: b.textContent.trim(),
      disabled: b.disabled
    }))
  )
}
const closeCtx = async () => {
  if (await M.page.locator('.gitmenu').count()) await M.page.keyboard.press('Escape')
  await sleep(150)
}

await check('P15', '★ 改动文件行的右键单子:跟着「在哪一侧」变,撤销要两下', async () => {
  // 摆一个**跟踪中的**改动出来(未跟踪那条给的是另一组条目:没有历史、也没得"不再跟踪")。
  // ⚠️ 文件名从 `git ls-files` 现取,不写死 —— 上面 P12 那次 `reset --hard HEAD~1` 会把
  //    conflict.txt 打回未跟踪,写死的话这一条钉的就不是它想钉的东西了(第一次就是这么红的)。
  const tracked = git('ls-files').split('\n').filter(Boolean)[0]
  ok(tracked, `前提:仓库里有跟踪中的文件 —— ${tracked}`)
  execFileSync('sh', ['-c', `printf 'ctx\\n' >> ${JSON.stringify(tracked)}`], { cwd: G.dir })
  await refreshPanel()
  await M.page.waitForSelector('.gitfile', { timeout: 10_000 })
  const leaf = tracked.split('/').pop()
  const row = M.page.locator('.gitpanel__files .gitfile', { hasText: leaf }).first()

  const unstagedItems = await openCtx(row)
  const acts = unstagedItems.map((i) => i.act)
  ok(acts.includes('stage') && acts.includes('discard'), `未暂存那一侧给的是暂存/撤销:${acts.join(',')}`)
  ok(!acts.includes('unstage'), '★ 未暂存的行不该给「移出暂存区」')
  ok(
    ['history', 'untrack', 'ignore', 'cp-rel', 'cp-abs', 'reveal', 'open-app'].every((a) => acts.includes(a)),
    `文件历史 / 不再跟踪 / .gitignore / 两条复制 / 两条打开都在:${acts.join(',')}`
  )
  // ② 撤销两步:第一下之后**盘上那个字还在**。
  const item = M.page.locator('.gitmenu__item[data-act="discard"]')
  await item.click()
  await sleep(200)
  ok((await item.textContent()).startsWith('确认'), `第一下只是举起来:${await item.textContent()}`)
  ok(git('diff', '--name-only').includes(tracked), '★ 第一下之后改动还在')
  await item.click()
  await until(() => !git('diff', '--name-only').includes(tracked), { label: '第二下才真撤销' })
  eq(await M.page.locator('.gitmenu').count(), 0, '做完之后菜单自己关掉(它说的那一行已经不在了)')

  // ① 换到已暂存那一侧,同一行给的是**另一组**条目 —— 条目是 render 时才算的,这条就是它的形状。
  execFileSync('sh', ['-c', `printf 'ctx2\\n' >> ${JSON.stringify(tracked)}`], { cwd: G.dir })
  await refreshPanel()
  await sleep(400)
  // ⚠️ 走界面上那颗「＋」暂存,**不要**在这儿并发跑 `git add`:面板自己此刻正在跑 status,
  //    两个 git 抢 `.git/index.lock` 会红一次(实测撞到过),而那不是产品的毛病。
  // 「＋」是 hover 才显形的(平时不占视觉),所以先把指针放到那一行上。
  const row2 = M.page.locator('.gitpanel__files .gitfile', { hasText: leaf }).first()
  await row2.hover()
  await row2.locator('.gitfile__act').first().click()
  await until(() => git('diff', '--cached', '--name-only').includes(tracked), { label: '暂存上了' })
  await sleep(300)
  const stagedItems = await openCtx(M.page.locator('.gitpanel__files .gitfile', { hasText: leaf }).first())
  const acts2 = stagedItems.map((i) => i.act)
  ok(acts2.includes('unstage') && !acts2.includes('discard'), `已暂存那一侧:${acts2.join(',')}`)
  await closeCtx()
})

await check('P16', '★ 分组标题的右键单子:「全部撤销」两步,第一下一个文件都没动', async () => {
  git('reset', '-q', 'HEAD')
  await refreshPanel()
  await sleep(400)
  const items = await openCtx(M.page.locator('.gitpanel__section', { hasText: '改动' }).first())
  const acts = items.map((i) => i.act)
  ok(
    ['stage-all', 'discard-all', 'stash-all', 'snapshot', 'refresh-w'].every((a) => acts.includes(a)),
    `改动那一段给的五条:${acts.join(',')}`
  )
  const before = git('diff', '--name-only')
  const item = M.page.locator('.gitmenu__item[data-act="discard-all"]')
  await item.click()
  await sleep(200)
  ok((await item.textContent()).startsWith('确认'), `第一下只是举起来:${await item.textContent()}`)
  eq(git('diff', '--name-only'), before, '★ 第一下之后一个文件都没动')
  await item.click()
  await until(() => git('diff', '--name-only').trim() === '', { label: '第二下才真清干净' })
})

await check('P17', '★ 放一边的改动:右键给的是「取回/只应用/建分支/导出/丢掉」,丢掉要两下', async () => {
  // P8 那次 `stash push -m probe-park` 还躺在列表里。
  await refreshPanel()
  await M.page.waitForSelector('.gitstash', { timeout: 10_000 })
  const items = await openCtx(M.page.locator('.gitstash').first())
  const acts = items.map((i) => i.act)
  ok(
    ['pop', 'apply', 'stash-branch', 'stash-patch', 'drop'].every((a) => acts.includes(a)),
    `五条都在:${acts.join(',')}`
  )
  const n = () => git('stash', 'list').trim().split('\n').filter(Boolean).length
  const before = n()
  const item = M.page.locator('.gitmenu__item[data-act="drop"]')
  await item.click()
  await sleep(200)
  eq(n(), before, '★ 第一下之后那条 stash 还在')
  await closeCtx()
})

await check('P18', '★★ 「在此新建分支…」点完菜单**不关**(表单长在同一张单子里)', async () => {
  const items = await openCtx(M.page.locator('.gitrow').first())
  const acts = items.map((i) => i.act)
  ok(
    ['detail', 'cp-hash', 'cp-line', 'branch-at', 'tag-at', 'checkout-commit'].every((a) => acts.includes(a)),
    `提交行那张单子:${acts.join(',')}`
  )
  await M.page.locator('.gitmenu__item[data-act="branch-at"]').click()
  await sleep(200)
  // ★ 这条就是 keepOpen 的形状:关了的话 openForm 的 setMenu 拿到 null,输入框永远不出现。
  eq(await M.page.locator('.gitmenu').count(), 1, '菜单还开着')
  eq(await M.page.locator('.gitmenu .gitbranches__input').count(), 1, '输入框出来了')
  await M.page.locator('.gitmenu .gitbranches__input').fill('ctx-branch')
  await M.page.locator('.gitmenu button[type=submit]').click()
  await until(() => git('branch', '--list', 'ctx-branch').trim() !== '', { label: '分支真的建出来了' })
  await closeCtx()
})

await check('P19', '★ 提交按钮旁那颗 ▾:没写说明时四条全灰(点了也不会偷偷提交)', async () => {
  // ▾ 是**左键**开的(它是一颗按钮,不是右键落点)。
  const items = await openCtx(M.page.locator('.gitcommit__more'), 'left')
  const by = (a) => items.find((i) => i.act === a)
  ok(
    ['commit-push', 'commit-sync', 'commit-noverify', 'amend-msg'].every((a) => by(a)),
    `四条都在:${items.map((i) => i.act).join(',')}`
  )
  // 此刻工作区干净、说明框空着 ⇒ 一条都不该能按。
  ok(
    ['commit-push', 'commit-sync', 'commit-noverify', 'amend-msg'].every((a) => by(a).disabled),
    '没说明 / 没改动 ⇒ 全灰'
  )
  await closeCtx()
})

rmSync(bare, { recursive: true, force: true })
await M.app.close()
report()
