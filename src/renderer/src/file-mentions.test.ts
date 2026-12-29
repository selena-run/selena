// parseFileMention / rehypeFileMentions —— 正文里的文件提及。
//
// 这份测试的重心在**反例**:把 `window.api.preview.sync` 画成链接,比漏掉一个可点击糟得多
// (见 file-mentions.ts 文件头那段取舍)。所以下面反例比正例多。

import { describe, it, expect } from 'vitest'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkRehype from 'remark-rehype'
import {
  chooseMentionTarget,
  loosenPlaceholders,
  isPatternMention,
  joinMentionDir,
  listedAsHits,
  mentionPatternDir,
  mentionSearchQuery,
  isProjectDir,
  parseDirMention,
  parseFileMention,
  rehypeFileMentions,
  verifyFallbackTarget
} from './file-mentions'
import { expandBraces } from '../../shared/file-mention'

describe('parseFileMention —— 认得的形状', () => {
  it('裸文件名', () => {
    expect(parseFileMention('PREVIEW-REDESIGN.md')).toEqual({ path: 'PREVIEW-REDESIGN.md' })
  })

  it('带目录', () => {
    expect(parseFileMention('src/main/latest-html.ts')).toEqual({ path: 'src/main/latest-html.ts' })
  })

  it('★ 带行号 —— 正文里最常写的就是这个形状', () => {
    expect(parseFileMention('App.tsx:2931')).toEqual({ path: 'App.tsx:2931'.split(':')[0], line: 2931 })
    expect(parseFileMention('src/main/devserver.ts:29')).toEqual({ path: 'src/main/devserver.ts', line: 29 })
  })

  it('带行号区间', () => {
    expect(parseFileMention('App.tsx:100-120')).toEqual({ path: 'App.tsx', line: 100, endLine: 120 })
  })

  // 会话临时文件(截图 / 中间产物)躺在 /tmp 下,AI 正文里报的是绝对路径。绝对路径白名单只有
  // 它和家目录(见「家目录」那组),系统路径(/etc/passwd、/usr/sbin/lsof)仍然不认,见下面反例。
  it('★ /tmp 白名单 —— 会话临时文件是绝对路径', () => {
    expect(parseFileMention('/tmp/new-icons-check3.png')).toEqual({ path: '/tmp/new-icons-check3.png' })
  })

  it('★ /private/tmp 同样认 —— macOS 上 /tmp 的 realpath,scratchpad 路径就长这样', () => {
    const p = '/private/tmp/claude-501/x/scratchpad/shot/out/alert-light.png'
    expect(parseFileMention(p)).toEqual({ path: p })
    // 只放 /private/tmp/,不是整个 /private
    expect(parseFileMention('/private/etc/hosts.txt')).toBeNull()
  })

  // ★ 2026-08-14 用户报的那个:analysis/scraper.go:37,88 点不开(single.go:38 单行号可以)。
  // 逗号是"好几个不连续的点",不是一段区间 —— 不该套 line/endLine 那套"选中"语义。
  it('★ 逗号分隔的多个行号 —— 全部高亮,不选中', () => {
    expect(parseFileMention('analysis/scraper.go:37,88')).toEqual({
      path: 'analysis/scraper.go',
      lines: [37, 88]
    })
  })

  it('逗号里混着区间(`12-20,37`)—— 区间展开,和单点的行号合在一起、去重排序', () => {
    expect(parseFileMention('App.tsx:12-20,37')).toEqual({
      path: 'App.tsx',
      lines: [12, 13, 14, 15, 16, 17, 18, 19, 20, 37]
    })
  })

  it('乱序 + 重复的行号 —— 输出去重且升序', () => {
    expect(parseFileMention('App.tsx:88,37,37')).toEqual({ path: 'App.tsx', lines: [37, 88] })
  })

  it('多点文件名(vite.mobile.config.ts)', () => {
    expect(parseFileMention('vite.mobile.config.ts')).toEqual({ path: 'vite.mobile.config.ts' })
  })

  it('测试文件 / 探针', () => {
    expect(parseFileMention('src/main/latest-html.test.ts')?.path).toBe('src/main/latest-html.test.ts')
    expect(parseFileMention('e2e/preview-htmlpick-probe.mjs')?.path).toBe('e2e/preview-htmlpick-probe.mjs')
  })

  it('两边空白不影响', () => {
    expect(parseFileMention('  App.tsx  ')?.path).toBe('App.tsx')
  })
})

// 2026-12-11 按历史会话统计补的几种形状(扫描脚本在 .selena-out/mention-scan/)。
// 每组都带反例 —— 放宽一条判据,最该钉住的是它**没有**顺手放进来的那一类。
describe('parseFileMention —— 12-11 补的形状', () => {
  it('★ 点开头**目录**下的路径认;单个点文件 / 裸扩展名 / ./ ../ 照旧不认', () => {
    expect(parseFileMention('.selena-out/brandshot/real-dark.png')).toEqual({ path: '.selena-out/brandshot/real-dark.png' })
    expect(parseFileMention('.github/workflows/ci.yml:12')).toEqual({ path: '.github/workflows/ci.yml', line: 12 })
    expect(parseFileMention('.gitignore')).toBeNull()
    expect(parseFileMention('.md')).toBeNull()
    expect(parseFileMention('.selena-out/')).toBeNull() // 目录写法不是文件
    expect(parseFileMention('.git/config')).toBeNull() // 没扩展名(不是家目录)
    expect(parseFileMention('./src/a.ts')).toBeNull()
    expect(parseFileMention('../scripts/x.sh')).toBeNull()
  })

  it('★ 家目录:`~/` `/Users/名字/` `/home/名字/` 不查扩展名', () => {
    expect(parseFileMention('~/.ssh/config')).toEqual({ path: '~/.ssh/config' })
    expect(parseFileMention('~/.zshrc')).toEqual({ path: '~/.zshrc' })
    expect(parseFileMention('~/selena-reinstall.log')).toEqual({ path: '~/selena-reinstall.log' })
    expect(parseFileMention('/Users/x/sel-sched-live.json')).toEqual({ path: '/Users/x/sel-sched-live.json' })
    expect(parseFileMention('/home/u/docs/plan.md:3')).toEqual({ path: '/home/u/docs/plan.md', line: 3 })
    // 家目录本身 / 目录写法 / 只到用户名那一层 —— 不认。
    expect(parseFileMention('~')).toBeNull()
    expect(parseFileMention('~/')).toBeNull()
    expect(parseFileMention('~/.claude/projects/')).toBeNull()
    expect(parseFileMention('/Users/x')).toBeNull()
    expect(parseFileMention('/Users/')).toBeNull()
    // `~x/` 不是家目录写法。
    expect(parseFileMention('~x/config')).toBeNull()
  })

  it('★ 行号:`/` 当逗号、`–` 当横杠', () => {
    expect(parseFileMention('App.tsx:1220/1239')).toEqual({ path: 'App.tsx', lines: [1220, 1239] })
    expect(parseFileMention('styles.css:13789–13792')).toEqual({ path: 'styles.css', line: 13789, endLine: 13792 })
    expect(parseFileMention('shared/remote.ts:820/907-909')).toEqual({
      path: 'shared/remote.ts',
      lines: [820, 907, 908, 909]
    })
    // 没写完的照旧不认。
    expect(parseFileMention('App.tsx:12/')).toBeNull()
    expect(parseFileMention('App.tsx:12–')).toBeNull()
  })

  it('新增的扩展名:Apple 工程 + jsonl / qml', () => {
    for (const p of ['Info.plist', 'project.pbxproj', 'Selena.entitlements', 'Base.xcconfig', 'audit.jsonl', 'ui/PlayerCore.qml'])
      expect(parseFileMention(p)?.path).toBe(p)
  })

  it('★ 有条件的扩展名(log/env/conf/strings/service/diff/patch):带目录或名字里有 - _ 数字才认', () => {
    for (const p of ['logs/crash.log', 'crash-0412.log', 'selena-ddns.conf', 'voice_2.env', 'ios/zh.lproj/Localizable.strings', 'devhost-ip6.service', 'fix-1.patch'])
      expect(parseFileMention(p)?.path).toBe(p)
    // 这一类才是它们要挡的:标识符链。
    for (const p of ['console.log', 'process.env', 'import.meta.env', 'axios.patch', 'this.service', 'jsdiff.diff', 'Math.log'])
      expect(parseFileMention(p)).toBeNull()
    // 代价:裸的普通名字也认不出来(宁可漏)。
    expect(parseFileMention('crash.log')).toBeNull()
  })
})

describe('isPatternMention / expandBraces —— 12-11 补的记号', () => {
  it('★ 区间 `{a..b}`:单独写、混在逗号里、补零', () => {
    expect(isPatternMention('shot-{1..3}.png')).toBe(true)
    expect(expandBraces('shot-{1..3}.png')).toEqual(['shot-1.png', 'shot-2.png', 'shot-3.png'])
    // 其它项目里真出现过的那条:原来展成字面量 `hotplug_history2..5.sh`。
    expect(expandBraces('hotplug_history{,2..5}.sh')).toEqual([
      'hotplug_history.sh',
      'hotplug_history2.sh',
      'hotplug_history3.sh',
      'hotplug_history4.sh',
      'hotplug_history5.sh'
    ])
    expect(expandBraces('f-{08..10}.png')).toEqual(['f-08.png', 'f-09.png', 'f-10.png'])
    expect(expandBraces('f-{3..1}.png')).toEqual(['f-3.png', 'f-2.png', 'f-1.png'])
    // 区间太长 ⇒ 不展(和组合爆炸同一个上限)。
    expect(expandBraces('f-{1..100}.png')).toEqual([])
  })

  it('★ 占位符 `<名字>`、省略号 `…` / 整段 `...` 算模式,展不开', () => {
    for (const p of ['e2e/shots/cf1209-<skin>-<theme>.png', 'ios/…ChatCell.swift', 'ios/.../ChatLines.swift']) {
      expect(isPatternMention(p)).toBe(true)
      expect(expandBraces(p)).toEqual([])
    }
    // 夹在名字里的 `...`、方括号、模板串照旧不算。
    expect(isPatternMention('a...b.ts')).toBe(false)
    expect(isPatternMention('app/[id]/page.tsx')).toBe(false)
    expect(isPatternMention('dist/${name}.js')).toBe(false)
  })
})

describe('parseFileMention —— 必须不认的(误判成本更高)', () => {
  it('★ 属性链:window.api.preview.sync —— `.sync` 像扩展名', () => {
    expect(parseFileMention('window.api.preview.sync')).toBeNull()
  })

  it('★ 绑定地址:0.0.0.0:8080 —— `.0` 像扩展名、`:8080` 像行号', () => {
    expect(parseFileMention('0.0.0.0:8080')).toBeNull()
    expect(parseFileMention('127.0.0.1:5173')).toBeNull()
  })

  it('版本号', () => {
    expect(parseFileMention('1.2.3')).toBeNull()
    expect(parseFileMention('react-markdown@10.1.0')).toBeNull()
  })

  it('URL', () => {
    expect(parseFileMention('http://localhost:5173')).toBeNull()
    expect(parseFileMention('postgres://localhost:5432')).toBeNull()
    expect(parseFileMention('file:///Users/x/a.ts')).toBeNull()
  })

  it('命令(含空格)', () => {
    expect(parseFileMention('npm run dev')).toBeNull()
    expect(parseFileMention('git status')).toBeNull()
  })

  it('裸扩展名 / 隐藏文件 / 绝对路径', () => {
    expect(parseFileMention('.md')).toBeNull()
    expect(parseFileMention('.gitignore')).toBeNull()
    expect(parseFileMention('/etc/passwd')).toBeNull()
    expect(parseFileMention('/usr/sbin/lsof')).toBeNull()
    // `/Users/x/a.ts` 原来也在这儿 —— 2026-12-11 起家目录下的绝对路径算数(见下面「家目录」)。
  })

  it('没有扩展名的标识符', () => {
    expect(parseFileMention('previewCommandId')).toBeNull()
    expect(parseFileMention('isPreview')).toBeNull()
    expect(parseFileMention('e2e:toolbar')).toBeNull()
    expect(parseFileMention('1ebec3e')).toBeNull()
  })

  it('正则字面量 / 转义', () => {
    expect(parseFileMention('/\\.x?html?$/i')).toBeNull()
    expect(parseFileMention('\\x1b[1m')).toBeNull()
  })

  it('不认得的扩展名不放行', () => {
    expect(parseFileMention('foo.exe')).toBeNull()
    expect(parseFileMention('a.bin')).toBeNull()
  })

  it('目录不算', () => {
    expect(parseFileMention('src/main/')).toBeNull()
    expect(parseFileMention('src/.ts')).toBeNull()
  })

  it('行号写一半 —— 逗号/连字符后面没跟数字', () => {
    expect(parseFileMention('App.tsx:37,')).toBeNull()
    expect(parseFileMention('App.tsx:37-')).toBeNull()
    expect(parseFileMention('App.tsx:,37')).toBeNull()
  })

  it('空 / 纯空白', () => {
    expect(parseFileMention('')).toBeNull()
    expect(parseFileMention('   ')).toBeNull()
  })
})

// ── rehype 插件 ───────────────────────────────────────────────────────────────

interface TestNode {
  type: string
  tagName?: string
  value?: string
  properties: Record<string, unknown>
  children: TestNode[]
}

const el = (tagName: string, text: string): TestNode => ({
  type: 'element',
  tagName,
  properties: {},
  children: [{ type: 'text', value: text, properties: {}, children: [] }]
})

describe('rehypeFileMentions —— 只打 inline,不碰代码块', () => {
  it('段落里的 inline code 被打上 data-file-path', () => {
    const tree = { type: 'root', children: [{ ...el('p', ''), children: [el('code', 'src/a.ts')] }] }
    rehypeFileMentions()(tree)
    const code = tree.children[0].children[0]
    expect(code.properties['data-file-path']).toBe('src/a.ts')
  })

  it('★ pre 底下的 code 一个都不碰 —— 否则代码块会被画成一堆链接', () => {
    const tree = { type: 'root', children: [{ ...el('pre', ''), children: [el('code', 'src/a.ts')] }] }
    rehypeFileMentions()(tree)
    const code = tree.children[0].children[0]
    expect(code.properties['data-file-path']).toBeUndefined()
  })

  it('行号一起带上', () => {
    const tree = { type: 'root', children: [{ ...el('p', ''), children: [el('code', 'App.tsx:12-20')] }] }
    rehypeFileMentions()(tree)
    const p = tree.children[0].children[0].properties
    expect(p['data-file-path']).toBe('App.tsx')
    expect(p['data-file-line']).toBe('12')
    expect(p['data-file-end-line']).toBe('20')
  })

  it('★ 逗号写法打的是 data-file-lines,不是 data-file-line/-end-line', () => {
    const tree = { type: 'root', children: [{ ...el('p', ''), children: [el('code', 'analysis/scraper.go:37,88')] }] }
    rehypeFileMentions()(tree)
    const p = tree.children[0].children[0].properties
    expect(p['data-file-path']).toBe('analysis/scraper.go')
    expect(p['data-file-lines']).toBe('37,88')
    expect(p['data-file-line']).toBeUndefined()
    expect(p['data-file-end-line']).toBeUndefined()
  })

  it('不匹配的 inline code 原样不动', () => {
    const tree = { type: 'root', children: [{ ...el('p', ''), children: [el('code', 'npm run dev')] }] }
    rehypeFileMentions()(tree)
    expect(tree.children[0].children[0].properties).toEqual({})
  })

  it('嵌套再深也能走到(列表里的段落里的 code)', () => {
    const inner = { ...el('p', ''), children: [el('code', 'a/b.md')] }
    const tree = { type: 'root', children: [{ ...el('ul', ''), children: [{ ...el('li', ''), children: [inner] }] }] }
    rehypeFileMentions()(tree)
    expect(inner.children[0].properties['data-file-path']).toBe('a/b.md')
  })
})

// ── 裸名所属的上下文目录 ──────────────────────────────────────────────────────
//
// ⚠️ 这一组的树**不手搭**:用和 react-markdown 同一条 remark-parse → remark-rehype 管线把真
//    markdown 转成 hast。紧凑列表(li 里直接是文字)/ 松散列表(li 里包一层 p)/ 段落后跟列表
//    这几种形状差在哪儿,手搭的树会按我以为的样子搭,测不出真形状上的毛病。

function mentionsOf(md: string): Array<{ text: string; path?: unknown; dir?: unknown; dirPath?: unknown }> {
  const proc = unified().use(remarkParse).use(remarkGfm).use(remarkRehype)
  const tree = proc.runSync(proc.parse(md)) as unknown as TestNode
  rehypeFileMentions()(tree)
  const out: Array<{ text: string; path?: unknown; dir?: unknown; dirPath?: unknown }> = []
  const visit = (n: TestNode): void => {
    if (n.type === 'element' && n.tagName === 'code') {
      out.push({
        text: n.children.map((c) => c.value ?? '').join(''),
        path: n.properties?.['data-file-path'],
        dir: n.properties?.['data-file-dir'],
        dirPath: n.properties?.['data-dir-path']
      })
    }
    for (const c of n.children ?? []) visit(c)
  }
  visit(tree)
  return out
}
const dirOf = (md: string, name: string): unknown => mentionsOf(md).find((m) => m.text === name)?.dir

const SHOT = '/private/tmp/claude-501/-Users-x-Orbit/beb6/scratchpad/shot/out'

describe('parseDirMention', () => {
  it('以 / 结尾的绝对目录 / ~ 目录 → 去掉末尾斜杠', () => {
    expect(parseDirMention(SHOT + '/')).toBe(SHOT)
    expect(parseDirMention('~/workspace/x/')).toBe('~/workspace/x')
  })
  it('12-11 起项目相对目录也认(要带结尾斜杠)', () => {
    expect(parseDirMention('src/main/')).toBe('src/main')
    expect(parseDirMention('src/')).toBe('src')
    expect(parseDirMention('e2e/labs/')).toBe('e2e/labs')
    expect(parseDirMention('.github/workflows/')).toBe('.github/workflows')
    expect(isProjectDir('src/main')).toBe(true)
    expect(isProjectDir(SHOT)).toBe(false)
    expect(isProjectDir('~/workspace/x')).toBe(false)
  })
  it('相对目录的反例:./ ../ 开头、双斜杠、带 :*{}<> 之类记号、没带结尾斜杠', () => {
    for (const t of ['./x/', '../x/', 'a//b/', 'a:b/', '*/', 'a/*/', '{a,b}/', '<dir>/', '-rf/', 'a/../b/', 'src/main']) {
      expect(parseDirMention(t), t).toBeNull()
    }
  })
  it('不认:没带结尾斜杠、根、URL、带空格', () => {
    expect(parseDirMention('/usr/bin/env')).toBeNull()
    expect(parseDirMention('/')).toBeNull()
    expect(parseDirMention('~/')).toBeNull()
    expect(parseDirMention('http://a/b/')).toBeNull()
    expect(parseDirMention('/a b/')).toBeNull()
  })
})

describe('rehypeFileMentions —— 裸名继承上下文目录(data-file-dir)', () => {
  it('★ 2026-12-02 用户报的原样:li 里报目录,嵌套列表里是裸名', () => {
    const md = [
      `- 截图在 \`${SHOT}/\`,最能说明问题的三张:`,
      '  - `alert-light.png`:底栏和结论面板的空间分配',
      '  - `panel-full.png`:结论面板全长',
      '  - `mid.png`:没有 view 的原始 JSON 卡',
      '- 本地 server 还开着,`App.tsx` 不相干'
    ].join('\n')
    expect(dirOf(md, 'alert-light.png')).toBe(SHOT)
    expect(dirOf(md, 'panel-full.png')).toBe(SHOT)
    expect(dirOf(md, 'mid.png')).toBe(SHOT)
    // 兄弟 li 不继承 —— 目录只罩着它自己那个 li。
    expect(dirOf(md, 'App.tsx')).toBeUndefined()
  })

  it('松散列表(li 里包了 p)也一样', () => {
    const md = [`- 截图在 \`${SHOT}/\`:`, '', '  - `a.png`', '', '  - `b.png`', '', '- 另一条 `c.png`'].join('\n')
    expect(dirOf(md, 'a.png')).toBe(SHOT)
    expect(dirOf(md, 'b.png')).toBe(SHOT)
    expect(dirOf(md, 'c.png')).toBeUndefined()
  })

  it('段落报目录 + 紧跟着的列表', () => {
    const md = [`截图在 \`${SHOT}/\`:`, '', '- `a.png`', '- `b.png`', '', '后面一段 `c.png`', '', '- `d.png`'].join('\n')
    expect(dirOf(md, 'a.png')).toBe(SHOT)
    expect(dirOf(md, 'b.png')).toBe(SHOT)
    // 不是"整条消息里最近报过的目录":隔了一段就不算了。
    expect(dirOf(md, 'c.png')).toBeUndefined()
    expect(dirOf(md, 'd.png')).toBeUndefined()
  })

  it('同一段里目录在前、裸名在后', () => {
    expect(dirOf(`在 \`${SHOT}/\` 下的 \`a.png\``, 'a.png')).toBe(SHOT)
  })

  it('★ 反例:裸名在目录**前面**、带了目录的相对路径、花括号写法 —— 都不带', () => {
    const md = [
      `- \`z.png\` 在 \`${SHOT}/\`;另有 \`src/a.ts\` 和 \`brief-{A,B}.png\``
    ].join('\n')
    expect(dirOf(md, 'z.png')).toBeUndefined()
    expect(dirOf(md, 'src/a.ts')).toBeUndefined()
    expect(dirOf(md, 'brief-{A,B}.png')).toBeUndefined()
  })

  it('★ 反例:代码块里的目录不算数', () => {
    const md = ['```', `${SHOT}/`, '```', '', '- `a.png`'].join('\n')
    expect(dirOf(md, 'a.png')).toBeUndefined()
  })

  it('没有目录时裸名照旧只有 data-file-path', () => {
    const m = mentionsOf('看 `a.png`')[0]
    expect(m?.path).toBe('a.png')
    expect(m?.dir).toBeUndefined()
  })

  it('目录本身(以 / 结尾)不变成文件链接', () => {
    expect(mentionsOf(`\`${SHOT}/\``)[0]?.path).toBeUndefined()
  })

  it('★ 项目相对目录打 data-dir-path(点了在文件树里定位);绝对 / ~ 目录不打', () => {
    expect(mentionsOf('看 `e2e/labs/`')[0]?.dirPath).toBe('e2e/labs')
    expect(mentionsOf('看 `src/`')[0]?.dirPath).toBe('src')
    expect(mentionsOf(`看 \`${SHOT}/\``)[0]?.dirPath).toBeUndefined()
    expect(mentionsOf('看 `~/workspace/x/`')[0]?.dirPath).toBeUndefined()
    // 代码块里的不碰
    expect(mentionsOf(['```', 'e2e/labs/', '```'].join('\n'))[0]?.dirPath).toBeUndefined()
  })

  it('项目相对目录也能当裸名的上下文', () => {
    expect(dirOf('`e2e/labs/` 下的 `_make-x.mjs`', '_make-x.mjs')).toBe('e2e/labs')
  })

  it('joinMentionDir', () => {
    expect(joinMentionDir(SHOT, 'a.png')).toBe(SHOT + '/a.png')
  })
})

// 「一个名字指着好几个文件」的写法 —— 这两个纯函数决定了拿什么去搜、以及谁算模式串。
describe('isPatternMention / mentionSearchQuery', () => {
  it('花括号(里面得真有逗号)和星号算模式', () => {
    expect(isPatternMention('e2e/shots/brief-{now,A,B}.png')).toBe(true)
    expect(isPatternMention('e2e/shots/*.png')).toBe(true)
    expect(isPatternMention('src/*/index.ts')).toBe(true)
  })

  it('★ 方括号**不算** —— `app/[id]/page.tsx` 是真实存在的文件名(Next.js 动态路由)', () => {
    // 把 `[` `]` 当通配符会让这类文件从"点开就是它"退化成"点了只弹个搜索框"。
    expect(isPatternMention('app/[id]/page.tsx')).toBe(false)
    expect(mentionSearchQuery('app/[id]/page.tsx')).toBe('app/[id]/page.tsx')
  })

  it('没逗号的花括号不算(`${x}.ts` 这类模板串)', () => {
    expect(isPatternMention('dist/${name}.js')).toBe(false)
  })

  it('普通路径原样返回 —— 老路一个字没变', () => {
    expect(mentionSearchQuery('src/main/latest-html.ts')).toBe('src/main/latest-html.ts')
    expect(mentionSearchQuery('index.ts')).toBe('index.ts')
  })

  it('★ 取剩下**最长**的一段,并列时取最靠前的', () => {
    // 为什么不是把各段拼起来(`e2e/shots/brief-.png`):那只能落到 path-match 的模糊子序列档,
    // 而那一档短路径优先 —— 一堆无关文件会排在真目标前面。
    expect(mentionSearchQuery('e2e/shots/brief-{now,A,B}.png')).toBe('e2e/shots/brief-')
    expect(mentionSearchQuery('abc-{def,eft}.png')).toBe('abc-') // 与 `.png` 并列 → 取前面那段
    expect(mentionSearchQuery('{a,b}/index.ts')).toBe('/index.ts')
    expect(mentionSearchQuery('e2e/shots/*.png')).toBe('e2e/shots/')
  })
})

// 点下去落到哪个文件。正文里的名字**常常是裸的**,而点击是按项目相对路径解析的 ——
// 少了这一层,`remote-probe.mjs` 就是去仓库根下找一个不存在的东西(它住在 e2e/)。
describe('chooseMentionTarget —— 裸文件名也点得动', () => {
  it('★ 裸名 → 落到搜出来的那一条', () => {
    expect(chooseMentionTarget('remote-probe.mjs', ['e2e/remote-probe.mjs'])).toEqual({
      kind: 'open',
      path: 'e2e/remote-probe.mjs'
    })
  })

  it('写全了路径 → 原样开,不被"还有别的同名文件"带偏', () => {
    // ⚠️ 搜 `e2e/remote-probe.mjs` 时,`e2e/remote-probe.mjs.bak` 这类也会一起命中。
    //    命中列表里有它本人,就必须是它本人 —— 否则写全路径反而不如写裸名可靠。
    expect(
      chooseMentionTarget('e2e/remote-probe.mjs', ['e2e/remote-probe.mjs', 'e2e/remote-probe.mjs.bak'])
    ).toEqual({ kind: 'open', path: 'e2e/remote-probe.mjs' })
  })

  it('★ 只是名字里含它的邻居(`.test.ts`)不算命中 → 直接开那条真的', () => {
    // findFiles 是**模糊**搜(shared/path-match 的连续子串):搜 `shared/chat-lines.ts`
    // 会把 `src/shared/chat-lines.test.ts` 一起捞回来(含 `chat-lines`、也含 `.ts`)。
    // 而正文里的文件名是逐字的 —— 只有一条名副其实,就该开它,不该摊 ⌘P 让人再挑一遍。
    expect(
      chooseMentionTarget('shared/chat-lines.ts', ['src/shared/chat-lines.ts', 'src/shared/chat-lines.test.ts'])
    ).toEqual({ kind: 'open', path: 'src/shared/chat-lines.ts' })
  })

  it('尾巴必须卡在 `/` 上 —— `lines.ts` 不许被 `chat-lines.ts` 顶掉', () => {
    // 逐字的名字是 `lines.ts`,`chat-lines.ts` 只是碰巧以这几个字结尾。它不名副其实,
    // 于是落回"按搜索结果办":唯一候选就开它(和这次改动之前的行为一致)。
    expect(chooseMentionTarget('lines.ts', ['src/shared/chat-lines.ts'])).toEqual({
      kind: 'open',
      path: 'src/shared/chat-lines.ts'
    })
  })

  it('★ 花括号写法 → 摆出**展开后真的在的那几条**,不是一个搜索词', () => {
    // ⚠️ 这条断言改过两轮,两轮都是真机上报的:
    //    ① 最早断言 query 是 `abc-{def,eft}.png` 原样 —— 那串花括号填进 ⌘P 一条都搜不出来
    //       (path-match 是连续子串/子序列,`{` `,` `}` 在任何真实路径里都不存在),而且
    //       hits 是这里手喂的、真实链路上恒定为空,于是走 ⑤「按原样开」→ 编辑器红字;
    //    ② 然后改成派生词 `abc-` —— 框是弹了、也有结果,但那几条正主混在一堆邻居文件里,
    //       而"哪几个真的在"这个结论明明已经算出来了(2026-08-31 用户在真机上报的第二轮)。
    //    现在:算得出来就摆出来,`from` 带原样那串给面板抬头用。
    expect(chooseMentionTarget('abc-{def,eft}.png', ['assets/abc-def.png', 'assets/abc-eft.png'])).toEqual({
      kind: 'choose',
      paths: ['assets/abc-def.png', 'assets/abc-eft.png'],
      from: 'abc-{def,eft}.png'
    })
  })

  it('★ 展开的名字里有不存在的 → 摆出来的只有真存在的那些', () => {
    // 真机上那条:`skins/` 下只有 selena.css / mint.css,`ink.css` 还没写。
    // 摆一条点开就报红字的候选出来,等于让人替代码试错。
    expect(
      chooseMentionTarget('skins/{selena,ink,mint}.css', [
        'src/renderer/src/skins/index.ts',
        'src/renderer/src/skins/mint.css',
        'src/renderer/src/skins/selena.css'
      ])
    ).toEqual({
      kind: 'choose',
      // 顺序 = 正文里写的顺序(selena 在 mint 前面),不是 hits 的顺序。
      paths: ['src/renderer/src/skins/selena.css', 'src/renderer/src/skins/mint.css'],
      from: 'skins/{selena,ink,mint}.css'
    })
  })

  it('★ 模式串一条都搜不到时也走搜索,不许落到「按原样开」', () => {
    // 真实链路上派生词也可能搜不到(目录名写错了)。摊一个空的 ⌘P 出来人还能改词继续找,
    // 而按原样去 open 只会得到一句"这个路径不存在" —— 那条路对模式串永远是死的。
    expect(chooseMentionTarget('e2e/shots/brief-{now,A,B}.png', [])).toEqual({
      kind: 'pick',
      query: 'e2e/shots/brief-'
    })
  })

  it('★ 展开后只有一个真存在 → 直接开它,不用麻烦人', () => {
    // `brief-{A,B}.png` 而只有 A 在:歧义其实已经被文件系统消掉了。
    expect(chooseMentionTarget('e2e/shots/brief-{A,B}.png', ['e2e/shots/brief-A.png'])).toEqual({
      kind: 'open',
      path: 'e2e/shots/brief-A.png'
    })
  })

  it('展开后好几个都在 → 摆出这几条让人挑(绝不替人猜一个)', () => {
    expect(
      chooseMentionTarget('e2e/shots/brief-{now,A,B}.png', [
        'e2e/shots/brief-now.png',
        'e2e/shots/brief-A.png',
        'e2e/shots/brief-B.png'
      ])
    ).toEqual({
      kind: 'choose',
      paths: ['e2e/shots/brief-now.png', 'e2e/shots/brief-A.png', 'e2e/shots/brief-B.png'],
      from: 'e2e/shots/brief-{now,A,B}.png'
    })
  })

  // 2026-12-11 改的:原来这里断言 `*` → pick(「展不开就只能给搜索词」)。但那批文件就在
  // hits 里,拿 glob 对一遍就知道是哪几条 —— 和花括号那支"算得出答案就摆答案"是同一个理由。
  it('★ 星号写法 → 按 glob 对 hits,摆出命中的那几条', () => {
    expect(
      // hits 故意按"dark 在前、02 在 01 前"喂 —— 那是 path-match 的相关度顺序,不是书写顺序。
      chooseMentionTarget('e2e/shots/sz-{light,dark}-*.png', [
        'e2e/shots/sz-dark-01-user.png',
        'e2e/shots/sz-light-02-tool.png',
        'e2e/shots/sz-light-01-user.png',
        'e2e/shots/sz-light-01-user.json',
        'e2e/shots/sz-sepia-01-user.png',
        'e2e/shots/sz-light-01/nested.png'
      ])
    ).toEqual({
      kind: 'choose',
      // `.json` 扩展名不对、`sepia` 不在花括号里、`*` 不跨 `/` —— 三条邻居都不进来。
      // 顺序:先按花括号书写顺序(light 那批在前),组内按字典序。
      paths: ['e2e/shots/sz-light-01-user.png', 'e2e/shots/sz-light-02-tool.png', 'e2e/shots/sz-dark-01-user.png'],
      from: 'e2e/shots/sz-{light,dark}-*.png'
    })
  })

  it('★ `NN` 占位段:严格对不上时当 `*` 再对一次(用户 12-11 报的原样那条)', () => {
    const hits = [
      'e2e/shots/szfocus-real-dark-00-user.png',
      'e2e/shots/szfocus-real-light-00-user.png',
      'e2e/shots/szfocus-real-light-01-thinking.png'
    ]
    expect(chooseMentionTarget('e2e/shots/szfocus-real-{light,dark}-NN-*.png', hits)).toEqual({
      kind: 'choose',
      paths: [
        'e2e/shots/szfocus-real-light-00-user.png',
        'e2e/shots/szfocus-real-light-01-thinking.png',
        'e2e/shots/szfocus-real-dark-00-user.png'
      ],
      from: 'e2e/shots/szfocus-real-{light,dark}-NN-*.png'
    })
  })

  it('占位段只认整段全大写重复字母;字面上真叫 NN 的文件优先', () => {
    expect(loosenPlaceholders('a-NN-*.png')).toBe('a-*-*.png')
    expect(loosenPlaceholders('shots/YYYY-MM-DD.png')).toBe('shots/*-*-*.png')
    // 不是整段 / 不是同一字母重复 / 小写 —— 都不动。
    expect(loosenPlaceholders('NNx-*.png')).toBe('NNx-*.png')
    expect(loosenPlaceholders('NAME-*.png')).toBe('NAME-*.png')
    expect(loosenPlaceholders('nn-*.png')).toBe('nn-*.png')
    // 严格匹配有结果就不放宽。
    expect(chooseMentionTarget('s/a-NN-*.png', ['s/a-NN-x.png', 's/a-01-x.png'])).toEqual({
      kind: 'open',
      path: 's/a-NN-x.png'
    })
  })

  it('★ 占位符 `<名字>` 只吃一段;省略号 `…` / `...` 可以跨好几层目录', () => {
    expect(
      chooseMentionTarget('e2e/shots/cf1209-<skin>-<theme>.png', [
        'e2e/shots/cf1209-mint-dark.png',
        'e2e/shots/cf1209-mint/dark.png'
      ])
    ).toEqual({ kind: 'open', path: 'e2e/shots/cf1209-mint-dark.png' })
    expect(
      chooseMentionTarget('ios/…/ChatCell.swift', ['ios/Selena/UI/Chat/ChatCell.swift', 'ios/Selena/UI/Chat/ChatCell.swift.orig'])
    ).toEqual({ kind: 'open', path: 'ios/Selena/UI/Chat/ChatCell.swift' })
    expect(chooseMentionTarget('ios/.../ChatLines.swift', ['ios/Selena/Model/ChatLines.swift'])).toEqual({
      kind: 'open',
      path: 'ios/Selena/Model/ChatLines.swift'
    })
    // 搜的词照样是最长的那段逐字文字。
    expect(mentionSearchQuery('ios/…ChatCell.swift')).toBe('ChatCell.swift')
    expect(mentionSearchQuery('e2e/shots/cf1209-<skin>-<theme>.png')).toBe('e2e/shots/cf1209-')
  })

  it('区间和星号混用 → glob 里区间也展开', () => {
    expect(
      chooseMentionTarget('s/f-{1..2}-*.png', ['s/f-1-a.png', 's/f-2-b.png', 's/f-3-c.png'])
    ).toEqual({ kind: 'choose', paths: ['s/f-1-a.png', 's/f-2-b.png'], from: 's/f-{1..2}-*.png' })
  })

  it('星号只命中一条 → 直接开它', () => {
    expect(chooseMentionTarget('e2e/shots/*.png', ['e2e/shots/a.png', 'e2e/shots/a.json'])).toEqual({
      kind: 'open',
      path: 'e2e/shots/a.png'
    })
  })

  it('星号一条都对不上 → 退回搜索词(不许按原样开)', () => {
    expect(chooseMentionTarget('e2e/shots/*.webp', ['e2e/shots/a.png'])).toEqual({
      kind: 'pick',
      query: 'e2e/shots/'
    })
  })

  it('★ 同名里只有一条不在点目录下 → 开它(`.selena-out/` 里的 scratch 副本不算歧义)', () => {
    expect(
      chooseMentionTarget('App.tsx', ['src/renderer/src/App.tsx', '.selena-out/fix1107/livefix/bak/App.tsx'])
    ).toEqual({ kind: 'open', path: 'src/renderer/src/App.tsx' })
    // 两条都在明处 → 照旧摊开挑。
    expect(chooseMentionTarget('index.ts', ['src/main/index.ts', 'src/preload/index.ts', '.wt/src/index.ts'])).toEqual({
      kind: 'pick',
      query: 'index.ts'
    })
  })

  it('★ 好几个同名的 → 交给 ⌘P,绝不替人猜', () => {
    // 开错一个文件比不开更糟 —— 它后面还可能被编辑。
    expect(chooseMentionTarget('index.ts', ['src/main/index.ts', 'src/preload/index.ts'])).toEqual({
      kind: 'pick',
      query: 'index.ts'
    })
  })

  it('★ 一个都搜不到 → 仍按原样开(索引有忽略名单,那些文件搜不到却读得到)', () => {
    // ⚠️ 这条只管**普通路径**。模式串走的是 ⓪(上面那几条),它绝不该落到这里。
    // `out/`、`dist/`、点开头的目录都不进索引(fs-ipc.ts 的 IGNORED),但 fs.read 读得到。
    // 这儿放弃的话,今天还能开的链接会被这次改动弄坏。真打不开时由编辑器报错。
    expect(chooseMentionTarget('out/renderer/index.html', [])).toEqual({
      kind: 'open',
      path: 'out/renderer/index.html'
    })
  })
})

describe('模式串索引 0 命中 → 列盘再对一次(12-17 e2e/shots 被 gitignore)', () => {
  const pat = 'e2e/shots/plotly-skin-journal-{light,dark}-chat-{0..3}.png'
  const listed = [
    ...['light', 'dark'].flatMap((s) => [0, 1, 2, 3].map((n) => ({ name: `plotly-skin-journal-${s}-chat-${n}.png`, type: 'file' as const }))),
    { name: 'plotly-skin-journal-light-preview.png', type: 'file' as const },
    { name: 'plotly-fail.png', type: 'file' as const },
    { name: 'sub', type: 'dir' as const }
  ]

  it('前提:索引里没有这些文件时,原来只能落到一个搜不到东西的 pick', () => {
    expect(chooseMentionTarget(pat, [])).toEqual({ kind: 'pick', query: 'e2e/shots/plotly-skin-journal-' })
  })

  it('★ 列出 e2e/shots 之后摆的是那 8 张本身,light 在前、序号顺着来', () => {
    const dir = mentionPatternDir(pat)
    expect(dir).toBe('e2e/shots')
    const t = chooseMentionTarget(pat, listedAsHits(dir as string, listed))
    expect(t.kind).toBe('choose')
    if (t.kind !== 'choose') return
    expect(t.paths).toEqual([
      ...['light', 'dark'].flatMap((s) => [0, 1, 2, 3].map((n) => `e2e/shots/plotly-skin-journal-${s}-chat-${n}.png`))
    ])
  })

  it('只剩一张对得上就直接开它', () => {
    const t = chooseMentionTarget('e2e/shots/plotly-{fail,nope}.png', listedAsHits('e2e/shots', listed))
    expect(t).toEqual({ kind: 'open', path: 'e2e/shots/plotly-fail.png' })
  })

  it('星号那一支同样吃列盘结果', () => {
    const t = chooseMentionTarget('e2e/shots/plotly-skin-*-preview.png', listedAsHits('e2e/shots', listed))
    expect(t).toEqual({ kind: 'open', path: 'e2e/shots/plotly-skin-journal-light-preview.png' })
  })

  it('mentionPatternDir:记号前的最后一个 / 为界;根下给 \'\';非模式串给 null', () => {
    expect(mentionPatternDir('e2e/shots/szfocus-real-{light,dark}-NN-*.png')).toBe('e2e/shots')
    expect(mentionPatternDir('e2e/{a,b}/x.png')).toBe('e2e')
    expect(mentionPatternDir('brief-{A,B}.png')).toBe('')
    expect(mentionPatternDir('skins/*.css')).toBe('skins')
    expect(mentionPatternDir('e2e/shots/a.png')).toBeNull()
  })

  it('listedAsHits 只要文件,根目录不加前缀', () => {
    expect(listedAsHits('', [{ name: 'a.md', type: 'file' }, { name: 'src', type: 'dir' }])).toEqual(['a.md'])
  })
})

describe('verifyFallbackTarget —— 项目里找不到,退到验证镜像再试一次', () => {
  it('★ 镜像里也是 0 条 → null,让原来那句"不在项目里"站得住', () => {
    expect(verifyFallbackTarget('strip-w4.png', [])).toBeNull()
  })

  it('★ 唯一命中 → 直接给文件,连带它的父目录(面板要展开到那儿才看得见)', () => {
    expect(verifyFallbackTarget('strip-w4.png', ['.selena-out/tabbar/strip-w4.png'])).toEqual({
      dir: '.selena-out/tabbar',
      file: '.selena-out/tabbar/strip-w4.png'
    })
  })

  it('镜像根下的文件 → dir 是空串(镜像根本身)', () => {
    expect(verifyFallbackTarget('README.md', ['README.md'])).toEqual({ dir: '', file: 'README.md' })
  })

  it('★ 好几个同名的 → 不猜,只展到第一条的父目录,人自己在树里挑', () => {
    // 「验证」面板没有 quick-open 覆层,给不出一个能摆候选的地方——这和 chooseMentionTarget
    // 在 ③「好几个同名」时交给 ⌘P 是同一个"不许替人猜"的理由,只是落地的手段不同。
    expect(
      verifyFallbackTarget('strip-w4.png', [
        '.selena-out/tabbar/strip-w4.png',
        '.selena-out/tabbar/recheck/strip-w4.png'
      ])
    ).toEqual({ dir: '.selena-out/tabbar' })
  })

  it('写全了路径、镜像里也确实是它 → 原样开,不被"还有别的同名"带偏', () => {
    expect(
      verifyFallbackTarget('.selena-out/tabbar/strip-w4.png', [
        '.selena-out/tabbar/strip-w4.png',
        '.selena-out/tabbar/recheck/strip-w4.png'
      ])
    ).toEqual({ dir: '.selena-out/tabbar', file: '.selena-out/tabbar/strip-w4.png' })
  })
})
