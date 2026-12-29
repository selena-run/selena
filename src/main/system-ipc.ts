// System / misc IPC handlers with no shared session state: notifications, persisted
// store, image sidecar + wallpaper, audit log, login precheck, external browser,
// clipboard. Thin — takes no ctx.

import { readFileSync } from 'fs'
import { homedir } from 'os'
import { basename, join } from 'path'
import { app, BrowserWindow, clipboard, ipcMain, nativeImage } from 'electron'
import { openInBrowser } from './browser'
import { buildStamp } from './build-stamp'
import { dismissBanner, systemNotify } from './notify'
import { attachDockBadge, setBellCount } from './dock-badge'
import { ackEvent } from './notify-ack'
import { flushPendingNav } from './nav'
import { isNavTarget } from '../shared/nav'
import { listOpenWithApps, openExternalUrl, openUrlWith } from './open-with'
import { lookUpWord } from './dictionary'
import { pickBackgroundImage, saveImages } from './images'
import { readAudit } from './audit'
import { reportRendererError } from './crash-log'
import { gatewayConfigured } from './model-config'
import { claudeAuthStatus, loginCommand } from './claude-auth'
import { claudeHomeDir } from './transcript-dir'
import { migrateClaudeHome, planClaudeHomeMigration } from './claude-home-migrate'
import { DEV_USER_DATA_DIR } from './user-data'
import { getDailySuggestions } from './suggestions'
import type { BuildStamp } from '../shared/build-stamp'
import type { ClaudeHomeMigrationReport, ClaudeHomeStatus } from '../shared/claude-home'
import { CH } from '../shared/api/channels'
import { CLIPBOARD_READ_MAX } from '../shared/api/system'

export function registerSystemHandlers(): void {
  // ── ping ──────────────────────────────────────────────────────────────────
  ipcMain.handle(CH.ping, (): string => 'pong')

  // ── notify:show ───────────────────────────────────────────────────────────────
  // System notification (e.g. a long build finished while the window was in back-
  // ground). Shown from main via Electron's Notification (the renderer's web
  // Notification API is blocked by the deny-all permission handler).
  //
  // `target` = 点开这张横幅去哪(见 shared/nav.ts)。它从渲染层跨进程来 ⇒ **必须过守卫**;
  // 认不出就退回 `{kind:'app'}`(只把窗口叫到前台),而不是丢掉整条通知 —— 少跳一步是小事,
  // 该响的提醒不响是大事。
  //
  // ⚠️ 这里裸调 `systemNotify` 而不走 `notify-event.ts` 是**豁免**,理由:🔔 那一半已经由
  // 渲染层自己记了(它那边先 `pushNotice` 再叫这一声),再走 notifyEvent 就是同一件事在 🔔 里
  // 记两遍。关联靠渲染层传下来的 `eventKey` —— 两个出口共用一个名字这件事仍然成立,
  // 只是拼装发生在渲染层。豁免名单钉在 notify-event.test.ts 的源码测试里。
  ipcMain.on(CH.notify.show, (_event, title: unknown, body: unknown, target: unknown, eventKey: unknown): void => {
    if (typeof title !== 'string') return
    systemNotify({
      title,
      body: typeof body === 'string' ? body : '',
      target: isNavTarget(target) ? target : { kind: 'app' },
      // 认不出就当没有 —— 那条通知只是不参与关联(= 升级前的老行为),不该因此整条不发。
      eventKey: typeof eventKey === 'string' && eventKey ? eventKey : undefined
    })
  })

  // ── notify:dismiss ───────────────────────────────────────────────────────────
  // 轴 A:「这条记录我不想看了」→ 只把它还挂在系统通知中心里的横幅撤掉,**不动事件状态**。
  // 🔔 里删除某条 / 全部清空走这条。幂等,横幅早不在了也无所谓。
  ipcMain.on(CH.notify.dismiss, (_event, eventKey: unknown): void => {
    if (typeof eventKey !== 'string' || !eventKey) return
    dismissBanner(eventKey)
  })

  // ── notify:ack-here ──────────────────────────────────────────────────────────
  // 轴 B:「**这件事我回应了**」。和上面那条的区别是整个方案的要害(§2.3 的两条轴)——
  // 删除只撤展示副本,ack 才进状态机。
  //
  // 要做的那几件事收在 `ackEvent` 里(notify-ack.ts)—— 三条入口路共用它,各抄一遍必漏。
  // 不回写渲染层:它自己已经乐观更新过了(见 AckEventOptions.echoToRenderer)。
  ipcMain.on(CH.notify.ackHere, (_event, eventKey: unknown): void => {
    if (typeof eventKey !== 'string' || !eventKey) return
    ackEvent(eventKey)
  })

  // ── nav:ready ────────────────────────────────────────────────────────────────
  // 渲染层挂好 `nav:goto` 的监听了。补投窗口关着那会儿点下的那一跳(见 nav.ts 的 pending):
  // macOS 上关掉窗口应用还活着,那时点通知 → 现建窗口 → 页面还没挂监听,直接 send 会丢。
  ipcMain.on(CH.nav.ready, (): void => {
    flushPendingNav()
  })

  // ── badge:set ───────────────────────────────────────────────────────────────
  // Dock/taskbar unread badge. The renderer reports its in-app unread-notice count (the 秘书
  // bell); main adds the number of conversations parked on a card waiting for you and
  // writes the sum (dock-badge.ts). 0 clears it.
  // ⚠️ 以前这里是「Dock 就是 🔔 的镜像」,渲染层报几就写几 —— UX-1 起不再是:Dock = 🔔 +
  //    等你的对话数,后一半在主进程从 pending 表数(为什么不让渲染层算,见 dock-badge.ts 文件头)。
  //
  // macOS gotcha: setBadgeCount/dock.setBadge only SET the NSDockTile badge-label string
  // (they return true regardless) — macOS only RENDERS the badge if the app is authorized
  // for notifications. So the first time we need a badge, register the app by showing one
  // silent notification (Electron has no direct requestAuthorization; #22715). After the
  // user grants permission (and "Badge app icon" is on for the app — the entry is named
  // "Electron" in dev, "Selena" once packaged/signed), the badge renders on later calls.
  let notifRegistered = false
  const writeBadge = (n: number): void => {
    if (process.platform === 'darwin' && n > 0 && !notifRegistered) {
      // 只有真发出去了才算注册过 —— 发不出去(不支持/后台静默)时留着下次再试。
      // 这条只是去跟系统"报个到"换角标权限,没有任何具体内容可跳 —— `app` 是那个显式的
      // 「只把窗口叫到前台」,不是忘了填(见 shared/nav.ts 的三道闸)。
      //
      // ⚠️ 第二处**豁免**:它压根不是一条通知,是一次向系统申请权限的副作用。
      // 走 notifyEvent 会把「通知已开启」这句话记进 🔔 —— 那是纯噪音,而且它没有"哪件事"。
      notifRegistered = systemNotify({
        title: 'Selena',
        body: '通知已开启,可在 Dock 上看到未读提醒。',
        silent: true,
        target: { kind: 'app' }
      })
    }
    try {
      app.setBadgeCount(n)
    } catch {
      /* no-op on unsupported platforms */
    }
    if (process.platform === 'darwin' && app.dock) app.dock.setBadge(n > 0 ? String(n) : '')
  }
  attachDockBadge(writeBadge)
  ipcMain.on(CH.badge.set, (_event, count: unknown): void => {
    setBellCount(count)
  })

  // 持久化 store(tabs/settings)的 load/save 搬去 store-ipc.ts 了(P4-9)——那两条
  // 通道跟 fanout 的 noteStateSaved 单独耦合,不算这里"无共享状态的杂项"。

  // Chat image sidecar store: persist pasted images to disk, return content-ids the
  // renderer stores in the log so a restored conversation can re-render thumbnails.
  ipcMain.handle(CH.images.save, (_event, images: unknown) => saveImages(images))

  // Background wallpaper: pick an image via the OS dialog and persist it to the image
  // store, returning its content-id ref (or null if canceled/invalid).
  ipcMain.handle(CH.bg.pick, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return null
    return pickBackgroundImage(win)
  })

  // ── suggestions:today ─────────────────────────────────────────────────────────
  // Daily AI-generated welcome-screen example chips. Cached per local day in the
  // store; regenerates on day-rollover or when the renderer passes { refresh: true }.
  // Never rejects — falls back to a curated pool inside getDailySuggestions.
  ipcMain.handle(CH.suggestions.today, (_event, opts: unknown) => {
    const o = opts && typeof opts === 'object' ? (opts as { refresh?: unknown; avoid?: unknown }) : {}
    const refresh = o.refresh === true
    const avoid = Array.isArray(o.avoid)
      ? o.avoid.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).slice(0, 12)
      : []
    return getDailySuggestions({ refresh, avoid })
  })

  // ── audit log (read-only playback of permission decisions) ───────────────────
  ipcMain.handle(CH.audit.list, () => readAudit(200))

  // ── auth:precheck ─────────────────────────────────────────────────────────────
  // Lightweight proactive login check (DESIGN §7.6): does the user's local Claude
  // Code look logged in? Heuristic only (real auth is proven on first query): the
  // shared config exists and either has an oauth account or a keychain entry likely.
  // Never blocks; the renderer shows friendly guidance when false.
  ipcMain.handle(CH.auth.precheck, async (): Promise<{ likelyLoggedIn: boolean }> => {
    // 自建网关(设置→模型)本身就是一条可用的认证路径:这类用户可能压根没登录过
    // Claude Code,也没有 ~/.claude.json —— 不先放行会白弹一次「去登录」引导。
    if (gatewayConfigured()) return { likelyLoggedIn: true }
    // 先问 CLI 自己(地面真相)。它是这里唯一**可能**看得出"登录过但令牌已经废了"的东西 ——
    // 下面那个启发式在那种情况下恒为 true(用户报的登录过期就是这么被漏掉的)。
    // 问不出来(没装 / 超时 / 输出变了形)时返回 null,那就照旧走启发式,绝不因为探测失败说人没登录。
    const status = await claudeAuthStatus()
    if (status) return { likelyLoggedIn: status.loggedIn }
    try {
      // `.claude.json` 躺在 claudeHomeDir() **里面**,不是它的父目录(实测见
      // e2e/claude-config-dir-probe.mjs)——P2 搬完家之后这就是 Selena 自己的
      // `<userData>/claude-home/.claude.json`,不再是系统的 `~/.claude.json`。
      const raw = readFileSync(join(claudeHomeDir(), '.claude.json'), 'utf8')
      const cfg = JSON.parse(raw) as Record<string, unknown>
      // Presence of oauthAccount (subscription login) or a configured API helper both
      // indicate a usable auth path; a bare file with neither → likely not logged in.
      const likely = Boolean(cfg['oauthAccount']) || Boolean(process.env['ANTHROPIC_API_KEY']) || Boolean(process.env['ANTHROPIC_AUTH_TOKEN'])
      return { likelyLoggedIn: likely }
    } catch {
      return { likelyLoggedIn: false }
    }
  })

  // ── auth:claude-home-plan / auth:claude-home-migrate ─────────────────────────
  //
  // 「把系统 `~/.claude` 里的旧会话接进 Selena 自己的 claude-home」—— 设计文档
  // §3.P2 收尾时留下的那个已知缺口(病灶与判据见 `claude-home-migrate.ts` 顶注)。
  //
  // 归在 `auth:` 这一族下面,不另起一个命名空间:P2 那一格拍的就是「登录 / 凭据 / 会话记录」
  // 一起搬家,而这两条是那次搬家的收尾。分家的话下次读这段代码的人得先想明白"配置根"到底
  // 归谁管 —— 而它本来就只有一个主人(`initClaudeConfigDir`)。
  //
  // ⚠️ **两条分开**是刻意的:`plan` 只读、随便调;`migrate` 真的动盘。合成一条"要么给账要么
  //    动手"的开关,那个布尔就成了"预览"和"真搬"之间的唯一区别,而界面上长得一模一样 ——
  //    `transcript-migrate` 那边的 `dryRun` 已经因为同一个理由被要求"调用方必须原样给"。
  ipcMain.handle(CH.auth.claudeHomePlan, (): ClaudeHomeStatus => {
    // `devProfile`:调试实例的 userData 是 `<appData>/selena-dev`,同一颗按钮在那儿搬去的是
    // 另一个目录。判据用 basename 比对(e2e 的临时 profile 走 `--user-data-dir`,basename 对不上
    // ⇒ false,正好也不该在探针里报"这是调试实例")。
    const devProfile = basename(app.getPath('userData')) === DEV_USER_DATA_DIR
    return { ...planClaudeHomeMigration(join(homedir(), '.claude'), claudeHomeDir()), devProfile }
  })
  ipcMain.handle(CH.auth.claudeHomeMigrate, (): ClaudeHomeMigrationReport =>
    migrateClaudeHome(join(homedir(), '.claude'), claudeHomeDir())
  )

  // ── auth:login-command ────────────────────────────────────────────────────────
  // 登录框里给人拿去自己终端跑的那条命令,由主进程说了算 —— 它知道 Selena 自带的那份 claude
  // 二进制在哪(`claude-auth.ts` 的 resolveBundledClaudeBinary),也知道 Selena 自己的
  // CLAUDE_CONFIG_DIR;渲染层不该自己猜一个 PATH 里的裸名字。
  ipcMain.handle(CH.auth.loginCommand, (): string => loginCommand())

  // ── 链接打开(三个去处:内置窗口 / 系统默认 / 指定程序)────────────────────────
  // URL 全是 UNTRUSTED(模型输出、IM 消息、待办正文),校验与安全边界见 open-with.ts 文件头。
  ipcMain.on(CH.browser.open, (_event, url: unknown): void => {
    if (typeof url === 'string') openInBrowser(url)
  })
  ipcMain.on(CH.browser.openExternal, (_event, url: unknown): void => {
    openExternalUrl(url)
  })
  ipcMain.handle(CH.browser.lookUpWord, (_event, word: unknown) => lookUpWord(word))
  ipcMain.handle(CH.openwith.list, () => listOpenWithApps())
  ipcMain.handle(CH.openwith.open, (event, url: unknown, appId: unknown) =>
    openUrlWith(url, appId, BrowserWindow.fromWebContents(event.sender))
  )

  // ── clipboard:write ──────────────────────────────────────────────────────────
  // Renderer clipboard writes go through Electron's clipboard module here, so they
  // aren't blocked by the sandbox / the deny-all permission handler.
  // 渲染层 ErrorBoundary 上报(设计文档 P1-6)。UNTRUSTED:长度封顶,免得一个渲染循环
  // 里反复抛的组件把崩溃日志灌满 —— 那份日志本身已经有界+会折叠(logfile.ts),这里再夹一道。
  ipcMain.on(CH.diag.rendererError, (_event, area: unknown, detail: unknown): void => {
    const where = typeof area === 'string' ? area.slice(0, 80) : '未知区域'
    const body = typeof detail === 'string' ? detail.slice(0, 8_000) : String(detail).slice(0, 8_000)
    reportRendererError(where, body)
  })

  // ── diag:build-stamp ─────────────────────────────────────────────────────────
  // 「我现在跑的是哪一份源码」。读一次就缓存(build-stamp.ts),所以这条可以随便调。
  // `null` 不是失败,是「这个产物不是 npm run build 打的」—— 渲染层照原样说出来。
  ipcMain.handle(CH.diag.buildStamp, (): BuildStamp | null => buildStamp())
  //
  // ⚠️ electron 44 起 `writeText` 返回 Promise(整个 clipboard 模块换成了 W3C 异步模型,
  //    见下面 clipboard:read-image 那段的迁移记)。这条是 `ipcMain.on`(单向,渲染层不等
  //    结果),所以必须自己接住 reject —— 不接的话一次写失败就是一条 unhandledRejection,
  //    而 node 从 v15 起默认 `--unhandled-rejections=throw`,它会被抬成主进程的
  //    uncaughtException。为了一次复制失败而赌主进程不倒,不值得。
  ipcMain.on(CH.clipboard.write, (_event, text: unknown): void => {
    if (typeof text !== 'string') return
    clipboard.writeText(text).catch((err: unknown) => {
      console.warn(`[clipboard:write] 没写进系统剪贴板:${err instanceof Error ? err.message : String(err)}`)
    })
  })
  // ── clipboard:read ──────────────────────────────────────────────────────────
  //
  // 为什么不用渲染层的 `navigator.clipboard.readText()`:那条路要文档拿着焦点 + 一次
  // 权限握手,而本仓的权限处理器是**全拒**的(见上面 clipboard:write 那段的理由)。
  // Electron 的 clipboard 模块在主进程里读是无条件的。
  //
  // ⚠️ 它服务的是**一条硬不变式**:从别的应用复制的东西,`⌃Y`(yank)也要粘得到。
  //    (2026-08-14 到 08-15 之间 mac 上 `⌘V` 是「上一屏」(M-v),那时 ⌃Y 是唯一的粘贴路;
  //     ⌥ 接过 Meta 之后 ⌘V 还给了系统的「粘贴」,这条降了一级但没作废。)
  //    而 yank 之所以粘得到外面的东西,
  //    全靠 renderer/emacs/kill-ring.ts 的 adoptClipboard 在每次粘之前读一次系统剪贴板 ——
  //    也就是这条通道。**删掉它等于把 Selena 的粘贴功能删掉一半。**
  //
  // 上限 1 MB:剪贴板里可能是别的应用刚复制的一大坨(一整个文件的内容),而杀死环
  // 是个内存里的环 —— 不封顶的话一次意外复制就能让它吃掉几十 MB。截断比拒绝好:
  // 粘进来半截还看得出发生了什么,什么都不粘只会让人以为快捷键坏了。
  ipcMain.handle(CH.clipboard.read, async (): Promise<string> =>
    (await clipboard.readText()).slice(0, CLIPBOARD_READ_MAX)
  )

  // ── clipboard:read-image ────────────────────────────────────────────────────
  //
  // `⌃Y` 的另一半(2026-08-16):⇧⌘4 截个图、或者从网页上拷一张图,回来按 ⌃Y 应当和 ⌘V
  // 一样把图贴进输入框。在这之前 ⌃Y 只认文本,剪贴板里是图时它会**默默粘出环里那条
  // 旧文字** —— 没有报错,人刚截的图凭空消失了。
  //
  // ⚠️ **有文本就一律不认。** 从网页拷一段带图的富文本,macOS 会同时给出 TIFF flavor,
  //    而人要的是那段字。⌘V 那条路(Chromium 的 `clipboardData.files`)就是这么判的,
  //    两条路的行为必须一致 —— 同一副剪贴板内容,⌘V 粘字而 ⌃Y 粘图,是最难查的那种怪事。
  //    判断放在这里而不是渲染层:这样渲染层一次 IPC 就能问出"该粘图还是粘字",
  //    也免得把"什么算纯图片"这条判据抄成两份。
  //
  // 统一转 PNG:`nativeImage` 从 macOS 拿到的通常是 TIFF,而下游(images.ts / 模型侧)
  // 认的是 png/jpeg/gif/webp 那几种。转一次比在下游到处判 flavor 省事,代价是截图那种
  // 大图会重新编码一次(几十毫秒,一次粘贴里察觉不到)。
  //
  // **不封顶**,和上面 clipboard:read 那 1 MB 不同 —— 那条封顶是因为杀死环会把文本长期
  // 留在内存里,而这里读出来的图立刻变成一条 pending image、随消息发走就完了;而截屏
  // 动辄好几 MB,按 1 MB 截等于把"粘贴截图"这件事整个废掉(截半张图比不粘更糟)。
  //
  // ── electron 44 迁移记(2026-09-03)───────────────────────────────────────────
  // electron 44 把 clipboard 模块**整个换成了 W3C 异步模型**:`readImage` / `writeImage` /
  // `readBuffer` / `availableFormats` 全部删除,**没留同步逃生口**。新的读法只有
  // `clipboard.read(): Promise<ClipboardItem[]>`,每个 item 上 `types: string[]` 是
  // 「平台剪贴板此刻真能给出的 MIME」,`getType(mime)` 给 `Blob`。
  //
  // 于是原来一行 `clipboard.readImage()` 变成了「挑 flavor + 拿字节 + 自己解码」三步。
  // 挑 flavor 的顺序是有讲究的:
  //   1. 先要 `image/png`。W3C 模型下 Chromium 会把系统位图 flavor(mac 的 TIFF)
  //      **转码成 PNG 再暴露** —— 拿到就直接当 PNG 用,一次解码+一次重编码都省了,
  //      比 electron 39 那条路还快一点。
  //   2. 拿不到 png 才退到任意 `image/*`,交给 `nativeImage.createFromBuffer` 解。
  //      ⚠️ 它的文档只承诺「Tries to decode as PNG or JPEG first」—— 也就是说如果哪个平台
  //      只给 TIFF 而不给 png flavor,这一步会解出空图。此时走 `continue` → 最终返回 null,
  //      表现是「⌃Y 粘不出图」(退回原来的老毛病),而不是往上游塞一段解不开的字节。
  //      真撞上了,逃生口是 electron 44 新开的自定义格式
  //      `electron application/osclipboard;format="public/tiff"` —— 那条能拿到原始 flavor 字节。
  //   ✅ 第 1 条已在**真 mac** 上实测(2026-09-03,macOS 26.6.2 / electron 44.1.1,探针
  //      `e2e/labs/_mac-clipboard-flavors.cjs`,读数在 设计文档):板上**只有**
  //      `NeXT TIFF v4.0 pasteboard type`(连 `Apple PNG pasteboard type` 都没有)时,
  //      Chromium 照样暴露 `image/png`,回解得出 8×8;`screencapture -c`(⇧⌘4 那条路)
  //      也是 `image/png`、回解 32×32。文本、文本+图两种对照都正确返回 null。
  //   ⚠️ 所以第 2 条那个兜底在 mac 上**根本走不到**,连带 createFromBuffer 解不开 TIFF 的
  //      风险也不会发生。兜底留着是为「哪个平台给了个非 png 的 image/*」,不是为 mac 留的 ——
  //      别因为「实测走不到」就把它删了。
  ipcMain.handle(
    CH.clipboard.readImage,
    async (): Promise<{ mediaType: string; dataBase64: string } | null> => {
      if (await clipboard.readText()) return null
      for (const item of await clipboard.read()) {
        const mime =
          item.types.find((t) => t === 'image/png') ?? item.types.find((t) => t.startsWith('image/'))
        if (!mime) continue
        const payload = await item.getType(mime)
        // getType 的返回是 `Blob | ClipboardBookmark` 的联合(书签那条走另一个重载),
        // 而我们只问了 image/*,所以非 Blob 只可能是平台给了个意外的东西 —— 跳过。
        if (!(payload instanceof Blob)) continue
        const buf = Buffer.from(await payload.arrayBuffer())
        if (buf.length === 0) continue
        if (mime === 'image/png') return { mediaType: 'image/png', dataBase64: buf.toString('base64') }
        const img = nativeImage.createFromBuffer(buf)
        if (img.isEmpty()) continue
        return { mediaType: 'image/png', dataBase64: img.toPNG().toString('base64') }
      }
      return null
    }
  )
}
