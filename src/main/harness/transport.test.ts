import { describe, it, expect } from 'vitest'
import { coerceControlMsg, coerceNodeMsg, HARNESS_PROTO, type ControlMsg, type NodeMsg } from './transport'
import { SIDE_HISTORY_MAX, SIDE_QUESTION_MAX, SIDE_RESPONSE_MAX } from '../../shared/agent'

// ─────────────────────────────────────────────────────────────────────────────
// transport 的 coerce —— 这一组守的是「入站一律 UNTRUSTED,失败即拒」那条不变式。
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么值得一整份测试:这两个函数是**控制面 ⇄ VM 执行节点之间唯一的信任闸**。放过一条形状
// 不对的消息,轻则 H4c/H4b 在解构时抛(把整段远程会话打死),重则是「节点因为在 VM 里就默默
// 放行了一个危险工具」——那正是文件头不变式 1 要挡的东西。所以每个变体既要证明**合法的原样过**,
// 也要证明**关键字段缺一样就整条拒**(coerce 不猜、不补默认,返回 null 让调用方丢掉)。
//
// 判据里最不显然的两条,单独拎出来测:
//  · cid 走 isCorrelationId(严格 /^[A-Za-z0-9_-]{1,32}/),而 runId/requestId/userMessageId 走
//    isWireId(松:非空、≤200、无控制字符)。两者故意不同 —— cid 是 H4c 自己造的短相关 id,
//    而 runId=tabId、requestId=uuid(含连字符、可达 36 字符),用严格版会误杀。
//  · isWireId 用 charCode 逐字符判、不写控制字符正则(字面控制字节会让整个源文件被 git/grep
//    当二进制,2026-08-03 踩过)。所以要正面测「连字符/冒号过、换行/空串/超长拒」。

/** 合法的 cid:短、只含 [A-Za-z0-9_-]、≤32,能过 isCorrelationId。 */
const CID = 'cid-1'
/** 合法的 runId/requestId:含连字符的 uuid 形状,过 isWireId 但过不了 isCorrelationId(36>32)。 */
const RUN = '7f3a1c20-1111-2222-3333-444455556666'
const REQ = '9e8d7c60-aaaa-bbbb-cccc-ddddeeeeffff'
/** 合法的技能内容地址:64 位**小写** hex。大写、缺位、多位都该被拒(它要当文件名)。 */
const SHA_A = 'a'.repeat(64)
const SHA_B = '0123456789abcdef'.repeat(4)

/** round-trip 断言:合法消息 coerce 后应与原始对象深相等(coerce 不该丢/改合法字段)。 */
function roundTripsControl(msg: ControlMsg): void {
  expect(coerceControlMsg(JSON.parse(JSON.stringify(msg)))).toEqual(msg)
}
function roundTripsNode(msg: NodeMsg): void {
  expect(coerceNodeMsg(JSON.parse(JSON.stringify(msg)))).toEqual(msg)
}

describe('HARNESS_PROTO', () => {
  // 版本号是「wire 形状不兼容变更就 +1」的开关。写死成 1,是为了让**下一个改协议的人**
  // 在改 union 时被这条测试逼着同时想「要不要 bump」——测试挂了不是坏事,是提醒。
  it('当前是 1', () => {
    expect(HARNESS_PROTO).toBe(1)
  })
})

// ── 控制面 → 节点 ─────────────────────────────────────────────────────────────

describe('coerceControlMsg', () => {
  it('非对象一律 null(挡住字符串/数组/null/数字这些根本不是信封的东西)', () => {
    for (const junk of [null, undefined, 'x', 42, [], true]) expect(coerceControlMsg(junk)).toBeNull()
  })

  it('认不出的 t 一律 null(未知消息类型不放行,不静默吞)', () => {
    expect(coerceControlMsg({ t: 'nope', runId: RUN })).toBeNull()
    expect(coerceControlMsg({ runId: RUN })).toBeNull()
  })

  describe('create', () => {
    it('config 带 runId 就过', () => {
      roundTripsControl({ t: 'create', config: { cwd: '/w', runId: RUN } })
    })
    it('config 缺 runId → null(会话身份就在 runId 里,没它建不了 runId→session 映射)', () => {
      expect(coerceControlMsg({ t: 'create', config: { cwd: '/w' } })).toBeNull()
    })
    it('config 不是对象 → null', () => {
      expect(coerceControlMsg({ t: 'create', config: 'x' })).toBeNull()
      expect(coerceControlMsg({ t: 'create' })).toBeNull()
    })
  })

  describe('send', () => {
    it('带 prompt 就过;不带图正常', () => {
      roundTripsControl({ t: 'send', runId: RUN, prompt: 'hi' })
    })
    it('带图:对象数组保留', () => {
      roundTripsControl({ t: 'send', runId: RUN, prompt: 'hi', images: [{ mediaType: 'image/png', dataBase64: 'AA', id: 'i1' }] })
    })
    it('images 不是数组 → 当没带图(丢掉字段,但消息本身仍过)', () => {
      expect(coerceControlMsg({ t: 'send', runId: RUN, prompt: 'hi', images: 'x' })).toEqual({ t: 'send', runId: RUN, prompt: 'hi' })
    })
    it('images 里的非对象元素被滤掉;全滤光则不带 images 字段', () => {
      expect(coerceControlMsg({ t: 'send', runId: RUN, prompt: 'hi', images: ['x', 3] })).toEqual({ t: 'send', runId: RUN, prompt: 'hi' })
    })
    it('prompt 非字符串 / 缺失 → null', () => {
      expect(coerceControlMsg({ t: 'send', runId: RUN, prompt: 3 })).toBeNull()
      expect(coerceControlMsg({ t: 'send', runId: RUN })).toBeNull()
    })
    it('runId 缺失 → null', () => {
      expect(coerceControlMsg({ t: 'send', prompt: 'hi' })).toBeNull()
    })
  })

  describe('stop-task(runId + cid + taskId)', () => {
    it('三样齐全过', () => {
      roundTripsControl({ t: 'stop-task', runId: RUN, cid: CID, taskId: 'task_abc123' })
    })
    it('缺 taskId / taskId 空串 / 带控制字符 → null(停错任务比不停更坏)', () => {
      expect(coerceControlMsg({ t: 'stop-task', runId: RUN, cid: CID })).toBeNull()
      expect(coerceControlMsg({ t: 'stop-task', runId: RUN, cid: CID, taskId: '' })).toBeNull()
      expect(coerceControlMsg({ t: 'stop-task', runId: RUN, cid: CID, taskId: 'a\nb' })).toBeNull()
    })
    it('缺 cid → null', () => {
      expect(coerceControlMsg({ t: 'stop-task', runId: RUN, taskId: 'x' })).toBeNull()
    })
  })

  describe('side-question / side-cancel(岔开问一句)', () => {
    it('问句 + 可选 history 过;空 history 不带字段', () => {
      roundTripsControl({ t: 'side-question', runId: RUN, cid: CID, question: '这个函数谁在调?' })
      roundTripsControl({
        t: 'side-question',
        runId: RUN,
        cid: CID,
        question: '那第二个呢?',
        history: [{ question: '这个函数谁在调?', response: 'a.ts 和 b.ts' }]
      })
      expect(coerceControlMsg({ t: 'side-question', runId: RUN, cid: CID, question: 'q', history: [] })).toEqual({
        t: 'side-question',
        runId: RUN,
        cid: CID,
        question: 'q'
      })
    })
    it('问句空 / 全空白 / 超长 / 非字符串 → null', () => {
      for (const question of ['', '   ', 'x'.repeat(SIDE_QUESTION_MAX + 1), 3]) {
        expect(coerceControlMsg({ t: 'side-question', runId: RUN, cid: CID, question })).toBeNull()
      }
    })
    // 一轮坏 ⇒ 整条拒,不悄悄删掉坏的那几轮(删了模型看到的是断了头的追问)。
    it('history 非数组 / 某一轮形状不对 / 超过轮数上限 → 整条 null', () => {
      const ok = { question: 'a', response: 'b' }
      const bad = [
        'nope',
        [ok, { question: 'a' }],
        [ok, { question: 'a', response: 3 }],
        [ok, null],
        Array.from({ length: SIDE_HISTORY_MAX + 1 }, () => ok),
        [{ question: 'a', response: 'x'.repeat(SIDE_RESPONSE_MAX + 1) }]
      ]
      for (const history of bad) {
        expect(coerceControlMsg({ t: 'side-question', runId: RUN, cid: CID, question: 'q', history })).toBeNull()
      }
    })
    it('缺 cid → null(两段式超时和取消都靠它配对)', () => {
      expect(coerceControlMsg({ t: 'side-question', runId: RUN, question: 'q' })).toBeNull()
      expect(coerceControlMsg({ t: 'side-cancel', runId: RUN })).toBeNull()
    })
    it('side-cancel:runId + cid 过', () => {
      roundTripsControl({ t: 'side-cancel', runId: RUN, cid: CID })
    })
  })

  describe('interrupt / get-usage / supported-models / context-usage(同形:runId + cid)', () => {
    for (const t of ['interrupt', 'get-usage', 'supported-models', 'context-usage'] as const) {
      it(`${t}:runId + 合法 cid 过`, () => {
        roundTripsControl({ t, runId: RUN, cid: CID })
      })
      it(`${t}:cid 非法(uuid 太长过不了 isCorrelationId)→ null`, () => {
        expect(coerceControlMsg({ t, runId: RUN, cid: RUN })).toBeNull()
      })
      it(`${t}:缺 cid → null(没 cid 就配不回 result)`, () => {
        expect(coerceControlMsg({ t, runId: RUN })).toBeNull()
      })
    }
  })

  describe('set-model', () => {
    it('带 model 过;不带 model(回落默认)也过', () => {
      roundTripsControl({ t: 'set-model', runId: RUN, cid: CID, model: 'claude-opus-4-8' })
      roundTripsControl({ t: 'set-model', runId: RUN, cid: CID })
    })
    it('model 非字符串 / 超长 → null', () => {
      expect(coerceControlMsg({ t: 'set-model', runId: RUN, cid: CID, model: 3 })).toBeNull()
      expect(coerceControlMsg({ t: 'set-model', runId: RUN, cid: CID, model: 'x'.repeat(201) })).toBeNull()
    })
  })

  describe('set-effort', () => {
    it('合法 effort 枚举 + 布尔 ultracode 过', () => {
      roundTripsControl({ t: 'set-effort', runId: RUN, cid: CID, effort: 'high', ultracode: true })
      roundTripsControl({ t: 'set-effort', runId: RUN, cid: CID, effort: 'max', ultracode: false })
    })
    it('effort 不在枚举里 → null', () => {
      expect(coerceControlMsg({ t: 'set-effort', runId: RUN, cid: CID, effort: 'ultra', ultracode: true })).toBeNull()
    })
    it('ultracode 非布尔 → null(它是「省一个字段就被打回默认」的成因,不能靠真值糊过去)', () => {
      expect(coerceControlMsg({ t: 'set-effort', runId: RUN, cid: CID, effort: 'high', ultracode: 1 })).toBeNull()
      expect(coerceControlMsg({ t: 'set-effort', runId: RUN, cid: CID, effort: 'high' })).toBeNull()
    })
  })

  describe('set-mode', () => {
    it('带合法 mode 过;不带 mode 也过', () => {
      roundTripsControl({ t: 'set-mode', runId: RUN, cid: CID, mode: 'plan' })
      roundTripsControl({ t: 'set-mode', runId: RUN, cid: CID })
    })
    it('mode 不在枚举里 → null', () => {
      expect(coerceControlMsg({ t: 'set-mode', runId: RUN, cid: CID, mode: 'yolo' })).toBeNull()
    })
  })

  describe('set-fast', () => {
    it('开和关都原样过(关也是一次明确的指令,不能当成没带)', () => {
      roundTripsControl({ t: 'set-fast', runId: RUN, cid: CID, fast: true })
      roundTripsControl({ t: 'set-fast', runId: RUN, cid: CID, fast: false })
    })
    it('fast 缺席 / 不是布尔 → null(不替它猜开还是关)', () => {
      expect(coerceControlMsg({ t: 'set-fast', runId: RUN, cid: CID })).toBeNull()
      for (const fast of ['true', 1, null]) expect(coerceControlMsg({ t: 'set-fast', runId: RUN, cid: CID, fast })).toBeNull()
    })
    it('缺 cid / runId → null', () => {
      expect(coerceControlMsg({ t: 'set-fast', runId: RUN, fast: true })).toBeNull()
      expect(coerceControlMsg({ t: 'set-fast', cid: CID, fast: true })).toBeNull()
    })
  })

  describe('set-perms', () => {
    it('名单原样过(信封校验到此为止:逐条清洗归节点侧的 coercePermRules)', () => {
      roundTripsControl({ t: 'set-perms', runId: RUN, cid: CID, permissions: { allow: ['Bash(*)', 'Read(*)'], deny: ['WebFetch'] } })
      roundTripsControl({ t: 'set-perms', runId: RUN, cid: CID, permissions: { allow: [], deny: [] } })
    })
    it('permissions 不是对象 / 缺失 → null(名单是这条消息的全部内容,没它就是空推一趟)', () => {
      expect(coerceControlMsg({ t: 'set-perms', runId: RUN, cid: CID, permissions: 'Bash' })).toBeNull()
      expect(coerceControlMsg({ t: 'set-perms', runId: RUN, cid: CID, permissions: ['Bash'] })).toBeNull()
      expect(coerceControlMsg({ t: 'set-perms', runId: RUN, cid: CID })).toBeNull()
    })
    it('缺 cid / runId → null', () => {
      expect(coerceControlMsg({ t: 'set-perms', runId: RUN, permissions: { allow: [], deny: [] } })).toBeNull()
      expect(coerceControlMsg({ t: 'set-perms', cid: CID, permissions: { allow: [], deny: [] } })).toBeNull()
    })
  })

  describe('set-mcp(P4,§6.5.3/§6.5.5)', () => {
    const SERVERS = { pg: { name: 'Postgres', trustTier: 'readonly' as const, config: { type: 'stdio' as const, command: 'true', args: [], env: {} } } }
    it('关(enabled:false)不带 servers 也过——关不需要定义', () => {
      roundTripsControl({ t: 'set-mcp', runId: RUN, cid: CID, id: 'pg', enabled: false })
    })
    it('开(enabled:true)带 servers 原样过(信封校验到此为止,逐条形状归节点侧)', () => {
      roundTripsControl({ t: 'set-mcp', runId: RUN, cid: CID, id: 'pg', enabled: true, servers: SERVERS })
    })
    it('缺 id / enabled 不是布尔 → null', () => {
      expect(coerceControlMsg({ t: 'set-mcp', runId: RUN, cid: CID, enabled: true, servers: SERVERS })).toBeNull()
      expect(coerceControlMsg({ t: 'set-mcp', runId: RUN, cid: CID, id: 'pg', enabled: 'yes', servers: SERVERS })).toBeNull()
    })
    it('servers 给了但不是对象 → null(不是"没给",是给了个坏形状,不能悄悄当没给处理)', () => {
      expect(coerceControlMsg({ t: 'set-mcp', runId: RUN, cid: CID, id: 'pg', enabled: true, servers: 'nope' })).toBeNull()
      expect(coerceControlMsg({ t: 'set-mcp', runId: RUN, cid: CID, id: 'pg', enabled: true, servers: ['nope'] })).toBeNull()
    })
    it('缺 cid / runId → null', () => {
      expect(coerceControlMsg({ t: 'set-mcp', runId: RUN, id: 'pg', enabled: false })).toBeNull()
      expect(coerceControlMsg({ t: 'set-mcp', cid: CID, id: 'pg', enabled: false })).toBeNull()
    })
  })

  describe('rewind / rewind-preview(同形:+ userMessageId)', () => {
    for (const t of ['rewind', 'rewind-preview'] as const) {
      it(`${t}:runId + cid + userMessageId 过`, () => {
        roundTripsControl({ t, runId: RUN, cid: CID, userMessageId: REQ })
      })
      it(`${t}:缺 userMessageId → null(没锚点回退到哪儿?)`, () => {
        expect(coerceControlMsg({ t, runId: RUN, cid: CID })).toBeNull()
      })
    }
  })

  describe('fork', () => {
    it('带 title 过;不带 title 也过', () => {
      roundTripsControl({ t: 'fork', runId: RUN, cid: CID, upToMessageId: REQ, title: '分支' })
      roundTripsControl({ t: 'fork', runId: RUN, cid: CID, upToMessageId: REQ })
    })
    it('缺 upToMessageId → null', () => {
      expect(coerceControlMsg({ t: 'fork', runId: RUN, cid: CID })).toBeNull()
    })
    it('title 超长 → null', () => {
      expect(coerceControlMsg({ t: 'fork', runId: RUN, cid: CID, upToMessageId: REQ, title: 'x'.repeat(201) })).toBeNull()
    })
    it('before:true 过;给了别的值 → null(不许猜成"含原提问")', () => {
      roundTripsControl({ t: 'fork', runId: RUN, cid: CID, upToMessageId: REQ, before: true })
      expect(coerceControlMsg({ t: 'fork', runId: RUN, cid: CID, upToMessageId: REQ, before: 'yes' })).toBeNull()
      expect(coerceControlMsg({ t: 'fork', runId: RUN, cid: CID, upToMessageId: REQ, before: false })).toBeNull()
    })
  })

  describe('permission-reply(相关性靠 requestId,不带 cid)', () => {
    it('runId + requestId + 对象 decision 过', () => {
      roundTripsControl({ t: 'permission-reply', runId: RUN, requestId: REQ, decision: { kind: 'allow-once' } as never })
    })
    it('decision 非对象 → null(浅校验:必须是个对象,深校验交下游 clampRemoteDecision)', () => {
      expect(coerceControlMsg({ t: 'permission-reply', runId: RUN, requestId: REQ, decision: 'allow' })).toBeNull()
    })
    it('缺 requestId → null(没它这条答复配不回是哪张卡)', () => {
      expect(coerceControlMsg({ t: 'permission-reply', runId: RUN, decision: { kind: 'allow-once' } })).toBeNull()
    })
  })

  describe('answer-reply', () => {
    it('runId + requestId + 对象 answer 过', () => {
      roundTripsControl({ t: 'answer-reply', runId: RUN, requestId: REQ, answer: { kind: 'cancel' } as never })
    })
    it('answer 非对象 → null', () => {
      expect(coerceControlMsg({ t: 'answer-reply', runId: RUN, requestId: REQ, answer: 'x' })).toBeNull()
    })
  })

  describe('askpass-reply(P2,N 注入器)', () => {
    it('runId + requestId + 字符串 password 过', () => {
      roundTripsControl({ t: 'askpass-reply', runId: RUN, requestId: REQ, password: 'hunter2' })
    })
    it('password:null(用户取消)也过 —— 这是合法落定,不是缺字段', () => {
      roundTripsControl({ t: 'askpass-reply', runId: RUN, requestId: REQ, password: null })
    })
    it('password 是数字/对象等非字符串非 null → null', () => {
      expect(coerceControlMsg({ t: 'askpass-reply', runId: RUN, requestId: REQ, password: 123 })).toBeNull()
    })
    it('缺 requestId → null', () => {
      expect(coerceControlMsg({ t: 'askpass-reply', runId: RUN, password: 'x' })).toBeNull()
    })
  })

  describe('skills-blobs(A+B,2026-09-03:技能内容按 sha 走独立帧)', () => {
    it('合法的一帧原样过(**不带 runId、不带 cid** —— 它是连接级的)', () => {
      roundTripsControl({ t: 'skills-blobs', blobs: [{ sha: SHA_A, b64: 'aGk=' }, { sha: SHA_B, b64: 'eQ==' }] })
    })
    it('sha 不是 64 位小写 hex → **整帧**拒(它要在节点侧当文件名,这是路径穿越闸)', () => {
      for (const bad of [SHA_A.toUpperCase(), SHA_A.slice(0, 63), `${SHA_A}f`, '../../etc/passwd', '', 42, null])
        expect(coerceControlMsg({ t: 'skills-blobs', blobs: [{ sha: bad, b64: 'aGk=' }] })).toBeNull()
    })
    it('★ 一块坏了拖累整帧 —— 不做"留下好的那几块"(那正是本轮要修的"静默残缺")', () => {
      expect(
        coerceControlMsg({ t: 'skills-blobs', blobs: [{ sha: SHA_A, b64: 'aGk=' }, { sha: 'x', b64: 'aGk=' }] })
      ).toBeNull()
    })
    it('b64 不是非空字符串 → 拒', () => {
      for (const bad of ['', 42, null, undefined, {}])
        expect(coerceControlMsg({ t: 'skills-blobs', blobs: [{ sha: SHA_A, b64: bad }] })).toBeNull()
    })
    it('blobs 不是非空数组 → 拒(空帧没有意义,别让它占一次往返)', () => {
      for (const bad of [[], null, 'x', {}, undefined]) expect(coerceControlMsg({ t: 'skills-blobs', blobs: bad })).toBeNull()
    })
    it('超过 512 块 / 单块 base64 超过 12 MiB → 拒(和 ws 单帧上限对齐)', () => {
      const many = Array.from({ length: 513 }, () => ({ sha: SHA_A, b64: 'aGk=' }))
      expect(coerceControlMsg({ t: 'skills-blobs', blobs: many })).toBeNull()
      const huge = [{ sha: SHA_A, b64: 'a'.repeat(12 * 1024 * 1024 + 1) }]
      expect(coerceControlMsg({ t: 'skills-blobs', blobs: huge })).toBeNull()
    })
  })

  describe('end', () => {
    it('runId 过', () => {
      roundTripsControl({ t: 'end', runId: RUN })
    })
    it('缺 runId → null', () => {
      expect(coerceControlMsg({ t: 'end' })).toBeNull()
    })
  })

  // isWireId 的边界:它同时决定 runId/requestId/userMessageId 认什么。既然是自己写的 charCode
  // 循环(为了躲控制字符正则的二进制陷阱),就得正面钉住它的每条边界。
  describe('isWireId 边界(借 end/rewind 的 runId/userMessageId 探)', () => {
    it('含连字符/冒号的业务 id 照过(uuid、tabId)', () => {
      expect(coerceControlMsg({ t: 'end', runId: 'tab:project-42' })).toEqual({ t: 'end', runId: 'tab:project-42' })
    })
    it('空串拒', () => {
      expect(coerceControlMsg({ t: 'end', runId: '' })).toBeNull()
    })
    it('超过 200 字符拒(挡日志注入/内存放大)', () => {
      expect(coerceControlMsg({ t: 'end', runId: 'a'.repeat(201) })).toBeNull()
    })
    it('含换行/制表符等控制字符拒(挡换行注入)', () => {
      expect(coerceControlMsg({ t: 'end', runId: 'a\nb' })).toBeNull()
      expect(coerceControlMsg({ t: 'end', runId: 'a\tb' })).toBeNull()
      expect(coerceControlMsg({ t: 'end', runId: 'a\x7fb' })).toBeNull()
    })
  })
})

// ── 节点 → 控制面 ─────────────────────────────────────────────────────────────

describe('coerceNodeMsg', () => {
  it('非对象 / 未知 t 一律 null', () => {
    for (const junk of [null, undefined, 'x', 42, []]) expect(coerceNodeMsg(junk)).toBeNull()
    expect(coerceNodeMsg({ t: 'nope' })).toBeNull()
  })

  describe('ack', () => {
    it('合法 cid 过;cid 非法 / 缺失 → null', () => {
      roundTripsNode({ t: 'ack', cid: CID })
      expect(coerceNodeMsg({ t: 'ack', cid: RUN })).toBeNull()
      expect(coerceNodeMsg({ t: 'ack' })).toBeNull()
    })
  })

  describe('event', () => {
    it('event 带 kind(判别字)就过', () => {
      roundTripsNode({ t: 'event', event: { kind: 'assistant-text', runId: RUN, text: 'hi' } as never })
    })
    it('event 缺 kind → null(下游 fanout/isAgentEvent 靠 kind 分派,没它就是垃圾)', () => {
      expect(coerceNodeMsg({ t: 'event', event: { runId: RUN } })).toBeNull()
    })
    it('event 非对象 → null', () => {
      expect(coerceNodeMsg({ t: 'event', event: 'x' })).toBeNull()
    })
  })

  describe('permission-request', () => {
    it('request 带 requestId 就过', () => {
      roundTripsNode({ t: 'permission-request', request: { runId: RUN, requestId: REQ, tool: 'Bash' } as never })
    })
    it('request 缺 requestId → null(没它人答完配不回这次调用,权限管线就断了)', () => {
      expect(coerceNodeMsg({ t: 'permission-request', request: { runId: RUN, tool: 'Bash' } })).toBeNull()
    })
  })

  describe('answer-request', () => {
    it('question 带 requestId 就过', () => {
      roundTripsNode({ t: 'answer-request', question: { runId: RUN, requestId: REQ, questions: [] } as never })
    })
    it('question 缺 requestId → null', () => {
      expect(coerceNodeMsg({ t: 'answer-request', question: { runId: RUN } })).toBeNull()
    })
  })

  describe('askpass-request(P2,N 注入器)', () => {
    it('info 带 requestId 就过(深校验不归这一层,见代码里的注释)', () => {
      roundTripsNode({
        t: 'askpass-request',
        info: { runId: RUN, requestId: REQ, commandPreview: 'sudo whoami', attempt: 1, maxAttempts: 3 } as never
      })
    })
    it('info 缺 requestId → null', () => {
      expect(coerceNodeMsg({ t: 'askpass-request', info: { runId: RUN } })).toBeNull()
    })
    it('info 非对象 → null', () => {
      expect(coerceNodeMsg({ t: 'askpass-request', info: 'x' })).toBeNull()
    })
  })

  // 2026-09-09 加 `sync` 档时建的。⚠️ 在那之前 `host-exec-request` 这一支**一条 coerce 测试
  // 都没有** —— `command` 的长度闸、`why` 的长度闸、`background` 的类型闸都还没人守着,那是
  // 早就有的债,这一组只补了 `sync` 这一位,别当成整支都覆盖了。
  describe('host-exec-request', () => {
    const base = { t: 'host-exec-request' as const, runId: RUN, requestId: REQ, command: 'npm run e2e' }

    it('不带 sync 就过(缺席 = refresh,是改动之前的唯一形状)', () => {
      roundTripsNode({ ...base })
    })

    it.each(['refresh', 'reuse'] as const)('sync=%s 原样过', (sync) => {
      roundTripsNode({ ...base, sync })
    })

    // ★ 和 `background` 同规矩:形状不对的信封**整条拒**,不是"丢掉这个字段照跑"。判据写成
    //   白名单(只认两个字面量)——节点侧的 zod 已经挡过合法值,能带着野值走到这一层的只有
    //   伪造的消息,那时"拒"比"当成 refresh 跑一趟"更该发生。
    it.each([
      ['以后可能加的新档', 'incremental'],
      ['大小写不对', 'Reuse'],
      ['空串', ''],
      ['布尔', true],
      ['数字', 1],
      ['null', null],
      ['对象', { sync: 'reuse' }]
    ])('★ sync 是 %s → 整条 null', (_why, sync) => {
      expect(coerceNodeMsg({ ...base, sync })).toBeNull()
    })

    // ★ 2026-10-10 补的:`artifacts` 曾经在这一层(以及 serve.ts 发帧 / remote-client.ts 转给
    //   runner 那两处)被原地漏掉 —— 字段值从 agent 嘴里出来就没再往下传,collectArtifacts
    //   从未被调用,图片/文本附件全部静默消失,连「命中 0 个」的 note 都看不到。三处都要补,
    //   这里只守这一层的信封。
    it('带 artifacts 原样过', () => {
      roundTripsNode({ ...base, artifacts: ['e2e/shots/*.png', '.selena-out/*.json'] })
    })

    it('不带 artifacts 就过(缺席 = 一个都不带,同改动之前)', () => {
      roundTripsNode({ ...base })
    })

    // 和 sync/background 不同规矩:`artifacts` 不是判别式枚举,形状坏了按 `coerceArtifactGlobs`
    // 的规矩**丢这个字段**,不是整条拒 —— 一条命令不该因为附件参数畸形就整个跑不起来。
    it.each([
      ['不是数组', 'e2e/shots/*.png'],
      ['数字', 1],
      ['null', null]
    ])('★ artifacts 是 %s → 字段被丢,其余照过', (_why, artifacts) => {
      expect(coerceNodeMsg({ ...base, artifacts })).toEqual(base)
    })
  })

  describe('result', () => {
    it('ok:true 带 value 过;不带 value(interrupt/set-* 那些无返回值的)也过', () => {
      roundTripsNode({ t: 'result', cid: CID, ok: true, value: { some: 'thing' } })
      roundTripsNode({ t: 'result', cid: CID, ok: true })
    })
    it('ok:false 带 error 过', () => {
      roundTripsNode({ t: 'result', cid: CID, ok: false, error: 'boom' })
    })
    it('ok:false 但缺 error → null(失败必须带原因,否则调用方只能挂着)', () => {
      expect(coerceNodeMsg({ t: 'result', cid: CID, ok: false })).toBeNull()
    })
    it('ok 非布尔 → null', () => {
      expect(coerceNodeMsg({ t: 'result', cid: CID, ok: 'yes' })).toBeNull()
    })
    it('cid 非法(太长)→ null', () => {
      expect(coerceNodeMsg({ t: 'result', cid: RUN, ok: true })).toBeNull()
    })
  })

  describe('state(同步 getter 的唯一数据源:缺席 = 别动缓存)', () => {
    it('只带 runId(什么都没变)也是合法的 state', () => {
      roundTripsNode({ t: 'state', runId: RUN })
    })
    it('sessionId 可以是字符串', () => {
      roundTripsNode({ t: 'state', runId: RUN, sessionId: 'sess-abc' })
    })
    it('sessionId 可以显式为 null(表示「还没有」,和「没变」区分)', () => {
      roundTripsNode({ t: 'state', runId: RUN, sessionId: null })
    })
    it('effort / ultra 带上就过', () => {
      roundTripsNode({ t: 'state', runId: RUN, effort: 'xhigh', ultra: true })
    })
    it('sessionId 是非法 wire id(含控制字符)→ null(别把脏 id 缓存进同步 getter)', () => {
      expect(coerceNodeMsg({ t: 'state', runId: RUN, sessionId: 'a\nb' })).toBeNull()
    })
    it('effort 不在枚举 → null', () => {
      expect(coerceNodeMsg({ t: 'state', runId: RUN, effort: 'ultra' })).toBeNull()
    })
    it('ultra 非布尔 → null', () => {
      expect(coerceNodeMsg({ t: 'state', runId: RUN, ultra: 'yes' })).toBeNull()
    })
    // mode 是远程会话里「模型自己调 EnterPlanMode/ExitPlanMode」传回控制面的唯一通路。
    it('mode 带上就过(四档都认)', () => {
      for (const mode of ['manual', 'edit', 'plan', 'auto'] as const) roundTripsNode({ t: 'state', runId: RUN, mode })
    })
    it('mode 不在枚举 → null', () => {
      expect(coerceNodeMsg({ t: 'state', runId: RUN, mode: 'bypass' })).toBeNull()
    })
    it('★ alive:false(那头的进程没了)原样过', () => {
      roundTripsNode({ t: 'state', runId: RUN, sessionId: 'sess-abc', alive: false })
    })
    // 协议里只有「死了」这一个说法,没有「活着」。别的值当没带,同一条里的其它字段照收 ——
    // 整条拒会把 sessionId 一起丢掉,而那正是重建时要接的那一段。
    it('alive 是 false 以外的任何值 → 当没带,这条 state 照收', () => {
      for (const alive of [true, 'no', 0, null])
        expect(coerceNodeMsg({ t: 'state', runId: RUN, sessionId: 'sess-abc', alive })).toEqual({ t: 'state', runId: RUN, sessionId: 'sess-abc' })
    })
  })

  describe('raw-log', () => {
    it('entries 是数组就过;非对象元素被滤掉', () => {
      expect(coerceNodeMsg({ t: 'raw-log', runId: RUN, entries: [{ a: 1 }, 'x', 3] })).toEqual({ t: 'raw-log', runId: RUN, entries: [{ a: 1 }] })
    })
    it('空数组合法(rawLog 可以为空)', () => {
      roundTripsNode({ t: 'raw-log', runId: RUN, entries: [] })
    })
    it('entries 非数组 → null', () => {
      expect(coerceNodeMsg({ t: 'raw-log', runId: RUN, entries: 'x' })).toBeNull()
    })
  })

  describe('fatal', () => {
    it('runId + 字符串 error 过', () => {
      roundTripsNode({ t: 'fatal', runId: RUN, error: 'SDK crashed' })
    })
    it('error 非字符串 → null', () => {
      expect(coerceNodeMsg({ t: 'fatal', runId: RUN, error: { boom: true } })).toBeNull()
    })
  })

  describe('skills-missing(B 的自愈闸:节点说「这几块我没有」)', () => {
    it('一串合法 sha 原样过(单向、无 runId、无相关性 id)', () => {
      roundTripsNode({ t: 'skills-missing', shas: [SHA_A, SHA_B] })
    })
    it('里面混进一个不是 sha 的 → 整条拒(控制面照它删记账,不能按半信半疑的表删)', () => {
      expect(coerceNodeMsg({ t: 'skills-missing', shas: [SHA_A, 'nope'] })).toBeNull()
    })
    it('空数组 / 非数组 / 超过 2000 条 → 拒', () => {
      expect(coerceNodeMsg({ t: 'skills-missing', shas: [] })).toBeNull()
      expect(coerceNodeMsg({ t: 'skills-missing', shas: 'x' })).toBeNull()
      expect(coerceNodeMsg({ t: 'skills-missing', shas: Array.from({ length: 2001 }, () => SHA_A) })).toBeNull()
    })
  })
})
