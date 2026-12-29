// ─────────────────────────────────────────────────────────────────────────────
// 「可以挑的那些语言」—— 设置页那张挑拣单子的全部内容。方案 §3.2 的扩展。
// ─────────────────────────────────────────────────────────────────────────────
//
// ## 这张表和 catalog.ts 的 `builtinSpecs()` 是两回事
//
// | | `builtinSpecs()` | 这里 `knownServers()` |
// |---|---|---|
// | 什么时候在条目表里 | **永远在** | 用户在设置页挑了才进 |
// | 有多少条 | 7 | 41 |
// | 设置页「语言服务器」那张表 | 一直画着 | 挑过的才画 |
//
// ⚠️ **为什么不干脆把 50 条全并进 `builtinSpecs()`。** 两个后果,都不是体感问题:
//  ① 设置页那张表会变成 50 行,而其中 40 多行是这台机器上永远不会用的语言。
//     「装没装」那一列一水儿写着「没装」—— 那张表就从"诊断工具"退化成了壁纸,
//     而它存在的唯一理由是用户按了 ⌥. 没跳过去时能逐行对照。
//  ② `specsForFile` 会给每个后缀都匹配上条目,于是 §11 那条
//     `no-spec`(「`.f90` 还没有配语言服务」)永远不会出现,换成的是
//     `not-installed`(「Fortran 没装」)—— 对一个只是手滑打开了一个 .f90 的人,
//     后面那句是噪音,前面那句才是事实。
//
// ## 跨线的永远只有 id(红线,和 §12.5 同一条)
//
// 用户挑完,落盘的是 `userData/lsp/servers.json` 里的 `added: ["kotlin"]`,
// **一串 id**。远程项目要让 VM 也认得这几条时,过线的也只有这串 id ——
// 节点拿 id 来查**自己编译进去的这张表**。
//
// ⚠️ 别"顺手"把整条 spec 发过去。那一瞬间执行节点就成了任意命令执行端点
//    (`command.argv` 是控制面说了算的),而鉴权只有一个 Bearer 令牌。
//    这和 `lsp.install` 只报 `serverId`、不报包名是同一条红线。
//
// ## 这张表里的东西有多可信
//
// · `kind: 'npm'` 那 13 条**是真装起来握过手的** —— 2026-10-21 逐条装进临时前缀、
//   按这里写的 argv 起进程、发一次 `initialize`,收到了正常的 `result`。
//   包名和 bin 名另外用 `npm view <pkg> bin` 核过。不是凭印象写的。
// · `kind: 'download'` 那 11 条(§16.3,2026-10-22 补 10 条;§16.10,2026-10-23 加 kotlin)
//   **sha256 和 binPath 是真下真拆量出来的** ——
//   见 `download-assets.ts` 和生成它的 `scripts/lsp-download-manifest.mjs`。版本是钉死的,
//   不是 `latest`:`latest` 和 sha256 天生矛盾(上游一发版,每一条校验和都变成错的)。
//   它们**另外还带一句 `hint`**,因为上游缺某个平台的构建是常态(clangd 没有 linux-arm64,
//   serve-d 两个 OS 都只有 x86_64),缺的时候要有下文。
//   ⚠️ 其中 **kotlin 那一条多一行 `needsRuntime`**(A′ 档):包里不带 JVM,所以它和别的
//   10 条的区别不是"装不装得上",而是**装上了跑不跑得起来**(整段在 `LspRuntimeNeed`)。
// · `kind: 'toolchain'` 那 5 条(§16.2 的 B 档,P5-c,2026-10-23 补)**包名和入口点名
//   是对着各自 registry 的 API 查过的**,不是照着 README 抄的:
//   csharp-ls 0.28.0 / fsautocomplete 0.85.4(NuGet)、fortls 3.2.2 /
//   cmake-language-server 0.1.11(PyPI)、ruby-lsp 0.26.11(RubyGems,gemspec 的
//   `executables` 第一个就是 `ruby-lsp`)。五条的 `argv[0]` 都和查到的入口点对得上。
//   ⚠️ **只有 5 条,不是方案 §16.2 表里写的 6 条** —— 第 6 条(nix/nil)查实后退回
//   `system` 了,理由写在那条条目自己头上,一句话版:crates.io 上的 `nil` 是别人的包。
//   ⚠️ 这一档**没真装过**:这台沙箱上四个工具链只有 python3 在。pip 那一支真装真起过,
//   dotnet / gem 两支是 runner 的单测覆盖,不是端到端。
// · `kind: 'system'` 剩下那 13 条**没法在这台机器上实测**(它们跟着各自的工具链走)。
//   `hint` 是照着能抄的那一条命令,`argv[0]` 是该工具链装出来的可执行文件名。
//
// ⚠️ bin 名万一写错了,表现是设置页那一行**永远写着「没装」**,而用户明明装了 ——
//    不报错,只是对不上。退路是用户层 `servers.json` 里按同 id 整条覆盖(§3.2 的
//    后层盖前层),所以这不是死局;但别因为"有退路"就把没把握的条目也塞进来,
//    用户不会想到要去覆盖一条**我们自己提供**的条目。
//
// ## fileMatch 别贪
//
// 被这张表认领 = 按 ⌥. 时会被问到 = 可能起一个进程。所以认领范围必须是
// 「这个后缀基本只可能是这个语言」。
//
// ⚠️ 反面教材(想清楚了才没收进来的):**Ansible**。它的 playbook 就是普通 `.yml`,
//    要认领就得写 `fileMatch: ['.yml']` —— 那等于**每一个 yaml 文件**(k8s 清单、
//    CI 配置、docker-compose)都会多起一个 ansible server。宁可不给这一条。
//
// ## 实测踢掉的三条(2026-10-21,别照着"常用"再加回来)
//
// 这三条都写完了、argv 也对着官方 `--help` 核过,是**真装起来发请求**才发现不行的:
//
// · **Astro**(`astro-ls --stdio`)—— 握手会收到一条干净的 JSON-RPC error:
//   「The `typescript.tsdk` init option is required」。补上
//   `initializationOptions.typescript.tsdk` 指向 `typescript/lib` 就立刻成功 ——
//   但那是一个**绝对路径**,取决于这台机器上它装在哪儿,而这张表是纯静态数据,
//   写不出来。要支持它得先有一套"路径占位符"机制(而且占位符只在 managed 档对,
//   系统里本来就有 astro-ls 的人会被喂一个错路径 —— 又一种静默失败)。
// · **SQL**(`sql-language-server up --method stdio`)—— argv 对着它源码里的
//   `.example()` 核过,是对的。但这个包**今天全新装就是坏的**:依赖链里的
//   `sqlite3` 要 node-gyp 编译(Python 3.12 没了 distutils,直接失败),绕过之后
//   起进程又在 require 阶段崩在 `vscode-languageserver-protocol` 的 `exports`
//   限制上(它硬编了 `./lib/common/protocol` 这个新版已经不暴露的子路径)。
//   上游的问题,换什么 argv 都救不了。
// · **TOML 的 npm 档** —— 见下面 toml 那一条自己的注释,它改走 taplo 的 release 了。
//
// 共同点:**三条的 argv 都是对的**。光核包名和参数核不出这类问题,只有真装真握手能。

import { DOWNLOAD_ASSETS } from './download-assets'
import type { LspServerSpec } from '../../shared/lsp'

/** 挑拣单子里的一条。`keywords` 只用来搜,不进条目表。 */
export interface KnownServer {
  spec: LspServerSpec
  /**
   * 搜索用的别名。
   *
   * ⚠️ 这个字段不是装饰。搜索框里敲的是**人心里那个名字**,而它常常既不是 `id`
   *    也不是 `name`:「c++」(id 是 clangd)、「js」(name 是 TypeScript)、
   *    「k8s」(yaml)、「latex」(id 是 texlab)。只按 name/id 过滤的话,
   *    这些词一个都搜不到,而用户的结论会是「这里没有 C++」。
   */
  keywords: string[]
}

/** 后面每条都写 `.git` 兜底的理由,见下。 */
const GIT = '.git'

/**
 * 可以挑的那 43 条。
 *
 * ⚠️ **`rootMarkers` 结尾基本都有 `.git`,这是刻意的。** 没有它的话,一个
 *    `src/util.lua` 在一个没有 `.luarc.json` 的仓库里会判不出 root(回 `no-root`,
 *    §5.1),而 server 没有 rootUri 多半只能做单文件分析 —— 表现是"跳转时灵时不灵"。
 *    `.git` 作为**最后一档**是安全的:它排在语言自己的标记之后,只在那些都落空时
 *    才生效,而那时候"仓库根"是唯一还说得通的答案。
 */
export function knownServers(): KnownServer[] {
  return [
    // ── npm 那一档:Selena 能替你装(点一下) ──────────────────────────────────
    {
      spec: {
        id: 'bash',
        name: 'Bash / Shell',
        languages: ['shellscript'],
        fileMatch: ['.sh', '.bash', '.zsh', '.ksh'],
        rootMarkers: [GIT],
        // ⚠️ 这一条**不是 `--stdio`**,是子命令 `start`。照着别的条目顺手写
        //    `--stdio` 的话,进程起得来、立刻退出,屏幕上是一条 handshake-timeout。
        command: { argv: ['bash-language-server', 'start'] },
        install: { kind: 'npm', pkg: 'bash-language-server' }
      },
      keywords: ['sh', 'shell', 'zsh', 'bash', '脚本']
    },
    {
      spec: {
        id: 'html',
        name: 'HTML',
        languages: ['html'],
        fileMatch: ['.html', '.htm'],
        rootMarkers: ['package.json', GIT],
        command: { argv: ['vscode-html-language-server', '--stdio'] },
        // 和内置的 `json` 同一个包:装一次就有 html/css/json/markdown 四个 bin。
        install: { kind: 'npm', pkg: 'vscode-langservers-extracted' }
      },
      keywords: ['网页', 'web']
    },
    {
      spec: {
        id: 'css',
        name: 'CSS / SCSS / Less',
        // 一个条目认三种语言 —— 所以 `catalog.ts` 的 `EXT_LANGUAGE_ID` 里必须有
        // 这三个后缀的映射,否则三种都会退成 `languages[0]`(全当 css)。
        languages: ['css', 'scss', 'less'],
        fileMatch: ['.css', '.scss', '.less'],
        rootMarkers: ['package.json', GIT],
        command: { argv: ['vscode-css-language-server', '--stdio'] },
        install: { kind: 'npm', pkg: 'vscode-langservers-extracted' }
      },
      keywords: ['样式', 'sass', 'style']
    },
    {
      spec: {
        id: 'markdown',
        name: 'Markdown',
        languages: ['markdown'],
        fileMatch: ['.md', '.markdown'],
        rootMarkers: [GIT],
        command: { argv: ['vscode-markdown-language-server', '--stdio'] },
        install: { kind: 'npm', pkg: 'vscode-langservers-extracted' }
      },
      keywords: ['md', '文档', 'doc']
    },
    {
      spec: {
        id: 'dockerfile',
        name: 'Dockerfile',
        languages: ['dockerfile'],
        // 第一条是 glob:Dockerfile 通常**没有后缀**,只写 '.dockerfile' 的话
        // 真正那个叫 `Dockerfile` 的文件一个都匹配不上。
        fileMatch: ['Dockerfile', 'Dockerfile.*', '.dockerfile'],
        rootMarkers: [GIT],
        command: { argv: ['docker-langserver', '--stdio'] },
        install: { kind: 'npm', pkg: 'dockerfile-language-server-nodejs' }
      },
      keywords: ['docker', '容器', 'container']
    },
    {
      spec: {
        id: 'vue',
        name: 'Vue',
        languages: ['vue'],
        fileMatch: ['.vue'],
        rootMarkers: ['package.json', GIT],
        command: { argv: ['vue-language-server', '--stdio'] },
        // ⚠️ 和内置的 typescript 同病:它要在模块树里找得到 `typescript`,
        //    否则起得来、回答全是空的(见 catalog.ts 那条 extraPkgs 的注释)。
        install: { kind: 'npm', pkg: '@vue/language-server', extraPkgs: ['typescript@5'] }
      },
      keywords: ['vuejs', 'sfc', '前端']
    },
    {
      spec: {
        id: 'svelte',
        name: 'Svelte',
        languages: ['svelte'],
        fileMatch: ['.svelte'],
        rootMarkers: ['package.json', GIT],
        command: { argv: ['svelteserver', '--stdio'] },
        install: { kind: 'npm', pkg: 'svelte-language-server', extraPkgs: ['typescript@5'] }
      },
      keywords: ['前端']
    },
    {
      spec: {
        id: 'php',
        name: 'PHP (Intelephense)',
        languages: ['php'],
        fileMatch: ['.php'],
        rootMarkers: ['composer.json', GIT],
        command: { argv: ['intelephense', '--stdio'] },
        install: { kind: 'npm', pkg: 'intelephense' }
      },
      keywords: ['laravel', 'composer']
    },
    {
      spec: {
        id: 'graphql',
        name: 'GraphQL',
        languages: ['graphql'],
        fileMatch: ['.graphql', '.gql'],
        rootMarkers: ['graphql.config.json', '.graphqlrc', '.graphqlrc.yml', 'package.json', GIT],
        // ⚠️ `server -m stream` —— `-m` 是 method,stream 就是 stdio 那一档。
        command: { argv: ['graphql-lsp', 'server', '-m', 'stream'] },
        install: { kind: 'npm', pkg: 'graphql-language-service-cli' }
      },
      keywords: ['gql', 'apollo']
    },
    {
      spec: {
        id: 'elm',
        name: 'Elm',
        languages: ['elm'],
        fileMatch: ['.elm'],
        rootMarkers: ['elm.json', GIT],
        command: { argv: ['elm-language-server', '--stdio'] },
        install: { kind: 'npm', pkg: '@elm-tooling/elm-language-server' }
      },
      keywords: ['函数式']
    },
    {
      spec: {
        id: 'vimscript',
        name: 'Vim script',
        languages: ['vim'],
        fileMatch: ['.vim', '.vimrc', 'vimrc'],
        rootMarkers: [GIT],
        command: { argv: ['vim-language-server', '--stdio'] },
        install: { kind: 'npm', pkg: 'vim-language-server' },
        // ⚠️ 这个**不能省**。vim-language-server 在 `initialize` 里直接读
        //    `initializationOptions.isNeovim`,而我们默认发的是 `null`(见 client.ts),
        //    于是它 62ms 内就回
        //    `-32603 Cannot read properties of null (reading 'isNeovim')` —— 装得好好的、
        //    手动 spawn 也能握手,只有走产品这条路才死。2026-10-22 实测到的。
        //    给一个空对象就够:它自己对每个字段都有默认值,我们只需要让那次取属性不炸。
        initializationOptions: {}
      },
      keywords: ['vim', 'vimrc', 'neovim']
    },
    {
      spec: {
        id: 'prisma',
        name: 'Prisma',
        languages: ['prisma'],
        fileMatch: ['.prisma'],
        rootMarkers: ['package.json', GIT],
        command: { argv: ['prisma-language-server', '--stdio'] },
        install: { kind: 'npm', pkg: '@prisma/language-server' }
      },
      keywords: ['orm', '数据库', 'schema']
    },
    {
      spec: {
        id: 'solidity',
        name: 'Solidity',
        languages: ['solidity'],
        fileMatch: ['.sol'],
        rootMarkers: ['hardhat.config.ts', 'hardhat.config.js', 'foundry.toml', GIT],
        command: { argv: ['nomicfoundation-solidity-language-server', '--stdio'] },
        install: { kind: 'npm', pkg: '@nomicfoundation/solidity-language-server' }
      },
      keywords: ['eth', '以太坊', 'hardhat', 'web3', '合约']
    },

    // ── system 那一档:跟着各自的工具链走,Selena 只能给出那条命令 ────────────
    //
    // ⚠️ 这一档**没有「安装」按钮**,这不是偷懒。§4 的隔离纪律:不往用户的
    //    brew / rustup / GOPATH / gem / opam 里写任何东西。画一个点了必然失败的
    //    按钮,比写清楚那条命令更糟。
    {
      spec: {
        id: 'clangd',
        name: 'C / C++ / Objective-C (clangd)',
        languages: ['c', 'cpp', 'objective-c', 'objective-cpp'],
        fileMatch: ['.c', '.h', '.cpp', '.cc', '.cxx', '.hpp', '.hh', '.hxx', '.m', '.mm'],
        // `compile_commands.json` 放第一位:clangd 没有它基本什么都做不了
        // (头文件路径、宏定义全在那里面),找到它的那一层才是真正的 root。
        rootMarkers: ['compile_commands.json', 'compile_flags.txt', 'CMakeLists.txt', GIT],
        // 第二道关(P1-b,整段在 `LspServerSpec.compileDb`):root 退到 `CMakeLists.txt`
        // 甚至 `.git` 的时候 clangd 照样起得来、照样握手成功,但它**什么都做不了** ——
        // 跳转空手而归,和"这儿没有定义"长得一模一样。这一行就是那句话。
        compileDb: {
          markers: ['compile_commands.json', 'compile_flags.txt'],
          hint: 'CMake:`cmake -DCMAKE_EXPORT_COMPILE_COMMANDS=ON -B build` 再把 build/compile_commands.json 软链到项目根;其它构建系统用 bear:`bear -- make`'
        },
        command: { argv: ['clangd'] },
        install: {
          kind: 'download',
          assets: DOWNLOAD_ASSETS['clangd'],
          // 上游不出这台机器的构建时,退回这一句(见 LspInstallSpec 的注释)。
          hint: 'brew install llvm(mac)/ apt install clangd(Debian 系)'
        }
      },
      keywords: ['c++', 'cpp', 'objc', 'oc', 'clang', 'llvm', 'c语言']
    },
    {
      spec: {
        id: 'java',
        name: 'Java (jdtls)',
        languages: ['java'],
        fileMatch: ['.java'],
        rootMarkers: ['pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', GIT],
        command: { argv: ['jdtls'] },
        install: { kind: 'system', hint: 'brew install jdtls(mac);别的平台见 github.com/eclipse-jdtls/eclipse.jdt.ls' }
      },
      keywords: ['jdk', 'maven', 'gradle', 'spring']
    },
    {
      spec: {
        id: 'kotlin',
        name: 'Kotlin',
        languages: ['kotlin'],
        fileMatch: ['.kt', '.kts'],
        rootMarkers: ['build.gradle.kts', 'build.gradle', 'settings.gradle.kts', 'pom.xml', GIT],
        command: { argv: ['kotlin-language-server'] },
        // A′ 档(§16.2 / §16.10,P5-d,2026-10-23):产物是一个平台无关的 zip ——
        // 四个平台键指的是**同一个 URL**,不是复制粘贴错了(`DOWNLOAD_ASSETS` 的生成器
        // 里对同一个 url 只下一次、只算一次 sha256)。
        //
        // ⚠️ 它和上面那十条 `download` 的差别全在 `needsRuntime` 这一行上:包里**不带
        //    运行时**。没有 JVM 的机器上照样下得下来、照样解得开、发现链照样找得到那个
        //    启动脚本,然后它起不来 —— 设置页会堂堂正正写着「Selena 装的 · <绝对路径>」。
        //    那一行就是用来**在画出按钮之前**把这种机器挡掉的(整段在 `LspRuntimeNeed`)。
        install: {
          kind: 'download',
          assets: DOWNLOAD_ASSETS['kotlin'],
          needsRuntime: {
            runtime: 'jvm',
            // fwcd 1.3.13 的 `server/build.gradle.kts` 要 JVM 11 起(2026-10-23 查的源码,
            // 不是 README)。写 11 不写更高是因为**往高里写会误伤**:一台装着 JDK 11 的
            // 机器本来跑得起来,却被我们拦下来说「版本不够」。
            min: '11',
            hint: 'mac:brew install openjdk;Debian 系:apt install default-jre'
          },
          hint: 'brew install kotlin-language-server(mac)'
        }
      },
      keywords: ['kt', 'android', 'jvm']
    },
    {
      spec: {
        id: 'csharp',
        name: 'C# (csharp-ls)',
        languages: ['csharp'],
        fileMatch: ['.cs'],
        rootMarkers: ['*.sln', '*.csproj', GIT],
        command: { argv: ['csharp-ls'] },
        // ⚠️ `--global` 是**用户自己装**那条路的写法(写进 `~/.dotnet/tools`)。
        //    `hint` 留着它是对的 —— 那一句只在"这台机器上没有 dotnet"时才显示,
        //    那时候他本来就是自己来。我们自己装走的是 `--tool-path <我们的目录>`,
        //    在 `install.ts` 的 `toolPlan` 里,**不写进条目**(§4 纪律 ①)。
        install: {
          kind: 'toolchain',
          tool: 'dotnet',
          // NuGet 实测 2026-10-23:csharp-ls 0.28.0,`.NET tool`,可执行文件名 `csharp-ls`。
          pkg: 'csharp-ls',
          hint: 'dotnet tool install --global csharp-ls(先装 .NET SDK:brew install dotnet)'
        }
      },
      keywords: ['c#', 'cs', 'dotnet', '.net', 'unity']
    },
    {
      spec: {
        id: 'ruby',
        name: 'Ruby (ruby-lsp)',
        languages: ['ruby'],
        fileMatch: ['.rb', '.rake', '.gemspec', 'Rakefile', 'Gemfile'],
        rootMarkers: ['Gemfile', '.ruby-version', GIT],
        command: { argv: ['ruby-lsp'] },
        install: {
          kind: 'toolchain',
          tool: 'gem',
          // RubyGems 实测 2026-10-23:ruby-lsp 0.26.11。gemspec 的 `executables` 有四个
          // (`ruby-lsp` / `-check` / `-launcher` / `-test-exec`),我们要的是第一个,
          // 和上面 `command.argv[0]` 对得上。
          pkg: 'ruby-lsp',
          // ⚠️ 这一格是 2026-10-23 宿主 mac 实测逼出来的(§16.11 ⑤)。macOS 自带的系统
          //    ruby 是 **2.6.10**,`gem` 这个工具链**确实在**,所以没有这一格的时候
          //    按钮会正常画出来、他点下去、`gem` 把 ruby-lsp 的历史版本从新到旧挨个试,
          //    **470 秒之后**才失败。工具链在不在和它够不够新是两个问题。
          //
          // ⚠️ `min` 是 **3.0 不是 2.7**,别照着那条错误信息抄 —— 那台机器上报的
          //    「prism requires Ruby version >= 2.7.0」是 `gem` 回溯到某个老版本
          //    ruby-lsp 时它的传递依赖喊的,**不是 ruby-lsp 自己的下界**。
          //    RubyGems 实测 2026-10-24:0.26.11 的 `ruby_version` 是 `">= 3.0"`
          //    (0.26.9 起到 0.27.0.beta5 全是这个数)。写 2.7 的后果是 ruby 2.8 的
          //    机器照样画按钮、照样等几分钟、照样失败 —— 正是这一格要消灭的那个形状。
          needsRuntime: {
            runtime: 'ruby',
            min: '3.0',
            hint: 'brew install ruby(macOS 自带的是 2.6,装不了 ruby-lsp),或者用 rbenv/rvm 装一个 3.x'
          },
          hint: 'gem install ruby-lsp'
        }
      },
      keywords: ['rb', 'rails', 'gem']
    },
    {
      spec: {
        id: 'lua',
        name: 'Lua',
        languages: ['lua'],
        fileMatch: ['.lua'],
        rootMarkers: ['.luarc.json', 'stylua.toml', GIT],
        command: { argv: ['lua-language-server'] },
        install: {
          kind: 'download',
          assets: DOWNLOAD_ASSETS['lua'],
          // 上游不出这台机器的构建时,退回这一句(见 LspInstallSpec 的注释)。
          hint: 'brew install lua-language-server(mac)/ 取 github.com/LuaLS/lua-language-server 的 release'
        }
      },
      keywords: ['neovim', 'nvim', 'love2d']
    },
    {
      spec: {
        id: 'perl',
        name: 'Perl (PLS)',
        languages: ['perl'],
        fileMatch: ['.pl', '.pm', '.t'],
        rootMarkers: ['cpanfile', 'Makefile.PL', GIT],
        command: { argv: ['pls'] },
        install: { kind: 'system', hint: 'cpanm PLS(或 cpan PLS)' }
      },
      keywords: ['pl', 'cpan']
    },
    {
      spec: {
        id: 'r',
        name: 'R',
        languages: ['r'],
        fileMatch: ['.R', '.r', '.Rmd'],
        rootMarkers: ['DESCRIPTION', '.Rprofile', GIT],
        // ⚠️ R 没有独立的 server 可执行文件 —— 它是一个 R 包,只能让 R 自己把它跑起来。
        //    `--no-echo` 是必须的:少了它 R 会把横幅和提示符也写进 stdout,
        //    而 stdout 正是 LSP 的信道,头几个字节就会把分帧弄乱。
        command: { argv: ['R', '--no-echo', '-e', 'languageserver::run()'] },
        install: { kind: 'system', hint: 'R 里跑 install.packages("languageserver")' }
      },
      keywords: ['rlang', '统计', 'rstudio']
    },
    {
      spec: {
        id: 'scala',
        name: 'Scala (Metals)',
        languages: ['scala'],
        fileMatch: ['.scala', '.sbt', '.sc'],
        rootMarkers: ['build.sbt', 'build.sc', 'pom.xml', GIT],
        command: { argv: ['metals'] },
        install: { kind: 'system', hint: 'cs install metals(Coursier);或 brew install coursier/formulas/coursier && cs setup' }
      },
      keywords: ['sbt', 'jvm', 'spark', '函数式']
    },
    {
      spec: {
        id: 'haskell',
        name: 'Haskell (HLS)',
        languages: ['haskell'],
        fileMatch: ['.hs', '.lhs'],
        rootMarkers: ['stack.yaml', 'cabal.project', '*.cabal', 'hie.yaml', GIT],
        command: { argv: ['haskell-language-server-wrapper', '--lsp'] },
        install: { kind: 'system', hint: 'ghcup install hls' }
      },
      keywords: ['hs', 'ghc', 'cabal', 'stack', '函数式']
    },
    {
      spec: {
        id: 'elixir',
        name: 'Elixir',
        languages: ['elixir'],
        fileMatch: ['.ex', '.exs'],
        rootMarkers: ['mix.exs', GIT],
        command: { argv: ['elixir-ls'] },
        install: { kind: 'system', hint: 'brew install elixir-ls(mac);或取 github.com/elixir-lsp/elixir-ls 的 release' }
      },
      keywords: ['ex', 'mix', 'phoenix', 'beam', '函数式']
    },
    {
      spec: {
        id: 'erlang',
        name: 'Erlang',
        languages: ['erlang'],
        fileMatch: ['.erl', '.hrl'],
        rootMarkers: ['rebar.config', 'erlang_ls.config', GIT],
        command: { argv: ['erlang_ls'] },
        install: { kind: 'system', hint: 'brew install erlang-ls(mac);或 github.com/erlang-ls/erlang_ls 自己编' }
      },
      keywords: ['erl', 'rebar', 'otp', 'beam']
    },
    {
      spec: {
        id: 'clojure',
        name: 'Clojure',
        languages: ['clojure'],
        fileMatch: ['.clj', '.cljs', '.cljc', '.edn'],
        rootMarkers: ['deps.edn', 'project.clj', 'shadow-cljs.edn', GIT],
        command: { argv: ['clojure-lsp'] },
        install: {
          kind: 'download',
          assets: DOWNLOAD_ASSETS['clojure'],
          // 上游不出这台机器的构建时,退回这一句(见 LspInstallSpec 的注释)。
          hint: 'brew install clojure-lsp/brew/clojure-lsp-native'
        }
      },
      keywords: ['clj', 'lisp', 'jvm', '函数式']
    },
    {
      spec: {
        id: 'dart',
        name: 'Dart / Flutter',
        languages: ['dart'],
        fileMatch: ['.dart'],
        rootMarkers: ['pubspec.yaml', GIT],
        // server 是 Dart SDK 自带的子命令,没有独立可执行文件。
        command: { argv: ['dart', 'language-server', '--protocol=lsp'] },
        install: { kind: 'system', hint: '装 Dart 或 Flutter SDK(brew install dart-sdk / flutter)' }
      },
      keywords: ['flutter', 'pub', '移动端']
    },
    {
      spec: {
        id: 'zig',
        name: 'Zig (zls)',
        languages: ['zig'],
        fileMatch: ['.zig', '.zon'],
        rootMarkers: ['build.zig', GIT],
        command: { argv: ['zls'] },
        install: {
          kind: 'download',
          assets: DOWNLOAD_ASSETS['zig'],
          // 上游不出这台机器的构建时,退回这一句(见 LspInstallSpec 的注释)。
          hint: 'brew install zls(mac);或取 github.com/zigtools/zls 的 release'
        }
      },
      keywords: ['系统编程']
    },
    {
      spec: {
        id: 'nim',
        name: 'Nim',
        languages: ['nim'],
        fileMatch: ['.nim', '.nims', '.nimble'],
        rootMarkers: ['*.nimble', GIT],
        command: { argv: ['nimlangserver'] },
        install: {
          kind: 'download',
          assets: DOWNLOAD_ASSETS['nim'],
          // 上游不出这台机器的构建时,退回这一句(见 LspInstallSpec 的注释)。
          hint: 'nimble install nimlangserver'
        }
      },
      keywords: ['nimble']
    },
    {
      spec: {
        id: 'ocaml',
        name: 'OCaml',
        languages: ['ocaml'],
        fileMatch: ['.ml', '.mli'],
        rootMarkers: ['dune-project', '*.opam', GIT],
        command: { argv: ['ocamllsp'] },
        install: { kind: 'system', hint: 'opam install ocaml-lsp-server' }
      },
      keywords: ['dune', 'opam', '函数式']
    },
    {
      spec: {
        id: 'fsharp',
        name: 'F#',
        languages: ['fsharp'],
        fileMatch: ['.fs', '.fsx', '.fsi'],
        rootMarkers: ['*.fsproj', '*.sln', GIT],
        command: { argv: ['fsautocomplete'] },
        install: {
          kind: 'toolchain',
          tool: 'dotnet',
          // NuGet 实测 2026-10-23:fsautocomplete 0.85.4,可执行文件名 `fsautocomplete`。
          pkg: 'fsautocomplete',
          hint: 'dotnet tool install --global fsautocomplete(先装 .NET SDK:brew install dotnet)'
        }
      },
      keywords: ['f#', 'dotnet', '.net', '函数式']
    },
    {
      spec: {
        id: 'texlab',
        name: 'LaTeX (TexLab)',
        // 一个条目认三种 —— 见 css 那条同样的注释,`EXT_LANGUAGE_ID` 里要有这几个后缀。
        languages: ['latex', 'tex', 'bibtex'],
        fileMatch: ['.tex', '.bib', '.cls', '.sty'],
        rootMarkers: ['latexmkrc', 'Tectonic.toml', GIT],
        command: { argv: ['texlab'] },
        install: {
          kind: 'download',
          assets: DOWNLOAD_ASSETS['texlab'],
          // 上游不出这台机器的构建时,退回这一句(见 LspInstallSpec 的注释)。
          hint: 'brew install texlab(mac)/ cargo install texlab'
        }
      },
      keywords: ['latex', 'tex', 'bibtex', '论文', '排版']
    },
    {
      spec: {
        id: 'xml',
        name: 'XML (LemMinX)',
        languages: ['xml'],
        fileMatch: ['.xml', '.xsd', '.xsl', '.xslt'],
        rootMarkers: [GIT],
        command: { argv: ['lemminx'] },
        install: { kind: 'system', hint: 'brew install lemminx(mac);或取 github.com/eclipse/lemminx 的 release' }
      },
      keywords: ['xsd', 'xslt', 'pom']
    },
    {
      spec: {
        id: 'nix',
        name: 'Nix (nil)',
        languages: ['nix'],
        fileMatch: ['.nix'],
        rootMarkers: ['flake.nix', 'shell.nix', 'default.nix', GIT],
        command: { argv: ['nil'] },
        // ⚠️⚠️ **这一条本来是 B 档的第 6 条(方案 §16.2 的表里写着
        //    `cargo install --root <dir> nil`),2026-10-23 查实后退回 `system`。**
        //
        //    crates.io 上确实有一个叫 `nil` 的 crate —— 但**不是这个 nil**。实测:
        //    0.15.0,描述 "Noxmore's Ixperimental Lutilities",`has_lib: true`、
        //    `bin_names: []`,是个库,一个可执行文件都不出。
        //
        //    照 §16.2 原样写的后果分两种,**两种都比"不画按钮"坏**:
        //    ① 好的那种 —— `cargo install nil` 报"这个包没有二进制",用户得到一句
        //       莫名其妙的失败,而他机器上的 cargo 一切正常;
        //    ② 坏的那种 —— 哪天那个同名 crate 加了个 bin,我们就**默默装了别人的包**
        //       然后把它接到发现链上。
        //
        //    真正的 nil(oxalica/nil)只能 `cargo install --git <url> nil`。那条路不走:
        //    一旦 `args` 里能放 `--git <url>`,`toolchain` 档"信任根是用户自己的
        //    registry"这个前提就没了 —— 而整档不要 sha256、不要同意卡,靠的正是那个前提。
        install: { kind: 'system', hint: 'nix profile install nixpkgs#nil' }
      },
      keywords: ['nixos', 'flake']
    },
    {
      spec: {
        id: 'terraform',
        name: 'Terraform',
        languages: ['terraform'],
        fileMatch: ['.tf', '.tfvars'],
        rootMarkers: ['.terraform', 'main.tf', GIT],
        command: { argv: ['terraform-ls', 'serve'] },
        install: {
          kind: 'download',
          assets: DOWNLOAD_ASSETS['terraform'],
          // 上游不出这台机器的构建时,退回这一句(见 LspInstallSpec 的注释)。
          hint: 'brew install hashicorp/tap/terraform-ls'
        }
      },
      keywords: ['hcl', 'tf', 'iac', '运维']
    },
    {
      spec: {
        id: 'fortran',
        name: 'Fortran (fortls)',
        languages: ['fortran'],
        fileMatch: ['.f90', '.f95', '.f03', '.f08', '.for', '.f'],
        rootMarkers: ['.fortls', 'CMakeLists.txt', GIT],
        command: { argv: ['fortls'] },
        install: {
          kind: 'toolchain',
          tool: 'python3',
          // PyPI 实测 2026-10-23:fortls 3.2.2,入口点就叫 `fortls`(README 专门说了
          // 这个名字刻意保持不变)。
          pkg: 'fortls',
          hint: 'pipx install fortls(或 pip install fortls)'
        }
      },
      keywords: ['f90', '科学计算']
    },
    {
      spec: {
        id: 'gleam',
        name: 'Gleam',
        languages: ['gleam'],
        fileMatch: ['.gleam'],
        rootMarkers: ['gleam.toml', GIT],
        command: { argv: ['gleam', 'lsp'] },
        install: {
          kind: 'download',
          assets: DOWNLOAD_ASSETS['gleam'],
          // 上游不出这台机器的构建时,退回这一句(见 LspInstallSpec 的注释)。
          hint: 'brew install gleam'
        }
      },
      keywords: ['beam', '函数式']
    },
    {
      spec: {
        id: 'cmake',
        name: 'CMake',
        languages: ['cmake'],
        fileMatch: ['CMakeLists.txt', '.cmake'],
        rootMarkers: ['CMakeLists.txt', GIT],
        command: { argv: ['cmake-language-server'] },
        install: {
          kind: 'toolchain',
          tool: 'python3',
          // PyPI 实测 2026-10-23:cmake-language-server 0.1.11,可执行文件名同包名。
          pkg: 'cmake-language-server',
          // ⚠️ 这个上界是 2026-10-23 宿主 mac 实测逼出来的(§16.11 ④),**不是预防性的**。
          //    上游 0.1.11 声明的是 `pygls>=1.1.1`(PyPI 实测 2026-10-24,`requires_dist`
          //    就这一条、确实没有上界),pip 解到 pygls 2.1.1,而 2.x 把 `LanguageServer`
          //    从 `pygls.server` 挪走了 —— 装得干干净净(7.5 秒、零告警),一起就是
          //    `ImportError`。没有这一格的话设置页会理直气壮写「Selena 装的 · <绝对路径>」,
          //    然后他按 ⌥. 什么都不发生。
          //
          // ⚠️ 这是**我们替上游打的补丁**,所以它会过期:上游哪天修了漏掉的上界,这一行
          //    就该删。判据是跑一次真装 + 真握手(`scripts/_lsp-host-acceptance.ts`),
          //    不是看版本号。
          extraPkgs: ['pygls<2'],
          hint: 'pipx install cmake-language-server'
        }
      },
      keywords: ['构建', 'c++', 'build']
    },
    {
      spec: {
        id: 'd',
        name: 'D (serve-d)',
        languages: ['d'],
        fileMatch: ['.d', '.di'],
        rootMarkers: ['dub.json', 'dub.sdl', GIT],
        command: { argv: ['serve-d'] },
        install: {
          kind: 'download',
          assets: DOWNLOAD_ASSETS['d'],
          // 上游不出这台机器的构建时,退回这一句(见 LspInstallSpec 的注释)。
          hint: 'dub fetch serve-d && dub run serve-d;或取 github.com/Pure-D/serve-d 的 release'
        }
      },
      keywords: ['dlang', 'dub']
    },
    {
      spec: {
        id: 'toml',
        name: 'TOML (Taplo)',
        languages: ['toml'],
        fileMatch: ['.toml'],
        rootMarkers: [GIT],
        // ⚠️ `taplo lsp stdio` —— 两级子命令,没有一个带 `--`。对着 `taplo lsp --help` 核过。
        command: { argv: ['taplo', 'lsp', 'stdio'] },
        // ⚠️⚠️ **不能用 npm 的 `@taplo/cli`**(2026-10-21 实测,15 个版本都试了):
        //    那个包跑 `taplo lsp stdio` 固定回一句
        //    「the LSP is not part of this build」—— npm 发行版压根没把 LSP 功能编进去。
        //    同名的 `@taplo/lsp` 没有 `bin` 字段,是个库不是可执行文件,也接不上。
        //    所以这一条只能走 system 档,而且**那个 `--features lsp` 不能省**。
        install: {
          kind: 'download',
          assets: DOWNLOAD_ASSETS['toml'],
          // 上游不出这台机器的构建时,退回这一句(见 LspInstallSpec 的注释)。
          hint: 'cargo install taplo-cli --locked --features lsp'
        }
      },
      keywords: ['cargo', 'pyproject', '配置']
    },
    {
      spec: {
        id: 'racket',
        name: 'Racket',
        languages: ['racket'],
        fileMatch: ['.rkt', '.rktl'],
        rootMarkers: ['info.rkt', GIT],
        command: { argv: ['racket-langserver'] },
        install: { kind: 'system', hint: 'raco pkg install racket-langserver' }
      },
      keywords: ['scheme', 'lisp', '函数式']
    }
  ]
}

/**
 * 按 id 挑出条目。认不出的 id **安静地跳过**。
 *
 * ⚠️ 认不出不抛异常,是因为这个函数的输入有一路是**跨线来的**(远程项目把控制面
 *    那边"加过的语言"报给节点)。两侧版本不一致时,新控制面会报一个旧节点不认识的
 *    id —— 那时候该发生的事是"这一条在 VM 上不生效",而不是整张条目表连同跳转
 *    功能一起炸掉。
 *
 * 顺序按**这张表**的顺序,不按 `ids` 的顺序:设置页那张表的行序因此是稳定的
 * (用户先加 Kotlin 后加 Lua,和反过来加,看到的顺序一样)。
 */
export function knownById(ids: readonly string[]): LspServerSpec[] {
  const want = new Set(ids)
  return knownServers()
    .filter((k) => want.has(k.spec.id))
    .map((k) => k.spec)
}

/**
 * 内置那 7 条的搜索别名。
 *
 * ⚠️ 为什么不写在 `catalog.ts` 的条目里:`LspServerSpec` 是**跨 IPC 的线类型**
 *    (设置页那张表直接拿它画),别名只服务于挑拣单子的搜索框,塞进 spec 等于让
 *    每一次 status 回包都多驮一份用不上的数据。放这儿的代价是两处数据,
 *    所以有一条自检用例钉着:这张表的 key 必须和 `builtinSpecs()` 的 id 一一对应。
 */
export function builtinKeywords(): Record<string, string[]> {
  return {
    typescript: ['ts', 'js', 'javascript', 'tsx', 'jsx', 'node', 'react', '前端'],
    sourcekit: ['swift', 'ios', 'macos', 'xcode', '苹果'],
    gopls: ['go', 'golang'],
    'rust-analyzer': ['rust', 'rs', 'cargo'],
    pyright: ['python', 'py', 'pip'],
    json: ['jsonc', '配置'],
    yaml: ['yml', 'k8s', 'kubernetes', 'ci', '配置']
  }
}
