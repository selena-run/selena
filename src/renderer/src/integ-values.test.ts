// 集成卡表单值的三方合并(integ-values.ts)。
import { describe, expect, it } from 'vitest'
import type { IntegBlock, IntegDialog } from '../../shared/integrations'
import { initialValues, knownAfterSend, mergeValues } from './integ-values'

const D = (blocks: IntegBlock[]): IntegDialog => ({ integrationId: 'x', id: 'c', title: 't', blocks, buttons: [] })
const text = (name: string, value: string): IntegBlock => ({ kind: 'field', name, label: name, type: 'text', value })
const sel = (name: string, value: string, opts: string[]): IntegBlock => ({ kind: 'field', name, label: name, type: 'select', value, options: opts.map((v) => ({ value: v, label: v })) })

describe('mergeValues', () => {
  it('★ 手上动过、主进程不知道的值留着(重拉 / 别的字段刷新回来不清掉正在填的)', () => {
    const known = { a: '', b: 'p1' }
    const local = { a: '打到一半', b: 'p1' }
    expect(mergeValues(known, local, D([text('a', ''), sel('b', 'p1', ['p1', 'p2'])]))).toEqual({ a: '打到一半', b: 'p1' })
  })
  it('手上没动过的,以新卡为准(主进程联动改了它)', () => {
    expect(mergeValues({ a: 'x', b: 'p1' }, { a: 'x', b: 'p1' }, D([text('a', 'y'), sel('b', 'p2', ['p1', 'p2'])]))).toEqual({ a: 'y', b: 'p2' })
  })
  it('★ 提交过的值算主进程知道了:回来的卡清空它就照清空', () => {
    const known = { a: '新的一条' } // 按钮送出去之后 knownRef 叠上了它
    expect(mergeValues(known, { a: '新的一条' }, D([text('a', '')]))).toEqual({ a: '' })
  })
  it('下拉:手上的值不在新选项里了,以新卡为准;新卡没有的字段丢掉', () => {
    expect(mergeValues({ b: 'p1', gone: 'x' }, { b: 'p3', gone: 'y' }, D([sel('b', 'p1', ['p1', 'p2'])]))).toEqual({ b: 'p1' })
    expect(mergeValues({ b: 'p1' }, { b: 'p2' }, D([sel('b', 'p1', ['p1', 'p2'])]))).toEqual({ b: 'p2' })
  })
  it('标题旁的切换:也是表单值,改了算主进程知道;选项没了就以新卡为准', () => {
    const d: IntegDialog = { ...D([]), picker: { name: 'env', label: '环境', value: 'pre', options: [{ value: 'pre', label: 'pre' }, { value: 'online', label: 'online' }] } }
    expect(initialValues(d)).toEqual({ env: 'pre' })
    expect(knownAfterSend({ env: 'pre' }, { env: 'online' }, d, false)).toEqual({ env: 'online' })
    expect(mergeValues({ env: 'pre' }, { env: 'gone' }, d)).toEqual({ env: 'pre' })
  })
  it('表格行:勾选 / 去向也按同样的规则', () => {
    const tbl: IntegBlock = {
      kind: 'table',
      name: 't',
      columns: [],
      rows: [{ id: 'r', checked: true, title: 'r', action: '', target: { value: 'A', options: [{ value: 'A', label: 'A' }, { value: 'B', label: 'B' }] } }]
    }
    const fresh = initialValues(D([tbl]))
    expect(fresh).toEqual({ 'row:r:on': true, 'row:r:target': 'A' })
    expect(mergeValues(fresh, { 'row:r:on': false, 'row:r:target': 'B' }, D([tbl]))).toEqual({ 'row:r:on': false, 'row:r:target': 'B' })
    expect(mergeValues(fresh, { 'row:r:on': true, 'row:r:target': 'Z' }, D([tbl]))).toEqual({ 'row:r:on': true, 'row:r:target': 'A' })
  })

  it('★ 带 refresh 的那一格:插件夹过的值显示出来(敲 99 → 20;已经在上限时敲 400 → 还是 300)', () => {
    const num = (name: string, value: string): IntegBlock => ({ kind: 'field', name, label: name, type: 'number', value, refresh: true })
    const card = (n: string, t: string) => D([num('n', n), text('t', t)])
    // 刷新那一趟:手上 n=99(刚改的)、t=打到一半(没带 refresh 的别的格)
    const local = { n: '99', t: '打到一半' }
    const known = knownAfterSend(initialValues(card('8', '')), local, card('8', ''), false)
    expect(mergeValues(known, local, card('20', ''))).toEqual({ n: '20', t: '打到一半' })
    // 夹完和原来一样(新卡和上一张卡分不出来)也照新卡
    const k2 = knownAfterSend(initialValues(card('300', '')), { n: '400', t: '' }, card('300', ''), false)
    expect(mergeValues(k2, { n: '400', t: '' }, card('300', ''))).toEqual({ n: '300', t: '' })
  })
  it('带 refresh 的那一格:送出去之后又改过,留手上的(回包是按旧值算的)', () => {
    const num: IntegBlock = { kind: 'field', name: 'n', label: 'n', type: 'number', value: '8', refresh: true }
    const known = knownAfterSend({ n: '8' }, { n: '99' }, D([num]), false)
    expect(mergeValues(known, { n: '9' }, D([{ ...num, value: '20' }]))).toEqual({ n: '9' })
  })
  it('提交:送过去的全算知道了;刷新:没带 refresh 的格不算', () => {
    const d = D([text('a', ''), { kind: 'field', name: 'b', label: 'b', type: 'checkbox', value: false, refresh: true }])
    expect(knownAfterSend({ a: '', b: false }, { a: 'x', b: true }, d, true)).toEqual({ a: 'x', b: true })
    expect(knownAfterSend({ a: '', b: false }, { a: 'x', b: true }, d, false)).toEqual({ a: '', b: true })
  })
})
