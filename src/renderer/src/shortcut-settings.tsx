// 设置面板拆文件(P3-3,2026-09-05)拆出来的一块:设置→快捷键(直接绑定 + Leader Key + 标签页编号)。
import { Fragment, useEffect, useRef, useState } from 'react'
import {
  aliasKeyLabels,
  commandKeyLabels,
  eventSignature,
  formatLeaderPath,
  formatLeaderStep,
  formatSignature,
  formatStoredPath,
  shortcutCaptureRef
} from './ui-shared'
import type { KeybindAction } from '../../shared/store'
import {
  defaultKeybindings,
  isValidKeySignature,
  KEYBIND_KINDS,
  MUST_BIND,
  RESERVED_SIGNATURES,
  signaturesConflict
} from '../../shared/store'
import { builtinKey, fixedKeyRows, KEYBIND_LABELS, KEYBIND_SHORT } from '../../shared/keybinds'
import { matchesKeyRow } from './emacs/command-match'
import { liveDirectAliases } from '../../shared/key-aliases'
import {
  DEFAULT_LEADER_KEYS,
  effectiveLeaderKeys,
  isLeaderEligible,
  isLeaderRootSig,
  isValidLeaderStep,
  leaderLevel,
  leaderPathConflict,
  leaderSteps,
  liveLeaderAliases,
  reachableHere,
  pathClash
} from '../../shared/leader'
import {
  LEADER_DELAY_MAX,
  LEADER_DELAY_MIN,
  LEADER_PLACEMENT_OPTIONS,
  setLeaderPrefs,
  useLeaderPrefs,
  type LeaderPrefs
} from './which-key'
import { Segmented } from './settings-controls'
import { fieldId } from './settings-shared'
import { setOptionIsMeta, useOptionIsMeta } from './term-meta'

/** 录上的键盖掉了哪几条附加键(它们整格让位,见 shared/key-aliases.ts)。盖的只有自己的,就没有代价可说。 */
function coversWarning(
  action: KeybindAction,
  gone: readonly (readonly [KeybindAction, string])[]
): { action: KeybindAction; text: string } | null {
  const others = gone.filter(([a]) => a !== action)
  if (others.length === 0) return null
  return { action, text: `已绑上 —— 但${others.map(([a, key]) => `「${KEYBIND_LABELS[a]}」的 ${key}`).join('、')} 被它盖掉了。` }
}

/**
 * 接下来的每一记键都归这张表(录键、反查):暂停主进程路由,否则按 ⌘W 会直接触发关标签。
 * 渲染层这边也得让路:tab-numbers 平时会在捕获阶段吞掉「修饰键+数字」(免得 ⌥2 打出「™」)。
 * 返回值 = 还回去。
 */
function captureKeys(onKey: (e: KeyboardEvent) => void): () => void {
  window.api.shortcuts.setCapture(true)
  shortcutCaptureRef.current = true
  window.addEventListener('keydown', onKey, true)
  return () => {
    window.removeEventListener('keydown', onKey, true)
    window.api.shortcuts.setCapture(false)
    shortcutCaptureRef.current = false
  }
}

/** 按下去的这一串走在哪条前缀路径上(空数组 = 刚按完前缀键);不是从前缀键起的给 null。 */
function pressedPath(seq: readonly string[], leaderSig: string, mac: boolean): readonly string[] | null {
  if (isLeaderRootSig(seq[0]) && reachableHere(seq[0], mac)) return seq
  return leaderSig && seq[0] === leaderSig ? seq.slice(1) : null
}

/** 设置 → 快捷键:每行点击组合键进入录制态,按下新组合即改绑(Esc 取消)。 */
export function ShortcutSettings({
  overrides,
  onChange,
  leaderKeys,
  onLeaderKeys
}: {
  overrides: Partial<Record<KeybindAction, string>>
  onChange: (next: Partial<Record<KeybindAction, string>>) => void
  leaderKeys: Partial<Record<KeybindAction, string>>
  onLeaderKeys: (next: Partial<Record<KeybindAction, string>>) => void
}) {
  const mac = window.api.platform === 'darwin'
  const defaults = defaultKeybindings(window.api.platform)
  const effective: Record<KeybindAction, string> = { ...defaults, ...overrides }
  const leaderEff = effectiveLeaderKeys(leaderKeys)
  const [recording, setRecording] = useState<{ action: KeybindAction; slot: 'direct' | 'leader' } | null>(null)
  const [err, setErr] = useState('')
  // 与 err 分开:它在录制结束**之后**才有意义,得留在屏上。
  /**
   * 「录上了,但这个键原本是系统的某某 / 另一条命令的附加键」。
   *
   * ⚠️ **带着 action 一起存**,因为它要画在那一行下面而不是整张表的末尾 ——
   *    2026-08-11 `err` 就栽过这一跤(表有近 30 行,录中间某一行时末尾那句话落在视野之外,
   *    用户报的是「冲突并没有报冲突消息」,而消息一直都在)。err 当时搬进了行内,warn
   *    **漏了没跟着搬**,于是 2026-08-17 原样复发一次:用户把 leader 录成 ⌘M,
   *    说「无警告」—— 警告发出来了,在他看不见的地方。
   */
  const [warn, setWarn] = useState<{ action: KeybindAction; text: string } | null>(null)
  const [query, setQuery] = useState('')
  /** 反查按下去的那一串。`done` = 已经查到底了,键盘还回去;null = 没在反查。 */
  const [asked, setAsked] = useState<{ seq: string[]; done: boolean } | null>(null)
  // 点了某一行录键就不算在查了。得在同一次渲染里让位:晚一拍的话,反查收摊时会把录制刚关上的
  // 主进程路由又打开,要录的那记 ⌘W 就真的关掉标签。
  const asking = asked !== null && !asked.done && !recording
  /** 筛着的时候改过的那一行:改完多半就对不上筛子了,别让它从眼前消失。 */
  const [kept, setKept] = useState<KeybindAction | null>(null)
  // ── 前缀路径录到一半的那几段 ──────────────────────────────────────────────────
  // 一份放 ref、一份放 state,是**故意**的:下面那个监听器的 effect 依赖里**不能**有 steps,
  // 否则每按一记键都会重挂一次监听 —— 而重挂意味着 setCapture(false) → setCapture(true)
  // 跑一个 IPC 来回,那期间主进程的路由是开着的,录到一半的 ⌘W 会真的关掉一个标签。
  // 所以:提交时读 ref(永远是最新的),画在按钮上的读 state。
  const stepsRef = useRef<string[]>([])
  const [steps, setSteps] = useState<string[]>([])
  const setSteps2 = (next: string[]): void => {
    stepsRef.current = next
    setSteps(next)
  }

  useEffect(() => {
    setErr('')
    if (!recording) return
    setWarn(null)
    setKept(recording.action)
    setAsked((was) => (was?.done ? was : null))
    const kind = KEYBIND_KINDS[recording.action]
    /**
     * 前缀路径的录制。和直接键那条最大的不同:它**一记一记地攒**,要按 Enter 才落盘。
     *
     * 三个控制键都是"合法路径里不可能出现的键",所以不用另开一套修饰键手势:
     * Enter / Backspace / Escape 都过不了 isValidLeaderStep —— 换句话说,拿它们当控制键
     * 不会吃掉任何一个可录的键位(空格、Tab、方向键是可录的,所以都不拿来当控制键)。
     */
    const onLeaderKey = (e: KeyboardEvent): void => {
      if (e.key === 'Backspace') {
        setSteps2(stepsRef.current.slice(0, -1))
        setErr('')
        return
      }
      if (e.key === 'Enter') {
        const path = stepsRef.current.join(' ')
        // 一记没按就回车 = **把这个动作移出前缀树**(录制时的提示行里写着这一条)。
        // 空串是架构支持的合法值:coerceLeaderKeys 专门为它放行(见 shared/leader.ts)。
        //
        const hit = leaderPathConflict(path, recording.action, leaderEff)
        if (hit) {
          const who = KEYBIND_LABELS[hit.action]
          const theirs = leaderSteps(hit.path).map((s) => formatLeaderStep(s, mac)).join(' ')
          setErr(
            hit.kind === 'same'
              ? `已被「${who}」占用`
              : hit.kind === 'prefix'
                ? `和「${who}」的 ${theirs} 撞了 —— 一个键不能既是分组、又是命令`
                : `和「${who}」的 ${theirs} 撞在同一层 —— 1-9 整族被它占着`
          )
          return
        }
        const gone = liveLeaderAliases(leaderEff).filter((al) => pathClash(al.path, path))
        setWarn(coversWarning(recording.action, gone.map((al) => [al.action, formatStoredPath(al.path, effective['leader'], mac)])))
        onLeaderKeys({ ...leaderKeys, [recording.action]: path })
        setRecording(null)
        return
      }
      const sig = eventSignature(e)
      if (!sig) return // 还按着修饰键 —— 等真正的那一记
      // family 动作:数字位泛化成 `num`(= 整族 1-9),和直接键那条录制同一条规则。
      const step = kind === 'family' && /^[1-9]$/.test(sig) ? 'num' : sig
      // 录进去也按不出来:等待态里再按一次前缀键是「关掉」。
      if (sig === effective['leader']) {
        setErr(`${formatSignature(sig, mac)} 不用录 —— 从它后面那一记开始按`)
        return
      }
      if (steps.length === 0 && !reachableHere(step, mac)) {
        setErr(`${formatSignature(step, mac)} 在这台机器上是复制,做不了前缀`)
        return
      }
      if (!isValidLeaderStep(step)) {
        setErr('这一记不能进前缀路径 —— 字母、数字、标点、空格、Tab、方向键都行')
        return
      }
      setSteps2([...stepsRef.current, step])
      setErr('')
    }
    const onKey = (e: KeyboardEvent): void => {
      e.preventDefault()
      e.stopPropagation() // capture phase — also keeps Esc from closing the dialog
      if (e.key === 'Escape') {
        setRecording(null)
        return
      }
      if (recording.slot === 'leader') {
        onLeaderKey(e)
        return
      }
      // 光一个退格当不了快捷键,所以拿它当「清空」的手势 —— 和前缀路径那一格的「一记不按就 Enter」对着。
      if (e.key === 'Backspace' && !(e.metaKey || e.ctrlKey || e.altKey)) {
        if (MUST_BIND.has(recording.action)) {
          setErr(
            recording.action === 'leader'
              ? '前缀键不能清空 —— 不想要它,就关掉下面的「启用前缀键与提示面板」'
              : '这一条不能清空 —— 没有它,好些地方退不出来'
          )
          return
        }
        const next = { ...overrides, [recording.action]: '' }
        if (!defaults[recording.action]) delete next[recording.action] // 出厂就没绑键:回到默认就是空的
        onChange(next)
        setRecording(null)
        return
      }
      let sig = eventSignature(e)
      if (!sig) return // modifiers still held — keep waiting for the key
      if (kind === 'family') {
        // 族绑定:按 修饰键+任意数字,数字位泛化为 num(= 1-9 整族)。
        const m = /^((?:meta\+)?(?:ctrl\+)?(?:alt\+)?(?:shift\+)?)[1-9]$/.exec(sig)
        if (!m) {
          setErr(mac ? '按住 ⌘ / ⌃ / ⌥ 修饰键,再按任意数字' : '按住 Ctrl / Alt 修饰键,再按任意数字')
          return
        }
        sig = `${m[1]}num`
      }
      if (!isValidKeySignature(sig, kind)) {
        setErr(
          kind === 'context'
            ? mac
              ? '需要搭配 ⌘ / ⌃ / ⌥ 修饰键(Enter、Tab、F1-F12 可单独绑定)'
              : '需要搭配 Ctrl / Alt 修饰键(Enter、Tab、F1-F12 可单独绑定)'
            : mac
              ? '需要搭配 ⌘ / ⌃ / ⌥ 修饰键(或单独使用 F1-F12)'
              : '需要搭配 Ctrl / Alt 修饰键(或单独使用 F1-F12)'
        )
        return
      }
      const conflict = (Object.keys(KEYBIND_LABELS) as KeybindAction[]).find(
        (a) => a !== recording.action && signaturesConflict(effective[a], sig as string)
      )
      if (conflict) {
        setErr(`已被「${KEYBIND_LABELS[conflict]}」占用`)
        return
      }
      // 系统键位、别的命令的附加键:照录不误,但把代价说出来(见 RESERVED_SIGNATURES 上面那段)。
      const reserved = RESERVED_SIGNATURES.find((r) => r.darwin === mac && r.sig === sig)
      const gone = liveDirectAliases(effective).filter((al) => signaturesConflict(al.key, sig as string))
      setWarn(
        reserved
          ? {
              action: recording.action,
              text: `已绑上 —— 但 ${formatSignature(sig, mac)} 原本是${reserved.what},在 Selena 里它会被这条盖掉。`
            }
          : isLeaderRootSig(sig) && reachableHere(sig, mac)
            ? {
                action: recording.action,
                text: `已绑上 —— 但 ${formatSignature(sig, mac)} 是一组快捷键的开头,前缀键开着的时候按它等的是下一记,跑不到这条。`
              }
          : coversWarning(recording.action, gone.map((al) => [al.action, formatSignature(al.key, mac)]))
      )
      onChange({ ...overrides, [recording.action]: sig })
      setRecording(null)
    }
    return captureKeys(onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recording, overrides, leaderKeys])

  // 反查:按一个键(前缀键就接着按),看它绑了谁。表边按边筛,走到底就把键盘还回去。
  useEffect(() => {
    if (!asking) return
    return captureKeys((e) => {
      const sig = eventSignature(e)
      if (!sig) return
      e.preventDefault()
      e.stopPropagation()
      setAsked((was) => {
        const seq = [...(was?.seq ?? []), sig]
        if (seq.length > 1 && sig === 'escape') return null // 前缀按到一半的 Esc 就是「算了」
        const path = pressedPath(seq, effective['leader'], mac)
        return { seq, done: !path || leaderLevel(path, leaderEff).length === 0 }
      })
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asking, overrides, leaderKeys])

  const resetOne = (a: KeybindAction): void => {
    setKept(a)
    // 默认的那个键这会儿可能已经给了别人(清空它多半就是为了这个)。两条绑在同一个键上只有一条
    // 按得出来,所以不恢复,说清楚归了谁。出厂就共用一个键的不算(⌘S:编辑器和草稿纸各管各的)。
    const taken = (Object.keys(KEYBIND_LABELS) as KeybindAction[]).find(
      (b) => b !== a && defaults[a] && signaturesConflict(effective[b], defaults[a]) && !signaturesConflict(defaults[b], defaults[a])
    )
    const path = DEFAULT_LEADER_KEYS[a] ?? ''
    const hit = taken ? null : leaderPathConflict(path, a, leaderEff)
    if (taken || hit) {
      const key = taken ? formatSignature(defaults[a], mac) : formatStoredPath(path, effective['leader'], mac)
      setWarn({ action: a, text: `没有恢复 —— ${key} 现在归「${KEYBIND_LABELS[taken ?? hit!.action]}」,先把那条改掉。` })
      return
    }
    setWarn(null) // 「被它盖掉了」说的是刚录的那条,那条已经撤了
    const next = { ...overrides }
    delete next[a]
    onChange(next)
    const nextLeader = { ...leaderKeys }
    delete nextLeader[a]
    onLeaderKeys(nextLeader)
  }

  // 固定行为(不进 KEYBIND_ACTIONS,所以不可录制改绑)。表在 shared/keybinds.ts ——
  // 提示面板也要把它们列出来(那块面板是张完整的地图,不能少掉「Esc 取消」这种)。
  const fixedRows = asked ? [] : fixedKeyRows(mac).filter(([name, keys]) => matchesKeyRow(query, name, keys))

  /** 这条命令的键里有没有按下去的那一串 —— 前缀才按到一半时,以它开头的都算。 */
  const boundTo = (a: KeybindAction, seq: readonly string[]): boolean => {
    if (seq.length === 1 && [effective[a], ...liveDirectAliases(effective, a).map((al) => al.key)].some((k) => signaturesConflict(k, seq[0]))) {
      return true
    }
    const path = pressedPath(seq, effective['leader'], mac)
    if (!path) return false
    return [leaderEff[a] ?? '', ...liveLeaderAliases(leaderEff, a).map((al) => al.path)].some((p) => {
      const steps = leaderSteps(p)
      // ⌥M 后面走不到 ⌃X 那棵树上去,所以按到 ⌥M 为止时不算它们。
      if (steps.length === 0 || steps.length < path.length || (path.length === 0 && isLeaderRootSig(steps[0]))) return false
      return path.every((s, i) => signaturesConflict(steps[i], s))
    })
  }
  const seq = asked?.seq ?? []
  const hits = (Object.keys(KEYBIND_LABELS) as KeybindAction[]).filter((a) =>
    asked
      ? seq.length === 0 || boundTo(a, seq)
      : matchesKeyRow(
          query,
          `${KEYBIND_LABELS[a]} ${KEYBIND_SHORT[a]} ${a}`,
          [...commandKeyLabels(a, { bindings: effective, leaderKeys: leaderEff }, mac), effective[a], leaderEff[a] ?? ''].join('\n')
        )
  )
  const found = new Set(hits)
  const rows = (Object.keys(KEYBIND_LABELS) as KeybindAction[]).filter((a) => found.has(a) || a === kept)
  /** 搜索框底下那句:反查到了什么 / 搜不着。平时没有。 */
  const said = ((): string => {
    if (!asked) return hits.length || fixedRows.length ? '' : '没有对得上的快捷键。'
    if (seq.length === 0) return '按一个键,看它绑了谁。前缀键可以接着往下按。'
    const key = formatLeaderPath(seq, mac)
    if (!asked.done) return `${key} … 接着按,底下是以它开头的。Esc 算了。`
    if (hits.length) return `${key} 绑着下面${hits.length > 1 ? `这 ${hits.length} 条,归哪条看光标在哪块界面` : '这一条'}。`
    const own = seq.length === 1 ? builtinKey(seq[0], mac) : null
    if (own) return `${key} 是 ${own.what},不在这张表里,改不了。`
    // 光一个字母:面板里自己的单键不在这张表里,说「没有绑定」就是假话。
    if (seq.length === 1 && /^(shift\+)?.$/.test(seq[0])) {
      return `${key} 不在这张表里:打字的地方就是打字,各块面板自己的单键在那块面板里按 ? 看。`
    }
    return `${key} 没有绑定。`
  })()

  return (
    <div className="settings__field" id={fieldId('shortcuts')}>
      <span className="settings__label">快捷键</span>
      <span className="settings__hint">
        点击右侧组合键开始录制,直接按下新组合即改绑(<b>⌫</b> 清空,Esc 取消)。第二列是
        <b>前缀键之后的按键顺序</b>(先按 {formatSignature(effective['leader'], mac) || '前缀键'},松开,
        再依次按它们)—— 两者并存,前缀键不会占掉原来的组合键。
      </span>
      <span className="settings__hint">
        录前缀路径时可以按<b>好几记</b>(⌥M w t 这样的分组):<b>⌫</b> 删掉上一记、<b>Enter</b> 保存、
        <b>Esc</b> 取消;一记都不按就 Enter = <b>把这个动作移出前缀键</b>。
        一个键不能既是分组又是命令 —— 撞上了会当场告诉你撞的是哪一条。
      </span>
      <span className="settings__hint">
        名字后面灰色的「也能按」是<b>附加键</b>,不能单独改。把它录给别的命令就归那条命令,
        那条改到别处之后它再回来。
      </span>
      <span className="settings__hint">
        切换第几个、关闭、重开这三样的组合键<b>跟着光标走</b>:光标在右侧面板里,说的就是右侧那排标签;在终端、待办、草稿纸、magit、
        助理里,「关闭」是收起那一块。前缀路径不跟光标,写的哪一排就是哪一排。
      </span>
      <span className="settings__hint">
        路径里的字母<b>分大小写</b>:按 <b>g</b> 和按 <b>⇧G</b> 是两条不同的路径,可以绑两条不同的命令
        (emacs 里 <code>SPC g</code> 和 <code>SPC G</code> 也是分开的)。第二列里小写就画成小写、
        按住 Shift 录的画成大写,肉眼分得开。CapsLock 不算 —— 它开着按 G 仍然录成小写的那条。
      </span>
      <div className="kb__find">
        <input
          className="settings__input"
          type="search"
          spellCheck={false}
          placeholder="按名字、键或命令 id 搜"
          aria-label="搜索快捷键"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setAsked(null)
            setKept(null)
          }}
        />
        <button
          className="settings__btn"
          type="button"
          aria-pressed={asking}
          onClick={() => {
            setRecording(null)
            setQuery('')
            setKept(null)
            setAsked(asking ? null : { seq: [], done: false })
          }}
        >
          {asking ? '等你按键…' : '按键反查'}
        </button>
      </div>
      {said && (
        <span className="settings__hint" role="status">
          {said}
          {asked?.done && (
            <button className="kb__reset" type="button" onClick={() => setAsked(null)}>
              看全部
            </button>
          )}
        </span>
      )}
      <div className="kb">
        {rows.map((a) => {
          const recDirect = recording?.action === a && recording.slot === 'direct'
          const recLeader = recording?.action === a && recording.slot === 'leader'
          // formatLeaderStep 而不是 formatSignature:这一列是**前缀路径**,`g` 和 `shift+g`
          // 必须画成 `g` / `G` —— 都画成 `G` 的话两条不同的路径在这张表里长得一模一样。
          const leaderText = leaderSteps(leaderEff[a] ?? '')
            .map((s) => formatLeaderStep(s, mac))
            .join(' ')
          const also = aliasKeyLabels(a, { bindings: effective, leaderKeys: leaderEff }, mac)
          const changed =
            (overrides[a] ?? defaults[a]) !== defaults[a] ||
            (leaderKeys[a] ?? DEFAULT_LEADER_KEYS[a] ?? '') !== (DEFAULT_LEADER_KEYS[a] ?? '')
          // 第一记带修饰键、却不是前缀键:录得下来,但得先按 ⌥M —— 不说的话人以为自己造了个新前缀。
          const noRoot = recLeader && /^(meta|ctrl|alt)\+/.test(steps[0] ?? '') && !isLeaderRootSig(steps[0])
          // data-action:这一行是哪个动作。给 e2e 认行用 —— 行序是 KEYBIND_LABELS 的键序,
          // 按下标去数在加动作时会整片错位,而那种错位在探针里表现成「录到了另一个动作上」。
          return (
            // ⚠️ 报错画在**正在录的这一行下面**,不是整张表的末尾。原先挂在末尾:表有近 30 行,
            // 录中间某一行时那句话落在视野之外,于是"撞了"这件事表现成「回车没反应」——
            // 用户 2026-08-11 报的「冲突并没有报冲突消息」就是它,消息一直都在。
            <Fragment key={a}>
            <div className="kb__row" data-action={a}>
              {/* 附加键跟在名字后面,不另开一列:它们只有几条命令有,夹在两列按钮之间会把那一行的列顶歪。 */}
              <span className="kb__name">
                {KEYBIND_LABELS[a]}
                {also.length > 0 && <span className="settings__hint"> 也能按 {also.join('、')}</span>}
              </span>
              {changed && (
                <button className="kb__reset" type="button" onClick={() => resetOne(a)}>
                  恢复默认
                </button>
              )}
              {/* 前缀键之后的路径,一段段画成键帽。
                  底栏输入框自己的那几条**没有**这一格(见 shared/leader.ts 的 isLeaderEligible);
                  前缀键自己也没有:它就是第一记。
                  ⚠️ 那两种情况画一格**灰的静态占位**,不是什么都不画 —— 这一行是 flex,
                  少一格右边那颗按钮就往左跳,一列键位参差不齐读起来像渲染坏了。 */}
              {isLeaderEligible(a) ? (
                <button
                  className={`kb__keys kb__keys--leader${recLeader ? ' is-recording' : ''}`}
                  type="button"
                  title={
                    recLeader
                      ? '一记记地按 · ⌫ 删上一记 · Enter 保存 · Esc 取消'
                      : leaderEff[a]
                        ? `按 ${formatSignature(effective['leader'], mac)},松开,再依次按这几记 —— 点这里改`
                        : '这个动作没有进前缀键 —— 点这里录一条'
                  }
                  onClick={() => {
                    if (recLeader) {
                      setRecording(null)
                      return
                    }
                    // 从**空的**起手,不预填当前那条。两个理由:①和右边那列直接键的录制
                    // 是同一个手势(按下新的就是新的,不用先删掉旧的);②预填会把
                    // 「一记都不按就 Enter = 移出前缀键」这条手势变成"原样再存一遍",
                    // 那条路就没有别的入口了。
                    setSteps2([])
                    setRecording({ action: a, slot: 'leader' })
                  }}
                >
                  {recLeader
                    ? `${steps.map((s) => formatLeaderStep(s, mac)).join(' ')}▸`
                    : leaderText || '—'}
                </button>
              ) : (
                <span
                  className="kb__keys kb__keys--static kb__keys--leader"
                  title={
                    a === 'leader'
                      ? '前缀键自己 —— 它就是第一记,没有"之后"'
                      : '只在底栏的输入框里用,那时候按不了前缀键'
                  }
                >
                  —
                </span>
              )}
              <button
                className={`kb__keys${recDirect ? ' is-recording' : ''}`}
                type="button"
                title={
                  recDirect
                    ? KEYBIND_KINDS[a] === 'family'
                      ? '按 修饰键+任意数字,⌫ 清空,Esc 取消'
                      : '按下新快捷键,⌫ 清空,Esc 取消'
                    : '点击录制新快捷键'
                }
                onClick={() => setRecording(recDirect ? null : { action: a, slot: 'direct' })}
              >
                {recDirect
                  ? KEYBIND_KINDS[a] === 'family'
                    ? '按 修饰键+数字…'
                    : '按下新快捷键…'
                  : // 空签名 = 这个动作默认没有键位(见 defaultKeybindings 的 toggle-preview)。
                    // 或者被清空了。必须写出来:一颗空按钮读作"渲染坏了",而这一行是可以点、可以录的。
                    formatSignature(effective[a], mac) || '未绑定'}
              </button>
            </div>
            {recording?.action === a && err && <div className="kb__err">{err}</div>}
            {noRoot && !err && (
              <div className="kb__warn">
                {`没有 ${formatSignature(steps[0], mac)} 这个前缀,存下来是 ${formatStoredPath(steps.join(' '), effective['leader'], mac)} —— 要先按 ${formatSignature(effective['leader'], mac)}。`}
              </div>
            )}
            {/* ⚠️ 和 err 一样画在**这一行下面**,不是整张表末尾 —— 理由见 warn 的声明处。
                条件是 `!recording`(录完才显示)加 `warn.action === a`(是这一行录出来的)。 */}
            {!recording && warn?.action === a && <div className="kb__warn">{warn.text}</div>}
            </Fragment>
          )
        })}
        {fixedRows.length > 0 && (
          <details className="kb__fixed" open={query.trim() ? true : undefined}>
            <summary>固定行为(不可修改)</summary>
            {fixedRows.map(([name, keys, hint]) => (
              <div className="kb__row" key={name} title={hint}>
                <span className="kb__name">{name}</span>
                <span className="kb__keys kb__keys--static">{keys}</span>
              </div>
            ))}
          </details>
        )}
      </div>
    </div>
  )
}
/**
 * 设置→输入→快捷键提示面板(emacs which-key)。
 *
 * 按下前缀键之后手停住的那一刻,把「接下来能按什么」摆出来。三个旋钮:开关 / 停多久才弹 / 弹在哪。
 *
 * 存两处,按「主进程要不要读」切一刀:开关落 selena-state.json(它决定主进程拦不拦那一记 ⌥M,
 * 所以走 props);停顿时长与位置是纯 UI,落 localStorage、由 which-key.tsx 的模块级 store 自取。
 */
export function LeaderSettings({
  enabled,
  onEnabled,
  leaderSig
}: {
  enabled: boolean
  onEnabled: (v: boolean) => void
  leaderSig: string
}) {
  const prefs = useLeaderPrefs()
  const set = (patch: Partial<LeaderPrefs>): void => setLeaderPrefs({ ...prefs, ...patch })
  return (
    <div className="settings__field" id={fieldId('which-key')}>
      <span className="settings__label">快捷键提示面板</span>
      <span className="settings__hint">
        按下前缀键({leaderSig})之后<b>手停住不动</b>时,把接下来能按的键列出来(emacs which-key 的
        做法)。按得快就根本不弹 —— 它只在你卡住的那一刻出现。
      </span>
      <span className="settings__hint">
        ⚠️ 前缀键抢在代码编辑器、底部终端和<b>菜单加速键</b>之前:开着这项时,{leaderSig} 在这三处
        原本的含义全归它。默认的 <b>⌥M</b> 就是 emacs 的 <code>M-m</code>,它在 macOS 上原本只是
        输入一个 <code>µ</code>,不欠系统什么。想用 <b>⌘M</b> 也可以(在上面把「前缀键」录成它),
        代价是盖掉系统的「最小化窗口」—— 菜单栏 窗口 → 最小化 仍然点得到,只是那一记键盘按不出来了。
      </span>
      <label className="mcp__flag">
        <input type="checkbox" checked={enabled} onChange={(e) => onEnabled(e.target.checked)} />
        <span>启用前缀键与提示面板</span>
      </label>
      {enabled && (
        <>
          <label className="bgpick__slider">
            <span className="bgpick__slider-head">
              <span>停多久才弹</span>
              <span className="bgpick__slider-val">{prefs.delayMs === 0 ? '立即' : `${prefs.delayMs} ms`}</span>
            </span>
            <input
              type="range"
              min={LEADER_DELAY_MIN}
              max={LEADER_DELAY_MAX}
              step={50}
              value={prefs.delayMs}
              onChange={(e) => set({ delayMs: Number(e.target.value) })}
              aria-label="提示面板的停顿时长"
            />
            <span className="settings__hint">
              往左越快弹(0 = 一进等待态就弹);往右越安静,手快的人可以一辈子看不见它。
              <b>这不影响按键本身</b> —— 面板没弹出来的时候,后续键照样按得动。
            </span>
          </label>
          <Segmented label="提示面板的位置" value={prefs.placement}>
            {LEADER_PLACEMENT_OPTIONS.map((o) => (
              <button
                type="button"
                key={o.id}
                role="radio"
                aria-checked={prefs.placement === o.id}
                className={`segmented__btn${prefs.placement === o.id ? ' is-active' : ''}`}
                onClick={() => set({ placement: o.id })}
              >
                {o.name}
              </button>
            ))}
          </Segmented>
        </>
      )}
    </div>
  )
}
/**
 * 设置→输入与快捷键→标签编号。
 *
 * ⌘/⌥/⌘⌥ + 1-9 一直都能切标签,这个开关只管那个号码**要不要一直摆在标签上**:
 * 关(默认)= 按住修饰键的那一刻才浮现,平时一个像素都不占;开 = 常驻的安静灰。
 * 具体怎么画在 tab-numbers.tsx / styles.css「标签编号」块。
 */
export function TabNumberSettings({
  showTabNumbers,
  onShowTabNumbers
}: {
  showTabNumbers: boolean
  onShowTabNumbers: (v: boolean) => void
}) {
  const mac = window.api.platform === 'darwin'
  return (
    <div className="settings__field" id={fieldId('tab-numbers')}>
      <span className="settings__label">标签编号</span>
      <span className="settings__hint">
        「切换第 N 个…」那几组快捷键要按的号码。平时不显示,
        <b>按住 {mac ? '⌘ 或 ⌘⌥' : 'Ctrl 或 Ctrl+Alt'} 就会浮现</b>
        在对应的那条标签条上:前一个亮光标所在那一边(对话或右侧),后一个亮项目。想让它一直摆在标签上就打开下面这项;代价是每个标签多占一点宽度,窗口一窄,名字会先被挤没。
      </span>
      <label className="mcp__flag">
        <input type="checkbox" checked={showTabNumbers} onChange={(e) => onShowTabNumbers(e.target.checked)} />
        <span>始终显示标签编号</span>
      </label>
    </div>
  )
}
/** 设置→输入→终端里的 ⌥ 键。只有 mac 要选:别的平台上终端本来就把 Alt 当 Meta。 */
export function TerminalMetaSettings() {
  const on = useOptionIsMeta()
  if (window.api.platform !== 'darwin') return null
  return (
    <div className="settings__field" id={fieldId('terminal-meta')}>
      <span className="settings__label">终端里的 ⌥ 键</span>
      <span className="settings__hint">
        打开时,<b>⌥B</b> / <b>⌥F</b> / <b>⌥D</b> 在终端里按 shell 的习惯跳词、删词。关掉就用 ⌥
        打特殊符号(£ ≥ é)。已经开着的终端立刻跟着变;⌥M 这些全局快捷键不受影响。
      </span>
      <label className="mcp__flag">
        <input type="checkbox" checked={on} onChange={(e) => setOptionIsMeta(e.target.checked)} />
        <span>把 ⌥ 当 Meta 键</span>
      </label>
    </div>
  )
}
