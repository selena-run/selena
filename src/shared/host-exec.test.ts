// 宿主执行通道的词汇表。
//
// ⚠️ 这个文件是 2026-09-09 加 `sync` 档时**新建**的,所以它只覆盖 `coerceHostExecSync` 一个
//    函数。同文件里的 `coerceHostExecResult`(fail-closed 的那一道)、`tailOf`、
//    `isHostExecCommand`、`hostExecErrorText` **今天仍然是零单测** —— 那是这个模块早就有的
//    测试债,不是这次改动引入的。如实记在这儿,别让一个"有测试文件"的样子盖住它。

import { describe, expect, it } from 'vitest'
import {
  coerceArtifactGlobs,
  coerceHostExecArtifacts,
  coerceHostExecResult,
  coerceHostExecSync,
  headTailOf,
  hostExecBlocks,
  hostExecResultText,
  HOST_ARTIFACT_MAX_FILES,
  HOST_ARTIFACT_MAX_GLOBS,
  type HostArtifact,
  type HostExecResult
} from './host-exec'

describe('coerceHostExecSync', () => {
  it("只认 'reuse' 这一个字面量", () => {
    expect(coerceHostExecSync('reuse')).toBe('reuse')
  })

  it("'refresh' 原样过", () => {
    expect(coerceHostExecSync('refresh')).toBe('refresh')
  })

  // ★ 方向:这个值从 VM 里的模型嘴里出来,和 `command` 一样 UNTRUSTED。判据必须是白名单
  //   (只认 'reuse'),不能写成 `!== 'refresh'` —— 协议以后加档位时,一个这儿读不懂的值
  //   该落到「多同步一趟」那边。给错了 reuse 的后果是**跑旧代码而输出里看不出来**。
  it.each([
    ['缺席', undefined],
    ['null', null],
    ['空串', ''],
    ['大小写不对', 'Reuse'],
    ['带空格', ' reuse'],
    ['以后可能加的新档', 'incremental'],
    ['布尔', true],
    ['数字', 1],
    ['对象', { sync: 'reuse' }],
    ['数组', ['reuse']]
  ])('★ %s → refresh(保守兜底,不是"认不出就当 reuse")', (_why, v) => {
    expect(coerceHostExecSync(v)).toBe('refresh')
  })
})

// ── 附件(2026-10-09)──────────────────────────────────────────────────────────

describe('headTailOf —— 头尾双窗口', () => {
  const lines = (n: number): string => Array.from({ length: n }, (_, i) => `L${i + 1}`).join('\n')

  it('没超行数就原样回,也不说"截过"', () => {
    const r = headTailOf('a\nb\nc', 60, 40)
    expect(r).toEqual({ text: 'a\nb\nc', elided: false })
  })

  it('空输入回空串', () => {
    expect(headTailOf('')).toEqual({ text: '', elided: false })
  })

  // ★★ 这一条是整个附件通道存在的理由。`tailOf` 只留尾巴,对命令输出是对的(结论在最后),
  //    对**文件**是错的 —— 一万行 CSV 的表头在第 1 行。这条红了就说明又退回去只截尾巴了。
  it('★ 表头必须活着 —— 一万行里第 1 行还在', () => {
    const r = headTailOf(`列A,列B\n${lines(10_000)}`, 60, 40)
    expect(r.text.startsWith('列A,列B\n')).toBe(true)
    expect(r.elided).toBe(true)
  })

  it('★ 结尾也必须活着 —— 最后一行还在(不能变成只留头)', () => {
    const r = headTailOf(lines(10_000), 60, 40)
    expect(r.text.endsWith('L10000')).toBe(true)
  })

  it('中间省略要**打标记**,不能静默拼起来(拼起来会让人把第 60 行和第 9960 行读成相邻两行)', () => {
    const r = headTailOf(lines(1000), 60, 40)
    expect(r.text).toContain('中间省略 900 行')
    expect(r.text.split('\n')).toHaveLength(101) // 60 + 1 条标记 + 40
  })

  // 单行超长(minified JSON)时字符兜底**也要头尾各留一半**:只留开头的话收尾结构就没了。
  it('★ 单行超长 → 字符兜底同样留两头', () => {
    const r = headTailOf(`HEAD${'x'.repeat(50_000)}TAIL`, 60, 40, 1000)
    expect(r.text.startsWith('HEAD')).toBe(true)
    expect(r.text.endsWith('TAIL')).toBe(true)
    expect(r.text).toContain('中间省略')
    expect(r.elided).toBe(true)
  })
})

describe('coerceArtifactGlobs', () => {
  it('正常数组原样过', () => {
    expect(coerceArtifactGlobs(['e2e/shots/*.png', '.selena-out/r.json'])).toEqual(['e2e/shots/*.png', '.selena-out/r.json'])
  })

  it.each([
    ['非数组', 'e2e/*.png'],
    ['null', null],
    ['缺席', undefined],
    ['空数组', []],
    ['全是空串', ['', '   ']]
  ])('%s → undefined(= 这一趟不带附件)', (_why, v) => {
    expect(coerceArtifactGlobs(v)).toBeUndefined()
  })

  it('混在里面的非字符串被剔掉,剩下的照样用', () => {
    expect(coerceArtifactGlobs([1, 'a.txt', null, { x: 1 }])).toEqual(['a.txt'])
  })

  it('砍到上限', () => {
    expect(coerceArtifactGlobs(Array.from({ length: 50 }, (_, i) => `f${i}.txt`))).toHaveLength(HOST_ARTIFACT_MAX_GLOBS)
  })

  it('超长的那条剔掉(它只会是模型抽风抽出来的)', () => {
    expect(coerceArtifactGlobs(['x'.repeat(301), 'ok.txt'])).toEqual(['ok.txt'])
  })
})

describe('coerceHostExecArtifacts', () => {
  it('text 档原样过', () => {
    expect(coerceHostExecArtifacts([{ path: 'a.csv', kind: 'text', bytes: 12, text: '列A\n1' }])).toEqual([
      { path: 'a.csv', kind: 'text', bytes: 12, text: '列A\n1' }
    ])
  })

  it('image 档要 data + 白名单内的 mimeType', () => {
    const r = coerceHostExecArtifacts([{ path: 's.png', kind: 'image', bytes: 9, data: 'QUJD', mimeType: 'image/png' }])
    expect(r?.[0]).toMatchObject({ kind: 'image', data: 'QUJD', mimeType: 'image/png' })
  })

  // ★ 兜底方向:**降级成 binary,不是丢掉**。丢掉等于告诉她"这个文件不存在";降级说的是
  //   "文件在,内容没带回来" —— 后者是真的,而且她知道下一步该干什么(去 mac 上转)。
  it.each([
    ['kind 说 image 却没 data', { path: 'x.png', kind: 'image', bytes: 9 }],
    ['mimeType 不在白名单(塞进 content block 会让整条消息被 API 退回)', { path: 'x.tif', kind: 'image', bytes: 9, data: 'QQ==', mimeType: 'image/tiff' }],
    ['kind 说 text 却没 text', { path: 'x.txt', kind: 'text', bytes: 9 }],
    ['kind 根本读不懂', { path: 'x', kind: 'video', bytes: 9, data: 'QQ==' }],
    ['kind 缺席', { path: 'x', bytes: 9 }]
  ])('★ %s → 降级成 binary(只回元数据),而不是丢掉', (_why, raw) => {
    const r = coerceHostExecArtifacts([raw])
    expect(r).toHaveLength(1)
    expect(r?.[0]?.kind).toBe('binary')
    expect(r?.[0]?.path).toBe((raw as { path: string }).path)
  })

  it('没有 path 的那条才是真丢掉 —— 它连"哪个文件"都答不上来', () => {
    expect(coerceHostExecArtifacts([{ kind: 'text', bytes: 1, text: 'x' }])).toBeUndefined()
  })

  it.each([
    ['非数组', 'a.png'],
    ['空数组', []],
    ['缺席', undefined]
  ])('%s → undefined', (_why, v) => {
    expect(coerceHostExecArtifacts(v)).toBeUndefined()
  })

  it('砍到文件数上限', () => {
    const many = Array.from({ length: 50 }, (_, i) => ({ path: `f${i}`, kind: 'binary', bytes: 1 }))
    expect(coerceHostExecArtifacts(many)).toHaveLength(HOST_ARTIFACT_MAX_FILES)
  })
})

describe('coerceHostExecResult 带附件', () => {
  const ok = { ok: true, code: 0, tail: '' }

  it('附件接进来', () => {
    const r = coerceHostExecResult({ ...ok, artifacts: [{ path: 'a.txt', kind: 'text', bytes: 3, text: 'abc' }] })
    expect(r.artifacts?.[0]).toMatchObject({ path: 'a.txt', kind: 'text' })
  })

  // ★ `artifactNote` **不跟着 artifacts 一起判**:命中 0 个时它才是她唯一能看到的信息,
  //   而那恰恰是最该说的一种情况(产出物多半没写到她以为的地方)。
  it('★ 一个附件都没有时,那句说明照样留下来', () => {
    const r = coerceHostExecResult({ ...ok, artifactNote: '附件:e2e/shots/*.png 在镜像里一个文件都没匹配上。' })
    expect(r.artifacts).toBeUndefined()
    expect(r.artifactNote).toContain('一个文件都没匹配上')
  })

  it('没带附件字段时两个都缺席(不凭空造一句话出来)', () => {
    const r = coerceHostExecResult(ok)
    expect(r.artifacts).toBeUndefined()
    expect(r.artifactNote).toBeUndefined()
  })
})

// ── 结果 → 块(引擎无关那一层)────────────────────────────────────────────────

describe('hostExecBlocks', () => {
  const base: HostExecResult = { ok: true, code: 0, tail: 'done' }
  const img: HostArtifact = { path: 'e2e/shots/a.png', kind: 'image', bytes: 99, data: 'QUJD', mimeType: 'image/png' }

  it('没有附件时就一块正文', () => {
    expect(hostExecBlocks(base)).toEqual([{ kind: 'text', text: hostExecResultText(base) }])
  })

  it('默认吃图:抬头 + 图两块', () => {
    const b = hostExecBlocks({ ...base, artifacts: [img] })
    expect(b).toHaveLength(3)
    expect((b[1] as { text: string }).text).toContain('e2e/shots/a.png')
    expect(b[2]).toEqual({ kind: 'image', data: 'QUJD', mimeType: 'image/png' })
  })

  // ★ 这条是「不做成 Claude 独享」的那一位。一台喂不进内联图的引擎走 `images:false`,图片档
  //   **必须降级成一行写明情况的文本,不能静默丢掉** —— 丢掉的话她看见抬头却永远等不到图,
  //   然后去怀疑截图没生成(同采集那头"低报的清单比没有清单更坏")。
  it('★ images:false —— 图降级成一行文本,绝不消失、也不冒出 image 块', () => {
    const b = hostExecBlocks({ ...base, artifacts: [img] }, { images: false })
    expect(b.filter((x) => x.kind === 'image')).toHaveLength(0)
    expect(b).toHaveLength(3)
    const last = b[2] as { kind: string; text: string }
    expect(last.kind).toBe('text')
    expect(last.text).toContain('显示不了')
    expect(last.text).toContain('e2e/shots/a.png') // 她还得知道去哪儿找
  })

  it('images:true 和缺席同义(别让"没传 opts"变成最差的那一档)', () => {
    const a = { ...base, artifacts: [img] }
    expect(hostExecBlocks(a, { images: true })).toEqual(hostExecBlocks(a))
  })

  it('二进制档只出抬头一块', () => {
    const b = hostExecBlocks({ ...base, artifacts: [{ path: 'app.zip', kind: 'binary', bytes: 2048, note: '2048 字节' }] })
    expect(b).toHaveLength(2)
    expect((b[1] as { text: string }).text).toContain('app.zip')
  })

  it('文本档:抬头 + 内容;空文件也要出一块(不然抬头下面是空的)', () => {
    expect(hostExecBlocks({ ...base, artifacts: [{ path: 'r.csv', kind: 'text', bytes: 5, text: '列A' }] })[2]).toEqual({
      kind: 'text',
      text: '列A'
    })
    expect(hostExecBlocks({ ...base, artifacts: [{ path: 'e.txt', kind: 'text', bytes: 0 }] })[2]).toEqual({
      kind: 'text',
      text: '(空文件)'
    })
  })
})

describe('hostExecResultText', () => {
  it('★ artifactNote 照样进正文 —— 命中 0 个时它是她唯一能看到的信息', () => {
    const t = hostExecResultText({ ok: true, code: 0, tail: '', artifactNote: '附件:*.png 一个文件都没匹配上。' })
    expect(t).toContain('一个文件都没匹配上')
  })

  it('失败时带上错误的人话', () => {
    expect(hostExecResultText({ ok: false, code: null, tail: '', error: 'redline' })).toContain('安全红线')
  })
})
