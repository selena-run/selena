// 节点侧的 `usage.scanCursor`:这台机器上 Cursor 的用量摘要,读的是 Selena 自己记的会话记录。

import { join } from 'node:path'
import { listCursorLogs } from '../../cursor-logs'
import { scanCursorLog } from '../../usage-scan'
import { nodeCursorDir } from './node-cursor-sdk'
import { machineUsageScanner } from './usage-scan-by-machine'

export const usageScanCursor = machineUsageScanner({
  op: 'usage.scanCursor',
  list: () => listCursorLogs(join(nodeCursorDir(), 'store')),
  scan: scanCursorLog
})
