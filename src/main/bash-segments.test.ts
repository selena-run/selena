// bash-segments:「额外放行」按段匹配用的切分器。判定在 permission-core,这里只钉「拆得对不对」,
// 以及**拆不了就返回 null**(调用方按 fail-closed 处理)。每条用例旁边写的是:拆错了会放过什么。

import { describe, it, expect } from 'vitest'
import { splitBashSegments, SUBST_PLACEHOLDER as P } from './bash-segments'

const texts = (cmd: string): string[] | null => splitBashSegments(cmd)?.map((s) => s.text) ?? null

describe('分隔符', () => {
  it('&& || ; | & |& 换行 都切', () => {
    expect(texts('a && b || c; d | e & f')).toEqual(['a', 'b', 'c', 'd', 'e', 'f'])
    expect(texts('make |& tee log')).toEqual(['make', 'tee log'])
    expect(texts('ls\npwd')).toEqual(['ls', 'pwd'])
    expect(texts('echo hi;')).toEqual(['echo hi'])
  })
  it('重定向里的 & 和 | 不是分隔符', () => {
    expect(texts('ls &> /dev/null')).toEqual(['ls &> /dev/null'])
    expect(texts('echo a >&2 && ls 2>&1')).toEqual(['echo a >&2', 'ls 2>&1'])
    expect(texts('echo x >| f')).toEqual(['echo x >| f'])
  })
  it('引号里的分隔符是字面(否则 `echo "a && b"` 会被拆出一个叫 b 的命令)', () => {
    expect(texts('echo "a && b"')).toEqual(['echo "a && b"'])
    expect(texts("echo 'x; y'")).toEqual(["echo 'x; y'"])
    expect(texts("echo $'a\\'b && c'")).toEqual(["echo $'a\\'b && c'"])
  })
  it('注释和续行', () => {
    expect(texts('ls # && rm -rf /')).toEqual(['ls'])
    expect(texts('ls \\\n  -la')).toEqual(['ls -la'])
  })
})

describe('命令替换 / 进程替换:体单独成段(藏在里面的命令也要被规则覆盖)', () => {
  it('$( ) 递归、反引号、<( )', () => {
    expect(texts('echo $(git rev-parse $(pwd))')).toEqual(['pwd', `git rev-parse ${P}`, `echo ${P}`])
    expect(texts('echo `git push`')).toEqual(['git push', `echo ${P}`])
    expect(texts('diff <(ls a) <(ls b)')).toEqual(['ls a', 'ls b', `diff ${P} ${P}`])
  })
  it('双引号里的 $( ) 照样执行', () => {
    expect(texts('echo "${x}" "$(date)"')).toEqual(['date', `echo "\${x}" "${P}"`])
    expect(texts('echo "$(echo "nested && quoted")"')).toEqual(['echo "nested && quoted"', `echo "${P}"`])
  })
  it('$(( )) 只在真是算术时当算术;`$((rm -rf x); echo)` 在 bash 里是命令替换 → 不认', () => {
    expect(texts('echo $((1+2))')).toEqual(['echo $((1+2))'])
    expect(texts('echo $((rm -rf x); echo)')).toBeNull()
  })
  it('${ } 里藏命令替换 → 不认', () => {
    expect(texts('echo ${HOME}/x')).toEqual(['echo ${HOME}/x'])
    expect(texts('echo ${x:-$(rm y)}')).toBeNull()
  })
})

describe('heredoc', () => {
  it('正文挂在段上;不带引号的定界符,正文里的 $( ) 单独成段', () => {
    const segs = splitBashSegments('cat <<EOF\n$(rm x)\nEOF\nls')!
    expect(segs.map((s) => s.text)).toEqual(['cat <<EOF', 'rm x', 'ls'])
    expect(segs[0].heredocs).toEqual(['$(rm x)'])
  })
  it('带引号的定界符:正文是纯数据', () => {
    for (const q of ["'EOF'", '"EOF"', '\\EOF']) {
      const segs = splitBashSegments(`cat <<${q}\n$(rm x)\n\`id\`\nEOF\nls`)!
      expect(segs.map((s) => s.text), q).toEqual([`cat <<${q}`, 'ls'])
      expect(segs[0].heredocs).toEqual(['$(rm x)\n`id`'])
    }
  })
  it('同一行两个 heredoc 按声明顺序各读各的', () => {
    const segs = splitBashSegments("cat <<A <<'B'\n$(id)\nA\n$(rm x)\nB\nls")!
    expect(segs.map((s) => s.text)).toEqual(["cat <<A <<'B'", 'id', 'ls'])
    expect(segs[0].heredocs).toEqual(['$(id)', '$(rm x)'])
  })
  it('结束行逐字比对:前面多一个空格就不是结束(宽容判定会把正文后面的命令吞掉)', () => {
    const segs = splitBashSegments('cat <<EOF\n EOF\nEOF\nls')!
    expect(segs.map((s) => s.text)).toEqual(['cat <<EOF', 'ls'])
    expect(segs[0].heredocs).toEqual([' EOF'])
  })
  it('<<- 只剥前导 tab', () => {
    const segs = splitBashSegments('cat <<-EOF\n\t\tbody\n\tEOF\nls')!
    expect(segs.map((s) => s.text)).toEqual(['cat <<-EOF', 'ls'])
  })
  it('命令替换里的 heredoc', () => {
    expect(texts('x=$(cat <<EOF\nhi $(id)\nEOF\n)')).toEqual(['cat <<EOF', 'id', `x=${P}`])
  })
})

describe('复合结构', () => {
  it('if / while / for:关键字剥掉,里面的命令各成一段', () => {
    expect(texts('if test -f x; then rm a; else rm b; fi')).toEqual(['test -f x', 'rm a', 'rm b'])
    expect(texts('while read l; do echo $l; done < in.txt')).toEqual(['read l', 'echo $l'])
    expect(texts('! grep -q x f && echo no')).toEqual(['grep -q x f', 'echo no'])
    expect(texts('time npm test')).toEqual(['npm test'])
  })
  it('★ for 的循环变量就是赋值:照赋值列出来,展开跟着留着', () => {
    expect(texts('for f in *.ts; do echo $f; done')).toEqual(['f=*.ts', 'echo $f'])
    expect(texts('for PATH in ./a ./b; do cat x; done')).toEqual(['PATH=./a PATH=./b', 'cat x'])
    expect(texts('for x in $((PATH=5)); do cat x; done')).toEqual(['x=$((PATH=5))', 'cat x'])
    expect(texts('for x in $(id)\ndo ls; done')).toEqual(['id', `x=${P}`, 'ls'])
    expect(texts('for x\ndo ls; done')).toEqual(['x=', 'ls'])
  })
  it('★ 命令跟在 for 头里的写法(bash 认):不认,别把命令藏起来', () => {
    for (const c of ['for x do rm a; done', 'for x { rm a; }', 'for 1x in a; do ls; done']) expect(splitBashSegments(c), c).toBeNull()
  })
  it('★ 只有空格 / tab / 换行断词:NBSP、全角空格、\\r 是词的一部分', () => {
    for (const w of ['\u00a0', '\u3000', '\r', '\v', '\u2028']) expect(texts(`cp  p\ta${w}b`)).toEqual([`cp p a${w}b`])
    expect(texts('if\u00a0x')).toEqual(['if\u00a0x'])
  })
  it('子 shell / 分组', () => {
    expect(texts('(cd a && ls)')).toEqual(['cd a', 'ls'])
    expect(texts('{ ls; pwd; }')).toEqual(['ls', 'pwd'])
  })
  // 2026-11-15 复核抓到的:给整个结构做的写文件重定向原来被丢掉,`{ echo x; } > ~/.bashrc`
  // 拆完只剩一个只读的 echo —— 跟着任何一条被批准的命令就能改写任意文件。
  it('结构后面写文件的重定向单独成段;只读 / 丢弃的不算', () => {
    expect(texts('{ ls; pwd; } > out.txt')).toEqual(['ls', 'pwd', '> out.txt'])
    expect(texts('for f in a; do echo $f; done >> ~/.bashrc')).toEqual(['f=a', 'echo $f', '>> ~/.bashrc'])
    // `<>` 读写打开:从头盖写。粘着写的原来整个消失
    expect(texts('{ cat p; } 1<>.git/config')).toEqual(['cat p', '1<>.git/config'])
    expect(texts('( cat p ) <> x')).toEqual(['cat p', '<> x'])
    expect(texts('(echo a) &>log')).toEqual(['echo a', '&>log'])
    expect(texts('if true; then echo a; fi 2> err.txt')).toEqual(['true', 'echo a', '2> err.txt'])
    expect(texts('{ ls; } > /dev/null 2>&1')).toEqual(['ls'])
    expect(texts('while read l; do echo $l; done < in.txt')).toEqual(['read l', 'echo $l'])
    expect(texts('(ls) >&2')).toEqual(['ls'])
  })
  it('认不全的结构一律 null:case、函数定义、coproc、select、结构后面跟命令', () => {
    for (const cmd of [
      'case $x in a) ls;; esac',
      'f() { rm x; }; f',
      'function f { ls; }',
      'coproc ls',
      'select x in a b; do ls; done',
      '(ls) rm -rf x'
    ])
      expect(texts(cmd), cmd).toBeNull()
  })
})

// 下面每一条都对着 bash 5.2 实测过(.selena-out/perm-probe/gate-self/bash/)。和 shell 判得不一样,
// 就是把一段命令藏起来 —— 按段放行会把它当成不存在。
describe('和 bash 对齐:续行、注释、heredoc 结束行', () => {
  it('`\\⏎` 整个删掉,不是换成空格(否则 `git pu\\⏎sh` 会被看成 `git pu sh`)', () => {
    expect(texts('git pu\\\nsh --force')).toEqual(['git push --force'])
    expect(texts('rm -r\\\nf build')).toEqual(['rm -rf build'])
    expect(texts('tr\\\nuncate -s 0 db; npm test')).toEqual(['truncate -s 0 db', 'npm test'])
    expect(texts('echo "pu\\\nsh"')).toEqual(['echo "push"'])
  })
  it('单引号 / $\'…\' 里的 `\\⏎` 是字面', () => {
    expect(texts("echo 'a\\\nb'")).toEqual(["echo 'a\\ b'"])
    expect(texts("echo $'a\\\nb'")).toEqual(["echo $'a\\ b'"])
  })
  it('`#` 只在词首是注释:转义空格之后、粘在词上的 `#` 都不是', () => {
    expect(texts('echo \\ #; touch x')).toEqual(['echo \\ #', 'touch x'])
    expect(texts('echo a\\\n#; touch x')).toEqual(['echo a#', 'touch x'])
    expect(texts('echo "a"#x; touch y')).toEqual(['echo "a"#x', 'touch y'])
    expect(texts('echo $# ${#x}; ls')).toEqual(['echo $# ${#x}', 'ls'])
  })
  it('真注释照旧吞到行尾(含续行删掉之后落在词首的 `#`)', () => {
    expect(texts('echo a #; touch x\nls')).toEqual(['echo a', 'ls'])
    expect(texts('echo a \\\n#; touch x\nls')).toEqual(['echo a', 'ls'])
    expect(texts('echo a;#x\nls')).toEqual(['echo a', 'ls'])
  })
  it('不带引号的定界符:正文先拼续行再比结束行(`EN\\⏎D` 就是 `END`,后面是命令)', () => {
    const segs = splitBashSegments('cat <<END\nbody\nEN\\\nD\ntouch x\nEND\nls')!
    expect(segs.map((s) => s.text)).toEqual(['cat <<END', 'touch x', 'END', 'ls'])
    expect(segs[0].heredocs).toEqual(['body'])
  })
  it('正文里拼出来的 `$(…)` 也是命令', () => {
    expect(texts('cat <<END\n$\\\n(touch x)\nEND')).toEqual(['cat <<END', 'touch x'])
  })
  it('偶数个反斜杠结尾不是续行;带引号的定界符不拼', () => {
    expect(splitBashSegments('cat <<END\na\\\\\nEND\nls')!.map((s) => s.text)).toEqual(['cat <<END', 'ls'])
    const q = splitBashSegments("cat <<'END'\nEN\\\nD\ntouch x\nEND")!
    expect(q.map((s) => s.text)).toEqual(["cat <<'END'"])
    expect(q[0].heredocs).toEqual(['EN\\\nD\ntouch x'])
  })
  it('expanding 只收不带引号的正文', () => {
    expect(splitBashSegments('cat <<EOF\n${x}\nEOF')![0].expanding).toEqual(['${x}'])
    expect(splitBashSegments("cat <<'EOF'\n${x}\nEOF")![0].expanding).toEqual([])
  })
  it('定界符带 `$`(`<<$\'EOF\'` 在 bash 5.2 里结束于 EOF)或续行 → null', () => {
    expect(texts("cat <<$'EOF'\nx\nEOF\ntouch y\n$EOF")).toBeNull()
    expect(texts('cat <<$"EOF"\nx\nEOF')).toBeNull()
    expect(texts('cat <<E\\\nOF\nx\nEOF')).toBeNull()
  })
  it('括号里以定界符开头的行(bash 在命令替换里认 `EOF)`)→ null', () => {
    expect(texts("x=$(cat <<'EOF'\nhi\nEOF)\ntouch y; z=$(cat <<'EOF'\nEOF\n)")).toBeNull()
    // 定界符独占一行、右括号另起一行 —— 提交说明的标准写法照常拆
    expect(texts("git commit -m \"$(cat <<'EOF'\nmsg\nEOF\n)\"")).toEqual(["cat <<'EOF'", `git commit -m "${P}"`])
  })
  // 红线检查按这个位置剥 cat 的数据正文 —— 必须是 shell 认的那一段,不能多一个字
  it('heredocSpans:正文在原文里的位置(到结束行之前)', () => {
    const at = (cmd: string, seg = 0, k = 0): string | null => {
      const span = splitBashSegments(cmd)![seg].heredocSpans[k]
      return span ? cmd.slice(span.start, span.end) : null
    }
    const commit = "git commit -m \"$(cat <<'EOF'\nline1\nline2\nEOF\n)\""
    expect(at(commit)).toBe('line1\nline2\n')
    expect(splitBashSegments(commit)![0].heredocSpans[0]!.quoted).toBe(true)
    expect(at('cat <<EOF\nEOF\nls')).toBe('')
    expect(at('cat <<EOF\nabc')).toBe('abc')
    expect(at('cat <<END\nbody\nEN\\\nD\nls')).toBe('body\n')
    expect(at('cat <<-EOF\n\tx\n\tEOF\nls')).toBe('\tx\n')
    expect(at('cat <<A <<B\na\nA\nb\nB', 0, 1)).toBe('b\n')
    expect(at('python3 <<B; cat <<A\nimport os\nB\ndata\nA', 1)).toBe('data\n')
  })
  it('heredocSpans:子解析器读的是另外拼出来的串 → null', () => {
    expect(splitBashSegments('echo `cat <<EOF\nx\nEOF\n`')![0].heredocSpans).toEqual([null])
    const nestedBody = splitBashSegments('cat <<A\n$(cat <<B\ninner\nB\n)\nA')!
    expect(nestedBody.find((s) => s.heredocs[0] === 'inner')!.heredocSpans).toEqual([null])
  })
})

describe('坏输入:null,不抛', () => {
  it('不配对的括号 / 引号', () => {
    for (const cmd of ['(', ')', 'ls)', 'echo "unterminated && git push', "echo 'x", 'echo $(ls'])
      expect(texts(cmd), cmd).toBeNull()
  })
  it('病态嵌套不炸栈', () => {
    let deep = 'ls'
    for (let i = 0; i < 5000; i++) deep = `echo $(${deep})`
    expect(() => splitBashSegments(deep)).not.toThrow()
  })
  it('一长串 `#` 是线性的(原来每个 `#` 都对整段缓冲跑一次 /\\s$/,40 万个要十几秒)', () => {
    const t0 = performance.now()
    splitBashSegments('echo a' + '#'.repeat(400_000) + '; ls')
    expect(performance.now() - t0).toBeLessThan(1000)
  })
  it('一长串 `>&1` 是线性的(原来每个 `&` 都读一次 buf 的末字符,rope 被反复拍平)', () => {
    const t0 = performance.now()
    const segs = splitBashSegments('echo ' + '>&1 '.repeat(128_000) + '; ls')
    expect(performance.now() - t0).toBeLessThan(2000)
    expect(segs?.length).toBe(2) // `>&` 是 dup 重定向,没有被当成后台 `&` 拆开
  })
  it('heredoc 正文层层套在 `$( )` 里:正文总字数超过原文的 4 倍 → null(每套一层就多分析一遍)', () => {
    const nested = (levels: number, inner: string): string => {
      let head = ''
      let tail = ''
      // 最内层不再开 `$(`;第 i 层的 `$(` 在第 i+1 层的结束行之后收
      for (let i = 0; i < levels; i++) {
        head += `python3 <<E${i}E\n` + (i < levels - 1 ? '$(' : '')
        tail = `\nE${i}E` + (i > 0 ? '\n)' : '') + tail
      }
      return head + inner + tail
    }
    const inner = 'x\n'.repeat(4000)
    expect(splitBashSegments(nested(3, inner))).not.toBeNull()
    expect(splitBashSegments(nested(33, inner))).toBeNull()
  })
})
