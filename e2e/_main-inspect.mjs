// 诊断:往一个已经开了 Node inspector 的 Electron **主进程**里求值(kill -USR1 <pid> 打开)。
//
//   node e2e/_main-inspect.mjs <ws://127.0.0.1:9229/...> '<表达式>'
//
// 表达式里可以用 require(includeCommandLineAPI),结果 awaitPromise 后按 JSON 打出来。
// 用途:不重启正在用的 Selena,从外面调 contentTracing 录调度器 trace。

const [ws, expr] = process.argv.slice(2)
if (!ws || !expr) {
  console.error('usage: node e2e/_main-inspect.mjs <ws-url> <expression>')
  process.exit(2)
}
const sock = new WebSocket(ws)
let id = 0
const pending = new Map()
const call = (method, params = {}) =>
  new Promise((res, rej) => {
    const i = ++id
    pending.set(i, { res, rej })
    sock.send(JSON.stringify({ id: i, method, params }))
  })
sock.onmessage = (m) => {
  const msg = JSON.parse(m.data)
  const p = msg.id && pending.get(msg.id)
  if (!p) return
  pending.delete(msg.id)
  if (msg.error) p.rej(new Error(JSON.stringify(msg.error)))
  else p.res(msg.result)
}
sock.onerror = (e) => {
  console.error('ws error', e.message || e)
  process.exit(1)
}
sock.onopen = async () => {
  try {
    const r = await call('Runtime.evaluate', {
      expression: `(async () => JSON.stringify(await (async () => (${expr}))()))()`,
      includeCommandLineAPI: true,
      awaitPromise: true,
      returnByValue: true
    })
    if (r.exceptionDetails) {
      console.error('exception:', r.exceptionDetails.exception?.description || JSON.stringify(r.exceptionDetails))
      process.exit(1)
    }
    console.log(r.result.value)
    process.exit(0)
  } catch (e) {
    console.error(e.message)
    process.exit(1)
  }
}
