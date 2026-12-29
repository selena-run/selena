// **「这记键是什么」** —— emacs 的 `C-h k`(⌃H k、⌥M h k;只要一行答案的是 ⌃H c)。
//
// 它和提示面板(which-key)是**方向相反**的两件事:
//   · which-key 给你一张地图 —— 「接下来能按什么」
//   · 这个是指着地图上一个点问路 —— 「我按的这记是什么」
// 本仓在这之前只有前者;想知道一记键干什么,只能去设置页那张长表里翻。
//
// ── 答案不是这里算的 ────────────────────────────────────────────────────────
// 主进程算(它才知道路由会拿那记键做什么),这里只负责画。渲染层自己查一遍表得到的是
// "它以为的答案",两者一旦分岔,这个功能就成了**一个会说谎的自省** —— 那比没有它更坏。
// 主进程看不见的只有两样,留给这里补:单键(见 bareAnswer)和写死的那些键(builtinKey)。

import { CANCEL_LEVEL, useCancelable } from './cancel-stack'
import { bareKeySignature } from './emacs/bare-keys'
import { liveKeymap } from './use-keymap'
import { layersOf as LAYERS_OF } from '../../shared/commands'
import { builtinKey, KEYBIND_LABELS } from '../../shared/keybinds'
import type { KeyDescription } from '../../shared/keymap'
import type { ConcreteLayerId } from '../../shared/layers'
import { effectiveLeaderKeys } from '../../shared/leader'
import type { KeybindAction } from '../../shared/store'
import { commandKeyLabels, formatLeaderPath, kbRef } from './ui-shared'

/**
 * 层的中文名,每条都能接在「在…生效」后面。**少写一层编译不过** —— 漏掉的表现是答案里
 * 冒出一个英文 id。(panel-help.tsx 的 LAYER_TITLE 是另一套:那边说的是一块地方叫什么。)
 */
export const LAYER_NAMES: Readonly<Record<ConcreteLayerId, string>> = {
  global: '任何地方',
  composer: '输入框里',
  chat: '对话记录里',
  editor: '代码编辑器里',
  agedit: '批量编辑里',
  git: '代码库管理里',
  magit: 'Git 状态页里',
  terminal: '终端里',
  diag: '诊断列表里',
  tasks: '待办里',
  'task-text': '待办里打字的地方',
  history: '对话历史里',
  filetree: '文件树里',
  butler: '助理面板里',
  perm: '权限确认卡上',
  ask: '提问卡上',
  notif: '通知中心里',
  preview: '预览视图里',
  doc: '右边打开的文档里',
  right: '右侧面板里',
  scratch: '草稿纸上',
  'scratch-result': '草稿纸的结果里',
  minibuffer: '底栏里',
  helm: '搜索面板里',
  scroll: '当前滚动区域'
}

/**
 * 一条命令的归属层说成人话。**一条命令可以属于好几层**(「前进一个字」在编辑器 / 对话 /
 * 输入框里是同一条),那时要把它们都说出来 —— 只报一层就是在隐瞒,而这块面板的全部价值
 * 就是别隐瞒。
 */
function whereOf(layers: readonly ConcreteLayerId[]): string {
  return layers.map((l) => LAYER_NAMES[l]).join(' / ')
}

/**
 * 主进程说「没有绑任何命令」之后**再问一次渲染层** —— 那记键是不是裸键?
 *
 * ⚠️ 这一段看着像在违反文件头那条「答案不是这里算的」,其实是它的**补集**:那条纪律的
 *    理由是"主进程才知道路由会拿那记键做什么",而裸键**永不进主进程**(三条纪律之一,
 *    见 renderer/emacs/bare-keys.ts)。对裸键而言,渲染层是唯一知情的一方 —— 不问这一句,
 *    `⌥M h k` 对着待办里的 `c` 会一本正经地回答「没有绑任何命令」,而那是**假话**。
 *
 * 只认焦点所在那块、此刻**真有实现**的那些(liveKeymap 已经筛过)。焦点没被这块浮层动过 ——
 * 它不抢焦点(见下面 useCancelable 那段),所以问到的就是底下那块面板。
 */
function bareAnswer(sig: string): { title: string; note: string } | null {
  const km = liveKeymap()
  if (!km) return null
  const hit = km.rows.find((bk) => bk.keys.some((k) => bareKeySignature(k) === sig))
  if (!hit) return null
  return {
    title: hit.label,
    // 「单键」这两个字要说出来:它解释了为什么这记键**换块面板就变了意思**,
    // 也解释了为什么它在输入框里打得出来(那儿一律让路)。
    note:
      `单键 ${hit.action} · 只在${LAYER_NAMES[km.layer]}生效` +
      (/^(shift\+)?.$/.test(sig) ? ',在能打字的地方照旧是这个字。' : '。')
  }
}

/**
 * 主进程说「没绑」、或者「绑着、但在这儿按不动」的那一记,在这儿其实是什么。
 *
 * 后半句不能省:Enter 绑着「发送」,可在待办里按它是打开那一条 —— 照主进程的答案说「此刻按不动」
 * 就是假话。那条命令在别处仍然算数,所以跟在后面说一句。
 */
function hereAnswer(sig: string, desc: KeyDescription, mac: boolean): { title: string; note: string } | null {
  if (desc.kind !== 'none' && !(desc.kind === 'command' && !desc.active)) return null
  const fixed = builtinKey(sig, mac)
  const hit = bareAnswer(sig) ?? (fixed && { title: fixed.what, note: fixed.note })
  if (!hit || desc.kind === 'none') return hit
  const others = [desc.id, ...desc.alsoIn].map((id) => `${KEYBIND_LABELS[id]}(在${whereOf(LAYERS_OF(id))})`)
  return { ...hit, note: `${hit.note} 这记键还绑着:${others.join('、')}` }
}

/** 一句人话。**穷尽 switch**:联合里加一档却忘了写文案,TS 当场点名。 */
function sentence(desc: KeyDescription, chord: boolean): { title: string; note: string } {
  switch (desc.kind) {
    case 'leader':
      // 前缀键开着的话读到它就接着等下一记了,走不到这儿。
      return { title: '前缀键', note: '在设置 → 输入 → 快捷键提示面板里关着,这一记现在不做事。' }
    case 'command': {
      const where = whereOf(desc.layers)
      if (desc.active) return { title: KEYBIND_LABELS[desc.id], note: `命令 ${desc.id} · 在${where}生效` }
      // ⚠️ 「绑着但此刻按不动」必须说出来,而且要说清**为什么** —— 只说"没反应"就是本仓
      // 一直在防的那种静默失效。
      //
      // 同一记键可能在**好几层**都绑着(⌘S:编辑器里保存文件、草稿纸里存成文件)。
      // 那时只报一条就是在隐瞒,而这功能的全部价值就是别隐瞒。
      const others = desc.alsoIn
        .map((id) => `${KEYBIND_LABELS[id]}(在${whereOf(LAYERS_OF(id))})`)
        .join('、')
      return {
        title: KEYBIND_LABELS[desc.id],
        note:
          `命令 ${desc.id} · 只在${where}生效 —— 焦点不在那儿,此刻按不动` +
          (others ? `;这记键还绑着:${others}` : '')
      }
    }
    case 'family':
      return {
        title: KEYBIND_LABELS[desc.id],
        note:
          desc.id === 'digit-argument'
            ? `命令 ${desc.id} · 0-9 都算,你按的是 ${desc.digit};接着再打数字就续在后面`
            : `命令 ${desc.id} · 这一族是 1-9,你按的是 ${desc.digit}`
      }
    case 'prefix':
      return PREFIX_SAYS[desc.does]
    case 'terminal':
      return {
        title: '交给终端',
        note: `在终端里这记键归里面的程序${desc.id ? `;出了终端它是「${KEYBIND_LABELS[desc.id]}」` : '。'}`
      }
    case 'magit':
      return { title: '归 Git 状态页', note: '那一页有自己的一套键位。在那儿按 ⌃H k 再按这记键,它会告诉你。' }
    case 'helm':
      return { title: '归搜索面板', note: '面板开着时这记键归它自己,常用的几个写在它底下那一行。' }
    case 'none':
      return {
        title: '没有绑任何命令',
        note: chord ? '前缀后面没有接这一记,按了什么都不会发生。' : '这记键会照它原本的意思走(交给输入框 / 编辑器)。'
      }
    default: {
      const never: never = desc
      return never
    }
  }
}

/** 前缀按到一半时有固定意思的那几记。 */
const PREFIX_SAYS: Readonly<Record<Extract<KeyDescription, { kind: 'prefix' }>['does'], { title: string; note: string }>> = {
  cancel: { title: '取消前缀', note: '前缀键按到一半时,这一记把它撤掉。' },
  back: { title: '退一层', note: '前缀后面按错了一记时退回上一层;已经在最上面就是取消。' },
  expand: { title: '全列出来', note: '把这个前缀后面能接的键全列出来。' }
}

/** 主进程的答案优先:真按得动的那一记,它知道路由会不会吞掉。补的只有它看不见的那些。 */
const answerOf = (seq: readonly string[], desc: KeyDescription, mac: boolean): { title: string; note: string } =>
  (seq.length === 1 ? hereAnswer(seq[0], desc, mac) : null) ?? sentence(desc, seq.length > 1)

/** 同一个答案,底栏一行说完(⌃H c,emacs 的 `C-h c`)。 */
export function describeLine(seq: readonly string[], desc: KeyDescription, mac: boolean): string {
  const { title, note } = answerOf(seq, desc, mac)
  return `${formatLeaderPath(seq, mac)}:${title} —— ${note}`
}

/** 这一问之外,还能怎么按到同一条命令。 */
function alsoKeys(seq: readonly string[], desc: KeyDescription, leaderKeys: LeaderOverrides | null, mac: boolean): string[] {
  if ((desc.kind !== 'command' && desc.kind !== 'family' && desc.kind !== 'terminal') || !desc.id) return []
  const keys = commandKeyLabels(desc.id, { bindings: kbRef.current, leaderKeys: leaderKeys && effectiveLeaderKeys(leaderKeys) }, mac)
  // 编号那一族存的是 `num`,问的是具体哪个数字。
  const asked = desc.kind === 'family' ? seq.map((s, i) => (i === seq.length - 1 ? s.replace(/\d$/, 'num') : s)) : seq
  return keys.filter((k) => k !== formatLeaderPath(asked, mac))
}

type LeaderOverrides = Partial<Record<KeybindAction, string>>

export function DescribeKey({
  seq,
  desc,
  leaderKeys,
  mac,
  onClose
}: {
  /** 问的那一整串(还在等的时候 = 前缀已经按到哪儿了)。 */
  seq: readonly string[]
  /** null = 还在等下一记;有值 = 答案来了。 */
  desc: KeyDescription | null
  /** 用户改过的前缀路径;null = 前缀键关着。 */
  leaderKeys: LeaderOverrides | null
  mac: boolean
  onClose: () => void
}) {
  // 进取消链。挂载 = 开着,恒返回 true。Esc / ⌃G 收掉的是**答案**:还在等的时候它们也是被问的键,
  // 主进程当场吞掉、答出来,到不了这儿(emacs 的 `C-h k C-g` 也一样)。
  // (这块浮层自己不抢焦点 —— 抢了就把用户从他正在干活的地方拽走了,而这功能本来就该是
  //  "顺手查一下"。所以它必须走全局的取消链,不能靠自己的 onKeyDown。)
  useCancelable(CANCEL_LEVEL.OVERLAY, () => {
    onClose()
    return true
  })

  const said = desc && answerOf(seq, desc, mac)
  const also = desc ? alsoKeys(seq, desc, leaderKeys, mac) : []
  return (
    // ⚠️ 对分层透明(同 M-x 面板):这块浮层不该改变"活跃层是哪一层" —— 而答案恰恰
    // 取决于那个,改了就等于把用户的问题问歪了。它也不抢焦点,所以这条其实是双保险。
    <div className="descr" data-layer-transparent="" role="status" aria-live="polite" onMouseDown={onClose}>
      <div className="descr__box" onMouseDown={(e) => e.stopPropagation()}>
        {/* 键帽走 `.kbd` 原子(全仓同一副)。`--live` 是它的第二态「此刻按得动」——
            这里画的正是**刚刚按下去的那一串**,没有比它更 live 的了。 */}
        {seq.length > 0 && <span className="kbd kbd--live kbd--wide">{formatLeaderPath(seq, mac)}</span>}
        {said ? (
          <div className="descr__body">
            <div className="descr__title">{said.title}</div>
            <div className="descr__note">{said.note}</div>
            {also.length > 0 && <div className="descr__note">也可以按:{also.join('、')}</div>}
          </div>
        ) : (
          <div className="descr__prompt">
            {seq.length > 0 ? '这是前缀,接着按下一记' : '按一记键,我告诉你它此刻是什么'}
          </div>
        )}
      </div>
    </div>
  )
}
