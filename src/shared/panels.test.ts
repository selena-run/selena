// shared/panels.ts 那张表的闸。
//
// 它存在的理由只有一个:**未来加一块面板时,漏接的地方要在这里红,而不是在用户按下快捷键
// 发现没反应时才发现。** 表里一条条目要往四个地方派生(可改绑动作 / 键位默认值 / 动作类别 /
// 主进程路由),TypeScript 只管得住其中两个(KEYBIND_KINDS 和 KEYBIND_LABELS 是
// Record<KeybindAction, …>,漏了会编译不过),剩下的靠下面这些。
//
// KEYBIND_LABELS 搬到 shared/keybinds.ts 之后,这里还能多断言一件 TS 管不住的事:
// 中文名不能是空串(它只保证键齐,不保证值非空)。

import { describe, expect, it } from 'vitest'
import { layersOf } from './commands'
import { KEYBIND_LABELS } from './keybinds'
import { DEFAULT_LEADER_KEYS, isLeaderEligible, isValidLeaderPath, leaderSteps } from './leader'
import { isPanelId, PANELS, panelForSignature, type PanelId } from './panels'
import {
  CODE_ACTIONS,
  LINE_ACTIONS,
  MX_COMMANDS,
  defaultKeybindings,
  FILE_COMMANDS,
  GIT_COMMANDS,
  isMxCommand,
  isFileCommand,
  isGitCommand,
  isResizeCommand,
  isRightTabCommand,
  isUiCommand,
  isViewCommand,
  isValidKeySignature,
  isWindowCommand,
  KEYBIND_ACTIONS,
  KEYBIND_KINDS,
  RESERVED_SIGNATURES,
  RESIZE_COMMANDS,
  RIGHT_TAB_COMMANDS,
  signaturesConflict,
  UI_COMMANDS,
  VIEW_COMMANDS,
  WINDOW_COMMANDS,
  type KeybindAction
} from './store'

const PLATFORMS = ['darwin', 'win32'] as const

describe('PANELS 这张表本身', () => {
  it('id 与 action 都不重样', () => {
    expect(new Set(PANELS.map((p) => p.id)).size).toBe(PANELS.length)
    expect(new Set(PANELS.map((p) => p.action)).size).toBe(PANELS.length)
  })

  it('每块面板都进了 KEYBIND_ACTIONS,且算 global(哪个 view 拿着焦点都得能收放它)', () => {
    for (const p of PANELS) {
      expect(KEYBIND_ACTIONS, `${p.id} 没进 KEYBIND_ACTIONS`).toContain(p.action)
      expect(KEYBIND_KINDS[p.action as KeybindAction], `${p.id} 的类别`).toBe('global')
    }
  })

  // TypeScript 只保证 KEYBIND_LABELS 的**键**齐(它是 Record<KeybindAction, string>),
  // 保证不了值非空 —— 一个空串在设置页和提示面板里都读作「这一行渲染坏了」。
  // 这条以前断言不了:那张表当时还是 settings.tsx 里的模块私有 const。
  it('每块面板都有一个非空的中文名', () => {
    for (const p of PANELS) {
      expect(KEYBIND_LABELS[p.action as KeybindAction], `${p.id} 的中文名`).toBeTruthy()
    }
  })

  // 派生清单⑥:前缀键之后的**路径**写在这张表里(不在 leader.ts),否则「加一块面板只改这张
  // 表」那条纪律当场破功。
  it('每块面板都有一条合法的 leaderKey 路径,而且彼此不重', () => {
    const seen = new Map<string, string>()
    for (const p of PANELS) {
      expect(isValidLeaderPath(p.leaderKey), `${p.id} 的 leaderKey「${p.leaderKey}」不合法`).toBe(true)
      const prev = seen.get(p.leaderKey)
      expect(prev, `「${p.leaderKey}」被 ${prev} 和 ${p.id} 同时占着`).toBeUndefined()
      seen.set(p.leaderKey, p.id)
    }
  })

  // 四块面板归在同一个组里是这次分组的前提 —— 散开的话「⌘K w 看到的就是面板」这句话就不成立,
  // 而那正是用户按下 w 时期待看到的东西。
  it('四块面板都在同一个组里,而且组内那一记互不相同', () => {
    const groups = new Set(PANELS.map((p) => leaderSteps(p.leaderKey).slice(0, -1).join(' ')))
    expect([...groups], '四块面板不在同一个组里').toHaveLength(1)
    const last = PANELS.map((p) => leaderSteps(p.leaderKey).at(-1))
    expect(new Set(last).size, '组内有两块面板抢同一记键').toBe(PANELS.length)
  })

  it('每块面板都真的进了默认前缀树(漏一块 = ⌘K 之后那块面板按不出来)', () => {
    for (const p of PANELS) {
      expect(DEFAULT_LEADER_KEYS[p.action as KeybindAction], `${p.id} 没进前缀树`).toBe(p.leaderKey)
    }
  })

  it('defaultKey 用 mod+ 占位,按平台展开成 meta / ctrl', () => {
    for (const p of PANELS) expect(p.defaultKey.startsWith('mod+'), `${p.id} 的 defaultKey`).toBe(true)
    const mac = defaultKeybindings('darwin')
    const win = defaultKeybindings('win32')
    for (const p of PANELS) {
      expect(mac[p.action as KeybindAction].startsWith('meta+'), `${p.id} on darwin`).toBe(true)
      expect(win[p.action as KeybindAction].startsWith('ctrl+'), `${p.id} on win32`).toBe(true)
    }
  })
})

describe('派生出来的默认键位', () => {
  it.each(PLATFORMS)('%s:每块面板都有一个能通过校验的 global 签名', (platform) => {
    const kb = defaultKeybindings(platform)
    for (const p of PANELS) {
      const sig = kb[p.action as KeybindAction]
      expect(sig, `${p.id} 没有默认键位`).toBeTruthy()
      expect(isValidKeySignature(sig, 'global'), `${p.id} 的签名「${sig}」不合法`).toBe(true)
    }
  })

  // 两个动作绑同一个键,routeShortcut 只会取到其中一个 —— 另一个永远轮不到,而且设置页的
  // 冲突检测只在**用户录制时**拦,拦不住我们自己在默认值里写重。
  //
  // ⚠️ **2026-08-14 这条不变式改了范围:从「整张表」收成「同一层之内」。**
  // 原文说的是分层 keymap 之前的世界 —— 那时一记签名在全局只可能有一个意思,所以"整张表
  // 不许重"既对又够。现在 `⌘S` 在编辑器里是「保存文件」、在草稿纸里是「存成 junk 文件」,
  // 那是**故意的**,也正是分层要做到的事(shared/keymap.ts 的 resolveKey 从内往外查)。
  //
  // 但**同一层之内**仍然一个都不许重:同层撞车时谁赢取决于 COMMANDS 的排列顺序 ——
  // 一条看不见的规则,正是这条断言当初要防的东西。
  // ⚠️ 一条命令可以属于**好几层**(2026-08-14),所以要**逐层**记账,不是拿"它的层"当键。
  //    一条 ['editor','chat'] 的命令和一条 ['chat'] 的命令抢同一记签名 —— 只有在 chat 那层
  //    展开之后才看得见,而那正是需要被抓住的一次冲突。
  it.each(PLATFORMS)('%s:同一层之内没有两个动作共用一个签名', (platform) => {
    const kb = defaultKeybindings(platform)
    const seen = new Map<string, KeybindAction>()
    for (const a of KEYBIND_ACTIONS) {
      const sig = kb[a]
      if (!sig) continue // '' = 刻意未绑定
      for (const layer of layersOf(a)) {
        const key = `${layer}::${sig}`
        const prev = seen.get(key)
        expect(prev, `${layer} 层里「${sig}」被 ${prev} 和 ${a} 同时占着`).toBeUndefined()
        seen.set(key, a)
      }
    }
  })

  // 跨层重用是**允许**的,但不能是"不小心重的" —— 这条把当下所有跨层共用的签名列出来,
  // 加一条新的就得回来把它写进这张单子里(而写进去那一行在 review 里非常显眼)。
  it.each(PLATFORMS)('%s:跨层共用签名的只有具名的那几条', (platform) => {
    const kb = defaultKeybindings(platform)
    const byS = new Map<string, KeybindAction[]>()
    for (const a of KEYBIND_ACTIONS) {
      const sig = kb[a]
      if (!sig) continue
      byS.set(sig, [...(byS.get(sig) ?? []), a])
    }
    const shared = [...byS.entries()]
      .filter(([, as]) => as.length > 1)
      .map(([sig, as]) => `${sig}=${[...as].sort().join('+')}`)
      .sort()
    // 加一条跨层共用就要在这儿写进来,并说清它为什么该共用。
    //
    // **⌘S** —— 编辑器里是「保存文件」,草稿纸里是「存成 junk 文件」。
    //
    // **⌥P / ⌥N(只有 mac 有默认键)** —— 都是 emacs 的 M-p / M-n「上一个 / 下一个输入」,各在各的
    // 地方:底栏里翻它自己的输入历史,输入框里翻这段对话中发过的话,对话记录里走到上 / 下一条提问。
    //
    // **⌥R(只有 mac 有默认键)** —— 都是 emacs 的 M-r:底栏里是按正则翻输入历史,正文和输入框里是光标去这一屏的
    // 正中 / 最上 / 最下。底栏那一层里没有后一条。
    //
    // **⌘⇧F** —— 草稿纸里是「半屏 / 铺满」(scratch-fullscreen,context,
    // scratch 层),别处是「右侧文档全屏阅读」(doc-fullscreen,global)。该共用的理由:两条说的
    // 都是「铺满」,F = fullscreen 的助记在两处一字不差;纸拿着焦点时更内的 scratch 层先命中,
    // keymap.test.ts 里有一条把这个优先级钉住。
    const mod = platform === 'darwin' ? 'meta' : 'ctrl'
    expect(shared).toEqual([
      ...(platform === 'darwin'
        ? [
            'alt+n=composer-history-next+minibuffer-history-next+next-prompt',
            'alt+p=composer-history-prev+minibuffer-history-prev+prev-prompt',
            'alt+r=minibuffer-history-search+move-to-window-line-top-bottom'
          ]
        : []),
      `${mod}+s=save-file+scratch-save-junk`,
      `${mod}+shift+f=doc-fullscreen+scratch-fullscreen`
    ])
  })

  // 这条是 ⌘⌥H 那次踩坑留下的:它不是 Selena 的功能,是 macOS 的「隐藏其他」,而
  // before-input-event 抢得过菜单加速键 —— 所以真绑上去只会静默废掉系统功能。
  //
  // ⚠️ 2026-08-12 到 08-15 之间这条闸开过**一个具名例外**(leader 默认落在 ⌘M,那正是
  // 默认菜单的「最小化」)。08-15 leader 默认改成 ⌥M 之后例外整个删掉了 —— 现在**一条
  // 都不许踩**。⌘M 仍然是设置页里的合法选项(RESERVED_SIGNATURES 是警告不是禁止,
  // settings.tsx 查到只 setWarn 随后照存),但那是用户自己按下去的,不是我们发的默认值。
  // 别再往这里加例外:真要加,必须像当时那样**具名**(写 `if (a === 'leader') continue`
  // 就等于以后 leader 的默认键位随便撞谁都没人管)。
  it.each(PLATFORMS)('%s:默认键位不踩系统 / 默认菜单的保留键', (platform) => {
    const kb = defaultKeybindings(platform)
    const reserved = new Map(
      RESERVED_SIGNATURES.filter((r) => r.darwin === (platform === 'darwin')).map((r) => [r.sig, r.what])
    )
    for (const a of KEYBIND_ACTIONS) {
      const hit = reserved.get(kb[a])
      expect(hit, `${a} 的默认键位「${kb[a]}」撞上了${hit}`).toBeUndefined()
    }
  })
})

// 代码库那七条命令有**两个身份**:既是可改绑动作,也是 IPC 上那条 shortcut:git-command 的
// 合法载荷(桥拿 isGitCommand 验)。CORE_KEYBIND_ACTIONS 现在直接摊开 GIT_COMMANDS,所以
// 两张表结构上就不可能分家 —— 下面这几条守的是"摊法没被人改回手写两遍"。
describe('GIT_COMMANDS —— 动作表与 IPC 白名单是同一份', () => {
  it('七条命令全都在 KEYBIND_ACTIONS 里', () => {
    for (const c of GIT_COMMANDS) expect(KEYBIND_ACTIONS, `${c} 不在动作表里`).toContain(c)
  })

  // global 而不是 context:context 类进不了前缀树(isLeaderEligible),而前缀键是它们唯一的入口。
  it('全是 global(context 类会被前缀树整个挡在外面)', () => {
    for (const c of GIT_COMMANDS) expect(KEYBIND_KINDS[c], `${c} 的 kind 不对`).toBe('global')
  })

  it.each(PLATFORMS)('%s:默认都不占直接键(它们只走前缀键的 g 组)', (platform) => {
    const kb = defaultKeybindings(platform)
    for (const c of GIT_COMMANDS) expect(kb[c], `${c} 默认占了一个直接键`).toBe('')
  })

  it('isGitCommand 只认这七个 —— 别的动作 id、别的字符串一律挡住', () => {
    expect(GIT_COMMANDS).toHaveLength(7)
    for (const c of GIT_COMMANDS) expect(isGitCommand(c)).toBe(true)
    for (const bad of ['close-tab', 'focus-git', 'git-rebase', 'magit-stage-files', '', 'GIT-PUSH', null, 7, {}])
      expect(isGitCommand(bad), `${String(bad)} 不该被放行`).toBe(false)
  })
})

// 右侧标签那五条(2026-09-29)—— 同样的两个身份。它们和 git/ui 两族不一样的地方是**有两条
// 带默认直接键**(⌃⇧W / ⌃⇧T,那正是这一族被加出来的理由),所以这里没有"默认都不占直接键"
// 那一条,取而代之的是下面那条「两条平台默认键都合法且不撞」——撞了的话
// 「跨层共用签名」那条会先红,但错误信息指不到这一族头上。
describe('RIGHT_TAB_COMMANDS —— 动作表与 IPC 白名单是同一份', () => {
  it('五条命令全都在 KEYBIND_ACTIONS 里', () => {
    for (const c of RIGHT_TAB_COMMANDS) expect(KEYBIND_ACTIONS, `${c} 不在动作表里`).toContain(c)
  })

  // global 而不是 context:按下它们那一刻焦点常常正在右侧那块原生预览视图里(那正是"想关掉
  // 眼前这个预览"的姿势),context 类那时一个键盘事件都收不到。
  it('全是 global(context 类在原生预览视图拿着焦点时是死的)', () => {
    for (const c of RIGHT_TAB_COMMANDS) expect(KEYBIND_KINDS[c], `${c} 的 kind 不对`).toBe('global')
  })

  it.each(PLATFORMS)('%s:默认键位合法,且这一族内部不自相冲突', (platform) => {
    const kb = defaultKeybindings(platform)
    const seen = new Map<string, KeybindAction>()
    for (const c of RIGHT_TAB_COMMANDS) {
      const sig = kb[c]
      if (sig === '') continue // 只有前缀键的那三条
      expect(isValidKeySignature(sig), `${c} 的默认键位「${sig}」不是合法签名`).toBe(true)
      expect(seen.get(sig), `${platform} 上「${sig}」被 ${seen.get(sig)} 和 ${c} 同时占着`).toBeUndefined()
      seen.set(sig, c)
    }
  })

  it('isRightTabCommand 只认这五个 —— 别的动作 id、别的字符串一律挡住', () => {
    for (const c of RIGHT_TAB_COMMANDS) expect(isRightTabCommand(c)).toBe(true)
    // `close-tab` / `select-right-tab` 是最危险的两个近邻:前者是这一族存在的起因(⌘W 关错
    // 东西),后者同属右侧标签但走**另一条**通道(shortcut:select-right-tab,载荷是数字)。
    // 任一个漏进来,按一记数字会被当成"关掉当前标签"。
    for (const bad of ['close-tab', 'select-right-tab', 'reopen-tab', '', 'CLOSE-RIGHT-TAB', null, 7, {}])
      expect(isRightTabCommand(bad), `${String(bad)} 不该被放行`).toBe(false)
  })
})

describe('VIEW_COMMANDS —— 动作表与 IPC 白名单是同一份', () => {
  it('四条命令全都在 KEYBIND_ACTIONS 里,而且只有这条通道认它们', () => {
    for (const c of VIEW_COMMANDS) {
      expect(KEYBIND_ACTIONS, `${c} 不在动作表里`).toContain(c)
      expect(isViewCommand(c)).toBe(true)
      expect(isUiCommand(c), `${c} 被「点按钮」那条通道认了`).toBe(false)
    }
    for (const c of UI_COMMANDS) expect(isViewCommand(c), `${c} 被滚动那条通道认了`).toBe(false)
    for (const bad of ['page-down', '', null, 7, {}])
      expect(isViewCommand(bad), `${String(bad)} 不该被放行`).toBe(false)
  })

  it('走提问只在对话记录里;滚另一侧哪儿都能按', () => {
    expect(layersOf('prev-prompt')).toEqual(['chat'])
    expect(layersOf('next-prompt')).toEqual(['chat'])
    expect(layersOf('scroll-other')).toEqual(['global'])
    expect(layersOf('scroll-other-down')).toEqual(['global'])
  })

  it('mac 上是 emacs 那几记,别处不给默认键(⌥ 是菜单键、⌃⌥ 是 AltGr)', () => {
    const mac = defaultKeybindings('darwin')
    expect(VIEW_COMMANDS.map((c) => mac[c])).toEqual(['alt+p', 'alt+n', 'ctrl+alt+v', 'ctrl+alt+shift+v'])
    for (const c of VIEW_COMMANDS) expect(defaultKeybindings('linux')[c], c).toBe('')
  })
})

// 界面按钮那一族(模型 / 用心程度 / 工作方式 / 消息级两条)—— 同样的三件事。
// 它们走的是**另一条**通道(shortcut:ui-command),所以两张白名单必须互不相认:
// 串了的话,一条 git 命令会被当成界面命令派进 DOM 分发器里,静默什么都不做。
describe('UI_COMMANDS —— 动作表与 IPC 白名单是同一份', () => {
  it('五条命令全都在 KEYBIND_ACTIONS 里', () => {
    for (const c of UI_COMMANDS) expect(KEYBIND_ACTIONS, `${c} 不在动作表里`).toContain(c)
  })

  // ⚠️ **唯一的例外是 `toggle-composer-big`(⌘E,2026-12-15)**,两条都破,而且是有意的:
  //  · 它是 context(只在 chat / composer 层)—— 编辑器里 ⌘E 归 Monaco,归 global 会被主进程吞掉。
  //    「context 类进不了前缀树」这个旧前提对它不成立:它走通道投递,isLeaderEligible 放行
  //    (同 save-file 的 `f s`),下面那条直接钉着它在树上;
  //  · 它有直接键 —— 用户点名要的就是 ⌘E。
  //  例外只开给它一条,其余成员的约束一个字没松。
  const EXCEPTION = 'toggle-composer-big'

  it('全是 global —— 只有 ⌘E 那条是 context,而它照样进得了前缀树', () => {
    for (const c of UI_COMMANDS) {
      if (c === EXCEPTION) continue
      expect(KEYBIND_KINDS[c], `${c} 的 kind 不对`).toBe('global')
    }
    expect(KEYBIND_KINDS[EXCEPTION]).toBe('context')
    expect(layersOf(EXCEPTION)).toEqual(['composer', 'chat'])
    expect(isLeaderEligible(EXCEPTION), '⌘E 那条被挡在前缀树外面了').toBe(true)
  })

  it.each(PLATFORMS)('%s:默认都不占直接键(它们只走前缀键的 m / c 组)—— ⌘E 那条除外', (platform) => {
    const kb = defaultKeybindings(platform)
    for (const c of UI_COMMANDS) {
      if (c === EXCEPTION) continue
      expect(kb[c], `${c} 默认占了一个直接键`).toBe('')
    }
    expect(kb[EXCEPTION]).toBe(platform === 'darwin' ? 'meta+e' : 'ctrl+e')
  })

  it('★ 两张白名单互不相认(两条通道,串了就静默失效)', () => {
    for (const c of UI_COMMANDS) {
      expect(isUiCommand(c)).toBe(true)
      expect(isGitCommand(c), `${c} 被 git 那条通道认了`).toBe(false)
    }
    for (const c of GIT_COMMANDS) expect(isUiCommand(c), `${c} 被界面那条通道认了`).toBe(false)
    for (const bad of ['close-tab', 'pick-theme', '', null, 7, {}])
      expect(isUiCommand(bad), `${String(bad)} 不该被放行`).toBe(false)
  })
})

describe('RESIZE_COMMANDS —— 动作表与 IPC 白名单是同一份', () => {
  it('七条都在 KEYBIND_ACTIONS 里、都是 global、都不占直接键', () => {
    for (const c of RESIZE_COMMANDS) {
      expect(KEYBIND_ACTIONS, c).toContain(c)
      expect(KEYBIND_KINDS[c], c).toBe('global')
      for (const p of PLATFORMS) expect(defaultKeybindings(p)[c], c).toBe('')
    }
  })

  it('只认自己这七条', () => {
    for (const c of RESIZE_COMMANDS) expect(isResizeCommand(c)).toBe(true)
    for (const bad of [...UI_COMMANDS, ...GIT_COMMANDS, 'zoom-in', 'pane-', '', null, 7, {}])
      expect(isResizeCommand(bad), String(bad)).toBe(false)
  })
})

describe('MX_COMMANDS —— 主要从 M-x 叫的那几条', () => {
  it('都登记着、都是 global、出厂没有主键(第二个键写在 key-aliases.ts)', () => {
    for (const c of MX_COMMANDS) {
      expect(KEYBIND_ACTIONS, c).toContain(c)
      expect(KEYBIND_KINDS[c], c).toBe('global')
      for (const p of PLATFORMS) expect(defaultKeybindings(p)[c], c).toBe('')
      expect(DEFAULT_LEADER_KEYS[c], c).toBeUndefined()
    }
  })

  // 多数没有键 = M-x 是唯一的入口,而 M-x 靠名字搜 —— 名字空着就再也找不到它了。
  it('★ 每条都有名字', () => {
    for (const c of MX_COMMANDS) expect(KEYBIND_LABELS[c]?.trim(), c).toBeTruthy()
  })

  it('只认自己这几条', () => {
    for (const c of MX_COMMANDS) expect(isMxCommand(c)).toBe(true)
    for (const bad of [...UI_COMMANDS, ...RESIZE_COMMANDS, 'toggle-skin', '', null, 7, {}])
      expect(isMxCommand(bad), String(bad)).toBe(false)
  })
})

describe('CODE_ACTIONS / LINE_ACTIONS —— 编辑器独有的、按行整理的', () => {
  it('都登记着、都是 context、都不占前缀;不在自己那几层就叫不动', () => {
    for (const c of [...CODE_ACTIONS, ...LINE_ACTIONS]) {
      expect(KEYBIND_ACTIONS, c).toContain(c)
      expect(KEYBIND_KINDS[c], c).toBe('context')
      expect(DEFAULT_LEADER_KEYS[c], c).toBeUndefined()
      expect(KEYBIND_LABELS[c]?.trim(), c).toBeTruthy()
    }
    // 多光标在批量编辑里也能用;函数、折叠不能。
    for (const c of CODE_ACTIONS) expect(layersOf(c), c).toEqual(/-like-this$|^edit-lines$/.test(c) ? ['editor', 'agedit'] : ['editor'])
  })

  it('★ 批量编辑里不许挪行:每一行来自不同的文件,挪了就写进别的文件去', () => {
    const stay = ['delete-trailing-whitespace', 'count-words']
    for (const c of LINE_ACTIONS)
      expect([...layersOf(c)].sort(), c).toEqual([...(stay.includes(c) ? ['agedit'] : []), 'composer', 'editor', 'scratch'])
  })

  it('按行整理的出厂一个键都不占,名字里带着 Emacs 的原名', () => {
    for (const c of LINE_ACTIONS) {
      for (const p of PLATFORMS) expect(defaultKeybindings(p)[c], c).toBe('')
      expect(KEYBIND_LABELS[c], c).toContain(`(${c})`)
    }
  })
})

describe('WINDOW_COMMANDS / FILE_COMMANDS —— 动作表与 IPC 白名单是同一份', () => {
  it('都在 KEYBIND_ACTIONS 里、都是 global、都不占直接键、⌃X 或者 ⌥M w 底下都有一条路', () => {
    for (const c of [...WINDOW_COMMANDS, ...FILE_COMMANDS]) {
      expect(KEYBIND_ACTIONS, c).toContain(c)
      expect(KEYBIND_KINDS[c], c).toBe('global')
      expect(DEFAULT_LEADER_KEYS[c], c).toMatch(/^(ctrl\+x|w) /)
      for (const p of PLATFORMS) expect(defaultKeybindings(p)[c], c).toBe('')
    }
  })

  it('★ 两张白名单互不相认', () => {
    for (const c of WINDOW_COMMANDS) expect([isWindowCommand(c), isFileCommand(c)], c).toEqual([true, false])
    for (const c of FILE_COMMANDS) expect([isWindowCommand(c), isFileCommand(c)], c).toEqual([false, true])
    for (const bad of [...UI_COMMANDS, ...RESIZE_COMMANDS, 'close-tab', '', null, 7, {}])
      expect(isWindowCommand(bad) || isFileCommand(bad), String(bad)).toBe(false)
  })
})

// 直接键空间和前缀空间**共用**这一条规则(设置页录直接键、shared/leader.ts 的
// leaderPathConflict 都调它)。第三条是「后续键沿用签名格式、不发明两段式」那个决定的
// 具体回报 —— 前缀空间里的 num/数字冲突白捡,一行代码都不用为它写。
describe('signaturesConflict —— 两条绑定撞不撞', () => {
  it('一模一样的算撞', () => {
    expect(signaturesConflict('meta+w', 'meta+w')).toBe(true)
  })

  it('族绑定吃掉整族 1-9(修饰键得一样)', () => {
    expect(signaturesConflict('meta+num', 'meta+3')).toBe(true)
    expect(signaturesConflict('meta+3', 'meta+num')).toBe(true)
    expect(signaturesConflict('alt+num', 'meta+3')).toBe(false)
  })

  it('★ 裸的 num 与裸的数字也算撞 —— 前缀空间里那一层靠的就是它', () => {
    expect(signaturesConflict('num', '3')).toBe(true)
    expect(signaturesConflict('3', 'num')).toBe(true)
    expect(signaturesConflict('num', 'w')).toBe(false)
  })

  it('不相干的两条不撞', () => {
    expect(signaturesConflict('meta+w', 'meta+t')).toBe(false)
    expect(signaturesConflict('', 'meta+w')).toBe(false)
  })
})

describe('panelForSignature —— 主进程按它决定发不发 shortcut:toggle-panel', () => {
  const kb = defaultKeybindings('darwin') as Record<string, string>

  it('认得出每块面板当前生效的键位', () => {
    for (const p of PANELS) expect(panelForSignature(kb[p.action], kb)?.id).toBe(p.id)
  })

  it('读的是**生效**键位而不是默认值 —— 用户改过绑之后按新键仍然认得', () => {
    const custom = { ...kb, 'toggle-terminal': 'meta+shift+j' }
    expect(panelForSignature('meta+shift+j', custom)?.id).toBe('terminal')
    // 旧键位不再是任何面板的
    expect(panelForSignature(kb['toggle-terminal'], custom)).toBeUndefined()
  })

  it('空签名永远不匹配 —— 未绑定的动作在表里是 \'\',不能让它吃掉每一记按键', () => {
    const unbound = { ...kb, 'toggle-preview': '' }
    expect(panelForSignature('', unbound)).toBeUndefined()
  })

  it('没绑到面板的键位给 undefined', () => {
    expect(panelForSignature('meta+w', kb)).toBeUndefined()
  })
})

describe('isPanelId —— IPC 载荷跨进程来,进状态机前要验', () => {
  it('放行表里的 id', () => {
    for (const p of PANELS) expect(isPanelId(p.id)).toBe(true)
  })
  it('挡住别的东西', () => {
    for (const junk of ['', 'History', 'butler', 42, null, undefined, {}]) {
      expect(isPanelId(junk), String(junk)).toBe(false)
    }
  })
  it('窄化后能当 PanelId 用', () => {
    const v: unknown = 'terminal'
    if (isPanelId(v)) {
      const id: PanelId = v
      expect(id).toBe('terminal')
    } else {
      expect.unreachable('terminal 应该是合法 PanelId')
    }
  })
})
