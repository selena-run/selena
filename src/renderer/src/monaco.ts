// Monaco editor bootstrap for the editor drawer (S5).
//
// We import a CURATED slice of Monaco rather than the full `monaco-editor` barrel:
//   • the editor core (editor.api),
//   • Monarch syntax highlighting for common languages (runs on the MAIN THREAD — no
//     worker, so every file type is colorized), and
//   • rich language services (IntelliSense / validation) for ONLY CSS, HTML and JSON —
//     the ones that matter for building websites.
// We deliberately DON'T pull in `vs/language/typescript`: its worker bundles the whole
// TypeScript compiler (~10 MB) and, inlined, ballooned the app bundle to ~26 MB. TS/JS
// still get full syntax highlighting via the basic-languages Monarch grammars above.
//
// Workers are imported as Vite `?worker&inline` so each is a self-contained blob: URL —
// loading the SAME way under the dev server (http) and the packaged app (file://),
// sidestepping the file:// worker-URL pitfalls. Cost: `worker-src blob:` in the CSP
// (see src/renderer/index.html).
//
// ⚠️ monaco-editor 0.56 起把 ESM 深路径全部重排、并且第一次开了 `exports` 字段限制访问
// (改版记见 node_modules/monaco-editor/CHANGELOG.md 的 0.56.0 Breaking Changes)。
// 旧的 `monaco-editor/esm/vs/…` 那套路径**不再能直接命中文件**——新 `exports` 里
// `"./*": "./esm/vs/*.js"` 这条通配会把旧路径的 `esm/vs/` 前缀再拼一遍,变成
// `esm/vs/esm/vs/…`,自然找不到。下面这批全部换成官方给的新入口:
//   `monaco-editor/editor`                          —— 编辑器核心(等价原来的 editor.api)
//   `monaco-editor/features/register.all`           —— 等价原来的 edcore.main(全部标准 contrib)
//   `monaco-editor/languages/definitions/<lang>/register` —— 等价原来 basic-languages 的 `.contribution`
//   `monaco-editor/languages/features/<lang>/register`    —— 等价原来 language/<lang> 的 `monaco.contribution`
// 逐个对照过新旧两份源码,注册逻辑(`languages.register` / `languages.onLanguage` 懒加载)
// 一字不差,只是文件挪了窝,不是语义变了。
import * as monaco from 'monaco-editor/editor/editor.api'

// EDITOR CONTRIBS (P0-3): `editor.api` alone is the BARE CORE — no find widget
// (Cmd+F), no context menu, no folding, no hover, and crucially no suggest UI, so
// the CSS/HTML/JSON workers below could never surface completions (only squiggles,
// which core renders). `features/register.all` registers all ~59 standalone editor
// contribs WITHOUT the language barrel (so the ~10MB TS compiler stays out, see below).
import 'monaco-editor/features/register.all'

// Main-thread syntax highlighting (Monarch) for common file types.
import 'monaco-editor/languages/definitions/javascript/register'
import 'monaco-editor/languages/definitions/typescript/register'
import 'monaco-editor/languages/definitions/html/register'
import 'monaco-editor/languages/definitions/css/register'
import 'monaco-editor/languages/definitions/markdown/register'
import 'monaco-editor/languages/definitions/xml/register'
import 'monaco-editor/languages/definitions/yaml/register'
import 'monaco-editor/languages/definitions/python/register'
import 'monaco-editor/languages/definitions/shell/register'
import 'monaco-editor/languages/definitions/go/register'
import 'monaco-editor/languages/definitions/lua/register'
import 'monaco-editor/languages/definitions/sql/register'
import 'monaco-editor/languages/definitions/ini/register'
import 'monaco-editor/languages/definitions/java/register'
import 'monaco-editor/languages/definitions/swift/register'
import 'monaco-editor/languages/definitions/objective-c/register'
import 'monaco-editor/languages/definitions/kotlin/register'
import 'monaco-editor/languages/definitions/rust/register'
import 'monaco-editor/languages/definitions/cpp/register'
// nginx 配置:monaco-editor 自己没收这个语言,但社区有现成的 Monarch 定义可以直接拿来用
// (按 http/proxy/ssl/gzip/fastcgi 等 nginx 模块分类着色,比手写的粗粒度规则细得多)。只取
// 它的分词表 `tokenConf`——跳过那个包里搭售的 hover/自动补全(要另装 @nginx/reference-lib
// 才能用)和它自带的配色主题(我们的编辑器统一跟着 app 自己的 vs/vs-dark 走,见下面 CodeEditor)。
//
// ⚠️ 但它的分词表把指令分成了 module.main/http.proxy/http.headers/http.upstream/
// module.events/module.log/module.http.addition 这些自造的 scope 名,不在 Monaco 通用的
// keyword/string/number/type/... 词表里——不管走内建 vs/vs-dark 还是 monaco-theme.ts 的
// CODE_TOKENS 调色板,这些 scope 都没人认,会整段塌缩成素色正文;只有恰好撞名的
// comment/number 才带色(nginx.conf 刚接入时就是这个半高亮的样子)。下面
// `remapNginxTokenizer` 把它们按语义重新归到通用 token 名上——upstream/server 块名归
// type,其余指令统一归 keyword,和 toml/makefile 那两份手写语法里 `type.identifier` 标
// 目标名、`keyword` 标语句是同一套分类逻辑。
import { tokenConf as nginxTokenConf } from 'monaco-editor-nginx/esm/conf'
import { withFunctionCalls } from './monaco-func-tokens'

const NGINX_SCOPE_REMAP: Record<string, string> = {
  'module.main': 'keyword',
  'module.http': 'keyword',
  'module.events': 'keyword',
  'module.log': 'keyword',
  'module.http.addition': 'keyword',
  'http.proxy': 'keyword',
  'http.headers': 'keyword',
  'http.upstream': 'type'
}

type NginxMonarchAction = string | { token?: string; [k: string]: unknown }
type NginxMonarchRule = [RegExp, NginxMonarchAction] | { include: string }

function remapNginxAction(action: NginxMonarchAction): NginxMonarchAction {
  if (typeof action === 'string') return NGINX_SCOPE_REMAP[action] ?? action
  if (action && typeof action.token === 'string') {
    return { ...action, token: NGINX_SCOPE_REMAP[action.token] ?? action.token }
  }
  return action
}

function remapNginxTokenizer(
  tokenizer: Record<string, NginxMonarchRule[]>
): Record<string, NginxMonarchRule[]> {
  const out: Record<string, NginxMonarchRule[]> = {}
  for (const [state, rules] of Object.entries(tokenizer)) {
    out[state] = rules.map((rule) =>
      Array.isArray(rule) ? [rule[0], remapNginxAction(rule[1])] : rule
    )
  }
  return out
}

// Rich language services (worker-backed IntelliSense) for the web-building trio.
import 'monaco-editor/languages/features/css/register'
import 'monaco-editor/languages/features/html/register'
import 'monaco-editor/languages/features/json/register'

import EditorWorker from 'monaco-editor/editor/editor.worker?worker&inline'
import JsonWorker from 'monaco-editor/languages/features/json/json.worker?worker&inline'
import CssWorker from 'monaco-editor/languages/features/css/css.worker?worker&inline'
import HtmlWorker from 'monaco-editor/languages/features/html/html.worker?worker&inline'

// Monaco reads MonacoEnvironment.getWorker off the worker global to spawn the right
// language worker by `label`. Set it once, at module load, before any editor is created.
;(self as unknown as { MonacoEnvironment: monaco.Environment }).MonacoEnvironment = {
  getWorker(_workerId: string, label: string): Worker {
    switch (label) {
      case 'json':
        return new JsonWorker()
      case 'css':
      case 'scss':
      case 'less':
        return new CssWorker()
      case 'html':
      case 'handlebars':
      case 'razor':
        return new HtmlWorker()
      default:
        return new EditorWorker()
    }
  }
}

// ── toml / makefile:monaco-editor 没带这两种 basic-language ────────────────
//
// go/lua/sql/ini/java 都在 monaco-editor 自带的 basic-languages 里(上面 import 的那批
// `register`),照抄前面的路子引入即可;nginx 有现成的社区包(见上面 nginxTokenConf)。
// 但 toml、makefile 上游都没收——`node_modules/monaco-editor/esm/vs/languages/definitions/`
// 目录下没有这两个文件夹,社区也没找到专门做这两种语言的 Monaco 包,只能自己手写一份最小
// Monarch 分词规则:纯主线程正则着色,不挂 worker、不做语义分析(补全/校验),和顶部注释里
// "Monarch 覆盖所有文件类型"的定位一致,不升级到 css/html/json 那一档 rich language service。
monaco.languages.register({ id: 'toml' })
monaco.languages.setMonarchTokensProvider('toml', {
  tokenizer: {
    root: [
      [/#.*$/, 'comment'],
      [/^\s*\[\[?[^\]#]+\]?\]/, 'type.identifier'], // [table] / [[array of tables]]
      [/^(\s*)([A-Za-z0-9_.-]+)(?=\s*=)/, ['', 'key']],
      [/=/, 'operator'],
      [/"""/, { token: 'string', next: '@stringMultiDouble' }],
      [/'''/, { token: 'string', next: '@stringMultiSingle' }],
      [/"/, { token: 'string', next: '@stringDouble' }],
      [/'/, { token: 'string', next: '@stringSingle' }],
      [/\btrue\b|\bfalse\b/, 'keyword'],
      [/-?\d{4}-\d{2}-\d{2}([Tt ][0-9:.]+([Zz]|[+-]\d{2}:\d{2})?)?/, 'number'],
      [/-?(0x[0-9a-fA-F]+|\d+(\.\d+)?([eE][+-]?\d+)?)/, 'number'],
      [/[{}[\],]/, 'delimiter']
    ],
    stringDouble: [
      [/[^"\\]+/, 'string'],
      [/\\./, 'string.escape'],
      [/"/, { token: 'string', next: '@pop' }]
    ],
    stringSingle: [
      [/[^']+/, 'string'],
      [/'/, { token: 'string', next: '@pop' }]
    ],
    stringMultiDouble: [
      [/"""/, { token: 'string', next: '@pop' }],
      [/[^"]+/, 'string'],
      [/"/, 'string']
    ],
    stringMultiSingle: [
      [/'''/, { token: 'string', next: '@pop' }],
      [/[^']+/, 'string'],
      [/'/, 'string']
    ]
  }
})

monaco.languages.register({ id: 'nginx' })
monaco.languages.setMonarchTokensProvider('nginx', {
  ...nginxTokenConf,
  tokenizer: remapNginxTokenizer(nginxTokenConf.tokenizer as unknown as Record<string, NginxMonarchRule[]>)
} as monaco.languages.IMonarchLanguage)

monaco.languages.register({ id: 'makefile' })
monaco.languages.setMonarchTokensProvider('makefile', {
  tokenizer: {
    root: [
      [/^\t.*$/, 'string'], // 配方行(shell 命令),不细分词——整行当字面量着色即可
      [/#.*$/, 'comment'],
      [/^\.[A-Z_]+\b/, 'keyword'], // .PHONY / .SUFFIXES 等特殊目标
      [/^[^\s:#=][^:=]*(?=\s*:(?!=))/, 'type.identifier'], // target:
      [/\$[({][^)}]+[)}]/, 'variable'],
      [/\$[@^<*?%+]/, 'variable'],
      [/:=|\?=|\+=|!=|=/, 'operator'],
      [/:/, 'delimiter']
    ]
  }
})

// ── TS/JS:补「函数名」token(--code-func 原来是死的,见 monaco-func-tokens.ts)───────
// 覆盖的是 `registerLanguage` 登记的那个**懒加载工厂**:TokenizationRegistry.registerFactory
// 后登记的会 dispose 掉先前的(tokenizationRegistry.js),而这里在模块求值时同步执行,早于任何
// 编辑器创建,所以原工厂一次都不会被解析。语言配置(括号/注释)仍由原登记的 onLanguageEncountered 给。
// ⚠️ 不能改用 setMonarchTokensProvider:原工厂若晚一步解析完,会把直接注册的那份覆盖回去。
for (const id of ['typescript', 'javascript'] as const) {
  monaco.languages.registerTokensProviderFactory(id, {
    create: async () =>
      withFunctionCalls(
        (id === 'typescript'
          ? await import('monaco-editor/languages/definitions/typescript/typescript')
          : await import('monaco-editor/languages/definitions/javascript/javascript')
        ).language as Parameters<typeof withFunctionCalls>[0]
      ) as monaco.languages.IMonarchLanguage
  })
}

// ── Monaco 自带的键,改掉几记 ────────────────────────────────────────────────
//
// ⌘F(查找)、⌘⌥F(查找替换)、⌘G(下一处)照它自带的,不用写。
//
// ⚠️ 这里是 **Monaco 全局**的,对每一个实例生效:代码编辑器、对比视图、以及对话里那个工具详情
//    弹窗。挂了 emacs 层的(眼下每一个都挂了)⌃S / ⌃R 由 editor/emacs-keys.ts 先接住,走不到
//    这儿;⌃S 那条是给没挂的只读代码框留的查找入口。
// ⚠️ 只动表里这几记,不碰别的:Monaco 的 ⌘K 系和弦(⌘K ⌘C 注释、⌘K ⌘0 折叠)是
//    2026-08-12 把前缀键从 ⌘K 换成 ⌘M 时**特意还给它的**,别顺手一起收走。
// ⚠️ 只在 mac 上换:非 mac 上 ⌃S 已经是「保存」,而整族 emacs 键在那边默认压根没绑
//    (见 defaultKeybindings 里那支空串),换了只会白白拿掉一个能用的查找键。
// 判平台读 `window.api.platform` —— 全仓一个来源(App.tsx 的 isMac 读的也是它),
// 不用 `navigator.platform`(已废弃,而且在 Electron 里报的是渲染进程的那一套)。
if (window.api?.platform === 'darwin') {
  monaco.editor.addKeybindingRules([
    // 没挂 emacs 层的只读代码框的查找。
    { keybinding: monaco.KeyMod.WinCtrl | monaco.KeyCode.KeyS, command: 'actions.find' },
    // ⌃G 只取消。Monaco 自带的是「转到行」,没有可取消的时候它会弹出来抢走焦点(转到行在 ⌥G g)。
    { keybinding: monaco.KeyMod.WinCtrl | monaco.KeyCode.KeyG, command: null },
    // ⌃J 是换行(emacs 的 `C-j`,editor/emacs-keys.ts 接)。Monaco 的 mac 键位里它是「把下一行
    // 并上来」,留着的话,改绑或解绑了「插入换行」之后按 ⌃J 会冷不丁地并行。
    { keybinding: monaco.KeyMod.WinCtrl | monaco.KeyCode.KeyJ, command: null },
    // 查找框开着时 ⌃G 就是关掉它。挂了 emacs 层的编辑器(眼下每一个都挂了)由取消链先收走,见
    // editor/emacs-keys.ts;这一条给没挂的兜底。
    { keybinding: monaco.KeyMod.WinCtrl | monaco.KeyCode.KeyG, command: 'closeFindWidget', when: 'editorFocus && findWidgetVisible' },
    // 光标在查找框里:往下 / 往上一处,和边打边找时一样。
    { keybinding: monaco.KeyMod.WinCtrl | monaco.KeyCode.KeyS, command: 'editor.action.nextMatchFindAction', when: 'findWidgetFocused' },
    { keybinding: monaco.KeyMod.WinCtrl | monaco.KeyCode.KeyR, command: 'editor.action.previousMatchFindAction', when: 'findWidgetFocused' },
    // 那几个开关。自带的 ⌥⌘R ⌥⌘L ⌥⌘W 在这个 app 里是右侧面板、左栏、关窗口,主进程先收走了,可按钮
    // 提示上还印着它们。提示照这儿最后登记的那条写,所以 ⌥S W 也登记一份 —— 真按下去 ⌥S 先被
    // 前缀键收走,由 editor/emacs-keys.ts 的 isearch-toggle-word 接着做。
    { keybinding: monaco.KeyMod.Alt | monaco.KeyCode.KeyR, command: 'toggleFindRegex', when: 'findWidgetFocused' },
    { keybinding: monaco.KeyMod.Alt | monaco.KeyCode.KeyC, command: 'toggleFindCaseSensitive', when: 'findWidgetFocused' },
    { keybinding: monaco.KeyMod.Alt | monaco.KeyCode.KeyL, command: 'toggleFindInSelection', when: 'findWidgetFocused' },
    { keybinding: monaco.KeyMod.chord(monaco.KeyMod.Alt | monaco.KeyCode.KeyS, monaco.KeyCode.KeyW), command: 'toggleFindWholeWord', when: 'findWidgetFocused' },
    ...[monaco.KeyCode.KeyR, monaco.KeyCode.KeyC, monaco.KeyCode.KeyL, monaco.KeyCode.KeyW].map((key) => ({
      keybinding: monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | key,
      command: null
    }))
  ])
}

/** Monaco language id for a filename (by extension); 'plaintext' when unknown. */
export function monacoLangFor(name: string): string {
  if (/\.tsx?$/i.test(name)) return 'typescript'
  if (/\.(jsx?|mjs|cjs)$/i.test(name)) return 'javascript'
  if (/\.html?$/i.test(name)) return 'html'
  if (/\.(css|scss|less)$/i.test(name)) return 'css'
  if (/\.json5?$/i.test(name)) return 'json'
  if (/\.(md|markdown)$/i.test(name)) return 'markdown'
  if (/\.ya?ml$/i.test(name)) return 'yaml'
  if (/\.(sh|bash|zsh)$/i.test(name)) return 'shell'
  if (/\.xml$/i.test(name)) return 'xml'
  if (/\.py$/i.test(name)) return 'python'
  if (/\.go$/i.test(name)) return 'go'
  if (/\.lua$/i.test(name)) return 'lua'
  if (/\.sql$/i.test(name)) return 'sql'
  if (/\.toml$/i.test(name)) return 'toml'
  if (/\.(ini|cfg)$/i.test(name)) return 'ini'
  if (/\.java$/i.test(name)) return 'java'
  if (/\.swift$/i.test(name)) return 'swift'
  if (/\.mm?$/i.test(name)) return 'objective-c'
  if (/\.kts?$/i.test(name)) return 'kotlin'
  if (/\.rs$/i.test(name)) return 'rust'
  if (/\.[ch]$/i.test(name)) return 'c'
  if (/\.(cpp|cc|cxx|hpp|hh|hxx)$/i.test(name)) return 'cpp'
  // Makefile 通常没有后缀(GNUmakefile/makefile/Makefile),.mk 是被 include 进来的子文件。
  if (/(^|[/\\])(gnu)?makefile$/i.test(name) || /\.mk$/i.test(name)) return 'makefile'
  // nginx 配置也没有统一后缀——只认公认的 nginx.conf,以及文件名里带 "nginx" 的 .conf
  // (比如 api-nginx.conf)。反过来把所有 .conf 都当 nginx 会错判成一大片别的程序的配置。
  if (/(^|[/\\])nginx\.conf$/i.test(name) || (/\.conf$/i.test(name) && /nginx/i.test(name))) return 'nginx'
  return 'plaintext'
}

export default monaco
