#!/usr/bin/env node
// 把录下来的 ACP 会话(.jsonl,每行 {t?, dir, msg})压小、脱敏再进仓库(多引擎 P2-1)。
//   · 行格式统一成 {dir, m}(同 codex 的回放样本),丢掉时间戳。
//   · 同一会话里连着的同类 *_chunk(agent_message_chunk / agent_thought_chunk / user_message_chunk,
//     messageId 相同)并成一条,text 拼接。翻译层对 chunk 只做拼接,碎片化本身不是要钉的东西。
//   · `--redact <from>=<to>`(可多个)按字面替换整行文本(路径、用户名、邮箱),按给出顺序做。
// 用法:node scripts/compact-acp-fixture.mjs <in.jsonl> <out.jsonl> [--redact a=b ...]
import { readFileSync, writeFileSync } from 'node:fs'

const CHUNKS = new Set(['agent_message_chunk', 'agent_thought_chunk', 'user_message_chunk'])

export function compactLines(lines) {
  const out = []
  for (const line of lines) {
    const x = JSON.parse(line)
    const m = x.m ?? x.msg
    const row = { dir: x.dir, m }
    const u = x.dir === 'in' && m && m.method === 'session/update' ? m.params?.update : undefined
    const isChunk = u && CHUNKS.has(u.sessionUpdate) && u.content?.type === 'text' && typeof u.content.text === 'string'
    const prev = out[out.length - 1]
    const pu = prev && prev.dir === 'in' && prev.m.method === 'session/update' ? prev.m.params?.update : undefined
    if (isChunk && pu && pu.sessionUpdate === u.sessionUpdate && pu.content?.type === 'text' &&
        prev.m.params.sessionId === m.params.sessionId && (pu.messageId ?? null) === (u.messageId ?? null)) {
      pu.content.text += u.content.text
      continue
    }
    out.push(row)
  }
  return out.map((x) => JSON.stringify(x))
}

export function redact(text, pairs) {
  let s = text
  for (const [from, to] of pairs) s = s.split(from).join(to)
  return s
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const args = process.argv.slice(2)
  const pairs = []
  const pos = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--redact') {
      const kv = args[++i] ?? ''
      const eq = kv.indexOf('=')
      if (eq <= 0) { console.error(`--redact 要写成 from=to:${kv}`); process.exit(2) }
      pairs.push([kv.slice(0, eq), kv.slice(eq + 1)])
    } else pos.push(args[i])
  }
  const [src, dst] = pos
  if (!src || !dst) { console.error('用法: compact-acp-fixture.mjs <in> <out> [--redact from=to ...]'); process.exit(2) }
  const lines = readFileSync(src, 'utf8').split('\n').filter((l) => l.trim())
  writeFileSync(dst, redact(compactLines(lines).join('\n') + '\n', pairs))
}
