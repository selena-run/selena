// P4-1(设计文档,2026-09-06):IPC 通道名常量表。
//
// 退役 ./channels.test.ts 那条 P1-2 过渡护栏——那条测试靠"preload 调用点扫描 + main 字符串
// 形状扫描"两边分别猜字符串,猜对了才算过;这张表让 preload/main 两侧 import **同一个**
// 常量,通道名拼错从"运行期一次 invoke 静默 timeout"变成"编译期 tsc 直接报红"。
//
// 结构:按通道前缀(冒号前那一段)分组,组名/键名都是该段去掉连字符后的 camelCase
// (例如 'slot-bindings:get' → `CH.slotBindings.get`)。这只是一张**字符串常量表**,不是
// SelenaApi 契约的替代品——分组不保证和 shared/api/*.ts 里的 namespace 一一对应(有几个
// 前缀,比如 host-exec/node/search/im/bash/artifact/badge/nav/bg/openwith,压根不在
// SelenaApi 上,是 main 内部模块之间、或 main→renderer 单向推送用的通道,没有对应的
// preload 契约文件)。
//
// 用法:`ipcRenderer.invoke(CH.stt.status)` / `ipcMain.handle(CH.stt.status, ...)`——两侧
// 引用同一个对象属性,值必然相等,不可能出现"两边各写一遍、其中一遍手滑"的情况。
export const CH = {
  ping: 'ping',
  account: {
    create: 'account:create',
    delete: 'account:delete',
    list: 'account:list',
    /** 插件登记的接入方式(能力 `account.provider`)。 */
    providers: 'account:providers',
    /** 事件通道(主进程 → 渲染层):接入方式的名单变了,不带内容,收到了重取 `providers`。 */
    providersChanged: 'account:providers-changed',
    /** 登录框里点了插件的登录入口。 */
    providerLogin: 'account:provider-login',
    refreshModelCatalog: 'account:refresh-model-catalog',
    refreshUsage: 'account:refresh-usage',
    setToken: 'account:set-token',
    tokenStatus: 'account:token-status',
    update: 'account:update',
  },
  activity: {
    apply: 'activity:apply',
    editClock: 'activity:edit-clock',
    pending: 'activity:pending',
    pendingChanged: 'activity:pending-changed',
    reconcile: 'activity:reconcile',
    timeline: 'activity:timeline',
    undo: 'activity:undo',
  },
  agent: {
    adoptClosedTabs: 'agent:adopt-closed-tabs',
    adoptTabMeta: 'agent:adopt-tab-meta',
    adoptTabOptions: 'agent:adopt-tab-options',
    adoptTabs: 'agent:adopt-tabs',
    allowAllList: 'agent:allow-all-list',
    autoResumeList: 'agent:auto-resume-list',
    autoResumeCancel: 'agent:auto-resume-cancel',
    autoResumeNow: 'agent:auto-resume-now',
    catchUp: 'agent:catch-up',
    closeSession: 'agent:close-session',
    commandsCache: 'agent:commands-cache',
    event: 'agent:event',
    fork: 'agent:fork',
    interrupt: 'agent:interrupt',
    liveLevels: 'agent:live-levels',
    livePrompts: 'agent:live-prompts',
    liveSessions: 'agent:live-sessions',
    models: 'agent:models',
    permissionRequest: 'agent:permission-request',
    permissionResponse: 'agent:permission-response',
    promptResolved: 'agent:prompt-resolved',
    question: 'agent:question',
    questionResponse: 'agent:question-response',
    rawLog: 'agent:raw-log',
    resetVouchers: 'agent:reset-vouchers',
    contextUsage: 'agent:context-usage',
    stopTask: 'agent:stop-task',
    sideQuestion: 'agent:side-question',
    sideCancel: 'agent:side-cancel',
    rewind: 'agent:rewind',
    rewindPreview: 'agent:rewind-preview',
    send: 'agent:send',
    sessionDelete: 'agent:session-delete',
    sessionRename: 'agent:session-rename',
    sessionRetag: 'agent:session-retag',
    sessionTranscript: 'agent:session-transcript',
    sessions: 'agent:sessions',
    setMcp: 'agent:set-mcp',
    setAllowAll: 'agent:set-allow-all',
    tabClosed: 'agent:tab-closed',
    tabCreated: 'agent:tab-created',
    tabOptions: 'agent:tab-options',
    usage: 'agent:usage',
    usageDetail: 'agent:usage-detail',
    engineUsage: 'agent:engine-usage',
    engineDailyUsage: 'agent:engine-daily-usage',
  },
  agents: {
    list: 'agents:list',
    remove: 'agents:remove',
    syncClaudeCode: 'agents:sync-claude-code',
    write: 'agents:write',
  },
  audit: {
    list: 'audit:list',
  },
  auth: {
    claudeHomeMigrate: 'auth:claude-home-migrate',
    claudeHomePlan: 'auth:claude-home-plan',
    loginCommand: 'auth:login-command',
    precheck: 'auth:precheck',
    relogin: 'auth:relogin',
  },
  badge: {
    set: 'badge:set',
  },
  bg: {
    pick: 'bg:pick',
  },
  browser: {
    lookUpWord: 'browser:look-up-word',
    open: 'browser:open',
    openExternal: 'browser:open-external',
  },
  butler: {
    acceptProposal: 'butler:accept-proposal',
    attention: 'butler:attention',
    attentionAction: 'butler:attention-action',
    attentionMuted: 'butler:attention-muted',
    briefing: 'butler:briefing',
    discardReply: 'butler:discard-reply',
    dismissAllAttention: 'butler:dismiss-all-attention',
    dismissAttention: 'butler:dismiss-attention',
    dismissProposal: 'butler:dismiss-proposal',
    event: 'butler:event',
    get: 'butler:get',
    history: 'butler:history',
    interrupt: 'butler:interrupt',
    jobs: 'butler:jobs',
    muteAttention: 'butler:mute-attention',
    newSession: 'butler:new-session',
    noteChip: 'butler:note-chip',
    setChipPin: 'butler:set-chip-pin',
    openUrl: 'butler:open-url',
    pickAvatar: 'butler:pick-avatar',
    propose: 'butler:propose',
    removeAvatar: 'butler:remove-avatar',
    removeRule: 'butler:remove-rule',
    rendererReady: 'butler:renderer-ready',
    resumeSession: 'butler:resume-session',
    ruleEvals: 'butler:rule-evals',
    runRules: 'butler:run-rules',
    send: 'butler:send',
    sendReply: 'butler:send-reply',
    setAttentionOptions: 'butler:set-attention-options',
    setCalendarOptions: 'butler:set-calendar-options',
    setJobEnabled: 'butler:set-job-enabled',
    setPermissions: 'butler:set-permissions',
    setPersona: 'butler:set-persona',
    setProfile: 'butler:set-profile',
    setRuleEnabled: 'butler:set-rule-enabled',
    snoozeAttention: 'butler:snooze-attention',
    unmuteAttention: 'butler:unmute-attention',
  },
  // 秘书作为**独立 WebContentsView** 的生命周期/合成通道 —— 跟上面 `butler.*`(秘书自己的
  // 业务数据:聊天/关注项/规则……)是两回事,别混进一组里。
  //
  // ⚠️ Stage 3a 拆成了**两条独立通道、两个不同的发送方**,不是预览那种单一来源:
  //   · `sync` 由**主窗口**发,只报"该不该显示"——位置/尺寸主窗口管不到(它连秘书文档里
  //     的 `.butler-drawer` 长多高都不知道,高度是内容撑出来的 auto)。
  //   · `reportSize` 由**秘书自己的文档**发(它自己观察 `.butler-drawer` 的 ResizeObserver),
  //     只报宽高。x/y 由主进程用「这一刻窗口多宽」+ 固定右上边距自己算(ButlerViewManager.
  //     setBounds),不需要主窗口参与——这正是 Stage 1 计划里"秘书自己报告自己的尺寸,不需要
  //     像预览那样靠主窗口渲染进程代为测量"那句话的落地方式。
  butlerView: {
    /** 主窗口报秘书「真开着」/「正在退场」两位真值(不是单一的"该不该显示")。不带 rect——
     *  见上面的拆分说明。
     *
     *  ⚠️ 2026-10-04 补(真机探针 butler-summon-probe.mjs 抓到的坑):以前这里只发一个
     *  `visible` 布尔值,main 进程拿它直接 `setVisible()`——于是 `butlerShown` 一落地,
     *  原生 view 立刻被原生隐身,没有给 `.is-leaving` 那段 240ms 的淡出任何可乘之机
     *  (`<ButlerHub>` 原来就是靠这个退场态在 DOM 版秘书上演出来的,2026-08-13 用户报的
     *  "隐藏时缺少动画"那条修复)。现在发 `{open, leaving}` 两位:原生可见性看
     *  `open || leaving`(= 旧版 `butlerMounted` 的口径,退场动画播完之前原生 view 不下线),
     *  这两位本身转发给秘书自己的文档驱动 `<ButlerHub open leaving>`,见 `openPush`。
     *
     *  ⚠️ 2026-10-04 第三位:`selfOpened`(用户:「秘书面板触发出来后焦点在输入框中」)。
     *  「你叫她出来 ⇒ 光标进输入框;她自弹 ⇒ 不抢键盘」这条规矩(2026-08-04)原先整条活在
     *  主窗口文档里,`<ButlerHub>` 一挪进独立 view 就断了——那份文档读不到这边的 state,一路
     *  吃默认值 false。接回来之后它喂**两个**消费者,接一半等于没接:
     *    · 转给秘书文档(`openPush`)→ 决定 DOM 的 activeElement 落在哪个框;
     *    · 留在 main(`setVisible` 的 `focusOnShow`)→ 决定这块原生 view 拿不拿**键盘**焦点。
     *  只做前者:光标看着在框里,打的字落进主对话(这正是用户报的症状)。只做后者:键盘到了
     *  秘书这边,但光标没在输入框上。 */
    sync: 'butler-view:sync',
    /** 秘书自己的文档报 `.butler-drawer` 量出来的真实宽高(CSS px)。 */
    reportSize: 'butler-view:report-size',
    // ── Stage 3d:回调转 IPC ─────────────────────────────────────────────────────
    // <ButlerHub> 原来接的几个"由 App 代劳"的回调(摊开待办/去看看某项目/开设置/上报忙闲/
    // 上报别收我)——秘书挪进独立文档之后没法再直接调函数,一律走「秘书发 → main 转发 →
    // 主窗口收」这一条路。发送方永远是秘书自己的 webContents(和 reportSize 同一个反查方式,
    // 见 ButlerViewManager.forContentsId),main 转发给 `ButlerViewManager.hostWebContents()`
    // (= 主窗口自己的 webContents,不是这块秘书 view)。
    /** 秘书发:摊开待办那一层。主窗口收到后执行 App.tsx 的 `openTasks()`。 */
    openTasks: 'butler-view:open-tasks',
    /** 秘书发:「去看看」某个项目。主窗口收到后执行 `openProjectPane(projectId)`。 */
    openProject: 'butler-view:open-project',
    /** 秘书发:打开设置页(语音球没配密钥时用)。 */
    openSettings: 'butler-view:open-settings',
    /** 秘书发:关掉整块面板(butler-hub.tsx 里「再按一次 Esc 关面板」那一档,`onClose()`)。
     *  2026-10-04 补:Stage 3e 之前 `<ButlerHub>` 和 cancel-stack 活在同一份主窗口文档里,
     *  `onClose` 是一次本地函数调用;挪成独立文档之后它一度是个空实现(`butler-standalone.tsx`
     *  的 `onClose={() => {}}`)——秘书自己文档里连按三次 Esc 到最外那一档,面板纹丝不动,
     *  因为 `onClose()` 真的什么都没干。补上这条,和 openTasks/openSettings 同一个来回。 */
    closeRequest: 'butler-view:close-request',
    /** 秘书发:她此刻在办事/闲下来了——主窗口拿去驱动标题栏秘书按钮的呼吸效果。 */
    busyChange: 'butler-view:busy-change',
    /** 秘书发:别收我(自动收起的闸门 ④)。 */
    holdChange: 'butler-view:hold-change',
    // ── 自动收起的闸门 ②/⑤(2026-10-04,真机探针 butler-morph-probe.mjs BM3 抓到的坑)────
    // `useButlerAutoHide`(butler-autohide.ts)原来靠**主窗口自己文档**上的
    // focusin/pointerdown/keydown/wheel 四个 capture 监听 + 现读 `:hover` 判定"在用她"——
    // `<ButlerHub>` 挪进秘书自己的独立 WebContentsView 之后,这四个监听和 `:hover` 查询全部
    // 落空(`document.querySelector('.butler-drawer')` 在主窗口文档里再也找不到东西):
    // 面板打开后哪怕你正对着她打字、把鼠标停在她身上,主窗口这边一个信号都收不到,计时器
    // 照样在 `autoHideSec` 到点时把她收走——而且是**原生 view 直接 display:none**,不是
    // "看起来还在",是真被收了。这两条把秘书自己文档里的同一批信号转发过去,补回闸门 ②/⑤。
    /** 秘书发:她这边出现 focusin/pointerdown/keydown/wheel 之一——算"在用她"。 */
    activityPing: 'butler-view:activity-ping',
    /** 秘书发:鼠标当前是否压在 `.butler-drawer` 上(pointerenter/pointerleave,外加窗口
     *  失焦时强制置 false——防止漏接 leave 事件卡死在 true 上,参见 butler-autohide.ts
     *  `pointerOnDrawer()` 那段"现读 :hover、不自己维护状态"的顾虑:这边做不到现读,
     *  只能靠事件镜像,所以多一道失焦兜底)。 */
    hoverChange: 'butler-view:hover-change',
    // ── 链接接管(2026-10-04,offline.mjs 的 L1/L3 抓到的另一处坑)────────────────
    // `<LinkLayer>`(link-open.tsx)是全应用唯一的链接接管入口,原来只挂在主窗口的
    // `<App>` 树里——Stage 3e 之后秘书消息住进了自己的独立文档,那份文档里的 `<a href>`
    // 全部打回"裸链接直接走浏览器原生 top-level 导航"的老路(这正是 link-open.tsx 文件头
    // 注释说的、委托机制本来要根治的那种坏法:静默点不开/右键没有菜单)。`<LinkLayer>` 现在
    // 秘书自己的文档里也挂一份,它自己处理 web/mail 链接,只有 `local`(localhost)这一种
    // 落点(右侧预览面板)够不着,要转发给主窗口。
    /** 秘书自己的文档发:点到了一条 localhost 链接,交给主窗口的右侧预览面板。 */
    openLink: 'butler-view:open-link',
    // ── 破 vw/vh 死锁:见 main/butler-view.ts attach() 那段 ⚠️ 注释 ────────────────────
    // `.butler-drawer` 的 CSS 用了 `92vw`/`100vh`(styles.css:2827/2835)——这两个单位在
    // DOM 挂载时天然指向"主窗口"的视口,挪进独立 view 之后**这块 view 自己的 bounds** 才是
    // 它的视口,而 bounds 本身又是由这份文档自己 `report-size` 报出来的内容尺寸决定的
    // (recompute())——两者互为因果,量出来多少就把视口收多窄,收得越窄下一次量出来的
    // 92vw/100vh 越小,实测会一路塌缩到 0(2026-10-01 用真实 `shortcut:toggle-butler` 路径
    // 复现,直接 ipcMain.emit 的合成探针测不出来,因为偶然撞上了窗口默认尺寸够大)。
    // 治法:把 `.butler-drawer` 引用的 92vw/100vh 换成两个 CSS 变量(`--butler-vw-ref`/
    // `--butler-vh-ref`),秘书文档收到这条通道就把它们钉死成"主窗口"的真实宽高(不是这块
    // view 自己的),彻底切断那条因果链——DOM 挂载那边不传这两个变量,`:root` 上的默认值
    // 仍然是真 `100vw`/`100vh`,行为不变。
    /** main 进程发:主窗口内容区当前的宽高(懒创建时随 boot 快照给一次,resize 时再推)。 */
    hostSize: 'butler-view:host-size',
    // ── 吊挂装饰(butler-hanger.tsx)要用的真实 x/宽度 ───────────────────────────────
    // `<ButlerHub>` 摘出主窗口 DOM 之后,`useHangerAnchor` 没法再靠
    // `document.querySelector('.butler-drawer')?.getBoundingClientRect()` 量抽屉左沿去算
    // `--bh-hang`(孔位/缩放原点)——那块矩形现在长在秘书自己的文档里,主窗口这边永远查不到。
    // x/width 的真源本来就是 main 进程的 `recompute()`(`x = 主窗口宽度 − 卡宽 − 右边距`),
    // 这里只是把算好的结果报回主窗口,不在渲染层重新抄一遍同一条公式。
    /** main 进程发:秘书 view 当前的 x/y/宽度/是否可见(收起时 visible=false,x/y/width 仍是
     *  最后一次算出来的值,供「沿用上一次」的降级口径复用)。view 还没建过时发 `null`。
     *  ⚠️ `y` 是 2026-10-04 补的,它是「按钮底边 → 卡顶边那道缝」唯一的真源:main 的
     *  `TOP_MARGIN` 是常量 58,**不跟** `--butler-top` 的工具条两态(58/77)走,所以渲染层
     *  照 CSS 变量去减会算出一道屏幕上不存在的 35.5px 缝。详见 `hangerSync` 的 `gap`。 */
    bounds: 'butler-view:bounds',
    // ── 吊挂装饰的样式/孔位(2026-10-04,Stage 3e 收尾补的坑)──────────────────────
    // `<HangerRig>`(孔口/绳结,`.bhang-rig`)和 `.butler-drawer` 自己的钻孔遮罩都长在秘书
    // 这份文档里,但驱动它们的两样东西都算在**主窗口**那边:①`HangerStyle`('k1'/'k3'/'v3')
    // 来自设置页,App.tsx 的 `root.dataset.hanger` 效果持有;②`--bh-hang`(孔位换算到面板
    // 自己坐标系的 x)是 useHangerAnchor 现量按钮位置算出来的。两样东西以前靠"同一份 DOM
    // 树"天然共享,秘书摘成独立文档之后这条路断了——`:root[data-hanger='k1'] .butler-drawer`
    // 这类选择器在秘书文档里永远不匹配(它自己的 `<html>` 从没被盖过这个属性),算出来的孔
    // 索性整条 mask 规则都不生效,读成"遮罩=无"。这两样都是**主窗口算好、秘书文档照搬**,
    // 不是秘书自己能推出来的(它没有按钮的 DOM 可量),所以是单向推送,不是 sync 互转。
    /** 主窗口发:吊挂装饰的样式 + 算好的 `--bh-hang`(秘书 view 还没建好/面板收着时 hang
     *  传 `null`,沿用上一次已经生效的值,不把孔推到荒谬的位置)。
     *  ⚠️ 2026-10-04 顺带搭车:`toolbarOpen`(主窗口 `document.documentElement.dataset.
     *  toolbar`)。`.butler-drawer` 的 `--butler-h` 公式要减 `--butler-top`(工具条开合
     *  两态 58/77px,styles.css:2824),但 `:root[data-toolbar='1']` 这条选择器只在
     *  **主窗口**文档里被盖过属性——秘书自己的独立文档永远没人设过 `data-toolbar`,
     *  `--butler-top` 在那份文档里永远停在默认值 58px,工具条开着时卡的实际可用高度会
     *  多算出 19px(butler-split-probe.mjs 的 BS1/BS3 真机探针抓到:面板量出来的高度
     *  对不上按公式算出来的上限)。`useHangerAnchor` 的 `measure()`(butler-hanger.tsx)
     *  本来就在 `data-toolbar` 变化时(MutationObserver)和秘书 view 刚 attach 完
     *  (`onBounds` 回调)这两个时机都会重跑,是现成的、时机已经对的转发点,不用再开一条
     *  新通道。
     *  ⚠️ 2026-10-04 第二次搭车:`anim`(bounce/sway,主窗口的 `data-hanger-anim`)。
     *  和 `data-hanger` 完全同一个病:秘书文档的 `<html>` 从没被盖过它,于是
     *  `:root[data-hanger-anim='bounce'] .butler-drawer.is-open` 这整批选择器**永远不匹配**,
     *  卡退回老的 `butler-summon`(0.34s)在跑,而主窗口那半边的绳身/顶篷跑的是
     *  `bh-bounce-cord`/`-canopy`(0.62s,另一组关键帧)——两头时长差了近一倍、曲线也不是
     *  一条,肉眼就是用户 2026-10-04 报的「绳子与面板的动画连接不如之前顺畅」。
     *  main 这边还要多做一件事:`anim` 决定秘书 view 要留多大的**出血**余量
     *  (见 shared/butler-bleed.ts),收到就得重算一次 bounds。
     *  ⚠️ 2026-10-04 第三次搭车:`gap`(秘书按钮底边 → 卡顶边那道缝,CSS px)。用户要求
     *  「绳子与面板放在一个进程主体中」,于是绳身/顶篷/跨缝茎/联机线整体搬进了秘书自己的
     *  文档(只有绕按钮那株 `.bhang__crown` 留在主窗口,见 butler-hanger.tsx)。那边要在
     *  **它自己的**局部坐标系里摆这些东西,而换算只差这一个数:卡在那份文档里的顶边是
     *  `--butler-bleed-top`,按钮底边就是 `--butler-bleed-top − gap`。
     *  缝**不能**让秘书文档自己照 `--butler-top − --bh-top` 去算(主窗口那半边原来就是这么
     *  算的):`--butler-top` 有工具条两态 58/77,而 main 的 `TOP_MARGIN` 是常量 58、卡压根
     *  不跟着下去(见 butler-view.ts 那条常量的头注「v1 认这 19px 的账」),照算会得到 35.5
     *  这个屏幕上不存在的缝,绳子当场长出 19px。真值只有 main 知道,所以由主窗口拿
     *  `bounds` 回来的 `y` 减按钮底边算好再推过来。 */
    hangerSync: 'butler-view:hanger-sync',
    /** main 进程转发给秘书自己的文档:该把 `data-hanger`/`data-hanger-anim`/`--bh-hang`/
     *  `--bh-gap`/`data-toolbar` 盖成什么(外加从 `anim`+`style` 推出来的 `--butler-bleed-*`,
     *  以及由 `gap` 换算出来的那套局部坐标锚点 `--bh-top`/`--bh-x`/`--bh-canopy-off`)。 */
    hangerPush: 'butler-view:hanger-push',
    /** main 进程转发给秘书自己的文档:`sync` 收到的 `{open, leaving, selfOpened}` 原样转发,
     *  驱动 `<ButlerHub open leaving selfOpened>` 走它自己那三态 CSS
     *  (`is-open`/`is-leaving`/`is-hidden`)和那个聚焦 effect。 */
    openPush: 'butler-view:open-push',
    /** 主窗口发 / main 转发给秘书的文档:用户改过的键位变了。初值走 boot 快照(skin-boot.ts)。 */
    keybindingsSync: 'butler-view:keybindings-sync',
    keybindingsPush: 'butler-view:keybindings-push',
  },
  // 秘书独立 WebContentsView 的皮肤/主题**热更新**——和上面 `butlerView` 分开一组,理由见
  // butlerView 那段头注(bounds/可见性 vs 主题状态是两类事)。
  //
  // 初始值不需要这条通道:秘书是懒创建的,每次 attach() 都用 loadState() 现读一份新鲜的
  // skin/theme 塞进 additionalArguments(见 main/butler-view.ts 的 buildBoot()),天然就是
  // 创建那一刻的最新值。这条通道只管**秘书已经开着、用户又在设置里换皮/换主题**这一种情况——
  // v1 范围只覆盖 skin/theme 这两个真会闪烁不一致的字段,其余 data-* 字段(hanger/motion/
  // diffTheme……)维持"只在创建那一刻取一次值,不做热更新"的降级口径。
  theme: {
    /** 主窗口发:skin/theme 变了。main 进程转发给秘书 view(如果它已经创建)。 */
    sync: 'theme:sync',
    /** main 进程转发给秘书自己的文档:该把 skin/theme 更新成什么。 */
    push: 'theme:push',
  },
  /**
   * 皮肤目录(内置 + 插件皮)。见 shared/skin-plugin.ts、main/skins/。
   * 首帧要插件皮的 CSS 时走 `css` 这条 invoke(设计文档 §6.1:mac 上往返 2.2ms)。
   */
  skins: {
    /** 目录快照(SkinsSnapshot):每套插件皮、能不能用、为什么不能用。 */
    list: 'skins:list',
    /** 一套插件皮的 CSS 原文;不能用 / 不认识 / 内置皮回 null。 */
    css: 'skins:css',
    /** 事件通道(主进程 → 渲染层):目录变了(插件开关 / 装卸 / 开发目录里的 CSS 改了),带新快照。 */
    changed: 'skins:changed',
  },
  clipboard: {
    read: 'clipboard:read',
    readImage: 'clipboard:read-image',
    write: 'clipboard:write',
  },
  closeGuard: {
    answer: 'close-guard:answer',
    ask: 'close-guard:ask',
    drafts: 'close-guard:drafts',
    quitAnswer: 'close-guard:quit-answer',
    quitAsk: 'close-guard:quit-ask',
    quitDismiss: 'close-guard:quit-dismiss',
    quitShowing: 'close-guard:quit-showing',
    showing: 'close-guard:showing',
  },
  commands: {
    list: 'commands:list',
    remove: 'commands:remove',
    syncClaudeCode: 'commands:sync-claude-code',
    write: 'commands:write',
  },
  diag: {
    buildStamp: 'diag:build-stamp',
    rendererError: 'diag:renderer-error',
  },
  diagram: {
    svgbob: 'diagram:svgbob',
    graphviz: 'diagram:graphviz',
    d2: 'diagram:d2',
  },
  files: {
    pick: 'files:pick',
    read: 'files:read',
  },
  fs: {
    changed: 'fs:changed',
    copy: 'fs:copy',
    create: 'fs:create',
    fetchRemoteImage: 'fs:fetch-remote-image',
    findDirs: 'fs:find-dirs',
    findFiles: 'fs:find-files',
    homeDir: 'fs:home-dir',
    indexStatus: 'fs:index-status',
    list: 'fs:list',
    listAllFiles: 'fs:list-all-files',
    openInApp: 'fs:open-in-app',
    previewUrl: 'fs:preview-url',
    read: 'fs:read',
    readImage: 'fs:read-image',
    rename: 'fs:rename',
    reveal: 'fs:reveal',
    search: 'fs:search',
    trash: 'fs:trash',
    unwatch: 'fs:unwatch',
    watch: 'fs:watch',
    write: 'fs:write',
  },
  gesture: {
    // main → renderer 单向推送。载荷是空的:「在哪块面板上点的」由渲染层按**指针位置**
    // 自己判(main/gestures.ts 收到的 gestureDoubleTap 事件里没有坐标 —— Electron 只把
    // type/modifiers 转成 JS,几何量只在鼠标类事件上有)。
    doubleTap: 'gesture:double-tap',
    // 横扫(前进/后退)。同样只带方向、不带坐标 —— 而"这一下算不算数"取决于指针压着的是不是
    // 一块**预览**面板,那只有渲染层答得出来(见 renderer/gesture-zoom.ts 的 swipeHitsPreview)。
    swipe: 'gesture:swipe',
  },
  git: {
    am: 'git:am',
    amend: 'git:amend',
    applyPatch: 'git:apply-patch',
    applySelection: 'git:apply-selection',
    bisectMark: 'git:bisect-mark',
    bisectStart: 'git:bisect-start',
    bisectState: 'git:bisect-state',
    branchReset: 'git:branch-reset',
    branchSpinoff: 'git:branch-spinoff',
    branches: 'git:branches',
    changed: 'git:changed',
    checkout: 'git:checkout',
    checkoutRemote: 'git:checkout-remote',
    cherries: 'git:cherries',
    cherryMove: 'git:cherry-move',
    cherryPick: 'git:cherry-pick',
    clone: 'git:clone',
    commit: 'git:commit',
    commitApply: 'git:commit-apply',
    commitDetail: 'git:commit-detail',
    commitDiff: 'git:commit-diff',
    commitFileDiff: 'git:commit-file-diff',
    commitFixup: 'git:commit-fixup',
    commitFullDiff: 'git:commit-full-diff',
    turnPair: 'git:turn-pair',
    commitRefInfo: 'git:commit-ref-info',
    configRead: 'git:config-read',
    configWrite: 'git:config-write',
    createBranch: 'git:create-branch',
    createBranchAt: 'git:create-branch-at',
    deleteBranch: 'git:delete-branch',
    diff: 'git:diff',
    discard: 'git:discard',
    fetch: 'git:fetch',
    fileDiff: 'git:file-diff',
    fileLog: 'git:file-log',
    formatPatch: 'git:format-patch',
    ignoreAdd: 'git:ignore-add',
    init: 'git:init',
    log: 'git:log',
    magit: 'git:magit',
    merge: 'git:merge',
    mergeDissolve: 'git:merge-dissolve',
    mergePreview: 'git:merge-preview',
    noteRead: 'git:note-read',
    noteWrite: 'git:note-write',
    patchFiles: 'git:patch-files',
    procList: 'git:proc-list',
    pull: 'git:pull',
    push: 'git:push',
    rangeDetail: 'git:range-detail',
    rangeDiff: 'git:range-diff',
    rebaseStart: 'git:rebase-start',
    rebaseTodo: 'git:rebase-todo',
    refs: 'git:refs',
    remoteAdd: 'git:remote-add',
    remotePrune: 'git:remote-prune',
    remoteRemove: 'git:remote-remove',
    remoteRename: 'git:remote-rename',
    remotes: 'git:remotes',
    renameBranch: 'git:rename-branch',
    repoState: 'git:repo-state',
    reset: 'git:reset',
    resetFile: 'git:reset-file',
    resetWorktree: 'git:reset-worktree',
    revert: 'git:revert',
    sequencer: 'git:sequencer',
    setUpstream: 'git:set-upstream',
    stage: 'git:stage',
    stageAll: 'git:stage-all',
    stashApply: 'git:stash-apply',
    stashBranch: 'git:stash-branch',
    stashDrop: 'git:stash-drop',
    stashFormatPatch: 'git:stash-format-patch',
    stashHalf: 'git:stash-half',
    stashList: 'git:stash-list',
    stashPop: 'git:stash-pop',
    stashPush: 'git:stash-push',
    stashSnapshot: 'git:stash-snapshot',
    status: 'git:status',
    submoduleAdd: 'git:submodule-add',
    submoduleRemove: 'git:submodule-remove',
    submoduleUnpopulate: 'git:submodule-unpopulate',
    submoduleUpdate: 'git:submodule-update',
    submodules: 'git:submodules',
    subtree: 'git:subtree',
    tagCreate: 'git:tag-create',
    tagDelete: 'git:tag-delete',
    tagPrune: 'git:tag-prune',
    tags: 'git:tags',
    unstage: 'git:unstage',
    unstageAll: 'git:unstage-all',
    untrack: 'git:untrack',
    untrackedList: 'git:untracked-list',
    worktreeAdd: 'git:worktree-add',
    worktreeMove: 'git:worktree-move',
    worktreeRemove: 'git:worktree-remove',
    worktrees: 'git:worktrees',
  },
  harness: {
    addRemoteProject: 'harness:add-remote-project',
    caps: 'harness:caps',
    create: 'harness:create',
    delete: 'harness:delete',
    deleteMovedSource: 'harness:delete-moved-source',
    /** 外部引擎 CLI 检测(R3)。见 HarnessApi.detectEngine。 */
    detectEngine: 'harness:detect-engine',
    /** 外部引擎 CLI 自己的登录状态 / 在应用内终端里跑它的登录命令。见 HarnessApi.engineLogin。 */
    engineLogin: 'harness:engine-login',
    engineLoginRun: 'harness:engine-login-run',
    /** 由 Selena 装引擎的本体(Cursor 的 SDK):开始装 / 问进度。见 HarnessApi.engineInstall。 */
    engineInstall: 'harness:engine-install',
    engineInstallState: 'harness:engine-install-state',
    /** 执行节点上那个引擎的状态 / 安装 / 登录。见 HarnessApi.nodeEngine。 */
    nodeEngine: 'harness:node-engine',
    nodeEngineInstall: 'harness:node-engine-install',
    nodeEngineLogin: 'harness:node-engine-login',
    list: 'harness:list',
    listDir: 'harness:list-dir',
    pickLocalParent: 'harness:pick-local-parent',
    probe: 'harness:probe',
    provisionAuthCancel: 'harness:provision-auth-cancel',
    provisionAuthCode: 'harness:provision-auth-code',
    provisionAuthStart: 'harness:provision-auth-start',
    provisionAuthStatus: 'harness:provision-auth-status',
    provisionLog: 'harness:provision-log',
    provisionNode: 'harness:provision-node',
    provisionRuntime: 'harness:provision-runtime',
    provisionTooling: 'harness:provision-tooling',
    provisionVm: 'harness:provision-vm',
    rewritePathRefs: 'harness:rewrite-path-refs',
    scanPathRefs: 'harness:scan-path-refs',
    /** 第一格:这台节点和控制面对得上吗。见 HarnessApi.versionCheck。 */
    versionCheck: 'harness:version-check',
    /** 第二格:它的 registry 上有没有更新的。**要出网**,和上一条分开发。 */
    versionUpstream: 'harness:version-upstream',
    /** 一键升级:起。立刻回,真正的 npm 在节点后台跑。 */
    versionInstall: 'harness:version-install',
    /** 一键升级:轮进度。`state: null` 是合法答案(节点重启过),不是失败。 */
    versionInstallStatus: 'harness:version-install-status',
    setForProject: 'harness:set-for-project',
    update: 'harness:update',
  },
  hooks: {
    list: 'hooks:list',
    remove: 'hooks:remove',
    syncClaudeCode: 'hooks:sync-claude-code',
    write: 'hooks:write',
  },
  hostExec: {
    sync: 'host-exec:sync',
    tab: 'host-exec:tab',
  },
  images: {
    save: 'images:save',
  },
  /** 外部集成的通用插槽(见 shared/integrations.ts 文件头)。渲染层只认这些,不认具体哪一家。 */
  integrations: {
    badges: 'integrations:badges',
    bulkActions: 'integrations:bulk-actions',
    /** 事件通道(主进程 → 渲染层):角标 / 那一节 / 图层要重拉。 */
    changed: 'integrations:changed',
    layer: 'integrations:layer',
    list: 'integrations:list',
    /** 事件通道(主进程 → 渲染层):底部提示条。 */
    prompt: 'integrations:prompt',
    runAction: 'integrations:run-action',
    section: 'integrations:section',
    settings: 'integrations:settings',
  },
  ipLookup: {
    lookup: 'ip-lookup:lookup',
  },
  logs: {
    clear: 'logs:clear',
    list: 'logs:list',
    path: 'logs:path',
    reveal: 'logs:reveal',
  },
  lsp: {
    addServer: 'lsp:add-server',
    /** 那张权限卡的「好」/ 设置页的「撤销」。见 LspApi.allowDownloads。 */
    allowDownloads: 'lsp:allow-downloads',
    /** 改名的第三步:把**没开着**的那些文件写到磁盘。见 LspApi.applyRename。 */
    applyRename: 'lsp:apply-rename',
    cancelInstall: 'lsp:cancel-install',
    definition: 'lsp:definition',
    /** 事件通道(主进程 → 渲染层),**不是 invoke** —— 诊断是推送模型。见 LspApi.onDiagnostics。 */
    diagnostics: 'lsp:diagnostics',
    /** 文档同步:内容变了。⚠️ 版本号由**渲染层**编,主进程透传(§17.2)。见 LspApi.didChange。 */
    didChange: 'lsp:did-change',
    /** 文档同步:关掉了。不发的话 server 手上的文档只增不删。见 LspApi.didClose。 */
    didClose: 'lsp:did-close',
    /** 文档同步:打开了 —— 从这一刻起这份文档的编号源归渲染层。见 LspApi.didOpen。 */
    didOpen: 'lsp:did-open',
    /** 事件通道:这份文件**有没有人在替它看病**(§17.7)。见 LspApi.onDocState。 */
    docState: 'lsp:doc-state',
    hover: 'lsp:hover',
    install: 'lsp:install',
    /** 事件通道(主进程 → 渲染层),不是 invoke。见 LspApi.onInstallProgress。 */
    installProgress: 'lsp:install-progress',
    known: 'lsp:known',
    /** 改名的第一步:这儿能不能改、输入框预填什么。见 LspApi.prepareRename。 */
    prepareRename: 'lsp:prepare-rename',
    references: 'lsp:references',
    removeServer: 'lsp:remove-server',
    /** 改名的第二步:问出一份**还没落盘**的改动清单。见 LspApi.rename。 */
    rename: 'lsp:rename',
    restart: 'lsp:restart',
    setEnabled: 'lsp:set-enabled',
    setGlobalEnabled: 'lsp:set-global-enabled',
    setServerEnabled: 'lsp:set-server-enabled',
    status: 'lsp:status',
    symbols: 'lsp:symbols',
  },
  mcp: {
    add: 'mcp:add',
    capabilities: 'mcp:capabilities',
    getFlags: 'mcp:get-flags',
    list: 'mcp:list',
    listSkillNames: 'mcp:list-skill-names',
    remove: 'mcp:remove',
    secretsStatus: 'mcp:secrets-status',
    setFlags: 'mcp:set-flags',
    setSecret: 'mcp:set-secret',
    syncClaudeCode: 'mcp:sync-claude-code',
    toggle: 'mcp:toggle',
    update: 'mcp:update',
  },
  memory: {
    add: 'memory:add',
    approve: 'memory:approve',
    archive: 'memory:archive',
    edit: 'memory:edit',
    event: 'memory:event',
    indexCompact: 'memory:index-compact',
    indexNow: 'memory:index-now',
    indexRetention: 'memory:index-retention',
    indexState: 'memory:index-state',
    list: 'memory:list',
    pin: 'memory:pin',
    remove: 'memory:remove',
  },
  model: {
    setConfig: 'model:set-config',
    engineModels: 'model:engine-models',
    setDefaultEngine: 'model:set-default-engine',
    setToken: 'model:set-token',
    spend: 'model:spend',
    status: 'model:status',
    testGateway: 'model:test-gateway',
  },
  nav: {
    goto: 'nav:goto',
    ready: 'nav:ready',
  },
  // 右侧面板「记忆」那一档的**只读**通道 —— agent 在 harness 家目录下替这个项目攒的那份
  // 笔记(`<harness 家目录>/projects/<slug>/memory/*.md`)。
  //
  // ⚠️ **不叫 `memory`**:上面那个 `memory:*` 是 Selena 自己的长期记忆(`userData/memory.json`,
  //    设置 → 记忆,会被拼进系统提示)—— 两套东西、两个库、两条生命周期,只是界面上都叫
  //    「记忆」。2026-10-13 这里差点用同名通道把设置页那套整个盖掉(`memory:list` 一字不差),
  //    所以线上的名字留给先到的那套,这一档叫 `notes`。界面文案的重名代价另记。
  //
  // 同 `verify`:刻意没有 write/create/trash —— 那份笔记是她工作时自己在改的东西。
  notes: {
    list: 'notes:list',
    read: 'notes:read',
    state: 'notes:state',
  },
  notify: {
    show: 'notify:show',
    /** main → renderer:你点了那张横幅,把同一件事的其它出口也标成已响应(载荷 = eventKey)。 */
    ack: 'notify:ack',
    /**
     * renderer → main:**这件事我回应了**(载荷 = eventKey)。轴 B,改事件状态。
     * main 侧一次做三件:撤横幅、把对应的「需要你关注」条目降级、以后不再为它弹横幅。
     */
    ackHere: 'notify:ack-here',
    /**
     * renderer → main:**只**把这件事还挂在系统通知中心里的横幅撤掉(载荷 = eventKey)。
     * 轴 A,不改事件状态 —— 🔔 里删除某条 / 全部清空走这条,那是"我不想看这条记录了",
     * 不是"这件事我处理了"。两条轴是分开的。
     */
    dismiss: 'notify:dismiss',
    /**
     * main → renderer:这扇窗在系统层面是不是前台(BrowserWindow 的 focus / blur,载荷 = boolean)。
     * 页面自己的 `document.hasFocus()` 在焦点落进子 view(预览 / 秘书)时是 false,人其实还在
     * Selena 前面;横幅判「人看不看得见」要的是窗口这一层。见 main/window-active.ts。
     */
    windowActive: 'notify:window-active',
  },
  openwith: {
    list: 'openwith:list',
    open: 'openwith:open',
  },
  /** 插件(设置→插件管理)。见 shared/plugins.ts、main/plugins/。 */
  plugins: {
    /** 事件通道(主进程 → 渲染层):快照变了,带新快照。 */
    changed: 'plugins:changed',
    /** 秘书简报那排里属于插件的 chip:点了一颗。 */
    chipRun: 'plugins:chip-run',
    /** 现在有哪些插件 chip。 */
    chips: 'plugins:chips',
    /** 事件通道(主进程 → 渲染层):插件 chip 的名单变了,不带内容,收到了重取 `chips`。 */
    chipsChanged: 'plugins:chips-changed',
    /** 插件声明的图章(镜像待办上哪枚标签画成图章)。 */
    stamps: 'plugins:stamps',
    /** 事件通道(主进程 → 渲染层):图章名单变了,不带内容,收到了重取 `stamps`。 */
    stampsChanged: 'plugins:stamps-changed',
    /** 插件面板(能力 `ui.panel`):打开的项目 × 登记着的面板。 */
    panels: 'plugins:panels',
    /** 事件通道(主进程 → 渲染层):上面那张名单变了,不带内容,收到了重取 `panels`。 */
    panelsChanged: 'plugins:panels-changed',
    /** 标签切到前面 / 离开。回手上最后一张卡。 */
    panelVisible: 'plugins:panel-visible',
    /** 取一张新卡。 */
    panelRender: 'plugins:panel-render',
    panelAction: 'plugins:panel-action',
    /** 标签关了。 */
    panelClose: 'plugins:panel-close',
    /** 事件通道(主进程 → 渲染层):这个面板有新内容,来取。只发给正看着它的窗口。 */
    panelDirty: 'plugins:panel-dirty',
    /** 订阅一条日志流,回它此刻的全部内容。 */
    panelLogOpen: 'plugins:panel-log-open',
    panelLogClose: 'plugins:panel-log-close',
    /** 事件通道(主进程 → 渲染层):日志增量。只发给订阅了的窗口。 */
    panelLog: 'plugins:panel-log',
    commit: 'plugins:commit',
    discard: 'plugins:discard',
    list: 'plugins:list',
    /** 插件市场(market.ts):取索引 / 改源地址 / 下一个包并回同意卡。 */
    marketView: 'plugins:market-view',
    marketSetSources: 'plugins:market-set-sources',
    marketInstall: 'plugins:market-install',
    pick: 'plugins:pick',
    removeDev: 'plugins:remove-dev',
    restartHost: 'plugins:restart-host',
    setEnabled: 'plugins:set-enabled',
    /** 插件 `terminal.open`:渲染层把浮层挂好、量好行列后,拿 termId 回来要起 pty(命令只在主进程)。 */
    terminalStart: 'plugins:terminal-start',
    /** 插件终端浮层被用户关了。 */
    terminalClose: 'plugins:terminal-close',
    /** 还没起 pty 的插件终端(渲染层重载后补挂浮层)。 */
    terminalPending: 'plugins:terminal-pending',
    /** 事件通道(主进程 → 渲染层):有插件要开终端,带 PluginTerminalView。 */
    terminalOpen: 'plugins:terminal-open',
    /** 事件通道(主进程 → 渲染层):这块插件终端浮层收掉(插件停了 / 换了一路),带 termId。 */
    terminalDismissed: 'plugins:terminal-dismissed',
    uninstall: 'plugins:uninstall',
  },
  profile: {
    /** 事件通道(主进程 → 渲染层),不是 invoke。见 ProfileApi.onChange。 */
    changed: 'profile:changed',
    get: 'profile:get',
    set: 'profile:set',
  },
  preview: {
    capture: 'preview:capture',
    close: 'preview:close',
    error: 'preview:error',
    find: 'preview:find',
    findStop: 'preview:find-stop',
    found: 'preview:found',
    listHtml: 'preview:list-html',
    listPorts: 'preview:list-ports',
    loadFile: 'preview:load-file',
    loadLatest: 'preview:load-latest',
    openUrl: 'preview:open-url',
    /** 事件通道(主进程 → 渲染层):页面开的同站标签被收养成一块新视图。见 PreviewApi.onPopupOpened。 */
    popupOpened: 'preview:popup-opened',
    reload: 'preview:reload',
    sync: 'preview:sync',
    /** 事件通道(主进程 → 渲染层):视图的页面自己关掉了。见 PreviewApi.onViewGone。 */
    viewGone: 'preview:view-gone',
  },
  project: {
    close: 'project:close',
    create: 'project:create',
    list: 'project:list',
    openFolder: 'project:open-folder',
    remove: 'project:remove',
    rename: 'project:rename',
    reorder: 'project:reorder',
    setCurrent: 'project:set-current',
    setEngine: 'project:set-engine',
    setLayer: 'project:set-layer',
    setOpen: 'project:set-open',
    typing: 'project:typing',
  },
  recommend: {
    news: 'recommend:news',
    repos: 'recommend:repos',
  },
  remote: {
    pair: 'remote:pair',
    pushTest: 'remote:push-test',
    renameDevice: 'remote:rename-device',
    revealCa: 'remote:reveal-ca',
    revoke: 'remote:revoke',
    revokeAll: 'remote:revoke-all',
    setConfig: 'remote:set-config',
    status: 'remote:status',
    suggestAddress: 'remote:suggest-address',
  },
  run: {
    addCustom: 'run:add-custom',
    autoName: 'run:auto-name',
    forget: 'run:forget',
    list: 'run:list',
    markSeen: 'run:mark-seen',
    quick: 'run:quick',
    refresh: 'run:refresh',
    removeCustom: 'run:remove-custom',
    runsChanged: 'run:runs-changed',
    setOnHost: 'run:set-on-host',
    setOrder: 'run:set-order',
    setOverride: 'run:set-override',
    start: 'run:start',
    stop: 'run:stop',
    url: 'run:url',
  },
  scratch: {
    get: 'scratch:get',
    saveAsJunk: 'scratch:save-as-junk',
    set: 'scratch:set',
  },
  shortcut: {
    appCommand: 'shortcut:app-command',
    mxCommand: 'shortcut:mx-command',
    avyJump: 'shortcut:avy-jump',
    capture: 'shortcut:capture',
    closeProject: 'shortcut:close-project',
    lastProject: 'shortcut:last-project',
    renameProject: 'shortcut:rename-project',
    newProject: 'shortcut:new-project',
    openProjectFolder: 'shortcut:open-project-folder',
    closeTab: 'shortcut:close-tab',
    commandPalette: 'shortcut:command-palette',
    describeArm: 'shortcut:describe-arm',
    describeBindings: 'shortcut:describe-bindings',
    describeKey: 'shortcut:describe-key',
    describeMode: 'shortcut:describe-mode',
    fileCommand: 'shortcut:file-command',
    findInPage: 'shortcut:find-in-page',
    findReferences: 'shortcut:find-references',
    focusChat: 'shortcut:focus-chat',
    focusDoc: 'shortcut:focus-doc',
    focusEditor: 'shortcut:focus-editor',
    focusGit: 'shortcut:focus-git',
    focusInput: 'shortcut:focus-input',
    focusTasks: 'shortcut:focus-tasks',
    focusTerminal: 'shortcut:focus-terminal',
    focusHistory: 'shortcut:focus-history',
    focusPending: 'shortcut:focus-pending',
    openNotifications: 'shortcut:open-notifications',
    captureTask: 'shortcut:capture-task',
    gitCommand: 'shortcut:git-command',
    gotoDefinition: 'shortcut:goto-definition',
    gotoSymbol: 'shortcut:goto-symbol',
    renameSymbol: 'shortcut:rename-symbol',
    helmCommand: 'shortcut:helm-command',
    jumpBack: 'shortcut:jump-back',
    jumpForward: 'shortcut:jump-forward',
    layers: 'shortcut:layers',
    layoutPreset: 'shortcut:layout-preset',
    leader: 'shortcut:leader',
    leaderCancel: 'shortcut:leader-cancel',
    leaderUndefined: 'shortcut:leader-undefined',
    leaderWalk: 'shortcut:leader-walk',
    localCommand: 'shortcut:local-command',
    localNote: 'shortcut:local-note',
    lossage: 'shortcut:lossage',
    macroCommand: 'shortcut:macro-command',
    macroRecord: 'shortcut:macro-record',
    macroStep: 'shortcut:macro-step',
    maximizePreview: 'shortcut:maximize-preview',
    docFullscreen: 'shortcut:doc-fullscreen',
    editUndo: 'shortcut:edit-undo',
    modsFamily: 'shortcut:mods-family',
    nativeUndo: 'shortcut:native-undo',
    newFile: 'shortcut:new-file',
    newTab: 'shortcut:new-tab',
    openSettings: 'shortcut:open-settings',
    projectSwitch: 'shortcut:project-switch',
    quickOpen: 'shortcut:quick-open',
    reopenTab: 'shortcut:reopen-tab',
    repeat: 'shortcut:repeat',
    resize: 'shortcut:resize',
    revealInTree: 'shortcut:reveal-in-tree',
    rightTabCommand: 'shortcut:right-tab-command',
    runCommand: 'shortcut:run-command',
    replay: 'shortcut:replay',
    // ⚠️ 和上面那条只差一个词,但**是两件事**:`runCommand` 是 M-x(挑一条 Selena 的命令),
    // 这条是 `p T` / `p c` / `p u`(跑这个项目的构建/测试/dev 脚本)。载荷是 RunKind。
    runKind: 'shortcut:run-kind',
    // `p a` —— 在实现文件和它的测试之间跳。没有载荷(跳哪儿由渲染层按当前文件现算)。
    implTest: 'shortcut:impl-test',
    saveFile: 'shortcut:save-file',
    /** 键盘进了右侧那块原生网页。它不在渲染层的 DOM 里,只有主进程看得见。 */
    previewFocus: 'shortcut:preview-focus',
    selectPanel: 'shortcut:select-panel',
    selectProject: 'shortcut:select-project',
    selectRightTab: 'shortcut:select-right-tab',
    selectTab: 'shortcut:select-tab',
    stepTab: 'shortcut:step-tab',
    toggleButler: 'shortcut:toggle-butler',
    togglePanel: 'shortcut:toggle-panel',
    toggleScratch: 'shortcut:toggle-scratch',
    uiCommand: 'shortcut:ui-command',
    windowCommand: 'shortcut:window-command',
    zoomed: 'shortcut:zoomed',
    viewCommand: 'shortcut:view-command',
  },
  skills: {
    approve: 'skills:approve',
    githubDiscover: 'skills:github-discover',
    githubInstall: 'skills:github-install',
    import: 'skills:import',
    learned: 'skills:learned',
    list: 'skills:list',
    remove: 'skills:remove',
    removeUser: 'skills:remove-user',
    write: 'skills:write',
  },
  slotBindings: {
    clear: 'slot-bindings:clear',
    list: 'slot-bindings:list',
    patch: 'slot-bindings:patch',
  },
  stall: {
    analyze: 'stall:analyze',
    clear: 'stall:clear',
    getEnabled: 'stall:get-enabled',
    list: 'stall:list',
    reveal: 'stall:reveal',
    setEnabled: 'stall:set-enabled',
  },
  store: {
    load: 'store:load',
    save: 'store:save',
  },
  stt: {
    setConfig: 'stt:set-config',
    setCredentials: 'stt:set-credentials',
    status: 'stt:status',
    transcribe: 'stt:transcribe',
  },
  // 刻意不进 REMOTE_CHANNELS(见 src/shared/remote.ts)—— v1 只做桌面端,这条通道天然
  // 不会投给已配对的 iOS 设备(设计文档 §6-1 留给下一轮)。
  sudoAskpass: {
    request: 'sudo-askpass:request',
    response: 'sudo-askpass:response',
  },
  // 密钥句柄(设计文档):用户从输入框主动交一个密钥、
  // 设置页看/删「记住」的名字。值只进不出 —— 没有任何一条通道把值回给渲染层。
  secrets: {
    provide: 'secrets:provide',
    listRemembered: 'secrets:list-remembered',
    forgetRemembered: 'secrets:forget-remembered',
  },
  suggestions: {
    today: 'suggestions:today',
  },
  tasks: {
    add: 'tasks:add',
    addMany: 'tasks:add-many',
    clockIn: 'tasks:clock-in',
    clockOut: 'tasks:clock-out',
    complete: 'tasks:complete',
    decideProjectGuesses: 'tasks:decide-project-guesses',
    discardMany: 'tasks:discard-many',
    emptyTrash: 'tasks:empty-trash',
    event: 'tasks:event',
    import: 'tasks:import',
    list: 'tasks:list',
    planDraft: 'tasks:plan-draft',
    projectGuesses: 'tasks:project-guesses',
    projectGuessesChanged: 'tasks:project-guesses-changed',
    remove: 'tasks:remove',
    removePermanent: 'tasks:remove-permanent',
    restore: 'tasks:restore',
    schedPrefs: 'tasks:sched-prefs',
    schedPrefsChanged: 'tasks:sched-prefs-changed',
    setSchedPrefs: 'tasks:set-sched-prefs',
    setState: 'tasks:set-state',
    setWorkflow: 'tasks:set-workflow',
    update: 'tasks:update',
    updateMany: 'tasks:update-many',
    workcal: 'tasks:workcal',
    workcalChanged: 'tasks:workcal-changed',
    workcalEnsureYear: 'tasks:workcal-ensure-year',
    workcalRefresh: 'tasks:workcal-refresh',
    workcalSetOverride: 'tasks:workcal-set-override',
  },
  terminal: {
    data: 'terminal:data',
    exit: 'terminal:exit',
    kill: 'terminal:kill',
    list: 'terminal:list',
    replay: 'terminal:replay',
    resize: 'terminal:resize',
    start: 'terminal:start',
    write: 'terminal:write',
  },
  titlebar: {
    /**
     * 渲染层 → 主进程,单向。上报品牌磁贴中心的 CSS-px 纵坐标,主进程据此下发红黄绿灯的
     * 位置(整段理由在 shared/traffic-lights.ts 的文件头)。
     * 用 `send` 不用 `invoke`:这是一条「我这边变了,你跟一下」的通知,渲染层不需要回值,
     * 而且它会在换皮 / 字体就位 / 顶栏改尺寸时连着来好几趟,不该每趟都等一个 round-trip。
     */
    brandMark: 'titlebar:brand-mark',
  },
  toolPolicy: {
    get: 'tool-policy:get',
    set: 'tool-policy:set',
  },
  // agent 命令用的 shell(本机 CLAUDE_CODE_SHELL + run_on_host 的执行 shell)。见 shared/agent-shell.ts。
  agentShell: {
    get: 'agent-shell:get',
    set: 'agent-shell:set',
    probe: 'agent-shell:probe',
  },
  // 验证镜像的**只读**文件通道(「验证文件」那一档)。刻意没有 write/create/rename/trash:
  // 镜像是 rsync --delete 的下游,给写能力是误导。见 main/verify-ipc.ts。
  verify: {
    findFiles: 'verify:find-files',
    list: 'verify:list',
    previewUrl: 'verify:preview-url',
    read: 'verify:read',
    readImage: 'verify:read-image',
    state: 'verify:state',
  },
} as const
