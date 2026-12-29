// 在提交上按 SPC / DEL / RET:旁边开一个窗口看那条提交,不离开历史(magit-diff-show-or-scroll-up)。
//
// 跑法:npm run e2e:magitrev

import { writeFileSync } from 'fs'
import { join } from 'path'
import { group, report, ok, eq } from './harness.mjs'
import { driver, launch, magitRepo, openByMouse } from './magit-page.mjs'

group('magit 看提交(SPC / RET)')

const R = magitRepo()
// 一条够长的提交,翻得动屏。
R.git('stash', '-q')
writeFileSync(join(R.dir, 'long.txt'), Array.from({ length: 400 }, (_, i) => `long ${i}\n`).join(''))
R.git('add', 'long.txt')
R.git('commit', '-qm', 'Long commit', '-m', 'Long body.')

const M = await launch(R), { page } = M
await openByMouse(page)
const { keys, wait, goto, snap, step } = driver(page)
const other = (s) => s.panes.find((p) => !p.on)

await keys('l l')
await wait((s) => /^magit-log/.test(s.on.title), '历史打开')

await step('R1', 'SPC:另开一个窗口显示那条提交,焦点和光标留在历史里', async () => {
  await goto('Long commit')
  await keys('SPC')
  const s = await wait((x) => other(x)?.rows.includes('+long 0'), '提交打开')
  ok(/^magit-revision/.test(other(s).title), other(s).title)
  ok(other(s).rows.some((r) => r.includes('Long body.')), '说明在')
  ok(/^magit-log/.test(s.on.title) && s.on.cur.includes('Long commit'), '还停在历史里')
})

await step('R2', '同一条上再按 SPC 往下翻,DEL 往回翻', async () => {
  await keys('SPC')
  const down = other(await wait((x) => other(x).top > 0, '往下翻了')).top
  await keys('DEL')
  await wait((x) => other(x).top < down, '往回翻了')
})

await step('R3', '挪到另一条再按 SPC:换成那一条,从头显示', async () => {
  await goto('Second commit')
  await keys('SPC')
  const s = await wait((x) => other(x)?.rows.some((r) => r.includes('Body text here.')), '换过去')
  eq(other(s).top, 0, '滚动位置')
})

await step('R4', 'RET 进到那个窗口里;q 回到历史,第二次 q 回到状态页', async () => {
  await keys('RET')
  await wait((x) => /^magit-revision/.test(x.on.title), '光标过去了')
  await keys('q')
  ok(/^magit-log/.test((await snap()).on.title), '回到历史')
  await keys('q')
  await wait((x) => /^magit:/.test(x.on.title), '回到状态页')
})

ok(M.cspErrors.length === 0, `CSP 违规:${M.cspErrors.join(' | ')}`)
await M.app.close()
process.exit(report() ? 0 : 1)
