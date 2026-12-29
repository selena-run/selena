/* eslint-disable max-lines -- 设计文档 目前没有把这个文件单独列入拆分计划,超标行数先如实记录,不假装排了期 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { ButlerEvent, Proposal, ProposalDraft } from '../shared/butler'
import { DEFAULT_PROFILE, MAX_AVATAR_LIBRARY } from '../shared/butler'
import type { TaskImport } from '../shared/tasks'

// ─────────────────────────────────────────────────────────────────────────────
// 待裁决(候选待办)的去重与返回契约。
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么值得单测:插件扫描的窗口常常是**重叠**的(每天扫最近 24h,秘书还能随口让她扫 72h),所以
// "同一件事会被扫到很多遍"是常态而不是边角。挡不住就变成待裁决里几十条一样的东西。两道闸:
// ① 待裁决里已有的跳过 ② 近 30 天内已裁决(接受/忽略)过的跳过。
//
// 另外 addProposals 回的是**这次真新增的那几条**(不是条数)—— 送候选的工具要照它逐条报给用户
// 并按 id 接受;只给数字她就得再查一遍待裁决、还分不清哪几条是新的。
//
// butler.ts 落盘 + 广播,所以桩掉 fs/electron;tasks 引擎另有自己的测试,这里只看它收到了什么。

let diskState: unknown = null
const written: string[] = []
// 落盘走 store-file.ts 的原子写(tmp→fsync→rename),所以 fs 桩要**忠实模拟那条路径**而不是
// 只桩 writeFileSync。好处是这条用例顺带把原子性也验了:`written` 只在 rename 那一刻收到内容,
// 半途死掉(open 了但没 rename)在这个模型里同样什么都不会落 —— 正是 P0-2 要的性质。
const fdPath = new Map<number, string>()
const scratch = new Map<string, string>()
let nextFd = 1
vi.mock('fs', () => ({
  mkdirSync: () => undefined,
  openSync: (p: string) => {
    const fd = nextFd++
    fdPath.set(fd, p)
    scratch.set(p, '')
    return fd
  },
  writeSync: (fd: number, data: string) => {
    scratch.set(fdPath.get(fd) ?? '', String(data))
    return String(data).length
  },
  fsyncSync: () => undefined,
  closeSync: () => undefined,
  renameSync: (from: string, _to: string) => {
    // ← 只有走到这里内容才算"在盘上"
    written.push(scratch.get(from) ?? '')
    scratch.delete(from)
  },
  rmSync: () => undefined,
  existsSync: () => false,
  unlinkSync: () => undefined,
  copyFileSync: () => undefined,
  readFileSync: () => {
    if (diskState === null) throw new Error('ENOENT') // 首次启动:没有 sidecar
    return JSON.stringify(diskState)
  }
}))
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/selena-test' },
  BrowserWindow: { getAllWindows: () => [] } // 没有窗口 → 广播是空操作
}))

const imported: TaskImport[][] = []
vi.mock('./tasks', () => ({
  importTasks: (items: TaskImport[]) => {
    imported.push(items)
    return { created: items.length, updated: 0 }
  },
  addTask: (input: unknown) => ({ id: 't-1', ...(input as object) })
}))
vi.mock('./images', () => ({ isImageId: () => true }))

// 桩掉 fanout(而不是只靠 electron.BrowserWindow 返回空数组吃掉调用)—— 这样能拿到每一次
// broadcast 的 `event` 本身,断言它的 `kind`(比如 markJobRan 只广播 'job-ran',不该带着
// 全量 'change' 一起来)。真的 fanout.ts 在没有窗口时本来就是空操作,桩掉它不改变任何行为。
const broadcasts: ButlerEvent[] = []
vi.mock('./fanout', () => ({
  broadcast: (_channel: string, event: ButlerEvent) => {
    broadcasts.push(event)
  }
}))

type Butler = typeof import('./butler')

/** 每个测试一份干净的模块状态(butler.ts 把快照缓存在模块作用域里)。 */
async function fresh(seed?: Record<string, unknown>): Promise<Butler> {
  diskState = seed ?? null
  vi.resetModules()
  return await import('./butler')
}

const DAY = 24 * 3600_000

/** 等那次(250ms 去抖的)落盘真的发生,把盘上内容解析出来 —— 用来验"重启后还在"。 */
async function diskAfterWrite(marker: string): Promise<Record<string, unknown>> {
  let raw = ''
  await vi.waitFor(() => {
    raw = written.filter((w) => w.includes(marker)).at(-1) ?? ''
    expect(raw).not.toBe('')
  })
  return JSON.parse(raw) as Record<string, unknown>
}

beforeEach(() => {
  written.length = 0
  imported.length = 0
  broadcasts.length = 0
})

describe('addProposals — 扫描的写入口', () => {
  it('returns the proposals it actually added, each with an id (scan_feishu reports by id)', async () => {
    const { addProposals } = await fresh()
    const added = addProposals([{ title: '交周报' }, { title: '回复张三', notes: '产品群' }], 'butler-scan')
    expect(added).toHaveLength(2)
    expect(added.every((p) => typeof p.id === 'string' && p.id)).toBe(true)
    expect(added.map((p) => p.title)).toEqual(['交周报', '回复张三'])
    expect(added[1].notes).toBe('产品群')
    expect(added[0].source).toBe('butler-scan')
  })

  it('skips what is already sitting in the inbox — overlapping scan windows are the norm', async () => {
    const { addProposals, getSnapshot } = await fresh()
    addProposals([{ title: '交周报' }], 'butler-scan')
    const second = addProposals([{ title: '交周报' }, { title: '回复张三' }], 'butler-scan')
    expect(second.map((p) => p.title)).toEqual(['回复张三']) // 只回真新增的那条
    expect(getSnapshot().proposals).toHaveLength(2)
  })

  it('dedupes on a normalized title (模型每次的标点/大小写都不一样)', async () => {
    const { addProposals } = await fresh()
    addProposals([{ title: '回复 Zhang 三的排期' }], 'butler-scan')
    for (const t of ['回复 zhang 三的排期', '回复  Zhang  三的排期。', '回复 Zhang 三的排期!'])
      expect(addProposals([{ title: t }], 'butler-scan'), t).toEqual([])
  })

  it('never lets an already-decided item come back for 30 days (accept)', async () => {
    const { addProposals, acceptProposal, getSnapshot } = await fresh()
    const [p] = addProposals([{ title: '交周报' }], 'butler-scan')
    expect(acceptProposal(p.id)).toEqual({ ok: true })
    expect(getSnapshot().proposals).toEqual([]) // 接受后离开待裁决
    expect(addProposals([{ title: '交周报' }], 'butler-scan')).toEqual([]) // 明天再扫也不复现
  })

  it('never lets an already-decided item come back for 30 days (dismiss)', async () => {
    const { addProposals, dismissProposal } = await fresh()
    const [p] = addProposals([{ title: '不用管这个' }], 'butler-scan')
    expect(dismissProposal(p.id)).toEqual({ ok: true })
    // 忽略的记忆最要紧:它没有别的痕迹,漏了就每天冒出来一次同一条,用户得天天点掉。
    expect(addProposals([{ title: '不用管这个' }], 'butler-scan')).toEqual([])
  })

  it('lets it back in once the memory has aged out (TTL is 30 days, not forever)', async () => {
    const stale = { seen: { '交周报': Date.now() - 31 * DAY }, proposals: [] }
    const { addProposals } = await fresh(stale)
    expect(addProposals([{ title: '交周报' }], 'butler-scan')).toHaveLength(1)
  })

  it('drops entries with no usable title instead of creating 「未命名待办」 rows', async () => {
    const { addProposals } = await fresh()
    const bad = [{ title: '' }, { title: '   ' }, {}, null, undefined] as unknown as ProposalDraft[]
    expect(addProposals(bad, 'butler-scan')).toEqual([])
  })

  it('carries notes/时间/标签 through, and drops times it cannot parse', async () => {
    const { addProposals } = await fresh()
    const [p] = addProposals(
      [{ title: '交周报', notes: '周五前', scheduled: '2026-07-30T09:00:00.000Z', deadline: '下周五', tags: ['工作', '工作', ' '] }],
      'butler-scan'
    )
    expect(p.scheduled).toBe('2026-07-30T09:00:00.000Z')
    expect(p.deadline).toBeUndefined() // 「下周五」不是 ISO —— 宁可没有,也别落一个 Invalid Date
    expect(p.tags).toEqual(['工作'])
  })

  it('persists only when something was added (a duplicate-only scan must not rewrite the sidecar)', async () => {
    const { addProposals } = await fresh()
    // 按标题数写盘次数 —— persist 是 250ms 去抖的,别的用例的定时器也会往 written 里落东西。
    const writes = (title: string): number => written.filter((w) => w.includes(title)).length
    addProposals([{ title: '写盘检验用的一条' }], 'butler-scan')
    await vi.waitFor(() => expect(writes('写盘检验用的一条')).toBe(1))
    addProposals([{ title: '写盘检验用的一条' }], 'butler-scan') // 全是重复
    await new Promise((r) => setTimeout(r, 300))
    expect(writes('写盘检验用的一条')).toBe(1) // 还是那一次,没有第二次
  })

  it('keeps the inbox bounded (200) so a runaway scan cannot grow the sidecar forever', async () => {
    const { addProposals, getSnapshot } = await fresh()
    addProposals(
      Array.from({ length: 260 }, (_, i) => ({ title: `事 ${i}` })),
      'butler-scan'
    )
    expect(getSnapshot().proposals).toHaveLength(200)
  })
})

describe('acceptProposal — 候选转正式待办', () => {
  it('hands the task to the tasks engine keyed by proposal id (accepting twice never double-creates)', async () => {
    const { addProposals, acceptProposal } = await fresh()
    const [p] = addProposals([{ title: '交周报', notes: '周五前', tags: ['工作'] }], 'butler-scan')
    acceptProposal(p.id)
    expect(imported).toHaveLength(1)
    expect(imported[0][0]).toMatchObject({
      source: { kind: 'butler', externalId: p.id },
      title: '交周报',
      notes: '周五前',
      tags: ['工作']
    })
  })

  it('reports failure for an id that is not in the inbox (she may have guessed it)', async () => {
    const { acceptProposal, dismissProposal } = await fresh()
    expect(acceptProposal('p-nope')).toEqual({ ok: false })
    expect(dismissProposal('p-nope')).toEqual({ ok: false })
    expect(imported).toEqual([]) // 失败就什么都不该建
  })
})

describe('addProposal — 单条(秘书 propose_to_inbox / 渲染层手加)', () => {
  it('returns the existing row instead of stacking a duplicate', async () => {
    const { addProposal, getSnapshot } = await fresh()
    const first = addProposal({ title: '交周报' }, 'chat')
    const again = addProposal({ title: '交周报。' }, 'chat')
    expect(again.id).toBe(first.id)
    expect(getSnapshot().proposals).toHaveLength(1)
  })

  it('is UNTRUSTED-input safe (renderer / MCP can hand it anything)', async () => {
    const { addProposal } = await fresh()
    const p = addProposal(null, 'chat')
    expect(p.title).toBe('未命名待办') // 单条路径有人在等一个回话,所以给占位而不是静默丢弃
    expect(addProposal({ title: 'x'.repeat(9000) }, 'chat').title).toHaveLength(500) // 标题有上限,别让一整段话进侧栏
  })

  it('is not covered by the 30-day scan memory (the user asked for this one, just now)', async () => {
    const { addProposal, dismissProposal, getSnapshot } = await fresh()
    const p = addProposal({ title: '交周报' }, 'chat')
    dismissProposal(p.id)
    // 扫描不该再冒出来,但用户当面说"记一下"时必须照做 —— 两条路径的语义不同。
    expect(addProposal({ title: '交周报' }, 'chat').id).not.toBe(p.id)
    expect(getSnapshot().proposals).toHaveLength(1)
  })
})

describe('coerce — 读回被手改/降级过的 sidecar', () => {
  it('survives garbage on disk rather than starting empty-but-crashing', async () => {
    const { getSnapshot } = await fresh({ proposals: [{ id: 'p-1' }, { title: '没有 id' }, 'x', null], seen: { a: 'not a number' } })
    const snap = getSnapshot()
    expect(snap.proposals).toEqual([]) // 缺 id / 缺 title 的都不是可用条目
    expect(Object.keys(snap as unknown as Record<string, unknown>)).toContain('proposals')
  })

  it('keeps valid rows and their ids (ids are what accept_inbox_item works from)', async () => {
    const seed: { proposals: Proposal[] } = {
      proposals: [{ id: 'p-1', title: '交周报', source: 'butler-scan', createdAt: '2026-07-28T00:00:00.000Z' }]
    }
    const { getSnapshot } = await fresh(seed)
    expect(getSnapshot().proposals.map((p) => p.id)).toEqual(['p-1'])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 上传过的头像(avatarLibrary,2026-08-06)
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么值得单测:这个数组**就是那些边车图片文件的唯一引用**(gc 照"落盘状态里还有没有人
// 引用"删文件)。所以两件事必须钉住:①上传即入库 —— 少了这一步,图在盘上却没人引用,
// 下次启动就被 gc 当垃圾扫了(那正是"只能上传一张"的旧行为背后的形状);②老 sidecar 里那张
// 只活在 profile.avatar 的图要能迁进来 —— 否则老用户升级后会看到一张"库里没有、却被选中"的图。
describe('avatarLibrary — 上传过的头像', () => {
  it('上传即入库并选中(入库与选中是同一次写:中间那一瞬没有引用,gc 会把图当垃圾)', async () => {
    const { addAvatarImage, getSnapshot } = await fresh()
    addAvatarImage('aaa.png')
    expect(getSnapshot().avatarLibrary).toEqual(['aaa.png'])
    expect(getSnapshot().profile.avatar).toEqual({ kind: 'image', id: 'aaa.png' })
  })

  it('留住历史:再上传一张,上一张仍在库里(这条就是"只能有一张"的回归)', async () => {
    const { addAvatarImage, getSnapshot } = await fresh()
    addAvatarImage('aaa.png')
    addAvatarImage('bbb.png')
    // **新的在后**:这一排是选择器,格子的位置就是它的身份 —— 新的插到最前会把整排往右推
    // 一格,于是每上传一次,用户记住的每一格都换了人(和 proposals 那些收件箱刻意相反)。
    expect(getSnapshot().avatarLibrary).toEqual(['aaa.png', 'bbb.png'])
    expect(getSnapshot().profile.avatar).toEqual({ kind: 'image', id: 'bbb.png' })
  })

  it('同一张图再上传一次只是挪到队尾,不会多占一格(内容寻址 → 同一个 id)', async () => {
    const { addAvatarImage, getSnapshot } = await fresh()
    addAvatarImage('aaa.png')
    addAvatarImage('bbb.png')
    addAvatarImage('aaa.png')
    expect(getSnapshot().avatarLibrary).toEqual(['bbb.png', 'aaa.png'])
  })

  it('存满了顶掉队首那张最旧的,新的进队尾', async () => {
    const { addAvatarImage, getSnapshot } = await fresh()
    for (let i = 0; i < MAX_AVATAR_LIBRARY; i++) addAvatarImage(`img-${i}.png`)
    expect(getSnapshot().avatarLibrary).toHaveLength(MAX_AVATAR_LIBRARY)
    addAvatarImage('new.png')
    const lib = getSnapshot().avatarLibrary
    expect(lib).toHaveLength(MAX_AVATAR_LIBRARY)
    expect(lib.at(-1)).toBe('new.png')
    expect(lib).not.toContain('img-0.png') // 最旧的走了
    expect(lib[0]).toBe('img-1.png') // 其余的相对次序一格不动
  })

  it('存满了也绝不顶掉正在用的那张 —— 顺位顶它后面最旧的', async () => {
    const { addAvatarImage, setProfile, getSnapshot } = await fresh()
    for (let i = 0; i < MAX_AVATAR_LIBRARY; i++) addAvatarImage(`img-${i}.png`)
    // 回头挑了最旧那张(队首)来用,再上传一张新的 —— 被顶掉的该是次旧的,不是脚下这张。
    setProfile('Selena', { kind: 'image', id: 'img-0.png' })
    addAvatarImage('new.png')
    const lib = getSnapshot().avatarLibrary
    expect(lib).toHaveLength(MAX_AVATAR_LIBRARY)
    expect(lib[0]).toBe('img-0.png')
    expect(lib).not.toContain('img-1.png')
    expect(lib.at(-1)).toBe('new.png')
  })

  it('叉掉一张:出库;删的是正在用的那张 → 头像回落默认预设', async () => {
    const { addAvatarImage, removeAvatarImage, getSnapshot } = await fresh()
    addAvatarImage('aaa.png')
    addAvatarImage('bbb.png')
    removeAvatarImage('bbb.png') // 当前用的就是它
    expect(getSnapshot().avatarLibrary).toEqual(['aaa.png'])
    expect(getSnapshot().profile.avatar).toEqual(DEFAULT_PROFILE.avatar)
  })

  it('叉掉一张不在用的,不动当前头像,也不动其余的次序', async () => {
    const { addAvatarImage, removeAvatarImage, getSnapshot } = await fresh()
    addAvatarImage('aaa.png')
    addAvatarImage('bbb.png')
    addAvatarImage('ccc.png')
    removeAvatarImage('bbb.png') // 中间那张
    expect(getSnapshot().avatarLibrary).toEqual(['aaa.png', 'ccc.png'])
    expect(getSnapshot().profile.avatar).toEqual({ kind: 'image', id: 'ccc.png' })
  })

  it('迁移:老 sidecar 里只活在 profile.avatar 的那张图被补进库', async () => {
    const { getSnapshot } = await fresh({ profile: { name: 'Selena', avatar: { kind: 'image', id: 'old.png' } } })
    expect(getSnapshot().avatarLibrary).toEqual(['old.png'])
  })

  it('迁移:库已经满了也要让在用的那张进来(顶掉队首最旧的)', async () => {
    const lib = Array.from({ length: MAX_AVATAR_LIBRARY }, (_, i) => `img-${i}.png`)
    const { getSnapshot } = await fresh({
      avatarLibrary: lib,
      profile: { name: 'Selena', avatar: { kind: 'image', id: 'in-use.png' } }
    })
    const got = getSnapshot().avatarLibrary
    expect(got).toHaveLength(MAX_AVATAR_LIBRARY)
    expect(got.at(-1)).toBe('in-use.png')
    expect(got).not.toContain('img-0.png')
  })

  it('落盘后重启还在(它是那些文件的唯一引用,丢了就等于图被 gc 掉)', async () => {
    const { addAvatarImage } = await fresh()
    // ⚠️ 这张图的名字**必须是这一条用例独有的**。落盘是 250ms 去抖的,而 `fresh()` 只是
    //    `resetModules` —— 上面那些用例留下的旧模块实例还各自挂着一次没落的写,它们会在
    //    这一条 `waitFor` 期间陆续落盘。用 `aaa.png` 当记号的话,`diskAfterWrite` 的
    //    `.at(-1)` 有机会抓到上面那条("加两张")留下的 `['aaa.png','bbb.png']`,
    //    于是这条用例**按整个测试套的忙闲程度随机红**(2026-08-09 加了两个测试文件就撞上了)。
    addAvatarImage('only-in-this-case.png')
    const disk = await diskAfterWrite('only-in-this-case.png')
    expect(disk['avatarLibrary']).toEqual(['only-in-this-case.png'])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 等你过目的飞书回复草稿(2026-07-31)
// ─────────────────────────────────────────────────────────────────────────────
//
// 这条链上唯一不可逆的动作是"发出去",而且发出去用的是**用户本人的身份**。所以秘书只能写到
// 草稿为止,发送在 butler-ipc、由用户点按钮触发。这里守的是存储侧的三件事:
// 目标缺一不可(发不出去的草稿留着只会占位)、同一条消息只留一份草稿、坏数据不进快照。
describe('回复草稿', () => {
  const draft = { messageId: 'om_abc', text: '好的,我下午看一下', chatId: 'oc_1', chatName: '李雪', quote: '李雪:这个能今天看吗' }

  it('存下来的是完整的一条,能按 id 取回', async () => {
    const { addReplyDraft, getReplyDraft, getSnapshot } = await fresh()
    const r = addReplyDraft(draft)
    expect(r.ok).toBe(true)
    expect(r.draft?.id).toBeTruthy()
    expect(getSnapshot().replyDrafts).toHaveLength(1)
    expect(getReplyDraft(r.draft!.id)).toMatchObject({ messageId: 'om_abc', chatName: '李雪', text: '好的,我下午看一下' })
  })

  it('同一条消息再起草一次是**覆盖**,不是攒出两份让人挑', async () => {
    const { addReplyDraft, getSnapshot } = await fresh()
    addReplyDraft(draft)
    addReplyDraft({ ...draft, text: '改好的措辞' })
    const list = getSnapshot().replyDrafts
    expect(list).toHaveLength(1)
    expect(list[0].text).toBe('改好的措辞')
  })

  it('★ 插件起草的带 owner;不同起草方回同一条消息各留一份,同一起草方才覆盖', async () => {
    const { addReplyDraft, getSnapshot } = await fresh()
    addReplyDraft(draft)
    addReplyDraft({ ...draft, text: '插件甲' }, 'pa')
    addReplyDraft({ ...draft, text: '插件甲改' }, 'pa')
    addReplyDraft({ ...draft, text: '插件乙' }, 'pb')
    expect(getSnapshot().replyDrafts.map((d) => [d.owner, d.text])).toEqual([
      ['pb', '插件乙'],
      ['pa', '插件甲改'],
      [undefined, draft.text]
    ])
  })

  it('owner 落盘再读回来还在(发送时靠它找发送者)', async () => {
    const { addReplyDraft } = await fresh()
    addReplyDraft(draft, 'owner-pa')
    const disk = await diskAfterWrite('owner-pa')
    expect((disk['replyDrafts'] as Array<{ owner?: string }>)[0]?.owner).toBe('owner-pa')
    const again = await fresh(disk)
    expect(again.getSnapshot().replyDrafts.map((d) => d.owner)).toEqual(['owner-pa'])
  })

  it('不同消息各留一份,最新在前', async () => {
    const { addReplyDraft, getSnapshot } = await fresh()
    addReplyDraft(draft)
    addReplyDraft({ ...draft, messageId: 'om_def', text: '第二条' })
    expect(getSnapshot().replyDrafts.map((d) => d.messageId)).toEqual(['om_def', 'om_abc'])
  })

  it('目标不对 / 正文是空的 → 不存,并说清楚为什么', async () => {
    const { addReplyDraft, getSnapshot } = await fresh()
    // 目标的具体格式由起草方先校验(内置飞书工具认 om_);这里只拦发不出去的形状:空的、带空白的、超长的。
    expect(addReplyDraft({ messageId: '', text: '你好' }).ok).toBe(false)
    expect(addReplyDraft({ messageId: 'om_a b', text: '你好' }).ok).toBe(false)
    expect(addReplyDraft({ messageId: 'm'.repeat(101), text: '你好' }).ok).toBe(false)
    expect(addReplyDraft({ messageId: 'om_abc', text: '   ' }).ok).toBe(false)
    expect(addReplyDraft({ messageId: 'om_abc', text: '   ' }).reason).toBeTruthy()
    expect(getSnapshot().replyDrafts).toEqual([])
  })

  it('正文截到上限(她可能把一整篇东西塞进来)', async () => {
    const { addReplyDraft } = await fresh()
    const r = addReplyDraft({ messageId: 'om_abc', text: 'x'.repeat(5000) })
    expect(r.draft?.text.length).toBe(2000)
  })

  it('「不发了」真的删掉;删一条不存在的回 false 而不是假装成功', async () => {
    const { addReplyDraft, removeReplyDraft, getSnapshot } = await fresh()
    const r = addReplyDraft(draft)
    expect(removeReplyDraft(r.draft!.id, 'discarded').ok).toBe(true)
    expect(getSnapshot().replyDrafts).toEqual([])
    expect(removeReplyDraft('r-nope', 'discarded').ok).toBe(false)
  })

  // ── 面板动态:草稿离开面板要能告诉她 ──────────────────────────────────────
  //
  // 用户 2026-08-03 报的 bug:她说「我给他起草的回复还在面板里没发」,而那条早被点了发送
  // (当时 butler.json 里 replyDrafts 是空的 —— 那句话是纯记忆)。她只知道自己**起草过**,
  // 发送/丢掉都发生在面板上、一个字都不回到她的对话里。这几条守住"她收得到"这一半。

  it('发出去和丢掉分得开 —— 说反就是另一种谎报', async () => {
    const { addReplyDraft, removeReplyDraft, takeDraftEchoes } = await fresh()
    const a = addReplyDraft(draft)
    const b = addReplyDraft({ ...draft, messageId: 'om_def', chatName: '赵磊', text: '第二条' })
    removeReplyDraft(a.draft!.id, 'sent')
    removeReplyDraft(b.draft!.id, 'discarded')
    expect(takeDraftEchoes()).toEqual([
      { verb: 'sent', chatName: draft.chatName, text: draft.text },
      { verb: 'discarded', chatName: '赵磊', text: '第二条' }
    ])
  })

  it('发出去的是**用户改过**那版 —— 她之后要接着这条对话说话', async () => {
    const { addReplyDraft, removeReplyDraft, takeDraftEchoes } = await fresh()
    const r = addReplyDraft(draft)
    removeReplyDraft(r.draft!.id, 'sent', '好的,我下午三点前给你。')
    expect(takeDraftEchoes()[0]?.text).toBe('好的,我下午三点前给你。')
  })

  it('取走就清空(同一条动态不会每回合再说一遍)', async () => {
    const { addReplyDraft, removeReplyDraft, takeDraftEchoes } = await fresh()
    const r = addReplyDraft(draft)
    removeReplyDraft(r.draft!.id, 'sent')
    expect(takeDraftEchoes()).toHaveLength(1)
    expect(takeDraftEchoes()).toEqual([])
  })

  it('删不掉的那次不记动态(草稿压根不在,没有"发出去了"这回事)', async () => {
    const { removeReplyDraft, takeDraftEchoes } = await fresh()
    expect(removeReplyDraft('r-nope', 'sent').ok).toBe(false)
    expect(takeDraftEchoes()).toEqual([])
  })

  // ── 「你好像已经自己在飞书里回过这条了」 ─────────────────────────────────
  //
  // 只**盖**不撤:判据("你在那条之后在这个会话里说过话")不会变回没发生过,而飞书的取数窗口会
  // 往前滚 —— 过一会儿判不了了,那时绝不能把"判不了"当成"其实没回过"。

  it('标上之后落进快照,别的草稿不受影响', async () => {
    const { addReplyDraft, markDraftsAnswered, getSnapshot } = await fresh()
    const a = addReplyDraft(draft)
    const b = addReplyDraft({ ...draft, messageId: 'om_def', text: '第二条' })
    expect(markDraftsAnswered([a.draft!.id])).toBe(1)
    const list = getSnapshot().replyDrafts
    expect(list.find((d) => d.id === a.draft!.id)?.answeredAt).toBeTruthy()
    expect(list.find((d) => d.id === b.draft!.id)?.answeredAt).toBeUndefined()
  })

  it('已经标过的不重标 —— 否则每 5 分钟白写一次盘、白广播一次', async () => {
    const { addReplyDraft, markDraftsAnswered } = await fresh()
    const r = addReplyDraft(draft)
    expect(markDraftsAnswered([r.draft!.id], '2026-08-03T10:00:00.000Z')).toBe(1)
    expect(markDraftsAnswered([r.draft!.id], '2026-08-03T11:00:00.000Z')).toBe(0)
    // 时间戳是**第一次发现**的时刻,不该被后面每一跳刷新。
    const { getSnapshot } = await import('./butler')
    expect(getSnapshot().replyDrafts[0]?.answeredAt).toBe('2026-08-03T10:00:00.000Z')
  })

  it('标一条不存在的什么都不做(不落盘、不广播)', async () => {
    const { markDraftsAnswered } = await fresh()
    expect(markDraftsAnswered(['r-nope'])).toBe(0)
  })

  it('这个标记要落盘 —— 重启后不该又变成"还在等你发"', async () => {
    const { getSnapshot } = await fresh({
      replyDrafts: [{ id: 'r-1', messageId: 'om_abc', text: '好的', chatId: 'oc_1', chatName: '李雪', quote: '', createdAt: '2026-08-03T09:00:00.000Z', answeredAt: '2026-08-03T10:00:00.000Z' }]
    })
    expect(getSnapshot().replyDrafts[0]?.answeredAt).toBe('2026-08-03T10:00:00.000Z')
  })

  it('磁盘上的坏时间戳不当成"已回过"(宁可少提示,不能凭空标)', async () => {
    const { getSnapshot } = await fresh({
      replyDrafts: [{ id: 'r-1', messageId: 'om_abc', text: '好的', chatId: '', chatName: '', quote: '', createdAt: '', answeredAt: '前天' }]
    })
    expect(getSnapshot().replyDrafts[0]?.answeredAt).toBeUndefined()
  })

  it('攒着没人取也不会无上限涨(她可能好几天不说话)', async () => {
    const { addReplyDraft, removeReplyDraft, takeDraftEchoes } = await fresh()
    for (let i = 0; i < 20; i += 1) {
      const r = addReplyDraft({ ...draft, messageId: `om_${i}`, text: `第 ${i} 条` })
      removeReplyDraft(r.draft!.id, 'sent')
    }
    const echoes = takeDraftEchoes()
    expect(echoes).toHaveLength(8)
    // 留的是**最近**那批 —— 越旧的越没人在乎。
    expect(echoes[echoes.length - 1]?.text).toBe('第 19 条')
  })

  it('落盘了(重启后草稿还在 —— 它等的是人,人可能过一会儿才来看)', async () => {
    const { addReplyDraft } = await fresh()
    addReplyDraft({ ...draft, text: '落盘检验用的一句' })
    // persist 是 250ms 去抖的(同上面那条 proposals 的写盘用例)。
    await vi.waitFor(() => expect(written.some((w) => w.includes('落盘检验用的一句'))).toBe(true))
  })

  it('磁盘上的坏行不进快照:缺 id / 目标发不出去(空白) / 空正文', async () => {
    const { getSnapshot } = await fresh({
      replyDrafts: [
        { messageId: 'om_a', text: '没有 id' },
        { id: 'r-2', messageId: 'om_x y', text: '目标带空白' },
        { id: 'r-3', messageId: 'om_c', text: '   ' },
        { id: 'r-4', messageId: 'om_d', text: '这条是好的' }
      ]
    })
    expect(getSnapshot().replyDrafts.map((d) => d.id)).toEqual(['r-4'])
  })

  it('攒不了太多 —— 超过 20 条说明在批量起草,而这件事本来就该一条条看', async () => {
    const { addReplyDraft, getSnapshot } = await fresh()
    for (let i = 0; i < 30; i++) addReplyDraft({ messageId: `om_${i}`, text: `第 ${i} 条` })
    expect(getSnapshot().replyDrafts).toHaveLength(20)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 模型给的时间的**合理性**。
// ─────────────────────────────────────────────────────────────────────────────
//
// isIso 只拦得住"不是 ISO"。真正会翻车的是格式正确、值不对:年份打成去年、「下周三」算成
// 上周三、时区推反八小时。这些会安安静静落进清单,等用户发现时事情已经排在错的一天上了。
// 契约是**报告不拦截**(见 oddTimeNote 的说明):返回一句话让秘书说出来,任务照常建。
describe('oddTimeNote', () => {
  const NOW = Date.parse('2026-08-02T14:00:00+08:00')
  const iso = (offsetMs: number): string => new Date(NOW + offsetMs).toISOString()
  const HOUR = 3600_000
  const DAY = 24 * HOUR

  it('正常的未来时间不吭声', async () => {
    const { oddTimeNote } = await fresh()
    expect(oddTimeNote(iso(2 * HOUR), undefined, NOW)).toBeNull()
    expect(oddTimeNote(iso(30 * DAY), iso(60 * DAY), NOW)).toBeNull()
  })

  it('刚过去几分钟不算错 ——「十点的会」十点零二分才记下来是常事', async () => {
    const { oddTimeNote } = await fresh()
    expect(oddTimeNote(iso(-3 * 60_000), undefined, NOW)).toBeNull()
  })

  it('排到过去了要说 ——「下周三」算成上周三就是这么来的', async () => {
    const { oddTimeNote } = await fresh()
    const note = oddTimeNote(iso(-7 * DAY), undefined, NOW)
    expect(note).toContain('计划时间')
    expect(note).toContain('已经过去了')
  })

  it('排到一年以后要说 —— 年份打错的典型症状', async () => {
    const { oddTimeNote } = await fresh()
    expect(oddTimeNote(undefined, iso(400 * DAY), NOW)).toContain('截止时间')
  })

  it('两个都离谱就一起说', async () => {
    const { oddTimeNote } = await fresh()
    const note = oddTimeNote(iso(-30 * DAY), iso(400 * DAY), NOW)
    expect(note).toContain('计划时间')
    expect(note).toContain('截止时间')
  })

  it('非 ISO / 缺省一律跳过 —— 这里只管合理性,格式是 isIso 的活', async () => {
    const { oddTimeNote } = await fresh()
    expect(oddTimeNote(undefined, undefined, NOW)).toBeNull()
    expect(oddTimeNote('明天下午三点', '', NOW)).toBeNull()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 旧 iOS 包照解的那几格:核心不再写它们,但读回来要原样留着
// ─────────────────────────────────────────────────────────────────────────────
//
// 扫描时刻、日报来源、上次扫描的账现在归插件自己存(插件第一次起来时从这几格抄走,见
// plugins/index.ts 的 LEGACY_SNAPSHOT_KEYS)。旧 iOS 包把快照里这几格当**非可选**字段解,少一格
// 整份快照就解不出来 —— 所以核心照样读回、照样给出去,只是自己不再改。
describe('旧快照里扫描那几格 —— 读回、原样给出', () => {
  const rec = {
    at: '2026-08-04T10:59:03.000Z',
    hours: 24,
    status: 'ok' as const,
    added: 0,
    chats: 25,
    messages: 312,
    digests: 1,
    readErrors: 0,
    origin: 'butler' as const
  }

  it('盘上有的照读回来(插件抄的就是这一份)', async () => {
    const { getSnapshot } = await fresh({ scanHour: 9, scanMin: 30, digestSources: [{ chatId: 'oc_bot', name: '小A' }], lastScan: rec })
    const snap = getSnapshot()
    expect(snap.scanHour).toBe(9)
    expect(snap.scanMin).toBe(30)
    expect(snap.digestSources).toEqual([{ chatId: 'oc_bot', name: '小A' }])
    expect(snap.lastScan?.messages).toBe(312)
  })

  it('盘上没有时给默认值,不缺格(旧 iOS 当非可选解)', async () => {
    const snap = (await fresh()).getSnapshot()
    expect(typeof snap.scanHour).toBe('number')
    expect(typeof snap.scanMin).toBe('number')
    expect(snap.digestSources).toEqual([])
  })

  it('账是垃圾时当没有;未知 status/origin 兜底成最保守的那档', async () => {
    for (const bad of ['x', { at: 'not-a-date' }, {}, 42]) {
      expect((await fresh({ lastScan: bad })).getSnapshot().lastScan, JSON.stringify(bad)).toBeUndefined()
    }
    const snap = (await fresh({ lastScan: { ...rec, status: 'weird', origin: 'aliens' } })).getSnapshot()
    expect(snap.lastScan?.status).toBe('error')
    expect(snap.lastScan?.origin).toBe('job')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 快捷 chips 的使用记账(简报那一排按它抽,见 renderer/butler-chips.ts)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 权重的累加/衰减刻意**不在这里**(在渲染层那个纯函数里,有自己的单测):main 只负责
// "记下来、活过重启、别被手改的文件搞坏"。
describe('chipPins — 插件 chip 的钉位(用户点头才算,4.8)', () => {
  // 升级那一刻:他原来那排是写死的三颗钉位,得原样搬进他的设置,不然三颗常驻按钮当场掉回抽样池。
  it('旧文件(有内容、没这个字段)按升级前那张表补,格号 1 起', async () => {
    expect((await fresh({ persona: 'x' })).getSnapshot().chipPins).toEqual({ 'lark/scan': 2, 'music/play': 3, 'lark/sync-calendar': 4 })
  })

  it('新装(压根没文件)谁都不钉 —— 第三方插件的建议不会自己生效', async () => {
    expect((await fresh()).getSnapshot().chipPins).toEqual({})
  })

  it('字段在(哪怕是空表)就照它,不再补 —— 他取消过的钉位不会被迁移复活', async () => {
    expect((await fresh({ chipPins: {} })).getSnapshot().chipPins).toEqual({})
    expect((await fresh({ chipPins: { 'music/play': 1 } })).getSnapshot().chipPins).toEqual({ 'music/play': 1 })
  })

  it('盘上的坏条目挨个丢(key 形状不对、格号越界 / 非整数)', async () => {
    const { getSnapshot } = await fresh({
      chipPins: { 'a/x': 1, noslash: 2, 'a/y': 0, 'a/z': 5, 'a/w': 1.5, 'A/v': 2, 'b/ok': 4, 'c/s': '3' }
    })
    expect(getSnapshot().chipPins).toEqual({ 'a/x': 1, 'b/ok': 4 })
  })

  it('钉 / 换格 / 不钉:落盘、广播,重启还在', async () => {
    const { setChipPin, getSnapshot } = await fresh()
    setChipPin('music/play', 3)
    expect(getSnapshot().chipPins).toEqual({ 'music/play': 3 })
    expect(broadcasts.some((b) => b.kind === 'change')).toBe(true)
    setChipPin('music/play', 1)
    setChipPin('lark/scan', 2)
    const disk = await diskAfterWrite('lark/scan')
    expect((await fresh(disk)).getSnapshot().chipPins).toEqual({ 'music/play': 1, 'lark/scan': 2 })
  })

  it('钉到已经有人的格子:原来那颗让出来(一格只留一颗)', async () => {
    const { setChipPin, getSnapshot } = await fresh({ chipPins: { 'a/x': 2, 'b/y': 3 } })
    setChipPin('c/z', 2)
    expect(getSnapshot().chipPins).toEqual({ 'b/y': 3, 'c/z': 2 })
  })

  it('不钉了 = 删掉这条;没钉过的不广播', async () => {
    const { setChipPin, getSnapshot } = await fresh({ chipPins: { 'a/x': 2 } })
    setChipPin('b/y', null)
    expect(broadcasts).toHaveLength(0)
    setChipPin('a/x', null)
    expect(getSnapshot().chipPins).toEqual({})
    expect(broadcasts.some((b) => b.kind === 'change')).toBe(true)
  })

  it('非法入参不动表(UNTRUSTED:渲染层)', async () => {
    const { setChipPin, getSnapshot } = await fresh({ chipPins: { 'a/x': 2 } })
    for (const [k, v] of [
      ['a/x', 0],
      ['a/x', 5],
      ['a/x', 2.5],
      ['a/x', '3'],
      ['a/x', undefined],
      ['nope', 1],
      [42, 1]
    ] as Array<[unknown, unknown]>) {
      setChipPin(k, v)
    }
    expect(getSnapshot().chipPins).toEqual({ 'a/x': 2 })
    expect(broadcasts).toHaveLength(0)
  })
})

describe('chipUses — 改过 id 的 chip 接上旧记账(butler-legacy.ts)', () => {
  it('新 id 没有记录就借旧 id 的;新 id 有记录时以新的为准', async () => {
    const old = { music: { w: 9, at: 1 }, 'sync-calendar': { w: 7, at: 2 }, 'awaiting-reply': { w: 3, at: 3 } }
    const uses = (await fresh({ chipUses: old })).getSnapshot().chipUses ?? {}
    expect(uses['music/play']).toEqual({ w: 9, at: 1 })
    expect(uses['lark/sync-calendar']).toEqual({ w: 7, at: 2 })
    expect(uses['lark/awaiting-reply']).toEqual({ w: 3, at: 3 })
    const both = (await fresh({ chipUses: { music: { w: 9, at: 1 }, 'music/play': { w: 2, at: 5 } } })).getSnapshot().chipUses ?? {}
    expect(both['music/play']).toEqual({ w: 2, at: 5 })
  })
})

describe('chipUses — 快捷 chips 的记账', () => {
  it('记一次就在快照里,并且落盘后重启还在(否则每次开机都退回"谁都没点过")', async () => {
    const { noteChipUse } = await fresh()
    noteChipUse('music', 3.5, 1_770_000_000_000)
    const disk = await diskAfterWrite('music')
    const back = (await fresh(disk)).getSnapshot().chipUses
    expect(back?.music).toEqual({ w: 3.5, at: 1_770_000_000_000 })
  })

  it('旧文件里没有这个字段 = 空表(全池等概率),不是崩', async () => {
    expect((await fresh({ persona: 'x' })).getSnapshot().chipUses).toEqual({})
  })

  it('非法入参一概不记(id 空/超长、权重 0 或 NaN)', async () => {
    const { noteChipUse, getSnapshot } = await fresh()
    noteChipUse('', 1, Date.now())
    noteChipUse('x'.repeat(65), 1, Date.now())
    noteChipUse('ok', 0, Date.now())
    noteChipUse('ok', Number.NaN, Date.now())
    noteChipUse(42, 1, Date.now())
    expect(getSnapshot().chipUses).toEqual({})
  })

  it('时刻缺了/是垃圾就用"现在"(记账不能因为这个整条丢掉)', async () => {
    const { noteChipUse, getSnapshot } = await fresh()
    const before = Date.now()
    noteChipUse('music', 1, 'nope')
    const at = getSnapshot().chipUses?.music?.at ?? 0
    expect(at).toBeGreaterThanOrEqual(before)
  })

  // 手改过的文件里,一个 1e308 的权重会让 log(w) 吃掉全部随机性 —— 那一排从此再也不换。
  it('权重被改成天文数字时夹到上限', async () => {
    const { getSnapshot } = await fresh({ chipUses: { music: { w: 1e308, at: 1_770_000_000_000 } } })
    expect(getSnapshot().chipUses?.music.w).toBe(1000)
  })

  it('盘上的坏条目挨个丢掉,好的留着(不是整表退回空)', async () => {
    const { getSnapshot } = await fresh({
      chipUses: {
        good: { w: 2, at: 1_770_000_000_000 },
        noW: { at: 1_770_000_000_000 },
        badW: { w: 'x', at: 1_770_000_000_000 },
        noAt: { w: 2 },
        notObj: 7
      }
    })
    expect(Object.keys(getSnapshot().chipUses ?? {})).toEqual(['good'])
  })

  // 衰减是算分时按时间算的,所以老记录读回来仍然合法(删掉就等于"从没点过",分不出来了)。
  it('很久以前的记录照样读回来(不按 TTL 过期)', async () => {
    const old = Date.now() - 400 * DAY
    const { getSnapshot } = await fresh({ chipUses: { music: { w: 5, at: old } } })
    expect(getSnapshot().chipUses?.music.at).toBe(old)
  })

  it('条目数被灌爆时只留最近点过的那些', async () => {
    const many: Record<string, { w: number; at: number }> = {}
    for (let i = 0; i < 80; i++) many[`c${i}`] = { w: 1, at: 1_700_000_000_000 + i }
    const uses = (await fresh({ chipUses: many })).getSnapshot().chipUses ?? {}
    expect(Object.keys(uses)).toHaveLength(50)
    expect(uses['c79']).toBeDefined() // 最近的留着
    expect(uses['c0']).toBeUndefined() // 最老的丢掉
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 常驻规矩(rules / ruleStates)—— 到点或到条件就自己发生的那些。
// ─────────────────────────────────────────────────────────────────────────────
//
// 这两个字段是**纯追加**的(BUTLER_VERSION 没 +1),所以第一条要验的就是"老 sidecar 读进来是
// 空表而不是崩"。其余几条守的是这套东西唯一的落盘面:去重、封顶、记账、以及"删规矩要把记账
// 一起带走"。判定逻辑不在这儿(那是 rules-plan.test.ts,用假时钟喂 tick)。

/** 一条能过 coerce 的规矩(id/createdAt 由 addRule 自己盖,所以 seed 时要自带)。 */
const seedRule = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'rl-seed',
  text: '工作时间里连续 5 分钟没有在计时的活,提醒我一声',
  trigger: { kind: 'when', signal: 'task_running', test: { op: 'off' }, forMin: 5 },
  window: { workHours: true },
  action: { kind: 'attention', title: '现在没有在做的事' },
  cooldownMin: 60,
  source: 'user',
  createdAt: '2026-08-06T03:00:00.000Z',
  ...over
})

/** addRule 的入参(没有 id/createdAt —— 那两个由它自己盖)。 */
const draft = (over: Record<string, unknown> = {}): Record<string, unknown> => {
  const { id: _id, createdAt: _createdAt, ...rest } = seedRule(over)
  return rest
}

describe('rules — 落盘与 coerce', () => {
  // 纯追加字段的兜底:这是"加字段不用 +version"这个决定的全部依据。
  it('老 sidecar(没有这两个字段)读进来是空表,不是崩', async () => {
    const { getSnapshot } = await fresh({ persona: '随便' })
    expect(getSnapshot().rules).toEqual([])
    expect(getSnapshot().ruleStates).toEqual({})
  })

  it('盘上的规矩读回来', async () => {
    const { getRules } = await fresh({ rules: [seedRule()] })
    expect(getRules()).toHaveLength(1)
    expect(getRules()[0].id).toBe('rl-seed')
    expect(getRules()[0].window).toEqual({ workHours: true })
  })

  it('坏条目挨个丢掉,好的留着(不是整表退回空)', async () => {
    const { getRules } = await fresh({
      rules: [seedRule({ id: 'good' }), { id: 'noText' }, seedRule({ id: 'badWin', window: { to: '不知道' } })]
    })
    expect(getRules().map((r) => r.id)).toEqual(['good'])
  })

  it('封顶 MAX_RULES', async () => {
    const many = Array.from({ length: 50 }, (_, i) => seedRule({ id: `rl-${i}` }))
    const { getRules } = await fresh({ rules: many })
    expect(getRules()).toHaveLength(32)
  })

  it('记账表跟着读回来', async () => {
    const { getRuleState } = await fresh({
      rules: [seedRule()],
      ruleStates: { 'rl-seed': { lastFireKey: '2026-08-06', lastFiredAt: '2026-08-06T03:05:00.000Z', fires: 3 } }
    })
    expect(getRuleState('rl-seed').fires).toBe(3)
    expect(getRuleState('没这条')).toEqual({})
  })
})

describe('addRule', () => {
  it('立一条,盖上 id 与 createdAt', async () => {
    const { addRule, getRules } = await fresh()
    const out = addRule(draft())
    expect(out?.created).toBe(true)
    expect(out?.rule.id).toMatch(/^rl-/)
    expect(out?.rule.createdAt).toBeTruthy()
    expect(getRules()).toHaveLength(1)
  })

  // 用户下周又说一遍同一件事、或她一个回合里调了两次工具 —— 撞上就回既有那条,不新增。
  // 三种结局要分得开(created / updated / 一字未动),她照它改口。
  it('一模一样再说一遍 → 回既有那条,updated 为假', async () => {
    const { addRule, getRules } = await fresh()
    const first = addRule(draft())
    const again = addRule(draft())
    expect(again?.created).toBe(false)
    expect(again?.updated).toBe(false)
    expect(again?.changes).toEqual([])
    expect(again?.rule.id).toBe(first?.rule.id)
    expect(getRules()).toHaveLength(1)
  })

  it('动作档不同 → 是两条(改动作不该被当成重复)', async () => {
    const { addRule, getRules } = await fresh()
    addRule(draft())
    const other = addRule(draft({ action: { kind: 'notify', title: '现在没有在做的事' } }))
    expect(other?.created).toBe(true)
    expect(getRules()).toHaveLength(2)
  })

  it('读不懂的一律回 null(绝不猜)', async () => {
    const { addRule, getRules } = await fresh()
    expect(addRule(draft({ trigger: { kind: 'at', at: '25:00' } }))).toBeNull()
    expect(addRule(draft({ action: { kind: 'run_bash', cmd: 'rm -rf /' } }))).toBeNull()
    expect(addRule(null)).toBeNull()
    expect(getRules()).toHaveLength(0)
  })

  it('满了就回 null(而不是把最老的挤掉 —— 规矩是用户立的,不该被静默删)', async () => {
    const many = Array.from({ length: 32 }, (_, i) => seedRule({ id: `rl-${i}`, trigger: { kind: 'at', at: `0${i % 10}:0${i % 6}` } }))
    const { addRule } = await fresh({ rules: many })
    expect(addRule(draft({ trigger: { kind: 'at', at: '23:59' } }))).toBeNull()
  })

  it('落到盘上(重启后还在)', async () => {
    const { addRule } = await fresh()
    // 标记要**这条用例独有**:上一条「动作档不同」存了两条、都带「没有在做的事」,它那份 250ms 去抖的落盘
    // (旧模块实例的计时器,resetModules 收不掉)会落在这条用例里;waitFor 恰好在两次写之间轮询就读到 2。
    // 12-21 全量跑实测红过一次(expected 2 to be 1)。
    addRule(draft({ text: '落盘用例专用的那条规矩' }))
    const disk = await diskAfterWrite('落盘用例专用的那条规矩')
    expect((disk['rules'] as unknown[]).length).toBe(1)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// addRule 撞上既有那条时的**更新**语义
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么必须能改:`ruleKey` 刻意不含 `cooldownMin`(它定义的是"同一件事",节流不是身份的一部分),
// 所以「把间隔从 30 分钟改成两小时」必然撞上既有那条。早一版撞上就原样退回,于是这个意图**根本
// 无法表达** —— 而 `stop_watch` 只置 enabled:false、规矩仍在表里照样撞,"关掉再重立"也是死路。
// (2026-08-06 用户立完第一条规矩的截图里,她自己把 cooldown 填成了 30 —— 这个缺口马上就会碰到。)
describe('addRule — 撞上既有那条时按可变字段更新', () => {
  it('改提醒间隔 → 真的改了,而且说得出改了什么', async () => {
    const { addRule, getRules } = await fresh()
    addRule(draft({ cooldownMin: 30 }))
    const out = addRule(draft({ cooldownMin: 120 }))
    expect(out?.created).toBe(false)
    expect(out?.updated).toBe(true)
    expect(out?.changes).toEqual(['间隔 30 分钟 → 120 分钟'])
    expect(getRules()).toHaveLength(1)
    expect(getRules()[0].cooldownMin).toBe(120)
  })

  // ⚠️ 这是这一组里最值钱的一条。触发次数是设置页上唯一的"它到底在不在工作"的证据
  // (见 RuleState.fires 的注释)—— 改个节流就把它抹掉,等于每次调参都把那个证据清零。
  // 而 lastFiredAt 留着正好让新的冷却从上次触发算起,不是从改的那一刻。
  it('改参数不动触发记账(fires / lastFiredAt / lastFireKey 一个都不清)', async () => {
    const state = { fires: 3, lastFiredAt: '2026-08-06T10:00:00.000Z', lastFireKey: '2026-08-06' }
    const { addRule, getRuleState } = await fresh({ rules: [seedRule()], ruleStates: { 'rl-seed': state } })
    addRule(draft({ cooldownMin: 120 }))
    expect(getRuleState('rl-seed')).toEqual(state)
  })

  it('改参数不换 id / createdAt(还是同一条规矩)', async () => {
    const { addRule, getRules } = await fresh({ rules: [seedRule()] })
    const out = addRule(draft({ cooldownMin: 120 }))
    expect(out?.rule.id).toBe('rl-seed')
    expect(getRules()[0].createdAt).toBe('2026-08-06T03:00:00.000Z')
  })

  it('换提醒的话 → 也算改了', async () => {
    const { addRule, getRules } = await fresh()
    addRule(draft())
    const out = addRule(draft({ action: { kind: 'attention', title: '换个标题', meta: '换个副行' } }))
    expect(out?.updated).toBe(true)
    expect(out?.changes).toEqual(['提醒的话换了'])
    expect(getRules()[0].action).toEqual({ kind: 'attention', title: '换个标题', meta: '换个副行' })
  })

  // `text` 只是给人看的那一句 —— 更新它,但**不报「我改了」**:否则她每次重复同一件事都会念一句
  // "我改了",而用户看不出改了什么。
  it('只换了 text 的措辞 → 更新但不算"改了"', async () => {
    const { addRule, getRules } = await fresh()
    addRule(draft())
    const out = addRule(draft({ text: '五分钟没在计时就叫我' }))
    expect(out?.updated).toBe(false)
    expect(out?.changes).toEqual([])
    expect(getRules()[0].text).toBe('五分钟没在计时就叫我') // 但确实更新了
  })

  it('几样一起改 → changes 全报出来', async () => {
    const { addRule } = await fresh()
    addRule(draft({ cooldownMin: 30 }))
    const out = addRule(draft({ cooldownMin: 120, action: { kind: 'attention', title: '换个标题' } }))
    expect(out?.changes).toEqual(['间隔 30 分钟 → 120 分钟', '提醒的话换了'])
  })

  // 这一条修掉「关掉再重立是死路」:stop_watch 只置 enabled:false,规矩还在表里照样撞。
  it('用户明说要盯 → 把关掉的那条重新打开', async () => {
    const { addRule, getRules } = await fresh({ rules: [seedRule({ enabled: false, source: 'butler' })] })
    const out = addRule(draft({ source: 'user' }))
    expect(out?.updated).toBe(true)
    expect(out?.changes).toEqual(['重新启用'])
    expect(getRules()[0].enabled).toBe(true)
    // source 只**升级**:用户明说要盯之后,它就不再是"她猜的"了(同 MemorySource 那条纪律)。
    expect(getRules()[0].source).toBe('user')
  })

  // ⚠️ 过目闸不能被她自己绕开:用户关掉过的东西,不该因为她又推断了一次就复活。
  it('她自己推断的 → 关着的那条**仍然关着**(过目闸)', async () => {
    const { addRule, getRules } = await fresh({ rules: [seedRule({ enabled: false, source: 'user' })] })
    const out = addRule(draft({ source: 'butler' }))
    expect(getRules()[0].enabled).toBe(false)
    expect(out?.changes).toEqual([])
    // 也不降级:内容的归属是"用户说的"这件事不会因为她推断了一次而变。
    expect(getRules()[0].source).toBe('user')
  })

  it('已经开着的那条被 user-said 撞上 → 不报「重新启用」(它本来就开着)', async () => {
    const { addRule } = await fresh({ rules: [seedRule()] })
    expect(addRule(draft({ source: 'user' }))?.changes).toEqual([])
  })

  // 一字未动时不写盘不广播 —— 同 noteRuleFireKey 那条:界面上什么都没变,广播整份快照只是白噪音。
  // 断言刻意是**相对**的(见那条测试里的解释:旧 writer 的去抖 timer 会跨用例落进 written)。
  it('一字未动不写盘,改了才写', async () => {
    const { addRule } = await fresh({ rules: [seedRule()] })
    const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 400))
    await settle()
    written.length = 0

    addRule(draft()) // 一模一样
    await settle()
    const afterSame = written.length

    addRule(draft({ cooldownMin: 120 })) // 改了间隔
    await settle()

    expect(afterSame).toBe(0)
    expect(written.length).toBeGreaterThan(0)
  })
})

describe('setRuleEnabled / removeRule', () => {
  it('开关一条', async () => {
    const { setRuleEnabled, getRules } = await fresh({ rules: [seedRule()] })
    setRuleEnabled('rl-seed', false)
    expect(getRules()[0].enabled).toBe(false)
    setRuleEnabled('rl-seed', true)
    expect(getRules()[0].enabled).toBe(true)
  })

  it('id 不存在时什么都不动', async () => {
    const { setRuleEnabled, removeRule, getRules } = await fresh({ rules: [seedRule()] })
    setRuleEnabled('没这条', false)
    expect(getRules()[0].enabled).toBe(true)
    expect(removeRule('没这条')).toEqual({ ok: false })
    expect(removeRule('')).toEqual({ ok: false })
  })

  // 记账要一起带走 —— 留着的话下一条规矩万一撞上同一个 id,就会读到上一条的触发次数,
  // 而那个数字是设置页上唯一的"它到底有没有在工作"的证据。
  it('删规矩时把它的记账一起清掉', async () => {
    const { removeRule, getRules, getRuleState } = await fresh({
      rules: [seedRule()],
      ruleStates: { 'rl-seed': { fires: 3 } }
    })
    expect(removeRule('rl-seed')).toEqual({ ok: true })
    expect(getRules()).toHaveLength(0)
    expect(getRuleState('rl-seed')).toEqual({})
  })
})

describe('markRuleFired / noteRuleFireKey', () => {
  it('记一次触发:计数 +1、盖时刻、写去重键', async () => {
    const { markRuleFired, getRuleState } = await fresh({ rules: [seedRule()] })
    markRuleFired('rl-seed', '2026-08-06')
    expect(getRuleState('rl-seed').fires).toBe(1)
    expect(getRuleState('rl-seed').lastFireKey).toBe('2026-08-06')
    expect(getRuleState('rl-seed').lastFiredAt).toBeTruthy()
    markRuleFired('rl-seed')
    expect(getRuleState('rl-seed').fires).toBe(2)
    expect(getRuleState('rl-seed').lastFireKey).toBe('2026-08-06') // 不传就不动
  })

  // 「'at' 型错过太久,今天作罢」那一条路:不写键它会当天再冒出来,而走 markRuleFired
  // 又会谎报一次触发次数,把设置页那行唯一的可见证据弄脏。
  it('只写去重键时不算一次触发', async () => {
    const { noteRuleFireKey, getRuleState } = await fresh({ rules: [seedRule()] })
    noteRuleFireKey('rl-seed', '2026-08-06')
    expect(getRuleState('rl-seed').lastFireKey).toBe('2026-08-06')
    expect(getRuleState('rl-seed').fires).toBeUndefined()
    expect(getRuleState('rl-seed').lastFiredAt).toBeUndefined()
  })

  // 'at' 型规矩每天都会撞上"今天已经响过了",所以这条路每分钟都走一遍 —— 不 early-return
  // 就是每分钟白写一次盘。
  //
  // ⚠️ 断言刻意是**相对**的(同键 0 次 vs 换键 >0 次),不是 `written` 的绝对条数:去抖写入是
  //    异步的,而 vi.resetModules() 换掉模块后**旧 writer 的 250ms timer 还在飞**,会把上一个
  //    用例的快照落进这个共享数组。所以先 await 一轮让遗留的落完,再清。
  it('键没变就不重复写盘,换了键才写', async () => {
    const { noteRuleFireKey } = await fresh({ rules: [seedRule()], ruleStates: { 'rl-seed': { lastFireKey: 'k' } } })
    const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 400)) // > 250ms 去抖窗口
    await settle()
    written.length = 0

    noteRuleFireKey('rl-seed', 'k') // 同键 → 不该写
    await settle()
    const afterSame = written.length

    noteRuleFireKey('rl-seed', 'k2') // 换键 → 该写
    await settle()

    expect(afterSame).toBe(0)
    expect(written.length).toBeGreaterThan(0)
  })
})

// 2026-09-05,性能分析报告 #8:markJobRan 被 7 个后台轮询任务按 5~30 分钟节奏反复调用,
// 不该每次都带上 profile/proposals/replyDrafts/rules/… 那一整份快照广播出去 —— 只广播
// 真的变了的那一角(见 shared/butler.ts 的 ButlerEvent['job-ran'])。
describe('markJobRan — 只广播增量,不是整份快照', () => {
  it('落盘的 job 状态照旧更新(lastRunKey/lastRunAt/沿用 enabled)', async () => {
    const { markJobRan, getJobState } = await fresh({ jobs: { 'job-x': { enabled: false } } })
    markJobRan('job-x', '2026-09-05')
    const s = getJobState('job-x')
    expect(s.enabled).toBe(false) // 沿用原先的开关,不因为跑了一次就被打开
    expect(s.lastRunKey).toBe('2026-09-05')
    expect(s.lastRunAt).toBeTruthy()
  })

  it('广播的是 job-ran,不是全量 change', async () => {
    const { markJobRan } = await fresh()
    markJobRan('job-x', '2026-09-05')
    expect(broadcasts).toHaveLength(1)
    expect(broadcasts[0]).toEqual({
      kind: 'job-ran',
      jobId: 'job-x',
      state: expect.objectContaining({ lastRunKey: '2026-09-05' })
    })
  })

  it('其余调用点(比如加一条 proposal)仍然走全量 change', async () => {
    const { addProposal } = await fresh()
    addProposal({ title: '交周报' })
    expect(broadcasts).toHaveLength(1)
    expect(broadcasts[0].kind).toBe('change')
  })
})
