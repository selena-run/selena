// `selena-state.json` 的读写与 coerce。
//
// 为什么这份此前是**零测试**、而它又是最该测的之一(设计文档 P2-1):
// `coerce()` 是全应用唯一的数据迁移点 —— 每一次读盘、每一次渲染层保存都要过它。判错的后果不是
// 报错,是**静默降级成默认值**:用户所有对话、快捷键、壁纸、通知一起消失,而界面看上去只是
// "首次启动"。这类失效没有任何声音,只有测试能防。
//
// 走**公开入口**(loadState / saveState)而不是导出 coerce 去直接测:要验的是"从盘上那份
// 字节到内存里那个对象"这条完整的路,readJson 的降级、pending 缓存都在这条路上。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { tmpdir } from 'os'
import { STORE_VERSION, type PersistedTab } from '../shared/store'

let userData = ''
vi.mock('electron', () => ({ app: { getPath: () => userData } }))

const statePath = (): string => join(userData, 'selena-state.json')

/** 每个用例一份干净的 userData + 一份重新求值的模块(模块级 `pending` 缓存要清掉)。 */
async function fresh(): Promise<typeof import('./store')> {
  vi.resetModules()
  return await import('./store')
}

beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), 'selena-store-'))
})
afterEach(async () => {
  // 先把本用例还在去抖/在途的写刷掉:writer 的路径是**写的那一刻**才取 userData,不刷的话它会在
  // 下一个用例里落进下一个用例的目录,把人家的断言搅掉(异步写之后这个窗口更宽了)。
  ;(await import('./store-file')).flushAllStores()
  rmSync(userData, { recursive: true, force: true })
})

describe('loadState — 降级绝不能静默吃掉用户数据', () => {
  it('没有文件 = 首次启动:给默认值,且不留 .corrupt', async () => {
    const { loadState } = await fresh()
    const s = loadState()
    expect(s.version).toBe(STORE_VERSION)
    expect(s.tabs).toEqual([])
    expect(existsSync(`${statePath()}.corrupt`)).toBe(false)
  })

  it('**文件坏了 ≠ 没有文件**:降级的同时把原文件另存为 .corrupt(能捞回来)', async () => {
    writeFileSync(statePath(), '{"tabs":[{"id":"t1"  ← 这里被截断了')
    const { loadState } = await fresh()
    const s = loadState()
    expect(s.tabs).toEqual([]) // 仍然降级,不崩
    // 这一条是重点:此前这份被截断的文件会被安静地丢掉,连"发生过"都查不到
    expect(readFileSync(`${statePath()}.corrupt`, 'utf8')).toContain('← 这里被截断了')
  })

  it('顶层不是对象(null / 数组 / 字符串)一律给默认值', async () => {
    for (const junk of ['null', '[]', '"hello"', '42']) {
      rmSync(`${statePath()}.corrupt`, { force: true })
      writeFileSync(statePath(), junk)
      const { loadState } = await fresh()
      expect(loadState().tabs).toEqual([])
    }
  })
})

describe('coerce — 逐字段兜底(经 loadState)', () => {
  const write = (o: unknown): void => writeFileSync(statePath(), JSON.stringify(o))

  it('丢弃没有 id 的 tab,保留有 id 的', async () => {
    write({ tabs: [{ id: 'a' }, { title: '没有 id' }, { id: '' }, 42, null, { id: 'b' }] })
    const { loadState } = await fresh()
    expect(loadState().tabs.map((t) => t.id)).toEqual(['a', 'b'])
  })

  it('非法的 effort / mode / theme 落回默认值,不是原样透传', async () => {
    write({ tabs: [{ id: 'a', effort: '超高', mode: '随便' }], theme: 'neon' })
    const { loadState } = await fresh()
    const s = loadState()
    expect(s.tabs[0].effort).toBe('high')
    expect(s.tabs[0].mode).toBe('edit')
    expect(s.theme).toBe('auto')
  })

  // 删掉一个持久化字段之后,每台用过的机器的存档里都还躺着它。它必须:① 不让 loadState 走降级
  // (.corrupt 都不该出现 —— 那条路会把整份 tabs 丢掉);② 别的字段照常读;③ 存一次盘就从文件里消失。
  it('存档里有不认识的顶层字段:读得进来、不触发降级,存一次盘就从文件里消失', async () => {
    write({ tabs: [{ id: 'a' }], retiredField: 'x', theme: 'dark' })
    const { loadState, saveState } = await fresh()
    const s = loadState()
    expect(s.tabs.map((t) => t.id)).toEqual(['a'])
    expect(s.theme).toBe('dark')
    expect(s).not.toHaveProperty('retiredField')
    expect(existsSync(`${statePath()}.corrupt`)).toBe(false)
    saveState({ ...s, retiredField: 'y' }) // 渲染层哪怕还带着它回来,也进不了盘
    const { flushAllStores } = await import('./store-file')
    flushAllStores()
    const onDisk = JSON.parse(readFileSync(statePath(), 'utf8'))
    expect(onDisk).not.toHaveProperty('retiredField')
    expect(onDisk.tabs[0].id).toBe('a')
  })

  it('activeTabId 指向不存在的 tab 时落回第一个 tab —— 否则界面会停在一个空壳上', async () => {
    write({ tabs: [{ id: 'a' }, { id: 'b' }], activeTabId: '早就关掉的那个' })
    const { loadState } = await fresh()
    expect(loadState().activeTabId).toBe('a')
  })

  it('一个 tab 都没有时 activeTabId 是 null', async () => {
    write({ tabs: [], activeTabId: 'x' })
    const { loadState } = await fresh()
    expect(loadState().activeTabId).toBeNull()
  })

  it('backgroundImageId 必须长得像内容 id —— 挡住路径穿越', async () => {
    write({ backgroundImageId: '../../../../etc/passwd' })
    const { loadState } = await fresh()
    expect(loadState().backgroundImageId).toBe('')
  })

  it('backgroundTransparency 夹到 0-100 并取整;非数字给默认值 50', async () => {
    for (const [input, want] of [
      [-20, 0],
      [999, 100],
      [37.6, 38],
      ['半透明', 50],
      [NaN, 50]
    ] as Array<[unknown, number]>) {
      write({ backgroundTransparency: input })
      const { loadState } = await fresh()
      expect(loadState().backgroundTransparency).toBe(want)
    }
  })

  it('notifications 封顶 100 条,且丢掉缺 id/title 的', async () => {
    write({
      notifications: [
        ...Array.from({ length: 150 }, (_, i) => ({ id: `n${i}`, title: `第 ${i} 条` })),
        { body: '没有 id 和 title' }
      ]
    })
    const { loadState } = await fresh()
    const n = loadState().notifications
    expect(n.length).toBeLessThanOrEqual(100)
    expect(n.every((x) => x.id && x.title)).toBe(true)
  })

  it('notifications 的 level/count/src 一起读回来 —— 少了 level,重启后角标永远是 0', async () => {
    write({
      notifications: [
        { id: 'a', title: '飞书没读到', level: 'warn', src: 'lark:c1:m1', count: 3 },
        { id: 'b', title: '任务完成', level: 'info' },
        { id: 'c', title: '不认识的等级', level: '很急', src: 42, count: 1 }
      ]
    })
    const { loadState } = await fresh()
    const [a, b, c] = loadState().notifications
    expect(a).toMatchObject({ level: 'warn', src: 'lark:c1:m1', count: 3 })
    expect(b!.level).toBe('info')
    // 认不出来的一律省掉字段(渲染层按 'info' 算),而不是塞个假值进去。
    expect(c!.level).toBeUndefined()
    expect(c!.src).toBeUndefined()
    expect(c!.count).toBeUndefined()
  })

  it('tab 上的 log 不再是 state 的字段:读进来就不带(聊天记录在 tab-cold/,见 tab-cold.ts)', async () => {
    write({ tabs: [{ id: 'a', log: [] }, { id: 'b', log: '不是数组' }] })
    const { loadState } = await fresh()
    for (const t of loadState().tabs) expect('log' in t).toBe(false)
  })

  it('version 永远写成当前值(读进来的旧版本号不会被带出去)', async () => {
    write({ version: -7, tabs: [] })
    const { loadState } = await fresh()
    expect(loadState().version).toBe(STORE_VERSION)
  })
})

// ── tab 一级的白名单(2026-11-07,optimization-review-2026-11-06 B17)──────────────────────
//
// 顶层字段有上面那组「不透明字段」守着,**tab 内部**的字段此前没人守:`coerce()` 里 `tabs.push`
// 那个字面量同样是白名单,10-18 给 PersistedTab 加 `createdAt`(24596a06)时漏了它,于是每次
// saveState 都把它静默丢掉 —— `listChats` 的「没有会话文件就退回 createdAt」从来没生效过,
// 手机端新建、还没发过话的对话照样排到列表最后。那次的用例 mock 了 `./store` 直接喂 state,
// 绕开的恰好就是这一层。
//
// ⚠️ 夹具是 `Required<PersistedTab>`:以后再往 PersistedTab 上加可选字段,这里**编译就过不去**,
//    逼着把它填进来 —— 填进来之后下面的往返断言就会替 coerce 把关。别把类型改松。
describe('coerce — tab 上的每一个落盘字段都活过存盘往返', () => {
  const write = (o: unknown): void => writeFileSync(statePath(), JSON.stringify(o))
  const full: Required<PersistedTab> = {
    id: 'tab-7',
    title: '查一下构建为什么慢',
    model: 'claude-opus-4-1',
    effort: 'xhigh',
    mode: 'plan',
    projectId: 'p-dune',
    sessionId: 'sess-1',
    createdAt: '2026-11-07T08:00:00.000Z',
    acctId: 'acct-2',
    runtime: 'codex',
    layer: { mcp: { lark: false }, perm: { allow: ['Bash(git status)'], deny: [] } },
    fast: true,
    tint: 3
  }

  it('saveState 之后立刻读(pending 那一份)—— 一个字段都不少', async () => {
    const { saveState, loadState } = await fresh()
    saveState({ tabs: [full] })
    // pending 也是 coerce 过的:手机端 listChats 在同一个进程里读到的就是它,不用等重启。
    expect(loadState().tabs[0]).toEqual(full)
  })

  it('★ 真落盘 → 新进程读回来(重启那条路)—— 一个字段都不少', async () => {
    const first = await fresh()
    const { flushAllStores } = await import('./store-file')
    first.saveState({ tabs: [full] })
    flushAllStores()
    expect(JSON.parse(readFileSync(statePath(), 'utf8')).tabs[0].createdAt).toBe(full.createdAt)
    const { loadState } = await fresh()
    expect(loadState().tabs[0]).toEqual(full)
  })

  it('createdAt 缺席 / 不是时间 ⇒ 字段缺席(老存档 = 不知道,不补造一个"刚刚")', async () => {
    write({ tabs: [{ id: 'old' }, { id: 'junk', createdAt: '昨天' }, { id: 'num', createdAt: 1_700_000_000_000 }] })
    const { loadState } = await fresh()
    for (const t of loadState().tabs) expect('createdAt' in t).toBe(false)
  })

  it('tint 不是非负整数 ⇒ 字段缺席(渲染层读回时按缺席重分);0 是合法值不能被当成假值丢掉', async () => {
    write({ tabs: [{ id: 's', tint: '2' }, { id: 'neg', tint: -1 }, { id: 'frac', tint: 1.5 }, { id: 'zero', tint: 0 }] })
    const { loadState } = await fresh()
    const tabs = loadState().tabs
    for (const t of tabs.slice(0, 3)) expect('tint' in t).toBe(false)
    expect(tabs[3].tint).toBe(0)
  })
})

// ── 渲染层自己拥有的那几块(coerce 只看顶层形状,逐条兜底在渲染层)───────────────
//
// `coerce()` 是**白名单**:它照着字段一个个搭出一个新对象。于是"忘了写某一行"的后果不是
// 报错,而是那个字段**在每次保存时被静默丢掉** —— 界面上一切正常(内存里的 state 是对的),
// 只有重启之后才看得出来"我上次用过的东西怎么都没了",而那时已经查不到是谁吃的了。
//
// 这一组盯的就是这个坏法。它们和 tabs 的 `log` 是同一类东西:形状由渲染层定义、逐条 coerce
// 也住在渲染层(coerceRecentCommands / coerceMacros / coerceHistories / coerceRecentFiles),
// 主进程这边只认顶层是数组还是对象。⚠️ 以后再往 PersistedState 上加这类字段,记得在这儿加一条。
describe('coerce — 不透明字段必须原样带过(漏一个就是静默丢用户数据)', () => {
  const write = (o: unknown): void => writeFileSync(statePath(), JSON.stringify(o))

  it('recentCommands / recentSlash / macros / minibufferHistory / recentFiles / bookmarks / closedPanels 一起活过 saveState → loadState', async () => {
    const { saveState, loadState } = await fresh()
    saveState({
      tabs: [{ id: 't1' }],
      recentCommands: ['helm-mini', 'magit-status'],
      recentSlash: ['compact', 'code-review'],
      slashUseCount: { compact: 9, 'code-review': 2 },
      macros: [{ name: '两下下一个源', steps: ['helm-next-source', 'helm-next-source'] }],
      minibufferHistory: { 'ag:pA': ['rankMatches', 'frecency'] },
      recentFiles: {
        opened: { pA: [{ path: 'src/App.tsx', at: 1_700_000_000_000 }] },
        written: { pA: [{ path: 'docs/plan.md', at: 1_700_000_001_000 }] }
      },
      bookmarks: { pA: [{ name: 'a.ts:3', kind: 'code', path: 'a.ts', line: 3, text: 'x' }] },
      closedPanels: { pA: ['plugin:com.a/main'] }
    })
    const s = loadState()
    expect(s.closedPanels).toEqual({ pA: ['plugin:com.a/main'] })
    expect(s.bookmarks).toEqual({ pA: [{ name: 'a.ts:3', kind: 'code', path: 'a.ts', line: 3, text: 'x' }] })
    expect(s.recentCommands).toEqual(['helm-mini', 'magit-status'])
    expect(s.recentSlash).toEqual(['compact', 'code-review'])
    expect(s.slashUseCount).toEqual({ compact: 9, 'code-review': 2 })
    expect(s.macros).toHaveLength(1)
    expect(s.minibufferHistory).toEqual({ 'ag:pA': ['rankMatches', 'frecency'] })
    expect(s.recentFiles).toEqual({
      opened: { pA: [{ path: 'src/App.tsx', at: 1_700_000_000_000 }] },
      written: { pA: [{ path: 'docs/plan.md', at: 1_700_000_001_000 }] }
    })
  })

  it('顶层形状不对的丢掉(别把一个字符串当历史环递给渲染层)', async () => {
    write({
      tabs: [],
      recentCommands: '不是数组',
      recentSlash: { 0: 'compact' },
      // 次数表反过来:它**是**对象,所以这里放个数组试它认不认得出来。
      slashUseCount: ['compact'],
      macros: { 0: '不是数组' },
      minibufferHistory: ['不是对象'],
      recentFiles: '不是对象',
      bookmarks: ['不是对象'],
      closedPanels: ['plugin:com.a/main']
    })
    const { loadState } = await fresh()
    const s = loadState()
    expect(s.recentCommands).toBeUndefined()
    expect(s.recentSlash).toBeUndefined()
    expect(s.slashUseCount).toBeUndefined()
    expect(s.macros).toBeUndefined()
    expect(s.minibufferHistory).toBeUndefined()
    expect(s.recentFiles).toBeUndefined()
    expect(s.bookmarks).toBeUndefined()
    expect(s.closedPanels).toBeUndefined()
  })

  it('★ 次数表里非正整数的值丢掉(手改存档 / 老版本写坏)', async () => {
    write({ tabs: [], slashUseCount: { compact: 3, bad: -1, frac: 1.5, zero: 0, str: '7' } })
    const { loadState } = await fresh()
    // 丢的是**那几个值**,不是整张表 —— 一条坏值不该把攒了几个月的计数全带走。
    expect(loadState().slashUseCount).toEqual({ compact: 3 })
  })

  it('压根没存过这几个字段时不凭空造出空壳(缺字段 = 老存档,渲染层各有各的默认)', async () => {
    write({ tabs: [] })
    const { loadState } = await fresh()
    const s = loadState()
    expect('recentCommands' in s).toBe(false)
    expect('recentSlash' in s).toBe(false)
    expect('slashUseCount' in s).toBe(false)
    expect('recentFiles' in s).toBe(false)
    expect('bookmarks' in s).toBe(false)
    expect('closedPanels' in s).toBe(false)
  })

  it('★ 真落到盘上,不只是活在 pending 缓存里', async () => {
    const { saveState } = await fresh()
    const { flushAllStores } = await import('./store-file')
    saveState({ tabs: [], recentFiles: { opened: { pA: [{ path: 'a.ts', at: 7 }] }, written: {} } })
    flushAllStores()
    const onDisk = JSON.parse(readFileSync(statePath(), 'utf8'))
    expect(onDisk.recentFiles.opened.pA[0].path).toBe('a.ts')
  })
})

describe('saveState — 落盘与 read-after-write', () => {
  it('保存后立刻读得到(不用等 250ms 去抖)', async () => {
    const { saveState, loadState } = await fresh()
    saveState({ tabs: [{ id: 'z' }], theme: 'dark' })
    expect(loadState().tabs.map((t) => t.id)).toEqual(['z']) // pending 缓存
    expect(loadState().theme).toBe('dark')
  })

  it('保存的是 coerce **之后**的值 —— 垃圾进不了盘', async () => {
    const { saveState, loadState } = await fresh()
    saveState({ tabs: [{ id: 'z', effort: '瞎写' }], theme: '霓虹' })
    expect(loadState().tabs[0].effort).toBe('high')
    expect(loadState().theme).toBe('auto')
  })

  it('去抖窗口过后真的落到盘上,而且是完整的 JSON', async () => {
    const { saveState } = await fresh()
    saveState({ tabs: [{ id: 'disk' }] })
    await new Promise((r) => setTimeout(r, 400))
    const onDisk = JSON.parse(readFileSync(statePath(), 'utf8'))
    expect(onDisk.tabs[0].id).toBe('disk')
    expect(onDisk.version).toBe(STORE_VERSION)
  })

  it('**Cmd+Q 不丢最后 250ms**:flushAllStores 立刻把待写内容刷下去', async () => {
    const { saveState } = await fresh()
    const { flushAllStores } = await import('./store-file')
    saveState({ tabs: [{ id: 'quit-now' }] })
    expect(existsSync(statePath())).toBe(false) // 还在去抖窗口里
    flushAllStores() // ← app.on('before-quit') 里的那一下
    expect(JSON.parse(readFileSync(statePath(), 'utf8')).tabs[0].id).toBe('quit-now')
  })

  it('落盘不留 .tmp 残留(原子写)', async () => {
    const { saveState } = await fresh()
    const { flushAllStores } = await import('./store-file')
    saveState({ tabs: [{ id: 'a' }] })
    flushAllStores()
    // ⚠️ 别写死 `${statePath()}.tmp`:中转文件的名字带进程号(双实例互不打架,见 tmpPathFor),
    // 写死的那个路径**永远**不存在 —— 断言会绿,但它什么都没在守。扫整个目录才作数。
    expect(readdirSync(dirname(statePath())).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })
})

describe('effectiveKeybindings — 改绑即时生效', () => {
  it('未覆盖的动作用默认值,覆盖过的用用户的', async () => {
    const { saveState, effectiveKeybindings } = await fresh()
    const before = effectiveKeybindings()
    saveState({ keybindings: { 'new-tab': 'meta+shift+n' } })
    const after = effectiveKeybindings()
    expect(after['new-tab']).toBe('meta+shift+n')
    expect(after['close-tab']).toBe(before['close-tab']) // 没覆盖的没变
  })

  it('非法签名被丢弃(不会把一个永远匹配不上的绑定落盘)', async () => {
    const { saveState, effectiveKeybindings } = await fresh()
    const before = effectiveKeybindings()
    saveState({ keybindings: { 'new-tab': '这不是一个按键签名' } })
    expect(effectiveKeybindings()['new-tab']).toBe(before['new-tab'])
  })

  it('★ 清空的直接键存得住(空串 = 不绑),重启之后默认键不会自己长回来', async () => {
    const { saveState } = await fresh()
    saveState({ keybindings: { 'close-tab': '' } })
    ;(await import('./store-file')).flushAllStores()
    const { effectiveKeybindings } = await fresh()
    expect(effectiveKeybindings()['close-tab']).toBe('')
  })

  it('★ 前缀键和「取消」清不空:没有它们就进不去 / 退不出来', async () => {
    const { saveState, effectiveKeybindings } = await fresh()
    const before = effectiveKeybindings()
    saveState({ keybindings: { leader: '', cancel: '' } })
    const after = effectiveKeybindings()
    expect([after['leader'], after['cancel']]).toEqual([before['leader'], before['cancel']])
  })

  // ⌘P **2026-08-17 起谁都不占** —— 「快速打开文件」搬去了 `⌥M p f`(用户拍板,
  // 见 shared/leader.ts 的 DEFAULT_LEADER_KEYS),这一记刻意空着。
  //
  // 这条测因此从「谁拿着 mod+p」翻转成「**没人**拿着 mod+p」。翻转而不是删掉:空出来的
  // 键是最容易被下一个人顺手捡走的,而那正是这条测要拦的事 —— 用户的手指还记得 ⌘P,
  // 按下去开出一块他没想要的面板,比按下去没反应更糟。
  //
  // 右侧面板一度是「默认不绑键」(2026-08-04 把 ⌘P 让给快速打开时腾出来的),现在归到
  // 面板那一族里拿 ⌘⌥R —— 键位互不重叠这件事由 shared/panels.test.ts 整表验,这里只验它
  // 确实**不是** mod+p、且仍然改得动。
  it('★ ⌘P 空着:没有任何动作默认占它;快速打开也不再有直接键', async () => {
    const { saveState, effectiveKeybindings } = await fresh()
    const kb = effectiveKeybindings()
    const mod = process.platform === 'darwin' ? 'meta' : 'ctrl'
    expect(kb['quick-open']).toBe('')
    for (const [action, sig] of Object.entries(kb)) {
      expect(sig, `${action} 把空出来的 ⌘P 捡走了 —— 先去读 store.ts 里 quick-open 那段`).not.toBe(
        `${mod}+p`
      )
    }
    saveState({ keybindings: { 'toggle-preview': `${mod}+shift+p` } })
    expect(effectiveKeybindings()['toggle-preview']).toBe(`${mod}+shift+p`)
  })
})

// ── state 和聊天记录分家(2026-12-15,切 tab 卡顿)────────────────────────────────────────
//
// selena-state.json 只剩元数据,log 一个 tab 一份放 tab-cold/。这里守 state 这一侧的三件事:
// 渲染层多塞的 log 键不会混进盘上那份;盘上还是旧格式(log 内联)时认得出来(index.ts 据此拒绝
// 启动,让用户先跑迁移脚本);写成功之后把"这一版里有哪些 tab"交给冷底稿 GC。
describe('state 不再带 log', () => {
  const log1 = [{ id: 1, kind: 'user', text: '第一句' }]
  const write = (o: unknown): void => writeFileSync(statePath(), JSON.stringify(o))

  it('saveState 带进来的 log 键被剥掉;去抖后的异步写是紧凑 JSON、不留中转文件', async () => {
    const { saveState } = await fresh()
    saveState({ tabs: [{ id: 'a', title: 'a', log: log1 }], activeTabId: 'a' })
    await new Promise((r) => setTimeout(r, 600))
    const text = readFileSync(statePath(), 'utf8')
    expect(text).not.toMatch(/\n\s/)
    expect(text).not.toContain('第一句')
    const onDisk = JSON.parse(text)
    expect(onDisk.activeTabId).toBe('a')
    expect('log' in onDisk.tabs[0]).toBe(false)
    expect(readdirSync(dirname(statePath())).filter((f) => f.includes('.tmp'))).toEqual([])
  })

  it('stateHasInlineLogs:只有非空数组算旧格式;空数组 / 缺席 / 不是数组 都不算', async () => {
    const cases: [unknown, boolean][] = [
      [{ tabs: [{ id: 'a', log: log1 }] }, true],
      [{ tabs: [{ id: 'a' }, { id: 'b', log: log1 }] }, true],
      [{ tabs: [{ id: 'a', log: [] }] }, false],
      [{ tabs: [{ id: 'a' }] }, false],
      [{ tabs: [{ id: 'a', log: '一段字' }] }, false],
      [{ tabs: 'x' }, false]
    ]
    for (const [raw, want] of cases) {
      write(raw)
      const { stateHasInlineLogs } = await fresh()
      expect(stateHasInlineLogs(), JSON.stringify(raw)).toBe(want)
    }
  })

  it('没有文件 / 文件坏了 ⇒ 不算旧格式(那是首次启动或 .corrupt 的事,不该挡启动)', async () => {
    expect((await fresh()).stateHasInlineLogs()).toBe(false)
    writeFileSync(statePath(), '{"tabs":[{"id":"a","log":[{"x"')
    expect((await fresh()).stateHasInlineLogs()).toBe(false)
  })

  it('onStateWritten:写成功之后回调,带的是**这次写下去的**那份 state 的 tab id', async () => {
    const { saveState, onStateWritten } = await fresh()
    const seen: string[][] = []
    onStateWritten((ids) => seen.push([...ids]))
    saveState({ tabs: [{ id: 'a' }, { id: 'b' }] })
    await new Promise((r) => setTimeout(r, 600))
    expect(seen).toEqual([['a', 'b']])
    saveState({ tabs: [{ id: 'b' }] })
    ;(await import('./store-file')).flushAllStores()
    expect(seen.at(-1)).toEqual(['b'])
  })
})

describe('skinId — 存的和用的分开(skin-plugin 方案 §5.1)', () => {
  // 插件皮停用 / 卸载 / 没过加载闸时,目录里没有它;存档必须原样留着,插件装回来才能自动恢复。
  // 原来这里按一张写死的 id 表收,不认识就改写成 selena —— 那会把用户的选择永久冲掉。
  it('目录里没有、但形状合法的 id 原样保留', async () => {
    writeFileSync(statePath(), JSON.stringify({ version: STORE_VERSION, skinId: 'some-plugin-skin' }))
    const { loadState } = await fresh()
    expect(loadState().skinId).toBe('some-plugin-skin')
  })

  it('内置皮照旧', async () => {
    writeFileSync(statePath(), JSON.stringify({ version: STORE_VERSION, skinId: 'selena' }))
    const { loadState } = await fresh()
    expect(loadState().skinId).toBe('selena')
  })

  it('形状不对的才算脏值,落回 selena', async () => {
    for (const junk of [42, null, '', 'Mint', 'has space', '-lead', '../x', 'a'.repeat(41)]) {
      writeFileSync(statePath(), JSON.stringify({ version: STORE_VERSION, skinId: junk }))
      const { loadState } = await fresh()
      expect(loadState().skinId, JSON.stringify(junk)).toBe('selena')
    }
  })
})
