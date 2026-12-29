#!/usr/bin/env node
// 把录下来的 codex app-server 会话(.jsonl,每行 {dir,m} 或 {dir:'stderr',...})压小再进仓库:
// 同一条目上连着的 *delta 通知并成一条(delta 字段拼接),其余行原样保留。
// 翻译层对 delta 只做拼接,合并前后的事件序列除 delta 条数外一致——碎片化本身不是要钉的东西。
// 用法:node scripts/compact-codex-fixture.mjs <in.jsonl> <out.jsonl>
import { readFileSync, writeFileSync } from 'node:fs'

export function compactLines(lines) {
  const out = []
  for (const line of lines) {
    const x = JSON.parse(line)
    const m = x.m
    const isDelta = x.dir === 'in' && m && m.id === undefined && typeof m.method === 'string' &&
      /delta$/i.test(m.method) && m.params && typeof m.params.delta === 'string'
    const prev = out[out.length - 1]
    if (isDelta && prev && prev.dir === 'in' && prev.m.method === m.method &&
        prev.m.params.itemId === m.params.itemId && prev.m.params.turnId === m.params.turnId &&
        (prev.m.params.summaryIndex ?? null) === (m.params.summaryIndex ?? null) &&
        (prev.m.params.contentIndex ?? null) === (m.params.contentIndex ?? null)) {
      prev.m.params.delta += m.params.delta
      continue
    }
    out.push(x)
  }
  return out.map((x) => JSON.stringify(x))
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const [, , src, dst] = process.argv
  if (!src || !dst) { console.error('用法: compact-codex-fixture.mjs <in> <out>'); process.exit(2) }
  const lines = readFileSync(src, 'utf8').split('\n').filter((l) => l.trim())
  writeFileSync(dst, compactLines(lines).join('\n') + '\n')
}
