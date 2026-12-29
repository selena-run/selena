// **没有通道的命令,从 M-x 选中之后在这儿就地执行。**
//
// 移动光标、发送、切模式、草稿纸那三条都没有投递通道 —— 平时那一记键由焦点所在的那块界面
// 自己的 keydown 接住(见 main/shortcut-router.ts 的 canFire)。从 M-x、前缀键、宏重放来的
// 时候没有那一记键,主进程就把命令 id 送过来(`shortcut:local-command`)。
//
// 先问 emacs-keys.ts 的 runLocalCommandAtFocus:代码编辑器登记过,输入框和对话记录它认得。
// 它不认识的再**替用户把那一记键按下去**:合成当前绑着的签名,派发到焦点所在的地方。那块界面
// 自己的判断(正在组字、菜单开着、附件没传完……)于是一条都不用抄第二遍。
//
// 三种情形不走这条:编号那一族没给数字时要先问一句「第几个」;终端的拷贝模式、草稿纸里算一行没有键可按,直接做;
// 主进程没执行的(`!id`)只说一句为什么。哪一条都不许静静地过去 —— 没做成就在底栏说清楚是哪一种不行。

import { deliverOf, isCommandId, layersOf, numberedCommand, parseLocalCommand, parseRunCommand, readsMinibuffer } from '../../shared/commands'
import { KEYBIND_SHORT } from '../../shared/keybinds'
import { CODE_PUNCT, isTaskCommand, isTextAction, type KeybindAction } from '../../shared/store'
import { CANCEL_LEVEL, fireCancel } from './cancel-stack'
import { forceSendSig } from './composer-expand'
import { LAYER_NAMES } from './describe-key'
import { message } from './echo'
import { numberOf, PREFIX_ARG_MAX, type Given } from './emacs/prefix-arg'
import { fromMainProcess, runLocalCommandAtFocus } from './emacs-keys'
import { toggleWordSearch } from './isearch'
import { commandFocus } from './local-command'
import { minibufferOpen, readNumber } from './minibuffer'
import { pushDigitKey, pushMinusKey, pushUniversal, withArg } from './prefix-arg'
import { evalInScratch, scratchText } from './scratch-eval'
import { runTaskCommand } from './task-commands'
import { enterCopyMode } from './term-copy-mode'
import { kbRef } from './ui-shared'
import { isTextField } from './undo-ring'
import { runPanelEdge } from './use-keymap'

/** 编号那一族问的那句话。 */
const WHICH: Partial<Record<KeybindAction, string>> = {
  'select-tab': '切到第几个对话标签?',
  'select-right-tab': '切到右边第几个标签?',
  'select-project': '切到第几个项目?',
  'select-panel': '跳到第几块面板?'
}

const NAMED_KEYS: Readonly<Record<string, readonly [key: string, code: string]>> = {
  enter: ['Enter', 'Enter'],
  tab: ['Tab', 'Tab'],
  space: [' ', 'Space'],
  backspace: ['Backspace', 'Backspace'],
  delete: ['Delete', 'Delete']
}

/** 签名 → 一记等价的 keydown(eventSignature 的反方向)。test 里逐条核对两个方向对得上。 */
export function keydownFor(sig: string): KeyboardEvent {
  const parts = sig.split('+')
  const k = parts.pop() ?? ''
  const punct = Object.keys(CODE_PUNCT).find((c) => CODE_PUNCT[c] === k)
  const [key, code] =
    NAMED_KEYS[k] ??
    (/^[a-z]$/.test(k) ? [k, `Key${k.toUpperCase()}`] : /^\d$/.test(k) ? [k, `Digit${k}`] : [k, punct ?? k.toUpperCase()])
  return new KeyboardEvent('keydown', {
    key,
    code,
    metaKey: parts.includes('meta'),
    ctrlKey: parts.includes('ctrl'),
    altKey: parts.includes('alt'),
    shiftKey: parts.includes('shift'),
    bubbles: true,
    cancelable: true
  })
}

/** 没做成:在底栏说为什么,也还给调用方 —— 放宏的要拿它停下来。 */
function cannot(why: string): string {
  message(why)
  return why
}

/** 这一条没做成 —— 说清楚是哪一种不行。 */
export function whyNot(id: string): string {
  if (!isCommandId(id)) return `没有「${id}」这条命令`
  const name = `「${KEYBIND_SHORT[id]}」`
  if (id === 'leader') return '前缀键在设置里关着'
  if (minibufferOpen() && readsMinibuffer(id)) return `${name}也要问一句 —— 先把底栏那条答完,或按 Esc 取消`
  const where = layersOf(id)
  return where.includes('global') ? `${name}此刻用不上` : `${name}只在${where.map((l) => LAYER_NAMES[l]).join(' / ')}能用`
}

/**
 * 焦点该落在哪儿才接得住。输入框那几条认整块输入区:焦点停在它旁边的按钮上也算在里面。
 * 别处也能用的(换行)不在输入区里就给焦点所在的地方。
 */
function targetFor(id: KeybindAction): HTMLElement | null {
  const el = commandFocus() as HTMLElement | null
  const where = layersOf(id)
  // 光标那几族每块面板都可能接(列表里 ⌃N 是走行),不限输入框。
  if (deliverOf(id) === 'renderer-local' || !where.includes('composer')) return el ?? document.body
  const draft = el?.closest('[data-focus-region="composer"]')?.querySelector('textarea')
  return draft ?? (where.length > 1 ? el : null)
}

/**
 * 光标在对话输入框之外的一个框里(待办录入、md 改块、提交信息)。叠上来的(M-x、底栏)不算:
 * 人盯着的是那一条,「发送」说的不是它。
 */
function otherDraft(): HTMLElement | null {
  const el = commandFocus()
  return isTextField(el) && !el.closest('[data-focus-region="composer"], [data-layer-transparent]') ? el : null
}

/**
 * 数字参数那两条不经它们的键来的时候(M-x、自己配的前缀路径):没说是几就先问一句,然后和按了
 * 那一记一样,等着后面那条命令。
 */
async function startArg(digit: number | null): Promise<string | null> {
  let n = digit
  if (n === null) {
    n = await readNumber({ prompt: '参数是几?', hint: '后面那条命令做这么多遍', min: 0, max: PREFIX_ARG_MAX })
    if (n === null) return '没说是几'
    // 焦点一挪参数就作废(prefix-arg.ts),而底栏收起之后才把焦点还回去 —— 等它还完再攒。
    await new Promise((done) => setTimeout(done, 30))
  }
  for (const d of String(n)) pushDigitKey(Number(d))
  return null
}

/**
 * 主进程请渲染层执行的一条。挂在 PanelHelp 里订阅(它整个 app 期间都在)。
 * `given` 是这条命令带着的 ⌃U 参数,没给是 null。没做成的话返回为什么(已经在底栏说过了),做成了是 null。
 */
export async function runContextCommand(raw: string, given: Given = null): Promise<string | null> {
  const { id, refused } = parseLocalCommand(raw)
  if (refused) return cannot(whyNot(id))
  if (id === 'negative-argument') {
    pushMinusKey()
    return null
  }
  const numbered = parseRunCommand(id)
  if (numbered?.id === 'digit-argument') return startArg(numbered.digit)
  if (!isCommandId(id)) return null

  if (isTaskCommand(id)) {
    const why = runTaskCommand(id)
    return why === null ? null : cannot(why ?? whyNot(id))
  }

  const name = `「${KEYBIND_SHORT[id]}」`
  const done = runLocalCommandAtFocus(id, given)
  if (id === 'isearch-toggle-word' && done === 'unknown') {
    const el = commandFocus()
    const field = el instanceof HTMLTextAreaElement ? ({ kind: 'field', el } as const) : null
    return toggleWordSearch(field) ? null : cannot(`${name}只在输入框、草稿纸、代码里边打边找时管用`)
  }
  if (done === 'nothing') return cannot(`${name}此刻没东西可做`)
  if (done !== 'unknown') return null
  // 连按态是主进程先进的:这儿没人接的(待办备注的表格、代码块里头)让它退出来,不然提示面板挂着,按什么都没用。
  if (isTextAction(id)) window.api.shortcuts.cancelLeader(true)
  // 列表、文档预览的「到头 / 到尾」不靠那一记键:没绑键时从 M-x 也得走得到。
  if (runPanelEdge(id)) return null

  const ask = WHICH[id]
  if (ask) {
    const n = numberOf(given)
    const nth =
      n === null
        ? await readNumber({ prompt: ask, hint: '数过头就到最后一个', min: 1, max: 99 })
        : Math.min(Math.max(n, 1), 99)
    if (nth === null) return '没说第几个'
    window.api.shortcuts.runCommand(numberedCommand(id, nth))
    return null
  }

  // 终端里的键都归 shell,所以它出厂没绑键,没有「那一记」可以替人按 —— 直接进。
  if (id === 'terminal-copy-mode') {
    return enterCopyMode() ? null : cannot(`${name}要在终端里用 —— 先点一下终端`)
  }
  if (id === 'scratch-eval') {
    const ta = scratchText(commandFocus())
    return ta ? evalInScratch(ta, given) : cannot(whyNot(id))
  }

  const mac = window.api.platform === 'darwin'
  const draft = otherDraft()
  // ⌃C ⌃K(人按的 ⌃G 走窗口上那条取消链,到不了这儿)。
  if (id === 'cancel') return draft && fireCancel(CANCEL_LEVEL.OVERLAY, CANCEL_LEVEL.MINIBUFFER, 'discard') ? null : cannot('这儿没有写到一半的东西可以放弃')
  // ⌃C ⌃C 在别的框里是「写完了」:那几处都认 ⌘⏎。
  if (id === 'send' && draft) {
    const missed = fromMainProcess(() => draft.dispatchEvent(keydownFor(mac ? 'meta+enter' : 'ctrl+enter')))
    return missed ? cannot('这个框里没有可提交的') : null
  }

  const local = deliverOf(id) === 'renderer-local'
  // 发送不照绑着的那一记:放大态下它归换行(见 composer-expand.ts),而这儿要的是一定发出去。
  const sig = id === 'send' ? forceSendSig(mac) : kbRef.current[id]
  // ⌃U 在别的平台上没绑,⌥M u 照样走到这儿。Git 状态页自己认 ⌃U,别处的列表认的是「正等着数字」。
  if (id === 'universal-argument' && !sig) {
    const at = commandFocus()
    if (at?.closest('.magit')) at.dispatchEvent(keydownFor('ctrl+u'))
    else pushUniversal()
    return null
  }
  if (!sig) return cannot(local ? whyNot(id) : `${name}没有绑键,从这儿按不动 —— 先去设置里绑一个`)
  const el = targetFor(id)
  if (!el) return cannot(`${name}要在输入框里用 —— 先把光标放进去`)
  el.focus()
  // 没人 preventDefault = 没人认这一记。别让它静静地过去。
  const missed = fromMainProcess(() => withArg(given, () => el.dispatchEvent(keydownFor(sig))))
  return missed ? cannot(local ? whyNot(id) : `${name}此刻用不上`) : null
}
