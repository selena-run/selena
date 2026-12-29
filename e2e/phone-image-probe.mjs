// 手机上看得见对话里的图吗 —— 用户报「PWA 需要看到图片,当前看不到」。
//
// 为什么必须是 e2e:这条路横跨**四层**,每一层都可能是断点,而读代码看不出是哪一层 ——
// 冷底稿里的 `imageData[].id` → `/img/<id>` 那条 HTTPS 路由(带 Bearer)→ blob URL →
// `<img src>`。单测最多能钉住第一层。
//
// 2026-08-05 之后它还兼管**时间线的观感**:工具卡三形态、思考/清单/小结/恢复点/一轮结束
// 这几种节点、轨和点的中线、以及右滑返回 —— 那些在电脑上都只能靠真页面量。
// 2026-08-06 又加上**点开看大图**(PI5/PI6):浮层要盖住整屏、要复用同一条 blob、点背景要关得掉,
// 而且那一下不能顺手把外面的工具卡也点了 —— 最后这条是**事件相位**的事(捕获 vs 冒泡),
// 只有在真 DOM 上才量得准。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/phone-image-probe.mjs

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { launchApp, api, check, group, report, ok, eq } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const PORT = 47401
const ADDR = '127.0.0.1'

// 1×1 的真 PNG(不是占位字节 —— 要验的正是"浏览器真的解码出来了")
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64'
)
const ID = createHash('sha256').update(PNG).digest('hex') + '.png'

// 640×48 的横条(每 64px 一条竖纹,肉眼一数就知道有没有被裁)。**放大那一档需要一张真的宽图**:
// 上面那张 1×1 在任何屏幕上都比屏幕小,`canZoom` 恒为 false,那条路一次都走不到。
const WIDE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAoAAAAAwCAIAAAAO+lwoAAAB5ElEQVR42u3VAQkAQAgEQeN8CJMY9gtZwhzigAlGlot8f/V15erjz58/f/43/cMDBMCfP3/+/A2wAPjz58+fvwH2AAHw58+fP38DLAD+/Pnz52+APUAA/Pnz58/fAAuAP3/+/PkbYA8QAH/+/PnzN8AC4M+fP3/+BlgA/Pnz58/fAHuAAPjz58+fvwEWAH/+/PnzN8AC4M+fP3/+BtgDBMCfP3/+/A2wAPjz58+fvwH2AAHw58+fP38DLAD+/Pnz52+APUAA/Pnz58/fAAuAP3/+/PkbYA8QAH/+/PnzN8AC4M+fP3/+BlgA/Pnz58/fAHuAAPjz58+fvwEWAH/+/PnzN8AeIAD+/Pnz52+ABcCfP3/+/A2wBwiAP3/+/PkbYAHw58+fP38D7AEC4M+fP3/+BlgA/Pnz58/fAAuAP3/+/PkbYA8QAH/+/PnzN8AC4M+fP3/+BtgDBMCfP3/+/A2wAPjz58+fvwH2AAHw58+fP38DLAD+/Pnz52+APUAA/Pnz58/fAAuAP3/+/PkbYAHw58+fP/+L/gOkVD1DnrLmjwAAAABJRU5ErkJggg==',
  'base64'
)
const WIDE_ID = createHash('sha256').update(WIDE).digest('hex') + '.png'
const TAB = 'tab-img'

const state = {
  version: 1,
  activeTabId: TAB,
  tabs: [
    {
      id: TAB,
      title: '带图的一段',
      log: [
        // 落盘之后的形状:base64 已被 sealLog 丢掉,只剩 {mediaType,id} 引用
        {
          id: 1,
          kind: 'user',
          text: '看这张图',
          images: 2,
          imageData: [
            { mediaType: 'image/png', id: ID },
            { mediaType: 'image/png', id: WIDE_ID }
          ]
        },
        { id: 2, kind: 'assistant', text: '收到,我先跑一下构建再改那个文件。' },
        // 工具卡三种形态:Bash(命令 + 输出)、改文件(路径 + diff)、出错的那种
        {
          id: 3,
          kind: 'tool',
          toolUseId: 'u1',
          tool: 'Bash',
          label: '跑一个命令',
          brief: '重新构建手机端 bundle',
          detail: 'npm run build:mobile && node e2e/build-if-stale.mjs',
          done: true,
          output: 'vite v7.3.6 building for production...\n✓ 22 modules transformed.\n✓ built in 221ms'
        },
        {
          id: 4,
          kind: 'tool',
          toolUseId: 'u2',
          tool: 'Edit',
          label: '改文件',
          argSummary: 'style.css',
          change: {
            filePath: '/Users/someone/workspace/selena/src/mobile/src/style.css',
            hunks: [{ oldText: '  padding-bottom: env(safe-area-inset-bottom);', newText: '  padding-bottom: max(0px, calc(env(safe-area-inset-bottom) - 14px));' }]
          },
          done: true
        },
        {
          id: 5,
          kind: 'tool',
          toolUseId: 'u3',
          tool: 'Bash',
          label: '跑一个命令',
          detail: 'npm run e2e:remote',
          done: true,
          isError: true,
          output: 'Error: out/ 不是这份 src 的产物。先跑 `npm run build`'
        },
        { id: 6, kind: 'assistant', text: '构建过了,底部那 34px 已经压成 20px。' },
        // 2026-08-05 补齐的那几种节点(电脑端有、手机端原来没有)
        { id: 7, kind: 'thinking', text: '(正文看不到)', seconds: 12.4 },
        {
          id: 8,
          kind: 'todos',
          todos: [
            { content: '压掉底部留白', status: 'completed' },
            { content: '把工具卡画出来', status: 'in_progress' },
            { content: '补思考节点', status: 'pending' }
          ]
        },
        { id: 9, kind: 'summary', text: '这一轮改了三个文件' },
        { id: 10, kind: 'checkpoint', uuid: 'ck1', fileCount: 3 },
        { id: 11, kind: 'result', ok: true, summary: '这一轮完了' }
      ]
    }
  ]
}

const M = await launchApp({ seed: { ...defaultSeed(), 'selena-state.json': state } })
// 边车图库:readImageById 直接按文件名读,所以放进去就行(内容寻址的名字已经算好了)
mkdirSync(join(M.profile, 'images'), { recursive: true })
writeFileSync(join(M.profile, 'images', ID), PNG)
writeFileSync(join(M.profile, 'images', WIDE_ID), WIDE)

group('手机上的图')

// ⚠️ 两条都踩过:`api` 只往页面里递**一个**参数(页面作用域看不见这里的常量);
//    开服务的接口是 `setConfig({enabled:true})`,没有 `start()`。
const ran = await api(M.page, ({ addr, port }) => window.api.remote.setConfig({ address: addr, port, enabled: true }), {
  addr: ADDR,
  port: PORT
})
ok(ran && ran.state === 'running', `服务起来了(实际 ${JSON.stringify(ran)})`)

const offer = await api(M.page, () => window.api.remote.pair())
ok(offer && offer.url, '拿到配对地址')

// 假手机 = 同一个 Electron 里另开的窗(照 remote-probe 那份)。三条缺一不可:
//  · `certificate-error` 放行 —— 自签证书,不放行 loadURL 直接失败、窗口的 URL 永远不是
//    https,于是"等不到手机端窗口"(踩过);
//  · `show:true` —— Playwright 的 windows() 拿不到隐藏窗口;`opacity:0` + 摘鼠标让它
//    不出现在正在工作的桌面上;
//  · **不给 preload** —— 手机端一旦误 import 渲染层就当场抛错,这是结构保证。
const phone = await (async () => {
  await M.app.evaluate(({ app, BrowserWindow }, u) => {
    app.on('certificate-error', (e, _wc, _u, _err, _cert, cb) => {
      e.preventDefault()
      cb(true)
    })
    const w = new BrowserWindow({
      width: 390,
      height: 844,
      show: true,
      opacity: 0,
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        partition: 'persist:selena-e2e-phone-img'
      }
    })
    w.setIgnoreMouseEvents(true)
    globalThis.__phone = w
    return w.loadURL(u).then(
      () => 'loaded',
      (e) => 'ERR ' + e.message
    )
  }, offer.url)
  for (let i = 0; i < 60; i++) {
    const w = M.app.windows().find((x) => x.url().startsWith('https://'))
    if (w) return w
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error('等不到手机端窗口')
})()

const errs = []
phone.on('console', (m) => {
  if (m.type() === 'error') errs.push(m.text())
})
phone.on('pageerror', (e) => errs.push('pageerror: ' + e.message))

await phone.waitForFunction(() => document.querySelector('.shell')?.getAttribute('data-conn') === 'open', null, {
  timeout: 15000
})

await check('PI1', '对话列表里有那一段,点进去', async () => {
  await phone.waitForFunction(() => document.querySelectorAll('.crow').length > 0, null, { timeout: 10000 })
  const titles = await phone.evaluate(() => Array.from(document.querySelectorAll('.crow__t')).map((e) => e.textContent))
  ok(titles.some((t) => (t ?? '').includes('带图')), `列表里应有那一段(实际 ${JSON.stringify(titles)})`)
  await phone.evaluate(() => document.querySelector('.crow__go')?.click())
  await phone.waitForFunction(() => document.querySelectorAll('.msg').length > 0, null, { timeout: 10000 })
})

await check('PI2', '那条消息上有图位(不是只有一行「🖼 1 张图」)', async () => {
  const got = await phone.evaluate(() => ({
    text: document.querySelector('.chat')?.textContent ?? '',
    shots: document.querySelectorAll('.shot').length,
    ids: Array.from(document.querySelectorAll('.shot')).map((e) => e.dataset.img)
  }))
  eq(got.shots, 2, `应有 2 个图位(会话正文:「${got.text.slice(0, 60)}」)`)
  ok((got.ids[0] ?? '').endsWith('.png'), `图位上挂着 content-id(实际 ${got.ids[0]})`)
})

await check('PI3', '图真的取回来了:blob 换上、高度固定宽度按比例', async () => {
  try {
    await phone.waitForFunction(
      () => [...document.querySelectorAll('.shot')].every((e) => e.classList.contains('is-loaded')),
      null,
      { timeout: 10000 }
    )
  } catch {
    const diag = await phone.evaluate(async () => {
      const auth = JSON.parse(localStorage.getItem('selena.remote.auth') || 'null')
      const id = document.querySelector('.shot')?.dataset.img
      let probe
      try {
        const r = await fetch(`./img/${id}`, { headers: { authorization: `Bearer ${auth?.token}` } })
        probe = `${r.status} ${r.headers.get('content-type')} ${(await r.blob()).size}B`
      } catch (e) {
        probe = 'fetch 抛了:' + e.message
      }
      return { id, probe, cls: document.querySelector('.shot')?.className }
    })
    ok(false, `图没换上。直连 /img 探一次:${diag.probe};class=${diag.cls};控制台=${JSON.stringify(errs.slice(0, 4))}`)
    return
  }
  const img = await phone.evaluate(() => {
    const el = document.querySelector('.shot')
    const b = el.getBoundingClientRect()
    return { src: el.getAttribute('src') ?? '', h: Math.round(b.height), w: Math.round(b.width), nat: el.naturalWidth }
  })
  // ★ 是真 `<img src=blob:>`,不是背景图 —— 那是"高度固定、宽度按比例"的前提(和电脑端一致)。
  ok(img.src.startsWith('blob:'), `该是 blob 的 <img src>(实际 ${img.src.slice(0, 30)})`)
  ok(img.nat > 0, '浏览器该真的解出这张图')
  eq(img.h, 64, '高度固定 64')
  ok(img.w > 0 && img.w < 200, `宽度按比例(实际 ${img.w}px)`)
})

await check('PI5', '点一下缩略图 = 全屏看大图;放不大的图点一下就关', async () => {
  // ⚠️ 用 `el.click()` 而不是真鼠标:假手机窗 `setIgnoreMouseEvents(true)`(它不能出现在
  //    正在工作的桌面上),真指针点不进去 —— 同这份探针里其它几处的做法。
  await phone.evaluate(() => document.querySelector('.shot')?.click())
  const open = await phone.evaluate(() => {
    const lb = document.getElementById('lightbox')
    const img = lb?.querySelector('.lbox__img')
    const b = lb?.getBoundingClientRect()
    return {
      hidden: !!lb?.hidden,
      cover: Math.round(b?.width ?? 0) === window.innerWidth && Math.round(b?.height ?? 0) === window.innerHeight,
      src: img?.getAttribute('src') ?? '',
      nat: img?.naturalWidth ?? 0,
      say: lb?.querySelector('.lbox__say')?.textContent ?? '',
      x: lb?.querySelectorAll('.lbox__x').length ?? 0
    }
  })
  ok(!open.hidden, '点缩略图该开浮层')
  ok(open.cover, '浮层该盖住整屏')
  // ★ 图直接用已经取回来的那份 blob(内容寻址,再点开是零成本)—— 不该再走一次网络。
  ok(open.src.startsWith('blob:'), `大图该是同一条 blob(实际 ${open.src.slice(0, 30)})`)
  ok(open.nat > 0, '浏览器该真的解出这张大图')
  eq(open.say, '', '图在的时候不该还挂着"正在取"那句')
  eq(open.x, 1, '永远得有一颗 ✕(放大之后图外那圈黑的可能一点都不剩)')

  // ★ 这张种子图是 1×1,放大没有任何收益 —— 那一下当"关掉",而不是留一个点了不动的手势。
  await phone.evaluate(() => document.querySelector('.lbox__img')?.click())
  ok(await phone.evaluate(() => !!document.getElementById('lightbox')?.hidden), '放不大的图点一下该直接关掉')

  // 再开一次,验"点图外那圈黑的"也关(这是最常用的那一下)。
  await phone.evaluate(() => document.querySelector('.shot')?.click())
  await phone.evaluate(() => document.querySelector('.lbox__pane')?.click())
  const closed = await phone.evaluate(() => ({
    hidden: !!document.getElementById('lightbox')?.hidden,
    // 解码后的位图是按 <img> 挂着的(一张 4K 截图解出来几十 MB)—— 关掉要把 src 放掉。
    src: document.querySelector('.lbox__img')?.hasAttribute('src')
  }))
  ok(closed.hidden, '点背景该关掉')
  ok(!closed.src, '关掉时该把 src 放掉')
})

await check('PI7', '宽图能放大一档:撑到原图宽、滚得动;再点一下回到整张', async () => {
  // 第二张是 640×48 的横条 —— 在 390 宽的屏上"整张铺进来"只有 390px,
  // 那正是手机上看代码截图的困境(缩到看不清)。
  await phone.evaluate(() => document.querySelectorAll('.shot')[1]?.click())
  const fit = await phone.evaluate(() => {
    const img = document.querySelector('.lbox__img')
    return { w: Math.round(img.getBoundingClientRect().width), nat: img.naturalWidth, inner: window.innerWidth }
  })
  eq(fit.nat, 640, '该是那张宽图')
  eq(fit.w, fit.inner, `默认那一档是"整张铺进屏幕"(实际 ${fit.w} vs 屏宽 ${fit.inner})`)
  await phone.evaluate(() => document.querySelector('.lbox__img')?.click())
  const zoom = await phone.evaluate(() => {
    const lb = document.getElementById('lightbox')
    const pane = lb.querySelector('.lbox__pane')
    const img = lb.querySelector('.lbox__img')
    return {
      on: lb.classList.contains('is-zoom'),
      w: Math.round(img.getBoundingClientRect().width),
      scrollable: pane.scrollWidth > pane.clientWidth + 1
    }
  })
  ok(zoom.on, '点一下该进放大档')
  // ★ 不越过原图:撑到 640(min(原图 640, 3×390=1170))—— 再宽就是在放大马赛克。
  eq(zoom.w, 640, '该撑到原图宽')
  ok(zoom.scrollable, '放大之后要滚得动(平移全靠原生滚动)')

  await phone.evaluate(() => document.querySelector('.lbox__img')?.click())
  const back = await phone.evaluate(() => ({
    on: document.getElementById('lightbox').classList.contains('is-zoom'),
    w: Math.round(document.querySelector('.lbox__img').getBoundingClientRect().width),
    inner: window.innerWidth
  }))
  ok(!back.on, '再点一下该回到整张')
  eq(back.w, back.inner, `回到整张时该正好铺满屏宽(实际 ${back.w} vs ${back.inner})`)
  await phone.evaluate(() => document.querySelector('.lbox__x')?.click())
})

await check('PI6', '大图的点击不会顺手把外面那张工具卡也点了', async () => {
  // 图落在她的回话里、外面套着时间线;工具卡的展开/收起是委托在 #chat 上的。这一下必须
  // 在**捕获阶段**就掐断,冒泡阶段拦已经晚了(那张卡先收到)。这里量的是:点图前后,
  // 展开着的工具卡数量没变。
  const before = await phone.evaluate(() => document.querySelectorAll('.tl--tool.is-open').length)
  await phone.evaluate(() => document.querySelector('.shot')?.click())
  const after = await phone.evaluate(() => document.querySelectorAll('.tl--tool.is-open').length)
  eq(after, before, '点图不该改变工具卡的展开状态')
  await phone.evaluate(() => document.querySelector('.lbox__pane')?.click())
})

await check('PT1', '工具卡画出来了:命令、改的文件、出错那张都在,而且有连接线', async () => {
  const got = await phone.evaluate(() => ({
    cards: document.querySelectorAll('.tl--tool').length,
    rails: getComputedStyle(document.querySelectorAll('.tl')[1], '::before').display,
    cmds: Array.from(document.querySelectorAll('.tl__cmd')).map((e) => e.textContent),
    files: Array.from(document.querySelectorAll('.tl__file')).map((e) => e.textContent),
    diff: document.querySelector('.tl__diff')?.textContent ?? '',
    err: document.querySelectorAll('.tl__out.is-err').length,
    pulse: document.querySelectorAll('.tl--tool.is-run').length
  }))
  eq(got.cards, 3, '三张工具卡')
  ok(got.cmds.some((c) => (c ?? '').includes('npm run build:mobile')), `命令要显示出来(实际 ${JSON.stringify(got.cmds)})`)
  ok(got.files.some((f) => (f ?? '').includes('style.css')), `改的文件要显示出来(实际 ${JSON.stringify(got.files)})`)
  ok(got.diff.includes('+  padding-bottom: max'), `diff 里要有那一行(实际「${got.diff.slice(0, 60)}」)`)
  eq(got.err, 1, '出错那张要标红')
  eq(got.pulse, 0, '都跑完了,不该有在脉冲的')
  // 连接线:第二条时间线行往上那一段必须画出来(第一条不画,否则会从气泡底下钻出来)
  eq(got.rails, 'block', '相邻时间线行之间要有连接线')
})

await check('PT2', '长命令/长输出默认夹住,点一下展开', async () => {
  const before = await phone.evaluate(() => {
    const c = document.querySelector('.tl__out')
    return { clipped: c.scrollHeight > c.clientHeight + 2, hint: document.querySelector('.tl--tool .tl__body')?.textContent ?? '' }
  })
  ok(before.clipped, '默认应该是夹住的(内容比可见高度高)')
  await phone.evaluate(() => document.querySelector('.tl--tool')?.click())
  const after = await phone.evaluate(() => {
    const c = document.querySelector('.tl__out')
    return { open: document.querySelector('.tl--tool')?.classList.contains('is-open'), clipped: c.scrollHeight > c.clientHeight + 2 }
  })
  ok(after.open, '点一下要展开')
  ok(!after.clipped, '展开后不该再夹住')
})

await check('PT4', '新节点都画出来了:思考 / 清单 / 小结 / 恢复点 / 一轮结束', async () => {
  const got = await phone.evaluate(() => ({
    think: document.querySelectorAll('.tl--think').length,
    thinkText: document.querySelector('.tl--think')?.textContent?.trim() ?? '',
    todos: document.querySelectorAll('.tl--todos').length,
    todoRows: document.querySelectorAll('.tl__todo').length,
    done: document.querySelectorAll('.tl__todo.is-done').length,
    meta: document.querySelectorAll('.tl--meta').length,
    result: document.querySelectorAll('.tl--result').length
  }))
  eq(got.think, 1, '思考节点')
  ok(got.thinkText.includes('12 秒'), `冷底稿的思考要说出时长(实际「${got.thinkText}」)`)
  eq(got.todos, 1, '清单节点')
  eq(got.todoRows, 3, '清单里三条')
  eq(got.done, 1, '办完的那条要划掉')
  eq(got.meta, 2, '小结 + 恢复点 = 两个元信息节点')
  eq(got.result, 1, '一轮结束')
  // ★ 恢复点在手机上**只做标记、不给按钮** —— 一键回滚文件是不可逆的一下。
  eq(
    await phone.evaluate(() => document.querySelectorAll('.tl--meta button').length),
    0,
    '元信息节点上不该有任何按钮'
  )
})

await check('PT5', '轨和点同一条中线;一轮的最后一个节点不带下半段', async () => {
  const got = await phone.evaluate(() => {
    const tl = [...document.querySelectorAll('.tl')]
    const node = tl[1]?.querySelector('.tl__node')
    const cs = getComputedStyle(tl[1], '::after')
    const nb = node.getBoundingClientRect()
    const rowRect = tl[1].getBoundingClientRect()
    // 轨的中线(相对行)= left + width/2;点的中线 = 它自己的中心
    const railMid = parseFloat(cs.left) + parseFloat(cs.width) / 2
    const nodeMid = nb.left - rowRect.left + nb.width / 2
    // 最后一个时间线节点:它后面跟着的不是 .tl(这里后面是输入框外的东西/没有兄弟)
    const lastTl = tl[tl.length - 1]
    return { railMid, nodeMid, lastAfter: getComputedStyle(lastTl, '::after').display }
  })
  ok(Math.abs(got.railMid - got.nodeMid) < 1, `轨和点的中线该重合(轨 ${got.railMid} vs 点 ${got.nodeMid})`)
  eq(got.lastAfter, 'none', '最后一个节点不该再往下画轨')
})

await check('PT6', '她那句话的首字是完整的 —— 圆角没把左上角啃掉', async () => {
  // 用户 2026-08-20 截图报的:思考节点后面那条正文,首字左上角缺一块。
  // 病根是**两条规则叠出来的**:`.msg--her { overflow-x: auto }`(长 URL 的横向兜底)按规范
  // 让另一轴也算成 auto ⇒ 它是个滚动容器、**照着 border-radius 裁**;而时间线里那条
  // `.tl--her .msg--her` 把 padding 收成 0,文字于是紧贴框边,13px 圆角正好咬在第一个字上。
  //
  // 只能靠**像素**验:DOM 上一切正常(rect、scrollTop、字号全对),被吃掉的只是渲染结果。
  // 做法是同一块地方量两遍 —— 原样 vs 临时把裁剪去掉,墨量必须一样。
  // ⚠️ 得挑一条**此刻在视口里**的:capturePage 抠的是屏幕,滚出去的那条抠回来是一片空白
  //    (第一版就这么量到墨量 0)。前面 PT2 展开过工具卡,版面早不是初始那一版了。
  const spot = await phone.evaluate(() => {
    for (const el of document.querySelectorAll('.tl--her .msg--her')) {
      const b = el.getBoundingClientRect()
      if (b.y > 40 && b.y + 30 < innerHeight && b.width > 40) {
        return { x: Math.round(b.x) - 2, y: Math.round(b.y) - 5, width: 22, height: 28 }
      }
    }
    return null
  })
  ok(spot, '时间线里要有一条她说的话落在视口内')
  // ⚠️ 同 PI7/截图那两处:假手机窗是 opacity 0,只能走 capturePage(getBitmap 给 BGRA 原始位)。
  const inkAt = async (box) => {
    const r = await M.app.evaluate(async (_e, b) => {
      const img = await globalThis.__phone.webContents.capturePage(b)
      const s = img.getSize()
      return { h: s.height, b64: img.getBitmap().toString('base64') }
    }, box)
    const px = Buffer.from(r.b64, 'base64')
    let total = 0
    for (let i = 0; i < px.length; i += 4) {
      total += Math.max(0, 230 - (px[i + 2] * 0.299 + px[i + 1] * 0.587 + px[i] * 0.114))
    }
    return Math.round(total)
  }
  const asIs = await inkAt(spot)
  await phone.evaluate(() => {
    const st = document.createElement('style')
    st.id = 'pt6-noclip'
    st.textContent = '.tl--her .msg--her { border-radius: 0 !important; overflow: visible !important; }'
    document.head.appendChild(st)
  })
  await new Promise((r) => setTimeout(r, 250))
  const noClip = await inkAt(spot)
  await phone.evaluate(() => document.getElementById('pt6-noclip')?.remove())
  ok(noClip > 0, `量到的该是有字的一块(墨量 ${noClip})`)
  // 修之前这里差 ~2.5%(81280 vs 83383)。留 0.3% 的余量给抗锯齿的浮动。
  ok(
    asIs >= noClip * 0.997,
    `首字被裁掉了一角:原样墨量 ${asIs},去掉裁剪后 ${noClip}(差 ${(((noClip - asIs) / noClip) * 100).toFixed(1)}%)`
  )
})

await check('PT3', '右滑 = 返回:从会话划回列表(和点那颗返回键同一条路)', async () => {
  // ⚠️ 在页面里**真派发**触摸序列。Playwright 的 `page.touchscreen` 在这个 Electron 窗口上
  //    不可用(没开 hasTouch),而这个手势的全部逻辑都在 touch 事件上 —— 派发事件是唯一
  //    能真验到它的办法(判定的纯函数部分另有单测)。
  const swipe = async () => {
    await phone.evaluate(() => {
      const pane = document.getElementById('pane-chat')
      const fire = (type, x, ts) => {
        const e = new Event(type, { bubbles: true, cancelable: true })
        const list = [{ clientX: x, clientY: 400 }]
        e.touches = type === 'touchend' ? [] : list
        e.changedTouches = list
        Object.defineProperty(e, 'timeStamp', { value: ts })
        pane.dispatchEvent(e)
      }
      fire('touchstart', 20, 0)
      fire('touchmove', 70, 60)
      fire('touchend', 180, 260)
    })
    // 滑出去那 140ms 之后才真返回(先给反馈再切内容)
    await new Promise((r) => setTimeout(r, 400))
  }
  ok(await phone.evaluate(() => !document.getElementById('back')?.hidden), '此刻应处在"有上一层"的状态')
  await swipe()
  ok(
    await phone.evaluate(() => document.querySelectorAll('.crow').length > 0),
    '划完应回到列表'
  )
  ok(await phone.evaluate(() => !!document.getElementById('back')?.hidden), '返回键该收起来了')
  // ★ 列表页再右滑不该有任何动静(没有上一层)—— 也不该把内容拽歪。
  await swipe()
  eq(await phone.evaluate(() => document.getElementById('pane-chat').style.transform), '', '列表页右滑不跟手')
})

await check('PI4', '没带令牌取图 = 401(这条路不是敞着的)', async () => {
  const code = await phone.evaluate(async () => {
    const id = document.querySelector('.shot')?.dataset.img
    const r = await fetch(`./img/${id}`)
    return r.status
  })
  eq(code, 401, '没令牌应 401')
})

// ⚠️ PI4 是**故意**发一次没带令牌的请求,浏览器必然往控制台记一条 401 —— 把它算成
//    "页面报错"就是自己造红。所以这里只看和图无关的那些。
const realErrs = errs.filter((e) => !e.includes('401'))
ok(realErrs.length === 0, `手机端不该有控制台报错(实际 ${JSON.stringify(realErrs.slice(0, 3))})`)

// 出一张图给人看观感(断言看不出"读起来对不对")。
// ⚠️ 上面 PT3 把界面划回列表了 —— **要拍时间线就得先点回去**(第一版忘了,拍出来是列表)。
await phone.evaluate(() => document.querySelector('.crow__go')?.click())
await phone.waitForFunction(() => document.querySelectorAll('.tl').length > 3, null, { timeout: 8000 })
await new Promise((r) => setTimeout(r, 400))
await phone.evaluate(() => document.querySelector('.tl--tool')?.classList.remove('is-open'))
// ⚠️ **不能用 `phone.screenshot()`** —— 假手机窗是 `opacity: 0` 的,Playwright 那条路在
//    不可见窗口上**不返回**(实测挂死 >10 分钟)。`webContents.capturePage()` 照常出图
//    (设计文档 里那条"opacity 0 渲染照旧 60fps"就是这么用的)。
const dataUrl = await M.app.evaluate(async () => (await globalThis.__phone.webContents.capturePage()).toDataURL())
writeFileSync(process.env.PROBE_SHOT ?? join(M.profile, 'phone-timeline.png'), Buffer.from(dataUrl.split(',')[1], 'base64'))
console.log('截图:', process.env.PROBE_SHOT ?? join(M.profile, 'phone-timeline.png'))

// 再出一张**大图浮层**的 —— 断言只说得出"盖住了整屏、宽度对",说不出"读起来对不对"
// (那颗 ✕ 会不会压在图上、黑底够不够黑)。
await phone.evaluate(() => document.querySelectorAll('.shot')[1]?.click())
await new Promise((r) => setTimeout(r, 300))
const lbUrl = await M.app.evaluate(async () => (await globalThis.__phone.webContents.capturePage()).toDataURL())
const lbShot = process.env.PROBE_SHOT_LB ?? join(M.profile, 'phone-lightbox.png')
writeFileSync(lbShot, Buffer.from(lbUrl.split(',')[1], 'base64'))
console.log('截图:', lbShot)

await api(M.page, () => window.api.remote.setConfig({ enabled: false }))

// ⚠️ `report()` 既不关应用也不退进程(remote-probe 的收尾注释里记着这条)。第一版少了
//    这三行,于是探针跑完 6/6 之后**挂着不退**,看起来像"卡住了 7 分钟"。
await M.app.close()
rmSync(M.profile, { recursive: true, force: true })
process.exit(report() ? 0 : 1)
