// 「系统通知横幅点下去,Electron 到底收不收得到 click」—— 通知链路上**唯一**没有断言的那一段。
//
// 这条链路一直是切成两半验的,因为中间那一刀是 OS:
//   · 渲染层那半(点了之后界面切到哪儿)→ notify-goto-probe.mjs 的 NG1–NG5;
//   · 主进程那半(窗口叫到前台 / 关着窗时补投)→ main/nav.test.ts;
//   · 而**横幅本身点不点得动**,两边都够不着 —— 单测里的 Notification 是个桩,
//     e2e 又点不到 OS 画的横幅。就是这份探针补上的那一段。
//
// 2026-08-19 补它是因为那一段真的坏了,而且坏得完全看不见:`systemNotify` 里
// `const n = new Notification(...)` 是个 native 对象的 JS 壳,`show()` 之后没人指着它,
// GC 一跑壳就没了、`click` 监听器跟着没 —— **横幅照弹,点了没反应**,且只在"隔了一会儿
// 才点"时发生(早点一秒是好的)。没有任何报错,没有任何断言会红。
// 而「本轮已完成」那条恰恰只在你不在电脑前时才发,你回来才点,正正落在那个窗口里。
//
// ── 怎么验的 ────────────────────────────────────────────────────────────────
// 两档**对照**,唯一的差别是一行强引用(见 notify-click-main.mjs):
//   keep   攥住对象 → 期望点得动
//   nokeep 不攥     → 期望点不动(= 修复前的样子)
// 横幅由脚本自己按:走 System Events 对 NotificationCenter 的 AX 树做 AXPress。
//
// ⚠️ nokeep 那条断言的是「**旧 bug 仍然复现**」,它是阴性对照 —— 没有它,keep 的绿就
//    可能只是"随便点哪儿都会绿"。哪天它红了,先别回退 keep 那行:更可能是 Electron/V8
//    改了回收时机,那时该做的是把这条放宽成"只记录不判红",而不是把修复撤掉。
//
// ⚠️ 代价(所以它在 foreground 档,默认不跑):
//    · 会在你正工作的桌面上**真的弹两张横幅**并按下去;
//    · 依赖「辅助功能」权限(osascript 要能读 System Events 的 AX 树);
//    · 按之前会核对横幅标题,但如果恰好有别的通知压在最上面,这一轮会判前提不成立而红
//      —— 那是刻意的,宁可红也不要按到别人的通知上还当成绿。
//
// 跑法:node e2e/notify-click-probe.mjs

import { execFileSync, spawn } from 'child_process'
import { openSync, readFileSync, closeSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { group, check, report, ok, eq, sleep, macOnly } from './harness.mjs'

group('通知横幅点不点得动(NC1-NC3)')

// 两条各自独立的理由,少一条都不够:
//  · 横幅由脚本自己按 —— 走 System Events 对 NotificationCenter 的 **AX 树**做 AXPress,
//    那棵树是 macOS 的;
//  · colima VM 里根本没有通知服务,Electron 自己就说了:
//    `org.freedesktop.Notifications was not provided by any .service files`
//    (libnotify 连 D-Bus 代理都连不上)。横幅压根没上过屏,"点不点得动"无从谈起。
macOnly('靠 System Events 按 NotificationCenter 的 AX 树;而且 VM 里没有 D-Bus 通知服务,横幅根本上不了屏')

const ELECTRON = resolve('node_modules/.bin/electron')
const MAIN = resolve('e2e/notify-click-main.mjs')
/** 横幅在屏幕上待多久 —— 系统默认约 5s,2.5s 时按最稳。 */
const PRESS_AT = 2500

const osa = (script) => execFileSync('osascript', ['-e', script], { encoding: 'utf8' }).trim()

/** 最上面那张横幅在 AX 树里的位置(结构由 macOS 决定,2026-08-19 在 Darwin 25.5 上实测)。 */
const BANNER = 'group 1 of scroll area 1 of group 1 of group 1 of window "Notification Center"'

/** 最上面那张横幅的标题;读不到(没有横幅 / 没权限)返回 ''。 */
function bannerTitle() {
  try {
    return osa(`tell application "System Events" to tell process "NotificationCenter" to return value of static text 1 of ${BANNER}`)
  } catch {
    return ''
  }
}

/**
 * 跑一档:发横幅 → 等它上屏 → 核对标题 → 按下去 → 看子进程有没有打 `>>> CLICK`。
 *
 * 子进程的 stdout 落到临时文件而不是管道:管道要边跑边读,而这里只关心"最后有没有那一行"。
 */
async function runMode(mode) {
  const logPath = join(tmpdir(), `selena-notify-click-${mode}-${process.pid}.log`)
  const fd = openSync(logPath, 'w')
  const child = spawn(ELECTRON, ['--js-flags=--expose-gc', MAIN, mode], {
    stdio: ['ignore', fd, fd]
  })
  try {
    await sleep(PRESS_AT)
    const title = bannerTitle()
    let pressed = false
    if (title === `selena-probe ${mode}`) {
      try {
        osa(`tell application "System Events" to tell process "NotificationCenter" to perform action "AXPress" of (${BANNER})`)
        pressed = true
      } catch {
        pressed = false
      }
    }
    // 给 click 一点跨进程送达的时间。
    await sleep(1500)
    const out = readFileSync(logPath, 'utf8')
    return { title, pressed, out, clicked: out.includes('>>> CLICK') }
  } finally {
    child.kill()
    closeSync(fd)
    rmSync(logPath, { force: true })
  }
}

const keep = await runMode('keep')
const nokeep = await runMode('nokeep')

await check('NC1', '前提:两档的横幅都真的上了屏,而且真按下去了', async () => {
  // 这一条不是形式主义 —— 它挡的是**最坏的那种假绿**:权限没给 / 通知被系统拒了 /
  // 按到了别人的通知上,此时 NC3(期望点不动)会自动"通过",而 NC2 会红得莫名其妙。
  for (const [name, r] of [
    ['keep', keep],
    ['nokeep', nokeep]
  ]) {
    ok(!r.out.includes('UNSUPPORTED'), `${name}:这台机器报告支持通知`)
    ok(!r.out.includes('NO_GC'), `${name}:--js-flags=--expose-gc 生效了(不生效这轮结论不算数)`)
    ok(r.out.includes('READY'), `${name}:子进程发完横幅并榨过 GC`)
    eq(r.title, `selena-probe ${name}`, `${name}:最上面那张横幅是自己发的(不是别人的通知压在上面)`)
    ok(r.pressed, `${name}:AXPress 按下去了(按不动多半是「辅助功能」权限没给 osascript)`)
  }
})

await check('NC2', '攥住引用的:点得动 —— 这就是 src/main/notify.ts 里 live 数组存在的全部理由', async () => {
  ok(keep.clicked, `keep 档收到了 click(子进程输出:${JSON.stringify(keep.out.trim())})`)
})

await check('NC3', '不攥引用的:点不动 —— 阴性对照,证明上面那条绿不是白给的', async () => {
  ok(
    !nokeep.clicked,
    `nokeep 档不该收到 click。收到了 ⇒ GC 没回收它,或 Electron 改了行为 —— 看文件头那段,别急着回退修复`
  )
})

report()
