// **浮层登记册** —— 「这个仓库里一共有哪些浮层,每一块的焦点归还接了没有」。
//
// ── 它守的是哪一类 bug ──────────────────────────────────────────────────────
// 一块浮层要接四样东西才算完整(见 renderer/floater.ts 文件头):键位层、Esc 的顺序、
// z 序、**收起后焦点还给谁**。四样里最容易漏的是最后一样,因为漏了它**没有任何报错**:
// 焦点掉到 body 上 → 层栈塌成 `['global']` → 局部键位全哑、`⌘F` 按默认分支跑去搜对话记录。
// 2026-09-21 用户报的那条(待办搜索框里打字 → 开草稿纸 → Esc → ⌘F 弹错地方)就是这个。
//
// 而"漏"这件事在代码里是**看不见**的:少写一行 hook,没有任何地方会提起它。这份册子就是
// 那个提起它的地方 —— **新增一块 `role="dialog"` 而不来这儿登记一行,这条测当场红**,
// 登记时就被迫回答「这块浮层的焦点归还怎么办」。
//
// ── 判据为什么是 `role="dialog"` ────────────────────────────────────────────
// 它是本仓每一块浮层都已经在写的东西(无障碍要求),而且写它的人一定正在想"我这是一块浮层"。
// 用 `useCancelable` 当判据的话会把一堆**不是浮层**的东西卷进来(待粘贴的剪切、前缀键等待
// 态、正在跑的 agent);用类名的话 —— 类名是样式的名字,改皮肤就会动(同 layer-report.ts
// 那条「认锚点,不认类名」)。
//
// ⚠️ 这份册子**不判断接得对不对**,只判断"有没有回答过这个问题"。真正的行为由
//    focus-return.test.tsx 验。册子是闸,不是证明。

import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 焦点归还这一栏的三种答案。 */
type FocusAnswer =
  /** 接了。册子会去源码里确认那行调用真的在(登记了却没接 = 更坏的假绿)。 */
  | 'return'
  /** 不需要 —— 这块浮层**从不拿焦点**,没有可还的东西。`note` 必须说清为什么。 */
  | 'n/a'
  /** **已知的缺口**,还没接。`note` 里写清楚它是什么、为什么先放着。 */
  | 'todo'

interface Entry {
  /** 这个文件里有几块 `role="dialog"`。数量对不上 = 有人新增/删了一块浮层,回来登记。 */
  dialogs: number
  focus: FocusAnswer
  note: string
}

/**
 * 册子本身。**路径相对 `src/renderer/src/`。**
 *
 * 加一行的规矩:先想清楚这块浮层拿不拿焦点,再选 `focus` 那一栏的值 —— 三个值都是答案,
 * 只有"不写"不是。
 */
const REGISTRY: Readonly<Record<string, Entry>> = {
  'scratch.tsx': {
    dialogs: 1,
    focus: 'return',
    note: '草稿纸。四件事走统一壳 useFloater —— 本仓第一块,新浮层照它抄。'
  },
  'App.tsx': {
    dialogs: 1,
    focus: 'return',
    note:
      '待办那一层(`.tasks-stage`):走 useFloater,`region` + `anchorInChild`(锚点在 tasks.tsx 的 `.tv-body` 上)。' +
      '常驻挂载,所以 `open` 传的是 `tasksOpen` 这个开关,不是靠挂载。'
  },
  'reset-gift.tsx': {
    dialogs: 1,
    focus: 'n/a',
    note:
      '标题栏重置券礼盒的下拉(`.usage__menu`):贴靠式菜单,同 usage-pill.tsx 的用量下拉 —— useDismiss 收起,' +
      '文件里没有任何 focus()/autoFocus,打开后焦点留在礼盒按钮上,不抢焦点、也不是一层。'
  },
  'usage-pill.tsx': {
    dialogs: 2,
    focus: 'n/a',
    note:
      '标题栏的用量下拉(`.usage__menu`,网关账号和订阅账号各一支):贴靠式菜单 —— useDismiss 收起,' +
      '文件里没有任何 focus()/autoFocus,不抢焦点、也不是一层。'
  },
  'minibuffer.tsx': {
    dialogs: 1,
    focus: 'return',
    note: '底栏问一句话。useFloater 的 `push` 档(叠一层,不换一层)—— emacs 里退出 minibuffer 就是回到你来的那个 buffer。'
  },
  'helm.tsx': { dialogs: 1, focus: 'return', note: '贴底那块源/动作面板。同 minibuffer,也是 useFloater 的 `push` 档。' },
  'settings.tsx': {
    dialogs: 2,
    focus: 'return',
    note:
      '设置 / 技术信息。两块都走 useEscClose(它自己是 useFloater 的一层具名皮),这一族以后新加的模态自动有。' +
      '⚠️ 2026-09-21 之前这两块其实**没接** —— 文件里有 useEscClose 的定义,却没有一处调用它,' +
      '而册子当时只查"文件里出现过这个名字",于是给了一条假绿。判据因此收紧成了"要有调用形"。'
  },
  'notification-center.tsx': { dialogs: 1, focus: 'return', note: '通知中心。走 useFloater,`region`(层 `notif`)。' },
  'new-project.tsx': { dialogs: 1, focus: 'return', note: '新建 / 打开项目。它会把焦点抢到「取消」上。' },
  'overlays.tsx': {
    dialogs: 5,
    focus: 'return',
    note:
      '① 关窗确认、② 登录(内嵌 pty 终端,xterm 一定拿焦点)、④ sudo 密码输入(SudoAskpassCard,' +
      '设计文档)、⑤ 密钥卡(SecretCard,' +
      'agent 要密钥和输入框主动交密钥共用)都接了;③ 灯箱不接 —— 它只是看图,' +
      '一个可聚焦元素都没有。⚠️ 同文件里的**权限卡**没有 role="dialog"(2026-08-18 改成长在时间线里的内联卡)' +
      ',但它也接了焦点归还:全 app 最高频的一张卡,答完就卸载。'
  },
  'chat-views.tsx': {
    dialogs: 2,
    focus: 'return',
    note:
      '①「+」浮层里的项目文件搜索(FileSearch):抢焦点,接了。' +
      '② 工具详情(`.tooldetail`):纯展示,点哪儿都关,不拿焦点。'
  },
  'bg-note-chip.tsx': {
    dialogs: 1,
    focus: 'return',
    note:
      '后台回报铃铛的浮层(`.bgpop`,2026-12-10)。打开时**不抢焦点**(悬停也会弹),但里面的行是按钮,' +
      '点过再收起会把焦点留在一个被卸载的节点上 —— 所以接了 useFocusReturn(挂载即开,卸载兜底)。' +
      'Esc / 点外面走 AnchoredPopover 那条;「跳到发起处」把焦点交给工具卡,闸②不抢。'
  },
  'editor/magit-overlay.tsx': {
    dialogs: 1,
    focus: 'return',
    note:
      'magit 的外壳。走 useFloater,`region`(层 `git`)+ `anchorInChild`(锚点在 magit/magit.tsx 的根节点上)。' +
      '`q` = magit-mode-bury-buffer(恢复原来的窗口配置),焦点归还就是那句话的一半。' +
      '⚠️ **不进取消链**(不传 cancel):它的 Esc 走自己那条三级退出链,见 cancel-stack.ts 的 Entry.region。'
  },
  'editor/ag-edit-pane.tsx': {
    dialogs: 1,
    focus: 'return',
    note: 'helm-ag 的批量编辑(⌃C ⌃E)。走 useFloater,`region`(层 `agedit`)。里面是一块 Monaco,一定拿焦点。'
  },
  'mermaid-viewer.tsx': {
    dialogs: 1,
    focus: 'return',
    note:
      'mermaid 看大图(全屏查看层)。拿焦点(根节点 tabIndex=-1,收 +/-/0/方向键),走 useFocusReturn,' +
      '`open` 传 `!leaving` —— 退场一开始就还。Esc 走 App 里那条 CANCEL_LEVEL.OVERLAY,同图片灯箱。'
  },
  'plotly-viewer.tsx': {
    dialogs: 1,
    focus: 'return',
    note:
      '```plotly 的全屏活图(P1)。不是单独一层:由 mermaid-viewer.tsx 的 MermaidViewer 分派进来,' +
      'App 接线(Esc、退场)和 mermaid 那块是同一套。根节点 tabIndex=-1 接焦点,走 useFocusReturn,`open` 传 `!leaving`。'
  },
  'panel-help.tsx': {
    dialogs: 1,
    focus: 'n/a',
    note: '「这块面板能按什么」。它**故意不拿焦点**(文件里那段注释:面板一弹出来就把焦点吸走会让层栈塌回 global)。'
  },
  'task-quickadd-fab.tsx': {
    dialogs: 1,
    focus: 'return',
    note:
      '待办右下角 FAB 展开的批量录入框(2026-11-09)。常驻挂载、靠 `open` 切换,走 useFocusReturn(qaRef, open);' +
      '从 FAB 点开时来处(FAB 本身)已被换掉,由 tasks.tsx 的 onClose 兜底 parkFocus。Esc 走 CANCEL_LEVEL.OVERLAY。'
  },
  'turn-diff.tsx': {
    dialogs: 1,
    focus: 'todo',
    note:
      '「这一轮的改动」弹窗(2026-11-19)。里面的暂存/丢弃按钮、逐行评论框会拿焦点,关窗时没还。' +
      '没接 useFocusReturn 的原因:唯一的入口是 ⛁ 浮层里那颗「逐块看」,弹窗一开浮层就收了 —— ' +
      '来处已经不在文档里,returnFocusTo 的闸①必判失败,接上也是假接。真要还得先定一个兜底落点' +
      '(输入框?⛁ 那颗钮?),那是交互决定。Esc 走 CANCEL_LEVEL.OVERLAY。'
  },
  'task-quick-detail.tsx': {
    dialogs: 1,
    focus: 'return',
    note:
      '排期看板点卡片弹的精简详情浮卡(2026-11-09 方案 A)。挂载即开,**不抢焦点** —— 开着时方向键照旧在卡片间走,' +
      '浮卡跟着选中换实例(key=id)。走 useFocusReturn(ref),来处就是被点 / 被方向键选中的那张卡;' +
      '另有按 data-bid 重找的兜底(改了「计划」卡挪列、旧节点没了的情况)。Esc 走 tasks.tsx 的 SUBPANEL 那条。'
  },
  'integrations.tsx': {
    dialogs: 1,
    focus: 'return',
    note:
      '外部集成的通用模态(IntegModal,2026-12-18):表单 / 搜索 / 确认卡都画在这一块里。挂载即开、卸载即还,' +
      '走 useEscClose(Esc 在 CANCEL_LEVEL.OVERLAY);同文件的提示条是 role="status",不抢焦点、不算浮层。'
  },
  'string-edit.tsx': {
    dialogs: 1,
    focus: 'return',
    note: '单独改一个字符串的框(⌥M x e):走 useFloater,收起后光标回到原来那份正文。'
  },
  'plugin-terminal.tsx': {
    dialogs: 1,
    focus: 'return',
    note:
      '插件 terminal.open 弹的终端浮层(2026-12-20,插件化第 3 期)。和 overlays.tsx 的登录终端同一个理由:' +
      'xterm 的隐藏 textarea 一定拿走焦点,所以走 useFocusReturn(rootRef, true),挂载即开、卸载兜底。'
  },
  'butler-hub.tsx': {
    dialogs: 1,
    focus: 'todo',
    note:
      '助理抽屉。它确实会把焦点抢进自己的输入框,收起时没还 —— 但它不是"弹出来一下"的浮层' +
      '(常驻、鼠标悬停展开、有 autohide 的一整套时序),接之前要先想清楚"收起"在它这儿是哪一刻。' +
      '2026-09-21 登记为已知缺口,不是遗漏。'
  }
}

const SRC = new URL('.', import.meta.url).pathname

/** 只留代码。注释里提到 `role="dialog"` 的地方不算数(magit-overlay / which-key 各有一处)。 */
function codeOnly(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1')
}

/** 递归收集 `src/renderer/src` 下的 tsx(跳过测试本身)。 */
function tsxFiles(dir: string, prefix = ''): string[] {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules') continue
    const rel = prefix ? `${prefix}/${e.name}` : e.name
    if (e.isDirectory()) out.push(...tsxFiles(join(dir, e.name), rel))
    else if (e.name.endsWith('.tsx') && !e.name.endsWith('.test.tsx')) out.push(rel)
  }
  return out
}

const found = new Map<string, { dialogs: number; src: string }>()
for (const rel of tsxFiles(SRC)) {
  const src = codeOnly(readFileSync(join(SRC, rel), 'utf8'))
  const n = src.match(/role="dialog"/g)?.length ?? 0
  if (n > 0) found.set(rel, { dialogs: n, src })
}

describe('浮层登记册 · 每一块浮层的焦点归还都要有个答案', () => {
  it('册子里的文件和源码里真有 role="dialog" 的文件是同一批', () => {
    expect([...found.keys()].sort()).toEqual(Object.keys(REGISTRY).sort())
  })

  it('每个文件里 role="dialog" 的块数和册子对得上 —— 新增一块就要回来登记', () => {
    const actual = Object.fromEntries([...found].map(([k, v]) => [k, v.dialogs]))
    const registered = Object.fromEntries(Object.entries(REGISTRY).map(([k, v]) => [k, v.dialogs]))
    expect(actual).toEqual(registered)
  })

  it('登记成"接了"的,源码里真有那行**调用** —— 登记了却没接是比漏接更坏的假绿', () => {
    // ⚠️ 判据是**调用形**(带左括号),不是"出现过这个名字"。这条 2026-09-21 收紧过一次,
    //    起因是 settings.tsx 给了一条假绿:那个文件里有 `useEscClose` 的**定义**、两块模态
    //    却各写各的 useCancelable,一处都没调它 —— 按名字查当然是绿的,而那两块模态是全仓
    //    唯独没有焦点归还的两块。`useEscClose(` 还不够(定义本身也长这样),所以要
    //    `useEscClose('`:调用一定先递一个字符串 id 进去,声明那行递的是 `id: string`。
    const missing = [...found]
      .filter(([rel]) => REGISTRY[rel]?.focus === 'return')
      .filter(([, v]) => !/useFocusReturn\(|useFloater\(|useEscClose\('/.test(v.src))
      .map(([rel]) => rel)
    expect(missing).toEqual([])
  })

  it('每一条都写了理由', () => {
    const blank = Object.entries(REGISTRY)
      .filter(([, v]) => v.note.trim().length < 10)
      .map(([k]) => k)
    expect(blank).toEqual([])
  })
})
