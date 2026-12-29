import { describe, expect, it } from 'vitest'
import { nextCronRuns, SCRATCH_TOOLS, type ScratchTool } from './scratch-tools'

/** 按 id 从菜单表里取一条,取不到就让测试直接炸(说明表被改了但测试没跟上)。 */
function tool(id: string): ScratchTool {
  const t = SCRATCH_TOOLS.find((x) => x.id === id)
  if (!t) throw new Error(`没有这条工具:${id}`)
  return t
}

/** 大多数工具是同步的,但哈希那两条要 await Web Crypto —— 测试统一走 await,两种都收。 */
async function run(id: string, input: string): Promise<Awaited<ReturnType<ScratchTool['run']>>> {
  return tool(id).run(input)
}

describe('★ 菜单表本身', () => {
  it('id 各不相同 —— 撞了的话菜单里会出现两条一样的项', () => {
    const ids = SCRATCH_TOOLS.map((t) => t.id)
    expect(new Set(ids).size).toBe(ids.length)
  })
  it('每一条都有分组和标签,不是空串', () => {
    for (const t of SCRATCH_TOOLS) {
      expect(t.group.length).toBeGreaterThan(0)
      expect(t.label.length).toBeGreaterThan(0)
    }
  })
})

describe('canApply —— 菜单「按选中内容过滤」的判断,宁可多显示不能藏', () => {
  it('没写 canApply 的万能工具,任何字符串都算适用', () => {
    for (const id of [
      'json-escape',
      'yaml-to-json',
      'hash-md5',
      'hash-sha256',
      'b64-encode',
      'url-encode',
      'url-decode',
      'html-entity-encode',
      'html-entity-decode',
      'unicode-escape-encode',
      'unicode-escape-decode',
      'hex-encode',
      'text-upper',
      'text-lower',
      'text-camel',
      'text-snake',
      'text-title',
      'lines-strip-empty',
      'lines-dedupe',
      'lines-sort',
      'lines-number'
    ]) {
      expect(tool(id).canApply, id).toBeUndefined()
    }
  })

  it('JSON 那几条(格式化/压缩/可视化/转 YAML)—— 合法 JSON 才算适用', () => {
    for (const id of ['json-format', 'json-minify', 'json-visualize', 'json-to-yaml']) {
      expect(tool(id).canApply!('{"a":1}'), id).toBe(true)
      expect(tool(id).canApply!('不是 json'), id).toBe(false)
    }
  })

  it('反转义还原 —— 得解出来是个字符串字面量,不是随便什么合法 JSON', () => {
    const canApply = tool('json-unescape').canApply!
    expect(canApply('"abc"')).toBe(true)
    expect(canApply('{"a":1}')).toBe(false) // 合法 JSON,但解出来是对象不是字符串
    expect(canApply('abc')).toBe(false)
  })

  it('计算表达式 —— 纯空白/带字母的都不算', () => {
    const canApply = tool('math-eval').canApply!
    expect(canApply('1 + 2 * 3')).toBe(true)
    expect(canApply('   ')).toBe(false)
    expect(canApply('1 + a')).toBe(false)
  })

  it('进制互转 —— 认十进制/0x/0o/0b,认不出就不适用', () => {
    const canApply = tool('base-convert').canApply!
    expect(canApply('0x1a')).toBe(true)
    expect(canApply('hello')).toBe(false)
  })

  it('颜色互转 —— #hex / rgb() / hsl() 任一种', () => {
    const canApply = tool('color-convert').canApply!
    expect(canApply('#fff')).toBe(true)
    expect(canApply('rgb(1,2,3)')).toBe(true)
    expect(canApply('not a color')).toBe(false)
  })

  it('Base64 解码 —— 字符集 + 长度是 4 的倍数', () => {
    const canApply = tool('b64-decode').canApply!
    expect(canApply('aGVsbG8=')).toBe(true)
    expect(canApply('这不是 base64')).toBe(false)
  })

  it('十六进制字节还原 —— 偶数个 0-9a-f', () => {
    const canApply = tool('hex-decode').canApply!
    expect(canApply('68656c6c6f')).toBe(true)
    expect(canApply('abc')).toBe(false) // 奇数个
    expect(canApply('zzzz')).toBe(false)
  })

  it('时间戳 ⇄ 日期 —— 纯数字或者 Date 认得出来的日期串', () => {
    const canApply = tool('timestamp').canApply!
    expect(canApply('1700000000')).toBe(true)
    expect(canApply('2024-01-01')).toBe(true)
    expect(canApply('乱写的')).toBe(false)
  })

  it('JWT 解码 —— 至少 header.payload 两段', () => {
    const canApply = tool('jwt-decode').canApply!
    expect(canApply('a.b.c')).toBe(true)
    expect(canApply('a.b')).toBe(true)
    expect(canApply('nodot')).toBe(false)
  })

  it('chmod 互转 —— 八进制数字或者符号权限', () => {
    const canApply = tool('chmod-convert').canApply!
    expect(canApply('755')).toBe(true)
    expect(canApply('rwxr-xr-x')).toBe(true)
    expect(canApply('乱七八糟')).toBe(false)
  })

  it('CIDR 网段计算 —— 结构像 IP/前缀', () => {
    const canApply = tool('cidr-info').canApply!
    expect(canApply('192.168.1.0/24')).toBe(true)
    expect(canApply('not cidr')).toBe(false)
  })

  it('归属地查询 —— 合法 IPv4', () => {
    const canApply = tool('ip-lookup').canApply!
    expect(canApply('192.168.1.1')).toBe(true)
    expect(canApply('not an ip')).toBe(false)
  })

  it('Cron 下几次运行时间 —— 5 个空白分隔的字段', () => {
    const canApply = tool('cron-next').canApply!
    expect(canApply('0 9 * * 1-5')).toBe(true)
    expect(canApply('只有两段 字段')).toBe(false)
  })
})

describe('JSON 格式化 / 压缩', () => {
  it('合法 JSON 格式化出带缩进的多行', async () => {
    const r = await run('json-format', '{"a":1,"b":[1,2]}')
    expect(r.ok).toBe(true)
    expect(r.value).toBe(JSON.stringify({ a: 1, b: [1, 2] }, null, 2))
  })
  it('★ 只动空白:长整数、转义、1.0 都原样留着(和 M-x 的 JSON 格式化同一份)', async () => {
    const r = await run('json-format', '{"id":12345678901234567890,"s":"\\u4e2d","n":1.0}')
    expect(r.value).toBe('{\n  "id": 12345678901234567890,\n  "s": "\\u4e2d",\n  "n": 1.0\n}')
  })
  it('合法 JSON 压缩成一行', async () => {
    expect(await run('json-minify', '{\n  "a": 1\n}')).toEqual({ ok: true, value: '{"a":1}' })
  })
  it('不合法 JSON 报错而不是原样放回去', async () => {
    const r = await run('json-format', '{a:1}')
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/不是合法 JSON/)
  })
})

describe('JSON 转义 / 反转义', () => {
  it('转义:换行和引号都变成 JSON 字符串字面量该有的样子', async () => {
    expect(await run('json-escape', 'a"b\nc')).toEqual({ ok: true, value: '"a\\"b\\nc"' })
  })
  it('反转义:带引号带转义的字符串还原成原文', async () => {
    expect(await run('json-unescape', '"a\\"b\\nc"')).toEqual({ ok: true, value: 'a"b\nc' })
  })
  it('反转义:选中的不是字符串(比如是个数字)要报错,不能悄悄转成字符串', async () => {
    expect((await run('json-unescape', '123')).ok).toBe(false)
  })
  it('转义 → 反转义 往返得到原文(任意特殊字符)', async () => {
    const original = '带 emoji 😀、制表符\t、反斜杠\\ 的一段话'
    const escaped = await run('json-escape', original)
    expect(escaped.ok).toBe(true)
    expect(await run('json-unescape', escaped.value!)).toEqual({ ok: true, value: original })
  })
})

describe('JSON 可视化(kind:view,不替换选区)', () => {
  it('标了 kind:"view",且解析结果挂在 view 字段而不是 value', async () => {
    const t = tool('json-visualize')
    expect(t.kind).toBe('view')
    const r = await run('json-visualize', '{"a":1,"b":[1,2]}')
    expect(r.ok).toBe(true)
    expect(r.value).toBeUndefined()
    expect(r.view).toEqual({ a: 1, b: [1, 2] })
  })
  it('不合法 JSON 报错', async () => {
    expect((await run('json-visualize', '{a:1}')).ok).toBe(false)
  })
})

describe('JSON ⇄ YAML', () => {
  it('扁平映射:JSON → YAML', async () => {
    expect(await run('json-to-yaml', JSON.stringify({ name: 'foo', age: 30 }))).toEqual({
      ok: true,
      value: 'name: foo\nage: 30'
    })
  })
  it('嵌套映射 + 序列:JSON → YAML', async () => {
    const data = { server: { host: 'localhost', port: 8080 }, tags: ['a', 'b'] }
    expect(await run('json-to-yaml', JSON.stringify(data))).toEqual({
      ok: true,
      value: 'server:\n  host: localhost\n  port: 8080\ntags:\n  - a\n  - b'
    })
  })
  it('序列套映射(内联第一个键,k8s/docker-compose 最常见的形状):JSON → YAML → JSON 往返', async () => {
    const data = [
      { name: 'foo', role: 'admin' },
      { name: 'bar', role: 'user' }
    ]
    const yaml = await run('json-to-yaml', JSON.stringify(data))
    expect(yaml.ok).toBe(true)
    expect(yaml.value).toBe('- name: foo\n  role: admin\n- name: bar\n  role: user')
    expect(await run('yaml-to-json', yaml.value!)).toEqual({
      ok: true,
      value: JSON.stringify(data, null, 2)
    })
  })
  it('YAML → JSON:扁平映射', async () => {
    expect(await run('yaml-to-json', 'name: foo\nage: 30')).toEqual({
      ok: true,
      value: JSON.stringify({ name: 'foo', age: 30 }, null, 2)
    })
  })
  it('YAML → JSON:嵌套映射 + 序列', async () => {
    const yaml = 'server:\n  host: localhost\n  port: 8080\ntags:\n  - a\n  - b'
    expect(await run('yaml-to-json', yaml)).toEqual({
      ok: true,
      value: JSON.stringify(
        { server: { host: 'localhost', port: 8080 }, tags: ['a', 'b'] },
        null,
        2
      )
    })
  })
  it('YAML → JSON:布尔 / null / 数字 / 引号字符串都认得', async () => {
    const yaml = 'a: true\nb: false\nc: null\nd: ~\ne: 3.14\nf: "quoted: value"\ng: plain text'
    expect(await run('yaml-to-json', yaml)).toEqual({
      ok: true,
      value: JSON.stringify(
        { a: true, b: false, c: null, d: null, e: 3.14, f: 'quoted: value', g: 'plain text' },
        null,
        2
      )
    })
  })
  it('YAML → JSON:纯序列(标量数组)', async () => {
    expect(await run('yaml-to-json', '- a\n- b\n- c')).toEqual({
      ok: true,
      value: JSON.stringify(['a', 'b', 'c'], null, 2)
    })
  })
  it('YAML → JSON:整行注释和空行不影响解析', async () => {
    const yaml = '# 这是注释\nname: foo\n\nage: 30\n'
    expect(await run('yaml-to-json', yaml)).toEqual({
      ok: true,
      value: JSON.stringify({ name: 'foo', age: 30 }, null, 2)
    })
  })
  it('YAML 不支持 Tab 缩进,报错而不是解错', async () => {
    expect((await run('yaml-to-json', 'a:\n\tb: 1')).ok).toBe(false)
  })
  it('不是合法 YAML(缩进对不上)报错', async () => {
    expect((await run('yaml-to-json', 'a: 1\n  b: 2')).ok).toBe(false)
  })
  it('JSON → YAML → JSON 往返(嵌套更深的结构)', async () => {
    const data = { a: { b: { c: [1, 2, { d: 'e' }] } }, list: [] as unknown[], empty: {} }
    const yaml = await run('json-to-yaml', JSON.stringify(data))
    expect(yaml.ok).toBe(true)
    expect(await run('yaml-to-json', yaml.value!)).toEqual({
      ok: true,
      value: JSON.stringify(data, null, 2)
    })
  })
})

describe('计算表达式', () => {
  it('基本四则运算', async () => {
    expect(await run('math-eval', '1 + 2 * 3')).toEqual({ ok: true, value: '7' })
  })
  it('带括号和乘方', async () => {
    expect(await run('math-eval', '(1 + 2) ** 2')).toEqual({ ok: true, value: '9' })
  })
  it('空选区报错', async () => {
    expect((await run('math-eval', '   ')).ok).toBe(false)
  })
  it('★ 含字母的一律拒绝 —— 这是唯一的安全闸,不能被绕过', async () => {
    for (const bad of ['1+alert(1)', 'process.exit()', 'this', 'window', '1;2', '[]']) {
      const r = await run('math-eval', bad)
      expect(r.ok, `"${bad}" 不该被当成合法表达式放行`).toBe(false)
    }
  })
  it('除零得到 Infinity,不是有限数,报错而不是把 Infinity 塞回文档', async () => {
    expect((await run('math-eval', '1/0')).ok).toBe(false)
  })
})

describe('进制互转', () => {
  it('纯十进制数字给出四种进制', async () => {
    expect(await run('base-convert', '255')).toEqual({
      ok: true,
      value: '十进制 255 · 十六进制 0xff · 八进制 0o377 · 二进制 0b11111111'
    })
  })
  it('0x / 0o / 0b 前缀都认得,而且换算到同一个数', async () => {
    expect(await run('base-convert', '0xff')).toEqual(await run('base-convert', '255'))
    expect(await run('base-convert', '0o377')).toEqual(await run('base-convert', '255'))
    expect(await run('base-convert', '0b11111111')).toEqual(await run('base-convert', '255'))
  })
  it('负数不会被符号处理的 bug 算错(曾经的 `-0x1a` 会被双重取反成 +26)', async () => {
    expect(await run('base-convert', '-0x1a')).toEqual({
      ok: true,
      value: '十进制 -26 · 十六进制 -0x1a · 八进制 -0o32 · 二进制 -0b11010'
    })
  })
  it('认不出的字符串报错', async () => {
    expect((await run('base-convert', 'hello')).ok).toBe(false)
  })
})

describe('哈希', () => {
  // RFC 1321(MD5)附录 A.5 的官方测试向量,一个字都不能改。
  it('MD5:官方测试向量(RFC 1321 附录 A.5)', async () => {
    const vectors: [string, string][] = [
      ['', 'd41d8cd98f00b204e9800998ecf8427e'],
      ['a', '0cc175b9c0f1b6a831c399e269772661'],
      ['abc', '900150983cd24fb0d6963f7d28e17f72'],
      ['message digest', 'f96b697d7cb7938d525a2f31aaf161d0'],
      ['abcdefghijklmnopqrstuvwxyz', 'c3fcd3d76192e4007dfb496cca67e13b']
    ]
    for (const [input, expected] of vectors) {
      expect(await run('hash-md5', input), `md5(${JSON.stringify(input)})`).toEqual({
        ok: true,
        value: expected
      })
    }
  })
  it('MD5:跨 64 字节分块边界(超过一个 block 的长输入)', async () => {
    const r = await run('hash-md5', 'The quick brown fox jumps over the lazy dog')
    expect(r).toEqual({ ok: true, value: '9e107d9d372bb6826bd81d3542a419d6' })
  })
  it('SHA-256:官方测试向量(FIPS 180-4)', async () => {
    expect(await run('hash-sha256', '')).toEqual({
      ok: true,
      value: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    })
    expect(await run('hash-sha256', 'abc')).toEqual({
      ok: true,
      value: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    })
  })
})

describe('颜色互转', () => {
  it('#hex → rgb + hsl', async () => {
    expect(await run('color-convert', '#ff0000')).toEqual({
      ok: true,
      value: '#ff0000 · rgb(255, 0, 0) · hsl(0, 100%, 50%)'
    })
  })
  it('三位简写 hex 认得', async () => {
    expect(await run('color-convert', '#f00')).toEqual(await run('color-convert', '#ff0000'))
  })
  it('rgb() → hex + hsl', async () => {
    expect(await run('color-convert', 'rgb(0, 255, 0)')).toEqual({
      ok: true,
      value: '#00ff00 · rgb(0, 255, 0) · hsl(120, 100%, 50%)'
    })
  })
  it('hsl() → hex + rgb', async () => {
    expect(await run('color-convert', 'hsl(240, 100%, 50%)')).toEqual({
      ok: true,
      value: '#0000ff · rgb(0, 0, 255) · hsl(240, 100%, 50%)'
    })
  })
  it('灰色(饱和度为 0)不除零', async () => {
    expect(await run('color-convert', '#808080')).toEqual({
      ok: true,
      value: '#808080 · rgb(128, 128, 128) · hsl(0, 0%, 50%)'
    })
  })
  it('认不出的格式报错', async () => {
    expect((await run('color-convert', 'not-a-color')).ok).toBe(false)
  })
})

describe('编码转换', () => {
  it('Base64 编码 / 解码往返(含中文和 emoji,验证走的是 UTF-8 字节)', async () => {
    const original = '你好,世界 🌍'
    const encoded = await run('b64-encode', original)
    expect(encoded.ok).toBe(true)
    expect(await run('b64-decode', encoded.value!)).toEqual({ ok: true, value: original })
  })
  it('不合法 Base64 报错', async () => {
    expect((await run('b64-decode', '这不是 base64 ###')).ok).toBe(false)
  })
  it('URL 编码 / 解码往返', async () => {
    const original = 'a b/c?d=1&e=中文'
    const encoded = await run('url-encode', original)
    expect(await run('url-decode', encoded.value!)).toEqual({ ok: true, value: original })
  })
  it('不合法的 % 转义报错', async () => {
    expect((await run('url-decode', '%E4%')).ok).toBe(false)
  })
  it('10 位纯数字当秒级时间戳解', async () => {
    const r = await run('timestamp', '1700000000')
    expect(r).toEqual({ ok: true, value: new Date(1700000000 * 1000).toISOString() })
  })
  it('13 位纯数字当毫秒级时间戳解', async () => {
    const r = await run('timestamp', '1700000000000')
    expect(r).toEqual({ ok: true, value: new Date(1700000000000).toISOString() })
  })
  it('日期字符串转成毫秒时间戳', async () => {
    const r = await run('timestamp', '2023-11-14T22:13:20.000Z')
    expect(r).toEqual({ ok: true, value: String(new Date('2023-11-14T22:13:20.000Z').getTime()) })
  })
  it('两头都认不出来就报错', async () => {
    expect((await run('timestamp', '这不是日期也不是数字')).ok).toBe(false)
  })
  it('JWT 解码:header + payload 两段 JSON 都摆出来', async () => {
    // { "alg": "HS256", "typ": "JWT" } . { "sub": "1234567890", "name": "John Doe" } . <签名,不管>
    const jwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIn0.dummy-signature'
    const r = await run('jwt-decode', jwt)
    expect(r.ok).toBe(true)
    expect(r.value).toContain('"alg": "HS256"')
    expect(r.value).toContain('"sub": "1234567890"')
  })
  it('JWT 解码:段数不够报错', async () => {
    expect((await run('jwt-decode', 'onlyoneseg')).ok).toBe(false)
  })
  it('JWT 解码:base64url 解出来不是合法 JSON 就报错', async () => {
    expect((await run('jwt-decode', 'bm90LWpzb24.bm90LWpzb24.sig')).ok).toBe(false)
  })
  it('HTML 实体编码:& < > " \' 五个特殊字符', async () => {
    expect(await run('html-entity-encode', `<a href="x">B&b's</a>`)).toEqual({
      ok: true,
      value: '&lt;a href=&quot;x&quot;&gt;B&amp;b&#39;s&lt;/a&gt;'
    })
  })
  it('HTML 实体解码:具名实体 + 数字实体(十进制和十六进制)都认得', async () => {
    expect(await run('html-entity-decode', '&lt;b&gt;&amp;&#65;&#x42;')).toEqual({
      ok: true,
      value: '<b>&AB'
    })
  })
  it('HTML 实体解码:认不出的具名实体原样放回去,不瞎猜', async () => {
    expect(await run('html-entity-decode', '&notarealentity;')).toEqual({
      ok: true,
      value: '&notarealentity;'
    })
  })
  it('HTML 实体编码 → 解码往返', async () => {
    const original = `<script>alert("x & y")</script>`
    const encoded = await run('html-entity-encode', original)
    expect(await run('html-entity-decode', encoded.value!)).toEqual({ ok: true, value: original })
  })
  it('Unicode 转义编码:非 ASCII 转 \\uXXXX,ASCII 原样放过', async () => {
    expect(await run('unicode-escape-encode', 'a中b')).toEqual({ ok: true, value: 'a\\u4e2db' })
  })
  it('Unicode 转义编码 → 解码往返(含中文和 emoji)', async () => {
    const original = '你好 😀 world'
    const encoded = await run('unicode-escape-encode', original)
    expect(await run('unicode-escape-decode', encoded.value!)).toEqual({
      ok: true,
      value: original
    })
  })
  it('十六进制字节编码 / 解码往返(含中文,验证走的是 UTF-8 字节)', async () => {
    const original = '你好 hex'
    const encoded = await run('hex-encode', original)
    expect(encoded.ok).toBe(true)
    expect(await run('hex-decode', encoded.value!)).toEqual({ ok: true, value: original })
  })
  it('十六进制解码:奇数个字符报错', async () => {
    expect((await run('hex-decode', 'abc')).ok).toBe(false)
  })
  it('十六进制解码:非法字符报错', async () => {
    expect((await run('hex-decode', 'zzzz')).ok).toBe(false)
  })
})

describe('文本处理', () => {
  it('大写 / 小写', async () => {
    expect(await run('text-upper', 'AbC')).toEqual({ ok: true, value: 'ABC' })
    expect(await run('text-lower', 'AbC')).toEqual({ ok: true, value: 'abc' })
  })
  it('驼峰命名:认下划线、空格、连字符,也认已有的大小写边界', async () => {
    expect(await run('text-camel', 'hello world')).toEqual({ ok: true, value: 'helloWorld' })
    expect(await run('text-camel', 'hello-world_foo')).toEqual({ ok: true, value: 'helloWorldFoo' })
    expect(await run('text-camel', 'HelloWorld')).toEqual({ ok: true, value: 'helloWorld' })
  })
  it('下划线命名', async () => {
    expect(await run('text-snake', 'helloWorld')).toEqual({ ok: true, value: 'hello_world' })
    expect(await run('text-snake', 'Hello World')).toEqual({ ok: true, value: 'hello_world' })
  })
  it('每词首字母大写', async () => {
    expect(await run('text-title', 'hello world')).toEqual({ ok: true, value: 'Hello World' })
  })
  it('空选区一律报错,不是三条命名转换各自默默吐空字符串', async () => {
    for (const id of ['text-camel', 'text-snake', 'text-title']) {
      expect((await run(id, '   !!!   ')).ok, id).toBe(false)
    }
  })
  it('去空行:留下非空行,顺序不变', async () => {
    expect(await run('lines-strip-empty', 'a\n\n  \nb\nc')).toEqual({ ok: true, value: 'a\nb\nc' })
  })
  it('去重复行:保序,只留第一次出现的', async () => {
    expect(await run('lines-dedupe', 'a\nb\na\nc\nb')).toEqual({ ok: true, value: 'a\nb\nc' })
  })
  it('按字母排序', async () => {
    expect(await run('lines-sort', 'banana\napple\ncherry')).toEqual({
      ok: true,
      value: 'apple\nbanana\ncherry'
    })
  })
  it('加行号:宽度按总行数补齐对齐', async () => {
    const input = Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join('\n')
    const r = await run('lines-number', input)
    expect(r.ok).toBe(true)
    expect(r.value!.split('\n')[0]).toBe(' 1 | line1')
    expect(r.value!.split('\n')[9]).toBe('10 | line10')
  })
})

describe('权限(chmod)', () => {
  it('三位数字 → 符号权限', async () => {
    expect(await run('chmod-convert', '755')).toEqual({ ok: true, value: 'rwxr-xr-x' })
    expect(await run('chmod-convert', '644')).toEqual({ ok: true, value: 'rw-r--r--' })
    expect(await run('chmod-convert', '0777')).toEqual({ ok: true, value: 'rwxrwxrwx' })
  })
  it('四位数字(setuid)→ 符号权限里的 s', async () => {
    expect(await run('chmod-convert', '4755')).toEqual({ ok: true, value: 'rwsr-xr-x' })
  })
  it('特殊位但对应 x 没开 → 大写 S/T', async () => {
    expect(await run('chmod-convert', '4644')).toEqual({ ok: true, value: 'rwSr--r--' })
  })
  it('符号权限 → 数字,往返一致', async () => {
    expect(await run('chmod-convert', 'rwxr-xr-x')).toEqual({ ok: true, value: '755' })
    expect(await run('chmod-convert', 'rwsr-xr-x')).toEqual({ ok: true, value: '4755' })
  })
  it('带 ls -l 那种前导文件类型字符(10 位)也认得', async () => {
    expect(await run('chmod-convert', '-rw-r--r--')).toEqual({ ok: true, value: '644' })
    expect(await run('chmod-convert', 'drwxr-xr-x')).toEqual({ ok: true, value: '755' })
  })
  it('两头都认不出来就报错', async () => {
    expect((await run('chmod-convert', 'not valid')).ok).toBe(false)
  })
})

describe('CIDR 网段计算', () => {
  it('/24 的标准情况', async () => {
    expect(await run('cidr-info', '192.168.1.10/24')).toEqual({
      ok: true,
      value: '网络地址 192.168.1.0 · 广播地址 192.168.1.255 · 掩码 255.255.255.0 · 可用主机 254'
    })
  })
  it('/30 小网段', async () => {
    expect(await run('cidr-info', '10.0.0.5/30')).toEqual({
      ok: true,
      value: '网络地址 10.0.0.4 · 广播地址 10.0.0.7 · 掩码 255.255.255.252 · 可用主机 2'
    })
  })
  it('/31 和 /32 可用主机数是 0,不是负数', async () => {
    expect((await run('cidr-info', '10.0.0.0/31')).value).toMatch(/可用主机 0$/)
    expect((await run('cidr-info', '10.0.0.0/32')).value).toMatch(/可用主机 0$/)
  })
  it('IP 段超过 255 报错', async () => {
    expect((await run('cidr-info', '10.0.0.300/24')).ok).toBe(false)
  })
  it('前缀长度超范围报错', async () => {
    expect((await run('cidr-info', '10.0.0.0/33')).ok).toBe(false)
  })
  it('不像 CIDR 的字符串报错', async () => {
    expect((await run('cidr-info', 'not a cidr')).ok).toBe(false)
  })
})

describe('IP 归属查询', () => {
  it('私有地址(RFC 1918)就地判掉,不提第三方服务', async () => {
    const r = await run('ip-lookup', '192.168.1.1')
    expect(r.ok).toBe(true)
    expect(r.value).toMatch(/私有地址/)
    expect(r.value).toMatch(/没查网络/)
  })
  it('10.0.0.0/8 私有地址', async () => {
    expect((await run('ip-lookup', '10.1.2.3')).value).toMatch(/私有地址/)
  })
  it('回环地址', async () => {
    expect((await run('ip-lookup', '127.0.0.1')).value).toMatch(/回环地址/)
  })
  it('链路本地地址', async () => {
    expect((await run('ip-lookup', '169.254.1.1')).value).toMatch(/链路本地/)
  })
  it('运营商级 NAT(RFC 6598)', async () => {
    expect((await run('ip-lookup', '100.64.0.1')).value).toMatch(/运营商级 NAT/)
  })
  it('组播地址', async () => {
    expect((await run('ip-lookup', '224.0.0.1')).value).toMatch(/组播/)
  })
  it('广播地址', async () => {
    expect((await run('ip-lookup', '255.255.255.255')).value).toMatch(/广播/)
  })
  it('不像 IPv4 的字符串报错,不发请求', async () => {
    expect((await run('ip-lookup', 'not an ip')).ok).toBe(false)
  })
  it('公网地址在 Vitest 的 node 环境下(没有 window)优雅失败,不抛异常', async () => {
    const r = await run('ip-lookup', '8.8.8.8')
    expect(r.ok).toBe(false)
    expect(r.error).toBeTruthy()
  })
})

describe('Cron 下几次运行时间', () => {
  // ⚠️ 全部用 `new Date(y, m, d, h, min)` 这种**本地时区**构造器,不用 UTC ISO 字符串——
  // cron 的分/时字段是本地挂钟时间的意思,这个仓库跑测试的机器可能在任何时区(这台是
  // Asia/Shanghai,UTC+8),拿 `'...Z'` 字符串当起点、拿 `.toISOString()` 当期望值,两边会
  // 因为时区不同而对不上,而且换一台机器结果还不一样 —— 全程走本地构造器 + 本地取值,
  // 结果就跟运行机器的时区无关(见 cronNext 里 formatLocal 那条同样的教训)。
  const from = new Date(2024, 0, 1, 0, 0, 0) // 本地 2024-01-01 00:00:00,是个周一
  const at = (h: number, mi: number, day = 1): number => new Date(2024, 0, day, h, mi, 0).getTime()

  it('每 15 分钟一次', () => {
    const runs = nextCronRuns('*/15 * * * *', from, 4)
    expect(runs?.map((d) => d.getTime())).toEqual([at(0, 15), at(0, 30), at(0, 45), at(1, 0)])
  })
  it('每天凌晨 0 点', () => {
    const runs = nextCronRuns('0 0 * * *', from, 2)
    expect(runs?.map((d) => d.getTime())).toEqual([at(0, 0, 2), at(0, 0, 3)])
  })
  it('工作日早上 9 点(dow 是区间,dom 仍是 * —— 不触发 OR 那条坑)', () => {
    // 1 月 1 日是周一,9点还没到,所以下一次就是当天 9 点。
    const runs = nextCronRuns('0 9 * * 1-5', from, 1)
    expect(runs?.map((d) => d.getTime())).toEqual([at(9, 0, 1)])
  })
  it('★ dom 和 dow 都被限制时是 OR 不是 AND —— 标准 cron 最容易踩的坑', () => {
    // 每月 15 号,或者每周日,0点整。从 1 月 1 日(周一)找起,下一次该是最近的周日(1月7日),
    // 不是"等到 1 月 15 号又刚好是周日"那种 AND 语义(那样第一次命中要等到很久以后)。
    const runs = nextCronRuns('0 0 15 * 0', from, 1)
    expect(runs?.map((d) => d.getTime())).toEqual([at(0, 0, 7)])
  })
  it('不是 5 段的表达式报错', () => {
    expect(nextCronRuns('* * * *', from, 1)).toBeNull()
  })
  it('字段超出范围报错', () => {
    expect(nextCronRuns('60 * * * *', from, 1)).toBeNull()
  })
  it('menu 里的 cron-next 走的是真实的"此刻",这里只测它不报错、格式对', async () => {
    const r = await run('cron-next', '0 0 * * *')
    expect(r.ok).toBe(true)
    expect(r.value!.split('\n')).toHaveLength(5)
    expect(r.value!.split('\n')[0]).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  })
})
