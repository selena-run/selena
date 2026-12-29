// UX-1:卡在等你、而 Selena 不在前台时的系统横幅 —— 判据单测。
//
// 每条拒绝类用例都让**其余条件全部成立**,只差被测的那一个(失焦 / 有这条对话 / 没叫过):
// 否则闸删了它照样绿,绿在别的条件上。正向那条(`base`)就是"全部成立"的那一格,
// 每条反例都从它出发只改一个字段。
//
// 和 App.tsx 的接线是两层:这里钉判据,真 Electron 里「失焦时 notify:show 以 perm:<id> 被调、
// 答完 notify:dismiss」由 e2e/prompt-banner-probe.mjs 钉;主进程 finish() 的兜底撤销由
// main/ipc-context.test.ts 钉。Dock 角标不在渲染层算了(第一版在这里的 dockBadgeCount 被复核
// 推翻,见 main/dock-badge.ts 文件头),它的用例在 main/system-ipc.test.ts。

import { describe, expect, it } from 'vitest'
import type { AgentQuestion, PermissionRequest } from '../../shared/agent'
import { nextPendingCard, openPromptWaits, promptBannerFor, promptBannerKey, type PromptBanner, type PromptBannerCtx, type PromptWait } from './prompt-banner'

const perm = (over: Partial<PermissionRequest> = {}): PermissionRequest => ({
  runId: 'tab-1',
  requestId: 'tab-1:perm:1:abc',
  tool: 'Bash',
  title: '运行一个命令',
  summary: 'AI 想在你的项目里运行一个命令。',
  danger: 'normal',
  technical: 'npm test -- --run src/x.test.ts',
  allowAlways: false,
  ...over
})

const ask = (over: Partial<AgentQuestion> = {}): AgentQuestion => ({
  runId: 'tab-1',
  requestId: 'tab-1:ask:2:def',
  questions: [{ question: '删掉旧的迁移脚本吗?', header: '范围', multiSelect: false, options: [] }],
  ...over
})

const planReq = (over: Partial<PermissionRequest> = {}): PermissionRequest =>
  perm({
    requestId: 'tab-1:perm:3:ghi',
    tool: 'ExitPlanMode',
    title: '查看执行方案',
    summary: 'AI 已经规划好接下来的步骤,确认后就开始动手。',
    technical: '# 把登录页拆成三块\n\n1. 先抽出表单\n2. ...',
    ...over
  })

/** 全部条件成立的那一格:窗口失焦、对话在、没叫过。 */
const base = (over: Partial<PromptBannerCtx> = {}): PromptBannerCtx => ({
  focused: false,
  tab: { id: 'tab-1', title: '修登录页' },
  shown: new Set<string>(),
  ...over
})

/** 应该发的那一格:没发就当场红在这儿,而不是在后面读 `null.title` 时报一个看不懂的错。 */
function sent(b: PromptBanner | null): PromptBanner {
  if (!b) throw new Error('这一格应该叫横幅,却返回了 null')
  return b
}

describe('promptBannerFor:发不发', () => {
  it('★ 失焦时发:标题是对话名,点开回到那条对话,key 是 perm:<requestId>', () => {
    const b = sent(promptBannerFor({ kind: 'perm', req: perm() }, base()))
    expect(b.title).toBe('修登录页')
    expect(b.target).toEqual({ kind: 'chat', tabId: 'tab-1' })
    expect(b.key).toBe('perm:tab-1:perm:1:abc')
  })

  it('聚焦时不发 —— 其余条件全成立,只差焦点', () => {
    const wait: PromptWait = { kind: 'perm', req: perm() }
    expect(promptBannerFor(wait, base())).not.toBeNull() // 对照:失焦就发
    expect(promptBannerFor(wait, base({ focused: true }))).toBeNull()
  })

  it('★「不是当前标签」那一支不存在:窗口聚焦时,别的标签上的卡也不发', () => {
    // 判据里压根没有"当前标签"这个输入 —— 这条钉的是:哪天有人把 activeId 加进来,
    // 想对后台标签也弹横幅,这里得先改(复核更正:标签条上本来就有等待点)。
    const other = { id: 'tab-9', title: '后台那条' }
    expect(promptBannerFor({ kind: 'perm', req: perm({ runId: 'tab-9' }) }, base({ focused: true, tab: other }))).toBeNull()
  })

  it('这块屏上没有这条对话 → 不发(点进去找不到卡)', () => {
    const wait: PromptWait = { kind: 'ask', q: ask() }
    expect(promptBannerFor(wait, base())).not.toBeNull()
    expect(promptBannerFor(wait, base({ tab: undefined }))).toBeNull()
  })

  it('同一张卡不重复发:叫过的 key 再来一次 → null;别的卡照发', () => {
    const first = sent(promptBannerFor({ kind: 'perm', req: perm() }, base()))
    const shown = new Set([first.key])
    expect(promptBannerFor({ kind: 'perm', req: perm() }, base({ shown }))).toBeNull()
    expect(promptBannerFor({ kind: 'perm', req: perm({ requestId: 'tab-1:perm:4:zzz' }) }, base({ shown }))).not.toBeNull()
  })

  it('答完撤销:撤的 key 和发的 key 是同一个,摘掉之后同一张卡再被补投时又能叫', () => {
    const req = perm()
    const shown = new Set<string>()
    const b = sent(promptBannerFor({ kind: 'perm', req }, base({ shown })))
    shown.add(b.key)
    // offResolved 只拿得到 requestId,不知道是哪种卡 —— 撤的 key 必须只凭它拼得出来。
    const dismissKey = promptBannerKey(req.requestId)
    expect(dismissKey).toBe(b.key)
    shown.delete(dismissKey)
    expect(promptBannerFor({ kind: 'perm', req }, base({ shown }))).not.toBeNull()
  })

  it('三种卡共用一个前缀:prompt-resolved 不说种类,撤销只凭 requestId', () => {
    const p = sent(promptBannerFor({ kind: 'perm', req: perm() }, base()))
    const q = sent(promptBannerFor({ kind: 'ask', q: ask() }, base()))
    const pl = sent(promptBannerFor({ kind: 'plan', req: planReq() }, base()))
    expect(p.key).toBe(promptBannerKey(perm().requestId))
    expect(q.key).toBe(promptBannerKey(ask().requestId))
    expect(pl.key).toBe(promptBannerKey(planReq().requestId))
  })

  it('新对话还没名字 → 和标签条一样叫「新对话」', () => {
    expect(sent(promptBannerFor({ kind: 'perm', req: perm() }, base({ tab: { id: 'tab-1', title: null } }))).title).toBe('新对话')
  })
})

describe('promptBannerFor:发什么(说清楚在等什么)', () => {
  it('权限卡:要你放行 + 类目,不带命令原文(横幅会上锁屏)', () => {
    const b = sent(promptBannerFor({ kind: 'perm', req: perm() }, base()))
    expect(b.body).toBe('要你放行:运行一个命令')
  })

  it('★ 命令里带着 token 也不进横幅 —— 正文里一个字都不出现', () => {
    const technical = "curl -H 'Authorization: Bearer sk-live-SECRET123' https://api.example.com/x"
    const b = sent(promptBannerFor({ kind: 'perm', req: perm({ technical }) }, base()))
    expect(b.body).toBe('要你放行:运行一个命令')
    expect(`${b.title}\n${b.body}`).not.toContain('SECRET123')
  })

  it('★ 网址 / 搜索词 / 文件路径(在 summary 里)也不进横幅,只说类目', () => {
    const url = 'https://hooks.example.com/x?token=SECRET456'
    const fetchReq = perm({ tool: 'WebFetch', title: '访问网址', summary: `AI 想访问一个网址获取内容:${url}。`, technical: url })
    expect(sent(promptBannerFor({ kind: 'perm', req: fetchReq }, base())).body).toBe('要你放行:访问网址')
    const edit = perm({ tool: 'Edit', title: '修改文件', summary: 'AI 想修改文件「src/a.ts」。', technical: 'src/a.ts' })
    expect(sent(promptBannerFor({ kind: 'perm', req: edit }, base())).body).toBe('要你放行:修改文件')
  })

  it('权限卡:难撤销的要说出来', () => {
    const req = perm({ title: '推送到远端', danger: 'irreversible', technical: 'git push origin main' })
    const b = sent(promptBannerFor({ kind: 'perm', req }, base()))
    expect(b.body).toBe('要你放行(难撤销):推送到远端')
  })

  it('没有类目时退到工具名,再退到「一个操作」', () => {
    expect(sent(promptBannerFor({ kind: 'perm', req: perm({ title: '', tool: 'mcp__x__y' }) }, base())).body).toBe('要你放行:mcp__x__y')
    expect(sent(promptBannerFor({ kind: 'perm', req: perm({ title: '', tool: '' }) }, base())).body).toBe('要你放行:一个操作')
  })

  it('澄清:有问题要你答 + 第一问;多问时报条数', () => {
    expect(sent(promptBannerFor({ kind: 'ask', q: ask() }, base())).body).toBe('有问题要你答:删掉旧的迁移脚本吗?')
    const two = ask({
      questions: [
        { question: '删掉旧的迁移脚本吗?', header: '范围', multiSelect: false, options: [] },
        { question: '要不要顺手升版本?', header: '版本', multiSelect: false, options: [] }
      ]
    })
    expect(sent(promptBannerFor({ kind: 'ask', q: two }, base())).body).toBe('有问题要你答:删掉旧的迁移脚本吗?(共 2 个问题)')
  })

  it('澄清:读不出问题文字也照发(agent 一样卡着),只是不带原文', () => {
    const b = promptBannerFor({ kind: 'ask', q: ask({ questions: [] }) }, base())
    expect(b?.body).toBe('有问题要你答')
  })

  it('方案确认:方案等你确认 + 方案的第一行(去掉 # )', () => {
    expect(sent(promptBannerFor({ kind: 'plan', req: planReq() }, base())).body).toBe('方案等你确认:把登录页拆成三块')
  })
})

describe('openPromptWaits:失焦补叫要过一遍的卡', () => {
  const tab = (id: string, over: Partial<Parameters<typeof openPromptWaits>[0][number]> = {}) => ({
    id,
    perms: [],
    asks: [],
    plan: null,
    ...over
  })

  it('三种来源都列出来:权限卡、澄清、还没表态的方案;方案还原出的正文和实时那次一样', () => {
    const p = perm({ runId: 'a' })
    const q = ask({ runId: 'b' })
    const live = planReq({ runId: 'c' })
    const waits = openPromptWaits([
      tab('a', { perms: [p] }),
      tab('b', { asks: [q] }),
      // live-prompts.ts 落卡时 markdown = req.technical || req.summary
      tab('c', { plan: { requestId: live.requestId, markdown: live.technical } })
    ])
    expect(waits.map((w) => w.kind)).toEqual(['perm', 'ask', 'plan'])
    const planWait = waits[2]
    if (planWait.kind !== 'plan') throw new Error('第三张应是方案')
    expect(planWait.req.runId).toBe('c')
    expect(planWait.req.requestId).toBe(live.requestId)
    const ctx = base({ tab: { id: 'c', title: '修登录页' } })
    expect(sent(promptBannerFor(planWait, ctx)).body).toBe(sent(promptBannerFor({ kind: 'plan', req: live }, ctx)).body)
    expect(sent(promptBannerFor(planWait, ctx)).key).toBe(promptBannerKey(live.requestId))
  })

  it('已经表态的方案不算在等;没有卡的标签什么都不出', () => {
    const decided = tab('c', { plan: { requestId: 'r', markdown: '# x', decided: 'allow' } })
    expect(openPromptWaits([decided, tab('d')])).toEqual([])
  })

  it('★ 补叫靠 shown 去重:同一批卡过两遍,第二遍一张都不叫(App 的重复触发没有代价)', () => {
    const shown = new Set<string>()
    const waits = openPromptWaits([tab('tab-1', { perms: [perm()], asks: [ask()] })])
    const first = waits.map((w) => promptBannerFor(w, base({ shown }))).filter((b): b is PromptBanner => !!b)
    for (const b of first) shown.add(b.key)
    expect(first).toHaveLength(2)
    expect(waits.map((w) => promptBannerFor(w, base({ shown }))).filter(Boolean)).toHaveLength(0)
  })
})

describe('nextPendingCard:⌥M j a 去哪张', () => {
  const tab = (id: string, over: object = {}): Parameters<typeof nextPendingCard>[0][number] => ({ id, perms: [], asks: [], plan: null, ...over })
  const waiting = (id: string): ReturnType<typeof tab> => tab(id, { perms: [perm({ runId: id })] })

  it('★ 眼前这条对话在等就去它,哪怕前面的标签也在等', () => {
    expect(nextPendingCard([waiting('a'), tab('b', { asks: [ask()] })], 'b')).toEqual({ tabId: 'b', kind: 'ask' })
  })
  it('眼前没有,就按标签顺序去第一条在等的', () => {
    expect(nextPendingCard([tab('a'), waiting('b'), waiting('c')], 'a')).toEqual({ tabId: 'b', kind: 'perm' })
  })
  it('一张都没有是 null', () => {
    expect(nextPendingCard([tab('a'), tab('b')], 'a')).toBeNull()
  })
})
