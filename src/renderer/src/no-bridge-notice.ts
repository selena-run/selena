// ─────────────────────────────────────────────────────────────────────────────
// 没有 preload 桥时的说明页 —— 唯一一个**零 import、纯 DOM** 的渲染层模块。
// ─────────────────────────────────────────────────────────────────────────────
//
// 它存在的原因很具体:Selena 的渲染层代码可能被加载进一个**没有 preload 的** WebContents。
// 最常见的一条是预览面板 —— 它的 `WebContentsView`(见 `main/preview.ts`)刻意
// `contextIsolation: true / sandbox: true / nodeIntegration: false` **且不给 preload**:
// 那块视图会加载任意 localhost 页面,给它桥等于把整个 IPC 面递给被预览的页面,是安全灾难。
// 所以「预览里没有 window.api」不是 bug,是设计;要修的是**没桥时不能白屏**。
//
// 为什么必须零 import:`App.tsx` 那条依赖链上的 `ui-shared.tsx` 在**模块顶层**就执行
// `defaultKeybindings(window.api.platform)` —— 那是**故意**的早爆设计(桥必须在 import 之前立好,
// 好几个测试的注释都钉着这条),不能改成 `?.` 把爆点往后推。既然爆在 import 阶段,说明页就
// 一个 import 都不能有,否则它自己也会被同一颗地雷带走(ESM 的静态 import 会被提升到最前面执行)。
//
// 也不用 React:同理 —— 少一条依赖就少一次「哪天有人往里加了 import」的机会。纯 DOM 够了。

/** 说明页文案里那个「就是它」的端口/地址,单独拎出来免得正文里散着几份。 */
const DEV_PORT = 5173

/**
 * 在 `root` 里画一张说清状况的卡片(会先清空它)。
 *
 * 文案面向的是**这台机器的主人**(工程师),所以给的是真话和可执行的下一步,不是
 * 「出错了,请重试」。最后一段是这次真实踩到的那一脚:
 * macOS 上 `localhost` 优先解析成 IPv6 `::1`,而 electron-vite 的 renderer server 正好绑
 * `[::1]:5173`;项目自己的 dev server 绑 `0.0.0.0`/`127.0.0.1` 的 5173。两边端口一样、
 * 协议栈不同 ⇒ 预览打开 `http://localhost:5173` 拿到的是**Selena 自己的界面**,而项目在
 * `http://127.0.0.1:5173`。那正是「预览白屏 + Cannot read properties of undefined (reading 'platform')」的成因。
 */
export function renderNoBridgeNotice(root: HTMLElement): void {
  root.textContent = ''

  const card = document.createElement('div')
  card.setAttribute('data-testid', 'no-bridge-notice')
  card.style.cssText = [
    'max-width:40rem',
    'margin:12vh auto 0',
    'padding:1.5rem 1.75rem',
    'border-radius:14px',
    'border:1px solid rgba(128,128,128,.35)',
    'background:rgba(128,128,128,.08)',
    'font:14px/1.7 -apple-system,BlinkMacSystemFont,"Helvetica Neue",sans-serif',
    // 深浅色都能读:不写死颜色,跟着系统的 canvas/canvastext 走。
    'color:canvastext',
    'box-sizing:border-box'
  ].join(';')

  const h = document.createElement('h1')
  h.textContent = '这个页面不是你的项目 —— 它是 Selena 自己的界面'
  h.style.cssText = 'margin:0 0 .75rem;font-size:1.1rem;font-weight:600'
  card.append(h)

  for (const text of [
    'Selena 的界面代码被加载起来了,但它没有连上 Selena 的主进程(没有 window.api 这座桥)。' +
      '没有桥就没有项目、对话和文件,所以它只能停在这儿 —— 这不是你的代码坏了。',
    `十成九是这么来的:预览面板打开了 http://localhost:${DEV_PORT},而那个地址此刻是 Selena 自己的开发服务器。`
  ]) {
    const p = document.createElement('p')
    p.textContent = text
    p.style.cssText = 'margin:0 0 .75rem'
    card.append(p)
  }

  // 文本与行内代码交替拼 —— 念下来是一句完整的话,又不用碰 innerHTML。
  const fix = document.createElement('p')
  fix.style.cssText = 'margin:0 0 .5rem'
  for (const part of [
    '如果你的项目也在 ',
    code(String(DEV_PORT)),
    ' 端口上跑 dev server:macOS 上 ',
    code('localhost'),
    ' 会优先解析成 IPv6 ',
    code('::1'),
    ',而 electron-vite 的 renderer server 正好绑在 ',
    code(`[::1]:${DEV_PORT}`),
    ' —— 于是预览拿到的是 Selena。把地址换成 ',
    code(`http://127.0.0.1:${DEV_PORT}`),
    ' 就是你的项目了。'
  ]) {
    fix.append(part)
  }
  card.append(fix)

  root.append(card)
}

/** 一小段等宽的行内代码。`<code>` 在这个页面里没有样式表可依,所以自带最小装饰。 */
function code(text: string): HTMLElement {
  const el = document.createElement('code')
  el.textContent = text
  el.style.cssText =
    // ⚠️ 字体栈这里**只能写字面量**,不能 `var(--font-mono)` —— 见上面那句:这个页面
    //    没有样式表可依,token 压根没定义,var() 会 invalid-at-computed-value 然后什么
    //    都不生效。所以它是 styles.css `--font-mono` 的一份手抄本,改那边记得带上这里。
    //    (两处终端有 `skins/term-theme.ts` 可以共用,这里连那个模块都不该引 ——
    //     bridge 都没了的降级页面,依赖越少越好。)
    'font-family:"Fira Code Retina","Fira Code",ui-monospace,SFMono-Regular,Menlo,monospace;' +
    'font-size:.92em;padding:.05em .3em;border-radius:4px;background:rgba(128,128,128,.18)'
  return el
}
