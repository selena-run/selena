// 换引擎时把这个项目已有的会话搬到新目录名下 —— `transcript-migrate.ts` 的账。
//
// 这一组盯的不是「函数跑通了没有」,而是**四条只要破一次就会安静地毁掉历史**的界线:
//   1. 搬的是**整棵子树**。真实的 `~/.claude/projects/<slug>/` 里除了 `<uuid>.jsonl`,还有
//      `<uuid>/tool-results/*.txt`(大块工具输出的外溢)和 `memory/*.md`(这个项目的长期记忆)。
//      只搬 jsonl 的后果最安静:项目还在、会话还在,只是它忘了所有你让它记住的事。
//   2. 路径改写**只动 `.jsonl` 和 `.md`**。`tool-results/*.txt` 是"某个工具当时真的返回了什么"
//      的存档,改它就是伪造记录 —— 所以那份必须**逐字节**不变。
//   3. 替换**带边界判断**。裸 `split(from).join(to)` 会把记录里提到过的 `/w/proj2` 一起改掉:
//      一条指向别人项目的路径被悄悄改成一个不存在的地方,而且没有任何报错。
//   4. 同名**绝不覆盖**。目标那边的同名文件只可能是"以前搬过一次"留下的,覆盖=拿旧的盖新的。
//
// homedir 换成临时目录(`transcriptDirFor` 靠它算仓库目录),`./images` 和 `electron` 一并挡掉
// —— 被测模块 import 的是 `./transcript`,而它为了图片解析拖着 electron;这一组一个图都不碰。
//
// 变异验证(逐个改 transcript-migrate.ts 一行 → 跑本文件 → 精确还原,五个都真的变红):
//   A `rewritePaths` 的正则换成 `raw.split(from).join(to)` → 「同前缀的邻居目录不许动」红
//   B `REWRITE_EXTS` 加上 `.txt`                          → 「tool-results 逐字节不变」红
//   C `migrateSessions` 去掉 `if (fromDir === toDir) return` → 「slug 撞车时一个字节不动」红
//   D `existsSync(dst)` 那个分支改成继续 renameSync(覆盖)  → 「同名不覆盖」红
//   E `walk` 里 `e.isDirectory()` 那支直接 continue(不递归)→ 「memory 和 tool-results 跟着搬」红
//
// B5.1(`fixHistoryProject`)那一组的变异,同样五个都真的变红:
//   F `rec.project !== from` 换成 `!String(rec.project).startsWith(from)`(前缀改写)
//     → 「子目录那条 cwd 不动」红
//   G 没改的行也走一遍 `JSON.stringify(rec)` → 「别的项目那些行逐字节不动」红
//     ⚠️ 这一条第一次跑是**绿的** —— 因为样本行是 `JSON.stringify` 自己造的,往返当然稳定。
//     真实的 history.jsonl 是别人写的,可能带 `": "` 的空格、可能把中文写成 `\uXXXX`。所以
//     那两行样本(`OTHER_RAW` 和 `mentions`)现在是**手写的非规范 JSON**,这条断言才真的钉住。
//   H 删掉 `if (report.changed === 0) return report` → 「一行都不匹配就连 mtime 都不碰」红
//   I `JSON.parse` 失败那支从 `return line` 改成 `return ''`(丢掉那行)→ 「原样留着」红
//   J 去掉 `from === to` 那道闸 → 「from === to 全零」红(否则它会把每行重写成同一个值,
//     报 changed>0 并且真的动了文件)
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let home = ''
vi.mock('node:os', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:os')>()
  return { ...real, homedir: () => home }
})
vi.mock('./images', () => ({ saveImageBytes: () => null }))
vi.mock('electron', () => ({ app: { getPath: () => home } }))

import { fixHistoryProject, migrateSessions, planSessionMigration, rewritePaths } from './transcript-migrate'
import { claudeHomeDir } from './transcript-dir'

/** 与 `transcriptDirFor` 同一条有损变换 —— 测试自己算一遍,才能断"它算到了哪个目录"。 */
const slug = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, '-')
const repo = (cwd: string): string => join(home, '.claude', 'projects', slug(cwd))

const OLD = '/Users/me/workspace/proj'
const NEW = '/home/vm/selena-node/work/proj'

/** 一行真实形状的 jsonl(CLI 每行都带 `cwd`,那是它判会话归属的依据)。 */
const line = (cwd: string, text: string): string =>
  JSON.stringify({ type: 'user', cwd, message: { content: text }, uuid: 'u-1' })

/** 在某条 cwd 的仓库目录下摆一棵真实布局的树;返回那个目录。 */
function seedRepo(cwd: string): string {
  const dir = repo(cwd)
  mkdirSync(join(dir, 'sess-a', 'tool-results'), { recursive: true })
  mkdirSync(join(dir, 'memory'), { recursive: true })
  writeFileSync(join(dir, 'sess-a.jsonl'), `${line(cwd, '第一问')}\n${line(cwd, `看看 ${cwd}/src/a.ts`)}\n`, 'utf8')
  writeFileSync(join(dir, 'sess-b.jsonl'), `${line(cwd, '另一条会话')}\n`, 'utf8')
  writeFileSync(join(dir, 'sess-a', 'tool-results', 'r1.txt'), `ls ${cwd}\n总共 3 个文件\n`, 'utf8')
  writeFileSync(join(dir, 'memory', 'why.md'), `构建脚本在 ${cwd}/scripts/build.sh。\n`, 'utf8')
  return dir
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'selena-migrate-'))
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

// ★ 这条守的是**上面那个临时 home 真的管用**。这一组里「真的搬」那几条是真的 `renameSync` +
//   `rmSync`,而落点是被测代码自己用 `transcriptDirFor()` 算出来的 —— 它要是没落在 `home` 里,
//   这一组就在**你真实的 `~/.claude/projects` 上动手**,而表现只是几条断言变红,没有任何一句话
//   提醒你刚才删掉了什么。
//
//   2026-09-04 就差这一步:`claudeHomeDir()` 是 `env.CLAUDE_CONFIG_DIR || homedir()/.claude`,
//   而从 Selena 主进程派生的进程里那个变量恒有值,于是 `vi.mock('node:os')` 那个 homedir 桩
//   被整个架空。现在 `vitest.setup.ts` 把变量抹了,但纪律会忘、开关会再加,所以判据落在
//   **被测代码算出来的那条路径**上,不是"我们记得抹了哪个变量" —— 以后再冒出别的 env 开关,
//   这条一样会红。
it('★ 被测代码算出来的 Claude 家目录必须落在临时 home 里 —— 否则这一组是在真实历史上动手', () => {
  expect(home).not.toBe('')
  expect(claudeHomeDir().startsWith(home)).toBe(true)
})

// ── rewritePaths ────────────────────────────────────────────────────────────────
describe('rewritePaths —— 换路径,但只换真的是它的那些', () => {
  it('JSON 字段里的整条路径、以及它下面的子路径,都换掉', () => {
    const raw = `{"cwd":"${OLD}","file":"${OLD}/src/a.ts"}`
    expect(rewritePaths(raw, OLD, NEW)).toBe(`{"cwd":"${NEW}","file":"${NEW}/src/a.ts"}`)
  })

  it('★ 同前缀的**邻居**目录一个都不许动(裸 split/join 会在这里把别人的项目改坏)', () => {
    const raw = [
      `"cwd":"${OLD}"`, // 换
      `"a":"${OLD}2/README.md"`, // 不换:那是 proj2,另一个项目
      `"b":"${OLD}.bak/x"`, // 不换:那是 proj.bak
      `"c":"${OLD}-old"`, // 不换:那是 proj-old
      `"d":"${OLD}_v2"` // 不换:那是 proj_v2
    ].join(',')
    const out = rewritePaths(raw, OLD, NEW)
    expect(out).toBe(
      [`"cwd":"${NEW}"`, `"a":"${OLD}2/README.md"`, `"b":"${OLD}.bak/x"`, `"c":"${OLD}-old"`, `"d":"${OLD}_v2"`].join(
        ','
      )
    )
    // 反过来说清楚:那四条邻居路径原文仍在(没被换成 NEW 开头的东西)
    expect(out.split(OLD).length - 1).toBe(4)
  })

  it('后面跟着 / 、引号、空格、行尾、) 的都算"到头了",一律换', () => {
    for (const tail of ['/src', '"', ' 这个目录', '', ')', ':12']) {
      expect(rewritePaths(`${OLD}${tail}`, OLD, NEW)).toBe(`${NEW}${tail}`)
    }
  })

  it('一段文本里出现多次就换多次(g 标志,不是只换第一处)', () => {
    const raw = `cd ${OLD} && ls ${OLD}/src && cat ${OLD}/a.md`
    expect(rewritePaths(raw, OLD, NEW)).toBe(`cd ${NEW} && ls ${NEW}/src && cat ${NEW}/a.md`)
  })

  it('from 里带正则元字符也不炸、也不当通配(转义过)', () => {
    const weird = '/w/p(a)+b[1]'
    expect(rewritePaths(`"cwd":"${weird}/x"`, weird, NEW)).toBe(`"cwd":"${NEW}/x"`)
    // `.` 不能当"任意字符"用:/w/pXaYb 这种长得像的不许被换
    expect(rewritePaths('"cwd":"/w/pXa"', '/w/p.a', NEW)).toBe('"cwd":"/w/pXa"')
  })

  it('from === to / 非绝对路径 / 太短 → 原样返回(这三种情况改内容只会造成损害)', () => {
    const raw = `"cwd":"${OLD}"`
    expect(rewritePaths(raw, OLD, OLD)).toBe(raw)
    expect(rewritePaths(raw, 'proj', NEW)).toBe(raw) // 相对路径:"proj" 到处都是,换了就是乱改
    expect(rewritePaths('a/b', '/', NEW)).toBe('a/b') // 长度 < 2:'/' 会命中整份文本
  })
})

// ── planSessionMigration ────────────────────────────────────────────────────────
describe('planSessionMigration —— 动手前的账(「用户确定」看的就是这几个数)', () => {
  it('数顶层会话数、连子目录的文件总数、有没有 memory', () => {
    seedRepo(OLD)
    const plan = planSessionMigration(OLD, NEW)
    expect(plan).toMatchObject({
      from: OLD,
      to: NEW,
      fromDir: repo(OLD),
      toDir: repo(NEW),
      sessions: 2, // sess-a.jsonl / sess-b.jsonl
      files: 4, // 上面两个 + tool-results/r1.txt + memory/why.md
      hasMemory: true
    })
  })

  it('只看不动:数完之后源目录一个文件都没少', () => {
    const dir = seedRepo(OLD)
    const before = readdirSync(dir).sort()
    planSessionMigration(OLD, NEW)
    expect(readdirSync(dir).sort()).toEqual(before)
    expect(existsSync(repo(NEW))).toBe(false) // 也没顺手把目标建出来
  })

  it('没有 memory/ 时 hasMemory 为 false(值得单独说一句,它丢了最安静)', () => {
    const dir = repo(OLD)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'sess-a.jsonl'), line(OLD, 'x'), 'utf8')
    const plan = planSessionMigration(OLD, NEW)
    expect(plan).toMatchObject({ sessions: 1, files: 1, hasMemory: false })
  })

  it('★ 两条 cwd 撞成同一个 slug → 全零(那时文件本来就在对的地方,去改反而会伤到混住的别家会话)', () => {
    // slug 是有损的:非字母数字全塌成 '-',所以 /w/a-b 和 /w/a/b 落在同一个目录名下。
    expect(slug('/w/a-b')).toBe(slug('/w/a/b'))
    seedRepo('/w/a-b')
    const plan = planSessionMigration('/w/a-b', '/w/a/b')
    expect(plan.fromDir).toBe(plan.toDir)
    expect(plan).toMatchObject({ sessions: 0, files: 0, hasMemory: false })
  })

  it('目录不存在(这个项目还没人在里面说过话)→ 全零,不抛', () => {
    const plan = planSessionMigration('/w/never-talked', NEW)
    expect(plan).toMatchObject({ sessions: 0, files: 0, hasMemory: false })
  })
})

// ── migrateSessions ─────────────────────────────────────────────────────────────
describe('migrateSessions —— 真的搬', () => {
  it('★ 整棵子树都跟过去:jsonl、memory/*.md、<uuid>/tool-results/*.txt', () => {
    seedRepo(OLD)
    const r = migrateSessions(OLD, NEW)
    expect(r).toMatchObject({ moved: 4, kept: 0, failed: 0, skipped: 0 })
    const to = repo(NEW)
    expect(existsSync(join(to, 'sess-a.jsonl'))).toBe(true)
    expect(existsSync(join(to, 'sess-b.jsonl'))).toBe(true)
    expect(existsSync(join(to, 'memory', 'why.md'))).toBe(true)
    expect(existsSync(join(to, 'sess-a', 'tool-results', 'r1.txt'))).toBe(true)
  })

  it('★ jsonl 里的 cwd 和子路径都改成新路径了(不改就是指向一条那台机器上不存在的路径)', () => {
    seedRepo(OLD)
    const r = migrateSessions(OLD, NEW)
    const text = readFileSync(join(repo(NEW), 'sess-a.jsonl'), 'utf8')
    expect(text).toContain(`"cwd":"${NEW}"`)
    expect(text).toContain(`${NEW}/src/a.ts`)
    expect(text).not.toContain(OLD)
    expect(r.rewritten).toBe(3) // 两份 jsonl + memory/why.md
  })

  it('memory/*.md 也改(那是给人和模型读的指引,留旧路径=指向一个不存在的地方)', () => {
    seedRepo(OLD)
    migrateSessions(OLD, NEW)
    expect(readFileSync(join(repo(NEW), 'memory', 'why.md'), 'utf8')).toBe(`构建脚本在 ${NEW}/scripts/build.sh。\n`)
  })

  it('★ tool-results/*.txt **逐字节**不变 —— 那是工具当时真的返回了什么,改它就是伪造记录', () => {
    seedRepo(OLD)
    const before = readFileSync(join(repo(OLD), 'sess-a', 'tool-results', 'r1.txt'))
    migrateSessions(OLD, NEW)
    const after = readFileSync(join(repo(NEW), 'sess-a', 'tool-results', 'r1.txt'))
    expect(after.equals(before)).toBe(true)
    expect(after.toString('utf8')).toContain(OLD) // 旧路径原封不动地留在存档里
  })

  it('搬空之后源目录被收掉(留一堆空壳,下次看那棵树的人会以为那些项目还有历史)', () => {
    seedRepo(OLD)
    migrateSessions(OLD, NEW)
    expect(existsSync(repo(OLD))).toBe(false)
  })

  it('★ 目标已有同名文件 → 不覆盖,计入 kept,源留在原处(覆盖就是拿旧的盖掉新的)', () => {
    seedRepo(OLD)
    const to = repo(NEW)
    mkdirSync(to, { recursive: true })
    writeFileSync(join(to, 'sess-a.jsonl'), '早就在那儿的那份', 'utf8')
    const r = migrateSessions(OLD, NEW)
    expect(r).toMatchObject({ kept: 1, moved: 3 })
    expect(readFileSync(join(to, 'sess-a.jsonl'), 'utf8')).toBe('早就在那儿的那份') // 没被盖
    expect(existsSync(join(repo(OLD), 'sess-a.jsonl'))).toBe(true) // 源还在,人自己去看
    expect(existsSync(repo(OLD))).toBe(true) // 还有东西,空壳不该被收
  })

  it('★ slug 撞车 → 一个字节都不动(内容也不改:那个目录里混着另一条 cwd 的会话)', () => {
    const dir = seedRepo('/w/a-b')
    const before = readFileSync(join(dir, 'sess-a.jsonl'), 'utf8')
    const r = migrateSessions('/w/a-b', '/w/a/b')
    expect(r).toMatchObject({ moved: 0, rewritten: 0, kept: 0, failed: 0 })
    expect(readFileSync(join(dir, 'sess-a.jsonl'), 'utf8')).toBe(before)
  })

  it('源目录不存在 → 全零,不抛,也不凭空建出目标目录', () => {
    const r = migrateSessions('/w/never-talked', NEW)
    expect(r).toMatchObject({ moved: 0, rewritten: 0, kept: 0, failed: 0, skipped: 0 })
    expect(existsSync(repo(NEW))).toBe(false)
  })

  it('没有可改写内容的文件也算搬到了,只是不计 rewritten', () => {
    const dir = repo(OLD)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'sess-a.jsonl'), '这一行里没有任何路径\n', 'utf8')
    const r = migrateSessions(OLD, NEW)
    expect(r).toMatchObject({ moved: 1, rewritten: 0 })
  })
})

// ── fixHistoryProject(B5.1)──────────────────────────────────────────────────────
//
// 这一组盯的是**和上面那三个函数完全不同的一条纪律**:`~/.claude/history.jsonl` 是全局共享的
// 一份文件(实测 249 行覆盖 9 个项目),所以这里唯一允许改的东西是 `project` 这一个字段、而且
// 只改它**严格等于**旧 cwd 的那些行。别的行必须**逐字节**原样出去 —— 包括读不成 JSON 的那些。
describe('fixHistoryProject —— 命令历史里的项目归属', () => {
  const hist = (): string => join(home, '.claude', 'history.jsonl')

  /** 一行真实形状的 history(实测键序:display / pastedContents / timestamp / project / sessionId)。 */
  const h = (project: string, display: string): string =>
    JSON.stringify({ display, pastedContents: {}, timestamp: 1780641415112, project, sessionId: 's-1' })

  /**
   * 别人家那一行 —— **刻意写成非规范形状**(冒号后带空格、中文用 \u 转义)。
   *
   * 这不是找茬:我们不控制这个文件是谁写的,而"逐字节原样"这条断言只有在样本
   * **parse→stringify 往返会变**的时候才真的钉得住。用 `h()` 那种规范形状写出来的行,
   * 就算实现里对每行都跑一遍 `JSON.stringify` 也照样通过 —— 变异 G 一开始就是绿的,
   * 就是被这件事骗了。
   */
  const OTHER_RAW =
    '{"display": "\\u53e6\\u4e00\\u4e2a\\u9879\\u76ee\\u7684\\u547d\\u4ee4", "project": "/Users/me/workspace/FuncTree", "sessionId": "s-2"}'

  /** 摆一份 history.jsonl(整串原样写进去,末尾换行由调用方决定)。 */
  function seedHistory(raw: string): void {
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(hist(), raw, 'utf8')
  }

  it('★ 只改 project 严格等于旧 cwd 的行,别的项目那些行**逐字节**不动', () => {
    const mine = h(OLD, '你好')
    const other = OTHER_RAW
    seedHistory(`${mine}\n${other}\n${h(OLD, '第二问')}\n`)

    const r = fixHistoryProject(OLD, NEW)
    expect(r).toMatchObject({ lines: 3, changed: 2, unparsed: 0 })
    expect(r.error).toBeUndefined()

    const out = readFileSync(hist(), 'utf8').split('\n')
    expect(JSON.parse(out[0]).project).toBe(NEW)
    expect(out[1]).toBe(other) // ★ 逐字节 —— 不是"parse 出来长得一样"
    expect(JSON.parse(out[2]).project).toBe(NEW)
  })

  it('★ 子目录那条 cwd 不动(严格相等,不做前缀改写)—— 判据要和会话树只搬一个 slug 对齐', () => {
    const sub = h(`${OLD}/frontend`, '在子目录里起的会话')
    const neighbor = h(`${OLD}2`, '同前缀的另一个项目')
    seedHistory(`${h(OLD, '本体')}\n${sub}\n${neighbor}\n`)

    expect(fixHistoryProject(OLD, NEW)).toMatchObject({ lines: 3, changed: 1 })
    const out = readFileSync(hist(), 'utf8').split('\n')
    expect(out[1]).toBe(sub)
    expect(out[2]).toBe(neighbor)
  })

  it('★ display 里恰好提到旧路径的行不许被改(整文件 rewritePaths 会在这里伪造命令记录)', () => {
    // 同样刻意非规范(冒号后带空格),这样"原样"就不能靠往返稳定蒙过去。
    const mentions = `{"display": "之前那个项目在 ${OLD}/src 下面", "project": "/Users/me/workspace/FuncTree"}`
    seedHistory(`${mentions}\n${h(OLD, '本体')}\n`)

    expect(fixHistoryProject(OLD, NEW)).toMatchObject({ changed: 1 })
    expect(readFileSync(hist(), 'utf8').split('\n')[0]).toBe(mentions)
    // 反过来说清:那句命令正文里的旧路径原文还在
    expect(readFileSync(hist(), 'utf8')).toContain(`${OLD}/src`)
  })

  it('读不成 JSON 的行原样留着、计入 unparsed,其余行照改', () => {
    const broken = '{"display":"半截的行'
    seedHistory(`${broken}\n${h(OLD, '好行')}\n`)

    const r = fixHistoryProject(OLD, NEW)
    expect(r).toMatchObject({ lines: 2, changed: 1, unparsed: 1 })
    const out = readFileSync(hist(), 'utf8').split('\n')
    expect(out[0]).toBe(broken) // 绝不丢一行命令历史
    expect(JSON.parse(out[1]).project).toBe(NEW)
  })

  it('★ 一行都不匹配 → 一个字节都不写(连 mtime 都不碰)', () => {
    seedHistory(`${h('/Users/me/workspace/FuncTree', 'x')}\n`)
    const past = new Date(1_600_000_000_000)
    utimesSync(hist(), past, past)

    const r = fixHistoryProject(OLD, NEW)
    expect(r).toMatchObject({ lines: 1, changed: 0, unparsed: 0 })
    expect(statSync(hist()).mtimeMs).toBe(past.getTime())
  })

  it('行结构原样保住:末尾没换行、中间有空行,都还是那个样子', () => {
    seedHistory(`${h(OLD, 'a')}\n\n${h(OLD, 'b')}`) // 末尾**没有**换行
    const r = fixHistoryProject(OLD, NEW)
    expect(r).toMatchObject({ lines: 2, changed: 2 }) // 空行不计入 lines
    const raw = readFileSync(hist(), 'utf8')
    expect(raw.endsWith('\n')).toBe(false)
    expect(raw.split('\n')[1]).toBe('')
  })

  it('文件不存在 = CLI 还没写过命令历史 → 全零、不报错、也不凭空建出来', () => {
    const r = fixHistoryProject(OLD, NEW)
    expect(r).toMatchObject({ lines: 0, changed: 0, unparsed: 0 })
    expect(r.error).toBeUndefined()
    expect(existsSync(hist())).toBe(false)
  })

  it('from === to / 空串 → 全零,而且文件根本不去读', () => {
    seedHistory(`${h(OLD, 'a')}\n`)
    const before = readFileSync(hist(), 'utf8')
    for (const [a, b] of [
      [OLD, OLD],
      ['', NEW],
      [OLD, '']
    ]) {
      expect(fixHistoryProject(a, b)).toMatchObject({ lines: 0, changed: 0 })
    }
    expect(readFileSync(hist(), 'utf8')).toBe(before)
  })

  it('★ slug 撞车照样改 —— 这里和 migrateSessions 刻意不对称(它记的是绝对路径,不是 slug)', () => {
    // `/w/a-b` 和 `/w/a/b` 的 slug 都是 `-w-a-b`:migrateSessions 那边整个不动,这边必须改。
    seedHistory(`${h('/w/a-b', 'x')}\n`)
    expect(fixHistoryProject('/w/a-b', '/w/a/b')).toMatchObject({ changed: 1 })
    expect(JSON.parse(readFileSync(hist(), 'utf8').trim()).project).toBe('/w/a/b')
  })

  it('改过的那行除了 project 之外的字段一个不少、键序也没变', () => {
    const before = h(OLD, '带中文和 emoji 🌲 的命令')
    seedHistory(`${before}\n`)
    fixHistoryProject(OLD, NEW)
    const after = readFileSync(hist(), 'utf8').trim()
    expect(after).toBe(before.replace(`"project":"${OLD}"`, `"project":"${NEW}"`))
  })

  it('数组行 / 裸标量行不当对象处理,原样留着(不算 unparsed —— 它们 parse 得过)', () => {
    seedHistory(`[1,2]\n"just a string"\nnull\n${h(OLD, 'a')}\n`)
    const r = fixHistoryProject(OLD, NEW)
    expect(r).toMatchObject({ lines: 4, changed: 1, unparsed: 0 })
    const out = readFileSync(hist(), 'utf8').split('\n')
    expect([out[0], out[1], out[2]]).toEqual(['[1,2]', '"just a string"', 'null'])
  })
})
