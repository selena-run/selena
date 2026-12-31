// 设备端脚本(device/dash/*.sh)在本机真跑:整个目录拷到临时目录,把 /mnt/us/dash、PATH、/dev/input/event*、
// /etc/init.d/framework 换成临时目录里的东西;eips、lipc-*、pidof、ifconfig 是假的(记参数,按文件开关回话),
// 按键设备是 FIFO —— 往里写 16 字节的 input_event,keys.sh 的 dd 就读到一次按键。
//
// 本机的 sh 是 dash,Kindle 上是 busybox 1.7.2 的 ash:语法上都是 POSIX sh 的子集,但 busybox 那边的细节
// (`$(( 0x… ))`、`${#E}`、dd 读字符设备)只有真机能证,README §7.4 记了哪些还没在真机上跑过。
// 手上有 busybox 1.7.2 的话,`KINDLE_BUSYBOX=<路径> npx vitest run …` 让脚本改用它跑(ash、grep、dd、date 这些都换成它的)。

import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, closeSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { learnKey, OUTDATED, pushSet, setOrientation, tend } from './device'
import { encodeGray8, KINDLE_H, KINDLE_W } from './png'
import type { PackFiles } from './render-wire'
import { composeScene } from './scene-pack'
import { samplePack } from './scene-samples'

const SRC = join(__dirname, '..', 'device', 'dash')
const BUSYBOX = process.env.KINDLE_BUSYBOX
const roots: string[] = []
afterAll(() => {
  // link.sh 是死循环:登记没了它自己退,这里再等它一拍
  for (const r of roots) rmSync(join(r, 'dash', 'state', 'link.pid'), { force: true })
  spawnSync('sleep', ['0.5'])
  for (const r of roots) rmSync(r, { recursive: true, force: true })
})

/** 一个 input_event:timeval 8 字节 + type + code + value,小端。 */
const inputEvent = (code: number, value = 1, type = 1): Buffer => {
  const b = Buffer.alloc(16)
  b.writeUInt16LE(type, 8)
  b.writeUInt16LE(code, 10)
  b.writeInt32LE(value, 12)
  return b
}

/**
 * 往当按键设备的 FIFO 里送按键,保证正好送到一次。FIFO 和真设备不一样:写端一关,keys.sh 就读到结尾,
 * 关掉读端再重新打开。下一个按键可能正撞上还没关的旧读端,所以:
 * - 写完不关写端,留到下一次 send 或 close()。写进去了、旧读端没读就关了的话,只要写端还开着,数据就留在管道里,
 *   重新打开的读端接着读;写完就关(`cat > fifo`)的话管道没了,按键跟着悄悄没了。
 * - 没有读端时(打开 ENXIO、写 EPIPE)一个字节都没写进去,等 keys.sh 重新打开再写,不会送两次。
 */
function keyWriter(fifo: string): { send: (ev: Buffer) => Promise<void>; close: () => void } {
  let fd: number | null = null
  const close = (): void => {
    if (fd !== null) closeSync(fd)
    fd = null
  }
  const send = async (ev: Buffer): Promise<void> => {
    if (fd !== null) {
      close()
      // 让 keys.sh 读到结尾:关了立刻又开的话 dd 察觉不到,「重新打开」那条路就没人测了。等得够不够都不影响送达
      await new Promise((r) => setTimeout(r, 20))
    }
    const t0 = Date.now()
    for (;;) {
      try {
        fd ??= openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK)
        writeSync(fd, ev)
        return
      } catch (e) {
        const { code } = e as NodeJS.ErrnoException
        if (code !== 'ENXIO' && code !== 'EPIPE') throw e
        if (Date.now() - t0 > 5000) throw new Error(`写 FIFO 失败:等了 5 秒没有读端(${code})`, { cause: e })
      }
      await new Promise((r) => setTimeout(r, 10))
    }
  }
  return { send, close }
}

/** 一张能过 show.sh 的图,灰度值不同 = md5 不同。 */
const png = (v: number): Buffer => encodeGray8(new Uint8Array(KINDLE_W * KINDLE_H).fill(v), KINDLE_W, KINDLE_H)
const md5 = (b: Buffer): string => execFileSync('md5sum', { input: b }).toString().split(' ')[0]

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'kindle-dash-'))
  roots.push(root)
  const dash = join(root, 'dash')
  const bin = join(root, 'bin')
  const input = join(root, 'input')
  cpSync(SRC, dash, { recursive: true })
  mkdirSync(bin)
  mkdirSync(input)
  if (BUSYBOX) for (const a of ['sh', 'basename', 'cat', 'chmod', 'cp', 'cut', 'dd', 'grep', 'head', 'hexdump', 'ls', 'md5sum', 'mkdir', 'mv', 'printf', 'rm', 'sed', 'tail', 'tar', 'touch', 'tr', 'wc']) symlinkSync(BUSYBOX, join(bin, a))
  for (const f of readdirSync(dash).filter((n) => n.endsWith('.sh'))) {
    const p = join(dash, f)
    const s = readFileSync(p, 'utf8')
      .replaceAll('/mnt/us/dash', dash)
      .replace('PATH=/usr/sbin:/sbin:/usr/bin:/bin:/mnt/us/usbnet/bin', `PATH=${bin}:/usr/bin:/bin`)
      .replaceAll('/dev/input/event*', `${input}/event*`)
      .replaceAll('/etc/init.d/framework', `${bin}/framework`)
      // 电池保护:充电开关、电量、crontab 换成临时目录里的普通文件
      .replaceAll('/sys/devices/platform/fsl-usb2-udc', join(root, 'udc'))
      .replaceAll('/sys/devices/system/luigi_battery/luigi_battery0', join(root, 'luigi'))
      .replaceAll('/etc/crontab/root', join(root, 'crontab'))
      // 断线换页:网卡的收发计数是普通文件;2 秒一看改成 0.2 秒
      .replaceAll('/sys/class/net/usb0', join(root, 'usb0'))
      .replace(/^EVERY=2$/m, 'EVERY=0.2')
      .replaceAll('/dev/fb0', join(root, 'fb0'))
      .replace(/^#!\/bin\/sh/, BUSYBOX ? `#!${bin}/sh` : '#!/bin/sh')
      // keys.sh 按命令行认自己的进程,解释器换了路径,这里跟着换
      .replace('"/bin/sh $ME run "', () => (BUSYBOX ? `"${bin}/sh $ME run "` : '"/bin/sh $ME run "'))
    writeFileSync(p, s)
    chmodSync(p, 0o755)
  }
  const fake = (name: string, body: string): void => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  // eips:记下每次调用;-g 那次顺手把显示的文件拷出来,测试就能看「屏上」是哪张。
  // root/eips_slow 在 = 每次多花 1 秒,像真机整屏刷新那样。
  // root/fb0 是帧缓冲;root/eips_picky 在 = 不认拼出来的图(好几块 IDAT):像真机遇到坏图那样,不报错、屏也不变
  // 先换屏再记那一笔:用例是等到这一笔就去看屏的,反过来的话机器一忙看到的还是上一张
  fake('eips', `[ -f "${root}/eips_slow" ] && sleep 1\ncall="$*"\n[ "$1" = -f ] && shift\nif [ "$1" = -g ] && ! { [ -f "${root}/eips_picky" ] && [ "$(grep -ao IDAT "$2" | wc -l)" -gt 1 ]; }; then\ncp "$2" "${root}/screen.png"\ncp "$2" "${root}/fb0"\nfi\necho "$call" >> "${root}/eips.log"\nexit 0`)
  // root/date 在 = 问「哪天几点几分」时照它答(换钟点、跨零点)
  fake('date', `if [ "$1" = '+%Y%m%d %H %M' ] && [ -f "${root}/date" ]; then cat "${root}/date"; else exec ${BUSYBOX ? `${BUSYBOX} date` : '/bin/date'} "$@"; fi`)
  fake('lipc-set-prop', 'exit 0')
  fake('lipc-get-prop', 'case "$2" in battLevel) echo 87 ;; isCharging) echo 1 ;; *) echo READY ;; esac')
  // 原生界面在不在跑 = root/fw 这个文件在不在
  fake('pidof', `[ "$1" = cvm ] && [ -f "${root}/fw" ] && echo 123 && exit 0\nexit 1`)
  fake('framework', `case "$1" in start) touch "${root}/fw" ;; stop) rm -f "${root}/fw" ;; esac`)
  fake('ifconfig', 'echo "inet addr:192.168.2.2"')
  // ping:线通着(root/cut 不在)就让发包计数加一;断着就像真的那样干等。从不回应 = 电脑的防火墙不理 ping
  fake('ping', `if [ -f "${root}/cut" ] || [ ! -d "${root}/usb0" ]; then exec sleep 10; fi\nf="${root}/usb0/statistics/tx_packets"\nread n < "$f"\necho $((n + 1)) > "$f.new" && mv "$f.new" "$f"\nexit 1`)
  // install.sh(batt.sh set on 发现 cron 里没有那行时会调)用到的:只记一笔
  fake('mntroot', `echo "$1" >> "${root}/mntroot.log"`)
  fake('killall', 'exit 0')
  fake('start-stop-daemon', 'exit 0')
  // 假 ssh:不连谁,把远端命令(最后一个参数)里的 /mnt/us/dash 换成沙盒,本机 sh 直接跑,stdin 照传。
  // 这样插件那一侧的 pushSet / setOrientation / learnKey 走的是真脚本(tar 是本机的 GNU tar,不是 busybox)
  const ssh = join(root, 'ssh')
  writeFileSync(ssh, `#!/bin/sh\nfor a; do last="$a"; done\nexec sh -c "$(printf '%s' "$last" | sed "s#/mnt/us/dash#${dash}#g")"\n`)
  chmodSync(ssh, 0o755)
  const state = join(dash, 'state')
  mkdirSync(state, { recursive: true })
  const run = (script: string, ...args: string[]): { code: number; out: string } => {
    const r = spawnSync(join(dash, script), args, { encoding: 'utf8', timeout: 20_000 })
    return { code: r.status ?? -1, out: (r.stdout ?? '').trim() }
  }
  const screen = (): Buffer | null => (existsSync(join(root, 'screen.png')) ? readFileSync(join(root, 'screen.png')) : null)
  const eipsCalls = (): string[] => (existsSync(join(root, 'eips.log')) ? readFileSync(join(root, 'eips.log'), 'utf8').trim().split('\n').filter(Boolean) : [])
  const st = (name: string): string | null => (existsSync(join(state, name)) ? readFileSync(join(state, name), 'utf8').trim() : null)
  /** 把三张图摆进 state/set/(相当于插件推过一次);`edges` = 连两张转到头的提示图一起(新版插件推的)。 */
  const seedSet = (edges = false): Record<string, Buffer> => {
    const set: Record<string, Buffer> = { portrait: png(0), landscape_left: png(17), landscape_right: png(34) }
    if (edges) Object.assign(set, { landscape_left_edge: png(51), landscape_right_edge: png(68) })
    mkdirSync(join(state, 'set'), { recursive: true })
    for (const [k, v] of Object.entries(set)) writeFileSync(join(state, 'set', `${k}.png`), v)
    return set
  }
  return { root, dash, state, input, ssh, run, screen, eipsCalls, st, seedSet, normal: (on: boolean) => (on ? writeFileSync(join(root, 'fw'), '') : rmSync(join(root, 'fw'), { force: true })) }
}

describe('show.sh:平时局部刷新,该清残影时整屏刷', () => {
  /** 画一张,回它用的是哪种刷新。 */
  const paint = (s: ReturnType<typeof sandbox>, v: number, ...flags: string[]): string => {
    const f = join(s.root, 'in.png')
    writeFileSync(f, png(v))
    const n = s.eipsCalls().length
    expect(s.run('show.sh', ...flags, f)).toEqual({ code: 0, out: `shown ${md5(png(v))}` })
    expect(s.screen()).toEqual(png(v))
    const calls = s.eipsCalls().slice(n)
    expect(calls).toHaveLength(1)
    return calls[0].startsWith('-f -g ') ? 'full' : calls[0].startsWith('-g ') ? 'part' : calls[0]
  }

  it('第一次整屏,之后局部;局部满 12 次后整屏一次,再从头数', () => {
    const s = sandbox()
    const got = Array.from({ length: 28 }, (_, i) => paint(s, i))
    const twelve = Array.from({ length: 12 }, () => 'part')
    expect(got).toEqual(['full', ...twelve, 'full', ...twelve, 'full', 'part'])
  })

  it('-f 整屏,而且从头数;内容没变的跳过不算次数', () => {
    const s = sandbox()
    paint(s, 0)
    paint(s, 1)
    expect(s.st('paint')).toBe(':portrait 1')
    expect(s.run('show.sh', join(s.root, 'in.png')).code).toBe(3)
    expect(s.st('paint')).toBe(':portrait 1')
    expect(paint(s, 2, '-f')).toBe('full')
    expect(s.st('paint')).toBe(':portrait 0')
    expect(paint(s, 3)).toBe('part')
  })

  it('换了方向整屏,同一方向的下一张局部', () => {
    const s = sandbox()
    paint(s, 0)
    writeFileSync(join(s.state, 'orientation'), 'landscape_left')
    expect([paint(s, 1), paint(s, 2)]).toEqual(['full', 'part'])
  })

  it('看板和离线页来回换时整屏', () => {
    const s = sandbox()
    paint(s, 0)
    expect(paint(s, 1)).toBe('part')
    writeFileSync(join(s.state, 'away'), '')
    expect(s.run('show.sh').code).toBe(0)
    expect(s.eipsCalls().pop()).toMatch(/^-f -g /)
    rmSync(join(s.state, 'away'))
    expect([paint(s, 2), paint(s, 3)]).toEqual(['full', 'part'])
  })

  it('原生界面开着(手动推)时每次都整屏', () => {
    const s = sandbox()
    paint(s, 0)
    s.normal(true)
    expect([paint(s, 1), paint(s, 2)]).toEqual(['full', 'full'])
  })

  it('paint 文件坏了、上次 eips 出错:下一次整屏', () => {
    const s = sandbox()
    paint(s, 0)
    writeFileSync(join(s.state, 'paint'), ':portrait x')
    expect(paint(s, 1)).toBe('full')
    const eips = join(s.root, 'bin', 'eips')
    const ok = readFileSync(eips)
    writeFileSync(eips, '#!/bin/sh\nexit 1\n')
    writeFileSync(join(s.root, 'in.png'), png(2))
    expect(s.run('show.sh', join(s.root, 'in.png')).code).toBe(1)
    writeFileSync(eips, ok)
    expect(paint(s, 3)).toBe('full')
  })
})

describe('present.sh(收整套图,显示当前方向那张)', () => {
  it('三张收进 state/set/,inbox 清空;没设过方向 = 竖放那张', () => {
    const s = sandbox()
    mkdirSync(join(s.dash, 'inbox', 'set'), { recursive: true })
    const set = { portrait: png(0), landscape_left: png(17), landscape_right: png(34) }
    for (const [k, v] of Object.entries(set)) writeFileSync(join(s.dash, 'inbox', 'set', `${k}.png`), v)
    const r = s.run('present.sh')
    expect(r).toEqual({ code: 0, out: `shown ${md5(set.portrait)}` })
    expect(s.screen()).toEqual(set.portrait)
    expect(readdirSync(join(s.dash, 'inbox', 'set'))).toEqual([])
    expect(readdirSync(join(s.state, 'set')).sort()).toEqual(['landscape_left.png', 'landscape_right.png', 'portrait.png'])
  })

  it('方向是 landscape_right:显示那张;同一套再推 = unchanged,-f 强制重刷', () => {
    const s = sandbox()
    writeFileSync(join(s.state, 'orientation'), 'landscape_right\n')
    const push = (): void => {
      mkdirSync(join(s.dash, 'inbox', 'set'), { recursive: true })
      for (const [k, v] of Object.entries({ portrait: png(0), landscape_left: png(17), landscape_right: png(34) })) writeFileSync(join(s.dash, 'inbox', 'set', `${k}.png`), v)
    }
    push()
    expect(s.run('present.sh').out).toBe(`shown ${md5(png(34))}`)
    expect(s.screen()).toEqual(png(34))
    push()
    expect(s.run('present.sh')).toEqual({ code: 3, out: `unchanged ${md5(png(34))}` })
    push()
    expect(s.run('present.sh', '-f').code).toBe(0)
  })

  it('当前方向那张没收到过:invalid,退出 2', () => {
    const s = sandbox()
    writeFileSync(join(s.state, 'orientation'), 'landscape_left')
    expect(s.run('present.sh')).toEqual({ code: 2, out: 'invalid no-file (landscape_left)' })
  })
})

describe('orient.sh', () => {
  it.each([
    ['cw', 'portrait', 'landscape_right'],
    ['cw', 'landscape_left', 'portrait'],
    ['ccw', 'portrait', 'landscape_left'],
    ['ccw', 'landscape_right', 'portrait']
  ])('%s:%s → %s,显示那张', (dir, from, to) => {
    const s = sandbox()
    const set = s.seedSet() as Record<string, Buffer>
    writeFileSync(join(s.state, 'orientation'), from)
    expect(s.run('orient.sh', dir).out).toBe(`${to} shown`)
    expect(s.st('orientation')).toBe(to)
    expect(s.screen()).toEqual(set[to])
  })

  it.each([
    ['cw', 'landscape_right'],
    ['ccw', 'landscape_left']
  ])('%s 已经转到头(%s):不转、不刷屏,输出 edge', (dir, at) => {
    const s = sandbox()
    s.seedSet()
    writeFileSync(join(s.state, 'orientation'), at)
    expect(s.run('orient.sh', dir).out).toBe(`${at} edge`)
    expect(s.st('orientation')).toBe(at)
    expect(s.eipsCalls()).toEqual([])
  })

  it('看板模式下设方向:记下、立刻显示那张;横向会被记成「上次用的横向」', () => {
    const s = sandbox()
    const set = s.seedSet()
    expect(s.run('orient.sh', 'landscape_right').out).toBe('landscape_right shown')
    expect(s.screen()).toEqual(set.landscape_right)
    expect(s.st('orientation')).toBe('landscape_right')
    expect(s.st('landscape')).toBe('landscape_right')
    expect(s.run('orient.sh').out).toBe('landscape_right')
  })

  it('toggle:竖 → 上次的横向 → 竖;没用过横向时默认 landscape_left', () => {
    const s = sandbox()
    const set = s.seedSet()
    expect(s.run('orient.sh', 'toggle').out).toBe('landscape_left shown')
    expect(s.run('orient.sh', 'toggle').out).toBe('portrait shown')
    expect(s.screen()).toEqual(set.portrait)
    s.run('orient.sh', 'landscape_right')
    s.run('orient.sh', 'portrait')
    expect(s.run('orient.sh', 'toggle').out).toBe('landscape_right shown')
  })

  it('普通模式下只记方向,不碰屏幕', () => {
    const s = sandbox()
    s.seedSet()
    s.normal(true)
    expect(s.run('orient.sh', 'landscape_left').out).toBe('landscape_left saved')
    expect(s.eipsCalls()).toEqual([])
    expect(s.st('orientation')).toBe('landscape_left')
  })

  it('还没收到过那个方向的图:noimage,方向照样记下', () => {
    const s = sandbox()
    expect(s.run('orient.sh', 'landscape_left').out).toBe('landscape_left noimage')
    expect(s.st('orientation')).toBe('landscape_left')
  })

  it('show.sh 正被占着(插件在推):等锁放开再显示,不丢这次换向', async () => {
    const s = sandbox()
    const set = s.seedSet()
    const lock = join(s.state, 'lock.show')
    mkdirSync(lock)
    writeFileSync(join(lock, 't'), String(Math.floor(Date.now() / 1000)))
    setTimeout(() => rmSync(lock, { recursive: true, force: true }), 1500)
    const out = await new Promise<string>((resolve) => {
      const c = spawn(join(s.dash, 'orient.sh'), ['landscape_left'])
      let o = ''
      c.stdout.on('data', (b: Buffer) => (o += b.toString()))
      c.on('close', () => resolve(o.trim()))
    })
    expect(out).toBe('landscape_left shown')
    expect(s.screen()).toEqual(set.landscape_left)
  }, 15_000)

  it('认不出的参数:usage,退出 2;state/orientation 里是乱的 = 竖放', () => {
    const s = sandbox()
    expect(s.run('orient.sh', 'sideways').code).toBe(2)
    writeFileSync(join(s.state, 'orientation'), 'garbage')
    expect(s.run('orient.sh').out).toBe('portrait')
  })
})

describe('mode.sh / status.sh 跟方向、按键监听联动', () => {
  it('进看板:起按键监听,重画当前方向那张(不是旧的 current.png);回普通:停监听', () => {
    const s = sandbox()
    const set = s.seedSet()
    writeFileSync(join(s.state, 'current.png'), set.portrait)
    writeFileSync(join(s.state, 'orientation'), 'landscape_left')
    s.normal(true)
    // 一个按键设备都没有的话监听会立刻退出(没东西可听),status 照实说 stopped —— 所以放一个
    const fifo = join(s.input, 'event0')
    execFileSync('mkfifo', [fifo])
    try {
      expect(s.run('mode.sh', 'dash').out).toBe('dash')
      expect(s.screen()).toEqual(set.landscape_left)
      expect(s.run('keys.sh', 'status').out).toMatch(/^running \d+$/)
      expect(s.run('mode.sh', 'normal').out).toBe('normal')
      expect(s.run('keys.sh', 'status').out).toBe('stopped')
    } finally {
      s.run('keys.sh', 'stop')
      spawnSync('sh', ['-c', `: > "${fifo}"`], { timeout: 1000 })
    }
  }, 20_000)

  it('status.sh 多了 orientation / keys / orient_keys 三项,整行仍是合法 JSON', () => {
    const s = sandbox()
    let j = JSON.parse(s.run('status.sh').out) as Record<string, unknown>
    expect(j).toMatchObject({ orientation: 'portrait', keys: false, orient_keys: null, battery: 87, charging: true, mode: 'dash' })
    writeFileSync(join(s.state, 'orientation'), 'landscape_right')
    writeFileSync(join(s.state, 'orient_keys'), '30\n')
    j = JSON.parse(s.run('status.sh').out) as Record<string, unknown>
    expect(j).toMatchObject({ orientation: 'landscape_right', orient_keys: '30' })
  })
})

describe('keys.sh(FIFO 当按键设备)', () => {
  let s: ReturnType<typeof sandbox>
  let fifo: string
  let keys: ReturnType<typeof keyWriter>
  beforeEach(() => {
    s = sandbox()
    fifo = join(s.input, 'event0')
    execFileSync('mkfifo', [fifo])
    keys = keyWriter(fifo)
  })
  afterEach(() => {
    s.run('keys.sh', 'stop')
    keys.close()
    // stop 只杀循环;正阻塞在 open(FIFO) 上的 dd 要有人打开写端才退(真机上是等下一次按键,见 keys.sh 头注释)
    spawnSync('sh', ['-c', `: > "${fifo}"`], { timeout: 1000 })
  })

  // 写完等一下;要确认「这个事件读到了、但没起作用」就在后面跟一个 fence(见 fenced)。
  const press = async (code: number, value = 1, type = 1): Promise<void> => {
    await keys.send(inputEvent(code, value, type))
    await new Promise((res) => setTimeout(res, 100))
  }
  /**
   * 像真设备那样按:没人开着设备,这一下就没了(回 false)。`press` 会等到有人来读,
   * 等于替 keys.sh 把按键攒着,测不出「处理上一下时设备关着、这一下丢了」。O_NONBLOCK 打开写端,没有读端就 ENXIO。
   */
  const pressLive = (code: number): boolean => {
    let fd: number
    try {
      fd = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENXIO') return false
      throw e
    }
    try {
      writeSync(fd, inputEvent(code))
    } finally {
      closeSync(fd)
    }
    return true
  }
  /** 先发 ev,再按一个不相干的键(31),等 lastkey 记下 31 —— 到这时 ev 一定已经被读过、处理完了。 */
  const fenced = async (ev: () => Promise<void>): Promise<void> => {
    rmSync(join(s.state, 'lastkey'), { force: true })
    await ev()
    await press(31)
    await until(() => (s.st('lastkey') ?? '').endsWith(' 31'))
  }
  const until = async (f: () => boolean, ms = 5000): Promise<void> => {
    const t0 = Date.now()
    while (!f()) {
      if (Date.now() - t0 > ms) throw new Error('等不到')
      await new Promise((r) => setTimeout(r, 50))
    }
  }

  it('learn:下一次按下的键记成方向键,输出 learned <键码>', async () => {
    const out = new Promise<string>((resolve) => {
      const c = spawn(join(s.dash, 'keys.sh'), ['learn', '10'])
      let o = ''
      c.stdout.on('data', (b: Buffer) => (o += b.toString()))
      c.on('close', () => resolve(o.trim()))
    })
    await until(() => existsSync(join(s.state, 'learn')))
    await press(0x1e)
    expect(await out).toBe('learned 30')
    expect(s.st('orient_keys')).toBe('30')
    expect(s.st('learn')).toBeNull()
    // 学的那一下不算换向
    expect(s.st('orientation')).toBeNull()
    expect(s.eipsCalls().some((c) => c.includes('Rotation key = 30'))).toBe(true)
  }, 20_000)

  /** 跑一次 keys.sh learn [秒] [方向],等它开始等键后按 code,回它的输出。 */
  const learnWith = async (code: number, dir?: 'cw' | 'ccw'): Promise<string> => {
    rmSync(join(s.state, 'learn'), { force: true })
    const out = new Promise<string>((resolve) => {
      const c = spawn(join(s.dash, 'keys.sh'), ['learn', '10', ...(dir ? [dir] : [])])
      let o = ''
      c.stdout.on('data', (b: Buffer) => (o += b.toString()))
      c.on('close', () => resolve(o.trim()))
    })
    await until(() => existsSync(join(s.state, 'learn')))
    await press(code)
    return out
  }

  it('learn cw / ccw:记成「键码:方向」,一个方向只留一个键;同一个键改方向就挪过去;旧式不带方向的清掉', async () => {
    writeFileSync(join(s.state, 'orient_keys'), '30')
    expect(await learnWith(191, 'cw')).toBe('learned 191 cw')
    expect(s.st('orient_keys')).toBe('191:cw')
    expect(s.eipsCalls().some((c) => c.includes('Press the key for clockwise rotation'))).toBe(true)
    expect(s.eipsCalls().some((c) => c.includes('Clockwise key = 191'))).toBe(true)
    expect(await learnWith(104, 'ccw')).toBe('learned 104 ccw')
    expect(s.st('orient_keys')).toBe('191:cw 104:ccw')
    expect(s.eipsCalls().some((c) => c.includes('Counter-clockwise key = 104'))).toBe(true)
    // 换一个顺时针键:旧的顺时针键去掉,逆时针那个留着
    expect(await learnWith(109, 'cw')).toBe('learned 109 cw')
    expect(s.st('orient_keys')).toBe('104:ccw 109:cw')
    // 同一个键改成逆时针:原来那条逆时针让位,这个键也不再是顺时针
    expect(await learnWith(109, 'ccw')).toBe('learned 109 ccw')
    expect(s.st('orient_keys')).toBe('109:ccw')
    expect(s.run('keys.sh', 'learn', '1', 'up').code).toBe(2)
  }, 30_000)

  it('顺时针键 / 逆时针键按转动方向换向;转到头不转,设备上没有提示图(旧版插件推的)就用 msg.sh 打一行', async () => {
    const set = s.seedSet()
    writeFileSync(join(s.state, 'orient_keys'), '191:cw 104:ccw')
    s.run('keys.sh', 'start')
    await press(104) // 竖放按逆时针 → 键盘在右
    await until(() => s.st('orientation') === 'landscape_left')
    await until(() => s.screen()?.equals(set.landscape_left) ?? false)
    await press(104) // 已经是逆时针那一边,再按逆时针 → 到头
    await until(() => s.eipsCalls().some((c) => c.includes('Already turned - press the other key')))
    expect(s.st('orientation')).toBe('landscape_left')
    await press(191) // 顺时针 → 转回竖放
    await until(() => s.st('orientation') === 'portrait', 8000)
    await until(() => s.screen()?.equals(set.portrait) ?? false)
  }, 30_000)

  it('转到头、设备上有这个方向的提示图:整张换上去,3 秒后换回这个方向的图;不走 msg.sh', async () => {
    const set = s.seedSet(true)
    writeFileSync(join(s.state, 'orient_keys'), '191:cw 104:ccw')
    writeFileSync(join(s.state, 'orientation'), 'landscape_right')
    s.run('keys.sh', 'start')
    await press(191) // 键盘在左时再按顺时针 → 到头
    await until(() => s.screen()?.equals(set.landscape_right_edge) ?? false)
    expect(s.st('orientation')).toBe('landscape_right')
    await until(() => s.screen()?.equals(set.landscape_right) ?? false, 8000)
    expect(s.eipsCalls().some((c) => c.includes('Already turned'))).toBe(false)
    // 另一个方向用另一张
    writeFileSync(join(s.state, 'orientation'), 'landscape_left')
    await press(104)
    await until(() => s.screen()?.equals(set.landscape_left_edge) ?? false)
    await until(() => s.screen()?.equals(set.landscape_left) ?? false, 8000)
  }, 30_000)

  it('按方向键换向;松开、连发、别的事件类型、别的键都不算;键码记进 lastkey', async () => {
    const set = s.seedSet()
    writeFileSync(join(s.state, 'orient_keys'), '30 104')
    expect(s.run('keys.sh', 'start').out).toMatch(/^started \d+$/)
    await fenced(() => press(30, 0)) // 松开
    await fenced(() => press(30, 2)) // 连发
    await fenced(() => press(30, 1, 4)) // EV_MSC,不是 EV_KEY
    // 任何一个被当成了按下,这里就已经转过去了(后面那下再转回来,只看最后结果会误判)
    expect(s.st('orientation')).toBeNull()
    expect(s.eipsCalls()).toEqual([])
    await press(104) // 0x68:低字节在前,验小端解码
    await until(() => s.st('orientation') === 'landscape_left')
    await until(() => s.screen()?.equals(set.landscape_left) ?? false)
    expect(s.st('lastkey')?.split(' ').slice(1)).toEqual([fifo, '104'])
  }, 20_000)

  it('上一下还在刷屏时又按了一下:不丢,做完接着转(设备一直开着,按键排队)', async () => {
    const set = s.seedSet()
    writeFileSync(join(s.state, 'orient_keys'), '191:cw 104:ccw')
    writeFileSync(join(s.root, 'eips_slow'), '')
    s.run('keys.sh', 'start')
    await until(() => pressLive(191)) // 竖放 → 键盘在左;等监听开好设备
    // orient.sh 已经记下新方向、正卡在 1 秒的刷屏里:这时按第二下
    await until(() => s.st('orientation') === 'landscape_right')
    expect(s.screen()).toBeNull()
    expect(pressLive(104)).toBe(true) // 键盘在左 → 竖放
    await until(() => s.st('orientation') === 'portrait', 8000)
    await until(() => s.screen()?.equals(set.portrait) ?? false, 8000)
    expect(s.eipsCalls().filter((c) => c.includes('-g'))).toHaveLength(2)
  }, 20_000)

  it('到头提示挂着的 3 秒里按另一个键:马上转,不等提示结束', async () => {
    const set = s.seedSet(true)
    writeFileSync(join(s.state, 'orient_keys'), '191:cw 104:ccw')
    writeFileSync(join(s.state, 'orientation'), 'landscape_right')
    s.run('keys.sh', 'start')
    await press(191) // 到头
    await until(() => s.screen()?.equals(set.landscape_right_edge) ?? false)
    await press(104) // 键盘在左 → 竖放
    await until(() => s.screen()?.equals(set.portrait) ?? false, 2000)
    // 提示原定 3 秒后换回:这时方向已经变了,不再换
    await new Promise((r) => setTimeout(r, 3500))
    expect(s.screen()).toEqual(set.portrait)
  }, 20_000)

  it('没有提示图、msg.sh 那行挂着时转了向:3 秒后不再 --clear(那是整屏重刷,字已经随转向没了,再刷只是白闪一次)', async () => {
    const set = s.seedSet()
    writeFileSync(join(s.state, 'orient_keys'), '191:cw 104:ccw')
    writeFileSync(join(s.state, 'orientation'), 'landscape_right')
    s.run('keys.sh', 'start')
    await press(191) // 到头,旧版插件没推提示图 → msg.sh
    await until(() => s.eipsCalls().some((c) => c.includes('Already turned')))
    await press(104)
    await until(() => s.screen()?.equals(set.portrait) ?? false, 2000)
    await new Promise((r) => setTimeout(r, 3500))
    // 整屏刷新只有转向那一次
    expect(s.eipsCalls().filter((c) => c.includes('-g'))).toHaveLength(1)
  }, 20_000)

  it('普通模式下按键不换向(键归原生界面),也不学', async () => {
    s.seedSet()
    writeFileSync(join(s.state, 'orient_keys'), '30')
    s.run('keys.sh', 'start')
    s.normal(true)
    writeFileSync(join(s.state, 'learn'), '')
    await fenced(() => press(30))
    await new Promise((r) => setTimeout(r, 300))
    expect(s.st('orientation')).toBeNull()
    expect(s.st('learn')).toBe('')
    expect(s.st('orient_keys')).toBe('30')
    expect(s.run('keys.sh', 'learn', '1').out).toBe('not-dash')
  }, 20_000)

  it('start 两次只起一个;stop 之后 status = stopped', () => {
    const a = s.run('keys.sh', 'start').out
    const b = s.run('keys.sh', 'start').out
    expect(b).toBe(`running ${a.split(' ')[1]}`)
    expect(s.run('keys.sh', 'stop').out).toBe('stopped')
    expect(s.run('keys.sh', 'status').out).toBe('stopped')
  })

  // ── 只许一套监听在响应。busybox 1.7.2 停在 wait 里收到 TERM 不执行 trap(12-22 真机实测),stop 只杀得掉主进程,
  // 各设备的循环成了孤儿。本机 dash 会执行 trap,所以这里用 kill -9 主进程来造同样的孤儿。
  /** 这个沙盒里所有「sh keys.sh run」进程(主进程、循环、循环里的子 shell)。 */
  const runners = (): number[] => {
    const want = `${BUSYBOX ? join(s.root, 'bin', 'sh') : '/bin/sh'} ${join(s.dash, 'keys.sh')} run `
    const out: number[] = []
    for (const n of readdirSync('/proc')) {
      if (!/^\d+$/.test(n)) continue
      try {
        if (readFileSync(`/proc/${n}/cmdline`, 'utf8').replaceAll('\0', ' ') === want) out.push(Number(n))
      } catch {
        // 读的时候进程已经没了
      }
    }
    return out
  }
  /** 起一套再 -9 掉它的主进程,留下孤儿循环;回孤儿们的 pid。 */
  const orphanSet = async (): Promise<number[]> => {
    const main = Number(s.run('keys.sh', 'start').out.split(' ')[1])
    await until(() => runners().length >= 2)
    process.kill(main, 'SIGKILL')
    await until(() => !runners().includes(main))
    const left = runners()
    expect(left.length).toBeGreaterThan(0)
    return left
  }
  /** 被杀的循环留下的 dd 还阻塞在 open(FIFO) 上,会抢走下一个事件:开一下写端放它走。 */
  const releaseDd = async (): Promise<void> => {
    spawnSync('sh', ['-c', `: > "${fifo}"`], { timeout: 1000 })
    await new Promise((r) => setTimeout(r, 300))
  }

  it('stop 不靠 trap:登记之外的监听进程也杀掉', async () => {
    await orphanSet()
    expect(s.run('keys.sh', 'stop').out).toBe('stopped')
    await until(() => runners().length === 0)
  }, 20_000)

  it('start 前先清掉没登记的旧监听,之后只有新的那套', async () => {
    const old = await orphanSet()
    const b = Number(s.run('keys.sh', 'start').out.split(' ')[1])
    await until(() => old.every((p) => !runners().includes(p)))
    expect(runners()).toContain(b)
  }, 20_000)

  it('登记的不是自己这套(漏杀的旧循环):读到按键就退,不换向', async () => {
    s.seedSet()
    writeFileSync(join(s.state, 'orient_keys'), '30')
    const old = await orphanSet()
    rmSync(join(s.state, 'keys.pid')) // 相当于 stop 撤了登记、但没杀掉它们
    await press(30)
    await until(() => old.every((p) => !runners().includes(p)))
    expect(s.st('orientation')).toBeNull()
    expect(s.st('lastkey')).toBeNull()
    expect(s.eipsCalls()).toEqual([])
  }, 20_000)

  it('前台直接跑 run 也自己登记,按键照样生效', async () => {
    s.seedSet()
    writeFileSync(join(s.state, 'orient_keys'), '30')
    const c = spawn(join(s.dash, 'keys.sh'), ['run'], { stdio: 'ignore' })
    try {
      await until(() => s.st('keys.pid') === String(c.pid))
      await press(30)
      await until(() => s.st('orientation') === 'landscape_left')
    } finally {
      s.run('keys.sh', 'stop')
      await releaseDd()
    }
  }, 20_000)
})

describe('batt.sh(电池保护,充电开关是临时目录里的普通文件)', () => {
  /** 假的 sysfs:充电开关、插没插线、电量;crontab 里先只有 pull.sh 那行。 */
  function batt(o: { cs?: string; cap?: string; plugged?: boolean; cron?: boolean } = {}) {
    const s = sandbox()
    mkdirSync(join(s.root, 'udc'))
    mkdirSync(join(s.root, 'luigi'))
    writeFileSync(join(s.root, 'udc', 'charger_state'), `${o.cs ?? '100'}\n`)
    writeFileSync(join(s.root, 'udc', 'connected'), o.plugged === false ? '0\n' : '1\n')
    writeFileSync(join(s.root, 'luigi', 'battery_capacity'), `${o.cap ?? '85'}%\n`)
    writeFileSync(join(s.root, 'crontab'), `* * * * * /usr/sbin/tinyrot\n* * * * * ${s.dash}/pull.sh\n${o.cron ? `* * * * * ${s.dash}/batt.sh tick\n` : ''}`)
    const cs = (): string => readFileSync(join(s.root, 'udc', 'charger_state'), 'utf8').trim()
    const setCs = (v: string): void => writeFileSync(join(s.root, 'udc', 'charger_state'), `${v}\n`)
    const setCap = (v: number): void => writeFileSync(join(s.root, 'luigi', 'battery_capacity'), `${v}%\n`)
    const plug = (on: boolean): void => writeFileSync(join(s.root, 'udc', 'connected'), on ? '1\n' : '0\n')
    const log = (): string => (existsSync(join(s.state, 'dash.log')) ? readFileSync(join(s.state, 'dash.log'), 'utf8') : '')
    return { ...s, cs, setCs, setCap, plug, log }
  }

  it('没开保护:电量到 100 也不碰充电开关', () => {
    const b = batt({ cap: '100' })
    expect(b.run('batt.sh', 'tick').code).toBe(0)
    expect(b.cs()).toBe('100')
    expect(b.run('batt.sh', 'status').out).toBe('guard off charge on cap 100 hold - cron 0')
  })

  it('set on 40 80,电量 85:马上停充、记下停的时刻;cron 里没那行就跑 install.sh 装上(pull.sh 那行留着)', () => {
    const b = batt({ cap: '85' })
    const r = b.run('batt.sh', 'set', 'on', '40', '80')
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/^guard on 40 80 charge off cap 85 hold \d+ cron 1$/)
    expect(b.cs()).toBe('0')
    expect(b.st('batt')).toBe('on 40 80')
    expect(Number(b.st('batt_hold'))).toBeGreaterThan(1_700_000_000)
    const cron = readFileSync(join(b.root, 'crontab'), 'utf8')
    expect(cron).toContain(`${b.dash}/batt.sh tick`)
    expect(cron).toContain(`${b.dash}/pull.sh`)
    expect(cron).toContain('tinyrot')
    expect(b.log()).toContain('charge off at 85% (hi 80)')
  }, 20_000)

  it('cron 里已有那行:不跑 install.sh(不去 mntroot rw)', () => {
    const b = batt({ cron: true })
    b.run('batt.sh', 'set', 'on', '40', '80')
    expect(existsSync(join(b.root, 'mntroot.log'))).toBe(false)
  })

  it('电量在上下限之间、还在充:接着充到上限', () => {
    const b = batt({ cap: '79', cron: true })
    b.run('batt.sh', 'set', 'on', '40', '80')
    expect(b.cs()).toBe('100')
    b.setCap(80)
    b.run('batt.sh', 'tick')
    expect(b.cs()).toBe('0')
  })

  it('停充中:降到下限之前被谁打开了就再停;降到下限写 1 恢复充电,hold 撤掉', () => {
    const b = batt({ cap: '85', cron: true })
    b.run('batt.sh', 'set', 'on', '40', '80')
    b.setCap(60)
    b.setCs('100')
    b.run('batt.sh', 'tick')
    expect(b.cs()).toBe('0')
    expect(b.log()).toContain('charge off again at 60% (cs was 100)')
    b.setCap(41)
    b.run('batt.sh', 'tick')
    expect(b.cs()).toBe('0')
    b.setCap(40)
    b.run('batt.sh', 'tick')
    expect(b.cs()).toBe('1')
    expect(b.st('batt_hold')).toBeNull()
    // 再充上去的半路(41%~79%)不停
    b.setCap(70)
    b.run('batt.sh', 'tick')
    expect(b.cs()).toBe('1')
  })

  it('降到下限时已经在充(插拔过,驱动自己打开了):不再写(不把 100 写成 1),只撤 hold', () => {
    const b = batt({ cap: '85', cron: true })
    b.run('batt.sh', 'set', 'on', '40', '80')
    b.setCap(35)
    b.setCs('100')
    b.run('batt.sh', 'tick')
    expect(b.cs()).toBe('100')
    expect(b.st('batt_hold')).toBeNull()
  })

  it('拔了线:不写充电开关,hold 留着;插回来下一次 tick 接着管', () => {
    const b = batt({ cap: '90', plugged: false, cron: true })
    b.run('batt.sh', 'set', 'on', '40', '80')
    expect(b.cs()).toBe('100')
    expect(b.st('batt_hold')).toBeNull()
    b.plug(true)
    b.run('batt.sh', 'tick')
    expect(b.cs()).toBe('0')
    b.plug(false)
    b.setCap(30)
    b.run('batt.sh', 'tick')
    expect(b.cs()).toBe('0')
    expect(b.st('batt_hold')).not.toBeNull()
    b.plug(true)
    b.run('batt.sh', 'tick')
    expect(b.cs()).toBe('1')
  })

  it('set off:正停着充就马上恢复;不是自己停的(没有 hold)不碰', () => {
    const b = batt({ cap: '85', cron: true })
    b.run('batt.sh', 'set', 'on', '40', '80')
    expect(b.cs()).toBe('0')
    expect(b.run('batt.sh', 'set', 'off').out).toBe('guard off charge on cap 85 hold - cron 1')
    expect(b.cs()).toBe('1')
    const c = batt({ cs: '0', cap: '30', cron: true })
    c.run('batt.sh', 'set', 'on', '40', '80')
    c.run('batt.sh', 'set', 'off')
    expect(c.cs()).toBe('0')
  })

  it('恢复充电没写进去(读回来还是 0):hold 留着、记一笔,下一分钟再试', () => {
    const b = batt({ cap: '85', cron: true })
    b.run('batt.sh', 'set', 'on', '40', '80')
    b.setCap(40)
    chmodSync(join(b.root, 'udc', 'charger_state'), 0o444)
    b.run('batt.sh', 'tick')
    expect(b.cs()).toBe('0')
    expect(b.st('batt_hold')).not.toBeNull()
    expect(b.log()).toContain('charge on failed at 40%')
    chmodSync(join(b.root, 'udc', 'charger_state'), 0o644)
    b.run('batt.sh', 'tick')
    expect(b.cs()).toBe('1')
  })

  it('配置是手改的、下限低于 15%:低到 15% 也一定恢复充电', () => {
    const b = batt({ cap: '85', cron: true })
    b.run('batt.sh', 'set', 'on', '40', '80')
    writeFileSync(join(b.state, 'batt'), 'on 5 80\n')
    b.setCap(15)
    b.run('batt.sh', 'tick')
    expect(b.cs()).toBe('1')
  })

  it.each([
    [['on', '10', '80'], 2],
    [['on', '50', '52'], 2],
    [['on', '40', '101'], 2],
    [['on', 'x', '80'], 2],
    [['maybe'], 2]
  ])('set %j:拒绝,退出 %i,不改配置', (args, code) => {
    const b = batt({ cron: true })
    expect(b.run('batt.sh', 'set', ...args).code).toBe(code)
    expect(b.st('batt')).toBeNull()
    expect(b.cs()).toBe('100')
  })

  it('没有充电开关节点(不是 K3):set on 回 unsupported 退出 3,tick 什么都不做', () => {
    const b = batt()
    rmSync(join(b.root, 'udc'), { recursive: true })
    expect(b.run('batt.sh', 'set', 'on', '40', '80')).toEqual({ code: 3, out: 'unsupported' })
    expect(b.run('batt.sh', 'tick').code).toBe(0)
    expect(b.run('batt.sh', 'status').out).toBe('guard off charge none cap 85 hold - cron 0')
  })

  it('ensure:配置一样只 tick(不写日志);不一样才 set', () => {
    const b = batt({ cap: '70', cron: true })
    b.run('batt.sh', 'ensure', 'on', '40', '80')
    expect(b.st('batt')).toBe('on 40 80')
    const n = b.log().split('\n').filter((l) => l.includes('set on')).length
    b.setCap(80)
    b.run('batt.sh', 'ensure', 'on', '40', '80')
    expect(b.log().split('\n').filter((l) => l.includes('set on')).length).toBe(n)
    expect(b.cs()).toBe('0')
    b.run('batt.sh', 'ensure', 'on', '50', '80')
    expect(b.st('batt')).toBe('on 50 80')
    b.run('batt.sh', 'ensure', 'off')
    expect(b.st('batt')).toBe('off')
    expect(b.cs()).toBe('1')
  })

  it('status.sh:报电池保护四项;停充时 charging 是 false(powerd 的 isCharging 还是 1);整行合法 JSON', () => {
    const b = batt({ cap: '85', cron: true })
    expect(JSON.parse(b.run('status.sh').out)).toMatchObject({ batt_guard: 'off', charge_enabled: true, batt_hold: null, batt_cron: true, charging: true })
    b.run('batt.sh', 'set', 'on', '40', '80')
    const j = JSON.parse(b.run('status.sh').out) as Record<string, unknown>
    expect(j).toMatchObject({ batt_guard: 'on 40 80', charge_enabled: false, batt_cron: true, charging: false })
    expect(typeof j['batt_hold']).toBe('number')
  })

  it('status.sh:没有 batt.sh(旧脚本)= 四项都是 null', () => {
    const b = batt()
    rmSync(join(b.dash, 'batt.sh'))
    expect(JSON.parse(b.run('status.sh').out)).toMatchObject({ batt_guard: null, charge_enabled: null, batt_hold: null, batt_cron: null, charging: true })
  })

  it('端到端:插件照看(tend)带着电池保护 → 设备上设好、停充,读回来的状态对得上', async () => {
    const b = batt({ cap: '85', cron: true })
    const r = await tend({ ssh: b.ssh, batt: { on: true, lo: 40, hi: 80 } })
    expect(r.ok).toBe(true)
    expect(r.status).toMatchObject({ battGuard: { on: true, lo: 40, hi: 80 }, chargeEnabled: false, battCron: true, charging: false })
    expect(b.cs()).toBe('0')
    const off = await tend({ ssh: b.ssh, batt: { on: false, lo: 40, hi: 80 } })
    expect(off.status).toMatchObject({ battGuard: { on: false }, chargeEnabled: true, battHold: null })
    expect(b.cs()).toBe('1')
  })
})

describe('插件 → 设备,端到端(只有 ssh 是假的)', () => {
  const set = { portrait: png(0), landscape_left: png(17), landscape_right: png(34), landscape_left_edge: png(51), landscape_right_edge: png(68) }

  it('pushSet:一个 tar 过去,五张(三个方向 + 两张转到头的提示)都落进 state/set/,显示当前方向那张;inbox 不留东西', async () => {
    const s = sandbox()
    writeFileSync(join(s.state, 'orientation'), 'landscape_right')
    expect(await pushSet(set, { ssh: s.ssh })).toMatchObject({ kind: 'shown', md5: md5(set.landscape_right) })
    expect(s.screen()).toEqual(set.landscape_right)
    for (const [k, v] of Object.entries(set)) expect(readFileSync(join(s.state, 'set', `${k}.png`))).toEqual(v)
    expect(readdirSync(join(s.dash, 'inbox', 'set'))).toEqual([])
    expect((await pushSet(set, { ssh: s.ssh })).kind).toBe('unchanged')
    expect((await pushSet(set, { ssh: s.ssh, force: true })).kind).toBe('shown')
  })

  it('旧版插件只推三张:手上的提示图删掉(内容过时了),keys.sh 退回 msg.sh', async () => {
    const s = sandbox()
    await pushSet(set, { ssh: s.ssh })
    expect(existsSync(join(s.state, 'set', 'landscape_left_edge.png'))).toBe(true)
    const inbox = join(s.dash, 'inbox', 'set')
    mkdirSync(inbox, { recursive: true })
    for (const k of ['portrait', 'landscape_left', 'landscape_right'] as const) writeFileSync(join(inbox, `${k}.png`), set[k])
    expect(s.run('present.sh').out).toMatch(/^(shown|unchanged) /)
    expect(readdirSync(join(s.state, 'set')).sort()).toEqual(['landscape_left.png', 'landscape_right.png', 'portrait.png'])
  })

  it('上次推到一半断了(inbox 里留着半套旧图):这次先清掉,不会把旧的收进去', async () => {
    const s = sandbox()
    mkdirSync(join(s.dash, 'inbox', 'set'), { recursive: true })
    writeFileSync(join(s.dash, 'inbox', 'set', 'stale.png'), 'x')
    await pushSet(set, { ssh: s.ssh })
    expect(existsSync(join(s.dash, 'inbox', 'set', 'stale.png'))).toBe(false)
  })

  it('设备上是旧脚本(没有 present.sh):明说要 deploy', async () => {
    const s = sandbox()
    rmSync(join(s.dash, 'present.sh'))
    expect(await pushSet(set, { ssh: s.ssh })).toEqual({ kind: 'error', detail: OUTDATED })
    rmSync(join(s.dash, 'orient.sh'))
    expect(await setOrientation('landscape_left', { ssh: s.ssh })).toEqual({ ok: false, detail: OUTDATED })
  })

  it('setOrientation:推过以后换向立刻显示设备上那张;没推过 = noimage', async () => {
    const s = sandbox()
    expect(await setOrientation('landscape_left', { ssh: s.ssh })).toMatchObject({ ok: true, orientation: 'landscape_left', outcome: 'noimage' })
    await pushSet(set, { ssh: s.ssh })
    expect(s.screen()).toEqual(set.landscape_left)
    expect(await setOrientation('portrait', { ssh: s.ssh })).toMatchObject({ ok: true, orientation: 'portrait', outcome: 'shown' })
    expect(s.screen()).toEqual(set.portrait)
  })

  it('learnKey:真脚本 + FIFO 按一下', async () => {
    const s = sandbox()
    const fifo = join(s.input, 'event0')
    execFileSync('mkfifo', [fifo])
    const keys = keyWriter(fifo)
    try {
      const r = learnKey('cw', { ssh: s.ssh })
      const t0 = Date.now()
      while (!existsSync(join(s.state, 'learn'))) {
        if (Date.now() - t0 > 5000) throw new Error('learn 没开始')
        await new Promise((res) => setTimeout(res, 50))
      }
      await keys.send(inputEvent(104))
      expect(await r).toEqual({ ok: true, key: 104, detail: '顺时针键设成了键码 104' })
      expect(s.st('orient_keys')).toBe('104:cw')
    } finally {
      s.run('keys.sh', 'stop')
      keys.close()
      spawnSync('sh', ['-c', `: > "${fifo}"`], { timeout: 1000 })
    }
  }, 20_000)
})

describe('link.sh(断线换成离线页;网卡计数是临时目录里的普通文件)', () => {
  const away = (o: string): Buffer => readFileSync(join(SRC, 'away', `${o}.png`))
  const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
  const until = async (ok: () => boolean): Promise<void> => {
    for (let i = 0; i < 100 && !ok(); i++) await wait(50)
    expect(ok()).toBe(true)
  }
  const IMGS = { portrait: png(0), landscape_left: png(17), landscape_right: png(34), landscape_left_edge: png(51), landscape_right_edge: png(68) }
  function linked(o = 'landscape_right') {
    const s = sandbox()
    mkdirSync(join(s.root, 'usb0', 'statistics'), { recursive: true })
    // carrier 一直是 1:2026-12-25 真机上断了 96 分钟它都没变,不能靠它
    writeFileSync(join(s.root, 'usb0', 'carrier'), '1\n')
    for (const f of ['tx_packets', 'rx_packets']) writeFileSync(join(s.root, 'usb0', 'statistics', f), '100\n')
    const plug = (on: boolean): void => (on ? rmSync(join(s.root, 'cut'), { force: true }) : writeFileSync(join(s.root, 'cut'), ''))
    s.seedSet(true)
    writeFileSync(join(s.state, 'orientation'), o)
    s.run('show.sh', join(s.state, 'set', `${o}.png`))
    return { ...s, plug, status: () => JSON.parse(s.run('status.sh').out) as { link_guard: boolean | null; away: boolean } }
  }

  it.each(['portrait', 'landscape_left', 'landscape_right'])('线断开:换成当前方向(%s)的断开页,只刷一次;线回来自己不换', async (o) => {
    const s = linked(o)
    s.run('link.sh', 'ensure', 'on')
    await wait(1200)
    expect(s.eipsCalls()).toHaveLength(1)
    s.plug(false)
    await until(() => s.st('away') !== null && s.eipsCalls().length === 2)
    await wait(1200)
    expect(s.screen()).toEqual(away(o))
    s.plug(true)
    await wait(1200)
    expect(s.eipsCalls()).toHaveLength(2)
    expect(s.status()).toMatchObject({ link_guard: true, away: true })
  })

  it('断一下就回来(录到过 1 秒的):不换', async () => {
    const s = linked()
    // 放慢到 0.6 秒一看,好在两次之间把线接回来:断 0.7 秒最多漏两次,漏满三次要 1.2 秒,留 0.5 秒给机器卡顿
    const p = join(s.dash, 'link.sh')
    writeFileSync(p, readFileSync(p, 'utf8').replace('EVERY=0.2', 'EVERY=0.6'))
    s.run('link.sh', 'ensure', 'on')
    for (let i = 0; i < 3; i++) {
      s.plug(false)
      await wait(700)
      s.plug(true)
      await wait(900)
    }
    expect(s.eipsCalls()).toHaveLength(1)
    expect(s.st('away')).toBeNull()
  }, 15_000)

  it('线通着、ping 从来没人回(防火墙):不换', async () => {
    const s = linked()
    s.run('link.sh', 'ensure', 'on')
    await wait(2500)
    expect(s.st('away')).toBeNull()
    expect(Number(readFileSync(join(s.root, 'usb0', 'statistics', 'tx_packets'), 'utf8'))).toBeGreaterThan(102)
  })

  it('发不出去但还在收(刚插回来那几秒):不算断', async () => {
    const s = linked()
    s.run('link.sh', 'ensure', 'on')
    s.plug(false)
    for (let i = 1; i <= 25; i++) {
      writeFileSync(join(s.root, 'usb0', 'statistics', 'rx_packets'), `${100 + i}\n`)
      await wait(100)
    }
    expect(s.st('away')).toBeNull()
    await until(() => s.st('away') !== null)
  }, 15_000)

  it('断着的时候不攒 ping 进程;换成断开页以后就不再发', async () => {
    const s = linked()
    const calls = join(s.root, 'ping.log')
    writeFileSync(join(s.root, 'bin', 'ping'), `#!/bin/sh\necho $$ >> "${calls}"\nexec sleep 10\n`)
    s.run('link.sh', 'ensure', 'on')
    await until(() => s.st('away') !== null && s.eipsCalls().length === 2)
    await wait(600)
    const pids = readFileSync(calls, 'utf8').trim().split('\n').map(Number)
    for (const p of pids) expect(() => process.kill(p, 0)).toThrow()
    await wait(800)
    expect(readFileSync(calls, 'utf8').trim().split('\n')).toHaveLength(pids.length)
  })

  it('读不到计数(网卡没了)也算断', async () => {
    const s = linked()
    s.run('link.sh', 'ensure', 'on')
    // 改名而不是删:假 ping 可能正往里写,删到一半又多出一个文件就删不掉(rmSync 的重试不会重新列目录)
    renameSync(join(s.root, 'usb0'), join(s.root, 'usb0.gone'))
    await until(() => s.st('away') !== null)
  })

  it('屏上已经是锁屏页:断线不换', async () => {
    const s = linked()
    const r = await pushSet(IMGS, { ssh: s.ssh, locked: true })
    expect(r.kind).toBe('unchanged')
    const n = s.eipsCalls().length
    s.run('link.sh', 'ensure', 'on')
    s.plug(false)
    await wait(1500)
    expect(s.eipsCalls()).toHaveLength(n)
    // 再推平常的看板:锁屏页的记号撤掉,断着就换
    await pushSet({ ...IMGS, landscape_right: png(85) }, { ssh: s.ssh })
    await until(() => s.st('away') !== null)
  })

  it('锁屏页没显示成(设备正忙):不立记号', () => {
    const s = linked()
    mkdirSync(join(s.state, 'lock.show'))
    writeFileSync(join(s.state, 'lock.show', 't'), String(Math.floor(Date.now() / 1000)))
    spawnSync(join(s.dash, 'present.sh'), [], { env: { ...process.env, PRIVATE: '1' }, timeout: 20_000 })
    expect(s.st('private')).toBeNull()
  }, 25_000)

  it('普通模式:断线不碰屏;切回看板后还断着就换', async () => {
    const s = linked()
    s.normal(true)
    s.run('link.sh', 'ensure', 'on')
    s.plug(false)
    await wait(1500)
    expect(s.eipsCalls()).toHaveLength(1)
    s.normal(false)
    await until(() => s.st('away') !== null)
  })

  it('断开期间按转屏键、撤提示、重画:都还是断开页,翻不出收着的看板', async () => {
    const s = linked()
    s.run('link.sh', 'ensure', 'on')
    s.plug(false)
    await until(() => s.st('away') !== null && s.eipsCalls().length === 2)
    s.run('orient.sh', 'portrait')
    expect(s.screen()).toEqual(away('portrait'))
    s.run('orient.sh', 'landscape_left')
    expect(s.screen()).toEqual(away('landscape_left'))
    for (const f of ['landscape_left', 'landscape_left_edge']) {
      s.run('show.sh', '-f', join(s.state, 'set', `${f}.png`))
      expect(s.screen()).toEqual(away('landscape_left'))
    }
  })

  it('正在刷别的图(锁占着):放开以后再换', async () => {
    const s = linked()
    const lock = join(s.state, 'lock.show')
    mkdirSync(lock)
    writeFileSync(join(lock, 't'), String(Math.floor(Date.now() / 1000)))
    s.run('link.sh', 'ensure', 'on')
    s.plug(false)
    await wait(1500)
    expect(s.eipsCalls()).toHaveLength(1)
    rmSync(lock, { recursive: true })
    await until(() => s.eipsCalls().length === 2)
    expect(s.screen()).toEqual(away('landscape_right'))
  }, 25_000)

  it('ensure on 两次只有一个在跑;off 停掉,之后断线不换;重启留下的旧 pid 不当成在跑', async () => {
    const s = linked()
    expect(s.status().link_guard).toBe(false)
    writeFileSync(join(s.state, 'link.pid'), String(process.pid))
    expect(s.run('link.sh', 'status').out).toBe('stopped')
    s.run('link.sh', 'ensure', 'on')
    const a = s.run('link.sh', 'status').out
    expect(a).toMatch(/^running \d+$/)
    s.run('link.sh', 'ensure', 'on')
    expect(s.run('link.sh', 'status').out).toBe(a)
    s.run('link.sh', 'ensure', 'off')
    expect(s.run('link.sh', 'status').out).toBe('stopped')
    s.plug(false)
    await wait(600)
    expect(s.st('away')).toBeNull()
  })

  it('status.sh:没有 link.sh(旧脚本)= null', () => {
    const s = linked()
    rmSync(join(s.dash, 'link.sh'))
    expect(s.status()).toMatchObject({ link_guard: null, away: false })
  })

  it('刚换成离线页就插回来、马上推了看板:下一圈不会再跳成离线页', async () => {
    const s = linked()
    // 放慢到 1 秒一圈,好在换页之后、下一圈之前推完
    const p = join(s.dash, 'link.sh')
    writeFileSync(p, readFileSync(p, 'utf8').replace('EVERY=0.2', 'EVERY=1'))
    s.run('link.sh', 'ensure', 'on')
    s.plug(false)
    await until(() => s.st('away') !== null && s.eipsCalls().length === 2)
    s.plug(true)
    expect((await pushSet(IMGS, { ssh: s.ssh })).kind).toBe('shown')
    expect(s.st('away')).toBeNull()
    await wait(1500)
    expect({ away: s.st('away') !== null, eips: s.eipsCalls().length }).toEqual({ away: false, eips: 3 })
  }, 15_000)

  it('端到端:照看时开起来 → 断线换页 → 插回来读到 away → 推一次就换回看板', async () => {
    const s = linked()
    expect((await tend({ ssh: s.ssh, linkGuard: true })).status).toMatchObject({ linkGuard: true, away: false })
    s.plug(false)
    await until(() => s.st('away') !== null && s.eipsCalls().length === 2)
    s.plug(true)
    expect((await tend({ ssh: s.ssh, linkGuard: true })).status).toMatchObject({ linkGuard: true, away: true })
    expect((await pushSet(IMGS, { ssh: s.ssh })).kind).toBe('shown')
    expect(s.screen()).toEqual(IMGS.landscape_right)
    expect((await tend({ ssh: s.ssh, linkGuard: false })).status).toMatchObject({ linkGuard: false, away: false })
  })
})

describe('scene.sh(离线包:锁屏页 / 离线页由设备自己拼、每 5 分钟换一次)', () => {
  const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
  const until = async (ok: () => boolean): Promise<void> => {
    for (let i = 0; i < 100 && !ok(); i++) await wait(50)
    expect(ok()).toBe(true)
  }
  const dead = (o: string): Buffer => readFileSync(join(SRC, 'away', `${o}.png`))
  let pack: PackFiles
  beforeAll(async () => {
    // 2026-12-26 起两天
    pack = await samplePack()
  }, 60_000)

  function withPack(at = '20261226 09 07', o = 'portrait') {
    const s = sandbox()
    const clock = (v: string): void => writeFileSync(join(s.root, 'date'), `${v}\n`)
    clock(at)
    mkdirSync(join(s.root, 'usb0', 'statistics'), { recursive: true })
    writeFileSync(join(s.root, 'usb0', 'carrier'), '1\n')
    for (const f of ['tx_packets', 'rx_packets']) writeFileSync(join(s.root, 'usb0', 'statistics', f), '100\n')
    const plug = (on: boolean): void => (on ? rmSync(join(s.root, 'cut'), { force: true }) : writeFileSync(join(s.root, 'cut'), ''))
    const set = s.seedSet(true)
    writeFileSync(join(s.state, 'orientation'), o)
    s.run('show.sh', join(s.state, 'set', `${o}.png`))
    const send = (p: PackFiles = pack): { code: number; out: string } => {
      mkdirSync(join(s.dash, 'inbox', 'scene'), { recursive: true })
      for (const [k, v] of Object.entries(p)) writeFileSync(join(s.dash, 'inbox', 'scene', k), v)
      return s.run('scene.sh', 'install')
    }
    const scene = (): unknown => (JSON.parse(s.run('status.sh').out) as { scene: unknown }).scene
    return { ...s, clock, plug, set, send, scene }
  }
  const want = (id: string, o: Parameters<typeof composeScene>[2], hh: string, mm: string): Buffer => {
    const b = composeScene(pack, id, o, hh, mm)
    if (!b) throw new Error('包里没有')
    return b
  }
  const VER = (): string => pack['pack.md5'].toString().trim()

  it('装包:核对过才换上;坏的扔掉,手上那份留着;status 报版本', () => {
    const s = withPack()
    expect(s.scene()).toBe('')
    expect(s.send()).toEqual({ code: 0, out: `installed ${VER()}` })
    expect(s.scene()).toBe(VER())
    expect(existsSync(join(s.dash, 'inbox', 'scene'))).toBe(false)
    const bad = Buffer.from(pack['pack.bin'])
    bad[1000] ^= 1
    expect(s.send({ ...pack, 'pack.bin': bad })).toEqual({ code: 2, out: 'bad-pack' })
    expect(s.scene()).toBe(VER())
    expect(readdirSync(s.state).filter((f) => f.startsWith('scene'))).toEqual(['scene'])
    rmSync(join(s.dash, 'scene.sh'))
    expect(s.scene()).toBeNull()
  })

  it.each([
    ['portrait', '20261226 09 07', '20261226l', '09', '05'],
    ['landscape_left', '20261226 08 09', '20261226l', '08', '05'],
    ['landscape_right', '20261227 23 59', '20261227l', '23', '55'],
    ['portrait', '20270301 00 00', 'anyl', '00', '00']
  ] as const)('lock:%s %s → 拼出来的和 Mac 上拼的一个字节不差', (o, at, id, hh, mm) => {
    const s = withPack(at, o)
    s.send()
    const b = want(id, o, hh, mm)
    expect(s.run('scene.sh', 'lock')).toEqual({ code: 0, out: `shown ${md5(b)}` })
    expect(s.screen()).toEqual(b)
    expect(s.st('private')).toBe('scene')
    expect(s.run('scene.sh', 'lock')).toEqual({ code: 3, out: `unchanged ${md5(b)}` })
  })

  it('挂着锁屏页:到点换,跨零点换成第二天的;同一个 5 分钟里不刷;日志里不逐次记', async () => {
    const s = withPack('20261226 23 52')
    s.send()
    s.run('scene.sh', 'lock')
    const n = s.eipsCalls().length
    const lines = (s.st('dash.log') ?? '').split('\n').length
    s.run('link.sh', 'ensure', 'on')
    s.clock('20261226 23 54')
    await wait(2500)
    expect(s.eipsCalls()).toHaveLength(n)
    s.clock('20261226 23 55')
    await until(() => s.eipsCalls().length === n + 1)
    expect(s.screen()).toEqual(want('20261226l', 'portrait', '23', '55'))
    s.clock('20261227 00 01')
    await until(() => s.eipsCalls().length === n + 2)
    expect(s.screen()).toEqual(want('20261227l', 'portrait', '00', '00'))
    expect((s.st('dash.log') ?? '').split('\n')).toHaveLength(lines + 1)
  }, 20_000)

  it('锁着的时候拔线:留在锁屏页,钟点照走', async () => {
    const s = withPack()
    s.send()
    s.run('scene.sh', 'lock')
    s.run('link.sh', 'ensure', 'on')
    s.plug(false)
    await wait(1500)
    expect(s.st('away')).toBeNull()
    s.clock('20261226 09 10')
    await until(() => s.screen()?.equals(want('20261226l', 'portrait', '09', '10')) ?? false)
  })

  it('没锁就拔线:换成当天的离线页,接着自己走;插回来推一次就换回看板,不再自己换', async () => {
    const s = withPack('20261226 09 07', 'landscape_left')
    s.send()
    s.run('link.sh', 'ensure', 'on')
    s.plug(false)
    await until(() => s.screen()?.equals(want('20261226a', 'landscape_left', '09', '05')) ?? false)
    s.clock('20261226 14 30')
    await until(() => s.screen()?.equals(want('20261226a', 'landscape_left', '14', '30')) ?? false)
    s.plug(true)
    const imgs = { portrait: png(0), landscape_left: png(85), landscape_right: png(34), landscape_left_edge: png(51), landscape_right_edge: png(68) }
    expect((await pushSet(imgs, { ssh: s.ssh })).kind).toBe('shown')
    s.clock('20261226 15 00')
    await wait(1800)
    expect(s.screen()).toEqual(imgs.landscape_left)
  }, 20_000)

  it('挂着的时候按转屏键、撤提示、重画、切模式:都还是锁屏页,翻不出收着的看板', () => {
    const s = withPack()
    s.send()
    s.run('scene.sh', 'lock')
    expect(s.run('orient.sh', 'landscape_right').out).toBe('landscape_right shown')
    const b = want('20261226l', 'landscape_right', '09', '05')
    expect(s.screen()).toEqual(b)
    for (const f of ['landscape_right', 'landscape_right_edge']) s.run('show.sh', '-f', join(s.state, 'set', `${f}.png`))
    s.run('msg.sh', '--clear')
    s.run('mode.sh', 'dash')
    expect(s.screen()).toEqual(b)
    s.run('keys.sh', 'stop')
  })

  it('普通模式下不换钟点(人在看书)', async () => {
    const s = withPack()
    s.send()
    s.run('scene.sh', 'lock')
    s.normal(true)
    const n = s.eipsCalls().length
    s.run('link.sh', 'ensure', 'on')
    s.clock('20261226 10 00')
    await wait(1800)
    expect(s.eipsCalls()).toHaveLength(n)
  })

  it.each([
    ['没有包', () => undefined],
    ['包里少一段', (s: ReturnType<typeof withPack>) => writeFileSync(join(s.state, 'scene', 'pack.idx'), pack['pack.idx'].toString().replace(/^20261226([la]) p - .*\n(.*\n)/gm, '$2'))],
    ['pack.bin 只有半截', (s: ReturnType<typeof withPack>) => writeFileSync(join(s.state, 'scene', 'pack.bin'), pack['pack.bin'].subarray(0, 32 * 100))]
  ])('拼不出(%s):lock 回 noscene、屏上不动、记号还原;断线时退回固定的那张', async (name, spoil) => {
    const s = withPack()
    if (name !== '没有包') s.send()
    spoil(s)
    const before = s.screen()
    expect(s.run('scene.sh', 'lock')).toEqual({ code: 4, out: 'noscene' })
    expect(s.screen()).toEqual(before)
    expect(s.st('private')).toBeNull()
    s.run('link.sh', 'ensure', 'on')
    s.plug(false)
    await until(() => s.screen()?.equals(dead('portrait')) ?? false)
  }, 15_000)

  it('锁屏页挂着时包坏了:换成固定的那张,不露看板', () => {
    const s = withPack()
    s.send()
    s.run('scene.sh', 'lock')
    rmSync(join(s.state, 'scene'), { recursive: true })
    s.run('show.sh', '-f', join(s.state, 'set', 'portrait.png'))
    expect(s.screen()).toEqual(dead('portrait'))
  })

  it('eips 不认拼出来的图(不报错、屏没变):lock 回 noscene,以后不再拼,断线用固定的那张;换了新包再试', async () => {
    const s = withPack()
    s.send()
    writeFileSync(join(s.root, 'eips_picky'), '')
    expect(s.run('scene.sh', 'lock')).toEqual({ code: 4, out: 'noscene' })
    expect(s.st('private')).toBeNull()
    expect(s.scene()).toBe('bad')
    const n = s.eipsCalls().length
    expect(s.run('scene.sh', 'lock')).toEqual({ code: 4, out: 'noscene' })
    expect(s.eipsCalls()).toHaveLength(n)
    s.send()
    expect(s.scene()).toBe(VER())
    s.run('link.sh', 'ensure', 'on')
    s.plug(false)
    await until(() => s.screen()?.equals(dead('portrait')) ?? false)
    expect(s.scene()).toBe('bad')
  })

  it('正在刷别的图时锁屏:回 busy,放开以后 link.sh 补上', async () => {
    const s = withPack()
    s.send()
    s.run('link.sh', 'ensure', 'on')
    const lock = join(s.state, 'lock.show')
    mkdirSync(lock)
    writeFileSync(join(lock, 't'), String(Math.floor(Date.now() / 1000)))
    expect(s.run('scene.sh', 'lock')).toEqual({ code: 1, out: 'busy' })
    rmSync(lock, { recursive: true })
    await until(() => s.screen()?.equals(want('20261226l', 'portrait', '09', '05')) ?? false)
  })
})
