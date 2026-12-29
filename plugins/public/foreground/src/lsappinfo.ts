// 问 macOS「此刻前台是哪个 App」—— 用系统自带的 /usr/bin/lsappinfo,不要任何授权。
//
// 0.1.3 之前在核心的 activity-sampler.ts 里,前台采样拆成插件时搬过来。

import { execFile } from 'child_process'

const LSAPPINFO = '/usr/bin/lsappinfo'
/** lsappinfo 正常几毫秒;卡住就算这一跳没采到。 */
const RUN_TIMEOUT_MS = 3_000

/**
 * 解析 `lsappinfo info -only name -only bundleid <ASN>` 的输出。实测(2026-10-27,macOS)长这样:
 *
 *     "Selena" ASN:0x0-0x30d20cf: (in front)
 *         bundleID="com.selena.app"
 *
 * 名字取第一行开头引号里的那段,bundle id 取 `bundleID="…"`。哪样取不到就是空串。
 */
export function parseLsappinfo(out: string): { name: string; bundleId: string } {
  const name = /^\s*"([^"]*)"\s+ASN:/m.exec(out)?.[1] ?? ''
  const bundleId = /bundleID="([^"]*)"/.exec(out)?.[1] ?? ''
  return { name, bundleId }
}

/** 从 `lsappinfo front` 的输出里抠 ASN(`ASN:0x0-0x30d20cf:`)。 */
export function parseFrontAsn(out: string): string | null {
  return /ASN:0x[0-9a-fA-F]+-0x[0-9a-fA-F]+:?/.exec(out)?.[0] ?? null
}

function run(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(LSAPPINFO, args, { timeout: RUN_TIMEOUT_MS }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))))
  })
}

/** 前台 App 的名字 + bundle id;取不到回 null。lsappinfo 失败照常抛,由调用方兜。 */
export async function frontApp(): Promise<{ name: string; bundleId: string } | null> {
  const asn = parseFrontAsn(await run(['front']))
  if (!asn) return null
  // ⚠️ `-only name` 不能省:只要 bundleid 的话第一行名字那格是 `[ NULL ]`(实测)。
  const info = parseLsappinfo(await run(['info', '-only', 'name', '-only', 'bundleid', asn]))
  return info.name || info.bundleId ? info : null
}
