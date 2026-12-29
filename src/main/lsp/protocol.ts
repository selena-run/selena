// ─────────────────────────────────────────────────────────────────────────────
// LSP 的字节层 —— 只管分帧和 id 配对,不管语义。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 方案:设计文档 §2。那里定的边界是这样的:
//
//   `protocol.ts` 只管字节(`Content-Length: N\r\n\r\n{json}` 的分帧、JSON-RPC 的 id 配对),
//   `client.ts` 管语义(握手、文档版本号、能力位)。
//
// 分开的现实收益**不是**好看,是这个文件**可以脱离任何真 server 做单测**——喂一段字节流
// 进去,断言解出几个消息。真 server 的话测起来要起子进程、等握手、处理平台差异,慢且脆;
// 这层纯字节操作,喂什么吐什么,跑起来是毫秒级的。
//
// 这个文件不管的事(属于 client.ts 或更上层):
//   · initialize / textDocument/didOpen 这些具体方法叫什么、参数长什么样
//   · 握手超时、请求超时**之外**更高层的"这个 server 坏没坏"的判断(§11 的 problems 分类)
//   · 子进程怎么 spawn、stdout/stderr 怎么接(那是 pool.ts 的事)
//
// 类型契约来自 shared/lsp.ts,但那个文件放的是**语义层**类型(LspLocation / LspProblem 等),
// 这里的 `LspMessage` 是另一层——纯 JSON-RPC 信封,刻意不放进 shared,因为渲染层压根不需要
// 知道这件事(它只跟主进程的 IPC 打交道,见 lsp-ipc.ts)。

export interface LspMessage {
  jsonrpc: '2.0'
  id?: number | string
  method?: string
  params?: unknown
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

/**
 * 把一条消息编成带 Content-Length 头的字节。
 *
 * ⚠️ `Content-Length` 必须是**字节数**,不是字符数(§ 分帧那条纪律的另一面)。这里天然对:
 * `Buffer.from(json, 'utf8').length` 就是字节数——先编码成 Buffer 再取 `.length`,
 * 不要去量 `json.length`(那是 UTF-16 code unit 数,中文内容下两者不相等)。
 */
export function encodeMessage(msg: LspMessage): Buffer {
  const body = Buffer.from(JSON.stringify(msg), 'utf8')
  const header = `Content-Length: ${body.length}\r\n\r\n`
  return Buffer.concat([Buffer.from(header, 'ascii'), body])
}

// 头尾分隔符,固定是这四个字节。单独提出来是因为下面要用它的**长度**算 body 起点,
// 写成字面量两处容易打错一处。
const HEADER_SEP = Buffer.from('\r\n\r\n', 'ascii')

/**
 * 从头部文本里找 `Content-Length` 的值。
 *
 * 头部可能不止一行(有的 server 还发 `Content-Type:`),大小写也不保证(有的发
 * `content-length:`)——两条都是 LSP 规范允许的,不按这两条解析会在某些 server 上直接
 * 读不出消息长度,然后整条连接卡死在"等 body 收全"那一步,且没有任何报错。
 */
function parseContentLength(headerText: string): number | null {
  for (const line of headerText.split('\r\n')) {
    const sep = line.indexOf(':')
    if (sep === -1) continue
    const name = line.slice(0, sep).trim().toLowerCase()
    if (name !== 'content-length') continue
    const value = Number(line.slice(sep + 1).trim())
    return Number.isFinite(value) ? value : null
  }
  return null
}

/**
 * 纯分帧器:增量喂字节,吐出解全了的消息。
 *
 * 内部攒一个 Buffer,`push()` 每次把新 chunk 接到尾巴上,然后从头开始尝试抠出完整消息——
 * 抠一条、buffer 就缩短一截,直到抠不动了(头没收全 / body 没收全)为止,等下一次 push()
 * 再接着来。**跨 push() 调用维持状态**是这个类存在的全部意义:子进程的 stdout 是流,TCP/pipe
 * 不保证消息边界和 chunk 边界对齐,半包(消息被切成几段)和粘包(一个 chunk 里好几条消息)
 * 都是常态,不是异常。
 *
 * body 不是合法 JSON 时**不能把整条流卡死**——否则一个 server 吐出一条坏消息,后面所有
 * 正常消息都收不到了。这里的处理是:跳过这一条(它已经按 Content-Length 被完整摘出来了,
 * 知道从哪到哪,"跳过"不会打乱后续消息的边界),然后继续解析缓冲区里剩下的部分。
 *
 * 调用方怎么知道"跳过了一条"?没有走抛异常或者回调,而是用一个公开的 `errors` 数组:
 *   · 抛异常的问题是,`push()` 一次可能解出好几条消息,一条解析失败就抛,会把**这次调用里
 *     排在它后面、本来能解出来的好消息**也一起丢了(除非调用方自己包 try/catch 包在循环
 *     外还得想办法恢复),等于把"一条坏消息"升级成了"这段 chunk 全损",正是这里要防的事。
 *   · 回调的问题是,会把"纯分帧"这个职责和"怎么通知外部"焊在一起——client.ts 不关心
 *     坏消息也得接一个回调参数。
 *   数组是最省事的:`push()` 照常返回解出来的好消息,调用方自己决定要不要看一眼 `errors`
 *   (需要清空就自己 `splice(0)`,这里不自动清,免得调用方没来得及看就被下一次 push() 冲掉)。
 */
export class LspFraming {
  private buffer = Buffer.alloc(0)

  /** 解析失败的消息体,参见上面类注释里关于"怎么表达"的理由。不会自动清空。 */
  readonly errors: { raw: Buffer; error: Error }[] = []

  /** 喂一段 stdout。返回这一段里解全了的消息(可能 0 条,也可能多条)。 */
  push(chunk: Buffer): LspMessage[] {
    this.buffer = Buffer.concat([this.buffer, chunk])
    const out: LspMessage[] = []

    for (;;) {
      const sepIndex = this.buffer.indexOf(HEADER_SEP)
      if (sepIndex === -1) {
        // 头还没收全,或者 `\r\n\r\n` 本身被切在了两个 chunk 之间(indexOf 在没拼完整之前
        // 必然找不到)——两种情况都一样处理:什么都不做,等下一个 chunk。
        break
      }

      const headerText = this.buffer.subarray(0, sepIndex).toString('ascii')
      const length = parseContentLength(headerText)
      if (length === null) {
        // 头里没有 Content-Length(或者值不是数字)——规范要求每条消息都必须带这个头,
        // 真撞上大概率是连接本身就坏了。没有长度就没法知道这条"消息"在哪结束,没法像
        // body-parse-失败那样精确跳过一条,只能把目前攒着的全部扔掉,避免死循环卡在这里。
        this.errors.push({
          raw: this.buffer.subarray(0, sepIndex),
          error: new Error('LSP 分帧:头部缺少 Content-Length,已丢弃当前缓冲区')
        })
        this.buffer = Buffer.alloc(0)
        break
      }

      const bodyStart = sepIndex + HEADER_SEP.length
      const bodyEnd = bodyStart + length
      if (this.buffer.length < bodyEnd) {
        // body 还没收全,等下一个 chunk——注意这里不能用 `.toString()` 先转字符串再比长度,
        // Content-Length 算的是字节数,必须在 Buffer 层面比较。
        break
      }

      const bodyBuf = this.buffer.subarray(bodyStart, bodyEnd)
      this.buffer = this.buffer.subarray(bodyEnd)

      try {
        out.push(JSON.parse(bodyBuf.toString('utf8')) as LspMessage)
      } catch (err) {
        this.errors.push({ raw: bodyBuf, error: err instanceof Error ? err : new Error(String(err)) })
        // 不 break、不 return——继续解缓冲区里剩下的消息,这是"不卡死"的关键一步。
      }
    }

    return out
  }
}

/** 一个在途请求的记账。`resolve`/`reject` 的参数类型在这里统一擦成 unknown,见 request() 里的转换。 */
interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
  method: string
}

/**
 * JSON-RPC 的 id 配对与超时。
 *
 * 职责只到"哪条响应对应哪个请求"为止——方法叫什么语义上意味着什么(是不是握手、要不要
 * 重试)一概不管,那是 client.ts 的事。内部包一个 `LspFraming` 做字节到消息的转换,
 * `receive()` 收字节、分流到三条路:
 *   · 有 id 有 method → server 反向请求我们,走 `onRequest`
 *   · 没 id 有 method → 通知,走 `onNotification`
 *   · 否则 → 对我们某个请求的响应,按 id 去 `pending` 里认领
 */
/**
 * 请求在 `timeoutMs` 内没回。
 *
 * ⚠️ **必须是一个可判别的类型,不能只是一个 Error 带句中文。** 上游(lsp-ipc)要把它映成
 *    §11 那张表里的 `request-timeout` 这一行 —— 而区分手段如果是 `err.message.includes('超时')`,
 *    那么以后任何人改一个字的文案,都会把「请求超时」静默降级成「未知错误」。改文案不该
 *    有能力改掉行为。
 */
export class LspTimeoutError extends Error {
  constructor(
    readonly method: string,
    readonly ms: number
  ) {
    super(`LSP 请求超时:${method} 在 ${ms}ms 内没有收到响应`)
    this.name = 'LspTimeoutError'
  }
}

/**
 * server 回了一条 JSON-RPC 的 `error` 响应 —— 它**听见了、看懂了、拒绝了**。
 *
 * ⚠️ 和超时是**完全相反**的两件事,不能合并:超时意味着「没反应,再等等/再试试」,
 *    这条意味着「它已经给出了答案,答案是不行」,而且**它自己说了原因**。
 *    2026-10-22 踩到的实例:vim-language-server 回
 *    `-32603 Cannot read properties of null (reading 'isNeovim')` —— 根因是我们
 *    把 `initializationOptions` 发成了 `null` 而它强制要求一个对象。这句话被上游
 *    报成「62ms 内没回话」的话,人会去怀疑机器慢,而真正的那张字条就在手上。
 *
 * ⚠️ 必须是**可判别的类型**(同上 `LspTimeoutError` 的理由):靠 `'code' in err` 这种
 *    鸭子判别会把任何带 `code` 的错(比如 `ENOENT`)误收进来。
 */
export class LspResponseError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    message: string,
    readonly data?: unknown
  ) {
    super(message)
    this.name = 'LspResponseError'
  }
}

export class LspRpc {
  private readonly framing = new LspFraming()
  private readonly pending = new Map<number, PendingRequest>()
  private nextId = 1

  private readonly send: (data: Buffer) => void
  private readonly onNotification?: (method: string, params: unknown) => void
  private readonly onRequest?: (method: string, params: unknown, id: number | string) => void

  constructor(opts: {
    send: (data: Buffer) => void
    onNotification?: (method: string, params: unknown) => void
    onRequest?: (method: string, params: unknown, id: number | string) => void
  }) {
    this.send = opts.send
    this.onNotification = opts.onNotification
    this.onRequest = opts.onRequest
  }

  /** 把 server 的 stdout 喂进来。 */
  receive(chunk: Buffer): void {
    for (const msg of this.framing.push(chunk)) {
      this.handleMessage(msg)
    }
    // 坏消息(framing.errors)这一层不替 client.ts 做判断——它关心的话自己来读
    // this.framing 不对外暴露,client.ts 如果需要诊断信息,应当直接持有自己的
    // LspFraming 实例而不是指望 LspRpc 转发;这个决定是为了不让这一层多背一份职责。
  }

  private handleMessage(msg: LspMessage): void {
    if (msg.method !== undefined && msg.id !== undefined) {
      this.onRequest?.(msg.method, msg.params, msg.id)
      return
    }
    if (msg.method !== undefined) {
      this.onNotification?.(msg.method, msg.params)
      return
    }
    if (msg.id === undefined) {
      // 既没有 method 也没有 id——不符合 JSON-RPC 的任何一种消息形状,没法配对,只能丢弃。
      return
    }

    // 我们发出去的请求 id 全是数字(见 nextId),server 应当原样回发;这里兼容一下它被
    // 序列化成字符串的情况(个别实现会这样),统一转回数字再去 pending 里找。
    const key = typeof msg.id === 'string' ? Number(msg.id) : msg.id
    const entry = this.pending.get(key)
    if (!entry) {
      // 找不到人认领——要么是超时之后迟到的响应(超时那一刻就已经把它从 pending 里删了),
      // 要么压根不是我们发的请求。两种情况都不该抛错:对一个早就 settle 过的 promise
      // 再 resolve/reject 一次本来就是 no-op 以外的东西都不该做,所以这里直接安静返回。
      return
    }
    this.pending.delete(key)
    clearTimeout(entry.timer)

    if (msg.error) {
      entry.reject(new LspResponseError(entry.method, msg.error.code, msg.error.message, msg.error.data))
    } else {
      entry.resolve(msg.result)
    }
  }

  /** 发请求等回。超时 reject 一个 {@link LspTimeoutError}。 */
  request<T>(method: string, params: unknown, timeoutMs: number): Promise<T> {
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new LspTimeoutError(method, timeoutMs))
      }, timeoutMs)

      this.pending.set(id, {
        // `resolve`/`reject` 的真实类型是 `(value: T) => void`,但 pending 表要同时装下
        // 所有正在途的、各自 T 不同的请求,只能把类型擦成 unknown——运行时没有任何转换,
        // 纯粹是绕开 TS 的协变检查。
        resolve: resolve as unknown as (value: unknown) => void,
        reject,
        timer,
        method
      })

      this.send(encodeMessage({ jsonrpc: '2.0', id, method, params }))
    })
  }

  /** 发通知,不等回。 */
  notify(method: string, params: unknown): void {
    this.send(encodeMessage({ jsonrpc: '2.0', method, params }))
  }

  /** 回应 server 的反向请求。 */
  respond(id: number | string, result: unknown): void {
    this.send(encodeMessage({ jsonrpc: '2.0', id, result }))
  }

  /** 进程没了/要关了。把所有在途请求全部 reject 掉,理由带上 reason。 */
  dispose(reason: string): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new Error(`LSP 连接已关闭(${reason}):${entry.method} 请求被取消`))
    }
    this.pending.clear()
  }
}
