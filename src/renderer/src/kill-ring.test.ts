// @vitest-environment jsdom
//
// 杀死环在渲染层这一半的闸 —— 环怎么长在 renderer/emacs/kill-ring.test.ts,这里量的是**执行器**:
// 从哪儿剪、粘到哪儿、剪贴板什么时候读什么时候写、追加链什么时候断。
//
// 三条 ★ 各自守一个具体的坏结果:
//   ① ⌃Y 粘不到别的应用里复制的东西(环和系统剪贴板走散了)
//   ② 粘完 ⌥Y 翻上一条时,把前一次粘进去的那段留在了原地(变成两段叠在一起)
//   ③ 直接写 el.value 而不派发 input 事件 —— React 受控组件下一帧把粘进去的整个抹掉

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { currentMessage, resetEcho } from './echo'
import {
  configureKillRingUi,
  copyText,
  handlesKill,
  killText,
  landed,
  noteOtherCommand,
  resetKillRing,
  ringLabels,
  ringSnapshot,
  runKillCommand,
  runKillCommandReadonly,
  shareOut
} from './kill-ring'
import { runTextPointCommand, setPoint } from './point'
import { CLIPBOARD_READ_MAX } from '../../shared/api/system'

/** 假的系统剪贴板。写进去的留着,读出来的就是它 —— 两条路都要能量。 */
let clip = ''
/** 剪贴板此刻的**图**(主进程那边"有文本就不认图",所以这两个变量在真机上不会同时非空)。 */
let clipImage: { mediaType: string; dataBase64: string } | null = null
const writeText = vi.fn((t: string) => {
  clip = t
})
const readText = vi.fn(async () => clip.slice(0, CLIPBOARD_READ_MAX))
const readImage = vi.fn(async () => clipImage)

/** 剪完之后剪贴板那边要晚一拍:先读走外来的那段,再把新的写出去。 */
const settled = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

beforeEach(() => {
  document.body.innerHTML = ''
  clip = ''
  clipImage = null
  writeText.mockClear()
  readText.mockClear()
  readImage.mockClear()
  resetKillRing()
  resetEcho()
  ;(window as unknown as { api: unknown }).api = {
    clipboard: { writeText, readText, readImage }
  }
})

/** 装一张「弹出来就按 Esc」的列表,记下每次摆出来的是哪几条。 */
function pickNothing(): string[][] {
  const asked: string[][] = []
  configureKillRingUi(async (opts) => {
    asked.push(opts.candidates as string[])
    return null
  })
  return asked
}

function ta(value: string, from: number, to = from): HTMLTextAreaElement {
  const el = document.createElement('textarea')
  el.value = value
  document.body.appendChild(el)
  el.setSelectionRange(from, to)
  return el
}

describe('⌃K 剪到行尾', () => {
  it('剪掉光标到行尾那段,不含换行', async () => {
    const el = ta('第一行\n第二行', 1)
    await runKillCommand('kill-line', el)
    expect(el.value).toBe('第\n第二行')
    expect(ringSnapshot().entries[0]).toBe('一行')
  })

  // 光标已经在行尾时 emacs 剪掉那个换行(于是连按会一行一行往下吃)。
  // 少了这一支,在行尾按 ⌃K 什么都不发生,人会连按好几次然后以为键坏了。
  it('已经在行尾时剪掉那个换行', async () => {
    const el = ta('第一行\n第二行', 3)
    await runKillCommand('kill-line', el)
    expect(el.value).toBe('第一行第二行')
    expect(ringSnapshot().entries[0]).toBe('\n')
  })

  it('已经在最末尾时什么都不做(不往环里塞空串)', async () => {
    const el = ta('结尾', 2)
    await runKillCommand('kill-line', el)
    expect(el.value).toBe('结尾')
    expect(ringSnapshot().entries).toEqual([])
  })

  it('★ 连按三下追加到同一条 —— 再 ⌃Y 三行一起回来', async () => {
    const el = ta('A\nB\nC', 0)
    for (let i = 0; i < 6; i++) await runKillCommand('kill-line', el) // 行、换行、行、换行、行
    expect(el.value).toBe('')
    expect(ringSnapshot().entries.length, '追加不该新开条目').toBe(1)
    expect(ringSnapshot().entries[0]).toBe('A\nB\nC')
  })

  it('★ 中间插一条别的命令就断链 —— 新剪的是新的一条', async () => {
    const el = ta('A\nB', 0)
    await runKillCommand('kill-line', el)
    noteOtherCommand() // 比如移动了一下光标
    await runKillCommand('kill-line', el)
    expect(ringSnapshot().entries.length).toBe(2)
  })
})

describe('⌃W / ⌥W —— 剪 / 复制选中那段', () => {
  it('⌃W 剪掉选中并写进剪贴板', async () => {
    const el = ta('hello world', 0, 5)
    await runKillCommand('kill-region', el)
    await settled()
    expect(el.value).toBe(' world')
    expect(clip).toBe('hello')
  })

  it('⌥W 复制:内容不动,但选中态撤掉(emacs 的 M-w)', async () => {
    const el = ta('hello world', 0, 5)
    await runKillCommand('kill-ring-save', el)
    await settled()
    expect(el.value).toBe('hello world')
    expect(clip).toBe('hello')
    expect(el.selectionStart, '光标该停在选区末尾').toBe(5)
    expect(el.selectionEnd).toBe(5)
  })

  it('反着选的(光标在开头)⌥W 之后光标不动', async () => {
    const el = ta('foo bar baz', 4, 7)
    el.setSelectionRange(4, 7, 'backward')
    await runKillCommand('kill-ring-save', el)
    expect([el.selectionStart, el.selectionEnd]).toEqual([4, 4])
  })

  it('设过标记、反着选的也一样', async () => {
    const el = ta('foo bar baz', 7)
    runTextPointCommand('set-mark', el)
    runTextPointCommand('backward-word', el)
    await runKillCommand('kill-ring-save', el)
    expect([el.selectionStart, el.selectionEnd]).toEqual([4, 4])
    expect(ringSnapshot().entries).toEqual(['bar'])
  })
})

// 期望值全是在真 Emacs 29.3 上量的(套了用户那套绑定:C-w 没选区 = 往回剪一个词,
// M-w 没选区 = 复制到行尾)。
describe('⌃W / ⌥W 没选中', () => {
  it('⌃W = 往回剪一个词,连按拼成一条', async () => {
    const el = ta('foo.bar(baz)', 12)
    expect(handlesKill(el, 'kill-region'), '不再放给系统:系统那条不进环').toBe(true)
    await runKillCommand('kill-region', el)
    expect(el.value).toBe('foo.bar(')
    expect(ringSnapshot().entries).toEqual(['baz)'])
    await runKillCommand('kill-region', el)
    expect(el.value).toBe('foo.')
    expect(ringSnapshot().entries).toEqual(['bar(baz)'])
  })

  it('刚按过 ⌃⎵、光标没动:一个字不剪,收掉标记并说一声;再按才往回剪', async () => {
    const el = ta('foo bar', 7)
    runTextPointCommand('set-mark', el)
    await runKillCommand('kill-region', el)
    expect([el.value, ringSnapshot().entries]).toEqual(['foo bar', []])
    expect(currentMessage()).toContain('没选中')
    await runKillCommand('kill-region', el)
    expect(el.value).toBe('foo ')
  })

  it('⌥⌫ 和 ⌃W 混着按也是一条', async () => {
    const el = ta('aa bb cc', 8)
    await runKillCommand('backward-kill-word', el)
    await runKillCommand('kill-region', el)
    expect(ringSnapshot().entries).toEqual(['bb cc'])
  })

  it('★ ⌥W = 复制到行尾:光标不动,说一声复制了什么', async () => {
    const el = ta('one two\nthree', 4)
    await runKillCommand('kill-ring-save', el)
    await settled()
    expect(el.value).toBe('one two\nthree')
    expect(el.selectionStart).toBe(4)
    expect(clip).toBe('two')
    expect(currentMessage()).toContain('two')
  })

  it('回显太长就截断', async () => {
    const el = ta('字'.repeat(500), 0)
    await runKillCommand('kill-ring-save', el)
    expect(ringSnapshot().entries[0]).toHaveLength(500)
    expect(currentMessage().length).toBeLessThan(80)
  })

  it('★ 行尾没内容:不碰剪贴板、不进环,说一声', async () => {
    clip = '别的应用里的'
    const el = ta('one\ntwo', 3)
    await runKillCommand('kill-ring-save', el)
    await settled()
    expect(clip).toBe('别的应用里的')
    expect(ringSnapshot().entries).toEqual([])
    expect(currentMessage()).toContain('没有内容')
  })

  it.each([
    ['kill-region', 0],
    ['backward-kill-word', 0],
    ['kill-line', 3],
    ['kill-word', 3],
    ['kill-sentence', 3]
  ] as const)('%s 没东西可剪时说一声', async (cmd, at) => {
    const el = ta('abc', at)
    await runKillCommand(cmd, el)
    expect(el.value).toBe('abc')
    expect(currentMessage()).toContain('没有内容')
  })
})

describe('★ 连着剪才拼成一条', () => {
  it('⌥W 复制不算剪:之后的 ⌃K 另起一条', async () => {
    const el = ta('bar baz', 0)
    await runKillCommand('kill-ring-save', el)
    await runKillCommand('kill-line', el)
    expect(ringSnapshot().entries).toEqual(['bar baz', 'bar baz'])
  })

  it('没有光标可比的地方(magit 里拷提交号)连着复制两次,也是两条', () => {
    copyText('abc123')
    copyText('def456')
    expect(ringSnapshot().entries).toEqual(['def456', 'abc123'])
  })

  it('反过来,剪完紧接着 ⌥W 是接着拼(真 Emacs 就是这样)', async () => {
    const el = ta('foo bar baz', 4)
    await runKillCommand('kill-word', el)
    await runKillCommand('kill-ring-save', el)
    expect(ringSnapshot().entries).toEqual(['bar baz'])
    expect(el.value).toBe('foo  baz')
  })

  it('打过字就断', async () => {
    const el = ta('A\nB', 0)
    await runKillCommand('kill-line', el)
    el.value = 'x\nB'
    el.setSelectionRange(1, 1)
    await runKillCommand('kill-line', el)
    expect(ringSnapshot().entries).toEqual(['\n', 'A'])
  })

  it('点过鼠标(光标挪了、内容没变)就断', async () => {
    const el = ta('A\nB', 0)
    await runKillCommand('kill-line', el)
    el.setSelectionRange(1, 1)
    await runKillCommand('kill-line', el)
    expect(ringSnapshot().entries).toEqual(['B', 'A'])
  })

  it('换到另一个框就断,哪怕两边长得一样', async () => {
    await runKillCommand('kill-line', ta('A', 0))
    await runKillCommand('kill-line', ta('B', 0))
    expect(ringSnapshot().entries).toEqual(['B', 'A'])
  })
})

describe('★ 剪之前,别处复制来的先收进环', () => {
  it('⌃K 之后 ⌃Y ⌥Y 找得回那个链接', async () => {
    clip = 'https://example.com'
    const el = ta('hello', 0)
    await runKillCommand('kill-line', el)
    await settled()
    expect(clip, '剪贴板里是新剪的').toBe('hello')
    expect(ringSnapshot().entries).toEqual(['hello', 'https://example.com'])
    await runKillCommand('yank', el)
    await runKillCommand('yank-pop', el)
    expect(el.value).toBe('https://example.com')
  })

  it.each(['kill-word', 'kill-region', 'kill-ring-save'] as const)('%s 也收', async (cmd) => {
    clip = '外来的'
    await runKillCommand(cmd, ta('one two', cmd === 'kill-region' ? 7 : 0))
    await settled()
    expect(ringSnapshot().entries[1]).toBe('外来的')
  })

  it('连着剪几下只收一次;自己写出去的不算外来', async () => {
    clip = '外来的'
    const el = ta('A\nB\nC', 0)
    for (let i = 0; i < 4; i++) await runKillCommand('kill-line', el)
    await settled()
    noteOtherCommand()
    await runKillCommand('kill-line', el)
    await settled()
    expect(ringSnapshot().entries).toEqual(['C', 'A\nB\n', '外来的'])
  })

  it('剪贴板还没读回来又剪了一条,外来的仍旧落在它该在的地方', async () => {
    clip = '外来的'
    await runKillCommand('kill-line', ta('A', 0))
    await runKillCommand('kill-line', ta('B', 0))
    await settled()
    expect(ringSnapshot().entries).toEqual(['B', 'A', '外来的'])
    expect(clip).toBe('B')
  })

  it('刚 ⌃Y 粘过的外来内容不再收第二遍', async () => {
    clip = '外来 one'
    const el = ta('', 0)
    await runKillCommand('yank', el)
    await runKillCommand('backward-kill-word', el)
    await settled()
    expect(ringSnapshot().entries).toEqual(['one', '外来 one'])
  })

  it('剪贴板读不出来就当没有,照样剪', async () => {
    readText.mockRejectedValueOnce(new Error('读不了'))
    const el = ta('hello', 0)
    await runKillCommand('kill-line', el)
    await settled()
    expect(ringSnapshot().entries).toEqual(['hello'])
    expect(clip).toBe('hello')
  })

  // 主进程一次只给前一截(CLIPBOARD_READ_MAX)。把那半截当成外来的,⌃K ⌃Y 就悄悄少了一截字。
  it('★ 剪的那段比剪贴板一次能读的还长:⌃Y 原样粘回来,不是半截', async () => {
    const long = 'x'.repeat(CLIPBOARD_READ_MAX + 5)
    const el = ta(long, 0)
    await runKillCommand('kill-line', el)
    await runKillCommand('yank', el)
    // 比长度,不比内容:红的时候别往外打一百万个字
    expect([el.value.length, ...ringSnapshot().entries.map((e) => e.length)]).toEqual([long.length, long.length])
  })

  it('剪贴板写不出去只影响那一次,后面的 ⌃Y 照样粘得到', async () => {
    writeText.mockImplementationOnce(() => {
      throw new Error('桥断了')
    })
    const el = ta('foo', 0)
    await runKillCommand('kill-line', el)
    await runKillCommand('yank', el)
    expect(el.value).toBe('foo')
  })
})

describe('对话记录里的 ⌥W', () => {
  function chat(text: string): HTMLElement {
    document.body.innerHTML = `<div class="chat__log"><p data-row="r1">${text}</p></div>`
    return document.querySelector<HTMLElement>('.chat__log')!
  }

  it('没选中 = 复制到行尾', async () => {
    const box = chat('one two')
    setPoint(box, { row: 'r1', offset: 4 })
    // jsdom 没有 Selection.modify:这儿只有一行,行尾就是整格的末尾。
    const sel = window.getSelection()!
    ;(sel as unknown as { modify: unknown }).modify = () =>
      sel.extend(box.querySelector('p')!.firstChild!, 7)
    expect(runKillCommandReadonly('kill-ring-save', box)).toBe(true)
    await settled()
    expect(clip).toBe('two')
    expect(sel.isCollapsed, '不留选区').toBe(true)
  })

  it('鼠标拖出来的一段也算选中', async () => {
    const box = chat('one two')
    const t = box.querySelector('p')!.firstChild!
    window.getSelection()!.setBaseAndExtent(t, 0, t, 3)
    expect(runKillCommandReadonly('kill-ring-save', box)).toBe(true)
    await settled()
    expect(clip).toBe('one')
  })

  it('什么都没选、光标也没落下过:说一声,不碰剪贴板', async () => {
    clip = '别的'
    expect(runKillCommandReadonly('kill-ring-save', chat('one'))).toBe(true)
    await settled()
    expect(clip).toBe('别的')
    expect(currentMessage()).not.toBe('')
  })
})

// ⚠️ 标题 2026-08-15 改过:⌘V 已经还给系统的「粘贴」,⌃Y 不再是唯一入口。守的东西没变 ——
//    「别的应用里复制的东西,⌃Y 也拿得到」(adoptClipboard),那条和 ⌘V 在不在没关系。
describe('★ ⌃Y 粘 —— 外面复制的东西也粘得进来', () => {
  it('★ 别的应用里复制的东西粘得进来(环里本来没有它)', async () => {
    clip = '从 Safari 复制的 URL'
    const el = ta('', 0)
    await runKillCommand('yank', el)
    expect(el.value).toBe('从 Safari 复制的 URL')
    expect(readText, 'yank 之前必须读一次系统剪贴板').toHaveBeenCalled()
  })

  it('★ 环里有东西、但剪贴板更新了 —— 粘的是剪贴板那份', async () => {
    const el = ta('', 0)
    await runKillCommand('kill-line', ta('Selena 里剪的', 0))
    await settled()
    clip = '外面复制的'
    await runKillCommand('yank', el)
    expect(el.value).toBe('外面复制的')
  })

  it('粘在选中那段上是替换,不是插在旁边', async () => {
    clip = 'NEW'
    const el = ta('aXXXb', 1, 4)
    await runKillCommand('yank', el)
    expect(el.value).toBe('aNEWb')
    expect(el.selectionStart, '粘完光标在末尾').toBe(4)
  })

  it('环空 + 剪贴板空 ⇒ 什么都不做,不插空串', async () => {
    const el = ta('abc', 1)
    await runKillCommand('yank', el)
    expect(el.value).toBe('abc')
  })

  // ★ ③ 直接写 el.value 会绕过 React 的合成事件,受控组件的 state 不变 ——
  //   下一帧重渲染就把用户刚粘进去的整个抹掉。这条守的就是那个派发。
  it('★ 粘完派发 input 事件(否则 React 受控组件下一帧就把它抹掉)', async () => {
    clip = 'X'
    const el = ta('', 0)
    const seen = vi.fn()
    el.addEventListener('input', seen)
    await runKillCommand('yank', el)
    expect(seen, '没派发 input,React 的 state 不会跟着变').toHaveBeenCalled()
    expect(seen.mock.calls[0][0].bubbles, 'React 的事件委托挂在根节点上,不冒泡收不到').toBe(true)
  })

  // ★ ④ 派发了事件**还不够**:React 在节点自己身上装了一层 value tracker,
  //   `el.value = …` 会把新值记进 tracker,于是 React 拿事件里的 node.value 和记账一比
  //   "没变化" → 事件被丢掉 → onChange 不触发 → 下一次重渲染把粘进去的整个还原。
  //   现场表现就是「⌃Y 粘进来的一闪就消失」(2026-08-14 实际踩到)。
  //   ⚠️ 上面那条 ③ 量不到这个 —— 事件确实派发了,坏在 React 那边不认。
  it('★ 写值绕开 React 的 value tracker(否则 onChange 不触发,粘进去的一闪就没)', async () => {
    clip = '从 Safari 复制的'
    const el = ta('', 0)
    const tracked = trackLikeReact(el)
    let reactWouldSeeAChange = false
    el.addEventListener('input', () => {
      reactWouldSeeAChange = tracked() !== el.value
    })
    await runKillCommand('yank', el)
    expect(el.value).toBe('从 Safari 复制的')
    expect(
      reactWouldSeeAChange,
      'tracker 记的必须还是旧值 —— 一样的话 React 判"没变化"就把这记事件丢了'
    ).toBe(true)
  })
})

/**
 * 在元素上装一层和 React 一模一样的 value tracker,返回"它记着的值"。
 * React 的 `track(node)` 就是这么干的:在**实例**上 defineProperty 盖住原型的访问器,
 * setter 里先把新值记下来再转给原型。
 */
function trackLikeReact(el: HTMLTextAreaElement): () => string {
  const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!
  let tracked = el.value
  Object.defineProperty(el, 'value', {
    configurable: true,
    get(): string {
      return desc.get!.call(this) as string
    },
    set(v: string): void {
      tracked = String(v)
      desc.set!.call(this, v)
    }
  })
  return () => tracked
}

// ⌃Y 的另一半(2026-08-16):⇧⌘4 截个图回来按 ⌃Y,该和 ⌘V 一样把图贴进去。
// 在这之前 ⌃Y 只认文本 —— 剪贴板里是图时它会**默默粘出环里那条旧文字**,人刚截的图凭空
// 消失,而且一句报错都没有。
//
// 实现是"派发一次 paste 事件",所以这一组量的全是那个事件的形状与判据:
//   ① 真派发出去了、文本一个字没动、而且**没有再去读文本**(顺序不能倒)
//   ② 没人接住时**回落去粘文本** —— 否则在不收图的输入框里按 ⌃Y 会什么都不发生
//   ③ 图坏了 / 桥上没这个方法时不许抛 —— 抛出去就连文本都粘不了,比原来还糟
describe('★ ⌃Y 粘图', () => {
  /** 8 字节的 PNG 文件头,合法 base64。内容不重要,能解出确定的字节数就够。 */
  const PNG_B64 = 'iVBORw0KGgo='

  /** 挂一个"接住图"的 onPaste —— 三处真实实现(App/settings/integ-blocks)都长这样。 */
  function catchPaste(el: HTMLElement): Array<{ files: File[]; cancelable: boolean; bubbles: boolean }> {
    const seen: Array<{ files: File[]; cancelable: boolean; bubbles: boolean }> = []
    el.addEventListener('paste', (e) => {
      // ⚠️ 必须 `as unknown as` 中转一道:DOM lib 把 'paste' 的事件类型钉死成 `ClipboardEvent`,
      //    它的 `clipboardData` 是 `DataTransfer | null`(其 `files` 是 `FileList`),和实现里
      //    手搓的那个最小对象(`files` 是数组)在 TS 眼里"不够重叠",直接断言会 TS2352。
      //    运行时读的是同一个属性名 —— 是类型系统够不着 jsdom 里那个手搓对象,不是形状错了。
      const files =
        (e as unknown as { clipboardData?: { files: File[] } }).clipboardData?.files ?? []
      seen.push({ files, cancelable: e.cancelable, bubbles: e.bubbles })
      // ★ 接住了就 preventDefault —— 这一句就是"真的粘进去了"的唯一信号。
      e.preventDefault()
    })
    return seen
  }

  it('★ 剪贴板里是一张图 ⇒ 派发一次 paste,文本一个字都不动', async () => {
    clipImage = { mediaType: 'image/png', dataBase64: PNG_B64 }
    // ⚠️ 故意**同时**给文本,而真机上主进程"有文本就不认图"不会这样。
    //    这里就是要打破那个不变式,把「先探图后探文」的顺序钉死:实现要是倒过来写,
    //    这条会当场粘出下面这行字。
    clip = '环里那条旧文字'
    const el = ta('abc', 3)
    const seen = catchPaste(el)

    await runKillCommand('yank', el)

    expect(el.value, '粘的是图,文本不该动').toBe('abc')
    expect(seen, '该派发一次 paste').toHaveLength(1)
    expect(seen[0].files).toHaveLength(1)
    expect(seen[0].files[0].type).toBe('image/png')
    expect(seen[0].files[0].size, 'base64 解出来的字节数').toBe(8)
    expect(seen[0].cancelable, 'cancelable=false 的话 preventDefault 无效,整条判据就塌了').toBe(
      true
    )
    expect(seen[0].bubbles, 'React 的事件委托挂在根节点上,不冒泡收不到').toBe(true)
    expect(readText, '★ 探到图就到此为止 —— 不许再去读文本').not.toHaveBeenCalled()
  })

  it('★ 没人接住(不 preventDefault)⇒ 回落去粘文本,而不是什么都不干', async () => {
    clipImage = { mediaType: 'image/png', dataBase64: PNG_B64 }
    clip = '外面复制的字'
    const el = ta('', 0) // 没挂 onPaste —— 一个只收文字的普通输入框

    await runKillCommand('yank', el)

    expect(readImage, '还是先探过图的').toHaveBeenCalled()
    expect(el.value, '没人接 ⇒ 这一记 ⌃Y 仍要粘出文本').toBe('外面复制的字')
  })

  it('★ 粘的是图 ⇒ 断掉 yank 链,紧接着一记 ⌥Y 不许去换文本', async () => {
    const asked = pickNothing()
    const el = ta('', 0)
    await runKillCommand('kill-line', ta('第一条', 0))
    noteOtherCommand()
    await runKillCommand('kill-line', ta('第二条', 0))
    clip = ''
    clipImage = { mediaType: 'image/png', dataBase64: PNG_B64 }
    catchPaste(el)

    await runKillCommand('yank', el)
    expect(el.value, '图不落在文本里').toBe('')
    // 链不断的话,⌥Y 会拿环头去换"上一次粘的那段文字" —— 而屏幕上刚发生的是"多了一张图"。
    await runKillCommand('yank-pop', el)
    expect(asked.length, '上一记不是文本 yank,这记 ⌥Y 是打开列表').toBe(1)
    expect(el.value).toBe('')
  })

  it('图读回来是坏的(base64 解不动)⇒ 当没图,照常粘文本', async () => {
    clipImage = { mediaType: 'image/png', dataBase64: '这显然不是 base64!!' }
    clip = '文字'
    const el = ta('', 0)
    await runKillCommand('yank', el)
    expect(el.value, '抛出去的话连文本都粘不了 —— 比原来还糟').toBe('文字')
  })

  it('桥上没有 readImage(旧 preload)也不炸,照常粘文本', async () => {
    const bridge = (window as unknown as { api: { clipboard: Record<string, unknown> } }).api
      .clipboard
    delete bridge.readImage
    clip = '文字'
    const el = ta('', 0)
    await runKillCommand('yank', el)
    expect(el.value).toBe('文字')
  })
})

describe('★ ⌥Y 粘上一条(yank-pop)', () => {
  it('★ 把刚粘进去的那段**换掉**,不是再插一段', async () => {
    const el = ta('', 0)
    await runKillCommand('kill-line', ta('第一条', 0))
    noteOtherCommand()
    await runKillCommand('kill-line', ta('第二条', 0))
    clip = '' // 别让剪贴板同步插一脚
    await runKillCommand('yank', el)
    expect(el.value).toBe('第二条')
    await runKillCommand('yank-pop', el)
    expect(el.value, '该是换掉,不是「第二条第一条」').toBe('第一条')
  })

  // 单行框自己会把换行整个吃掉:字数一少,光标和 ⌥Y 要换掉的那一段就都对不上,会咬掉旁边的字。
  it('★ 往单行框里粘几行字:换行变空格,⌥Y 只换粘的那一段', async () => {
    const el = document.body.appendChild(document.createElement('input'))
    el.value = 'abcdef'
    el.setSelectionRange(3, 3)
    killText('第一')
    noteOtherCommand()
    killText('甲\n乙')
    clip = ''
    await runKillCommand('yank', el)
    expect([el.value, el.selectionStart]).toEqual(['abc甲 乙def', 6])
    await runKillCommand('yank-pop', el)
    expect(el.value).toBe('abc第一def')
  })

  it('★ 不跟在 ⌃Y 后面 → 打开粘贴列表,选中的插到光标处', async () => {
    const asked: string[][] = []
    configureKillRingUi(async (opts) => {
      asked.push(opts.candidates as string[])
      return opts.candidates[1]
    })
    for (const t of ['A', 'B']) await runKillCommand('kill-line', ta(t, 0))
    const el = ta('原样', 1)
    await runKillCommand('yank-pop', el)
    expect(asked).toHaveLength(1)
    expect(el.value).toBe('原A样')
    expect(el.selectionStart).toBe(2)
    await settled()
    expect(clip, '从列表里选不改系统剪贴板').toBe('B')
  })

  it('⌃Y 之后动过光标,再 ⌥Y 也是打开列表,不去换那段字', async () => {
    const asked = pickNothing()
    for (const t of ['A', 'B']) await runKillCommand('kill-line', ta(t, 0))
    await settled()
    const el = ta('', 0)
    await runKillCommand('yank', el)
    el.setSelectionRange(0, 0)
    await runKillCommand('yank-pop', el)
    expect(asked).toHaveLength(1)
    expect(el.value).toBe('B')
  })

  it('打开列表之前也先看一眼剪贴板:别处刚复制的排第一', async () => {
    const asked = pickNothing()
    await runKillCommand('kill-line', ta('A', 0))
    await settled()
    clip = '外来的'
    await runKillCommand('yank-pop', ta('', 0))
    expect(asked[0]).toEqual(['1. 外来的', '2. A'])
  })

  it('环空:说一声,不弹空列表', async () => {
    const asked = pickNothing()
    await runKillCommand('yank-pop', ta('', 0))
    expect(asked).toEqual([])
    expect(currentMessage()).toContain('空的')
  })

  it('★ 轮换不写系统剪贴板,环里也不冒重复的', async () => {
    for (const t of ['A', 'B']) await runKillCommand('kill-line', ta(t, 0))
    await settled()
    writeText.mockClear()
    const el = ta('', 0)
    await runKillCommand('yank', el)
    await runKillCommand('yank-pop', el)
    await settled()
    expect(writeText).not.toHaveBeenCalled()
    // 指针留在翻到的那条:再 ⌃Y 粘的还是它(真 Emacs 量过)。
    await runKillCommand('yank', el)
    expect(el.value).toBe('AA')
    expect(ringSnapshot().entries).toEqual(['B', 'A'])
  })

  /**
   * ★ 第三记 ⌥Y 摆出整个环来选,**前两记照旧盲翻**。
   *
   * 两半都得钉住:盲翻是这颗键的肌肉记忆(第一记就弹列表 = 在最常走的那条路上加一次阅读),
   * 而翻到第三条还没找到就说明"记不清它在哪儿了" —— 那时列表才省事。
   */
  it('★ 前两记盲翻、第三记才弹列表,而且选中的那条真的换了进去', async () => {
    const asked: unknown[] = []
    configureKillRingUi(async (opts) => {
      asked.push(opts)
      // 选第 1 条(环里最新的那条是 D)—— 列表是照 entries 的顺序画的。
      return opts.candidates[0]
    })
    const el = ta('', 0)
    for (const t of ['A', 'B', 'C', 'D']) {
      await runKillCommand('kill-line', ta(t, 0))
      noteOtherCommand()
    }
    clip = ''
    await runKillCommand('yank', el)
    expect(el.value).toBe('D')
    await runKillCommand('yank-pop', el)
    expect(el.value, '第一记还是盲翻').toBe('C')
    expect(asked.length, '第一记不该弹列表').toBe(0)
    await runKillCommand('yank-pop', el)
    expect(el.value, '第二记还是盲翻').toBe('B')
    expect(asked.length, '第二记也不该弹').toBe(0)
    await runKillCommand('yank-pop', el)
    expect(asked.length, '★ 第三记该弹出来了').toBe(1)
    expect(el.value, '选的第 1 条(D)该把刚粘的 B 换掉').toBe('D')
  })

  // md 改块、改名那种框失焦就收起,而这张列表要借走焦点:选完回来它已经不在了。
  it('选的时候框已经收起来了:说一句,选中的那条留在环头', async () => {
    const el = ta('', 0)
    configureKillRingUi(async (opts) => {
      el.remove()
      return opts.candidates[0]
    })
    for (const t of ['A', 'B', 'C', 'D']) {
      killText(t)
      noteOtherCommand()
    }
    clip = ''
    await runKillCommand('yank', el)
    for (let i = 0; i < 3; i++) await runKillCommand('yank-pop', el)
    expect(currentMessage()).toContain('⌃Y')
    const next = ta('', 0)
    await runKillCommand('yank', next)
    expect(next.value).toBe('D')
  })

  it('★ 列表里按 Esc 取消 = 什么都不动(刚粘的那段留在原地)', async () => {
    configureKillRingUi(async () => null)
    const el = ta('', 0)
    for (const t of ['A', 'B', 'C']) {
      await runKillCommand('kill-line', ta(t, 0))
      noteOtherCommand()
    }
    clip = ''
    await runKillCommand('yank', el)
    await runKillCommand('yank-pop', el)
    await runKillCommand('yank-pop', el)
    const before = el.value
    await runKillCommand('yank-pop', el)
    expect(el.value, `取消不该改文字(取消前是「${before}」)`).toBe(before)
  })

  it('连翻两次接着往回走', async () => {
    const el = ta('', 0)
    for (const t of ['A', 'B', 'C']) {
      await runKillCommand('kill-line', ta(t, 0))
      noteOtherCommand()
    }
    clip = ''
    await runKillCommand('yank', el)
    expect(el.value).toBe('C')
    await runKillCommand('yank-pop', el)
    expect(el.value).toBe('B')
    await runKillCommand('yank-pop', el)
    expect(el.value).toBe('A')
  })
})

describe('ringLabels(摆出来那张列表的每一行)', () => {
  it('★ 带序号 —— 同一段文字剪两次时,没序号就分不出选的是哪一条', () => {
    expect(ringLabels(['同一段', '同一段'])).toEqual(['1. 同一段', '2. 同一段'])
  })

  it('★ 换行压成 ⏎ 而不是丢掉(三行的和一行的得看得出区别)', () => {
    expect(ringLabels(['甲\n乙'])).toEqual(['1. 甲 ⏎ 乙'])
  })

  it('太长的截断,并且留一个省略号', () => {
    const [line] = ringLabels(['x'.repeat(200)])
    expect(line.endsWith('…')).toBe(true)
    expect(line.length).toBeLessThan(80)
  })
})

describe('⌥D 剪掉后面一个词', () => {
  it('从光标处吃掉一个词', async () => {
    const el = ta('hello world', 0)
    await runKillCommand('kill-word', el)
    expect(el.value).toBe(' world')
    expect(ringSnapshot().entries[0]).toBe('hello')
  })

  it('已经在末尾时什么都不做', async () => {
    const el = ta('hello', 5)
    await runKillCommand('kill-word', el)
    expect(el.value).toBe('hello')
  })

  // 对照 backward-kill-word 那条同名断言:往后剪两次天然就是正序(append 默认在尾部),
  // 这条本该早就有覆盖,一并补上,免得以后有人改了默认值也没人发现。
  it('★ 连按两次追加到同一条,顺序不反 —— ⌃Y 粘出来是原文顺序', async () => {
    const el = ta('hello world', 0)
    await runKillCommand('kill-word', el) // 剪 "hello"
    await runKillCommand('kill-word', el) // 接着剪 " world"
    expect(el.value).toBe('')
    await runKillCommand('yank', el)
    expect(el.value).toBe('hello world')
  })
})

describe('⌥⌫ 剪掉前面一个词', () => {
  // ★ 这一条**看起来**和 macOS 原生的 ⌥⌫ 重复。它多出来的只有一样,而那一样正是这一族
  //   存在的全部理由:删掉的那段**进环**,⌃Y 粘得回来 —— 原生那条删完就没了。
  //   所以这条断言里 ⌃Y 那一步不是凑数的,它就是这条命令的验收标准。
  it('★ 删掉的那段进环,⌃Y 粘得回来', async () => {
    const el = ta('hello world', 11)
    await runKillCommand('backward-kill-word', el)
    expect(el.value).toBe('hello ')
    expect(el.selectionStart).toBe(6)
    expect(ringSnapshot().entries[0]).toBe('world')
    await runKillCommand('yank', el)
    expect(el.value).toBe('hello world')
  })

  it('光标在词中间:只吃到词首那一截', async () => {
    const el = ta('hello world', 8)
    await runKillCommand('backward-kill-word', el)
    expect(el.value).toBe('hello rld')
    expect(ringSnapshot().entries[0]).toBe('wo')
  })

  // 和 ⌥B 走**同一个 wordEdge**:光标停在词后面的空白上时,先跨过空白再吃那个词。
  // 两份走散的表现是「⌥B 退到这儿、⌥⌫ 却删掉更多一点」,那是翻一个文件看不出来的。
  it('停在空白上:跨过空白连词一起吃(和 ⌥B 落到同一处)', async () => {
    const el = ta('hello world  ', 13)
    await runKillCommand('backward-kill-word', el)
    expect(el.value).toBe('hello ')
  })

  it('已经在开头时什么都不做,环也不动', async () => {
    const el = ta('hello', 0)
    await runKillCommand('backward-kill-word', el)
    expect(el.value).toBe('hello')
    expect(ringSnapshot().entries.length).toBe(0)
  })

  // ★ HANDOFF #2:killText 那次调用漏传了 where:'start',往前连剪两次会追加成
  //   "worldhello" 而不是 "helloworld" —— 顺序反了。这条改之前应该直接红。
  it('★ 连按两次追加到同一条,顺序不反 —— ⌃Y 粘出来是原文顺序,不是 "worldhello"', async () => {
    const el = ta('hello world', 11)
    await runKillCommand('backward-kill-word', el) // 剪 "world"
    await runKillCommand('backward-kill-word', el) // 接着剪 "hello "
    expect(el.value).toBe('')
    await runKillCommand('yank', el)
    expect(el.value).toBe('hello world')
  })
})

describe('⌥K 剪到句尾', () => {
  it('中文不用空格也断得开;连按拼成一条,粘回来是原样', async () => {
    const el = ta('先看日志。再改代码！真的吗？', 0)
    await runKillCommand('kill-sentence', el)
    expect([el.value, ringSnapshot().entries[0]]).toEqual(['再改代码！真的吗？', '先看日志。'])
    await runKillCommand('kill-sentence', el)
    expect(ringSnapshot().entries).toEqual(['先看日志。再改代码！'])
    await runKillCommand('yank', el)
    expect(el.value).toBe('先看日志。再改代码！真的吗？')
  })

  it('和 ⌃K 混着按也接在一起', async () => {
    const el = ta('aa. bb\ncc', 0)
    await runKillCommand('kill-sentence', el)
    await runKillCommand('kill-line', el)
    expect(ringSnapshot().entries).toEqual(['aa. bb'])
  })
})

describe('⌃⌥K 剪掉后面一段', () => {
  it('连按拼成一条;撞上右括号一个字不剪,说一声', async () => {
    const el = ta('f(a, [b]) 「丙」)', 1)
    await runKillCommand('kill-sexp', el)
    await runKillCommand('kill-sexp', el)
    expect([el.value, ringSnapshot().entries]).toEqual(['f)', ['(a, [b]) 「丙」']])
    await runKillCommand('kill-sexp', el)
    expect(el.value).toBe('f)')
    expect(currentMessage()).not.toBe('')
  })

  it('⌃U 2 剪两段进一条,负数往前剪;不够就一段都不剪', async () => {
    const el = ta('a b c d', 0)
    await runKillCommand('kill-sexp', el, 2)
    expect([el.value, ringSnapshot().entries]).toEqual([' c d', ['a b']])
    resetKillRing()
    el.setSelectionRange(4, 4)
    await runKillCommand('kill-sexp', el, -2)
    expect([el.value, ringSnapshot().entries]).toEqual([' ', ['c d']])
    const inner = ta('(a b) c', 1)
    await runKillCommand('kill-sexp', inner, 9)
    expect([inner.value, ringSnapshot().entries.length]).toEqual(['(a b) c', 1])
    expect(currentMessage()).toContain('不够 9 段')
  })
})

describe('几个光标一起剪', () => {
  it('环里是按行拼好的一条;光标数对得上就各拿各的', () => {
    killText(['a', 'b\nb', ''])
    expect(ringSnapshot().entries).toEqual(['a\nb\nb\n'])
    expect(shareOut('a\nb\nb\n', 3)).toEqual(['a', 'b\nb', ''])
    expect(shareOut('a\nb\nb\n', 2), '人数对不上').toBeNull()
  })

  it('别处复制来的:行数正好就一人一行,末尾的换行不算一行', () => {
    expect(shareOut('甲\r\n乙\r\n', 2)).toEqual(['甲', '乙'])
    expect(shareOut('甲\n乙\n丙', 2)).toBeNull()
    expect(shareOut('甲\n乙', 1), '只有一个光标就整条粘').toBeNull()
  })

  it('★ 接着剪各接各的,往回剪接在前头;环里还是一条', () => {
    const spot = { on: document, look: '' }
    killText(['b', 'y'], 'end', spot)
    landed('kill', spot)
    killText(['c', 'z'], 'end', spot)
    landed('kill', spot)
    killText(['a', 'x'], 'start', spot)
    expect(ringSnapshot().entries).toEqual(['abc\nxyz'])
    expect(shareOut('abc\nxyz', 2)).toEqual(['abc', 'xyz'])
  })

  it('什么都没剪到,不进环', () => {
    killText(['', ''])
    expect(ringSnapshot().entries).toEqual([])
  })
})

describe('⌥Z 剪到某个字', () => {
  it('连那个字一起剪,进环', async () => {
    const el = ta('ab foo bar', 1)
    await runKillCommand('zap-to-char', el, null, { ch: 'o', nth: 1 })
    expect([el.value, ringSnapshot().entries[0]]).toEqual(['ao bar', 'b fo'])
  })

  it('★ 后面没有:一个字不动、环不动,说清是哪个字;再剪的另起一条', async () => {
    const el = ta('aa bb', 0)
    await runKillCommand('kill-word', el)
    await runKillCommand('zap-to-char', el, null, { ch: 'q', nth: 1 })
    expect([el.value, ringSnapshot().entries, currentMessage()]).toEqual([' bb', ['aa'], '后面没有「q」'])
    await runKillCommand('kill-word', el)
    expect(ringSnapshot().entries).toEqual([' bb', 'aa'])
    const two = ta('foo', 0)
    await runKillCommand('zap-to-char', two, null, { ch: 'o', nth: 3 })
    expect(currentMessage()).toBe('后面没有第 3 个「o」')
  })
})

it('剪完选择状态就到此为止', async () => {
  const el = ta('aa. bb cc', 0)
  runTextPointCommand('set-mark', el)
  await runKillCommand('kill-sentence', el)
  runTextPointCommand('forward-word', el)
  expect([el.value, el.selectionStart, el.selectionEnd]).toEqual([' bb cc', 3, 3])
})

describe('和 ⌃⎵(设标记)串起来 —— 「用命令选文字」的完整一趟', () => {
  it('★ ⌃⎵ → ⌥F ⌥F → ⌥W:拿到的正是选中那两个词', async () => {
    const el = ta('hello world again', 0)
    runTextPointCommand('set-mark', el)
    runTextPointCommand('forward-word', el)
    runTextPointCommand('forward-word', el)
    expect(el.value.slice(el.selectionStart, el.selectionEnd)).toBe('hello world')
    await runKillCommand('kill-ring-save', el)
    await settled()
    expect(clip).toBe('hello world')
    expect(el.value, '复制不该改内容').toBe('hello world again')
  })

  it('⌃⎵ → 移动 → ⌃W:选中那段被剪掉,选中态也撤了', async () => {
    const el = ta('hello world', 0)
    runTextPointCommand('set-mark', el)
    runTextPointCommand('forward-word', el)
    await runKillCommand('kill-region', el)
    expect(el.value).toBe(' world')
    expect(ringSnapshot().entries[0]).toBe('hello')
  })
})
