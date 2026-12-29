// resolveDocLink —— md 正文里的相对链接落到哪个文件。
//
// 重心同样在**反例**:把一个 https 链接或页内锚点误判成"项目里的文件",会把本来能用的
// 链接改成一句"这个路径在本项目里不存在",比现在这个坏法更难查。

import { describe, it, expect } from 'vitest'
import { resolveChatLink, resolveDocLink } from './md-links'

describe('resolveDocLink —— 文档内的相对链接', () => {
  it('★ 用户报的那条:根下的 md 指向子目录里的稿子', () => {
    // CHAT-UX-BACKLOG.md:458 → [design-mockups/butler-tasks.html](design-mockups/butler-tasks.html)
    expect(resolveDocLink('', 'design-mockups/butler-tasks.html')).toBe('design-mockups/butler-tasks.html')
  })

  it('子目录里的 md,相对自己那一层', () => {
    expect(resolveDocLink('docs/arch', 'notes.md')).toBe('docs/arch/notes.md')
    expect(resolveDocLink('docs/arch', './notes.md')).toBe('docs/arch/notes.md')
  })

  it('`../` 往上走', () => {
    expect(resolveDocLink('docs/arch', '../DESIGN.md')).toBe('docs/DESIGN.md')
    expect(resolveDocLink('docs/arch', '../../README.md')).toBe('README.md')
  })

  it('锚点和查询串不参与定位文件', () => {
    expect(resolveDocLink('', 'DESIGN.md#8-1')).toBe('DESIGN.md')
    expect(resolveDocLink('', 'design-mockups/x.html?v=2')).toBe('design-mockups/x.html')
  })

  it('`%20` 还原成真实文件名', () => {
    expect(resolveDocLink('', 'docs/a%20b.md')).toBe('docs/a b.md')
  })

  it('半截的百分号转义按字面路径试,不整条丢掉', () => {
    expect(resolveDocLink('', 'docs/100%.md')).toBe('docs/100%.md')
  })

  it('项目外打开的文件(绝对目录)—— 前导斜杠要留住', () => {
    // 丢了它会拼成一个指向仓库里的假路径,编辑器去读一个不存在的东西。
    expect(resolveDocLink('/Users/me/notes', 'a/b.md')).toBe('/Users/me/notes/a/b.md')
    expect(resolveDocLink('/Users/me/notes', '../x.md')).toBe('/Users/me/x.md')
  })
})

describe('resolveDocLink —— 不归它管的(必须 null,交回原来的链接策略)', () => {
  it('绝对 URL', () => {
    expect(resolveDocLink('', 'https://example.com/x.html')).toBeNull()
    expect(resolveDocLink('docs', 'http://localhost:5173/')).toBeNull()
    expect(resolveDocLink('', 'mailto:a@b.com')).toBeNull()
  })

  it('危险 scheme —— 更不能当路径去开', () => {
    expect(resolveDocLink('', 'javascript:alert(1)')).toBeNull()
    expect(resolveDocLink('', 'file:///etc/passwd')).toBeNull()
    expect(resolveDocLink('', 'data:text/html,<b>x')).toBeNull()
  })

  it('协议相对 / 站点绝对路径 / 页内锚点', () => {
    expect(resolveDocLink('', '//example.com/x')).toBeNull()
    expect(resolveDocLink('docs', '/x.md')).toBeNull()
    expect(resolveDocLink('docs', '#8-1')).toBeNull()
  })

  it('`../` 走出项目根', () => {
    expect(resolveDocLink('', '../outside.md')).toBeNull()
    expect(resolveDocLink('docs', '../../../etc/passwd')).toBeNull()
  })

  it('空的 / 只有点', () => {
    expect(resolveDocLink('docs', '')).toBeNull()
    expect(resolveDocLink('docs', '   ')).toBeNull()
    expect(resolveDocLink('', './')).toBeNull()
  })
})

// —— resolveChatLink —— 会话正文,比文档多放行「项目根开头的绝对路径」一支 ——
//
// 重心在**那一支的边界**:她在会话里写的 `/Users/…/selena/src/App.tsx` 是真文件要能开,
// 而 `/etc/passwd` 必须开不了 —— 会话正文里出现什么不完全由她决定(工具输出、贴进来的
// 日志都在里面),这条闸松了就等于"一条正文能把任意本地文件读进编辑器"。

const ROOT = '/Users/zhangsan/workspace/selena'

describe('resolveChatLink —— 会话正文里的链接', () => {
  it('相对链接和文档里一个样(先走 resolveDocLink)', () => {
    expect(resolveChatLink(ROOT, '', 'CHAT-UX-BACKLOG.md')).toBe('CHAT-UX-BACKLOG.md')
    expect(resolveChatLink(ROOT, '', 'src/renderer/src/App.tsx#L100')).toBe('src/renderer/src/App.tsx')
  })

  it('★ 多放行的那一支:项目根开头的绝对路径 → 项目相对路径', () => {
    expect(resolveChatLink(ROOT, '', `${ROOT}/README.md`)).toBe('README.md')
    expect(resolveChatLink(ROOT, '', `${ROOT}/src/main/devserver.ts`)).toBe('src/main/devserver.ts')
  })

  it('绝对路径也走同一套清洗:锚点、转义、`.`', () => {
    expect(resolveChatLink(ROOT, '', `${ROOT}/src/App.tsx#L1533`)).toBe('src/App.tsx')
    expect(resolveChatLink(ROOT, '', `${ROOT}/docs/a%20b.md`)).toBe('docs/a b.md')
    expect(resolveChatLink(ROOT, '', `${ROOT}/./docs/x.md`)).toBe('docs/x.md')
  })

  it('根路径末尾多一条斜杠不影响', () => {
    expect(resolveChatLink(`${ROOT}/`, '', `${ROOT}/README.md`)).toBe('README.md')
  })

  it('★ 项目外的绝对路径一律拒 —— 这是这一支的全部风险所在', () => {
    expect(resolveChatLink(ROOT, '', '/etc/passwd')).toBeNull()
    expect(resolveChatLink(ROOT, '', '/Users/zhangsan/.ssh/id_rsa')).toBeNull()
    // 前缀"看着像"但不是同一个目录(`selena-old` ≠ `selena`)—— 靠那条斜杠挡住。
    expect(resolveChatLink(ROOT, '', `${ROOT}-old/README.md`)).toBeNull()
    // `..` 从项目里绕出去
    expect(resolveChatLink(ROOT, '', `${ROOT}/../../../etc/passwd`)).toBeNull()
    // 根本身不是一个文件
    expect(resolveChatLink(ROOT, '', ROOT)).toBeNull()
  })

  it('不知道项目根(空串)时这一支整个关掉', () => {
    expect(resolveChatLink('', '', `${ROOT}/README.md`)).toBeNull()
    expect(resolveChatLink('', '', '/etc/passwd')).toBeNull()
    // 但相对链接照常 —— 那一支不依赖根
    expect(resolveChatLink('', '', 'README.md')).toBe('README.md')
  })

  it('外链 / 危险 scheme / 页内锚点仍然交回链接策略', () => {
    expect(resolveChatLink(ROOT, '', 'https://example.com/x')).toBeNull()
    expect(resolveChatLink(ROOT, '', 'http://localhost:5173/')).toBeNull()
    expect(resolveChatLink(ROOT, '', `file://${ROOT}/README.md`)).toBeNull()
    expect(resolveChatLink(ROOT, '', 'javascript:alert(1)')).toBeNull()
    expect(resolveChatLink(ROOT, '', '//example.com/x')).toBeNull()
    expect(resolveChatLink(ROOT, '', '#8-1')).toBeNull()
  })
})
