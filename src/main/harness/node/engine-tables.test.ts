// 接下一种引擎(Cursor)时,节点这边要登记的几张表 —— 清单在 headless-driver.ts 文件头。
// 漏了哪张都不报错:能力按 Claude Code 的来,或者界面上说「节点不认识它」。`remote` 一翻开这里就会红。
import { describe, expect, it } from 'vitest'
import { remoteRuntimes } from '../../../shared/engines'
import { CODEX_CAPS } from '../codex/codex-driver'
import { CURSOR_CAPS } from '../cursor/cursor-driver'
import { COLIMA_NODE_CAPS, nodeCaps } from './colima-manifest'
import { engineAccount } from './engine-account'
import { engineStatus } from './engine-cli'

/** Cursor 的节点侧已经接完,只是等真账号测过才翻 `remote`:先一起查着。 */
const external = [...new Set([...remoteRuntimes().filter((r) => r !== 'claude-code'), 'cursor' as const])]

describe('节点上的每种外部引擎都登记全了', () => {
  it('至少有一种,不然下面几条什么都没查', () => {
    expect(external.length).toBeGreaterThan(0)
  })

  it.each(external)('★ %s:能力、命令行、额度各有自己的一份', async (r) => {
    expect(nodeCaps(r), '能力矩阵').not.toBe(COLIMA_NODE_CAPS)
    expect(await engineStatus(r), '怎么找、怎么装、怎么登录').not.toBeNull()
    expect(engineAccount(r), '额度和模型单子').not.toBeNull()
  })

  it.each([
    ['codex', CODEX_CAPS],
    ['cursor', CURSOR_CAPS]
  ] as const)('★ %s:侧问、单独停子代理给不给,和本机那份一样(是引擎的事,和在哪跑无关)', (r, local) => {
    const pick = ({ sideQuestion, stopTask }: typeof local): object => ({ sideQuestion, stopTask })
    expect(pick(nodeCaps(r))).toEqual(pick(local))
  })
})
