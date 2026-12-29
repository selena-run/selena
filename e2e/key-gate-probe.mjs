// 发真键那几支共用的闸,单独验一遍:前台不是被测的应用,一记都发不出去;停下之后也不再发;
// 输入法和剪贴板还得回去。
//
// **在 Mac 上第一个跑它。** 它一共只试着按三记 F16(没有应用拿它做事),而别的几支要按 ⌥⌘W、⌘Q ——
// 这道闸要是不灵,那几记就落进他正在用的窗口里了。闸怎么判断的在 realkeys.test.mjs 里有单测,
// 单测换掉了 osascript,这支补的就是真的那一段。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/key-gate-probe.mjs

process.env.SELENA_E2E_FOREGROUND = '1'

import { launchApp, check, eq, group, has, macOnly, report, skip, sleep } from './harness.mjs'
import { ABC, frontFinder, openStage, readClipboard, REHEARSE, writeClipboard } from './realkeys.mjs'
import { defaultSeed } from './seeds.mjs'

if (!REHEARSE) macOnly('验的是发真键之前那道看前台的闸,靠 osascript / System Events —— Linux 上没有这层')

group('发真键前的闸:前台不是被测的应用就不发')

const stage = await openStage({ seconds: 25, cap: 90, report })
const before = REHEARSE ? null : { source: stage.source.current(), clipboard: readClipboard() }
const M = await launchApp({ seed: defaultSeed() })
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

let told = ''
const kb = await stage.keyboard(M, { stop: async (why) => void (told = why) })
/** 按一记,回它抛的那句话;没抛就是空串。 */
const tried = () => kb.press('f16').then(() => '', (e) => e.message)
const arrived = async () => (await kb.arrived()).map((k) => k.code)

await check('G1', '对照组:被测的应用在前台,这一记到得了', async () => {
  await kb.press('f16', { sure: true })
  eq(await arrived(), ['F16'], '主进程收到的')
  eq(told, '', '没有喊停')
})

const MAC_ONLY = [
  [
    'G2',
    '★ 访达在前台:不发,并且说得出是谁在前台',
    async () => {
      const name = frontFinder()
      await sleep(600)
      has(await tried(), '不是被测的应用', '该拒绝')
      has(told, `前台是「${name}」`, '喊停时说的')
      await sleep(400)
      eq(await arrived(), [], '被测的应用也没收到')
    }
  ],
  [
    'G3',
    '★ 停下之后哪怕前台又回来了,也不再发',
    async () => {
      await kb.seize()
      has(await tried(), '已经停下了', '该继续拒绝')
      await sleep(400)
      eq(await arrived(), [], '主进程收到的')
    }
  ],
  [
    'G4',
    '★ 输入法和剪贴板改过之后还得回去',
    async () => {
      stage.source.select(ABC)
      writeClipboard('验闸时临时放的字')
      eq([stage.source.current(), readClipboard()], [ABC, '验闸时临时放的字'], '前提:真的改动了')
      stage.restore()
      eq({ source: stage.source.current(), clipboard: readClipboard() === before.clipboard }, { source: before.source, clipboard: true }, '还原之后')
    }
  ]
]
for (const [id, name, fn] of MAC_ONLY) {
  if (REHEARSE) skip(id, name, '排练没有前台应用、系统输入源和系统剪贴板')
  else await check(id, name, fn)
}

await stage.close()
process.exit(report() ? 0 : 1)
