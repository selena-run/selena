// monaco-editor 0.56 那次深路径大搬家(见 monaco.ts 顶上的迁移记)之后,专门补的一支验收 ——
// 守的是升级计划文档自己写下的那句话:「这两批内部入口路径若改名,表现是『编辑器能开,但
// 快捷键和补全静默消失』——typecheck 和单测都抓不到」。
//
// 这句话拆开是两件事,分别对应新拆出来的两个入口:
//   ① `monaco-editor/features/register.all` —— 编辑器自己的 ~59 个标准 contrib(查找框、
//      右键菜单……)。这批要是没接上,**编辑器本身照样打得开**(内容渲染是 editor.api 那条
//      单独的路),Cmd+F 按下去却什么都不出 —— 症状极度安静,截图看不出少了什么,只有
//      "按下去没反应"这一件事。M1/M2 守它。
//   ② `monaco-editor/languages/features/<lang>/register` —— worker 撑起来的富语言服务
//      (补全、诊断……)。断的症状同样安静:语法高亮(Monarch,走另一条 definitions/ 入口,
//      已经被 skin-js-surfaces-probe 的 JS4/JS5 验过)照样上色,补全窗口却永远不出现。
//      M3/M4 分别守 css / html 这两个 worker。
//
// ⚠️ **不单独再补一条 json 的**:json 和 css/html 用的是同一份 `languages/features/<lang>/
//    register` 模板,唯一变量是 lang 这个字符串 —— 三选二已经把"这个模板本身接对了"这件事
//    证明到位,第三条只是把同一个断言换个文件名重跑一遍,买不到新的置信度。
//
// ── 2026-10-22 追加 M5/M6:monaco 被**外部化**之后 ───────────────────────────────
// monaco 整个 barrel 现在由另一趟构建打成 `out/renderer/vendor/monaco.js`
// (理由见 `src/renderer/vendor/monaco.ts` 和 `vite.vendor.config.ts` 的文件头)。
// 这给上面那四条照不到的地方开了两个新口子,各补一条:
//   · 样式表变成跨构建的一条写死 <link> —— 断了编辑器照样能用,只是没样式(M5)
//   · 外部化这件事本身可能被静默撤掉 —— 功能全对,只是构建慢回去(M6)
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/monaco-contrib-probe.mjs

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { api, check, eq, group, launchApp, ok, report, sleep, until, clickPanelToggle } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('monaco-editor 0.56 · register.all 的 contrib + css/html 的 worker 补全')

const P = projects()

// M1/M2 的靶子:NEEDLE 出现三次(第一行一次,第二行两次),专挑一个不会被 Monarch 当
// 关键字上色的名字,免得和高亮撞出无关的视觉噪音。
const TS_FILE = 'sample.ts'
writeFileSync(
  join(P.dirA, TS_FILE),
  ["export const NEEDLE = 1", "export const other = NEEDLE + NEEDLE", ''].join('\n')
)

// M3 的靶子:光标停在空规则体里,打字触发 css worker 的属性补全。
const CSS_FILE = 'style.css'
writeFileSync(join(P.dirA, CSS_FILE), '.box {\n  \n}\n')

// M4 的靶子:光标停在 body 里,打一个 `<` 触发 html worker 的标签补全。
const HTML_FILE = 'page.html'
writeFileSync(join(P.dirA, HTML_FILE), '<body>\n  \n</body>\n')

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': { version: 1, tabs: [], activeTabId: null }
  }
})
const page = M.page
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

await clickPanelToggle(page, '展开预览')
await page.waitForSelector('.pane--preview .tab--code.is-active', { timeout: 10_000 })

/** 点文件树里的一行,等 Monaco 真的挂上去,把光标钉在第 1 行第 1 列。
 *
 * ⚠️ 聚焦不能点 `.view-lines`(整个可视区域的容器)—— 它的包围盒比实际文字高得多
 *    (三行文件配一个几百像素高的编辑器),`locator.click()` 点的是包围盒**中心**,
 *    对空文件那会儿这一下必然落在最后一行**之后**的空白里,Monaco 把它算成"点在末行
 *    末尾"。第一版就是栽在这儿:光标压根没去第 1 行,`ArrowDown` 自然也没落在预想的
 *    第 2 行,CSS/HTML 那两条 worker 的补全因此在错误的语法位置上触发。改点第一个
 *    `.view-line`(单行,渲染出来的第一行文字)+ `Home`,不依赖包围盒几何。 */
async function openFile(name) {
  await page.click(`.ftree__row:has-text("${name}")`)
  // .html 走的是 selena-preview: 那条管道,点开**直接是预览**,不是 Monaco(和 .md 同款,
  // 见 html-preview-probe 的 H1)—— 得再点一下「源码」切回编辑器,H7 就是这个来回切的判据。
  await sleep(300)
  // 2026-09-15 这颗切换按钮收成了图标,不再有文字 —— 两套皮(md/html)的 title 里都带
  // 「源码」两个字,按 `title*=` 找,ts/css 那两种没有这颗按钮,匹配数天然是 0。
  const srcBtn = page.locator('.pane__header-btn[title*="源码"]').first()
  if (await srcBtn.count()) await srcBtn.click()
  await page.waitForSelector('.editor__monaco .monaco-editor', { timeout: 15_000 })
  // 首帧之后还要一拍,worker 才连上、Monarch 才上完色(和 JS4 同一条注释)。
  await sleep(800)
  await page.locator('.editor__monaco .view-line').first().click()
  await page.keyboard.press('Home')
}

/** 前一条用例断言失败时,`check()` 会在抛出的那一行截停 —— 后面那句收尾的 `Escape`
 * 跟着被跳过,查找框/补全窗口/右键菜单就会带着开着的状态漏到下一条用例里。每条用例开头
 * 先清一遍,不依赖"上一条一定收得干净"(同 helm-ag-probe 的 closeHelm 那条纪律)。 */
async function closeOverlays() {
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await sleep(150)
}

// ─────────────────────────────────────────────────────────────────────────────
// M1 ★★ Ctrl/Cmd+F 开出查找框,而且真的报出命中数 —— register.all 里的 FindController
// ─────────────────────────────────────────────────────────────────────────────
//
// 只验"框出现了"还不够:框可以是一段孤零零的 DOM(比如样式没接上,或者组件本身没死但
// 后面那条搜索链断了),真正要紧的是它接到了 Monaco 的搜索模型上 —— 判据取
// `.matchesCount` 那句「1 of 2」之类的文本,它只有搜索真的跑过一遍才会有内容。
await check('M1', '★★ Ctrl/Cmd+F 开出查找框,搜 NEEDLE 报出 3 处命中', async () => {
  await openFile(TS_FILE)
  eq(await page.locator('.find-widget.visible').count(), 0, '前置:查找框还没开')

  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+f' : 'Control+f')
  await page.waitForSelector('.find-widget.visible', { timeout: 8000 })
  await page.keyboard.type('NEEDLE')
  await until(
    async () => /of 3/.test((await page.locator('.find-widget .matchesCount').textContent()) ?? ''),
    { label: '命中数落地成「… of 3」', timeout: 8000 }
  )
  const count = await page.locator('.find-widget .matchesCount').textContent()
  ok(/of 3/.test(count ?? ''), `NEEDLE 在文件里出现三次,查找框报的数(实际「${count}」)`)
  await page.keyboard.press('Escape')
})

// ─────────────────────────────────────────────────────────────────────────────
// M2 ★★ 右键真的弹出 Monaco 自己的菜单 —— register.all 里的 ContextMenuController
// ─────────────────────────────────────────────────────────────────────────────
//
// 菜单挂在 `.context-view`(body 底下,不在 `.monaco-editor` 子树里),这正是它容易被
// "编辑器打得开就当补全 OK"这类粗糙判据放过的原因 —— 编辑器本身的 DOM 完全正常,唯独
// 缺一棵挂在别处的树。断言至少有一条可点的菜单项,不锁具体文案(Monaco 内建菜单项的文案
// 会随版本换、也会随语言服务是否接上而增减)。
await check('M2', '★★ 右键弹出 Monaco 的右键菜单(挂在 .context-view 底下)', async () => {
  await closeOverlays()
  eq(await page.locator('.monaco-menu').count(), 0, '前置:菜单还没开')
  await page.locator('.editor__monaco .view-line').first().click({ button: 'right' })
  await page.waitForSelector('.monaco-menu', { timeout: 8000 })
  const items = await page.locator('.monaco-menu .action-item').count()
  ok(items > 0, `菜单里至少有一条可点的项(实际 ${items} 条)`)
  await page.keyboard.press('Escape')
  await page.waitForSelector('.monaco-menu', { state: 'detached', timeout: 4000 })
})

// ─────────────────────────────────────────────────────────────────────────────
// M3 ★★ css worker:补全窗口真的弹出来,而且列出的是 css 属性
// ─────────────────────────────────────────────────────────────────────────────
await check('M3', '★★ .css 里打 col ⇒ 补全窗口出 color', async () => {
  await closeOverlays()
  await openFile(CSS_FILE)
  // ⚠️ 不能用 Monaco 自带的「跳到行」(Ctrl/Cmd+G):这个键位在这个 app 里被 C-g 那条
  //    全局取消链占了(见 App.tsx 的 cancel-stack),打到 Monaco 手里的概率不稳。
  //    光标默认就停在第 1 行开头,一步 ↓ 落到第 2 行(空规则体那一行)就够。
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('End')
  await page.keyboard.type('col')
  await page.waitForSelector('.suggest-widget.visible', { timeout: 8000 })
  const rows = await page.locator('.suggest-widget .monaco-list-row').allTextContents()
  ok(
    rows.some((r) => /^color\b/.test(r.trim())),
    `补全列表里有 color(实际 ${JSON.stringify(rows.slice(0, 6))})`
  )
  await page.keyboard.press('Escape')
})

// ─────────────────────────────────────────────────────────────────────────────
// M4 ★★ html worker:补全窗口真的弹出来,而且列出的是标签名
// ─────────────────────────────────────────────────────────────────────────────
await check('M4', '★★ .html 里打 <di ⇒ 补全窗口出 div', async () => {
  await closeOverlays()
  await openFile(HTML_FILE)
  // 同 M3:不借道 Ctrl/Cmd+G,一步 ↓ 落到第 2 行(body 里那一行空行)。
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('End')
  await page.keyboard.type('<di')
  await page.waitForSelector('.suggest-widget.visible', { timeout: 8000 })
  const rows = await page.locator('.suggest-widget .monaco-list-row').allTextContents()
  ok(
    rows.some((r) => /\bdiv\b/.test(r)),
    `补全列表里有 div(实际 ${JSON.stringify(rows.slice(0, 6))})`
  )
  await page.keyboard.press('Escape')
})

// ─────────────────────────────────────────────────────────────────────────────
// M5 ★★ monaco 的样式表真的加载了 —— 外部化(2026-10-22)之后新出现的失败形态
// ─────────────────────────────────────────────────────────────────────────────
//
// monaco 现在是**另一趟构建**打出来的 `out/renderer/vendor/monaco.js`,它那 337KB 的 CSS
// 落在 `out/renderer/vendor/monaco.css`,而 lib 模式**不生成任何加载它的代码** ——
// 加载它的是 `electron.vite.config.ts` 的 `vendorCssLink()` 往 index.html 写死的一条 <link>。
//
// ⚠️ 这条链断掉的时候,上面 M1~M4 **全是绿的**:`.find-widget.visible` / `.suggest-widget.visible`
//    那个 `visible` 是 JS 加的类名,不是 CSS 给的;补全列表的文本也照样读得到。
//    也就是说"编辑器能用"和"编辑器长得对"是两件事,前四条一条都盖不住后者。
//    实测对照组:删掉 out/renderer/vendor/monaco.css,M1~M4 四条全绿,只有这一条红。
//
// 判据取**计算值**而不是"类名在不在"(只改字色的激活态在同色相皮下隐形:
// 只验 DOM 在不在的探针会全绿)。两个量各守一半:
//   · `.view-line` 的 position —— 有 CSS 是 absolute,没有就是浏览器默认的 static。
//     这是整个编辑器布局的地基,也是"没样式"最直观的那个后果(所有行堆在一起)。
//   · 一个现造的 codicon 元素的 font-family —— 守的是 @font-face 那一块,
//     也就是那枚被内联成 data URI 的 codicon 字体真的进了 CSS(图标都是它画的)。
//
//     ⚠️ class 必须是 `codicon codicon-<名字>` 两个,不能只写 `codicon`。把字体挂上去的
//        规则是 `.codicon[class*=codicon-]{font: 16px/1 codicon …}` —— 光 `.codicon`
//        选不中它,算出来的是 body 继承下来的那串 `-apple-system, …`,于是这条断言
//        **在 CSS 完全正常的情况下也红**(2026-10-22 第一版就是这么红的)。
//        这是个假阴性,方向上无害,但它会把 M5 变成一条永远得手动解释的噪声。
await check('M5', '★★ vendor/monaco.css 真的生效(position + codicon 字体两个计算值)', async () => {
  await closeOverlays()
  await openFile(TS_FILE)
  const r = await api(page, () => {
    const line = document.querySelector('.editor__monaco .monaco-editor .view-line')
    const probe = document.createElement('span')
    probe.className = 'codicon codicon-chevron-right'
    document.body.appendChild(probe)
    const font = getComputedStyle(probe).fontFamily
    probe.remove()
    return { hasLine: !!line, position: line ? getComputedStyle(line).position : null, font }
  })
  ok(r.hasLine, '前置:editor 里有 .view-line')
  ok(r.position === 'absolute', `.view-line 的 position = ${r.position}(要 absolute;没 CSS 时是 static)`)
  ok(/codicon/i.test(r.font), `.codicon 的 font-family = ${JSON.stringify(r.font)}(要含 codicon)`)
})

// ─────────────────────────────────────────────────────────────────────────────
// M6 ★★ monaco 确实还在 vendor 外面 —— 防"优化被谁顺手撤了,而没人会发现"
// ─────────────────────────────────────────────────────────────────────────────
//
// 外部化那条规则(`electron.vite.config.ts` 的 `VENDOR_EXTERNAL_FILES`)一旦不命中
// —— 路径拼错、barrel 挪窝、插件被注释掉 —— monaco 就原样打回 renderer 里:
// **功能全对,上面五条全绿**,只是 renderer 构建从 7.9s 退回 21s,而没人会每天盯着秒表。
// 这种退化只有在产物形状这一层才看得见。
//
// 认的是 monaco 核心注册服务时用的那几个名字:它们是运行时的字符串,压缩改不掉,我们自己的代码也不写。
// 不数「有几个 chunk 引了 vendor」—— 用到编辑器的面板各自懒加载,那个数跟着拆包走,多少都对。
// vendor 那边也要认得出同样的记号:monaco 升级改了名,这条得当场红,不能从此恒绿。
const MONACO_CORE = ['codeEditorService', 'contextKeyService', 'standaloneThemeService']
await check('M6', '★★ monaco 只在 vendor 里,renderer 自己的 chunk 里没有第二份;CSS 的 <link> 也在', async () => {
  const chunks = (sub) => {
    const dir = new URL(`../out/renderer/${sub}/`, import.meta.url)
    return readdirSync(dir)
      .filter((f) => f.endsWith('.js'))
      .map((f) => ({ f, code: readFileSync(new URL(f, dir), 'utf8') }))
  }
  const assets = chunks('assets')
  const inside = assets.filter(({ code }) => MONACO_CORE.some((k) => code.includes(k))).map(({ f }) => f)
  ok(inside.length === 0, `renderer 的 chunk 里没有 monaco 核心(实际带着的:${inside.join(', ') || '无'})`)
  const vendor = chunks('vendor')
  const lost = MONACO_CORE.filter((k) => !vendor.some(({ code }) => code.includes(k)))
  ok(lost.length === 0, `上面那几个记号在 vendor 里都找得到(找不到的:${lost.join(', ') || '无'})`)
  const users = assets.filter(({ code }) => code.includes('../vendor/monaco.js')).map(({ f }) => f)
  ok(users.length > 0, `有 chunk 引 ../vendor/monaco.js(${users.join(', ') || '一个都没有'})`)

  const html = readFileSync(new URL('../out/renderer/index.html', import.meta.url), 'utf8')
  ok(html.includes('./vendor/monaco.css'), 'index.html 里有 ./vendor/monaco.css 那条 <link>')
  // 顺序也要钉:它必须排在应用自己那张样式表**之前**,否则 monaco 的内建样式会压过皮肤。
  // 这一条单独存在的理由是它的坏法极淡 —— 编辑器周边几处颜色/边框不对,截图和 review 都看不出来。
  const links = [...html.matchAll(/<link rel="stylesheet"[^>]*href="([^"]+)"/g)].map((m) => m[1])
  ok(
    links[0] === './vendor/monaco.css',
    `第一张样式表应该是 vendor/monaco.css,实际顺序:${JSON.stringify(links)}`
  )
})

await M.app.close()
process.exit(report() ? 0 : 1)
