// @vitest-environment jsdom
//
// 记、跳、列(./bookmark-commands.ts)。App 那头的动作全是假件:这儿管的是先对上再动身、
// 没了怎么说、什么时候该问删不删。

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Bookmark, ChatAt, Said } from './bookmarks'
import type { BookmarkHost } from './bookmark-commands'

const said: string[] = []
vi.mock('./echo', () => ({ message: (s: string) => void said.push(s) }))
/** 底栏里答的是什么。没给就是把预填的那个原样交上去。 */
let typed: string | null | undefined
let asked: { initial?: string; candidates?: readonly string[] } = {}
vi.mock('./minibuffer', () => ({
  readString: async (o: typeof asked) => ((asked = o), typed === undefined ? (o.initial ?? null) : typed)
}))
vi.stubGlobal('requestAnimationFrame', (f: () => void) => (f(), 0))
Object.assign(window, { api: { platform: 'darwin' } })
const { bookmarkSource, chatBookmark, jumpBookmark, listBookmarks, setBookmark } = await import('./bookmark-commands')

const CODE: Bookmark = { name: '入口', kind: 'code', path: 'src/a.ts', line: 2, text: 'go()' }
const DOC: Bookmark = { name: '方案', kind: 'file', path: 'docs/a.md', anchor: '第二节', heading: '第二节' }
const CHAT: Bookmark = { name: '那句', kind: 'chat', sessionId: 's1', title: '改键位', who: 'user', uuid: '', text: '继续', nth: 0, offset: 3 }

let list: readonly Bookmark[]
/** 各项动作按发生的先后记下来。 */
let did: string[]
let files: Record<string, string>
let yes: boolean

const host = (over: Partial<BookmarkHost> = {}): BookmarkHost => ({
  all: () => list,
  save: (change) => void (list = change(list)),
  ask: vi.fn(async (title: string) => (did.push(`问:${title}`), yes)),
  leave: () => void did.push('动身'),
  read: async (path) => (path in files ? { content: files[path], truncated: false } : null),
  connected: async () => true,
  openCode: (path, line) => void did.push(`代码 ${path}:${line}`),
  docAtHand: () => null,
  openDoc: (path, anchor) => void did.push(`文档 ${path}#${anchor}`),
  chatAtHand: () => null,
  openTab: () => null,
  transcript: async () => ({ items: null }),
  showSaid: (tab: string | null, at: ChatAt) => void did.push(`对话 ${tab ?? '重开'} ${at.sessionId}`),
  ...over
})
const jump = async (b: Bookmark, over?: Partial<BookmarkHost>): Promise<void> => {
  list = [b]
  typed = b.name
  await jumpBookmark(host(over))
}

beforeEach(() => {
  said.length = 0
  did = []
  list = []
  files = { 'src/a.ts': 'a\ngo()\nb', 'docs/a.md': '# 头\n\n## 第二节\n\n字' }
  yes = false
  typed = undefined
  asked = {}
})

describe('记', () => {
  const at = { kind: 'code', path: 'src/a.ts', line: 2, text: 'go()' } as const

  it('名字预填好,回车就记下;同名的换到这儿来,并且说清是换了', async () => {
    await setBookmark(host(), at)
    expect(asked.initial).toBe('a.ts:2')
    expect(list).toEqual([{ ...at, name: 'a.ts:2' }])
    typed = 'a.ts:2'
    await setBookmark(host(), { ...at, line: 9 })
    expect(list).toEqual([{ ...at, line: 9, name: 'a.ts:2' }])
    expect(said).toEqual(['记下了书签「a.ts:2」', '「a.ts:2」改成记这儿了'])
  })

  it('取消、空名字:不记;记不了的地方说为什么,不问名字', async () => {
    typed = null
    await setBookmark(host(), at)
    typed = '  '
    await setBookmark(host(), at)
    asked = {}
    await setBookmark(host(), '这儿记不了')
    expect(asked).toEqual({})
    expect(list).toEqual([])
    expect(said).toEqual(['这儿记不了'])
  })
})

describe('跳:代码', () => {
  it('原样还在:先记下此刻这一处再打开,不多话', async () => {
    await jump(CODE)
    expect(did).toEqual(['动身', '代码 src/a.ts:2'])
    expect(said).toEqual([])
  })

  it('★ 行号错位了:跳到那一行现在的位置,说一声,书签跟着改过来', async () => {
    files['src/a.ts'] = `// 新\n// 新\n${files['src/a.ts']}`
    await jump(CODE)
    expect(did).toEqual(['动身', '代码 src/a.ts:4'])
    expect(said[0]).toContain('第 4 行')
    expect(list).toEqual([{ ...CODE, line: 4 }])
  })

  it('★ 那一行没了、文件没了:不硬跳,说没的是什么、问删不删;答应了才删', async () => {
    files['src/a.ts'] = 'a\nb'
    await jump(CODE)
    expect(did).toEqual([expect.stringMatching(/^问:.*a\.ts 里已经没有这一行了:go\(\)/)])
    expect(list).toEqual([CODE])

    did = []
    yes = true
    delete files['src/a.ts']
    await jump(CODE)
    expect(did).toEqual(['问:没有 src/a.ts 这个文件了'])
    expect(list).toEqual([])
    expect(said).toEqual(['删掉了书签「入口」'])
  })

  it('★ 节点没连上不等于没了(读出来同样是空的):只说读不到,不问删', async () => {
    await jump(CODE, { read: async () => null, connected: async () => false })
    await jump(CODE, { read: async () => null, connected: async () => Promise.reject(new Error('断了')) })
    expect(did).toEqual([])
    expect(said).toEqual(['读不到 src/a.ts:节点没连上', '读不到 src/a.ts:断了'])
  })

  it('太大读不全:没法核对,照记下的行号去', async () => {
    await jump(CODE, { read: async () => ({ content: '', truncated: true }) })
    expect(did).toEqual(['动身', '代码 src/a.ts:2'])
  })
})

describe('跳:文档', () => {
  it('那一节还在:打开到那一节', async () => {
    await jump(DOC)
    expect(did).toEqual(['动身', '文档 docs/a.md#第二节'])
  })

  it('★ 那一节删了、改名了:问删不删', async () => {
    files['docs/a.md'] = '# 头\n\n## 第三节'
    await jump(DOC)
    expect(did).toEqual(['问:a.md 里已经没有「第二节」这一节了'])
  })

  it('太大读不全:没法核对,只管打开', async () => {
    await jump(DOC, { read: async () => ({ content: '', truncated: true }) })
    expect(did).toEqual(['动身', '文档 docs/a.md#第二节'])
  })

  it('没记着哪一节、网页:只管打开', async () => {
    files['docs/a.html'] = '<h2 id="b">b</h2>'
    await jump({ ...DOC, anchor: '', heading: '' } as Bookmark)
    await jump({ ...DOC, path: 'docs/a.html' } as Bookmark)
    expect(did).toEqual(['动身', '文档 docs/a.md#', '动身', '文档 docs/a.html#第二节'])
  })
})

describe('跳:对话', () => {
  const items: Said[] = [{ kind: 'user', text: '继续' }]
  const other: Said[] = [{ kind: 'user', text: '别的' }]
  const onDisk = (it: Said[] | null, error?: string): Partial<BookmarkHost> => ({ transcript: vi.fn(async () => ({ items: it, error })) })

  it('开着:切过去,不去读盘;没开着:盘上有就重新打开', async () => {
    const disk = onDisk(items)
    await jump(CHAT, { ...disk, openTab: () => ({ id: 'tab-2', items }) })
    expect(disk.transcript).not.toHaveBeenCalled()
    await jump(CHAT, disk)
    expect(did).toEqual(['动身', '对话 tab-2 s1', '动身', '对话 重开 s1'])
  })

  it('★ 对话没了、那一条没了:问删不删', async () => {
    await jump(CHAT, onDisk(null))
    await jump(CHAT, onDisk(other))
    await jump(CHAT, { ...onDisk(other), openTab: () => ({ id: 'tab-2', items: other }) })
    expect(did).toEqual([
      '问:对话「改键位」已经不在了',
      '问:对话「改键位」里已经没有这一条了:继续',
      '问:对话「改键位」里已经没有这一条了:继续'
    ])
  })

  it('★ 标签里没有、盘上有(正在载入、刚回退过):不说它没了,也不问删', async () => {
    await jump(CHAT, { ...onDisk(items), openTab: () => ({ id: 'tab-2', items: [{ kind: 'notice', text: '正在载入' }] }) })
    expect(did).toEqual([])
    expect(said[0]).toContain('等它载完再跳')
  })

  it('★ 够不着存它的机器:原话说出来,不问删', async () => {
    await jump(CHAT, onDisk(null, '虚拟机没开'))
    await jump(CHAT, { transcript: async () => Promise.reject(new Error('断了')) })
    expect(did).toEqual([])
    expect(said).toEqual(['读不到对话「改键位」:虚拟机没开', '读不到对话「改键位」:断了'])
  })
})

describe('记对话里的一处', () => {
  const items = [
    { id: 11, kind: 'user', text: '问' },
    { id: 12, kind: 'assistant', text: '答' },
    { id: 13, kind: 'tool' }
  ]
  const chat = (log: HTMLElement | null, over = {}): Parameters<typeof chatBookmark>[0] => ({ sessionId: 's', title: 't', items, log, ...over })
  /** 每条 100px 高,视口 200px 高,顶上滚掉了 `scrolled`。 */
  const draw = (scrolled: number): HTMLElement => {
    document.body.innerHTML = `<div class="chat__log" tabindex="-1">${items.map((m) => `<div class="chat__row" data-row="${m.id}">字字字</div>`).join('')}</div>`
    const log = document.querySelector<HTMLElement>('.chat__log')!
    log.getBoundingClientRect = () => new DOMRect(0, 0, 100, 200)
    log.querySelectorAll<HTMLElement>('.chat__row').forEach((el, i) => (el.getBoundingClientRect = () => new DOMRect(0, i * 100 - scrolled, 100, 100)))
    return log
  }

  it('光标不在记录里:认眼前正中那一条', () => {
    expect(chatBookmark(chat(draw(0)))).toMatchObject({ who: 'assistant', text: '答', offset: 0 })
    expect(chatBookmark(chat(draw(-50)))).toMatchObject({ who: 'user', text: '问' })
  })

  it('正中那个字问得出来就连第几个字一起记;停在工具卡上记它前面那句,从头算起', () => {
    const log = draw(0)
    const at = (row: number): void => {
      const text = log.children[row].firstChild!
      document.caretRangeFromPoint = () => {
        const r = document.createRange()
        r.setStart(text, 2)
        return r
      }
    }
    at(0)
    expect(chatBookmark(chat(log))).toMatchObject({ text: '问', offset: 2 })
    at(2)
    expect(chatBookmark(chat(log))).toMatchObject({ text: '答', offset: 0 })
    delete (document as { caretRangeFromPoint?: unknown }).caretRangeFromPoint
  })

  it('还没发过话、一句都没有:说为什么记不了', () => {
    expect(chatBookmark(null)).toMatch(/没发过话/)
    expect(chatBookmark(chat(null, { sessionId: null }))).toMatch(/没发过话/)
    expect(chatBookmark(chat(null, { items: [{ id: 1, kind: 'notice', text: '载入中' }] }))).toMatch(/没有能记的话/)
  })
})

describe('打名字、列表', () => {
  it('候选是名字,最近记的在最前;一枚都没有就说一句', async () => {
    list = [CODE, DOC]
    typed = null
    await jumpBookmark(host())
    expect(asked.candidates).toEqual(['入口', '方案'])
    list = []
    await jumpBookmark(host())
    listBookmarks(host())
    expect(said).toHaveLength(2)
    expect(said[0]).toContain('还没有书签')
  })

  it('★ 列表:按名字和内容都搜得到,删掉之后再问就没有它', () => {
    list = [CODE, DOC, CHAT]
    const src = bookmarkSource(host())
    const names = (q: string): string[] => (src.candidates(q) as Bookmark[]).map((b) => b.name)
    expect(names('')).toEqual(['入口', '方案', '那句'])
    expect(names('go()')).toEqual(['入口'])
    src.actions.find((a) => a.label === '删掉')!.run([CODE, DOC])
    expect(names('')).toEqual(['那句'])
    expect(said).toEqual(['删掉了 2 枚书签'])
  })

  it('改名:撞上别人的名字就不改', async () => {
    list = [CODE, DOC]
    const rename = bookmarkSource(host()).actions.find((a) => a.label === '改名')!
    typed = '方案'
    await rename.run([CODE])
    expect(list.map((b) => b.name)).toEqual(['入口', '方案'])
    expect(said[0]).toContain('没改')
    typed = '主入口'
    await rename.run([CODE])
    expect(list.map((b) => b.name)).toEqual(['主入口', '方案'])
  })
})
