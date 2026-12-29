// 执行节点自己的常驻目录(装进来的引擎、回退点表、hook 脚本)。NODE ONLY(零 electron)。
//
// 放家目录、不放 tmpdir:引擎一装几十 MB,回退点要跨节点重启还在。也不放沙箱根(cwdRoot)里:那是 agent 能写的地方,
// hook 脚本被它改掉就等于审批被它改掉。`SELENA_NODE_STATE_DIR` 给临时节点 / 单测用,免得和线上那台混在一起。

import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export function nodeStateDir(): string {
  const dir = process.env['SELENA_NODE_STATE_DIR'] || join(homedir(), '.selena-node')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}
