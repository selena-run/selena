import { describe, expect, it } from 'vitest'
import { detectLanguage, highlightLines, tokenizeLine } from './scratch-highlight'

describe('detectLanguage', () => {
  it('空文字是纯文本', () => {
    expect(detectLanguage('')).toBe('text')
    expect(detectLanguage('   \n  ')).toBe('text')
  })
  it('JSON:对象或数组,且能被 JSON.parse 认出来', () => {
    expect(detectLanguage('{"a": 1, "b": [1,2,3]}')).toBe('json')
    expect(detectLanguage('[1, 2, 3]')).toBe('json')
  })
  it('看起来像 JSON 但解析不出来时,不该被硬判成 json', () => {
    expect(detectLanguage('{a: 1,}')).not.toBe('json')
  })
  it('YAML:大半行是 key: value 或 - 开头', () => {
    expect(detectLanguage('server:\n  host: localhost\n  port: 8080\ntags:\n  - a\n  - b')).toBe(
      'yaml'
    )
  })
  it('Shell:#! 起手认得', () => {
    expect(detectLanguage('#!/bin/bash\necho "hello"\nexport PATH=$PATH:/usr/local/bin')).toBe(
      'shell'
    )
  })
  it('Shell:if [ ... ]; then ... fi 这种典型形状', () => {
    expect(detectLanguage('if [ -f "$file" ]; then\n  echo found\nfi')).toBe('shell')
  })
  it('SQL:SELECT ... FROM ... 一眼认得', () => {
    expect(detectLanguage('SELECT id, name FROM users WHERE age > 18;')).toBe('sql')
  })
  it('Python:def 函数签名 + import', () => {
    expect(detectLanguage('import os\n\ndef greet(name):\n    print(f"hello {name}")')).toBe(
      'python'
    )
  })
  it('JS:function/const + 箭头函数 + import from', () => {
    expect(
      detectLanguage("import { useState } from 'react'\nconst App = () => {\n  return null\n}")
    ).toBe('js')
  })
  it('HTML:带闭合标签', () => {
    expect(detectLanguage('<!DOCTYPE html>\n<html>\n<body><p>hi</p></body>\n</html>')).toBe('html')
  })
  it('Markdown:标题 + 列表 + 代码块围栏', () => {
    expect(detectLanguage('# 标题\n\n- 条目一\n- 条目二\n\n```js\ncode\n```')).toBe('markdown')
  })
  it('随手写的大白话,认不出任何语言,老实说是纯文本', () => {
    expect(detectLanguage('今天下午三点开会,记得带上笔记本电脑。')).toBe('text')
  })
})

describe('tokenizeLine', () => {
  it("lang:'text' 原样吐出整行,不切词", () => {
    expect(tokenizeLine('hello world', 'text')).toEqual([{ text: 'hello world', cls: '' }])
  })
  it('JSON:字符串键值和数字都识别', () => {
    const tokens = tokenizeLine('  "a": 1,', 'json')
    expect(tokens.find((t) => t.cls === 'str')?.text).toBe('"a"')
    expect(tokens.find((t) => t.cls === 'num')?.text).toBe('1')
  })
  it('Shell:# 开头之后整段都是注释', () => {
    const tokens = tokenizeLine('echo hi # 这是注释', 'shell')
    const com = tokens.find((t) => t.cls === 'com')
    expect(com?.text).toBe('# 这是注释')
  })
  it('Shell:关键字识别(if/then/fi)', () => {
    const tokens = tokenizeLine('if true; then', 'shell')
    expect(tokens.filter((t) => t.cls === 'kw').map((t) => t.text)).toEqual(['if', 'then'])
  })
  it('SQL:关键字大小写不敏感', () => {
    const tokens = tokenizeLine('select * from users', 'sql')
    expect(tokens.filter((t) => t.cls === 'kw').map((t) => t.text)).toEqual(['select', 'from'])
    const tokensUpper = tokenizeLine('SELECT * FROM users', 'sql')
    expect(tokensUpper.filter((t) => t.cls === 'kw').map((t) => t.text)).toEqual(['SELECT', 'FROM'])
  })
  it('拼接所有 token 的 text 一定还原回原始那一行(不能丢字/多字)', () => {
    const lines = [
      ['  "a": 1, "b": "s\\"tr"', 'json'],
      ['if [ -f "$x" ]; then # c', 'shell'],
      ["SELECT * FROM t WHERE x = 'y';", 'sql'],
      ['def f(x):  # comment', 'python'],
      ['const a = `t${1}` // c', 'js'],
      ['<div class="a" id=\'b\'>text</div>', 'html'],
      ['# 标题 一行', 'markdown'],
      ['- 列表 `code` **bold**', 'markdown']
    ] as const
    for (const [line, lang] of lines) {
      const tokens = tokenizeLine(line, lang)
      expect(tokens.map((t) => t.text).join(''), `${lang}: ${line}`).toBe(line)
    }
  })
  it('HTML:标签名和属性名各自上色,属性值当字符串', () => {
    const tokens = tokenizeLine('<a href="x" class=\'y\'>', 'html')
    expect(tokens.filter((t) => t.cls === 'tag').map((t) => t.text)).toEqual(['<a', '>'])
    expect(tokens.filter((t) => t.cls === 'attr').map((t) => t.text)).toEqual(['href', 'class'])
    expect(tokens.filter((t) => t.cls === 'str').map((t) => t.text)).toEqual(['"x"', "'y'"])
  })
  it('HTML:注释整段一个 token', () => {
    const tokens = tokenizeLine('<!-- 这是注释 -->', 'html')
    expect(tokens).toEqual([{ text: '<!-- 这是注释 -->', cls: 'com' }])
  })
  it('Markdown:标题整行一个 token', () => {
    expect(tokenizeLine('## 二级标题', 'markdown')).toEqual([
      { text: '## 二级标题', cls: 'heading' }
    ])
  })
  it('Markdown:列表符号单独识别,内容按行内语法继续切', () => {
    const tokens = tokenizeLine('- 用 `code` 和 **bold**', 'markdown')
    expect(tokens[0]).toEqual({ text: '- ', cls: 'bullet' })
    expect(tokens.find((t) => t.cls === 'code')?.text).toBe('`code`')
    expect(tokens.find((t) => t.cls === 'bold')?.text).toBe('**bold**')
  })
})

describe('highlightLines', () => {
  it('按行切,行数和原文一致', () => {
    const lines = highlightLines('a\nb\nc', 'text')
    expect(lines).toHaveLength(3)
  })
})
