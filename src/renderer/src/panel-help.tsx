// **「这块面板能按什么」** —— emacs 的 `C-h m`(describe-mode)。
//
// ── 它回答的是第几个问题 ────────────────────────────────────────────────────
// 本仓现在有四块面板讲键位,**一块只回答一个问题**(这条纪律写在 shared/keybinds.ts:371):
//   · `⌥M`          我刚按了前缀,接下来按什么      → which-key,**这一轮一行没动**
//   · `?` / `⌥M h m` 我此刻这块地方能按什么         → **就是这块**
//   · `⌥M h k`      我刚按的这记键是什么            → describe-key
//   · `⌥M h b`      全表                            → 设置 → 输入 → 快捷键
//
// ⚠️ 上面第二行是**两条路通向同一块面板**,缺一不可:`?` 顺手,但它故意没登记在 text 层
//    (那儿 `?` 必须打得出来,见 renderer/emacs/bare-keys.ts);`⌥M h m` 带前缀,于是输入框、
//    Monaco、终端里都按得动 —— 而那些地方恰恰是"这儿能按什么"最难回答的地方。
//
// ── 两段:单键在上,命令键在下 ───────────────────────────────────────────────
// 上面是这块地方自己的裸键(use-keymap.ts 登记的),下面是**只在这一层算数**的命令键
// (⌃ / ⌥ / ⌘ 那些)。任何地方都能按的不列 —— 那是全表(⌥M h b)的事,混进来的话真正
// 属于这儿的几条会被淹掉。输入框、编辑器没有裸键,却有三十多条命令键:只画上半段,
// 这两处就会答成「没有专属键位」。一条命令有好几种按法的都列:第一种画成键帽,其余跟在名字后面。
//
// 编辑器那张有四十来行,一屏装不下:开着的时候空格 / ⌃V / ⌃N / 方向键归它滚,`/` 打字过滤。
//
// ⚠️ **不要把这块的内容并进 which-key**。试过那个方向:在 ⌥M 面板顶上加一组「这块面板里」。
//    它同时破坏两件事 —— which-key 的内容会跟着焦点变(同一块面板每次弹出来长得不一样,
//    空间记忆当场作废),而且回答的问题从一个变成两个。
//
// ── 为什么是浮层而不是常驻底栏 ──────────────────────────────────────────────
// 待办 / 历史 / 文件树三块**鼠标照样能用**,一行永久占位换来的边际价值低,
// 所以走「按 `?` 才出来」。(用户 2026-08-17 拍的板。)

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { isTerminalAltKey, TERMINAL_ALT_ACTIONS, type Command } from '../../shared/commands'
import { KEYBIND_SHORT } from '../../shared/keybinds'
import { commandsInStack, type LayerStack } from '../../shared/keymap'
import type { ConcreteLayerId, LayerId } from '../../shared/layers'
import { effectiveLeaderKeys } from '../../shared/leader'
import {
  isEmacsEditAction,
  isEmacsKillAction,
  isEmacsPointAction,
  isEmacsUndoAction,
  isIsearchAction,
  type KeybindAction
} from '../../shared/store'
import { bareKeyGlyph, bareKeyGroups, type BareKey, type BareView } from './emacs/bare-keys'
import { matchesKeyRow } from './emacs/command-match'
import { CANCEL_LEVEL, useCancelable } from './cancel-stack'
import { runContextCommand } from './context-commands'
import { pageBy, pageScreenDir } from './emacs-scroll'
import { focusLayers } from './layer-report'
import { withTextInput } from './leader-ime'
import { fullCommandArg } from './prefix-arg'
import { copyModeRows } from './term-copy-mode'
import { commandKeyLabels, eventSignature, formatSignature, kbRef } from './ui-shared'
import {
  currentLayer,
  liveKeymap,
  setPanelHelpOpener,
  shouldYield,
  subscribeKeymaps,
  type LiveKeymap
} from './use-keymap'

/** 层 → 画在标题上的人话。**少写一层编译不过** —— 漏掉的表现是标题里冒出一个英文 id。 */
const LAYER_TITLE: Readonly<Record<LayerId, string>> = {
  global: '全局',
  composer: '输入框',
  chat: '对话记录',
  editor: '编辑器',
  agedit: '批量编辑',
  filetree: '文件树',
  git: '代码库',
  magit: 'Git 状态页',
  terminal: '终端',
  diag: '诊断列表',
  tasks: '待办',
  'task-text': '待办里打字的地方',
  history: '对话历史',
  butler: '助理面板',
  perm: '权限确认',
  ask: '提问卡',
  notif: '通知中心',
  preview: '预览',
  doc: '文档',
  right: '右侧面板',
  scratch: '草稿纸',
  'scratch-result': '草稿纸的结果',
  minibuffer: '底栏',
  helm: '搜索面板',
  scroll: '翻屏',
  text: '所有正文里通用',
  'text-edit': '所有能改字的地方通用',
  'text-line': '所有打字的地方通用',
  list: '所有列表面板通用'
}

/** 命令键分组:沿用命令自己的那几族(shared/store.ts),这块地方独有的(发送、保存…)排最前。 */
const COMMAND_GROUPS: readonly { title: string; has: (c: Command) => boolean }[] = [
  { title: '移动和选区', has: (c) => isEmacsPointAction(c.id) },
  { title: '剪切和粘贴', has: (c) => isEmacsKillAction(c.id) },
  { title: '改字和撤销', has: (c) => isEmacsEditAction(c.id) || isEmacsUndoAction(c.id) },
  { title: '查找', has: (c) => isIsearchAction(c.id) }
]

/** `keys` 画成键帽;`also` 是同一条命令的别的按法。`key` 是命令 id / 动作名,过滤时也认它。 */
type HelpRow = { key: string; keys: string; also?: string; name: string }
type HelpGroup = { title: string; rows: HelpRow[] }

/** 一块面板的两种样子各有各的键时,专用的那几行单列一组。此刻不是那种样子,这一组就不画。 */
const VIEW_TITLE: Readonly<Record<BareView, string>> = { list: '只在清单里', board: '只在看板上' }

/** 只在这块地方算数、并且**按得出来**的命令键。没绑键的不列 —— 这块面板答的是「能按什么」。 */
function commandGroups(layers: LayerStack, rawLeaderKeys: Partial<Record<KeybindAction, string>> | null): HelpGroup[] {
  const k = { bindings: kbRef.current, leaderKeys: rawLeaderKeys && effectiveLeaderKeys(rawLeaderKeys) }
  const here = commandsInStack(layers).filter((c) => !c.layers.includes('global'))
  const row = (c: Command): HelpRow => {
    const [keys = '', ...also] = commandKeyLabels(c.id, k, window.api.platform === 'darwin')
    return { key: c.id, keys, also: also.join('、'), name: KEYBIND_SHORT[c.id] }
  }
  return [
    { title: '只在这儿的命令', rows: here.filter((c) => !COMMAND_GROUPS.some((g) => g.has(c))).map(row) },
    ...COMMAND_GROUPS.map((g) => ({ title: g.title, rows: here.filter(g.has).map(row) }))
  ]
    .map((g) => ({ ...g, rows: g.rows.filter((r) => r.keys) }))
    .filter((g) => g.rows.length > 0)
}

/** 终端里还归 Selena 的那几记 ⌥ 键,照当前键位画。 */
const terminalAltKeys = (): string =>
  TERMINAL_ALT_ACTIONS.map((id) => kbRef.current[id])
    .filter(isTerminalAltKey)
    .map((sig) => formatSignature(sig, window.api.platform === 'darwin'))
    .join(' ')

/** 绑着的翻屏键之外,还能翻这一块的(空格、退格是 emacs 的 Help 里那两记)。 */
const PAGE_KEYS: Readonly<Record<string, 1 | -1>> = { space: 1, pagedown: 1, 'shift+space': -1, backspace: -1, pageup: -1 }

export function PanelHelp({
  leaderKeys = {}
}: {
  /** 用户改过的前缀路径。没有直接键的命令(⌃X ⌃X、⌥M f t)要靠它画对。null = 前缀键关着。 */
  leaderKeys?: Partial<Record<KeybindAction, string>> | null
}): React.JSX.Element | null {
  // 打开的**那一瞬间**把答案定住,而不是每次渲染重新问。
  //
  // ⚠️ 这一条是有意的:答案看的是**焦点在哪儿**,而开着的时候焦点会动(点一下别处、
  //    底下那块自己挪焦点)。跟着变的话,你按 `?` 想看待办的键位,读到一半换成了别处的。
  //
  // ⚠️ **外面这一层不能省**:`snap === null` 是"关着",`snap.km === null` 是"开着,
  //    但这块地方没有单键"。两者揉成一个 null 的话,在终端 / Monaco 里按 `⌥M h m`
  //    就是一记哑键 —— 而那正是人最想问"这儿到底能按什么"的时候。答不上来也得答。
  const [snap, setSnap] = useState<{ layer: ConcreteLayerId; layers: LayerStack; km: LiveKeymap | null } | null>(null)
  const [q, setQ] = useState('')
  const boxRef = useRef<HTMLDivElement>(null)
  const findRef = useRef<HTMLInputElement>(null)
  const open = (): void => {
    if (findRef.current === document.activeElement) return // 正在过滤框里打字,别把打的清掉
    setQ('')
    setSnap({ layer: currentLayer(), layers: focusLayers(), km: liveKeymap() })
  }

  useEffect(() => {
    setPanelHelpOpener(open)
    // ⌥M h m —— 能打字的地方唯一的入口(裸键 `?` 没登记在 text 层)。
    // 两条路通向同一个 `open`,不是两份实现。
    const off = window.api.shortcuts.onDescribeMode(open)
    return () => {
      setPanelHelpOpener(null)
      off()
    }
  }, [])

  // 主进程请渲染层就地执行的那几条(M-x 里选中「发送」这类,见 context-commands.ts)。
  // 订阅放在这儿只因为这个组件整个 app 期间都挂着 —— 它和这块面板画什么没有关系。
  // 套一层 withTextInput:⌃X z 停在连按态里时输入框是只读的,重复「撤销」会被它拒绝。
  useEffect(
    () => window.api.shortcuts.onLocalCommand((raw) => withTextInput(() => void runContextCommand(raw, fullCommandArg()))),
    []
  )

  // 开着的时候,底下那块面板卸载了(切走了)就跟着收 —— 留在屏幕上就是在描述一块
  // 已经不在的面板。subscribeKeymaps 正是为这件事存在的。
  //
  // ⚠️ 问的是**答案出自的那一份**还在不在(alive),不是重新问一遍 liveKeymap() ——
  //    后者看焦点,焦点挪一下、别的面板挂上一块,都会把正读着的这一屏误收掉。
  // ⚠️ 没有单键的那一份(`⌥M h m` 在终端里按出来的)不跟着消失 —— 它说的话跟哪块面板
  //    在不在没关系。
  useEffect(() => {
    const km = snap?.km
    if (!km) return
    return subscribeKeymaps(() => {
      if (!km.alive()) setSnap(null)
    })
  }, [snap])

  // Esc 关掉。用 OVERLAY 档 —— 它盖在面板上面,该比行内编辑先被取消。
  useCancelable(CANCEL_LEVEL.OVERLAY, () => {
    if (!snap) return false
    setSnap(null)
    return true
  })

  // `q` 也关(emacs 的 help 就是这一记),`/` 过滤,翻屏键滚这一块。挂在捕获阶段并且掐掉:焦点还在
  // 底下那块地方,放过去的话 q 会把那块面板也关了、⌃N 走的是底下的行,或者在输入框里打出一个字来。
  useEffect(() => {
    if (!snap) return
    const from = document.activeElement
    const onKey = (e: KeyboardEvent): void => {
      if (e.isComposing || e.keyCode === 229) return
      const finding = e.target === findRef.current
      // 开着它的时候又叫出了 M-x:那儿的 q 是在打字。
      if (!finding && e.target !== from && shouldYield(e.target)) return
      if (!helpKey(e, finding)) return
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      // 过滤框跟着这块一起没了,焦点还给来的地方。
      if (document.activeElement === document.body) (from as HTMLElement | null)?.focus?.()
    }
  }, [snap])

  /** 这一记归这块面板吗,归就顺手做掉。 */
  function helpKey(e: KeyboardEvent, finding: boolean): boolean {
    const box = boxRef.current
    const sig = eventSignature(e)
    if (!box || !sig) return false
    if (finding && /^(shift\+)?(space|backspace|.)$/.test(sig)) return false // 过滤框里这些是在打字
    const kb = kbRef.current
    const page = pageScreenDir(e) || PAGE_KEYS[sig]
    const line = sig === 'arrowdown' || sig === kb['next-line'] ? 1 : sig === 'arrowup' || sig === kb['previous-line'] ? -1 : 0
    if (page) pageBy(box, page)
    else if (line) pageBy(box, line, 2)
    else if (sig === 'q') setSnap(null)
    else if (sig === '/') findRef.current?.focus()
    else return false
    return true
  }

  if (!snap) return null
  const { layer, layers, km } = snap
  // 只画**此刻真有实现**的那些行(liveKeymap 已经筛过一遍)。
  // 静态表里有、这块面板没实现的,列出来就是撒谎 —— 见 use-keymap.ts 的 LiveKeymap。
  const liveRows = (rows: readonly BareKey[], on?: BareView): HelpRow[] =>
    rows
      .filter((r) => r.on === on && km?.rows.some((lr) => lr.action === r.action))
      .map((r) => ({ key: r.action, keys: bareKeyGlyph(r), name: r.label }))
  const bare: HelpGroup[] = (km ? bareKeyGroups(layer) : []).flatMap((g) => [
    // 组标题只给**继承来的**那几组 —— 第一组是这块面板自己的,而标题栏刚说过它是谁,
    // 再写一遍是废行(同 which-key 撤组标题的理由)。
    { title: g.from === layer ? '' : LAYER_TITLE[g.from], rows: liveRows(g.rows) },
    ...(['list', 'board'] as const).map((v) => ({ title: VIEW_TITLE[v], rows: liveRows(g.rows, v) }))
  ])
  const match = (r: HelpRow): boolean => matchesKeyRow(q, `${r.name} ${r.key}`, `${r.keys} ${r.also ?? ''}`)
  const sections: { title: string; groups: HelpGroup[] }[] = [
    { title: '单键', groups: bare },
    { title: window.api.platform === 'darwin' ? '⌃ / ⌥ 键' : 'Ctrl / Alt 键', groups: commandGroups(layers, leaderKeys) },
    { title: '进了拷贝模式之后', groups: layer === 'terminal' ? [{ title: '', rows: copyModeRows() }] : [] }
  ]
    .map((s) => ({ ...s, groups: s.groups.filter((g) => g.rows.length > 0) }))
    .filter((s) => s.groups.length > 0)
  const shown = sections
    .map((s) => ({ ...s, groups: s.groups.map((g) => ({ ...g, rows: g.rows.filter(match) })).filter((g) => g.rows.length > 0) }))
    .filter((s) => s.groups.length > 0)
  // 空手而归也要说话。措辞要点明**这不是坏了**,并且给出去处 —— 只写「没有」的话,
  // 人第一反应是这块面板的键位没做出来。全表那条路(⌥M h b)在这儿始终是有的。
  // magit 有自己的一整套单键和自己的总菜单,这儿不知道它们,就得说去哪儿看。
  const note =
    layer === 'terminal'
      ? `键都原样交给终端,只有全局那些照旧归 Selena —— 其中不带 ⌘ 的 ⌥ 键只留 ${terminalAltKeys()}。想看全表按 ⌥M h b。`
      : layer === 'magit'
        ? '这一页自己的单键不列在这儿,在那一页里按 ? 看。'
        : sections.length === 0
          ? '这块地方没有专属键位 —— 全局那些照旧好使。想看全表按 ⌥M h b。'
          : ''

  return createPortal(
    <div className="panelhelp__scrim" onMouseDown={() => setSnap(null)}>
      <div
        ref={boxRef}
        className="panelhelp"
        role="dialog"
        aria-label="这块地方能按什么"
        // 光标进了过滤框,人站着的还是底下那块(见 layer-report.ts)。
        data-layer-transparent=""
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="panelhelp__head">
          <span className="panelhelp__title">
            {layer === 'global' ? '这块地方' : LAYER_TITLE[layer]}能按什么
          </span>
          {sections.length > 0 && (
            <input
              ref={findRef}
              className="settings__input panelhelp__find"
              type="search"
              spellCheck={false}
              placeholder="按 / 过滤"
              aria-label="按名字或键过滤"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          )}
          <span className="panelhelp__esc">
            <span className="kbd">q</span> <span className="kbd kbd--wide">Esc</span> 关掉
          </span>
        </div>
        {note && (
          <div className="panelhelp__group">
            <div className="panelhelp__grouptitle">{note}</div>
          </div>
        )}
        {sections.length > 0 && shown.length === 0 && (
          <div className="panelhelp__group">
            <div className="panelhelp__grouptitle">没找到「{q.trim()}」</div>
          </div>
        )}
        {shown.map((s) => (
          <section className="panelhelp__group" key={s.title}>
            <div className="panelhelp__title">{s.title}</div>
            {s.groups.map((g, i) => (
              <div className="panelhelp__group" key={i}>
                {g.title && <div className="panelhelp__grouptitle">{g.title}</div>}
                <div className="panelhelp__rows">
                  {g.rows.map((r) => (
                    <div className="panelhelp__row" key={r.key}>
                      {/* ⚠️ 键帽走 `.kbd` 原子,**不自画**(styles.css:7315 记着上次自画的清理成本)。
                          而且每一行都是 `--live` —— 包括继承来的那些和命令键:它们同样是此刻按下去
                          就有反应的键,几组的区别只在分组标题,不在键帽画法。 */}
                      <span className="panelhelp__cap kbd kbd--live">{r.keys}</span>
                      <span className="panelhelp__name">
                        {r.name}
                        {r.also && <span className="panelhelp__also"> {r.also}</span>}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </section>
        ))}
      </div>
    </div>,
    document.body
  )
}
