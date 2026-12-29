// 层的家谱(./layers.ts)。
//
// 这个文件守着两类东西,而它们的性质完全不同,别混着读:
//
//  ① **机制**(parentChain / expandLayers 怎么走)—— 家谱表怎么改,这些断言都该是绿的。
//  ② **这一次迁移的等价性** —— 四族命令换成继承之后,落到的具体层与手抄那四份名单
//     **逐条相同**。这类断言里写死了 2026-08-17 那天的事实,它们**注定要过期**:
//     哪天真给某一族加了一层,就该来改这里,而不是绕开它。所以每一条都写清楚了
//     "改我之前请先想一句什么"。

import { describe, expect, it } from 'vitest'
import {
  ABSTRACT_LAYER_IDS,
  CONCRETE_LAYER_IDS,
  LAYER_IDS,
  LAYER_PARENTS,
  descendantsOf,
  expandLayers,
  isAbstractLayer,
  isConcreteLayer,
  parentChain,
  type LayerId
} from './layers'
import { layersOf } from './commands'
import {
  EMACS_EDIT_ACTIONS,
  EMACS_KILL_ACTIONS,
  EMACS_POINT_ACTIONS,
  ISEARCH_ACTIONS,
  KEYBIND_ACTIONS,
  KILL_READONLY_OK,
  POINT_EDGE_OK,
  POINT_LINE_OK,
  RICH_TEXT_ACTIONS
} from './store'

describe('家谱本身', () => {
  it('每一层都登记了 parents,一个不漏', () => {
    for (const l of LAYER_IDS) {
      expect(LAYER_PARENTS[l], `${l} 没登记 parents —— 漏一层的表现是它继承不到任何东西`).toBeDefined()
    }
    // 反向:表里没有多余的键(多出来的那个会是个打错的层名,而它永远不会被用上)。
    expect(Object.keys(LAYER_PARENTS).sort()).toEqual([...LAYER_IDS].sort())
  })

  it('parents 里写的都是认识的层', () => {
    for (const l of LAYER_IDS) {
      for (const p of LAYER_PARENTS[l]) {
        expect(LAYER_IDS.includes(p), `${l} 的父层 ${p} 不认识`).toBe(true)
      }
    }
  })

  // ★ parentChain 有防环兜底(走到重复的层就停,不抛)—— 因为它在按键路径上,抛异常
  //   的代价是整个应用的键盘当场失灵。但兜底不是许可:表里真有环的话,「先命中先赢」
  //   的顺序会变得取决于从哪一层开始查,而那是没人能推理的。这条就是那道真正的闸。
  it('★ 家谱里没有环', () => {
    for (const start of LAYER_IDS) {
      const seen = new Set<LayerId>()
      const walk = (l: LayerId, path: LayerId[]): void => {
        if (seen.has(l)) {
          expect.fail(`层的家谱里有环:${[...path, l].join(' → ')}`)
        }
        seen.add(l)
        for (const p of LAYER_PARENTS[l]) walk(p, [...path, l])
        seen.delete(l)
      }
      walk(start, [])
    }
  })

  it('具体层与抽象层不重叠,加起来就是全部', () => {
    for (const c of CONCRETE_LAYER_IDS) {
      expect(isConcreteLayer(c)).toBe(true)
      expect(isAbstractLayer(c), `${c} 不该同时是抽象层`).toBe(false)
    }
    for (const a of ABSTRACT_LAYER_IDS) {
      expect(isAbstractLayer(a)).toBe(true)
      expect(isConcreteLayer(a), `${a} 不该同时是具体层`).toBe(false)
    }
    expect(LAYER_IDS.length).toBe(CONCRETE_LAYER_IDS.length + ABSTRACT_LAYER_IDS.length)
  })
})

describe('parentChain —— emacs 那条查找链', () => {
  it('自己排在最前', () => {
    for (const l of LAYER_IDS) expect(parentChain(l)[0]).toBe(l)
  })

  it('不认父的层,链上就它自己', () => {
    expect(parentChain('terminal')).toEqual(['terminal'])
    expect(parentChain('global')).toEqual(['global'])
    expect(parentChain('preview')).toEqual(['preview'])
  })

  it('单链一路走到底', () => {
    // editor → text-edit → {text, text-line}。中间那一层不能被跳过,否则杀死环那一族会
    // 漏掉编辑器。⚠️ 2026-08-17 `text-edit` 多认了一个父 `text-line`(单行框那一档),
    // 于是这条链末尾多一节 —— **深度优先、按声明顺序**,所以 text 排在 text-line 前面。
    expect(parentChain('editor')).toEqual(['editor', 'text-edit', 'text', 'text-line'])
  })

  // ★ 这一条是「有序多父」的全部行为规范。chat 声明的是 ['list','text'],
  //   于是同一记裸键两边都登记时 list 那条赢 —— 对话记录是一串东西,不是一篇文章。
  //   把声明顺序调过来会改变 `n` 的含义,所以顺序是**数据**,不是排版。
  it('★ 多父:深度优先、按声明顺序', () => {
    expect(parentChain('chat')).toEqual(['chat', 'list', 'text'])
  })

  it('链上不重复', () => {
    for (const l of LAYER_IDS) {
      const chain = parentChain(l)
      expect(new Set(chain).size, `${l} 的链上有重复:${chain.join(' → ')}`).toBe(chain.length)
    }
  })
})

describe('expandLayers —— 声明的层 → 实际活在哪几层', () => {
  it('具体层展开就是它自己', () => {
    expect(expandLayers(['editor'])).toEqual(['editor'])
    expect(expandLayers(['global'])).toEqual(['global'])
  })

  it('抽象层展开成它底下全部的具体层', () => {
    expect(expandLayers(['text-edit'])).toEqual(['composer', 'editor', 'agedit', 'scratch'])
  })

  // 顺序统一按 LAYER_IDS,**不跟着调用方写参数的顺序走** —— 它会被 `⌥M h k` 读给人看,
  // 而那块面板是空间记忆(keymap.test.ts 里那条 describeKey 的断言钉的是同一件事)。
  it('结果顺序只由 LAYER_IDS 决定', () => {
    expect(expandLayers(['text', 'list'])).toEqual(expandLayers(['list', 'text']))
    const got = expandLayers(['text'])
    const sorted = [...got].sort((a, b) => LAYER_IDS.indexOf(a) - LAYER_IDS.indexOf(b))
    expect(got).toEqual(sorted)
  })

  it('结果里只有具体层,一个抽象层都不带', () => {
    for (const l of LAYER_IDS) {
      for (const got of expandLayers([l])) {
        expect(isConcreteLayer(got), `expandLayers(['${l}']) 吐出了抽象层 ${got}`).toBe(true)
      }
    }
  })

  // ★ **global 不是所有层的祖先**,这一条容易被想当然。global 的"哪儿都能按"由
  //   normalizeStack 把它垫在栈底兑现(keymap.ts),不由继承兑现。让别的层认它当父的话,
  //   `expandLayers(['global'])` 会展开成全部层,那张表就再也回答不了
  //   「这条命令到底是全局的还是局部的」。
  it('★ global 不是任何层的祖先', () => {
    expect(expandLayers(['global'])).toEqual(['global'])
  })

  it('descendantsOf 就是展开结果去掉自己', () => {
    expect(descendantsOf('text-edit')).toEqual(['composer', 'editor', 'agedit', 'scratch'])
    expect(descendantsOf('editor')).toEqual([])
  })
})

// ── 终端安全:从否定式纪律改成肯定式事实 ──────────────────────────────────────
//
// 2026-08-17 之前这件事靠的是「四份手抄名单里都别写 'terminal'」—— 一条**否定式**纪律,
// 你没法指着某一行说"喏,就是它保证的",只能靠单测在事后抓违反者,而单测只抓得住它
// 想得到的那几条。现在它是一行肯定句:终端不认任何父。
describe('★ 终端安全', () => {
  it('终端一个父都不认', () => {
    expect(LAYER_PARENTS.terminal).toEqual([])
  })

  it('★ 没有任何抽象层能展开到终端头上', () => {
    for (const a of ABSTRACT_LAYER_IDS) {
      expect(
        expandLayers([a]).includes('terminal'),
        `${a} 展开到了终端 —— 终端里 ⌃S 是 XOFF、⌃A/⌃E/⌃K/⌃W/⌃Y 是 readline 的键,` +
          `抢走任何一记的表现都是"终端里这个键坏了",而且没有报错`
      ).toBe(false)
    }
  })

  // preview 同理,理由不同:那儿渲染层一个键盘事件都收不到,而抽象层底下那些命令
  // 全是 renderer-local。继承过去等于登记一堆按不动的命令。
  it('★ 没有任何抽象层能展开到原生预览视图头上', () => {
    for (const a of ABSTRACT_LAYER_IDS) {
      expect(expandLayers([a]).includes('preview'), `${a} 展开到了 preview`).toBe(false)
    }
  })
})

// ── 这一次迁移的等价性 ──────────────────────────────────────────────────────
//
// ⚠️ 下面四条里写死的层名单,是 2026-08-17 换成继承**之前**那四份手抄名单的原文
//    (顺序按 LAYER_IDS 重排过 —— 集合相同,那才是等价性所在)。
//
// ⚠️ **它们注定要过期,而那是好事**:哪天真给某一族加了一层,这几条会红,而你要做的是
//    改这里、顺手确认一句"这一族的判据真的变了吗"。绕开它们(比如改成
//    `toEqual(expandLayers([...]))`)就等于把断言写成同义反复,那时它一条也守不住。
// ⚠️ 2026-08-17 **这几条按上面那段预告红过一次,而且是好事**:那天加了 `text-line`
//    (单行框那一档),minibuffer 和 helm 因此继承到了一部分键。改这里的时候逐条问过
//    「这一族的判据真的变了吗」,答案写在每条用例里 —— 名单仍然是**写死的**,没有改成
//    `toEqual(expandLayers([...]))` 那种同义反复。
describe('迁移等价性:四族命令换成继承之后,落点一条不差', () => {
  it('光标那一族 = 声明 text', () => {
    for (const a of EMACS_POINT_ACTIONS) {
      if (POINT_LINE_OK.includes(a) || POINT_EDGE_OK.includes(a) || /-(sentence|sexp|list)$/.test(a)) continue
      expect(layersOf(a), `${a} 的层变了`).toEqual(['composer', 'chat', 'editor', 'agedit', 'scratch'])
    }
  })

  // 按句、按括号走要自己断,对话记录里的光标是浏览器挪的,断不了 —— 所以没有 chat。
  it('光标里「前后一句」「前后一段括号」= 能改字的地方', () => {
    const own = EMACS_POINT_ACTIONS.filter((a) => /-(sentence|sexp|list)$/.test(a))
    expect(own).toHaveLength(9)
    for (const a of own)
      expect(layersOf(a), `${a} 的层变了`).toEqual(['composer', 'editor', 'agedit', 'scratch', 'minibuffer', 'helm'])
  })

  // ⚠️ 2026-09-14 **这一族第二次按预告红了,同样是好事**。判据真的变了吗?变了,而且能说成
  //    一句人话:光标族原先整族的判据是「**有正文可走**」,而 `M-<` / `M->` 问的其实是
  //    另一个问题 ——「**这块地方有没有两头**」。行列表没有"前一个字",但它有第一行和最后
  //    一行(emacs 里 `M-<` 在 magit buffer / dired / ibuffer 跳的正是那儿)。
  //    于是这两条摘出来走 POINT_EDGE_OK,多拿 `list` 底下那几块面板。
  //    ⌃U 也在这一档:「接下来那一步走几行」在列表里同样数得出来。
  //    ⚠️ **只摘这几条**:`next-line`/`previous-line` 跟过去会和 list-nav.ts 的 ⌃N/⌃P
  //       叠成"一下走两格",那条理由(commands.ts 的 POINT_LAYERS 上)一个字都没被推翻。
  it('光标里「跳到两头」和 ⌃U = 再加 list 和 doc,多出那几块行列表面板 + 文档预览', () => {
    for (const a of POINT_EDGE_OK) {
      expect(layersOf(a), `${a} 的层变了`).toEqual([
        'composer',
        'chat',
        'editor',
        'agedit',
        'filetree',
        'git',
        'magit',
        'tasks',
        'history',
        'butler',
        'notif',
        'doc',
        'scratch',
        'scratch-result'
      ])
    }
  })

  // 「往下走一行」在一个单行框里没有意义,但「往前走一个字」有 —— 所以光标那一族**分三档**,
  // 松的那六条(POINT_LINE_OK)多拿 text-line 底下那两块面板。
  it('光标里在单行框中也说得通的那几条 = 再加 text-line,多两块面板', () => {
    for (const a of POINT_LINE_OK) {
      expect(layersOf(a), `${a} 的层变了`).toEqual([
        'composer',
        'chat',
        'editor',
        'agedit',
        'scratch',
        'minibuffer',
        'helm'
      ])
    }
  })

  it('杀死环(能改正文的)= 声明 text-line,比光标那族少一个 chat', () => {
    for (const a of EMACS_KILL_ACTIONS) {
      if (KILL_READONLY_OK.includes(a)) continue
      expect(layersOf(a).filter((l) => l !== 'task-text'), `${a} 的层变了`).toEqual([
        'composer',
        'editor',
        'agedit',
        'scratch',
        'minibuffer',
        'helm'
      ])
    }
  })

  it('「复制选中那段」只读不改,所以多一个 chat、一个草稿纸的结果抽屉', () => {
    for (const a of KILL_READONLY_OK) {
      expect(layersOf(a), `${a} 的层变了`).toEqual([
        'composer',
        'chat',
        'editor',
        'agedit',
        'scratch',
        'scratch-result',
        'minibuffer',
        'helm'
      ])
    }
  })

  it('待办里打字的地方只有 ⌥M x 里做得了的那几条', () => {
    const there = KEYBIND_ACTIONS.filter((a) => layersOf(a).includes('task-text'))
    expect(new Set(there)).toEqual(new Set([...RICH_TEXT_ACTIONS, 'upcase-region', 'downcase-region', 'kill-back-to-indentation']))
  })

  // 行内编辑那一族(⌃D / ⌃T ⌥T / ⌥U ⌥L ⌥C):判据是"能改字",和杀死环能改的那几条
  // 完全同一档 —— 所以名单也该一模一样。少一个 chat(对话记录改不了)。
  // 批量编辑(agedit)里一行对应一处命中,换行序就会把字写回别人那一行:按句、按段对调不给。
  it('行内编辑那一族 = 和能改正文的杀死环同层', () => {
    for (const a of EMACS_EDIT_ACTIONS) {
      expect(layersOf(a).filter((l) => l !== 'task-text'), `${a} 的层变了`).toEqual([
        'composer',
        'editor',
        ...(a === 'transpose-sentences' || a === 'transpose-paragraphs' ? [] : ['agedit']),
        'scratch',
        'minibuffer',
        'helm'
      ])
    }
  })

  it('增量搜索 = 声明 text,与光标那族同层,外加待办、对话历史(⌃S 进它们的搜索框)和文档预览', () => {
    for (const a of ISEARCH_ACTIONS) {
      expect(new Set(layersOf(a)), `${a} 的层变了`).toEqual(new Set(['composer', 'chat', 'editor', 'agedit', 'scratch', 'tasks', 'history', 'doc']))
    }
  })
})
