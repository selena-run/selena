import { describe, it, expect } from 'vitest'
import { formatRangeSpec, parseMultiFileDiff, parseRangeSpec, whyTuneBlocksApply, type GitDiffTune } from './git-diff'

// 这句话是**两边共用**的:主进程把它写进 GitDiffFile.applyBlockedWhy(防线),渲染层在按 `s`
// 的时候先拦一道(别让人白按)。各写一遍的话迟早只有一边跟着改 —— 而不一致的表现是
// 「主进程拒绝了,界面上却是另一个理由」。
describe('whyTuneBlocksApply', () => {
  it('默认 tune:没有理由,空串', () => {
    expect(whyTuneBlocksApply({})).toBe('')
  })

  // ★ 三档都挡 —— 它们忽略掉的东西不同,但对 hunk 坐标的破坏是一样的。
  it('★ 三档忽略空白都挡,而且都指路到「按 D w 关掉」', () => {
    for (const w of ['all', 'change', 'eol'] as const) {
      const why = whyTuneBlocksApply({ ignoreWhitespace: w })
      expect(why, w).not.toBe('')
      expect(why, w).toMatch(/D w/)
    }
    // 三句话各不相同 —— 说的是哪一档被忽略了,而那正是人要判断"我少看了什么"的依据。
    const said = new Set((['all', 'change', 'eol'] as const).map((w) => whyTuneBlocksApply({ ignoreWhitespace: w })))
    expect(said.size).toBe(3)
  })

  // ★ 算法**不**挡:它只改怎么切块,每一行的内容和普通 diff 一致,补丁照贴不误。
  //   一起挡掉省事,但那会教人以为换个算法也危险 —— 于是他连该用的时候也不敢用。
  it('★ 换算法不挡,哪怕和忽略空白一起开着也只按后者算', () => {
    for (const a of ['patience', 'histogram', 'minimal'] as const) {
      expect(whyTuneBlocksApply({ algorithm: a }), a).toBe('')
    }
    const both: GitDiffTune = { algorithm: 'patience', ignoreWhitespace: 'all' }
    expect(whyTuneBlocksApply(both)).toBe(whyTuneBlocksApply({ ignoreWhitespace: 'all' }))
  })
})

// `d r` 里人打进去的那一句(`main...HEAD`)。这一层的每一条错都是**静默**的:切错了照样能跑出
// 一份像模像样的 diff,只是比的是另外两个东西。
describe('parseRangeSpec', () => {
  it('两个点 / 三个点各自认出来,而且 symmetric 是分界', () => {
    expect(parseRangeSpec('main..HEAD')).toEqual({ from: 'main', to: 'HEAD', symmetric: false })
    expect(parseRangeSpec('main...HEAD')).toEqual({ from: 'main', to: 'HEAD', symmetric: true })
  })

  // ★ 先试三个点。反过来的话 `A...B` 会被两个点的规则切成 `A` 和 `.B` —— 而 `.B` 不报错,
  //   它是个合法的相对路径写法,git 只会说"unknown revision",人只看得见一句失败。
  it('★ 三个点不会被两个点的规则切成 `.B`', () => {
    const r = parseRangeSpec('main...HEAD')
    expect(r?.to).toBe('HEAD')
    expect(r?.to.startsWith('.')).toBe(false)
  })

  // 省一侧照 git 的规矩补 HEAD(`git diff main..` == `main..HEAD`)。
  it('省掉一侧补 HEAD,两侧都省就是 HEAD..HEAD', () => {
    expect(parseRangeSpec('main..')).toEqual({ from: 'main', to: 'HEAD', symmetric: false })
    expect(parseRangeSpec('..HEAD~3')).toEqual({ from: 'HEAD', to: 'HEAD~3', symmetric: false })
    expect(parseRangeSpec('..')).toEqual({ from: 'HEAD', to: 'HEAD', symmetric: false })
  })

  it('不是范围的一律 null —— 别把一条 ref 当成范围', () => {
    expect(parseRangeSpec('HEAD')).toBeNull()
    expect(parseRangeSpec('')).toBeNull()
    expect(parseRangeSpec('   ')).toBeNull()
    // ★ 四个点:git 自己都不认,这里也不能猜成三个点 + 一个多余的。
    expect(parseRangeSpec('A....B')).toBeNull()
  })

  // ★ 往返:标题栏回显的就是 `formatRangeSpec` 的结果,它必须和人打进去的那句一模一样 ——
  //   这一屏最容易出的错就是"以为自己打的是三个点",标题偷偷改写等于把唯一的证据抹掉。
  it('★ 解析再格式化回去,原样', () => {
    for (const s of ['main..HEAD', 'main...HEAD', 'v1.0..v2.0', 'origin/main...HEAD']) {
      const r = parseRangeSpec(s)
      expect(r, s).not.toBeNull()
      expect(formatRangeSpec(r!), s).toBe(s)
    }
  })

  it('两头的空格吃掉', () => {
    expect(parseRangeSpec('  main ... HEAD  ')).toEqual({ from: 'main', to: 'HEAD', symmetric: true })
  })
})

// magit 分栏(`SPC` 展示的 revision buffer)一次性摊开一条提交所有文件用 —— 拿 `git diff-tree -p`
// (不带 pathspec)取回来的整段多文件 patch,按 `diff --git` 边界切开,每段配一个正确的路径。
describe('parseMultiFileDiff', () => {
  it('修改 · 新增 · 删除 · 重命名(带内容改动)· 二进制 · 纯 mode 变更,一次全认对', () => {
    const raw = [
      'diff --git a/foo.txt b/foo.txt',
      'index 111..222 100644',
      '--- a/foo.txt',
      '+++ b/foo.txt',
      '@@ -1,2 +1,2 @@',
      '-old line',
      '+new line',
      ' context',
      'diff --git a/new.txt b/new.txt',
      'new file mode 100644',
      'index 0000000..333',
      '--- /dev/null',
      '+++ b/new.txt',
      '@@ -0,0 +1 @@',
      '+hello',
      'diff --git a/old.txt b/old.txt',
      'deleted file mode 100644',
      'index 444..0000000',
      '--- a/old.txt',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-bye',
      'diff --git a/a.txt b/b.txt',
      'similarity index 90%',
      'rename from a.txt',
      'rename to b.txt',
      'index 555..666 100644',
      '--- a/a.txt',
      '+++ b/b.txt',
      '@@ -1 +1,2 @@',
      ' same',
      '+added',
      'diff --git a/img.png b/img.png',
      'index 777..888 100644',
      'Binary files a/img.png and b/img.png differ',
      'diff --git a/script.sh b/script.sh',
      'old mode 100644',
      'new mode 100755'
    ].join('\n')

    const files = parseMultiFileDiff(raw)
    expect(files.map((f) => f.path)).toEqual(['foo.txt', 'new.txt', 'old.txt', 'b.txt', 'img.png', 'script.sh'])

    expect(files[0].hunks).toHaveLength(1)
    expect(files[0].hunks[0].lines.map((l) => l.kind + l.text)).toEqual(['-old line', '+new line', ' context'])

    expect(files[1].hunks[0].lines).toEqual([{ kind: '+', text: 'hello' }])
    expect(files[2].hunks[0].lines).toEqual([{ kind: '-', text: 'bye' }])

    // 重命名:路径按新名字(`GitCommitFile.path` 的约定),内容照样解析出两行。
    expect(files[3].hunks[0].lines.map((l) => l.kind + l.text)).toEqual([' same', '+added'])

    expect(files[4].blocked).toBe('binary')
    expect(files[5].hunks).toHaveLength(0) // 纯 mode 变更:有改动但没有 hunk

    // 每个文件的 fileHeader 只含自己那一段,不串到隔壁文件头上。
    for (const f of files) expect(f.fileHeader).not.toContain('\ndiff --git ')
  })

  it('空字符串(合并提交相对第一父没有改动)返回空数组,不是一份假的文件', () => {
    expect(parseMultiFileDiff('')).toEqual([])
  })
})
