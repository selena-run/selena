// 设置→通用 在渲染层的那一份:模块级缓存 + 一次订阅,所有组件共用。
//
// 顺带维护 `<html>` 上的 `--me-name`(CSS 字符串,如 `"Ada"`)—— 手账皮气泡上方那个署名是伪元素的
// `content`,只能从 CSS 变量里拿名字(手账皮插件的 CSS 的 .msg--user::before)。主窗口和秘书独立 view
// 是两份文档,各自 import 这个模块时各自设一次。

import { useEffect, useState } from 'react'
import { emptyProfile, type UserProfile } from '../../shared/profile'

let current: UserProfile = emptyProfile()
let loaded = false
const subs = new Set<(p: UserProfile) => void>()

function apply(p: UserProfile): void {
  current = p
  // JSON 字符串的转义(`\"`、`\\`)在 CSS 字符串里是同一套;换行已在 coerce 时压掉。
  document.documentElement.style.setProperty('--me-name', JSON.stringify(p.name))
  // 没填名字时手账皮要把「09:15 · 」后面那个分隔点一起收掉 —— CSS 判断不了变量是不是空串,只能看属性。
  document.documentElement.toggleAttribute('data-me-anon', p.name === '')
  for (const fn of subs) fn(p)
}

function ensureLoaded(): void {
  if (loaded) return
  loaded = true
  // 测试环境 / 老 preload 没有这个命名空间时就停在空值上,不抛。
  const api = (window as { api?: { profile?: Window['api']['profile'] } }).api?.profile
  if (!api) return
  void api.get().then(apply)
  api.onChange(apply)
}

/** 整份个人设置(设置页用)。 */
export function useProfile(): UserProfile {
  ensureLoaded()
  const [p, setP] = useState(current)
  useEffect(() => {
    subs.add(setP)
    setP(current)
    return () => {
      subs.delete(setP)
    }
  }, [])
  return p
}

/** 只要名字的地方(品牌题注、署名)。空串 = 没填。 */
export function useMyName(): string {
  return useProfile().name
}
