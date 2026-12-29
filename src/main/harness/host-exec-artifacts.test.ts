// host-exec-artifacts —— 跑完之后把产出文件捞回去那一段。
//
// ⚠️ 这一组里有一半是**真的碰盘**(tmpdir 里造一棵小树),不是 mock。理由和 host-exec 那条
//    `zsh -n` 的语法测试一样:要钉的性质是"软链接跟不跟""`..` 逃不逃得出去",而那两件事只有
//    真文件系统答得了 —— 用假的 readdirSync 测出来的绿是我自己写的那份假设,不是行为。
//
// 起子进程那一头(压图的 `sips`)反过来:注入一个假的 runner。这台沙盒上根本没有 `sips`,
// 不注入的话"压不动 → 降级成元数据"那条分支是靠"碰巧没装"触发的,换台 mac 就不走了。

import { afterEach, describe, it, expect, beforeEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectArtifacts, globStaticPrefix, globToRegExp, sniffArtifactKind, type ArtifactProcRunner } from './host-exec-artifacts'
import { HOST_ARTIFACT_IMAGE_MAX_BYTES, HOST_ARTIFACT_MAX_FILES, type HostArtifact } from '../../shared/host-exec'

/** 这台机器上没有 sips,真实行为就是起不来 —— 把它钉死,别让结果取决于装没装。 */
const noSips: ArtifactProcRunner = async () => ({ code: 1 })

describe('globToRegExp', () => {
  it('★ 点号必须当字面量转义 —— 不转的话 reportXjson 也会命中 report.json', () => {
    expect(globToRegExp('report.json').test('report.json')).toBe(true)
    expect(globToRegExp('report.json').test('reportXjson')).toBe(false)
  })

  it('* 不跨目录', () => {
    expect(globToRegExp('*.png').test('a.png')).toBe(true)
    expect(globToRegExp('*.png').test('sub/a.png')).toBe(false)
  })

  it('** 跨目录', () => {
    expect(globToRegExp('**/*.json').test('a/b/c.json')).toBe(true)
  })

  // ★ `**/` 要能匹配**零层**目录,否则 `.selena-out/**/*.json` 命中不了 `.selena-out/a.json`
  //   —— 而那正是最常见的写法,漏了的症状是"我明明写了文件却说没匹配上"。
  it('★ **/ 匹配零层目录', () => {
    expect(globToRegExp('**/*.json').test('a.json')).toBe(true)
  })

  it('? 配一个字符,且不跨目录', () => {
    expect(globToRegExp('a?.txt').test('a1.txt')).toBe(true)
    expect(globToRegExp('a?.txt').test('a12.txt')).toBe(false)
    expect(globToRegExp('a?b').test('a/b')).toBe(false)
  })

  it('正则元字符一律当字面量(她的文件名里真的会有括号和加号)', () => {
    expect(globToRegExp('shot (1)+x.png').test('shot (1)+x.png')).toBe(true)
  })
})

describe('globStaticPrefix —— walk 从哪儿起步', () => {
  it.each([
    ['e2e/shots/*.png', 'e2e/shots', '*.png'],
    ['.selena-out/**/*.json', '.selena-out', '**/*.json'],
    ['report.json', '', 'report.json'],
    ['a/b/c.txt', 'a/b', 'c.txt'],
    ['*/x.png', '', '*/x.png']
  ])('%s → 从 "%s" 起,模式 "%s"', (glob, dir, rest) => {
    expect(globStaticPrefix(glob)).toEqual({ dir, rest })
  })
})

describe('sniffArtifactKind —— 按内容判,不按扩展名', () => {
  // ★ 顺序:PNG 里必然有 NUL 字节(IHDR 块长度那几个)。先判 NUL 的话**所有图片都会被判成
  //   二进制**,而那条 bug 的症状是"截图带回来了但看不见",没人会想到是判型顺序。
  it('★ PNG 魔数要在 NUL 判定之前 —— 否则所有图片都成二进制', () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)])
    expect(png.includes(0)).toBe(true) // 确认这张图里**真的**有 NUL,不然这条测试是空的
    expect(sniffArtifactKind(png)).toEqual({ kind: 'image', mimeType: 'image/png' })
  })

  it.each([
    ['JPEG', Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 'image/jpeg'],
    ['GIF', Buffer.from('GIF89a'), 'image/gif'],
    ['WEBP', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]), 'image/webp']
  ])('%s 认得出来', (_n, buf, mime) => {
    expect(sniffArtifactKind(buf)).toEqual({ kind: 'image', mimeType: mime })
  })

  it('纯 ASCII → text', () => {
    expect(sniffArtifactKind(Buffer.from('col_a,col_b\n1,2\n'))).toEqual({ kind: 'text' })
  })

  it('中文 UTF-8 → text', () => {
    expect(sniffArtifactKind(Buffer.from('列A,列B\n一,二\n'))).toEqual({ kind: 'text' })
  })

  it('夹着 NUL 的 → binary(不是图片的话,NUL 基本等同于二进制)', () => {
    expect(sniffArtifactKind(Buffer.from([0x61, 0x00, 0x62]))).toEqual({ kind: 'binary' })
  })

  it('不合法的 UTF-8 → binary', () => {
    expect(sniffArtifactKind(Buffer.from([0xc3, 0x28, 0xa0, 0xa1]))).toEqual({ kind: 'binary' })
  })

  // ★ 我们只读前 8 KiB,末尾可能正好把一个汉字切成两半 —— 那是**取样**造成的,不是文件的
  //   问题。少了那段回退,一个开头 8 KiB 处恰好有汉字的纯文本 CSV 会被判成二进制,然后她
  //   拿到的是一串 hex 而不是表格,而这种误判一年也不一定复现一次。
  it('★ 末尾被截断的多字节字符不算二进制', () => {
    const full = Buffer.from('a'.repeat(10) + '列')
    expect(sniffArtifactKind(full.subarray(0, full.length - 1))).toEqual({ kind: 'text' })
    expect(sniffArtifactKind(full.subarray(0, full.length - 2))).toEqual({ kind: 'text' })
  })

  it('空文件 → text(没有任何理由把它当二进制)', () => {
    expect(sniffArtifactKind(Buffer.alloc(0))).toEqual({ kind: 'text' })
  })
})

describe('collectArtifacts —— 真的碰盘', () => {
  let root = ''
  let mirror = ''
  const sig = new AbortController().signal
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)])

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'selena-artifact-test-'))
    mirror = join(root, 'selena-verify')
    mkdirSync(join(mirror, 'e2e', 'shots'), { recursive: true })
    mkdirSync(join(mirror, '.selena-out'), { recursive: true })
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('★ 一个都没命中时 → 没有 artifacts,但**有一句话**(缺席和"找过了没有"在她那边长得一样)', async () => {
    const r = await collectArtifacts({ verifyDir: mirror, globs: ['e2e/shots/*.png'], signal: sig, run: noSips })
    expect(r.artifacts).toBeUndefined()
    expect(r.note).toContain('一个文件都没匹配上')
  })

  it('文本文件 → text 档,内容带回来', async () => {
    writeFileSync(join(mirror, '.selena-out', 'r.csv'), '列A,列B\n1,2\n')
    const r = await collectArtifacts({ verifyDir: mirror, globs: ['.selena-out/*.csv'], signal: sig, run: noSips })
    expect(r.artifacts).toHaveLength(1)
    expect(r.artifacts?.[0]).toMatchObject({ path: '.selena-out/r.csv', kind: 'text' })
    expect(r.artifacts?.[0]?.text).toContain('列A,列B')
  })

  it('PNG → image 档,base64 + mimeType', async () => {
    writeFileSync(join(mirror, 'e2e', 'shots', 'a.png'), PNG)
    const r = await collectArtifacts({ verifyDir: mirror, globs: ['e2e/shots/*.png'], signal: sig, run: noSips })
    expect(r.artifacts?.[0]).toMatchObject({ path: 'e2e/shots/a.png', kind: 'image', mimeType: 'image/png' })
    expect(r.artifacts?.[0]?.data).toBe(PNG.toString('base64'))
  })

  // ★ 二进制**绝不能**进 text 档:那条路会把字节过一道有损 UTF-8 解码,回给她一屏 U+FFFD,
  //   而她会去怀疑自己的程序写坏了文件。
  it('★ 二进制只回元数据,text 字段必须是空的', async () => {
    writeFileSync(join(mirror, '.selena-out', 'x.bin'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0xfe]))
    const r = await collectArtifacts({ verifyDir: mirror, globs: ['.selena-out/*.bin'], signal: sig, run: noSips })
    expect(r.artifacts?.[0]?.kind).toBe('binary')
    expect(r.artifacts?.[0]?.text).toBeUndefined()
    expect(r.artifacts?.[0]?.data).toBeUndefined()
    expect(r.artifacts?.[0]?.note).toContain('50 4b 03 04')
  })

  // ★ 「agent 在这台 mac 上只能碰那一个派生目录」—— 这条前提由"从镜像根往下 walk"这个结构
  //   保证,不是靠在字符串里查 `..`。下面两条钉的就是这个结构。
  it('★ glob 里的 ../ 逃不出镜像', async () => {
    mkdirSync(join(root, 'secret'), { recursive: true })
    writeFileSync(join(root, 'secret', 'id_rsa'), 'PRIVATE KEY')
    const r = await collectArtifacts({ verifyDir: mirror, globs: ['../secret/*', '../../**/id_rsa'], signal: sig, run: noSips })
    expect(r.artifacts).toBeUndefined()
    expect(r.note).toContain('一个文件都没匹配上')
  })

  // ⚠️ 变异测试的记号(2026-10-09):只删 `isSymbolicLink()` 那一行,这条**不会**红 ——
  //    真正挡住它的是 `!e.isFile()`(Dirent 走 lstat 语义,软链接的 isFile/isDirectory 都是
  //    false)。两道一起删才红。写在这儿是为了别让下一个人拿这条测试去证明那一行还活着。
  it('★ 软链接不跟随 —— 一条指到镜像外面的软链接带不出任何东西', async () => {
    mkdirSync(join(root, 'secret'), { recursive: true })
    writeFileSync(join(root, 'secret', 'id_rsa'), 'PRIVATE KEY')
    symlinkSync(join(root, 'secret', 'id_rsa'), join(mirror, '.selena-out', 'leak.txt'))
    const r = await collectArtifacts({ verifyDir: mirror, globs: ['.selena-out/*'], signal: sig, run: noSips })
    expect(r.artifacts).toBeUndefined()
  })

  it('★ 按 mtime 倒序 —— 躺了三周的旧报告不许挤掉刚写出来的那张', async () => {
    for (const [name, sec] of [['old.txt', 1000], ['new.txt', 9000], ['mid.txt', 5000]] as const) {
      const p = join(mirror, '.selena-out', name)
      writeFileSync(p, name)
      utimesSync(p, sec, sec)
    }
    const r = await collectArtifacts({ verifyDir: mirror, globs: ['.selena-out/*.txt'], signal: sig, run: noSips })
    expect(r.artifacts?.map((a) => a.path)).toEqual(['.selena-out/new.txt', '.selena-out/mid.txt', '.selena-out/old.txt'])
  })

  it('★ 超出文件数上限时:只带前 N 个,**并且说清楚其余没带**(低报的清单比没有清单更坏)', async () => {
    for (let i = 0; i < HOST_ARTIFACT_MAX_FILES + 5; i += 1) writeFileSync(join(mirror, '.selena-out', `f${i}.txt`), `x${i}`)
    const r = await collectArtifacts({ verifyDir: mirror, globs: ['.selena-out/*.txt'], signal: sig, run: noSips })
    expect(r.artifacts).toHaveLength(HOST_ARTIFACT_MAX_FILES)
    expect(r.note).toContain(`命中 ${HOST_ARTIFACT_MAX_FILES + 5} 个`)
    expect(r.note).toContain('其余没带')
  })

  it('多条 glob 命中同一个文件时只算一次', async () => {
    writeFileSync(join(mirror, '.selena-out', 'r.json'), '{}')
    const r = await collectArtifacts({ verifyDir: mirror, globs: ['.selena-out/*.json', '.selena-out/r.json'], signal: sig, run: noSips })
    expect(r.artifacts).toHaveLength(1)
  })

  it('node_modules 整个跳过 —— 它在镜像里是真实存在的(npm ci 装的),扫它会让每次收尾卡住', async () => {
    mkdirSync(join(mirror, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(mirror, 'node_modules', 'pkg', 'a.json'), '{}')
    const r = await collectArtifacts({ verifyDir: mirror, globs: ['**/*.json'], signal: sig, run: noSips })
    expect(r.artifacts).toBeUndefined()
  })
})

// ── 压图那条路(注入 runner)────────────────────────────────────────────────────
//
// ⚠️ 这三条**只有注入才测得了**。原来 `shrinkImage` 直接调 `runProc` 起 `sips`,而这台 Linux
//    沙盒上没有 sips —— 三条分支全都走到"起不来 → 降级",测出来的绿换到真 mac 上就不成立了。

describe('图片超上限时的三条出口', () => {
  let root = ''
  let mirror = ''
  const sig = new AbortController().signal
  /** 一张**超过上限**的 PNG:魔数对,体积故意顶出 HOST_ARTIFACT_IMAGE_MAX_BYTES。 */
  const BIG_PNG = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(HOST_ARTIFACT_IMAGE_MAX_BYTES + 1024)
  ])

  /** 假 sips:往 `--out` 指的那个路径写 `bytes` 个字节,然后回 `code`。 */
  const fakeSips =
    (bytes: number, code = 0): ArtifactProcRunner =>
    async (o) => {
      const out = o.args[o.args.length - 1] as string
      if (code === 0) writeFileSync(out, Buffer.alloc(bytes, 0x41))
      return { code }
    }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'selena-shrink-test-'))
    mirror = join(root, 'selena-verify')
    mkdirSync(join(mirror, 'e2e', 'shots'), { recursive: true })
    writeFileSync(join(mirror, 'e2e', 'shots', 'big.png'), BIG_PNG)
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const pick = async (run: ArtifactProcRunner): Promise<HostArtifact | undefined> =>
    (await collectArtifacts({ verifyDir: mirror, globs: ['e2e/shots/*.png'], signal: sig, run })).artifacts?.[0]

  it('压成功 → image 档,mimeType 换成 jpeg,并说明压过', async () => {
    const a = await pick(fakeSips(1024))
    expect(a).toMatchObject({ path: 'e2e/shots/big.png', kind: 'image', mimeType: 'image/jpeg' })
    expect(a?.note).toContain('已压到长边')
  })

  // ★ 压不动时**必须降级成元数据**,不许把超标的原图硬塞回去 —— 一帧超限的后果不是"这条没用",
  //   是整条消息被 API 退回,而那次失败落在她的下一次调用上。
  it('★ sips 起不来 → binary,绝不回原图', async () => {
    const a = await pick(fakeSips(0, 1))
    expect(a?.kind).toBe('binary')
    expect(a?.data).toBeUndefined()
    expect(a?.note).toContain('压不动')
  })

  // ★ 压完还是超标也得降级。少了 `shrinkImage` 里那道 byteLength 检查,这条会回一张超限的 jpeg。
  it('★ 压完仍超上限 → 还是 binary', async () => {
    const a = await pick(fakeSips(HOST_ARTIFACT_IMAGE_MAX_BYTES + 1))
    expect(a?.kind).toBe('binary')
    expect(a?.data).toBeUndefined()
  })
})
