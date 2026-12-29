// ⚠️ github-markdown-css 必须**在这个文件**里 import(经由下面的 `./vendor-github-markdown.css`)。
//
// 它给的是 md 正文的排版(间距/字号阶/表格边框),颜色我们自己在 styles.css 里按 token 重上
// (`.markdown-body { color: var(--text) }` 那一批)。P3-7 ①(见
// 设计文档,2026-09-06)之前,两边靠"同特异度、谁在后面谁赢"
// 硬顶着——`./vendor-github-markdown.css` 把 github 的表关进一个具名 cascade layer
// (`@import ... layer(github)`),而 styles.css 留在未分层状态;CSS 的规则是**未分层规则
// 永远赢过任何分层规则,不论谁先出现**,所以下面这两行的**先后顺序不再影响谁赢**
// (细节、以及为什么只需要这一个 layer 名字见 vendor-github-markdown.css 自己的头注)。
//
// 但顺序依然不能删掉这一条限制:必须在**这个文件**里 import,不能挪回 `App.tsx`。原来这一句
// 写在 App.tsx 里时,App 是下面 `import('./App')` **动态**拉进来的,于是它落进 `App-*.css`
// 这个分包,由 Vite 在运行时往 <head> 追加 <link>——排在入口 CSS(styles.css + skins)**后面**。
// 这不是特异度问题(layer 已经解决了那个),是**加载时机**问题:入口先渲染的那一刻,
// `App-*.css` 那个 <link> 可能还没到,md 预览会有一闪而过的"github 默认样式"再被盖掉的
// 视觉抖动。实测(`e2e/labs/_mdview-cascade-probe.mjs`,拿 out/renderer 的真构建产物按
// index.html 的真实注入顺序复现,像素 skin,6/6 token 曾经被完全盖掉)记录的是**旧的**、
// 纯靠顺序硬顶时代的现场;layer 修好之后即使真的又出现"谁先到"的情况,赢家也不会变,
// 但**入口包**仍然是唯一保证"和 styles.css 同时到位、没有先后抖动"的位置,所以这条限制留着。
import './vendor-github-markdown.css'
import './styles.css'
import { effectiveSkinId } from './skins'
import { bootSkins } from './skins/inject'
import { renderNoBridgeNotice } from './no-bridge-notice'
import { trafficLightGeometry } from '../../shared/traffic-lights'
import { installCodePaletteAttr } from './skins/code-palette'
import { breakStreak } from './command-chain'
import { startCommandArgs } from './prefix-arg'

// Expose the host OS to CSS (macOS gets a frosted title bar + traffic-light inset).
document.documentElement.dataset.platform = window.api?.platform ?? ''

// 红黄绿灯组右缘(macOS 26 起灯从 12/20 变成 14/23,右缘 68 → 76)。styles.css 里给灯让位的两处
// padding-left 都由它推,不再各写一个死数。非 mac 不盖 —— 那两条规则本来就只在 darwin 下生效。
if (window.api?.platform === 'darwin') {
  document.documentElement.style.setProperty(
    '--tl-right',
    `${trafficLightGeometry(window.api.osVersion ?? '').rightEdge}px`
  )
}

// ─── 开机配色:在挂 React **之前**同步盖上 ────────────────────────────────────────
//
// 治「选了点阵皮,启动先闪一段 Selena 浅色再变深」。三段成因和为什么走 preload 而不是内联
// <script>/localStorage,写在 `shared/skin-boot.ts` 顶上。这里只做一件事:把主进程经 argv
// 送来的结论**在第一帧之前**落到 <html> 上。
//
// ⚠️ 位置要紧:必须在下面那个 `import('./App')` 之前。App 的 useEffect 是首帧画完之后才跑的,
//    而这一句是模块顶层 —— 中间没有任何一次绘制。
// ⚠️ 只在 theme 是 light/dark 时才盖 data-theme。'auto' 要把决定权交回媒体查询(而媒体查询
//    本来就在第一帧生效,'auto' 这一档压根没有闪白问题)—— 盖一个 data-theme='auto' 上去
//    命中不上任何一块表,反而把 :root:not([data-theme='light']) 那条路走歪。
// ⚠️ App() 里 skinId/theme 的 useState 初值也读同一个 `window.api.boot`,否则首帧之后那个
//    effect 会拿 DEFAULT_SKIN_ID 把这里盖的值**改回去**,闪白照旧(只是换了个成因)。
const boot = window.api?.boot
// 无条件摘(没有 preload 桥的那条路也要摘,否则 body 一直不铺底)—— 理由见 index.html 顶上。
document.documentElement.removeAttribute('data-booting')
if (boot) {
  // 盖的是**实际生效**的那套:存档里的皮此刻不在目录里(插件停用 / 卸载)时画 selena。
  document.documentElement.dataset.skin = effectiveSkinId(boot.skinId)
  if (boot.theme !== 'auto') document.documentElement.dataset.theme = boot.theme
  // 存档里是插件皮:它的 CSS 要等下面 bootSkins 一次 invoke 才进来,这段时间 data-skin 还是
  // selena。先用主进程解好的底色顶住 body,注入完 applySkin 会摘掉这条(skins/inject.ts ③)。
  if (boot.bg) document.documentElement.style.setProperty('--bg', boot.bg)
}
// 代码块高亮的配色档(`data-code-palette`,见 skins/code-palette.ts):皮的 CSS 是上面静态
// import 进来的,这时 `--code-*` 已经读得到;之后跟着 selena:themechange / 系统明暗重算。
// 主窗口和秘书独立 view 都走这里,两边一次装好。
installCodePaletteAttr()

// ─── 拖文件进窗口的兜底闸门(2026-08-18,给输入框加拖入时补的) ──────────────────
//
// 浏览器对"把文件拖进页面"的**默认动作是导航到那个文件**。在 Electron 里这一下就是整个界面
// 被那份文件的内容替掉 —— 应用没了,而且没有后退键可按,只能重启。输入框接了拖入之后人一定
// 会往窗口各处拖(拖偏一点、拖到时间线上、拖到设置页),所以这道闸门必须在**窗口级**:
// 各个投放区自己拦自己那一份,拦不住的由这里咽掉,什么都不发生。
//
// · 只管 `Files` 那种拖动 —— 界面内部的拖动(标签换位、run-popover、拖选文字)types 里
//   没有 Files,一律不碰,否则会把它们的投放能力一起掐掉。
// · dragover 也要拦:不拦浏览器就不把这块当投放目标,`drop` 压根不会来,咽不掉。
for (const type of ['dragover', 'drop'] as const) {
  window.addEventListener(type, (e: DragEvent) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) e.preventDefault()
  })
}

const root = document.getElementById('root')
if (!root) {
  throw new Error('未找到根节点 #root')
}

// ⌃U 的参数在每一条命令进门时取一次。要排在两个入口订阅命令之前(理由在 prefix-arg.ts)。
if (window.api) startCommandArgs(breakStreak)

// ─── 没有 preload 桥就不要去挂 App(2026-08-23,预览白屏那次)────────────────────
//
// ★ 这里的 `import('./App')` **必须是动态的**,静态 import 换不出同样的效果:ESM 的静态 import
//   会被提升到模块最前面执行,`App.tsx` 的依赖链上 `ui-shared.tsx` 在**模块顶层**就跑
//   `defaultKeybindings(window.api.platform)` —— 于是下面这个 if 还没轮到执行,页面已经炸了
//   (`Cannot read properties of undefined (reading 'platform')`,整棵树都没挂上,纯白)。
//   ⚠️ `ui-shared` 那句**不许**改成 `window.api?.platform`:它是**故意**的早爆设计(桥必须在
//   import 之前立好,好几个测试的注释都钉着这条),改成 `?.` 只是把爆点推到 App.tsx 和每一次
//   IPC 调用上,还顺手把问题盖住。所以在这儿分流,而不是在那儿容错。
//
// 什么时候真的没有桥:渲染层代码被加载进一个**没有 preload** 的 WebContents。预览面板就是这样
// (`main/preview.ts` 刻意不给它 preload —— 那块视图会加载任意 localhost 页面,给桥等于把整个
// IPC 面递出去)。加上 macOS 的 `localhost` 优先解析 IPv6,预览打开 `http://localhost:5173`
// 拿到的正是 Selena 自己的 renderer,于是就有了那次白屏。详见 no-bridge-notice.ts。
if (!window.api) {
  renderNoBridgeNotice(root)
} else if (boot?.view === 'butler') {
  // 秘书独立 WebContentsView 的入口 —— 同一份 index.html/同一份构建产物,靠开机快照里的
  // `view: 'butler'` 分流挂 `<ButlerHub>` 而不是 `<App>`(main/butler-view.ts 的 attach()
  // 塞的这个字段)。动态 import 的理由和下面 `./App` 那支一样:`butler-standalone` 的依赖链
  // 上也有模块顶层就摸 `window.api` 的代码,必须等这个分支确认桥已经在之后才加载。
  void (async () => {
    // 和下面这批 import 并行:插件皮的目录 + CSS 那次 invoke 不排在 chunk 加载后面。
    const skinsReady = bootSkins(boot.skinId)
    const [{ StrictMode }, { createRoot }, { default: ButlerStandalone }, { ErrorBoundary }] = await Promise.all([
      import('react'),
      import('react-dom/client'),
      import('./butler-standalone'),
      import('./error-boundary')
    ])
    await skinsReady
    createRoot(root).render(
      <StrictMode>
        <ErrorBoundary reloadable>
          <ButlerStandalone />
        </ErrorBoundary>
      </StrictMode>
    )
  })()
} else {
  void (async () => {
    const skinsReady = boot ? bootSkins(boot.skinId) : Promise.resolve()
    const [{ StrictMode }, { createRoot }, { default: App }, { ErrorBoundary }] = await Promise.all([
      import('react'),
      import('react-dom/client'),
      import('./App'),
      import('./error-boundary')
    ])
    // 插件皮:等它的 CSS 注入完再挂 React(首帧就是那套皮);内置皮不等目录,立即落定。
    await skinsReady
    // 根部错误边界 —— 最后一道网。React 18+ 对未捕获的渲染异常是**卸载整棵树**,没有它就是一块
    // 纯白窗口,而目标用户没有 DevTools 也不知道该重启(设计文档 P1-6)。
    // 局部边界(对话/秘书/编辑器/待办)在 App.tsx 里,让一处崩不带走整个窗口。
    createRoot(root).render(
      <StrictMode>
        <ErrorBoundary reloadable>
          <App />
        </ErrorBoundary>
      </StrictMode>
    )
    // 首屏计时(只在 dev;生产构建里这一整块被 import.meta.env.DEV 编译掉)。
    // 配 `SELENA_BOOT_TRACE=1` 的主进程刻度一起看:主进程那串到 ready-to-show 就断了,
    // 而人眼看到界面是在这之后 —— 中间那段就在这条日志里。
    if (import.meta.env.DEV) {
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          const res = performance.getEntriesByType('resource')
          const svg = res.filter((r) => r.name.endsWith('.svg')).length
          console.warn(
            `[boot-ui] 首帧 t=${Math.round(performance.now())}ms  资源 ${res.length} 条(其中 svg ${svg})`
          )
        })
      )
    }
  })()
}
