// ─────────────────────────────────────────────────────────────────────────────
// e2e 的**全量清单** —— 每一支探针在这儿登记一次,`run-all.mjs` 按它调度
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么要有这份文件(2026-08-18):在此之前「跑全量」这件事只存在于 package.json 里那条
// 手写的 `e2e:all` 长串命令。查了一遍账:仓库里 **82 支** `*-probe.mjs`,那条命令里只串了
// **21 支** —— magit(95 条断言)、git-panel(20 条)、toolbar(16 条)、usage-detail(20 条)、
// 14 支 phone-*、emacs-keys、layout-preset、css-layers、qedit、composer-big、dual-instance……
// 全在外面,只有"人记得"时才跑。而人不会记得:新写一支探针时得回去改那条 300 字的命令,
// 漏改没有任何反馈。
//
// 所以规则反过来:**清单是强制的,漏登记会红**(invisible-probe 的 IV8)。新加一支探针必须
// 在这儿写一行,顺带说清它属于哪一档 —— 那一行就是"这支该不该进日常全量"的决定,而不是
// 一次遗忘。
//
// ── 五档 ──────────────────────────────────────────────────────────────────────
//   suite       默认跑,可与别人并发。绝大多数探针在这档。
//   solo        默认跑,但**独占**:断言读像素或量延迟,CPU 被抢就会 flaky(不是"慢一点",
//               是"红"),所以调度器保证它跑的时候没有别人。
//   foreground  真的要抢焦点(见每条的 why)。默认**不跑** —— 它们会在你正工作的桌面上弹窗。
//               `--foreground` 才跑。同时必须在 invisible-probe 的 FOREGROUND_OK 里有名字。
//   live        要真模型 token / 真网络。默认不跑,`--live` 才跑。
//   manual      有输出、没有能判红的断言(截图验收、路线调查、性能观测)。默认不跑 ——
//               把它们塞进自动化只会得到一支永远绿的"测试",那比没有更坏。
//
// `weight`:占几个并发槽。offline.mjs 自己内部就 4 路并发(parallelSections),按 1 算会让
// 机器上同时有 7~8 个 Electron。
// `timeout`:单支超时上限,**秒**,只在默认(run-all 的 300s)不够时写。这道闸不是防慢的,是防
// **挂死**的 —— 第一次真跑全量时 align / composer-big / phone-newproj 三支挂住不退,而 solo
// 档排在队尾等 `load === 0`,整轮永远不会结束。
// `after`:那一支红了,这一支就不跑,记一条红。发真键的几支都排在 key-gate-probe 后面。
//
// ⚠️ 端口不必在这儿登记 —— run-all 直接从源码里读 `const PORT = …` 当互斥资源。理由同上:
//    要人手同步的东西早晚不同步。14 支 phone-* 里有 5 对**共用端口**(47403/04/05/06/09 各两支),
//    串行时相安无事,并发时就是"另一支正听着这个端口"的假红。

import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * 文件名 → 这一档。`why` 在非 suite 档是**必填**(IV8 会查) —— 一个不跑的测试必须留下
 * 「为什么不跑」,否则半年后没人敢删、也没人敢开。
 */
export const PROBES = {
  // ── 套件本体与自检 ─────────────────────────────────────────────────────────
  // `timeout` 是**秒**,只在默认 300s 不够时写。offline 实测 313s(27 个 section / 4 路并发),
  // 正好卡在默认线上 —— 不给它放宽就会被 run-all 当成挂死杀掉。
  'offline.mjs': {
    group: 'suite',
    weight: 4,
    timeout: 600,
    why: '内部自己 4 路并发,按 1 算会让机器上同时有 7~8 个 Electron;实测 313s,默认 300s 的闸卡不住它'
  },
  'seeds-time-check.mjs': { group: 'suite', weight: 0, why: '纯函数自检,不起应用' },
  'cleanup-check.mjs': { group: 'suite', weight: 0, why: '纯函数自检,不起应用' },
  'smoke.mjs': { group: 'suite', weight: 0, why: '只查产物存在性,不起应用' },
  'sw-probe-selfcheck.mjs': { group: 'suite', why: '自带一个 show:false 的最小 main + 本机 http 服务' },

  // ── 主界面 / 交互 ─────────────────────────────────────────────────────────
  'align-probe.mjs': { group: 'suite' },
  'tool-detail-md-probe.mjs': { group: 'suite' },
  'catchup-restart-probe.mjs': { group: 'suite' },
  'auth-expiry-probe.mjs': { group: 'suite' },
  'auto-preview-probe.mjs': { group: 'suite' },
  'avatar-library-probe.mjs': { group: 'suite' },
  'avatar-svg-probe.mjs': { group: 'suite' },
  'avy-probe.mjs': { group: 'suite' },
  'bgtask-tab-probe.mjs': { group: 'suite' },
  'butler-copy-probe.mjs': { group: 'suite' },
  'butler-morph-probe.mjs': {
    group: 'solo',
    why:
      'burst = 峰值单帧跳幅 ÷ 平均,掉一帧就凭空翻倍。它自带的清洁闸(帧间隔 ≤34ms)拦不住四槽' +
      '并发:2026-08-18 实测并发那轮 GAP 16.2ms(闸放行)、BM4 burst 3.6 报红,同一份代码独占跑 ' +
      'GAP 10.1ms / burst 2.1。要么放宽门槛(等于不判了)要么独占,选独占'
  },
  'butler-split-probe.mjs': { group: 'suite' },
  'butler-summon-probe.mjs': {
    group: 'solo',
    why:
      'SM3 判「出场那 0.6s 里面板的布局高一动不动」(动的该是 transform)。这条只有在**内容是静的**' +
      '时候才成立(文件头自己写着),而并发时简报那一路 IPC 会晚到、赶在出场中途把卡撑高:' +
      '2026-08-18 实测并发那轮摆动 71px(494 → 565)、独占跑摆动 0'
  },
  'butler-timeline-probe.mjs': { group: 'suite' },
  // ⓘ 2026-09-29 补登记的 16 支(IV8 当时红着 —— 这 16 支里最早的一支 2026-09-14 就落了地,
  //    也就是说全量至少半个月没跑到它们)。档位是照判据判的:每一支都先**单跑一遍**确认它
  //    自己是绿的,再看它的断言读不读像素、量不量延迟。**16 支最后全判了 suite**:两支形状上
  //    像 solo(chat-virtualize-mermaidselect、tab-ind-click),都拿旁边压三路并发实测过才归的档,
  //    账记在它们各自那一行上。md-block-edit 那一行另记了一笔已知缺陷(主进程同步阻塞)。
  'cancel-stack-region-probe.mjs': { group: 'suite' },
  'chat-caretmap-probe.mjs': { group: 'suite' },
  'chat-clickjump-probe.mjs': { group: 'suite' },
  'chat-jumplatest-probe.mjs': { group: 'suite' },
  'chat-scroll-away-probe.mjs': { group: 'suite' },
  'chat-scroll-memory-probe.mjs': { group: 'suite' },
  'chat-select-gap-probe.mjs': { group: 'suite' },
  // 聊天虚拟滚动(设计文档)阶段 3~8 的真机验收。
  // 2026-09-05 补登记 —— 这 7 支落地时全都漏了登记,IV8 红着没人看见(印证了它头注里
  // 自己写的失效模式:护栏存在,但没人跑护栏)。
  'chat-virtualize-bubblecursor-probe.mjs': { group: 'suite' },
  'chat-virtualize-cost-probe.mjs': {
    group: 'solo',
    why: '数 Long Task / 量冷挂载与热切回的 TBT 并和阶段 0 基线比,CPU 被抢数字就飘(不是慢一点,是假红/假绿)'
  },
  'chat-virtualize-gotosec-probe.mjs': { group: 'suite' },
  // ⚠️ 这一支**看着**像该进 solo:M-2 开一个定长 8 秒的窗口等几十张 mermaid 异步画完再量漂移,
  //    后面几条按下/松手的落点全靠那一刻的布局稳住。2026-09-29 头一趟压三路并发时它确实红了
  //    (M-4 的 anchor 落到 turnhud__label 上、选区炸成 33763px = 布局没稳),但**接着再压五趟全绿**,
  //    独占另跑三趟也全绿 —— 并发 6 趟里 1 趟,够不上「被抢 CPU 就红」那条线,按实测归 suite。
  //    留这段账是为了下次谁看见
  //    M-4 那个签名时不用从头查:它出现过,而且是布局没稳,不是选区算错。
  'chat-virtualize-mermaidselect-probe.mjs': { group: 'suite' },
  'chat-virtualize-residentcap-probe.mjs': { group: 'suite' },
  'chat-virtualize-selectfight-probe.mjs': { group: 'suite' },
  'chat-virtualize-selectjump-probe.mjs': { group: 'suite' },
  'chat-virtualize-swoopjump-probe.mjs': { group: 'suite' },
  'chat-virtualize-tableselect-probe.mjs': { group: 'suite' },
  'chat-virtualize-textselect-probe.mjs': { group: 'suite' },
  'chat-virtualize-turnhud-probe.mjs': { group: 'suite' },
  // 插件宿主(真 utilityProcess)。本地插件各自的探针放 private/e2e/,清单是那边的 probes.mjs(见文件末 probeSets)。
  'plugins-probe.mjs': { group: 'suite' },
  'plugins-contracts-probe.mjs': { group: 'suite' },
  'hello-plugin-probe.mjs': { group: 'suite' },
  'plugin-panel-probe.mjs': { group: 'suite' },
  'plugin-quit-hook-probe.mjs': { group: 'suite' },
  'command-probe.mjs': { group: 'suite' },
  'compact-progress-probe.mjs': { group: 'suite' },
  'composer-big-probe.mjs': { group: 'suite' },
  'css-layers-probe.mjs': { group: 'suite' },
  'css-tokens-probe.mjs': { group: 'suite' },
  'doc-find-probe.mjs': { group: 'suite' },
  'drag-tab-imgtools-probe.mjs': { group: 'suite' },
  'editor-watcher-probe.mjs': { group: 'suite' },
  'effort-suffix-probe.mjs': { group: 'suite' },
  'emacs-keys-probe.mjs': { group: 'suite' },
  // 跳转记光标、对话 / 输入框边打边找、多光标、按括号剪:一记键从主进程走到底
  'emacs-nav-probe.mjs': { group: 'suite' },
  // ⌃数字 / ⌃- 数字参数:每一块地方真按一遍,mac 与非 mac 两套键位
  'digit-arg-probe.mjs': { group: 'suite' },
  // 编辑键与真 Emacs 逐条对跑(scripts/emacs-oracle),不起整个应用
  'emacs-oracle-probe.mjs': { group: 'suite' },
  // ⌃O ⌃Q ⌥R 这一批:主进程怎么把键盘交出去再收回来、眼前到底是哪几行 —— 上面那支看不见的那一半
  'emacs-edit-keys-probe.mjs': { group: 'suite' },
  // ⌘Z、⌃/、「编辑」菜单、浏览器自己起的撤销是同一条历史
  'undo-one-history-probe.mjs': { group: 'suite' },
  'prefix-roots-probe.mjs': { group: 'suite' },
  // 草稿纸照 Emacs 走的那几件:存完撤得回来、收起再打开、TAB 缩进、结果抽屉、⌃X ⌃E
  'scratch-emacs-keys-probe.mjs': { group: 'suite' },
  'errboundary-probe.mjs': { group: 'suite' },
  'file-mention-probe.mjs': { group: 'suite' },
  // ⌘F 那条查找栏。**这一族的失效全是安静的**(单测 / typecheck / build 都绿),
  // 而它的入口就是一记键 —— 只有真按一记键才验得到,整段账在那支的头注里。
  'findbar-probe.mjs': { group: 'suite' },
  // Magic Mouse / 触控板那两个手势的**渲染层这一半**(2026-09-09)。
  //
  // ⚠️ 它验的**不是**"macOS 到底发不发那个手势" —— 那验不了,`NSEventTypeSmartMagnify` 是
  //    系统级 NSEvent,而 `webContents.sendInputEvent` 只收 mouse / mouseWheel / keyboard
  //    三类,压根造不出一个 gesture 事件。这支从"手势已经到了"那一刻切进去(直接发
  //    `gesture:double-tap` / `emit('swipe')`),往后每一步都是真的:真 Electron、真排版、
  //    真 rAF 补间、真滚动几何。整段边界在那支的头注里。
  'gesture-zoom-probe.mjs': {
    group: 'solo',
    why:
      'T3 是**逐帧**读 transform 判"这是一段 220ms 的补间而不是一步到位"(判据:≥4 个不同的' +
      '中间倍率、总时长落在 60~600ms)。被抢 CPU 时 rAF 掉帧,帧数会掉到闸门以下、时长会冲出' +
      '上界 —— 那是假红;而 T2 的不动点算术读的是缩放后的 scrollWidth,同样要排版稳定'
  },
  'git-panel-probe.mjs': { group: 'suite' },
  'helm-ag-probe.mjs': { group: 'suite' },
  'swoop-text-probe.mjs': { group: 'suite' },
  'helm-mini-probe.mjs': { group: 'suite' },
  'helm-probe.mjs': { group: 'suite' },
  // ⌥M w 方向键 / ⇥、搜索换范围、复制文件、计时那几组键,判据是真焦点、真文件、真剪贴板
  'panel-keys-probe.mjs': { group: 'suite' },
  'html-preview-probe.mjs': { group: 'suite' },
  // 图片 / SVG 预览那条浮动工具条(2026-09-24)。suite 档够用:断言读的是几何(图宽 vs 可用区、
  // 滚到头时的边缘偏移)和 computed opacity,都带 `until` 等稳定,不逐帧、不采像素、不量延迟。
  'image-tools-probe.mjs': { group: 'suite' },
  'leader-project-probe.mjs': { group: 'suite' },
  'leader-x-probe.mjs': { group: 'suite' },
  // 让位冻结帧(2026-11-05,设计文档 §6)。
  'preview-freeze-probe.mjs': {
    group: 'solo',
    why:
      'FZ2 判"冻结帧解码完先于原生视图 setVisible(false)",而那个先后顺序本身受 FREEZE_WAIT_MS=200 ' +
      '这道超时管:被抢 CPU 时 capturePage + JPEG 编码 + decode 超过 200ms,产品会按设计退回"直接藏",' +
      'FZ2 就红 —— 那是负载造成的假红,不是回归'
  },
  'preview-switch-flash-probe.mjs': {
    group: 'solo',
    why:
      '判据是"切项目那 1.4s 里每一帧的亮度",靠主进程 capturePage 以 ~60/s 连采。被抢 CPU 时' +
      '采样率一掉,一段两百多毫秒的闪就可能整段落在两次采样之间 —— 那是**假绿**,比假红更坏'
  },
  // ⓘ 下面这支是 2026-09-09 随 `b8ba550` 那一批落的,当时漏了登记(IV8 因此一直红着)。
  //    补登记的人不是它的作者 —— 档位是照判据判的,不是问出来的。
  'preview-nav-flash-probe.mjs': {
    group: 'solo',
    why:
      '同上一支一个道理:NF1/NF2 逐帧 capturePage 量预览矩形的感知亮度,判"换文件的整段过程里' +
      '有没有哪一帧是浅色"。采样率被 CPU 抢掉之后,一段两百多毫秒的白闪会整段漏在两次采样之间'
  },
  'icons-probe.mjs': { group: 'suite' },
  'ime-park-probe.mjs': { group: 'suite' },
  // 同 preview-nav-flash 一样是 `b8ba550` 那批的漏登记。判据全是"用户看得见的东西"
  //(按钮死活、顶部地址、当前项目、回显那一句),不读像素也不量延迟 ⇒ suite。
  'jump-ring-project-scope-probe.mjs': { group: 'suite' },
  'layout-preset-probe.mjs': { group: 'suite' },
  // S3:重开窗口 / 重载之后,Dock 数着的那张卡得在屏上回来(agent:live-prompts 补拉)。
  // 自带一个本机假网关(127.0.0.1 随机端口,不发真模型请求),真 CLI 走到 park 弹真卡 ——
  // 合成卡主进程 pending 表里没有,这支要验的恰恰是那张表,用合成卡只会假绿。
  'live-prompts-reload-probe.mjs': { group: 'suite' },
  // 同一件事的第二个入口:关标签宽限期里弹出的真卡,⌘⇧T 撤销回来后得在屏上。同样自带本机假网关、真 CLI。
  'live-prompts-grace-undo-probe.mjs': { group: 'suite' },
  'locate-probe.mjs': { group: 'suite' },
  // 真起一个 language server 子进程(探针自带的 wave-lsp,node 写的),在真 Monaco 里按 ⌥.。
  // 不读像素、不量延迟 ⇒ suite。
  'lsp-goto-probe.mjs': { group: 'suite' },
  // ⚠️ 这一支**不开 Electron**:它起的是真的执行节点 bundle(`dist/harness-node/*.cjs`,
  //    零 electron)+ 真 HTTP。bundle 它自己 build(run-all 开头那趟 build-if-stale 只管
  //    `out/`,管不到 `dist/harness-node/`)。端口 8893 由 run-all 从源码里的 `const PORT`
  //    读去做互斥,不必在这儿登记。
  // ⚠️ 它的 L10~L12(真装一个 server)**默认不跑**:那三条要联网真 `npm install`。
  //    run-all 里一条需要 registry 可达的用例,断网那天红的是它而原因和被测代码无关。
  //    要跑:`SELENA_LSP_PROBE_INSTALL=1 npm run e2e:lspnode`。跳过时它自己会打一行
  //    说清少测了哪一面 —— 不是静默跳过。
  'lsp-node-probe.mjs': { group: 'suite' },
  'magit-leader-probe.mjs': { group: 'suite' },
  'magit-probe.mjs': { group: 'suite' },
  'magit-revision-probe.mjs': { group: 'suite' },
  // ⚠️ 这一支**现在会间歇性红**,而红的不是它:MDB-3 等「Ctrl+↩ 提交 → 800ms 自动保存 → 落盘」,
  //    闸是 8s。2026-09-29 逐趟量下来,落盘时延绝大多数是 ~810ms,但**应用刚起来那十几秒里**偶尔
  //    会窜到 2.7s / 3.7s / 8.1s / 17.6s / 23.5s;同一段时间里渲染层一帧没卡(rAF 全程 0 段 >120ms),
  //    而 `app.evaluate(()=>1)` 这条主进程 ping 最慢一次量到 17.6s —— 也就是**主进程被同步堵住了**,
  //    写盘那条 IPC 排在后面。去掉 mermaid 块照样发生,关掉加速时钟也照样发生,所以既不是图也不
  //    是 test-clock。全仓只有这一支在应用起来 ~3 秒就去断言"磁盘变了",所以只有它撞得上。
  //    留在 suite 而不是塞进 manual:它报的是真缺陷,不是探针不稳。
  'md-block-edit-probe.mjs': { group: 'suite' },
  'md-block-ops-probe.mjs': { group: 'suite' },
  'md-task-toggle-probe.mjs': { group: 'suite' },
  'mdtoc-probe.mjs': { group: 'suite' },
  'mdx-kill-ring-probe.mjs': { group: 'suite' },
  // mermaid 被外部化到 out/renderer/vendor/ 之后还画不画得出图。2.9s,不量像素不量延迟,
  // 归 suite。**它守的那个洞只有真 file:// 产物才看得见**(单测 vi.mock 掉了 mermaid,
  // jsdom 缺 CSSStyleSheet),而失败形态是静默降级成代码块 —— 见那支探针的文件头。
  'mermaid-vendor-probe.mjs': { group: 'suite' },
  'monaco-contrib-probe.mjs': { group: 'suite' },
  'notice-badge-probe.mjs': { group: 'suite' },
  'notify-goto-probe.mjs': { group: 'suite' },
  'orphan-note-probe.mjs': { group: 'suite' },
  'perm-inline-probe.mjs': { group: 'suite' },
  'plan-reopen-probe.mjs': { group: 'suite' },
  // UX-1:失焦时卡在等你 → notify:show(perm:<id>)/ 答掉撤 / badge:set → Dock 的线。后台模式下
  // systemNotify 一条不发,量的是渲染层**叫没叫**(ipcMain 上多挂的监听),不弹真横幅、不抢焦点。
  'prompt-banner-probe.mjs': { group: 'suite' },
  // 真起一路 pty(一个假 dev server)。**只有 47421 真 listen,而且只听回环** ——
  // 端口互斥由 run-all 从源码里的 `const PORT` 读,不必在这儿登记。
  'preview-chain-probe.mjs': { group: 'suite' },
  'preview-htmlpick-probe.mjs': { group: 'suite' },
  'preview-maximize-probe.mjs': { group: 'suite' },
  // 同 preview-chain:真起一路 pty 当假 dev server,**只有 48920 真 listen 且只听回环**。
  // 端口互斥由 run-all 从源码里的 `const PORT` 读,不必在这儿登记。
  'preview-portpicker-probe.mjs': { group: 'suite' },
  'project-order-probe.mjs': { group: 'suite' },
  // 2026-09-04 补登记(此前漏在清单外)。⌘/ 项目切换器守的契约是「连按 N 次只提交 1 次」,
  // 而它整条路径的前提是**刻意不 preventDefault**(PS5)—— main/index.ts 那个坑是"一旦
  // preventDefault,keyUp 两侧都收不到",而"松开 ⌘ 才提交"必须等到 keyUp。这种反着来的
  // 前提最容易被后来某次"顺手拦一下按键"静默拆掉,恰恰是必须自动守的那类。
  'project-switch-probe.mjs': { group: 'suite' },
  'ptabs-scroll-probe.mjs': { group: 'suite' },
  'qedit-probe.mjs': { group: 'suite' },
  'quit-confirm-probe.mjs': { group: 'suite' },
  'recent-files-probe.mjs': { group: 'suite' },
  // ⌘⇧T 还原时顶不顶掉空标签(B13,2026-11-07)。断言读标签 id 的先后和缩略图张数,每一步都等
  // 一个正向信号(标签出现 / 当前标签换过去),不读像素、不量延迟 ⇒ suite。
  'reopen-blank-draft-probe.mjs': { group: 'suite' },
  // PIN3b 逐皮读的是 `.tabbar__pin-sep-line::before` 的**真实宽度与颜色**(倒影皮的 --bw 是 0,
  // 只验 DOM 在不在会全绿)—— 那是 computed style,不是采像素,所以 suite 够用。
  'right-pin-probe.mjs': { group: 'suite' },
  'sash-iframe-probe.mjs': { group: 'suite' },
  // 本对话文件:右下角那颗钮 + ⌥M f r 的 helm + ⛁ 底部出口。只读 DOM 和几何 ⇒ suite。
  'session-files-probe.mjs': { group: 'suite' },
  // 挂在按钮上的小菜单开着时 ⌥M b s 开草稿纸 ⇒ 焦点不被拽回按钮(B7)。只读 activeElement 和
  // textarea 的 value ⇒ suite。
  'popover-refocus-probe.mjs': { group: 'suite' },
  // 点一下「刷新」→ 主进程起一段 **idle** 会话(永不 yield 的 prompt)→ 只走控制协议问
  // getContextUsage。归 suite 而不是 live:它确实拉起一个 claude 子进程,但一个回合都不跑
  // (实测回包 apiUsage 恒 null、账号没连上也照样有数)—— 不联网、不烧 token。
  'caps-context-cost-probe.mjs': { group: 'suite' },
  'settings-memory-probe.mjs': { group: 'suite' },
  // `/` 斜杠命令菜单。命令清单是**种进 profile 的那份缓存**(harness-commands.json),
  // 全程一句话不发 —— 不联网、不烧 token。
  'slash-menu-probe.mjs': { group: 'suite' },
  // `@` 的五个源(文件 / 文件夹 / git ref / 待办 / 历史会话)。数据全是种进去的:现 init
  // 一个 git 仓库、tasks.json、profile 里的一份会话 jsonl —— 同样不联网、不烧 token。
  'mention-sources-probe.mjs': { group: 'suite' },
  'shortcut-mods-probe.mjs': { group: 'suite' },
  // ⌘1–9 / ⌘W / ⇧⌘T 跟着焦点所在的面板走:那张表每一格真按一遍,mac 与非 mac 两套键位
  'focus-tabs-probe.mjs': { group: 'suite' },
  // 草稿纸 / 待办 / magit 盖着时:落到文件或标签上先收起,存与路径类的键不碰底下那个文件
  'cover-yield-probe.mjs': { group: 'suite' },
  // 真起两个 Electron(场景 A + 场景 B 的 selena-dev 警示各一个),第二个还带一次真实
  // 文件系统搬家(mkdtemp 出来的合成 ~/.claude,不碰真实数据)。比多数 suite 探针重一点,
  // 但仍是纯本机 fs + IPC,不联网不烧 token,归 suite 没问题。
  'claude-home-migrate-probe.mjs': { group: 'suite' },
  'stashdrop-probe.mjs': { group: 'suite' },
  // S6 量的是「每一记按键 → 列表更新」的延迟(阈值 40ms)。4 槽并发下实测最坏 137ms,
  // 单跑同一支立刻绿 —— 是被抢 CPU,不是真回归。它属于 solo 的定义。
  'swoop-probe.mjs': { group: 'solo', why: 'S6 断言「按键→列表更新 ≤40ms」,CPU 被抢就超' },
  // TI7 在 FLIP 过渡(--dur-3=280ms)起跑后 90ms 采一次样,要求"至少一个标签正在 translate" ——
  // 形状上像该进 solo(睡过头就采到 0 个 ⇒ 假红),但 2026-09-29 实测旁边压三路时它照样 11/11,
  // 所以按实测归 suite,不按形状拍。
  // 标签拖拽排序的落点指示:5 皮 × 5 风格 × 昼夜 × 两个落点,挂落点前后画法必须变。
  //    2026-12-13 手账皮 safari 档的 box-shadow 盖掉了基座落点线,拖的时候什么都不亮,静默。
  'tab-drop-indicator-probe.mjs': { group: 'suite' },
  'tab-ind-click-probe.mjs': { group: 'suite' },
  'tabnum-probe.mjs': { group: 'suite' },
  'tabstyle-probe.mjs': { group: 'suite' },
  // ⓘ 2026-09-18 随 `2a656fe` 落的,当时漏了登记(同 preview-nav-flash 那两支一个模式)。
  'task-detail-rework-probe.mjs': { group: 'suite' },
  // 被 MIN_THINK_MS 压后的 thinking-stop 只封自己那个节点(B11,2026-11-07)。**形状上像 solo**
  //(要 7 条事件赶在 800ms 窗口里送完,被测的那一下落地时屏幕又不变),第一版确实是 `sleep(1300)`
  // 再读、机器一忙就可能读早。现在归 suite 的依据是它不再靠时长:等那条 stop 用的是渲染层定时器
  // 栅栏 + 一条看得见的哨兵事件(只靠先后),"窗口里送完没有"有一道前提闸当场量、不成立就红着
  // 说清是前提不成立 —— 负载最坏只会让它红得明明白白,不会悄悄绿。
  // ⌥M x 那一组改字命令在真窗口里的「接着按」、撤销、宏(改成什么样归 emacs-oracle 那支)
  'text-keys-probe.mjs': { group: 'suite' },
  // 待办里照 org-agenda 的几串键:⌃C ⌃O / ⌃Z / ⌃D / ⌃K(种子落在今天,周末跑也成立)
  // 待办铺满时标题栏下拉不被盖住、窗口矮时备注不被挤没(自己改窗口大小,种子不依赖工作日)
  'tasks-occlusion-probe.mjs': { group: 'suite' },
  'tasks-org-keys-probe.mjs': { group: 'suite' },
  'think-stop-delay-probe.mjs': { group: 'suite' },
  'today-slice-probe.mjs': { group: 'suite' },
  'token-icon-probe.mjs': { group: 'suite' },
  'toolbar-probe.mjs': { group: 'suite' },
  'usage-detail-probe.mjs': { group: 'suite' },
  'whichkey-probe.mjs': { group: 'suite' },

  // ⓘ 2026-10-31 补登记的十二支 —— 9 月底到 10 月下旬陆续落地时都没进这张表,invisible-probe
  //    的 IV8 从那时起一直红(CI 的 e2e job 因此连红 8 次,日志过期才没人看见)。逐支在本机
  //    xvfb 下单跑过一遍,全绿后才归 suite;butler-focus-routing 的 BR1 曾在负载下偶发红一次,
  //    已把它的固定 sleep 改成轮询(见那支文件里的注释)。
  'activity-timecol-probe.mjs': { group: 'suite' },
  'butler-focus-routing-probe.mjs': { group: 'suite' },
  // 单跑 187s(本机,旁边有别的作业)—— 默认 300s 太贴,给到 420。
  'chat-select-overlay-probe.mjs': { group: 'suite', timeout: 420 },
  'chat-virtualize-fastupselect-probe.mjs': { group: 'suite' },
  'chat-virtualize-svgbobselect-probe.mjs': { group: 'suite' },
  'close-grace-dip-probe.mjs': { group: 'suite' },
  'csv-view-probe.mjs': { group: 'suite' },
  'lsp-diag-status-probe.mjs': { group: 'suite' },
  'mermaid-viewer-probe.mjs': { group: 'suite' },
  'preview-pin-flicker-probe.mjs': { group: 'suite' },

  // ── 手机端(各自起一个本机 https 服务;端口由 run-all 自动互斥)────────────
  'phone-brief-pin-probe.mjs': { group: 'suite' },
  'phone-file-probe.mjs': { group: 'suite' },
  'phone-image-probe.mjs': { group: 'suite' },
  'phone-image-send-probe.mjs': { group: 'suite' },
  'phone-list-scroll-probe.mjs': { group: 'suite' },
  'phone-markdown-probe.mjs': { group: 'suite' },
  // 第一次要现下现画那 790kB(冷启动里刻意没有它),比别的 phone-* 慢一截。
  'phone-mermaid-probe.mjs': { group: 'suite', timeout: 420 },
  'phone-newproj-probe.mjs': { group: 'suite' },
  'phone-opts-probe.mjs': { group: 'suite' },
  'phone-swipe-close-probe.mjs': { group: 'suite' },
  'phone-task-detail-probe.mjs': { group: 'suite' },
  'phone-tasks-fold-probe.mjs': { group: 'suite' },
  'phone-tasks-source-probe.mjs': { group: 'suite' },
  'phone-todos-probe.mjs': { group: 'suite' },
  'phone-usage-probe.mjs': { group: 'suite' },
  'remote-probe.mjs': { group: 'suite' },

  // ── skin ─────────────────────────────────────────────────────────────────────
  // 只守 Selena 本身和插件皮机制的留在这里;按某一套插件皮的 CSS 写判据的那批(对比度普查、
  // 图标硬边、秘书抽屉分区……)跟着那几套皮走,不在这份清单里。
  // ⚠️ 这一支盯的是**变量作用域劫持**,和上面那几支"颜色对不对"是两回事:styles.css 的 mac
  //    frost 块会在菜单元素自己身上把 `--panel-alt` 改写成 8% 白的悬停染色,任何一套皮只要
  //    给浮层写 `background: var(--panel-alt)`,在 mac 上就解析成近乎全透明(2026-09-13 用户
  //    报的用量弹窗透底)。三个特征逼出运行时探针:读 CSS 看不出来(两个文件各一条,单看都对)、
  //    **Linux 上永远复现不出来**、而且完全不报错。它自己切 data-platform 把 mac 那条路跑出来。
  'skin-popover-opacity-probe.mjs': { group: 'suite' },
  // 插件皮机制本身(加载闸 G1–G7、注入顺序、首帧底色、停用回落),拿 plugins/public/hello-skin 和它的反例变体当被测对象。
  'skin-plugin-probe.mjs': { group: 'suite' },
  'skin-leak-audit.mjs': {
    group: 'manual',
    why:
      '它只普查、不判红(输出是一张分类表)。**棘轮本身已经在 vitest 里**了 ——' +
      'styles.lint.test.ts 的「skin 泄漏棘轮」直接吃它的 leakTotals 对 e2e/skin-leak-baseline.json,' +
      '所以自动化那一份责任有人担;这支留着给人手看明细'
  },
  // ⚠️ 2026-09-04 补登记,和上面 skin-leak-audit 同一个理由:秘书抽屉是全仓唯一「极性由
  //    skin 定、不跟应用明暗主题走」的区域,任何颜色使用处读了 :root 的两态 token 就必然
  //    有一档主题极性反掉(待办领域卡那次真实事故的机制)。**棘轮已经在 vitest 里**——
  //    styles.lint.test.ts 的「秘书抽屉新皮就绪度棘轮」直接吃它的 readinessBad 对
  //    e2e/butler-skin-readiness-baseline.json,这支留着给人手看明细 / 重录基线。
  'butler-skin-readiness.mjs': {
    group: 'manual',
    why:
      '棘轮本身已经在 vitest 里(styles.lint.test.ts),这支只普查、不判红,留给人手看明细 / ' +
      '跑 `--json > e2e/butler-skin-readiness-baseline.json` 重录基线'
  },
  'skin-pixel-baseline.mjs': {
    group: 'manual',
    why:
      '基线是 `e2e/shots/baseline/<skin>/` 下的 PNG,**按机器**的(字号/抗锯齿/DPR),已进 .gitignore。' +
      '进自动档就等于「换台机器 / 新 clone 必红」,而那个红不是代码的问题。要跑得先自己 --update 录一遍'
  },

  // ── 独占:断言读像素或量延迟 ───────────────────────────────────────────────
  'invisible-probe.mjs': {
    group: 'solo',
    why: 'IV2 断言 rAF ≥30fps、IV3 逐帧比对截图颜色 —— 旁边跑着四个 Electron 时这两条会红,而红的是机器不是代码'
  },
  'qopen-perf-probe.mjs': { group: 'solo', why: 'QP-4 断言「按键→列表更新 ≤60ms」,CPU 被抢就超' },
  'chat-layer-probe.mjs': { group: 'solo', why: 'capturePage 逐像素比对层叠关系' },
  'danger-colors-probe.mjs': { group: 'solo', why: '沿元素中线逐像素取 RGB 判危险色' },
  'titlebar-brand-probe.mjs': { group: 'solo', why: '取 2×10 像素的窄条判描边颜色' },

  // ── 2026-12-29 补登记(公开仓库的 CI 上 IV8 红出来的 25 支)────────────────
  // 三路并发下各跑过、都绿,所以全进 suite;走真 CLI 的那几支打的是本机假网关,不烧 token。
  'bg-level-reload-probe.mjs': { group: 'suite' },
  'chat-text-comment-probe.mjs': { group: 'suite' },
  'chat-virtualize-selectcollapse-probe.mjs': { group: 'suite' },
  // 默认档用 CDP 派发鼠标,全程后台;PROBE_REAL_MOUSE=1 那一档才抢前台(在 FOREGROUND_OK 里)。
  'chat-virtualize-thumbdrag-probe.mjs': { group: 'suite' },
  // LG4 / LG8~LG11 要真 codex 二进制(SELENA_CODEX_REAL_BIN),没设就自己跳过;其余走本机假网关,不烧 token。
  'codex-login-probe.mjs': { group: 'suite' },
  'doc-fullscreen-probe.mjs': { group: 'suite' },
  'doc-text-comment-probe.mjs': { group: 'suite' },
  'engine-auth-banner-probe.mjs': { group: 'suite' },
  'engine-switched-chat-probe.mjs': { group: 'suite' },
  'plugin-market-probe.mjs': { group: 'suite' },
  'preview-popup-probe.mjs': { group: 'suite' },
  'ptabs-focus-leave-probe.mjs': { group: 'suite' },
  'reset-gift-probe.mjs': { group: 'suite' },
  'reveal-in-tree-probe.mjs': { group: 'suite' },
  'review-comments-probe.mjs': { group: 'suite' },
  'scratch-mark-extend-probe.mjs': { group: 'suite' },
  'session-allow-all-probe.mjs': { group: 'suite' },
  'tab-tip-probe.mjs': { group: 'suite' },
  'tasks-capture-probe.mjs': { group: 'suite' },
  'tasks-leave-on-project-probe.mjs': { group: 'suite' },
  'tasks-quickadd-complete-probe.mjs': { group: 'suite' },
  'tasks-scheduling-probe.mjs': { group: 'suite' },
  'tasks-search-center-probe.mjs': { group: 'suite' },
  'turn-diff-probe.mjs': { group: 'suite' },
  'usage-pill-engine-probe.mjs': { group: 'suite' },

  // ── 要前台(默认不跑;理由与 invisible-probe 的 FOREGROUND_OK 同源)────────
  'close-window-probe.mjs': { group: 'foreground', why: 'close 守卫在 BACKGROUND_MODE 下第一行就 return,后台跑到的是假绿' },
  'leader-minimize-probe.mjs': { group: 'foreground', why: '量「⌘M 会不会把窗口缩进 Dock」—— 没上屏的窗口 minimize 是空操作' },
  'key-gate-probe.mjs': { group: 'foreground', why: '验发真键之前那道「前台是不是被测的应用」的闸;排在发真键的那几支最前面' },
  'deadkey-probe.mjs': { group: 'foreground', after: 'key-gate-probe.mjs', why: '走 System Events 发真键(CGEvent),它发给当时的前台 app' },
  'nsmenu-probe.mjs': { group: 'foreground', after: 'key-gate-probe.mjs', why: '量 NSMenu 加速键,sendInputEvent 到不了' },
  'ime-keys-probe.mjs': { group: 'foreground', after: 'key-gate-probe.mjs', why: '开着真的中文输入法按前缀键、选字、录宏、切走窗口再回来,sendInputEvent 从输入法后面注进去' },
  'key-arrival-probe.mjs': {
    group: 'foreground',
    after: 'key-gate-probe.mjs',
    why: '把默认的键逐个真按一遍,列出被输入法、系统、别的软件拿走的;只出清单',
    timeout: 420
  },
  'notify-click-probe.mjs': {
    group: 'foreground',
    why: '会在桌面上真弹两张横幅并按下去 —— 被测的就是「OS 画的横幅点不点得动」,桩和 sendInputEvent 都够不着'
  },

  // ── Cursor 引擎(假 SDK,不要账号、不烧 token) ────────────────────────────
  // SDK 没有离线模式,真账号那一趟是人工按方案稿 §5.17 的清单过。这两支顶的是「我们自己这半边」。
  'cursor-engine-probe.mjs': { group: 'suite', why: '真桌面 + 假 @cursor/sdk;把产物副本里 cursor 的 implemented 翻成 true 再起' },
  'cursor-node-probe.mjs': { group: 'suite', why: '真节点进程 + 假 @cursor/sdk,不起 Electron、不要 VM' },

  // ── 要真 token / 真网络 ───────────────────────────────────────────────────
  'live.mjs': { group: 'live', why: '真模型对话,烧 token' },
  'effort-cache-probe.mjs': { group: 'live', why: '连问四轮量缓存计费,烧 token' },
  'secret-handles-live-probe.mjs': {
    group: 'live',
    why: '密钥句柄全链路(request_secret → 卡 → Bash/Write 换值 → 遮罩 → 盘上无明文),两个真模型回合;拷贝真凭据进 profile'
  },
  'effort-live-switch-probe.mjs': { group: 'live', why: '用真实思考 token 证伪热切 effort,烧 token' },
  'auth-expiry-demo.mjs': { group: 'live', why: '演示脚本,本来就是弹给人看的(它也在 FOREGROUND_OK 里)' },
  'codex-engine-probe.mjs': {
    group: 'live',
    why: '真 codex app-server + 一个 OpenAI 协议网关(真 token,五轮真模型)。缺 SELENA_CODEX_BIN / CODEX_E2E_* 时自己 SKIP',
    timeout: 900
  },
  'codex-node-probe.mjs': {
    group: 'live',
    why: '真节点进程 + 真 codex app-server + 一个 OpenAI 协议网关(真 token)。不用真 VM;缺 SELENA_CODEX_BIN / CODEX_E2E_* 或节点 bundle 时自己 SKIP',
    timeout: 420
  },
  'codex-vm-desktop-probe.mjs': {
    group: 'live',
    why: '真桌面 + 假 VM(PATH 上的假 ssh/scp)+ 真 codex app-server + 一个 OpenAI 协议网关(真 token);会往假 VM 里真装一份 codex(约 400MB,跑完删)。缺 CODEX_E2E_* 时自己 SKIP',
    timeout: 600
  },
  'colima-harness-probe.mjs': {
    group: 'live',
    why: '要一台在跑的 colima VM + VM 内已完成订阅鉴权(真 token)。前置不齐时自己 SKIP 并报缺哪条,不会假绿/假红',
    timeout: 420
  },
  // ⚠️ 这支**不烧 token**(全程不发对话,只调 `files:read`),归 live 只因为它要一台在跑的
  //    colima VM —— 没有 VM 时它自己 SKIP 并说清缺哪条。手测单 §2 的自动化替身。
  'colima-files-probe.mjs': {
    group: 'live',
    why: '要一台在跑的 colima VM(不烧 token)。断的是拖文件那条 IPC 在远程项目上的分类',
    timeout: 180
  },
  // ⚠️ 也不烧 token。归 live 是因为要一台在跑的 colima VM。手测单 §4(dev server)+ §5(静态
  //    文件 / 不落盘)的自动化替身;最值钱的一条是「退出后整份 userData 里 grep 不到远端字节」。
  'colima-preview-probe.mjs': {
    group: 'live',
    why: '要一台在跑的 colima VM(不烧 token)。断的是端口转发的生命周期,和"远端字节不落 mac 的盘"这条前提',
    timeout: 420
  },
  // ⚠️ 也不烧 token(session-repo 对远程项目直通 RPC,不校验 sessionId ⇒ 不需要真会话)。
  //    它会**临时改坏** dist 里的节点产物再推上去,跑完还原并重推 —— 收尾在 finally 里。
  'colima-stale-node-probe.mjs': {
    group: 'live',
    why: '要一台在跑的 colima VM(不烧 token)。会临时往 VM 推一份"旧"节点再换回来,断的是三条「节点太旧」话术',
    timeout: 420
  },
  // ☠️ 这支**花真钱**(一轮真对话)**且破坏性**(在自己的一次性目录里真回退两次文件)。
  'colima-forkrewind-probe.mjs': {
    group: 'live',
    why: '要一台在跑的 colima VM + VM 内已完成订阅鉴权(真 token)。破坏性:会在自建的一次性目录里真回退文件',
    timeout: 600
  },
  // ⚠️ 要**两台** VM(`default` + `dev-02`),第二台里还得有 node + 执行节点的依赖。
  //    它验的是 preview 探针那支**验不了**的那一半:两个项目**同号**端口(都听 5173)时
  //    主机侧不打架 —— 一台 VM 一个网络命名空间,同号在一台机器上根本造不出来。
  'colima-two-vm-probe.mjs': {
    group: 'live',
    why: '要两台在跑的 colima VM(不烧 token)。断的是「两台 VM 都听 5173 时,主机侧两条转发不串台」',
    timeout: 600
  },
  // ☠️ 这支会 `colima stop default` 再 `colima start default` —— 期间这台 mac 上所有远程项目
  //    都断。**别和上面几支并行跑**(run-all 的 live 档本来就是串行的)。
  'colima-engine-down-probe.mjs': {
    group: 'live',
    why: '要一台在跑的 colima VM(不烧 token)。会真的停机再起机,断的是 SSH_FAIL_MSG 那句人话和 (255,"exit")',
    timeout: 900
  },

  // ── 有输出、没有能判红的断言 ───────────────────────────────────────────────
  'butler-hanger-probe.mjs': { group: 'manual', why: '截图验收:三种吊法 × 两种落法,对不对要人看图' },
  'butler-vine-physics-probe.mjs': { group: 'manual', why: '逐帧打印茎的形变与每帧 JS 耗时,是观测不是断言' },
  'point-probe.mjs': { group: 'manual', why: '一次性路线调查(Selection.modify 在只读 DOM 上动不动),结论已落进 renderer/point.ts' },
  'main-lag-probe.mjs': {
    group: 'manual',
    why: '量主进程事件循环的排队延迟,40s 只出一条时间线。判不了红:这台机器被别的活抢 CPU 时,单个样本照样能到 1 秒,而那一秒主线程在 profile 里是 (idle)——「ping 慢」和「主线程忙」得两件事分开看',
    timeout: 120
  },
  'dual-instance-tasks-probe.mjs': {
    group: 'manual',
    why: '它自己的注释写着「复现竞态靠两个实例的去抖窗口恰好错开一两毫秒,加一行日志就由红转绿」—— 靠运气的探针进不了自动化;稳定的那半边由 store-lock-probe 管'
  },
  'store-lock-probe.mjs': {
    group: 'manual',
    why: 'N 进程 × M 轮的丢更新压测,自带对照组、读的是两组数;跑一次 ~30s 且吃满 CPU,不适合每轮跑'
  },

  // ── 2026-09-04 补登记的五支 ────────────────────────────────────────────────
  // 规整仓库时按 IV8 的判据复算了一遍:磁盘上 113 支 `*-probe.mjs`,清单里漏了 6 支
  // —— 也就是说 **IV8 当时是红的**,而红了多久没人知道(它自己就是那道"漏登记会被
  // 发现"的闸,漏的偏偏是它管的东西)。六支里只有 project-switch 是该自动跑的功能
  // 探针(已登进上面「主界面 / 交互」那一段),其余五支各有各的"不该自动跑"的理由,
  // 逐条写在下面。理由必须写在这儿而不是脚本头注里:IV8 查的是**这张表**的 `why`。
  'claude-config-dir-probe.mjs': {
    group: 'manual',
    why:
      '路线调查(设计文档 §3.P2「先做实验,不写业务代码」):CLAUDE_CONFIG_DIR ' +
      '设了之后凭据写哪儿。它要**读真实的 ~/.claude/.credentials.json**(显式 linkClaude:false,' +
      '拷进沙箱而不是软链,免得刷新令牌穿透回真文件)—— 碰用户真实凭据的东西不进自动档'
  },
  'lightdark-probe.mjs': {
    group: 'manual',
    why:
      '可行性调查:`light-dark()` 能不能把暗色 token 从两份压成一份(styles.lint.test.ts 的 T2 ' +
      '现在把「两份逐字一致」立成了断言)。四问都是"猜错了会静默坏掉"所以必须实测,但输出是' +
      '给人读的结论、没有判红断言;结论落在比稿页 §3'
  },
  'mac-clipboard-probe.mjs': {
    group: 'manual',
    why:
      '它**读写真实系统剪贴板** —— 自动跑一轮就把用户手里正复制的东西冲掉了。而且靶心那两条' +
      '(C3/C4:mac 只给 TIFF 时 Chromium 到底转不转码成 image/png)按它自己的头注**在 Linux 上' +
      '压根验不了**,只有 macOS 上手跑才有意义'
  },
  'preview-cache-probe.mjs': {
    group: 'manual',
    why:
      '方案 B 的否决项实测(Chromium 会不会把预览响应落到 userData 盘上)。' +
      '形状不是常规探针:它 spawnSync 起一个自带 main 的实例、退出后再对整个 userData 目录做' +
      '**验尸 grep**、然后同一个 userData 再起一次验跨进程复用。结论已固化进方案,留着是为复验'
  },
  'zsh-stdin-probe.mjs': {
    group: 'manual',
    why:
      '只测量不判红:把 `zsh -n` 在 launchd 里挂满 30s 的病因按 E/F/D/A/C/B 六条岔路分开计时。' +
      '而且**只在 macOS 经 launchd 派出去时才复现**(Linux 上没 /bin/zsh,这条根本不跑),' +
      '自动档里它恒绿 = 恒无意义'
  }
}

/**
 * 全部清单:`e2e/` 这份,加上可选的 `private/e2e/probes.mjs`(本地插件各自的探针;没有就只有前一份)。
 * 返回 `[{ dir, probes }]`,`dir` 相对仓库根 —— run-all 跑 `${dir}/${file}`,invisible-probe 的
 * IV6~IV9 按同一份目录表扫源码(private/e2e 里的探针也得过后台模式那几道检查)。
 * 调用方要在仓库根下跑(e2e 一向如此)。
 */
export async function probeSets() {
  const sets = [{ dir: 'e2e', probes: PROBES }]
  const priv = resolve('private/e2e/probes.mjs')
  if (existsSync(priv)) sets.push({ dir: 'private/e2e', probes: (await import(pathToFileURL(priv).href)).PROBES })
  return sets
}

/** 某一档的全部文件名。 */
export const inGroup = (g) => Object.entries(PROBES).filter(([, v]) => v.group === g).map(([k]) => k)

/** 默认跑的那两档(suite + solo)。 */
export const DEFAULT_GROUPS = ['suite', 'solo']
