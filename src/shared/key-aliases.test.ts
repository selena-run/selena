// 附加键这张表的闸。三件事,坏了都没有任何报错:
//   ① 表里写进一条和主键 / 主路径撞上的 —— 它静静地让位,按下去是别的命令;
//   ② 用户改了键之后附加键没让位 —— 他录的那条时灵时不灵;
//   ③ 写进一条没人接得住的附加直接键 —— 按下去什么都不发生。

import { describe, expect, it } from 'vitest'
import { layersOf } from './commands'
import {
  aliasLayers,
  DIRECT_ALIASES,
  directCandidates,
  liveDirectAliases,
  PATH_ALIASES,
  pathLayersOf,
  pickByLayer,
  type KeyCandidate
} from './key-aliases'
import { RIGHT_TAB_LAYERS, TABLESS_LAYERS } from './focus-tabs'
import { describeKey, resolveKey } from './keymap'
import type { ConcreteLayerId } from './layers'
import {
  coerceLeaderKeys,
  DEFAULT_LEADER_KEYS,
  effectiveLeaderKeys,
  LEADER_GROUPS,
  isLeaderEligible,
  isValidLeaderPath,
  leaderLevel,
  leaderSteps,
  liveLeaderAliases,
  pathClash,
  resolveLeaderKey
} from './leader'
import {
  defaultKeybindings,
  isValidKeySignature,
  KEYBIND_ACTIONS,
  signaturesConflict,
  type KeybindAction
} from './store'

const MAC = defaultKeybindings('darwin')
const PLATFORMS = ['darwin', 'linux', 'win32'] as const

/** 两组层有没有交集。`global` 是垫底的那一层,和谁叠着都行(里层先赢)。 */
const overlap = (a: readonly ConcreteLayerId[], b: readonly ConcreteLayerId[]): boolean =>
  a.some((l) => b.includes(l))

describe('★ 出厂的表里一处都不撞', () => {
  it('附加路径:写法合法、挂得上去、和主路径不同处也不互为前缀', () => {
    for (const al of PATH_ALIASES) {
      expect(isValidLeaderPath(al.path) && leaderSteps(al.path).length > 0, al.path).toBe(true)
      expect(isLeaderEligible(al.action), `${al.path} 挂不上去`).toBe(true)
      for (const a of KEYBIND_ACTIONS) {
        expect(pathClash(al.path, DEFAULT_LEADER_KEYS[a] ?? ''), `${al.path} ↔ ${a}`).toBeNull()
      }
    }
    // 一条都没让位 = 表里写的此刻全算数。
    expect(liveLeaderAliases(DEFAULT_LEADER_KEYS)).toEqual(PATH_ALIASES)
  })

  it('附加路径之间:只许同一格、且层不重叠;谁都不是谁的前缀', () => {
    PATH_ALIASES.forEach((a, i) => {
      for (const b of PATH_ALIASES.slice(i + 1)) {
        const clash = pathClash(a.path, b.path)
        if (clash === null) continue
        expect(clash, `${a.path} ↔ ${b.path}`).toBe('same')
        expect(overlap(aliasLayers(a), aliasLayers(b)), `${a.path}:${a.action} 与 ${b.action} 抢同一层`).toBe(false)
      }
    })
  })

  it('附加直接键:写法合法、和三个平台的主键都不撞、彼此不抢同一层', () => {
    for (const al of DIRECT_ALIASES) {
      expect(isValidKeySignature(al.key), al.key).toBe(true)
      for (const p of PLATFORMS) {
        const kb = defaultKeybindings(p)
        for (const a of KEYBIND_ACTIONS) {
          expect(kb[a] !== '' && signaturesConflict(kb[a], al.key), `${al.key} ↔ ${a}(${p})`).toBe(false)
        }
      }
    }
    DIRECT_ALIASES.forEach((a, i) => {
      for (const b of DIRECT_ALIASES.slice(i + 1)) {
        if (!signaturesConflict(a.key, b.key)) continue
        expect(overlap(aliasLayers(a), aliasLayers(b)), `${a.key}:${a.action} 与 ${b.action} 抢同一层`).toBe(false)
      }
    })
  })

  it('附加直接键的层不比命令自己的宽(主进程先过「命令此刻算不算数」那道闸,写宽了就没人接)', () => {
    for (const al of DIRECT_ALIASES) {
      expect(aliasLayers(al).every((l) => layersOf(al.action).includes(l)), al.key).toBe(true)
    }
  })
})

// 照着 emacs 的 C-x 逐行列:这一串 → 人在哪一层 → 哪条命令。不写层 = 在哪儿都是它
// (终端和 magit 里的 C-x 归它们自己,不走这张表)。
describe('★ C-x 整棵树', () => {
  const RIGHT = ['editor', 'filetree', 'git', 'preview', 'doc', 'right'] as const
  const EVERYWHERE = ['global', 'composer', 'chat', 'tasks', 'history', 'scratch', ...RIGHT] as const
  const TABLE: readonly (readonly [string, KeybindAction, (readonly ConcreteLayerId[])?])[] = [
    ['ctrl+f', 'find-file'],
    ['ctrl+s', 'save-file', ['composer', 'chat', 'tasks', ...RIGHT]],
    ['ctrl+s', 'scratch-save-junk', ['scratch', 'scratch-result']],
    ['s', 'save-file', ['composer', 'chat', 'tasks', ...RIGHT]],
    ['s', 'scratch-save-junk', ['scratch', 'scratch-result']],
    ['ctrl+w', 'write-file'],
    ['ctrl+j', 'reveal-in-tree'],
    ['d', 'focus-editor'],
    ['ctrl+l', 'helm-ls-git'],
    ['b', 'helm-mini'],
    ['ctrl+b', 'helm-mini'],
    ['k', 'close-tab', ['composer', 'chat', 'history']],
    ['k', 'close-right-tab', RIGHT],
    // 自己没有标签的几块:关 = 收起。终端和 magit 的 C-x 归它们自己,走不到这儿。
    ['k', 'close-panel', ['tasks', 'scratch', 'scratch-result', 'agedit', 'diag', 'butler']],
    ['arrowleft', 'prev-tab'],
    ['arrowright', 'next-tab'],
    ['o', 'other-panel'],
    ['0', 'close-panel'],
    ['1', 'toggle-maximize'],
    ['3', 'open-right-panel'],
    ['u', 'undo', ['composer', 'editor', 'scratch', 'tasks']],
    ['ctrl+x', 'exchange-point-and-mark', ['composer', 'editor', 'scratch']],
    ['h', 'mark-whole-buffer', ['composer', 'chat', 'editor', 'scratch']],
    ['ctrl+o', 'delete-blank-lines', ['composer', 'editor', 'scratch']],
    ['ctrl+t', 'transpose-lines', ['composer', 'editor', 'scratch']],
    ['ctrl+u', 'upcase-region', ['composer', 'editor', 'scratch']],
    ['ctrl+;', 'comment-line', ['editor']],
    ['ctrl+e', 'scratch-eval', ['scratch']],
    ['ctrl+space', 'jump-back'],
    ['z', 'repeat-last'],
    ['e', 'macro-play'],
    ['`', 'next-error'],
    ['g', 'git-stage'],
    ['p p', 'switch-project'],
    ['p f', 'quick-open'],
    ['p g', 'helm-ag'],
    ['p b', 'helm-mini'],
    ['p c', 'run-build'],
    ['p e', 'focus-terminal'],
    ['p s', 'focus-terminal'],
    ['p v', 'git-stage'],
    ['p d', 'focus-editor'],
    ['p shift+d', 'focus-editor'],
    ['p k', 'close-project'],
    ['t 2', 'new-tab'],
    ['t 0', 'close-tab'],
    ['t o', 'next-tab'],
    ['t shift+o', 'prev-tab'],
    ['t u', 'reopen-tab'],
    ['t b', 'helm-mini'],
    ['v v', 'git-stage'],
    ['v d', 'git-stage'],
    ['v =', 'git-stage'],
    ['v shift+p', 'git-push'],
    ['v shift+=', 'git-pull'],
    ['v l', 'file-history'],
    ['t r', 'rename-chat'],
    ['ctrl+arrowleft', 'prev-tab'],
    ['ctrl+arrowright', 'next-tab'],
    ['ctrl+shift+=', 'font-bigger'],
    ['ctrl+=', 'font-bigger'],
    ['ctrl+-', 'font-smaller'],
    ['ctrl+0', 'font-reset']
  ]
  const at = (path: string, layer: ConcreteLayerId): ReturnType<typeof resolveLeaderKey> => {
    const steps = ['ctrl+x', ...path.split(' ')]
    const sig = steps[steps.length - 1]!
    return resolveLeaderKey({
      sig,
      key: sig,
      repeat: false,
      digit: /^[1-9]$/.test(sig) ? Number(sig) : null,
      path: steps.slice(0, -1),
      leaderSig: 'alt+m',
      cancelSig: 'ctrl+g',
      leaderKeys: DEFAULT_LEADER_KEYS,
      layers: ['global', layer]
    })
  }

  for (const [path, action, on = EVERYWHERE] of TABLE) {
    it(`⌃X ${path} → ${action}`, () => {
      for (const l of on) expect(at(path, l), l).toMatchObject({ kind: 'fire', action })
    })
  }

  it('改字的那两条在没有字可改的地方:说在哪儿能用,不说「没有绑定」', () => {
    for (const path of ['u', 'ctrl+x']) expect(at(path, 'terminal').kind, path).toBe('elsewhere')
  })

  it('算一行只在草稿纸的正文里:别处、连同它的结果抽屉,都说在哪儿能用', () => {
    for (const l of EVERYWHERE.filter((l) => l !== 'scratch')) expect(at('ctrl+e', l).kind, l).toBe('elsewhere')
    expect(at('ctrl+e', 'scratch-result').kind).toBe('elsewhere')
  })

  it.each(['2', '4', '5', 'n', '8', 'a', 'i', 'ctrl+c', 'ctrl+z', 'ctrl+k', 'ctrl+q', 'ctrl+r', 'ctrl+v'])(
    '有意不做的:⌃X %s 说「没有绑定」',
    (path) => {
      for (const l of EVERYWHERE) expect(at(path, l), l).toMatchObject({ kind: 'exit', reason: 'unknown' })
    }
  )

  it('三个组都有名字', () => {
    for (const g of ['p', 't', 'v']) expect(LEADER_GROUPS[`ctrl+x ${g}`], g).toBeTruthy()
  })
})

describe('★ ⌃H / ⌃C / ⌥G / ⌥S 每一格在哪儿跑哪条', () => {
  const at = (path: string, layer: ConcreteLayerId): ReturnType<typeof resolveLeaderKey> => {
    const steps = path.split(' ')
    const sig = steps[steps.length - 1]!
    return resolveLeaderKey({
      sig,
      key: sig,
      repeat: false,
      digit: null,
      path: steps.slice(0, -1),
      leaderSig: 'alt+m',
      cancelSig: 'ctrl+g',
      leaderKeys: DEFAULT_LEADER_KEYS,
      layers: ['global', layer]
    })
  }
  const TABLE: readonly [path: string, action: KeybindAction, on: readonly ConcreteLayerId[]][] = [
    ['ctrl+h k', 'describe-key', ['composer', 'editor']],
    ['ctrl+h c', 'describe-key-briefly', ['composer', 'editor']],
    ['ctrl+h l', 'view-lossage', ['composer', 'editor']],
    ['ctrl+h w', 'run-command', ['composer', 'editor']],
    ['ctrl+c ctrl+c', 'send', ['composer', 'tasks', 'doc', 'git', 'butler']],
    ['ctrl+c ctrl+k', 'stop-answer', ['composer', 'chat', 'butler']],
    ['ctrl+c ctrl+k', 'cancel', ['tasks', 'doc']],
    ['ctrl+c ctrl+p', 'prev-prompt', ['composer', 'chat']],
    ['ctrl+c ctrl+n', 'next-prompt', ['composer', 'chat']],
    ['ctrl+c c', 'capture-task', ['composer', 'editor', 'chat']],
    ['ctrl+c a', 'focus-tasks', ['composer', 'editor', 'chat']],
    ['ctrl+c o', 'open-externally', ['composer', 'editor', 'chat']],
    ['alt+g g', 'goto-line', ['composer', 'editor']],
    ['alt+g alt+g', 'goto-line', ['composer', 'editor']],
    ['alt+g n', 'next-error', ['composer', 'editor']],
    ['alt+g alt+p', 'previous-error', ['composer', 'editor']],
    ['alt+g i', 'goto-symbol', ['composer', 'editor', 'doc', 'chat']],
    ['alt+g l', 'goto-last-change', ['composer', 'editor']],
    ['alt+s o', 'isearch-forward', ['editor', 'scratch', 'agedit', 'doc']],
    ['alt+s .', 'helm-swoop', ['composer', 'chat']],
    ['alt+s w', 'isearch-toggle-word', ['composer', 'chat', 'scratch', 'tasks']]
  ]
  it.each(TABLE)('%s → %s', (path, action, on) => {
    for (const l of on) expect(at(path, l), l).toMatchObject({ kind: 'fire', action })
  })

  it('没有东西可发、可丢的地方:说在哪儿能用', () => {
    for (const path of ['ctrl+c ctrl+c', 'ctrl+c ctrl+k']) expect(at(path, 'editor').kind, path).toBe('elsewhere')
  })
})

describe('★ 主键恒优先:撞上了整格让位', () => {
  const paths = (over: Partial<Record<KeybindAction, string>>): string[] =>
    liveLeaderAliases({ ...DEFAULT_LEADER_KEYS, ...over }).map((a) => a.path)

  it('同一处:那一格上的附加键全让,别的格不动', () => {
    const got = paths({ 'toggle-butler': 'ctrl+x k' })
    expect(got).not.toContain('ctrl+x k')
    expect(got).toContain('ctrl+x b')
    // 让位之后那一格就只剩用户那条,在哪一层都是它。
    const node = leaderLevel(['ctrl+x'], { ...DEFAULT_LEADER_KEYS, 'toggle-butler': 'ctrl+x k' }).find((n) => n.key === 'k')
    expect(node).toMatchObject({ kind: 'action', candidates: [{ action: 'toggle-butler' }] })
  })

  it('用户把那一格做成组 / 那条路径穿过附加键:也让', () => {
    expect(paths({ 'toggle-butler': 'ctrl+x k b' })).not.toContain('ctrl+x k')
  })

  it('用户清空主路径 / 改走主路径,附加键不受影响', () => {
    expect(paths({ 'close-tab': '', 'save-file': 'z' })).toEqual(PATH_ALIASES.map((a) => a.path))
  })

  it('直接键同一条规则;整族 num 也算撞', () => {
    expect(liveDirectAliases(MAC)).toEqual(DIRECT_ALIASES)
    const kb = { ...MAC, 'toggle-butler': 'ctrl+shift+-' }
    expect(liveDirectAliases(kb).map((a) => a.key)).toEqual(DIRECT_ALIASES.map((a) => a.key).filter((k) => k !== 'ctrl+shift+-'))
    expect(resolveKey('ctrl+shift+-', ['global', 'composer'], kb)).toBe('toggle-butler')
    expect(directCandidates('ctrl+shift+-', kb)).toEqual([])
  })

  it('存档读写一个字没变:附加键不会混进去', () => {
    expect(coerceLeaderKeys({ 'close-tab': 't w' })).toEqual({ 'close-tab': 't w' })
    expect(Object.values(DEFAULT_LEADER_KEYS)).not.toContain('ctrl+x k')
    expect(Object.values(MAC)).not.toContain('ctrl+shift+-')
  })
})

describe('pickByLayer', () => {
  const C: KeyCandidate[] = [
    { action: 'close-tab', layers: ['global'] },
    { action: 'close-right-tab', layers: ['editor', 'doc'] },
    { action: 'toggle-butler', layers: ['minibuffer'] }
  ]
  const pick = (...stack: ConcreteLayerId[]): string | undefined => pickByLayer(C, stack)?.action

  it('从最里面往外找,外层先写也不抢', () => {
    expect(pick('global', 'editor')).toBe('close-right-tab')
    expect(pick('global', 'editor', 'minibuffer')).toBe('toggle-butler')
    expect(pick('global', 'chat')).toBe('close-tab')
  })

  it('层栈漏报了 global 也垫得住;一个都不算数给 null', () => {
    expect(pick('chat')).toBe('close-tab')
    expect(pick()).toBe('close-tab')
    expect(pickByLayer(C.slice(1), ['global', 'chat'])).toBeNull()
  })
})

describe('路径比命令自己的层宽', () => {
  it('保存文件走路径哪儿都行,⌘S 仍然只在编辑器那几层', () => {
    expect(pathLayersOf('save-file')).toEqual(['global'])
    expect(layersOf('save-file')).not.toContain('global')
    expect(resolveKey('meta+s', ['global', 'chat'], MAC)).toBeNull()
    expect(pathLayersOf('new-file')).toEqual(layersOf('new-file'))
  })
})

describe('★ 附加直接键:谁在哪一层认得它', () => {
  it('⌃⇧- 撤销、⌥⇧- 重做,在能改字的地方;只读的地方不认', () => {
    for (const l of ['composer', 'editor', 'scratch', 'minibuffer', 'helm'] as const) {
      expect(resolveKey('ctrl+shift+-', ['global', l], MAC), l).toBe('undo')
      expect(resolveKey('alt+shift+-', ['global', l], MAC), l).toBe('redo')
    }
    for (const l of ['chat', 'terminal', 'magit'] as const) {
      expect(resolveKey('ctrl+shift+-', ['global', l], MAC), l).toBeNull()
    }
  })

  it('待办:⌃⇧- 也是撤销(撤最近一次待办改动);那份历史没有重做', () => {
    expect(resolveKey('ctrl+shift+-', ['global', 'tasks'], MAC)).toBe('undo')
    expect(resolveKey('alt+shift+-', ['global', 'tasks'], MAC)).toBeNull()
  })

  it('★ ⌘Z 和 ⌃/ 一样(待办里也是),⌘⇧Z 和 ⌃⇧/ 一样;代码编辑器自己接,不归这儿', () => {
    for (const l of ['composer', 'scratch', 'minibuffer', 'helm'] as const) {
      expect(resolveKey('meta+z', ['global', l], MAC), l).toBe('undo')
      expect(resolveKey('meta+shift+z', ['global', l], MAC), l).toBe('redo')
    }
    expect(resolveKey('meta+z', ['global', 'tasks'], MAC)).toBe('undo')
    expect(resolveKey('meta+shift+z', ['global', 'tasks'], MAC)).toBeNull()
    for (const l of ['editor', 'chat', 'terminal'] as const) expect(resolveKey('meta+z', ['global', l], MAC), l).toBeNull()
  })

  it('查键(⌥M H K)按得出名字:能用时说命令,用不上时说在哪儿能用', () => {
    expect(describeKey('ctrl+shift+-', null, ['global', 'composer'], MAC, MAC.leader)).toMatchObject({
      kind: 'command',
      id: 'undo',
      active: true
    })
    expect(describeKey('alt+shift+-', null, ['global', 'tasks'], MAC, MAC.leader)).toMatchObject({
      kind: 'command',
      id: 'redo',
      active: false,
      layers: layersOf('redo')
    })
    // 终端里不带 ⌘ 的 ⌥ 键归 shell,附加键也一样。
    expect(describeKey('alt+shift+-', null, ['global', 'terminal'], MAC, MAC.leader)).toEqual({ kind: 'terminal', id: 'redo' })
  })
})

// Spacemacs 那边每一格叫什么写在右边;左边是在 Selena 里按下去真的跑的那条。
// 走的是面板和路由共用的 leaderLevel + pickByLayer,所以主路径和附加路径都算在内。
describe('★ ⌥M 底下逐格:按 Spacemacs 的键,落到对的命令上', () => {
  const at = (path: string, layer: ConcreteLayerId = 'global'): string | undefined => {
    const steps = leaderSteps(path)
    const digit = /^[1-9]$/.test(steps.at(-1) ?? '')
    const node = leaderLevel(steps.slice(0, -1), DEFAULT_LEADER_KEYS).find(
      (n) => n.key === steps.at(-1) || (digit && n.key === 'num')
    )
    if (node?.kind !== 'action') return node?.kind
    return (pickByLayer(node.candidates, ['global', layer]) ?? undefined)?.action
  }

  it.each<[path: string, action: KeybindAction, spacemacs: string]>([
    ['tab', 'last-tab', 'alternate-buffer'],
    ['space', 'run-command', 'SPC SPC / M-x'],
    ["'", 'focus-terminal', 'open shell'],
    ['shift+8', 'helm-ag-at-point', 'search project w/input'],
    ['shift+/', 'describe-bindings', 'show keybindings'],
    ['3', 'select-panel', 'winum-select-window-3'],
    ['b b', 'helm-mini', 'helm-mini'],
    ['b d', 'close-tab', 'kill-this-buffer'],
    ['b n', 'next-tab', 'next-buffer'],
    ['b p', 'prev-tab', 'previous-buffer'],
    ['b s', 'toggle-scratch', 'switch-to-scratch-buffer'],
    ['b u', 'reopen-tab', 'reopen-killed-buffer'],
    ['b .', 'tab-transient', 'buffer-transient-state'],
    ['w w', 'other-panel', 'other-window'],
    ['w d', 'close-panel', 'delete-window'],
    ['w m', 'toggle-maximize', 'toggle-maximize-buffer'],
    ['w u', 'layout-undo', 'winner-undo'],
    ['w shift+d', 'layout-dev', '—'],
    ['f f', 'find-file', 'helm-find-files'],
    ['f b', 'bookmark-list', 'helm-filtered-bookmarks'],
    ['f shift+r', 'rename-file', 'rename-current-buffer-file'],
    ['f d', 'delete-file', 'delete-current-buffer-file'],
    ['f y y', 'copy-path', 'copy-file-path'],
    ['f y shift+y', 'copy-path-relative', 'projectile-copy-file-path'],
    ['f y l', 'copy-path-line', 'copy-file-path-with-line'],
    ['f y shift+l', 'copy-path-relative-line', '—'],
    ['f y n', 'copy-path-name', 'copy-file-name'],
    ['p b', 'helm-mini', 'projectile-switch-to-buffer'],
    ['p v', 'git-stage', 'projectile-vc'],
    ['p t', 'focus-editor', 'treemacs'],
    ["p '", 'focus-terminal', 'projectile-shell'],
    ['p k', 'close-project', 'projectile-kill-buffers'],
    ['l l', 'switch-project', 'layouts: switch'],
    ['l 2', 'select-project', 'switch-to-layout-2'],
    ['l tab', 'last-project', 'last layout'],
    ['s s', 'helm-swoop', 'helm-swoop'],
    ['s p', 'helm-ag', 'project-smart-do-search'],
    ['s f', 'helm-ag', 'helm-files-smart-do-search'],
    ['s shift+p', 'helm-ag-at-point', 'project search w/input'],
    ['s l', 'helm-resume', 'last-search-buffer'],
    ['r l', 'helm-resume', 'helm-resume'],
    ['r m', 'jump-list', 'all-mark-rings'],
    ['e n', 'next-error', 'next-error'],
    ['e p', 'previous-error', 'previous-error'],
    ['e l', 'list-errors', 'toggle-flycheck-error-list'],
    ['c r', 'rerun-command', 'recompile'],
    ['c k', 'stop-command', 'kill-compilation'],
    ['c i', 'send-to-chat', '—'],
    ['c s', 'helm-swoop', '—'],
    ['shift+4 d i', 'send-to-chat', 'insert @ reference'],
    ['a o shift+c o', 'clock-out', 'org-clock-out'],
    ['a o shift+c j', 'clock-goto', 'org-clock-goto'],
    ['h h', 'describe-at-point', 'lsp-describe-thing-at-point'],
    ['h d k', 'describe-key', 'describe-key'],
    ['h d b', 'describe-bindings', 'describe-bindings'],
    ['h d m', 'describe-mode', 'describe-mode'],
    ['0', 'focus-editor', 'treemacs-select-window'],
    ['w tab', 'last-panel', 'alternate-window'],
    ['w arrowleft', 'panel-left', 'evil-window-left'],
    ['w arrowdown', 'panel-down', 'evil-window-down'],
    ['w arrowup', 'panel-up', 'evil-window-up'],
    ['w arrowright', 'panel-right', 'evil-window-right'],
    ['w h', 'panel-left', 'evil-window-left'],
    ['w j', 'panel-down', 'evil-window-down'],
    ['w k', 'panel-up', 'evil-window-up'],
    ['w l', 'toggle-history', '—(那边是 evil-window-right)'],
    ['w /', 'open-right-panel', 'split-window-right'],
    ['w v', 'open-right-panel', 'split-window-right'],
    ['w shift+v', 'open-right-panel', 'split-window-right-and-focus'],
    ['p r', 'recent-files', 'helm-projectile-recentf'],
    ['s b', 'search-open-files', 'helm-buffers-smart-do-search'],
    ['s d', 'search-dir', 'helm-dir-smart-do-search'],
    ['f y c', 'copy-path-line-column', 'copy-file-path-with-line-column'],
    ['f y d', 'copy-path-dir', 'copy-directory-path'],
    ['f c', 'copy-file', 'save-as'],
    ['b f', 'reveal-in-finder', 'reveal-in-osx-finder'],
    ['j w', 'avy-jump', 'evil-avy-goto-word-or-subword-1'],
    ['shift+t s', 'pick-skin', 'helm-themes'],
    ['shift+t n', 'next-skin', 'cycle-spacemacs-theme'],
    ['shift+t shift+n', 'prev-skin', 'cycle-spacemacs-theme-backward'],
    ['a o shift+c i', 'clock-in', 'org-clock-in'],
    ['a o shift+c c', 'clock-cancel', 'org-clock-cancel']
  ])('⌥M %s → %s(%s)', (path, action) => {
    expect(at(path)).toBe(action)
  })

  // 和改字无关的那几条,人在哪儿都按得动。
  it.each<[path: string, action: KeybindAction, spacemacs: string]>([
    ['x shift+o', 'link-open', 'link-hint-open-link'],
    ['x shift+y', 'link-copy', 'link-hint-copy-link'],
    ['x o', 'link-open-at-point', 'link-hint-open-link-at-point'],
    ['x y', 'link-copy-at-point', 'link-hint-copy-link-at-point'],
    ['x m', 'link-open-many', 'link-hint-open-multiple-links'],
    ['x shift+a', 'link-open-all', 'link-hint-open-all-links'],
    ['x x', 'quickrun', 'quickrun'],
    ['x w d', 'look-up-word', 'osx-dictionary-search-pointer'],
    ['x e', 'string-edit', 'string-edit-at-point']
  ])('⌥M %s → %s(%s),在哪儿都算数', (path, action) => {
    for (const l of ['composer', 'chat', 'editor', 'terminal', 'filetree', 'preview', 'doc'] as const) expect(at(path, l), l).toBe(action)
  })

  // `SPC x` 那一组改的是手上的字,只在能打字的地方算数。
  it.each<[path: string, action: KeybindAction, spacemacs: string]>([
    ['x c', 'count-words', 'count-region'],
    ['x w c', 'count-words', 'count-words-analysis'],
    ['x shift+u', 'upcase-region', 'upcase-region'],
    ['x d space', 'just-one-space', 'cycle-spacing'],
    ['x d l', 'delete-blank-lines', 'delete-blank-lines'],
    ['x d w', 'delete-trailing-whitespace', 'delete-trailing-whitespace'],
    ['x l d', 'duplicate-line', 'duplicate-line-or-region'],
    ['x l s', 'sort-lines', 'sort-lines'],
    ['x l u', 'delete-duplicate-lines', 'uniquify-lines'],
    ['x t c', 'transpose-chars', 'transpose-chars'],
    ['x t w', 'transpose-words', 'transpose-words'],
    ['x t l', 'transpose-lines', 'transpose-lines'],
    ['x tab', 'indent-rigidly', 'indent-rigidly'],
    ['x u', 'downcase-region', 'downcase-region'],
    ['x .', 'drag-stuff-transient', 'drag-stuff-transient-state/body'],
    ['x shift+j', 'drag-stuff-down', 'drag-stuff-transient-state/drag-stuff-down'],
    ['x shift+k', 'drag-stuff-up', 'drag-stuff-transient-state/drag-stuff-up'],
    ['x n', 'multi-line-transient', 'multi-line-transient-state/body'],
    ['x a a', 'align', 'align'],
    ['x a c', 'align-current', 'align-current'],
    ['x a r', 'align-repeat', 'align-repeat'],
    ['x a m', 'align-repeat-math-oper', 'align-repeat-math-oper'],
    ['x a shift+5', 'align-repeat-percent', 'xa%'],
    ['x a shift+7', 'align-repeat-ampersand', 'xa&'],
    ['x a shift+9', 'align-repeat-left-paren', 'xa('],
    ['x a shift+0', 'align-repeat-right-paren', 'xa)'],
    ['x a shift+[', 'align-repeat-left-curly-brace', 'xa{'],
    ['x a shift+]', 'align-repeat-right-curly-brace', 'xa}'],
    ['x a [', 'align-repeat-left-square-brace', 'xa['],
    ['x a ]', 'align-repeat-right-square-brace', 'xa]'],
    ['x a ,', 'align-repeat-comma', 'xa,'],
    ['x a .', 'align-repeat-decimal', 'xa.'],
    ['x a shift+;', 'align-repeat-colon', 'xa:'],
    ['x a ;', 'align-repeat-semicolon', 'xa;'],
    ['x a =', 'align-repeat-equal', 'xa='],
    ['x a \\', 'align-repeat-backslash', 'xa\\'],
    ['x a shift+\\', 'align-repeat-bar', 'xa|'],
    ['x l shift+s', 'sort-lines-reverse', 'sort-lines-reverse'],
    ['x l c', 'sort-lines-by-column', 'sort-lines-by-column'],
    ['x l shift+c', 'sort-lines-by-column-reverse', 'sort-lines-by-column-reverse'],
    ['x l k', 'kill-back-to-indentation', 'kill-back-to-indentation'],
    ['x l r', 'randomize-lines', 'randomize-lines'],
    ['x w r', 'randomize-words', 'randomize-words'],
    ['x i -', 'string-inflection-kebab-case', 'xi-'],
    ['x i k', 'string-inflection-kebab-case', 'xik'],
    ['x i c', 'string-inflection-lower-camelcase', 'xic'],
    ['x i shift+c', 'string-inflection-camelcase', 'xiC'],
    ['x i shift+-', 'string-inflection-underscore', 'xi_'],
    ['x i u', 'string-inflection-underscore', 'xiu'],
    ['x i shift+u', 'string-inflection-upcase', 'xiU'],
    ['x i i', 'inflection-transient', 'string-inflection-transient-state/body']
  ])('⌥M %s → %s(%s),只在能打字的地方', (path, action) => {
    for (const l of ['composer', 'editor', 'scratch'] as const) expect(at(path, l), l).toBe(action)
    expect(at(path, 'filetree')).toBeUndefined()
  })

  it.each<[path: string, left: KeybindAction, right: KeybindAction]>([
    ['b n', 'next-tab', 'next-right-tab'],
    ['b p', 'prev-tab', 'prev-right-tab'],
    ['b u', 'reopen-tab', 'reopen-right-tab']
  ])('⌥M %s 按焦点在哪一边:对话 %s / 右侧 %s', (path, left, right) => {
    for (const l of ['composer', 'chat', 'terminal', 'tasks'] as const) expect(at(path, l), l).toBe(left)
    for (const l of ['editor', 'filetree', 'preview', 'git', 'right'] as const) expect(at(path, l), l).toBe(right)
    // magit 盖在上面、自己没有标签:往前往后说的是底下那排对话。
    expect(at(path, 'magit')).toBe(left)
  })

  it('★ ⌥M b d 和 ⌘W 关的是同一样:对话 / 右侧标签 / 收起没有标签的那一块', () => {
    for (const l of ['global', 'composer', 'chat', 'history'] as const) expect(at('b d', l), l).toBe('close-tab')
    for (const l of RIGHT_TAB_LAYERS) expect(at('b d', l), l).toBe('close-right-tab')
    for (const l of TABLESS_LAYERS) expect(at('b d', l), l).toBe('close-panel')
  })
})

describe('★ 出厂的树改过之后,他自己录的那条还按得动', () => {
  it('一条都没录过:就是出厂那份', () => {
    expect(effectiveLeaderKeys({})).toEqual(DEFAULT_LEADER_KEYS)
  })

  it('录的是 `s x`,而 s 现在是搜索组:两边都在(不撞)', () => {
    const keys = effectiveLeaderKeys({ 'copy-message': 's x' })
    expect(keys['copy-message']).toBe('s x')
    expect(keys['helm-swoop']).toBe('s s')
  })

  it('录的是单独一个 `s` / 正好同一格 / 从出厂叶子里穿过去:出厂的让位,别的不动', () => {
    expect(effectiveLeaderKeys({ 'copy-message': 's' })['helm-swoop']).toBe('')
    expect(effectiveLeaderKeys({ 'copy-message': 'w u' })['layout-undo']).toBe('')
    expect(effectiveLeaderKeys({ 'copy-message': 'w u' })['maximize-preview']).toBe('w z')
    expect(effectiveLeaderKeys({ 'copy-message': 'space y' })['run-command']).toBe('')
  })

  it('录成空串(不要前缀路径)不算占着格子', () => {
    expect(effectiveLeaderKeys({ 'copy-message': '' })).toEqual({ ...DEFAULT_LEADER_KEYS, 'copy-message': '' })
  })
})
