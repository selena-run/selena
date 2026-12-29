// 节点侧的 `usage.scanCodex`:这台机器上 Codex 的用量摘要。Codex 的日志按日期放、不分项目,所以按整台机器问一次。

import { codexHomeDir, listCodexRollouts } from '../../codex-rollouts'
import { scanCodexRollout } from '../../usage-scan'
import { engineEnv } from './engine-env'
import { machineUsageScanner } from './usage-scan-by-machine'

export const usageScanCodex = machineUsageScanner({
  op: 'usage.scanCodex',
  list: () => listCodexRollouts(codexHomeDir(engineEnv())),
  scan: scanCodexRollout
})
