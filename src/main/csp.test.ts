import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

/**
 * 生产 CSP 的**约定单测**。
 *
 * 严格策略写在**两个地方**:`electron.vite.config.ts` 的 PROD_CSP(build 时换进
 * index.html 的 meta)和 `src/main/index.ts` 的 PROD_CSP(响应头)。浏览器执行两者的
 * **交集** —— 所以任何一边少一个 scheme,那个 scheme 在生产里就是被禁的,而**另一边看起来
 * 完全正常**。这种坏法没有报错:症状是打包后壁纸图/聊天图不显示,排查的人会去翻图片管线,
 * 想不到是两份策略没对齐。原先守着这条的只有一句注释。
 *
 * 是源码文本测试:两个文件一个是 vite 配置(不该被 app 代码 import)、一个 import 了
 * electron,在 vitest 的 node 环境里都进不来;而要断言的事实本来就是源码层面的。
 * (和 butler-sections.test.ts / voice-control.test.ts 同一个路子。)
 */
const CONFIG = readFileSync(new URL('../../electron.vite.config.ts', import.meta.url), 'utf8')
const MAIN = readFileSync(new URL('./index.ts', import.meta.url), 'utf8')
const INDEX_HTML = readFileSync(new URL('../renderer/index.html', import.meta.url), 'utf8')

/** 把源码里的字符串字面量(可能被 + 拼成多段)还原成一条策略,并归一化空白。 */
function cspFrom(src: string, after: string): string {
  const start = src.indexOf(after)
  expect(start, `源码里找不到 ${after} —— 它改名或搬家了,把这个测试一起改`).toBeGreaterThan(-1)
  // 从声明处往后取到该语句结束(下一个非字符串行),把其间所有双引号字面量拼起来。
  const chunk = src.slice(start, start + 800)
  const pieces = [...chunk.matchAll(/"([^"]*)"/g)].map((m) => m[1])
  // 只收到第一个不像 CSP 片段的字面量为止(避免把后面无关的字符串也吞进来)。
  const out: string[] = []
  for (const p of pieces) {
    if (out.length && !/[a-z-]+-src|'self'|'unsafe-inline'|:|;/.test(p)) break
    out.push(p)
  }
  return out.join('').replace(/\s+/g, ' ').trim()
}

const fromConfig = cspFrom(CONFIG, 'const PROD_CSP =')
const fromMain = cspFrom(MAIN, 'const PROD_CSP =')

describe('生产 CSP', () => {
  it('两份 PROD_CSP 逐字一致(浏览器取交集,差一个 scheme 就是静默禁用)', () => {
    expect(fromMain).toBe(fromConfig)
  })

  it('把该关的关掉了', () => {
    // 这两条是整个硬化的目的:去掉内联脚本执行,去掉 dev 的 HMR websocket。
    expect(fromConfig, "script-src 不能有 'unsafe-inline' —— 脚本是打包好的").not.toMatch(/script-src[^;]*unsafe-inline/)
    expect(fromConfig, '生产不该允许 ws:/wss:').not.toMatch(/\bwss?:/)
    expect(fromConfig).toContain("base-uri 'self'")
    expect(fromConfig).toContain("form-action 'self'")
  })

  // 下面这几条是**必须留**的,不是疏漏。删掉任何一条,打包后的应用会以很难看懂的方式坏掉,
  // 所以正面钉住,免得下一个人"顺手收紧一下"。
  it.each([
    ["style-src 'self' 'unsafe-inline'", 'React 内联样式 + Monaco/xterm 注入 <style>'],
    ['img-src', '要带 data:(粘贴的图)和 selena-img:(落盘的壁纸/聊天图)'],
    ["worker-src 'self' blob:", 'Monaco 起 blob worker'],
    ["frame-src 'self' selena-preview:", '编辑器里 .html / .pdf 的预览 iframe'],
    // 音视频走的是 media-src,**不是** frame-src —— 两条指令互不覆盖。少这一条时
    // audio.error.code=4,和"文件坏了 / 编码不支持"长得一模一样,且只在打包版发生。
    ["media-src 'self' selena-preview:", '编辑器里音视频那个 <video>/<audio>'],
    ["font-src 'self' data:", '内嵌字体']
  ])('保留 %s(%s)', (needle) => {
    expect(fromConfig).toContain(needle)
  })

  it('img-src 同时放行 data: 与 selena-img:', () => {
    const imgSrc = /img-src([^;]*)/.exec(fromConfig)?.[1] ?? ''
    expect(imgSrc).toContain('data:')
    expect(imgSrc, 'selena-img: 是落盘图片的自定义协议,少了它壁纸和历史聊天图都不显示').toContain('selena-img:')
  })

  it('index.html 里那枚 meta 仍能被 build 时的正则认出来', () => {
    // 认不出来 = 替换静默失败 = 宽松的 dev 策略出货到生产。prodCsp() 现在会因此抛错炸掉
    // 构建(见 electron.vite.config.ts),这条测试让它在 CI/本地更早一步就红。
    const re = /(http-equiv="Content-Security-Policy"\s*\n?\s*content=")[^"]*(")/
    expect(re.test(INDEX_HTML), 'index.html 的 CSP meta 排版变了 —— 同步改 CSP_META 正则').toBe(true)
  })

  it('index.html 带着的是 dev 版(宽松),严格版由 build 换进去', () => {
    // 反过来钉一下:要是有人图省事把 index.html 直接改成严格策略,dev 下 Vite 的
    // Fast Refresh preamble(内联 script)和 HMR websocket 会被拦掉,表现是"改代码不热更"。
    const meta = /content="([^"]*default-src[^"]*)"/.exec(INDEX_HTML)?.[1] ?? ''
    expect(meta, 'dev 要 ws: 给 HMR').toMatch(/\bws:/)
    expect(meta, 'dev 要内联 script 给 Fast Refresh preamble').toMatch(/script-src[^;]*unsafe-inline/)
  })

  it('dev 那份 meta 也放行预览的两条 scheme', () => {
    // 宽松 ≠ 自动包含:dev 的 default-src 也是 'self',frame-src/media-src 得各自写。
    // 漏了的话就是**反过来的**坏法 —— 打包版好、开发时坏,查起来最费劲。
    const meta = /content="([^"]*default-src[^"]*)"/.exec(INDEX_HTML)?.[1] ?? ''
    expect(meta).toContain("frame-src 'self' selena-preview:")
    expect(meta).toContain("media-src 'self' selena-preview:")
  })
})
