// 全文搜索 / 文件索引的异步版(2026-10-30,P9b)。
//
// 两件事要钉:
//  ① **结果和同步版逐条一致** —— 忽略规则、上限、二进制判断、结果顺序。两条路共用同一个
//     生成器,这里钉的是"驱动器没把哪一步漏掉 / 多做"。
//  ② **途中真的让出了事件循环** —— 这是换实现的全部理由。判据:搜索开始后排的一个
//     `setImmediate` 回调,要先于搜索完成被执行。一口气同步做完的实现(哪怕外面包一层
//     async)在这条上必红:它的 Promise 在微任务里就 resolve 了,轮不到 check 阶段。

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { basename, join } from 'path'
import { indexFiles, invalidateFileIndex, searchIn, searchInAsync, warmFileIndex } from './fs-core'
import type { SearchFlags } from '../shared/fs'

const F: SearchFlags = { caseSensitive: false, wholeWord: false, regex: false }

let root = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'selena-search-'))
})
afterEach(() => {
  invalidateFileIndex(root)
  rmSync(root, { recursive: true, force: true })
})

const put = (rel: string, content: string | Buffer): void => {
  const abs = join(root, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, content)
}

/** 把每种会被跳过 / 会被收的东西都摆一份。 */
function richTree(): void {
  put('a.ts', 'const needle = 1\nNeedle again\nno match\n')
  put('src/b.ts', 'x\nneedle_suffix\n  needle  \n')
  put('src/deep/c.md', 'needle in deep\n')
  put('src/Needle.txt', 'NEEDLE upper\n')
  put('node_modules/pkg/i.js', 'needle in node_modules\n')
  put('.git/HEAD', 'needle in git\n')
  put('dist/out.js', 'needle in dist\n')
  put('.hidden/h.ts', 'needle hidden\n')
  put('.dotfile', 'needle dot\n')
  put('bin.dat', Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x00, 0x01])) // "needle\0\1"
  put('big.txt', 'needle\n' + 'x'.repeat(512 * 1024)) // 超过 512KB 上限
}

async function bothEqual(query: string, flags: SearchFlags): Promise<void> {
  const sync = searchIn(root, query, flags)
  const async_ = await searchInAsync(root, query, flags)
  expect(async_).toEqual(sync)
}

describe('searchInAsync 与 searchIn 逐条一致', () => {
  it('各种 flags 组合 + 忽略 / 隐藏 / 二进制 / 超大文件', async () => {
    richTree()
    const combos: Array<[string, SearchFlags]> = [
      ['needle', F],
      ['needle', { ...F, caseSensitive: true }],
      ['needle', { ...F, wholeWord: true }],
      ['need.e', { ...F, regex: true }],
      ['need.e', F], // 不是正则时 . 是字面量
      ['needle', { ...F, hidden: true }],
      ['needle', { ...F, dir: 'src' }],
      ['needle', { ...F, dir: 'nope' }], // 范围找不到 → error
      ['needle', { ...F, dir: 'a.ts' }], // 范围是文件 → error
      ['(', { ...F, regex: true }], // 无效正则 → error
      ['   ', F] // 空查询
    ]
    for (const [q, fl] of combos) await bothEqual(q, fl)
    // 顺手确认这个夹具确实把每条规则都踩到了(不然上面全等是空对空)。
    const got = searchIn(root, 'needle', F).hits.map((h) => h.path)
    expect(got).toContain('a.ts')
    expect(got).toContain('src/deep/c.md')
    expect(got.some((p) => p.startsWith('node_modules') || p.startsWith('.git') || p.startsWith('dist'))).toBe(false)
    expect(got).not.toContain('bin.dat')
    expect(got).not.toContain('big.txt')
    expect(got).not.toContain('.dotfile')
  })

  it('命中数到顶(300)截断:同一处截断、同样的 300 条', async () => {
    put('many.txt', Array.from({ length: 400 }, (_, i) => `needle ${i}`).join('\n'))
    put('z-after.txt', 'needle after the cap\n')
    const r = await searchInAsync(root, 'needle', F)
    expect(r.truncated).toBe(true)
    expect(r.hits).toHaveLength(300)
    await bothEqual('needle', F)
  })

  // 超时放到 30s:要真建 4100 个文件再整树搜三遍。Linux 上 1s 内,Mac(APFS 小文件写入慢)
  // 在全量 npm test 并发下实测 5.9s,撞默认 5s 红过(2026-12-13 重装单测闸)。判据不涉及耗时。
  it('文件数到顶(4000)截断:同一处截断', { timeout: 30_000 }, async () => {
    for (let d = 0; d < 41; d++) for (let i = 0; i < 100; i++) put(`d${d}/f${i}.txt`, i % 50 === 0 ? 'needle\n' : 'x\n')
    const r = await searchInAsync(root, 'needle', F)
    expect(r.truncated).toBe(true)
    await bothEqual('needle', F)
  })
})

describe('flags.files:只搜点名的这几个文件', () => {
  const paths = (fl: SearchFlags): string[] => searchIn(root, 'needle', fl).hits.map((h) => h.path)

  it('只搜它们,次序照给的来', async () => {
    richTree()
    expect(paths({ ...F, files: ['src/deep/c.md', 'a.ts'] })).toEqual(['src/deep/c.md', 'a.ts', 'a.ts'])
    await bothEqual('needle', { ...F, files: ['src/deep/c.md', 'a.ts'] })
  })

  // 这几个是人打开着的,不是翻目录翻出来的:点开头、在忽略名单里也照搜。
  it('点开头的、在忽略名单里的也搜得到', () => {
    richTree()
    const files = ['.dotfile', '.hidden/h.ts', 'dist/out.js']
    expect(paths({ ...F, files })).toEqual(files)
  })

  it('二进制、太大、已经没了、目录都跳过,别的照搜', () => {
    richTree()
    expect(paths({ ...F, files: ['bin.dat', 'big.txt', 'gone.ts', 'src', 'a.ts'] })).toEqual(['a.ts', 'a.ts'])
  })

  it('★ 项目外头的不读:那儿真有这个文件、真有这个词,`..`、绝对路径、软链三种写法都搜不到', () => {
    richTree()
    const outside = mkdtempSync(join(tmpdir(), 'selena-search-outside-'))
    try {
      writeFileSync(join(outside, 'secret.txt'), 'needle outside\n')
      symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'))
      const files = [`../${basename(outside)}/secret.txt`, join(outside, 'secret.txt'), 'link.txt']
      expect(paths({ ...F, files: [...files, 'src/deep/c.md'] })).toEqual(['src/deep/c.md'])
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('一个都没点就是一处都没有,不是搜整个项目', () => {
    richTree()
    expect(searchIn(root, 'needle', { ...F, files: [] })).toEqual({ hits: [], truncated: false })
  })
})

describe('搜索途中让出事件循环', () => {
  it('★ 搜索开始后排的 setImmediate,先于搜索完成执行', async () => {
    for (let i = 0; i < 200; i++) put(`f${i}.txt`, `line\nneedle ${i}\n`)
    const order: string[] = []
    const p = searchInAsync(root, 'needle', F).then((r) => {
      order.push('done')
      return r
    })
    setImmediate(() => order.push('tick'))
    const r = await p
    expect(r.hits).toHaveLength(200)
    expect(order).toEqual(['tick', 'done'])
  })
})

describe('warmFileIndex(indexFiles 的异步版)', () => {
  it('结果与 indexFiles 一致,而且建完写进缓存(之后 indexFiles 拿到的就是同一个数组)', async () => {
    richTree()
    const warmed = await warmFileIndex(root)
    const fresh = indexFiles(root)
    expect(fresh).toBe(warmed) // 命中缓存 —— 没有再走一遍树
    invalidateFileIndex(root)
    expect([...indexFiles(root)].sort()).toEqual([...warmed].sort())
    expect(warmed).toEqual(indexFiles(root))
  })

  it('★ 建索引途中让出事件循环', async () => {
    for (let d = 0; d < 150; d++) put(`d${d}/f.txt`, 'x')
    const order: string[] = []
    const p = warmFileIndex(root).then(() => order.push('done'))
    setImmediate(() => order.push('tick'))
    await p
    expect(order).toEqual(['tick', 'done'])
  })

  it('并发的几次请求共用同一趟', async () => {
    for (let d = 0; d < 150; d++) put(`d${d}/f.txt`, 'x')
    const [a, b] = await Promise.all([warmFileIndex(root), warmFileIndex(root)])
    expect(a).toBe(b)
  })

  it('★ 建的途中被标脏(刚 new 了文件)→ 不写缓存,下一次能看到新文件', async () => {
    for (let d = 0; d < 150; d++) put(`d${d}/f.txt`, 'x')
    const p = warmFileIndex(root)
    // 让它先走几步,再在它让出线程的空档里建文件 + 标脏(本进程写操作的真实顺序)。
    await new Promise<void>((res) => setImmediate(res))
    put('zz-new.txt', 'x')
    invalidateFileIndex(root)
    await p
    expect(indexFiles(root)).toContain('zz-new.txt')
  })
})

// ── helm-ag 的多词查询走真后端(2026-11-11)──────────────────────────────────
// 单测里 ag-query 只验了正则本身;这里钉的是**后端的快拒那一步**没把它误杀 —— 两个词
// 在第 3 行同时出现、第 1 行只有一个词,整份文件那次 test 必须放行。
describe('helm-ag 多词查询 × searchIn', () => {
  it('★★ 两个词同一行才算,乱序也算,分在两行不算', async () => {
    const { parseAgQuery } = await import('../shared/ag-query')
    put('a.ts', 'selena only\nAgent only\nconst Agent = selena\n')
    put('b.ts', 'selena\nAgent\n')
    const q = parseAgQuery('selena Agent')
    if (!q.ok) throw new Error(q.error)
    const r = searchIn(root, q.regex, { caseSensitive: q.caseSensitive, wholeWord: false, regex: true })
    expect(r.hits.map((h) => `${h.path}:${h.line}`)).toEqual(['a.ts:3'])
  })

  it('★ 正则里的 ^ 是行首:第二行起的命中不再被整份文件的快拒丢掉', () => {
    put('c.ts', '// header\nimport x from "y"\n')
    const r = searchIn(root, '^import', { caseSensitive: false, wholeWord: false, regex: true })
    expect(r.hits.map((h) => `${h.path}:${h.line}`)).toEqual(['c.ts:2'])
  })
})

// ── 全词匹配 × 中文(2026-12-04)──────────────────────────────────────────────────
// 原实现拿 `\b` 包查询串,而 JS 的 `\b` 只认 ASCII 词字符 —— 汉字两侧都是"非词",`\b` 永远
// 不成立,于是开着「词」搜任何中文都是 0(连整行只有「会议」也是)。语义对齐 `rg -w`:
// 汉字算词字符,所以「会议纪要」整串是一个词,里面的「会议」按全词**不**算。
describe('全词匹配(「词」)× 中文', () => {
  const lines = (q: string, fl: SearchFlags = { ...F, wholeWord: true }): string[] =>
    searchIn(root, q, fl).hits.map((h) => h.preview)

  it('★★ 中文词两侧是空白 / 标点 / 行首行尾 ⇒ 命中', () => {
    put('a.md', '会议\n开 会议 了\n（会议）纪要\n会议,下午三点\n')
    expect(lines('会议')).toEqual(['会议', '开 会议 了', '（会议）纪要', '会议,下午三点'])
  })

  it('★ 嵌在更长的中文串里 ⇒ 不命中(和 rg -w / VSCode 一样,整串是一个词)', () => {
    put('a.md', '今天的会议纪要\n')
    expect(lines('会议')).toEqual([])
    // 对照:不开「词」时照常命中 —— 证明上面那条 0 是全词规则给的,不是文件没被扫到
    expect(lines('会议', F)).toEqual(['今天的会议纪要'])
  })

  it('★ 中英混排:贴着 ASCII 字母也算在词里', () => {
    put('a.md', 'a会议b\nAPI 会议\n')
    expect(lines('会议')).toEqual(['API 会议'])
  })

  it('ASCII 行为不变:needle_suffix 不算,needle 两侧空白算', () => {
    put('a.ts', 'needle_suffix\n  needle  \nneedles\n')
    expect(lines('needle')).toEqual(['needle'])
  })

  it('正则模式 + 全词:不加 u 标志,用户手打的多余转义照样能跑', () => {
    put('a.ts', 'a:b\n')
    expect(searchIn(root, 'a\\:b', { ...F, regex: true, wholeWord: true }).error).toBeUndefined()
    expect(lines('a\\:b', { ...F, regex: true, wholeWord: true })).toEqual(['a:b'])
  })
})
