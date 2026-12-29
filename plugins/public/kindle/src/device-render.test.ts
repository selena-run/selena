// device.ts(ssh 那一侧)和 render.ts(渲染子进程的父进程那一侧)。两边都 spawn 真进程,
// 只是对面换成写在临时目录里的小脚本:假 ssh 照 show.sh 的口径回话,假渲染入口照 render-child 的协议回话。

import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { type BattGuard, CLOCK_TOLERANCE_S, ensureMacNet, kindleRun, kindleStamp, OUTDATED, lockScene, parseInstall, parseLearn, parseOrient, parsePush, parseStatus, parseTend, probe, pushPack, pushPng, setMode, tendCommand, ustar } from './device'
import { encodeGray8, KINDLE_H, KINDLE_W } from './png'
import { packInChild, renderInChild } from './render'
import { PACK_FILES, type PackFiles } from './render-wire'
import { SAMPLE_EMPTY } from './samples'

const dir = mkdtempSync(join(tmpdir(), 'kindle-dev-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function script(name: string, body: string): string {
  const p = join(dir, name)
  writeFileSync(p, body)
  chmodSync(p, 0o755)
  return p
}

describe('parsePush', () => {
  it.each([
    [0, 'shown abc123\n', '', { kind: 'shown', md5: 'abc123' }],
    [3, 'unchanged abc123', '', { kind: 'unchanged', md5: 'abc123' }],
    [2, 'invalid size w=1 h=2 (need 600x800)', '', { kind: 'invalid', detail: '设备说图不合规:size w=1 h=2 (need 600x800)' }],
    [1, 'busy', '', { kind: 'busy' }],
    [4, 'noscene', '', { kind: 'noscene' }],
    [1, 'error eips rc=3', '', { kind: 'error', detail: 'error eips rc=3' }],
    [255, '', 'ssh: connect to host 192.168.2.2 port 22: Operation timed out\n', { kind: 'unreachable', detail: '连不上 Kindle:ssh: connect to host 192.168.2.2 port 22: Operation timed out' }],
    [127, '', 'sh: /mnt/us/dash/present.sh: not found', { kind: 'error', detail: OUTDATED }]
  ] as const)('退出 %s / %j', (code, out, err, want) => {
    expect(parsePush(code, out, err)).toMatchObject(want)
  })

  it('退出码和那句话对不上(0 却没说 shown)按出错算', () => {
    expect(parsePush(0, '', '').kind).toBe('error')
  })
})

describe('kindleRun / pushPng(假 ssh)', () => {
  // 假 ssh:把参数和 stdin 存下来,照第一个环境变量决定怎么回
  const fakeSsh = script(
    'ssh',
    `#!/bin/sh
printf '%s\\n' "$@" > "${dir}/args"
cat > "${dir}/stdin"
env > "${dir}/env"
echo "shown d41d8cd9"
exit 0
`
  )

  it('选项照 kindle-ctl.sh,远端命令补 PATH,PNG 从 stdin 原样过去;子进程环境里没有 ELECTRON_RUN_AS_NODE', async () => {
    process.env.ELECTRON_RUN_AS_NODE = '1'
    try {
      const png = encodeGray8(new Uint8Array(KINDLE_W * KINDLE_H).fill(255), KINDLE_W, KINDLE_H)
      const r = await pushPng(png, { ssh: fakeSsh, force: true })
      expect(r).toMatchObject({ kind: 'shown', md5: 'd41d8cd9' })
      const args = readFileSync(join(dir, 'args'), 'utf8').trim().split('\n')
      expect(args).toContain('HostKeyAlgorithms=+ssh-rsa')
      expect(args).toContain('PubkeyAcceptedAlgorithms=+ssh-rsa')
      expect(args).toContain('BatchMode=yes')
      expect(args).toContain('root@192.168.2.2')
      expect(args.at(-1)).toBe('export PATH=$PATH:/usr/sbin:/sbin:/mnt/us/usbnet/bin; cat > /mnt/us/dash/inbox/push.png && /mnt/us/dash/show.sh -f /mnt/us/dash/inbox/push.png')
      expect(readFileSync(join(dir, 'stdin'))).toEqual(png)
      expect(readFileSync(join(dir, 'env'), 'utf8')).not.toMatch(/^ELECTRON_RUN_AS_NODE=/m)
    } finally {
      delete process.env.ELECTRON_RUN_AS_NODE
    }
  })

  it('不加 force 就不带 -f;给了 key 就带 -i', async () => {
    await pushPng(Buffer.from('x'), { ssh: fakeSsh, key: '/k/id_rsa' })
    const args = readFileSync(join(dir, 'args'), 'utf8').trim().split('\n')
    expect(args.at(-1)).toContain('show.sh /mnt/us/dash/inbox/push.png')
    expect(args.slice(args.indexOf('-i'), args.indexOf('-i') + 2)).toEqual(['-i', '/k/id_rsa'])
  })

  it('超时掐掉,不挂住', async () => {
    const slow = script('ssh-slow', '#!/bin/sh\nsleep 5\n')
    const r = await kindleRun('true', null, { ssh: slow, timeoutMs: 200 })
    expect(r.code).toBeNull()
    expect(r.stderr).toContain('没跑完')
  })

  it('ssh 起不来(路径不对)回错,不抛', async () => {
    const r = await pushPng(Buffer.from('x'), { ssh: join(dir, 'no-such-ssh') })
    expect(r.kind).toBe('error')
    expect(r.detail).toContain('起不来 ssh')
  })
})

const FILES = Object.fromEntries(PACK_FILES.map((k, i) => [k, Buffer.alloc(700 * (i + 1), 65 + i)])) as PackFiles

describe('离线包(假 ssh:真在 sh 里跑那条命令,设备目录换成临时目录)', () => {
  const dash = join(dir, 'pack-dash')
  mkdirSync(join(dash, 'inbox/scene'), { recursive: true })
  writeFileSync(join(dash, 'inbox/scene/old'), '上次没推完剩下的')
  script('pack-dash/scene.sh', `#!/bin/sh\ncase "$1" in install) echo "installed 0123456789abcdef0123456789abcdef";; lock) echo noscene; exit 4;; esac\n`)
  const ssh = script('ssh-pack', `#!/bin/sh\nfor a; do last="$a"; done\nexec sh -c "$(printf '%s' "$last" | sed 's#/mnt/us/dash#${dash}#g')"\n`)

  it('四个文件原样解到 inbox/scene/(上次剩的先清掉),回装上的版本', async () => {
    expect(await pushPack(FILES, { ssh })).toMatchObject({ ok: true, version: '0123456789abcdef0123456789abcdef' })
    expect(readdirSync(join(dash, 'inbox/scene')).sort()).toEqual([...PACK_FILES].sort())
    for (const k of PACK_FILES) expect(readFileSync(join(dash, 'inbox/scene', k)).equals(FILES[k]), k).toBe(true)
  })

  it('lockScene:设备说没有能用的包', async () => {
    expect((await lockScene({ ssh })).kind).toBe('noscene')
  })

  it.each([
    [2, 'bad-pack', '', '不完整'],
    [1, 'busy', '', '刷屏'],
    [127, '', 'sh: scene.sh: not found', OUTDATED],
    [255, '', 'ssh: timed out', '连不上 Kindle'],
    [1, '', 'tar: write error: No space left on device', 'No space left'],
    [0, '', '', 'ssh 退出 0']
  ])('没装上(退出 %s / %j):说清楚为什么', (code, out, err, want) => {
    const r = parseInstall(code, out, err)
    expect(r.ok).toBe(false)
    expect(r.detail).toContain(want)
  })
})

describe('probe', () => {
  it('端口开着 → true;关着 → false', async () => {
    const srv = createServer((s) => s.destroy())
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
    const port = (srv.address() as { port: number }).port
    expect(await probe({ host: '127.0.0.1', port })).toBe(true)
    await new Promise<void>((r) => srv.close(() => r()))
    expect(await probe({ host: '127.0.0.1', port, timeoutMs: 1000 })).toBe(false)
  })
})

describe('renderInChild(假入口)', () => {
  const good = encodeGray8(new Uint8Array(KINDLE_W * KINDLE_H).fill(255), KINDLE_W, KINDLE_H)
  const land = encodeGray8(new Uint8Array(KINDLE_W * KINDLE_H).fill(128), KINDLE_H, KINDLE_W)
  /** 子进程 stdout 的那份 JSON(render-wire 的 WireSet);patch 用来造坏的。 */
  const wire = (patch: Record<string, string | undefined> = {}): string =>
    JSON.stringify({ portrait: good.toString('base64'), landscape_left: good.toString('base64'), landscape_right: good.toString('base64'), landscape_left_edge: good.toString('base64'), landscape_right_edge: good.toString('base64'), landscape: land.toString('base64'), ...patch })
  writeFileSync(join(dir, 'good.json'), wire())

  it('环境变量带上 RUN_AS_NODE 和 SELENA_KINDLE_RENDER;stdin 是 { model, layout };收 stdout 的 PNG 和 stderr 末行摘要', async () => {
    const entry = script(
      'child-ok.cjs',
      `let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{
require('fs').writeFileSync(${JSON.stringify(join(dir, 'child-in.json'))}, JSON.stringify({ input: JSON.parse(s), env: [process.env.ELECTRON_RUN_AS_NODE, process.env.SELENA_KINDLE_RENDER] }))
process.stderr.write('noise\\n{"family":"F","ms":12}\\n')
process.stdout.write(require('fs').readFileSync(${JSON.stringify(join(dir, 'good.json'))}))
})`
    )
    const r = await renderInChild(SAMPLE_EMPTY, { entry, execPath: process.execPath })
    expect(r.set.device).toEqual({ portrait: good, landscape_left: good, landscape_right: good, landscape_left_edge: good, landscape_right_edge: good })
    expect(r.set.landscape).toEqual(land)
    expect(r.summary).toEqual({ family: 'F', ms: 12 })
    const seen = JSON.parse(readFileSync(join(dir, 'child-in.json'), 'utf8')) as { input: unknown; env: string[] }
    expect(seen.input).toEqual({ model: SAMPLE_EMPTY, layout: 'classic' })
    expect(seen.env).toEqual(['1', '1'])
    await renderInChild(SAMPLE_EMPTY, { entry, execPath: process.execPath }, 'timeline')
    expect((JSON.parse(readFileSync(join(dir, 'child-in.json'), 'utf8')) as { input: { layout: string } }).input.layout).toBe('timeline')
  })

  it('非 0 退出:用摘要里的 error', async () => {
    const entry = script('child-nofont.cjs', `process.stdin.resume().on('end',()=>{process.stderr.write('\\n{"error":"没找到能用的中文字体"}\\n');process.exit(2)})`)
    await expect(renderInChild(SAMPLE_EMPTY, { entry, execPath: process.execPath })).rejects.toThrow('没找到能用的中文字体')
  })

  it('半路崩了(没有摘要行):报那句 Error,不是栈尾巴', async () => {
    const entry = script('child-crash.cjs', `throw new TypeError('炸了')`)
    await expect(renderInChild(SAMPLE_EMPTY, { entry, execPath: process.execPath })).rejects.toThrow(/TypeError: 炸了/)
  })

  it.each([
    ['stdout 不是 JSON', 'not json', '读不懂'],
    ['少一张', wire({ landscape_right: undefined }), '没交回 landscape_right'],
    ['某张不是 PNG', wire({ landscape_left: Buffer.from('nope').toString('base64') }), '不合规(landscape_left)'],
    // 横版预览是 800×600:拿一张 600×800 冒充要拒
    ['横版预览尺寸不对', wire({ landscape: good.toString('base64') }), '横版']
  ])('交回的东西不对(%s):拒收', async (_n, out, want) => {
    writeFileSync(join(dir, 'bad.out'), out)
    const entry = script('child-bad.cjs', `process.stdin.resume().on('end',()=>process.stdout.write(require('fs').readFileSync(${JSON.stringify(join(dir, 'bad.out'))})))`)
    await expect(renderInChild(SAMPLE_EMPTY, { entry, execPath: process.execPath })).rejects.toThrow(want)
  })

  it('超时杀掉', async () => {
    const entry = script('child-hang.cjs', `setInterval(()=>{},1000)`)
    await expect(renderInChild(SAMPLE_EMPTY, { entry, execPath: process.execPath, timeoutMs: 300 })).rejects.toThrow('没画完')
  })
})

describe('packInChild(假入口)', () => {
  const input = { start: '2026-12-26', days: 2, forecast: [], fetched: '', expired: '' }
  const entryFor = (name: string, out: unknown): string =>
    script(name, `let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{require('fs').writeFileSync(${JSON.stringify(join(dir, 'pack-in.json'))},s);process.stdout.write(${JSON.stringify(JSON.stringify(out))})})`)

  it('stdin 是 { pack },四个文件收回来', async () => {
    const wire = Object.fromEntries(PACK_FILES.map((k) => [k, FILES[k].toString('base64')]))
    expect(await packInChild(input, { entry: entryFor('pack-ok.cjs', wire), execPath: process.execPath })).toEqual(FILES)
    expect(JSON.parse(readFileSync(join(dir, 'pack-in.json'), 'utf8'))).toEqual({ pack: input })
  })

  it('少一个文件:拒收', async () => {
    await expect(packInChild(input, { entry: entryFor('pack-short.cjs', { head: 'QQ==' }), execPath: process.execPath })).rejects.toThrow('没交回 pack.bin')
  })
})

describe('照看设备的那条命令(真在 sh 里跑,date / hwclock / pidof / 设备脚本换成假的)', () => {
  const STATUS_LINE = '{"time":"2026-12-21 10:00:00","epoch":1797818400,"battery":64,"charging":false,"mode":"dash","wifi":"PENDING","usbnet":true,"last_show":1797818000,"last_md5":"ab","pull_enabled":false,"last_pull_ok":null,"last_pull_err":null,"offline":false}'

  /** 造一套假设备:Kindle 的钟是 `kindleEpoch`,原生界面在不在跑由 `framework` 决定。回 sh 的输出和留下的痕迹。 */
  function runTend(o: { kindleEpoch: number; now: number; wantDash: boolean; framework: boolean; dateFails?: boolean; keysScript?: boolean; battScript?: boolean; batt?: BattGuard }) {
    const d = mkdtempSync(join(dir, 'dev-'))
    const bin = join(d, 'bin')
    mkdirSync(bin)
    mkdirSync(join(d, 'dash'))
    const w = (name: string, body: string): void => {
      writeFileSync(name, body)
      chmodSync(name, 0o755)
    }
    w(join(bin, 'date'), `#!/bin/sh\nif [ "$1" = "+%s" ]; then echo ${o.kindleEpoch}; else echo "$1" > ${d}/date-set; ${o.dateFails ? 'exit 1' : 'exit 0'}; fi\n`)
    w(join(bin, 'hwclock'), `#!/bin/sh\necho "$@" > ${d}/hwclock\n`)
    w(join(bin, 'pidof'), `#!/bin/sh\n${o.framework ? 'echo 123' : 'exit 1'}\n`)
    w(join(d, 'dash', 'mode.sh'), `#!/bin/sh\necho "$1" > ${d}/mode\necho "$1"\n`)
    w(join(d, 'dash', 'status.sh'), `#!/bin/sh\necho '${STATUS_LINE}'\n`)
    if (o.keysScript) w(join(d, 'dash', 'keys.sh'), `#!/bin/sh\necho "$1" > ${d}/keys\necho started 1\n`)
    // batt.sh ensure 的输出该被吞掉(status.sh 那行要是最后一行)
    if (o.battScript) w(join(d, 'dash', 'batt.sh'), `#!/bin/sh\necho "$@" > ${d}/batt\necho noise\n`)
    const cmd = tendCommand(o.now, o.wantDash, o.batt).split('/mnt/us/dash').join(join(d, 'dash'))
    const out = execFileSync('sh', ['-c', cmd], { env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8' })
    const read = (n: string): string | null => {
      try {
        return readFileSync(join(d, n), 'utf8').trim()
      } catch {
        return null
      }
    }
    return { out, r: parseTend(0, out, ''), dateSet: read('date-set'), hwclock: read('hwclock'), mode: read('mode'), keys: read('keys'), batt: read('batt') }
  }

  const NOW = new Date(2026, 11, 21, 10, 0, 0).getTime()
  const E = Math.floor(NOW / 1000)

  it('钟准(偏差在容差内):不校;原生界面没跑:不切;status 解析出来', () => {
    const t = runTend({ kindleEpoch: E + CLOCK_TOLERANCE_S, now: NOW, wantDash: true, framework: false })
    expect(t.dateSet).toBeNull()
    expect(t.hwclock).toBeNull()
    expect(t.mode).toBeNull()
    expect(t.r).toMatchObject({ ok: true, skewS: CLOCK_TOLERANCE_S, status: { battery: 64, charging: false, mode: 'dash', lastShow: 1797818000 } })
    expect(t.r.clockSet).toBeUndefined()
    expect(t.r.switchedToDash).toBeUndefined()
  })

  it.each([
    ['快了', 60],
    ['慢了', -(CLOCK_TOLERANCE_S + 1)]
  ])('钟%s:按本机本地时间 date MMDDhhmmYYYY.ss + hwclock -w', (_n, skew) => {
    const t = runTend({ kindleEpoch: E + skew, now: NOW, wantDash: false, framework: false })
    expect(t.dateSet).toBe('122110002026.00')
    expect(t.hwclock).toBe('-w')
    expect(t.r).toMatchObject({ ok: true, skewS: skew, clockSet: true })
  })

  it('date 失败:不写硬件时钟,也不算校过', () => {
    const t = runTend({ kindleEpoch: E + 100, now: NOW, wantDash: false, framework: false, dateFails: true })
    expect(t.hwclock).toBeNull()
    expect(t.r.clockSet).toBeUndefined()
    expect(t.r.ok).toBe(true)
  })

  it('原生界面在跑(普通模式)且要求看板:mode.sh dash;不要求就不切', () => {
    const a = runTend({ kindleEpoch: E, now: NOW, wantDash: true, framework: true })
    expect(a.mode).toBe('dash')
    expect(a.r.switchedToDash).toBe(true)
    const b = runTend({ kindleEpoch: E, now: NOW, wantDash: false, framework: true })
    expect(b.mode).toBeNull()
    expect(b.r.switchedToDash).toBeUndefined()
  })

  it('看板模式下拉起按键监听(P4),在 status.sh 之前;原生界面在跑 / 旧脚本没有 keys.sh:不碰', () => {
    const a = runTend({ kindleEpoch: E, now: NOW, wantDash: false, framework: false, keysScript: true })
    expect(a.keys).toBe('start')
    expect(a.out.trim().split('\n').at(-1)).toMatch(/^\{/)
    expect(a.r.ok).toBe(true)
    expect(runTend({ kindleEpoch: E, now: NOW, wantDash: false, framework: true, keysScript: true }).keys).toBeNull()
    expect(runTend({ kindleEpoch: E, now: NOW, wantDash: false, framework: false }).r.ok).toBe(true)
    const cmd = tendCommand(NOW, false)
    expect(cmd.indexOf('keys.sh start')).toBeLessThan(cmd.indexOf('status.sh'))
  })

  it('给了电池保护:status.sh 之前 batt.sh ensure(开 / 关);不给 / 范围不对 / 旧脚本没有 batt.sh:不碰', () => {
    const on = runTend({ kindleEpoch: E, now: NOW, wantDash: false, framework: false, battScript: true, batt: { on: true, lo: 40, hi: 80 } })
    expect(on.batt).toBe('ensure on 40 80')
    expect(on.out.trim().split('\n').at(-1)).toMatch(/^\{/)
    expect(on.out).not.toContain('noise')
    expect(runTend({ kindleEpoch: E, now: NOW, wantDash: false, framework: false, battScript: true, batt: { on: false, lo: 40, hi: 80 } }).batt).toBe('ensure off')
    expect(runTend({ kindleEpoch: E, now: NOW, wantDash: false, framework: false, battScript: true }).batt).toBeNull()
    expect(runTend({ kindleEpoch: E, now: NOW, wantDash: false, framework: false, battScript: true, batt: { on: true, lo: 10, hi: 80 } }).batt).toBeNull()
    expect(runTend({ kindleEpoch: E, now: NOW, wantDash: false, framework: false, batt: { on: true, lo: 40, hi: 80 } }).r.ok).toBe(true)
    const cmd = tendCommand(NOW, false, { on: true, lo: 40, hi: 80 })
    expect(cmd.indexOf('batt.sh ensure')).toBeLessThan(cmd.indexOf('status.sh'))
  })
})

describe('parseTend / parseStatus / kindleStamp', () => {
  it('ssh 连不上(255):带上 ssh 的那句', () => {
    expect(parseTend(255, '', 'ssh: connect to host 192.168.2.2 port 22: Host is down\n')).toEqual({ ok: false, detail: '连不上 Kindle:ssh: connect to host 192.168.2.2 port 22: Host is down' })
  })

  it('status.sh 不在(没部署):不算 ok,报那句', () => {
    expect(parseTend(127, 'clock 0 kept\n', 'sh: /mnt/us/dash/status.sh: not found')).toMatchObject({ ok: false, skewS: 0, detail: 'sh: /mnt/us/dash/status.sh: not found' })
  })

  it('status 缺字段 / 不是 JSON', () => {
    expect(parseStatus('nope')).toBeNull()
    expect(parseStatus('{"battery":3}')).toBeNull()
    expect(parseStatus('{"epoch":1,"battery":null,"mode":"normal"}')).toMatchObject({ battery: null, mode: 'normal', charging: false, lastShow: null })
  })

  it('P4 的三项:旧脚本不报 = 竖放 / keys null / 没有方向键;认不出的方向按竖放', () => {
    expect(parseStatus('{"epoch":1}')).toMatchObject({ orientation: 'portrait', keys: null, orientKeys: [] })
    expect(parseStatus('{"epoch":1,"orientation":"landscape_right","keys":true,"orient_keys":"30 104"}')).toMatchObject({ orientation: 'landscape_right', keys: true, orientKeys: [30, 104] })
    expect(parseStatus('{"epoch":1,"orientation":"upside","keys":false,"orient_keys":null}')).toMatchObject({ orientation: 'portrait', keys: false, orientKeys: [] })
  })

  it('离线包:版本 / 空 / bad 原样;旧脚本不报 = null', () => {
    for (const s of ['0123456789abcdef0123456789abcdef', '', 'bad']) expect(parseStatus(JSON.stringify({ time: 't', epoch: 1, scene: s }))?.scene).toBe(s)
    expect(parseStatus(JSON.stringify({ time: 't', epoch: 1 }))?.scene).toBeNull()
  })

  it('电池保护四项:旧脚本不报 = null;"on 40 80" / "off" 拆出来,认不出的 = null', () => {
    expect(parseStatus('{"epoch":1}')).toMatchObject({ battGuard: null, chargeEnabled: null, battHold: null, battCron: null })
    expect(parseStatus('{"epoch":1,"batt_guard":"on 40 80","charge_enabled":false,"batt_hold":1797818000,"batt_cron":true}')).toMatchObject({
      battGuard: { on: true, lo: 40, hi: 80 },
      chargeEnabled: false,
      battHold: 1797818000,
      battCron: true
    })
    expect(parseStatus('{"epoch":1,"batt_guard":"off","charge_enabled":true,"batt_hold":null,"batt_cron":false}')).toMatchObject({ battGuard: { on: false }, chargeEnabled: true, battHold: null, battCron: false })
    expect(parseStatus('{"epoch":1,"batt_guard":"on x","charge_enabled":null}')).toMatchObject({ battGuard: null, chargeEnabled: null })
  })

  it('orient_keys 拆成三类:光键码 = 来回切,「:cw」「:ccw」= 带方向;认不出的丢掉', () => {
    expect(parseStatus('{"epoch":1,"orient_keys":"191:cw 104:ccw 30 x:cw 5:up"}')).toMatchObject({ orientKeys: [30], cwKeys: [191], ccwKeys: [104] })
    expect(parseStatus('{"epoch":1}')).toMatchObject({ orientKeys: [], cwKeys: [], ccwKeys: [] })
  })

  it('parseOrient', () => {
    expect(parseOrient(0, 'landscape_left shown\n', '')).toMatchObject({ ok: true, orientation: 'landscape_left', outcome: 'shown' })
    expect(parseOrient(0, 'portrait saved', '')).toMatchObject({ ok: true, outcome: 'saved', detail: expect.stringContaining('切回看板模式时') })
    expect(parseOrient(0, 'landscape_right noimage', '')).toMatchObject({ ok: true, outcome: 'noimage' })
    expect(parseOrient(2, 'usage: orient.sh …', '')).toMatchObject({ ok: false })
    expect(parseOrient(1, 'landscape_left error eips rc=1', '')).toMatchObject({ ok: false, orientation: 'landscape_left' })
    expect(parseOrient(127, '', 'sh: /mnt/us/dash/orient.sh: not found')).toEqual({ ok: false, detail: OUTDATED })
    expect(parseOrient(255, '', 'Host is down')).toEqual({ ok: false, detail: '连不上 Kindle:Host is down' })
  })

  it('parseLearn', () => {
    expect(parseLearn(0, 'learned 104\n', '')).toEqual({ ok: true, key: 104, detail: '方向键设成了键码 104' })
    expect(parseLearn(0, 'learned 191 cw\n', '', 'cw')).toEqual({ ok: true, key: 191, detail: '顺时针键设成了键码 191' })
    expect(parseLearn(0, 'learned 104 ccw', '', 'ccw')).toEqual({ ok: true, key: 104, detail: '逆时针键设成了键码 104' })
    // 旧脚本不认方向参数:回的那行不带方向 = 被记成了来回切键,明说要 deploy
    expect(parseLearn(0, 'learned 191', '', 'cw')).toMatchObject({ ok: false, detail: expect.stringContaining('kindle-ctl.sh deploy') })
    expect(parseLearn(0, 'timeout', '')).toMatchObject({ ok: false, detail: expect.stringContaining('没读到按键') })
    expect(parseLearn(0, 'not-dash', '')).toMatchObject({ ok: false, detail: expect.stringContaining('普通模式') })
    expect(parseLearn(127, '', 'not found')).toEqual({ ok: false, detail: OUTDATED })
    expect(parseLearn(null, '', '50 秒没跑完,已掐掉')).toMatchObject({ ok: false, detail: '50 秒没跑完,已掐掉' })
  })

  it('kindleStamp 补零', () => {
    expect(kindleStamp(new Date(2027, 0, 5, 7, 8, 9).getTime())).toBe('010507082027.09')
  })
})

describe('ustar', () => {
  it('系统 tar 认得:名字、大小、内容都对;非 512 整数倍的补齐', () => {
    const a = Buffer.from('a'.repeat(700))
    const b = Buffer.alloc(512, 7)
    const t = ustar([{ name: 'portrait.png', data: a }, { name: 'x.png', data: b }], 1797818400)
    expect(t.length % 512).toBe(0)
    expect(t.length).toBe(512 + 1024 + 512 + 512 + 1024)
    const p = join(dir, 'u.tar')
    writeFileSync(p, t)
    const list = execFileSync('tar', ['-tvf', p], { encoding: 'utf8' })
    expect(list).toMatch(/portrait\.png/)
    expect(list).toMatch(/\s700\s/)
    const out = mkdtempSync(join(dir, 'untar-'))
    execFileSync('tar', ['-xf', p, '-C', out])
    expect(readFileSync(join(out, 'portrait.png'))).toEqual(a)
    expect(readFileSync(join(out, 'x.png'))).toEqual(b)
    // 是 ustar,不是 GNU / pax
    expect(t.subarray(257, 263).toString('latin1')).toBe('ustar\0')
  })

  it('名字超过 100 字节:拒', () => {
    expect(() => ustar([{ name: 'x'.repeat(101), data: Buffer.alloc(1) }])).toThrow('太长')
  })
})

describe('setMode(假 ssh)', () => {
  it('回的模式对得上才算成', async () => {
    const ok = script('ssh-mode', `#!/bin/sh\nfor a; do last="$a"; done\ncase "$last" in *"mode.sh dash") echo dash;; *) echo usage; exit 2;; esac\n`)
    expect(await setMode('dash', { ssh: ok })).toEqual({ ok: true, detail: '已切到看板模式' })
    expect((await setMode('normal', { ssh: ok })).ok).toBe(false)
  })
})

describe('ensureMacNet(假 networksetup)', () => {
  type Call = { file: string; args: string[] }
  function fake(o: { list?: string; ip?: string; setFails?: boolean }) {
    const calls: Call[] = []
    const exec = async (file: string, args: string[]) => {
      calls.push({ file, args })
      if (args[0] === '-listallnetworkservices') return { code: 0, stdout: o.list ?? 'An asterisk (*) denotes that a network service is disabled.\nWi-Fi\nRNDIS/Ethernet Gadget\n', stderr: '' }
      if (args[0] === '-getinfo') return { code: 0, stdout: `Manual Configuration\nIP address: ${o.ip ?? ''}\nSubnet mask: 255.255.255.0\n`, stderr: '' }
      if (args[0] === '-setmanual') return o.setFails ? { code: 4, stdout: '', stderr: '** Error: permission denied' } : { code: 0, stdout: '', stderr: '' }
      return { code: 1, stdout: '', stderr: '?' }
    }
    return { calls, exec }
  }

  it('不是 macOS:什么都不碰', async () => {
    const f = fake({})
    expect(await ensureMacNet({ platform: 'linux', exec: f.exec })).toMatchObject({ kind: 'skipped' })
    expect(f.calls).toEqual([])
  })

  it('地址已对:不改', async () => {
    const f = fake({ ip: '192.168.2.1' })
    expect((await ensureMacNet({ platform: 'darwin', exec: f.exec })).kind).toBe('ok')
    expect(f.calls.map((c) => c.args[0])).toEqual(['-listallnetworkservices', '-getinfo'])
  })

  it('地址不对:setmanual 192.168.2.1 255.255.255.0(按服务名,不按 en9)', async () => {
    const f = fake({ ip: '169.254.3.3' })
    expect((await ensureMacNet({ platform: 'darwin', exec: f.exec })).kind).toBe('set')
    expect(f.calls.at(-1)).toEqual({ file: '/usr/sbin/networksetup', args: ['-setmanual', 'RNDIS/Ethernet Gadget', '192.168.2.1', '255.255.255.0'] })
  })

  it('服务停用(前面带 *)也认得;没有这个服务 = Kindle 没插,不去设', async () => {
    const a = fake({ list: 'Wi-Fi\n*RNDIS/Ethernet Gadget\n', ip: '192.168.2.1' })
    expect((await ensureMacNet({ platform: 'darwin', exec: a.exec })).kind).toBe('ok')
    const b = fake({ list: 'Wi-Fi\nThunderbolt Bridge\n' })
    expect((await ensureMacNet({ platform: 'darwin', exec: b.exec })).kind).toBe('no-service')
    expect(b.calls).toHaveLength(1)
  })

  it('设置失败:报 networksetup 的原话', async () => {
    const f = fake({ setFails: true })
    expect(await ensureMacNet({ platform: 'darwin', exec: f.exec })).toEqual({ kind: 'failed', detail: '设网卡地址失败:** Error: permission denied' })
  })
})
