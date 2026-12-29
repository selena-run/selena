// 手机上改一段对话的档位 —— 模型 / 用心程度 / 编辑模式。
//
// **三张单子全部来自 `@shared/agent-choices`**(桌面那颗 picker 引的是同一个文件)。这不是
// 为了少写几行:两块屏对着同一段对话,一边有 Fable、另一边没有,而它长得完全正常 ——
// 没人会想到去看第二份表。
//
// 几条定稿:
//  · **文案用家常话那一档**(`label`:轻快/适中/仔细/…、谨慎/放手做/…)。手机屏上放不下
//    「Ultracode - xhigh + workflows」这种词,而技术名仍然摆在第二行的小字里 —— 两种读法都在。
//  · **用心程度做成一排 chip,不是桌面那条点阵轨道。** 那六个点每个直径 8px,手指点不准
//    (iOS 的最小触达是 44px);而这一排本来就横着放得下六个字。
//  · **会花钱的两档(尽力/极致)转金**,和电脑端同一个判据(`HOT_EFFORTS`)—— 不看面板也
//    知道自己开着。
//  · 改哪一样就只发那一样(`{effort}` / `{mode}` / `{model}`):主进程那边**缺席 = 别动它**,
//    整份发过去等于每次改档位都把另外两样重申一遍,一旦哪次读错就是三样一起错。

import {
  EFFORT_CHOICES,
  FALLBACK_MODELS,
  findModelChoice,
  guessModelChoice,
  HOT_EFFORTS,
  liveModelRows,
  MODE_CHOICES
} from '@shared/agent-choices'
import type { ChatOptions } from '@shared/remote'
import type { ModelChoice } from '@shared/agent'

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string)

/**
 * 要显示的模型单子。
 *
 * `null`(电脑那边**从来没问到过**这个账号的单子)⇒ 退回内置的那份,**绝不画一张空单子** ——
 * 空单子读作"这个账号没有模型可选",而真相只是"现在没法问"(见 `chat.models` 那条 op)。
 * ⚠️ 2026-10-23 起 `null` 比以前少得多:电脑那边没有活会话时会交出上一次问到的那份
 * (`main/models-cache.ts`),不再因为"此刻没会话"就交白卷。
 *
 * ⚠️ 2026-10-23:中间那层"翻译 + 合成"整个删了(`localizeModel` / `resolveDefaultRow` /
 * `applyConfiguredDefault`)—— 真单子**一个字都不改**,理由和那三个函数各自踩过的坑写在
 * `@shared/agent-choices` 的文件头。这里剩下的 `liveModelRows` 只归一 id、补「默认」那一行,
 * 不碰文案;于是 `configuredDefault` / `current` 这两个入参也没有消费者了,一并去掉
 * (调用处 `chat-view.ts` 跟着改)。
 */
export function modelRows(list: ModelChoice[] | null | undefined): ModelChoice[] {
  if (!Array.isArray(list) || list.length === 0) return FALLBACK_MODELS
  return liveModelRows(list)
}

/**
 * 一个模型 id 显示成什么。字面 id 对不上时先按 `findModelChoice` 的真实身份匹配(ChatOptions
 * 记的是 FALLBACK_MODELS 的 canonical id,服务端活单子换成了 SDK 自己的 alias 命名空间——
 * `resolvedModel` 字段就是两边的真实对应关系,不用猜),这条也找不到才落到 `guessModelChoice`
 * 的文字启发式,再不认识就**原样显示 id** —— 那时你至少知道自己开着什么。
 */
export function modelName(id: string, models: readonly ModelChoice[]): string {
  return findModelChoice(models, id)?.name ?? (id ? guessModelChoice(id).name : FALLBACK_MODELS[0].name)
}

export function effortName(o: ChatOptions): string {
  return EFFORT_CHOICES.find((e) => e.id === o.effort)?.label ?? o.effort
}

export function modeName(o: ChatOptions): string {
  return MODE_CHOICES.find((m) => m.id === o.mode)?.label ?? o.mode
}

/**
 * 输入排上面那颗胶囊:`Opus · 仔细 · 放手做`。
 *
 * 模型名单独包一层才截得住(窄屏上该省略的是模型名,不是让整行换行);会花钱的两档转金。
 */
export function optsPillHtml(o: ChatOptions, models: readonly ModelChoice[]): string {
  const hot = HOT_EFFORTS.has(o.effort) ? ' is-hot' : ''
  return (
    `<span class="optbar__model">${esc(modelName(o.model, models))}</span>` +
    `<span class="optbar__sep" aria-hidden="true">·</span>` +
    `<span class="optbar__effort${hot}">${esc(effortName(o))}</span>` +
    `<span class="optbar__sep" aria-hidden="true">·</span>` +
    `<span class="optbar__mode">${esc(modeName(o))}</span>` +
    `<span class="optbar__chev" aria-hidden="true">⌃</span>`
  )
}

/** 胶囊的无障碍标签 —— 屏幕上是三段缩写,读出来要是一句完整的话。 */
export function optsPillLabel(o: ChatOptions, models: readonly ModelChoice[]): string {
  return `档位:模型 ${modelName(o.model, models)},用心程度 ${effortName(o)},编辑模式 ${modeName(o)}。点开可以改`
}

/**
 * 那张面板。三节:模型 / 用心程度 / 编辑模式。
 *
 * 每一节的当前项都有勾 + 主色,所以"现在是哪档"在面板里也说得清 —— 只靠胶囊的话,
 * 面板一展开就把它盖住了。
 */
export function optsMenuHtml(o: ChatOptions, models: readonly ModelChoice[]): string {
  const model = models
    .map(
      (m) => `<button class="opts__row${m.id === o.model ? ' is-on' : ''}" data-optmodel="${esc(m.id)}">
        <span class="projmenu__tick">${m.id === o.model ? '✓' : ''}</span>
        <span class="opts__label"><span class="opts__name">${esc(m.name)}</span><span class="opts__desc">${esc(m.desc)}</span></span>
      </button>`
    )
    .join('')
  const effort = EFFORT_CHOICES.map(
    (e) =>
      `<button class="opts__chip${e.id === o.effort ? ' is-on' : ''}${HOT_EFFORTS.has(e.id) ? ' is-hot' : ''}"
        data-opteffort="${esc(e.id)}" aria-label="${esc(e.name)}" title="${esc(e.name)}">${esc(e.label)}</button>`
  ).join('')
  const mode = MODE_CHOICES.map(
    (m) => `<button class="opts__row${m.id === o.mode ? ' is-on' : ''}" data-optmode="${esc(m.id)}">
      <span class="projmenu__tick">${m.id === o.mode ? '✓' : ''}</span>
      <span class="opts__label"><span class="opts__name">${esc(m.label)}</span><span class="opts__desc">${esc(m.labelDesc)}</span></span>
    </button>`
  ).join('')
  // ⚠️ **节的顺序是按"多久改一次"排的,不是按重要性。** 第一版把模型摆在最上面(照电脑端
  //    那颗 picker 的顺序),真机截图当场证伪:五行模型卡把整张面板吃满,「编辑模式」整节
  //    掉到折线以下 —— 而那恰恰是手机上最常改的一样(路上答不完权限卡时改「放手做」)。
  //    现在:一行 chip 的用心程度在最上,编辑模式紧跟着,**模型垫底**(它是这三样里改得
  //    最少的,而且最占地方)。电脑端不用这么排是因为那儿面板旁边就是整个窗口,不缺地方。
  return `<div class="opts">
    <div class="opts__sec">用心程度<span class="opts__secn">${esc(effortName(o))}</span></div>
    <div class="opts__chips">${effort}</div>
    <div class="opts__sec">编辑模式</div>
    ${mode}
    <!-- 这句紧跟在模式那一节后面(而不是垫在面板最底下):它解释的就是这一节 ——
         改成「放手做」/「智能」之后她会少问你,而人在手机上按下这一下时最该知道的就是
         "我刚放开了什么"。它同时也是那条护栏的说明:权限卡本身并没有被绕过。 -->
    <p class="opts__note">只影响这一段对话,随时改回来。真要动手的那几下她照旧会问你。</p>
    <div class="opts__sec">模型</div>
    ${model}
  </div>`
}
