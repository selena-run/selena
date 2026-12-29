// ─────────────────────────────────────────────────────────────────────────────
// 输入框的「放大」 —— 照微信的那颗角标(RENDERER).
// ─────────────────────────────────────────────────────────────────────────────
//
// 默认那个 2 行高的输入框适合聊一句话,不适合写一段需求。微信的解法很省:输入框右上角
// 一颗**几乎看不见**的角标,鼠标停上去才变成明确的「展开」图标 —— 平时不占注意力,
// 想要的时候找得到。展开之后回车只换行(要发送就先收起),这条语义变化由占位符原地说出来。
// 键盘入口是 ⌘E(toggle-composer-big)双向切换;收起另有放大态下的右键。
// ⓘ 2026-12-15 起**不再**有「空框按发送键展开」和「Esc 收起」:Esc 在输入框里是失焦。
//
// ── 为什么按 tabId 各存各的(2026-09-27 从"全局共用一份"改过来) ──────────────
// 输入区是**每个会话一份**(见 App.tsx 的 Composer 头注:一个真实 textarea 一份,
// 为的是撤销历史/光标/IME 组合态)。放大态最早也做成了全局共用一份,理由是"切标签时
// 对话区不该因为上一条展开着而忽高忽低"—— 但用户 2026-09-27 明确要的是反过来:哪条会话
// 展开是**那条会话自己的事**,不该被"我在另一条标签上点过角标"带着变。忽高忽低的代价
// 由用户自己权衡过,归他判,这里不再替他拍板。
//
// ── 为什么持久化 ──────────────────────────────────────────────────────────────
// 习惯写长需求的人每次开应用都要再点一次角标,而这颗角标本来就不显眼 —— 一个"每次都要
// 重新找一遍"的开关等于半个开关。落 localStorage,和 selena:chatFrac 同一路;
// 按 tabId 存是因为 `tab-N` 这个 id 本身跨重启存活(useTabs.ts 的 hydrate 会把 tabSeq 推过
// 已恢复的最大编号),不是这次进程里才有意义的临时值。

import { useSyncExternalStore } from 'react'

const KEY = 'selena:composerBig'

type BigMap = Record<string, boolean>

/**
 * 读初值。**localStorage 整个包在 try 里**:Node 25 起 jsdom 那份 localStorage 会在
 * 某些配置下直接抛(见 memory 里「Node 25 下的两批假红」),而"读不出偏好"不该让输入框炸掉。
 */
function load(): BigMap {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return {}
    const out: BigMap = {}
    for (const [id, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'boolean') out[id] = v
    }
    return out
  } catch {
    return {}
  }
}

let bigMap = load()
const subs = new Set<() => void>()

function notify(): void {
  for (const fn of subs) fn()
}

function subscribe(fn: () => void): () => void {
  subs.add(fn)
  return () => {
    subs.delete(fn)
  }
}

/** 这条会话(`tab.id`)此刻是不是放大态 —— 各存各的,见头注。默认收起。 */
export function useComposerBig(tabId: string): boolean {
  const getSnapshot = (): boolean => bigMap[tabId] ?? false
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** 切换/设定这条会话的放大态。写盘失败不影响这一次切换(只是下次启动记不住)。 */
export function setComposerBig(tabId: string, next: boolean): void {
  if ((bigMap[tabId] ?? false) === next) return
  bigMap = { ...bigMap, [tabId]: next }
  try {
    localStorage.setItem(KEY, JSON.stringify(bigMap))
  } catch {
    // 记不住比用不了好。
  }
  notify()
}

/** 单测用:把这一格连同订阅者一起归零。 */
export function resetComposerBig(): void {
  bigMap = {}
  subs.clear()
  try {
    localStorage.removeItem(KEY)
  } catch {
    // 同上。
  }
}

/**
 * 放大态下,那记回车该不该还是「发送」?
 *
 * ⚠️ 这里**只吞发送键恰好是裸回车的那种情况**。发送键是可改绑的(设置 → 快捷键):
 * 有人把它绑成 `meta+enter`,那么裸回车本来就在换行 —— 放大只是把框拉高,不该顺手
 * 把他的 ⌘⏎ 也废掉。反过来说,微信那句"展开后回车换行"之所以成立,前提正是它的发送键
 * 就是回车;这个前提在本仓是**可变的**,所以必须显式判,不能照抄结论。
 */
export function bigSwallowsSend(sendSig: string): boolean {
  return sendSig === 'enter'
}

/** 放大态下,「换行」落在哪记键上 —— 给 title 里那句提示用(它不能说谎)。 */
export function newlineSig(big: boolean, sendSig: string): string {
  if (sendSig !== 'enter') return 'enter'
  // 发送键是裸回车:平时换行得靠 ⇧⏎,放大之后回车自己就是换行。
  return big ? 'enter' : 'shift+enter'
}

/**
 * ⌘⏎(非 mac 是 Ctrl+⏎)—— 照主流 IM 的约定:不管输入框有没有展开,这一记键永远只换行、
 * 不发送。用户 2026-09-10 要的这一条,补的正是 `newlineSig` 那半句没管到的场景:平时
 * (非放大态)想换行还得先点开右上角那颗角标,太麻烦 —— 这记键不用展开就一直好使。
 *
 * 只回一个签名,不掺判断:调用方(chat-views.tsx 的 onKeyDown)得自己排掉唯一的冲突 ——
 * 发送键要是被改绑成这个组合(设置 → 快捷键 → 发送 = ⌘⏎),这一记键当然已经是发送了,
 * 不能又要它换行。原因和 `bigSwallowsSend` 一样:发送键可改绑,这里不能替用户拍板。
 */
export function modEnterSig(mac: boolean): string {
  return mac ? 'meta+enter' : 'ctrl+enter'
}

/**
 * ⌘⇧⏎(非 mac 是 Ctrl+Shift+⏎)—— `modEnterSig` 那条的镜像:那条是"不管展没展开,
 * 永远只换行、不发送",这条是"不管展没展开,永远发送"(2026-09-15 用户要的)。
 *
 * 补的正是放大态下键盘够不到发送这件事:放大之后裸回车被 `bigSwallowsSend` 交给了
 * 换行,发送就只剩右下角那颗按钮能点。这记键两个状态下都好使,折叠态下就是"多一条路
 * 到同一个发送",展开态下就是"唯一一条键盘能到的发送路"。
 *
 * 和 `modEnterSig` 同一个理由,写死不给改绑:它只在"发送键恰好被换成别的东西"时才可能
 * 撞车,而调用方(chat-views.tsx)已经照 `modEnterIsNewline` 那条一样的写法判过
 * "这个签名不巧就是发送键本身"——那种情况下不用再走这条,发送键自己已经在发了。
 */
export function forceSendSig(mac: boolean): string {
  return mac ? 'meta+shift+enter' : 'ctrl+shift+enter'
}

/** 角标与占位符上的三句话。 */
export interface BigCopy {
  /** 收起态,鼠标停在角标上(图2)。 */
  expandTip: string
  /** 放大态,鼠标停在角标上(图3)。 */
  collapseTip: string
  /** 放大态的占位符 —— 语义变了就得原地说出来(图3/图4)。 */
  placeholder: string
}

/**
 * 派生那三句话。`label` 就是 ui-shared 的 `formatSignature`(把签名画成键帽);
 * 这里收一个函数进来而不是直接 import,是为了让这个模块**不依赖任何 UI**、单测里
 * 一行就能断言"改绑之后这三句话变了没有"。`forceSendLabel` 是 `forceSendSig` 画好的
 * 键帽(⌘⇧⏎/Ctrl+Shift+⏎)——同样不在这个模块里现算,理由一样。
 *
 * 发送键不是裸回车时,放大**不改变任何键的意思** —— 那时这三句话里一个字都不能提回车,
 * 否则就是三处提示互相矛盾(ModeButton 的 cycleHint 栽过同一个坑)。
 *
 * `toggleLabel` 是「展开 / 收起输入框」那条命令(`toggle-composer-big`,默认 ⌘E)**此刻实际
 * 绑定**画好的键帽;用户在设置里把它清空了就传空串,三句话里一个字都不提它 —— 写死「⌘E」
 * 的话,改绑之后这里就是在说谎。
 */
export function bigCopy(
  sendSig: string,
  label: (sig: string) => string,
  forceSendLabel: string,
  toggleLabel = ''
): BigCopy {
  const enter = label('enter')
  // 角标那两句里键帽紧跟在动作后面(「展开输入框 ⌘E」),和菜单项右侧印键帽是同一个读法。
  const key = toggleLabel ? ` ${toggleLabel}` : ''
  // 占位符里「怎么收起」的那串:右键恒在,⌘E 绑着时多一条。
  // ⚠️ 不提 Esc:Esc 在输入框里是「失焦」(2026-12-15 起),不收起放大态。
  // 键帽后面留一个空格再接汉字(「⌘E 可收起」),只有「右键」时紧贴(「右键可收起」)。
  const collapseWays = toggleLabel ? `右键或 ${toggleLabel} 可收起输入框` : '右键可收起输入框'
  if (bigSwallowsSend(sendSig)) {
    return {
      expandTip: `展开输入框${key},用 ${enter} 键换行`,
      collapseTip: `收起输入框${key},用 ${enter} 发送`,
      // 裸回车被换行占走之后,占位符是唯一能在**这个空框里**原地说清"那怎么发"的地方 ——
      // ⌘⇧⏎(forceSendSig)不管折没折叠都能发,这里必须点名,不然人对着空框以为只能点按钮。
      placeholder: `${enter} 键仅用于换行,${forceSendLabel} 发送,${collapseWays}`
    }
  }
  return {
    expandTip: `展开输入框${key}(写长需求时把框拉高)`,
    collapseTip: `收起输入框${key}(${label(sendSig)} 一直是发送)`,
    placeholder: collapseWays
  }
}
