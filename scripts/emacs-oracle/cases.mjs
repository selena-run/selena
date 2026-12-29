// 编辑行为的对照用例:一串键 + 一段带光标(|)的文字。标准答案是真 Emacs 跑出来的 golden.json,
// Selena 这边由 e2e/emacs-oracle-probe.mjs 在真 Chromium 里按同一串键比对。
// 加用例:在这儿写一行 → scripts/emacs-oracle/run.sh 重新生成 golden.json → 跑探针。
// 有意和 Emacs 不同的写进 exempt.mjs,附理由。
import { textCases } from './cases-x.mjs'

export const CASES = []
const c = (id, keys, text, mode = 'text') => CASES.push({ id, keys, text, mode })
// ---- word motion
const texts = {
  en: '|hello world foo', punct: '|foo.bar(baz, qux) end', snake: '|foo_bar-baz qux', camel: '|fooBarBaz qux',
  apos: "|don't stop, it's ok", cjk: '|今天天气不错,我们去公园。明天再说', cjkfull: '|今天天气不错，我们去公园。明天再说',
  mix: '|用React写组件 and测试 done', kana: '|日本語ひらがなカタカナ漢字', emoji: '|a😀b 你好😀世界 👨‍👩‍👧 x', nl: '|one\n\n  two three\n', num: '|v1.2.3 x86-64', path: '|src/main/index.ts:42 `code` **bold**'
}
for (const [k, t] of Object.entries(texts)) {
  c(`fw-${k}`, 'M-f', t); c(`fw3-${k}`, 'M-f M-f M-f', t)
  const end = t.slice(1) + '|'
  c(`bw-${k}`, 'M-b', end); c(`bw3-${k}`, 'M-b M-b M-b', end)
  c(`kw-${k}`, 'M-d', t); c(`bkw-${k}`, 'M-DEL', end)
  c(`kw2-${k}`, 'M-d M-d', t); c(`bkw2-${k}`, 'M-DEL M-DEL', end)
}
// ---- case
c('up', 'M-u', '|hello world'); c('up-mid', 'M-u', 'foo|Bar baz'); c('up-punct', 'M-u', '|foo.bar baz')
c('cap-paren', 'M-c', '|(foo bar)'); c('cap-mid', 'M-c', 'fo|oBAR'); c('cap-snake', 'M-c', '|foo-bar baz'); c('cap-end', 'M-c', 'foo|'); c('cap-sp', 'M-c', '|  hELLO x')
c('cap-quote', 'M-c', '|"hello world"'); c('down', 'M-l', '|HELLO.WORLD x'); c('up-cu3', 'C-u 3 M-u', '|aa bb cc dd'); c('up-cjk', 'M-u', '|中文abc，def')
c('up-neg', 'C-u - M-u', 'hello world|')
c('up-region', 'C-SPC C-e M-u', '|hello world')
// ---- kill-line
c('kl', 'C-k', 'he|llo\nworld'); c('kl-eol', 'C-k', 'hello|\nworld'); c('kl-empty', 'C-k', 'a\n|\nb'); c('kl-eof', 'C-k', 'abc|')
c('kl-ws', 'C-k', 'abc|   \ndef'); c('kl3', 'C-k C-k C-k', '|a\nb\nc'); c('kl-cu', 'C-u C-k', '|1\n2\n3\n4\n5\n6'); c('kl-cu2', 'C-u 2 C-k', 'ab|c\ndef\nghi'); c('kl-cu0', 'C-u 0 C-k', 'abc|def\nx')
c('kl-type-kl', 'C-k x C-k', '|a\nb\nc'); c('kl-mv-kl', 'C-k C-n C-k', '|a\nb\nc')
c('kl-mark', 'C-SPC M-f C-k', '|foo bar baz\nnext')
c('kl-crlf', 'C-k', '|abc\r\ndef')
// ---- region / copy
c('cw-region', 'C-SPC M-f C-w', '|foo bar'); c('cw-noregion', 'C-w', 'foo bar|'); c('mw-noregion', 'M-w', 'foo| bar\nx')
c('mw-back', 'C-SPC M-b M-w', 'foo bar| baz'); c('mw-back-type', 'C-SPC M-b M-w X', 'foo bar| baz')
c('mw-then-kill', 'C-SPC M-f M-w C-k', '|foo bar'); c('mw-then-mw', 'C-SPC M-f M-w M-f', '|foo bar baz')
c('mark-type-move', 'C-SPC x M-f', '|foo bar baz'); c('mark-toggle-move', 'C-SPC M-f C-SPC M-f', '|foo bar baz qux')
c('mark-twice', 'C-SPC C-SPC', '|foo'); c('mark-twice-xx', 'C-SPC C-SPC M-f C-x C-x', '|foo bar')
c('mw-xx', 'C-SPC M-f M-w M-f C-x C-x', '|foo bar baz'); c('xx-nomark', 'C-x C-x', 'fo|o'); c('xx', 'C-SPC M-f C-x C-x', '|foo bar'); c('xx-xx', 'C-SPC M-f C-x C-x C-x C-x', '|foo bar')
c('cu-spc', 'C-SPC M-f C-SPC C-SPC M-f C-u C-SPC', '|foo bar baz')
c('cu-spc2', 'C-SPC C-SPC M-> C-u C-SPC', 'foo| bar baz')
c('mgt-pushes', 'M-> C-u C-SPC', 'foo| bar baz\nq'); c('mlt-xx', 'M-< C-x C-x', 'foo ba|r')
c('kr-append', 'M-d M-DEL', 'foo ba|r baz qux'); c('kr-append2', 'M-d M-d', '|foo bar baz'); c('kr-append3', 'M-DEL M-DEL', 'foo bar baz|')
// ---- yank
c('y', 'C-k C-y', '|abc'); c('y-xx', 'C-k C-y C-x C-x', '|abc'); c('y-xx-nk', 'M-d C-f C-y C-x C-x', '|abc def')
c('y-pop', 'M-d C-f M-d C-y M-y', '|aa bb cc'); c('y-pop2', 'M-d C-f M-d C-f M-d C-y M-y M-y', '|aa bb cc dd')
c('y-region', 'M-d C-f C-SPC M-f C-y', '|aa bb cc'); c('y-cu', 'M-d C-f C-u C-y', '|aa bb'); c('y-cu2', 'M-d C-f M-d C-u 2 C-y', '|aa bb cc'); c('y-pop-noyank', 'M-y', '|aa')
c('y-pop-y', 'M-d C-f M-d C-y M-y C-y', '|aa bb cc')
// ---- transpose
c('tc', 'C-t', 'ab|cd'); c('tc-eol', 'C-t', 'teh|'); c('tc-eol2', 'C-t', 'teh|\nx'); c('tc-bol', 'C-t', 'ab\n|cd'); c('tc-bob', 'C-t', '|ab'); c('tc-one', 'C-t', 'x\na|\nb'); c('tc-empty', 'C-t', 'ab\n|\ncd'); c('tc3', 'C-t C-t C-t', 'a|bcde'); c('tc-emoji', 'C-t', 'a😀|b'); c('tc-emoji2', 'C-t', 'a|😀b'); c('tc-cjk', 'C-t', '你|好吗'); c('tc-cu', 'C-u 3 C-t', 'a|bcdef')
c('tw', 'M-t', 'foo| bar'); c('tw-punct', 'M-t', 'foo,| bar.'); c('tw-end', 'M-t', 'foo bar|'); c('tw-start', 'M-t', '|foo bar'); c('tw-mid', 'M-t', 'foo b|ar baz'); c('tw-mid1', 'M-t', 'f|oo bar'); c('tw-lines', 'M-t', 'foo|\nbar'); c('tw-paren', 'M-t', 'fn(foo,| bar)'); c('tw-cjk', 'M-t', '苹果，|香蕉。'); c('tw-one', 'M-t', 'foo|'); c('tw-start-line2', 'M-t', 'aaa bbb\n|ccc ddd'); c('tw2', 'M-t M-t', 'a| b c d')
c('tw-snake', 'M-t', 'foo_bar| baz')
// ---- delete-char
c('dc', 'C-d', '|abc'); c('dc-emoji', 'C-d', 'a|😀b'); c('dc-zwj', 'C-d', '|👨‍👩‍👧x'); c('dc-region', 'C-SPC M-f C-d', '|foo bar'); c('dc-eol', 'C-d', 'ab|\ncd'); c('dc-cu3', 'C-u 3 C-d', '|abcdef'); c('dc-cu3-y', 'C-u 3 C-d C-e C-y', '|abcdef'); c('dc-eof', 'C-d', 'a|')
// ---- paragraph
const para = 'a1\na2\n\nb1\nb2\n\n\nc1\nc2'
c('fp', 'M-}', '|' + para); c('fp2', 'M-} M-}', '|' + para); c('fp3', 'M-} M-} M-}', '|' + para); c('bp', 'M-{', para + '|'); c('bp2', 'M-{ M-{', para + '|'); c('bp3', 'M-{ M-{ M-{', para + '|')
c('fp-ws', 'M-}', '|a1\n  \nb1'); c('bp-mid', 'M-{', 'a1\n\nb1\nb|2'); c('bp-start', 'M-{', 'a1\n\n|b1\nb2'); c('fp-js', 'M-}', '|' + para, 'js'); c('bp-js', 'M-{', para + '|', 'js'); c('fp-list', 'M-}', '|- a\n- b\n- c\n\nd')
c('fp-blank', 'M-}', 'a\n|\nb\nc\n\nd'); c('fp2-js', 'M-} M-}', '|' + para, 'js'); c('bp2-js', 'M-{ M-{', para + '|', 'js')
c('bp-js-sel', 'C-SPC M-{', para + '|', 'js')
// ---- sentence(M-% 是自定义的 goto-match-paren;M-q 是把 fill-column 放到无穷大的 fill-paragraph)
const say = '先看日志。再改代码！真的吗？是的。\n下一行 接着说\n\n第二段。完'
const en = 'Hello there.  How are you? "Fine." v1.2 ok\nnext line. End\n\nPara two. Done'
for (const [k, t] of Object.entries({ cjk: say, en })) for (const n of [1, 2, 3, 6]) {
  c(`se${n}-${k}`, Array(n).fill('M-e').join(' '), '|' + t); c(`sa${n}-${k}`, Array(n).fill('M-a').join(' '), t + '|')
}
c('se-mid', 'M-e', '先看|日志。再改'); c('sa-mid', 'M-a', '先看日志。再改|代码'); c('se-end', 'M-e', 'ab。|'); c('sa-start', 'M-a', '|ab')
c('se-blank', 'M-e', 'a\n|\n\nb c\n\nd'); c('sa-blank', 'M-a', 'a b\n\n|\nc'); c('se-indent', 'M-e', '|  foo bar\n\n  baz'); c('sa-indent', 'M-a', 'x\n\n  foo bar|')
c('se-semi', 'M-e', '|先看日志；再改代码。'); c('se-dots', 'M-e', '|等等…再说。'); c('se-quote', 'M-e', '|他说“走吧。”然后走了。'); c('se-paren', 'M-e', '|(see this.) Next one.'); c('se-half', 'M-e', '|先看日志.再改! ok? 好')
c('se-dotcjk', 'M-e', '|foo. 然后呢。'); c('se-multi', 'M-e', '|真的？！好。'); c('se-ell', 'M-e', '|wait... what')
c('se-mark', 'C-SPC M-e', '|先看日志。再改代码。'); c('se-list', 'M-e', '|- 一\n- 二\n- 三')
c('ks', 'M-k', '|先看日志。再改代码！'); c('ks2', 'M-k M-k C-y', '|先看日志。再改代码！真的吗？'); c('ks-en', 'M-k', '|Hello there.  How are you?'); c('ks-end', 'M-k', 'ab|'); c('ks-kl', 'M-k C-k', '|aa. bb\ncc'); c('ks-para', 'M-k', 'ab|\n\ncd ef'); c('ks-cu2', 'C-u 2 M-k', '|a. b. c. d')
c('ks-mark', 'C-SPC C-e M-k', '|aa. bb')
// ---- paren
c('mp-open', 'M-%', 'f|(a, (b), c) d'); c('mp-open2', 'M-% M-%', 'f|(a, (b), c) d'); c('mp-close', 'M-%', 'f(a, (b), c|) d'); c('mp-after', 'M-%', 'f(a, (b), c)| d'); c('mp-none', 'M-%', 'a|b'); c('mp-none3', 'C-u 3 M-%', 'a|b')
c('mp-sq', 'M-%', '|[a {b} c]'); c('mp-cjk', 'M-%', '看|（这个（内层）吧）好'); c('mp-corner', 'M-%', '|「你好『里』」'); c('mp-book', 'M-%', '|《书》'); c('mp-bk', 'M-%', '|【a】'); c('mp-quote', 'M-%', '|“a”'); c('mp-angle', 'M-%', '|<a>'); c('mp-miss', 'M-%', '|(a'); c('mp-mark', 'C-SPC M-%', '|(ab) c'); c('mp-mixed', 'M-%', '|(a]b)'); c('mp-lines', 'M-%', '|{\n a\n}')
c('mp-angle2', 'M-%', '|〈a〉'); c('mp-kk', 'M-%', '|〔a〕'); c('mp-full', 'M-%', '|［a］｛b｝')
// ---- sexp(按 js-mode 的括号与引号跑)
const code = 'foo(a.b, [c, "d e)"]) + 「甲（乙）」 x_y;\nif (z) {\n  go()\n}'
for (const n of [1, 2, 3, 4, 6]) {
  c(`xf${n}`, Array(n).fill('C-M-f').join(' '), '|' + code, 'js'); c(`xb${n}`, Array(n).fill('C-M-b').join(' '), code + '|', 'js')
}
c('xf-in', 'C-M-f C-M-f C-M-f', 'foo(|a.b, [c])', 'js'); c('xf-stuck', 'C-M-f', 'foo(a|) b', 'js'); c('xf-mid', 'C-M-f', 'fo|o_bar baz', 'js'); c('xf-end', 'C-M-f', 'ab |', 'js'); c('xf-tail', 'C-M-f', 'ab| ;', 'js'); c('xf-open', 'C-M-f', '|(a', 'js'); c('xf-nl', 'C-M-f', 'a|\n\n(b)', 'js'); c('xf-cu3', 'C-u 3 C-M-f', '|a b c d', 'js'); c('xf-esc', 'C-M-f', '|"a\\"b" c', 'js'); c('xf-instr', 'C-M-f', '"a| b" c', 'js'); c('xf-instr2', 'C-M-f', '"a b|" c', 'js'); c('xf-mark', 'C-SPC C-M-f', '|(a) b', 'js'); c('xf-cjk', 'C-M-f', '|你好（一）', 'js')
c('xf-instr3', 'C-M-f', '"a b|" c "d"', 'js'); c('xf-quote', 'C-M-f', '|"a b" c'); c('xf-lines', 'C-M-f', '|`a\nb` c', 'js'); c('xf-tail2', 'C-M-f', 'x // it|', 'js')
c('xb-stuck', 'C-M-b', 'foo(|a)', 'js'); c('xb-mid', 'C-M-b', 'foo_b|ar', 'js'); c('xb-start', 'C-M-b', '| a', 'js'); c('xb-close', 'C-M-b', 'a)|', 'js')
c('xn', 'C-M-n', '|foo a(b) c', 'js'); c('xn2', 'C-M-n C-M-n', '|a(b) [c] d', 'js'); c('xn-in', 'C-M-n', '(|a b)', 'js'); c('xn-none', 'C-M-n', '|a b', 'js'); c('xp', 'C-M-p', 'a(b) c|', 'js'); c('xp2', 'C-M-p C-M-p', 'a(b) [c] d|', 'js')
c('xu', 'C-M-u', code.replace('d e', 'd| e'), 'js'); c('xu-list', 'C-M-u', 'f(a, [b|])', 'js'); c('xu2', 'C-M-u C-M-u', 'f(a, [b|])', 'js'); c('xu3', 'C-M-u C-M-u C-M-u', 'f(a, [b|])', 'js'); c('xu-cjk', 'C-M-u', '看「甲（乙|）」', 'js')
c('xd', 'C-M-d', '|foo a(b)', 'js'); c('xd2', 'C-M-d C-M-d', '|f(a, [b])', 'js'); c('xd-none', 'C-M-d', '|a b', 'js'); c('xd-out', 'C-M-d', '(a|) (b)', 'js')
c('xk', 'C-M-k', 'f|(a, b) c', 'js'); c('xk2', 'C-M-k C-M-k C-y', '|f(a, b) c', 'js'); c('xk-stuck', 'C-M-k', '(a|)', 'js'); c('xk-cu2', 'C-u 2 C-M-k', '|a (b) c', 'js'); c('xk-kl', 'C-M-k C-k', '|f(a) b\nc', 'js')
c('xs', 'C-M-SPC', '|(a) [b] c', 'js'); c('xs2', 'C-M-SPC C-M-SPC', '|(a) [b] c', 'js'); c('xs-w', 'C-M-SPC C-w C-y', '|(a) [b] c', 'js'); c('xs-back', 'C-SPC C-M-b C-M-SPC', '(a) (b)|', 'js'); c('xs-fwd', 'C-SPC C-M-f C-M-SPC', '(a) |[b] c', 'js'); c('xs-stuck', 'C-M-SPC', '(a|)', 'js')
// ---- white space
c('jl', 'M-^', 'foo  \n   b|ar'); c('jl-cjk', 'M-^', '你好\n  世|界'); c('jl-mix', 'M-^', '你好\n  wo|rld'); c('jl-paren', 'M-^', 'foo(\n  b|ar'); c('jl-paren2', 'M-^', 'foo\n  )|'); c('jl-first', 'M-^', 'fo|o\nbar'); c('jl-blank', 'M-^', 'a\n\n|b'); c('jl2', 'M-^ M-^', 'a\nb\n|c'); c('jl-cu', 'C-u M-^', 'fo|o\n  bar'); c('jl-region', 'C-SPC M-> M-^', '|a\nb\nc'); c('jl-cu3', 'C-u 3 M-^', 'a\nb|\nc\nd\ne')
c('jl-region2', 'C-SPC M-> M-^', 'x\na|a\nb\nc'); c('jl-blankprev', 'M-^', '\n|b')
c('hs', 'M-\\', 'a  | \t b'); c('hs-nl', 'M-\\', 'a  \n | b'); c('hs-none', 'M-\\', 'a|b'); c('hs-cjk', 'M-\\', '你　 |　好')
c('sp', 'M-SPC', 'a  | \t b'); c('sp-none', 'M-SPC', 'a|b'); c('sp-one', 'M-SPC', 'a| b'); c('sp-one2', 'M-SPC', 'a |b'); c('sp-nl', 'M-SPC', 'a\n  |  b'); c('sp-cu3', 'C-u 3 M-SPC', 'a  |  b'); c('sp2', 'M-SPC M-SPC', 'a  |  b'); c('sp3', 'M-SPC M-SPC M-SPC', 'a  |  b')
c('bl', 'C-x C-o', 'a\n\n|\n\nb'); c('bl-top', 'C-x C-o', 'a\n|\n\n\nb'); c('bl-iso', 'C-x C-o', 'a\n|\nb'); c('bl-text', 'C-x C-o', 'a|a\n\n\nb'); c('bl-text1', 'C-x C-o', 'a|a\n\nb'); c('bl-none', 'C-x C-o', 'a|a\nb'); c('bl-ws', 'C-x C-o', 'a\n  \n |  \n\t\nb'); c('bl-eof', 'C-x C-o', 'a\n\n\n|'); c('bl-bob', 'C-x C-o', '|\n\n\na'); c('bl-eoftext', 'C-x C-o', 'a|\n\n\n'); c('bl-iso-ws', 'C-x C-o', 'a\n  | \nb'); c('bl-text-ind', 'C-x C-o', 'a|a\n\n\n  b'); c('bl-ws-ind', 'C-x C-o', 'a\n\n|\n   b')
// ---- mark paragraph / buffer
c('wb', 'C-x h', 'ab\nc|d\nef'); c('wb-type', 'C-x h M-w C-y', 'ab|c')
c('mh', 'M-h', 'a1\na|2\n\nb1\nb2\n\n\nc1\nc2'); c('mh-mid', 'M-h', 'a1\n\nb1\nb|2\n\n\nc1\nc2'); c('mh2', 'M-h M-h', '|' + para); c('mh3', 'M-h M-h M-h', '|' + para); c('mh4', 'M-h M-h M-h M-h', '|' + para); c('mh-last', 'M-h', 'a\n\nb1\nb|2'); c('mh-blank', 'M-h', 'a1\n|\nb1\nb2\n\nc'); c('mh-end', 'M-h', 'a\n\nb|'); c('mh-list', 'M-h', '- a\n- |b\n- c\n\nd'); c('mh-cu2', 'C-u 2 M-h', '|' + para); c('mh-region', 'C-SPC C-f M-h', '|' + para); c('mh-mv', 'M-h C-f M-h', '|' + para)
// ---- transpose lines
c('tl', 'C-x C-t', 'a\nb|b\nc'); c('tl2', 'C-x C-t C-x C-t', 'a\nb|b\nc\nd'); c('tl-first', 'C-x C-t', 'a|a\nbb\ncc'); c('tl-last', 'C-x C-t', 'aa\nb|b'); c('tl-one', 'C-x C-t', 'a|a'); c('tl-empty', 'C-x C-t', 'aa\n|\nbb'); c('tl-cu2', 'C-u 2 C-x C-t', 'a\nb|\nc\nd\ne'); c('tl-lastnl', 'C-x C-t', 'aa\nb|b\n'); c('tl-eof', 'C-x C-t', 'aa\nbb\n|')
// ---- upcase region
c('ur', 'C-SPC M-f C-x C-u', '|foo bar'); c('ur-back', 'C-SPC M-b C-x C-u', 'foo bar| x'); c('ur-none', 'C-x C-u', '|foo bar'); c('ur-xx', 'C-SPC M-f C-x C-u C-x C-x', '|foo bar')
// ---- zap
c('zc', 'M-z o', 'a|b foo bar'); c('zc-cjk', 'M-z 。', '|先看日志。再改'); c('zc-none', 'M-z q', '|abc'); c('zc-cu2', 'C-u 2 M-z o', '|foo boo'); c('zc-at', 'M-z a', '|abca'); c('zc2', 'M-z , M-z , C-y', '|a,b,c'); c('zc-case', 'M-z o', '|fOo'); c('zc-Case', 'M-z O', '|foO'); c('zc-nl', 'M-z b', '|a\nb c')
// ---- unfill
c('uf', 'M-q', 'aa bb\ncc |dd\nee\n\nff\ngg'); c('uf-cjk', 'M-q', '你好\n世|界\nabc\n中文，\n接着'); c('uf-ws', 'M-q', '  aa  \n   b|b\n  cc'); c('uf-dbl', 'M-q', 'aa  bb. cc\nd|d'); c('uf-list', 'M-q', '- aa\n  bb\n- c|c\n  dd'); c('uf-quote', 'M-q', '> aa\n> b|b'); c('uf-num', 'M-q', '1. aa\n   bb\n2. c|c')
c('uf-dot', 'M-q', 'aa.\nb|b')
// ---- dabbrev
c('da', 'M-/', 'foobar x foob|'); c('da2', 'M-/ M-/', 'appleone zz appletwo\napp|'); c('da-fwd', 'M-/ M-/', 'zebra1 zeb| zebra2'); c('da-end', 'M-/ M-/ M-/', 'zebra1 zeb| zebra2'); c('da-dup', 'M-/ M-/', 'zebra2 zebra1 zebra1 zeb|'); c('da-none', 'M-/', 'zebr|'); c('da-nostem', 'M-/', 'zebra |')
c('da-cu2', 'C-u 2 M-/', 'zebra2 zebra1 zeb|'); c('da-snake', 'M-/', 'zeb-ra_x.y zeb|'); c('da-mid', 'M-/', 'zebra zeb|x'); c('da-part', 'M-/', 'xzebra zeb|'); c('da-cjk', 'M-/', '排期看板。\n排期|'); c('da-cjkmid', 'M-/', '排期看板。\n先把排期|'); c('da-mix', 'M-/', '用zebra写\n用zeb|')
c('da-case', 'M-/', 'ZebRa zeb|'); c('da-Case', 'M-/', 'zebra Zeb|'); c('da-type', 'M-/ x M-/', 'zebraxy zebra zeb|'); c('da-mv', 'M-/ C-b M-/', 'zebraxy zebra zeb|'); c('da-un', 'M-/ C-/', 'zebra zeb|'); c('da-un2', 'M-/ M-/ C-/', 'zebra2 zebra1 zeb|'); c('da-spc', 'M-/ SPC M-/', 'zebra crossing zeb|')
// ---- line motion
c('nl-goal', 'C-n C-n', 'abcdef|\nxy\nabcdefgh'); c('nl-eol-goal', 'C-e C-n C-n', 'abc|def\nxy\nabcdefgh'); c('nl-last', 'C-n', 'abc\nde|f'); c('pl-first', 'C-p', 'ab|c\ndef'); c('cu5n', 'C-u 5 C-n', '|1\n2\n3\n4\n5\n6\n7\n8'); c('cun', 'C-u C-n', '|1\n2\n3\n4\n5\n6\n7\n8'); c('cucun', 'C-u C-u C-n', '|' + Array.from({ length: 20 }, (_, i) => i + 1).join('\n')); c('cu5cun', 'C-u 5 C-u C-n', '|' + Array.from({ length: 30 }, (_, i) => i + 1).join('\n')); c('cu12n', 'C-u 1 2 C-n', '|' + Array.from({ length: 30 }, (_, i) => i + 1).join('\n'))
c('cu-ins', 'C-u 8 *', '|'); c('cu-ins4', 'C-u *', '|'); c('cu5cu-ins', 'C-u 5 C-u 7', '|'); c('cuneg', 'C-u - 2 C-n', '1\n2\n3\n4|\n5'); c('cu-g', 'C-u 5 C-g', '|a')
c('cu-over', 'C-u 9 9 C-n', '|1\n2\n3'); c('cu-n-over-kbd', 'C-n C-n C-n', '|1\n2')
c('home', 'C-a', '    foo b|ar', 'js'); c('home2', 'C-a C-a', '    foo b|ar', 'js'); c('home-t', 'C-a', '    foo b|ar'); c('home2-t', 'C-a C-a', '    foo b|ar'); c('end', 'C-e', 'le|t a = 1 // hi', 'js'); c('end2', 'C-e C-e', 'le|t a = 1 // hi', 'js'); c('end2-ws', 'C-e C-e', 'le|t a = 1   ', 'js')
// ---- ⌃U 的各种形式:数字、负数、0、光一个 ⌃U
const nums = Array.from({ length: 9 }, (_, i) => `l${i + 1}`).join('\n')
c('cf5', 'C-u 5 C-f', '|abcdefgh'); c('cf-neg', 'C-u - 2 C-f', 'abcd|ef'); c('cb-neg', 'C-u - C-b', 'ab|cd'); c('cp-neg', 'C-u - 2 C-p', '1\n|2\n3\n4\n5'); c('right3', 'C-u 3 <right>', '|abcdef'); c('left-neg', 'C-u - 2 <left>', 'a|bcdef')
c('fw-cu2', 'C-u 2 M-f', '|aa bb cc'); c('fw-neg', 'C-u - 2 M-f', 'aa bb cc|'); c('bw-neg', 'C-u - M-b', '|aa bb'); c('fw-cu0', 'C-u 0 M-f', 'a|a bb'); c('fw-cu-minus0', 'C-u - 0 M-f', 'aa bb|'); c('fw-minus2', 'C-u - - M-f', '|aa bb cc')
c('ca-cu3', 'C-u 3 C-a', nums.replace('l2', 'l|2')); c('ce-cu3', 'C-u 3 C-e', nums.replace('l2', 'l|2')); c('ce-neg', 'C-u - C-e', nums.replace('l5', 'l|5')); c('ce-cu0', 'C-u 0 C-e', nums.replace('l5', 'l|5')); c('ce-over', 'C-u 5 0 C-e', nums.replace('l5', 'l|5')); c('ca-over', 'C-u 5 0 C-a', nums.replace('l5', 'l|5')); c('ca-indent', 'C-u 2 C-a', 'a|a\nbb\n  cc\ndd'); c('ca-neg', 'C-u - 2 C-a', '  aa\nbb\nc|c'); c('ca-cu0', 'C-u 0 C-a', 'aa\n  b|b'); c('down3', 'C-u 3 <down>', 'a|a\nbb\ncc\ndd\nee'); c('up-neg3', 'C-u - 2 <up>', 'a|a\nbb\ncc\ndd\nee'); c('spc-right', 'C-SPC <right> <right>', 'a|abcd'); c('spc-down', 'C-SPC <down>', 'a|a\nbb\ncc')
c('mlt-cu3', 'C-u 3 M-<', nums + '|'); c('mgt-cu3', 'C-u 3 M->', '|' + nums); c('mlt-cu', 'C-u M-< C-x C-x', 'foo ba|r')
c('fp-cu2', 'C-u 2 M-}', '|' + para); c('fp-neg', 'C-u - M-}', para + '|'); c('bp-neg', 'C-u - 2 M-{', '|' + para); c('fp-spc', 'C-SPC M-}', '|' + para); c('fp-tab', 'M-}', 'a|1\n \t\nb1\n'); c('bp-ws', 'M-{', 'a1\n  \nb1|'); c('fp-top', 'M-}', '|\n\na\nb\n\nc'); c('bp-text', 'M-{', 'a1\na|2\nb'); c('fp-eofnl', 'M-}', 'a\nb|\n')
c('se-cu2', 'C-u 2 M-e', '|aa. bb. cc.'); c('se-neg', 'C-u - M-e', 'aa. bb. cc.|'); c('sa-neg', 'C-u - 2 M-a', '|aa. bb. cc.'); c('ks-neg', 'C-u - M-k', 'aa. bb. cc.|')
c('kw-cu2', 'C-u 2 M-d', '|aa bb cc'); c('kw-neg', 'C-u - M-d', 'aa bb cc|'); c('bkw-cu2', 'C-u 2 M-DEL', 'aa bb cc|'); c('bkw-neg', 'C-u - 2 M-DEL', '|aa bb cc'); c('kw-over', 'C-u 9 M-d', 'aa| bb cc'); c('kw-cu0', 'C-u 0 M-d', 'aa| bb')
c('kl-neg', 'C-u - C-k', 'a\nb|b\nc'); c('kl-neg2', 'C-u - 2 C-k', 'a\nb\nc|c\nd'); c('kl-over', 'C-u 9 C-k', 'a\nb|b\nc'); c('kl-cu1', 'C-u 1 C-k', 'a|b\nc'); c('kl-cu0-bol', 'C-u 0 C-k', 'a\n|b'); c('kl-cu-y', 'C-u 2 C-k C-y', 'a|b\nc\nd'); c('kl-ws-eof', 'C-k', 'abc|  '); c('kl-ws-mid', 'C-k', 'abc |  \n  def'); c('kl-ws-line', 'C-k', '|  \nx'); c('kl-cu0-kl', 'C-u 0 C-k C-k', 'ab|cd\nx')
c('dc-neg', 'C-u - C-d', 'ab|cd'); c('dc-neg2', 'C-u - 2 C-d C-y', 'abc|d'); c('dc-cu1', 'C-u 1 C-d C-y', '|abc'); c('dc-over', 'C-u 9 C-d', 'a|bc'); c('dc-cu0', 'C-u 0 C-d', 'a|bc'); c('bs3', 'C-u 3 DEL', 'abcd|e'); c('bs3-y', 'C-u 3 DEL C-y', 'abcd|e'); c('bs-neg', 'C-u - DEL', 'ab|cd')
c('up-cu0', 'C-u 0 M-u', 'aa b|b cc'); c('up-neg2', 'C-u - 2 M-u', 'aa bb cc|'); c('cap-neg', 'C-u - M-c', 'aa bb|'); c('cap-cu2', 'C-u 2 M-c', '|aa bb cc'); c('cap-neg-mid', 'C-u - 1 M-c', 'aa BB c|C'); c('low-neg', 'C-u - 2 M-l', 'AA BB|')
c('tc-cu4', 'C-u 4 C-t', 'a|bcdef'); c('tc-neg', 'C-u - C-t', 'abc|def'); c('tc-neg2', 'C-u - 2 C-t', 'abc|def'); c('tc-over', 'C-u 9 C-t', 'a|bcd'); c('tw-cu2', 'C-u 2 M-t', 'aa| bb cc dd'); c('tw-neg', 'C-u - M-t', 'aa bb| cc dd'); c('tw-over', 'C-u 9 M-t', 'aa| bb cc')
c('tl-neg', 'C-u - C-x C-t', 'aa\nbb\nc|c\ndd'); c('tl-cu3', 'C-u 3 C-x C-t', 'aa\nb|b\ncc\ndd\nee\nff'); c('tl-over', 'C-u 9 C-x C-t', 'aa\nb|b\ncc'); c('tl-neg-over', 'C-u - 2 C-x C-t', 'aa\nbb\nc|c')
c('sp-cu0', 'C-u 0 M-SPC', 'a  |  b'); c('sp-neg', 'C-u - M-SPC', 'ab  \n | cd'); c('sp-neg3', 'C-u - 3 M-SPC', 'ab  \n | cd'); c('hs-cu', 'C-u M-\\', 'a  |  b'); c('hs-cu2', 'C-u 2 M-\\', 'a  |  b'); c('jl-neg', 'C-u - M-^', 'fo|o\n  bar\nx'); c('jl-cu0', 'C-u 0 M-^', 'fo|o\n  bar\nx')
c('zc-neg', 'C-u - M-z o', 'foo boo x|'); c('zc-neg2', 'C-u - 2 M-z o', 'foo boo x|'); c('zc-neg-none', 'C-u - M-z q', 'foo|')
c('y-cu-xx', 'M-d C-f C-u C-y C-x C-x', '|aa bb'); c('y-pop-cu2', 'M-d C-f M-d C-f M-d C-y C-u 2 M-y', '|aa bb cc dd'); c('y-pop-neg', 'M-d C-f M-d C-f M-d C-y C-u - M-y', '|aa bb cc dd'); c('y-cu-pop', 'M-d C-f M-d C-u C-y M-y', '|aa bb cc'); c('y-neg', 'M-d C-f M-d C-f M-d C-u - C-y', '|aa bb cc dd'); c('y-cu0', 'M-d C-f M-d C-u 0 C-y', '|aa bb cc'); c('y-cu2-y', 'M-d C-f M-d C-u 2 C-y C-y', '|aa bb cc')
c('mh-neg', 'C-u - M-h', para + '|'); c('mh-neg2', 'C-u - 2 M-h', para + '|'); c('mh-neg-mh', 'C-u - M-h C-u - M-h', para + '|'); c('mh-cu0', 'C-u 0 M-h', 'a1\na|2\n\nb')
// ⌃U × 括号:几段、往回、到头(停在正文两头算走够,停在右括号跟前不算)、0
c('xf-neg', 'C-u - C-M-f', 'a (b) c|', 'js'); c('xf-neg2', 'C-u - 2 C-M-f', 'a b c d|', 'js'); c('xf-cu', 'C-u C-M-f', '|a b c d e f', 'js'); c('xf-cu0', 'C-u 0 C-M-f', 'a| b', 'js'); c('xf-over', 'C-u 9 C-M-f', '|a b c', 'js'); c('xf-neg-over', 'C-u - 9 C-M-f', 'a b c|', 'js'); c('xf-over-in', 'C-u 9 C-M-f', '(|a b) c', 'js'); c('xf-cu-spc', 'C-SPC C-u 2 C-M-f', '|a b c', 'js')
c('xb-cu2', 'C-u 2 C-M-b', 'a b c|', 'js'); c('xb-neg', 'C-u - C-M-b', '|(a b) c', 'js'); c('xb-neg-over-in', 'C-u - 9 C-M-b', '(|a b) c', 'js')
c('xn-cu2', 'C-u 2 C-M-n', '|(a) x (b) (c)', 'js'); c('xn-neg', 'C-u - C-M-n', '(a) x (b)|', 'js'); c('xn-over', 'C-u 9 C-M-n', '|(a) (b)', 'js'); c('xp-cu2', 'C-u 2 C-M-p', '(a) x (b) (c)|', 'js'); c('xp-neg2', 'C-u - 2 C-M-p', '|(a) x (b) (c)', 'js')
c('xu-cu2', 'C-u 2 C-M-u', '(a (b (|c)))', 'js'); c('xu-neg', 'C-u - C-M-u', '(a (b (|c)))', 'js'); c('xu-neg2', 'C-u - 2 C-M-u', '(a (b (|c)))', 'js'); c('xu-over', 'C-u 9 C-M-u', '(a (b (|c)))', 'js')
c('xd-cu2', 'C-u 2 C-M-d', '|(a (b (c)))', 'js'); c('xd-neg', 'C-u - C-M-d', '(a (b (c)))|', 'js'); c('xd-over', 'C-u 9 C-M-d', '|(a (b (c)))', 'js')
c('xk-neg', 'C-u - C-M-k', 'a (b)| c', 'js'); c('xk-neg2', 'C-u - 2 C-M-k', 'a b c d|', 'js'); c('xk-cu', 'C-u C-M-k', '|a b c d e f', 'js'); c('xk-cu0', 'C-u 0 C-M-k', 'a| b', 'js'); c('xk-over', 'C-u 9 C-M-k', 'a |b c', 'js'); c('xk-over-in', 'C-u 9 C-M-k', '(|a b) c', 'js'); c('xk-cu2-y', 'C-u 2 C-M-k C-M-k C-y', '|a b c d', 'js'); c('xk-neg-xk', 'C-u - C-M-k C-M-k', 'a b| c d', 'js')
c('xs-cu2', 'C-u 2 C-M-SPC', '|(a) [b] c', 'js'); c('xs-cu', 'C-u C-M-SPC', '|a b c d e f', 'js'); c('xs-neg', 'C-u - C-M-SPC', '(a) [b]| c', 'js'); c('xs-neg-xs', 'C-u - C-M-SPC C-M-SPC', '(a) [b]| c', 'js'); c('xs-over', 'C-u 9 C-M-SPC', 'a |b c', 'js'); c('xs-over-in', 'C-u 9 C-M-SPC', '(|a b) c', 'js'); c('xs-cu2-more', 'C-M-SPC C-u 2 C-M-SPC', '|a b c d', 'js'); c('xs-xx', 'C-M-SPC C-x C-x', '|(a) b', 'js'); c('xs-pop', 'C-M-SPC C-u C-SPC', 'x |(a) b', 'js')
// ---- 断开一行 / 照字面插入
c('ol', 'C-o', 'ab|cd'); c('ol-bol', 'C-o', 'a\n|b'); c('ol-eol', 'C-o', 'ab|\nc'); c('ol-cu3', 'C-u 3 C-o', 'ab|cd'); c('ol-cu0', 'C-u 0 C-o', 'ab|cd'); c('ol-neg', 'C-u - C-o', 'ab|cd'); c('ol-mark', 'C-SPC M-f C-o', '|ab cd'); c('ol2', 'C-o C-o', 'ab|cd'); c('ol-type', 'C-o x C-o y', 'ab|cd'); c('ol-ws', 'C-o', 'ab  |cd'); c('ol-ind', 'C-o', '    ab|cd', 'js'); c('ol-js', 'C-o', '  if (a) {|  b }', 'js'); c('ol-un', 'C-u 3 C-o C-/', 'ab|cd'); c('ol-xx', 'C-SPC C-SPC M-f C-o C-x C-x', 'ab |cd ef'); c('ol-y', 'M-d C-o C-y', '|ab cd')
c('qi-x', 'C-q x', 'a|b'); c('qi-tab', 'C-q TAB', 'a|b'); c('qi-cj', 'C-q C-j', 'a|b'); c('qi-ret', 'C-q RET', 'a|b'); c('qi-esc', 'C-q ESC', 'a|b'); c('qi-cg', 'C-q C-g x', 'a|b'); c('qi-ca', 'C-q C-a', 'a|b'); c('qi-cq', 'C-q C-q', 'a|b'); c('qi-ck', 'C-q C-k', 'a|b\nc'); c('qi-del', 'C-q DEL', 'a|b'); c('qi-mx', 'C-q M-x', 'a|b')
c('qi-101', 'C-q 1 0 1 RET', 'a|b'); c('qi-101x', 'C-q 1 0 1 x', 'a|b'); c('qi-101s', 'C-q 1 0 1 SPC', 'a|b'); c('qi-101b', 'C-q 1 0 1 C-b x', 'a|bcd'); c('qi-240', 'C-q 2 4 0 RET', 'a|b'); c('qi-8', 'C-q 8', 'a|b'); c('qi-18', 'C-q 6 0 8', 'a|b'); c('qi-cjk', 'C-q 4 7 0 5 5 RET', 'a|b'); c('qi-emoji', 'C-q 3 7 3 0 0 0 RET', 'a|b'); c('qi-huge', 'C-q 7 7 7 7 7 7 7 7 RET', 'a|b'); c('qi-nul', 'C-q 0 RET', 'a|b')
c('qi-cu3', 'C-u 3 C-q x', 'a|b'); c('qi-cu', 'C-u C-q TAB', 'a|b'); c('qi-cu3-101', 'C-u 3 C-q 1 0 1 RET', 'a|b'); c('qi-cu0', 'C-u 0 C-q', 'a|b'); c('qi-neg', 'C-u - C-q', 'a|b'); c('qi-mark', 'C-SPC M-f C-q x', '|ab cd'); c('qi-un', 'C-q x C-q y C-/', 'a|b'); c('qi-un3', 'C-u 3 C-q TAB C-/', 'a|b'); c('qi-xx', 'C-SPC C-SPC C-f C-q x C-x C-x', '|ab')
// ---- 对调括号段(js 与 text 只在引号上不同,引号的另列)
for (const [k, t] of Object.entries({
  mid: 'foo |bar', midw: 'foo b|ar baz', eow: 'foo| bar baz', paren: 'f(a)| [b] c', in: '(a |b)', stuck: '(a|)', stuck2: '(|a b)', end: 'aa bb|', start: '|aa bb', one: 'aa|', nl: 'foo\n|bar', args: 'f(aa,| bb)', args2: 'f(aa, |bb, cc)', cjk: '你好 |世界', pair: '(a) |(b)', midparen: '(aa) (b|b)', open: 'aa (|bb) cc', open2: 'aa |(bb) cc', fn: 'foo(a) |bar(b)', dot: 'aa.bb |cc', sp: 'aa  |  bb'
})) c(`tx-${k}`, 'C-M-t', t)
c('tx-eq', 'C-M-t', 'a = |b', 'js'); c('tx-str', 'C-M-t', '"a b" |(c d) e', 'js')
c('tx2', 'C-M-t C-M-t', 'aa| bb cc dd', 'js'); c('tx-cu2', 'C-u 2 C-M-t', '(a)| [b] {c} d', 'js'); c('tx-neg', 'C-u - C-M-t', 'aa bb| cc', 'js'); c('tx-negmid', 'C-u - C-M-t', 'aa bb |cc', 'js'); c('tx-neg2', 'C-u - 2 C-M-t', 'aa bb cc| dd', 'js'); c('tx-over', 'C-u 9 C-M-t', 'aa| bb cc', 'js'); c('tx-negover', 'C-u - 9 C-M-t', 'aa bb| cc', 'js'); c('tx-cu0', 'C-u 0 C-M-t', 'aa bb| cc dd', 'js'); c('tx-cu0m', 'C-SPC M-f C-f C-u 0 C-M-t', '|aa bb cc dd', 'js'); c('tx-mark', 'C-SPC M-f C-M-t', '|aa bb cc', 'js'); c('tx-un', 'C-M-t C-/', 'aa| bb')
// ---- 对调两句、两段
const TS = 'M-m x t s', TP = 'M-m x t p'
for (const [k, t] of Object.entries({
  mid: 'Aa b|b. Cc dd. Ee ff.', start: '|Aa bb. Cc dd. Ee ff.', gap: 'Aa bb.| Cc dd. Ee ff.', gap2: 'Aa bb. |Cc dd. Ee ff.', mid2: 'Aa bb. Cc| dd. Ee ff.', last: 'Aa bb. Cc| dd.', end: 'Aa bb. Cc dd.|', one: 'Aa| bb.', nodot: 'Aa bb. C|c dd', nodot2: 'Aa b|b. Cc dd', cjk: '先看|日志。再改代码！真的吗？', cjkgap: '先看日志。|再改代码！真的吗？', cjk2: '先看日志。再|改代码！真的吗？是的。', nl: 'Aa b|b. Cc\ndd. Ee.', para: 'Aa. B|b.\n\nCc. Dd.', mix: 'Hello. 你|好。World! ok', dbl: 'Aa.  B|b.  Cc.', pstart: 'x.\n\n|Aa. Bb.', nlgap: 'Aa.\n|Bb.\nCc.', q: '他说“走|吧。”然后走了。'
})) c(`ts-${k}`, TS, t)
c('ts2', `${TS} ${TS}`, '|A a. B b. C c. D d.'); c('ts-cu2', `C-u 2 ${TS}`, '|A a. B b. C c. D d.'); c('ts-neg', `C-u - ${TS}`, 'A a. B b. C| c. D d.'); c('ts-neg2', `C-u - 2 ${TS}`, 'A a. B b. C| c. D d.'); c('ts-over', `C-u 9 ${TS}`, 'A| a. B b. C c.'); c('ts-negover', `C-u - 9 ${TS}`, 'A a. B b. C| c.'); c('ts-un', `C-u 2 ${TS} C-/`, 'A| a. B b. C c.')
for (const [k, t] of Object.entries({
  mid: 'a1\na|2\n\nb1\nb2\n\nc1', start: '|a1\na2\n\nb1\nb2\n\nc1', blank: 'a1\n|\nb1\nb2\n\nc1', bol2: 'a1\n\n|b1\nb2\n\nc1\n', mid2: 'a1\n\nb1\nb|2\n\nc1\n', midnl: 'a1\n\nb1\nb|2\n\nc1', last: 'a1\n\nb|1', eof: 'a1\n\nb1|', eofnl: 'a1\n\nb1\n|', one: 'a|1', dbl: 'a|1\n\n\nb1\n\nc', dbl2: 'a1\n\n\nb|1\n\nc1\n', top: '\n\n|a1\n\nb1\n', topmid: '\n\na|1\n\nb1\n\nc', nonl: 'a|1\n\nb1', ws: 'a|1\n  \nb1\n\nc', ind: 'a1\n\n  |b1\n\nc1\n', list: '- a|\n- b\n- c'
})) c(`tp-${k}`, TP, t)
c('tp2', `${TP} ${TP}`, '\na|1\n\nb1\n\nc1\n\nd1\n'); c('tp-cu2', `C-u 2 ${TP}`, '\na|1\n\nb1\n\nc1\n\nd1\n'); c('tp-neg', `C-u - ${TP}`, 'a1\n\nb1\n\nc|1\n\nd1\n'); c('tp-neg2', `C-u - 2 ${TP}`, '\na1\n\nb1\n\nc|1\n\nd1\n'); c('tp-over', `C-u 9 ${TP}`, 'a|1\n\nb1\n\nc1\n'); c('tp-negover', `C-u - 9 ${TP}`, 'a1\n\nb|1\n\nc1\n')
// 停在一段的头一行行首再往回走:先到它自己上面那个空行,不是再往上一段
c('bp-bol', 'M-{', 'a1\n\n|b1\nb2\n\nc1'); c('bp-bolind', 'M-{', 'a1\n\n  |b1'); c('bp-bol2', 'M-{', 'a1\n\nb1\n|b2\n\nc1'); c('bp-boldbl', 'M-{', 'a1\n\n\n|b1'); c('bp-boltop', 'M-{', '\n\n|a1\n\nb1'); c('bp-onblank', 'M-{', 'a1\n\n\n\n|\nb1')
// ---- 下一次剪切接上
c('ak-fwd', 'M-d C-e C-b C-M-w C-k', '|aa bb cc'); c('ak-back', 'M-d C-e C-M-w M-DEL', '|aa bb cc'); c('ak-empty', 'C-M-w M-d', '|aa bb'); c('ak-other', 'M-d C-M-w C-f M-d', '|aa bb cc'); c('ak-chain', 'M-d C-f C-M-w M-d M-d', '|aa bb cc dd ee'); c('ak-cw', 'M-d C-f C-SPC M-f C-M-w C-w', '|aa bb cc'); c('ak-cwback', 'M-d C-e C-SPC M-b C-M-w C-w', '|aa bb cc'); c('ak-y', 'M-d C-M-w C-y', '|aa bb'); c('ak-2', 'M-d C-f C-M-w C-M-w M-d', '|aa bb cc'); c('ak-cu2', 'M-d C-f C-M-w C-u 2 M-d', '|aa bb cc dd'); c('ak-yk', 'M-d C-y C-M-w M-d C-y', '|aa bb cc')
c('ak-mwthen', 'M-d C-f C-SPC M-f M-w C-M-w C-k', '|aa bb cc'); c('ak-cdn', 'M-d C-f C-M-w C-u 2 C-d', '|aa bb cc'); c('ak-cd', 'M-d C-f C-M-w C-d M-d', '|aa bb cc'); c('ak-type', 'M-d C-f C-M-w x M-d', '|aa bb cc'); c('ak-un', 'M-d C-f C-M-w M-d C-/ C-/', '|aa bb cc'); c('ak-pop', 'M-d C-f M-d C-f C-M-w M-d C-y M-y', '|aa bb cc dd'); c('ak-zap', 'M-d C-f C-M-w M-z b', '|aa xxb cc'); c('ak-active', 'C-SPC M-f C-M-w', '|aa bb cc'); c('ak-mw', 'M-d C-f C-SPC M-f C-M-w M-w', '|aa bb cc'); c('ak-mwback', 'M-d C-e C-SPC M-b C-M-w M-w', '|aa bb cc')
// ---- mark 的历史、失活之后
const four = 'aa bb cc dd ee'
c('mr-pops', 'C-SPC C-SPC M-f C-SPC C-SPC M-f C-SPC C-SPC M-> C-u C-SPC C-u C-SPC C-u C-SPC', '|' + four); c('mr-rotate', 'C-SPC C-SPC M-f C-SPC C-SPC M-f C-SPC C-SPC M-> C-u C-SPC C-u C-SPC C-u C-SPC C-u C-SPC', '|' + four)
c('mr-shift', 'M-f C-SPC C-SPC M-< x x M-> C-u C-SPC C-u C-SPC', '|' + four); c('mr-del', 'M-f M-f C-SPC C-SPC M-< M-d M-> C-u C-SPC C-u C-SPC', '|' + four)
c('mr-y', 'M-d M-> C-y C-u C-SPC', '|aa bb'); c('mr-empty', 'C-u C-SPC', 'a|b'); c('mr-region', 'M-f C-SPC M-f C-u C-SPC', '|' + four); c('mr-mgt-region', 'C-SPC M-> C-u C-SPC', 'aa| bb'); c('mr-pop-set', 'C-SPC C-SPC M-f C-SPC C-SPC M-f C-u C-SPC C-SPC M-f', '|' + four)
c('mr-same', 'C-SPC M-f C-SPC C-f C-b C-SPC C-u C-SPC C-u C-SPC', '|one two three') // 标记就在光标这儿,再按 ⌃⎵ 不多存一条
c('xx-type', 'C-SPC C-SPC M-f x C-x C-x', '|aa bb'); c('xx-before', 'M-f C-SPC C-SPC M-< x C-x C-x', '|aa bb'); c('xx-cu', 'C-SPC C-SPC M-f C-u C-x C-x', '|aa bb'); c('xx-cu-act', 'C-SPC M-f C-u C-x C-x', '|aa bb'); c('xx-kl', 'C-SPC C-SPC M-f M-f C-k C-x C-x M-f', '|aa bb cc'); c('xx-wb', 'C-x h M-w C-x C-x', 'a|b')
c('mark-twice-type', 'C-SPC C-SPC M-f M-f', '|aa bb'); c('mark-mv-twice', 'C-SPC M-f C-SPC C-SPC M-f', '|' + four); c('mark-up', 'C-SPC M-f M-u M-f', '|aa bb cc'); c('mark-tc', 'C-SPC C-e C-t C-b', '|abcd'); c('mark-cuspc-new', 'C-SPC C-SPC M-f C-u C-u C-SPC M-f', '|aa bb cc')
// ---- undo
c('un-kl', 'C-k C-/', '|abc def'); c('un-type', 'x y z C-/', '|abc'); c('un-kl-type', 'C-k x y z C-/', '|abc'); c('un-kl-type2', 'C-k x y z C-/ C-/', '|abc'); c('un-un', 'M-d C-f M-d C-/ C-/', '|aa bb cc'); c('un-redo-his', 'M-d C-f M-d C-/ C-/ M-_', '|aa bb cc'); c('un-point', 'M-d M-> C-/', '|aa bb cc'); c('un-cu2', 'M-d C-f M-d C-f M-d C-u 2 C-/', '|aa bb cc dd'); c('un-break', 'M-d C-f M-d C-/ C-f C-/', '|aa bb cc dd'); c('redo-point', 'M-d M-> C-/ M-_', '|aa bb cc'); c('redo-type', 'x y z M-> C-/ M-_', '|abc'); c('redo-case', 'M-u M-> C-/ M-_', '|abc def'); c('redo-yank', 'M-d M-> C-y M-< C-/ M-_', '|abc def'); c('redo-two', 'M-d M-d M-> C-/ C-/ M-_ M-_', '|aa bb cc'); c('redo-fresh', 'M-d C-/ x M-_', '|aa bb cc'); c('redo-un', 'M-d M-> C-/ M-_ C-/', '|aa bb cc'); c('un-case', 'M-u C-/', '|abc def'); c('un-yank', 'M-d C-y M-y C-/', '|abc def')
c('un-kl3', 'C-k C-k C-k C-/', '|a\nb\nc')
// 剪掉的那段里有标记,撤回来标记也回原处:⌃X ⌃X 又选得上
const cut = 'C-SPC M-b M-b C-w '
c('un-mark', cut + 'C-/ C-x C-x', 'one two three| four'); c('un-mark-redo', cut + 'C-/ M-_ C-/ C-x C-x', 'one two three| four'); c('un-mark-type', cut + 'x C-/ C-/ C-x C-x', 'one two three| four')
c('un-mark-y', cut + 'C-y C-/ C-/ C-x C-x', 'one two three| four'); c('un-mark-mgt', cut + 'M-> C-y C-/ C-/ C-x C-x', 'one two three| four'); c('un-mark-in', 'C-SPC C-SPC M-b C-k C-/ C-x C-x', 'one two| three')
// 连着删的几个字是一步撤;剪完又设过新标记的,更早那几个也照样回得去
c('un-mark-bs', 'C-SPC C-SPC DEL DEL DEL C-/ C-b C-x C-x', 'one two three| four'); c('un-mark-dc', 'C-SPC C-SPC C-b C-b <deletechar> <deletechar> C-/ C-x C-x', 'one two three| four'); c('un-mark-y-in', 'C-SPC M-b M-b C-w C-y C-b C-SPC C-/ C-/ C-x C-x', 'one two three| four'); c('un-mark-bs-type', 'C-SPC M-b M-b C-w x DEL C-/ C-/ C-/ C-x C-x', 'one two three| four'); c('un-mark-bs-redo', 'C-SPC C-SPC DEL DEL DEL C-/ M-_ C-/ C-b C-x C-x', 'one two three| four')
c('un-mark-ring', 'C-SPC C-SPC M-b C-SPC C-SPC M-b C-k M-< C-SPC C-SPC C-/ C-u C-SPC C-u C-SPC C-u C-SPC C-u C-SPC', 'one two three| four'); c('un-mark-new1', 'C-SPC C-SPC M-f C-SPC M-b M-b C-w M-< C-/ C-u C-SPC', 'one two| three four'); c('un-mark-new2', 'C-SPC C-SPC M-f C-SPC M-b M-b C-w M-< C-/ C-u C-SPC C-u C-SPC', 'one two| three four'); c('un-mark-new3', 'C-SPC C-SPC M-f C-SPC M-b M-b C-w M-< C-/ C-u C-SPC C-u C-SPC C-u C-SPC', 'one two| three four'); c('un-mark-kw2', 'C-SPC C-SPC M-b M-b M-d M-d C-u 2 C-/ C-x C-x', 'one two three| four'); c('un-mark-else', cut + 'M-< z M-> x C-/ C-/ C-/ C-x C-x', 'one two three| four')
c('un-type-yank', 'M-d x C-y C-/', '|abc def')
c('kw-type-kw', 'M-d x M-d', '|foo bar baz')
c('kw-arrow-kw', 'M-d <right> M-d', '|foo bar baz qux')
c('kw-crossline', 'M-d', 'foo|\n  bar baz', 'js'); c('kw-js', 'M-d', '|foo.bar(baz)', 'js'); c('bkw-js', 'M-DEL', 'foo.bar(baz)|', 'js'); c('fw-js', 'M-f', '|foo.bar(baz)', 'js'); c('fw3-js', 'M-f M-f M-f', '|foo_bar.baz(qux)', 'js'); c('bkw-js-bol', 'M-DEL', 'foo bar\n  |baz', 'js'); c('up-js-eol', 'M-u', 'foo|\nbar', 'js'); c('tw-js', 'M-t', 'f(a,| b)', 'js')
c('fw-js-cjk', 'M-f', '|// 中文注释，很长的一句 next', 'js')
c('tw-js-eol', 'M-t', 'foo|\nbar', 'js')
// ---- ⌥M x
textCases(c)
