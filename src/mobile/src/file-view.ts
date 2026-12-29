// 点开会话里的一个文件 —— 全屏看正文,能渲染的还看**渲染出来的样子**。
//
// 由来:工具卡上那一行文件名此前是纯展示。她说"正在改 style.css",而你在手机上能看到的
// 只有这个名字和「改了 3 处」;至于改成了什么样、那个刚生成的稿子长什么样,只能等回电脑。
//
// 看得了哪些格式(2026-08-09 补齐到和电脑端一档,此前**只有文本**,图片一律是那句
// "这不是文本文件"):判定在 `@shared/file-kind`,两块屏共用同一个纯函数。
//
//   · 文本 —— 带行号的源码,和她读的那一段(下面 `Focus`);
//   · markdown —— 本地渲染(`mdHtml`,和对话里那份是同一条路),外加源码页签;
//   · html —— 一张预览票塞进 iframe,外加源码页签;
//   · 图片 / svg —— 那张票直接当 `<img src`(svg 另有源码页签);
//   · pdf —— 那张票塞进 iframe(手机浏览器自带阅读器)。
//
// 图片和 pdf **不走 `files.open`**:那条路只回文本,而这两种的正文就是字节本身。
//
// 几条不显然的:
//
// ① **浮层挂在 `.shell` 外面**(main.ts 里是它的兄弟节点)。右滑返回的监听挂在 shell 上
//    (swipe.ts),放进去的话在代码上横向拖就会把整屏推走 —— 而横向拖恰恰是长行唯一的
//    看法。同 lightbox.ts 第①条。
//
// ② **点击用委托 + 捕获阶段**。对话那块每来一个 token 就重画一次 innerHTML,给每一行文件
//    单独挂监听等于每秒钟挂上百次、还全是死的。捕获而不是冒泡的理由同 lightbox:工具卡的
//    展开/收起也是委托的,而它挂在更靠里的 `#chat` 上 —— 冒泡是由里往外,那张卡会**先**
//    收到这一下,于是"点开文件"会顺手把那张卡折起来。
//
// ③ ⚠️⚠️ **iframe 的 `sandbox` 必须是 `allow-scripts` 且不带 `allow-same-origin`。**
//    这不是洁癖,是这条路上唯一的真风险:被预览的 HTML 是她生成的,而这个页面的
//    `localStorage` 里放着**长期令牌**(net.ts)—— 同源的话,那份稿子里一行
//    `localStorage.getItem` 就能把整条远程通道拿走。不带 `allow-same-origin` 之后它落在一个
//    不透明源里,读不到 storage、也 fetch 不了我们的 API。
//    (与之配套的服务端四个响应头见 phone-server.ts 的 `previewHeaders` —— 那边写错的话
//    表现是"一片空白"或"样式全没了",不是报错。)
//
// ④ **票会过期**(五分钟)。过期之后 iframe 里点链接跳转会 404,所以头上留了一颗「重新载入」
//    ——它重新 grant 一张票,而不是 `iframe.contentWindow.location.reload()`(那一下会拿着
//    已经死掉的 URL 再试一次,看起来就是"刷新了还是白的")。
//
// ⑤ **svg 走 `<img>`,不走 iframe。** 一份 SVG 里是可以写 `<script>` 的,而 `<img>` 按规范
//    就不执行它、也不许它外链取东西 —— 换句话说这条路不需要再去想 sandbox 那一摊。图片同理。

import { fileKind, hasPreview, hasSource, needsPreviewTicket, type FileKind } from '@shared/file-kind'
// 2026-08-12 挪去 shared:桌面端 git 对比视图的「比不了」提示要说同样的话,两处各写一份必然分叉。
import { fmtBytes } from '@shared/fs'
import { canZoom, zoomWidth } from './lightbox'
import { wireCopy } from './copy'
import { mdHtml } from './md'
import { hydrateMermaid } from './mermaid'
import type { Conn } from './net'
import type { FileOpenReply, MentionResolveReply, PreviewGrantReply } from '@shared/remote'

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string)

/**
 * 副标题那行路径:太长就只留**尾巴**。
 *
 * ⚠️ 别改成 CSS 的 `text-overflow: ellipsis` 了事 —— 那是从**右边**截,而右边正是文件名
 * (真机截图上量到的:`/var/folders/_l/32bqnmyx3qscgq93yf38fkq00000gn/T…`,整行没有一个字
 * 是有用的)。也别用 `direction: rtl` 那个老把戏:它会把开头那个 `/` 甩到末尾。
 * 同 chat-view.ts 的 `tailPath`,只是这儿一整行都归它,留得下更多字。
 */
const MAX_SUB = 44
const tailPath = (p: string): string => (p.length > MAX_SUB ? '…' + p.slice(-MAX_SUB) : p)

/**
 * 「第 12–40 行」。**措辞和工具卡上那半句逐字一样**(chat-view 的 `fileHint`)—— 同一件事
 * 在两屏之间换个说法,读起来像是两回事。
 *
 * ⚠️ 没有 `endLine` 时说的是「第 12 行**起**」而不是「第 12 行」:那种 Read 是从这儿读到
 * 文件末尾,而正文里只有起点那一行是高亮的(整段全涂等于没涂)—— 少了这个「起」字,
 * 那片高亮就成了"她只读了这一行"。
 *
 * `lines`(逗号写法 `:37,88` 落下来的那批不连续行号)是另一种形状,和上面这套「区间」的
 * 措辞不是一回事 —— 说成「第 37–88 行」会让人以为中间全高亮了,而其实只有那两行。
 */
/**
 * `data-line`/`data-line-end`/`data-lines`(或 mention 那三个同义字段)→ `Focus`。
 * 两处(`wire` 的已知一档、待现查一档)拼法一样,单独摘出来免得抄两遍还各改各的。
 */
const focusFrom = (start: number, end: number, linesRaw: string | undefined): Focus | undefined => {
  // `Number('')` 是 0 而不是 NaN,所以直接判真就够(0 也不是合法行号 —— 行号 1-based)。
  const lines = linesRaw
    ? linesRaw.split(',').map(Number).filter((n) => Number.isFinite(n) && n > 0)
    : undefined
  return lines?.length
    ? { startLine: Math.min(...lines), lines }
    : start
      ? { startLine: start, ...(end ? { endLine: end } : {}) }
      : undefined
}

const lineSpan = (f: Focus): string => {
  if (f.lines?.length) return `第 ${f.lines.join('、')} 行`
  return f.endLine && f.endLine !== f.startLine ? `第 ${f.startLine}–${f.endLine} 行` : `第 ${f.startLine} 行起`
}

/**
 * 最多画这么多行。512KB 的文件可能有几万行,一次性拼进 innerHTML 会让这一屏卡住好几秒
 * (而手机上没人会翻到第三千行)。超出的部分明说被截了 —— 「看着完整其实不是」是这份代码库
 * 反复栽过的那类坑。
 */
const MAX_LINES = 3000

/**
 * 焦点那一段之前多留几行。**不是 0**:光秃秃从她读的第一行开始画,看不出那段前面是什么,
 * 而"这几行在哪个函数里"往往就靠上面那几行。也别留太多 —— 真正落到屏幕中间靠的是
 * `scrollIntoView`,这几行只是让往上滑一点点就有东西看。
 */
const LEAD = 20

/** 她读的那一段(1-based 闭区间;`endLine` 缺省 = 只有起点)。来自 `ToolFileRef`。
 *
 *  `lines` 是另一条来路(正文里 `:37,88` 这种逗号写法)—— 好几个不连续的行,全部高亮,
 *  和 `endLine` 那套「一段连续区间」互斥(见 lineSpan 的注释)。有它时 `startLine` 就是
 *  `Math.min(...lines)`,只是为了 `windowStart` 能算出该从哪儿开始画这一屏。 */
export interface Focus {
  startLine: number
  endLine?: number
  lines?: number[]
}

/**
 * 这一屏从第几行开始画。
 *
 * ⚠️ 末尾要夹住(`last`):不夹的话,读第 4990 行的一个 5000 行文件会从 4970 开始只画 30 行,
 * 下面一大片空 —— 而窗口本来还装得下 3000 行。夹到 `total - MAX_LINES + 1` 之后,
 * 那一屏是满的,焦点行落在里面偏下的位置(靠滚动找它,不靠它在第几个)。
 */
export function windowStart(total: number, focus?: Focus): number {
  if (!focus?.startLine || total <= MAX_LINES) return 1
  const last = Math.max(1, total - MAX_LINES + 1)
  return Math.min(Math.max(1, focus.startLine - LEAD), last)
}

type Mode = 'preview' | 'source'

export class FileView {
  private readonly title: HTMLElement
  private readonly sub: HTMLElement
  private readonly tabs: HTMLElement
  private readonly body: HTMLElement
  /** 头上那颗「↗」:把这个文件用手机自带的阅读器打开(见 {@link paintTicket})。 */
  private readonly pop: HTMLAnchorElement
  /** 正在看哪个文件;null = 浮层关着。**异步回来时拿它对账**(同 Lightbox.showing)。 */
  private showing: string | null = null
  /** 她读的那一段(Read 才有)。留在字段上是因为「重新载入」和切页签都要重画。 */
  private focus: Focus | undefined
  private mode: Mode = 'source'
  private kind: FileKind = 'text'
  /** 图片放大了没(同 Lightbox.zoomed:两档,不做双指缩放)。 */
  private zoomed = false

  constructor(
    private readonly host: HTMLElement,
    private readonly conn: () => Conn | null
  ) {
    host.hidden = true
    host.className = 'fview'
    host.innerHTML = `
      <header class="fview__bar">
        <div class="fview__names">
          <div class="fview__title"></div>
          <div class="fview__sub"></div>
        </div>
        <a class="fview__act" data-act="pop" target="_blank" rel="noopener noreferrer" title="用浏览器打开" hidden>↗</a>
        <button class="fview__act" type="button" data-act="reload" title="重新载入">↻</button>
        <button class="fview__act" type="button" data-act="close" aria-label="关闭">✕</button>
      </header>
      <nav class="fview__tabs" hidden>
        <button class="fview__tab" type="button" data-mode="preview">预览</button>
        <button class="fview__tab" type="button" data-mode="source">源码</button>
      </nav>
      <div class="fview__body"></div>`
    this.title = host.querySelector('.fview__title') as HTMLElement
    this.sub = host.querySelector('.fview__sub') as HTMLElement
    this.tabs = host.querySelector('.fview__tabs') as HTMLElement
    this.body = host.querySelector('.fview__body') as HTMLElement
    this.pop = host.querySelector('[data-act="pop"]') as HTMLAnchorElement

    host.addEventListener('click', (e) => {
      const el = (e.target as HTMLElement | null)?.closest('[data-act],[data-mode]') as HTMLElement | null
      if (!el) return
      // ↗ 是一个真的 `<a target="_blank">` —— 这儿什么都不做,让浏览器自己去开那一页。
      // (PDF 尤其需要它:塞在 iframe 里的 PDF 在 iOS 上常常只给得出第一页、还滚不动,
      //  而同一个 URL 在 Safari 里开就是完整的原生阅读器。)
      if (el.dataset.act === 'pop') return
      if (el.dataset.act === 'close') this.close()
      else if (el.dataset.act === 'reload') this.paint()
      else if (el.dataset.mode) this.select(el.dataset.mode as Mode)
    })
    // 手机上少见,但这份页面在电脑浏览器里也开(开发和 e2e 都走那条路)。
    host.ownerDocument.addEventListener('keydown', (e) => {
      if (this.showing && (e as KeyboardEvent).key === 'Escape') this.close()
    })
  }

  isOpen(): boolean {
    return this.showing !== null
  }

  /**
   * 把点击接到工具卡的文件行 / 正文里的文件提及上 —— 委托,见文件头②。@returns 拆线用。
   *
   * 两档(chat-view.ts 的 `hydrateMentions`):
   *  · `data-file` —— 这段会话碰过,path 已知,直接开(`data-line`/`data-line-end`/`data-lines`);
   *  · `data-chat`(没有 `data-file`)—— 格式像文件名但没碰过,只有原文 `data-mention` 和它带的
   *    行号(`data-mention-line`/`data-mention-end-line`/`data-mention-lines`),得先问电脑
   *    「这个项目根里真有没有这个文件」(`openMention`),查到了才落到 `open`。
   */
  wire(root: HTMLElement): () => void {
    const on = (e: Event): void => {
      const el = (e.target as HTMLElement | null)?.closest('[data-file],[data-chat]') as HTMLElement | null
      if (!el) return
      e.stopPropagation()
      const path = el.dataset.file
      if (path) {
        const focus = focusFrom(Number(el.dataset.line), Number(el.dataset.lineEnd), el.dataset.lines)
        this.open(path, focus)
        return
      }
      const chatId = el.dataset.chat
      const mention = el.dataset.mention
      if (!chatId || !mention) return
      const focus = focusFrom(
        Number(el.dataset.mentionLine),
        Number(el.dataset.mentionEndLine),
        el.dataset.mentionLines
      )
      void this.openMention(mention, chatId, focus)
    }
    root.addEventListener('click', on, true)
    return () => root.removeEventListener('click', on, true)
  }

  open(path: string, focus?: Focus): void {
    this.showing = path
    this.focus = focus
    this.host.hidden = false
    this.title.textContent = path.split('/').pop() ?? path
    // 副标题上把那一段也说出来 —— 不说的话,正文里那片高亮是没有来历的
    // (人会以为是选中、或者是搜索命中)。
    this.sub.textContent = tailPath(path) + (focus ? ` · ${lineSpan(focus)}` : '')
    // 后缀判一次就够 —— 主进程判的是**同一个纯函数**(`@shared/file-kind`),两边不会各猜
    // 一套(原来这儿是手机猜、主进程回一个 `html` 布尔来纠偏,共用之后那次纠偏成了同义反复)。
    this.kind = fileKind(path)
    // 能渲染的一律**默认落在渲染那一侧** —— 你在手机上点开它就是为了看这个。
    // 2026-08-19:电脑端的编辑器也统一到这条规矩了(.svg 原来默认落源码,用户说不对) ——
    // 两边现在都是「先给看的,源码在旁边一颗按钮后面」。
    this.mode = hasPreview(this.kind) ? 'preview' : 'source'
    this.paint()
  }

  /**
   * 「待现查」那档的入口(见 `wire` 上的注释)—— 正文里格式像文件名、但这段会话没碰过的
   * 提及。先发 `mention.resolve` 让电脑按 `chatId` 对应的项目根现查一遍,查到了才落到
   * `open`(这条 op 干什么、为什么能这么查见 shared/remote.ts 的 `'mention.resolve'` 条目)。
   *
   * `showing` 在查的这段时间里先设成 `mention` 本身(不是哪条真实路径)—— 这样「电脑连不上」
   * 之类的提示才落得到屏幕上(同 `read`:靠 `this.showing` 判断这一屏是不是还在等这一条)。
   */
  async openMention(mention: string, chatId: string, focus?: Focus): Promise<void> {
    this.showing = mention
    this.focus = focus
    this.host.hidden = false
    this.title.textContent = mention.split('/').pop() ?? mention
    this.sub.textContent = '正在确认…'
    this.tabs.hidden = true
    this.pop.hidden = true
    this.note('正在确认…')
    const c = this.conn()
    if (!c) {
      this.note('电脑连不上,打不开这个文件。')
      return
    }
    let got: MentionResolveReply
    try {
      got = (await c.ask('mention.resolve', { id: chatId, mention })) as MentionResolveReply
    } catch (e) {
      if (this.showing !== mention) return // 慢回来的那一份:人已经关掉或点去别的文件了
      this.note(String((e as Error)?.message ?? e))
      return
    }
    if (this.showing !== mention) return
    this.open(got.path, focus)
  }

  /** @returns 本来是不是开着的(手势层要知道这一下有没有被它吃掉)。 */
  close(): boolean {
    if (!this.showing) return false
    this.showing = null
    this.focus = undefined
    this.host.hidden = true
    // ⚠️ 必须把 body 清空:留着的话那枚 iframe 还在后台跑(定时器、动画、甚至声音),
    // 而它的文档我们**看不见也管不着**(不透明源)。图片则是另一件事:**解码后的位图**是按
    // `<img>` 挂着的,一张 4K 截图解出来几十 MB(同 Lightbox.close 那条)。
    this.body.innerHTML = ''
    this.body.classList.remove('is-zoom')
    this.zoomed = false
    // 那张票只在这一屏有意义 —— 留着一个指向已关文件的 ↗ 是在骗手指。
    this.pop.hidden = true
    this.pop.removeAttribute('href')
    return true
  }

  private select(mode: Mode): void {
    if (this.mode === mode) return
    this.mode = mode
    this.paint()
  }

  private paint(): void {
    const path = this.showing
    if (!path) return
    // 两种看法都有的时候才给页签(markdown / html / svg)。只有一种的时候那两颗按钮是
    // **假选项** —— 点了必然落到一句"这个格式没有源码可看"上。
    this.tabs.hidden = !(hasPreview(this.kind) && hasSource(this.kind))
    for (const b of Array.from(this.tabs.querySelectorAll<HTMLElement>('.fview__tab'))) {
      b.classList.toggle('is-on', b.dataset.mode === this.mode)
    }
    // ↗ 指的永远是**这一次**要到的那张票(它在 paintTicket 里现拿);切到源码就该没有。
    this.pop.hidden = true
    this.pop.removeAttribute('href')
    // 放大是**跟着那一张图**的:重画之后那枚 `<img>` 就不在了,而 `is-zoom` 留在容器上会让
    // 下一屏(比如源码)白白横着能拖。
    this.zoomed = false
    this.body.classList.remove('is-zoom')
    if (this.mode === 'preview') void this.paintPreview(path)
    else void this.paintSource(path)
  }

  /**
   * 「渲染出来的样子」那一侧。分两条路,分界线是**这个格式要不要原样拿到字节**
   * (`needsPreviewTicket`,和主进程那道闸门是同一张表):
   *
   *  · 要 —— html / svg / 图片 / pdf,去换一张预览票,URL 直接交给 `<iframe>` / `<img>`;
   *  · 不要 —— markdown,正文就是文本,`files.open` 拿回来在本地渲染。少一条没有
   *    Authorization 的路,也少一次往返(源码页签本来也要这份正文)。
   */
  private async paintPreview(path: string): Promise<void> {
    // 分界线就是那张共用的表本身,不是 `kind === 'markdown'` —— 以后再添一种"本地能渲染"
    // 的格式时,改一处(shared)两边同时对。
    if (!needsPreviewTicket(this.kind)) return this.paintMarkdown(path)
    this.note('正在准备预览…')
    const c = this.conn()
    if (!c) return this.note('电脑连不上,预览取不到。')
    let got: PreviewGrantReply
    try {
      got = (await c.ask('preview.grant', { path })) as PreviewGrantReply
    } catch (e) {
      return this.note(String((e as Error)?.message ?? e))
    }
    if (this.showing !== path || this.mode !== 'preview') return // 期间关掉了 / 切走了
    this.paintTicket(got.url, path)
  }

  /** 拿到票之后画什么。图片走 `<img>`,音视频走 `<video>/<audio>`,html/pdf 走 iframe —— 见文件头⑤。 */
  private paintTicket(url: string, path: string): void {
    // 这张票**只是一个能力 URL**,给浏览器自己开一份是免费的(见头上那颗 ↗ 的注释)。
    this.pop.href = url
    this.pop.hidden = false
    if (this.kind === 'video' || this.kind === 'audio') {
      // 明确用媒体元素,而不是"塞进 iframe 让 Chromium 自己长个播放器"—— 那条路能不能成
      // 取决于内建媒体文档在 sandbox 里的行为(没实测),而这一条是确定的。
      // ⚠️ 已知限制:`/preview/` 那条路由不支持 Range(phone-server.ts 一次把整份读进内存
      //   再 200 发出去),所以大文件是"整份下完才动",拖进度条也只能在已下好的范围里。
      //   pdf/图片那两路本来就是这个性质,音视频只是更容易撞上 —— 真要修得连带那条路由一起改。
      const el = this.body.ownerDocument.createElement(this.kind === 'video' ? 'video' : 'audio')
      el.className = 'fview__media'
      el.controls = true
      el.preload = 'metadata'
      el.addEventListener('error', () => {
        // 票五分钟就过期;另一种是这台机器的 Chromium 解不开这个编码(容器认得、编码不认)。
        this.note('这个文件放不出来 —— 票可能过期了,点右上角的 ↻ 再试一次。')
      })
      this.body.replaceChildren(el)
      el.src = url
      return
    }
    if (this.kind !== 'image' && this.kind !== 'svg') {
      // ⚠️ sandbox 见文件头③。**改这一行之前先把那段读完。**
      this.body.innerHTML = `<iframe class="fview__frame" sandbox="allow-scripts" src="${esc(url)}"></iframe>`
      return
    }
    // 用 DOM 建而不是拼 innerHTML:要挂 error/click 两个监听,而内联 `onerror=` 在这一页的
    // CSP(`script-src 'self'`)下**一行都不会跑** —— 表现就是取不到图时一片空白。
    const img = this.body.ownerDocument.createElement('img')
    img.className = 'fview__img'
    img.alt = path.split('/').pop() ?? '图'
    img.addEventListener('error', () => {
      // 最常见的两种:票过期了(五分钟),或者这个文件刚被改名/删了。
      this.note('这张图取不回来 —— 票可能过期了,点右上角的 ↻ 再试一次。')
    })
    img.addEventListener('click', (e) => this.tapImage(img, e))
    this.body.replaceChildren(img)
    img.src = url
  }

  /** markdown 渲染。和对话里她那段回话走的是**同一个 `mdHtml`** —— 同一份稿子在两处换行一样。 */
  private async paintMarkdown(path: string): Promise<void> {
    const got = await this.read(path, 'preview')
    if (!got) return
    if (got.truncated) return this.note(`这个文件有 ${fmtBytes(got.bytes)},太大了,手机上不展开 —— 完整的在电脑上。`)
    // 这两种的 `content` 是空串。少了这一句就是把空串喂给 markdown → **一屏纯白**,
    // 而真相(太大 / 后缀是 .md 但里面是二进制)一个字都没说。
    if (got.binary) return this.note('这不是文本文件 —— 手机上只看得了文本,完整的在电脑上。')
    // ⚠️ `.md` 里那些**相对路径的图**(`![](./a.png)`)在这儿是画不出来的:它们会被浏览器
    // 当成这一页的相对地址去取,必然 404。要画得出来得给这份文档也发一张票、再把 src 逐个
    // 改写过去 —— 那是另一件事,没做;宁可留一个坏图标,也别悄悄把图删掉让人以为原文没有。
    // 版式直接借对话里那套 `.md`(同一份 markdown 在两处必须长一样);`fview__md` 只补
    // 这一屏独有的边距和字号。
    this.body.innerHTML = `<div class="md fview__md">${mdHtml(got.content)}</div>`
    // ⚠️ 同一个 `mdHtml` 会给每个代码块长出一颗复制键 —— **这一屏也必须接它**,
    //    不接就是一颗点了没反应的键(对话那块在 chat-view 的 paintChat 里接)。
    //    这儿没有"整条回话"那种键,所以取原文那个函数永远返回 undefined。
    wireCopy(this.body, () => undefined)
    // ```mermaid → 图(她写进 .md 里的架构图/流程图就靠这一处)。这儿的稿子是写定的,
    // 没有流式那些残缺中间态,所以画不出来时那行红字是**有用的信息**,不是噪音。
    // `alive` 用节点还在不在:人可能在图渲完之前就切走了这一屏。
    const md = this.body.firstElementChild as HTMLElement | null
    if (md) void hydrateMermaid(md, () => md.isConnected)
  }

  private async paintSource(path: string): Promise<void> {
    const got = await this.read(path, 'source')
    if (!got) return
    if (got.binary) return this.note('这不是文本文件 —— 手机上只看得了文本,完整的在电脑上。')
    if (got.truncated) return this.note(`这个文件有 ${fmtBytes(got.bytes)},太大了,手机上不展开 —— 完整的在电脑上。`)
    this.body.innerHTML = codeHtml(got.content, this.focus)
    // 窗口挪过去还不够:焦点行在 DOM 里排在第 LEAD 行,而这一屏是从顶上开始滚的 ——
    // 不滚一下,人看到的是她读的那段**往上二十行**。
    // ⚠️ `?.()` 不是洁癖:jsdom 里根本没有 `scrollIntoView`(单测跑的就是那儿)。
    const hit = this.body.querySelector('.fview__ln.is-focus') as HTMLElement | null
    hit?.scrollIntoView?.({ block: 'center' })
  }

  /**
   * `files.open` 那一次往返 —— 源码和 markdown 两条路共用。
   *
   * @param want 发起这次读的时候在哪个页签上。回来时**必须还在同一个文件、同一个页签**才作数
   *   (同 Lightbox 那条:慢回来的那一份不能画到已经关掉、或者已经切走的屏上)。
   * @returns 拿不到时**已经把话说在屏幕上了**,调用方直接 return。
   */
  private async read(path: string, want: Mode): Promise<FileOpenReply | null> {
    this.note('正在读…')
    const c = this.conn()
    if (!c) {
      this.note('电脑连不上,读不了这个文件。')
      return null
    }
    let got: FileOpenReply
    try {
      got = (await c.ask('files.open', { path })) as FileOpenReply
    } catch (e) {
      this.note(String((e as Error)?.message ?? e))
      return null
    }
    if (this.showing !== path || this.mode !== want) return null
    return got
  }

  /**
   * 点了图本身 = 放大 / 还原。**两档,不做双指缩放** —— 理由和取舍写在 lightbox.ts 头上,
   * 倍数和"放不大就别装作能放"的判断也直接用那儿的两个纯函数(同一块屏上两处手感必须一样)。
   *
   * 和 Lightbox 唯一的差别:这儿点了放不大的图**什么都不做**,不关掉浮层。那边点的是对话里
   * 一张缩略图的大图,退出去就回到对话;这儿人是特地点开一个文件来看的,一下手滑关掉整屏太狠。
   */
  private tapImage(img: HTMLImageElement, e: MouseEvent): void {
    const rect = img.getBoundingClientRect()
    if (this.zoomed) {
      this.zoomed = false
      this.body.classList.remove('is-zoom')
      img.style.width = ''
      return
    }
    if (!canZoom(img.naturalWidth, rect.width)) return
    const w = zoomWidth(img.naturalWidth, rect.width)
    const rx = rect.width ? (e.clientX - rect.left) / rect.width : 0.5
    const ry = rect.height ? (e.clientY - rect.top) / rect.height : 0.5
    const h = rect.width ? (w * rect.height) / rect.width : 0
    this.zoomed = true
    this.body.classList.add('is-zoom')
    img.style.width = `${w}px`
    // 图比容器窄的那个方向上它是居中的(margin:auto)—— 那段留白要算进内容坐标,
    // 不然放大之后落点会偏掉半个屏(同 Lightbox.tapImage)。
    const pr = this.body.getBoundingClientRect()
    this.body.scrollLeft = pr.left + Math.max(0, (this.body.clientWidth - w) / 2) + rx * w - e.clientX
    this.body.scrollTop = pr.top + Math.max(0, (this.body.clientHeight - h) / 2) + ry * h - e.clientY
  }

  /** 一句话占位。**不留白屏** —— "点开一片白"读起来像 app 坏了,而真相可能只是还在读。 */
  private note(text: string): void {
    this.body.innerHTML = `<p class="fview__say">${esc(text)}</p>`
  }
}

/**
 * 正文 → 带行号的 HTML。**纯函数,单测钉的是它。**
 *
 * 刻意**不做语法高亮**:那要么在手机上塞一个几百 KB 的解析器(隔着 ZeroTier 每次开页面都要
 * 下),要么让电脑端把高亮后的 HTML 发过来(同一份内容体积翻几倍)。手机上看代码是"确认她
 * 改的是不是那一段",等宽 + 行号就够;真要读整份,电脑上那份编辑器本来就在。
 */
export function codeHtml(content: string, focus?: Focus): string {
  const lines = content.split('\n')
  const from = windowStart(lines.length, focus)
  const shown = lines.slice(from - 1, from - 1 + MAX_LINES)
  const to = from + shown.length - 1
  // 只有起点时把那一行自己当成整段(`endLine` 缺省的语义,同 ToolFileRef)。
  const fs = focus?.startLine ?? 0
  const fe = focus?.endLine ?? fs
  // 逗号写法落下来的离散行号集合 —— 有它时按"在不在这个集合里"判高亮,不按 fs..fe 那段
  // 连续区间(两者互斥,见 Focus 的注释)。
  const focusLines = focus?.lines ? new Set(focus.lines) : null
  const rows = shown
    .map((l, i) => {
      // ⚠️ 行号是**真实行号**(`from + i`),不是这一屏里的第几行。窗口挪走之后还从 1 数,
      //    那个数字就成了假的 —— 而人拿它跟电脑上的编辑器对行,对不上比没有更糟。
      const n = from + i
      const on = focusLines ? (focusLines.has(n) ? ' is-focus' : '') : fs && n >= fs && n <= fe ? ' is-focus' : ''
      return `<span class="fview__ln${on}">${n}</span><span class="fview__code${on}">${esc(l) || '&nbsp;'}</span>`
    })
    .join('')
  // 两头都要说。**只说下面截了多少**的话,窗口一旦挪走,上面凭空少掉的几千行是无声的,
  // 而这一屏看起来就像"这个文件是从第 4180 行开始的"。
  const say = (t: string): string => `<p class="fview__say">${t}</p>`
  const before = from > 1 ? say(`上面还有 ${from - 1} 行 —— 完整的在电脑上。`) : ''
  const after = lines.length > to ? say(`还有 ${lines.length - to} 行没画出来 —— 完整的在电脑上。`) : ''
  return `${before}<div class="fview__src">${rows}</div>${after}`
}
