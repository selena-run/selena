// 应用菜单 —— 存在的理由是**从默认菜单手里改掉两记加速键**:把 ⌘W 要回来(给「关闭标签」),
// 以及把 ⌘R 从「重新载入」上摘走(2026-08-16,见下面「显示」那一档)。两处都只能靠手写这一档
// 达成 —— MenuItem 造好之后 `accelerator` 是只读的,role 版本改不动。
// 「编辑」那一档也手写:里面的撤销 / 重做要撤我们自己那份历史,role 版本撤的是浏览器的。
//
// ── 为什么以前没有这个文件 ──────────────────────────────────────────────────
// 本应用从来没调过 `Menu.setApplicationMenu`,于是 macOS 上挂的是 **Electron 的默认菜单**,
// 而它的 Window→Close 占着 `⌘W`。这在「⌘ 就是 Meta」之前无所谓,之后就撞上了:
// emacs 的 `M-w` 是**复制区域**,当时默认键位表里 `kill-ring-save` 绑的正是 `meta+w`。
//
// ⚠️ 2026-08-15「⌥ 接管 Meta」之后 `M-w` 搬去了 ⌥W,⌘W 上换成了 `close-tab`。
//    **这个文件照旧要**,理由从一条变成两条:
//      ① 用户要的防误触:关整扇窗必须多按一个 ⇧(他原话:「很容易误操作」)——
//         这跟 Meta 归谁没关系,单独成立;
//      ② ⌘W 得空出来给「关闭标签」,那是浏览器惯例(⌘W 关标签 / ⇧⌘W 关窗)。
//    下面那段 renderer-local 的机制说明**不要删**:它眼下没有当事人(emacs 那一族全在
//    ⌃ 和 ⌥ 上,默认菜单一个都不占),但谁把一条 renderer-local 命令绑到 ⌘ 上就会重演。
//
// ── 为什么 preventDefault 救不了它(这一条是这个文件的全部理由)────────────────
// `routeShortcut` 挂在 `before-input-event` 上,**抢在**菜单加速键之前 —— 把 leader 录成
// ⌘M 时,它就是这么从「最小化」手里把那一记抢回来的(默认 leader 是 ⌥M,不欠菜单什么;
// 但设置页里 ⌘M 那一档一直在,e2e/leader-minimize-probe.mjs 专门盯着它)。
// 但那条路只对 **channel 投递**的命令成立:
//
//   channel 投递        fireAction → return true → event.preventDefault() → 菜单那记被吃掉 ✓
//   renderer-local 投递 canFire = false → return **false**(放行)→ 菜单先于页面消费掉 ✗
//
// 那句「解析得出来 ≠ 发得出去,发不出去就放行」的纪律本身是对的(裸 Enter 全靠它),
// 它只是隐含假设了「放行 = 落回页面」—— 而 mac 上 ⌘W 放行等于**落进 NSMenu**,
// 页面的 keydown 一次都没收到。现场表现:选中一段字按 ⌘W,整扇窗连着所有对话一起关掉。
//
// 于是只剩一条干净的路:**让菜单别再要这个键**。刻意不选另外两条 ——
//   · 「renderer-local 也 preventDefault,再发一条 IPC 让渲染层执行」:那等于给同一族命令
//     开出第二条执行路(keydown 一条、IPC 一条),而「没选中就放行」这个判断在主进程做不了
//     (它要 DOM 选区)。两条路一分叉就会走散,那是这个仓库反复警告过的事。
//   · 「`Menu.setApplicationMenu(null)`」:mac 上会把 App 菜单(关于/服务/隐藏)、Edit 里的
//     ⌘X/⌘C/⌘V/⌘A、View 里的缩放全一起端掉 —— 为了一个键赔掉一整排。
//
// ⚠️ 只在 **darwin** 上装。整族 emacs 键在 Windows/Linux 的默认键位表里都是空串
//    (store.ts 那支 `Object.fromEntries(... '')`,理由记在它上面:那边 Ctrl 是应用主
//    修饰键、Alt 是菜单加速键的地盘),所以没有撞车;而那两个平台的菜单栏是真的在用。

import { BrowserWindow, Menu, type MenuItemConstructorOptions } from 'electron'

/**
 * 关闭窗口的键位:**⌥⌘W**。
 *
 * ★ 2026-08-17 从 ⇧⌘W 换过来的,而且换的理由不是审美 —— **⇧⌘W 这一记键在 Electron 里
 *   根本拿不到**。e2e/nsmenu-probe.mjs 用 System Events 发真 CGEvent(不是 sendInputEvent
 *   那种注进 Electron 内部的合成事件)量了一张表:
 *
 *     ⌘P    → 主进程 before-input-event 收到 M-KeyP     ✓
 *     ⌘M    → 收到 M-KeyM(之后照样被系统最小化)         ✓
 *     ⌥M    → 收到 A-KeyM                              ✓
 *     ⌘W    → 收到 M-KeyW                              ✓
 *     ⇧⌘T   → 收到 M-S-KeyT  ← 双修饰键的对照组,发得出去  ✓
 *     ⌥⌘W   → 收到 M-A-KeyW                            ✓
 *     ⌃⌘W   → 收到 M-C-KeyW                            ✓
 *     ⇧⌘W   → **一条都没有**                            ✗
 *     ⇧⌘Q   → **一条都没有**(它是系统的「注销」)          ✗
 *
 *   而且 ⇧⌘W 那一记:主进程的 before-input-event 收不到、**渲染层的 keydown 也收不到**、
 *   `mainWindow.on('close')` 一次都没触发、把整个应用菜单 `setApplicationMenu(null)`
 *   摘掉之后**照样收不到**。三处全空 ⇒ 吃掉它的既不是我们的 NSMenu 项、也不是页面里的
 *   哪个 handler,是 Electron/Chromium 内部(⇧⌘W 在 Chromium 的 reserved 表里就是
 *   Close Window)。**应用层没有任何一个位置能拦住它**,所以只能换键,修不了。
 *
 * ⚠️ 这一条推翻了 2026-08-16 那次的判断(「搬到 before-input-event 就够了,它是整条链
 *    最前面的一环」)。那次之所以敢那么说,是因为**当时没有一支测试走得了真键盘链** ——
 *    全套 e2e 都用 sendInputEvent,它天然绕过 NSMenu 与 Chromium 那一截。nsmenu-probe
 *    就是为补上这一截建的。
 *
 * ⚠️ 用户要的那道防误触**原样保住**:仍然是「⌘W 关标签 / ⌘W+一个修饰键 关窗」,
 *    只是那个修饰键从 ⇧ 换成了 ⌥(他原话:「很容易误操作」,守的是"别和关标签差一记")。
 *
 * ⚠️ 改这里必须同步改 `shared/store.ts` 的 `RESERVED_SIGNATURES`(那张表是设置页
 *    「这个键被占着」的唯一依据,也是默认键位的闸)—— 签名写法是 `meta+alt+w`。
 */
export const CLOSE_WINDOW_ACCELERATOR = 'Alt+Cmd+W'

/**
 * 上面那个加速键的**键签名**写法(`shared/store.ts` 的 `keySignature` 那套)。
 *
 * 关窗**不挂在 NSMenu 上**:真正执行它的是主进程 `before-input-event` 里的 routeShortcut
 * (index.ts)。菜单项留着,身份是"鼠标入口 + 键帽提示"。
 *
 * ⚠️ **两处必须同时改**:加速键给 NSMenu 看,签名给 routeShortcut 看,写岔了的表现是
 *    「菜单栏上印着 ⌥⌘W,按下去却没反应」。close-guard.test.ts 有一条把两者换算过来
 *    比一遍(acceleratorToSignature),改岔了当场红。
 */
export const CLOSE_WINDOW_SIGNATURE = 'meta+alt+w'

/**
 * 「重新载入」挪到的新键位(2026-08-16)。
 *
 * ⚠️ **不是 ⌥⌘R** —— 那一记已经是「右侧面板」的默认键位(shared/panels.ts 的
 *    `toggle-preview`)。第一版就是这么写的,被 panels.test.ts 那条
 *    「默认键位不踩系统 / 默认菜单的保留键」当场抓住了 —— 那条断言正是为这种事设的闸。
 *    ⌃⌘ 这一档在 macOS 上基本空着(只有系统的 ⌃⌘F 全屏),而本仓一条默认键位都没落在那儿。
 *
 * ⚠️ 改这里也要同步 `shared/store.ts` 的 `RESERVED_SIGNATURES`(签名写法 `meta+ctrl+r`)。
 */
export const RELOAD_ACCELERATOR = 'Ctrl+Cmd+R'

/**
 * 装上应用菜单。非 darwin 直接返回(保留 Electron 默认菜单)。
 *
 * 能用 role 的都用 role —— role 自带 macOS 的标准文案、标准位置和标准
 * 加速键,手写一遍只会在下一个 Electron 版本里悄悄和系统走散。
 *
 * `edit` = 点了「编辑」里的撤销 / 重做(shortcut-router.ts 的 editFromMenu;那边 import 这个文件,
 * 所以由 index.ts 递进来)。
 */
export function installAppMenu(edit: (cmd: 'undo' | 'redo') => void): void {
  if (process.platform !== 'darwin') return

  const template: MenuItemConstructorOptions[] = [
    { role: 'appMenu' }, // 关于 / 服务 / 隐藏 ⌘H / 隐藏其他 ⌥⌘H / 退出 ⌘Q
    {
      // 除了头两条,照 Electron 自己的 `editMenu` 排。名字也留着它的:mac 认 `Edit` 这个名字,往里添
      // 「听写」和「表情与符号」。
      role: 'editMenu',
      submenu: [
        // ⚠️ 不给 `role: 'undo'` / `'redo'`:那撤的是浏览器自己那份历史,看不见 ⌃K 那些改字命令,
        //    光标在别处也会去改输入框的草稿(renderer 的 undo-ring.ts 文件头)。
        // ⌘Z 这两记印在这儿,但页面先看到按键:输入框接住了就轮不到菜单,不会撤两回。
        // (这个先后 e2e 造不出来,只能真机按:剪一段、打几个字,按一下 ⌘Z 该只退一步。)
        { label: 'Undo', accelerator: 'Cmd+Z', click: () => edit('undo') },
        { label: 'Redo', accelerator: 'Shift+Cmd+Z', click: () => edit('redo') },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' },
        { type: 'separator' },
        {
          label: 'Substitutions',
          submenu: [
            { role: 'showSubstitutions' },
            { type: 'separator' },
            { role: 'toggleSmartQuotes' },
            { role: 'toggleSmartDashes' },
            { role: 'toggleTextReplacement' }
          ]
        },
        { label: 'Speech', submenu: [{ role: 'startSpeaking' }, { role: 'stopSpeaking' }] }
      ]
    },
    {
      // ⚠️ 这一档也**手写**,和下面「窗口」那一档同一个理由,只是当事人不同:
      //    `{ role: 'viewMenu' }` 白送一记 **⌘R 重新载入**,而那是浏览器的键位、不是应用的。
      //    在一个聊天应用里按下去的后果是整个 UI 重载 —— 而 ⌘R 就挨着 ⌘T(新建对话)和
      //    ⌘E,是纯粹的误触风险,换不来任何东西(这个应用没有"刷新"这个概念,状态本来就
      //    是活的)。所以它**不是被拿去给谁让位**,是它本来就不该在那个位置上。
      //
      //    重新载入本身**留着**(开发时真的要用),挪到 ⌥⌘R;`forceReload`(⇧⌘R,忽略缓存)
      //    整条去掉 —— 它对一个 file:// 装出来的应用没有意义,而它占着的 ⇧⌘R 更该空着。
      //    其余几条(开发者工具 / 缩放三条 / 全屏)一个字不动,照旧用 role:role 自带 macOS
      //    的标准文案与标准加速键,手写一遍只会在下一个 Electron 版本里悄悄和系统走散。
      label: '显示',
      submenu: [
        { role: 'reload', label: '重新载入', accelerator: RELOAD_ACCELERATOR },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '进入全屏幕' }
      ]
    },
    {
      // ⚠️ 这一档**手写**,不能用 `{ role: 'windowMenu' }` —— 整个文件就是为了这里这一行
      //    `accelerator`。role 版本里 Close 恒是 ⌘W,而 MenuItem 造好之后 accelerator 是只读的,
      //    改不动;只能自己排一遍这一档。
      label: '窗口',
      submenu: [
        // ⌘M 留着。2026-08-15 之前 leader 默认就踩在它上面,现在 leader 默认是 ⌥M(= emacs
        // 的 `M-m`),⌘M 平时就是老老实实的「最小化」。
        // **但仍然不能因此就当它没事**:⌘M 是设置页里 leader 的第二个选项(RESERVED_SIGNATURES
        // 里登记着,录上去会出那句「原本是系统的「最小化」」的警告但照样存得住)。用户真录了
        // 之后,leader 是 channel 投递、`routeShortcut` 在 before-input-event 里抢得到,
        // 菜单这一记就轮不上 —— 谁赢由用户在设置页决定,菜单这边不该替他做主。
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        { type: 'separator' },
        {
          label: '关闭窗口',
          // ⌘W 留给「关闭标签」,关窗多按一个修饰键 —— 那道防误触是用户自己要的
          // (他原话:「很容易误操作」)。修饰键 2026-08-17 从 ⇧ 换成了 ⌥,理由在
          // CLOSE_WINDOW_ACCELERATOR 上面那张实测表里(⇧⌘W 在 Electron 里根本收不到)。
          //
          // ⚠️ 这一行 accelerator 现在**只是键帽**:真正执行关窗的是主进程
          //    before-input-event 里的 routeShortcut(index.ts),它先到、`return true`
          //    顺带 preventDefault,菜单这一记根本轮不上。留着它是为了菜单栏上印出 ⌥⌘W
          //    ——「按键能干什么」得让人看得见。
          accelerator: CLOSE_WINDOW_ACCELERATOR,
          /**
           * ⚠️ **刻意不给 `role: 'close'`,鼠标那条路只走 click。**
           *
           * Electron 39.8.10 的 MenuItem#click 逐字是:
           *
           *     execute(this.role, focusedWindow, focusedWebContents)
           *       || (typeof click === 'function' ? click(...) : ...sendActionToFirstResponder(this.selector))
           *
           * 三件实测出来的事凑成了一个死结:
           *  ① Electron 传给 execute 的第二个参数就是 `BrowserWindow.getFocusedWindow()`;
           *  ② `roles.execute('close', …)` 在那个参数为 null 时返回 false;
           *  ③ 这一项的 `selector` 是 **null**(不是 `performClose:`)。
           * ⇒ 窗口一旦不是 key window,带 role 的那条就是**彻底的 no-op**:不关窗、不报错、
           *   没有任何反馈。换成纯 click 之后动作是我们自己的代码,窗口自己找,一定跑得到。
           */
          click: (_item, focused) => {
            const w = focused ?? BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
            // close() 不是 destroy() —— 走 index.ts 那个 close 守卫,先问一句再关。
            w?.close()
          }
        },
        { type: 'separator' },
        { role: 'front', label: '前置全部窗口' }
      ]
    }
  ]

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
