// 复制到剪贴板 —— 手机上这件事比电脑上更值钱,而此前**一处都没有**。
//
// 电脑端有两颗(App.tsx 的 `CopyButton`):她整条回话一颗、每个代码块一颗,都是 hover 才浮
// 出来。手机上没有 hover,所以两颗都**常驻** —— 这是这一处必须和电脑端长得不一样的地方,
// 不是疏忽。它们该有多小、摆在哪,见 style.css 里 `.mdcopy` / `.msgcopy` 那两节。
//
// 为什么不能只靠"长按选中文字":手机上跨段落选文本要拖两个把手,而她的回话里最常要带走的
// 恰恰是**一整块代码**(横向还滚得动,选起来更难)。这也是为什么代码块那颗比气泡那颗重要。
//
// ⚠️ **两条路都要留。** `navigator.clipboard` 只在**安全上下文**里存在:主屏那个图标走的是
// https(装了 CA),而开发时在电脑浏览器上开 `http://内网IP:端口` 就不是安全上下文 ——
// 那时 `navigator.clipboard` 整个是 `undefined`,不是抛错。少了下面那条老路,表现是"点了
// 没反应",而且只在开发机上复现。

/**
 * 复制一段文字。**永远不抛** —— 调用方拿 boolean 决定给什么反馈。
 *
 * @returns 真的进剪贴板了没有。
 */
export async function copyText(text: string): Promise<boolean> {
  if (!text) return false
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 权限被拒 / 不在用户手势里 —— 掉到下面那条老路再试一次。
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    // ⚠️ `readonly` 是给 iOS 的:不加的话点一下会把软键盘顶起来(而这一下的手势本来是
    //    "点了一颗复制键")。`position: fixed` + 负坐标让它不参与布局、也不滚动页面。
    ta.setAttribute('readonly', '')
    ta.style.cssText = 'position:fixed;top:-9999px;left:0;opacity:0'
    document.body.appendChild(ta)
    ta.select()
    ta.setSelectionRange(0, text.length)
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  } catch {
    return false
  }
}

/**
 * 点了之后那一下反馈。**不弹任何东西** —— 一个 toast 会盖住她刚说的话,而这一下人本来就
 * 盯着自己按的那颗键;让那颗键自己变成 ✓ 就够(同电脑端 `CopyButton` 的做法)。
 *
 * 失败时变成 ✗ 而不是"什么都不发生"。"点了没反应"是这份代码库反复栽过的那类坑。
 */
const FLASH_MS = 1400

export function flashCopied(btn: HTMLElement, ok: boolean): void {
  btn.classList.remove('is-copied', 'is-failed')
  btn.classList.add(ok ? 'is-copied' : 'is-failed')
  btn.setAttribute('aria-label', ok ? '已复制' : '没复制成')
  window.setTimeout(() => {
    btn.classList.remove('is-copied', 'is-failed')
    btn.setAttribute('aria-label', '复制')
  }, FLASH_MS)
}

/**
 * 把一块区域里的复制键接上。**用委托、只挂一次** —— 对话那块每来一个 token 就整片重画,
 * 给每颗键单独挂监听等于每秒钟挂上百次、还全是死的(同 `wireToolToggles`)。
 *
 * ⚠️ **两处都要挂**:对话那块(chat-view 的 paintChat),以及点开一份 .md 的预览
 * (file-view 的 paintMarkdown)—— 两处走的是同一个 `mdHtml`,所以两处都会长出代码块
 * 那颗键。漏挂哪一处,那一处的键就是"点了没反应"。
 *
 * @param textAt 整条回话那颗按下去时拿**那颗按钮**去问原文;没有这种键的地方(比如文件
 *   预览)传个永远返回 undefined 的就行。传函数而不是数组:`lines` 每来一个 token 就换一个
 *   新数组,闭包抓住的那份很快就是旧的(而"复制到的是上一版"这种错,点下去看不出来)。
 *
 *   ⚠️ 收的是**按钮**,不是下标 —— 下标得写进 `data-i`,而那会让同一条消息的 HTML 随它在
 *   数组里的位置变。对话满了之后每来一句就整体左移一格,于是**每一行的 HTML 都变了**,
 *   chat-view 那边的增量重画(`syncRows`)就全部退化成重建。谁在第几行由调用方自己从 DOM
 *   上数(它本来就知道自己把行画在哪个容器里)。
 */
export function wireCopy(box: HTMLElement, textAt: (btn: HTMLElement) => string | undefined): void {
  if (box.dataset.wiredCopy === '1') return
  box.dataset.wiredCopy = '1'
  box.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement | null)?.closest('[data-copy]') as HTMLElement | null
    if (!btn) return
    // ⚠️ 这一下**必须拦住**:代码块那颗键在工具卡里也可能出现,而工具卡的展开/收起是挂在
    //    同一块 box 上的另一条委托 —— 不拦的话"复制一下"顺手把整张卡折起来。
    e.stopPropagation()
    e.preventDefault()
    let text: string | undefined
    if (btn.dataset.copy === 'code') {
      // 代码块:正文就在旁边那个 `pre` 里(按钮和它是兄弟,见 md.ts 的 addCodeCopy)。
      //
      // ⚠️ ```mermaid 那种没有 `pre` —— 它已经被换成一张 SVG 了(mermaid.ts 的
      //    `hydrateMermaid`),源码留在图上的 `data-mermaid-src` 里。**这颗键照挂**:
      //    她画的图常常是要贴进文档里的,只能看不能拿是半个功能(同电脑端 App.tsx 那处)。
      //    不认这条属性的话表现是"点了复制,粘出来是空的"。
      const box = btn.parentElement
      text =
        (box?.querySelector('pre') as HTMLElement | null)?.innerText ??
        (box?.querySelector('[data-mermaid-src]') as HTMLElement | null)?.dataset.mermaidSrc
    } else {
      text = textAt(btn)
    }
    void copyText(text ?? '').then((ok) => flashCopied(btn, ok))
  })
}
