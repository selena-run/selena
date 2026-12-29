// 「要前台、发真键」那几支共用的一层:发键前的闸、输入源和剪贴板的存还、总时长上限、排练。
// 不是探针,别登记进 probes.mjs。测试在 realkeys.test.mjs;那道闸在真机上单独验的是 key-gate-probe.mjs。
//
// 为什么要有它:真键发给**当时的前台应用**。人切走了、别的窗口弹上来了,下一记
// ⌥⌘W 就关掉他正在用的窗口。所以「看一眼前台」和「发这一记」写在**同一段 AppleScript** 里 —— 分两趟
// osascript 的话,中间那一两百毫秒什么都可能发生。前台不对就整支停下,而且从此一记都不再发:这时候把
// 被测的应用抢回前台接着按,等于在和坐在电脑前的人抢键盘。真按键的 press-key.swift 按之前自己还会再看一次。
//
// ⚠️ 这个文件不 import harness.mjs:单测要引它,而 harness 一加载就挂上全局的异常处理。

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 排练:在 Linux 上把整支从头走一遍,真键换成 sendInputEvent(不经过系统菜单和输入法)。
 * 只用来验脚本自己没写错 —— 选择器、步骤、判据。**排练绿不等于 Mac 上绿。**
 */
export const REHEARSE = process.platform !== 'darwin' && process.env.SELENA_E2E_REHEARSE === '1'

// ── 键 ──────────────────────────────────────────────────────────────────────
// 一记键全用应用自己的写法(`meta+shift+z`),省得一处写 AppleScript、一处写 Electron,两份对不上。

/** 键名 → [mac 键码(ANSI), 浏览器的 code, sendInputEvent 的 keyCode(不写 = 键名本身)]。 */
const KEYS = {
  '=': [24, 'Equal'],
  '-': [27, 'Minus'],
  ']': [30, 'BracketRight'],
  '[': [33, 'BracketLeft'],
  "'": [39, 'Quote'],
  ';': [41, 'Semicolon'],
  '\\': [42, 'Backslash'],
  ',': [43, 'Comma'],
  '/': [44, 'Slash'],
  '.': [47, 'Period'],
  '`': [50, 'Backquote'],
  enter: [36, 'Enter', 'Return'],
  tab: [48, 'Tab', 'Tab'],
  space: [49, 'Space', 'Space'],
  backspace: [51, 'Backspace', 'Backspace'],
  escape: [53, 'Escape', 'Escape'],
  home: [115, 'Home', 'Home'],
  end: [119, 'End', 'End'],
  f3: [99, 'F3', 'F3'],
  f4: [118, 'F4', 'F4'],
  f16: [106, 'F16', 'F16'],
  arrowleft: [123, 'ArrowLeft', 'Left'],
  arrowright: [124, 'ArrowRight', 'Right'],
  arrowdown: [125, 'ArrowDown', 'Down'],
  arrowup: [126, 'ArrowUp', 'Up']
}
// 两张表按苹果 HIToolbox/Events.h 的 kVK_ANSI_*。
const LETTERS = { a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17, o: 31, u: 32, i: 34, p: 35, l: 37, j: 38, k: 40, n: 45, m: 46 }
const DIGITS = { 1: 18, 2: 19, 3: 20, 4: 21, 6: 22, 5: 23, 9: 25, 7: 26, 8: 28, 0: 29 }
for (const [k, n] of Object.entries(LETTERS)) KEYS[k] = [n, `Key${k.toUpperCase()}`]
for (const [k, n] of Object.entries(DIGITS)) KEYS[k] = [n, `Digit${k}`]

const MOD_KEY = { meta: 55, shift: 56, alt: 58, ctrl: 59 }
const INPUT_MOD = { meta: 'meta', ctrl: 'control', alt: 'alt', shift: 'shift' }

/** `meta+shift+z` → 键码、code、修饰键。认不得的键当场抛:别把一记没定义的键悄悄发成别的。 */
export function parseKey(sig) {
  const mods = sig.split('+')
  const key = mods.pop()
  const hit = KEYS[key]
  if (!hit || mods.some((m) => !MOD_KEY[m])) throw new Error(`不认识这一记键:「${sig}」`)
  return { key, mods, mac: hit[0], code: hit[1], keyCode: hit[2] ?? key }
}

/** 这一记写成 AppleScript 里的一句:交给 press-key.swift 按给 `pid`(`tool` = 编好的那个),为什么不用 `key code` 见那边。 */
export function appleKey(sig, tool, pid) {
  const { mods, mac } = parseKey(sig)
  return `do shell script "'${tool}' ${[pid, mac, ...mods.map((m) => MOD_KEY[m])].join(' ')}"`
}

/** 排练和布景用:这一记写成 sendInputEvent 的那几条。不带 ⌘⌃⌥ 的可见字符要多一条 char 才进得了框。 */
export function inputEvents(sig) {
  const { key, mods, code, keyCode } = parseKey(sig)
  const ev = { keyCode, code, modifiers: mods.map((m) => INPUT_MOD[m]) }
  const plain = !mods.some((m) => m !== 'shift') && (key.length === 1 || key === 'space')
  const char = key === 'space' ? ' ' : mods.includes('shift') ? key.toUpperCase() : key
  return [{ ...ev, type: 'keyDown' }, ...(plain ? [{ type: 'char', keyCode: char, modifiers: ev.modifiers }] : []), { ...ev, type: 'keyUp' }]
}

// ── 闸 ──────────────────────────────────────────────────────────────────────

/** 发错窗口就收不回来的那几记。发之前要在调用处写明 `danger: true`,闸照样过。 */
const DANGER = new Set(['meta+q', 'meta+h', 'meta+alt+h', 'meta+alt+w', 'meta+w', 'meta+shift+w', 'meta+m'])

/** 前台不是 `pid` 就报错、不发;是,才做 `action`。 */
export const gated = (pid, action) =>
  [
    'tell application "System Events"',
    '  set f to unix id of first process whose frontmost is true',
    `  if f is not ${pid} then error ("front:" & f) number 9001`,
    `  ${action}`,
    'end tell'
  ].join('\n')

/** osascript 抛出来的那段话:是闸拦下的(带前台的 pid),还是别的错。 */
export function readFailure(text) {
  const hit = /front:(\d+)/.exec(text)
  if (hit) return { front: Number(hit[1]) }
  const line = text.split('\n').find((l) => l.includes('execution error')) ?? text
  return { error: line.replace(/^.*execution error:\s*/, '').trim() }
}

/**
 * 一把只往被测应用里按的键盘。
 *
 * `run(script)` 跑一段 AppleScript,抛就是没成;`tool` 是按键的那个小工具。`stop(why)` 是前台不对时怎么收场;它回来之后这把键盘
 * 也不再出声。`ready` 在每一记之前调,回一句「为什么这会儿不能按」,空串就是能按。`who` 问前台叫什么名字。
 */
export function makeKeyboard({ pid, run, tool, stop, ready = async () => '', who = () => '' }) {
  let dead = ''
  const send = async (action, label) => {
    if (dead) throw new Error(`已经停下了,${label} 没有发:${dead}`)
    const blocked = await ready()
    if (blocked) {
      dead = blocked
      await stop(`${dead} —— ${label} 没有发出去,后面的也都不发了`)
      throw new Error(dead)
    }
    try {
      run(gated(pid, action))
    } catch (e) {
      const { front, error } = readFailure(String(e.stderr || e.message))
      if (front === undefined) return error
      dead = `前台是「${who() || '?'}」(pid=${front}),不是被测的应用(pid=${pid})`
      await stop(`${dead} —— ${label} 没有发出去,后面的也都不发了`)
      throw new Error(dead, { cause: e })
    }
    return ''
  }
  return {
    async press(sig, { danger = false } = {}) {
      if (DANGER.has(sig) && !danger) throw new Error(`${sig} 发错窗口收不回来,调用处要写明 danger: true`)
      const error = await send(appleKey(sig, tool, pid), sig)
      if (!error) return
      // 没给「辅助功能」权限就是死在这儿:后面每一记都一样,别一条条红下去。
      dead = `发不出 ${sig}:${error}`
      await stop(`${dead}(先看「系统设置 → 隐私与安全性 → 辅助功能」给没给跑这支的那个应用)`)
      throw new Error(dead)
    },
    /** 点菜单栏里的一项,如 ('Edit', 'Undo')。 */
    async menu(bar, item) {
      const error = await send(`click menu item "${item}" of menu 1 of menu bar item "${bar}" of menu bar 1 of (first process whose unix id is ${pid})`, `菜单 ${bar} → ${item}`)
      if (error) throw new Error(`点不到菜单 ${bar} → ${item}:${error}`)
    }
  }
}

// ── 输入源 ───────────────────────────────────────────────────────────────────

/** 纯键盘布局,上面没有输入法。 */
export const ABC = 'com.apple.keylayout.ABC'

/**
 * 编好的小工具(同目录下的 `<name>.swift`),回它的路径。文件名带源码的指纹:同一台 Mac 上好几份代码共用这个
 * 临时目录,只比时间的话,别的那份后编出来的旧版会被当成最新的,少一条命令,一开场就退。
 *
 * ⚠️ 名字别写成 `selena-xxx-…`:那是测试临时目录的样子,满十分钟就被下一支开场时清掉(cleanup.mjs 的
 *    sweepStale),而那时这边已经认准了它在,切不走输入法,也还原不回来。
 */
function swiftTool(name) {
  const src = new URL(`${name}.swift`, import.meta.url).pathname
  const bin = join(tmpdir(), `selena-${name.replace('-', '')}.${createHash('sha256').update(readFileSync(src)).digest('hex').slice(0, 12)}`)
  if (!existsSync(bin)) execFileSync('swiftc', ['-O', '-o', bin, src], { stdio: 'inherit' })
  return bin
}
export function inputSourceTool() {
  const bin = swiftTool('input-source')
  return (...args) => execFileSync(bin, args, { encoding: 'utf8' }).trim()
}

/** 记下现在这个输入源,回来时换回去;原来没启用、是我们打开的那几个,再关上。 */
export function inputSources(tool) {
  const from = tool('current')
  const opened = []
  return {
    from,
    current: () => tool('current'),
    select(id) {
      if (tool('enabled', id) === 'no') opened.push(id)
      tool('select', id)
    },
    /** 回一句话:还原得怎么样。空串 = 本来就没动。没还原成就抛。 */
    restore() {
      const moved = tool('current') !== from
      if (moved) tool('select', from)
      const now = tool('current')
      if (now !== from) throw new Error(`该是 ${from},现在是 ${now}`)
      const said = moved ? [`输入法已经换回 ${from}`] : []
      for (const id of opened.splice(0)) {
        try {
          if (id !== from) tool('disable', id)
        } catch (e) {
          said.push(`临时启用的 ${id} 没关上(${e.message.split('\n')[0]}),不要的话去「系统设置 → 键盘」的输入法里删掉`)
        }
      }
      return said.join(';')
    }
  }
}

// ── 剪贴板 ───────────────────────────────────────────────────────────────────

/** `clipboard info` 报出来的类型里,只还原文字会丢掉哪些。 */
export function clipboardLoss(info) {
  const kinds = [
    [/PNGf|TIFF|GIF|JPEG|picture/i, '图片'],
    [/furl/i, '文件'],
    [/RTF|HTML|styled/i, '文字的格式']
  ]
  return kinds.filter(([re]) => re.test(info)).map(([, name]) => name)
}

/** 系统剪贴板。`LC_ALL`:没有它 pbcopy / pbpaste 按 MacRoman 读写,中文全花。 */
const UTF8 = { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' }
export const readClipboard = () => execFileSync('pbpaste', { encoding: 'utf8', env: UTF8 })
export const writeClipboard = (text) => void execFileSync('pbcopy', { input: text, env: UTF8 })

// ── 一整场 ───────────────────────────────────────────────────────────────────

const osa = (script) => execFileSync('osascript', ['-e', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const clipboardInfo = () => {
  try {
    return osa('clipboard info')
  } catch (e) {
    console.log(`  · 问不出剪贴板里有哪些类型(${e.message.split('\n')[0]}),只还原文字`)
    return ''
  }
}
const frontPid = () => Number(osa('tell application "System Events" to get unix id of first process whose frontmost is true'))
const frontName = () => osa('tell application "System Events" to get name of first process whose frontmost is true')
/** 把访达顶到前台,回它的进程名。按 bundle id 找:进程名会不会跟着系统语言变成「访达」,没核实过。 */
export const frontFinder = () => {
  const finder = 'first process whose bundle identifier is "com.apple.finder"'
  return osa(`tell application "System Events"\nset frontmost of (${finder}) to true\nget name of (${finder})\nend tell`)
}

/**
 * 开场:说一声要多久、把输入源和剪贴板记下来、挂上总时长上限。**在 `launchApp` 之前调** —— 窗口一起来就抢前台。
 *
 * 还原挂了三道:正常收尾的 `close()`、进程退出、Ctrl+C / 被 run-all 杀。都走同一个 `restore`,只做一次。
 * 被 SIGKILL 的还原不了,所以 `cap` 要比 run-all 给这支的上限短。
 *
 * @param seconds 大约要多久(说给人听的)
 * @param cap     到点还没完就停(秒)
 * @param report  harness 的 report:中途停下也得把跑过的那几条打出来
 */
export async function openStage({ seconds, cap, report }) {
  const mac = process.platform === 'darwin'
  let app = null
  const say = (s) => console.log(`  · ${s}`)

  const saved = mac ? { source: inputSources(inputSourceTool()), text: readClipboard(), lost: clipboardLoss(clipboardInfo()) } : null
  let restored = !mac
  const restore = () => {
    if (restored) return
    restored = true
    try {
      const said = saved.source.restore()
      if (said) say(said)
    } catch (e) {
      console.error(`  ‼️ 输入法没有还原,请手动切回 ${saved.source.from}:${e.message}`)
    }
    try {
      // 没动过就不写:写回去的只有文字,原来里面是图片的话等于被我们抹掉。
      if (readClipboard() === saved.text) return
      writeClipboard(saved.text)
      say(`剪贴板已经还原成原来的文字${saved.lost.length ? `;原来里面还有${saved.lost.join('、')},还原不了` : ''}`)
    } catch (e) {
      console.error(`  ‼️ 剪贴板没有还原:${e.message}`)
    }
  }
  process.on('exit', restore)
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => process.exit(130))

  /** 关应用偶尔会一直等下去,等不到就算了:本进程一退,Playwright 会把它杀掉。 */
  const quit = () => Promise.race([app?.close().catch(() => {}), sleep(5000)])

  /**
   * 半路停下:还原,打出跑过的,非零退出。**里面一个 await 都不能有**:它一让出去,主流程就接着往下走,
   * 会把刚还原的输入法又切走,而还原只做一次。应用不在这儿关,本进程一退 Playwright 就把它杀掉。
   */
  const abort = (why) => {
    console.log(`\n\x1b[31m✗ 停下了:${why}\x1b[0m`)
    restore()
    report()
    process.exit(1)
  }
  const timer = setTimeout(() => abort(`超过 ${cap} 秒还没跑完`), cap * 1000)

  // 断言外面抛的(等不到某个选择器)归这儿,要抢在 harness 前面:它那边原样再抛一次,node 就直接以 7 退出,
  // 一个 exit 钩子都不跑。删临时目录失败的仍旧交给它,它会补打分再退。
  process.prependListener('uncaughtException', (e) => {
    restore()
    if (!/^(rm|rmdir|unlink)$/.test(e?.syscall ?? '')) abort(`断言外面出错了,后面的都没跑\n${e?.stack ?? e}`)
  })

  if (REHEARSE) console.log('\x1b[33m⚑ 排练:键用 sendInputEvent 发,不经过系统菜单和输入法。绿了只说明脚本走得通,不是 Mac 上的结果。\x1b[0m')
  else if (mac) {
    if (saved.lost.length) say(`剪贴板里现在有${saved.lost.join('、')},跑完只还原得了文字`)
    console.log(`\n\x1b[1m接下来约 ${seconds} 秒别碰键盘鼠标\x1b[0m(切走的话这支会立刻停下)`)
    await sleep(3000)
  }

  return {
    source: saved?.source ?? null,
    abort,
    restore,
    /** 正常收尾,连应用一起关。之后就剩 `report()`。 */
    async close() {
      clearTimeout(timer)
      restore()
      await quit()
      if (REHEARSE) console.log('\x1b[33m⚑ 以上是排练。\x1b[0m')
    },

    /**
     * 把窗口顶到前台、核实它真的到了,回一把键盘。`stop`:前台丢了怎么收场(默认整支停下)。
     * `win`:按给哪扇窗(BrowserWindow 的 id);不写就是主窗口。
     */
    async keyboard(M, { stop = abort, win = 0 } = {}) {
      app = M.app
      const wc = (fn, a) =>
        app.evaluate(
          ({ BrowserWindow }, [id, src, arg]) => new Function('win', 'a', `return (${src})(win, a)`)(id ? BrowserWindow.fromId(id) : BrowserWindow.getAllWindows()[0], arg),
          [win, String(fn), a]
        )
      const pid = await app.evaluate(() => process.pid)
      // 主进程收到的每一记。「没到」和「到了没反应」在断言上长得一样,靠它分开。
      await wc((win) => {
        globalThis.__real = []
        win.webContents.on('before-input-event', (_e, i) => {
          if (i.type !== 'keyDown' || /^(Meta|Control|Alt|Shift)/.test(i.code)) return
          globalThis.__real.push({ code: i.code, key: i.key, mods: [i.meta && 'meta', i.control && 'ctrl', i.alt && 'alt', i.shift && 'shift'].filter(Boolean), composing: i.isComposing })
        })
      })
      const arrived = () => app.evaluate(() => globalThis.__real.splice(0))

      const synth = async (sig) => {
        await wc((win, evs) => evs.forEach((e) => win.webContents.sendInputEvent(e)), inputEvents(sig))
        await sleep(60)
      }

      // 「系统前台」和「Electron 眼里的 key window」是两件事:菜单加速键要的是后者(见 nsmenu 那支)。
      const makeKey = async () => {
        await app.evaluate(({ app }) => app.focus({ steal: true }))
        await wc((win) => win?.focus())
      }
      const isKey = () => wc((win) => !!win?.isFocused())
      /** 只在开场、和我们自己动过焦点之后调。发键途中前台丢了**不许**调它抢回来。 */
      const seize = async () => {
        if (!mac) return
        for (let i = 0; i < 8; i++) {
          osa(`tell application "System Events" to set frontmost of (first process whose unix id is ${pid}) to true`)
          await sleep(250)
          if (frontPid() !== pid) continue
          await makeKey()
          return void (await sleep(250))
        }
        await stop(`抢不到前台(前台是「${frontName()}」)`)
      }
      /**
       * 前台是我们、键盘焦点却不在我们窗口上:聚焦搜索、启动器这类浮窗开着就是这样,闸看不出来,键会进它的框。
       * 我们自己开关窗口也会短暂这样,所以先要一次,要不到再停。
       */
      const ready = async () => {
        if (await isKey()) return ''
        if (frontPid() !== pid) return '' // 交给闸去拦
        await makeKey()
        for (let i = 0; i < 10; i++) {
          await sleep(100)
          if (await isKey()) return ''
        }
        return '被测的应用在前台,键盘焦点却不在它的窗口上(多半是聚焦搜索、启动器这类浮窗开着)'
      }

      const real = mac ? makeKeyboard({ pid, run: osa, tool: swiftTool('press-key'), stop, ready, who: frontName }) : null
      const press = async (sig, { danger = false, wait = 200, sure = false } = {}) => {
        const { code } = parseKey(sig)
        for (let n = 1; ; n++) {
          if (sure) await arrived()
          await (real ? real.press(sig, { danger }) : synth(sig))
          if (!sure) break
          let hit = false
          for (let i = 0; i < 12 && !hit; i++) {
            await sleep(50)
            hit = await app.evaluate((_, c) => globalThis.__real.some((k) => k.code === c), code)
          }
          if (hit) break
          if (n === 3) throw new Error(`真键 ${sig} 连发 3 次主进程都没收到 —— 投递不可靠,这一条不作数`)
          console.log(`   ⚠️ 真键 ${sig} 第 ${n} 次没到,重发`)
        }
        await sleep(wait)
      }

      await seize()
      return {
        pid,
        /** 一记真键。`sure`:主进程没收到就重发(输入法在上面的时候别用:收不到正是要量的东西)。 */
        press,
        menu: async (bar, item) => {
          if (real) await real.menu(bar, item)
          else await wc((win, cmd) => win.webContents.send('shortcut:edit-undo', cmd), item.toLowerCase())
          await sleep(300)
        },
        /** 布景用的合成键:不经过输入法和系统菜单,不用等前台。 */
        synth,
        /** 上次问过之后主进程收到了哪几记。 */
        arrived,
        /** 这扇窗现在是不是键盘焦点所在的那扇。应用还在前台、焦点却没了 = 上面弹了个浮窗。 */
        isKey,
        seize,
        /**
         * 真的切到访达再切回来,中间一记都不发。切过去之后先看前台真是访达:是别的,就是坐在电脑前的人自己
         * 切走了,停下,不去抢回来。
         * ⚠️ Playwright 默认让页面一直自认有焦点。不先关掉那个模拟,页面收不到 blur / focus,等于没切。
         */
        async away() {
          if (!mac) {
            await wc((win) => win.blur())
            await sleep(300)
            await wc((win) => win.focus())
            return void (await sleep(300))
          }
          const finder = frontFinder()
          await sleep(600)
          const now = frontName()
          if (now !== finder) return void (await stop(`切到访达之后,前台却是「${now}」`))
          await seize()
        },
        /** 换输入源之后得让应用丢一次焦点再拿回来:不然它手里还是换之前那个。 */
        async refocus() {
          if (!mac) return
          await app.evaluate(({ app }) => app.hide())
          await sleep(300)
          await app.evaluate(({ app }) => app.show())
          await seize()
        }
      }
    }
  }
}
