// ─────────────────────────────────────────────────────────────────────────────
// magit 那一层的外壳 —— 铺满整块主区、**独立于右侧面板**的一层
// ─────────────────────────────────────────────────────────────────────────────
//
// 2026-08-17:这层壳从 EditorPane 里搬到了 App 根上(用户报的:「⌥M g s 若右侧面板没有
// 打开,会先打开右侧面板;我希望无论右侧面板是否打开都直接打开 magit 面板」)。
//
// 搬家之前它挂在 EditorPane 里,而 EditorPane 在 `{previewOpen && activeTab && …}`
// 底下(App.tsx 那个 `.pane--preview`)—— 右侧面板收起时那棵树是**整棵卸载**,不是
// CSS 隐藏。于是「叫出 magit」必然连带三个副作用:展开右侧面板、切到代码 tab、把左列
// 切成 git 档。三件事在 magit 铺满整屏之后一件都不该发生:人按 ⌥M g s 要的是 magit,
// 而 `q` 退出之后应该回到按之前的样子(emacs 里 `q` = magit-mode-bury-buffer,恢复
// 原窗口配置 —— 那正是这次要还回来的语义)。
//
// 搬到 App 根之后这一层需要的东西只剩两样,都很便宜:
//  ① `ProjectScopeProvider` 包一个 projectId(见 project-scope.ts)—— MagitBuffer 里
//     所有 IPC 都从 `useProjectGit()` 取,scope 一给就全绑好了;
//  ② 一个 `refreshKey`。从前是 EditorPane 的 `treeKey + gitKey`,这里自己订阅 ——
//     见下面那段 effect,那两条推送本来就是**按项目过滤**的。
//
// ⚠️ **不要把它做成 portal**。它是 `.panes` 的直接子节点(App.tsx 那个 `<main
//    className="panes">` 的末尾),`.panes { position: relative }` 就是它 `inset: 0`
//    的锚。从前挂在 EditorPane 里必须 portal 出来,是因为开壁纸时 `.pane--preview` 的
//    `backdrop-filter` 会成为 absolute 的包含块、把这一层缩进右半屏(用户 2026-08-14
//    报的「magit 悬浮窗口在右侧」)。现在节点本来就在 `.panes` 上,那个坑不存在了。
// ⚠️ 它是 flex 容器 `.panes` 的子节点,但 `position: absolute` 让它脱离流 —— 左右两块
//    pane 的 flex 分配一点都不受影响。别给它加 flex 属性。

import { useEffect, useState } from 'react'
import { useFloater } from '../floater'
import { Magit } from '../magit/magit'
import { useProjectFs, useProjectGit } from './project-scope'
import type { GitCommand } from '../../../shared/store'

export interface MagitOverlayProps {
  /** 正在演退场那 0.18s(App 的 `useLeaving` 给)。见 styles.css 的「退场」段。 */
  leaving: boolean
  /** `q` / 点到这一层外面 —— 收掉这一层。 */
  onQuit: () => void
  /** 在编辑器里打开**项目相对**的这个文件(MagitBuffer 已从仓库根相对换算过来,见那边的同名
   *  prop;2026-11-07 之前这里写「仓库根相对」,那是 bug)。这是唯一一处 magit 会去动右侧面板的
   *  地方 —— 人明确说了"我要看这个文件",那时才需要编辑器。 */
  onOpenFile: (projectRelPath: string, line?: number) => void
  /** 前缀键 `⌥M g *` 那七条的落点(这一层挂载期间登记)。 */
  cmdRef: { current: ((command: string) => void) | null }
  /** 这一层挂载**之前**就到了的那一条命令。 */
  pendingCommand: { current: GitCommand | null }
  /** 经典面板的「⋯」交办过来、要直接打开的那张菜单(magit 原名)。 */
  pendingMenu: { current: string | null }
}

export function MagitOverlay({
  leaving,
  onQuit,
  onOpenFile,
  cmdRef,
  pendingCommand,
  pendingMenu
}: MagitOverlayProps): React.JSX.Element {
  const fs = useProjectFs()
  const git = useProjectGit()
  /**
   * **这一层的四件事**,一次登记完(floater.ts)。`open` 传 `!leaving` —— 退场那 0.18s 里
   * 它不该再抢 z 序、不该再算一层、焦点该已经还回去了。
   *
   * ① z 序:待办/草稿/magit 三者里谁最近打开/重新聚焦,谁盖在最上面(原来草稿纸写死 +1、
   *    永远最高,见 floater-front.ts 文件头)。
   * ② 层:`magit`,`anchorInChild` —— 锚点 `data-focus-region="magit"` 挂在 magit.tsx 那块
   *    真正拿焦点的 buffer 上。这里只登记身份。
   * ③ 焦点归还:emacs 里 `q` 就是 `magit-mode-bury-buffer`,**恢复原来的窗口配置**,这是
   *    那句话的焦点那一半。不还的话焦点掉在 body 上,层栈塌成 `['global']`,回到底下那块
   *    面板之后它的局部键位一记都不认(得先拿鼠标点一下)。而 magit 的动作全是裸键,
   *    "看得见、按不动"正是这个文件警告过的那种状态。
   *
   * ⚠️ **不传 `cancel`,这是有意的**(2026-09-20 用户决定,cancel-stack.ts 的 Entry.region
   *    那段写着理由):magit 的 Esc 从来不走"整块面板关掉"这条路 —— 点外面才关,Esc 只驱动
   *    它自己那条独立的三级退出链(下面「为什么不用 useDismiss」那段)。进取消链 + 打上
   *    region 标只会让"聚焦优先"那段逻辑去抢它已经调好的内部顺序。
   */
  const fl = useFloater({
    id: 'magit',
    open: !leaving,
    layer: { kind: 'region', layer: 'magit', anchorInChild: true },
    front: true
  })
  const rootRef = fl.rootRef
  /**
   * 「外面变了,这一屏跟着重读」的计数。从前是 EditorPane 的 `treeKey + gitKey`,搬家之后
   * 自己订阅 —— 两条推送本来就按项目过滤过(见 project-scope 的 onChanged),而这一层的
   * scope 就是它显示的那个项目。
   *
   * 为什么两条都要:一次 commit **只动 `.git`**,工作区一个字节都不变,换不到一个 fs 事件;
   * 反过来在终端里改文件不动 `.git`。漏掉哪一条,都是"提交完/改完面板还挂着旧的那一屏"
   * (editor/index.tsx 那两个 key 分开的理由,原文记在那儿)。
   *
   * ⚠️ **`fs.watch()` 要调,但不能 `unwatch()`**。主进程那张表按 `${senderId}:${projectId}`
   *    单键、**不是引用计数**(见 main/fs-ipc.ts:434 那条教训:按 sender 单键会静默关掉兄弟
   *    面板的 watcher)。这一层退场时 unwatch,会把还挂着的常驻编辑器面板的 watcher 一起
   *    掐掉 —— 表现是那块面板从此不再自己刷新,而且没有任何报错。重复 watch 是安全的
   *    (主进程重建那一个 watcher,两边的 onChanged 照旧都收得到)。
   */
  const [refreshKey, setRefreshKey] = useState(0)
  useEffect(() => {
    fs.watch()
    const bump = (): void => setRefreshKey((k) => k + 1)
    const off = fs.onChanged(bump)
    const offGit = git.onChanged(bump)
    return () => {
      off()
      offGit()
    }
  }, [fs, git])

  /**
   * **鼠标按在这一层外面 = 退出**(2026-08-16 用户报的:点外面之后它既不关、也不再吃键)。
   *
   * 三选一里选的是"点外即退",不是"焦点锁死在里面":
   *  ① 这块 buffer **没有丢得掉的本地状态** —— 每一行都是从 git 现读的,折叠状态和光标位置
   *    重开就重建。代价只有一次 `git status`,而"关错了"的代价是零;
   *  ② 锁死做不彻底:标题栏**故意**不在这一层下面(styles.css 那条注释写着盖住标题栏等于
   *    把人锁在弹窗里)。那就必然存在"点得到、却把焦点带走"的地方;
   *  ③ 焦点不在自己身上的 magit 是一块**会撒谎的界面**:它的动作全是裸键,焦点跑了之后
   *    敲 `s` 不是暂存,是把字母打进背后的输入框(magit 自己那段挂载即抢焦点的注释写着
   *    "比没反应更坏")。留着一块看得见、按不动的面板,正是本仓最不能要的那种状态。
   *
   * ⚠️ 捕获阶段挂在 window 上,不是这一层自己的 onMouseDown —— 这一层之外(标题栏)那一片
   *    同样要算"外面",而那些节点根本不在这棵树里。
   * ⚠️ 面板 2026-08-17 改成**铺满**之后这段照旧管用,而且正是靠上面那一条:"外面"从前是
   *    那圈半透明遮罩,现在只剩**标题栏**(项目切换、用量药丸都在那儿)—— 而判据一直是
   *    `closest('.magit-overlay__panel')`,一个字都不用改。别因为"遮罩没了"就来删这段
   *    effect:那会把 ③ 那块会撒谎的界面放回来。
   * ⚠️ 用 mousedown 不用 click:click 要等抬手,中间人已经在别处开始拖动了。
   * ⚠️ **不 preventDefault** —— 点标题栏那颗按钮时,关掉 magit 和按下那颗按钮都该发生。
   * ⚠️ 退场那 0.18s 里不再监听:那时人已经在关它了,再收一记 mousedown 是重复的。
   *
   * ⚠️ **故意不用 `use-dismiss.ts` 的 `useDismiss`**(P2-3 的排查笔记,别被那份计划文档
   * 里点了这一处的名就顺手"补完"):那个 hook 把「点外面关」和「Escape 关」焊在一起
   * (内部无条件登记一条 `CANCEL_LEVEL.OVERLAY` 的 useCancelable,一按 Escape 就返回
   * true)。而这一层包着的 `Magit` **自己有一条独立的取消**(菜单退一级 → 提问 → 搜索 → 选区,
   * 见 magit/host.ts 的 `cancel`)也注册在同一个
   * `CANCEL_LEVEL.OVERLAY`。子组件先于父组件挂载效果(React 的 passive effect 是
   * 自底向上提交的),所以 `Magit` 的那条会先注册、拿到更小的 seq;
   * `useDismiss` 挂在这一层(父组件)会后注册、seq 更大——而"同层内后挂载的先取消"
   * (见 cancel-stack.ts 的 `fireCancel`),意味着 `useDismiss` 那条无条件 `return true`
   * 的 Escape 处理会**抢在** 它的判定之前吃掉每一次 Escape,不管
   * transient 是不是开着的,整层直接被关掉。
   * 另外 `useDismiss` 的 pointerdown 监听器还会顺手置上 `data-popover-open`(临时关掉
   * 标题栏的拖拽区,给一般下拉用的)——那对短命的下拉合理,但 magit 常常一开一整段时间,
   * 会让人在此期间完全拖不动窗口,是另一层不该嫁接的副作用。
   * 所以这里的手写实现**照旧保留**,不改成 `useDismiss`——上面两条副作用都不是"多余的
   * 防御",而是会实打实地破坏这一层已经调好的行为。
   */
  useEffect(() => {
    if (leaving) return
    const onDown = (e: MouseEvent): void => {
      const t = e.target
      if (t instanceof Element && t.closest('.magit-overlay__panel')) return
      // magit 叫出来的那条问话栏是**全局 minibuffer**(渲染在 App 根上,不在这一层里)——
      // 开着的时候一律不处理:点它是在跟 magit 说话,而这时 Esc 也归它管(取消链最内一档)。
      if (document.querySelector('.minibuf')) return
      onQuit()
    }
    window.addEventListener('mousedown', onDown, true)
    return () => window.removeEventListener('mousedown', onDown, true)
  }, [leaving, onQuit])

  return (
    /* 两层 div 都留着,各有一份活:动画挂外层(`.magit-overlay` 的入场/退场),定位锚在内层
       (`.magit-overlay__panel` 的 `position: relative` —— transient / helm / minibuffer
       三块浮层贴它定位,少了它们会跑到屏幕角上,而且**不报错**)。e2e 那几支探针的常量
       就是 `.magit-overlay__panel`。
       ⚠️ `role="dialog" aria-modal="true"` 照旧:焦点收在里面、Esc / q 才出得去 —— 铺满
       之后这个语义只有更强,别因为"看起来像一个普通面板了"就摘掉。 */
    <div
      ref={rootRef}
      className={`magit-overlay${leaving ? ' is-leaving' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label="代码库管理(magit)"
      style={{ zIndex: fl.zIndex }}
    >
      <div className="magit-overlay__panel">
        <Magit
          refreshKey={refreshKey}
          onOpenFile={onOpenFile}
          onQuit={onQuit}
          cmdRef={cmdRef}
          pendingCommand={pendingCommand}
          pendingMenu={pendingMenu}
        />
      </div>
    </div>
  )
}
