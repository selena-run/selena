import { describe, expect, it } from 'vitest'
import { coerceVine, DEFAULT_VINE, FIND_SCOPES, findScopeFor, isFindScope, normalizeHanger, VINE_LIMITS } from './store'

describe('coerceVine', () => {
  it('什么都没有时给一份完整的默认', () => {
    expect(coerceVine(undefined)).toEqual(DEFAULT_VINE)
    expect(coerceVine(null)).toEqual(DEFAULT_VINE)
    expect(coerceVine('乱七八糟')).toEqual(DEFAULT_VINE)
  })

  it('逐键补齐 —— 老存档缺哪个补哪个,不是整块丢掉', () => {
    // 这就是升级路径:存档里那份 vine 是上一版写的,少了后来加的键
    const got = coerceVine({ c: 800, whip: 2 })
    expect(got.c).toBe(800)
    expect(got.whip).toBe(2)
    expect(got.leafHz).toBe(DEFAULT_VINE.leafHz)
    expect(Object.keys(got).sort()).toEqual(Object.keys(DEFAULT_VINE).sort())
  })

  it('坏掉的那一个退回默认,不连累其它十个', () => {
    const got = coerceVine({ c: 800, g: NaN, k: '1.5', cv: Infinity })
    expect(got.c).toBe(800)
    expect(got.g).toBe(DEFAULT_VINE.g)
    expect(got.k).toBe(DEFAULT_VINE.k)
    expect(got.cv).toBe(DEFAULT_VINE.cv)
  })

  it('越界的夹住,不是丢掉 —— 手改存档写大了也还能用', () => {
    const got = coerceVine({ c: 99999, k: -5, tip: 100 })
    expect(got.c).toBe(VINE_LIMITS.c[1])
    expect(got.k).toBe(VINE_LIMITS.k[0])
    expect(got.tip).toBe(VINE_LIMITS.tip[1])
  })

  it('每个区间都得把默认值包在里面 —— 不然一读回来就被夹走', () => {
    for (const key of Object.keys(DEFAULT_VINE) as (keyof typeof DEFAULT_VINE)[]) {
      const [lo, hi] = VINE_LIMITS[key]
      expect(DEFAULT_VINE[key], `${key} 的默认值落在区间外`).toBeGreaterThanOrEqual(lo)
      expect(DEFAULT_VINE[key], `${key} 的默认值落在区间外`).toBeLessThanOrEqual(hi)
    }
  })
})

describe('normalizeHanger', () => {
  it('老存档(只有 style/anim)补出完整的一份', () => {
    const got = normalizeHanger({ style: 'v3', anim: 'sway' })
    expect(got.style).toBe('v3')
    expect(got.anim).toBe('sway')
    expect(got.vine).toEqual(DEFAULT_VINE)
  })

  it('什么都没有时全默认', () => {
    expect(normalizeHanger(undefined)).toEqual({ style: 'k1', anim: 'bounce', vine: DEFAULT_VINE })
  })

  it('自己调过的那几个留着', () => {
    const got = normalizeHanger({ style: 'v3', anim: 'bounce', vine: { ...DEFAULT_VINE, whip: 5 } })
    expect(got.vine?.whip).toBe(5)
    expect(got.vine?.c).toBe(DEFAULT_VINE.c)
  })
})

// ── ⌘F:这一记该搜哪一块 ─────────────────────────────────────────────────────────
//
// 这条判据的每一种错法都是**安静的**:搜错了容器不会报错,只是"我在待办里按 ⌘F,弹出来的
// 栏在搜对话"。而且它长在主进程里(main/index.ts 的 fireAction),那个文件一加载就要建窗口、
// 单测 import 不进去 —— 判据抽到 shared 来正是为了能在这儿钉住。
//
// 变异表(2026-09-04 逐条实跑核对):
//   A `if (fromPreview)` 那行删掉        → 「预览优先于层栈」红
//   B tasks 那一支写死 'chat'            → 「层栈里有 tasks 就搜待办」红
//   C 判据换成 layers.at(-1) === 'tasks' → 「helm/minibuffer 叠上来时仍然认 tasks」红
//   D doc 那一支删掉                     → 「层栈里有 doc 就搜那份文档」红(2026-09-14)
describe('findScopeFor', () => {
  it('四档都在 FIND_SCOPES 里(载荷过得了 preload 那道 isFindScope)', () => {
    // preload 侧用 isFindScope 挡住脏载荷 —— 判据给出一个表里没有的值,那记 ⌘F 会被
    // **静默丢掉**(onFindInPageSignal 里 `if (isFindScope(raw))`),表现是"按了没反应"。
    for (const s of [
      findScopeFor(true, ['global']),
      findScopeFor(false, ['global', 'tasks']),
      findScopeFor(false, ['global', 'doc']),
      findScopeFor(false, ['global', 'chat'])
    ]) {
      expect(isFindScope(s), s).toBe(true)
    }
    expect([...FIND_SCOPES].sort()).toEqual(['chat', 'doc', 'preview', 'tasks'])
  })

  /**
   * ★ 右面板那份文档(md 文件预览 / 方案)。**2026-09-14 补的一档,补的是一条真 bug** ——
   * 在这之前这两种标签一个层都不报,判据落到最后那条默认的 `chat`,于是用户在 md 预览上
   * 按 ⌘F,查找框弹在会话面板里。不是竞态、不是焦点抢不到,是这条路当初就没接。
   *
   * ⚠️ 所以这里同时钉住**最后那条默认 `chat` 是会骗人的**这件事:给新面板接 ⌘F 时,
   *    DOM 锚点(layer-report.ts)和这里的判据必须一起加,少一半的表现是"搜到别的面板去了"
   *    而且一行报错都没有。
   */
  it('★ 层栈里有 doc 就搜那份文档', () => {
    expect(findScopeFor(false, ['global', 'doc'])).toBe('doc')
    // 叠上 minibuffer / helm 之后仍然认 —— 同 tasks 那条,判据是 includes 不是"取最内层"。
    expect(findScopeFor(false, ['global', 'doc', 'minibuffer'])).toBe('doc')
  })

  // 预览视图拿着焦点时层栈是**过期的**,可能还停在上一次报的 doc 上 —— fromPreview 仍然赢。
  it('★ fromPreview 压过 doc', () => {
    expect(findScopeFor(true, ['global', 'doc'])).toBe('preview')
  })

  /**
   * ★ 预览**优先于层栈**。焦点在原生预览视图里时,渲染层上报的层栈是**过期的** ——
   * 它停在焦点离开渲染层之前那一格。所以哪怕层栈里写着 tasks,答案也必须是 preview。
   */
  it('★ fromPreview 压过一切', () => {
    expect(findScopeFor(true, ['global'])).toBe('preview')
    expect(findScopeFor(true, ['global', 'tasks'])).toBe('preview')
    expect(findScopeFor(true, ['global', 'chat'])).toBe('preview')
  })

  it('★ 层栈里有 tasks 就搜待办', () => {
    expect(findScopeFor(false, ['global', 'tasks'])).toBe('tasks')
  })

  /**
   * ★ minibuffer / helm 是**叠**上去的(层栈 `[global, tasks, helm]`),不是替换。
   * 判据若写成"取最内层"(`layers.at(-1)`),这两种情况会得到一个压根没登记这条命令的层,
   * 而 canFire 那头是按**交集**放行的 —— 命令照样触发,只是搜错了地方。
   */
  it('★ helm / minibuffer 叠上来时仍然认 tasks', () => {
    expect(findScopeFor(false, ['global', 'tasks', 'helm'])).toBe('tasks')
    expect(findScopeFor(false, ['global', 'tasks', 'minibuffer'])).toBe('tasks')
  })

  it('其余一律 chat —— composer 也是(输入框不是一块可搜的容器)', () => {
    expect(findScopeFor(false, ['global'])).toBe('chat')
    expect(findScopeFor(false, ['global', 'chat'])).toBe('chat')
    expect(findScopeFor(false, ['global', 'composer'])).toBe('chat')
    // 层栈收不到时的兜底(主进程那个 activeLayers 的初值就是它)
    expect(findScopeFor(false, [])).toBe('chat')
  })
})
