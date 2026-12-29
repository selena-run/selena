// path-rewrite.ts —— 项目内旧绝对路径的扫描与改写(B5b / §5.3)。
//
// **一个 mock 都没有**,这是刻意的:`path-rewrite.ts` 不 import 任何 fs / electron,只认一个
// 三方法的 `RewriteIo`。所以这个文件给它一份内存实现(`fakeIo`),测的就是真代码本身 ——
// 本机和远端跑的也正是这一份。
//
// ── 变异验证记录(2026-08-25;脚本 scratchpad/mutate-b5b.mjs)────────────────────────
//   A `pathRefRegex` 去掉 `(?![A-Za-z0-9_.-])` → 「同前缀的邻居目录不许动」红
//   B `scanPathRefs` 去掉 `if (hits === 0) continue`(= 不再靠真读剔掉搜索的假命中)
//     → 「0 命中的不列出来」红
//   C `applyPathRewrites` 去掉 manual/skip 那道拦 → 「源码不给一键改」红
//   D `classifyForRewrite` 里 `.md` 从 auto 降成 ask → 「.md 默认勾上」红
//   E `usable()` 去掉 `isAbsolute` → 「相对路径一律不做」红
//   F 写冲突(`conflict`)当成成功 → 「扫完之后被改过的文件不覆盖」红
//   G `rememberMovedPaths` 里 from === to 也记 → tree-migrate.test.ts 那条红

import { describe, it, expect } from 'vitest'
import {
  applyPathRewrites,
  classifyForRewrite,
  countPathRefs,
  pathRefRegex,
  rewritePaths,
  scanPathRefs,
  type RewriteIo
} from './path-rewrite'
import type { FsReadResult, FsWriteResult, SearchFlags, SearchResult } from '../shared/fs'

const OLD = '/Users/me/code/proj'
const NEW = '/home/selena/work/proj'

// ── 内存 io ─────────────────────────────────────────────────────────────────────
//
// `search` 刻意做成**无边界的裸子串匹配** —— 真的 `searchIn` 就是那样(query 被正则转义之后
// 直接匹配,没有 `(?!…)` 那一位)。这是被测代码必须自己扛的现实:搜索会给出 `/w/proj2/x` 这种
// 假命中,由 `scanPathRefs` 真读一遍之后剔掉。
function fakeIo(
  files: Record<string, string>,
  opts?: { truncated?: boolean; error?: string; unreadable?: string[]; conflict?: string[]; big?: string[] }
): RewriteIo & { files: Record<string, string>; searched: SearchFlags[]; writes: string[] } {
  const searched: SearchFlags[] = []
  const writes: string[] = []
  const io = {
    files,
    searched,
    writes,
    search: async (query: string, flags: SearchFlags): Promise<SearchResult> => {
      searched.push(flags)
      if (opts?.error) return { hits: [], truncated: false, error: opts.error }
      const hits = Object.entries(files)
        .filter(([path]) => flags.hidden || !path.split('/').some((s) => s.startsWith('.')))
        .flatMap(([path, text]) =>
          text
            .split('\n')
            .map((line, i) => ({ path, line: i + 1, preview: line.trim().slice(0, 200) }))
            .filter((h) => h.preview.includes(query))
        )
      return { hits, truncated: opts?.truncated === true }
    },
    read: async (rel: string): Promise<FsReadResult | null> => {
      if (opts?.unreadable?.includes(rel)) return null
      const content = files[rel]
      if (content === undefined) return null
      if (opts?.big?.includes(rel)) return { content: '', truncated: true, binary: false, bytes: 9e6, mtime: 7 }
      return { content, truncated: false, binary: false, bytes: content.length, mtime: 7 }
    },
    write: async (rel: string, content: string, expectMtime: number): Promise<FsWriteResult> => {
      if (opts?.conflict?.includes(rel)) return { ok: false, conflict: true, mtime: 99 }
      expect(expectMtime).toBe(7) // 必须把读到的 mtime 递回来,否则冲突检测形同虚设
      writes.push(rel)
      files[rel] = content
      return { ok: true, conflict: false, mtime: 8 }
    }
  }
  return io
}

// ── 边界判据 ─────────────────────────────────────────────────────────────────────

describe('pathRefRegex / rewritePaths —— 只换真的是它的那些', () => {
  it('路径本身和它下面的一切都换', () => {
    expect(rewritePaths(`{"cwd":"${OLD}","f":"${OLD}/src/a.ts"}`, OLD, NEW)).toBe(`{"cwd":"${NEW}","f":"${NEW}/src/a.ts"}`)
  })

  it('★★ 同前缀的**邻居目录**一个字都不许动', () => {
    // 这是整条判据存在的唯一理由:`proj2` / `proj.bak` / `proj-old` 是**别人**,把它们改成
    // 「新路径2」是把一条本来有效的路径悄悄改成一个不存在的地方。
    for (const tail of ['2/README.md', '.bak/x', '-old', 'X']) {
      expect(rewritePaths(`${OLD}${tail}`, OLD, NEW)).toBe(`${OLD}${tail}`)
    }
  })

  it('后面跟"名字到头了"的字符时才换', () => {
    for (const tail of ['', '/', '"', ' ', "'", ')', ':', '\n', '**']) {
      expect(rewritePaths(`${OLD}${tail}`, OLD, NEW)).toBe(`${NEW}${tail}`)
    }
  })

  it('相对路径 / 太短 / 没变 → 一切归零(不是报错,是没什么可做)', () => {
    expect(rewritePaths(`x ${OLD}`, 'proj', NEW)).toBe(`x ${OLD}`)
    expect(rewritePaths('a/b', '/', NEW)).toBe('a/b')
    expect(rewritePaths(`x ${OLD}`, OLD, OLD)).toBe(`x ${OLD}`)
  })

  it('★★ countPathRefs 和 rewritePaths 用的是同一条判据', () => {
    // 分家的坏法没有任何报错:界面说「命中 3 处」,点下去改了 0 处,两边都觉得自己对。
    const raw = `${OLD}/a\n${OLD}2/b\n${OLD}\n`
    expect(countPathRefs(raw, OLD)).toBe(2)
    expect(countPathRefs(rewritePaths(raw, OLD, NEW), OLD)).toBe(0)
  })

  it('正则里的特殊字符按字面处理(路径里真的会有 `.` 和 `+`)', () => {
    const weird = '/w/p.a+b(1)'
    expect(rewritePaths(`"${weird}/x"`, weird, NEW)).toBe(`"${NEW}/x"`)
    expect(rewritePaths('"/w/pXa+b(1)/x"', weird, NEW)).toBe('"/w/pXa+b(1)/x"') // `.` 不是通配
    expect(pathRefRegex(weird).source).toContain('\\.')
  })
})

// ── 分类 ────────────────────────────────────────────────────────────────────────

describe('classifyForRewrite —— 分类只看路径', () => {
  it('★★ auto:文档 + 编辑器/工具自己的配置目录', () => {
    for (const p of [
      'README.md',
      'docs/a.mdx',
      '.claude/settings.local.json',
      '.claude/agents/x.md',
      '.vscode/launch.json',
      '.idea/workspace.xml'
    ]) {
      expect(classifyForRewrite(p)).toBe('auto')
    }
  })

  it('ask:文本配置和脚本 —— 里面的绝对路径可能指的是别人', () => {
    for (const p of ['docker-compose.yml', 'pyproject.toml', 'scripts/run.sh', 'tsconfig.json', 'Makefile', '.envrc']) {
      expect(classifyForRewrite(p)).toBe('ask')
    }
  })

  it('★★ manual:源码 —— 列出来,但不给一键改', () => {
    for (const p of ['src/a.ts', 'src/b.tsx', 'main.py', 'lib.rs', 'x.go', 'A.java', 'style.css']) {
      expect(classifyForRewrite(p)).toBe('manual')
    }
  })

  it('★★ skip:.git / node_modules 下一切,以及锁文件', () => {
    // `.git` 这一条是硬不变式:改它不是"配置写错了",是仓库坏了。搜索层已经挡了一道
    // (IGNORED),这里是最后一道 —— 分类不该依赖上游恰好也过滤了。
    for (const p of [
      '.git/config',
      '.git/worktrees/a/gitdir',
      'sub/.git/HEAD',
      'node_modules/x/package.json',
      'package-lock.json',
      'pnpm-lock.yaml',
      'Cargo.lock'
    ]) {
      expect(classifyForRewrite(p)).toBe('skip')
    }
  })
})

// ── 扫描 ────────────────────────────────────────────────────────────────────────

describe('scanPathRefs', () => {
  it('★★ 搜索必须带 hidden —— 不然价值最高的三类(.claude/.vscode/.idea)整片看不见', async () => {
    const io = fakeIo({
      '.claude/settings.local.json': `{"allow":["Read(${OLD}/**)"]}`,
      'README.md': `见 ${OLD}/docs`
    })
    const r = await scanPathRefs(io, OLD, NEW)
    expect(io.searched[0]).toMatchObject({ hidden: true, caseSensitive: true, regex: false, wholeWord: false })
    expect(r.files.map((f) => f.path)).toEqual(['.claude/settings.local.json', 'README.md'])
  })

  it('★★ 搜索必须大小写敏感 —— 否则会列出改写改不动的文件', async () => {
    // macOS 的文件系统默认不区分大小写,大小写不敏感的搜索会多找出 `/users/me/...`;但改写的
    // 正则是敏感的。宁可少列一条(漏个提示),不能让"命中 5 处"点下去改 3 处。
    const io = fakeIo({ 'a.md': `${OLD.toLowerCase()}/x` })
    const r = await scanPathRefs(io, OLD, NEW)
    expect(io.searched[0].caseSensitive).toBe(true)
    expect(r.files).toEqual([])
  })

  it('★★ 命中数是真读一遍数出来的 —— 搜索给的假命中(邻居目录)不列出来', async () => {
    const io = fakeIo({ 'a.md': `${OLD}2/x\n${OLD}.bak/y`, 'b.md': `${OLD}/z` })
    const r = await scanPathRefs(io, OLD, NEW)
    expect(r.files.map((f) => f.path)).toEqual(['b.md'])
    expect(r.files[0].hits).toBe(1)
  })

  it('多处命中数得对,证据行带真实行号', async () => {
    const io = fakeIo({ 'a.md': `x\n${OLD}/a and ${OLD}/b\ny\n${OLD}\n` })
    const r = await scanPathRefs(io, OLD, NEW)
    expect(r.files[0].hits).toBe(3)
    expect(r.files[0].lines).toEqual([
      { line: 2, text: `${OLD}/a and ${OLD}/b` },
      { line: 4, text: OLD }
    ])
  })

  it('★★ skip 的文件连列都不列(搜索给了也不算)', async () => {
    const io = fakeIo({ '.git/config': `worktree = ${OLD}`, 'package-lock.json': `"${OLD}/x"`, 'a.md': `${OLD}` })
    expect((await scanPathRefs(io, OLD, NEW)).files.map((f) => f.path)).toEqual(['a.md'])
  })

  it('★★ 读不到 / 太大的文件跳过,不记成 0 命中', async () => {
    // 记成 0 会让"读不了"伪装成"没有引用"—— 那是这一层最不该说的假话。
    const io = fakeIo({ 'a.md': `${OLD}`, 'big.md': `${OLD}`, 'gone.md': `${OLD}` }, { big: ['big.md'], unreadable: ['gone.md'] })
    expect((await scanPathRefs(io, OLD, NEW)).files.map((f) => f.path)).toEqual(['a.md'])
  })

  it('★★ 排序:auto → ask → manual(人先看到"建议改的",最后才是"你自己看")', async () => {
    const io = fakeIo({ 'src/z.ts': OLD, 'b.yml': OLD, 'a.yml': OLD, 'r.md': OLD })
    expect((await scanPathRefs(io, OLD, NEW)).files.map((f) => `${f.cls}:${f.path}`)).toEqual([
      'auto:r.md',
      'ask:a.yml',
      'ask:b.yml',
      'manual:src/z.ts'
    ])
  })

  it('★★ 搜索自己截断了,这一位必须传出去', async () => {
    const io = fakeIo({ 'a.md': OLD }, { truncated: true })
    expect((await scanPathRefs(io, OLD, NEW)).truncated).toBe(true)
  })

  it('★★ 搜索报错 → 原样带出来,files 恒空("搜不了"绝不能长得像"搜遍了没有")', async () => {
    const io = fakeIo({ 'a.md': OLD }, { error: '搜索没能送到执行节点' })
    const r = await scanPathRefs(io, OLD, NEW)
    expect(r).toMatchObject({ error: '搜索没能送到执行节点', files: [] })
  })

  it('from === to / 相对路径 → 一次搜索都不发', async () => {
    const io = fakeIo({ 'a.md': OLD })
    expect((await scanPathRefs(io, OLD, OLD)).files).toEqual([])
    expect((await scanPathRefs(io, 'proj', NEW)).files).toEqual([])
    expect(io.searched).toEqual([])
  })

  it('from / to 原样带回去 —— 界面上要写清"在把什么换成什么"', async () => {
    const r = await scanPathRefs(fakeIo({}), OLD, NEW)
    expect(r).toMatchObject({ from: OLD, to: NEW })
  })
})

// ── 改写 ────────────────────────────────────────────────────────────────────────

describe('applyPathRewrites', () => {
  it('真改,而且只改命中的那几处', async () => {
    const io = fakeIo({ 'a.md': `${OLD}/x\n${OLD}2/y\n${OLD}\n` })
    expect(await applyPathRewrites(io, OLD, NEW, ['a.md'])).toEqual([{ path: 'a.md', ok: true, replaced: 2 }])
    expect(io.files['a.md']).toBe(`${NEW}/x\n${OLD}2/y\n${NEW}\n`)
  })

  it('★★ manual(源码)在这一层**再拦一次** —— 只长在界面上的闸不算闸', async () => {
    const io = fakeIo({ 'src/a.ts': `const P = '${OLD}'` })
    const r = await applyPathRewrites(io, OLD, NEW, ['src/a.ts'])
    expect(r[0]).toMatchObject({ ok: false, replaced: 0 })
    expect(r[0].reason).toBeTruthy()
    expect(io.files['src/a.ts']).toBe(`const P = '${OLD}'`) // 一个字节都没动
    expect(io.writes).toEqual([])
  })

  it('★★ skip(.git / 锁文件)同样拦住', async () => {
    const io = fakeIo({ '.git/config': OLD, 'package-lock.json': OLD })
    const r = await applyPathRewrites(io, OLD, NEW, ['.git/config', 'package-lock.json'])
    expect(r.every((x) => !x.ok)).toBe(true)
    expect(io.writes).toEqual([])
  })

  it('★★ 一个失败不影响其余,每个文件都回一条结果', async () => {
    const io = fakeIo(
      { 'a.md': OLD, 'b.md': OLD, 'c.md': OLD, 'd.md': OLD },
      { conflict: ['b.md'], unreadable: ['c.md'], big: ['d.md'] }
    )
    const r = await applyPathRewrites(io, OLD, NEW, ['a.md', 'b.md', 'c.md', 'd.md', 'src/x.ts'])
    expect(r.map((x) => `${x.path}:${x.ok}`)).toEqual([
      'a.md:true',
      'b.md:false',
      'c.md:false',
      'd.md:false',
      'src/x.ts:false'
    ])
    expect(io.writes).toEqual(['a.md']) // 成的那个真写了,其余一个字节没动
    expect(r.slice(1).every((x) => !!x.reason)).toBe(true)
  })

  it('★★ 写冲突(扫完之后有人又改了这个文件)→ 不覆盖,而且说清原因', async () => {
    // 拿一份旧快照做替换再整份写回去,会把中间那次修改整个抹掉 —— 那比"没改成"坏得多。
    const io = fakeIo({ 'a.md': OLD }, { conflict: ['a.md'] })
    const r = await applyPathRewrites(io, OLD, NEW, ['a.md'])
    expect(r[0]).toMatchObject({ ok: false, replaced: 0 })
    expect(r[0].reason).toContain('又被改过')
    expect(io.files['a.md']).toBe(OLD)
  })

  it('0 命中 → ok:true / replaced:0,而且**不写盘**(据实说,不算失败)', async () => {
    const io = fakeIo({ 'a.md': '什么路径都没有' })
    expect(await applyPathRewrites(io, OLD, NEW, ['a.md'])).toEqual([{ path: 'a.md', ok: true, replaced: 0 }])
    expect(io.writes).toEqual([])
  })

  it('from 不可用(相对路径 / 没变)→ 整批拒,一个都不写', async () => {
    const io = fakeIo({ 'a.md': OLD })
    const r = await applyPathRewrites(io, 'proj', NEW, ['a.md'])
    expect(r).toEqual([{ path: 'a.md', ok: false, replaced: 0, reason: '旧路径不能拿来做替换。' }])
    expect(io.writes).toEqual([])
  })

  it('★★ 扫 → 改 → 再扫 一个来回:第二遍必须是干净的', async () => {
    const io = fakeIo({
      '.claude/settings.local.json': `{"allow":["Read(${OLD}/**)","Bash(cd ${OLD})"]}`,
      'README.md': `见 ${OLD}/docs 和 ${OLD}2/docs`,
      'src/a.ts': `const P = '${OLD}'`
    })
    const first = await scanPathRefs(io, OLD, NEW)
    expect(first.files.map((f) => `${f.cls}:${f.path}:${f.hits}`)).toEqual([
      'auto:.claude/settings.local.json:2',
      'auto:README.md:1',
      'manual:src/a.ts:1'
    ])
    const done = await applyPathRewrites(
      io,
      OLD,
      NEW,
      first.files.filter((f) => f.cls === 'auto').map((f) => f.path)
    )
    expect(done).toEqual([
      { path: '.claude/settings.local.json', ok: true, replaced: 2 },
      { path: 'README.md', ok: true, replaced: 1 }
    ])
    // 邻居目录 `…proj2/docs` 原样留着 —— 这是第一条判据在真流程里的证据。
    expect(io.files['README.md']).toBe(`见 ${NEW}/docs 和 ${OLD}2/docs`)
    // 第二遍只剩那个源码文件(它本来就不给一键改)。
    expect((await scanPathRefs(io, OLD, NEW)).files.map((f) => f.path)).toEqual(['src/a.ts'])
  })
})
