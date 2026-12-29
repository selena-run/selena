// 集成卡上的表单值:初值怎么取、新卡到了怎么和手上正在填的合起来。纯函数,integrations.tsx 用。
//
// 合并的规则(三方合并):对同一张卡(集成 id + 卡 id 不变)的每个字段,
//   · 「主进程上次知道的值」= 上一张卡的初值,再叠上之后**提交**(按钮)送过去的值;
//   · 手上的值和它不一样 = 用户在那之后又动过 → 留手上的;
//   · 否则以新卡为准(主进程有意改了 / 清空了,照它)。
// 字段刷新(dialog.refresh)送过去的值**不算**「知道了」:刷新只是让主进程重算联动,插件不一定把
// 每个字段都回显,把它算进去的话,没回显的文本框就会被清掉 —— 这正是要修的那个 bug。
// 例外是**自己带 `refresh` 的那几格**:插件让它一改就回传,就是要按它重算,回来的卡上那一格就是插件的
// 答复(数字被夹到上限、勾选被拒绝弹回去)。这几格刷新时送过去的值算知道了 —— 不然敲个 99,插件夹成 20
// 落了盘,框里却还是 99(会议室插件迁过来时撞上的;IM 插件的几个数字框同病)。见 `knownAfterSend`。
// 下拉 / 分段 / 单选:手上的值在新卡的选项里没有了,也以新卡为准(不然状态里拿着一个画不出来的值)。

import type { IntegButton, IntegDialog, IntegValues } from '../../shared/integrations'

/** 卡上所有输入的初值。表格行是 `row:<id>:on|target|start|end`(主进程按这个名字读)。 */
export function initialValues(d: IntegDialog): IntegValues {
  const v: IntegValues = {}
  if (d.picker) v[d.picker.name] = d.picker.value
  for (const b of d.blocks) {
    if (b.kind === 'field' || b.kind === 'tabs' || b.kind === 'search' || b.kind === 'choices') v[b.name] = b.value
    if (b.kind === 'table') {
      for (const r of b.rows) {
        v[`row:${r.id}:on`] = r.checked
        if (r.target) v[`row:${r.id}:target`] = r.target.value
        if (r.range) {
          v[`row:${r.id}:start`] = r.range.start
          v[`row:${r.id}:end`] = r.range.end
        }
      }
    }
  }
  return v
}

/** 只能取有限几个值的字段 → 新卡里还在的选项。不在表里的字段(文本、日期、勾选)不限。 */
function optionSets(d: IntegDialog): Map<string, Set<string>> {
  const m = new Map<string, Set<string>>()
  if (d.picker) m.set(d.picker.name, new Set(d.picker.options.map((o) => o.value)))
  for (const b of d.blocks) {
    if (b.kind === 'tabs') m.set(b.name, new Set(b.options.map((o) => o.value)))
    else if (b.kind === 'field' && b.type === 'select') m.set(b.name, new Set((b.options ?? []).map((o) => o.value)))
    else if (b.kind === 'choices') m.set(b.name, new Set(b.groups.flatMap((g) => g.items.map((o) => o.value))))
    else if (b.kind === 'table') for (const r of b.rows) if (r.target) m.set(`row:${r.id}:target`, new Set(r.target.options.map((o) => o.value)))
  }
  return m
}

/**
 * 新卡到了:`known` 是主进程上次知道的,`local` 是手上的,`d` 是新卡。返回合并后的值。
 * 只留新卡里还有的字段。
 */
export function mergeValues(known: IntegValues, local: IntegValues, d: IntegDialog): IntegValues {
  const fresh = initialValues(d)
  const opts = optionSets(d)
  const out: IntegValues = { ...fresh }
  for (const k of Object.keys(fresh)) {
    if (!(k in local) || local[k] === known[k]) continue
    const allowed = opts.get(k)
    if (allowed && !allowed.has(String(local[k]))) continue
    out[k] = local[k]
  }
  return out
}

/**
 * 卡的身份:同一个身份的新卡走合并,换了身份整个重来;动作的结果也按它认「是不是发出请求的那张卡」。
 * ⚠️ 面板实例必须算在里面:同一个插件在 A、B 两个项目的面板卡 id 天然相同,漏了它,在 A 上填的值会
 * 被当成「同一张卡的本地改动」并进 B 的表单 —— 看着 B,发出去的是 A 的值。
 */
export const dialogIdent = (d: Pick<IntegDialog, 'integrationId' | 'id' | 'panel'>): string => `${d.integrationId}\u0000${d.id}\u0000${d.panel ?? ''}`

/** 卡上的一颗按钮 + 它实际送出去的 input(列表项上的带 itemId)。 */
export interface CardButton {
  b: IntegButton
  input: Record<string, unknown> | undefined
}

export const buttonInput = (b: IntegButton, itemId?: string): Record<string, unknown> | undefined =>
  itemId === undefined ? b.input : { ...b.input, itemId }

/** 卡上所有按钮(底栏、按钮块、列表项)。 */
export function cardButtons(d: Pick<IntegDialog, 'blocks' | 'buttons'>): CardButton[] {
  const out: CardButton[] = []
  for (const x of d.blocks) {
    if (x.kind === 'buttons') for (const b of x.buttons) out.push({ b, input: buttonInput(b) })
    if (x.kind === 'list') for (const it of x.items) for (const b of it.buttons ?? []) out.push({ b, input: buttonInput(b, it.id) })
  }
  for (const b of d.buttons) out.push({ b, input: buttonInput(b) })
  return out
}

/**
 * 展开着的确认认的是哪一颗:卡的身份 + 按钮 id + 送出去的 input + 确认文案。任何一项变了钥匙就变,
 * 展开的确认对不上,自然收起。不用确认的按钮是 null。
 */
export const confirmKey = (ident: string, { b, input }: CardButton): string | null =>
  b.confirm ? JSON.stringify([ident, b.id, input ?? null, b.confirm.text, b.confirm.label]) : null

/** 离能按还有几秒(进一);0 = 能按。 */
export const secondsLeft = (enableAt: number | undefined, now: number): number => (enableAt === undefined ? 0 : Math.max(0, Math.ceil((enableAt - now) / 1000)))

/** 剩余时间:`0:09` / `12:00` / `1:02:03`。 */
export function clock(sec: number): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  return h > 0 ? `${h}:${p(m)}:${p(sec % 60)}` : `${m}:${p(sec % 60)}`
}

/** 卡上带 `refresh` 的字段名(改了就回传、插件按它重算的那几格)。 */
function refreshFields(d: IntegDialog): Set<string> {
  const out = new Set<string>(d.picker ? [d.picker.name] : [])
  for (const b of d.blocks) if (b.kind === 'field' && b.refresh) out.add(b.name)
  return out
}

/**
 * 发出一趟请求之后,「主进程知道的值」是什么。提交(按钮)= 送过去的全算;字段刷新 = 只算自己带
 * `refresh` 的那几格(规则见文件头)。
 */
export function knownAfterSend(known: IntegValues, sent: IntegValues, d: IntegDialog, submit: boolean): IntegValues {
  if (submit) return { ...known, ...sent }
  const out = { ...known }
  for (const k of refreshFields(d)) if (k in sent) out[k] = sent[k] as IntegValues[string]
  return out
}
