import { afterEach, describe, it, expect } from 'vitest'
import {
  containsBareSudo,
  splitShellSegments,
  stripsEnvironment,
  sudoTargetOf,
  setRemoteSudoResolver,
  sudoCommandSites,
  addSudoAskpassFlag
} from './sudo-target'

// 2026-12-13:改写原先用 `(^|[\s;&|])sudo\s`,把提交信息 heredoc 里的四处字面 sudo 全改成了
// `sudo -A`。下面"不改"那组的每一条都是旧正则会改坏的;"照改"那组是收窄后不能丢的。
describe('sudoCommandSites / addSudoAskpassFlag —— 只改 shell 真会执行的 sudo', () => {
  const add = addSudoAskpassFlag

  describe('照改', () => {
    it.each([
      ['sudo whoami', 'sudo -A whoami'],
      ['sudo a && sudo b', 'sudo -A a && sudo -A b'],
      ['echo hi; sudo x', 'echo hi; sudo -A x'],
      ['cat f | sudo tee /etc/x', 'cat f | sudo -A tee /etc/x'],
      ['a\nsudo b', 'a\nsudo -A b'],
      ['FOO=1 BAR="a b" sudo x', 'FOO=1 BAR="a b" sudo -A x'],
      ['export PATH=/opt/homebrew/bin:$PATH; sudo n 26', 'export PATH=/opt/homebrew/bin:$PATH; sudo -A n 26'],
      ['if sudo -n true; then sudo x; fi', 'if sudo -A -n true; then sudo -A x; fi'],
      ['{ sudo x; }', '{ sudo -A x; }'],
      ['(sudo x)', '(sudo -A x)'],
      ['nohup sudo x &', 'nohup sudo -A x &'],
      ['find . | xargs -I{} sudo cp {} /x', 'find . | xargs -I{} sudo -A cp {} /x'],
      ['timeout 30s sudo x', 'timeout 30s sudo -A x'],
      ['nice -n 5 sudo x', 'nice -n 5 sudo -A x'],
      ['env FOO=1 sudo x', 'env FOO=1 sudo -A x'],
      ['sudo x 2>&1 | tail', 'sudo -A x 2>&1 | tail'],
      ['sudo tee f <<EOF\nline\nEOF\nsudo y', 'sudo -A tee f <<EOF\nline\nEOF\nsudo -A y']
    ])('%j', (cmd, want) => {
      expect(add(cmd)).toBe(want)
    })
  })

  describe('不改(旧正则全会改坏)', () => {
    it.each([
      // 当天被改坏的那条的形状:heredoc 正文
      ["git commit -F - <<'EOF'\nfix: 手机上填了密码 sudo 仍报错\n\nsudo 调 helper 时\nEOF"],
      ['cat <<-X\n\tsudo y\n\tX'],
      ['git commit -m "要先 sudo 一下"'],
      ["echo 'run sudo make'"],
      ['echo run sudo make'],
      ['grep -rn sudo src'],
      ['ls # 之后 sudo 一下'],
      ['cat <<< "sudo x"'],
      ['sh -c "a; sudo b"'],
      ['x=$(echo sudo y)'],
      ['pseudo-thing'],
      ['sudo'],
      ['doas x']
    ])('%j', (cmd) => {
      expect(sudoCommandSites(cmd)).toEqual([])
      expect(add(cmd)).toBe(cmd)
    })
  })

  it('heredoc 正文之后的下一条命令照样认', () => {
    const cmd = "cat > f <<'EOF'\nsudo 不是命令\nEOF\nsudo install f /x"
    expect(add(cmd)).toBe("cat > f <<'EOF'\nsudo 不是命令\nEOF\nsudo -A install f /x")
  })
})

describe('splitShellSegments', () => {
  it('按 ; | && 切段', () => {
    expect(splitShellSegments('a; b && c | d')).toEqual(['a', 'b', 'c', 'd'])
  })

  it('引号里的分隔符不切 —— 这是 ssh 远端命令被误判成本机的根源', () => {
    expect(splitShellSegments(`ssh h 'a; sudo b'`)).toEqual([`ssh h 'a; sudo b'`])
    expect(splitShellSegments(`ssh h "a | sudo b"`)).toEqual([`ssh h "a | sudo b"`])
  })
})

describe('sudoTargetOf', () => {
  it('没有独立的 sudo 词 → null', () => {
    expect(sudoTargetOf('ls -l')).toBeNull()
    expect(sudoTargetOf('echo pseudosudo')).toBeNull()
  })

  it('本机直接 sudo', () => {
    expect(sudoTargetOf('sudo apt-get install x')).toEqual({ scope: 'local', via: 'direct' })
  })

  it('`sudo ssh …` 的 sudo 在本机,不是在对端', () => {
    expect(sudoTargetOf('sudo ssh nas whoami')).toEqual({ scope: 'local', via: 'direct' })
  })

  it('环境变量前缀 / env 包装不影响判定', () => {
    expect(sudoTargetOf('FOO=1 BAR=2 sudo x')).toEqual({ scope: 'local', via: 'direct' })
    expect(sudoTargetOf('env A=b sudo x')).toEqual({ scope: 'local', via: 'direct' })
  })

  it('引号里的 sudo 也要看见 —— containsBareSudo 认不出这种,归属判定必须认', () => {
    expect(sudoTargetOf(`sh -c 'sudo apt-get install x'`)).toEqual({ scope: 'local', via: 'direct' })
  })

  it('管道右边的 sudo 仍是本机', () => {
    expect(sudoTargetOf('echo hi | sudo tee /etc/motd')).toEqual({ scope: 'local', via: 'direct' })
  })

  it('ssh 对端的 sudo 归对端', () => {
    expect(sudoTargetOf('ssh nas sudo reboot')).toEqual({ scope: 'remote', via: 'ssh', host: 'nas' })
  })

  it('user@host 拆出登录用户', () => {
    expect(sudoTargetOf('ssh root@10.0.0.2 sudo id')).toEqual({
      scope: 'remote',
      via: 'ssh',
      host: '10.0.0.2',
      user: 'root'
    })
  })

  it('带值的短选项要连值一起跳过,不能把 22 当成主机', () => {
    expect(sudoTargetOf('ssh -p 22 -o StrictHostKeyChecking=no nas sudo id')).toEqual({
      scope: 'remote',
      via: 'ssh',
      host: 'nas'
    })
  })

  it('无值选项(-tt)和粘连写法(-p2222)只跳自己', () => {
    expect(sudoTargetOf('ssh -tt nas sudo id')).toEqual({ scope: 'remote', via: 'ssh', host: 'nas' })
    expect(sudoTargetOf('ssh -p2222 nas sudo id')).toEqual({ scope: 'remote', via: 'ssh', host: 'nas' })
  })

  it('-l 给的登录名也算', () => {
    expect(sudoTargetOf('ssh -l ops nas sudo id')).toEqual({
      scope: 'remote',
      via: 'ssh',
      host: 'nas',
      user: 'ops'
    })
  })

  it('远端命令带引号内的分号,整段仍归对端', () => {
    expect(sudoTargetOf(`ssh nas 'systemctl stop x; sudo rm -f /tmp/a'`)).toEqual({
      scope: 'remote',
      via: 'ssh',
      host: 'nas'
    })
  })

  it('colima ssh 进 VM', () => {
    expect(sudoTargetOf('colima ssh -- sudo apt-get update')).toEqual({
      scope: 'remote',
      via: 'colima',
      host: 'colima'
    })
    expect(sudoTargetOf('colima ssh --profile dev -- sudo apt-get update')).toEqual({
      scope: 'remote',
      via: 'colima',
      host: 'colima:dev'
    })
  })

  it('colima 的非 ssh 子命令是在本机跑的', () => {
    expect(sudoTargetOf('sudo colima start --network-mode bridged')).toEqual({
      scope: 'local',
      via: 'direct'
    })
  })

  it('一条命令里的 sudo 落在不同机器上 → 不知道,不许挑一个', () => {
    expect(sudoTargetOf('sudo id && ssh nas sudo id')).toEqual({ scope: 'unknown', via: 'mixed' })
  })

  it('把 sudo 本身当成了主机 = 选项表漏了一个带值参数,宁可说不知道', () => {
    // `-F` 吃掉 /dev/null 之后,下一个非选项词是 `sudo` —— 真按 ssh 语义这是在连一台
    // 叫 sudo 的机器,现实中只会是解析错了。
    expect(sudoTargetOf('ssh -F /dev/null sudo id')).toEqual({ scope: 'unknown', via: 'ssh' })
  })
})

describe('setRemoteSudoResolver —— 核心认不出的远程启动器', () => {
  const launcher = (seg: string) => {
    const m = /\bremote-run\.sh"?\s+(\S+)/.exec(seg)
    return m ? ({ scope: 'remote', via: 'unparsed', host: m[1] } as const) : null
  }
  afterEach(() => setRemoteSudoResolver(null))

  it('没设时:认不出的启动器里的 sudo 按本机算(老样子)', () => {
    expect(sudoTargetOf(`remote-run.sh app-01 -c 'sudo id'`)).toEqual({ scope: 'local', via: 'direct' })
  })

  it('设了:那一段的 sudo 归它说的机器;别的段不受影响', () => {
    setRemoteSudoResolver(launcher)
    expect(sudoTargetOf(`"$S/remote-run.sh" app-01 -c 'sudo id'`)).toEqual({ scope: 'remote', via: 'unparsed', host: 'app-01' })
    expect(sudoTargetOf('sudo id')).toEqual({ scope: 'local', via: 'direct' })
    expect(sudoTargetOf(`sudo id && remote-run.sh app-01 -c 'sudo id'`)).toEqual({ scope: 'unknown', via: 'mixed' })
  })

  it('核心认得的(ssh / colima)它改不了', () => {
    setRemoteSudoResolver(() => ({ scope: 'remote', via: 'unparsed', host: 'elsewhere' }))
    expect(sudoTargetOf('ssh nas sudo id')).toEqual({ scope: 'remote', via: 'ssh', host: 'nas' })
    expect(sudoTargetOf('colima ssh -- sudo id')).toEqual({ scope: 'remote', via: 'colima', host: 'colima' })
  })
})

describe('containsBareSudo', () => {
  it('只认独立的词', () => {
    expect(containsBareSudo('sudo x')).toBe(true)
    expect(containsBareSudo('a && sudo x')).toBe(true)
    expect(containsBareSudo('pseudosudo x')).toBe(false)
    expect(containsBareSudo('sudoku x')).toBe(false)
  })

  it('连续调用不会因为 lastIndex 残留而漏判', () => {
    expect(containsBareSudo('sudo a')).toBe(true)
    expect(containsBareSudo('sudo a')).toBe(true)
    expect(containsBareSudo('sudo a')).toBe(true)
  })
})

describe('stripsEnvironment', () => {
  it.each([
    'env -i sudo whoami',
    'env -iu FOO sudo whoami',
    'env --ignore-environment sudo whoami',
    'env - sudo whoami',
    'cd /tmp && env -i sudo id'
  ])('认出会清空环境的写法:%s', (cmd) => {
    expect(stripsEnvironment(cmd)).toBe(true)
  })

  it.each([
    'sudo whoami',
    'env FOO=1 sudo whoami',
    'env -u FOO sudo whoami',
    'environment -i sudo whoami'
  ])('不误伤:%s', (cmd) => {
    expect(stripsEnvironment(cmd)).toBe(false)
  })
})
