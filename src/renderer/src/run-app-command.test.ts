// @vitest-environment jsdom
//
// ⌥M 那批「没有前置条件、在哪儿都按得动」的命令落到哪儿(./run-app-command.ts)。
// 路径怎么写、下一处诊断是哪一处,在 app-commands.test.ts;这儿管的是:手上的是哪个文件、
// 没东西可做时说没说话、有副作用的那几条该不该动手。

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { currentMessage, resetEcho } from './echo'
import { registerLocalRunner, type LocalPlace } from './local-command'
import type { AppCommandHost } from './run-app-command'
import type { DiagSpot } from './app-commands'
import type { Bookmark } from './bookmarks'

const writeText = vi.fn()
const clockOut = vi.fn()
const openInApp = vi.fn()
const reveal = vi.fn(async (..._: unknown[]) => true)
const quick = vi.fn()
const lookUpWord = vi.fn()
/** 主进程那条通道上的监听,按登记先后。 */
const sent: (() => void)[] = []
vi.stubGlobal('requestAnimationFrame', (f: () => void) => (f(), 0))
Object.assign(window, { api: { platform: 'darwin', clipboard: { writeText, readText: async () => '' }, tasks: { clockOut }, fs: { openInApp, reveal }, run: { quick }, browser: { lookUpWord }, shortcuts: { noteLocalCommand: vi.fn(), onAppCommand: (f: () => void) => void sent.push(f), onRepeat: vi.fn(), onLeader: vi.fn() } } })
vi.mock('./minibuffer', async (orig) => ({ ...(await orig<object>()), readString: async (o: { initial?: string }) => o.initial ?? null }))
const { runAppCommand, searchDirAtHand, textAtHand } = await import('./run-app-command')
const { killText } = await import('./kill-ring')
const { pushDigit, pushUniversal, startCommandArgs } = await import('./prefix-arg')

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T
/** 代码里光标在哪;null = 那块编辑器里没有文件。 */
let place: LocalPlace | null
let h: AppCommandHost & Record<string, unknown>
let marks: readonly Bookmark[]

const host = (over: Partial<AppCommandHost> = {}): typeof h =>
  Object.assign(
    {
      projectId: 'p1',
      projectDir: '/w/app',
      remote: false,
      toRel: (p: string) => p.replace('/w/app/', ''),
      openFile: () => ({ path: 'src/open.ts', dirty: false, root: null }),
      covered: () => false,
      fileShown: () => true,
      rename: vi.fn(),
      trash: vi.fn(),
      copy: vi.fn(),
      composer: () => $<HTMLTextAreaElement>('box'),
      attach: vi.fn(),
      noteJump: vi.fn(),
      lastTab: () => false,
      undoPanels: () => false,
      diagnostics: () => [],
      codeSpot: () => null,
      jumpTo: vi.fn(),
      showDiagnostics: () => false,
      running: [],
      aiRunning: false,
      stop: vi.fn(),
      pickToStop: vi.fn(),
      rerun: () => false,
      clock: null,
      gotoClock: vi.fn(),
      clockIn: vi.fn(),
      clockCancel: vi.fn(),
      saveOpen: vi.fn(async () => true),
      runNow: vi.fn(),
      editString: vi.fn(),
      links: { tag: vi.fn(), ask: vi.fn(async () => true), from: null },
      bookmarks: {
        all: () => marks,
        save: (change) => void (marks = change(marks)),
        docAtHand: () => null,
        chatAtHand: () => ({ sessionId: 's', title: '改键位', items: [{ id: 1, kind: 'user', text: '继续' }], log: null })
      } as Partial<AppCommandHost['bookmarks']> as AppCommandHost['bookmarks']
    },
    over
  )

beforeEach(() => {
  marks = []
  resetEcho()
  vi.clearAllMocks()
  document.body.innerHTML = `
    <textarea id="box"></textarea>
    <div id="code"><textarea id="mon"></textarea></div>
    <div><div class="ftree__row ftree__row--dir" data-rel="src/lib" tabindex="0" id="dir"></div></div>
    <div data-root="/mac/app-verify"><div class="ftree__row" data-rel="out/a.png" tabindex="0" id="mirror"></div></div>
    <div tabindex="0" id="answer"></div>`
  place = { path: 'src/a.ts', line: 42, column: 3, selection: null, text: 'parseAll' }
  registerLocalRunner($('code'), { run: () => 'unknown', where: () => place })
  h = host()
})

const said = (): string => currentMessage()
/** 写剪贴板前先收一遍外头剪来的(kill-ring.ts),要等它走完。 */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r))
const copied = async (): Promise<string | undefined> => (await settle(), writeText.mock.lastCall?.[0])

describe('手上的是哪个文件', () => {
  it('光标在代码里:那一份,带行号', async () => {
    $('mon').focus()
    runAppCommand('copy-path-relative-line', 1, h)
    expect(await copied()).toBe('src/a.ts:42')
    expect(said()).toBe('已复制 src/a.ts:42')
  })

  it('光标在文件树上:那一行,不管右边开着哪个', async () => {
    $('dir').focus()
    runAppCommand('copy-path', 1, h)
    expect(await copied()).toBe('/w/app/src/lib')
  })

  it('路径:行:列 —— 列也从光标来;光标不在代码里就只有路径,说一句', async () => {
    $('mon').focus()
    runAppCommand('copy-path-line-column', 1, h)
    expect(await copied()).toBe('/w/app/src/a.ts:42:3')
    $('box').focus()
    runAppCommand('copy-path-line-column', 1, h)
    expect(await copied()).toBe('/w/app/src/open.ts')
    expect(said()).toContain('没有行号')
  })

  it('都不在:右侧开着的那个;要行号就说没有', async () => {
    $('box').focus()
    runAppCommand('copy-path-line', 1, h)
    expect(await copied()).toBe('/w/app/src/open.ts')
    expect(said()).toContain('没有行号')
  })

  it('★ 验证镜像里的路径从镜像目录写起,不冒充项目里的', async () => {
    $('mirror').focus()
    runAppCommand('copy-path', 1, h)
    expect(await copied()).toBe('/mac/app-verify/out/a.png')
    $('mon').focus()
    runAppCommand('copy-path', 1, host({ openFile: () => ({ path: 'src/a.ts', dirty: false, root: '/mac/app-verify' }) }))
    expect(await copied()).toBe('/mac/app-verify/src/a.ts')
  })

  it('★ 前后都是 ⌃K 剪的字:三段各是各的,路径不接在哪一段上', async () => {
    $('mon').focus()
    killText('先剪的')
    runAppCommand('copy-path-name', 1, h)
    expect(await copied()).toBe('a.ts')
    killText('后剪的')
    expect(await copied()).toBe('后剪的')
  })

  it('★ 光标在没有文件的一段字里(工具详情、批量编辑):说一句,不去动右侧那个看不见的文件', async () => {
    place = { ...place!, path: null, selection: { from: 1, to: 2 } }
    $('mon').focus()
    for (const cmd of ['copy-path', 'rename-file', 'delete-file', 'send-to-chat'] as const) {
      resetEcho()
      runAppCommand(cmd, 1, h)
      expect(said(), cmd).toContain('对不上这个项目里的哪个文件')
    }
    await settle()
    for (const f of [writeText, h.rename, h.trash, h.attach]) expect(f).not.toHaveBeenCalled()
    expect($<HTMLTextAreaElement>('box').value).toBe('')
  })

  it('★ 草稿纸、待办这类盖着:说一句,右侧那个看不见的文件一下都不碰', async () => {
    h = host({ covered: () => true })
    $('answer').focus()
    for (const cmd of [
      'copy-path', 'copy-path-line', 'copy-path-line-column', 'copy-path-dir', 'rename-file', 'delete-file',
      'copy-file', 'open-externally', 'reveal-in-finder', 'send-to-chat'
    ] as const) {
      resetEcho()
      runAppCommand(cmd, 1, h)
      expect(said(), cmd).toBe('眼前这一块不是文件')
    }
    await settle()
    for (const f of [writeText, h.rename, h.trash, h.copy, h.attach, openInApp, reveal]) expect(f).not.toHaveBeenCalled()
    expect(searchDirAtHand(h)).toEqual({ note: '眼前这一块不是文件' })
  })

  it('不知道项目在哪、没有文件:都说一句,剪贴板不动', async () => {
    runAppCommand('copy-path', 1, host({ projectDir: '' }))
    expect(said()).toContain('绝对路径')
    runAppCommand('copy-path', 1, host({ openFile: () => null }))
    expect(said()).toBe('没有打开的文件')
    await settle()
    expect(writeText).not.toHaveBeenCalled()
  })
})

describe('用系统的程序打开(⌃C o)', () => {
  const opened = (): unknown[] => openInApp.mock.lastCall ?? []

  it('树上那一行、代码里、右侧开着的:都按项目里的路径交出去', () => {
    $('dir').focus()
    runAppCommand('open-externally', 1, h)
    expect(opened()).toEqual(['src/lib', 'p1'])
    $('mon').focus()
    runAppCommand('open-externally', 1, h)
    expect(opened()).toEqual(['src/a.ts', 'p1'])
    $('box').focus()
    runAppCommand('open-externally', 1, host({ openFile: () => ({ path: 'src/open.ts', dirty: true, root: null }) }))
    expect(opened()).toEqual(['src/open.ts', 'p1'])
    expect(said()).toContain('没存的改动')
  })

  it('★ 项目在另一台机器上就打不开,说一句;验证镜像在这台机器上,照样打得开', () => {
    const far = host({ remote: true })
    $('mon').focus()
    runAppCommand('open-externally', 1, far)
    expect(openInApp).not.toHaveBeenCalled()
    expect(said()).toContain('打不开')
    $('mirror').focus()
    runAppCommand('open-externally', 1, far)
    expect(opened()).toEqual(['/mac/app-verify/out/a.png', 'p1'])
  })

  it('★ 验证镜像里的文件夹:主进程只认镜像里的文件,别报成打开了', () => {
    $('mirror').classList.add('ftree__row--dir')
    $('mirror').focus()
    runAppCommand('open-externally', 1, h)
    expect(openInApp).not.toHaveBeenCalled()
    expect(said()).toContain('打不开')
  })
})

describe('在访达里显示(⌥M b f)', () => {
  it('树上那一行(目录也行)、代码里、右侧开着的:交出去的是项目里的路径', async () => {
    for (const [id, path] of [
      ['dir', 'src/lib'],
      ['mon', 'src/a.ts'],
      ['box', 'src/open.ts']
    ]) {
      $(id).focus()
      runAppCommand('reveal-in-finder', 1, h)
      await settle()
      expect(reveal).toHaveBeenLastCalledWith(path, 'p1')
      expect(said()).toBe(`在访达里显示 ${path}`)
    }
  })

  it('★ 开着的那份已经不在盘上了:访达不会动,照实说,不报成显示了', async () => {
    for (const answer of [async () => false, async () => Promise.reject(new Error('通道断了'))]) {
      resetEcho()
      reveal.mockImplementationOnce(answer)
      $('mon').focus()
      runAppCommand('reveal-in-finder', 1, h)
      await settle()
      expect(said()).toBe('盘上找不到「src/a.ts」,访达里显示不了')
    }
  })

  it('★ 项目在另一台机器上:这台的访达看不见它,说一句;验证镜像在这台机器上,照样显示', () => {
    const far = host({ remote: true })
    $('mon').focus()
    runAppCommand('reveal-in-finder', 1, far)
    expect(reveal).not.toHaveBeenCalled()
    expect(said()).toContain('执行节点')
    $('mirror').focus()
    runAppCommand('reveal-in-finder', 1, far)
    expect(reveal).toHaveBeenLastCalledWith('/mac/app-verify/out/a.png', 'p1')
  })

  it('没有文件就说一句', () => {
    $('box').focus()
    runAppCommand('reveal-in-finder', 1, host({ openFile: () => null }))
    expect(reveal).not.toHaveBeenCalled()
    expect(said()).toContain('没有打开的文件')
  })
})

describe('复制一份(⌥M f c)', () => {
  it('树上那一行、代码里那一份、右侧开着的', () => {
    for (const [id, path] of [
      ['mon', 'src/a.ts'],
      ['box', 'src/open.ts']
    ]) {
      $(id).focus()
      runAppCommand('copy-file', 1, h)
      expect(h.copy).toHaveBeenLastCalledWith(path)
    }
  })

  it('★ 目录、镜像里的:不动手,说清楚换哪条路', () => {
    for (const [id, why] of [
      ['dir', '复制副本'],
      ['mirror', '另存为']
    ]) {
      $(id).focus()
      runAppCommand('copy-file', 1, h)
      expect(said(), id).toContain(why)
    }
    expect(h.copy).not.toHaveBeenCalled()
  })
})

describe('⌥M s d 搜哪个目录', () => {
  const at = (id: string, over: Partial<AppCommandHost> = {}): unknown => ($(id).focus(), searchDirAtHand(host(over)))

  it('树上的目录就是它,文件是装着它的那一层;不在树上就是手上那份文件的', () => {
    expect(at('dir')).toEqual({ dir: 'src/lib' })
    expect(at('mon')).toEqual({ dir: 'src' })
    expect(at('box')).toEqual({ dir: 'src' })
  })

  it('项目根下的文件 = 整个项目', () => {
    expect(at('box', { openFile: () => ({ path: 'README.md', dirty: false, root: null }) })).toEqual({ dir: '' })
  })

  it('★ 镜像里的、项目外的、没有文件:说为什么搜不了,不悄悄改去搜整个项目', () => {
    expect(at('mirror')).toEqual({ note: expect.stringContaining('不是这个项目里的') })
    expect(at('box', { openFile: () => ({ path: '/etc/hosts', dirty: false, root: null }) })).toEqual({ note: expect.stringContaining('不是这个项目里的') })
    expect(at('box', { openFile: () => null })).toEqual({ note: '没有打开的文件' })
    place = { ...place!, path: null }
    expect(at('mon')).toEqual({ note: expect.stringContaining('对不上') })
  })
})

it('计时那两条交给 App 手上那一份', () => {
  runAppCommand('clock-in', 1, h)
  runAppCommand('clock-cancel', 1, h)
  expect(h.clockIn).toHaveBeenCalledTimes(1)
  expect(h.clockCancel).toHaveBeenCalledTimes(1)
})

describe('改名、删除', () => {
  it('项目里的:交给现成的那套(它自己会问)', () => {
    $('mon').focus()
    runAppCommand('rename-file', 1, h)
    runAppCommand('delete-file', 1, h)
    expect(h.rename).toHaveBeenCalledWith('src/a.ts')
    expect(h.trash).toHaveBeenCalledWith('src/a.ts')
  })

  it('★ 镜像里的、项目外的:不动手 —— 同名的那个在项目里可能真有', () => {
    $('mirror').focus()
    runAppCommand('delete-file', 1, h)
    expect(said()).toContain('不是这个项目里的文件')
    $('mon').focus()
    place = { ...place!, path: '/etc/hosts' }
    runAppCommand('delete-file', 1, h)
    runAppCommand('rename-file', 1, h)
    expect([h.trash, h.rename].map((f) => (f as ReturnType<typeof vi.fn>).mock.calls.length)).toEqual([0, 0])
  })
})

describe('⌥M c i', () => {
  const box = (): HTMLTextAreaElement => $('box')

  it('选中了代码:往输入框光标处写「路径:起-止」,挨着字就空一格,光标送过去', () => {
    box().value = '看下这段'
    box().setSelectionRange(4, 4)
    place!.selection = { from: 10, to: 20 }
    $('mon').focus()
    runAppCommand('send-to-chat', 1, h)
    expect(box().value).toBe('看下这段 src/a.ts:10-20 ')
    expect(document.activeElement).toBe(box())
    expect(h.attach).not.toHaveBeenCalled()
  })

  it('没选中:附加这个文件;文件树上附加那一行', () => {
    $('mon').focus()
    runAppCommand('send-to-chat', 1, h)
    expect(h.attach).toHaveBeenLastCalledWith('src/a.ts', false)
    $('dir').focus()
    runAppCommand('send-to-chat', 1, h)
    expect(h.attach).toHaveBeenLastCalledWith('src/lib', true)
  })

  it('有没存的改动:说清 AI 读到的是盘上那份', () => {
    $('mon').focus()
    runAppCommand('send-to-chat', 1, host({ openFile: () => ({ path: 'src/a.ts', dirty: true, root: null }) }))
    expect(said()).toContain('没存的改动')
  })

  it('★ 回答里选中了字:交给选中评论,它接了就不再附加文件', () => {
    $('answer').focus()
    const take = (e: KeyboardEvent): void => {
      if (e.metaKey && e.shiftKey && e.code === 'KeyM') e.preventDefault()
    }
    window.addEventListener('keydown', take, true)
    runAppCommand('send-to-chat', 1, h)
    expect(h.attach).not.toHaveBeenCalled()
    window.removeEventListener('keydown', take, true)
    runAppCommand('send-to-chat', 1, h)
    expect(h.attach).toHaveBeenCalledWith('src/open.ts', false)
  })

  it('镜像里的 AI 读不到,没有输入框也不行 —— 都说一句', () => {
    $('mirror').focus()
    runAppCommand('send-to-chat', 1, h)
    expect(said()).toContain('AI 读不到')
    runAppCommand('send-to-chat', 1, host({ composer: () => null }))
    expect(said()).toContain('没有输入框')
    expect(h.attach).not.toHaveBeenCalled()
  })
})

describe('诊断', () => {
  const spots: DiagSpot[] = [
    { path: 'a.ts', line: 3, column: 5, message: '甲\n第二行' },
    { path: 'a.ts', line: 3, column: 20, message: '乙' },
    { path: 'b.ts', line: 1, column: 1, message: '丙' }
  ]
  let at: { path: string; line: number; column: number } | null
  /** 跳过去之后光标在哪:别的文件只落得到行。 */
  const jumps = (land: (s: DiagSpot) => void = () => {}): typeof h =>
    host({ diagnostics: () => spots, codeSpot: () => at, jumpTo: vi.fn(land) })
  const landed = (host: typeof h): DiagSpot => (host.jumpTo as ReturnType<typeof vi.fn>).mock.lastCall![0]

  it('往下、往上,底栏报第几处和那句话', () => {
    at = { path: 'a.ts', line: 1, column: 1 }
    const w = jumps((s) => (at = s))
    runAppCommand('next-error', 1, w)
    expect(said()).toBe('诊断 1/3 · 甲')
    runAppCommand('next-error', 2, w)
    expect(landed(w)).toBe(spots[2])
    runAppCommand('previous-error', 1, w)
    expect(landed(w)).toBe(spots[1])
  })

  it('★ 连着按而文件还没打开、或者只落到了行:从刚跳的那一处接着数,不在原地打转', () => {
    at = { path: 'a.ts', line: 9, column: 1 }
    const slow = jumps()
    runAppCommand('previous-error', 1, slow)
    expect(landed(slow)).toBe(spots[1])
    runAppCommand('previous-error', 1, slow)
    expect(landed(slow)).toBe(spots[0])
    at = { path: 'c.ts', line: 1, column: 1 }
    const byLine = jumps((s) => (at = { ...s, column: 1 }))
    runAppCommand('next-error', 1, byLine)
    runAppCommand('next-error', 1, byLine)
    expect(landed(byLine)).toBe(spots[1])
  })

  it('★ 跳过去看了一眼又回到原处(⌥,):从光标这儿数起,不把刚才那条跳过去', () => {
    vi.useFakeTimers()
    const start = { path: 'a.ts', line: 1, column: 1 }
    at = start
    const w = jumps((s) => (at = s))
    runAppCommand('next-error', 1, w)
    at = start
    runAppCommand('next-error', 1, w)
    expect(landed(w)).toBe(spots[0])

    // 别的文件:打开那一会儿光标还在原处,到了就不作数了。
    const away = { path: 'a.ts', line: 9, column: 1 }
    at = away
    const slow = jumps((s) => setTimeout(() => (at = { ...s, column: 1 }), 200))
    runAppCommand('next-error', 1, slow)
    expect(landed(slow)).toBe(spots[2])
    vi.advanceTimersByTime(5000)
    at = away
    runAppCommand('next-error', 1, slow)
    expect(landed(slow)).toBe(spots[2])
    expect(slow.jumpTo).toHaveBeenCalledTimes(2)
    vi.useRealTimers()
  })

  it('到头了、一处都没有:说一句,不跳', () => {
    at = { path: 'b.ts', line: 1, column: 1 }
    const w = jumps()
    runAppCommand('next-error', 1, w)
    expect(said()).toBe('后面没有诊断了')
    expect(w.jumpTo).not.toHaveBeenCalled()
    runAppCommand('next-error', 1, h)
    expect(said()).toContain('没有可跳的诊断')
  })
})

describe('停命令、停表', () => {
  it('一条就停它,几条让人挑,只有 AI 起的指个路', () => {
    const [dev, test] = [{ id: 'dev', label: '开发服务' }, { id: 't', label: '单测' }]
    const one = host({ running: [dev], aiRunning: true })
    runAppCommand('stop-command', 1, one)
    expect(one.stop).toHaveBeenCalledWith('dev')
    expect(said()).toContain('开发服务')
    const two = host({ running: [dev, test] })
    runAppCommand('stop-command', 1, two)
    expect(two.pickToStop).toHaveBeenCalled()
    expect(two.stop).not.toHaveBeenCalled()
    runAppCommand('stop-command', 1, host({ aiRunning: true }))
    expect(said()).toContain('AI 起的')
    runAppCommand('stop-command', 1, h)
    expect(said()).toBe('这个项目没有正在跑的命令')
  })

  it('停表:报停了哪一条、这次多久;没停成也说', async () => {
    const w = host({ clock: { taskId: 'k', title: '写方案' } })
    clockOut.mockResolvedValueOnce({ start: '2026-01-01T10:00:00Z', end: '2026-01-01T11:18:30Z' })
    runAppCommand('clock-out', 1, w)
    await vi.waitFor(() => expect(said()).toBe('停了「写方案」的计时,这次 1h 18m'))
    clockOut.mockRejectedValueOnce(new Error('x'))
    runAppCommand('clock-out', 1, w)
    await vi.waitFor(() => expect(said()).toContain('没停下来'))
  })
})

it.each(['last-tab', 'layout-undo', 'describe-at-point', 'complete-at-point', 'goto-line', 'goto-last-change', 'view-lossage', 'next-error', 'previous-error', 'list-errors', 'rerun-command', 'stop-command', 'clock-out', 'clock-goto', 'bookmark-jump', 'bookmark-list'] as const)(
  '★ %s 没得做时说一句',
  (cmd) => {
    $('box').focus()
    runAppCommand(cmd, 1, h)
    expect(said()).not.toBe('')
  }
)

it('转到行:没给数字、光一个 ⌃U、给了数字,编辑器都分得开', () => {
  const run = vi.fn(() => 'done' as const)
  registerLocalRunner($('code'), { run, where: () => place })
  $('mon').focus()
  // 参数是命令从主进程送到的那一刻交过来的(prefix-arg.ts),所以得从那条通道进。
  startCommandArgs()
  sent.push(() => runAppCommand('goto-line', 1, h))
  const send = (): void => sent.forEach((f) => f())
  send()
  pushUniversal()
  send()
  pushUniversal()
  pushDigit(7)
  send()
  expect(run.mock.calls.map((c: unknown[]) => c[1])).toEqual([
    { n: 1, given: false, bare: false },
    { n: 4, given: true, bare: true },
    { n: 7, given: true, bare: false }
  ])
})

describe('⌃X r m 记的是哪一处', () => {
  const mark = async (over: Partial<AppCommandHost> = {}): Promise<Bookmark | undefined> => {
    marks = []
    resetEcho()
    runAppCommand('bookmark-set', 1, host(over))
    await settle()
    return marks[0]
  }
  /** 光标进到一块新画出来的地方。 */
  const enter = (html: string): void => {
    document.body.insertAdjacentHTML('beforeend', html)
    document.body.querySelector<HTMLElement>('[data-here]')!.focus()
  }

  it('代码里:那一行,带着原文', async () => {
    const lines = Array.from({ length: 50 }, (_, i) => `第 ${i + 1} 行`).join('\n')
    registerLocalRunner($('code'), { run: () => 'unknown', where: () => place, text: () => ({ text: () => lines }) as never })
    $('mon').focus()
    expect(await mark()).toEqual({ name: 'a.ts:42', kind: 'code', path: 'src/a.ts', line: 42, text: '第 42 行' })
  })

  it('文件树上:那个文件;目录、镜像里的说一句,不记', async () => {
    enter('<div class="ftree__row" data-rel="docs/a.md" tabindex="0" data-here></div>')
    expect(await mark()).toMatchObject({ kind: 'file', path: 'docs/a.md', anchor: '' })
    $('dir').focus()
    expect(await mark()).toBeUndefined()
    expect(said()).toContain('目录')
    $('mirror').focus()
    expect(await mark()).toBeUndefined()
    expect(said()).toContain('镜像')
  })

  it('★ 右侧正开着的是镜像里那份同名的:也不记', async () => {
    $('mon').focus()
    expect(await mark({ openFile: () => ({ path: 'src/a.ts', dirty: false, root: '/mac/app-verify' }) })).toBeUndefined()
    expect(said()).toContain('镜像')
  })

  it('文档里:停在哪一节,名字用那一节的标题', async () => {
    enter('<div data-layer="right"><div data-doc-path="docs/a.md"><h2 id="di-er-jie">第二节</h2><p tabindex="0" data-here></p></div></div>')
    const at = await mark({ bookmarks: { ...h.bookmarks, docAtHand: () => ({ path: 'docs/a.md', anchor: 'di-er-jie' }) } })
    expect(at).toEqual({ name: 'a.md › 第二节', kind: 'file', path: 'docs/a.md', anchor: 'di-er-jie', heading: '第二节' })
  })

  it('★ 右侧露着的不是文件(网页、方案):说一句,不拿藏在底下的那份、也不拿对话顶替', async () => {
    enter('<div data-layer="right"><button data-here></button></div>')
    expect(await mark()).toBeUndefined()
    expect(said()).toContain('这儿都不是')
  })

  it('★ 输入框里、哪儿都不在:眼前这条对话,不是右侧开着的那份', async () => {
    const bookmarks = { ...h.bookmarks, docAtHand: () => ({ path: 'docs/a.md', anchor: '' }) }
    enter('<div data-focus-region="composer"><textarea data-here></textarea></div>')
    expect(await mark({ bookmarks })).toMatchObject({ kind: 'chat', sessionId: 's', text: '继续' })
    ;(document.activeElement as HTMLElement).blur()
    expect(await mark({ bookmarks })).toMatchObject({ kind: 'chat' })
  })

  it('终端里:没有哪一处可记,不拿对话顶替', async () => {
    enter('<div data-focus-region="terminal"><textarea data-here></textarea></div>')
    expect(await mark()).toBeUndefined()
    expect(said()).toContain('这儿都不是')
  })
})

describe('⌥M * 拿什么去搜', () => {
  it('代码里的选区或词 / 输入框里的 / 页面上选中的', () => {
    $('mon').focus()
    expect(textAtHand()).toBe('parseAll')
    const box = $<HTMLTextAreaElement>('box')
    box.value = 'see fooBar now'
    box.focus()
    box.setSelectionRange(6, 6)
    expect(textAtHand()).toBe('fooBar')
    box.setSelectionRange(0, 3)
    expect(textAtHand()).toBe('see')
    $('answer').textContent = '网关超时'
    $('answer').focus()
    window.getSelection()!.selectAllChildren($('answer'))
    expect(textAtHand()).toBe('网关超时')
  })
})

describe('⌥M x x:跑手上这个文件', () => {
  const cmd = { id: 'quick::src/a.ts', label: 'a.ts' }
  beforeEach(() => void quick.mockReset().mockResolvedValue({ cmd }))

  it('★ 先把没存的存上再跑;存不上就不跑', async () => {
    $('mon').focus()
    const order: string[] = []
    h = host({ saveOpen: async () => !!order.push('存'), runNow: () => void order.push('跑') })
    runAppCommand('quickrun', 1, h)
    await settle()
    expect(quick.mock.calls).toEqual([['src/a.ts', null, 'p1']])
    expect(order).toEqual(['存', '跑'])
    h = host({ saveOpen: async () => false })
    runAppCommand('quickrun', 1, h)
    await settle()
    expect(quick).toHaveBeenCalledTimes(1)
    expect(h.runNow).not.toHaveBeenCalled()
  })

  it('选中了代码只跑那一段,不为它存盘', async () => {
    place = { ...place!, selection: { from: 3, to: 4 }, text: 'print(1)\nprint(2)' }
    $('mon').focus()
    runAppCommand('quickrun', 1, h)
    await settle()
    expect(quick.mock.calls).toEqual([['src/a.ts', 'print(1)\nprint(2)', 'p1']])
    expect(h.saveOpen).not.toHaveBeenCalled()
    expect(h.runNow).toHaveBeenCalledWith(cmd)
  })

  it('光标不在代码里:跑右侧开着的那个;在文件树上:跑那一行,目录说一句', async () => {
    $('box').focus()
    runAppCommand('quickrun', 1, h)
    await settle()
    expect(quick.mock.lastCall?.[0]).toBe('src/open.ts')
    $('dir').focus()
    runAppCommand('quickrun', 1, h)
    await settle()
    expect(said()).toContain('这是个目录')
    expect(quick).toHaveBeenCalledTimes(1)
  })

  it('★ 那份文件藏在网页、方案或者 Git 状态页底下:不替人跑;光标在文件树上的不受影响', async () => {
    h = host({ fileShown: () => false })
    $('box').focus()
    runAppCommand('quickrun', 1, h)
    await settle()
    expect(said()).toBe('「open.ts」没露在眼前 —— 先切到它再跑')
    expect(h.saveOpen).not.toHaveBeenCalled()
    expect(quick).not.toHaveBeenCalled()
    $('dir').classList.remove('ftree__row--dir')
    $('dir').focus()
    runAppCommand('quickrun', 1, h)
    await settle()
    expect(quick.mock.lastCall?.[0]).toBe('src/lib')
  })

  it('★ 镜像里的、项目外的不跑', async () => {
    $('mirror').focus()
    runAppCommand('quickrun', 1, h)
    await settle()
    expect(said()).toContain('不是这个项目里的文件')
    $('mon').focus()
    place = { ...place!, path: '/etc/x.py' }
    runAppCommand('quickrun', 1, h)
    await settle()
    expect(quick).not.toHaveBeenCalled()
  })

  it.each([
    ['src/a.xyz', { error: 'unknown-ext' }, '不知道 .xyz 文件拿什么跑'],
    ['Makefile', { error: 'unknown-ext' }, '没有扩展名'],
    ['a.go', { error: 'no-region' }, '.go 只能整个文件跑'],
    ['a.py', { error: 'too-long' }, '选中的太长了']
  ])('跑不了的说清为什么:%s', async (path, r, why) => {
    quick.mockResolvedValue(r)
    place = { ...place!, path }
    $('mon').focus()
    runAppCommand('quickrun', 1, h)
    await settle()
    expect(said()).toContain(why)
    expect(h.runNow).not.toHaveBeenCalled()
  })

  it('没有文件、主进程没答上来:都说一句', async () => {
    runAppCommand('quickrun', 1, host({ openFile: () => null }))
    expect(said()).toBe('没有打开的文件')
    quick.mockRejectedValue(new Error('x'))
    $('mon').focus()
    runAppCommand('quickrun', 1, h)
    await settle()
    expect(said()).toContain('没跑起来')
  })
})

describe('⌥M x w d:查词', () => {
  const box = (value: string): void => {
    const el = $<HTMLTextAreaElement>('box')
    el.value = value.replaceAll('‸', '')
    el.focus()
    const from = value.indexOf('‸')
    el.setSelectionRange(from, Math.max(from, value.lastIndexOf('‸') - 1))
  }
  const looked = async (value: string): Promise<unknown> => {
    box(value)
    runAppCommand('look-up-word', 1, h)
    await settle()
    return lookUpWord.mock.lastCall?.[0]
  }
  beforeEach(() => void lookUpWord.mockReset().mockResolvedValue('ok'))

  it.each([
    ['a seren‸dipity b', 'serendipity'],
    ['a serendipity‸ b', 'serendipity'],
    ["I don‸'t", "don't"],
    ['look_‸up', 'up'],
    ['‸café‸ au lait', 'café'],
    ['查‸询结果', '查询']
  ])('%s → %s', async (value, word) => expect(await looked(value)).toBe(word))

  it('★ 待办备注里也查得到,代码块一行归一行', async () => {
    const note = document.body.appendChild(document.createElement('div'))
    note.innerHTML = '<div contenteditable="true" tabindex="0"><p>a <b>seren</b>dipity</p><div class="cm-line">foo</div><div class="cm-line">bar</div></div>'
    note.querySelector<HTMLElement>('[contenteditable]')!.focus()
    const look = async (node: Node, at: number): Promise<unknown> => {
      window.getSelection()!.collapse(node, at)
      runAppCommand('look-up-word', 1, h)
      await settle()
      return lookUpWord.mock.lastCall?.[0]
    }
    expect(await look(note.querySelector('b')!.firstChild!, 2)).toBe('serendipity')
    expect(await look(note.querySelector('.cm-line')!.firstChild!, 3)).toBe('foo')
    note.remove()
  })

  it('没有词、不是一个词、别的系统、键从助理里按的:各说各的', async () => {
    expect(await looked('a  ‸  b')).toBeUndefined()
    expect(said()).toBe('光标处没有词可查')
    for (const [r, why] of [['not-a-word', '一次只查一个词'], ['unsupported', '只有 Mac 上能查'], ['failed', '没打开'], ['ok', '在系统词典里查「b」']]) {
      lookUpWord.mockResolvedValue(r)
      await looked('a ‸b')
      expect(said()).toContain(why)
    }
    runAppCommand('look-up-word', 1, host({ links: { ...h.links, from: '助理面板' } }))
    expect(said()).toContain('助理面板里头的词够不着')
  })
})

describe('⌥M x e:单独改一个字符串', () => {
  it('★ 键是在网页、助理里按的:不去改主窗口里剩着的那个光标处的', () => {
    const el = $<HTMLTextAreaElement>('box')
    el.value = 'a "b"'
    el.focus()
    el.setSelectionRange(3, 3)
    runAppCommand('string-edit', 1, h)
    expect(h.editString).toHaveBeenCalledTimes(1)
    for (const from of ['网页', '助理面板'] as const) {
      runAppCommand('string-edit', 1, host({ links: { ...h.links, from }, editString: h.editString }))
      expect(said()).toBe(`${from}里头的字改不了`)
    }
    expect(h.editString).toHaveBeenCalledTimes(1)
  })
})
