import { describe, it, expect } from 'vitest'
import { parseUnifiedDiff, changedLineCount, refineSpan } from '../shared/git-diff'
import { atomicGroups, buildPatch, type PatchSelection } from './git-patch'

// ⚠️ 这一份是整套 magit 里最重要的单测。
//
// 它守的不是"会不会报错",是**「规则写反了照样产出合法补丁、`git apply` 照样返回 0、
// 界面一切正常,只是索引里多了或少了几行」**。所以断言的是**产出的补丁文本逐字等于什么**,
// 不是"apply 成功了没有" —— 后者对这一类失效完全无感。
//
// 真仓库端到端那一层在 main/git-apply.test.ts,两层分工。

/** 从一段 diff 文本建 GitDiffFile(和主进程走同一条解析)。 */
const parse = (raw: string) => parseUnifiedDiff(raw, 'a.txt', 'unstaged')

const HEAD = ['diff --git a/a.txt b/a.txt', 'index 1111111..2222222 100644', '--- a/a.txt', '+++ b/a.txt', ''].join('\n')

/**
 * 一块:上下文 / 删一行 / 加一行 / 上下文。
 *
 * ⚠️ 头里的计数必须**和正文对得上**(旧侧 ctx1+old+ctx2=3,新侧 ctx1+new+ctx2=3)。
 * 第一版随手写了 `-1,4 +1,4`,于是"整块选中应当原样输出"那条红了 —— 红的是**夹具**不是代码。
 * 这类夹具错误在这一份里特别值得警惕:一份自相矛盾的 diff 会让人去改本来正确的算法。
 */
const ONE = `${HEAD}@@ -1,3 +1,3 @@
 ctx1
-old
+new
 ctx2
`

const all = (i: number): PatchSelection => ({ hunks: [{ index: i }] })
const pick = (i: number, lines: number[]): PatchSelection => ({ hunks: [{ index: i, lines }] })

describe('parseUnifiedDiff', () => {
  it('头与 hunk 分得开;`@@` 的四个数都读对', () => {
    const f = parse(ONE)
    expect(f.fileHeader).toBe(`${HEAD}`)
    expect(f.hunks).toHaveLength(1)
    expect(f.hunks[0]).toMatchObject({ oldStart: 1, oldCount: 3, newStart: 1, newCount: 3 })
    expect(f.hunks[0].lines.map((l) => l.kind).join('')).toBe(' -+ ')
  })

  it('`@@ -a +c @@` 不带计数 = 1 行 —— 漏了这条会当成 0 行', () => {
    const f = parse(`${HEAD}@@ -3 +3 @@\n-x\n+y\n`)
    expect(f.hunks[0]).toMatchObject({ oldCount: 1, newCount: 1 })
  })

  it('combined diff(`@@@`)当场拒绝,**不**按 unified 解析', () => {
    // 按 unified 解析会得到一堆语法合法、语义全错的 hunk,而且不报错。
    const f = parse(`${HEAD}@@@ -1,2 -1,2 +1,3 @@@\n++both\n`)
    expect(f.blocked).toBe('conflict')
    expect(f.hunks).toHaveLength(0)
  })

  it('二进制两种写法都认得', () => {
    expect(parse(`${HEAD}Binary files a/x.png and b/x.png differ\n`).blocked).toBe('binary')
    expect(parse(`${HEAD}GIT binary patch\nliteral 12\n`).blocked).toBe('binary')
  })

  it('纯 mode 变更 = 0 个 hunk,**不是**错误', () => {
    const f = parseUnifiedDiff(
      'diff --git a/a.sh b/a.sh\nold mode 100644\nnew mode 100755\n',
      'a.sh',
      'unstaged'
    )
    expect(f.blocked).toBeUndefined()
    expect(f.hunks).toHaveLength(0)
  })

  it('changedLineCount 不数上下文,也不数 `\\ No newline` 标记', () => {
    const f = parse(`${HEAD}@@ -1,3 +1,3 @@\n ctx\n-a\n+b\n\\ No newline at end of file\n`)
    expect(changedLineCount(f.hunks[0])).toBe(2)
  })
})

describe('refineSpan · 行内细化', () => {
  it('剥掉公共前后缀,剩下真正变了的那一段', () => {
    const s = refineSpan('const a = 1', 'const a = 42')
    expect(['const a = 1'.slice(s.aFrom, s.aTo), 'const a = 42'.slice(s.bFrom, s.bTo)]).toEqual(['1', '42'])
  })

  it('★ 前后缀不许重叠 —— 否则算出负长度,高亮会整段消失', () => {
    // 'aaa' → 'aaaa':公共前缀 3、公共后缀也 3,不夹一下就会算出 [3, 0)。
    const s = refineSpan('aaa', 'aaaa')
    expect(s.aTo).toBeGreaterThanOrEqual(s.aFrom)
    expect(s.bTo).toBeGreaterThanOrEqual(s.bFrom)
    expect('aaaa'.slice(s.bFrom, s.bTo)).toBe('a')
  })

  it('完全一样的两行给出空区间(调用方据此不画高亮)', () => {
    const s = refineSpan('same', 'same')
    expect(s.aTo - s.aFrom).toBe(0)
  })

  it('毫无共同点的两行:整行都是"变了的那一段"', () => {
    const s = refineSpan('abc', 'xyz')
    expect([s.aFrom, s.aTo, s.bFrom, s.bTo]).toEqual([0, 3, 0, 3])
  })

  it('空串不抛', () => {
    expect(() => refineSpan('', 'x')).not.toThrow()
    expect(() => refineSpan('x', '')).not.toThrow()
  })
})

describe('buildPatch · 正/反向的行变换规则', () => {
  const f = parse(ONE)

  it('整块 · 正向:原样', () => {
    const r = buildPatch(f, all(0), 'forward')
    expect(r.ok).toBe(true)
    expect(r.patch).toBe(`${HEAD}@@ -1,3 +1,3 @@\n ctx1\n-old\n+new\n ctx2\n`)
    expect([r.added, r.removed]).toEqual([1, 1])
  })

  it('只选 `+` · 正向:没选中的 `-` **降为上下文**(它在索引里存在)', () => {
    // 写成"丢掉"的话补丁少一行上下文 —— 依然合法,apply 依然成功,只是贴到了别处。
    const r = buildPatch(f, pick(0, [2]), 'forward')
    expect(r.patch).toBe(`${HEAD}@@ -1,3 +1,4 @@\n ctx1\n old\n+new\n ctx2\n`)
    expect([r.added, r.removed]).toEqual([1, 0])
  })

  it('只选 `-` · 正向:没选中的 `+` **整行丢弃**(它在索引里不存在)', () => {
    const r = buildPatch(f, pick(0, [1]), 'forward')
    expect(r.patch).toBe(`${HEAD}@@ -1,3 +1,2 @@\n ctx1\n-old\n ctx2\n`)
    expect([r.added, r.removed]).toEqual([0, 1])
  })

  it('只选 `+` · 反向:没选中的 `-` **整行丢弃**(它在新内容里不存在)', () => {
    const r = buildPatch(f, pick(0, [2]), 'reverse')
    expect(r.patch).toBe(`${HEAD}@@ -1,2 +1,3 @@\n ctx1\n+new\n ctx2\n`)
  })

  it('只选 `-` · 反向:没选中的 `+` **降为上下文**(它在新内容里存在)', () => {
    const r = buildPatch(f, pick(0, [1]), 'reverse')
    expect(r.patch).toBe(`${HEAD}@@ -1,4 +1,3 @@\n ctx1\n-old\n new\n ctx2\n`)
  })

  it('正反向对同一处选择给出的**不是**同一份补丁 —— 这条是防"两个方向共用一套规则"', () => {
    expect(buildPatch(f, pick(0, [2]), 'forward').patch).not.toBe(buildPatch(f, pick(0, [2]), 'reverse').patch)
  })
})

describe('buildPatch · 头部重算', () => {
  /** 两块:第一块加两行(净 +2),第二块加一行。第二块的原始 newStart 因此是 20+2=22。 */
  const TWO = `${HEAD}@@ -1,2 +1,4 @@
 a
+ins1
+ins2
 b
@@ -20,2 +22,3 @@
 c
+ins3
 d
`

  it('多 hunk 的 newStart 跟着**实际发出去**的净变化走 —— 单 hunk 时永远看不出来', () => {
    const f = parse(TWO)
    // 第一块只选 ins1(实际净 +1,而原始 diff 假定净 +2),第二块整块。
    // 第二块的 newStart 必须是 21,不是原始 diff 里的 22。
    const r = buildPatch(f, { hunks: [{ index: 0, lines: [1] }, { index: 1 }] }, 'forward')
    expect(r.patch).toBe(`${HEAD}@@ -1,2 +1,3 @@\n a\n+ins1\n b\n@@ -20,2 +21,3 @@\n c\n+ins3\n d\n`)
  })

  it('跳过的空 hunk 不算进"已发出",但**照样占着原始编号**', () => {
    const f = parse(TWO)
    // 第一块一行都没选 ⇒ 变换后没有任何改动 ⇒ 整块跳过。第二块的 new 侧因此完全没有前移:
    // newStart = 22 − 2(原始假定的 +2)+ 0(实际发出的)= 20。
    const r = buildPatch(f, { hunks: [{ index: 0, lines: [] }, { index: 1 }] }, 'forward')
    expect(r.patch).toBe(`${HEAD}@@ -20,2 +20,3 @@\n c\n+ins3\n d\n`)
  })

  it('只选后面那一块(前面的块压根没进选择)也要算上它占的原始编号', () => {
    const f = parse(TWO)
    const r = buildPatch(f, { hunks: [{ index: 1 }] }, 'forward')
    expect(r.patch).toBe(`${HEAD}@@ -20,2 +20,3 @@\n c\n+ins3\n d\n`)
  })

  it('新增整个文件:oldCount=0 要写成 `-0,0`', () => {
    const add = `diff --git a/n.txt b/n.txt
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/n.txt
@@ -0,0 +1,2 @@
+one
+two
`
    const f = parseUnifiedDiff(add, 'n.txt', 'untracked')
    const r = buildPatch(f, all(0), 'forward')
    expect(r.patch).toContain('@@ -0,0 +1,2 @@')
  })

  it('删掉整个文件:newCount=0 要写成 `+0,0`', () => {
    const del = `diff --git a/d.txt b/d.txt
deleted file mode 100644
index 3333333..0000000
--- a/d.txt
+++ /dev/null
@@ -1,2 +0,0 @@
-one
-two
`
    const f = parseUnifiedDiff(del, 'd.txt', 'unstaged')
    const r = buildPatch(f, all(0), 'forward')
    expect(r.patch).toContain('@@ -1,2 +0,0 @@')
  })

  it('改名的文件头**逐字复用**,不自己拼', () => {
    const ren = `diff --git a/old.txt b/new.txt
similarity index 88%
rename from old.txt
rename to new.txt
index 1111111..2222222 100644
--- a/old.txt
+++ b/new.txt
@@ -1,2 +1,2 @@
-a
+b
`
    const f = parseUnifiedDiff(ren, 'new.txt', 'unstaged')
    const r = buildPatch(f, all(0), 'forward')
    expect(r.patch).toContain('rename from old.txt')
    expect(r.patch).toContain('rename to new.txt')
    expect(r.patch).toContain('similarity index 88%')
  })
})

describe('buildPatch · `\\ No newline at end of file`', () => {
  // 这是三条里最要命的一条:「给文件末尾补一个换行」的 diff 里单选 `+foo`,
  // 生成的补丁**合法**、apply **会成功**,结果是末尾那个换行被悄悄改掉。
  const nl = `${HEAD}@@ -1,2 +1,2 @@
 keep
-foo
\\ No newline at end of file
+foo
`
  const f = parse(nl)

  it('标记被解析成一个 kind 为 `\\\\` 的条目,不是一行上下文', () => {
    expect(f.hunks[0].lines.map((l) => l.kind).join('')).toBe(' -\\+')
  })

  it('atomicGroups 把那一对圈在一起', () => {
    expect(atomicGroups(f.hunks[0])).toEqual([[1, 3]])
  })

  it('拆开选 ⇒ **拒绝**(主进程侧的第二道,不信任渲染层的约束)', () => {
    const r = buildPatch(f, pick(0, [3]), 'forward')
    expect(r.ok).toBe(false)
    expect(r.error).toContain('末尾有没有换行')
  })

  it('一起选 ⇒ 放行,而且标记不计入 `@@` 的行数', () => {
    const r = buildPatch(f, pick(0, [1, 3]), 'forward')
    expect(r.ok).toBe(true)
    // oldCount = keep + foo = 2(标记不算);newCount = keep + foo = 2。
    expect(r.patch).toBe(`${HEAD}@@ -1,2 +1,2 @@\n keep\n-foo\n\\ No newline at end of file\n+foo\n`)
  })

  it('标记跟着它前面那一行走:那一行被丢弃时标记也不发出去', () => {
    // 反向时没选中的 `-foo` 整行丢弃 —— 挂在它上面的标记必须一起消失,
    // 否则补丁里会出现一个"挂在上下文行上"的标记,而那改变的是**另一行**的换行状态。
    const r = buildPatch(f, pick(0, [3]), 'reverse')
    expect(r.ok).toBe(false) // atomic 先拦下
    const r2 = buildPatch(f, pick(0, [1, 3]), 'reverse')
    expect(r2.patch).toBe(`${HEAD}@@ -1,2 +1,2 @@\n keep\n-foo\n\\ No newline at end of file\n+foo\n`)
  })

  it('标记挂在**上下文行**上时不危险,不组 atomic', () => {
    // 两边末尾都没换行 —— 那个标记只是在陈述事实。
    const g = parse(`${HEAD}@@ -1,2 +1,2 @@\n-a\n+b\n ctx\n\\ No newline at end of file\n`)
    expect(atomicGroups(g.hunks[0])).toEqual([])
    expect(buildPatch(g, pick(0, [1]), 'forward').ok).toBe(true)
  })
})

describe('buildPatch · 拒绝的那些情况', () => {
  const f = parse(ONE)

  it('补丁一定以换行结尾 —— 不以换行结尾时 git 报的行号和真正的原因完全对不上', () => {
    expect(buildPatch(f, all(0), 'forward').patch.endsWith('\n')).toBe(true)
  })

  it('blocked 的文件直接拒,并把原因原样带出去', () => {
    const b = parse(`${HEAD}Binary files a/x.png and b/x.png differ\n`)
    const r = buildPatch(b, all(0), 'forward')
    expect(r.ok).toBe(false)
    expect(r.error).toContain('二进制')
  })

  it('没有文件头就拒 —— 拒绝自己拼一个', () => {
    const bad = parseUnifiedDiff('@@ -1,1 +1,1 @@\n-a\n+b\n', 'a.txt', 'unstaged')
    expect(buildPatch(bad, all(0), 'forward').ok).toBe(false)
  })

  it('坐标指向一行上下文 ⇒ 拒(渲染层送错了坐标,不能当成"选了个空")', () => {
    expect(buildPatch(f, pick(0, [0]), 'forward').ok).toBe(false)
  })

  it('hunk 下标越界 ⇒ 拒,并让人去按 g 刷新', () => {
    const r = buildPatch(f, all(9), 'forward')
    expect(r.ok).toBe(false)
    expect(r.error).toContain('刷新')
  })

  it('一处改动都不剩 ⇒ 拒,而不是发一份空补丁', () => {
    expect(buildPatch(f, pick(0, []), 'forward').ok).toBe(false)
  })
})

describe('buildPatch · 对合(apply 再反着 apply 回到原点)', () => {
  it('同一处选择:正向补丁的 body 与反向补丁的 body 互为对方的预像/后像', () => {
    // 不跑 git,纯看文本:正向补丁的**新**侧,必须等于反向补丁的**新**侧
    // (两者描述的是同一个"改完之后长什么样")。
    const f = parse(ONE)
    const fwd = buildPatch(f, all(0), 'forward').patch
    const rev = buildPatch(f, all(0), 'reverse').patch
    const newSide = (p: string) =>
      p
        .split('\n')
        .filter((l) => l.startsWith(' ') || l.startsWith('+'))
        .map((l) => l.slice(1))
        .join('\n')
    expect(newSide(fwd)).toBe(newSide(rev))
  })
})
