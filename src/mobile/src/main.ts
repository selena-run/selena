/* eslint-disable max-lines -- 设计文档 目前没有把这个文件单独列入拆分计划,超标行数先如实记录,不假装排了期 */
// 手机端入口 —— 壳:顶栏 + 值班条 + 内容区 + 语音排 + 底部导航。
//
// 布局的定调是「**语音常驻**」:那颗 Siri 球压在底部导航之上、每一屏都够得到。语音是这台
// 设备上的主输入方式(用户拍板:iOS 键盘听写效果太差,完全不用),而系统键盘那颗麦克风键
// 网页屏蔽不掉 —— 唯一能做的就是让它**没必要按**。
//
// ⚠️ **录音期间不许重画整页。** 这个文件早期是"状态一变就 innerHTML 重来",而语音球一旦
// 被重建,按下时挂的 pointerup 监听就没了 —— 表现是"按住说完松手,什么都没发生"。所以
// 语音排是**独立重画**的,不跟着内容区走。

import './style.css'
import { connect, loadAuth, pair, takePairingCode, type ConnState, type Conn } from './net'
import { pushToTalk, type PushToTalk, type VoicePhase } from './voice'
import { coerceCreds, makeTranscriber } from './asr'
import { TasksView } from './tasks-view'
import { ButlerView } from './butler-view'
import { ChatView, type Chrome } from './chat-view'
import { modelRows, optsMenuHtml, optsPillHtml, optsPillLabel } from './chat-opts'
import type { ChatOptions } from '@shared/remote'
import type { ModelChoice } from '@shared/agent'
import { brandClass, BusyLevel } from './busy'
import { BUTLER_RUN_ID } from '@shared/butler'
import { cardTarget, eventAckTarget } from '@shared/card-link'
import { glyphMarkup } from '@shared/task-sources'
import { cardFromPermission, cardFromQuestion, PromptSheet } from './prompt-sheet'
import { readPairingQr, startQrScan, type QrScan } from './scan'
import { Lightbox } from './lightbox'
import { FileView } from './file-view'
import { Attachments, pastedImages } from './attach'
import { guardViewport } from './viewport'
import { clear as clearSnapshot, read as readSnapshot, save as saveToDisk } from './snapshot'
import { wireSwipeBack } from './swipe'
import { UsageBar } from './usage'

const app = document.getElementById('root') as HTMLElement
let conn: Conn | null = null
let connState: ConnState = 'closed'
let ptt: PushToTalk | null = null
let screen: 'pair' | 'home' | null = null
let chatView: ChatView | null = null
let tasksView: TasksView | null = null
let butlerView: ButlerView | null = null
let sheet: PromptSheet | null = null
let lightbox: Lightbox | null = null
let fileView: FileView | null = null

type TabId = 'chat' | 'tasks' | 'butler'
const TABS: Array<[TabId, string, string]> = [
  ['chat', '对话', '◍'],
  ['tasks', '待办', '☑'],
  ['butler', '助理', '✦']
]
let tab: TabId = 'chat'

/** 每一屏自己的顶栏。 */
const chrome: Record<TabId, Chrome> = {
  chat: { title: '对话', back: false, proj: '全部' },
  tasks: { title: '待办', back: false, proj: null },
  butler: { title: 'Selena', back: false, proj: null }
}

/**
 * 她在不在干活 —— **全局一份**,因为表达它的品牌条带是整个壳共用的一条(见 busy.ts)。
 *
 * ⚠️ 2026-08-05 用户拍板:三屏的值班条胶囊(「正在办…」/「今天还有 N 件」/「刚翻完消息」)
 *    全部去掉 —— 太占地方(那 34px 在 590px 的内容区里是实打实的),而"正在工作"这件事
 *    改由条带的流光表达。**那三句文字没有搬到别处**:待办的数字在待办清单里本来就看得见,
 *    秘书那句"刚翻完"是刚干完、不是正在干(它从来不该和"她在忙"用同一个位置)。
 */
const busy = new BusyLevel()

/**
 * 账号套餐用量(顶栏右上那颗)。**也是全局一份** —— 它是账号级的,三屏说的是同一件事。
 *
 * 构造时就从 localStorage 捞上一次的数,所以冷启动第一帧就有东西可画(PWA 每次从主屏
 * 图标进来都是一个新的 browsing context)。取数、缓存、降级全在 usage.ts。
 */
const usage = new UsageBar()

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string)

const STATE_TEXT: Record<ConnState, string> = {
  connecting: '连接中…',
  open: '',
  closed: '断开了',
  unauthorized: '这台手机被吊销了'
}

/** 找不到就返回一个游离节点 —— 写状态这种事不值得把整页搞白(见文件末尾那条注释)。 */
const el = (id: string): HTMLElement => document.getElementById(id) ?? document.createElement('div')

function render(): void {
  if (!loadAuth()) return renderPair()
  if (screen === 'home') return paint()
  renderHome()
}

function renderHome(): void {
  screen = 'home'
  // ⚠️ 这两个 render 都会把整棵 DOM 换掉,而摄像头是挂在**流**上的、不在 DOM 上 ——
  //    不先关掉的话它会在一个已经不存在的 <video> 后面继续开着(状态栏那颗绿灯一直亮)。
  //    「一个我以为已经关了的摄像头」是这个功能唯一可能真正伤到人的地方,所以两头都关一次。
  closeScan()
  app.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <!-- 三列:左边标题、**正中账号用量**、右边连接状态和项目切换器。
             ⚠️ 三个孩子各自**写死自己在第几列**(CSS 里的 grid-column)。不写的话,用量那颗
                一隐藏(取不到数、或这个账号没有套餐窗口),右边那组就会自动填到中间列去 ——
                表现是"项目切换器有时候在右上角、有时候跑到正中间",而且不报错。
                (这段注释刻意不用反引号:它在一个模板字符串里。) -->
        <div class="topbar__row">
          <div class="topbar__lead">
            <button class="topbar__back" id="back" hidden>←</button>
            <span class="topbar__title" id="title"></span>
          </div>
          <!-- 账号套餐用量。点开看全部窗口和重置时间。 -->
          <button class="topbar__usage" id="usage" hidden></button>
          <div class="topbar__trail">
            <span class="topbar__conn" id="conn"></span>
            <button class="topbar__proj" id="proj" hidden></button>
          </div>
        </div>
      </header>
      <!-- 品牌痕迹之一(共两处):顶栏下这道紫→金发丝。**她在干活时它会流光**
           (2026-08-05 用户:值班条那个胶囊太占地方,用条带来表达正在工作)。
           三屏共用这一条,所以判据是全局的"她在不在忙",不是"你看的这段在不在跑"。 -->
      <div class="brandline" id="brand"></div>

      <!-- 三屏常驻挂载,切 tab 只是 display —— 卸载重建会丢掉草稿里改到一半的字、
           丢掉展开的行,而"切走再切回来东西没了"是手机上最招人烦的一类。
           id 带 pane- 前缀:各视图内部还有自己的滚动区节点,同名会让
           document.getElementById 拿到外面这层(实测撞过一次)。 -->
      <div class="pane" id="pane-chat"></div>
      <div class="pane" id="pane-tasks"></div>
      <!-- ⚠️ 这一屏底下**刻意没有「解除这台手机的配对」**(2026-08-04 用户拍板去掉的)。
           它是不可逆的一下(令牌一清就得回电脑上重新生成配对码),而这里是手指最常划到的
           位置 —— 误触一次的代价远大于"少走两步"省下的那点事。解除/吊销一律在电脑上做
           (设置 → 手机 → 已配对的设备),那边本来就是这台设备的权威名单。 -->
      <div class="pane" id="pane-butler"><div id="butlerBody"></div></div>

      <!-- 停在那儿等你答的那张卡(权限 / 她问你一句)。
           ⚠️ **2026-08-09 从"盖住整屏的浮层"搬进壳里**(用户拍板):要答她那一句,人几乎总得
           先看看聊天记录 —— 而那张盖住整屏的卡恰恰把上文挡死了。现在它是 grid 的一行,
           贴在输入排上面:内容区(1fr)自己让出这么高,记录照样看得见、照样往上翻得动。
           空着时 display:none ⇒ 整行不占地方(同下面待发图那条)。
           另一半在 prompt-sheet.ts:卡**只在它自己那一段的详情页里**弹,别的屏上安静排队,
           而"哪一段在等你"由列表里那颗呼吸点说。
           (这段注释刻意不用反引号:它在一个模板字符串里。) -->
      <div class="sheetwrap" id="sheet"></div>

      <!-- 这一段用什么档位(模型 · 用心程度 · 编辑模式)。**只在某段对话的详情页里出现** ——
           列表上没有收件人,历史那段只读。
           ⚠️ 摆在输入排**正上方**而不是塞进对话流里:塞进去的话它会跟着时间线滚走,而
           "她一直在问我、我想让她放手做"恰恰是滚到最底下、手指刚要按发送的那一刻想到的事。
           空着时整行不占地方(同下面待发图那条)。 -->
      <button class="optbar" id="optbar" hidden></button>

      <!-- 待发的那几张图。**在输入排之上单独一行**(grid 里 hidden 时不占格)——
           塞进 .voice 里的话那一排就得从 row 改成 column,而它的 58px 定高、球和输入框
           等高这些事全挂在 row 上。空着的时候它整行消失,不欠任何人一个像素。 -->
      <div class="attachbar" id="attachbar" hidden></div>
      <div class="voice" id="voice"></div>

      <nav class="tabs">
        ${TABS.map(([id, label, ic]) => `<button class="tabs__btn" data-tab="${id}"><span>${ic}</span>${label}</button>`).join('')}
      </nav>
    </div>
    <div class="projmenu" id="projmenu" hidden></div>
    <!-- 「这句话开在哪个项目」——**按发送那一下**弹(只在会话列表页 + 顶栏停在「全部」时,
         见 openSendProj)。2026-08-10 起它是开一段新对话唯一会被问到的地方。
         ⚠️ **贴着底边、position:fixed**,和档位面板同一套:一来拇指就在那儿,二来它不是
            .pane 的子元素 —— 原来那张摊在列表里的单子被 flex 压成过 0 高
            (见 style.css 里 .sendproj 上面那段),浮层这条路结构上就碰不到那件事。
         (这段注释刻意不用反引号:它在一个模板字符串里。) -->
    <div class="sendproj" id="sendproj" hidden></div>
    <!-- 改档位那张面板。**贴着底边**(不像项目/用量那两张吊在顶栏下面):它是从输入排上面那颗
         胶囊点开的,而拇指就在那儿 —— 面板出现在手指旁边,不用把手挪到屏幕顶上去。 -->
    <div class="optsmenu" id="optsmenu" hidden></div>
    <!-- 用量详情:pill 上只放得下两格,这里把服务端发来的每个窗口都列上(含 per-model 的
         周窗口)+ 还有多久重置。 -->
    <div class="usagemenu" id="usagemenu" hidden></div>
    <!-- 点开的那张大图。**刻意在 .shell 外面**:右滑返回的监听挂在 shell 上(swipe.ts),
         放进去的话,在放大的图上横向拖就会把整屏推走 —— 而横向拖恰恰是放大之后唯一的
         平移手势。放外面,那两件事在结构上就碰不到。 -->
    <div id="lightbox"></div>
    <!-- 点开的那个文件(正文 / .html 的预览)。**同样刻意在 .shell 外面**,理由同上:
         看代码时横向拖是唯一的看法,放进 shell 里那一下会被右滑返回吃掉。 -->
    <div id="fileview"></div>
    <!-- 点开的那条待办(详情 / 改时间)。**同样在 .shell 外面**:那一屏里有日期控件和一排横向
         的状态 chip,横向手势归它们自己,不该被右滑返回吃掉(见 task-sheet.ts 文件头①)。 -->
    <div id="taskview"></div>`

  // 卡在等的那几段 → 列表上的呼吸点。**这条回调是那颗点唯一的数据源** —— 卡不再全局弹,
  // 少了它,一段在等你的对话在手机上就是彻底安静的。
  sheet = new PromptSheet(el('sheet'), () => conn, (runIds) => chatView?.setWaiting(runIds))
  // 三屏共用一个浮层,点击**委托在壳上**:对话那块每来一个 token 就重画一次 innerHTML,
  // 给每个 <img> 单独挂监听等于每秒钟挂上百次、还全是死的。
  lightbox = new Lightbox(el('lightbox'))
  lightbox.wire(document.querySelector('.shell') as HTMLElement)
  // 工具卡上那一行文件名 → 点开看正文/预览。同样委托在壳上(每来一个 token 就重画一次,
  // 逐行挂监听等于每秒挂上百次、还全是死的)。
  fileView = new FileView(el('fileview'), () => conn)
  fileView.wire(document.querySelector('.shell') as HTMLElement)
  chatView = new ChatView(el('pane-chat'), () => conn, (c) => {
    chrome.chat = c
    // 进了某一段 / 退回列表 —— 那张卡该不该露面跟着变(它只在自己那一段的详情页里弹)。
    syncSheet()
    // 进了某一段(自己点进去的、或者刚挑完项目开出来的)⇒ 那张「开在哪个项目」收起来:
    // 详情页里收件人已经是这一段了,单子还浮在上面就是一张点了会开新对话的纸。
    if (chatView?.openedId()) closeSendProj()
    if (tab === 'chat') paint()
  })
  // ⚠️ 这两屏原来还有第三个参数(往值班条里写「今天还有 N 件」/「刚翻完消息」)——
  //    值班条 2026-08-05 拆了,那两句也跟着没了(不是搬走了)。别再加回一条顶栏文字:
  //    数字在清单里本来就看得见,而顶栏那 34px 在 590px 的内容区里是实打实的。
  tasksView = new TasksView(el('pane-tasks'), () => conn, el('taskview'))
  butlerView = new ButlerView(el('butlerBody'), () => conn)
  wireVoice()

  const back = el('back')
  back.addEventListener('click', () => chatView?.back())
  // 右滑 = 返回。**判据直接问那颗键**(`hidden` 就是"没有上一层"),动作也走它的 click ——
  // 于是手势和按钮是同一条路,不会哪天一个能回、另一个不能。
  wireSwipeBack(
    document.querySelector('.shell') as HTMLElement,
    // 平移**当前那一屏**。⚠️ 别用 `.pane:not([style*="display: none"])` 去猜(第一版那样写的)
    //    —— 那是在字符串里找 CSS,`display:none`(没空格)就漏了。`tab` 才是真相。
    () => el(`pane-${tab}`),
    () => !back.hidden,
    () => back.click()
  )
  el('proj').addEventListener('click', toggleProjMenu)
  el('usage').addEventListener('click', toggleUsageMenu)
  el('optbar').addEventListener('click', toggleOptsMenu)
  for (const b of Array.from(document.querySelectorAll('[data-tab]'))) {
    b.addEventListener('click', () => selectTab((b as HTMLElement).dataset.tab as TabId))
  }
  // ⚠️ **在 selectTab 之前**把盘上那份旧清单摆上去 —— 这整件事存在的理由就是"第一帧就有
  //    东西"(用户 2026-10-09:「每次打开都要等,常白屏」)。晚一帧就等于没做。
  //    两个 `seed` 都会自己让路:已经有真数据就原样返回(见它们各自的注释)。
  seedFromSnapshot()
  selectTab(tab)
}

/**
 * 冷启动:把上次存在这台手机上的清单先画出来(**带「这是 N 分钟前的」横幅**)。
 *
 * 它不改变任何取数逻辑 —— 连上之后 `refreshActive()` 照旧整份重拉、横幅跟着下去。
 * 完整的取舍(为什么是 localStorage、为什么不存 `seq` 和聊天行)写在 snapshot.ts 文件头。
 */
function seedFromSnapshot(): void {
  const s = readSnapshot()
  if (!s) return
  // 两半各带着**自己**那个时间戳(见 snapshot.ts 的 `Stamped`)—— 一边刚拉过、另一边三天
  // 没看过是常事,拿同一个数去标两屏就会有一屏在说假话。
  if (s.chats) chatView?.seed(s.chats.rows, s.chats.at)
  if (s.tasks) tasksView?.seed(s.tasks.rows, s.tasks.at)
}

/**
 * 把此刻屏幕上这两份清单存下来,给下一次冷启动用。
 *
 * ⚠️ 这儿**拿不到"现在"**,也不该拿:时间戳是跟着数据从两个 getter 里一起出来的
 *    (见 snapshot.ts 的 `Stamped`)。于是"只刷了打开着的那段对话"的那一次落盘,
 *    不会把一小时前拉的会话列表重新说成是刚拿到的。
 */
function saveSnapshot(): void {
  const chats = chatView?.summaries() ?? undefined
  const tasks = tasksView?.snapshot() ?? undefined
  if (!chats && !tasks) return
  saveToDisk({ chats, tasks })
}

function selectTab(next: TabId): void {
  // 再点一下当前这个 tab = 回到那一屏的顶层(iOS 上的惯例)。少了它,进了某段对话之后
  // 再点「对话」是**什么都不发生** —— 而那一下正是人想"退出去"时最自然的动作。
  if (next === tab && next === 'chat' && chatView?.openedId()) {
    chatView.back()
    return
  }
  tab = next
  el('projmenu').hidden = true
  el('usagemenu').hidden = true
  el('optsmenu').hidden = true
  // 换屏 ⇒ 那句话的去处整个变了(待办/秘书屏上没有"开在哪个项目"这回事)。字仍留在框里。
  closeSendProj()
  for (const b of Array.from(document.querySelectorAll('[data-tab]'))) {
    b.classList.toggle('is-on', (b as HTMLElement).dataset.tab === next)
  }
  for (const [id] of TABS) el(`pane-${id}`).style.display = id === next ? '' : 'none'
  syncSheet()
  refreshActive()
  paint()
}

/**
 * 这块屏此刻在看**哪一段对话** —— 那张停泊的卡只在它自己那一段的详情页里弹(2026-08-09)。
 *
 * · 对话屏:打开的那一段;停在列表上时是 `null`(什么都不弹,列表靠呼吸点说话)。
 * · 秘书屏:`BUTLER_RUN_ID` —— **秘书屏本身就是那一段的详情页**,没有"列表/详情"两层。
 *   少了这一支,秘书问你一句在手机上就永远弹不出来(而她照旧停在那儿等)。
 * · 待办屏:没有对话可言 ⇒ null。
 */
function syncSheet(): void {
  sheet?.setVisible(tab === 'chat' ? (chatView?.openedId() ?? null) : tab === 'butler' ? BUTLER_RUN_ID : null)
}

// ── 点开推送通知,落到那张卡上 ────────────────────────────────────────────────────
//
// **这是那条推送的最后一跳,少了它整条链就是断的**:通知上写着「要你放行:安装依赖」,他点进去
// 却停在上次看的那一屏,而卡在队列里静静排着(上面 syncSheet 那条规矩 —— 卡只在它自己那段对话
// 的详情页里弹)。表现是"点了通知没反应",没有任何报错。
//
// 两条入口,都收敛到 {@link gotoCard}:
//   · **冷启动**(app 没开着)—— 去处写在 URL 的 `#card=` 里,SW 用 `openWindow` 带进来;
//   · **已经开着** —— SW 发一条消息进来(见 public/sw.js,那儿写了为什么不用 `navigate()`)。

/** 冷启动读到的去处。**存着等 `resumed`** —— 那一刻 WS 才通,`chat.open` 才问得动。 */
let pendingGoto: string | null = null

/**
 * 读一次 URL 里的去处,并**从地址栏抹掉**。
 *
 * 抹掉是必须的:不抹的话之后每一次手动刷新都会再跳一遍,而那时那张卡多半早答完了 ——
 * 于是"刷新一下"变成"莫名跳进某段旧对话"。做法照 `takePairingCode`(net.ts),连清理方式一样。
 */
function takeBootTargets(): { card: string | null; ack: string | null } {
  // ⚠️ **一次读完再抹**:抹的时候是整段 hash 一起清(`pathname + search`),分两次读的话
  //    先抹的那个会把后一个连带清掉。今天一条推送只会带其中一个,但这个坑不值得留着。
  const hash = location.hash
  const card = cardTarget(hash)
  const ack = eventAckTarget(hash)
  if (card || ack) history.replaceState(null, '', location.pathname + location.search)
  return { card, ack }
}

/**
 * 「这条推送我点了 ⇒ 这件事我回应了」—— 攒着,等连上再发(同 `pendingGoto` 的理由:
 * 冷启动这一刻还没有连接)。
 *
 * ⚠️ **发不出去就算了,不重试、不落 outbox**。ack 是一次"我看过了"的回执,过期即无意义;
 * 而真正的兜底是你回到电脑前会看到那条通知还亮着 —— 那比几小时后补发一次 ack 诚实得多。
 */
let pendingAck: string | null = null

async function flushAck(): Promise<void> {
  const key = pendingAck
  pendingAck = null
  if (!key || !conn) return
  try {
    await conn.ask('notify.ack', { id: key })
  } catch {
    /* 见上:ack 发不出去就算了 */
  }
}

/** 切到那一段(或秘书屏),然后让那张卡露出来。 */
async function gotoCard(id: string): Promise<void> {
  if (!chatView) return // 还停在配对屏:没有对话可开,忽略
  // 秘书屏没有"列表/详情"两层,它本身就是那一段的详情页(同 syncSheet 里那一支)。
  // 今天 `park()` 只被主对话的会话调用、所以走不到这儿 —— 但留着这一支,免得哪天秘书
  // 真的会停下来问一句时,通知点开是**静默无反应**。
  if (id === BUTLER_RUN_ID) {
    selectTab('butler')
    return
  }
  selectTab('chat')
  await chatView.openById(id)
  // ⚠️ `selectTab` 里那次 `syncSheet()` 跑在 `await` **之前** —— 那时 `openedId()` 还是旧的。
  //    少了这一句,卡片会一直等到下一次别的事情触发同步才冒出来。
  syncSheet()
  paint()
}

/**
 * 问一次"现在谁在跑",灌进全局电平。**每次连上都要**(冷启动、重连都算入场)。
 *
 * 取不到就当没人在跑:条带不流比"一直流着说假话"轻 —— 而下一条 busy 边沿会纠正它。
 */
async function seedBusy(): Promise<void> {
  try {
    if (busy.seed(await conn?.ask('runs.busy'))) paint()
  } catch {
    if (busy.reset()) paint()
  }
}

/**
 * 去要一份新的账号用量,变了才重画顶栏。
 *
 * ⚠️ **重画走 paint(),不是 render()** —— paint 只改顶栏那几处,录音期间被调到也安全
 *    (重建整页会把语音球和输入框里打到一半的字弄没,见文件头那条)。
 */
async function refreshUsage(): Promise<void> {
  if (await usage.refresh(conn)) paint()
}

/**
 * 定时那条路的心跳。**每分钟只是「看一眼该不该问」**,真正的间隔由 UsageBar 自己夹
 * (USAGE_POLL_MS);页面在后台时一次都不问 —— iOS 会把后台标签页冻住,醒来那一下
 * 由 visibilitychange 补,比在后台空转靠谱。
 */
const USAGE_TICK_MS = 60_000
setInterval(() => {
  if (document.visibilityState === 'visible' && usage.due(Date.now())) void refreshUsage()
}, USAGE_TICK_MS)
document.addEventListener('visibilitychange', () => {
  // 回到前台。**不看 due** —— 手机在兜里躺了两小时,屏幕上那个数就是两小时前的,
  // 而"你刚把它掏出来看"正是最该是真数的那一刻。
  if (document.visibilityState === 'visible') return void refreshUsage()
  // 切走了。**这是最后一次写盘的机会** —— iOS 会直接丢弃后台标签页,`pagehide`/`unload`
  // 在那条路上不保证跑得到,而 `hidden` 一定先发生一次。见 snapshot.ts。
  saveSnapshot()
})

/** 重拉当前这一屏。连上 / 重连 / 切 tab 都走它 —— 只此一条取数入口。 */
function refreshActive(): void {
  const done = tab === 'chat' ? chatView?.refresh() : tab === 'tasks' ? tasksView?.refresh() : butlerView?.refresh()
  // 取回来就落一份盘,给下一次冷启动。**取数失败那一路也走这儿**:那时屏幕上还是旧的,
  // 而 `saveSnapshot` 自己会认出来并跳过(两个 getter 在"画的是旧数据"时返回 null)。
  // ⚠️ 秘书那一屏不进快照:它的内容是按序号接缝拼起来的事件流(见 ButlerView 的 histSeq),
  //    存一半画出来会和补齐重叠 —— 而 `pushEvent` 不幂等。那一屏照旧等那趟往返。
  void done?.then(saveSnapshot)
}

/** 只改顶栏那几处,不动内容区 —— 录音中被调用也安全。 */
function paint(): void {
  const c = chrome[tab]
  el('title').textContent = c.title
  el('back').hidden = !c.back
  const p = el('proj')
  p.hidden = c.proj === null
  p.textContent = c.proj ? `${c.proj} ⌄` : ''

  // 账号用量。**取不到就整颗不画**(html() 给空串),而不是画一格 0% —— 一个假的余量
  // 比没有余量更糟,人会照着它安排今天还能干多少活。
  const u = el('usage')
  const html = usage.html()
  u.hidden = html === ''
  if (html !== '') {
    u.innerHTML = html
    u.setAttribute('aria-label', usage.label())
    u.classList.toggle('is-stale', usage.isStale())
  }
  // 面板开着的时候跟着换数(不然它会停在打开那一刻的快照上)。
  if (!el('usagemenu').hidden) el('usagemenu').innerHTML = usage.menu()

  // 她在干活 ⇒ 品牌条带流光。**三屏共用这一条**,所以判据是全局的(见 busy.ts);
  // class 到 keyframes 之间的接线由 e2e 量计算样式钉住 —— 少了那条,把 CSS 规则删掉
  // 单测照样全绿、界面照样长得对,只是**不动了**。
  el('brand').className = brandClass(busy.active())

  paintOpts()

  // 连着的时候不占地方,断了才说话。**状态仍然挂在 DOM 上**(data-conn)——
  // 一个"正常时什么都不显示"的界面必须留一条机器读得到的痕迹,否则出问题时
  // 连"它以为自己连上了没有"都查不了(e2e 也靠它,而不是靠某句文案)。
  el('conn').textContent = STATE_TEXT[connState]
  document.querySelector('.shell')?.setAttribute('data-conn', connState)
  paintVoice()
}

/**
 * 点开/收起用量详情。
 *
 * 打开的那一下**顺手去要一份新的** —— 你专门点开它,就是此刻要知道还剩多少;
 * 而定时那条路最长会隔 5 分钟。取回来之前先把手上这份画出来,不给转圈。
 */
function toggleUsageMenu(): void {
  const m = el('usagemenu')
  if (!m.hidden) {
    m.hidden = true
    return
  }
  el('projmenu').hidden = true
  el('optsmenu').hidden = true
  m.innerHTML = usage.menu()
  m.hidden = false
  void refreshUsage()
}

/**
 * 模型单子 —— **只为了把 id 显示成名字**(胶囊是同步画的,而问一次要一趟网络)。
 *
 * 开局是内置那份(`modelRows(null)`),第一次点开面板时换成电脑那边问出来的真单子。
 * 单子里没有的 id 会原样显示 id(见 `modelName`)—— 那时你至少知道自己开着什么。
 */
let optModels: ModelChoice[] = modelRows(null)

/** 输入排上面那颗档位胶囊。**只在某段对话的详情页里出现**(理由见 ChatView.options)。 */
function paintOpts(): void {
  const bar = el('optbar')
  const o = tab === 'chat' ? chatView?.options() ?? null : null
  bar.hidden = !o
  if (!o) {
    // 这一层不给改 ⇒ 面板也不能留在屏幕上(退回列表那一下就会走到这儿)。
    el('optsmenu').hidden = true
    return
  }
  bar.innerHTML = optsPillHtml(o, optModels)
  bar.setAttribute('aria-label', optsPillLabel(o, optModels))
  if (!el('optsmenu').hidden) paintOptsMenu()
}

function toggleOptsMenu(): void {
  const m = el('optsmenu')
  if (!m.hidden) {
    m.hidden = true
    return
  }
  if (!chatView?.options()) return
  el('projmenu').hidden = true
  el('usagemenu').hidden = true
  paintOptsMenu()
  m.hidden = false
  // 模型单子**在这一下才去问**(见 ChatView.models):先用手上那份画出来,回来了再换 ——
  // 打开面板时转个圈比晚半秒看到真名字烦人得多。
  void chatView.models().then((rows) => {
    optModels = rows
    if (!m.hidden) paintOptsMenu()
    paintOpts()
  })
}

function paintOptsMenu(): void {
  const m = el('optsmenu')
  const o = chatView?.options()
  if (!o) {
    m.hidden = true
    return
  }
  m.innerHTML = optsMenuHtml(o, optModels)
  for (const b of Array.from(m.querySelectorAll('[data-optmodel],[data-opteffort],[data-optmode]'))) {
    b.addEventListener('click', () => {
      const d = (b as HTMLElement).dataset
      // ⚠️ 模型那一行判的是 `!== undefined` 而不是真值:「不指定模型」那一行的 id 是**空串**,
      //    按真值判会把它错认成"没点模型",于是从别的模型切回默认永远不生效。
      if (d.optmodel !== undefined) applyOpts({ model: d.optmodel }, true)
      else if (d.opteffort) applyOpts({ effort: d.opteffort as ChatOptions['effort'] }, false)
      else if (d.optmode) applyOpts({ mode: d.optmode as ChatOptions['mode'] }, true)
    })
  }
}

/**
 * 改一档。
 *
 * `close` = 改完收起面板。**模型和模式收、用心程度不收**(和电脑端同一个取舍):那两样是
 * 一下就定的事,而单子挡着大半屏;用心程度常常要连着点几下比对,收起来就得重新点开。
 *
 * 屏上**先改后发**(乐观),失败由 `setOptions` 自己回滚并在时间线里说出来 —— 这儿只负责
 * 两次重画:当场一次(让胶囊立刻变),以及回应到了之后一次(把可能的回滚画出来)。
 */
function applyOpts(patch: Partial<ChatOptions>, close: boolean): void {
  const p = chatView?.setOptions(patch)
  if (close) el('optsmenu').hidden = true
  paintOpts()
  void p?.catch(() => undefined).then(() => paintOpts())
}

function toggleProjMenu(): void {
  const m = el('projmenu')
  if (!m.hidden) {
    m.hidden = true
    return
  }
  el('usagemenu').hidden = true
  el('optsmenu').hidden = true
  const items = chatView?.projectMenu() ?? []
  m.innerHTML = items
    .map(
      // `engine` 空串 = 就地那台引擎,不画徽标(见 chat-view 的 `engineOf`:每行都挂就成了噪音)。
      (i) => `<button data-proj="${esc(i.id)}" class="${i.on ? 'is-on' : ''}${i.sep ? ' is-sep' : ''}">
        <span class="projmenu__tick">${i.on ? '✓' : ''}</span>${esc(i.name)}${
          i.engine ? `<span class="projmenu__eng">${esc(i.engine)}</span>` : ''
        }<span class="projmenu__n">${i.n === null ? '? 段' : `${i.n} 段`}</span></button>`
    )
    .join('')
  m.hidden = false
  for (const b of Array.from(m.querySelectorAll('[data-proj]'))) {
    b.addEventListener('click', () => {
      m.hidden = true
      chatView?.pickProject((b as HTMLElement).dataset.proj!)
    })
  }
}

// ── 语音 ──────────────────────────────────────────────────────────────────
let phase: VoicePhase = 'idle'
let level = 0
let seconds = 0
/** 出错时那一句(和「重发」)。放在这一层是因为它要横跨 press/release 两次回调。 */
let voiceMsg = ''
let voiceRetry = false

function wireVoice(): void {
  // ⚠️ **这一排只建一次。** 之前是每次 paint() 都 `innerHTML = …` 重来一遍 ——
  //    输入框每重建一次就丢一次内容和光标,表现是"**根本打不进字**"(用户实测)。
  //    现在输入框和状态盒子都常驻,paintVoice 只切显隐、改文字。
  el('voice').innerHTML = `
    <button class="pick" id="pick" aria-label="加一张图">＋</button>
    <!-- 「明细」:记一件事**并且**进详情配时间。只在待办屏露面(paintMore),原来它在清单
         顶上那一排里 —— 那一排 2026-08-09 拆了,一屏两个「记一件事」的输入框谁都不知道
         该用哪个。
         摆在输入框**左边、和「＋」同一个槽位**(2026-08-09 用户拍板):这两颗键此消彼长
         (「＋」在待办屏藏起来,「明细」只在待办屏露面),同一个槽位意味着换屏时输入框的
         左缘不动 —— 摆在右边则是每换一次屏,球左边就多出/少掉一块。所以它复用 .pick
         那身圆形几何(样式表里只改了颜色),文字换成图标同理:一排里两颗键一个是符号一个
         是方块汉字,那不是一套东西。名字仍在 aria-label 上,读屏和 e2e 都还找得到它。
         (同下面那段:这里刻意不用反引号,它在一个模板字符串里。) -->
    <button class="pick voice__more" id="qmore" type="button" aria-label="明细" hidden disabled>${glyphMarkup('sliders')}</button>
    <!-- ⚠️ accept 写 image/* 而不是列一串后缀:iOS 拿它决定弹出的是「照片图库 / 拍照 /
         浏览」那张单子,列后缀会把「拍照」那一项弄没。HEIC 也从这儿进来 —— 归一成 JPEG
         是 attach.ts 里 canvas 那一步在办(服务端白名单不收 HEIC)。
         (这段注释刻意不用反引号:它在一个模板字符串里。) -->
    <input id="file" type="file" accept="image/*" multiple hidden />
    <!-- ⚠️ **textarea 不是 input**(2026-08-12 用户拍板):聚焦时这一格要摊成多行、占满键盘
         上面那片地方,好让人看清自己刚说出来/打出来的一长段(见 style.css 的 .shell.is-compose)。
         rows=1 + 样式里的定高让**没聚焦时**它仍然是原来那颗单行胶囊,一个像素都没动。
         value / placeholder / setSelectionRange 两种元素同名同义,所以下面的代码
         和几支手机探针都不用跟着改。
         (这段注释刻意不用反引号:它在一个模板字符串里。) -->
    <textarea class="voice__input" id="say" rows="1" enterkeyhint="send" hidden></textarea>
    <div class="voice__box" id="vbox" hidden></div>
    <!-- 语音球 / 发送键**同一颗**:多行态下按住说话没有意义(手已经在键盘上了),那一下该是
         「发出去」。第四个孩子是那支箭头,只在 .orb.is-send 时露面(前三个 <i> 是球里的光斑)。 -->
    <button class="orb" id="orb" aria-label="按住说话"><i></i><i></i><i></i><b class="orb__send" aria-hidden="true">↑</b></button>`

  el('say').addEventListener('keydown', (e) => {
    const ev = e as KeyboardEvent
    // ⚠️ **Enter 仍然是发送**,多行态也一样 —— 手机上一行字发一句是主路径,而几支探针
    //    (phone-newproj / phone-image-send / remote)按的就是这一记。要换行按 ⇧Enter
    //    (接了硬件键盘时才按得出来;纯触屏用手边那颗发送键,见 .orb.is-send)。
    if (ev.key === 'Enter' && !ev.shiftKey) {
      ev.preventDefault() // 不拦的话 textarea 会先插一个换行,发出去的那句尾巴上多一个 \n
      submit()
    }
  })

  // ── 多行态(聚焦即展开)────────────────────────────────────────────────────────
  // 判据就是**焦点**,不另存一份状态:说话时输入框整个让位给电平条(paintVoice 把它 hidden
  // 掉),而 hidden 的元素拿不住焦点 —— 于是"录音中不该是多行态"这件事白捡,不用写判断。
  //
  // 类挂在 `.shell` 上而不是 `.voice` 上:要让位的是**内容区**(那一格得从 1fr 压到 0),
  // 而那是壳的事。
  const shellEl = (): HTMLElement | null => document.querySelector('.shell')
  el('say').addEventListener('focus', () => {
    shellEl()?.classList.add('is-compose')
    paintVoice()
  })
  el('say').addEventListener('blur', () => {
    shellEl()?.classList.remove('is-compose')
    paintVoice()
  })
  // 有字没字决定「明细」按不按得动 —— 打字这条路在这儿,另外两条(语音落字、发出去清空)
  // 在 landText / submit 里各补一次。
  el('say').addEventListener('input', paintMore)
  el('qmore').addEventListener('click', () => {
    const say = el('say') as HTMLTextAreaElement
    const title = (say.value ?? '').trim()
    if (!title) return
    say.value = ''
    paintMore()
    void tasksView?.say(title, { open: true })
  })

  const file = el('file') as HTMLInputElement
  const pick = el('pick')
  // ⚠️ **这颗键不能只等 `click`**(2026-08-12 用户实测:多行态下点它「立即回到首页状态,
  //    并没有触发选择图片的对话框」)。那一下的时序是:
  //      pointerdown → 焦点从输入框跑掉 → blur → `is-compose` 掉 → 整排从"占满一屏"缩回
  //      58px,这颗键从右上角跳回左下角 → 手指底下已经不是它了 → `click` 按规范落在
  //      按下/抬起两个目标的**共同祖先**上,压根没到这颗键的 handler。
  //    两道防线,缺一条都还能复现:
  //     ① `pointerdown` 里 `preventDefault()` —— 焦点压根不跑,于是没有 blur、没有那次重排
  //        (和球那颗键同一个理由,见下面 orb 那段);
  //     ② `setPointerCapture` + 动作落在 `pointerup` —— 万一某个浏览器不认 ①(焦点还是跑了),
  //        捕获也保证这一记 up 仍然发给这颗键。**别把动作挪回 click**。
  //    动作不放 pointerdown:那样"按下即弹窗",而 up 之前应该还能反悔(同球那颗键)。
  //    `detail === 0` 那条是键盘/读屏的真实 click(合成的那次 detail ≥ 1)—— 用它区分,
  //    不用状态位:状态位在"up 之后那次 click 没来"时会僵在原地,把下一记键盘操作吃掉。
  pick.addEventListener('pointerdown', (e) => {
    e.preventDefault()
    pick.setPointerCapture((e as PointerEvent).pointerId)
  })
  pick.addEventListener('pointerup', () => file.click())
  pick.addEventListener('click', (e) => {
    if ((e as MouseEvent).detail === 0) file.click()
  })
  file.addEventListener('change', () => {
    attach.add(Array.from(file.files ?? []))
    // ⚠️ **一定要清空**:不清的话再选同一张图不会触发 change(值没变),表现是"第二次点
    //    什么都没发生"。
    file.value = ''
  })

  // 粘贴板里是张图 → 当成选了它(截图之后最自然的下一下就是长按粘贴)。
  //
  // ⚠️ **只在这一屏收得下图的时候才拦**(同「＋」那颗键的判据,见 canAttach)。待办屏
  //    粘一张图应该照旧什么都不发生 —— 而不是悄悄挂进一条它根本发不出去的待发队列。
  // ⚠️ `preventDefault` 只在**真抓到图**时调:剪贴板里有文字时 `pastedImages` 返回空,
  //    那一下必须原样放行(否则粘不进字,而人根本不会想到是"发图"那段代码干的)。
  el('say').addEventListener('paste', (e) => {
    if (!canAttach()) return
    const imgs = pastedImages((e as ClipboardEvent).clipboardData)
    if (imgs.length === 0) return
    e.preventDefault()
    attach.add(imgs)
  })

  const orb = el('orb')
  // 用 pointer 事件:一套代码同时管触摸和鼠标(e2e 里那台"手机"是鼠标点的)。
  //
  // ⚠️ 多行态下这颗键是**发送**,所以两个 handler 都要先问一句 composing()。
  //    `preventDefault()` 那一句在两种形态下都必需,而多行态里它还多担一件事:**不让这一下
  //    抢走输入框的焦点** —— 抢走了 blur 就先到,`is-compose` 当场掉,这颗键在 pointerup
  //    之前已经变回录音球(经典的"按发送反而开始录音")。
  orb.addEventListener('pointerdown', (e) => {
    e.preventDefault()
    if (composing()) return // 发送落在 pointerup 上 —— 和一颗普通按钮的直觉一致(按下可以反悔)
    voiceMsg = ''
    orb.setPointerCapture((e as PointerEvent).pointerId) // 手指滑出按钮也要收得到 up
    ptt?.press()
  })
  orb.addEventListener('pointerup', () => {
    if (composing()) return submit()
    ptt?.release()
  })
  // pointercancel 在多行态下**什么都不做**:那一下是系统把手势收走了(来电、下拉通知),
  // 不是人按完了 —— 拿它当"发送"就是凭空替他发一句出去。录音那边照旧要收口。
  orb.addEventListener('pointercancel', () => {
    if (composing()) return
    ptt?.release()
  })

  // 直连火山优先,失败回落到「传回电脑识别」。两条路的取舍写在 asr.ts 的文件头。
  const transcribe = makeTranscriber({
    creds: async () => {
      if (!conn) throw new Error('还没连上')
      return coerceCreds(await conn.ask('stt.creds'))
    },
    relay: (pcm) => {
      if (!conn) return Promise.reject(new Error('还没连上'))
      return conn.transcribe(pcm)
    }
  })

  ptt = pushToTalk({
    transcribe,
    phase: (p) => {
      phase = p
      paintVoice()
    },
    // ③ 识别出来的字**只进输入框,不自动发出去**(用户拍板)—— ASR 会错,而这条链路的
    //    下一步可能是让 agent 去改文件;先让你过一眼再按发送。
    text: (t) => landText(t),
    error: (msg, canRetry) => {
      voiceMsg = msg
      voiceRetry = canRetry
      paintVoice()
    },
    meter: (lv, sec) => {
      level = lv
      seconds = sec
      paintLevel()
    }
  })
}

/**
 * 待发的那几张图。**全局一份**,和输入框同一层 —— 它俩一起构成"这一下要发的东西"。
 *
 * ⚠️ 状态在这个对象里、DOM 只是投影:对话那块每来一个 token 就重画一次,而选好的图
 * 绝不能跟着没。
 */
const attach = new Attachments(() => paintAttach())

/**
 * 这一屏收得下图吗 —— 「＋」那颗键和粘贴那条路**共用这一个判据**。
 *
 * 待办屏收不下:`tasks.add` 只收一个标题,图过去没有收件人。摆一颗按了只会失望的键,
 * 比没有这颗键更差;而粘贴时悄悄挂进一条根本发不出去的待发队列,比那还差一档。
 */
function canAttach(): boolean {
  return tab !== 'tasks'
}

/** 输入排上方那条待发图。传中转圈、传失败点一下重来(其实是删掉重选)。 */
function paintAttach(): void {
  const bar = el('attachbar')
  const items = attach.list()
  bar.hidden = items.length === 0
  bar.innerHTML = items
    .map(
      (a) => `<span class="chip${a.state === 'failed' ? ' is-bad' : ''}${a.state === 'uploading' ? ' is-wait' : ''}">
        ${a.url ? `<img src="${a.url}" alt="">` : ''}
        ${a.state === 'failed' ? `<b title="${esc(a.error ?? '')}">×</b>` : ''}
        <button data-drop="${a.key}" aria-label="去掉这张">✕</button>
      </span>`
    )
    .join('')
  for (const b of Array.from(bar.querySelectorAll('[data-drop]'))) {
    b.addEventListener('click', () => attach.remove((b as HTMLElement).dataset.drop!))
  }
  // 有图但一张都没传完时,发送这件事得等 —— 占位符直说在等什么(见 paintVoice)。
  paintVoice()
}

/** 把输入框里的话(和选好的图)发出去。 */
function submit(): void {
  const say = el('say') as HTMLTextAreaElement
  const v = (say.value ?? '').trim()
  const ids = attach.ids()
  // ⚠️ **只有图、没有字也算数**(和电脑端一致)。「就这张图,你看」是最常见的一句话。
  if (!v && ids.length === 0) return
  // 还在传的时候不发:那几张会被悄悄漏掉(`ids()` 只给传完的)—— 而"我明明选了三张,
  // 发出去只有一张"是这条链路上最坏的失效。
  if (attach.busy()) return
  // ★ 会话列表页 + 顶栏停在「全部」⇒ 这一句是**开一段新的**,而开在哪还没定 —— 先问
  //   (2026-08-10 用户拍板:顶上那颗「＋ 新对话」拆了,开新对话统一走这条路)。
  //   ⚠️ **这时一个字都不清** —— 单子是可以取消的,而"取消了一下,刚打的那段话没了"
  //      比多按一次发送糟得多。清框改由挑完项目那一下做(见 openSendProj)。
  if (tab === 'chat' && chatView?.needsProjectPick()) return openSendProj(v, ids)
  clearCompose()
  if (tab === 'tasks') void tasksView?.say(v)
  else if (tab === 'butler') void butlerView?.say(v, ids)
  else void chatView?.say(v, ids)
}

/**
 * 此刻是多行态吗 —— 「录音球还是发送键」「输入框摊不摊开」都读这一个。
 *
 * 判据是 `.shell` 上那个类(焦点事件挂的),不是 `document.activeElement === say`:
 * 按发送那一下 `preventDefault` 掉了焦点转移,但 iOS 上某些时刻 activeElement 仍会短暂
 * 变成 body —— 拿它当判据就会在最关键的那一记上读错。类是我们自己写的,只有 focus/blur
 * 两个入口改它。
 */
function composing(): boolean {
  return document.querySelector('.shell')?.classList.contains('is-compose') ?? false
}

/** 话发出去了 ⇒ 框和待发图一起清。**发送的每条路都走这一个**,少清一样就是重复发送。 */
function clearCompose(): void {
  const say = el('say') as HTMLTextAreaElement
  say.value = ''
  // ⚠️ 发完就**收起多行态**(blur)。多行态摊满了整屏,留着的话她的回话就在你自己那块空白
  //    输入框底下 —— 而按发送之后最想看的恰恰是那个。代价是键盘也跟着收,再打下一句要多点
  //    一下;比"发出去看不见回话"划算。
  //    (不 blur 只摘类是行不通的:焦点还在框里,iOS 的键盘不收,而 is-compose 由 focus/blur
  //     两个入口管 —— 手动摘掉之后下一次 focus 事件压根不会再来,类就永远回不去了。)
  if (composing()) say.blur()
  paintMore() // 框空了 ⇒ 「明细」回到按不动(它会真的建出一条,而远程刻意没有删除)
  attach.clear()
}

/**
 * 收起那张单子。**连内容一起清掉**,不只是 `hidden`:留着的话 DOM 里还杵着几颗
 * `[data-sendproj]`,而"单子在不在"就有了两种读法(e2e 第一版正是照着数节点,于是在
 * 一张早就收起来的单子上翻了)。收起来 = 一颗都不剩。
 */
function closeSendProj(): void {
  const m = el('sendproj')
  m.hidden = true
  m.innerHTML = ''
}

/**
 * 「这句话开在哪个项目」—— 停在「全部」时按下发送弹的那张单子。
 *
 * 默认那一行打着勾、标着「默认」(= `orderedProjects()` 的第一个,也就是屏幕上第一组那个
 * 项目)—— 不想挑就点它,和以前那颗「＋ 新对话」一样是一下。
 *
 * ⚠️ 取消 = **什么都不发生**:字和待发图原封不动留在下面,再按一次发送单子照样出来。
 *    这也是这张单子敢在"人已经按了发送"之后才拦一道的前提。
 */
function openSendProj(text: string, imageIds: string[]): void {
  const m = el('sendproj')
  el('projmenu').hidden = true
  el('usagemenu').hidden = true
  el('optsmenu').hidden = true
  const picks = chatView?.projectPicks() ?? []
  m.innerHTML = `
    <div class="sendproj__hint">这句话开在哪个项目</div>
    ${picks
      .map(
        // 引擎徽标:这一句要派给谁 —— 「在 colima 那台 VM 里」和「在这台 mac 上」能碰到的
        // 文件不是同一批,而这张单子就是那个决定发生的地方。空串 = 就地那台,不画。
        (p) => `<button data-sendproj="${esc(p.id)}" class="${p.def ? 'is-on' : ''}">
          <span class="projmenu__tick">${p.def ? '✓' : ''}</span>${esc(p.name)}
          ${p.engine ? `<span class="projmenu__eng">${esc(p.engine)}</span>` : ''}
          ${p.def ? '<span class="sendproj__def">默认</span>' : ''}
        </button>`
      )
      .join('')}
    <button class="sendproj__cancel" data-sendcancel>取消</button>`
  m.hidden = false
  for (const b of Array.from(m.querySelectorAll('[data-sendproj]'))) {
    b.addEventListener('click', () => {
      m.hidden = true
      // ⚠️ 先清框再发:清在后面的话,发送那一趟的 await 期间框里还是那句话,而这一屏此刻
      //    正在跳去详情页 —— 再按一下就是同一句话发两遍。
      clearCompose()
      void chatView?.create(text, imageIds, (b as HTMLElement).dataset.sendproj!)
    })
  }
  m.querySelector('[data-sendcancel]')?.addEventListener('click', () => {
    m.hidden = true
  })
}

/**
 * 识别出来的字落到输入框里。
 *
 * **每一屏都有输入框**(列表页也有,见 paintVoice),所以这里只管往框里放字 ——
 * 不再"先替你开一段新对话"。那条老路会在你只是想说句话试试的时候留下一段空对话,
 * 而真正需要开新的那一下由 `chatView.say()` 在**发送时**做(它自己会新开并发出去)。
 * 于是"按住说话"在任何一屏都有确定的去处,而**发送始终是你按的那一下**。
 */
function landText(t: string): void {
  paintVoice()
  const say = el('say') as HTMLTextAreaElement
  if (typeof say.value !== 'string') return
  // 接在后面而不是覆盖 —— 说两句话是常事,第二句把第一句吃掉是最气人的。
  say.value = say.value ? `${say.value} ${t}` : t
  say.focus()
  say.setSelectionRange(say.value.length, say.value.length)
  paintMore() // 说出来的那句同样算"有字":待办屏上说完一句就该能按「明细」去配时间
}

/**
 * 语音那一排。**三种形态共用左边同一个 42px 的盒子**,所以整排高度是常数 ——
 * 状态文字曾经挂在球下面,那是 flex 列里的真实元素,一出现整排就抬高、输入框和球跟着跳。
 *
 * ⚠️ 这里**只切显隐和文字,绝不重建节点** —— 重建一次输入框就丢一次内容和光标。
 */
function paintVoice(): void {
  const say = el('say') as HTMLTextAreaElement
  const box = el('vbox')
  const orb = el('orb')
  const inList = tab === 'chat' && !chatView?.openedId()

  // 多行态 ⇒ 这颗键是**发送**(见 orb 那两个 handler)。名字也得跟着换:读屏和 e2e 都靠
  // aria-label 认它,只换个样子等于对读屏用户撒谎"按住说话"。
  const send = composing()
  orb.className = `orb ${send ? 'is-send' : phase === 'recording' ? 'is-listen' : phase === 'finalizing' ? 'is-busy' : ''}`
  orb.setAttribute('aria-label', send ? '发送' : '按住说话')
  // 「＋」在收不下图的那些屏上藏起来 —— 判据和粘贴那条**共用 canAttach**(同一条规矩
  // 只该有一处真值)。录音期间也收起来:那一排此刻是电平条,挤不下。
  el('pick').hidden = !canAttach() || phase !== 'idle'

  let boxHtml = ''
  if (phase === 'recording') {
    boxHtml = `<span class="voice__lvl" id="lvl">${Array.from({ length: 8 }, () => '<i></i>').join('')}</span><span class="voice__sec" id="sec">0s</span>`
  } else if (phase === 'finalizing') {
    boxHtml = '<span style="color:var(--accent)">识别中…</span>'
  } else if (voiceMsg) {
    boxHtml = `<span style="color:var(--bad);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(voiceMsg)}</span>${
      voiceRetry ? '<button id="vretry" style="border:0;background:none;color:var(--accent);flex:none">重发</button>' : ''
    }`
  }

  if (boxHtml) {
    if (box.innerHTML !== boxHtml) box.innerHTML = boxHtml
    box.hidden = false
    say.hidden = true
    box.querySelector('#vretry')?.addEventListener('click', () => {
      voiceMsg = ''
      ptt?.retry()
      paintVoice()
    })
  } else {
    box.hidden = true
    say.hidden = false
    // ⚠️ **列表页也有输入框**(2026-08-04 用户拍板)。原来那儿只有语音球,理由是"在列表上
    //    打字没有收件人" —— 但收件人其实是确定的:发出去就是新开一段(`chatView.say()`
    //    在没打开任何一段时会自己新开再发)。而"只能说话不能打字"在开会、在安静的地方
    //    就等于这一屏用不了。占位符直说会开在哪个项目里,所以那件事仍然没有悄悄发生。
    // 图还在传的时候**说出来**:按发送会被 `submit` 挡掉(漏发比等一下糟得多),
    // 而一个按了没反应的键必须解释自己。
    // ⚠️ 这一句**只在会话屏问 chatView**:待办/秘书屏上 `composeHint()` 照样会答
    //    "说点什么,开一段新的"(它只看有没有打开某一段,不看你停在哪一屏),不带这道门
    //    就会把那两屏的占位符也换成会话屏的说法。
    //    进了某一段之后它答空字符串 ⇒ 落回下面原来那几句;唯一的例外是**历史**那一段,
    //    那时它答"在这儿说话会另开一段新的" —— 只读横幅在对话末尾、翻两页就滚走了,
    //    而输入框是这一屏唯一永远在眼前的地方(2026-08-13 用户实测那条提示看不到)。
    const chatHint = tab === 'chat' ? (chatView?.composeHint() ?? '') : ''
    say.placeholder = attach.busy()
      ? '图还在传…'
      : chatHint
        ? chatHint
        : inList
          ? '说点什么,开一段新的'
          : tab === 'tasks'
            ? '记一件事'
            : tab === 'butler'
              ? '和 Selena 说'
              : '说点什么'
    // 待办屏上回车是"记下"而不是"发出去",键盘上那颗键跟着改口。
    say.setAttribute('enterkeyhint', tab === 'tasks' ? 'done' : 'send')
  }
  paintMore()
}

/**
 * 「明细」那颗键 —— 记一件事**并且**开详情去配计划/截止/标签/备注。
 *
 * · **只在待办屏露面**:它走的是 `tasks.add`,别的屏上这句话没有收件人(同 `canAttach`
 *   那条规矩 —— 一颗按了只会失望的键比没有这颗键更差)。
 * · 说话/出错时输入框整个让位给状态盒子,它跟着一起退场 —— 判据直接问输入框在不在,
 *   不另写一份 phase 的副本(两份迟早分叉)。
 * · **空着时按不动**:它会真的建出一条待办,而"不小心多出一条未命名任务、还得回电脑上删"
 *   比少一颗能按的键烦得多(远程刻意没有删除,见 shared/remote.ts)。
 */
function paintMore(): void {
  const say = el('say') as HTMLTextAreaElement
  const more = el('qmore') as HTMLButtonElement
  more.hidden = tab !== 'tasks' || say.hidden
  more.disabled = (say.value ?? '').trim() === ''
}

/** 每 ~85ms 一次:直接写 style,**不进任何重渲染路径**。 */
function paintLevel(): void {
  const lvl = document.getElementById('lvl')
  if (!lvl) return
  const bars = lvl.children
  for (let i = 0; i < bars.length; i++) {
    // 八根柱子各有相位,看着像波形而不是一条平线。
    const wobble = 0.55 + 0.45 * Math.sin(seconds * 7 + i * 1.1)
    ;(bars[i] as HTMLElement).style.height = `${Math.max(14, Math.min(100, level * 100 * wobble))}%`
  }
  const sec = document.getElementById('sec')
  if (sec) sec.textContent = `${seconds.toFixed(0)}s`
}

function renderPair(): void {
  // 已经在配对页了就**只更新那句提示** —— 重画会把手输框里刚打进去的字冲掉,而这一屏
  // 唯一的兜底路径就是手输那 20 个字符。
  if (screen === 'pair') return paintPairNotice()
  screen = 'pair'
  closeScan() // 同 renderHome:DOM 要被换掉了,摄像头得先关(见那儿的注释)
  app.innerHTML = `
    <main>
      <h1>配对</h1>
      <!-- 被吊销之后自动落到这一屏时,这里说出"为什么你突然在配对页" ——
           少了它,人看到的是一个凭空出现的配对页,只会以为 app 出毛病了。 -->
      <p class="sub" id="why" hidden></p>
      <p class="sub">在电脑上打开 设置 → 连接 → 手机,点「生成配对码」,然后按下面那颗
      「扫一下二维码」;扫不出来就把那 20 个字符输在这儿。</p>
      <!-- 扫码排最前:20 个纯随机大写字母数字在手机上输错一次就得从头来,手输是**兜底**
           而不是主路径。 -->
      <button id="scan" class="btn">扫一下二维码</button>
      <input id="code" class="input" placeholder="配对码" autocapitalize="characters"
             autocomplete="off" autocorrect="off" spellcheck="false" inputmode="text" />
      <button id="go" class="btn btn--ghost">用配对码配对</button>
      <div id="out" class="out"></div>
    </main>
    <!-- 取景框盖住整屏:扫码时手在动、眼睛在找码,任何"还看得见半个页面"的版式都只是干扰。 -->
    <div class="scan" id="scanwrap" hidden>
      <video class="scan__cam" id="cam" muted playsinline></video>
      <div class="scan__frame"></div>
      <p class="scan__hint" id="scanhint">把电脑上那张二维码放进框里</p>
      <button class="scan__close" id="scanx">取消</button>
    </div>`
  el('go').addEventListener('click', () => void doPair((el('code') as HTMLInputElement).value.trim()))
  el('scan').addEventListener('click', () => void openScan())
  el('scanx').addEventListener('click', () => closeScan())
  paintPairNotice()
}

/**
 * 配对页顶上那句「你为什么在这儿」。
 *
 * ⚠️ **刻意不自动打开取景框。** 摄像头一开就是状态栏那颗绿灯 + 一次权限弹窗,而被吊销这一下
 * 是电脑那边发起的、手机上完全没有预期 —— 在没人按过任何东西的时候点亮摄像头是这个功能里
 * 唯一可能真正让人不舒服的动作(`renderHome` 那条注释是同一个取舍)。而且此刻电脑上大概还
 * 没有新的配对码,取景框只会对着空气等。所以:自动回到这一屏、把「扫一下二维码」摆成主按钮,
 * 那一下留给人按。
 */
function paintPairNotice(): void {
  const why = el('why')
  const revoked = connState === 'unauthorized'
  why.hidden = !revoked
  why.innerHTML = revoked
    ? '<b style="color:var(--bad)">这台手机的授权已被吊销。</b>要继续用就在电脑上重新生成配对码(设置 → 连接 → 手机),扫一下就好。'
    : ''
}

/** 开着的那次扫码 —— 摄像头必须关得掉,所以它得有个能拿到的把手。 */
let scan: QrScan | null = null

async function openScan(): Promise<void> {
  if (scan) return
  el('scanwrap').hidden = false
  el('scanhint').textContent = '把电脑上那张二维码放进框里'
  try {
    scan = await startQrScan(el('cam') as HTMLVideoElement, (text) => {
      const r = readPairingQr(text, location.origin)
      if (!r.ok) {
        // 扫到了一张码、但不是能用的那张 —— **说清是哪一种**,然后继续扫
        // (直接关掉取景框等于让人重新按一遍,而他手里那张码可能只是没对准)。
        el('scanhint').textContent = r.error
        window.setTimeout(() => void restartScan(), 1200)
        return
      }
      closeScan()
      ;(el('code') as HTMLInputElement).value = r.code
      void doPair(r.code)
    })
  } catch (e) {
    // 开不了摄像头不是"扫码失败" —— 原因写在配对页上(那儿有手输那条兜底路),
    // 并且把取景框收掉,别留一块黑屏。
    el('scanwrap').hidden = true
    scan = null
    el('out').innerHTML = `<b style="color:var(--bad)">${esc((e as Error).message)}</b>`
  }
}

/** 扫到一张不对的码之后接着扫。 */
async function restartScan(): Promise<void> {
  if (el('scanwrap').hidden) return
  closeScan()
  await openScan()
}

function closeScan(): void {
  scan?.stop()
  scan = null
  el('scanwrap').hidden = true
}

async function doPair(code: string): Promise<void> {
  if (!code) return
  el('out').textContent = '正在配对…'
  const r = await pair(code, deviceLabel())
  if (!r.ok) {
    el('out').innerHTML = `<b style="color:var(--bad)">${esc(r.error)}</b>`
    return
  }
  screen = null
  start()
}

/**
 * 设备名:给电脑上那份列表看的,取个能认出来的。
 *
 * 带上系统大版本(`iPhone · iOS 18.5`)—— 只写型号的话,家里两台 iPhone 在电脑上就是
 * 两行一模一样的字,而那份列表上唯一的动作是「吊销」,分不清就没法按。
 *
 * ⚠️ 只取**大版本.小版本**,不取完整 UA:完整 UA 是指纹,而这里只需要一个能认人的词
 * (`RemoteDevice` 那条注释里的取舍,别在这儿反悔)。同一台手机重复配对时版本当然一样 ——
 * 那种情形靠电脑那边自动补的序号和配对时间去分(见 uniqueDeviceLabel)。
 */
function deviceLabel(): string {
  const ua = navigator.userAgent
  const ios = /(?:iPhone|CPU) OS (\d+)(?:_(\d+))?/.exec(ua)
  const android = /Android (\d+(?:\.\d+)?)/.exec(ua)
  const model = /iPad/.test(ua) ? 'iPad' : /iPhone/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' : '手机'
  if (ios) return `${model} · iOS ${ios[1]}${ios[2] ? `.${ios[2]}` : ''}`
  if (android) return `${model} ${android[1]}`
  return model
}

function start(): void {
  const auth = loadAuth()
  if (!auth) return render()
  conn?.close()
  conn = connect(auth, {
    state: (s) => {
      connState = s
      // 被吊销 = 这条连接不会再回来(net 那边已经清掉令牌、也不再重连)。**把把手放掉**:
      // 留着它,那三屏会继续拿它 ask,每次得到的都是一句「还没连上」—— 而真相是"要重新配对"。
      // 三个视图也一起丢掉:下一行的 render() 会把整棵 DOM 换成配对页,它们挂着的节点已经不在了。
      if (s === 'unauthorized') {
        // 这台手机已经被电脑那边吊销了 ⇒ 盘上那份清单里的待办标题和会话标题**也该跟着走**。
        // 留着的话,下一次打开配对页之后随便配上谁,`seedFromSnapshot` 都会把上一台电脑的
        // 东西摆出来(按 origin 存只挡得住"换了地址",挡不住"同一个地址换了主人")。
        clearSnapshot()
        conn?.close()
        conn = null
        chatView = null
        tasksView = null
        butlerView = null
        sheet = null
        lightbox = null
      }
      render()
      // ⚠️ **连上之后必须重拉一次当前这一屏。** 两个理由,都不是理论上的:
      //  ① `connect()` 的第一次 state 回调发生在 `conn = …` **赋值之前**(同步触发),
      //     那一刻 `this.conn()` 还是 null —— 冷启动那次取数拿到的是空清单,而且不报错。
      //  ② iOS 会**丢弃**后台标签页、也会挂起 socket。重连是一等路径,而重连回来时
      //     屏幕上那份数据已经旧了 —— 不重拉就是拿着几小时前的清单在办事。
      if (s === 'open') {
        refreshActive()
        void seedBusy() // busy 是边沿,而这是一次**中途入场** —— 见 busy.ts 的第②条
        // 秘书对话的历史。**不看当前在哪个 tab** —— 打底是一次网络往返,等你切到秘书屏
        // 再拉就是"切过去先看到空白、半秒后才长出内容"。切 tab 时不重拉(refreshActive
        // 不管这件事),所以这一次必须无条件做。理由的完整版在 ButlerView.hydrate。
        void butlerView?.hydrate()
        // 账号用量。**每次连上都要**(冷启动、重连都算入场):屏幕上那份是从 localStorage
        // 捞出来的上一次的数,可能是几小时前的。同样不看当前在哪个 tab —— 顶栏三屏共用。
        void refreshUsage()
      }
      // 断开/被吊销:**不知道她在不在忙,而不知道不能画成在忙**(那条会一直流着说假话)。
      else if (busy.reset()) paint()
    },
    event: (channel, payload, seq) => {
      if (channel === 'agent:permission-request') return sheet?.add(cardFromPermission(payload as Record<string, unknown>))
      if (channel === 'agent:question') return sheet?.add(cardFromQuestion(payload as Record<string, unknown>))
      // 谁先答谁算 —— 电脑上先答了(或这一轮被中断),这里当场撤掉。
      if (channel === 'agent:prompt-resolved') {
        const done = sheet?.resolve(String((payload as { requestId?: unknown })?.requestId ?? ''))
        // 批准的正是「方案确认」(ExitPlanMode)⇒ 那一段的档位刚从「先给方案」跳到
        // 「放手做」(App.tsx 的 decidePlan)。手机这颗档位胶囊不认广播,只在重新问一次
        // chat.open 时才会更新 —— 这儿正是知道"该问一次"的唯一时机,而且只问**你此刻
        // 正开着的那一段**(别的段不看,问了也是白费一次往返)。
        if (done?.isPlan && done.runId === chatView?.openedId()) void chatView.refresh()
        return
      }
      if (channel === 'tasks:event') {
        if (tab === 'tasks') void tasksView?.refresh()
        // 待办变了,秘书那一屏的「需要你关注」也可能跟着变(到期的那条被办掉了)。
        if (tab === 'butler') void butlerView?.refresh()
      }
      if (channel === 'butler:event' && tab === 'butler') void butlerView?.refresh()
      if (channel === 'agent:event') {
        const ev = payload as Record<string, unknown>
        // 「她在不在干活」**先记,而且不管这条属于谁** —— 秘书后台巡视也算在忙,而条带是
        // 全局的一条。`note()` 只在活跃状态真的翻转时返回 true(一轮几百条 delta 都会走到
        // 这儿,每条都重画顶栏是白烧电)。
        if (busy.note(ev)) {
          paint()
          // 一轮刚跑完 ⇒ 用量刚变过,而且变的量正是你刚花掉的那些。**只在转闲时问** ——
          // 开跑那一下问到的还是上一轮的数(这一轮一个 token 都还没结算)。
          if (!busy.active()) void refreshUsage()
        }
        // 事件流里跑着好几段对话(秘书那段的 runId 是固定的,主对话是 tabId)——
        // **按 runId 分,不看当前在哪个 tab**:切走再切回来时那几句还在。
        // 序号要往下传 —— 秘书屏拿它跟「历史打底到哪儿」对齐,不然补齐/打底重叠的那几条
        // 会被折两遍(`pushEvent` 不幂等)。见 ButlerView 的 histSeq。
        if (ev?.runId === BUTLER_RUN_ID) butlerView?.onEvent(ev, seq)
        // ⚠️ **序号一定要往下传**(和上面秘书那条同一个理由,而这半边一直漏着):`chat.open`
        //    的回包已经把广播补到某个序号为止,不带序号的话那一段里的事件会被折第二遍 ——
        //    用户 2026-08-19 截图里同一句问话的两条紫气泡。见 ChatView 的 `histSeq`。
        // ⚠️ 收件人判据是 `wants()` 而不是 `openedId()`:**正在打开的那一段也要收**,
        //    否则那一趟往返里她说的话谁都不要(ChatView 的 `openingId`)。
        else if (ev?.runId && chatView?.wants(String(ev.runId))) chatView.onEvent(ev, seq)
      }
    },
    // 补齐结束。**这个回调现在只负责重拉快照类数据** —— `gap` / `count` 两个字段一个都不用了,
    // 但它们留在协议里当诊断的地面真相(见 net.ts)。两次删除各有理由,都别再加回来:
    //
    // ⚠️ ① 曾经有一句「补上了断线期间的 N 条」,拿的是 `count`。**那个数对人没有可解释性,
    //      而且落错了地方**:它数的是白名单六个频道的**广播帧**(`agent:event` 每个
    //      tool start/delta/end 各算一帧),断一分钟就能报出七十几;而这个回调不看归属、
    //      一律写进秘书那一屏,于是"全是主对话的帧"也会在秘书页显示成「73 条」,
    //      读起来像秘书有 73 条新消息。
    // ⚠️ ② 曾经有一句「断开的这段时间里有内容没能补上,完整的在电脑上。」,判据是 `gap`。
    //      那句话当时是诚实的(环够不到游标,确实没别的地方能取),**但现在不是了**:
    //      秘书对话有了权威日志(main/butler-log.ts),而每次连上/重连都会走
    //      `butlerView.hydrate()` 把整段重新打底 —— 那一段是真的取回来了。留着那句话
    //      就成了"明明能取却说取不到"。主对话那半边不受影响:它的 `gap` 由 `chat.open`
    //      自己带回来、画在那一屏的横幅上(chat-view 里那条 `o.gap`),从来不走这儿。
    resumed: () => {
      // ⚠️ 这儿原来还有一句 `refreshActive()`(「快照类的数据不走 ring,重连后重拉一次」)。
      //    **它是上面那次的第二份**:`net.ts` 里 `setState('open')` 和 `on.resumed?.()` 是紧挨着
      //    调的,而 `'open'` 这个状态**只在** resumed 那一支里出现 —— 所以两处一定同时触发,
      //    每次重连都发两趟 `chat.open`。两趟并发跑的时候第一趟的 `finally` 会把第二趟的
      //    `duringOpen` 缓冲置空(chat-view 那处),此后就只能靠 WS 的有序性侥幸不出错。
      //    重拉这件事留在 `state === 'open'` 那一处(理由写在那儿),这儿只留通知落地。
      // 从推送通知冷启动进来的:**到这一刻才有连接**,`chat.open` 才问得动。
      // 取出来就清掉 —— `resumed` 每次重连都会来,只有第一次算"这次是从通知进来的"。
      const go = pendingGoto
      pendingGoto = null
      if (go) void gotoCard(go)
      // 同上:到这一刻才有连接。点推送 = 我回应了这件事 ⇒ 电脑那边四个出口一起跟上。
      void flushAck()
    },
    /**
     * 断线时攒下的那几句刚倒出去(见 outbox.ts)。
     *
     * **只报没发出去的那几条**,发出去的不报 —— 它们的广播马上就回来画出真气泡/刷新清单,
     * 那比一句「补发了 2 条」强得多(同上面 ⚠️① 那条教训:一个对人不可解释的计数)。
     *
     * ⚠️ 每一条都回到**它自己那一屏**去说,而不是在当前这一屏统一报一句 —— 那正是 ⚠️① 记着
     *    的那次:一个不分归属的数字落在一块屏上,读起来就是假话。`chat.send` 还要带上它的
     *    `id`,那句话才落得回原来那段对话。
     */
    flushed: ({ dropped }) => {
      for (const d of dropped) {
        const a = (d.arg ?? {}) as { id?: unknown; text?: unknown; title?: unknown }
        if (d.op === 'butler.send') butlerView?.note(`这句没发出去 —— ${d.why === 'stale' ? '断得太久了' : '电脑那边没收'}:「${String(a.text ?? '')}」`)
        else if (d.op === 'tasks.add') tasksView?.notSent(String(a.title ?? ''), d.why)
        else if (d.op === 'chat.send') chatView?.notSent(String(a.id ?? ''), String(a.text ?? ''), d.why)
      }
    }
  })
  render()
}

// 兜底:文档永远不该滚(壳是 fixed 的)。iOS 给输入框让位时会去滚布局视口、收起键盘后
// 不一定滚回来 —— 那时整屏上移、底下露白、触摸坐标还跟着错位。理由全在 viewport.ts。
// URL 带 `#dbg` 时还会挂一块真机读数(壳短一截这类毛病只在真机 standalone 里出现)。
guardViewport()

// 从二维码进来的:URL 里带着一次性配对码,直接兑换。
// ⚠️ **必须先 renderPair() 再 doPair()** —— doPair 会往 `#out` 写状态,而扫码进来这条路
// 之前一次都没渲染过,那个节点还不存在,整页会因为 null.textContent 白掉(e2e 抓到的)。
// 点了推送通知、而 app **已经开着**:SW 把去处直接递进来(见 public/sw.js 的 notificationclick,
// 那儿写了为什么发消息而不是整页 navigate)。挂在这儿而不是 `start()` 里 —— 监听器只该挂一次,
// 而 `start()` 会因为重新登录再跑。
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    // ⚠️ 这条消息来自 SW,但形状仍然当**不可信**处理:它可能是旧版本的 SW 发的
    //    (SW 的生命周期和页面是分开的,升级期间两个版本会共存一会儿)。
    const d = e.data as { selena?: unknown; url?: unknown } | null
    if (!d || d.selena !== 'goto' || typeof d.url !== 'string') return
    const id = cardTarget(d.url)
    if (id) void gotoCard(id)
    // app 已经开着时点的那条推送:连接现成的,直接发,不必走 pendingAck 那条冷启动路。
    const key = eventAckTarget(d.url)
    if (key) {
      pendingAck = key
      void flushAck()
    }
  })
}

// ⚠️ **必须在 `takePairingCode()` 之前读** —— 它清 hash 时是整段清掉
// (`location.pathname + location.search`),晚一步这个去处就没了。
const boot = takeBootTargets()

const code = takePairingCode()
if (code) {
  renderPair()
  ;(el('code') as HTMLInputElement).value = code
  void doPair(code)
} else if (loadAuth()) {
  // 存着等 `resumed`(那时才连上)。**没登录就丢掉**:没有连接,这两样都什么都做不了。
  pendingGoto = boot.card
  pendingAck = boot.ack
  start()
} else render()
