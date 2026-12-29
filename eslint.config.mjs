// ESLint(flat config)—— 设计文档 P1-7
//
// 这个仓库此前**没有 linter**,护栏只有三条要人手敲的命令(typecheck / test / e2e)。代价已经
// 具体出现过两次:
//  · `butler-sections.test.ts` 是一条**读源码文本的单测**,做的正是 lint 该做的事(禁止在
//    ButlerSection 之外写 `butler-sec` 类名)—— 文件里自己写着「项目没有 eslint,否则这该是
//    条 no-restricted-syntax」。
//  · App.tsx 里有 `// eslint-disable-next-line react-hooks/exhaustive-deps` —— **为一个不存在
//    的 linter 写的注释**。而这个组件有 41 个 useEffect。
//
// 所以规则集刻意**窄**:只开那些"能抓真 bug"的,不开风格类(没有 prettier,也不想在一个
// 4.8 万行的仓库里制造一次全量格式化 diff)。目标是新代码不再引入这几类问题,而不是一次性
// 把历史清零 —— 历史问题用 `--max-warnings` 之外的方式慢慢收。

import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'
import globals from 'globals'

export default tseslint.config(
  {
    // 产物 / 依赖 / 供应的图标包 / 临时目录一律不看
    ignores: [
      'out/**',
      'dist/**',
      // 插件的构建产物(scripts/build-plugins.mjs,npm 依赖全打在里面)—— 和 dist/** 同一类
      'plugins/*/*/dist/**',
      'node_modules/**',
      'coverage/**',
      '.stt-e2e/**',
      // 构建缓存 / 量具产物的落点(gitignore 第 60 行)。和 `out/**` 同一类东西,只是它刻意
      // 放在 out/ 之外 —— renderer 那趟的 `emptyOutDir` 会清空 out/renderer/,缓存放进去会在
      // "命中"的那一刻被删掉(理由见 scripts/vendor-renderer.mjs 文件头 ③)。
      // 不挡的话:vendor-renderer 那 12MB minified chunk 一个人报 22,485 条,
      // 和下面 mermaid 量具 / iOS 内容层那两条是同一种病(这台机器只有 7GB 内存)。
      '.selena-out/**',
      // 本机草稿区 —— 都已 gitignore,但 `eslint .` 不看 .gitignore,不挡就会让
      // `npm run lint` 红在**只存在于这一台机器上**的文件里(2026-09-04 实测:
      // .scratch 里两个一次性迁移脚本 22 个 no-undef,architecture 的渲校脚本 16 个)。
      // 未跟踪文件不该让 lint 在一台机器上红、在另一台上绿。
      '.scratch/**',
      '.worktrees/**',
      // Claude Code 的 worktree 隔离子代理落在这里(每个都是整仓副本 + node_modules 软链)。
      // 不挡的话一次派三个子代理,`npm run lint` 就多出上万条 —— 还会把 src 本身的类型感知规则
      // 一起带歪(2026-10-31 实测:有 worktree 时 `eslint .` 报 src 388 条,`eslint src` 只有 1 条)。
      '.claude/worktrees/**',
      // 同上,但这一个是**实测崩过的**(2026-10-22,升 SDK 时撞上):`.wave-probe/` 里躺着
      // `mermaid-full.mjs` **18.7MB** 和两整棵 `npmtest*/node_modules`(typescript-language-server
      // 那套),`eslint .` 扫进去之后给到 3600MB 的堆都 OOM —— 整个仓库的 lint 跑不了。
      // 和下面 `e2e/labs/.tmp` 那条是同一种病的第三次发作,判法也一样:gitignore 挡得住 git、
      // 挡不住 `eslint .`,量具产物的落点必须在这两处各写一遍。
      '.wave-probe/**',
      'architecture/**',
      // 同一类,但这一个的后果重得多:mermaid 量具(`e2e/labs/_mermaid-route-bench.mjs` 一族)
      // 会 esbuild 出 `e2e/labs/.tmp/mermaid-stub.js` —— **19.6MB / 458,093 行**的 IIFE bundle。
      // 不挡它的话 eslint 一个人报 7977 条诊断(全库 8969 条里的 89%),峰值 RSS 5.4GB;而这台
      // 机器只有 7GB 物理内存、node 据此把默认 max-old-space 定在 2096MB,于是 `npm run lint`
      // **必然 OOM 崩掉** → pre-push 钩子挂 → push 推不出去。2026-09-10 实测出来的这条链。
      // ⚠️ 它已在 `e2e/.gitignore` 里,所以 fresh clone 上看不见这个病 —— 只有跑过一次量具的
      //    机器才会中,而中了之后是永久的(那个 bundle 不会自己消失)。
      'e2e/labs/.tmp/**',
      // 原生 app 包里那张内容层网页的**产物**。2026-10-29 起它也进了 .gitignore(之前是进仓的),
      // 但 flat config 不读 .gitignore,而跑过 `npm run gen:ios` 的工作区里它一定在,所以照样得在这儿挡。
      // 不挡的话:8.6MB / 124 个 minified chunk,`eslint .` 一个人报 23,214 条 ——
      // 和 mermaid 量具那条是同一种病(这台机器只有 7GB 内存),而且真红的那几条会被淹掉。
      // ⚠️ 挡的是 `Resources/Content`(产物),**不是** `ios/web`(源码)—— 后者要照常 lint。
      'ios/Selena/Resources/Content/**',
      'src/renderer/src/icons/material/**',
      '*.html'
    ]
  },

  js.configs.recommended,
  ...tseslint.configs.recommended,

  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      parserOptions: { ecmaVersion: 2023, sourceType: 'module' },
      globals: { ...globals.node, ...globals.browser }
    },
    rules: {
      // 循环依赖检查不放在这里——见 设计文档 P1-1 的脚注:
      // `eslint-plugin-import` 与它的 flat-config 版 `eslint-plugin-import-x`,配哪种
      // resolver(`import/resolver`/`import-x/resolver`/新接口 `import-x/resolver-next`)
      // 在这份 eslint 10.9.1 + flat config 组合下都测不出真实存在的环——连手造的两文件
      // 互相 import 这种保真必中的样例都是静默 0 报警,判定是这俩插件在这个刚发布不久的
      // eslint 大版本下有兼容问题。挂一条看着配上了、实际测不出任何东西的规则比不挂更危险
      // (假装有护栏)。改成 `src/main/import-cycles.test.ts` 里的静态扫描单测自己判环——
      // 和这份文件开头那句"没有 eslint 时是怎么用单测补位的"是同一个套路,只是这次反过来:
      // eslint 装了,但这一条具体规则在这个版本下不管用,所以退回单测。
      // 单文件行数——P2/P3 每拆掉一个大文件就该看着这个数字往下掉。用 warn 不是 error:
      // 存量超标文件(git-ipc 4128 行、App.tsx 12453 行……)一次性标红会让 `npm run lint`
      // 长期红,等于没有这条命令(同 IV6 的教训)——这些文件已经在各自文件头补了
      // `eslint-disable max-lines` 并注明拆分计划,warn 只用来防**新文件**长成下一个巨石。
      // (butler-tools.ts 是这条规则生效以来第一个真正拆完的例子——P2-1,2026-09-05:1823 行的
      // 单文件拆成 `butler-tools/` 下 8 个域文件 + index.ts,没有一个超过 800 行。)
      'max-lines': ['warn', { max: 800, skipBlankLines: true, skipComments: true }],
      // ── 这几条是**冲着真 bug 去的**,保持 error ──────────────────────────────
      // 空 catch 里写注释是本仓的既有约定(fail-safe 有意为之),所以只禁真正空的块。
      'no-empty': ['error', { allowEmptyCatch: true }],
      // `case` 之间漏 break —— 权限判定、事件翻译里全是 switch。
      'no-fallthrough': 'error',
      // `if (x = 1)`。用默认的 except-parens —— `while ((m = re.exec(s)))` 是正则扫描的
      // 惯用写法(episodic-index 的分词就靠它),'always' 会把它也判成错。
      'no-cond-assign': 'error',
      // 关掉:本仓好几处正则的**职责就是清理控制字符**(memory 的 sanitizeMemoryText 要剔
      // trojan-source 那批,有的归一化要剔表情)。这条规则在"净化输入"这类代码上
      // 只会持续误报。
      'no-control-regex': 'off',
      // Promise 忘了 await / 忘了 .catch()。**这一条直接关系到 P0-1**:主进程里一个未处理的
      // rejection 就是 `app.exit(1)`。
      '@typescript-eslint/no-floating-promises': 'off', // 需要类型信息,见下面的 typed 配置
      'require-atomic-updates': 'off', // 误报多

      // ── 类型逃逸 ─────────────────────────────────────────────────────────────
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-non-null-assertion': 'warn',
      // 未用变量:与 tsc 的 noUnusedLocals 重复,交给 tsc(它的报错位置更准),这里关掉免得
      // 同一件事报两遍。
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/no-empty-object-type': 'off',

      // 允许 `require` 之类的历史写法在 .js 配置文件里出现
      '@typescript-eslint/no-require-imports': 'off'
    }
  },

  // ── 渲染层:hooks 规则才是这个仓库最需要的一条 ─────────────────────────────
  {
    files: ['src/renderer/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      // 条件调用 hook / 循环里调 hook —— 直接坏行为,必须 error。
      'react-hooks/rules-of-hooks': 'error',
      // 依赖数组漏项。App.tsx 有 41 个 effect,这条是本次上 lint 的**主要理由**;
      // 但存量太多,先 warn,别一上来就把所有人挡在 pre-push 外面。
      'react-hooks/exhaustive-deps': 'warn'
    }
  },

  // ── 主进程:红线 ───────────────────────────────────────────────────────────
  {
    files: ['src/main/**/*.ts'],
    ignores: ['src/main/**/*.test.ts'],
    rules: {
      // 落盘必须走 store-file 的原子写(设计文档 P0-2)。裸 writeFileSync 会先把文件
      // 截断到 0 —— 进程在中间死掉就是一份空的 sidecar,而读路径会把它安静地降级成默认值。
      // 例外:fs-ipc.ts 写的是**用户的源码文件**,不是 sidecar(rename 会换 inode,对编辑器
      // 场景有别的取舍),它自己在文件里 disable。
      'no-restricted-syntax': [
        'error',
        {
          selector: "CallExpression[callee.name='writeFileSync']",
          message:
            '落盘请用 store-file.ts 的 writeJsonAtomic / writeFileAtomic(原子写)。裸 writeFileSync 会先截断文件,进程中途死掉就是一份半截的 sidecar —— 见 设计文档 P0-2。'
        }
      ]
    }
  },

  // ── 硬约束:渲染层绝不能碰 Agent SDK──────────────────────────────────────────
  {
    files: ['src/renderer/**/*.{ts,tsx}', 'src/preload/**/*.ts', 'src/shared/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@anthropic-ai/claude-agent-sdk', '@anthropic-ai/claude-agent-sdk/*'],
              message:
                'Agent SDK 只能在主进程(需要 Node/子进程/文件系统);渲染进程沙箱里没有这些能力。IPC 事件类型放 src/shared,与 SDK 类型解耦。'
            },
            {
              group: ['electron'],
              message:
                '渲染层只能经 preload 的窄 contextBridge 与主进程通信,绝不直接 import electron(contextIsolation + sandbox 下也拿不到)。'
            }
          ]
        }
      ]
    }
  },

  // preload 需要 electron(它就是那座桥),单独放行
  {
    files: ['src/preload/**/*.ts'],
    rules: { 'no-restricted-imports': 'off' }
  },

  // ── 例外:这几个模块写的是**用户的源码文件**,不是 sidecar ──────────────────
  // 原子写(tmp→rename)会换掉文件的 inode,对编辑器场景是另一套取舍(会断硬链接、可能
  // 影响盯 inode 的构建工具),不能一刀切。这些模块的职责就是写用户文件,所以整文件放行:
  //  · fs-core.ts  —— 「拿到一个根之后怎么办」的那份实现(控制面和 VM 内的执行节点共用);
  //  · fs-ipc.ts   —— 控制面这一侧的 IPC 外壳;
  //  · node/rpc.ts —— 执行节点这一侧的 RPC 外壳(`raw.write` 同样落用户文件:git 的
  //                   rebase-todo、GIT_SEQUENCE_EDITOR 脚本)。
  //
  // ⚠️ 还有**第三类**目标,不在这个名单里、也不该整文件放行:**会话生命期内的临时草稿**
  //    (mkdtempSync 出来的新目录 + 会话结束一次 rmSync 清掉)。既不是 sidecar 也不是用户
  //    文件,P0-2 的两个前提(有旧内容可截断、崩了之后还会被读到)一条都不成立;反过来走
  //    原子写还会因为 markSeen() 往 store-file 的 ownStamp Map 里堆已删路径。这一类**按调用
  //    点** disable 并在那儿写明理由,不放进上面的名单 —— 因为那些文件同时也在写真东西,
  //    整文件放行就把红线一起关了。现有唯一一处:headless-query-driver.ts 的
  //    materializeSkillPlugins()。
  {
    files: ['src/main/fs-core.ts', 'src/main/fs-ipc.ts', 'src/main/harness/node/rpc.ts'],
    rules: { 'no-restricted-syntax': 'off' }
  },

  // 测试文件宽松些:桩 fs / 造畸形数据是它们的本职
  {
    files: ['**/*.test.ts', '**/*.test.tsx'],
    rules: {
      'no-restricted-syntax': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      'no-constant-condition': 'off',
      'no-empty': 'off'
    }
  },

  // e2e / 脚本是 .mjs,单独给 node 环境
  {
    // `.cjs` 也在:SW 探针自检的那个最小 Electron 主进程是 CommonJS(它要 `require('electron')`)。
    // `e2e/**/*.js` 也在:根目录那条 `*.js` **不递归**,于是 e2e 下的裸 .js(vine-anim-svg.js)
    // 一直落在没有任何 globals 的默认配置里 —— 它是 `npm run lint` 里唯一那条 error。
    // `design-mockups/**` 也在:那底下有一支 `wallpapers/gen-wallpaper.mjs`(离线生成壁纸的
    // node 脚本),它谁都不属于 —— 不在 e2e、不在 scripts、也不在根目录那条**不递归**的 `*.js`
    // 里。后果是它落进没有任何 globals 的默认配置,`process` / `Buffer` / `URL` / `console`
    // 一片 `no-undef`:**`npm run lint` 的全部 18 个 error 就是这一个文件**,`npm run verify`
    // 因此长期是红的。而一条长期红着的命令等于没有这条命令(同 IV6 那条教训)。
    // `macos/**` 同理:底下有 `spike/mock-bridge.mjs`(假的主进程,只为验小组件打不打得通
    // 回环那个口),也是谁都不属于的 node 脚本 —— 2026-09-16 它就是 `npm run lint` 里
    // 仅剩的 3 个 error。这已经是第三次踩同一个坑了:**新开一个放 .mjs 的目录,就要回来加一条。**
    // `private/**/*.mjs`:第四次 —— `private/` 是可选的本地目录(没有时 glob 空着)。
    // `plugins/**`:第五次 —— 第三方插件样例(plugins/public/hello)是免构建的 CommonJS(插件宿主 require 它)。
    files: ['e2e/**/*.{mjs,cjs,js}', '*.js', 'scripts/**/*.mjs', 'design-mockups/**/*.{mjs,js}', 'macos/**/*.mjs', 'private/**/*.mjs', 'plugins/**/*.{mjs,cjs,js}'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: {
      '@typescript-eslint/no-unused-vars': 'off',
      'no-empty': 'off',
      // CommonJS 是这几个文件的**正确**写法(Electron 主进程入口),不是历史包袱。
      // ⚠️ 上面那条同名的 `off` 写在 `**/*.{ts,tsx}` 块里,够不到 `.cjs` —— 得在这儿再关一次。
      '@typescript-eslint/no-require-imports': 'off'
    }
  },

  // ── 手机端 public/ 下的裸 JS(SW 探针)──────────────────────────────────────
  // 这些文件被 vite **原样复制**进产物,所以既不是 .ts、也不在任何 tsconfig 里 ——
  // 上面那块 `**/*.{ts,tsx}` 的 globals 够不到它们,不给这一块就是一片 `no-undef`。
  // `serviceworker` 那份 globals 是为 `self.addEventListener` 给的(SW 里没有 window)。
  {
    files: ['src/mobile/public/**/*.js'],
    languageOptions: {
      parserOptions: { ecmaVersion: 2023, sourceType: 'script' },
      globals: { ...globals.browser, ...globals.serviceworker }
    }
  }
)
