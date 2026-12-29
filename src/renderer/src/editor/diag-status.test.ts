// diag-status.ts —— 底部面板那一行常驻的诊断状态字(P3-c2-3,方案 §17.7)。
//
// 两大块:
//   A. `describeDoc`:纯函数,**不 mock 任何东西**,逐格喂。
//   B. store:`noteDocOpen` / `noteDocClose` / `setDocState` / `recordDiagnostics` /
//      `docStatusVersion` / `subscribeDocStatus` / `currentDocStatus`。挑人那条用真的
//      `registerCodeNavSite` 种假 site,不 mock code-nav。
//
// 这条功能的全部价值是把"七种失败 + 一种真没问题"从**逐像素一样的干净屏幕**里拆开,
// 所以断言钉的是 `tone` 和 `text` 的**实际内容**,不是"非空"。每条用例的注释写它的分辨力。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  describeDoc,
  noteDocOpen,
  noteDocClose,
  noteDocFocusChanged,
  setDocState,
  recordDiagnostics,
  docStatusOf,
  currentDocStatus,
  docStatusVersion,
  subscribeDocStatus,
  __resetDocStatus,
  openDocsOf,
  diagDots,
  describeProject,
  panelDocs,
  DETAIL_CAP,
  DIAG_SCOPE_NOTE,
  type DocStatus,
  type DiagCount
} from './diag-status'
import { registerCodeNavSite, __resetCodeNavSites, type CodeNavSite } from './code-nav'
import type { LspDiagnostic, LspDiagnosticsPush, LspDocState } from '../../../shared/lsp'

// ── 造数 ──────────────────────────────────────────────────────────────────────

function state(over: Partial<LspDocState> = {}): LspDocState {
  return { disabled: null, noSpec: null, ready: [], needsOptIn: [], remote: null, ...over }
}

function doc(over: Partial<LspDocState> = {}, seen: Record<string, Partial<DiagCount>> = {}): DocStatus {
  return {
    state: state(over),
    seen: new Map(Object.entries(seen).map(([k, v]) => [k, { errors: 0, warnings: 0, others: 0, ...v }])),
    lists: new Map()
  }
}

function d(severity: LspDiagnostic['severity']): LspDiagnostic {
  return { line: 1, column: 1, endLine: 1, endColumn: 2, severity, message: 'm', code: null, source: null }
}

function push(over: Partial<LspDiagnosticsPush> = {}): LspDiagnosticsPush {
  return { projectId: 'p1', path: 'src/a.ts', serverId: 'ts', items: [], ...over }
}

// ── A. describeDoc ────────────────────────────────────────────────────────────

describe('describeDoc —— 什么都不画', () => {
  it('null → null;state 还是 null(主进程没说过话)→ null,哪怕 seen 里已经有数', () => {
    expect(describeDoc(null)).toBeNull()
    // 分辨力:`!st.state` 这半边被去掉的实现会在 `st.state.disabled` 上抛 TypeError;
    // 而"先看 seen、再看 state"的实现会在这里画出一行字 —— 在"不知道处境"的时候给结论。
    expect(describeDoc({ state: null, seen: new Map(), lists: new Map() })).toBeNull()
    expect(
      describeDoc({ state: null, seen: new Map([['ts', { errors: 3, warnings: 0, others: 0 }]]), lists: new Map() })
    ).toBeNull()
  })
})

describe('describeDoc —— 七种处境各说各的', () => {
  it('① disabled:global —— 「诊断已关」,tone off,title 指向设置而不是项目', () => {
    expect(describeDoc(doc({ disabled: 'global' }))).toEqual({
      tone: 'off',
      text: '诊断已关',
      title: '代码诊断在设置里被整个关掉了 —— 这份文件不会有红线。'
    })
  })

  it('② disabled:project —— 「本项目已关」,和 global 是**两句不同的话**', () => {
    const g = describeDoc(doc({ disabled: 'global' }))!
    const p = describeDoc(doc({ disabled: 'project' }))!
    expect(p).toEqual({
      tone: 'off',
      text: '本项目已关',
      title: '这个项目的代码诊断被关掉了 —— 这份文件不会有红线。'
    })
    // 分辨力:合并成一句的实现,text 或 title 必有一个相等 —— 等于告诉用户去错的地方找开关
    // (全局开着、只关了这个项目的人,会去把全局那个本来就开着的开关再开一遍)。
    expect(p.text).not.toBe(g.text)
    expect(p.title).not.toBe(g.title)
  })

  it('③ noSpec —— 后缀本身进 text 和 title,tone off', () => {
    const l = describeDoc(doc({ noSpec: '.f90' }))!
    expect(l.tone).toBe('off')
    expect(l.text).toBe('.f90 无语言服务')
    // 分辨力:写死后缀(或漏填)的实现,换一个后缀这里就对不上。
    expect(l.title).toContain('.f90')
    expect(describeDoc(doc({ noSpec: '.zig' }))!.text).toBe('.zig 无语言服务')
  })

  it('④ remote unreachable —— tone 必须是 bad(不是 off),text 和 title 都带 harnessId', () => {
    const l = describeDoc(doc({ remote: { harnessId: 'vm-build-7', status: 'unreachable' } }))!
    // 分辨力:这是八种里唯一一个"和代码没问题长得一模一样、而且用户并没有选过它"的失败。
    // 归到 off(最淡那档)等于把它和"用户自己关的"画成一样。
    expect(l.tone).toBe('bad')
    expect(l.text).toBe('够不到 vm-build-7')
    expect(l.title).toContain('vm-build-7')
  })

  it('⑤ ready 空 + needsOptIn 非空 —— wait + 条数', () => {
    const one = describeDoc(doc({ needsOptIn: ['eslint'] }))!
    expect(one).toMatchObject({ tone: 'wait', text: '1 个语言服务没启用' })
    expect(one.title).toContain('eslint')
    // 分辨力:数的是 needsOptIn.length,不是写死的 1。
    const two = describeDoc(doc({ needsOptIn: ['eslint', 'pyright'] }))!
    expect(two.text).toBe('2 个语言服务没启用')
    expect(two.title).toContain('eslint')
    expect(two.title).toContain('pyright')
  })

  it('⑥ ready 空 + needsOptIn 空 + remote pending —— 「正在问 <harnessId>」,不是「没人管」', () => {
    const l = describeDoc(doc({ remote: { harnessId: 'vm-build-7', status: 'pending' } }))!
    // 分辨力(重灾区):远程档第一趟还在路上时 ready/needsOptIn 必然都是空的(条目是节点
    // 自己查的,控制面这边不知道)。把"两个都空"一律读成"没人认领"就是一句假话。
    expect(l.tone).toBe('wait')
    expect(l.text).toBe('正在问 vm-build-7')
    expect(l.text).not.toBe('没人管这份文件')
    expect(l.title).toContain('vm-build-7')
  })

  it('⑥′ 对照:同样 ready/needsOptIn 全空,没有 remote —— 才是「没人管这份文件」(off)', () => {
    // 和上一条只差 remote 这一格,两个结论必须不同。
    expect(describeDoc(doc())).toMatchObject({ tone: 'off', text: '没人管这份文件' })
  })

  it('⑦ ready 非空但 seen 里一个都没有 —— 「还没有结果」(wait),**不是**「没有问题」,title 里指路 ⌥.', () => {
    const l = describeDoc(doc({ ready: ['ts'] }))!
    // 分辨力:这条是整个 c2-3 存在的理由。server 懒启动(第一次真用上才起),没起之前
    // 屏幕干净 —— 把它画成 ok/没有问题,就是在一份可能满是错误的文件上说"没事"。
    expect(l.tone).toBe('wait')
    expect(l.text).toBe('还没有结果')
    expect(l.text).not.toContain('没有问题')
    expect(l.title).toContain('⌥.')
    expect(l.title).toContain('ts')
  })

  it('⑦ vs ⑧ 对照:唯一的差别是 seen 里有没有那个 key —— 没有 = 还没有结果;有且全 0 = 没有问题', () => {
    const silent = describeDoc(doc({ ready: ['ts'] }, {}))!
    const clean = describeDoc(doc({ ready: ['ts'] }, { ts: { errors: 0, warnings: 0, others: 0 } }))!
    // 分辨力:`if (!st.seen.size)` 之类"只看有没有数"的实现这两条一样;把 `seen.has(id)`
    // 写成 `seen.get(id)?.errors`(0 被当成假)的实现会把 ⑧ 判成 ⑦ —— 一个 server 明明
    // 说了"这个文件干净",那行字却永远写"还没有结果"。
    expect(silent).toMatchObject({ tone: 'wait', text: '还没有结果' })
    expect(clean).toMatchObject({ tone: 'ok', text: '没有问题' })
    expect(clean.title).toContain('ts')
  })
})

describe('describeDoc —— 计数分档', () => {
  it('只有错误 → 「N 个错误」(没有 · 尾巴),tone bad', () => {
    const l = describeDoc(doc({ ready: ['ts'] }, { ts: { errors: 3 } }))!
    expect(l.tone).toBe('bad')
    expect(l.text).toBe('3 个错误')
  })

  it('错误 + 警告 → 「N 个错误 · M 个警告」', () => {
    const l = describeDoc(doc({ ready: ['ts'] }, { ts: { errors: 3, warnings: 2 } }))!
    expect(l.tone).toBe('bad')
    expect(l.text).toBe('3 个错误 · 2 个警告')
  })

  it('只有警告 → 「M 个警告」,不是「没有问题」;而且和「还没有结果」不同色', () => {
    const l = describeDoc(doc({ ready: ['ts'] }, { ts: { warnings: 4 } }))!
    expect(l.text).toBe('4 个警告')
    expect(l.tone).not.toBe('ok')
    // ⚠️ 钉的是**两档必须分得开**,不是钉某个具体的颜色名。`wait` 这一档是 §17.7 专门留给
    //    「还没有结果」的 —— 警告要是也用它,学会"黄=还在等"的人会把一个已经出完结果的
    //    文件读成还在转圈。拿同一个 `ready` 的两种处境当对照组,两边同色当场红。
    const pending = describeDoc(doc({ ready: ['ts'] }))!
    expect(pending.text).toBe('还没有结果')
    expect(l.tone).not.toBe(pending.tone)
  })

  it('只有 info/hint → 「N 条提示」(tone ok:没有错误也没有警告)', () => {
    const l = describeDoc(doc({ ready: ['ts'] }, { ts: { others: 2 } }))!
    // 分辨力:`others` 那一格被丢掉的实现会把"只有 hint"读成"没有问题"。
    expect(l.text).toBe('2 条提示')
    expect(l.tone).toBe('ok')
    expect(l.text).not.toBe('没有问题')
  })

  it('有错误时 others 不进 text(错误压过提示)', () => {
    expect(describeDoc(doc({ ready: ['ts'] }, { ts: { errors: 1, others: 9 } }))!.text).toBe('1 个错误')
  })

  it('多个 server 的计数相加(errors / warnings 各自相加,不是取最大、不是只看第一个)', () => {
    const l = describeDoc(
      doc({ ready: ['ts', 'eslint'] }, { ts: { errors: 2, warnings: 1 }, eslint: { errors: 1, warnings: 4 } })
    )!
    // 分辨力:取 max → "2 个错误 · 4 个警告";只算第一个 → "2 个错误 · 1 个警告";
    // 只算最后一个 → "1 个错误 · 4 个警告"。三个数两两互异,任何一种都对不上。
    expect(l.text).toBe('3 个错误 · 5 个警告')
    expect(l.title).toContain('ts')
    expect(l.title).toContain('eslint')
  })

  it('一个 server 报了错、另一个说干净 → 仍然是错误(干净的那个不能把错误冲掉)', () => {
    const l = describeDoc(doc({ ready: ['ts', 'eslint'] }, { ts: { errors: 2 }, eslint: {} }))!
    expect(l.text).toBe('2 个错误')
    expect(l.tone).toBe('bad')
  })

  it('两个 server 都说干净 → 没有问题;其中一个只有 hint → N 条提示', () => {
    expect(describeDoc(doc({ ready: ['ts', 'eslint'] }, { ts: {}, eslint: {} }))!.text).toBe('没有问题')
    expect(describeDoc(doc({ ready: ['ts', 'eslint'] }, { ts: {}, eslint: { others: 1 } }))!.text).toBe('1 条提示')
  })
})

describe('describeDoc —— 排序:同时成立时谁赢', () => {
  const unreachable = { harnessId: 'vm-1', status: 'unreachable' as const }

  it('disabled 压过一切:关着的时候,哪怕 noSpec / unreachable / 一屏错误都在,也只说「关了」', () => {
    const everything = {
      noSpec: '.f90',
      remote: unreachable,
      ready: ['ts'],
      needsOptIn: ['eslint']
    }
    const seen = { ts: { errors: 5 } }
    // 分辨力:关着的 LSP 报"5 个错误"或"够不到 vm-1"都是在对一个没人管的文件说话。
    expect(describeDoc(doc({ disabled: 'global', ...everything }, seen))).toMatchObject({ text: '诊断已关' })
    expect(describeDoc(doc({ disabled: 'project', ...everything }, seen))).toMatchObject({ text: '本项目已关' })
  })

  it('noSpec 压过 unreachable 和 ready', () => {
    const l = describeDoc(doc({ noSpec: '.f90', remote: unreachable, ready: ['ts'] }, { ts: { errors: 2 } }))!
    expect(l.text).toBe('.f90 无语言服务')
  })

  it('unreachable 压过 needsOptIn', () => {
    const l = describeDoc(doc({ remote: unreachable, needsOptIn: ['eslint'] }))!
    // 分辨力:needsOptIn 排在前面的实现会说「1 个语言服务没启用」—— 去开一个开关,
    // 而那台机器根本够不到,开了也没用。
    expect(l.tone).toBe('bad')
    expect(l.text).toBe('够不到 vm-1')
  })

  it('unreachable 压过 ready 里已经有的错误计数(够不到时,旧计数不再可信)', () => {
    const l = describeDoc(doc({ remote: unreachable, ready: ['ts'] }, { ts: { errors: 2 } }))!
    expect(l.text).toBe('够不到 vm-1')
  })

  it('needsOptIn 压过 pending:都在时说「没启用」而不是「正在问」', () => {
    const l = describeDoc(doc({ needsOptIn: ['eslint'], remote: { harnessId: 'vm-1', status: 'pending' } }))!
    expect(l.text).toBe('1 个语言服务没启用')
  })

  it('ready 非空时,needsOptIn 不抢正文:正文说 ready 的事', () => {
    const l = describeDoc(doc({ ready: ['ts'], needsOptIn: ['eslint'] }))!
    expect(l.text).toBe('还没有结果')
  })
})

describe('describeDoc —— title 要说全(正文挤掉的那些必须在 title 里)', () => {
  it('「还没有结果」:同时有 needsOptIn 时,title 列出还没启用的和已启用的各自 id', () => {
    const l = describeDoc(doc({ ready: ['ts'], needsOptIn: ['eslint'] }))!
    expect(l.text).toBe('还没有结果')
    // 分辨力:正文只能说一句话,挑了「还没有结果」的那一刻,eslint 还没启用这件事就被藏了。
    // title 不列的实现,用户永远不知道要去启用 eslint。
    expect(l.title).toContain('eslint')
    expect(l.title).toContain('还没启用')
    expect(l.title).toContain('ts')
  })

  it('错误计数:有一个 ready 的 server 还没说话时,title 点出它(这 3 条只是说了话的那些的说法)', () => {
    const l = describeDoc(doc({ ready: ['ts', 'eslint'] }, { ts: { errors: 3 } }))!
    expect(l.text).toBe('3 个错误')
    // 分辨力:不写出来的话,"3 个错误"看着像是全部结论;而 eslint 那份还没来。
    expect(l.title).toContain('eslint')
    expect(l.title).toContain('还没有结果')
  })

  it('警告计数:同样要点出没说话的 server', () => {
    const l = describeDoc(doc({ ready: ['ts', 'eslint'] }, { eslint: { warnings: 1 } }))!
    expect(l.text).toBe('1 个警告')
    expect(l.title).toContain('ts')
    expect(l.title).toContain('还没有结果')
  })

  it('「没有问题」:有 server 没说话时,title 点出它 —— 一半说干净 ≠ 全都说干净', () => {
    const l = describeDoc(doc({ ready: ['ts', 'eslint'] }, { ts: {} }))!
    expect(l.text).toBe('没有问题')
    expect(l.title).toContain('eslint')
    expect(l.title).toContain('还没有结果')
  })

  it('全员发过言时,title 里不出现「还没有结果」(对照:上面几条的 title 不是无条件带的)', () => {
    const l = describeDoc(doc({ ready: ['ts', 'eslint'] }, { ts: { errors: 1 }, eslint: {} }))!
    expect(l.title).not.toContain('还没有结果')
  })

  // ⚠️ 下面四条钉的是同一个缺陷:原实现写的是 `quiet || tail` —— **二选一**。只要有一条
  //    server 没出声,"还没启用的是谁"整句就消失;而「N 条提示」/「没有问题」两支压根
  //    没带过 tail。表现是用户读到「没有问题 / ts 看过了」,以为全查过了,其实一半没人看。
  it('「没有问题」+ 有人没说话 + 还有人没启用 → title 三件事都要在', () => {
    const l = describeDoc(doc({ ready: ['ts', 'biome'], needsOptIn: ['eslint'] }, { ts: {} }))!
    expect(l.text).toBe('没有问题')
    expect(l.title).toContain('biome') // 没出声的
    expect(l.title).toContain('还没有结果')
    expect(l.title).toContain('eslint') // 没启用的 —— 原实现在这里整句丢掉
    expect(l.title).toContain('还没启用')
  })

  it('「没有问题」+ 全员发过言,但还有人没启用 → title 仍要点出没启用的', () => {
    // 分辨力:这条和上一条的差别只有 `silent` 空不空。`quiet || tail` 的实现在**这条**是
    // 绿的(silent 空 → 落到 tail),单独看它会以为没问题 —— 两条一起才拆得开那个 `||`。
    const l = describeDoc(doc({ ready: ['ts'], needsOptIn: ['eslint'] }, { ts: {} }))!
    expect(l.text).toBe('没有问题')
    expect(l.title).toContain('eslint')
  })

  it('「N 条提示」:needsOptIn 也要进 title(原实现这一支根本没带 tail)', () => {
    const l = describeDoc(doc({ ready: ['ts'], needsOptIn: ['eslint'] }, { ts: { others: 2 } }))!
    expect(l.text).toBe('2 条提示')
    expect(l.title).toContain('eslint')
  })

  it('错误计数 + 两件事同时成立 → title 两件都说', () => {
    const l = describeDoc(doc({ ready: ['ts', 'biome'], needsOptIn: ['eslint'] }, { ts: { errors: 3 } }))!
    expect(l.text).toBe('3 个错误')
    expect(l.title).toContain('biome')
    expect(l.title).toContain('eslint')
  })
})

describe('describeDoc —— 远程档:status 翻成 ok 之后不能卡在「正在问」', () => {
  // ⚠️ 这一组整个钉的是一个会**永久**挂着的坏状态。远程档的 `ready`/`needsOptIn` 永远是空的
  //    (条目是节点自己查的,§12.5 的红线),所以"只要 remote 在就说正在问"的实现在第一趟
  //    回来之后**再也翻不过去**。更糟的是红线已经画到屏幕上了,那行字还说"正在问" ——
  //    两句话当场互相打脸,而用户没有任何办法判断哪句是真的。
  const remote = (status: 'pending' | 'ok'): Partial<LspDocState> => ({ remote: { harnessId: 'vm-1', status } })

  it('pending → 「正在问 vm-1」', () => {
    const l = describeDoc(doc(remote('pending')))!
    expect(l.text).toBe('正在问 vm-1')
    expect(l.tone).toBe('wait')
  })

  it('ok 但一条诊断都还没回来 → 「还没有结果」,不是「正在问」', () => {
    const l = describeDoc(doc(remote('ok')))!
    expect(l.text).toBe('还没有结果')
    expect(l.text).not.toBe('正在问 vm-1')
    // 远程档这一档要说清是轮询,否则"等了 2 秒还没有"读着像坏了。
    expect(l.title).toContain('vm-1')
  })

  it('ok 且已经收到诊断 → 报计数,署名带上机器名和真说过话的 server', () => {
    const l = describeDoc(doc(remote('ok'), { ts: { errors: 2, warnings: 1 } }))!
    expect(l.text).toBe('2 个错误 · 1 个警告')
    expect(l.tone).toBe('bad')
    expect(l.title).toContain('vm-1')
    // 署名只能来自 `seen` —— 远程档的 `ready` 是空的,拿它署名会得到一个空名字。
    expect(l.title).toContain('ts')
  })

  it('ok 且 server 说干净 → 「没有问题」(items: [] 也是一种说法)', () => {
    const l = describeDoc(doc(remote('ok'), { gopls: {} }))!
    expect(l.text).toBe('没有问题')
    expect(l.tone).toBe('ok')
    expect(l.title).toContain('gopls')
  })

  it('unreachable 压在最前面:哪怕 seen 里还留着上一轮的计数,也不许报计数', () => {
    // 分辨力:够不到那台机器时,`seen` 里那份是**过期**的。报它等于拿一份旧结论冒充现状。
    const l = describeDoc(doc({ remote: { harnessId: 'vm-1', status: 'unreachable' } }, { ts: { errors: 9 } }))!
    expect(l.text).toBe('够不到 vm-1')
    expect(l.tone).toBe('bad')
  })
})

// ── B. store ──────────────────────────────────────────────────────────────────

describe('store —— 条目的生灭', () => {
  beforeEach(() => {
    __resetDocStatus()
    __resetCodeNavSites()
  })
  afterEach(() => {
    __resetDocStatus()
    __resetCodeNavSites()
  })

  it('noteDocOpen 建条目:state null、seen 空', () => {
    noteDocOpen('p1', 'src/a.ts')
    const e = docStatusOf('p1', 'src/a.ts')
    expect(e).not.toBeNull()
    expect(e!.state).toBeNull()
    expect(e!.seen.size).toBe(0)
    // 键是 projectId + path 两维:别的 project 同名文件不串。
    expect(docStatusOf('p2', 'src/a.ts')).toBeNull()
    expect(docStatusOf('p1', 'src/b.ts')).toBeNull()
  })

  it('recordDiagnostics 对没开着的文件就地丢掉,不建条目', () => {
    recordDiagnostics(push({ items: [d('error')] }))
    // 分辨力:`entry()`(无则建)实现会在这里种出一个条目 —— 推送在路上、文件已经关了是常态,
    // 种回去之后没人会再来删它(noteDocClose 早跑过了)。
    expect(docStatusOf('p1', 'src/a.ts')).toBeNull()
  })

  it('setDocState 只更新已有条目,不新建:关掉之后迟到的那条推送不许把条目种回来', () => {
    noteDocOpen('p1', 'src/a.ts')
    setDocState('p1', 'src/a.ts', state({ ready: ['ts'] }))
    expect(docStatusOf('p1', 'src/a.ts')!.state).toEqual(state({ ready: ['ts'] }))

    noteDocClose('p1', 'src/a.ts')
    expect(docStatusOf('p1', 'src/a.ts')).toBeNull()

    // 迟到的一条。分辨力:"没有条目就新建"的实现,这里条目复活 —— 这张表随开关文件只增不减。
    setDocState('p1', 'src/a.ts', state({ ready: ['ts'] }))
    expect(docStatusOf('p1', 'src/a.ts')).toBeNull()
  })

  it('setDocState 对从没开过的文件同样不建条目', () => {
    setDocState('p1', 'never-opened.ts', state())
    expect(docStatusOf('p1', 'never-opened.ts')).toBeNull()
  })

  it('setDocState 整体替换 state,但不碰 seen', () => {
    noteDocOpen('p1', 'src/a.ts')
    recordDiagnostics(push({ items: [d('error')] }))
    setDocState('p1', 'src/a.ts', state({ ready: ['ts'] }))
    setDocState('p1', 'src/a.ts', state({ ready: ['ts', 'eslint'] }))
    const e = docStatusOf('p1', 'src/a.ts')!
    expect(e.state!.ready).toEqual(['ts', 'eslint'])
    expect(e.seen.get('ts')).toEqual({ errors: 1, warnings: 0, others: 0 })
  })

  it('noteDocOpen 把 seen 清掉:关掉再打开同一个文件不许接着用上次的计数', () => {
    noteDocOpen('p1', 'src/a.ts')
    recordDiagnostics(push({ items: [d('error'), d('error')] }))
    expect(docStatusOf('p1', 'src/a.ts')!.seen.size).toBe(1)
    // 同一个文件不经 close 直接再 open(保存后重载等)也要清。
    noteDocOpen('p1', 'src/a.ts')
    // 分辨力:不清的话这里是 1 —— 这中间 server 可能已经没了,屏幕上顶一行陈旧的结论。
    expect(docStatusOf('p1', 'src/a.ts')!.seen.size).toBe(0)
    // 先 close 再 open 同理。
    recordDiagnostics(push({ items: [d('error')] }))
    noteDocClose('p1', 'src/a.ts')
    noteDocOpen('p1', 'src/a.ts')
    expect(docStatusOf('p1', 'src/a.ts')!.seen.size).toBe(0)
  })

  it('recordDiagnostics 收到 items:[] 要记一笔 —— 这是「文件干净了」的唯一说法', () => {
    noteDocOpen('p1', 'src/a.ts')
    setDocState('p1', 'src/a.ts', state({ ready: ['ts'] }))
    expect(describeDoc(docStatusOf('p1', 'src/a.ts'))!.text).toBe('还没有结果')

    recordDiagnostics(push({ items: [] }))
    const e = docStatusOf('p1', 'src/a.ts')!
    // 分辨力:`if (!p.items.length) return` 的实现,seen 里没有 'ts' —— 于是整条链退化成
    // 「还没有结果」,一个说了"干净"的 server 被当成从没说过话。
    expect(e.seen.has('ts')).toBe(true)
    expect(e.seen.get('ts')).toEqual({ errors: 0, warnings: 0, others: 0 })
    expect(describeDoc(e)).toMatchObject({ tone: 'ok', text: '没有问题' })
  })

  it('带 cleared 的那一包是**收摊**:删掉那一笔,不许记成零(E0)', () => {
    noteDocOpen('p1', 'src/a.ts')
    setDocState('p1', 'src/a.ts', state({ ready: ['ts'] }))
    recordDiagnostics(push({ items: [d('error'), d('error'), d('warning')] }))
    expect(describeDoc(docStatusOf('p1', 'src/a.ts'))!.text).toBe('2 个错误 · 1 个警告')

    // 用户此刻关掉了总开关 —— 主进程收掉进程,`DocBuffers.clear` 推一包空的带 `cleared`。
    recordDiagnostics(push({ items: [], cleared: true }))
    const e = docStatusOf('p1', 'src/a.ts')!
    // 分辨力:不认 `cleared` 的实现在这里记成 {0,0,0},那行字当场变「没有问题」、tone 变绿 ——
    // 2026-10-23 真 Electron 探针逮到的就是这句假话(没有任何人在看,屏幕上写着没问题)。
    expect(e.seen.has('ts')).toBe(false)
    expect(describeDoc(e)!.text).not.toBe('没有问题')
    expect(describeDoc(e)!.tone).not.toBe('ok')
  })

  it('对照组:同样是 items:[],不带 cleared 就必须记成零(两包不许当成一件事)', () => {
    noteDocOpen('p1', 'src/a.ts')
    setDocState('p1', 'src/a.ts', state({ ready: ['ts'] }))
    recordDiagnostics(push({ items: [d('error')] }))
    recordDiagnostics(push({ items: [] }))
    // 分辨力:上一条单独看,"干脆所有空包都删掉"也是绿的 —— 那会把「server 说干净了」
    // 一起抹掉,用户再也看不到「没有问题」。两条一起才钉死区别只在 `cleared` 这个字段。
    expect(docStatusOf('p1', 'src/a.ts')!.seen.get('ts')).toEqual({ errors: 0, warnings: 0, others: 0 })
    expect(describeDoc(docStatusOf('p1', 'src/a.ts'))!.text).toBe('没有问题')
  })

  it('cleared 只收指定那个 server 的那一笔,别人的计数不动', () => {
    noteDocOpen('p1', 'src/a.ts')
    setDocState('p1', 'src/a.ts', state({ ready: ['ts', 'eslint'] }))
    recordDiagnostics(push({ serverId: 'ts', items: [d('error')] }))
    recordDiagnostics(push({ serverId: 'eslint', items: [d('warning')] }))
    recordDiagnostics(push({ serverId: 'ts', items: [], cleared: true }))
    const seen = docStatusOf('p1', 'src/a.ts')!.seen
    expect(seen.has('ts')).toBe(false)
    expect(seen.get('eslint')).toEqual({ errors: 0, warnings: 1, others: 0 })
  })

  it('cleared 也要 emit:只关一个 server 时那行字得当场跟着变', () => {
    noteDocOpen('p1', 'src/a.ts')
    recordDiagnostics(push({ items: [d('error')] }))
    const before = docStatusVersion()
    recordDiagnostics(push({ items: [], cleared: true }))
    // 分辨力:`cleared` 那支早退时忘了 emit 的实现,React 判定"没变",
    // 那行字会一直挂在「1 个错误」上 —— 而红线已经从屏幕上消失了。
    expect(docStatusVersion()).not.toBe(before)
  })

  it('recordDiagnostics 按 severity 分三格;同一个 server 再来一包是**替换**不是累加', () => {
    noteDocOpen('p1', 'src/a.ts')
    recordDiagnostics(push({ items: [d('error'), d('error'), d('warning'), d('info'), d('hint'), d('hint')] }))
    expect(docStatusOf('p1', 'src/a.ts')!.seen.get('ts')).toEqual({ errors: 2, warnings: 1, others: 3 })
    // 整组覆盖:修好一个错误之后,新的一包是全量快照。累加的实现会越攒越多。
    recordDiagnostics(push({ items: [d('error')] }))
    expect(docStatusOf('p1', 'src/a.ts')!.seen.get('ts')).toEqual({ errors: 1, warnings: 0, others: 0 })
  })

  it('不同 serverId 各记各的', () => {
    noteDocOpen('p1', 'src/a.ts')
    recordDiagnostics(push({ serverId: 'ts', items: [d('error')] }))
    recordDiagnostics(push({ serverId: 'eslint', items: [d('warning'), d('warning')] }))
    const seen = docStatusOf('p1', 'src/a.ts')!.seen
    expect(seen.get('ts')).toEqual({ errors: 1, warnings: 0, others: 0 })
    expect(seen.get('eslint')).toEqual({ errors: 0, warnings: 2, others: 0 })
  })

  it('noteDocClose 只丢指定那份,别的文件、别的项目不受影响', () => {
    noteDocOpen('p1', 'src/a.ts')
    noteDocOpen('p1', 'src/b.ts')
    noteDocOpen('p2', 'src/a.ts')
    noteDocClose('p1', 'src/a.ts')
    expect(docStatusOf('p1', 'src/a.ts')).toBeNull()
    expect(docStatusOf('p1', 'src/b.ts')).not.toBeNull()
    expect(docStatusOf('p2', 'src/a.ts')).not.toBeNull()
    // 关一个不存在的:不抛。
    expect(() => noteDocClose('p9', 'nope.ts')).not.toThrow()
  })
})

describe('store —— 版本号与订阅', () => {
  beforeEach(() => {
    __resetDocStatus()
    __resetCodeNavSites()
  })
  afterEach(() => {
    __resetDocStatus()
    __resetCodeNavSites()
  })

  it('每一种会改变读数的操作,docStatusVersion 都换值,订阅者都被叫到', () => {
    const l = vi.fn()
    subscribeDocStatus(l)
    const ops: Array<[string, () => void]> = [
      ['noteDocOpen', () => noteDocOpen('p1', 'src/a.ts')],
      ['setDocState', () => setDocState('p1', 'src/a.ts', state({ ready: ['ts'] }))],
      ['recordDiagnostics', () => recordDiagnostics(push({ items: [d('error')] }))],
      ['recordDiagnostics(空)', () => recordDiagnostics(push({ serverId: 'eslint', items: [] }))],
      ['noteDocFocusChanged', () => noteDocFocusChanged()],
      ['noteDocClose', () => noteDocClose('p1', 'src/a.ts')]
    ]
    // 分辨力:`useSyncExternalStore` 的快照要是个每次变化都换值的**标量**(表里的条目是原地改的,
    // 对象引用不动)。其中任何一条漏了 emit,React 判定"没变",那行字永远停在旧结论上。
    // 同一个值连着两次也不行,所以和**上一步**比,不只是和起点比。
    let prev = docStatusVersion()
    let calls = 0
    for (const [name, run] of ops) {
      run()
      const v = docStatusVersion()
      expect(v, `${name} 之后版本号没换`).not.toBe(prev)
      calls++
      expect(l, `${name} 之后订阅者没被叫到`).toHaveBeenCalledTimes(calls)
      prev = v
    }
  })

  it('多个订阅者都被叫到;退订之后不再被叫', () => {
    const a = vi.fn()
    const b = vi.fn()
    const offA = subscribeDocStatus(a)
    subscribeDocStatus(b)
    noteDocOpen('p1', 'src/a.ts')
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).toHaveBeenCalledTimes(1)
    offA()
    noteDocOpen('p1', 'src/a.ts')
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).toHaveBeenCalledTimes(2)
  })

  it('订阅者被叫到的那一刻,读到的已经是新值(emit 在改完之后)', () => {
    noteDocOpen('p1', 'src/a.ts')
    let seenAtCall = -1
    subscribeDocStatus(() => {
      seenAtCall = docStatusOf('p1', 'src/a.ts')?.seen.get('ts')?.errors ?? -1
    })
    recordDiagnostics(push({ items: [d('error'), d('error')] }))
    // 分辨力:先 emit 再改的实现,订阅者此刻读到 -1(还没有 ts 那条)。
    expect(seenAtCall).toBe(2)
  })
})

describe('store —— currentDocStatus 挑人用 activeCodeNavSite(和 ⌥. 同一个函数)', () => {
  beforeEach(() => {
    __resetDocStatus()
    __resetCodeNavSites()
  })
  afterEach(() => {
    __resetDocStatus()
    __resetCodeNavSites()
  })

  function site(path: string, focused: () => boolean, projectId = 'p1'): CodeNavSite {
    return { position: () => null, text: () => '', path, projectId, focused }
  }

  it('没有任何 site → null', () => {
    noteDocOpen('p1', 'src/a.ts')
    expect(currentDocStatus()).toBeNull()
  })

  it('有 site 但这份文件没有条目 → null(不是上一份的)', () => {
    registerCodeNavSite(() => site('src/a.ts', () => true))
    expect(currentDocStatus()).toBeNull()
  })

  it('两块编辑器各开各的,挑的是**有焦点**那块的条目;焦点换了,读数跟着换', () => {
    let focus: 'a' | 'b' = 'b'
    registerCodeNavSite(() => site('src/a.ts', () => focus === 'a'))
    registerCodeNavSite(() => site('src/b.ts', () => focus === 'b'))
    noteDocOpen('p1', 'src/a.ts')
    noteDocOpen('p1', 'src/b.ts')
    setDocState('p1', 'src/a.ts', state({ disabled: 'global' }))
    setDocState('p1', 'src/b.ts', state({ noSpec: '.zig' }))

    // 分辨力:b 是**后挂载**的、a 是先挂载的。"最后 open 的那份赢"的实现和"第一个赢"的
    // 实现各会在其中一个焦点位置上读错;焦点那块才是屏幕上用户正看着的。
    expect(currentDocStatus()!.state!.noSpec).toBe('.zig')
    focus = 'a'
    expect(currentDocStatus()!.state!.disabled).toBe('global')
  })

  it('没有任何块有焦点、也没人报过焦点:恰好一块时就是它;两块时 → null', () => {
    const off = registerCodeNavSite(() => site('src/a.ts', () => false))
    noteDocOpen('p1', 'src/a.ts')
    setDocState('p1', 'src/a.ts', state({ disabled: 'project' }))
    expect(currentDocStatus()!.state!.disabled).toBe('project')
    registerCodeNavSite(() => site('src/b.ts', () => false))
    noteDocOpen('p1', 'src/b.ts')
    // 两块都没焦点又没"刚才是谁" —— 不替用户猜。
    expect(currentDocStatus()).toBeNull()
    off()
  })

  // ⚠️⚠️ 这一组是**真应用里那行字画不出来**的那条。`CodeEditor` 的 `projectId` prop 是可选
  //     的,「代码」tab 里那块主编辑器(editor/index.tsx 的 `<CodeEditor>`)根本不传 ——
  //     于是条目键是 `'\0path'`,而主进程推回来带的是 `idForRequest` 解析后的真 id。
  //     两边对不上,`setDocState`/`recordDiagnostics` 一次都不命中,那行字**永远不画**,
  //     而不画和"一切正常"在屏幕上是同一件事。和 `sitesForDoc` 认的是同一条规则。
  it("条目是用 '' 开的、推送带真 id → 照样落得进去(主编辑器就是这条路)", () => {
    registerCodeNavSite(() => site('src/a.ts', () => true, ''))
    noteDocOpen('', 'src/a.ts')
    setDocState('p1', 'src/a.ts', state({ ready: ['ts'] }))
    recordDiagnostics(push({ projectId: 'p1', path: 'src/a.ts', items: [d('error')] }))

    const st = currentDocStatus()
    expect(st).not.toBeNull()
    // 分辨力:不认通配的实现在这里读到的是 `{state: null, seen: 空}` → describeDoc 回 null
    // → 什么都不画。所以断言钉到**最终那行字**上,不是钉 `state !== null`。
    expect(st!.state!.ready).toEqual(['ts'])
    expect(describeDoc(st)!.text).toBe('1 个错误')
  })

  it("条目是用真 id 开的 → 带 '' 的推送**不**落进去(通配只有一个方向)", () => {
    // 分辨力:反方向也认的实现会让"当前项目"这条推送污染任意项目的条目。主进程那头
    // `idForRequest` 已经把 '' 解析掉了,线上根本不该再出现 '' —— 真出现了是个 bug,
    // 不是一次该被默默吞下的匹配。
    noteDocOpen('p1', 'src/a.ts')
    setDocState('', 'src/a.ts', state({ ready: ['ts'] }))
    expect(docStatusOf('p1', 'src/a.ts')!.state).toBeNull()
  })

  it("'' 和真 id 两块同时开着 → 两块都收到(分屏:预览面板 + 主编辑器)", () => {
    noteDocOpen('', 'src/a.ts')
    noteDocOpen('p1', 'src/a.ts')
    recordDiagnostics(push({ projectId: 'p1', path: 'src/a.ts', items: [d('warning'), d('warning')] }))

    for (const pid of ['', 'p1']) {
      const c = docStatusOf(pid, 'src/a.ts')!.seen.get('ts')!
      expect(c.warnings).toBe(2)
    }
    // 两条各拿自己的计数对象 —— 共用一个的话下一包改到其中一条会连带改另一条。
    expect(docStatusOf('', 'src/a.ts')!.seen.get('ts')).not.toBe(docStatusOf('p1', 'src/a.ts')!.seen.get('ts'))
  })

  it("'' 这条不存在时,带真 id 的推送不能凭空建条目", () => {
    // 分辨力:`entriesForPush` 要是用 `entry()`(建)而不是 `docs.get`(只取),一份刚关掉
    // 的文件会被路上那条迟到的推送重新种回表里,而再也没人来删它。
    setDocState('p1', 'src/a.ts', state({ ready: ['ts'] }))
    expect(docStatusOf('p1', 'src/a.ts')).toBeNull()
    expect(docStatusOf('', 'src/a.ts')).toBeNull()
  })
})

// ── C. 详情表的料(P3-c2-4,方案 §18)────────────────────────────────────────────

describe('lists —— 详情表和计数同源', () => {
  beforeEach(() => __resetDocStatus())

  function at(line: number, severity: LspDiagnostic['severity'] = 'error'): LspDiagnostic {
    return { ...d(severity), line, message: `L${line}` }
  }

  it('lists 和 seen 同进同退:记、cleared、重开三个时刻键集合都一样', () => {
    // 分辨力:任何一处只改了 seen 没改 lists(或反过来)的实现,这三个时刻里至少一个会对不上 ——
    // 表现就是「顶栏说 3 个错误、点开详情是空表 / 是上一轮的」。
    noteDocOpen('p1', 'src/a.ts')
    recordDiagnostics(push({ serverId: 'ts', items: [at(3), at(1)] }))
    recordDiagnostics(push({ serverId: 'eslint', items: [at(2, 'warning')] }))
    const e = docStatusOf('p1', 'src/a.ts')!
    expect([...e.lists.keys()].sort()).toEqual([...e.seen.keys()].sort())

    recordDiagnostics(push({ serverId: 'ts', items: [], cleared: true }))
    expect([...e.lists.keys()]).toEqual(['eslint'])
    expect([...e.seen.keys()]).toEqual(['eslint'])

    noteDocOpen('p1', 'src/a.ts')
    expect(e.lists.size).toBe(0)
    expect(e.seen.size).toBe(0)
  })

  it('items: [] 也记一笔(干净 ≠ 没说过话),total 是 0', () => {
    noteDocOpen('p1', 'src/a.ts')
    recordDiagnostics(push({ items: [] }))
    expect(docStatusOf('p1', 'src/a.ts')!.lists.get('ts')).toEqual({ items: [], total: 0 })
  })

  it('按行号排序 —— server 送来的顺序不作数', () => {
    noteDocOpen('p1', 'src/a.ts')
    recordDiagnostics(push({ items: [at(30), at(2), at(17)] }))
    expect(docStatusOf('p1', 'src/a.ts')!.lists.get('ts')!.items.map((x) => x.line)).toEqual([2, 17, 30])
  })

  it('封顶:超过 DETAIL_CAP 只留文件最上面那几条,total 和计数仍是整包的真数', () => {
    // 分辨力 ①:先截后排的实现留下的是"server 先报的那批",这里倒着喂,留下的就会是最下面那批。
    // 分辨力 ②:拿截过的数组去数的实现,计数会停在 DETAIL_CAP —— 那是一个会低报的数,比没有更坏。
    noteDocOpen('p1', 'src/a.ts')
    const n = DETAIL_CAP + 37
    const items = Array.from({ length: n }, (_, i) => at(n - i))
    recordDiagnostics(push({ items }))
    const e = docStatusOf('p1', 'src/a.ts')!
    const l = e.lists.get('ts')!
    expect(l.items).toHaveLength(DETAIL_CAP)
    expect(l.items[0]!.line).toBe(1)
    expect(l.items[DETAIL_CAP - 1]!.line).toBe(DETAIL_CAP)
    expect(l.total).toBe(n)
    expect(e.seen.get('ts')!.errors).toBe(n)
  })

  it("'' 和真 id 两条同时开着:推送照旧两条都写,'' 那条记下 owner", () => {
    noteDocOpen('', 'src/a.ts')
    noteDocOpen('p1', 'src/a.ts')
    recordDiagnostics(push({ projectId: 'p1', items: [at(1)] }))
    expect(docStatusOf('', 'src/a.ts')!.owner).toBe('p1')
    expect(docStatusOf('', 'src/a.ts')!.lists.get('ts')!.total).toBe(1)
  })
})

describe('openDocsOf —— 只列这个项目此刻开着的文件', () => {
  beforeEach(() => __resetDocStatus())

  it('别的项目的不列;同一路径的真 id 条和 owner 认领的 \'\' 条只列一次', () => {
    // 分辨力:不去重的实现会把同一个错误数成两个(主编辑器 + 预览面板各开一块是常态)。
    noteDocOpen('p1', 'src/b.ts')
    noteDocOpen('p1', 'src/a.ts')
    noteDocOpen('', 'src/a.ts')
    noteDocOpen('p2', 'src/c.ts')
    recordDiagnostics(push({ projectId: 'p1', path: 'src/a.ts', items: [d('error')] }))
    expect(openDocsOf('p1').map((x) => x.path)).toEqual(['src/a.ts', 'src/b.ts'])
    expect(openDocsOf('p2').map((x) => x.path)).toEqual(['src/c.ts'])
  })

  it("'' 条按 owner 认领;还没被任何推送认领的 '' 条哪个项目都不列", () => {
    // 分辨力:把 '' 当"任何项目都算"的实现会把 A 的文件列进 B 的面板里。
    noteDocOpen('', 'src/x.ts')
    expect(openDocsOf('p1')).toEqual([])
    setDocState('p1', 'src/x.ts', state({ ready: ['ts'] }))
    expect(openDocsOf('p1').map((x) => x.path)).toEqual(['src/x.ts'])
    expect(openDocsOf('p2')).toEqual([])
  })

  it('关掉之后就不在了', () => {
    noteDocOpen('p1', 'src/a.ts')
    noteDocClose('p1', 'src/a.ts')
    expect(openDocsOf('p1')).toEqual([])
  })
})

describe('diagDots —— 点 + 数,三类三色', () => {
  it('null → 一枚都不画', () => {
    expect(diagDots(null)).toEqual([])
  })

  it('三类各自成一枚,0 的那类不画,顺序固定是 错误 → 警告 → 提示', () => {
    const line = describeDoc(doc({ ready: ['ts', 'eslint'] }, { ts: { errors: 2, others: 5 }, eslint: { warnings: 1 } }))
    expect(diagDots(line)).toEqual([
      { kind: 'error', n: 2 },
      { kind: 'warning', n: 1 },
      { kind: 'notice', n: 5 }
    ])
    expect(diagDots(describeDoc(doc({ ready: ['ts'] }, { ts: { warnings: 4 } })))).toEqual([{ kind: 'warning', n: 4 }])
  })

  it('「没有问题」画一枚 ok 的空点 —— 不画的话它和「不知道」(null)是同一张脸', () => {
    // 分辨力:`out.length ? out : []` 的实现这里回空数组,顶栏上「看过了,干净」和
    // 「没人看过」从此逐像素一样。
    expect(diagDots(describeDoc(doc({ ready: ['ts'] }, { ts: {} })))).toEqual([{ kind: 'ok', n: null }])
  })

  it('没有计数的那几档:一枚按 tone 上色的空点,不带数', () => {
    // 分辨力:拿 `text` 反解数字、或者把这几档也画成 `0` 的实现 —— 「诊断已关」会被画成
    // 一枚写着 0 的点,读起来就是"没有问题"。
    expect(diagDots(describeDoc(doc({ disabled: 'global' })))).toEqual([{ kind: 'off', n: null }])
    expect(diagDots(describeDoc(doc({ ready: ['ts'] })))).toEqual([{ kind: 'wait', n: null }])
    expect(
      diagDots(describeDoc(doc({ remote: { harnessId: 'vm', status: 'unreachable' } })))
    ).toEqual([{ kind: 'bad', n: null }])
  })
})

describe('describeProject / panelDocs —— 顶栏的数 == 详情表的条数', () => {
  beforeEach(() => {
    __resetDocStatus()
    __resetCodeNavSites()
  })

  function at(line: number, severity: LspDiagnostic['severity'] = 'error'): LspDiagnostic {
    return { ...d(severity), line, message: `L${line}` }
  }

  function open(path: string, ready = ['ts']): void {
    noteDocOpen('p1', path)
    setDocState('p1', path, state({ ready }))
  }

  it('没有开着的文件 → null(顶栏一枚都不画)', () => {
    expect(describeProject('p1')).toBeNull()
  })

  it('汇总**所有**开着的文件,而且等于详情表里列出的条数', () => {
    // 分辨力:只报当前文件的实现,这里顶栏是 2、详情是 5 —— 「3 点开是 5 条」那种对不上。
    open('src/a.ts')
    open('src/b.ts', ['ts', 'eslint'])
    recordDiagnostics(push({ path: 'src/a.ts', items: [at(1), at(2, 'warning')] }))
    recordDiagnostics(push({ path: 'src/b.ts', items: [at(5), at(6, 'hint')] }))
    recordDiagnostics(push({ path: 'src/b.ts', serverId: 'eslint', items: [at(7, 'warning')] }))
    const pd = describeProject('p1')!
    expect(pd.dots).toEqual([
      { kind: 'error', n: 2 },
      { kind: 'warning', n: 2 },
      { kind: 'notice', n: 1 }
    ])
    const listed = panelDocs('p1').reduce((n, r) => n + r.items.length + r.hidden, 0)
    expect(listed).toBe(5)
  })

  it('够不到那台机器的文件:seen 里的旧计数**不进**汇总,详情也不列它的条目', () => {
    // 分辨力:直接加 seen 的实现,这里顶栏会报 1 个错误 —— 一份过期结论冒充现状。
    noteDocOpen('p1', 'src/r.ts')
    setDocState('p1', 'src/r.ts', state({ remote: { harnessId: 'vm', status: 'ok' } }))
    recordDiagnostics(push({ path: 'src/r.ts', items: [at(1)] }))
    setDocState('p1', 'src/r.ts', state({ remote: { harnessId: 'vm', status: 'unreachable' } }))
    expect(describeProject('p1')!.dots).toEqual([{ kind: 'bad', n: null }])
    const [row] = panelDocs('p1')
    expect(row!.items).toEqual([])
    expect(row!.line.text).toBe('够不到 vm')
  })

  it('被封顶截掉的条数进 hidden,不许默默消失', () => {
    open('src/a.ts')
    const n = DETAIL_CAP + 3
    recordDiagnostics(push({ path: 'src/a.ts', items: Array.from({ length: n }, (_, i) => at(i + 1)) }))
    const [row] = panelDocs('p1')
    expect(row!.items).toHaveLength(DETAIL_CAP)
    expect(row!.hidden).toBe(3)
    expect(describeProject('p1')!.dots).toEqual([{ kind: 'error', n }])
  })

  it('一份能数的都没有 → 一枚空点,颜色取**当前文件**那份', () => {
    // 分辨力:取 rows[0] 的实现会拿 a.ts(还没有结果 → wait)去画,而眼前那份 b.ts 是关着的。
    open('src/a.ts')
    noteDocOpen('p1', 'src/b.ts')
    setDocState('p1', 'src/b.ts', state({ disabled: 'project' }))
    const site: CodeNavSite = {
      position: () => null,
      text: () => '',
      path: 'src/b.ts',
      projectId: 'p1',
      focused: () => true
    }
    registerCodeNavSite(() => site)
    expect(describeProject('p1')!.dots).toEqual([{ kind: 'off', n: null }])
  })

  it('title 带口径声明 —— 少了它,「3」就会被读成整个项目的账', () => {
    open('src/a.ts')
    expect(describeProject('p1')!.title).toContain(DIAG_SCOPE_NOTE)
  })
})
