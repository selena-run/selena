// Selena 这一侧的键位:从产品自己的登记表现算成一张平表,由 keys-cli.mjs 用 esbuild 打包后读。
// 是**出厂**的键位(mac),设置里改过的不算。
//
// 每一张会按得动的表都要在这儿有一段。漏一张,对比就会把已经有的报成没有。登记表之外写死在代码里的
// 列在 HARDCODED:读得到的由 keys-cli.mjs 去源码里认,读不到的照实说「这里看不到」。
import { COMMANDS, layersOf } from '../../src/shared/commands'
import { HELM_PANEL_KEYS } from '../../src/shared/helm-keys'
import { aliasLayers, liveDirectAliases, pathLayersOf } from '../../src/shared/key-aliases'
import { builtinKey } from '../../src/shared/keybinds'
import { defaultKeybindings } from '../../src/shared/keybind-defaults'
import type { LayerId } from '../../src/shared/layers'
import { DEFAULT_LEADER_KEYS, LEADER_ROOTS, isLeaderRootSig, leaderSteps, liveLeaderAliases } from '../../src/shared/leader'
import { GLOBAL, keySigs } from '../../src/shared/magit/keys'
import { KEYMAPS } from '../../src/shared/magit/spec.gen'
import type { KeybindAction } from '../../src/shared/store'
import { STAY_AFTER, TRANSIENTS, type TransientId } from '../../src/shared/transient'
import { BARE_KEYMAPS, bareKeySignature, bareKeysFor } from '../../src/renderer/src/emacs/bare-keys'
import { answerOf } from '../../src/renderer/src/emacs/query-replace'
import { listNavKey } from '../../src/renderer/src/list-nav'

export { keySigs }
export { describeStep } from '../../src/shared/keymap'
export { DEFAULT_LEADER_KEYS, LEADER_ROOTS }

export type How = '直接键' | '附加键' | '前缀' | '附加前缀' | '连按' | '单键' | '面板键' | 'magit'

export interface SelenaKey {
  /** 整串签名,空格分段(`alt+m g s`)。`num` 占住 1–9。 */
  sig: string
  /** 命令 id;单键是那张表里的动作名;magit 是 Emacs 命令名。 */
  what: string
  label: string
  layers: readonly string[]
  how: How
}

export const bindings = defaultKeybindings('darwin')
const leader = bindings.leader
const LABEL = new Map<string, string>(COMMANDS.map((c) => [c.id, c.label]))
const row = (sig: string, what: string, layers: readonly string[], how: How): SelenaKey => ({ sig, what, label: LABEL.get(what) ?? what, layers, how })

/** 前缀路径补上打头那记(根自己就在路径里)。 */
const full = (path: string): string => (isLeaderRootSig(leaderSteps(path)[0]) ? path : `${leader} ${path}`)

function pathRows(): SelenaKey[] {
  const out: SelenaKey[] = []
  const add = (path: string, action: KeybindAction, layers: readonly string[], how: How, stay?: TransientId): void => {
    out.push(row(full(path), action, layers, how))
    if (!stay) return
    for (const k of TRANSIENTS[stay].keys) for (const sig of k.sigs) out.push(row(`${full(path)} ${sig}`, k.action, layers, '连按'))
  }
  for (const [action, path] of Object.entries(DEFAULT_LEADER_KEYS) as [KeybindAction, string][]) add(path, action, pathLayersOf(action), '前缀', STAY_AFTER[action])
  for (const al of liveLeaderAliases(DEFAULT_LEADER_KEYS)) add(al.path, al.action, aliasLayers(al), '附加前缀', al.stay ?? STAY_AFTER[al.action])
  return out
}

/** KeyboardEvent.key → 签名里的写法。`answerOf` 那张表没导出,就挨个键问它一遍:以后多认一个键,这儿自己跟着有。 */
const PRESSED: Readonly<Record<string, string>> = {
  ...Object.fromEntries(Array.from({ length: 94 }, (_, i) => String.fromCharCode(33 + i)).map((c) => [c, keySigs(c)])),
  ' ': 'space', Enter: 'enter', Tab: 'tab', Escape: 'escape', Backspace: 'backspace', Delete: 'delete', Home: 'home', End: 'end',
  PageUp: 'pageup', PageDown: 'pagedown', ArrowUp: 'arrowup', ArrowDown: 'arrowdown', ArrowLeft: 'arrowleft', ArrowRight: 'arrowright'
}

/** 走行时除了单键表还问 `listNavKey`(⌃N / ⌃P)的面板,和问它的那个文件。对话不在内:那儿 ⌃N 走的是一行字。 */
export const LIST_NAV: Readonly<Partial<Record<LayerId, string>>> = {
  tasks: 'src/renderer/src/tasks.tsx', filetree: 'src/renderer/src/editor/index.tsx', history: 'src/renderer/src/history-sidebar.tsx',
  notif: 'src/renderer/src/notification-center.tsx', ask: 'src/renderer/src/overlays.tsx', git: 'src/renderer/src/editor/git.tsx',
  'scratch-result': 'src/renderer/src/scratch-result.tsx'
}
const listRows = (Object.keys(LIST_NAV) as LayerId[]).flatMap((layer) =>
  [...'abcdefghijklmnopqrstuvwxyz'].flatMap((key) => {
    const nav = listNavKey({ key, ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })
    return nav ? [{ ...row(`ctrl+${key}`, `${nav}-row`, [layer], '面板键'), label: nav === 'next' ? '下一行' : '上一行' }] : []
  })
)
// 逐个替换问话时的回答。
const answerRows = Object.entries(PRESSED).flatMap(([key, sig]) => (answerOf(key) ? [{ ...row(sig, `replace:${answerOf(key)}`, ['query-replace'], '面板键'), label: '逐个替换的回答' }] : []))

export const keys: readonly SelenaKey[] = [
  // `leader` 是前缀本身,不算一条命令 —— 算进来的话 `M-m` 就到此为止,底下的键全被它挡住。
  ...COMMANDS.filter((c) => bindings[c.id] && c.id !== 'leader').map((c) => row(bindings[c.id], c.id, layersOf(c.id), '直接键')),
  // `num` 只占 1–9;数字参数连 0 也认(⌃1 ⌃0 = 10)。
  row(bindings['digit-argument'].replace(/num$/, '0'), 'digit-argument', layersOf('digit-argument'), '直接键'),
  ...liveDirectAliases(bindings).map((al) => row(al.key, al.action, aliasLayers(al), '附加键')),
  ...pathRows(),
  ...(Object.keys(BARE_KEYMAPS) as LayerId[]).flatMap((layer) =>
    bareKeysFor(layer).flatMap((k) => k.keys.map((key) => ({ sig: bareKeySignature(key), what: k.action, label: k.label, layers: [layer], how: '单键' as const })))
  ),
  ...listRows,
  ...answerRows,
  ...[...HELM_PANEL_KEYS].map((sig) => ({ sig, what: `helm ${sig}`, label: '搜索面板自己的键(renderer/helm.tsx)', layers: ['helm'], how: '面板键' as const })),
  ...Object.entries({ global: GLOBAL, ...KEYMAPS }).flatMap(([map, m]) =>
    Object.entries(m).filter(([key]) => !key.startsWith('remap:')).map(([key, cmd]) => ({ sig: keySigs(key), what: cmd, label: map === 'global' ? 'magit 各屏' : map, layers: ['magit'], how: 'magit' as const }))
  )
]

/** 不占键、只从 M-x 叫的。 */
export const mxOnly: readonly { what: string; label: string }[] = COMMANDS.filter((c) => c.id !== 'leader' && !keys.some((k) => k.what === c.id && k.how !== 'magit')).map((c) => ({ what: c.id, label: c.label }))

export const commandIds: readonly string[] = COMMANDS.map((c) => c.id)
export const bareActions: Readonly<Record<string, readonly string[]>> = Object.fromEntries((Object.keys(BARE_KEYMAPS) as LayerId[]).map((l) => [l, bareKeysFor(l).map((k) => k.action)]))
export const builtin = (sig: string): string | null => builtinKey(sig, true)?.what ?? null

/** 写死在代码里、登记表看不见的那几处。`table` 是源码里那张表的名字:有的话读得到键,没有就只能去看代码。 */
export const HARDCODED: readonly { layer: string; name: string; file: string; table?: string }[] = [
  { layer: 'isearch', name: '边打边找', file: 'src/renderer/src/isearch.ts', table: 'KEYS' },
  { layer: 'copy-mode', name: '终端拷贝模式', file: 'src/renderer/src/term-copy-mode.ts', table: 'COPY_MODE_KEYS' },
  { layer: 'editor', name: '代码编辑器(连同 Monaco 自带的)', file: 'src/renderer/src/monaco.ts' },
  { layer: 'agedit', name: '批量编辑的 ⌃C 那几记', file: 'src/renderer/src/editor/ag-edit-pane.tsx' },
  { layer: 'git', name: '经典改动列表的 ← →', file: 'src/renderer/src/editor/git.tsx' },
  { layer: 'doc', name: '查找条', file: 'src/renderer/src/find-bar.tsx' },
  { layer: 'helm', name: '搜索面板', file: 'src/renderer/src/helm.tsx' },
  { layer: 'minibuffer', name: '底栏问话', file: 'src/renderer/src/minibuffer.tsx' }
]
