// ─────────────────────────────────────────────────────────────────────────────
// 预览 iframe 里那座桥 —— 协议 + 那段要注进去的脚本。**主进程和渲染层共用这一份**。
// ─────────────────────────────────────────────────────────────────────────────
//
// 干什么用的:html 预览那个 iframe 是 `sandbox="allow-scripts"`(不给 allow-same-origin)的
// **不透明源** —— 父窗口读不到它内部的任何东西(锚点、scrollTop 都不行),于是跳转环在
// html 上只到「哪一份 html」这个粒度(jump-sites.ts 那段「html 预览」)。
// 这座桥把那一格补上。注进去的脚本只做**它自己愿意说的那几句**:往上报「我此刻在哪一节 /
// 滚到哪儿」、「有人点了指向别处的链接」、「有人在我身上滚了一下滚轮」({@link BridgeWheel}),
// 以及收到父窗口的 goto / find 之后在自己这边照办。
//
// ★ **不是把沙箱墙拆了。** 那道墙是 `allow-same-origin`(给了它,预览页面就能 fetch 工作区里
//   别的文件再发出去),这座桥一个字都没碰它:仍然是不透明源,通信全走 `postMessage`
//   ——「跨源窗口之间唯一被允许的那条缝」。换句话说,能力只加了「它自己愿意告诉我们的
//   那两个数」,没有加「我们能读它」。
//
// ── 三条不许动的 ─────────────────────────────────────────────────────────────
//  ① **这段脚本必须全 ASCII。** 注入是在**字节**上做的拼接(main/preview-bridge.ts),而被
//     预览的文件可能是 GB18030 / Shift-JIS 的老稿子 —— 把字节 decode 成字符串再 encode 回去
//     就是整页乱码。全 ASCII 的插入片段在任何 ASCII 兼容编码里都是同一串字节,所以注释里
//     不许出现中文(想解释就写在这个文件的注释里,像现在这样)。
//  ② **不许出现 `</script`**(会当场把注入的那个 script 块截断)。`<` 本身在 text/html 的
//     script 里是安全的,所以 `i<n` 这种写法没问题。
//  ③ 只注 `text/html`,**不注 xhtml**:xhtml 走 XML 解析,script 里的 `<` 要 CDATA 包起来才
//     合法。少一个分支比多一条会静默白屏的路强。
//
// ── 消息形状 ─────────────────────────────────────────────────────────────────
// 两个方向都带 `k`(那把钥匙)—— 预览页面自己也可能往父窗口 postMessage(稿子里常有),
// 少了这个标记两边的消息会互相当成自己的。父窗口那侧还要额外校验 `event.source ===
// iframe.contentWindow`:不透明源的 `event.origin` 是字符串 `"null"`,**它谁都能是**,
// 所以 origin 在这条链路上不是判据,source 才是。

/** 消息里那把钥匙。改它等于换协议:主进程注进去的脚本和渲染层得一起换(同一份常量,所以一起换)。 */
export const PREVIEW_BRIDGE_KEY = '__selena_preview_bridge__'

/** iframe → 父窗口:「我此刻在哪儿」。 */
export interface BridgePos {
  k: typeof PREVIEW_BRIDGE_KEY
  t: 'pos'
  /** `location.pathname` —— **父窗口靠它认出 iframe 内部换了文件**,见下面那条 ⚠️。 */
  path: string
  /** 当前锚点(不带 `#`;没有就是空串)。 */
  hash: string
  /** 那份文档滚到哪儿了(见脚本里的 `scroller()`:文档自己在滚,或者页面内部那个滚动容器)。 */
  top: number
  /**
   * 这一下**是人点出来的**吗(1 秒内有过 click / keydown)。
   *
   * 为什么要这一位:有些稿子做 scrollspy —— 滚一下就改一次 `location.hash`。少了这一位,
   * 光是滚动就会往跳转环里压一串位置(环上限 16,几下就被冲干净了)。而「回到刚才那儿」
   * 要记的是**人主动跳走**的那一下。
   */
  nav: boolean
}

/**
 * iframe → 父窗口:「**人点了一条指向另一份文件的链接**,这一跳交给你」。
 *
 * 为什么要拦(2026-09-09,用户报的第 1、3 条):不拦的话 iframe 自己就跳过去了,而外面那层
 * 外壳的 `data-doc-path`、头部的地址、跳转环记的位置**全停在原来那份文件上** —— 表现是
 * 「地址栏还写着 index.html」和「退回 index 之后再前进,进不去刚才那张架构图」。
 *
 * 为什么是**拦下来交给父窗口**,而不是让它跳完再去追:追的话这一页要加载**两遍**
 * (iframe 自己跳一次,父窗口按正常打开流程再来一次),而第二遍就是一次 iframe 重挂 ——
 * 那正好是「预览白闪一下」的那个窗口(见 renderer/editor/preview-paper.ts 的实测)。
 * 拦下来则只加载一次,而且走的是和 md 正文里点文件链接**完全同一条**打开路径,于是地址、
 * 文件树选中、源码/刷新/对比改动、跳转环这些一次全对上。
 */
export interface BridgeOpen {
  k: typeof PREVIEW_BRIDGE_KEY
  t: 'open'
  /** 那条链接**解析之后**的整条地址(`a.href`)—— 父侧接不了时原样退回来,见 {@link BridgeNav}。 */
  url: string
  /** 那条链接**解析之后**的绝对路径(浏览器自己解析的 `a.pathname`,转义过、没解码)。 */
  path: string
  /** `#` 后面那截(没有就是空串)—— 打开之后落到哪一节,由父侧带进跳转环。 */
  hash: string
}

/**
 * 父窗口 → iframe:「**这一跳我接不了,你自己去**」。
 *
 * 为什么非有这一条:上面那个 `open` 是**先 preventDefault 再问**的 —— 父侧推不出项目相对路径
 * 时(预览的是项目外的单个文件、链接指到项目根之外),没有这条退路那条链接就变成了死的,
 * 而在这套拦截之前它是能跳的。**不许为了接住一类跳转把另一类弄坏。**
 *
 * ★ 这里没有多给任何能力:`url` 是 iframe 自己刚刚报上来的那一条,而且它本来正要跳过去 ——
 *   父侧只是说了一句"我不接手"。(父侧不会凭空造一条 `nav`,只在收到 `open` 之后原样退回。)
 */
export interface BridgeNav {
  k: typeof PREVIEW_BRIDGE_KEY
  t: 'nav'
  url: string
}

/**
 * iframe → 父窗口:「有人在我身上滚了一下滚轮」—— 横扫(⌥, / ⌥. 那两步)的原料。
 *
 * ── 为什么非走桥不可(2026-10-04,用户报的「json 和 html 里前进后退无效」的后一半)────
 * 横扫是从**水平 wheel 流**里认出来的(整段在 renderer/swipe-wheel.ts 文件头),而识别器挂在
 * 渲染层那层 `.editor__htmlzoom` 上 —— 可指针底下是这枚 iframe,**事件在它自己的文档里起、
 * 在它自己的文档里灭**,跨文档不冒泡。父窗口那条监听器于是一条都收不到:在 html 预览上左右
 * 扫,什么都不会发生。和 md 预览(那是渲染层自己的 DOM,事件一路冒上来)的差别就在这儿。
 *
 * ── 为什么只报原始增量,不在这边认 ───────────────────────────────────────────
 * 识别那套阈值(90px / 180ms / 重新上膛的 ⓐⓑⓒ)只有一份,在 swipe-wheel.ts 里由单测钉着。
 * 在墙那边重写一份的话,同一记横扫在 md 上和在 html 上"要划多长"会分叉 —— 那正是 ⌘F 那半截
 * 不得不重写时反复叮嘱"语义要逐字对齐"的那个坑,这里能不重写就不重写。
 * ⚠️ **不带时间戳**:iframe 有自己的 time origin,`e.timeStamp` 和父窗口的 `performance.now()`
 *    不是同一个时钟域 —— 混进去重闸(`SWIPE_DEDUP_MS`)里就是一串对不上的数。父侧收到时自己
 *    打一个 `performance.now()`(postMessage 跨进程 —— 这枚 iframe 是 OOPIF —— 但延迟是
 *    毫秒级,远小于 180ms 那道闸)。
 *
 * ★ 能力没多给:报的是两个增量和两个布尔,仍旧一个字的页面内容都读不到。
 */
export interface BridgeWheel {
  k: typeof PREVIEW_BRIDGE_KEY
  t: 'wheel'
  dx: number
  dy: number
  /** 指针底下那条滚动链上**还能往左滚**吗 —— 识别器第 ③ 道闸(到边了才算横扫)。 */
  l: boolean
  /** 同上,还能往右滚吗。 */
  r: boolean
}

/**
 * iframe → 父窗口:「有人在我这儿按了 Esc」(2026-11-20,文档全屏阅读)。
 *
 * 全屏阅读靠 Esc 退出(renderer/editor/doc-fullscreen.tsx),而焦点落在 iframe 里时那一下
 * keydown 在它自己的文档里起、在它自己的文档里灭,父窗口的取消链收不到。
 *
 * · 监听器**不带捕获**、先看 `defaultPrevented`:页面自己拿 Esc 关弹层并且 preventDefault 了,
 *   就是它的,不往外报(同 click 那条的分寸)。没 preventDefault 的页面会两边都响 —— 收了
 *   自己的弹层,同时退出全屏;这是桥能看到的全部信息,没法更准。
 * · 父侧**只在全屏开着时**理它,不进取消链:平时 Esc 在 iframe 里一直是什么都不发生的,
 *   接进 `fireCancel` 会让它突然能掐掉正在跑的那一轮(RUNNING 档)。
 *
 * ★ 能力没多给:一个没有任何字段的信号。
 */
export interface BridgeEsc {
  k: typeof PREVIEW_BRIDGE_KEY
  t: 'esc'
}

/**
 * iframe → 父窗口:「我这张纸是什么颜色」(2026-12-04,文档全屏阅读)。
 *
 * 用户原话:「html 预览时,顶部的条也是主题色,我也希望与 html 颜色一致」。全屏阅读时整个窗口
 * 就是这份文档,顶上那条工具条该接着页面的底色,而不是顶着一条皮肤色。不透明源 ⇒ 父窗口读不到
 * iframe 里的样式,只能由它自己报。
 *
 * · `bg` = 画布底色的来源:先 `<html>`、再 `<body>`(CSS 的背景传播就是这个顺序 —— html 没设
 *   背景时 body 的背景才传给画布)。两个都透明就是空串,画布用的是 UA 默认色,由父侧按 `fg`
 *   的明暗推(见 renderer/editor/html-doc-bridge.ts 的 `docLookFrom`)。
 * · `fg` = `<body>` 的计算字色。页面没写 color 时它就是 UA 的 CanvasText,和默认画布同一极性 ——
 *   这正是"bg 为空时推画布"那一步能成立的依据。
 * · 什么时候报:DOMContentLoaded / load,以及 `<html>`、`<body>` 上的属性变了(页面自己的主题开关
 *   几乎都是改这两个节点的 class / data-theme)、系统深浅变了。值没变不报。
 *
 * ★ 能力没多给:两个颜色值,仍然一个字的页面内容都读不到。
 */
export interface BridgeLook {
  k: typeof PREVIEW_BRIDGE_KEY
  t: 'look'
  bg: string
  fg: string
}

/** 父窗口 → iframe:「滚到这儿去」。锚点优先,`top` 是锚点不在了的兜底。 */
export interface BridgeGoto {
  k: typeof PREVIEW_BRIDGE_KEY
  t: 'goto'
  hash: string
  top: number | null
}

/**
 * 父窗口 → iframe:「在你这份文档里找 `q`,停在第 `i` 个命中上」。
 *
 * ── 为什么 ⌘F 这条要走桥,而不是 `webContents.findInPage` ────────────────────
 * 那个 API 是**给 WebContentsView 那块原生预览用的**(App 里 find==='preview' 那一支),
 * 它认的是一个 webContents。而这里是渲染层自己 DOM 里的一枚 `<iframe>` —— 它没有独立的
 * webContents,Electron 侧根本没有把手能指着它说"在这块里找"。
 *
 * ── 为什么不是父窗口自己去搜 ────────────────────────────────────────────────
 * 不透明源:父窗口读不到 `iframe.contentDocument`(整段在文件头)。所以"找"这件事只能在
 * 里面做,外面只拿得到它**愿意报上来的一个数**({@link BridgeFound})。
 *
 * ★ 这里同样没有多给任何能力:iframe 报上来的是「有几个命中、我停在第几个」两个整数,
 *   **不是页面内容**。父窗口仍然一个字都读不到。
 *
 * ⚠️ `i` 允许越界(**0 起**),环形取模在 iframe 那侧做 —— 和 `runChatFind(scope,q,index)`
 *    逐字同一套语义。查找栏那头不许自己记游标(见 find-bar.ts 的 FindDriver)。
 */
export interface BridgeFind {
  k: typeof PREVIEW_BRIDGE_KEY
  t: 'find'
  q: string
  i: number
}

/** 父窗口 → iframe:「收工」—— 把两层高亮摘掉。幂等。 */
export interface BridgeFindStop {
  k: typeof PREVIEW_BRIDGE_KEY
  t: 'findstop'
}

/**
 * iframe → 父窗口:查找的战果 —— 查找栏上那个 `3/17`。
 *
 * 只有两个整数,语义和 `FindTally` 逐字对齐(`at` **从 1 数**,没命中是 0)。
 */
export interface BridgeFound {
  k: typeof PREVIEW_BRIDGE_KEY
  t: 'found'
  total: number
  /** 停在第几个,从 1 数;没命中 0。 */
  at: number
}

/**
 * 要注进 `<head>` 的那段脚本(不含 `<script>` 壳,壳在 main/preview-bridge.ts 上)。
 *
 * ⚠️ 动它之前先读这个文件头上那三条(全 ASCII / 不许有 `</script` / 只注 html)。
 *
 * 几个不显然的地方:
 *  · `scroller()` 取「最能滚的那一个元素」而不是死认 documentElement:稿子里
 *    `body{overflow:hidden}` + 内层一个 `overflow:auto` 的容器是常见写法,那种页面上
 *    `pageYOffset` 恒为 0。上报和 goto **走的是同一个函数**,所以两边认的是同一个容器
 *    (同 jump-sites.ts 的 `scrollerIn`:同一档"再深就开始猜了"的分寸)。
 *  · scroll 那个监听器带 `true`(捕获):scroll 事件不冒泡,内层容器滚动只有在捕获阶段
 *    才在 window 上看得见。
 *  · 上报是 120ms 的节流 —— 滚动停下来才发一条,不是每帧一条。
 *  · `e.source !== parent` 就丢:别的 iframe / 页面自己的脚本都可能往这里 postMessage。
 *  · 那个 click 监听器**不带捕获**(冒泡阶段),而且先看 `defaultPrevented`:页面自己想接管
 *    这一下(SPA 路由、弹层里的假链接)的时候,它已经接管完了 —— 我们只捡没人要的那些。
 *    捕获阶段会抢在页面前面,那是在替人家做决定。
 *  · 只拦**平地左键**:带 ⌘/Ctrl/Shift/Alt 的、`target` 指了具名窗口的、带 `download` 的、
 *    换了 scheme 的(http 外链在我们这条 CSP 下压根不让 iframe 导航)一律不碰。
 *    `target="_blank"` 指向同项目的文件**照拦**(2026-12-16):和普通链接一样走 `open`、在
 *    预览里原地换过去(⌥, 回得来)。不拦的话它会被主进程当弹窗开成一扇没有 Selena 外壳的
 *    子窗(iframe 现在带 allow-popups,规则见 main/web-surfaces.ts)。没拦下的那些
 *    (具名 target、外链、带修饰键的)照旧交给主进程的路由表。
 *    同一份文件里的 `#` 锚点也不碰 —— 那条由浏览器自己滚,再由 hashchange 报上来。
 *
 * ── ⌘F 那半截(`flat` / `hitsOf` / `doFind`,2026-09-15)────────────────────────
 * 这是 `find-chat.ts` + `isearch.ts` 那套内核**在墙那边的一份重写**,不是可以复用的东西
 * (那两个文件在渲染层的模块图里,而这段是拼进别人家 `<head>` 的一串字节 —— 没有 import)。
 * 重写就意味着**语义要逐字对齐**,不然同一记 ⌘F 在 md 上和在 html 上数出来的数不一样:
 *  · smart case —— 查询串全小写时不分大小写,带了大写就精确匹配(`foldx`,同 isearch 的 `fold`);
 *  · 命中**不重叠** —— 步进是 `i+n.length` 而不是 `i+1`(在 `aaaa` 里搜 `aa` 是 2 个);
 *  · `i` 环形取模、`at` 从 1 数(同 runChatFind);
 *  · 一次最多画 400 段高亮、窗口跟着当前命中走,而 `total` 是真实总数(同 HL_CAP)。
 *
 * 几个只在这一侧才有的判断:
 *  · **跳过藏起来的子树**(display:none / visibility:hidden / script / style / textarea)。
 *    对话那边的 `flatten` 不做这件事(它扫的是 React 画出来的时间线,没有隐藏分支),而稿子里
 *    "收起来的侧栏 / 没选中的那一页 tab"是常态 —— 不跳的话 `3/17` 里有一多半滚过去什么都
 *    没有。用 TreeWalker 的 FILTER_REJECT 整棵剪掉,而不是逐个文本节点判(剪枝才便宜)。
 *  · **高亮样式要自己带进来**:iframe 读不到应用那份 CSS 变量,所以颜色是写死的黄 / 橙,
 *    取的是浏览器查找栏那一套(而不是 `--accent`)—— 被预览的是别人家的页面,应用的强调色
 *    在一张随便什么底色的稿子上未必读得出来,而"查找是黄的"是所有人都认得的约定。
 *  · 样式走 `adoptedStyleSheets`(**一个节点都不插**);构造不出来才退回插一枚 `<style>`。
 *  · 滚动复用上面那个 `scroller()` —— 和 goto 认同一个容器。**看得见就一格都不滚**
 *    (同 runChatFind 里 `pointVisible` 那一档:同一屏里走命中时页面不该抖)。
 *  · ⚠️ `addrOf` 的**起点和终点判据不一样**(那个 `end` 参数),这是 isearch 的 `addrAt`
 *    唯一不能照抄的一处。那边格与格之间垫了一个 `\n`,于是"上一格的末尾"和"下一格的开头"
 *    是两个不同的偏移量,一条规则就够;这边的格是**同一段正文里的相邻文本节点**
 *    (`<b>照</b>月`),中间垫任何东西都会把跨元素的命中切断 —— 两个位置于是共用同一个
 *    偏移量,得按"这是起点还是终点"分开判。抄成一条规则的表现是:命中恰好压在节点边界上时
 *    (`<p>照月</p><p>照月</p>` 的第二个),Range 从**上一个节点的末尾**起头 ⇒ 高亮的字
 *    是对的,而滚动滚去了上一段。这条由 preview-bridge.test.ts 里那条 p1/p2 的用例钉着。
 */
export const PREVIEW_BRIDGE_SCRIPT = `(function(){
var K=${JSON.stringify(PREVIEW_BRIDGE_KEY)};
var gesture=0,timer=0;
var HA='selena-find',HO='selena-find-on',HCAP=400,styled=0;
var SKIP={SCRIPT:1,STYLE:1,NOSCRIPT:1,TEMPLATE:1,TEXTAREA:1,SELECT:1};
function hlSheet(){
if(styled)return;styled=1;
var css='::highlight('+HA+'){background-color:rgba(255,213,0,0.55);color:#101010}'+
'::highlight('+HO+'){background-color:#ff8a1f;color:#101010}';
try{var s=new CSSStyleSheet();s.replaceSync(css);
document.adoptedStyleSheets=(document.adoptedStyleSheets||[]).concat([s]);return}catch(err){}
try{var el=document.createElement('style');el.setAttribute('data-selena-find','');
el.textContent=css;(document.head||document.documentElement).appendChild(el)}catch(err){}
}
function hlReg(){try{if(!window.CSS||!CSS.highlights||!window.Highlight)return null;return CSS.highlights}catch(err){return null}}
function hlOff(){var r=hlReg();if(!r)return;try{r.delete(HA);r.delete(HO)}catch(err){}}
function flat(){
var root=document.body||document.documentElement;
if(!root)return{text:'',segs:[]};
var segs=[],text='';
var w=document.createTreeWalker(root,NodeFilter.SHOW_ELEMENT|NodeFilter.SHOW_TEXT,{acceptNode:function(n){
if(n.nodeType===1){
if(SKIP[n.tagName])return NodeFilter.FILTER_REJECT;
var st=null;try{st=getComputedStyle(n)}catch(err){}
if(st&&(st.display==='none'||st.visibility==='hidden'))return NodeFilter.FILTER_REJECT;
return NodeFilter.FILTER_SKIP;
}
return (n.nodeValue&&n.nodeValue.length)?NodeFilter.FILTER_ACCEPT:NodeFilter.FILTER_REJECT;
}});
var n;
while((n=w.nextNode())){var v=n.nodeValue;segs.push({n:n,s:text.length,e:text.length+v.length});text+=v}
return{text:text,segs:segs};
}
function foldx(s,q){return /[A-Z]/.test(q)?s:s.toLowerCase()}
function hitsOf(hay,q){
if(!q)return[];
var h=foldx(hay,q),n=foldx(q,q),out=[];
if(!n.length)return[];
for(var i=h.indexOf(n);i>=0;i=h.indexOf(n,i+n.length))out.push(i);
return out;
}
function addrOf(segs,off,end){
for(var i=0;i<segs.length;i++){var g=segs[i];
if(end?(off>g.s&&off<=g.e):(off>=g.s&&off<g.e))return{n:g.n,o:off-g.s}}
var L=segs[segs.length-1];
return L?{n:L.n,o:Math.max(0,Math.min(off-L.s,L.e-L.s))}:null;
}
function rangeAt(segs,start,len){
var a=addrOf(segs,start,0),b=addrOf(segs,start+len,1);
if(!a||!b)return null;
try{var r=document.createRange();r.setStart(a.n,a.o);r.setEnd(b.n,b.o);return r}catch(err){return null}
}
function reveal(r){
try{
var b=r.getBoundingClientRect();
var vh=window.innerHeight||document.documentElement.clientHeight||0;
if(!b||(b.width===0&&b.height===0)){
var p=r.startContainer.parentNode;
if(p&&p.nodeType===1&&p.scrollIntoView)p.scrollIntoView({block:'center'});
return;
}
if(b.top>=0&&b.bottom<=vh)return;
var s=scroller();
if(!s)return;
if(isPage(s)){setTop(Math.max(0,getTop()+b.top-vh/2));return}
var sb=s.getBoundingClientRect();
s.scrollTop=Math.max(0,s.scrollTop+(b.top-sb.top)-s.clientHeight/2);
}catch(err){}
}
function found(total,at){try{parent.postMessage({k:K,t:'found',total:total,at:at},'*')}catch(err){}}
function doFind(q,idx){
hlOff();
if(!q){found(0,0);return}
var f=flat(),starts=hitsOf(f.text,q),n=starts.length;
if(!n){found(0,0);return}
var i=((idx%n)+n)%n,len=q.length,from=0,to=n;
if(n>HCAP){from=Math.max(0,Math.min(i-(HCAP>>1),n-HCAP));to=from+HCAP}
var others=[],cur=null;
for(var k=from;k<to;k++){var r=rangeAt(f.segs,starts[k],len);if(!r)continue;if(k===i){cur=r}else{others.push(r)}}
var reg=hlReg();
if(reg){
hlSheet();
try{
var ha=new Highlight();for(var j=0;j<others.length;j++)ha.add(others[j]);
reg.set(HA,ha);
var ho=new Highlight();if(cur)ho.add(cur);ho.priority=1;reg.set(HO,ho);
}catch(err){}
}
if(cur)reveal(cur);
found(n,i+1);
}
function scroller(){
var best=document.scrollingElement||document.documentElement;
var bd=best?best.scrollHeight-best.clientHeight:0;
var all=document.querySelectorAll('*');
for(var i=0;i<all.length;i++){var e=all[i],d=e.scrollHeight-e.clientHeight;if(d>bd){bd=d;best=e}}
return best;
}
function isPage(e){return e===document.scrollingElement||e===document.documentElement||e===document.body}
function hedge(n){
while(n&&n.nodeType===1){
var dw=n.scrollWidth-n.clientWidth;
if(dw>1){
var ov='';try{ov=getComputedStyle(n).overflowX}catch(err){}
if(ov==='auto'||ov==='scroll'||isPage(n))return{l:n.scrollLeft>1,r:n.scrollLeft<dw-1};
}
n=n.parentNode;
}
var s=document.scrollingElement;
if(s){var d=s.scrollWidth-s.clientWidth;if(d>1)return{l:s.scrollLeft>1,r:s.scrollLeft<d-1}}
return{l:false,r:false};
}
function getTop(){var s=scroller();if(!s)return 0;return Math.round(isPage(s)?(window.pageYOffset||s.scrollTop||0):s.scrollTop)}
function setTop(t){var s=scroller();if(!s)return;if(isPage(s)){window.scrollTo(0,t)}else{s.scrollTop=t}}
function send(nav){
try{parent.postMessage({k:K,t:'pos',path:location.pathname,hash:(location.hash||'').replace(/^#/,''),
top:getTop(),nav:!!nav},'*')}catch(err){}
}
function human(){return Date.now()-gesture<1000}
addEventListener('scroll',function(){clearTimeout(timer);timer=setTimeout(function(){send(false)},120)},true);
addEventListener('hashchange',function(){send(human())});
addEventListener('popstate',function(){send(human())});
addEventListener('load',function(){send(false)});
addEventListener('click',function(){gesture=Date.now()},true);
addEventListener('click',function(e){
if(e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;
var n=e.target;
while(n&&n.nodeType===1&&n.tagName!=='A')n=n.parentNode;
if(!n||n.nodeType!==1||!n.getAttribute('href'))return;
if(n.hasAttribute('download'))return;
var tgt=n.getAttribute('target');
if(tgt&&tgt!=='_self'&&tgt!=='_blank')return;
if(n.protocol!==location.protocol||n.host!==location.host)return;
if(n.pathname===location.pathname)return;
e.preventDefault();
var u=n.href;
try{parent.postMessage({k:K,t:'open',url:u,path:n.pathname,hash:(n.hash||'').replace(/^#/,'')},'*')}
catch(err){location.href=u}
});
addEventListener('wheel',function(e){
if(e.ctrlKey)return;
var p=hedge(e.target);
try{parent.postMessage({k:K,t:'wheel',dx:e.deltaX,dy:e.deltaY,l:p.l,r:p.r},'*')}catch(err){}
},{passive:true,capture:true});
addEventListener('keydown',function(){gesture=Date.now()},true);
addEventListener('keydown',function(e){
if(e.key!=='Escape'||e.defaultPrevented)return;
try{parent.postMessage({k:K,t:'esc'},'*')}catch(err){}
});
var lastLook=null;
function opq(c){return !!c&&c!=='transparent'&&!/^rgba\\(.*,\\s*0\\)$/.test(c)}
function look(){
var de=document.documentElement,b=document.body,bg='',fg='';
try{
var s=de?getComputedStyle(de):null,t=b?getComputedStyle(b):null;
if(s&&opq(s.backgroundColor))bg=s.backgroundColor;
else if(t&&opq(t.backgroundColor))bg=t.backgroundColor;
fg=t?t.color:(s?s.color:'');
}catch(err){}
var key=bg+'|'+fg;
if(key===lastLook)return;
lastLook=key;
try{parent.postMessage({k:K,t:'look',bg:bg,fg:fg},'*')}catch(err){}
}
var watchedBody=null;
function watchLook(){
try{
if(!window.MutationObserver)return;
var mo=watchLook.mo||(watchLook.mo=new MutationObserver(look));
if(!watchLook.on&&document.documentElement){mo.observe(document.documentElement,{attributes:true});watchLook.on=1}
if(document.body&&watchedBody!==document.body){watchedBody=document.body;mo.observe(document.body,{attributes:true})}
}catch(err){}
}
addEventListener('DOMContentLoaded',function(){watchLook();look()});
addEventListener('load',function(){watchLook();look()});
try{var mq=matchMedia('(prefers-color-scheme: dark)');if(mq&&mq.addEventListener)mq.addEventListener('change',look)}catch(err){}
addEventListener('message',function(e){
if(e.source!==parent)return;
var m=e.data;
if(!m||m.k!==K)return;
if(m.t==='nav'){if(typeof m.url==='string')location.href=m.url;return}
if(m.t==='find'){doFind(typeof m.q==='string'?m.q:'',typeof m.i==='number'?m.i:0);return}
if(m.t==='findstop'){hlOff();return}
if(m.t!=='goto')return;
if(m.hash){var el=document.getElementById(m.hash);if(el){el.scrollIntoView();send(false);return}}
if(typeof m.top==='number'){setTop(m.top);send(false)}
});
send(false);
watchLook();
look();
})();`
