// 手机端对话列表的排序 —— **走真的 `./store`**(coerce + pending + 落盘),不 mock。
//
// 为什么单开一份(2026-11-07,optimization-review-2026-11-06 B17):`phone-chat.test.ts` 用
// `vi.mock('./store')` 直接把 state 喂给 `listChats`,于是「新建的对话拿 createdAt 顶上」那条
// 用例(24596a06,10-18)一直是绿的 —— 可真实链路上 `createdAt` 在 `saveState → coerce` 那一步
// 就被白名单丢掉了,`listChats` 永远拿不到它。被 mock 掉的正好是坏掉的那一层。
//
// 这里只桩**和这件事无关**的东西:electron(`app.getPath` 指向临时 userData)、项目注册表、
// 会话文件的 mtime(那是另一台机器上的 stat)、手机关标签那张表。store 本身一行不桩。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

let userData = ''
vi.mock('electron', () => ({
  app: { getPath: () => userData },
  BrowserWindow: { getAllWindows: () => [] },
  WebContentsView: class {},
  nativeTheme: { shouldUseDarkColors: false }
}))
vi.mock('./projects', () => ({
  listProjects: () => ({ projects: [{ id: 'p', name: '沙丘', dir: '/w/dune' }] }),
  currentProjectId: () => 'p',
  openProjectIds: () => null,
  remoteHarnessForPath: () => null
}))
/** 会话文件的 mtime:只有聊过的那段有(sessionId → ms)。 */
const mtimes = new Map<string, number>()
vi.mock('./session-repo', () => ({
  mtimesAt: (_dir: string, ids: string[]) => {
    const out = new Map<string, number>()
    for (const id of ids) {
      const ms = mtimes.get(id)
      if (ms !== undefined) out.set(id, ms)
    }
    return Promise.resolve(out)
  },
  countSessionsAt: () => Promise.resolve(0)
}))
vi.mock('./phone-tabs', () => ({
  recentRemoteTab: () => null,
  isTabClosing: () => false,
  pruneClosingTabs: () => {},
  closeRemoteTab: () => {},
  pendingTabMeta: () => undefined,
  unclaimedRemoteTabIds: () => []
}))

/** 每个用例重新求值 store(模块级 `pending` 缓存要清)和吃它的 phone-chat。 */
async function fresh(): Promise<{ store: typeof import('./store'); chat: typeof import('./phone-chat') }> {
  vi.resetModules()
  return { store: await import('./store'), chat: await import('./phone-chat') }
}

beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), 'selena-phone-list-'))
  mtimes.clear()
})
afterEach(() => {
  rmSync(userData, { recursive: true, force: true })
})

// 昨天聊过的那段:有会话文件,时间来自 mtime。
const OLD_AT = Date.parse('2026-11-06T10:00:00.000Z')
// 刚建出来、一句话还没发:没有 sessionId、没有会话文件 —— 只有 createdAt 说得出它是什么时候的。
const NEW_AT = '2026-11-07T08:00:00.000Z'
// 两条都在当前项目里:排序只剩「按时间」这一个条件,别让「当前项目排前面」替它把顺序排对了。
const tabs = [
  { id: 'tab-old', title: '昨天那段', projectId: 'p', sessionId: 'sess-old', log: [{ id: 1, kind: 'user', text: '在吗' }], createdAt: '2026-11-01T00:00:00.000Z' },
  { id: 'tab-new', title: null, projectId: 'p', sessionId: null, log: [], createdAt: NEW_AT }
]

describe('手机对话列表:新建、还没发过话的那段排最前(B17,真 store)', () => {
  it('同一个进程里:渲染层 store.save 之后马上列 —— 读到的是 coerce 过的 pending', async () => {
    const { store, chat } = await fresh()
    mtimes.set('sess-old', OLD_AT)
    store.saveState({ tabs })
    const list = await chat.listChats()
    expect(list.map((c) => c.id)).toEqual(['tab-new', 'tab-old'])
    expect(list[0]?.at).toBe(Date.parse(NEW_AT))
  })

  it('★ 重启之后:真落盘再由新进程读回来,顺序不变', async () => {
    const first = await fresh()
    const { flushAllStores } = await import('./store-file')
    first.store.saveState({ tabs })
    flushAllStores()
    const { chat } = await fresh()
    mtimes.set('sess-old', OLD_AT)
    const list = await chat.listChats()
    expect(list.map((c) => c.id)).toEqual(['tab-new', 'tab-old'])
    expect(list[0]?.at).toBe(Date.parse(NEW_AT))
  })
})
