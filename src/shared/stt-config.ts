// 录音文件识别(auc)的请求体 —— 纯函数,**不碰 electron**,所以能直接单测。
// (stt.ts 本身 import 了 stt-secrets → electron,在 vitest 的 node 环境里进不来。)
//
// 放 shared 而不是 main:手机端直连火山时要拼**同一份**请求体。下面这些形状全是踩坑换来的,
// 两端各抄一遍就等着出现"手机上识别得出、电脑上识别不出"。

/** 单个热词的长度上限:超过这个长度基本是用户把整句话粘进来了,不是词。 */
const HOTWORD_MAX_LEN = 20
/** 热词总字符预算。给得比流式那边宽(那边 context 只有 100 tokens),但也不能没边。 */
const HOTWORD_BUDGET = 400

/**
 * 清洗用户在设置页手打的热词:去空、去重、去超长,并按预算截断。
 *
 * 截断而不是报错,是因为两者的代价完全不对称:少发一个热词,顶多这个词识别得不准;
 * 整个请求被服务端拒掉,是**用户的一整段话消失**。
 */
export function cleanHotwords(raw: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  let budget = HOTWORD_BUDGET
  for (const item of raw) {
    const word = item.trim()
    if (!word || word.length > HOTWORD_MAX_LEN || seen.has(word)) continue
    if (word.length > budget) break
    seen.add(word)
    out.push(word)
    budget -= word.length
  }
  return out
}

/**
 * 拼 submit 的 `request` 段。
 *
 * 热词走 `corpus.context`,值是**一段 JSON 文本**(不是对象 —— 传对象服务端报
 * `expected type:STRING`;传纯文本报 `fail to unmarshal corpusCtx`。两个报错都实测过,
 * 见 .stt-e2e/corpus.cjs)。形状用 `{"hotwords":[{"word":"…"}]}`:实测它在 auc 上确实生效
 * —— 同一段录音,不带热词识别成 "HPBS",带上之后是 "hbbs"。
 *
 * (auc 文档另给了 `{"contextData":[{"text":"…"}]}` 的自由文本写法。实测它被读进去了但
 * 几乎不改结果,而且和 hotwords 同时给也没有额外收益,所以不发 —— 少一个变量少一份风险。)
 */
export function buildAucRequest(hotwords: readonly string[] = []): Record<string, unknown> {
  const words = cleanHotwords(hotwords)
  const request: Record<string, unknown> = {
    model_name: 'bigmodel',
    enable_itn: true, // 数字/日期规范化:"三点" → "3点"
    enable_punc: true,
    // 语义顺滑:删掉「嗯 / 那个 / 就是说」和口吃重复。实测有效 —— 关掉之后开头那个"嗯"就回来了。
    enable_ddc: true,
    show_utterances: false
  }
  // 没有热词就让整个 corpus 键消失。发 `corpus: {}` 或 `context: ''` 有踩 unmarshal 失败的
  // 风险 —— 为一个空功能赔上一整段录音,不划算。
  if (words.length) {
    request['corpus'] = { context: JSON.stringify({ hotwords: words.map((word) => ({ word })) }) }
  }
  return request
}
