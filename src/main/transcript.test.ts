// `readSessionTranscript` —— 历史会话恢复出来的那份 TranscriptItem[]。
//
// 这一组盯的是 2026-08-19 那次「历史会话顶部工具条缺格 / 图看不到」的修复:会话导航条上
// ↩ 回退、⛁ 文件改动、以及提问里的图,三样在实时会话里有、在历史里没有,根因全在这个解析器
// **少给了字段**。所以测的不是"能不能解析",而是那几个字段**在什么条件下给、什么条件下不给**
// —— 门槛给错的代价是界面上摆一颗点下去必失败的按钮。
//
// homedir 被换成临时目录(解析器靠它找 `~/.claude/projects/<any>/<id>.jsonl`),
// `./images` 与 `electron` 一并挡掉:这一组不验落盘,那是 images.test.ts 的活。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

let home = ''
vi.mock('node:os', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:os')>()
  return { ...real, homedir: () => home }
})

/** 落盘那一步换成"记一笔就回一个引用" —— 内容寻址的真身在 images.test.ts 里验。 */
const saved: Array<{ bytes: string; mediaType: string }> = []
/** 置 true 模拟 saveImageBytes 拒收(格式/大小不合)⇒ 调用方该退回「🖼 ×N」占位。 */
let saveRejects = false
vi.mock('./images', () => ({
  saveImageBytes: (buf: Buffer, mediaType: string) => {
    if (saveRejects) return null
    saved.push({ bytes: buf.toString('utf8'), mediaType })
    return { mediaType, id: `id-${saved.length}.png` }
  }
}))
vi.mock('electron', () => ({ app: { getPath: () => home } }))

import { listRecentTranscripts, readSessionTranscript, recentSessionsIn } from './transcript'

const SESSION = 'sess-under-test'

/** 把若干行对象写成一份 jsonl,放到解析器找得到的地方。 */
function writeTranscript(lines: unknown[]): void {
  const dir = join(home, '.claude', 'projects', '-some-project')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${SESSION}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n'), 'utf8')
}

const userLine = (uuid: string, content: unknown): unknown => ({ type: 'user', uuid, message: { content } })
const snapshotLine = (messageId: string): unknown => ({
  type: 'file-history-snapshot',
  messageId,
  snapshot: { trackedFileBackups: {} }
})
const toolUseLine = (id: string, name: string, input: unknown): unknown => ({
  type: 'assistant',
  uuid: `a-${id}`,
  message: { content: [{ type: 'tool_use', id, name, input }] }
})

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'selena-transcript-'))
  saved.length = 0
  saveRejects = false
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

describe('rewindUuid —— 哪条提问能回退', () => {
  it('只给有 file-history-snapshot 的那条,快照行在它后面也认', () => {
    writeTranscript([
      userLine('u-1', '第一问'),
      // 快照行**排在对应 user 行之后** —— 解析器必须先整份预扫一遍才拿得到这个门槛。
      snapshotLine('u-1'),
      userLine('u-2', '第二问')
    ])
    const items = readSessionTranscript(SESSION)
    expect(items).toEqual([
      { kind: 'user', text: '第一问', rewindUuid: 'u-1' },
      { kind: 'user', text: '第二问' }
    ])
  })

  it('数组正文的提问同样带 rewindUuid', () => {
    writeTranscript([userLine('u-1', [{ type: 'text', text: '数组形状的一问' }]), snapshotLine('u-1')])
    expect(readSessionTranscript(SESSION)).toEqual([{ kind: 'user', text: '数组形状的一问', rewindUuid: 'u-1' }])
  })

  it('会话里那些不是真提问的 user 行:命令回声跳过、meta/子代理跳过', () => {
    writeTranscript([
      { type: 'user', uuid: 'u-noise', message: { content: '<command-name>/compact</command-name>' } },
      snapshotLine('u-noise'),
      { type: 'user', uuid: 'u-meta', isMeta: true, message: { content: '系统塞的' } },
      { type: 'user', uuid: 'u-sub', isSidechain: true, message: { content: '子代理在说话' } },
      userLine('u-real', '这才是我问的'),
      snapshotLine('u-real')
    ])
    expect(readSessionTranscript(SESSION)).toEqual([{ kind: 'user', text: '这才是我问的', rewindUuid: 'u-real' }])
  })
})

describe('tool.change —— ⛁「这一轮改了什么」的地面真相', () => {
  it('Edit 带出 old→new,和实时会话同一个 fileChangeFor', () => {
    writeTranscript([
      toolUseLine('t-1', 'Edit', { file_path: '/p/a.ts', old_string: 'let x = 1', new_string: 'const x = 2' })
    ])
    const [it] = readSessionTranscript(SESSION)
    expect(it).toMatchObject({
      kind: 'tool',
      tool: 'Edit',
      argSummary: 'a.ts',
      change: { filePath: '/p/a.ts', hunks: [{ oldText: 'let x = 1', newText: 'const x = 2' }] }
    })
  })

  it('Write 记成新建;不改文件的工具(Grep)不带 change', () => {
    writeTranscript([
      toolUseLine('t-1', 'Write', { file_path: '/p/new.ts', content: 'hello' }),
      toolUseLine('t-2', 'Grep', { pattern: 'foo' })
    ])
    const items = readSessionTranscript(SESSION)
    expect(items[0]).toMatchObject({
      kind: 'tool',
      tool: 'Write',
      change: { filePath: '/p/new.ts', created: true, hunks: [{ oldText: '', newText: 'hello' }] }
    })
    expect(items[1]).toMatchObject({ kind: 'tool', tool: 'Grep' })
    expect(items[1]).not.toHaveProperty('change')
  })

  it('tool_result 回填到对应那张卡上(输出 + 出错标记)', () => {
    writeTranscript([
      toolUseLine('t-1', 'Bash', { command: 'npm test' }),
      userLine('u-1', [{ type: 'tool_result', tool_use_id: 't-1', content: '1 failed', is_error: true }])
    ])
    const items = readSessionTranscript(SESSION)
    expect(items).toHaveLength(1) // 带 tool_result 的 user 行是工具输出,不是一条提问
    expect(items[0]).toMatchObject({ kind: 'tool', tool: 'Bash', output: '1 failed', isError: true })
  })
})

describe('提问里的图', () => {
  const imgBlock = (data: string): unknown => ({
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: Buffer.from(data).toString('base64') }
  })

  it('withImages 开:落进边车库,只回引用(不回 base64)', () => {
    writeTranscript([userLine('u-1', [{ type: 'text', text: '如图' }, imgBlock('PNGBYTES')])])
    const [it] = readSessionTranscript(SESSION, { withImages: true })
    expect(it).toEqual({ kind: 'user', text: '如图', imageData: [{ mediaType: 'image/png', id: 'id-1.png' }] })
    expect(saved).toEqual([{ bytes: 'PNGBYTES', mediaType: 'image/png' }])
    expect(JSON.stringify(it)).not.toContain('PNGBYTES') // 图的字节不过 IPC
  })

  it('默认不开 ⇒ 退回「🖼 ×N」占位,一次盘都不写', () => {
    writeTranscript([userLine('u-1', [{ type: 'text', text: '如图' }, imgBlock('A'), imgBlock('B')])])
    expect(readSessionTranscript(SESSION)).toEqual([{ kind: 'user', text: '如图', images: 2 }])
    expect(saved).toEqual([])
  })

  it('开了但一张都存不下 ⇒ 也退回占位(两个字段不同时给)', () => {
    saveRejects = true
    writeTranscript([userLine('u-1', [{ type: 'text', text: '如图' }, imgBlock('A')])])
    expect(readSessionTranscript(SESSION)).toEqual([{ kind: 'user', text: '如图', images: 1 }])
  })

  it('只有图没有字也留下这一条 —— 那也是一次提问', () => {
    writeTranscript([userLine('u-1', [imgBlock('A')]), snapshotLine('u-1')])
    const [it] = readSessionTranscript(SESSION, { withImages: true })
    expect(it).toEqual({
      kind: 'user',
      text: '',
      rewindUuid: 'u-1',
      imageData: [{ mediaType: 'image/png', id: 'id-1.png' }]
    })
  })
})

describe('防御性解析', () => {
  it('坏行、空行、认不出的类型一律跳过,不抛', () => {
    const dir = join(home, '.claude', 'projects', '-some-project')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, `${SESSION}.jsonl`),
      ['{ 这不是 json', '', JSON.stringify({ type: 'summary', summary: '标题' }), JSON.stringify(userLine('u-1', '活下来的一问'))].join('\n'),
      'utf8'
    )
    expect(readSessionTranscript(SESSION)).toEqual([{ kind: 'user', text: '活下来的一问' }])
  })

  it('找不到那份 jsonl ⇒ 空数组', () => {
    expect(readSessionTranscript('no-such-session')).toEqual([])
  })

  it('会话 id 里的路径穿越被挡掉', () => {
    expect(readSessionTranscript('../../etc/passwd')).toEqual([])
  })
})

// `listRecentTranscripts`(扫整棵 projects 树)与 `recentSessionsIn`(只扫一个项目)—— 它们
// 是 episodic 索引和秘书日扫的**候选集**来源。这一组盯的是"少报一条"那一侧:控制面的水位按
// session_id 记,所以静默漏掉的那段**以后每一轮都还是漏的**(表现是「明明聊过却查不到」)。
describe('最近动过哪些会话', () => {
  /** 往 `~/.claude/projects/<slug>/` 里放一份记录,并把 mtime 钉住。 */
  const seed = (slug: string, id: string, mtimeMs: number): string => {
    const dir = join(home, '.claude', 'projects', slug)
    mkdirSync(dir, { recursive: true })
    const p = join(dir, `${id}.jsonl`)
    writeFileSync(p, '{}', 'utf8')
    utimesSync(p, mtimeMs / 1000, mtimeMs / 1000)
    return p
  }

  it('recentSessionsIn 只看这个项目自己的目录,新的在前', async () => {
    seed('-w-dune', 'old', 1000)
    seed('-w-dune', 'new', 3000)
    seed('-w-other', 'theirs', 3000)
    expect(await recentSessionsIn('/w/dune', 0)).toEqual([
      { sessionId: 'new', mtimeMs: 3000 },
      { sessionId: 'old', mtimeMs: 1000 }
    ])
  })

  it('sinceMs 之前的不算;恰好等于算在里面', async () => {
    seed('-w-dune', 'before', 1000)
    seed('-w-dune', 'edge', 2000)
    expect((await recentSessionsIn('/w/dune', 2000)).map((r) => r.sessionId)).toEqual(['edge'])
  })

  it('这个项目还没聊过(目录不存在)⇒ 空数组,不抛', async () => {
    expect(await recentSessionsIn('/w/never-touched', 0)).toEqual([])
  })

  it('listRecentTranscripts 扫**所有**项目目录 —— 包括没登记成 Selena 项目的那些', async () => {
    // ★ 这条是刻意的:`~/.claude/projects/` 下有一批目录是他在终端里随手 `claude` 出来的。
    //   改成按 `listProjects()` 逐项目枚举会把它们全丢掉,而那正是"少了一整批历史"本身。
    seed('-w-dune', 'a', 1000)
    seed('-random-dir-nobody-registered', 'b', 3000)
    expect((await listRecentTranscripts(0)).map((r) => r.sessionId)).toEqual(['b', 'a'])
  })

  it('.jsonl 之外的文件、以及名字不安全的(含 `..`)一律跳过', async () => {
    // 报上去的 id 会被调用方原样递回 `transcriptAt`,那一侧认 `..` 就拒 ⇒ 每一轮都冒一句
    // 假的「读不到正文」(水位也不会推进)。宁可这里就不提它。
    seed('-w-dune', 's-1', 3000)
    const dir = join(home, '.claude', 'projects', '-w-dune')
    writeFileSync(join(dir, 'README.md'), 'x', 'utf8')
    writeFileSync(join(dir, 'a..b.jsonl'), 'x', 'utf8')
    expect((await recentSessionsIn('/w/dune', 0)).map((r) => r.sessionId)).toEqual(['s-1'])
    expect((await listRecentTranscripts(0)).map((r) => r.sessionId)).toEqual(['s-1'])
  })
})
