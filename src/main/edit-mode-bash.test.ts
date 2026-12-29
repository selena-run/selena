import { describe, expect, it } from 'vitest'
import { editModeBashAllowed } from './edit-mode-bash'

const CWD = '/proj'
const ok = (c: string): boolean => editModeBashAllowed(c, CWD)

describe('editModeBashAllowed —— edit 模拟的 Bash 保守子集', () => {
  it('放:项目内的 mkdir / touch / cp / rm / rmdir,以及 && || ; 换行串起来的', () => {
    for (const c of [
      'mkdir a',
      'mkdir -p src/a/b',
      'touch src/a.ts',
      'cp a.ts b.ts',
      'cp -f a.ts src/',
      'rm a.ts',
      'rm -f a.ts b.ts',
      'rmdir empty',
      'rmdir empty || true',
      'mkdir -p a && touch a/b',
      'mkdir a; touch b',
      'mkdir a\ntouch b',
      'mkdir /proj/a',
      'mkdir a/../b',
      'touch .gitkeep'
    ])
      expect(ok(c), c).toBe(true)
  })

  it('不放:不在名单里的命令(含 acceptEdits 会放的 sed -i / 重定向,这里刻意更严)', () => {
    for (const c of ['mv a b', 'chmod +x a', 'ln -s a b', 'sed -i s/a/b/ f', 'echo hi > out.txt', 'tee a', 'git add a', 'npm test', 'cat a', 'ls'])
      expect(ok(c), c).toBe(false)
  })

  it('不放:递归 / 不认得的选项', () => {
    for (const c of ['rm -r a', 'rm -rf a', 'rm -R a', 'rm -fr a', 'cp -r a b', 'cp -a a b', 'rmdir -p a/b', 'mkdir -m 777 a', 'touch -r ref a', 'rm -- a', 'rm --recursive a'])
      expect(ok(c), c).toBe(false)
  })

  it('不放:路径落在会话目录外', () => {
    for (const c of ['mkdir /tmp/x', 'cp a.ts /tmp/', 'rm ../a', 'touch a/../../b', 'cp /etc/passwd a', 'mkdir /projx'])
      expect(ok(c), c).toBe(false)
  })

  it('★ 不放:动 .git / .codex / .cursor / .claude 里的东西,包括 cp 进一个目录之后落在里面的', () => {
    for (const c of [
      'cp evil .git/config',
      'cp a.ts .git/hooks/',
      'touch .git/x',
      'rm .git/index.lock',
      'mkdir -p .codex',
      'cp evil.json .cursor/hooks.json',
      'cp evil.json .claude/settings.json',
      'cp config sub/.git',
      'cp a.ts .GIT/config',
      'mkdir a && cp evil .git/hooks/pre-commit',
      'cp .git/config a.ts',
      // 源的名字会变成目标目录底下的名字
      'cp backup/.git sub'
    ])
      expect(ok(c), c).toBe(false)
    expect(ok('cp a.gitignore .gitignore')).toBe(true)
  })

  it('★ 每个要写的路径都去盘上核一遍;cp 连「目标目录 / 源的名字」一起核', () => {
    const asked = (command: string, bad?: string): [boolean, string[]] => {
      const seen: string[] = []
      const r = editModeBashAllowed(command, CWD, (p) => (seen.push(p), p !== bad))
      return [r, seen]
    }
    expect(asked('cp a/config b.ts sub')).toEqual([true, ['a/config', 'b.ts', 'sub', 'sub/config', 'sub/b.ts']])
    expect(asked('cp a/config sub', 'sub/config')[0]).toBe(false)
    expect(asked('mkdir a && touch g/x', 'g/x')[0]).toBe(false)
    expect(asked('touch g/x', 'other')[0]).toBe(true)
  })

  it('不放:会被 shell 展开或改写的词(判的必须是 shell 拿到的那个词)', () => {
    for (const c of [
      'rm *.ts',
      'rm a?',
      'rm [ab]',
      'mkdir a{b,c}',
      'mkdir $HOME/x',
      'mkdir ~/x',
      'mkdir $(whoami)',
      'mkdir `whoami`',
      "mkdir 'a b'",
      'mkdir "a"',
      'touch a\\ b',
      'mkdir a 2>/dev/null',
      'touch a <b'
    ])
      expect(ok(c), c).toBe(false)
  })

  it('不放:有一段不在子集里就整条不放', () => {
    for (const c of ['mkdir a && npm install', 'cd sub && mkdir x', 'mkdir a | sh', 'FOO=1 mkdir a', 'mkdir a && rm -rf b', 'cat <<EOF\nx\nEOF'])
      expect(ok(c), c).toBe(false)
  })

  it('不放:解析不了的、空的、只有 true 的、光杆命令', () => {
    for (const c of ['', '   ', 'true', 'mkdir', 'rm -f', 'mkdir "a', 'case x in a) mkdir a;; esac']) expect(ok(c), JSON.stringify(c)).toBe(false)
    expect(editModeBashAllowed('mkdir a', '')).toBe(false)
  })
})
