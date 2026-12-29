// 分层 keymap 的闸。
//
// 这台查找机唯一的存在理由是「**同一记键在不同层是不同命令**」,所以断言的重心是
// **优先级**(内层赢)与**可见性**(不在栈里的层等于不存在),不是"能不能查到"。
//
// ⚠️ 这些用例刻意**不写死具体键位**(⌘S / ⌘W 那种)—— 键位是用户可改的,写死了会在任何
// 一次默认键位调整之后变红,而那时红的不是这台机器。一律自己造一份 bindings。

import { describe, expect, it } from 'vitest'
import {
  coerceLayerStack,
  commandsInStack,
  describeKey,
  isCommandActive,
  isConcreteLayer,
  normalizeStack,
  resolveKey,
  type LayerStack
} from './keymap'
import { COMMANDS, layersOf } from './commands'
import { ABSTRACT_LAYER_IDS, type ConcreteLayerId } from './layers'
import { KEYBIND_ACTIONS, type KeybindAction } from './store'
import { defaultKeybindings } from './keybind-defaults'

/** 一份全空的键位表,测试再往里塞自己关心的那几条。 */
function emptyBindings(): Record<KeybindAction, string> {
  return Object.fromEntries(KEYBIND_ACTIONS.map((a) => [a, ''])) as Record<KeybindAction, string>
}

/** 找一条属于某层的命令 id —— 不写死具体动作名,免得改表就红。 */
function anyCommandIn(layer: ConcreteLayerId): KeybindAction {
  const c = COMMANDS.find((x) => x.layers.includes(layer))
  if (!c) throw new Error(`没有属于 ${layer} 层的命令,用例前提不成立`)
  return c.id
}

describe('normalizeStack', () => {
  it("'global' 恒在栈底,渲染层报不报都一样", () => {
    expect(normalizeStack([])).toEqual(['global'])
    expect(normalizeStack(['editor'])).toEqual(['global', 'editor'])
    expect(normalizeStack(['global', 'editor'])).toEqual(['global', 'editor'])
  })

  it('重复的层只留最内那一次', () => {
    expect(normalizeStack(['editor', 'terminal', 'editor'])).toEqual([
      'global',
      'terminal',
      'editor'
    ])
  })

  it("用户把 'global' 报在中间也照样沉到底", () => {
    expect(normalizeStack(['editor', 'global', 'terminal'])).toEqual([
      'global',
      'editor',
      'terminal'
    ])
  })
})

describe('coerceLayerStack', () => {
  it('认识的留下,不认识的丢掉', () => {
    expect(coerceLayerStack(['editor', '不是层', 'terminal'])).toEqual([
      'global',
      'editor',
      'terminal'
    ])
  })

  it("形状不对时降级成 ['global'],不抛", () => {
    expect(coerceLayerStack(null)).toEqual(['global'])
    expect(coerceLayerStack('editor')).toEqual(['global'])
    expect(coerceLayerStack({ 0: 'editor' })).toEqual(['global'])
    expect(coerceLayerStack(undefined)).toEqual(['global'])
  })

  it('isConcreteLayer 挡得住原型链上的东西', () => {
    expect(isConcreteLayer('editor')).toBe(true)
    expect(isConcreteLayer('constructor')).toBe(false)
    expect(isConcreteLayer('toString')).toBe(false)
    expect(isConcreteLayer(null)).toBe(false)
  })

  // ★ 抽象层是**合法的 LayerId**(命令声明得了 `['text']`),但它不是界面上的一块地方,
  //   所以进不了层栈。这两句话的区别就是 isLayerId 改名成 isConcreteLayer 的全部理由。
  //   混进来的后果不是崩,是**假的可用**:commandsInStack 会把一整族命令报成能按,
  //   而它们在这块区域里一个执行器都没有 —— 又一次「面板撒谎」。
  it('★ 抽象层进不了层栈', () => {
    for (const abstract of ABSTRACT_LAYER_IDS) {
      expect(isConcreteLayer(abstract), `${abstract} 是抽象层,不该被当成活跃层`).toBe(false)
      expect(coerceLayerStack(['editor', abstract]), `${abstract} 该被 coerce 丢掉`).toEqual([
        'global',
        'editor'
      ])
    }
  })
})

describe('resolveKey', () => {
  it('★ 同一记签名在两层都绑着 —— 内层赢', () => {
    const outer = anyCommandIn('global')
    const inner = anyCommandIn('editor')
    const b = emptyBindings()
    b[outer] = 'meta+s'
    b[inner] = 'meta+s'

    // 编辑器拿着焦点:内层那条赢。
    expect(resolveKey('meta+s', ['global', 'editor'], b)).toBe(inner)
    // 编辑器不在栈里:轮到全局那条。
    expect(resolveKey('meta+s', ['global'], b)).toBe(outer)
  })

  it('★ 不在栈里的层,它的命令解析不出来', () => {
    const inner = anyCommandIn('editor')
    const b = emptyBindings()
    b[inner] = 'meta+s'
    expect(resolveKey('meta+s', ['global', 'terminal'], b)).toBeNull()
    expect(resolveKey('meta+s', ['global', 'editor'], b)).toBe(inner)
  })

  it('global 层的命令在任何栈里都按得动', () => {
    const g = anyCommandIn('global')
    const b = emptyBindings()
    b[g] = 'meta+shift+p'
    for (const stack of [[], ['editor'], ['terminal'], ['preview']] as LayerStack[]) {
      expect(resolveKey('meta+shift+p', stack, b)).toBe(g)
    }
  })

  it('空签名永远不匹配 —— 未绑定的动作在表里是空串', () => {
    const b = emptyBindings() // 全是 ''
    expect(resolveKey('', ['global', 'editor'], b)).toBeNull()
  })

  it('没绑过的签名给 null', () => {
    const b = emptyBindings()
    b[anyCommandIn('global')] = 'meta+s'
    expect(resolveKey('meta+q', ['global'], b)).toBeNull()
  })

  it('读的是当前生效的键位,不是写死的默认值', () => {
    const g = anyCommandIn('global')
    const b = emptyBindings()
    b[g] = 'ctrl+alt+9' // 用户改成了一个奇怪的键
    expect(resolveKey('ctrl+alt+9', ['global'], b)).toBe(g)
  })
})

describe('★ 终端里的 ⌥ 键归 shell', () => {
  const b = defaultKeybindings('darwin')
  const TERM: LayerStack = ['global', 'terminal']
  /** 默认键里全部不带 ⌘ 的 ⌥ 键(⌃⌥ 也算)。 */
  const altKeys = [...new Set(Object.values(b))].filter((k) => k.includes('alt+') && !k.includes('meta+'))

  // 新命令给了 ⌥ 键、又归 global 层的话,不登记进白名单就进不来 —— 这条钉的就是「默认不进」。
  it('只有这三记还是 Selena 的,别的一律解析不出来', () => {
    expect(altKeys.filter((k) => resolveKey(k, TERM, b) !== null).sort()).toEqual(['alt+m', 'alt+shift+/', 'alt+x'])
  })

  it('⌥. ⌥, ⌃⌥, ⌥/ ⌥⇧R:终端里让出去,别处照旧', () => {
    for (const [sig, id] of [
      ['alt+.', 'goto-definition'],
      ['alt+,', 'jump-back'],
      ['ctrl+alt+,', 'jump-forward'],
      // 按前文补全:shell 自己也有 M-/(补文件名)。
      ['alt+/', 'dabbrev-expand'],
      ['alt+shift+r', 'rename-symbol']
    ] as const) {
      expect(resolveKey(sig, TERM, b), sig).toBeNull()
      expect(resolveKey(sig, ['global', 'editor'], b), sig).toBe(id)
    }
  })

  it('⌃⌥ 也让;带 ⌘ 的不让', () => {
    const c = { ...b, 'jump-back': 'ctrl+alt+b', 'jump-forward': 'meta+alt+b' }
    expect(resolveKey('ctrl+alt+b', TERM, c)).toBeNull()
    expect(resolveKey('meta+alt+b', TERM, c)).toBe('jump-forward')
  })

  it('用户把那三条改到别的 ⌥ 键上,跟着走', () => {
    const c = { ...b, 'run-command': 'alt+;' }
    expect(resolveKey('alt+;', TERM, c)).toBe('run-command')
    expect(resolveKey('alt+x', TERM, c)).toBeNull()
  })

  // 从终端里叫出搜索面板 / 底栏之后,字是打给它们的,不再是打给 shell。
  it('终端上面又叠了一层就不算在终端里', () => {
    expect(resolveKey('alt+,', ['global', 'terminal', 'helm'], b)).toBe('jump-back')
  })

  it('让的只是那一记键:前缀键和 M-x 在终端里照样发得出去', () => {
    expect(isCommandActive('jump-back', TERM)).toBe(true)
    expect(commandsInStack(TERM).map((c) => c.id)).toContain('jump-back')
  })

  it('「这记键是什么」:说归终端,并说出了终端它是哪条命令', () => {
    expect(describeKey('alt+.', null, TERM, b, b['leader'])).toEqual({ kind: 'terminal', id: 'goto-definition' })
    expect(describeKey('ctrl+a', null, TERM, b, b['leader'])).toEqual({ kind: 'terminal', id: 'beginning-of-line' })
    expect(describeKey('alt+x', null, TERM, b, b['leader'])).toMatchObject({ id: 'run-command', active: true })
    // ⌘ 组合终端里的程序收不到,别说成归它。
    expect(describeKey('meta+e', null, TERM, b, b['leader'])).toMatchObject({ kind: 'command', active: false })
  })

  it('★ ⌃数字 答的是此刻那一条:终端里归 shell,自己绑过的答那一条,别处才是数字参数', () => {
    const ask = (n: number, stack: LayerStack, over: Partial<typeof b> = {}): unknown =>
      describeKey(`ctrl+${n}`, n, stack, { ...b, ...over }, b['leader'])
    const HERE: LayerStack = ['global', 'composer']
    for (const n of [0, 5]) expect(ask(n, HERE)).toEqual({ kind: 'family', id: 'digit-argument', digit: n })
    expect(ask(5, TERM)).toEqual({ kind: 'terminal', id: 'digit-argument' })
    expect(ask(5, HERE, { 'select-right-tab': 'ctrl+num' })).toEqual({ kind: 'family', id: 'select-right-tab', digit: 5 })
    expect(ask(5, HERE, { recenter: 'ctrl+5' })).toMatchObject({ kind: 'command', id: 'recenter', active: true })
    expect(ask(6, HERE, { recenter: 'ctrl+5' })).toEqual({ kind: 'family', id: 'digit-argument', digit: 6 })
  })
})

describe('commandsInStack', () => {
  // ⚠️ 判据是「**每一条都至少有一层在栈里**」,不是「返回的命令的层集合 ⊆ 栈」——
  //    后者在多层命令出现之后就错了:`forward-char` 属于 editor+chat+composer+scratch,
  //    在 ['global','editor'] 里它**该**被列出来(它在编辑器里真的按得动),
  //    而它顺带把 composer 带进了那个层集合里。那不是泄漏。
  it('只给栈里那几层的命令(每条至少有一层活着)', () => {
    const stack: LayerStack = ['global', 'editor']
    const active = new Set<string>(stack)
    const got = commandsInStack(stack)
    for (const c of got) {
      expect(c.layers.some((l) => active.has(l)), `${c.id}(${c.layers.join('/')})一层都不在栈里`).toBe(true)
    }
    // 反过来:栈里没有的层**独占**的那些命令,一条都不许出现。
    const leaked = COMMANDS.filter((c) => !c.layers.some((l) => active.has(l)) && got.includes(c))
    expect(leaked.map((c) => c.id)).toEqual([])
    // 具体点名两条,免得上面两句都恒真时这条测试变成空转。
    expect(got.map((c) => c.id)).toContain('save-file') // editor 独占
    expect(got.map((c) => c.id)).not.toContain('send') // composer 独占
  })

  it('★ 行序跟着 COMMANDS,不按层的远近重排 —— 面板是块空间记忆', () => {
    const got = commandsInStack(['global', 'editor'])
    const expected = COMMANDS.filter((c) => c.layers.includes('global') || c.layers.includes('editor'))
    expect(got.map((c) => c.id)).toEqual(expected.map((c) => c.id))
  })

  it('空栈也至少给出全局那一批', () => {
    const got = commandsInStack([])
    expect(got.length).toBeGreaterThan(0)
    expect(got.every((c) => c.layers.includes('global'))).toBe(true)
  })
})

// save-file 是本仓**第一条有投递通道的 context 类命令**(2026-08-14)。它把分层这件事从
// "一个抽象" 变成了 "一条真的会改变行为的路",所以单独钉住它整条链上的几个关节 ——
// 这几条一旦松掉,表现是「⌘S 有时候不保存」或者「⌘S 在秘书对话框里把代码存了」,
// 两种都没有报错。
describe('★ save-file —— 第一条落地的分层命令', () => {
  // ⓘ 2026-09-14 多了第三个层 `doc`(「代码」tab 里那份渲染出来的 md)。不是放宽作用域 ——
  //   那块地方原先报的就是 `editor`,是它为了接 ⌘F 换成了 `doc` 锚点,这一格是**把丢掉的
  //   那个补回来**。理由逐条在 commands.ts 的 save-file 上。
  it('只在编辑器那块地方活着(正文 + 文件树 + 那份 md 预览)', () => {
    // ⚠️ **2026-08-17 多了 filetree**。文件树此前和编辑器正文共用 `editor` 这一个锚点,
    //    那一轮把它拆成了自己的层(它要有自己的裸键:a 新建 / r 改名 / d 删除…),
    //    而 ⌘S 在文件树里必须照旧能按 —— 所以这条命令自己声明了两个层。
    //    **没有**走"让 filetree 继承 editor"那条路,理由记在 layers.ts 的 `filetree` 那段。
    expect(layersOf('save-file' as KeybindAction)).toEqual(['editor', 'agedit', 'filetree', 'doc'])
    expect(isCommandActive('save-file' as KeybindAction, ['global', 'editor'])).toBe(true)
    expect(isCommandActive('save-file' as KeybindAction, ['global', 'filetree'])).toBe(true)
    // 「代码」tab 里那份渲染出来的 md —— 它现在报 doc 层(⌘F 要用),⌘S 在那儿必须照旧能按。
    expect(isCommandActive('save-file' as KeybindAction, ['global', 'doc'])).toBe(true)
    expect(isCommandActive('save-file' as KeybindAction, ['global'])).toBe(false)
    expect(isCommandActive('save-file' as KeybindAction, ['global', 'chat'])).toBe(false)
    // 焦点在原生预览视图里 —— 主进程自己判定的那个栈,同样不该让它活
    expect(isCommandActive('save-file' as KeybindAction, ['global', 'preview'])).toBe(false)
  })

  it('★ 同一记 ⌘S:编辑器里解析成保存,别处解析不出来', () => {
    const b = emptyBindings()
    b['save-file'] = 'meta+s'
    expect(resolveKey('meta+s', ['global', 'editor'], b)).toBe('save-file')
    // 秘书对话框 / 待办 / 预览里按 ⌘S —— 主进程不认这一记,原样放行给渲染层。
    expect(resolveKey('meta+s', ['global', 'composer'], b)).toBeNull()
    expect(resolveKey('meta+s', ['global', 'tasks'], b)).toBeNull()
    expect(resolveKey('meta+s', ['global', 'preview'], b)).toBeNull()
  })

  it('★ ⌘E 用默认键位:对话 / 输入框里解析成放大输入框,编辑器 / 终端 / 预览 / 秘书里解析不出来(原主收得到)', () => {
    const b = defaultKeybindings('darwin')
    expect(b['toggle-composer-big']).toBe('meta+e')
    expect(defaultKeybindings('linux')['toggle-composer-big']).toBe('ctrl+e')
    for (const l of ['composer', 'chat'] as const) {
      expect(resolveKey('meta+e', ['global', l], b), l).toBe('toggle-composer-big')
    }
    // 编辑器那一记是 Monaco 的「用选中的字查找」—— 主进程必须放行。
    for (const l of ['editor', 'scratch', 'terminal', 'preview', 'butler', 'tasks', 'git', 'magit', 'doc'] as const) {
      expect(resolveKey('meta+e', ['global', l], b), l).toBeNull()
    }
    expect(resolveKey('meta+e', ['global'], b)).toBeNull()
    // mac 上 ⌃E 仍是行尾,不被这条顶掉。
    expect(resolveKey('ctrl+e', ['global', 'composer'], b)).toBe('end-of-line')
  })

  it('★ ⌥P 用默认键位:对话记录里走提问,底栏叠上来就归翻历史,输入框 / 终端里不归这条', () => {
    const b = defaultKeybindings('darwin')
    expect(resolveKey('alt+p', ['global', 'chat'], b)).toBe('prev-prompt')
    expect(resolveKey('alt+n', ['global', 'chat'], b)).toBe('next-prompt')
    expect(resolveKey('alt+p', ['global', 'chat', 'minibuffer'], b)).toBe('minibuffer-history-prev')
    for (const l of ['composer', 'terminal', 'editor'] as const) {
      expect(resolveKey('alt+p', ['global', l], b), l).not.toBe('prev-prompt')
    }
  })

  it('★ ⌃⌥V 哪儿都是滚另一侧,只有终端里那一记键归 shell —— 点名执行照样算数', () => {
    const b = defaultKeybindings('darwin')
    for (const l of ['composer', 'chat', 'editor', 'filetree', 'history', 'doc', 'preview'] as const) {
      expect(resolveKey('ctrl+alt+v', ['global', l], b), l).toBe('scroll-other')
      expect(resolveKey('ctrl+alt+shift+v', ['global', l], b), l).toBe('scroll-other-down')
    }
    expect(resolveKey('ctrl+alt+v', ['global', 'terminal'], b)).toBeNull()
    expect(resolveKey('ctrl+alt+shift+v', ['global', 'terminal'], b)).toBeNull()
    expect(isCommandActive('scroll-other', ['global', 'terminal'])).toBe(true)
  })

  it('★ 同一记 ⌘⇧F:草稿纸里是半屏 / 铺满,别处(含 html 预览的 iframe、输入框)是文档全屏', () => {
    const b = emptyBindings()
    b['scratch-fullscreen'] = 'meta+shift+f'
    b['doc-fullscreen'] = 'meta+shift+f'
    // 纸拿着焦点:更内的 scratch 层先命中 —— 文档全屏不能把草稿纸的那一记抢走。
    expect(resolveKey('meta+shift+f', ['global', 'scratch'], b)).toBe('scratch-fullscreen')
    // 出了纸,哪儿按都是文档全屏(读文档时焦点常在输入框里)。
    for (const l of ['composer', 'chat', 'editor', 'doc', 'preview'] as const) {
      expect(resolveKey('meta+shift+f', ['global', l], b), l).toBe('doc-fullscreen')
    }
    expect(resolveKey('meta+shift+f', ['global'], b)).toBe('doc-fullscreen')
  })

  it('★ 编辑器层活着时不影响别的键 —— 分层不是"编辑器里全归我"', () => {
    const g = anyCommandIn('global')
    const b = emptyBindings()
    b['save-file'] = 'meta+s'
    b[g] = 'meta+w'
    expect(resolveKey('meta+w', ['global', 'editor'], b)).toBe(g)
  })

  it('M-x 面板在编辑器里列得出它,在别处列不出', () => {
    const inEditor = commandsInStack(['global', 'editor']).map((c) => c.id)
    const elsewhere = commandsInStack(['global', 'chat']).map((c) => c.id)
    expect(inEditor).toContain('save-file')
    expect(elsewhere).not.toContain('save-file')
  })
})

// emacs 那一族(⌃N / ⌥F / ⌃⎵ …)是本仓**第一批多层命令** —— 同一条命令在编辑器、
// 对话记录、输入框、草稿纸里都是它自己。这几条钉住那件事真的成立,以及**它没有溢出**:
// 终端里 ⌃A 必须还是 readline 的行首,预览里这一族一条都不该活。
describe('★ 多层命令 —— emacs 那一族', () => {
  const CMD = 'next-line' as KeybindAction

  it('在它的每一层里都解析得出来', () => {
    const b = emptyBindings()
    b[CMD] = 'ctrl+n'
    for (const layer of ['editor', 'chat', 'composer', 'scratch'] as const) {
      expect(resolveKey('ctrl+n', ['global', layer], b), `${layer} 层里该认得`).toBe(CMD)
      expect(isCommandActive(CMD, ['global', layer])).toBe(true)
    }
  })

  // ★ 这一条是终端安全的单测面。红了 = 主进程会替终端接管 ⌃N,而终端里那是 readline 的
  //   「下一条历史」。同类的还有 ⌃A(行首)、⌃S(XOFF,冻住输出)—— 一条都不能被抢。
  it('★ 终端 / 预览 / 只有全局层时,一条都解析不出来', () => {
    const b = emptyBindings()
    b[CMD] = 'ctrl+n'
    for (const stack of [['global'], ['global', 'terminal'], ['global', 'preview'], ['global', 'git'], ['global', 'magit'], ['global', 'tasks']] as LayerStack[]) {
      expect(resolveKey('ctrl+n', stack, b), `${stack.join('/')} 里不该认`).toBeNull()
      expect(isCommandActive(CMD, stack), `${stack.join('/')} 里不该活`).toBe(false)
    }
  })

  it('多层命令与单层命令共用一记签名时,仍然是内层先赢', () => {
    const b = emptyBindings()
    b[CMD] = 'meta+s' // 多层的那条(editor/chat/composer/scratch)
    b['save-file'] = 'meta+s' // 单层的那条(只有 editor)
    // 两条都在 editor 层 —— 谁赢由 COMMANDS 的顺序决定,而那是稳定的。
    // 这里要钉的不是"谁赢",是**在只有 chat 的栈里,单层那条一定输**(它压根不在)。
    expect(resolveKey('meta+s', ['global', 'chat'], b)).toBe(CMD)
    expect(resolveKey('meta+s', ['global', 'terminal'], b)).toBeNull()
  })

  it('M-x 面板在这四层里都列得出它', () => {
    for (const layer of ['editor', 'chat', 'composer', 'scratch'] as const) {
      expect(commandsInStack(['global', layer]).map((c) => c.id)).toContain(CMD)
    }
    expect(commandsInStack(['global', 'terminal']).map((c) => c.id)).not.toContain(CMD)
  })

  // ⚠️ **层序 2026-08-17 变了一次**,而这里断言的正是新的那个顺序 —— 值得说清楚,
  //    免得下次有人以为是自己改坏的。
  //
  //    旧值是 `['editor','chat','composer','scratch']`,那个顺序没有来历:它就是当初
  //    手写 POINT_LAYERS 时打字的顺序。现在这一族改成声明 `['text']` 由家谱展开
  //    (见 commands.ts),而 `expandLayers` 统一按 `LAYER_IDS` 排 —— 于是层序从
  //    "谁先被想起来"变成了"登记表上的位置",在任何一族、任何一条命令上都一样。
  //
  //    **集合一个不多一个不少**,这一点才是这次迁移的等价性所在(layers.test.ts 那条
  //    「四族展开后与手抄名单逐条相同」钉的就是它)。这里顺带钉住顺序,是因为它会被
  //    `⌥M h k` 读给人看,而那块面板是空间记忆 —— 抖一次就白画了。
  it('describeKey 把**五层都说出来**,不只报一个(层序 = LAYER_IDS 的顺序)', () => {
    const b = emptyBindings()
    b[CMD] = 'ctrl+n'
    const d = describeKey('ctrl+n', null, ['global', 'chat'], b, 'meta+m')
    expect(d).toMatchObject({ kind: 'command', id: CMD, active: true })
    expect(d.kind === 'command' && d.layers).toEqual(['composer', 'chat', 'editor', 'agedit', 'scratch'])
  })
})

describe('describeKey —— emacs 的 C-h k', () => {
  it('前缀键自己', () => {
    const b = emptyBindings()
    expect(describeKey('meta+m', null, ['global'], b, 'meta+m')).toEqual({ kind: 'leader' })
  })

  it('★ 解析得到、且此刻按得动', () => {
    const g = anyCommandIn('global')
    const b = emptyBindings()
    b[g] = 'meta+w'
    const d = describeKey('meta+w', null, ['global'], b, 'meta+m')
    expect(d).toMatchObject({ kind: 'command', id: g, layers: ['global'], active: true })
  })

  it('★★ 绑着但此刻按不动 —— 要说出来,不能说"什么都不是"', () => {
    const b = emptyBindings()
    b['save-file'] = 'meta+s'
    // 焦点不在编辑器里
    const d = describeKey('meta+s', null, ['global', 'chat'], b, 'meta+m')
    // 「⌘S 是保存文件,只是你现在不在编辑器 / 文件树里」—— 两个层都要说出来,
    // 只报一个就是在隐瞒,而这个功能的全部价值就是别隐瞒(同 alsoIn 的理由)。
    expect(d).toMatchObject({
      kind: 'command',
      id: 'save-file',
      layers: ['editor', 'agedit', 'filetree', 'doc'],
      active: false
    })
  })

  it('★★ 两条命令共用一记签名时,答的是**此刻真会执行的那一条**', () => {
    const outer = anyCommandIn('global')
    const b = emptyBindings()
    b[outer] = 'meta+s'
    b['save-file'] = 'meta+s'
    // 在编辑器里:内层赢
    expect(describeKey('meta+s', null, ['global', 'editor'], b, 'meta+m')).toMatchObject({
      id: 'save-file',
      active: true
    })
    // 不在编辑器里:轮到外层那条
    expect(describeKey('meta+s', null, ['global'], b, 'meta+m')).toMatchObject({
      id: outer,
      active: true
    })
  })

  it('★★ 一记键在好几层都绑着且都按不动时,**把别的也说出来**', () => {
    const b = emptyBindings()
    b['save-file'] = 'meta+s' // editor 层
    b['scratch-save-junk'] = 'meta+s' // scratch 层
    const d = describeKey('meta+s', null, ['global', 'chat'], b, 'meta+m')
    expect(d.kind).toBe('command')
    if (d.kind !== 'command') return
    expect(d.active, '两层都不在栈里 → 都按不动').toBe(false)
    // 主答案按登记表顺序取(确定的),另一条进 alsoIn —— 只报一条就是在隐瞒。
    expect([d.id, ...d.alsoIn].sort()).toEqual(['save-file', 'scratch-save-junk'])
  })

  it('★ 按得动时 alsoIn 是空的 —— 答案确定,列别的只会添乱', () => {
    const b = emptyBindings()
    b['save-file'] = 'meta+s'
    b['scratch-save-junk'] = 'meta+s'
    const d = describeKey('meta+s', null, ['global', 'editor'], b, 'meta+m')
    expect(d).toMatchObject({ kind: 'command', id: 'save-file', active: true, alsoIn: [] })
  })

  it('★ 编号那一族(⌘1-9)认得出来,而且带回按的是几', () => {
    const b = emptyBindings()
    b['select-tab'] = 'meta+num'
    expect(describeKey('meta+3', 3, ['global'], b, 'meta+m')).toEqual({
      kind: 'family',
      id: 'select-tab',
      digit: 3
    })
  })

  it('裸数字不是族(族一定带修饰键)', () => {
    const b = emptyBindings()
    b['select-tab'] = 'meta+num'
    expect(describeKey('3', 3, ['global'], b, 'meta+m')).toEqual({ kind: 'none' })
  })

  it('谁都不是', () => {
    expect(describeKey('meta+alt+shift+q', null, ['global'], emptyBindings(), 'meta+m')).toEqual({
      kind: 'none'
    })
  })

  it('空签名给 none,不抛', () => {
    expect(describeKey('', null, ['global'], emptyBindings(), 'meta+m')).toEqual({ kind: 'none' })
  })

  it('★ 判断顺序和 resolveKey 一致 —— 会说谎的自省比没有更坏', () => {
    // 凡是 resolveKey 解析得出来的,describeKey 必须给出同一条,且 active
    const b = emptyBindings()
    b['save-file'] = 'meta+s'
    const stack: LayerStack = ['global', 'editor']
    const resolved = resolveKey('meta+s', stack, b)
    const described = describeKey('meta+s', null, stack, b, 'meta+m')
    expect(described).toMatchObject({ kind: 'command', id: resolved, active: true })
  })
})

describe('isCommandActive', () => {
  it('与 commandsInStack 是同一个判断,不会走散', () => {
    const stack: LayerStack = ['global', 'editor']
    const inStack = new Set(commandsInStack(stack).map((c) => c.id))
    for (const a of KEYBIND_ACTIONS) {
      expect(isCommandActive(a, stack), `${a}(${layersOf(a).join('/')} 层)两处判断不一致`).toBe(
        inStack.has(a)
      )
    }
  })
})
