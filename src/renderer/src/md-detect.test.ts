import { describe, expect, it } from 'vitest'
import { cmdReads, detectMarkdown, mdKinds, splitExitCode } from './md-detect'

/** 一段"毫无疑问是 md"的正文:表格 + 加粗 + 列表。否决类用例都拿它当底,
 *  保证红/绿只取决于被测的那一个条件(否决条件拿掉它就该是 strong)。 */
const MD = `| 范围 | 数量 |
| --- | --- |
| 阿里云 AK | 5 个 |

**影响**:
- 能读仓库的人就拿到了 AK
- 删掉不等于失效`

describe('splitExitCode', () => {
  it('剥掉开头的 Exit code N 和其后的空行', () => {
    expect(splitExitCode('Exit code 1\n\n| a |\n')).toEqual({ exitCode: 1, body: '| a |\n' })
  })
  it('只有那一行', () => {
    expect(splitExitCode('Exit code 127')).toEqual({ exitCode: 127, body: '' })
  })
  it('不在开头就不动', () => {
    expect(splitExitCode('foo\nExit code 1')).toEqual({ exitCode: null, body: 'foo\nExit code 1' })
  })
})

describe('cmdReads', () => {
  it('★ 用户报的那条:先赋值 f=….md,再 awk $f,awk 脚本里还带 && 和 ||', () => {
    const cmd =
      "cd /Users/x/Orbit; f=docs/ingestion/config-risk-notes.md; awk 'NR>=2549 && NR<=2700' $f | awk 'NR==1 || !/^### /{print; next} {exit}' | tail -40; echo =====; awk 'NR>=2989' $f"
    expect(cmdReads(cmd)).toEqual({ md: true, code: false })
  })
  it('git add x.md 不是在读 md', () => {
    expect(cmdReads('git add docs/x.md && git commit -m wip')).toEqual({ md: false, code: false })
  })
  it('跑脚本不算读代码(python3 report.py 吐出来的常常就是 md 表格)', () => {
    expect(cmdReads('python3 scripts/report.py --all')).toEqual({ md: false, code: false })
  })
  it('cat 代码文件 → code', () => {
    expect(cmdReads('cat src/app.ts')).toEqual({ md: false, code: true })
    expect(cmdReads("sed -n '1,40p' deploy/values.yaml")).toEqual({ md: false, code: true })
  })
  it('${var} 写法', () => {
    expect(cmdReads('F=README.md; head -50 "${F}"')).toEqual({ md: true, code: false })
  })
})

describe('mdKinds', () => {
  it('表格要分隔行紧跟在一行 | … | 后面', () => {
    expect(mdKinds('| a | b |\n| --- | --- |').has('table')).toBe(true)
    expect(mdKinds('---|---').has('table')).toBe(false)
  })
  it('单独一个 ``` 不算围栏', () => {
    expect(mdKinds('```\nfoo').has('fence')).toBe(false)
    expect(mdKinds('```sh\nfoo\n```').has('fence')).toBe(true)
  })
  it('一行列表不算(要 ≥2 行)', () => {
    expect(mdKinds('- a').has('list')).toBe(false)
    expect(mdKinds('- a\n- b').has('list')).toBe(true)
  })
  it('glob 星号不是加粗', () => {
    expect(mdKinds('ls src/**/*.ts').has('bold')).toBe(false)
    expect(mdKinds('这是 **重点** 了').has('bold')).toBe(true)
  })
})

describe('detectMarkdown', () => {
  it('★ 底稿本身是 strong(否决用例的对照组)', () => {
    expect(detectMarkdown('echo hi', MD)).toBe('strong')
    expect(detectMarkdown(undefined, MD)).toBe('strong')
  })

  // ── 否决:每条都在 MD 上加一个条件,其余全成立 ──
  it('否决 · ANSI 着色', () => {
    expect(detectMarkdown('echo hi', `\x1b[32mok\x1b[0m\n${MD}`)).toBe('none')
  })
  it('否决 · diff', () => {
    expect(detectMarkdown('git diff', `diff --git a/x.md b/x.md\n@@ -1,3 +1,3 @@\n${MD}`)).toBe('none')
  })
  it('否决 · 经典 diff(`> ` 行不是引用)', () => {
    expect(detectMarkdown('diff a b', `3c3\n< old\n---\n> new\n${MD}`)).toBe('none')
  })
  it('否决 · 整段是 JSON(哪怕字符串里有 md)', () => {
    expect(detectMarkdown(undefined, JSON.stringify({ text: MD }))).toBe('none')
  })
  it('否决 · 过半是 grep -n 形状', () => {
    const grep = ['a.md:1:| a | b |', 'a.md:2:| --- | --- |', 'a.md:3:**x**', 'a.md:4:- y'].join('\n')
    expect(detectMarkdown('rg -n x', grep)).toBe('none')
  })
  it('否决 · 读的是代码文件(注释里的 # / - / ** 全是巧合)', () => {
    expect(detectMarkdown('cat build.sh', MD)).toBe('none')
  })
  it('否决 · 太大', () => {
    expect(detectMarkdown(undefined, MD + 'x'.repeat(200_001))).toBe('none')
  })
  it('空', () => {
    expect(detectMarkdown('true', '  \n')).toBe('none')
  })

  // ── 分档 ──
  it('读 md 文件 → 往上提一档:单一结构 none→weak,两种结构 weak→strong', () => {
    expect(detectMarkdown('head -20 README.md', '# Selena\n\n一段话')).toBe('weak')
    expect(detectMarkdown('cat a.txt', '# Selena\n\n一段话')).toBe('none')
    expect(detectMarkdown('head -20 README.md', '# Selena\n\n- a\n- b')).toBe('strong')
    expect(detectMarkdown('cat a.txt', '# Selena\n\n- a\n- b')).toBe('weak')
  })
  it('★ 混读代码 + md → 封顶 weak(哪怕 md 结构很足)', () => {
    expect(detectMarkdown('head -40 a.swift; cat CLAUDE.md | head -60', MD)).toBe('weak')
    expect(detectMarkdown('cat CLAUDE.md | head -60', MD)).toBe('strong')
  })
  it('否决 · grep -n 只命中两行也是片段', () => {
    expect(detectMarkdown('grep -n x HANDOFF.md', '73:  - **不会报错**\n154:- **推送**:每次')).toBe('none')
  })
  it('读 md 文件但输出里一点结构都没有 → none', () => {
    expect(detectMarkdown('tail -3 notes.md', '只是三行\n普通\n文字')).toBe('none')
  })
  it('表格 + 另一种结构 → strong', () => {
    expect(detectMarkdown(undefined, '| a | b |\n|---|---|\n| 1 | 2 |\n\n**注**')).toBe('strong')
  })
  it('三种结构 → strong', () => {
    expect(detectMarkdown(undefined, '# 标题\n\n- a\n- b\n\n**粗**')).toBe('strong')
  })
  it('两种结构(非表格)→ weak', () => {
    expect(detectMarkdown(undefined, '# 标题\n\n- a\n- b')).toBe('weak')
  })
  it('只有一张表 → weak', () => {
    expect(detectMarkdown(undefined, '| a | b |\n|---|---|\n| 1 | 2 |')).toBe('weak')
  })
  it('★ 只有 # 开头的行(shell 注释那种)→ none', () => {
    expect(detectMarkdown('./setup', '# installing deps\nok\n# done')).toBe('none')
  })
  it('★ 只有 - 开头的行(YAML / 列表状输出)→ none', () => {
    expect(detectMarkdown('kubectl get cm x -o yaml', 'items:\n- name: a\n- name: b')).toBe('none')
  })
  it('★ 只有 **粗体** → none(真实会话里这类几乎全是代码注释碰巧带的 **)', () => {
    expect(detectMarkdown('./run', '// 这里 **不能** 取整\n// 见上')).toBe('none')
  })
  it('★ JSDoc 续行 ` * xxx` 不算列表', () => {
    expect(mdKinds('/**\n * 第一行\n * 第二行\n */').has('list')).toBe(false)
    expect(detectMarkdown('./run', '/**\n * 这里 **不能** 取整\n * 见上\n */')).toBe('none')
  })
  it('否决 · 单文件 grep -n -A/-B(行首是 12: / 12- 没有路径)', () => {
    const out = ['124- * **注意**', '125- * - 一', '126: * - 二', '127- */'].join('\n')
    expect(detectMarkdown('./run', out)).toBe('none')
  })
  it('grep 一个代码文件 → 读代码,否决', () => {
    expect(detectMarkdown('grep -A3 "x" src/a.ts', MD)).toBe('none')
  })
  it('普通命令输出 → none', () => {
    expect(detectMarkdown('ls -la', 'total 8\ndrwxr-xr-x  2 u u 4096 .\n-rw-r--r--  1 u u   12 a.txt')).toBe('none')
  })
})
