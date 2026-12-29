import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 这个模块只在注册协议时碰 electron;被测的三个函数都是纯的。
vi.mock('electron', () => ({ protocol: { handle: () => {} } }))

const { allowPreviewRoot, clearPreviewRoots, mimeFor, previewUrlFor, resolvePreviewRequest, resolvePreviewTarget } =
  await import('./html-preview')

let root = ''
let outside = ''

beforeAll(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'selena-htmlprev-')))
  root = join(base, 'proj')
  outside = join(base, 'secrets')
  mkdirSync(root)
  mkdirSync(join(root, 'assets'))
  mkdirSync(outside)
  writeFileSync(join(root, 'index.html'), '<h1>hi</h1>')
  writeFileSync(join(root, 'assets', 'a b.css'), 'body{}')
  writeFileSync(join(outside, 'id_rsa'), 'PRIVATE')
  // 工作区里指向外面的软链 —— 纯字符串前缀比对会被它带出沙箱。
  symlinkSync(join(outside, 'id_rsa'), join(root, 'escape.txt'))
})

afterAll(() => {
  if (root) rmSync(join(root, '..'), { recursive: true, force: true })
})

/** 走一遍真实链路:绝对路径 → URL → 解析回文件。 */
function fetchAs(abs: string, roots: string[]): string | null {
  return resolvePreviewRequest(previewUrlFor(abs), roots)
}

describe('selena-preview 的路径闸门', () => {
  it('放行授权目录下的文件', () => {
    expect(fetchAs(join(root, 'index.html'), [root])).toBe(join(root, 'index.html'))
  })

  it('路径里有空格照样解析得回来(URL 里是编码过的)', () => {
    const p = join(root, 'assets', 'a b.css')
    expect(previewUrlFor(p)).toContain('a%20b.css')
    expect(fetchAs(p, [root])).toBe(p)
  })

  it('没登记过的目录一律不给 —— 光会构造 URL 打不开任何东西', () => {
    expect(fetchAs(join(outside, 'id_rsa'), [root])).toBeNull()
    expect(fetchAs(join(root, 'index.html'), [])).toBeNull()
  })

  it('`..` 跳不出去', () => {
    const url = previewUrlFor(join(root, 'assets')) + '/../../secrets/id_rsa'
    expect(resolvePreviewRequest(url, [root])).toBeNull()
  })

  it('工作区内指向外面的软链跟不出去(realpath 之后才比对)', () => {
    // 这条是纯前缀比对唯一会漏的那种:URL 看着完全在 root 里面。
    expect(fetchAs(join(root, 'escape.txt'), [root])).toBeNull()
  })

  it('目录不给列,也不自动找 index.html', () => {
    expect(fetchAs(root, [root])).toBeNull()
  })

  it('不存在的文件 → null(不是抛)', () => {
    expect(fetchAs(join(root, 'nope.html'), [root])).toBeNull()
  })

  it('前缀相同但不是子目录的兄弟目录不算在内', () => {
    const sibling = `${root}-evil`
    mkdirSync(sibling, { recursive: true })
    writeFileSync(join(sibling, 'x.html'), 'x')
    try {
      expect(fetchAs(join(sibling, 'x.html'), [root])).toBeNull()
    } finally {
      rmSync(sibling, { recursive: true, force: true })
    }
  })
})

describe('MIME', () => {
  it.each([
    ['a.html', 'text/html; charset=utf-8'],
    ['a.CSS', 'text/css; charset=utf-8'],
    ['a.mjs', 'text/javascript; charset=utf-8'],
    ['a.woff2', 'font/woff2'],
    ['a.svg', 'image/svg+xml'],
    ['a.pdf', 'application/pdf'],
    // 音视频这几条容器/编码名对不上,是最容易抄错的:<video>/<audio> 只认 content-type,
    // 报错了的表现是 error.code=4(MEDIA_ERR_SRC_NOT_SUPPORTED),而文件本身是好的。
    ['a.mp4', 'video/mp4'],
    ['a.m4v', 'video/mp4'],
    ['a.m4a', 'audio/mp4'],
    ['a.mp3', 'audio/mpeg'],
    ['a.flac', 'audio/flac'],
    ['a.opus', 'audio/ogg']
  ])('%s → %s', (name, mime) => {
    expect(mimeFor(name)).toBe(mime)
  })

  it('认不出的扩展名退回 octet-stream(别让它被猜成可执行类型)', () => {
    expect(mimeFor('a.weird')).toBe('application/octet-stream')
    expect(mimeFor('Makefile')).toBe('application/octet-stream')
  })
})

// ── 远程项目那一支(§3.5(B))────────────────────────────────────────────────────
//
// 授权表的值从「无」变成了 engine(null = 本机)。这一组盯三件事:
//   ① 远程根不做 realpath —— VM 里的路径在 mac 上根本不存在,做了就全军覆没;
//   ② 百分号编码的斜杠也跳不出去(靠 posix.normalize,不靠磁盘);
//   ③ **本机分支绝不去读远程根下的路径** —— 那正好是这条链路的前提所禁止的(远端代码落 mac 盘)。
//
// 变异验证(改 html-preview.ts 一行 → 跑本文件 → 精确还原):
//   A 本机那支的 `all.filter(e === null)` 去掉                        → 「同名远程根」那条红
//   A′ `resolvePreviewRequest` 的默认 roots 从 localRoots() 换回整张表 → 「默认只认本机根」红
//   B 远程匹配去掉 `posix.normalize`                                  → 「..%2F 跳不出去」红
//   C 最长匹配改成"第一个匹配"                                        → 「嵌套取最长」红
describe('resolvePreviewTarget · 远程分支', () => {
  const VM = '/home/u/proj' // VM 里的项目根:这台 mac 上不存在
  const remote = (p: string, entries: Array<[string, string | null]>) =>
    resolvePreviewTarget(previewUrlFor(p), entries)

  it('远程根下的文件 → 拆成 (engine, root, rel),不碰磁盘', () => {
    expect(remote(`${VM}/index.html`, [[VM, 'colima']])).toEqual({
      remote: true,
      engine: 'colima',
      root: VM,
      rel: 'index.html'
    })
    expect(remote(`${VM}/assets/a b.css`, [[VM, 'colima']])).toMatchObject({ rel: 'assets/a b.css' })
  })

  it('`..` 爬出远程根 → null(这一层 URL 解析就把它折掉了)', () => {
    const url = previewUrlFor(`${VM}/assets`) + '/../../../etc/passwd'
    expect(resolvePreviewTarget(url, [[VM, 'colima']])).toBeNull()
  })

  // ★ 这条才是 `posix.normalize` 真正挡的那一种,而且只有它是:
  //   · 字面的 `..` 和 `%2E%2E`,URL 解析那一步就折掉了(WHATWG 的 double-dot path segment
  //     明文包含 `%2e%2e` 这几种写法);
  //   · **但 `..%2F..%2F` 折不掉** —— 编码的是斜杠,URL 看到的是一个叫 `..%2F..%2Fetc` 的
  //     普通段。它熬过解析,直到 `decodeURIComponent` 之后才变回 `../../`。
  //   少了 normalize,`/home/u/proj/../../etc/passwd` 会**通过**前缀比对(它确实以根开头),
  //   然后原样发给节点 —— 那边虽然还有一道 safeResolve 兜着,但这一道是不该塌的。
  it('★ 百分号编码的斜杠(..%2F..%2F)也跳不出去', () => {
    const url = `selena-preview://f${VM}/..%2F..%2Fetc/passwd`
    expect(resolvePreviewTarget(url, [[VM, 'colima']])).toBeNull()
  })

  it('根本身(目录)不算 —— 不给列目录,也不自动找 index.html', () => {
    expect(remote(VM, [[VM, 'colima']])).toBeNull()
  })

  it('前缀相同的兄弟目录不算在内', () => {
    expect(remote(`${VM}-evil/x.html`, [[VM, 'colima']])).toBeNull()
  })

  it('★ 嵌套项目取最长匹配(给成父根 = 这次请求白白多读一整个仓库)', () => {
    const got = remote(`${VM}/sub/x.html`, [
      [VM, 'colima'],
      [`${VM}/sub`, 'colima']
    ])
    expect(got).toMatchObject({ root: `${VM}/sub`, rel: 'x.html' })
  })

  it('没登记过 → null(光会构造 URL 打不开任何东西,远程也一样)', () => {
    expect(remote(`${VM}/index.html`, [])).toBeNull()
    expect(remote(`${VM}/index.html`, [[VM, null]])).toBeNull() // 登记成本机的,那条路径在 mac 上不存在
  })

  it('本机根照旧走本机分支(realpath 那道闸一个字没松)', () => {
    expect(resolvePreviewTarget(previewUrlFor(join(root, 'index.html')), [[root, null]])).toEqual({
      remote: false,
      file: join(root, 'index.html')
    })
    expect(resolvePreviewTarget(previewUrlFor(join(root, 'escape.txt')), [[root, null]])).toBeNull()
  })

  // ★ 这条是「远端字节不落本机」的守门人:一个远程根碰巧和 mac 上某个真实目录同名时,本机那支绝不能
  //   readFileSync 它 —— 那读的是**这台 mac 的盘**,既读错了文件,又正好犯了整条链路的忌。
  it('★ 远程根和 mac 上某个真实目录同名 → 走远程,不读本机盘', () => {
    const got = resolvePreviewTarget(previewUrlFor(join(root, 'index.html')), [[root, 'colima']])
    expect(got).toEqual({ remote: true, engine: 'colima', root, rel: 'index.html' })
  })

  // ★ 同一件事的另一半:`resolvePreviewRequest` 不传 roots 时读的是模块里那张表,而它必须
  //   **只**看本机那些根。这一支不经过 resolvePreviewTarget 的过滤,是独立的一道。
  it('★ 不传 roots 时,默认只认登记成本机的那些根', () => {
    clearPreviewRoots()
    allowPreviewRoot(root, 'colima') // 同一个真实目录,但登记成"在 VM 上"
    expect(resolvePreviewRequest(previewUrlFor(join(root, 'index.html')))).toBeNull()
    allowPreviewRoot(root, null) // 改登记成本机 → 这才该读
    expect(resolvePreviewRequest(previewUrlFor(join(root, 'index.html')))).toBe(join(root, 'index.html'))
    clearPreviewRoots()
  })
})
