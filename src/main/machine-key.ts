// 「这条引擎记录在哪台机器上」—— 手上只有 harness id 的地方(项目表、端口转发、语言服务、用量账)用它比机器。
//
// 一台 VM 上可以有好几条引擎记录(Claude Code 一条、Codex 一条),它们共用同一块盘、同一条隧道,
// 所以比机器不能拿 id 比。判据本身在 shared/harness.ts 的 vmKeyOf;这里只多做一步按 id 查表。
import { harnessRecord } from './harness-store'
import { vmKeyOf } from '../shared/harness'

/**
 * 机器键:本机(以及查不到的记录 —— 全 app 都把它当本机)回 null;远程回 VM 的键。
 * 远程记录却没有 transport 是坏数据,这时退回它自己的 id:宁可认成一台单独的机器,也别和本机混在一起。
 */
export function machineKeyOf(harnessId: string | null | undefined): string | null {
  if (!harnessId) return null
  const rec = harnessRecord(harnessId)
  return vmKeyOf(rec) ?? (rec?.location === 'remote' ? harnessId : null)
}
