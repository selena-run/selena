// 换引擎时**真搬项目文件** —— `tree-migrate.ts` 的账(B5a / 方案 §5.2)。
//
// 这一组盯的不是「tar 跑通了没有」(那件事已经在真 VM 上手动实证过,见方案 §9.3),而是**七条只要
// 破一次就会安静地毁掉数据或悄悄骗人**的界线:
//   1. `.git` 永远不在排除规则里。丢了它 = 丢了全部历史,而 Git 面板只会说「这不是一个仓库」。
//   2. 排除名只认**单段目录名**。放开成任意 glob 的下场是「mac 上排掉了、VM 上没排掉」——
//      两边的 fnmatch 语义不一样(bsdtar 不带 FNM_PATHNAME,GNU tar 默认 --no-anchored)。
//   3. 远端路径**必须过 `shQuote`**。这些路径来自 projects.json(人自己挑的目录),一个
//      `; rm -rf ~` 就是一次远程命令执行。
//   4. mac 专属的 `--no-mac-metadata` **只许出现在 bsd 那一端**。给 GNU tar 传它会当场
//      「unrecognized option」—— 而那时报错来自远端 tar,看起来像「VM 坏了」。
//   5. `parseTreeStat` 形状不对**回 null,不猜**。猜出来的 0 会在账单上写「0 个文件」,
//      然后人就点了「搬过去」。
//   6. `spawnPipe` 等**两个**子进程都退出才判,且下游 EPIPE 不许冒成 unhandled error
//      (那会打死 Selena 主进程)。
//   7. `takeMovedSource` **取出即忘**。一颗 `rm -rf` 按钮不许在同一个路径上还能按第二次。
//
// 本文件不 mock 任何东西:被测模块只依赖 node:fs/child_process/path,临时目录和真 tar 都在手边。
//
// 变异验证(逐个改 tree-migrate.ts 一行 → 跑本文件 → 精确还原,九个都真的变红):
//   A `sanitizeExcludes` 去掉 `name === '.git'` 那一条          → 「.git 永远排不掉」红
//   B `sanitizeExcludes` 的元字符正则删掉                        → 「带斜杠/通配的不认」红
//   C `buildTarCreateArgs` 里 `if (opts.bsd)` 改成无条件 push    → 「GNU 那端不带 mac 参数」红
//   D `shQuote` 改成 `` `'${s}'` ``(不转义内部单引号)          → 「路径里的引号被闭合」红
//   E `parseTreeStat` 的 `if (!state || …) return null` 删掉     → 「缺行回 null」红
//   F `parseTreeStat` 的 `Math.max(0, tf - kf)` 改成 `tf - kf`   → 「exFiles 钳到 0」红
//   G `takeMovedSource` 里的 `movedSources.delete` 删掉          → 「取出即忘」红
//   H `spawnPipe` 里 `if (up.exitCode === null && !up.killed)` 改成 `if (false)`
//                                                              → 「下游提前收摊」超时挂死变红
//   I `statLocalTree` 的 `const hit = ex.has(e.name)` 改成 `false` → 「排除规则命中两处」红
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_TREE_EXCLUDES,
  buildRemoteCreateCommand,
  buildRemoteExtractCommand,
  buildRemoteStatCommand,
  buildTarCreateArgs,
  buildTarExtractArgs,
  emptyTreeStat,
  moveLocalTree,
  movedPathsFor,
  movedSourceFor,
  parseTreeStat,
  rememberMovedPaths,
  rememberMovedSource,
  resetMovedPaths,
  resetMovedSources,
  sanitizeExcludes,
  shQuote,
  spawnPipe,
  statLocalTree,
  takeMovedSource,
  tarExcludePatterns,
  treeName
} from './tree-migrate'

let root = ''
/** 在临时树里造一个文件(父目录自动建),内容长度就是它的字节数 —— 账单上那个数好断言。 */
const file = (rel: string, body = 'x'): string => {
  const p = join(root, rel)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, body)
  return p
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'selena-tree-'))
  resetMovedSources()
  resetMovedPaths()
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('sanitizeExcludes', () => {
  it('★ `.git` 无论怎么写都排不掉 —— 丢了它就是丢了全部历史', () => {
    expect(sanitizeExcludes(['.git'])).toEqual([])
    expect(sanitizeExcludes(['node_modules', '.git', 'dist'])).toEqual(['node_modules', 'dist'])
    // 默认表里本来就不该有它
    expect(DEFAULT_TREE_EXCLUDES).not.toContain('.git')
  })

  it('★ 只认单段目录名:带路径分隔符/通配/shell 元字符的一律不认', () => {
    expect(sanitizeExcludes(['src/**', 'a/b', 'a\\b', '*.log', 'x?y', 'a[0]'])).toEqual([])
    expect(sanitizeExcludes(["it's", 'a"b', '$HOME', 'a`b', 'a;b', 'has space'])).toEqual([])
    // 正常的单段名照收
    expect(sanitizeExcludes(['node_modules', '.venv', '__pycache__'])).toEqual(['node_modules', '.venv', '__pycache__'])
  })

  it('去空白、去重、跳过非字符串,`.` 和 `..` 也不认', () => {
    expect(sanitizeExcludes(['  dist  ', 'dist', '', '   '])).toEqual(['dist'])
    expect(sanitizeExcludes(['.', '..'])).toEqual([])
    expect(sanitizeExcludes([1, null, undefined, {}, ['dist'], 'build'])).toEqual(['build'])
    expect(sanitizeExcludes(undefined)).toEqual([])
  })
})

describe('tar 参数(两端必须成对正确)', () => {
  it('一个排除名 → 两条模式(顶层的 + 任意层级下的)', () => {
    expect(tarExcludePatterns('node_modules')).toEqual(['./node_modules', '*/node_modules'])
  })

  it('★ `--no-mac-metadata` 只在 bsd 那一端出现', () => {
    expect(buildTarCreateArgs({ dir: '/w/p', exclude: [], bsd: true })).toContain('--no-mac-metadata')
    expect(buildTarCreateArgs({ dir: '/w/p', exclude: [], bsd: false })).not.toContain('--no-mac-metadata')
  })

  it('argv 的形状:-C 在最前、-cf - . 在最后、每个排除名两条 --exclude=', () => {
    const args = buildTarCreateArgs({ dir: '/w/p', exclude: ['node_modules', 'dist'], bsd: false })
    expect(args.slice(0, 2)).toEqual(['-C', '/w/p'])
    expect(args.slice(-3)).toEqual(['-cf', '-', '.'])
    expect(args).toContain('--no-xattrs')
    expect(args).toContain('--no-acls')
    expect(args.filter((a) => a.startsWith('--exclude='))).toEqual([
      '--exclude=./node_modules',
      '--exclude=*/node_modules',
      '--exclude=./dist',
      '--exclude=*/dist'
    ])
  })

  it('解压端只有 -C 和 -xf -', () => {
    expect(buildTarExtractArgs('/vm/p')).toEqual(['-C', '/vm/p', '-xf', '-'])
  })
})

describe('远端命令(拼进 shell,所以路径必须转义)', () => {
  it('★ shQuote 把内部单引号转成 `\'\\\'\'` —— 否则一个路径就能闭合引号执行命令', () => {
    expect(shQuote('/w/p')).toBe(`'/w/p'`)
    expect(shQuote(`/w/it's`)).toBe(`'/w/it'\\''s'`)
    expect(shQuote(`'; rm -rf ~; echo '`)).toBe(`''\\''; rm -rf ~; echo '\\'''`)
  })

  it('解压那条先 mkdir -p 再解,两处路径都带引号', () => {
    expect(buildRemoteExtractCommand('/home/u/p')).toBe(`mkdir -p '/home/u/p' && tar -C '/home/u/p' -xf -`)
  })

  it('★ 远端打包那条**不带** --no-mac-metadata(GNU tar 不认),排除模式也各自带引号', () => {
    const cmd = buildRemoteCreateCommand('/home/u/p', ['node_modules'])
    expect(cmd).not.toContain('--no-mac-metadata')
    expect(cmd).toBe(
      `tar -C '/home/u/p' --no-xattrs --no-acls --exclude='./node_modules' --exclude='*/node_modules' -cf - .`
    )
  })

  it('远端数树:有规则时才出现 -prune,规则为空时不留空的 `\\( \\)`(那是语法错)', () => {
    const bare = buildRemoteStatCommand('/home/u/p', [])
    expect(bare).not.toContain('-prune')
    expect(bare).not.toMatch(/\\\(\s*\\\)/)
    expect(bare).toContain(`echo "EXDIRS"`)

    const withEx = buildRemoteStatCommand('/home/u/p', ['node_modules', 'dist'])
    expect(withEx).toContain(`-name 'node_modules' -o -name 'dist'`)
    expect(withEx).toContain('-prune')
    // 五行都在,而且路径处处带引号
    for (const k of ['STATE', 'TOTAL', 'KEEP', 'LINKS', 'EXDIRS']) expect(withEx).toContain(k)
    expect(withEx).toContain(`cd '/home/u/p'`)
  })
})

describe('parseTreeStat', () => {
  const out = ['STATE 1 0', 'TOTAL 120 9000', 'KEEP 100 5000', 'LINKS 3', 'EXDIRS node_modules dist'].join('\n')

  it('五行正常:keep 进 files/bytes,差额进 exFiles/exBytes', () => {
    expect(parseTreeStat(out)).toEqual({
      exists: true,
      empty: false,
      files: 100,
      bytes: 5000,
      exFiles: 20,
      exBytes: 4000,
      exDirs: ['node_modules', 'dist'],
      links: 3,
      truncated: false
    })
  })

  it('目录不存在那一支(STATE 0 1)', () => {
    const s = parseTreeStat(['STATE 0 1', 'TOTAL 0 0', 'KEEP 0 0', 'LINKS 0', 'EXDIRS'].join('\n'))
    expect(s).toEqual(emptyTreeStat(false))
  })

  it('★ 形状不对回 null —— 缺行、非数字、负数都不许猜出一个 0 来', () => {
    expect(parseTreeStat('')).toBeNull()
    expect(parseTreeStat(['STATE 1 0', 'TOTAL 1 1', 'KEEP 1 1'].join('\n'))).toBeNull() // 缺 LINKS
    expect(parseTreeStat(['STATE 1 0', 'TOTAL x 1', 'KEEP 1 1', 'LINKS 0'].join('\n'))).toBeNull()
    expect(parseTreeStat(['STATE 1 0', 'TOTAL -1 1', 'KEEP 1 1', 'LINKS 0'].join('\n'))).toBeNull()
    expect(parseTreeStat('tar: command not found')).toBeNull()
  })

  it('★ 两遍扫之间树被改了导致减法为负 → 钳到 0(账单上不许出现「排除了 -3 个文件」)', () => {
    const s = parseTreeStat(['STATE 1 0', 'TOTAL 10 100', 'KEEP 13 500', 'LINKS 0', 'EXDIRS'].join('\n'))
    expect(s?.exFiles).toBe(0)
    expect(s?.exBytes).toBe(0)
  })

  it('EXDIRS 空行 → 空数组(不是 [""])', () => {
    expect(parseTreeStat(['STATE 1 0', 'TOTAL 1 1', 'KEEP 1 1', 'LINKS 0', 'EXDIRS'].join('\n'))?.exDirs).toEqual([])
    expect(parseTreeStat(['STATE 1 0', 'TOTAL 1 1', 'KEEP 1 1', 'LINKS 0'].join('\n'))?.exDirs).toEqual([])
  })

  it('多余的行不影响解析(ssh 可能在前面塞一行 banner)', () => {
    expect(parseTreeStat(`Welcome to Ubuntu\n${out}`)?.files).toBe(100)
  })
})

describe('statLocalTree(和远端那条命令逐字段对齐)', () => {
  it('不存在的路径 → 忠实的空账,而不是抛', async () => {
    expect(await statLocalTree(join(root, 'nope'), [])).toEqual(emptyTreeStat(false))
  })

  it('空目录:exists 且 empty', async () => {
    const d = join(root, 'e')
    mkdirSync(d)
    const s = await statLocalTree(d, [])
    expect([s.exists, s.empty, s.files]).toEqual([true, true, 0])
  })

  it('数普通文件的个数和字节;隐藏文件也算「有东西」', async () => {
    file('p/a.txt', 'aaa')
    file('p/sub/b.txt', 'bb')
    file('p/.env', 'k=v')
    const s = await statLocalTree(join(root, 'p'), [])
    expect(s.files).toBe(3)
    expect(s.bytes).toBe(3 + 2 + 3)
    expect(s.empty).toBe(false)
    expect(s.exFiles).toBe(0)
    expect(s.exDirs).toEqual([])
  })

  it('★ 排除规则命中顶层和嵌套两处,被挡掉的进 exFiles/exBytes,exDirs 只列**真命中**的', async () => {
    file('p/keep.txt', 'k')
    file('p/node_modules/big.js', '0123456789')
    file('p/pkg/node_modules/nested.js', '01234')
    const s = await statLocalTree(join(root, 'p'), ['node_modules', 'never_here'])
    expect(s.files).toBe(1)
    expect(s.bytes).toBe(1)
    expect(s.exFiles).toBe(2)
    expect(s.exBytes).toBe(15)
    expect(s.exDirs).toEqual(['node_modules']) // 规则里写了但树里没有的不列
  })

  it('符号链接只数不跟随(不计字节、也不会顺着链接走进环)', async () => {
    file('p/a.txt', 'a')
    symlinkSync(join(root, 'p'), join(root, 'p', 'loop')) // 指向自己的父目录
    symlinkSync(join(root, 'p', 'a.txt'), join(root, 'p', 'a-link'))
    const s = await statLocalTree(join(root, 'p'), [])
    expect(s.links).toBe(2)
    expect(s.files).toBe(1)
    expect(s.bytes).toBe(1)
    expect(s.truncated).toBe(false)
  })

  it('读不动的时候置 truncated(数字变成下限),而不是抛', async () => {
    const f = file('p/a.txt', 'a')
    const s = await statLocalTree(f, []) // 拿一个**文件**当根:readdir 会 ENOTDIR
    expect(s.exists).toBe(true)
    expect(s.empty).toBe(false) // 读不动就不能说它是空的
    expect(s.truncated).toBe(true)
    expect(s.files).toBe(0)
  })
})

describe('moveLocalTree(同机搬树)', () => {
  it('源不在 → ok:false,人话里带路径', async () => {
    const r = await moveLocalTree(join(root, 'nope'), join(root, 'dst'), [])
    expect(r.ok).toBe(false)
    expect(r.error).toContain(join(root, 'nope'))
  })

  it('★ 没有排除规则 → 走 renameSync:源目录**整个消失**,文件数重新数目标端', async () => {
    file('src/a.txt', 'aaa')
    file('src/sub/b.txt', 'bb')
    const from = join(root, 'src')
    const to = join(root, 'dst')
    const r = await moveLocalTree(from, to, [])
    expect(r).toEqual({ ok: true, files: 2, bytes: 5 })
    expect(existsSync(from)).toBe(false) // rename 是移动,不是复制
    expect(readFileSync(join(to, 'sub', 'b.txt'), 'utf8')).toBe('bb')
  })

  it('★ 有排除规则 → 走 tar 管道:排掉的没过去,源还在(复制语义),目标目录自动建出来', async () => {
    file('src/keep.txt', 'k')
    file('src/node_modules/x.js', 'xxxx')
    file('src/pkg/node_modules/y.js', 'yy')
    const from = join(root, 'src')
    const to = join(root, 'deep', 'dst') // 父目录都不存在
    const r = await moveLocalTree(from, to, ['node_modules'])
    expect(r.ok).toBe(true)
    expect(r.files).toBe(1)
    expect(existsSync(join(to, 'keep.txt'))).toBe(true)
    expect(existsSync(join(to, 'node_modules'))).toBe(false)
    expect(existsSync(join(to, 'pkg', 'node_modules'))).toBe(false)
    expect(existsSync(join(from, 'node_modules', 'x.js'))).toBe(true) // 源一个字节没动
  })

  it('tar 那支保留 .git(排除规则里永远不该有它)', async () => {
    file('src/.git/HEAD', 'ref: refs/heads/main')
    file('src/a.txt', 'a')
    const to = join(root, 'dst')
    await moveLocalTree(join(root, 'src'), to, ['dist'])
    expect(readFileSync(join(to, '.git', 'HEAD'), 'utf8')).toBe('ref: refs/heads/main')
  })
})

describe('spawnPipe', () => {
  it('两个都退 0 → ok', async () => {
    const r = await spawnPipe({ cmd: 'sh', args: ['-c', 'echo hi'] }, { cmd: 'cat', args: [] })
    expect(r.ok).toBe(true)
  })

  it('★ 上游失败:退出码进 error,两端的 stderr 都收得到', async () => {
    const r = await spawnPipe({ cmd: 'sh', args: ['-c', 'echo boom >&2; exit 5'] }, { cmd: 'cat', args: [] })
    expect(r.ok).toBe(false)
    expect(r.error).toContain('退出码 5')
    expect(r.stderr).toContain('boom')
  })

  it('★ 下游失败(传完了但没落盘)也要判出来 —— 而且 EPIPE 不许冒成 unhandled error', async () => {
    const r = await spawnPipe({ cmd: 'sh', args: ['-c', 'exit 0'] }, { cmd: 'sh', args: ['-c', 'exit 7'] })
    expect(r.ok).toBe(false)
    expect(r.error).toContain('退出码 7')
  })

  it('★★ 下游提前收摊、上游还在猛写 → 掐掉上游并 resolve(原来这条真的挂死)', async () => {
    const r = await spawnPipe(
      { cmd: 'sh', args: ['-c', 'yes 0123456789 | head -c 40000000'] }, // 40MB,远超管道缓冲
      { cmd: 'sh', args: ['-c', 'exit 0'] } // 一个字节都不读就退
    )
    expect(r.ok).toBe(false)
    expect(r.error).toContain('提前退出')
    // 上游被我们 SIGTERM 掐掉的那个退出码**不许**当成真原因报出去
    expect(r.error).not.toContain('退出码')
  })

  it('命令根本不在 PATH 里 → 「起不来」,不是永不 resolve', async () => {
    const r = await spawnPipe({ cmd: 'selena-no-such-bin', args: [] }, { cmd: 'cat', args: [] })
    expect(r.ok).toBe(false)
    expect(r.error).toContain('起不来 selena-no-such-bin')
  })

  it('mkdir 选项:先把目标建出来;建不出来就带人话失败', async () => {
    const deep = join(root, 'a', 'b', 'c')
    expect((await spawnPipe({ cmd: 'sh', args: ['-c', 'echo x'] }, { cmd: 'cat', args: [] }, { mkdir: deep })).ok).toBe(true)
    expect(existsSync(deep)).toBe(true)

    const asFile = file('blocker', 'x')
    const bad = await spawnPipe({ cmd: 'sh', args: ['-c', ':'] }, { cmd: 'cat', args: [] }, { mkdir: join(asFile, 'sub') })
    expect(bad.ok).toBe(false)
    expect(bad.error).toContain('建不出目标目录')
  })
})

describe('刚才那次搬的源(那颗独立的删除按钮)', () => {
  const src = { path: '/w/proj', harnessId: null, projectName: 'proj' }

  it('记住之后问得到,别的项目问不到', () => {
    rememberMovedSource('p1', src)
    expect(movedSourceFor('p1')).toEqual(src)
    expect(movedSourceFor('p2')).toBeNull()
  })

  it('★ 取出即忘 —— 一颗 rm -rf 按钮不许在同一个路径上按第二次', () => {
    rememberMovedSource('p1', src)
    expect(takeMovedSource('p1')).toEqual(src)
    expect(takeMovedSource('p1')).toBeNull()
    expect(movedSourceFor('p1')).toBeNull()
  })

  it('同一个项目再搬一次 → 覆盖成新的源', () => {
    rememberMovedSource('p1', src)
    rememberMovedSource('p1', { ...src, path: '/w/proj2', harnessId: 'colima' })
    expect(movedSourceFor('p1')).toEqual({ path: '/w/proj2', harnessId: 'colima', projectName: 'proj' })
  })
})

describe('刚才那次搬的两头(给 B5b 的路径改写)', () => {
  const paths = { from: '/Users/me/code/proj', to: '/home/selena/work/proj' }

  it('记住之后问得到,别的项目问不到', () => {
    rememberMovedPaths('p1', paths)
    expect(movedPathsFor('p1')).toEqual(paths)
    expect(movedPathsFor('p2')).toBeNull()
  })

  it('★★ peek 不是 take —— 扫完可以反悔、可以只改一半再改另一半、改完还能再扫一遍核对', () => {
    // 和那颗删除按钮**刻意不一样**:那个按完就该忘,因为它没有第二次。
    rememberMovedPaths('p1', paths)
    expect(movedPathsFor('p1')).toEqual(paths)
    expect(movedPathsFor('p1')).toEqual(paths)
  })

  it('★★ from === to → 不记(没搬 = 没什么可改写的,留个入口只会让人点出一个空结果)', () => {
    rememberMovedPaths('p1', { from: paths.from, to: paths.from })
    expect(movedPathsFor('p1')).toBeNull()
  })

  it('★★ 和 movedSources 是两份记忆 —— 删完源之后路径改写仍然该能做', () => {
    rememberMovedPaths('p1', paths)
    rememberMovedSource('p1', { path: paths.from, harnessId: null, projectName: 'proj' })
    takeMovedSource('p1') // 那颗删除按钮按过了
    expect(movedPathsFor('p1')).toEqual(paths)
  })
})

describe('treeName', () => {
  it('去掉尾部斜杠再取目录名', () => {
    expect(treeName('/w/proj')).toBe('proj')
    expect(treeName('/w/proj/')).toBe('proj')
    expect(treeName('/w/proj///')).toBe('proj')
    expect(treeName('/home/u/code/selena')).toBe('selena')
  })

  it('根路径回空串(调用方据此不拼落点)', () => {
    expect(treeName('/')).toBe('')
    expect(treeName('')).toBe('')
  })
})
