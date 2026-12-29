// 手机上一段对话长什么样。
//
// 值钱的是**两条来源必须一致**:冷底稿(磁盘上渲染层的 ChatItem[])和实时事件流,
// 两处的 `kind` 名字不一样(`assistant` vs `assistant-text`),混起来的后果是整段历史空白 ——
// 而界面上看着就像"这段对话本来就没内容"。

import { describe, it, expect } from 'vitest'
import { linesFromLog, pushEvent, MAX_LINES, MAX_LINE, CLIPPED_TAIL, type Line } from './chat-lines'

// ⚠️ 不能直接把 `pushEvent` 传给 `reduce` —— `reduce` 的回调会多传 index/array,
//    `pushEvent` 现在第三个参数是 `maxLines`,直接传函数引用会让 index 顶替 maxLines
//    (就是 `['1','2','3'].map(parseInt)` 那个经典坑),第一条事件会被 `trim(ls, 0)` 砍空。
const feed = (evs: Array<Record<string, unknown>>, from: Line[] = []): Line[] => evs.reduce((acc, ev) => pushEvent(acc, ev), from)

describe('实时事件 → 行', () => {
  it('用户说的、她说的,各成一行', () => {
    expect(feed([{ kind: 'user', text: '帮我看看' }, { kind: 'assistant-text', text: '好的' }])).toEqual([
      { who: 'me', text: '帮我看看' },
      { who: 'her', text: '好的' }
    ])
  })

  it('流式 delta 累加进同一行,最后被权威版本定稿', () => {
    const lines = feed([
      { kind: 'assistant-delta', text: '我先' },
      { kind: 'assistant-delta', text: '看一下' },
      { kind: 'assistant-text', text: '我先看一下文件。' }
    ])
    // ★ 定稿不能变成第二条气泡 —— 那会让同一句话出现两遍
    expect(lines).toEqual([{ who: 'her', text: '我先看一下文件。' }])
  })

  // ★★ 2026-09-21 电脑端那条真机 bug 的手机侧(一条长会话,jsonl line 10402-10406)。
  //    她说到一半用户在电脑上插话,main 把那句作为 `user` 事件广播过来 —— `me` 行就插在她
  //    那条还在流的正文后面。只看最后一行的话,后面的 delta 会另起一行:同一段话两份,
  //    前半截还永远停在 live 上(不走 markdown)。插话不是内容块的边界。
  it('★★ 她说到一半插话 ⇒ 后续 delta 仍接同一行,定稿也定在那一行', () => {
    const lines = feed([
      { kind: 'assistant-delta', text: '两个 commit 都在本地分支,' },
      { kind: 'user', text: 'pre rta也没有了' },
      { kind: 'assistant-delta', text: '都没 push。' },
      { kind: 'assistant-text', text: '两个 commit 都在本地分支,都没 push。' }
    ])
    expect(lines).toEqual([
      { who: 'her', text: '两个 commit 都在本地分支,都没 push。' },
      { who: 'me', text: 'pre rta也没有了' }
    ])
  })

  // 同上,思考那一路:插话不该让「思考中…」变成两个点,收尾也得收到原来那一行上。
  it('★ 思考中插话 ⇒ 不另起第二个点,thinking-stop 仍收原来那行', () => {
    const lines = feed([
      { kind: 'thinking-start' },
      { kind: 'user', text: '顺便看下 pre' },
      { kind: 'thinking-start' },
      { kind: 'thinking-stop' }
    ])
    expect(lines).toEqual([
      { who: 'think', text: '思考完了' },
      { who: 'me', text: '顺便看下 pre' }
    ])
  })

  // 反面 —— 只跨 `me` 行。工具一开就说明那个 text block 到头了,之后的 delta 是新的一段。
  it('★ 工具行插在中间时照旧另起一行', () => {
    const lines = feed([
      { kind: 'assistant-delta', text: '我先看一眼文件。' },
      { kind: 'tool', status: 'start', toolUseId: 'tu1', tool: 'Read', label: '读文件' },
      { kind: 'assistant-delta', text: '看完了,是这样:' }
    ])
    expect(lines.filter((l) => l.who === 'her')).toHaveLength(2)
  })

  // ★ 2026-09-18 断网丢内容那条的手机侧。断流报错改走 notice(见 agent-translate)之后,
  //   流出来的正文留在原地、并且**必须摘掉 live** —— live 的行不走 markdown(chat-view.ts:377),
  //   不摘的话她写的表格和代码块会永远以裸文本留在手机上。
  //   同时打 `orphan`:没等到 assistant-text 就被封口 = 权威版本没来 = 这段进不了 jsonl,
  //   模型下一轮看不见它。判据和电脑端 `sealItem` 是同一个。
  it('notice 给还在流的正文封口:内容留下,live 摘掉,标上「只有你看得见」', () => {
    const lines = feed([
      { kind: 'assistant-delta', text: '| 键 | 动作 |\n' },
      { kind: 'assistant-delta', text: '|---|---|\n' },
      { kind: 'notice', level: 'error', text: '这一轮说到一半断了(服务端出错了)。' }
    ])
    expect(lines).toEqual([
      { who: 'her', text: '| 键 | 动作 |\n|---|---|\n', orphan: true },
      { who: 'note', text: '这一轮说到一半断了(服务端出错了)。' }
    ])
  })

  // 反面:权威版本按时来了 —— 这段进了 jsonl,模型看得见,**不许**标。
  // 标错的代价和不标一样坏:用户会把她明明记得的话当成她不知道的,于是每轮都复述一遍。
  it('正常收尾的正文不标「只有你看得见」', () => {
    const lines = feed([
      { kind: 'assistant-delta', text: '我先' },
      { kind: 'assistant-text', text: '我先看一下文件。' },
      { kind: 'notice', level: 'info', text: '这一轮完了' }
    ])
    expect(lines[0]).toEqual({ who: 'her', text: '我先看一下文件。' })
  })

  // 冷底稿那条路:标跟着盘上的 `orphaned` 走。不带过来的话同一段话在电脑上标着、手机上不标,
  // 而手机正是最容易在这儿接着往下问的那块屏。
  it('冷底稿把 orphaned 带成 orphan', () => {
    expect(linesFromLog([{ id: 1, kind: 'assistant', text: '半截话', orphaned: true }])).toEqual([
      { who: 'her', text: '半截话', orphan: true }
    ])
    expect(linesFromLog([{ id: 1, kind: 'assistant', text: '完整的话' }])).toEqual([{ who: 'her', text: '完整的话' }])
  })

  // ★ 2026-11-24:出口网络被拦(HTTP 403)在手机上只剩一句猜的人话,把真相说清的原文只在电脑
  //   「详情」里。实时和冷底稿两条路都得带 —— 只修一条,同一条报错刚发生时有详情、重开就没了。
  it('notice 的 detail 跟到手机行上(实时 + 冷底稿),空白的不带', () => {
    const raw = "assistant error=invalid_request raw=API Error: Request blocked before it reached Anthropic's API (HTTP 403)"
    expect(feed([{ kind: 'notice', level: 'error', text: '断了', detail: raw }])).toEqual([{ who: 'note', text: '断了', detail: raw }])
    expect(linesFromLog([{ id: 1, kind: 'notice', level: 'error', text: '断了', detail: raw }])).toEqual([{ who: 'note', text: '断了', detail: raw }])
    expect(feed([{ kind: 'notice', level: 'info', text: '一句', detail: '  ' }])).toEqual([{ who: 'note', text: '一句' }])
  })

  // think 那行的收尾归 thinking-stop,notice 别去动它(摘了 live 只会留下一个不动的「思考中…」)。
  it('notice 不动正在思考的那行', () => {
    const lines = feed([{ kind: 'thinking-start' }, { kind: 'notice', level: 'warn', text: '等了 40 秒还没开始回' }])
    expect(lines[0]).toEqual({ who: 'think', text: '思考中…', live: true })
  })

  // ★★ **这条用例原来在验一个不存在的字段**:它喂的是 `phase: 'start'`,而 AgentEvent 里
  //    那个字段叫 **`status`**(agent-translate.ts 发的就是 `status`)。于是"照着代码写的"
  //    用例和"照着代码写的"实现互相印证,而**手机上一条工具行都没画出来过**(用户报
  //    「看不到操作详情」有一半是这个)。字段名这件事现在由这条用例钉着。
  it('工具:start 起一张卡(带命令),done 就地补上输出 —— 不是新起一行', () => {
    const lines = feed([
      { kind: 'tool', status: 'start', toolUseId: 'u1', tool: 'Bash', label: '跑命令', detail: 'npm run build', brief: '重新构建' },
      { kind: 'tool', status: 'done', toolUseId: 'u1', tool: 'Bash', label: '跑命令', output: 'built in 8.6s' }
    ])
    expect(lines).toHaveLength(1)
    expect(lines[0]!.who).toBe('tool')
    expect(lines[0]!.tool).toMatchObject({
      id: 'u1',
      name: 'Bash',
      label: '跑命令',
      brief: '重新构建',
      command: 'npm run build',
      output: 'built in 8.6s',
      running: false
    })
  })

  it('工具:同一条 start 来两遍只有一张卡(补齐和实时会交叉)', () => {
    const ev = { kind: 'tool', status: 'start', toolUseId: 'u1', tool: 'Read', label: '读文件' }
    expect(feed([ev, ev])).toHaveLength(1)
  })

  // ★ 只拿到后半截也要留一行 —— 悄悄丢掉等于那件事没发生过。
  it('工具:只收到 done(start 被补齐窗口漏掉)也留一张卡', () => {
    const lines = feed([{ kind: 'tool', status: 'done', toolUseId: 'u9', tool: 'Bash', label: '跑命令', output: 'x', isError: true }])
    expect(lines[0]!.tool).toMatchObject({ id: 'u9', label: '跑命令', isError: true, running: false })
  })

  it('工具:改文件那种给出文件名、改了几处和一小段 diff', () => {
    const lines = feed([
      {
        kind: 'tool',
        status: 'start',
        toolUseId: 'u2',
        tool: 'Edit',
        label: '改文件',
        change: { filePath: '/p/src/a.ts', hunks: [{ oldText: 'const a = 1', newText: 'const a = 2' }] }
      }
    ])
    expect(lines[0]!.tool!.files).toEqual([{ path: '/p/src/a.ts', hunks: 1 }])
    expect(lines[0]!.tool!.diff).toBe('-const a = 1\n+const a = 2')
  })

  // ★ 真 diff,不是"旧的全标 -、新的全标 +"——往一段文本中间插一行,只有插的那行该标 `+`,
  //   前后没动过的行原样带上下文(` ` 前缀),不该被牵连成假的 `-`/`+`。
  it('工具:插入一行只标那一行,前后原样的当上下文带出来', () => {
    const lines = feed([
      {
        kind: 'tool',
        status: 'start',
        toolUseId: 'u3',
        tool: 'Edit',
        label: '改文件',
        change: { filePath: '/p/src/a.ts', hunks: [{ oldText: 'a\nb\nc', newText: 'a\nx\nb\nc' }] }
      }
    ])
    expect(lines[0]!.tool!.diff).toBe(' a\n+x\n b\n c')
  })

  // ★ 多个 hunk(比如 MultiEdit 改了文件里不相邻的几处)之间要有分隔,不能悄悄接成一段。
  it('工具:多个 hunk 之间插一条分隔', () => {
    const lines = feed([
      {
        kind: 'tool',
        status: 'start',
        toolUseId: 'u4',
        tool: 'MultiEdit',
        label: '改文件',
        change: {
          filePath: '/p/src/a.ts',
          hunks: [
            { oldText: 'a', newText: 'A' },
            { oldText: 'z', newText: 'Z' }
          ]
        }
      }
    ])
    expect(lines[0]!.tool!.diff).toBe('-a\n+A\n@⋯\n-z\n+Z')
  })

  // ★★ "查看完整 diff" 用的是另一份数据(`diffFull`),不折叠未变段、上下文不限 2 行 ——
  //    和时间线预览(`diff`)故意不一样。这是 2026-10-18 用户报的"点开看到的还是预览那套
  //    折叠规则,不是真正的完整 diff"的修复:之前两边共用同一个 `diff` 字段。
  it('工具:diffFull 不折叠未变段,diff(预览)会折', () => {
    // 改动在两头、未变段夹在中间,这样它才会落进 `lcsRows` 的折叠范围 ——
    // 纯前缀/后缀差异不会触发折叠(那段根本没进 lcsRows,折叠只管中段)。
    const unchanged = Array.from({ length: 20 }, (_, i) => `line${i}`).join('\n')
    const oldText = `OLD_HEAD\n${unchanged}\nOLD_TAIL`
    const newText = `NEW_HEAD\n${unchanged}\nNEW_TAIL`
    const lines = feed([
      {
        kind: 'tool',
        status: 'start',
        toolUseId: 'u5',
        tool: 'Edit',
        label: '改文件',
        change: { filePath: '/p/src/b.ts', hunks: [{ oldText, newText }] }
      }
    ])
    const diff = lines[0]!.tool!.diff!
    const diffFull = lines[0]!.tool!.diffFull!
    expect(diff).toContain('⋯') // 预览折叠了中间那一长串未变行
    expect(diffFull).not.toContain('⋯')
    expect(diffFull.split('\n').filter((l) => l.startsWith(' ')).length).toBe(20) // 20 行上下文一行没少
  })

  // ★★ 多个 hunk 时 diffFull 把 oldText/newText 各自拼成一整段再跑一次 diff(照抄桌面端
  //    `buildToolDetail`),不是像预览那样按 hunk 分别跑再拿 `@⋯` 接起来。
  it('工具:多个 hunk 时 diffFull 拼成一整段,不用分隔符', () => {
    const lines = feed([
      {
        kind: 'tool',
        status: 'start',
        toolUseId: 'u6',
        tool: 'MultiEdit',
        label: '改文件',
        change: {
          filePath: '/p/src/a.ts',
          hunks: [
            { oldText: 'a', newText: 'A' },
            { oldText: 'z', newText: 'Z' }
          ]
        }
      }
    ])
    expect(lines[0]!.tool!.diffFull).toBe('-a\n-z\n+A\n+Z')
  })

  // ★★ Read 的路径在**另一个字段**(`fileRef`,不是 `change`)。少认这一边的后果不是
  //    "卡上少一行字",而是那个文件在手机上**看得见点不开** —— `files` 这一列正是
  //    `data-file` 按钮的来源,而主进程的授权集合早就把 fileRef 收进去了。
  it('读文件那种也给出文件行(路径在 fileRef 里)', () => {
    const lines = feed([
      { kind: 'tool', status: 'start', toolUseId: 'r1', tool: 'Read', label: '读文件', fileRef: { filePath: '/p/src/a.ts', startLine: 12, endLine: 40 } }
    ])
    expect(lines[0]!.tool!.files).toEqual([{ path: '/p/src/a.ts', startLine: 12, endLine: 40 }])
  })

  it('整份读完的没有行号(不硬凑一个 1)', () => {
    const lines = feed([{ kind: 'tool', status: 'start', toolUseId: 'r2', tool: 'Read', label: '读文件', fileRef: { filePath: '/p/a.ts' } }])
    expect(lines[0]!.tool!.files).toEqual([{ path: '/p/a.ts' }])
  })

  // ★ 两个字段同时在时以 `change` 为准:那是"她改了什么",比"她读过"更该被印出来,
  //   而且 hunks/created 只有 change 那边有。
  it('change 和 fileRef 都在时听 change 的', () => {
    const lines = feed([
      {
        kind: 'tool',
        status: 'start',
        toolUseId: 'm1',
        tool: 'Edit',
        label: '改文件',
        change: { filePath: '/p/changed.ts', hunks: [{ oldText: 'a', newText: 'b' }] },
        fileRef: { filePath: '/p/read.ts', startLine: 9 }
      }
    ])
    expect(lines[0]!.tool!.files).toEqual([{ path: '/p/changed.ts', hunks: 1 }])
  })

  // ★ 别的工具的 `detail` 是原始入参,拿它当"命令"会让人以为她跑了一条根本不存在的命令。
  it('只有 Bash 的 detail 算命令', () => {
    const lines = feed([{ kind: 'tool', status: 'start', toolUseId: 'u3', tool: 'Read', label: '读文件', detail: '{"file":"a.ts"}' }])
    expect(lines[0]!.tool!.command).toBeUndefined()
  })

  // ⚠️ 这条原来断言"思考/todos 不进小屏" —— **那条定稿 2026-08-05 被用户推翻了**
  //   (原话:"我希望思考节点也画出来,你再看看是否还有电脑端显示的其他类型的节点手机端
  //   没有,也补上")。现在钉的是**确实不该进时间线**的那几种:token 计数、会话元数据、
  //   标题、忙闲 —— 它们都不回答"她刚做了什么"。空清单也不该起一个空节点。
  it('token 计数 / 会话元数据 / 标题 / 忙闲 都不进时间线', () => {
    expect(feed([{ kind: 'usage' }, { kind: 'session', sessionId: 's' }, { kind: 'title', title: 't' }, { kind: 'busy', busy: true }])).toEqual([])
  })

  // ★ 补齐时绝不能"多补一点保险" —— 这条把那个前提写死
  it('同一条事件放两遍就会多一行(不幂等,是设计如此)', () => {
    const ev = { kind: 'user', text: '同一句' }
    expect(feed([ev, ev])).toHaveLength(2)
  })

  it('行数有上限,砍的是最老的', () => {
    const lines = feed(Array.from({ length: MAX_LINES + 30 }, (_, i) => ({ kind: 'user', text: `第${i}句` })))
    expect(lines).toHaveLength(MAX_LINES)
    expect(lines[lines.length - 1]!.text).toBe(`第${MAX_LINES + 29}句`)
  })

  // ★ tab-log.ts 的权威日志需要撑到 LOG_MAX_LINES(2000)才接得住 chat.earlier 的翻页 ——
  //   这条钉住"传了更大的 maxLines 就该撑到那个数",防止 trim() 的上限又被悄悄焊死回 800。
  it('传第三个参数 maxLines,上限跟着它走,不再锁死在 MAX_LINES', () => {
    const CUSTOM = 2000
    const lines = Array.from({ length: CUSTOM + 50 }, (_, i) => ({ kind: 'user', text: `第${i}句` })).reduce(
      (acc: Line[], ev) => pushEvent(acc, ev, CUSTOM),
      [] as Line[]
    )
    expect(lines).toHaveLength(CUSTOM)
    expect(lines[lines.length - 1]!.text).toBe(`第${CUSTOM + 49}句`)
  })
})

describe('冷底稿 → 行', () => {
  // ★ 这条就是那个坑:渲染层存的是 `assistant`,事件流里是 `assistant-text`
  it('认渲染层的 kind(assistant),不是事件流的', () => {
    expect(linesFromLog([{ kind: 'assistant', text: '存在盘上的那句' }])).toEqual([{ who: 'her', text: '存在盘上的那句' }])
  })

  // ⚠️ **这一条只对内存里那份成立,别拿它当"接缝已经修好了"的证据。**
  //    2026-08-17 修重复节点时加的就是这个分支,它当时绿着 —— 因为这里直接构造了
  //    `streaming: true`,而**盘上不存在这个形状**:渲染层落盘走 `sealLog`,它对每条流式中的
  //    assistant/thinking 写死 `streaming: false`(chat-log.ts,那么做是对的)。于是生产里这个
  //    分支恒假,用户 2026-08-19 又拍到同一张截图(半截一张卡 + 完整一张卡)。
  //    · 落盘之后到底长什么样:renderer/src/chat-log.test.ts 的「★ 落盘之后那条半截线读成了定稿」
  //    · 接缝真正的修法:main/phone-chat.ts 的 `reopenTail`(按"补齐序列首条是否在续写尾部"判)
  it('内存里那份带 streaming:true 时才标 live(⚠️ 盘上不是这个形状)', () => {
    const cold = linesFromLog([{ kind: 'assistant', text: '半截话', streaming: true }])
    expect(cold).toEqual([{ who: 'her', text: '半截话', live: true }])
    expect(feed([{ kind: 'assistant-delta', text: '续' }], cold)).toEqual([{ who: 'her', text: '半截话续', live: true }])
  })

  it('用户那条只有图没有字时,说一句有图', () => {
    expect(linesFromLog([{ kind: 'user', text: '', images: 2 }])).toEqual([{ who: 'me', text: '🖼 2 张图' }])
  })

  // ★ 持久化之后 imageData 里只剩 {mediaType,id} 引用 —— 那个 id 正是远程 /img/<id> 要的。
  it('冷底稿里的图能给出 content-id', () => {
    const got = linesFromLog([
      { kind: 'user', text: '看这个', imageData: [{ mediaType: 'image/png', id: 'a'.repeat(64) + '.png' }] }
    ])
    expect(got).toEqual([{ who: 'me', text: '看这个', images: ['a'.repeat(64) + '.png'] }])
  })

  // ★ 实时事件里**只有张数**(AgentEvent 的形状),不假装有图 —— 这条把那个边界钉住,
  //   免得下次有人以为"手机上刚发的图看不见"是 bug。
  it('实时的 user 事件只说张数,不编造 id', () => {
    expect(feed([{ kind: 'user', text: '', images: 3 }])).toEqual([{ who: 'me', text: '🖼 3 张图' }])
  })

  it('只有图没有字的行不会被过滤掉', () => {
    const got = linesFromLog([{ kind: 'user', text: '', imageData: [{ id: 'b'.repeat(64) + '.jpg' }] }])
    expect(got).toHaveLength(1)
    expect(got[0]!.images).toHaveLength(1)
  })

  it('坏数据不炸(盘上的东西一律 UNTRUSTED)', () => {
    expect(linesFromLog([null, 'x', 42, {}, { kind: 'user' }, { kind: 'assistant', text: 5 }])).toEqual([])
  })

  // ★★ 这是这个文件里最值钱的不变式(同一轮在"刚发生"和"重启后"必须长一个样)。
  //    ⚠️ **它原来是空对空地绿着**:live 那边喂的是不存在的 `phase`、cold 那边的工具项
  //    没有 `toolUseId` —— 两边都产出零行工具卡,于是"一致"这件事被验成了"都没有"。
  it('两条来源对同一轮给出同样的行(含工具卡)', () => {
    const change = { filePath: '/p/src/home.tsx', hunks: [{ oldText: '旧', newText: '新' }] }
    const live = feed([
      { kind: 'user', text: '帮我改首页' },
      { kind: 'tool', status: 'start', toolUseId: 'u1', tool: 'Edit', label: '改文件', brief: '改标题', change },
      { kind: 'tool', status: 'done', toolUseId: 'u1', tool: 'Edit', label: '改文件' },
      { kind: 'assistant-text', text: '改好了' }
    ])
    const cold = linesFromLog([
      { kind: 'user', text: '帮我改首页' },
      { kind: 'tool', toolUseId: 'u1', tool: 'Edit', label: '改文件', brief: '改标题', change, done: true },
      { kind: 'assistant', text: '改好了' }
    ])
    expect(cold).toEqual(live)
    expect(cold[1]!.tool).toMatchObject({ files: [{ path: '/p/src/home.tsx', hunks: 1 }], running: false })
  })

  // ★ 翻昨天那段对话时,Read 的文件也得点得开 —— 冷底稿这一支同样要认 fileRef
  //   (落盘的 ChatItem 里有这个字段,见 renderer/chat-log.ts)。
  it('冷底稿里 Read 的文件行也在', () => {
    const cold = linesFromLog([
      { kind: 'tool', toolUseId: 'r1', tool: 'Read', label: '读文件', fileRef: { filePath: '/p/src/a.ts', startLine: 12, endLine: 40 }, done: true }
    ])
    expect(cold[0]!.tool!.files).toEqual([{ path: '/p/src/a.ts', startLine: 12, endLine: 40 }])
  })

  // ★ 盘上的东西一律 UNTRUSTED:旧日志/手写种子可能没有 toolUseId,而"少一个字段就整行
  //   不画"正是这个仓最忌的静默失效(界面上看着像那一轮什么都没做)。
  it('冷底稿里缺 toolUseId 也照样画出那张卡', () => {
    const got = linesFromLog([{ kind: 'tool', label: '新建文件' }])
    expect(got).toHaveLength(1)
    expect(got[0]!.tool).toMatchObject({ label: '新建文件' })
    expect(got[0]!.tool!.id).toBeTruthy()
  })

  it('冷底稿里跑到一半的工具卡仍然是"在跑"(重启后打开也该看见那颗在脉冲)', () => {
    const got = linesFromLog([{ kind: 'tool', toolUseId: 'u2', tool: 'Bash', label: '跑命令', detail: 'sleep 9' }])
    expect(got[0]!.tool).toMatchObject({ command: 'sleep 9', running: true })
  })

  it('实时事件带 imageIds 时画真图,不再说「N 张图」', () => {
    const id = 'c'.repeat(64) + '.png'
    expect(feed([{ kind: 'user', text: '', images: 1, imageIds: [id] }])).toEqual([{ who: 'me', text: '', images: [id] }])
  })
})

// ── 2026-08-05:补齐电脑端有、手机端没有的节点(用户点名要"思考节点也画出来")──────
describe('思考 / 清单 / 一轮结束 / 元信息', () => {
  it('思考:start 起一个在跑的节点,stop 就地收尾(不是新起一行)', () => {
    const lines = feed([{ kind: 'thinking-start' }, { kind: 'thinking-stop' }])
    expect(lines).toEqual([{ who: 'think', text: '思考完了' }])
  })

  it('思考:一轮里连着来两条 start 只有一个点', () => {
    expect(feed([{ kind: 'thinking-start' }, { kind: 'thinking-start' }])).toHaveLength(1)
  })

  // P1-3(设计文档)——写 pushEvent 的穷尽性 switch 时
  // 顺手发现:非流式/续读路径会一次性派发一整块 `{ kind: 'thinking' }`(main/agent-translate.ts
  // 的 `translateSdkMessage`),不走 thinking-start/delta/stop 那条流式分支——这条实时事件之前
  // 是漏接的,和文件头「tool 事件判错字段名一条工具行都没画出来过」是同一种失效,只是这次是
  // 穷尽性检查自己揪出来的。补上之后至少画出"她想过"这件事(正文依旧不露,同其余思考节点)。
  it('思考:非流式的一整块 thinking 事件也要画出来(不是只有 start/stop 才算)', () => {
    expect(feed([{ kind: 'thinking', text: '一大段隐藏的推理', uuid: 'u1' }])).toEqual([{ who: 'think', text: '思考完了' }])
  })

  it('思考:先 start 再来一整块 thinking(而不是 stop),就地收尾不新起一行', () => {
    expect(feed([{ kind: 'thinking-start' }, { kind: 'thinking', text: '嗯', uuid: 'u1' }])).toEqual([
      { who: 'think', text: '思考完了' }
    ])
  })

  // ★ 正文拿不到(CLI 藏了),所以 delta 刻意不接 —— 接了只会让这个节点一个字一个字地抖。
  it('思考:delta 不进时间线', () => {
    expect(feed([{ kind: 'thinking-start' }, { kind: 'thinking-delta', text: '嗯' }])).toEqual([
      { who: 'think', text: '思考中…', live: true }
    ])
  })

  // ★ 冷底稿**有时长**(渲染层落盘时算好的),所以它说得比实时那条具体。
  it('冷底稿的思考带上"多久"', () => {
    expect(linesFromLog([{ kind: 'thinking', text: 'x', seconds: 12.4 }])).toEqual([{ who: 'think', text: '思考了 12 秒' }])
  })

  // ★★ 长清单**一条都不能少**。这里原来断言"超过 8 条截断" —— 而截断发生在算 done/total
  //    之前,于是用户 2026-08-13 报的那件事:同一份清单电脑端 21/22、PWA 8/8(前 8 条恰好
  //    都做完了)。少几行是显示问题(手机端折叠着,见 chat-view.ts),假的完成度是骗人。
  it('★★ 清单快照:认 content/status,坏数据扔掉,长清单一条不少', () => {
    const todos = [
      { content: '第一件', status: 'completed' },
      { content: '第二件', status: 'in_progress' },
      null,
      { status: 'pending' },
      ...Array.from({ length: 20 }, (_, i) => ({ content: `多的 ${i}`, status: 'pending' }))
    ]
    const l = feed([{ kind: 'todos', todos }])[0]!
    expect(l.who).toBe('todos')
    expect(l.todos).toHaveLength(22)
    expect(l.todos![0]).toEqual({ text: '第一件', status: 'completed' })
    expect(l.todos!.at(-1)).toEqual({ text: '多的 19', status: 'pending' })
  })

  // 上限还在,只是退成了纯防御(和 MAX_LINES 一个性质):模型再怎么疯也不会把一份
  // 几百条的清单塞过网络。
  it('清单仍有一个防御上限(200 条)', () => {
    const todos = Array.from({ length: 260 }, (_, i) => ({ content: `第 ${i} 件`, status: 'pending' }))
    expect(feed([{ kind: 'todos', todos }])[0]!.todos).toHaveLength(200)
  })

  it('空清单不起节点(空卡片会让人以为清单被清空了)', () => {
    expect(feed([{ kind: 'todos', todos: [] }])).toEqual([])
  })

  it('一轮结束:成了绿、没成红,没给摘要时有兜底文案', () => {
    expect(feed([{ kind: 'result', ok: true, summary: '改完了' }])[0]).toEqual({ who: 'result', text: '改完了', ok: true })
    expect(feed([{ kind: 'result', ok: false }])[0]).toEqual({ who: 'result', text: '这一轮没跑完', ok: false })
  })

  // ★ 恢复点在手机上**只做标记、不给按钮**:一键回滚文件是不可逆的一下,而这儿是手指最常
  //   划到的地方(同"秘书屏不放解除配对"那条)。
  it('恢复点 / 整理上下文 = 元信息节点(没有任何动作)', () => {
    expect(feed([{ kind: 'checkpoint', uuid: 'u', fileCount: 3 }])[0]).toEqual({ who: 'meta', text: '恢复点 · 3 个文件' })
    expect(feed([{ kind: 'compacted' }])[0]).toEqual({ who: 'meta', text: '整理过上下文' })
  })

  it('冷底稿:小结 / 换模型 也画出来', () => {
    expect(linesFromLog([{ kind: 'summary', text: '这一轮改了三个文件' }])[0]).toEqual({
      who: 'meta',
      text: '这一轮改了三个文件'
    })
    expect(linesFromLog([{ kind: 'model-switch', model: 'Opus 4.8' }])[0]).toEqual({ who: 'meta', text: '换成 Opus 4.8' })
  })

  // ★ 和工具卡同一个坑:这两种的 `text` 恒为空,不列进过滤条件就会被整条筛掉。
  it('清单那种 text 是空的,但不能被过滤掉', () => {
    expect(linesFromLog([{ kind: 'todos', todos: [{ content: 'a', status: 'pending' }] }])).toHaveLength(1)
  })

  // ★★ 会话分隔线。判据是 `boundary` 字段而**不是** text —— 文案改一个字,所有已落盘的
  //    历史里那条线就悄悄退化成一行普通状态字,而没有任何地方会报错。
  it('★★ 分隔线:两种模式各自带上 boundary 字段', () => {
    expect(feed([{ kind: 'user', text: 'a' }, { kind: 'boundary', mode: 'new' }])[1]).toEqual({
      who: 'meta',
      text: '新会话',
      boundary: 'new'
    })
    expect(feed([{ kind: 'user', text: 'a' }, { kind: 'boundary', mode: 'resumed' }])[1]).toEqual({
      who: 'meta',
      text: '接着上面这段继续',
      boundary: 'resumed'
    })
  })

  // ★ 空对话上面横一条"新会话"读作"上面还有东西,只是没显示出来"。重启后的第一句话就是
  //   这个情形 —— 那时会话确实是新建的,但它上面本来就什么都没有。
  it('★ 一段全新的会话不以一条线开头', () => {
    expect(feed([{ kind: 'boundary', mode: 'new' }])).toEqual([])
  })
})

// ━━ 一行封顶 ━━
//
// 用户 2026-10-22 报的:电脑端完整的一条回复,手机上表格最后一行断在 `` `qui ``(一个没闭合的
// 行内代码),表格后面三段全没了。看着像"iOS 的表格渲染坏了",其实是**数据层**早就把这条
// 回复切断在第 4000 个码元 —— 而且一声不吭。
//
// 所以这一组钉两件事:常见长度的回复必须一个字不少;真撞上了必须**说得出来**。
describe('一行封顶', () => {
  const body = (lines: Line[]): string => (lines[0] as { text: string }).text

  // ★ 判据是「本机实测最长的那条助手回复」:扫 640 段会话里的 4961 条,最长 4800 字。
  //   MAX_LINE 退回 4000 的话这条当场红 —— 这就是用户报的那条的最小形态。
  it('★ 一条 4800 字的回复一个字都不能少', () => {
    const long = '甲'.repeat(4800)
    expect(body(feed([{ kind: 'assistant-text', text: long }]))).toBe(long)
    expect(body(linesFromLog([{ kind: 'assistant', text: long }]))).toBe(long)
  })

  it('真超了才切,切了要说一声,且总长不超 MAX_LINE', () => {
    const over = '甲'.repeat(MAX_LINE + 1)
    const got = body(feed([{ kind: 'assistant-text', text: over }]))
    expect(got.length).toBe(MAX_LINE)
    expect(got.endsWith(CLIPPED_TAIL)).toBe(true)
    // 切掉的只是尾巴 —— 正文前段必须原样留着,不能连同前面一起糊掉。
    expect(got.slice(0, 100)).toBe('甲'.repeat(100))
  })

  // ★★ `assistant-delta` 每来一个 token 就把整行重拼一遍。一旦超限,`open.text` 末尾
  //    已经带着那句交代了 —— 再拼下去必须**原地不动**,不能"正文…交代…正文…交代"越堆越长。
  it('★★ 续写时那句交代只出现一次', () => {
    let lines = feed([{ kind: 'assistant-delta', text: '甲'.repeat(MAX_LINE) }])
    for (let i = 0; i < 5; i++) lines = feed([{ kind: 'assistant-delta', text: '乙'.repeat(500) }], lines)
    const got = body(lines)
    expect(got.length).toBe(MAX_LINE)
    expect(got.split(CLIPPED_TAIL)).toHaveLength(2) // 出现且只出现一次
    expect(got.includes('乙')).toBe(false)
  })

  // 工具名/标签这类短字段走的是另一个封顶(`clip`),不该被塞进这句交代。
  it('工具卡上的短字段不带交代', () => {
    const l = feed([{ kind: 'tool', status: 'start', toolUseId: 't1', tool: 'Bash', label: '甲'.repeat(MAX_LINE + 1) }])
    expect((l[0] as { tool: { label: string } }).tool.label.includes(CLIPPED_TAIL)).toBe(false)
  })
})

describe('后台任务回报(bg-note / bgnote)→ 手机一行', () => {
  const n = (id: string, summary: string, status = 'completed'): Record<string, unknown> => ({ taskId: id, summary, status })
  const done = n('a', 'Background command "Run tests" completed (exit code 0)')
  const mon = n('b', 'Monitor event: "VM image pull"', '')
  const agent = { ...n('c', 'Agent "Review diff" finished'), usage: { toolUses: 3, durationMs: 65_000 } }

  it('一条:🔔 标题 · 描述;明细进「详情」', () => {
    expect(feed([{ kind: 'bg-note', place: 'wake', notes: [done] }])).toEqual([
      { who: 'note', text: '🔔 后台命令完成 · Run tests', detail: '后台命令完成 · Run tests · exit 0' }
    ])
  })

  it('合并的好几条仍是**一行**(冷底稿「一条最多折一行」的不变式),同标题数一下', () => {
    const lines = linesFromLog([{ id: 1, kind: 'bgnote', place: 'mid', notes: [done, done, mon, agent] }])
    expect(lines).toHaveLength(1)
    expect(lines[0].text).toBe('🔔 4 条后台回报 · 后台命令完成 ×2、监视器事件、子代理完成')
    expect(lines[0].detail!.split('\n')).toEqual([
      '后台命令完成 · Run tests · exit 0',
      '后台命令完成 · Run tests · exit 0',
      '监视器事件 · VM image pull',
      '子代理完成 · Review diff · 3 次工具 · 1 分 5 秒'
    ])
  })

  it('坏数据:notes 不是数组 / 缺必填字段 ⇒ 不出行,不抛', () => {
    expect(feed([{ kind: 'bg-note', notes: 'x' }])).toEqual([])
    expect(linesFromLog([{ kind: 'bgnote', notes: [{ taskId: 1 }, null] }])).toEqual([])
  })
})

// 2026-12-20 用户截图:iOS「加载更早记录」报 "The data couldn't be read because it isn't in the
// correct format"。根因是一张工具卡的 `output` 在第 800 个码元正好切开了一个 emoji,留下孤立的
// 高位代理项;`JSON.stringify` 写成 `"\ud83d"`,iOS 的 JSONDecoder 整个回包都解不开。
describe('封顶不切开代理对', () => {
  const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
  const strings = (v: unknown): string[] =>
    typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []
  // 每个封顶都摆一个正好跨在切点上的 emoji(切点前 1 个码元起头)。
  const straddle = (n: number): string => 'a'.repeat(n - 1) + '😀' + 'tail'

  it('冷底稿:工具卡 output / command、清单、正文、diff 行', () => {
    const lines = linesFromLog([
      { kind: 'tool', toolUseId: 't1', tool: 'Bash', label: '跑', done: true, detail: straddle(600), output: straddle(800) },
      { kind: 'todos', todos: [{ content: straddle(120), status: 'pending' }] },
      { kind: 'assistant', text: straddle(MAX_LINE - CLIPPED_TAIL.length) },
      { kind: 'tool', toolUseId: 't2', tool: 'Edit', label: '改', done: true, change: { filePath: '/a.ts', hunks: [{ oldText: 'x', newText: straddle(240) }] } }
    ])
    const all = lines.flatMap(strings)
    // 先核这批输入真的走到了被截的那几支,否则"没有孤立代理项"可能只是因为什么都没截
    expect(all.some((s) => s.length >= 799 && s.startsWith('aaa'))).toBe(true)
    expect(lines.find((l) => l.who === 'todos')?.todos?.[0]?.text).toBe('a'.repeat(119))
    expect(all.filter((s) => LONE.test(s))).toEqual([])
  })

  it('实时事件:tool done 的 output', () => {
    const lines = feed([
      { kind: 'tool', status: 'start', toolUseId: 'u1', tool: 'Bash', label: '跑' },
      { kind: 'tool', status: 'done', toolUseId: 'u1', tool: 'Bash', label: '跑', output: straddle(800) }
    ])
    const out = lines[0]?.tool?.output ?? ''
    expect(out).toBe('a'.repeat(799))
  })
})
