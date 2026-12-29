// 落在盘上的假 `@cursor/sdk`:没有 Cursor 账号时,让 cursor-host 那个真进程有东西可加载。
//
// 接口照 1.7.0 抄,「模型」换成一段读剧本的代码:用户的话里每行 `!指令` 就是它要做的事,命令真跑、文件真写、
// MCP 真连。能验的是 Selena 这一侧(进程、协议、审批、桥、历史、停止);真 SDK 的脾气它替不了,那些要用账号测。
//
//   !say 文字              回一段话
//   !think 文字            想一段
//   !sh 命令               要批准,批了用 $SHELL -lc 跑
//   !write 路径 :: 内容    要批准,批了整份写进去(`\n` 换行)
//   !mcp 服务器 工具 {参数} 要批准,批了去连那台 MCP
//   !task 说明 :: 命令     派一个子代理,它跑这条命令
//   !recall                把这段会话里用户说过的话原样念一遍(看上下文接没接上)
//   !opts                  念一遍开会话时收到的选项和环境变量名
//   !die                   进程当场退出
//
// 会话存成真 SDK 那几个文件(agents / runs / checkpoints.ndjson),上下文就是最后那个 checkpoint 里的内容 ——
// 分叉抄的是文件,抄错了 `!recall` 就念不对。命令走 `shellCoreWrapper`,密钥和 sudo 密码从那儿进来。
//
// API key 以 `bad-` 开头 = 服务器不认。
// 家目录里的开关(都在 `.cursor/sdk/` 下):`auth.json` 在 = 登录着;`no-append` 在 = 这个账号没开通系统提示;
// `approve` 在 = 有人在网页上点了同意;`reply` 的内容 = 一条指令都没有的话(后台问答那类)怎么答。

import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = join(fileURLToPath(new URL('.', import.meta.url)), '..')
export const FAKE_CURSOR_VERSION = '1.7.0'

const SOURCE = `'use strict'
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { createHash } = require('node:crypto')
const { spawn } = require('node:child_process')
const MCP = ${JSON.stringify(join(REPO, 'node_modules/@modelcontextprotocol/sdk/dist/cjs/client'))}

const home = (f) => path.join(os.homedir(), '.cursor', 'sdk', f)
const loggedIn = () => fs.existsSync(home('auth.json'))
class AuthenticationError extends Error { constructor(m) { super(m); this.name = 'AuthenticationError'; this.status = 401 } }
class AgentNotFoundError extends Error { constructor(m) { super(m); this.name = 'AgentNotFoundError'; this.code = 'agent_not_found' } }
const needAuth = (key) => { if (key ? key.startsWith('bad-') : !loggedIn()) throw new AuthenticationError(key ? 'invalid api key' : 'not logged in') }

class JsonlLocalAgentStore { constructor(root) { if (!path.isAbsolute(root)) throw new Error('store root must be absolute'); this.root = root } }

let seq = 0
const newRunId = () => 'run-' + process.pid + '-' + ++seq
const docs = (root, name) => { try { return fs.readFileSync(path.join(root, name + '.ndjson'), 'utf8').split('\\n').filter(Boolean).map((l) => JSON.parse(l)) } catch (e) { if (e.code === 'ENOENT') return []; throw e } }
const put = (root, name, key, doc) => {
  const rest = docs(root, name).filter((d) => d.agentId !== doc.agentId || d[key] !== doc[key])
  fs.writeFileSync(path.join(root, name + '.ndjson'), [...rest, doc].map((d) => JSON.stringify(d) + '\\n').join(''))
}
function agentOf(agentId, opts) {
  const root = opts.local.store.root
  const agentDoc = () => docs(root, 'agents').find((d) => d.agentId === agentId)
  const said = () => {
    const ref = agentDoc().latestCheckpoint
    if (!ref) return []
    const blob = docs(root, 'checkpoints').find((d) => d.agentId === agentId && d.blobId === ref.rootBlobId)
    if (!blob) throw new Error('checkpoint not found: ' + ref.rootBlobId)
    return JSON.parse(Buffer.from(blob.dataBase64, 'base64').toString('utf8'))
  }
  const remember = (run, text) => {
    const body = Buffer.from(JSON.stringify([...said(), text]))
    const ref = { schemaVersion: 1, rootBlobId: createHash('sha256').update(body).digest('hex') }
    put(root, 'checkpoints', 'blobId', { agentId, blobId: ref.rootBlobId, dataBase64: body.toString('base64') })
    put(root, 'agents', 'agentId', { ...agentDoc(), latestCheckpoint: ref, updatedAt: Date.now() })
    run.latestCheckpointRef = ref
    put(root, 'runs', 'runId', run)
  }
  const kids = new Set()
  // 真 SDK 执行命令的最里层;Selena 的包装套在它外面,子代理用另给的那一份。
  const core = {
    async *execute(ctx, o) {
      const env = { ...process.env, ...o.requestScopedEnv }
      const p = spawn(process.env.SHELL || '/bin/sh', ['-lc', o.command], { cwd: o.workingDirectory, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
      kids.add(p)
      ctx.cancelled.then(() => { try { process.kill(-p.pid, 'SIGKILL') } catch {} })
      const queue = []
      let wake = () => {}
      const push = (e) => { queue.push(e); wake() }
      for (const type of ['stdout', 'stderr']) { p[type].setEncoding('utf8'); p[type].on('data', (data) => push({ type, data })) }
      p.on('error', (e) => push({ type: 'exit', code: 127, signal: null, error: String(e) }))
      p.on('close', (code, signal) => { kids.delete(p); push({ type: 'exit', code, signal }) })
      for (;;) {
        while (queue.length) { const e = queue.shift(); yield e; if (e.type === 'exit') return }
        await new Promise((r) => { wake = r; if (queue.length) r() })
      }
    },
    getCwd: () => opts.local.cwd,
    getWorkspacePath: () => opts.local.cwd
  }
  const wrapped = (o) => (o && o.shellCoreWrapper ? o.shellCoreWrapper(core) : core)
  const shells = { main: wrapped(opts.local.resourceProviderOptions), sub: wrapped((opts.local.subagentInherit || {}).resourceProviderOptions) }
  return {
    agentId,
    async send(message, so = {}) {
      needAuth(opts.apiKey)
      if (opts.systemPrompt && fs.existsSync(home('no-append'))) throw new Error('Custom system prompt is not enabled for this account')
      const text = typeof message === 'string' ? message : message.text
      const images = typeof message === 'string' ? 0 : (message.images || []).length
      const before = agentDoc().latestCheckpoint
      const run = { runId: newRunId(), agentId, turnNumber: docs(root, 'runs').filter((d) => d.agentId === agentId).length + 1, status: 'running', startCheckpointRef: before }
      remember(run, text)
      let stopped = false
      let stop
      const cancelled = new Promise((r) => (stop = r))
      const ac = new AbortController()
      const todo = [text]
      const delta = (update) => so.onDelta && so.onDelta({ update })
      const approve = async (req) => {
        const f = (so.local && so.local.onToolApproval) || opts.local.onToolApproval
        return f ? f(req, { signal: ac.signal }) : { kind: 'approved' }
      }
      // 真 SDK 只在这两个没公开的开关打开时才问(host/ask-gates.ts)。
      const perms = { allow: [], deny: [], approvalMode: 'ask-every-time', userConfiguredPolicy: { type: 'insecure_none' } }
      const outside = (abs) => path.relative(opts.local.cwd, abs).startsWith('..')
      const tool = async (type, args, ask, act, wrap = delta) => {
        const callId = 'call-' + ++seq + '-' + process.pid
        wrap({ type: 'tool-call-started', callId, toolCall: { type, args } })
        const d = ask ? await approve({ ...ask, toolCallId: callId }) : { kind: 'approved' }
        let result
        if (d.kind !== 'approved') result = { status: 'error', error: { message: 'rejected: ' + d.reason } }
        else {
          try { result = { status: 'success', value: await act(callId) } } catch (e) { result = { status: 'error', error: { message: String((e && e.message) || e) } } }
        }
        wrap({ type: 'tool-call-completed', callId, toolCall: { type, args, result } })
        return result
      }
      const sh = (command, who) => async (toolCallId) => {
        const out = { stdout: '', stderr: '', exitCode: undefined, signal: '' }
        for await (const e of shells[who].execute({ cancelled }, { command, toolCallId, workingDirectory: opts.local.cwd })) {
          if (e.type === 'stdout' || e.type === 'stderr') out[e.type] += e.data
          else if (e.type === 'exit') { out.exitCode = e.code === null ? undefined : e.code; out.signal = e.signal || '' }
        }
        return out
      }
      const mcp = async (name, toolName, args) => {
        const s = (opts.mcpServers || {})[name]
        if (!s) throw new Error('no such MCP server: ' + name)
        const { Client } = require(MCP + '/index.js')
        const { StreamableHTTPClientTransport } = require(MCP + '/streamableHttp.js')
        const c = new Client({ name: 'fake-cursor', version: '0' })
        await c.connect(new StreamableHTTPClientTransport(new URL(s.url), { requestInit: { headers: s.headers } }))
        try {
          const r = await c.callTool({ name: toolName, arguments: args }, undefined, { timeout: 600000 })
          return { isError: r.isError === true, content: (r.content || []).map((x) => ({ text: { text: x.text || '' } })) }
        } finally { await c.close() }
      }
      const say = (t) => { for (const part of t.match(/[\\s\\S]{1,12}/g) || []) delta({ type: 'text-delta', text: part }) }
      const line = async (raw) => {
        const m = /^!(\\w+)\\s?([\\s\\S]*)$/.exec(raw.trim())
        if (!m) return
        const [, cmd, rest] = m
        if (cmd === 'say') say(rest + '\\n')
        else if (cmd === 'think') { delta({ type: 'thinking-delta', text: rest }); delta({ type: 'thinking-completed' }) }
        else if (cmd === 'die') process.exit(7)
        else if (cmd === 'recall') say(said().join(' | ') + '\\n')
        else if (cmd === 'opts') {
          say(JSON.stringify({
            append: (opts.systemPrompt && opts.systemPrompt.append) || null, disallowedTools: opts.disallowedTools || [], agents: Object.keys(opts.agents || {}),
            settingSources: opts.local.settingSources, sandbox: 'sandboxOptions' in opts.local, autoReview: 'autoReview' in opts.local, mcp: Object.keys(opts.mcpServers || {}),
            model: so.model || opts.model, mode: so.mode, apiKey: !!opts.apiKey, images, cwd: opts.local.cwd, env: Object.keys(process.env)
          }) + '\\n')
        } else if (cmd === 'sh') {
          const r = await tool('shell', { command: rest }, { kind: 'shell', command: rest, workingDirectory: opts.local.cwd }, sh(rest, 'main'))
          say(r.status === 'success' ? 'shell ' + r.value.exitCode + ': ' + r.value.stdout + r.value.stderr + '\\n' : r.error.message + '\\n')
        } else if (cmd === 'write') {
          const [p, body] = rest.split(' :: ')
          const abs = path.resolve(opts.local.cwd, p)
          const isNewFile = !fs.existsSync(abs)
          const after = body.replace(/\\\\n/g, '\\n') + '\\n'
          const minus = isNewFile ? [] : fs.readFileSync(abs, 'utf8').replace(/\\n$/, '').split('\\n')
          const plus = after.replace(/\\n$/, '').split('\\n')
          const diffString = [...minus.map((l) => '- ' + l), ...plus.map((l) => '+ ' + l)].join('\\n')
          const ask = outside(abs) || perms.promptWorkspaceWrites === true ? { kind: 'write', path: abs, isNewFile, diff: isNewFile ? after : diffString } : null
          const r = await tool('edit', { path: abs }, ask, async () => { fs.writeFileSync(abs, after); return { diffString } })
          say(r.status === 'success' ? 'wrote ' + p + '\\n' : r.error.message + '\\n')
        } else if (cmd === 'read') {
          const abs = path.resolve(opts.local.cwd, rest)
          const ask = outside(abs) && perms.readBoundary === 'workspace' ? { kind: 'read', path: abs, reason: 'This reads a file outside your workspace.' } : null
          const r = await tool('read', { path: abs }, ask, async () => ({ content: fs.readFileSync(abs, 'utf8') }))
          say(r.status === 'success' ? 'read ' + r.value.content.trim() + '\\n' : r.error.message + '\\n')
        } else if (cmd === 'mcp') {
          const [, server, name, json] = /^(\\S+)\\s+(\\S+)\\s*([\\s\\S]*)$/.exec(rest)
          const args = json ? JSON.parse(json) : {}
          const r = await tool('mcp', { providerIdentifier: server, toolName: name, args }, { kind: 'mcp', serverName: server, toolName: name, args }, () => mcp(server, name, args))
          say(r.status === 'success' ? r.value.content.map((c) => c.text.text).join('\\n') + '\\n' : r.error.message + '\\n')
        } else if (cmd === 'task') {
          const [description, command] = rest.split(' :: ')
          const callId = 'task-' + ++seq
          const args = { description, prompt: command, subagentType: { kind: 'generalPurpose' } }
          delta({ type: 'tool-call-started', callId, toolCall: { type: 'task', args } })
          const inner = (u) => delta({ type: 'tool-call-delta', callId, taskUpdate: u })
          const r = await tool('shell', { command }, { kind: 'shell', command, workingDirectory: opts.local.cwd }, sh(command, 'sub'), inner)
          inner({ type: 'text-delta', text: r.status === 'success' ? '子代理:' + r.value.stdout : r.error.message })
          delta({ type: 'tool-call-completed', callId, toolCall: { type: 'task', args, result: { status: 'success', value: { durationMs: 5 } } } })
        }
      }
      const usage = { inputTokens: 1000 + text.length, outputTokens: 50, totalTokens: 1050 + text.length }
      const play = async () => {
        await new Promise((r) => setTimeout(r, 20))
        if (!/^\\s*!\\w/m.test(text) && fs.existsSync(home('reply'))) say(fs.readFileSync(home('reply'), 'utf8'))
        while (todo.length) for (const raw of todo.shift().split('\\n')) { if (stopped) return; await Promise.race([line(raw), cancelled]) }
        delta({ type: 'model-call-completed', usage })
      }
      let over = false
      const done = play().then(
        () => ({ status: stopped ? 'cancelled' : 'finished', usage, durationMs: 1 }),
        (e) => ({ status: 'error', error: { message: String((e && e.message) || e) } })
      ).then((end) => {
        over = true
        put(root, 'runs', 'runId', { ...run, status: end.status, endedAt: Date.now() })
        return end
      })
      if (so.signal) so.signal.addEventListener('abort', () => { stopped = true; ac.abort(); stop() }, { once: true })
      return {
        id: run.runId,
        async *stream() { yield { type: 'status', status: 'RUNNING' }; await done; yield { type: 'status', status: 'FINISHED' } },
        wait: () => done,
        cancel: async () => { stopped = true; ac.abort(); stop() },
        steer: async (t) => {
          if (over) return 'revert_to_followup'
          remember(run, t)
          todo.push(t)
          return 'complete_delivered'
        }
      }
    },
    async summarize() {
      return {
        id: newRunId(),
        async *stream() { yield { type: 'summary', status: 'running' }; await new Promise((r) => setTimeout(r, 30)); yield { type: 'summary', status: 'completed' } },
        wait: async () => { await new Promise((r) => setTimeout(r, 60)); return { status: 'finished' } },
        cancel: async () => {}
      }
    },
    close() { for (const p of kids) { try { process.kill(-p.pid, 'SIGKILL') } catch {} } }
  }
}

const exists = (id, opts) => docs(opts.local.store.root, 'agents').some((d) => d.agentId === id)
exports.JsonlLocalAgentStore = JsonlLocalAgentStore
exports.Agent = {
  async create(opts) {
    needAuth(opts.apiKey)
    const id = opts.agentId || 'agent-fake-' + process.pid + '-' + ++seq
    fs.mkdirSync(opts.local.store.root, { recursive: true })
    if (exists(id, opts)) throw new Error('Agent ' + id + ' already exists')
    put(opts.local.store.root, 'agents', 'agentId', { agentId: id, status: 'idle', activeRunId: null, latestCheckpoint: null, createdAt: Date.now(), updatedAt: Date.now() })
    return agentOf(id, opts)
  },
  async resume(id, opts) {
    needAuth(opts.apiKey)
    if (!exists(id, opts)) throw new AgentNotFoundError('Agent ' + id + ' not found')
    return agentOf(id, opts)
  }
}
exports.Cursor = {
  models: { async list(o) { needAuth(o && o.apiKey); return [{ id: 'auto', displayName: 'Auto' }, { id: 'fake-large', displayName: 'Fake Large', description: '假的' }] } },
  auth: {
    async status() { return loggedIn() ? { status: 'logged-in', email: 'e2e@example.com' } : { status: 'logged-out' } },
    // 真的那个打开网页等人点同意;这里等家目录里冒出一个 approve 文件。
    async login(o) {
      o.onLoginUrl && o.onLoginUrl('https://cursor.example/login?openBrowser=' + String(o.openBrowser))
      for (let i = 0; i < 200 && !fs.existsSync(home('approve')); i++) await new Promise((r) => setTimeout(r, 50))
      if (!fs.existsSync(home('approve'))) throw new Error('timed out')
      fs.writeFileSync(home('auth.json'), '{}')
      return { email: 'e2e@example.com' }
    }
  }
}
`

/** 往 `<dir>/node_modules` 里放一份,像 `npm install @cursor/sdk@…` 装出来的那样。 */
export function placeFakeCursorSdk(dir) {
  const put = (name, files) => {
    const at = join(dir, 'node_modules', name)
    mkdirSync(at, { recursive: true })
    for (const [f, body] of Object.entries(files)) writeFileSync(join(at, f), body)
  }
  put('@cursor/sdk', { 'package.json': JSON.stringify({ name: '@cursor/sdk', version: FAKE_CURSOR_VERSION, main: 'index.js' }), 'index.js': SOURCE })
  const platform = `@cursor/sdk-${process.platform}-${process.arch}`
  put(platform, { 'package.json': JSON.stringify({ name: platform, version: FAKE_CURSOR_VERSION }) })
}

/** 一个放在 PATH 最前面的假 `npm`:`npm install` 就是把假 SDK 摆到当前目录。回它所在的目录。 */
export function fakeNpm(dir) {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'npm')
  const me = JSON.stringify(fileURLToPath(import.meta.url))
  writeFileSync(
    file,
    `#!${process.execPath}
if (process.argv[2] !== 'install' || process.argv[3] !== '@cursor/sdk@${FAKE_CURSOR_VERSION}') { console.error('fake npm: ' + process.argv.slice(2).join(' ')); process.exit(1) }
import(${me}).then((m) => m.placeFakeCursorSdk(process.cwd()))
`
  )
  chmodSync(file, 0o755)
  return dir
}

/** 往 `dir` 里放一个假 `sudo`:调 $SUDO_ASKPASS 要密码,对上了才跑后面的命令。 */
export function fakeSudo(dir, password) {
  const want = createHash('sha256').update(password).digest('hex')
  writeFileSync(
    join(dir, 'sudo'),
    `#!/bin/sh
[ "$1" = "-A" ] && shift
[ -n "$SUDO_ASKPASS" ] || { echo 'FAKE-SUDO: no askpass' >&2; exit 1; }
pw="$("$SUDO_ASKPASS" 'Password:')" || { echo 'FAKE-SUDO: askpass failed' >&2; exit 1; }
got="$(printf '%s' "$pw" | { sha256sum 2>/dev/null || shasum -a 256; } | cut -d' ' -f1)"
[ "$got" = "${want}" ] || { echo 'FAKE-SUDO: wrong password' >&2; exit 1; }
echo FAKE-SUDO-OK
exec "$@"
`
  )
  chmodSync(join(dir, 'sudo'), 0o755)
}

/** 在家目录里放一个开关文件。 */
export const flag = (home, name, body = '{}') => {
  mkdirSync(join(home, '.cursor/sdk'), { recursive: true })
  writeFileSync(join(home, '.cursor/sdk', name), body)
}
export const login = (home) => flag(home, 'auth.json')
