import { describe, expect, it } from 'vitest'
import {
  classifyLink,
  coerceLinkPref,
  DEFAULT_LINK_PREF,
  parseManualPreviewUrl,
  plainClickAction,
  prefAppId,
  type LinkPref
} from './links'

describe('classifyLink', () => {
  it('localhost 归 local(它该进右侧预览,不该跳出应用)', () => {
    expect(classifyLink('http://localhost:5173/')).toBe('local')
    expect(classifyLink('http://127.0.0.1:3000/x')).toBe('local')
  })

  it('普通 http(s) 归 web', () => {
    expect(classifyLink('https://example.com')).toBe('web')
    expect(classifyLink('http://example.com/a#b')).toBe('web')
  })

  it('mailto 归 mail', () => {
    expect(classifyLink('mailto:a@b.com?subject=hi')).toBe('mail')
  })

  it('其余一律 null —— 点了不开、也不允许导航', () => {
    // href 在 DOM 里已被解析成绝对地址,所以这几种真的会出现在这里。
    expect(classifyLink('javascript:alert(1)')).toBeNull()
    expect(classifyLink('data:text/html,x')).toBeNull()
    expect(classifyLink('file:///Users/me/secret.txt')).toBeNull()
    expect(classifyLink('selena-img://i/abc')).toBeNull()
    expect(classifyLink('')).toBeNull()
    expect(classifyLink('/relative/path')).toBeNull()
  })
})

describe('parseManualPreviewUrl(手打的预览地址)', () => {
  it('★ 没写 scheme 也认 —— 人从终端里看到的就是 `localhost:4173`', () => {
    // new URL('localhost:4173') 不报错,它把 `localhost:` 当协议 —— 不补就静默解析成怪东西。
    expect(parseManualPreviewUrl('localhost:4173')).toBe('http://localhost:4173/')
    expect(parseManualPreviewUrl('127.0.0.1:8000/app/')).toBe('http://127.0.0.1:8000/app/')
  })

  it('带 scheme、带 path、前后有空格(从终端里选中复制必然带上)', () => {
    expect(parseManualPreviewUrl('  http://localhost:4173/  ')).toBe('http://localhost:4173/')
    expect(parseManualPreviewUrl('https://localhost:8443/x?y=1')).toBe('https://localhost:8443/x?y=1')
  })

  it('★ 非本机一律 null —— 这块面板只装本机服务(和主进程那道闸同一个判据)', () => {
    expect(parseManualPreviewUrl('http://192.168.1.9:5173/')).toBeNull()
    expect(parseManualPreviewUrl('example.com')).toBeNull()
    expect(parseManualPreviewUrl('javascript:alert(1)')).toBeNull()
    expect(parseManualPreviewUrl('file:///etc/passwd')).toBeNull()
    expect(parseManualPreviewUrl('')).toBeNull()
    expect(parseManualPreviewUrl('   ')).toBeNull()
  })

  it('不带端口的本机地址照样收 —— 手打时 80 端口是合理的(和嗅探不同,那儿没端口=不知监听在哪)', () => {
    expect(parseManualPreviewUrl('localhost')).toBe('http://localhost/')
  })
})

describe('plainClickAction', () => {
  it('localhost 恒进预览面板,不看偏好(那是 agent 起的服务)', () => {
    for (const pref of ['system', 'inapp', 'app:com.apple.Safari'] as LinkPref[]) {
      expect(plainClickAction('local', pref)).toBe('pane')
    }
  })

  it('web 跟着偏好走,默认系统浏览器', () => {
    expect(plainClickAction('web', 'system')).toBe('system')
    expect(plainClickAction('web', 'inapp')).toBe('inapp')
    expect(plainClickAction('web', 'app:com.google.Chrome')).toBe('app')
    expect(plainClickAction('web', DEFAULT_LINK_PREF)).toBe('system')
  })

  it('mailto 先弹菜单 —— 菜单本身就是那一步确认', () => {
    // 单击直接交给 OS 就成了"点了个链接、莫名启动了个程序"。
    expect(plainClickAction('mail', 'system')).toBe('menu')
  })
})

describe('coerceLinkPref', () => {
  it('认得三种合法值', () => {
    expect(coerceLinkPref('system')).toBe('system')
    expect(coerceLinkPref('inapp')).toBe('inapp')
    expect(coerceLinkPref('app:com.apple.Safari')).toBe('app:com.apple.Safari')
  })

  it('缺失 / 陈旧 / 手改坏了 都退回默认(=系统浏览器)', () => {
    expect(coerceLinkPref(null)).toBe('system')
    expect(coerceLinkPref(undefined)).toBe('system')
    expect(coerceLinkPref('')).toBe('system')
    expect(coerceLinkPref('browser')).toBe('system')
    expect(coerceLinkPref('app:')).toBe('system')
    expect(coerceLinkPref('app:' + 'x'.repeat(400))).toBe('system')
  })

  it('prefAppId 只在 app: 偏好上给出 id', () => {
    expect(prefAppId('app:com.apple.Safari')).toBe('com.apple.Safari')
    expect(prefAppId('system')).toBe('')
    expect(prefAppId('inapp')).toBe('')
  })
})
