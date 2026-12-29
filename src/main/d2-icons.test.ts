// D2 `icon:` 的取图 + 内联(d2-icons.ts)。fetch 是注入的假货,磁盘缓存落在临时目录。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { D2_ICON_MAX_BYTES, D2_ICON_MAX_PER_DIAGRAM, inlineD2Icons, isAllowedIconUrl, resetD2IconCacheForTest, type IconDeps } from './d2-icons'

const OK = 'https://icons.terrastruct.com/dev%2Fdocker.svg'
const SVG_BYTES = '<svg xmlns="http://www.w3.org/2000/svg"/>'
const B64 = Buffer.from(SVG_BYTES).toString('base64')

type Call = { url: string; init: RequestInit }

function fakeFetch(respond: (url: string) => Response | Promise<Response> = () => okRes()): {
  fetchImpl: IconDeps['fetchImpl']
  calls: Call[]
} {
  const calls: Call[] = []
  return {
    calls,
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return respond(url)
    }
  }
}

function okRes(body: string | Uint8Array = SVG_BYTES, type = 'image/svg+xml', status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': type } })
}

const img = (href: string): string => `<image href="${href}" x="1" y="2" width="46" height="46" />`

let dir: string
beforeEach(async () => {
  resetD2IconCacheForTest()
  dir = await mkdtemp(join(tmpdir(), 'd2-icons-test-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('isAllowedIconUrl', () => {
  it.each([
    [OK, true],
    ['https://icons.terrastruct.com/aws%2FStorage%2FAmazon-S3.png', true],
    ['http://icons.terrastruct.com/dev%2Fdocker.svg', false], // 不是 https
    ['https://icons.d2lang.com/dev%2Fdocker.svg', true], // 官方的另一个域名,同一套文件
    ['https://icons.d2lang.com.evil.com/dev%2Fdocker.svg', false],
    ['https://d2lang.com/dev%2Fdocker.svg', false], // 主站不是图标站
    ['https://ICONS.D2LANG.COM/dev%2Fdocker.svg', true], // URL 会把主机名转小写
    ['https://icons.terrastruct.com.evil.com/dev%2Fdocker.svg', false],
    ['https://evil.com/icons.terrastruct.com/x.svg', false],
    ['https://icons.terrastruct.com:8443/dev%2Fdocker.svg', false],
    ['https://u:p@icons.terrastruct.com/dev%2Fdocker.svg', false],
    ['https://icons.terrastruct.com/dev%2Fdocker.sv', false], // 流式截断的半截地址
    ['https://icons.terrastruct.com/', false],
    ['not a url', false]
  ])('%s → %s', (u, want) => {
    expect(isAllowedIconUrl(u)).toBe(want)
  })
})

describe('inlineD2Icons', () => {
  it('白名单里的换成 data URI;别处的原样留、也不去取', async () => {
    const f = fakeFetch()
    const svg = img(OK) + img('https://evil.com/x.svg')
    const r = await inlineD2Icons(svg, { fetchImpl: f.fetchImpl, cacheDir: dir })
    expect(r.missing).toBe(0)
    expect(r.svg).toContain(`href="data:image/svg+xml;base64,${B64}"`)
    expect(r.svg).toContain('href="https://evil.com/x.svg"')
    expect(f.calls.map((c) => c.url)).toEqual([OK])
  })

  it('不跟随重定向、不带凭据', async () => {
    const f = fakeFetch()
    await inlineD2Icons(img(OK), { fetchImpl: f.fetchImpl, cacheDir: null })
    expect(f.calls[0].init.redirect).toBe('error')
    expect(f.calls[0].init.credentials).toBe('omit')
  })

  it('属性里的 &amp; 还原成 & 再取(AWS 的图标名里有 &),换回去时整段属性替换', async () => {
    const u = 'https://icons.terrastruct.com/aws%2FNetworking%20&%20Content%20Delivery%2FAmazon-CloudFront.svg'
    const f = fakeFetch()
    const r = await inlineD2Icons(img(u.replace('&', '&amp;')), { fetchImpl: f.fetchImpl, cacheDir: null })
    expect(f.calls.map((c) => c.url)).toEqual([u.replace(/ /g, '%20')])
    expect(r.svg).toContain('href="data:image/svg+xml;base64,')
    expect(r.svg).not.toContain('icons.terrastruct.com')
  })

  it('同一张图里重复的图标只取一次,两处都换', async () => {
    const f = fakeFetch()
    const r = await inlineD2Icons(img(OK) + img(OK), { fetchImpl: f.fetchImpl, cacheDir: null })
    expect(f.calls.length).toBe(1)
    expect(r.svg.match(/data:image\/svg\+xml/g)?.length).toBe(2)
  })

  it('超过 256 KB、MIME 不在表里、不是 2xx:都算没取到,href 原样', async () => {
    const big = new Uint8Array(D2_ICON_MAX_BYTES + 1)
    const a = 'https://icons.terrastruct.com/a.svg'
    const b = 'https://icons.terrastruct.com/b.png'
    const c = 'https://icons.terrastruct.com/c.svg'
    const f = fakeFetch((u) => (u === a ? okRes(big) : u === b ? okRes('x', 'image/x-icon') : okRes('', 'text/html', 500)))
    const r = await inlineD2Icons(img(a) + img(b) + img(c), { fetchImpl: f.fetchImpl, cacheDir: null })
    expect(r.missing).toBe(3)
    expect(r.svg).not.toContain('data:')
  })

  it('刚好 256 KB 的收', async () => {
    const f = fakeFetch(() => okRes(new Uint8Array(D2_ICON_MAX_BYTES), 'image/png'))
    const r = await inlineD2Icons(img(OK), { fetchImpl: f.fetchImpl, cacheDir: null })
    expect(r.missing).toBe(0)
  })

  it('403 / 404 记负缓存(10 分钟内不再打网络),过期再试', async () => {
    let now = 1_000_000
    const f = fakeFetch(() => okRes('', 'application/xml', 403))
    const deps = { fetchImpl: f.fetchImpl, cacheDir: null, now: () => now }
    expect((await inlineD2Icons(img(OK), deps)).missing).toBe(1)
    expect((await inlineD2Icons(img(OK), deps)).missing).toBe(1)
    expect(f.calls.length).toBe(1)
    now += 10 * 60_000 + 1
    await inlineD2Icons(img(OK), deps)
    expect(f.calls.length).toBe(2)
  })

  it('断网(fetch 抛)不记负缓存,下一次接着试', async () => {
    let fail = true
    const f = fakeFetch(() => {
      if (fail) throw new TypeError('fetch failed')
      return okRes()
    })
    const deps = { fetchImpl: f.fetchImpl, cacheDir: null }
    expect((await inlineD2Icons(img(OK), deps)).missing).toBe(1)
    fail = false
    expect((await inlineD2Icons(img(OK), deps)).missing).toBe(0)
    expect(f.calls.length).toBe(2)
  })

  it('取到的落盘;内存清空后从盘里读,不打网络', async () => {
    const f = fakeFetch()
    await inlineD2Icons(img(OK), { fetchImpl: f.fetchImpl, cacheDir: dir })
    // 写盘是 fire-and-forget,等它落下
    for (let i = 0; i < 50 && (await readdir(dir)).length === 0; i++) await new Promise((r) => setTimeout(r, 10))
    expect((await readdir(dir)).length).toBe(1)
    resetD2IconCacheForTest()
    const r = await inlineD2Icons(img(OK), { fetchImpl: f.fetchImpl, cacheDir: dir })
    expect(r.svg).toContain(`base64,${B64}`)
    expect(f.calls.length).toBe(1)
  })

  it('盘里的文件坏了 / 地址对不上 / MIME 不在表里:当没有,重新取', async () => {
    const f = fakeFetch()
    await inlineD2Icons(img(OK), { fetchImpl: f.fetchImpl, cacheDir: dir })
    for (let i = 0; i < 50 && (await readdir(dir)).length === 0; i++) await new Promise((r) => setTimeout(r, 10))
    const [name] = await readdir(dir)
    for (const bad of ['{', JSON.stringify({ url: 'https://other', mime: 'image/png', b64: 'AA' }), JSON.stringify({ url: OK, mime: 'text/html', b64: 'AA' })]) {
      await writeFile(join(dir, name), bad)
      resetD2IconCacheForTest()
      const before = f.calls.length
      await inlineD2Icons(img(OK), { fetchImpl: f.fetchImpl, cacheDir: dir })
      expect(f.calls.length).toBe(before + 1)
      // 重取之后会把好的那份写回盘(不等它的话,它会盖掉下一轮故意写坏的那份)
      await new Promise((r) => setTimeout(r, 50))
    }
  })

  it('整张图等不过 waitMs:到点没回来的算缺,先交图', async () => {
    const f = fakeFetch(() => new Promise<Response>(() => {}))
    const t0 = Date.now()
    const r = await inlineD2Icons(img(OK), { fetchImpl: f.fetchImpl, cacheDir: null, waitMs: 40 })
    expect(r.missing).toBe(1)
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(r.svg).toContain(`href="${OK}"`)
  })

  it(`每张图最多取 ${D2_ICON_MAX_PER_DIAGRAM} 个不同的图标`, async () => {
    const f = fakeFetch()
    const many = Array.from({ length: D2_ICON_MAX_PER_DIAGRAM + 5 }, (_, i) => img(`https://icons.terrastruct.com/i${i}.svg`)).join('')
    const r = await inlineD2Icons(many, { fetchImpl: f.fetchImpl, cacheDir: null })
    expect(f.calls.length).toBe(D2_ICON_MAX_PER_DIAGRAM)
    expect(r.svg.match(/data:image/g)?.length).toBe(D2_ICON_MAX_PER_DIAGRAM)
  })

  it('没有 <image> 的图原样返回,不碰网络', async () => {
    const f = fakeFetch()
    const r = await inlineD2Icons('<svg><rect/></svg>', { fetchImpl: f.fetchImpl, cacheDir: null })
    expect(r).toEqual({ svg: '<svg><rect/></svg>', missing: 0 })
    expect(f.calls.length).toBe(0)
  })
})
