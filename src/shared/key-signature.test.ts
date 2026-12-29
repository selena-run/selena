// keySignature 的闸 —— 以及**默认键位表里每一条都真的按得出来**这条不变式。
//
// 它为什么存在(2026-08-10 实测):`meta+shift+/`(切到上一个项目)整整一个版本没有响应过。
// Shift+/ 的 `key` 是 `?` 不是 `/`,签名拼成 `meta+shift+?`,和存的对不上;而 `?` 又不在
// PLAIN_KEY 里,用户想手动录回来还会收到「需要搭配修饰键」这句误导。
//
// 三道防线全都没抓住它:
//   · typecheck —— 签名是字符串,拼错也是合法字符串
//   · panels.test 的「签名合法」—— `meta+shift+/` 本身**是**合法的,坏的是拼不出它
//   · 整套 e2e —— CDP 派发的按键不经过 before-input-event,一条快捷键都跑不到
//
// 所以这里量的是别处量不到的那件事:**给定用户真按下的物理键,拼出来的签名等不等于表里存的**。
// 下面那张 code 反查表是**故意重写一份**的(不从 store.ts 导出 CODE_PUNCT):两份记账对不上
// 时才抓得住「表本身被改错了」。

import { describe, expect, it } from 'vitest'
import { layersOf } from './commands'
import {
  defaultKeybindings,
  isValidKeySignature,
  keySignature,
  KEYBIND_ACTIONS,
  KEYBIND_KINDS,
  signaturesConflict,
  type KeybindAction,
  type KeyStroke
} from './store'

const PLATFORMS = ['darwin', 'win32'] as const

/** 签名里的键名 → 那个物理键的 `code`。与 store.ts 的 CODE_PUNCT 互为独立记账。 */
const CODE_OF: Record<string, string> = {
  '`': 'Backquote',
  '-': 'Minus',
  '=': 'Equal',
  '[': 'BracketLeft',
  ']': 'BracketRight',
  '\\': 'Backslash',
  ';': 'Semicolon',
  "'": 'Quote',
  ',': 'Comma',
  '.': 'Period',
  '/': 'Slash',
  enter: 'Enter',
  tab: 'Tab',
  // ⌃⎵ = set-mark(2026-08-14)。它和 enter/tab 不同的地方在于:浏览器给的 `key` 是一个
  // **字面空格**,而不是一个具名串 —— 见 strokeFor 里那一支。
  space: 'Space'
}

/** Shift 按下时浏览器给的**那个不一样的字符**(US 布局)。签名要能顶住它。 */
const SHIFTED: Record<string, string> = {
  '`': '~',
  '-': '_',
  '=': '+',
  '[': '{',
  ']': '}',
  '\\': '|',
  ';': ':',
  "'": '"',
  ',': '<',
  '.': '>',
  '/': '?',
  '1': '!',
  '2': '@',
  '3': '#',
  '4': '$',
  '5': '%',
  '6': '^',
  '7': '&',
  '8': '*',
  '9': '(',
  '0': ')'
}

function codeFor(key: string): string {
  if (/^[a-z]$/.test(key)) return `Key${key.toUpperCase()}`
  if (/^[0-9]$/.test(key)) return `Digit${key}`
  if (/^f([1-9]|1[0-2])$/.test(key)) return key.toUpperCase()
  return CODE_OF[key] ?? key
}

/**
 * 「用户真的按下了这条签名描述的那组键」时,浏览器 / Electron 会报上来的那记事件。
 *
 * `key` 一栏刻意填**被修饰键改过的那个字符**(⇧/ → `?`,⌥a → `å`),因为那正是现实里发生的事,
 * 也正是当初拼错签名的原因。keySignature 必须靠 `code` 把它救回来。
 */
function strokeFor(sig: string): KeyStroke {
  const meta = sig.includes('meta+')
  const ctrl = sig.includes('ctrl+')
  const alt = sig.includes('alt+')
  const shift = sig.includes('shift+')
  const key = sig.replace(/^(meta\+)?(ctrl\+)?(alt\+)?(shift\+)?/, '')
  let reported = key
  // 空格键报上来的 `key` 是一个字面空格,不是 'space'。这一支就是 C-SPC 那条路的现实。
  if (key === 'space') reported = ' '
  else if (shift && SHIFTED[key]) reported = SHIFTED[key]
  else if (shift && /^[a-z]$/.test(key)) reported = key.toUpperCase()
  // macOS 上 ⌥+字母 在 `key` 里合成另一个字形(⌥a → å)。随便挑一个非 ASCII 的顶上就行,
  // 关键是它**不等于**原来的字母。
  if (alt && /^[a-z]$/.test(key)) reported = 'å'
  return { key: reported, code: codeFor(key), meta, ctrl, alt, shift }
}

describe('keySignature —— 主进程路由器与设置页录制器共用的那一个', () => {
  it('普通键:直接取 key', () => {
    expect(keySignature({ key: 'w', code: 'KeyW', meta: true, ctrl: false, alt: false, shift: false })).toBe('meta+w')
  })

  it('修饰键按规范序排,不按按下的先后', () => {
    const s = { key: 'v', code: 'KeyV', meta: true, ctrl: true, alt: true, shift: true }
    expect(keySignature(s)).toBe('meta+ctrl+alt+shift+v')
  })

  it('大写的 key 归一成小写', () => {
    expect(keySignature({ key: 'W', code: 'KeyW', meta: true, ctrl: false, alt: false, shift: false })).toBe('meta+w')
  })

  // ★ 这条就是那个 bug 本身。红了 = `meta+shift+/` 又拼不出来了。
  it('★ shift+标点:key 是 ? 也要拼成 /(否则「切到上一个项目」就是死键位)', () => {
    const s = { key: '?', code: 'Slash', meta: true, ctrl: false, alt: false, shift: true }
    expect(keySignature(s)).toBe('meta+shift+/')
  })

  it('shift+数字:key 是 ! 也要拼成 1', () => {
    const s = { key: '!', code: 'Digit1', meta: false, ctrl: true, alt: false, shift: true }
    expect(keySignature(s)).toBe('ctrl+shift+1')
  })

  it('alt+字母:macOS 合成的字形要被 code 顶回去', () => {
    const s = { key: 'å', code: 'KeyA', meta: false, ctrl: false, alt: true, shift: false }
    expect(keySignature(s)).toBe('alt+a')
  })

  // ★ 2026-08-14 加。emacs 的 `C-SPC`(set-mark)是 ctrl + 空格 —— alt 和 shift 一个都没按,
  //   走不到上面那个 alt/shift 分支,于是 `key` 就是**一个字面空格字符**。
  //   不特判的话签名是 `'ctrl+ '`:PLAIN_KEY 不收它(存不进去)、设置页画出来是个看不见的
  //   尾随空格(和"没绑"分不开)、路由也永远对不上。整条 set-mark 一系全挂在这一行上。
  it('★ ctrl+空格:key 是一个字面空格,要翻成具名的 space(否则 set-mark 整条做不了)', () => {
    const s = { key: ' ', code: 'Space', meta: false, ctrl: true, alt: false, shift: false }
    expect(keySignature(s)).toBe('ctrl+space')
  })

  it('★ ctrl+space 存得进去(PLAIN_KEY 收了 space)', () => {
    expect(isValidKeySignature('ctrl+space')).toBe(true)
    // 裸空格不行 —— 那是"打一个空格",绑上去等于键盘坏了(isBareSafe 不收它)。
    expect(isValidKeySignature('space')).toBe(false)
  })

  it('space 没有把字母那一档挤坏(交替顺序的回归)', () => {
    expect(isValidKeySignature('ctrl+s')).toBe(true)
    expect(isValidKeySignature('meta+shift+.')).toBe(true)
    expect(isValidKeySignature('f12')).toBe(true)
    // 'spac'、'spaces' 这种半截/超长的串不许过 —— 锚点还在。
    expect(isValidKeySignature('ctrl+spac')).toBe(false)
    expect(isValidKeySignature('ctrl+spaces')).toBe(false)
  })

  it('没有 code 可依的具名键原样保留(Enter / Tab / F 键)', () => {
    expect(keySignature({ key: 'Enter', code: 'Enter', meta: false, ctrl: false, alt: false, shift: false })).toBe('enter')
    expect(keySignature({ key: 'Tab', code: 'Tab', meta: false, ctrl: false, alt: false, shift: true })).toBe('shift+tab')
    expect(keySignature({ key: 'F5', code: 'F5', meta: false, ctrl: false, alt: false, shift: false })).toBe('f5')
  })
})

describe('默认键位表:每一条都真的按得出来', () => {
  // 这是本文件的**主断言**。上面那些是零件,这条是成品:表里写的签名,和用户按下那组键时
  // 拼出来的签名,必须是同一个字符串 —— 否则那条快捷键就是死的,而且死得悄无声息。
  it.each(PLATFORMS)('%s:defaultKeybindings 里的每条签名 = 按下它时拼出来的签名', (platform) => {
    const kb = defaultKeybindings(platform)
    for (const a of KEYBIND_ACTIONS) {
      const sig = kb[a]
      if (!sig) continue // '' = 刻意未绑定
      // family 走 routeShortcut 里单独的数字分支,不经 keySignature —— 它的 `num` 是个 token,
      // 不是键名,这里跳过(它自己的闸在 panels.test.ts)。
      if (KEYBIND_KINDS[a] === 'family') continue
      expect(keySignature(strokeFor(sig)), `${a} 的默认键位「${sig}」拼不出来 —— 按下去不会有任何反应`).toBe(sig)
    }
  })

  // 拼得出来还不够:拼出来的东西还得能存进去(否则用户改绑一次就丢)。
  it.each(PLATFORMS)('%s:拼出来的签名都能通过 isValidKeySignature', (platform) => {
    const kb = defaultKeybindings(platform)
    for (const a of KEYBIND_ACTIONS) {
      const sig = kb[a]
      if (!sig) continue
      expect(isValidKeySignature(sig, KEYBIND_KINDS[a]), `${a} 的「${sig}」存不进去`).toBe(true)
    }
  })
})

describe('前缀键 leader 这个动作', () => {
  it('是 global —— 焦点在原生预览视图里也得能进等待态', () => {
    expect(KEYBIND_KINDS['leader' as KeybindAction]).toBe('global')
  })

  it.each(PLATFORMS)('%s:有默认键位,且按得出来', (platform) => {
    const sig = defaultKeybindings(platform)['leader' as KeybindAction]
    expect(sig).toBeTruthy()
    expect(keySignature(strokeFor(sig))).toBe(sig)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 默认键位表里**没有两条打架**
// ─────────────────────────────────────────────────────────────────────────────
//
// 这道闸是 2026-08-13 补的,起因是它**本来该抓到而没抓到**的一次:magit 想用 `alt+num`
// (emacs 的 `M-1`–`M-4`,折到第 N 层),而 `select-right-tab` 已经占着它。全局路由走
// before-input-event,抢在渲染层之前 —— 于是 magit buffer 里按 ⌥1 **完全没反应**,
// 而且没有任何一处报错。
//
// ⚠️ 判"打架"必须用 `signaturesConflict` 而不是字符串相等:`alt+num` 这种**族**签名会吃掉
// 整族 1–9,所以它和 `alt+3` 是冲突的,而 `===` 看不出来。
//
// ⚠️ 空字符串是"这个动作默认不绑" —— 那不是冲突,要排掉,否则一堆默认不绑的动作互相"撞"。

// ⚠️ **2026-08-14 这条的范围收窄了:从「两两」收成「同一层之内两两」。**
//
// 原文那句"两个动作抢同一记"描述的是分层 keymap 之前的世界 —— 那时一记签名在全局只可能
// 有一个意思。现在 `⌘S` 在编辑器里是「保存文件」、在草稿纸里是「存成 junk 文件」,
// 那是**故意的**,也正是分层要做到的事(shared/keymap.ts 的 resolveKey 从内往外查)。
//
// 但**同一层之内**仍然一记都不许抢:同层撞车时谁赢取决于 COMMANDS 的排列顺序 ——
// 一条看不见的规则,正是这道闸当初要防的东西(magit 的 ⌥1 那次事故就是这么来的)。
// 跨层共用的具名清单在 shared/panels.test.ts(「跨层共用签名的只有具名的那几条」)。
describe('默认键位:同一层之内没有两个动作抢同一记', () => {
  for (const platform of PLATFORMS) {
    it(`${platform} 上同层两两不冲突`, () => {
      const kb = defaultKeybindings(platform)
      const bound = KEYBIND_ACTIONS.filter((a) => kb[a])
      const clashes: string[] = []
      for (let i = 0; i < bound.length; i++) {
        for (let j = i + 1; j < bound.length; j++) {
          const a = bound[i]
          const b = bound[j]
          // 一条命令可以属于**好几层**,所以判据是「层有没有交集」而不是「层相不相等」。
          // 只在**共同的那一层**上才算撞车:['editor','chat'] 与 ['chat'] 抢同一记,撞的是 chat。
          const both = layersOf(a).filter((l) => layersOf(b).includes(l))
          if (both.length === 0) continue // 完全不共层 —— 分层之后的常态,不是冲突
          if (signaturesConflict(kb[a], kb[b]))
            clashes.push(`${both.join('/')} 层:${a}(${kb[a]}) ↔ ${b}(${kb[b]})`)
        }
      }
      expect(clashes, `这些默认键位在同一层里互相打架:\n  ${clashes.join('\n  ')}`).toEqual([])
    })
  }

  // ★ 这一条是上面那次事故的**具体**回归:`alt+num` 必须一直空着,它是让给 magit 的。
  it('★ alt+num 空着 —— 它是让给 magit 的 M-1–M-4', () => {
    for (const platform of PLATFORMS) {
      const kb = defaultKeybindings(platform)
      const taker = KEYBIND_ACTIONS.find((a) => kb[a] && signaturesConflict(kb[a], 'alt+num'))
      expect(taker, `${platform}:${taker} 又把 alt+num 占回去了`).toBeUndefined()
    }
  })
})
