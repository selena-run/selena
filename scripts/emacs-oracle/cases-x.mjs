// Spacemacs 的 ⌥M x(SPC x,text)那一组的对照用例,由 cases.mjs 收进去。写法同那边。
export function textCases(c) {
  // ---- x TAB 整块挪缩进
  const block = '|  aa\n    bb\n\n  cc\ndd'
  const pick3 = 'C-SPC C-n C-n C-n C-e '
  c('x-ir', pick3 + 'M-m x TAB <right> <right>', block); c('x-ir-left', pick3 + 'M-m x TAB <left>', block); c('x-ir-left-over', pick3 + 'M-m x TAB <left> <left> <left>', block)
  c('x-ir-stop', pick3 + 'M-m x TAB S-<right>', '| aa\n   bb\n\n cc\ndd'); c('x-ir-stop2', pick3 + 'M-m x TAB S-<right> S-<right> S-<left>', '| aa\n   bb\n\n cc\ndd'); c('x-ir-unstop', pick3 + 'M-m x TAB S-<left>', '|   aa\n     bb\n\n   cc\ndd'); c('x-ir-unstop-flat', pick3 + 'M-m x TAB S-<left>', '|aa\n  bb\n\ncc\ndd')
  c('x-ir-hl', pick3 + 'M-m x TAB l l h L H', '| aa\n   bb\n\n cc\ndd'); c('x-ir-quit', pick3 + 'M-m x TAB <right> x', block); c('x-ir-quit-move', pick3 + 'M-m x TAB <right> C-a', block)
  c('x-ir-cu4', pick3 + 'C-u 4 M-m x TAB', block); c('x-ir-cu', pick3 + 'C-u M-m x TAB', block); c('x-ir-neg', pick3 + 'C-u - 2 M-m x TAB', block); c('x-ir-cu4-type', pick3 + 'C-u 4 M-m x TAB x', block)
  c('x-ir-bol', 'C-SPC C-n C-n M-m x TAB <right>', '|aa\nbb\ncc'); c('x-ir-midline', 'C-SPC C-n M-m x TAB <right>', 'a|a\nbb\ncc'); c('x-ir-back', 'C-SPC C-p M-m x TAB <right>', 'aa\nbb|\ncc'); c('x-ir-back-bol', 'C-SPC C-p M-m x TAB <right>', 'aa\n|bb\ncc')
  c('x-ir-nomark', 'M-m x TAB', 'a|a\nbb'); c('x-ir-oldmark', 'C-SPC C-SPC C-n M-m x TAB <right> <right>', '|aa\nbb\ncc'); c('x-ir-un', pick3 + 'M-m x TAB <right> <right> C-/', block); c('x-ir-un2', pick3 + 'M-m x TAB <right> <right> C-/ C-/', block)
  c('x-ir-xx', pick3 + 'M-m x TAB <right> C-e C-x C-x', block); c('x-ir-js', 'C-SPC C-n C-n M-m x TAB S-<right>', '|if (a) {\n  b()\n}', 'js')
  // ---- x u / x U
  c('x-dr', 'C-SPC C-e M-m x u', '|HELLO World'); c('x-dr-back', 'C-SPC C-a M-m x u', 'HELLO World|'); c('x-dr-part', 'C-SPC M-f M-m x u', 'HEL|LO World'); c('x-ur', 'C-SPC C-e M-m x U', '|hello world'); c('x-dr-un', 'C-SPC C-e M-m x u C-/', '|HELLO World')
  // ---- x l 整行
  const rows = '|pear 3\napple 20\nfig 100\nbanana 4'
  c('x-ls', 'M-m x l s', rows); c('x-ls-cu', 'C-u M-m x l s', rows); c('x-ls-rev', 'M-m x l S', rows); c('x-ls-rev-region', 'C-SPC C-n C-n M-m x l S', '|apple 20\npear 3\nfig 100\nbanana 4'); c('x-ls-region', 'C-SPC C-n C-n M-m x l s', rows); c('x-ls-un', 'M-m x l S C-/', rows)
  const table = '|a 30 x\nb 10 y\nc 20 z\nd 05 w'
  const rect = 'C-f C-f C-x SPC C-n C-n C-n C-f C-f '
  c('x-lc', rect + 'M-m x l c', table + '\nend'); c('x-lc-rev', rect + 'M-m x l C', table + '\nend'); c('x-lc-cu', rect + 'C-u M-m x l c', table + '\nend'); c('x-lc-eof', rect + 'M-m x l c', table); c('x-lc-mid', 'C-f C-f C-x SPC C-n C-n C-f C-f M-m x l c', 'zz\n|a 30 x\nb 10 y\nc 20 z\nd 05 w')
  c('x-lk', 'M-m x l k', '    foo ba|r baz'); c('x-lk-y', 'M-m x l k C-e C-y', '    foo ba|r baz'); c('x-lk-in', 'M-m x l k', '  |  foo'); c('x-lk-at', 'M-m x l k', '    |foo'); c('x-lk-twice', 'M-m x l k M-m x l k', '    foo ba|r baz'); c('x-lk-kl', 'M-m x l k C-k', '    foo ba|r baz'); c('x-lk-un', 'M-m x l k C-/', '    foo ba|r baz'); c('x-lk-kw', 'M-d M-m x l k', '    foo| bar baz'); c('x-lk-region', 'C-SPC M-f M-m x l k', '    foo| bar baz')
  // ---- x i 命名风格
  const names = { snake: 'foo_bar_baz', kebab: 'foo-bar-baz', lower: 'fooBarBaz', camel: 'FooBarBaz', upper: 'FOO_BAR_BAZ', cap: 'Foo_Bar_Baz', http: 'parseHTTPResponse2xx', one: 'foo', digits: 'v2_foo3Bar', run: 'foo__bar', edge: '_fooBar_' }
  for (const [k, name] of Object.entries(names)) for (const key of ['-', 'c', 'C', '_', 'U']) c(`x-i${key}-${k}`, `M-m x i ${key}`, `a = ${name.slice(0, 2)}|${name.slice(2)};`, k === 'kebab' ? 'lisp' : 'js')
  c('x-ik', 'M-m x i k', 'fo|oBar'); c('x-iu', 'M-m x i u', 'fo|oBar'); c('x-i-end', 'M-m x i _', 'x fooBar| y'); c('x-i-start', 'M-m x i _', 'x |fooBar y'); c('x-i-far', 'M-m x i C', 'foo_bar_ba|z'); c('x-i-none', 'M-m x i _', 'a | b'); c('x-i-un', 'M-m x i _ C-/', 'x fo|oBar y')
  for (let n = 1; n <= 7; n++) c(`x-ii${n}`, 'M-m x i i ' + Array(n).fill('i').join(' '), 'a = fo|o_bar;', 'lisp')
  c('x-ii-one', 'M-m x i i i i i i', 'fo|o'); c('x-ii-quit', 'M-m x i i i x', 'fo|o_bar'); c('x-ii-i', 'M-m x i i i C-f i', 'fo|o_bar'); c('x-i-region', 'C-SPC C-e M-m x i C', '|foo bar'); c('x-i-region-part', 'C-SPC M-f M-m x i U', 'foo|Bar_baz')
  // ---- x . 挪行
  c('x-dd', 'M-m x J', 'a|a\nbb\ncc'); c('x-dd2', 'M-m x J j', 'a|a\nbb\ncc'); c('x-dd-over', 'M-m x J j j j', 'a|a\nbb\ncc'); c('x-du', 'M-m x K', 'aa\nbb\nc|c'); c('x-du-over', 'M-m x K k k k', 'aa\nbb\nc|c'); c('x-dd-nl', 'M-m x J j', 'a|a\nbb\ncc\n')
  c('x-dot', 'M-m x .', 'a|a\nbb\ncc'); c('x-dot-j', 'M-m x . j', 'a|a\nbb\ncc'); c('x-dot-arrows', 'M-m x . <down> <down> <up>', 'a|a\nbb\ncc'); c('x-dot-JK', 'M-m x . J J K', 'a|a\nbb\ncc'); c('x-dot-q', 'M-m x . j q', 'a|a\nbb\ncc'); c('x-dot-quit', 'M-m x . j x', 'a|a\nbb\ncc'); c('x-dot-un', 'M-m x . j j C-/', 'a|a\nbb\ncc')
  c('x-dd-region', 'C-SPC C-n M-m x J', 'a|a\nbb\ncc\ndd'); c('x-dd-region2', 'C-SPC C-n M-m x J j', 'a|a\nbb\ncc\ndd'); c('x-du-region', 'C-SPC C-n M-m x K', 'aa\nb|b\ncc\ndd'); c('x-dd-region-bol', 'C-SPC C-n C-n M-m x J', '|aa\nbb\ncc\ndd'); c('x-dd-region-back', 'C-SPC C-p M-m x J', 'aa\nb|b\ncc\ndd'); c('x-dd-region-over', 'C-SPC C-n M-m x J j j', 'a|a\nbb\ncc')
  c('x-dd-cu2', 'C-u 2 M-m x J', 'a|a\nbb\ncc\ndd'); c('x-du-cu2', 'C-u 2 M-m x K', 'aa\nbb\nc|c\ndd'); c('x-dd-indent', 'M-m x J', 'if (a) {\n  b|()\n}\nc()', 'js'); c('x-dd-blank', 'M-m x J', 'a|a\n\nbb')
  c('x-dl', 'M-m x . l', 'aa b|b cc dd'); c('x-dl2', 'M-m x . l l', 'aa b|b cc dd'); c('x-dh', 'M-m x . h', 'aa bb c|c dd'); c('x-dh2', 'M-m x . h h', 'aa bb c|c dd'); c('x-dl-start', 'M-m x . l', 'aa |bb cc dd'); c('x-dl-end', 'M-m x . l', 'aa bb| cc dd'); c('x-dl-over', 'M-m x . l', 'aa b|b'); c('x-dl-punct', 'M-m x . l', 'f(a|a, bb)')
  c('x-dl-region', 'C-SPC M-f M-m x . l l', 'a |bb ccc'); c('x-dh-region', 'C-SPC M-f M-m x . h', 'abc |dd e'); c('x-dl-region-over', 'C-SPC M-f M-m x . l l l', 'a |bb c')
  // ---- x n 一行 / 每个一行
  const call = 'call(aa, |bb, cc)'
  c('x-n', 'M-m x n n', call, 'js'); c('x-n2', 'M-m x n n n', call, 'js'); c('x-n3', 'M-m x n n n n', call, 'js'); c('x-n-nest', 'M-m x n n', 'f(|a, g(b, c), "x, y", [1, 2])', 'js'); c('x-n-open', 'M-m x n n', 'const o = {|a: 1, b: 2}', 'js'); c('x-n-cu', 'C-u M-m x n n', 'f(\n  a,\n  |b\n)', 'js')
  // ---- x a 对齐。没选中时那边也要先有过标记才肯跑(r),所以都先设一个再收起来
  const O = 'C-SPC C-SPC '
  const eq = '|a = 1\nlonger = 22\nb  =  3'
  c('x-a=', O + 'M-m x a =', eq); c('x-a=-js', O + 'M-m x a =', eq, 'js'); c('x-a=-region', 'C-SPC C-n C-e M-m x a =', eq); c('x-a=-cu', O + 'C-u M-m x a =', eq); c('x-a=-mid', O + 'M-m x a =', 'none\na = 1\nlong|er = 22\n\nb = 3'); c('x-a=-two', O + 'M-m x a =', '|a = b = c\nlong = bb = c'); c('x-a=-un', O + 'M-m x a = C-/', eq); c('x-a=-none', O + 'M-m x a =', '|abc\ndef'); c('x-a=-point', O + 'M-m x a =', 'a = 1|\nlonger = 22')
  c('x-a,', O + 'M-m x a ,', '|a, bbb, c\naaaa, b, c'); c('x-a,-cu', O + 'C-u M-m x a ,', '|a, bbb, c\naaaa, b, c'); c('x-a,-eol', 'C-SPC C-n C-n M-m x a ,', '|[aa, b],\n  [a, bbb],\nend'); c('x-a,-tight', O + 'M-m x a ,', '|a,bbb,c\naaaa,b,c')
  c('x-a:', O + 'M-m x a :', '|a: 1\nlong: 2'); c('x-a:-cu', O + 'C-u M-m x a :', '|a: 1\nlong: 2'); c('x-a;', O + 'M-m x a ;', '|a; b\naaa; b')
  c('x-a|', O + 'M-m x a |', '|a | b | c\naaa | bbb | c')
  c('x-a&', O + 'M-m x a &', '|a & b \\\\\naaa & bbb \\\\'); c('x-a%', O + 'M-m x a %', '|a % b\naaa % b'); c('x-a\\', O + 'M-m x a \\', '|a \\\nlonger \\\nb \\'); c('x-am', O + 'M-m x a m', '|a + b\naaa + b'); c('x-am-all', O + 'M-m x a m', '|a + b - c * d / e\naaa + bbb - ccc * ddd / e')
  c('x-a(', O + 'M-m x a (', '|f (a)\nlong (b)'); c('x-a)', O + 'M-m x a )', '|(a )\n(long )'); c('x-a)-tight', O + 'M-m x a )', '|(a) x\n(long) y'); c('x-a{', O + 'M-m x a {', '|a {x}\nlong {y}'); c('x-a}', O + 'M-m x a }', '|{ a }\n{ long }'); c('x-a[', O + 'M-m x a [', '|a [1]\nlong [2]'); c('x-a]', O + 'M-m x a ]', '|[ a ] x\n[ long ] y')
  c('x-a.', 'C-SPC C-n C-e M-m x a .', '|a 1.5 b\nb 22.25 c'); c('x-a.-money', 'C-SPC C-n C-n C-e M-m x a .', '|tea 3.50\ncoffee 12.25\nbun 100'); c('x-a.-two', 'C-SPC C-n C-e M-m x a .', '|a 1.5 100\nb 22.25 7')
  c('x-ar', O + 'M-m x a r = RET', eq); c('x-ar-class', O + 'M-m x a r [=+] RET', '|a = b + c\nlong = bb + c'); c('x-ar-empty', O + 'M-m x a r RET', '|a b c\naaa bbb c'); c('x-ar-cjk', O + 'M-m x a =', '|名字 = 1\nab = 2\n一二三 = 3')
  const js = 'C-SPC C-n C-n C-e '
  c('x-aa', js + 'M-m x a a', '|const a = 1\nconst longer = 22\nlet b = 3', 'js'); c('x-aa-un', js + 'M-m x a a C-SPC C-SPC C-/', '|const a = 1\nconst longer = 22\nlet b = 3', 'js'); c('x-aa-comment', js + 'M-m x a a', '|a = 1; // one\nlonger = 22; // two\nb = 3; // three', 'js'); c('x-aa-op', js + 'M-m x a a', '|a += 1\nlonger = 22\nb = 3', 'js')
  // 真 Emacs 给 C 配了等号、行尾注释的规则,js 没有
  c('x-aa-c', js + 'M-m x a a', '|a = 1;\nlonger = 22;\nb = 3;', 'c'); c('x-aa-c-op', js + 'M-m x a a', '|a += 1;\nlonger = 22;\nb = 3;', 'c'); c('x-aa-c-comment', js + 'M-m x a a', '|a = 1; // one\nlonger = 22; // two\nb = 3; // three', 'c'); c('x-aa-c-val', js + 'M-m x a a', '|a =   1;\nlonger = 22;\nb = 3;', 'c'); c('x-aa-c-gap', 'C-SPC C-n C-n C-n C-e M-m x a a', '|a = 1;\nlonger = 22;\n\nb = 3;', 'c'); c('x-ac-c', O + 'M-m x a c', 'x = 0;\n\na = 1;\nlon|ger = 22;\nb = 3;\n\nccccccccc = 1;', 'c'); c('x-aa-c-decl', js + 'M-m x a a', '|int a = 1;\nunsigned longer = 22;\nchar b = 3;', 'c')
  c('x-aa-text', js + 'M-m x a a', '|a = 1\nlonger = 22\nb = 3'); c('x-ac', O + 'M-m x a c', 'x = 0\n\na = 1\nlon|ger = 22\nb = 3\n\nccccccccc = 1', 'js')
}
