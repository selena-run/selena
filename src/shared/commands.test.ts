// 命令注册表的闸。
//
// 这张表的价值全在「它和别处不走散」——所以断言几乎全是**双向**的:
// 不只是「表里每一条都合法」,还有「别处有的这里一条都不能少」。单向断言在本仓栽过
// (加一块面板 / 加一条 git 命令时漏掉某张派生表,表现是静默失效不是报错)。

import { describe, expect, it } from 'vitest'
import {
  COMMANDS,
  CONTEXT_LAYERED_ACTIONS,
  LAYER_IDS,
  MINIBUFFER_READING_ACTIONS,
  commandById,
  isCommandId,
  layersOf,
  numberedCommand,
  parseLocalCommand,
  parseRunCommand,
  readsMinibuffer,
  refusedCommand,
  REPEATABLE_ACTIONS,
  type LayerId
} from './commands'
import { KEYBIND_LABELS } from './keybinds'
import type { ConcreteLayerId } from './layers'
import { commandsInStack, resolveKey } from './keymap'
import {
  ARG_ACTIONS,
  CODE_ACTIONS,
  EMACS_EDIT_ACTIONS,
  EMACS_KILL_ACTIONS,
  EMACS_POINT_ACTIONS,
  EMACS_UNDO_ACTIONS,
  GIT_COMMANDS,
  ISEARCH_ACTIONS,
  KEYBIND_ACTIONS,
  KEYBIND_KINDS,
  LINE_ACTIONS,
  TEXT_ACTIONS,
  MINIBUFFER_ACTIONS,
  POINT_EDGE_OK,
  POINT_LINE_OK,
  defaultKeybindings,
  type KeybindAction
} from './store'

describe('命令注册表', () => {
  it('id 不重复', () => {
    const ids = COMMANDS.map((c) => c.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('每条都有非空中文名', () => {
    for (const c of COMMANDS) {
      expect(c.label, `命令 ${c.id} 没有中文名`).toBeTruthy()
    }
  })

  it('每条的 layers 都非空、都在 LAYER_IDS 里、且没有重复', () => {
    const known = new Set<string>(LAYER_IDS)
    for (const c of COMMANDS) {
      // 空数组 = 这条命令**永远不可能生效**(commandsInStack 的 some 恒假),而且没有任何报错。
      expect(c.layers.length, `命令 ${c.id} 一层都不属于 —— 它永远按不动`).toBeGreaterThan(0)
      for (const l of c.layers) expect(known.has(l), `命令 ${c.id} 的层 ${l} 不认识`).toBe(true)
      // 重复不会出错,但会让 resolveKey 在同一层白扫两遍,而且是"表被手改坏了"的信号。
      expect(new Set(c.layers).size, `命令 ${c.id} 的 layers 里有重复`).toBe(c.layers.length)
    }
  })

  // ★ 终端安全。emacs 那批命令(⌃A ⌃E ⌃K ⌃W ⌃Y ⌃S…)在终端里全是 readline / 流控的键:
  //   ⌃S 是 XOFF(冻住输出)、⌃A 是行首、⌃W 是删一个词。主进程一旦替终端接管其中任何一记,
  //   表现就是"终端里这个键坏了",而且没有任何报错。
  //
  //   判据故意写成**白名单式的反向断言**:不是"emacs 命令别碰终端"(那要先定义谁是 emacs
  //   命令,一张会漏的名单),而是「**终端层里除了下面这几条,谁都不许出现**」。
  //   加一条新命令时手滑写上 'terminal',这条当场红。
  it('★ 终端层里只有具名的那几条 —— 其余一律不许伸手进去', () => {
    // 拷贝模式只作用在终端上,不归这层归哪层。它进得来,靠的是下面那句:没有直接键。
    const ALLOWED_IN_TERMINAL: readonly KeybindAction[] = ['terminal-copy-mode']
    for (const id of ALLOWED_IN_TERMINAL) expect(defaultKeybindings('darwin')[id], `${id} 占了终端里的一记键`).toBe('')
    const intruders = COMMANDS.filter((c) => c.layers.includes('terminal') && !ALLOWED_IN_TERMINAL.includes(c.id))
    expect(
      intruders.map((c) => c.id),
      '这些命令把手伸进了终端层 —— 终端里那些键是 shell 的(⌃S 是 XOFF、⌃A 是行首)'
    ).toEqual([])
  })

  // ── 与 store / keybinds 的双向对齐 ──────────────────────────────────────────

  it('★ 覆盖全部 KEYBIND_ACTIONS,且不多不少', () => {
    // 少了 = 那个动作在 M-x 里搜不到、录不进宏;
    // 多了 = 表里有一条执行不了的命令(「面板撒谎比面板不存在更糟」)。
    expect(COMMANDS.map((c) => c.id)).toEqual([...KEYBIND_ACTIONS])
  })

  it('★ 行序与 KEYBIND_ACTIONS 一致 —— M-x 面板是块空间记忆', () => {
    COMMANDS.forEach((c, i) => expect(c.id).toBe(KEYBIND_ACTIONS[i]))
  })

  it('中文名逐条取自 KEYBIND_LABELS,没有抄成第二份', () => {
    for (const c of COMMANDS) expect(c.label).toBe(KEYBIND_LABELS[c.id])
  })

  it('第一版全部 bindable —— 表里就是那 40 条', () => {
    for (const c of COMMANDS) expect(c.bindable).toBe(true)
  })

  // ★ 这一条守的是一个**具体的失效**,不是形式:走 renderer-local 的命令主进程不投递,
  //   而渲染层在**原生预览视图**拿着焦点时一个键盘事件都收不到 —— 于是那条命令在预览里
  //   彻底哑掉,没有任何报错。「切标签 / 收面板 / 推送」这类全都必须在预览里管用。
  //
  //   所以判据是**白名单**:renderer-local 只能是 emacs 那一族(它们操作的是渲染层的
  //   选区 / textarea,主进程手里根本没那个东西,而且预览里也没有正文可走)。
  //   往白名单外加一条,这里当场红 —— 那时要回答的问题是「它在预览视图里还需不需要生效」。
  //
  //   ⚠️ 2026-08-14 白名单加了第三族:**minibuffer 的历史环那两条**。同一个问题的答案是
  //   「不需要」—— minibuffer 是渲染层的一条底栏,原生预览视图里根本不会有它开着。
  //   而且它们**必须**不被投递:那个历史环是那条底栏自己的状态,主进程手里根本没有它,
  //   走通道等于主进程替 minibuffer 做了主。(2026-08-15 之前还多一条理由 —— 默认键
  //   ⌘P 和「快速打开」撞签名;搬到 ⌥P 之后不撞了,但上面那条理由一个字没变。)
  it('★ 走 renderer-local 的只有 emacs 那几族 + minibuffer 历史,别的一条都不许', () => {
    const allowed = new Set<string>([
      ...EMACS_POINT_ACTIONS,
      ...EMACS_KILL_ACTIONS,
      // 2026-08-17 第四族:行内编辑(⌃D / ⌃T ⌥T / ⌥U ⌥L ⌥C)。同一个问题的答案和杀死环
      // 一模一样 —— 它们改的是一个 textarea 的 value,主进程手里没有那个东西;
      // 而原生预览视图里既没有输入框也没有正文,「在那儿哑掉」正是它应有的样子。
      ...EMACS_EDIT_ACTIONS,
      // 2026-09-11 第五族:撤销/重做(⌃/ ⌃⇧/)。翻的是渲染层 undo-ring.ts 那份
      // per-field 环,主进程手里同样没有;预览视图里没有输入框可撤,同上。
      ...EMACS_UNDO_ACTIONS,
      ...ISEARCH_ACTIONS,
      'isearch-toggle-word',
      ...MINIBUFFER_ACTIONS,
      // 改的是代码编辑器里那份字,同上;它们也只登记在 editor 那一层。
      'comment-line',
      'indent-region',
      ...CODE_ACTIONS,
      ...LINE_ACTIONS,
      ...TEXT_ACTIONS,
      // 攒着的那个数在渲染层,和它后面那条命令在一处;预览里没有认得它的命令。
      ...ARG_ACTIONS
    ])
    const local = COMMANDS.filter((c) => c.deliver !== 'channel' && !allowed.has(c.id)).map((c) => c.id)
    expect(
      local,
      '这些命令改走了 renderer-local —— 原生预览视图拿着焦点时它们会彻底哑掉'
    ).toEqual([])
  })

  // 反过来也要钉:emacs 那两族**必须**是 renderer-local。掉回 channel 的表现是
  // 每一记 ⌃N 都要走一趟 IPC —— 不会报错,只会"键盘发涩",而那是最难被当成 bug 报的一种。
  // ⚠️ 2026-08-14 这条把 isearch 也圈进来了,而它是这条断言**最要紧**的一个成员:
  //    终端里 ⌃S 是 XOFF(冻住输出)、⌃R 是 readline 的反向历史搜索。这两记一旦被抢,
  //    表现是"在终端里按 ⌃S 什么都没发生",而人会以为是终端坏了。
  it('★ emacs 那几族全部 renderer-local,且一层 terminal / preview / global 都不沾', () => {
    for (const a of [
      ...EMACS_POINT_ACTIONS,
      ...EMACS_KILL_ACTIONS,
      ...EMACS_EDIT_ACTIONS,
      ...EMACS_UNDO_ACTIONS,
      ...ISEARCH_ACTIONS,
      ...ARG_ACTIONS // 终端里 ⌃数字 归 shell
    ]) {
      const c = commandById(a)
      expect(c?.deliver, `${a} 该走 renderer-local`).toBe('renderer-local')
      for (const bad of ['terminal', 'preview', 'global'] as const) {
        expect(c?.layers.includes(bad), `${a} 不该出现在 ${bad} 层`).toBe(false)
      }
    }
  })

  // ★ 只读的对话记录里**只有「复制选中那段」和它前面那记「接到上一条」**能用。剩下的都会改内容,而对话改不了 ——
  //   在那儿列出「剪到行尾」就是「面板撒谎比面板不存在更糟」的教科书例子。
  it('★ 对话层(只读)里只有不改内容的那两条杀死环命令', () => {
    const inChat = EMACS_KILL_ACTIONS.filter((a) => commandById(a)?.layers.includes('chat'))
    expect(inChat).toEqual(['kill-ring-save', 'append-next-kill'])
  })

  // ★ 两张子集名单互斥 —— layersOf 里那支三岔按先后分派(EDGE 在前),交叠的话后一张
  //   会被**静默**吃掉。今天不交叠不是巧合:缓冲区两头正是 POINT_LINE_OK 明确没收的那一对
  //   (单行框里 `end-of-buffer` 和 `end-of-line` 是同一个位置,见 store.ts 那段)。
  it('★ POINT_EDGE_OK 与 POINT_LINE_OK 不交叠', () => {
    const both = POINT_EDGE_OK.filter((a) => POINT_LINE_OK.includes(a))
    expect(both, `这几条同时在两张名单里,LINE 那档会被静默吃掉:${both.join(' / ')}`).toEqual([])
  })

  // ★ 「跳到两头」和 ⌃U 是 `list` 那几块面板从光标族里拿到的**全部**东西。
  //   多出任何一条都意味着有人把整族挪过去了 —— 而 `next-line`/`previous-line` 一旦过去,
  //   就会和 list-nav.ts 的 ⌃N/⌃P 叠成"一下走两格"(commands.ts 的 POINT_LAYERS 上那段)。
  it('★ 行列表面板和文档预览里只有「跳到两头」和 ⌃U 那三条光标命令', () => {
    for (const layer of ['git', 'magit', 'tasks', 'butler', 'history', 'filetree', 'doc'] as const) {
      const got = EMACS_POINT_ACTIONS.filter((a) => commandById(a)?.layers.includes(layer))
      expect(got, `${layer} 层多拿了光标族的东西`).toEqual([...POINT_EDGE_OK])
    }
  })
})

describe('层的归属', () => {
  it('★ context 层登记完整(双向)', () => {
    // 这条是 CONTEXT_LAYERS 唯一的闸 —— 编译器管不了它,理由写在 commands.ts 那张表上面。
    const fromKinds = (KEYBIND_ACTIONS as readonly KeybindAction[]).filter(
      (a) => KEYBIND_KINDS[a] === 'context'
    )
    expect([...CONTEXT_LAYERED_ACTIONS].sort()).toEqual([...fromKinds].sort())
  })

  it('global 与 family 两类都归 global 层(数字参数除外)', () => {
    for (const a of KEYBIND_ACTIONS) {
      if (KEYBIND_KINDS[a] === 'context' || a === 'digit-argument') continue
      expect(layersOf(a), `${a} 不该离开 global 层`).toEqual(['global'])
    }
  })

  it('★ ⌃5 / ⌃- 到得了的地方 = ⌃U 到得了的,再加底栏和搜索面板', () => {
    const more = new Set<LayerId>([...layersOf('universal-argument'), 'minibuffer', 'helm'])
    for (const a of ARG_ACTIONS) expect(new Set(layersOf(a)), a).toEqual(more)
  })

  it('context 那几条各自落在自己那块界面上', () => {
    const expected: Partial<Record<KeybindAction, readonly LayerId[]>> = {
      send: ['composer'],
      'cycle-mode': ['composer'],
      'composer-history-prev': ['composer'],
      'composer-history-next': ['composer'],
      // ⚠️ **两个层**:编辑器正文里能按,文件树里也能按。文件树是 2026-08-17 新加的层,
      //    而它**不继承** editor(继承会顺着 text-edit 把光标那一族也拖过去,
      //    详情记在 layers.ts 的 `filetree` 那段)—— 所以这两条命令自己声明两层。
      // ⓘ `doc` 是 2026-09-14 补的第三个层:「代码」tab 里那份渲染出来的 md 现在是一块
      //   `data-focus-region="doc"` 的区域(⌘F 要用),而锚点就近取一个 —— 人在读 md 时
      //   活跃层从 editor 翻成了 doc。不补这一格,⌘S / ⌘N 在那儿当场按不动(实打实的倒退)。
      //   补得起是因为这两条的执行器认的是 `editorRefsFor(pid).cmd`,和焦点在哪儿无关。
      'save-file': ['editor', 'agedit', 'filetree', 'doc'],
      'new-file': ['editor', 'filetree', 'doc'],
      'page-down': ['scroll'],
      'page-up': ['scroll'],
      // ⚠️ **三个层,而且是手写的三个,不是 `['text']`**(2026-09-04 立 ⌘F 时争的):
      //  · 抽象层 `text` 会把 `editor` / `scratch` 一起带进来 —— 那两块底下是 Monaco,
      //    它有自己的查找框(⌃S),再叠一条我们的栏是两个查找框抢同一记键;
      //  · 而 `text` **带不进** `preview`:那一层的 LAYER_PARENTS 是空的(它不是文本层,
      //    底下是原生 WebContentsView)。而预览容器恰恰是这条命令存在的**唯一理由**
      //    —— ⌃S / swoop 在那儿一个字都搜不到。
      // ⚠️ `tasks`(2026-09-04 加的第四层)是个**例外中的例外**:它在表里,但它这一档
      //    根本不开那条查找栏 —— 待办面板自己就有一个「搜标题」框,⌘F 是把光标送进那个框
      //    (App.tsx 的 focusFindInput,接线由 find-wiring.test.ts 钉着)。登记它是为了让
      //    这记键在待办面板上**能被路由到**,不是为了多一条栏。
      // 一句话:这四个层是按"哪块界面上有能搜的东西、而且 ⌘F 该在那儿有个去处"点出来的。
      // ⚠️ 这里写的顺序是 **expandLayers 归一之后**的(按 LAYER_IDS 的下标:
      //    composer → chat → tasks → preview → doc),不是 CONTEXT_LAYERS 里那条声明的字面顺序。
      // ⓘ `doc` = 右面板里那份**渲染层自己画的**文档(md 文件预览 / 方案),2026-09-14 补。
      //   它和 `preview`(原生 WebContentsView)是同一块面板上的两种东西,找法完全不同。
      'find-in-page': ['composer', 'chat', 'tasks', 'preview', 'doc'],
      // ⌘E 放大/收起输入框:只在对话这一侧。**不许有 editor / scratch** —— 编辑器里 ⌘E 是
      // Monaco 的「用选中的字查找」,登记进去主进程就会把那一记吞掉。
      'toggle-composer-big': ['composer', 'chat'],
      'prev-prompt': ['chat'],
      'next-prompt': ['chat']
    }
    for (const [action, layers] of Object.entries(expected)) {
      expect(layersOf(action as KeybindAction), `${action} 的层不对`).toEqual(layers)
    }
  })

  it('★ 没有一条 context 命令走到 layersOf 的兜底分支', () => {
    // layersOf 的 `?? ['global']` 是兜底不是设计 —— 这条断言就是不让那条兜底真的被用上。
    //
    // ⚠️ 判据是「**在不在登记表里**」,不是「层是不是 global」。
    //    2026-08-14 之前写的是后者,前提是"context 类的层一定不是 global" —— 那个前提被
    //    `cancel`(C-g)打破了:它是 context 类**而且**归 global 层。它之所以是 context,
    //    不是因为作用域窄,而是因为它不能被主进程发走(终端里 ⌃G 得让得掉)。
    //    照旧断言"层不是 global"的话,这条会红在一个完全正确的设计上。
    const registered = new Set<string>(CONTEXT_LAYERED_ACTIONS)
    for (const a of KEYBIND_ACTIONS) {
      if (KEYBIND_KINDS[a] !== 'context') continue
      expect(registered.has(a), `${a} 没登记在 CONTEXT_LAYERS 里,会掉进 global 兜底`).toBe(true)
    }
  })

  // magit 从 `git` 层里单分出来只为一件事:⌃X 归它自己(shared/leader.ts 的 yieldTo)。
  // 别的命令和键一条都不能跟着丢 —— 丢了的表现是"在 magit 里某个键忽然不灵",没有任何报错。
  it('★ magit 里能用的命令、每一记直接键的归属,和改动列表那一层一模一样', () => {
    const ids = (layer: 'git' | 'magit'): string[] => commandsInStack(['global', layer]).map((c) => c.id)
    expect(ids('magit')).toEqual(ids('git'))
    const kb = defaultKeybindings('darwin')
    for (const sig of new Set(Object.values(kb))) {
      if (sig) expect(resolveKey(sig, ['global', 'magit'], kb), sig).toBe(resolveKey(sig, ['global', 'git'], kb))
    }
  })
})

// ── 递归 minibuffer 的闸(emacs 的 enable-recursive-minibuffers,出厂 nil)──────────
//
// 这一族守的是判据的**两边**:该拦的四条拦住了,而"顺手多拦"的那些一条都没被拦。
// 后者才是这张表真正的风险面 —— 多拦一条的表现是"在底栏问话时某个命令莫名其妙按不动"。
describe('readsMinibuffer', () => {
  it('会再开一个问话框的那五条,都在表里', () => {
    // 每一条都能指到一个真实的读输入调用点,不是凭感觉列的:
    expect(readsMinibuffer('quick-open'), '项目里找文件(projectile-find-file)').toBe(true)
    expect(readsMinibuffer('run-command'), 'M-x 面板').toBe(true)
    expect(readsMinibuffer('macro-save'), "App.tsx 的 readString『给这个宏起个名字』").toBe(true)
    expect(readsMinibuffer('macro-play-n'), "App.tsx 的 readNumber『重放几遍?』").toBe(true)
    expect(readsMinibuffer('macro-play-saved'), "App.tsx 的 completingRead『放哪个存过的宏』").toBe(
      true
    )
  })

  it('★ 只拦「自己要读一句输入」,不拦「抢焦点」', () => {
    // 这条钉住判据的边界。名单里每一条都**确实会换焦点**,但都不问话 ——
    // 拦了它们就等于在底栏问话时把半个应用变成哑键。逐条的理由在 commands.ts 那段注释里。
    const focusButNotAsking: KeybindAction[] = [
      'git-commit', // editor/git.tsx:570 —— msgRef.focus(),说明框里打字,不问话
      'git-branch', // editor/git.tsx:591 —— 展开菜单 + 焦点落到第一个分支上
      'new-file', // 文件树里的内联输入框,不是 minibuffer
      'scratch-save-junk', // 自动生成文件名(同 open-junk-file),压根不问
      'describe-key', // read-key-sequence —— 读一记按键,emacs 里在 minibuffer 中用得了
      'avy-jump', // read-char,同上
      'focus-input',
      'focus-git',
      'open-settings',
      'toggle-scratch'
    ]
    for (const a of focusButNotAsking) {
      expect(readsMinibuffer(a), `${a} 不问话,不该被拦`).toBe(false)
    }
  })

  it('表里没有第九条 —— 加一条必须在这儿说明理由', () => {
    // 故意写死数量:这张表是"拦下用户按得动的命令",每长一条都该有人看一眼。
    // 2026-08-17 从 4 抬到 7:helm 的三条入口(今天的 ⌥M b b / ⌥M r l / ⌥M /)进来了 ——
    // 它们和 quick-open / run-command 是同一个形状(开一块贴底面板、焦点进它自己的输入框),
    // 底栏正问着话的时候再开一块出来,两块面板会叠在同一条底栏上。
    // 同日再抬到 8:四期的 `helm-ag`(⌥M p s)是同一个形状的第八条。
    // 2026-09-05 再抬到 9:`macro-play-saved`(⌥M k l)开 completingRead『放哪个存过的宏』。
    // 2026-09-08 再抬到 10:`jump-list`(⌥M j l)开的是一块正经 helm(「走过的位置」)——
    // 判据和 `helm-resume` 那条逐字相同:**它会让你落进一个要打字的地方**,而底栏正问着话
    // 的时候再开一块出来,两块会叠在同一条底栏上。
    // 2026-09-18 再抬到 11:`switch-project`(⌥M p p)同样开的是一块正经 helm(「切换项目」)。
    // 同日到 12:`rename-project`(⌥M p R)开 readString『给这个项目起个名字』。
    // 2026-09-19 到 15:`run-test` / `run-build` / `run-dev`(⌥M p T / p c / p u)。
    // 这三条是表里**唯一"有时候才读"**的 —— 一档只有一条命令时它们直接跑、不开面板。
    // 收进来是故意偏保守(理由写在 READS_MINIBUFFER_ACTIONS 那三行上)。
    // 2026-10-31 到 16:`session-files`(⌥M f r)开的是一块正经 helm(「本对话文件」)。
    // 2026-12-25 到 19:`rename-chat` 开 readString、`pick-skin` 开 completingRead(都只从 M-x 叫)。
    // 同日到 20:`write-file`(⌃X ⌃W)在底栏问存到哪儿。
    // 同日到 22:`helm-ag-at-point`(⌥M *)开的就是项目搜索那块面板;`stop-command`
    // (⌥M c k)同时跑着几条命令时要问停哪一条。
    // 同日到 23:`goto-line`(⌥G g)没给行号时在底栏问跳到第几行。
    // 到 24:`view-lossage`(⌃H l)列在一块 helm 里。
    // 2026-12-26 再加五条到 29:`helm-ls-git`(⌃X ⌃L)是一块 helm;`query-replace`(⌃⌥⇧5)先问换什么、
    // 换成什么;书签三条(⌃X r m / b / l)一条问名字、两条开 helm。
    // 同日到 30:`git-stage-files`(⌥M g S)在底栏问暂存哪些文件。
    // 到 36:最近打开的 / 搜开着的文件 / 搜这个目录(⌥M p r / s b / s d)开的都是 helm;`copy-file`
    // (⌥M f c)问新名字;`clock-in` 要挑一条待办,`clock-cancel` 先问一句(⌥M a o C i / c)。
    expect(readsMinibuffer('git-stage-files')).toBe(true)
    for (const a of ['copy-file', 'clock-in', 'clock-cancel'] as const) expect(readsMinibuffer(a), a).toBe(true)
    // 到 37:`link-open-all`(⌥M x A)眼前的网址多于几个时先问一句再一起打开。
    expect(readsMinibuffer('link-open-all')).toBe(true)
    // 到 38:`align-repeat`(⌥M x a r)在底栏问按哪个正则对齐。
    expect(readsMinibuffer('align-repeat')).toBe(true)
    expect(MINIBUFFER_READING_ACTIONS).toHaveLength(38)
  })

  it('★ helm 那几条入口都在表里 —— 少一条,底栏问话时按它就会叠出第二块面板', () => {
    for (const a of ['helm-mini', 'find-file', 'helm-ls-git', 'helm-resume', 'helm-swoop', 'helm-ag', 'jump-list', 'switch-project', 'session-files', 'recent-files', 'search-open-files', 'search-dir'] as const) {
      expect(readsMinibuffer(a), a).toBe(true)
    }
  })

  it('表里每一条都是真存在的可绑命令', () => {
    const known = new Set<string>(KEYBIND_ACTIONS)
    for (const a of MINIBUFFER_READING_ACTIONS) {
      expect(known.has(a), `${a} 不在 KEYBIND_ACTIONS 里 —— 改名之后漏改了这张表`).toBe(true)
    }
  })

  it('★ minibuffer 层自己那几条不在表里', () => {
    // ⌥P / ⌥N / ⌥R 是**在底栏里**翻历史、搜历史,它们正是那一刻该按得动的东西。
    // 拦掉的话这道闸就把自己要保护的层给废了。
    for (const a of MINIBUFFER_ACTIONS) expect(readsMinibuffer(a)).toBe(false)
  })

  // 现场复原:用户在 magit 里按 `b`(问分支名)之后按 ⌥X(M-x)。
  // 这条同时钉住**根因**(⌥X 在 minibuffer 层没绑,会一路落到 global 的 run-command)
  // 和**修法**(解析照旧命中,拦在能不能发上)—— 两件事分开,正是主进程那条
  // 「解析得出来 ≠ 发得出去」的纪律。
  //
  // ⚠️ 举例的键 2026-08-17 从 ⌘P 换成 ⌥X:原来那条现场是 quick-open,而它**已经没有直接键了**
  //    (只走 `⌥M p f`,见 shared/leader.ts)。拿一个没人绑的键做"解析得出来"的例子,
  //    这条测就恒真了 —— 换成同一族里仍有直接键的那条,现场和纪律都还在。
  it('★ 底栏问着话时的 ⌥X:解析得出来,但拦得住', () => {
    const kb = defaultKeybindings('darwin')
    const inMinibuffer: ConcreteLayerId[] = ['global', 'magit', 'minibuffer']
    const resolved = resolveKey('alt+x', inMinibuffer, kb)
    expect(resolved, '⌥X 在 minibuffer 层没绑,从内往外查会落到 global 的 M-x').toBe('run-command')
    expect(readsMinibuffer(resolved!), '而这一条自己要读一句输入 ⇒ 拦').toBe(true)
    // 出了底栏,同一记键照常可用 —— 这道闸认的是层,不是把命令废了。
    expect(resolveKey('alt+x', ['global', 'magit'], kb)).toBe('run-command')
  })

  // 「项目里找文件」只走前缀树(`⌥M p f`),但它**仍然要读一句输入**,所以这道闸照旧管着它 ——
  // 主进程 routeShortcut 的 fire 分支里那句 blockedByMinibuffer 就是为它准备的
  // (盲按前缀路径不经过 resolveKey,面板不列它也拦不住"闭着眼按完三记")。
  it('★ 没有直接键不等于不用拦:quick-open 仍在这张表里', () => {
    expect(defaultKeybindings('darwin')['quick-open']).toBe('')
    expect(readsMinibuffer('quick-open')).toBe(true)
  })
})

describe('查表与守卫', () => {
  it('commandById 认识表里的每一条', () => {
    for (const c of COMMANDS) expect(commandById(c.id)).toEqual(c)
  })

  it('commandById 不认识的给 null,不抛', () => {
    expect(commandById('没有这条命令')).toBeNull()
    expect(commandById('')).toBeNull()
  })

  it('isCommandId 挡得住跨进程来的垃圾', () => {
    expect(isCommandId('git-push')).toBe(true)
    expect(isCommandId('git-nuke')).toBe(false)
    expect(isCommandId(null)).toBe(false)
    expect(isCommandId(42)).toBe(false)
    expect(isCommandId({ id: 'git-push' })).toBe(false)
    // 原型链上的东西不许放行(同 shared/nav.ts 的 isNavTarget 栽过的那个坑)。
    expect(isCommandId('constructor')).toBe(false)
    expect(isCommandId('toString')).toBe(false)
  })
})

// 白名单漏一条只是「不重复」,多一条就是「多按了一下 z,又推送了一次」。
describe('★ ⌃X z 肯重复的那些', () => {
  it('推送、提交、删除、发送、关标签、宏一条都不在', () => {
    const never: KeybindAction[] = [
      ...GIT_COMMANDS,
      'send',
      'close-tab',
      'close-right-tab',
      'macro-play',
      'macro-play-saved',
      'universal-argument',
      ...ARG_ACTIONS,
      'repeat-last'
    ]
    for (const a of never) {
      expect(isCommandId(a), `${a} 不是一条命令,这条测不到东西`).toBe(true)
      expect(REPEATABLE_ACTIONS.has(a), a).toBe(false)
    }
  })

  it('移动、删改、切换、调大小在', () => {
    for (const a of ['next-line', 'kill-line', 'undo', 'next-tab', 'pane-wider', 'font-bigger', 'zoom-in', 'scroll-other', 'prev-prompt'] as const) {
      expect(REPEATABLE_ACTIONS.has(a), a).toBe(true)
    }
  })
})

describe('按名字调命令时两个方向的载荷', () => {
  it('渲染层 → 主进程:光一个 id,或者带上「第几个」;别的一律不认', () => {
    expect(parseRunCommand('new-tab')).toEqual({ id: 'new-tab', digit: null })
    expect(parseRunCommand(numberedCommand('select-tab', 12))).toEqual({ id: 'select-tab', digit: 12 })
    for (const bad of ['no-such', 'no-such 3', 'select-tab 0', 'select-tab 100', 'select-tab x', '', 3, null]) {
      expect(parseRunCommand(bad), String(bad)).toBeNull()
    }
  })

  it('主进程 → 渲染层:「请你执行」和「我没执行」分得开', () => {
    expect(parseLocalCommand('send')).toEqual({ id: 'send', refused: false })
    expect(parseLocalCommand(refusedCommand('send'))).toEqual({ id: 'send', refused: true })
    // 不认识这个写法的一方查不到它 —— 于是什么都不做,而不是照着执行。
    expect(isCommandId(refusedCommand('send'))).toBe(false)
  })
})
