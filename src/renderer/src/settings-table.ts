// 设置页表(方案 §4.5「设置页表」,第 3 期):左栏的页、每页的搜索条目合在**一张表**里。
// 每页画什么在 settings.tsx 的 `corePanel()`(按 CoreCat 穷举的 switch,漏一页编译不过);
// 插件的页不在这张表里写死,由 `settingsTable()` 按主进程给的 IntegrationInfo 拼进来(接在「插件」组的「插件管理」后面)。

import type { IntegrationInfo } from '../../shared/integrations'

/** 一条搜索条目:搜到了落到哪一页的哪一节。 */
export interface SettingsItem {
  label: string
  /** 字段上的 `id` 去掉 `set-` 前缀(见 settings-shared.ts 的 `fieldId()`);没有就只跳页。 */
  anchor?: string
  /** 直接给 DOM id(集成卡里 section 块的 `integ:<集成>:<anchor>`)。有它就不看 anchor。 */
  domId?: string
  /** 同一件事的**别的叫法**(旧页名、英文名、用户会用的词),让搬过家的项照样搜得到。 */
  alias?: string
}

// 设置分类(左侧导航 → 右侧详情)。加一页 = 这里加一行(连同它的搜索条目)+ settings.tsx 的 corePanel() 加一个 case(漏了编译不过)。
/**
 * 左栏的分类表(2026-07-31 重排)。三条规矩,加新页时照着来:
 *
 * ① **页名一律 2–3 字,不带连接词**。原来「模型与服务」「扩展与工具」和「通用」并排,
 *    左栏是锯齿状的,而「与」在这么窄的一列里不承载任何信息。
 * ② **同一件事只在一页**。原来某个 IM 集成散在三处(授权在「扩展与工具」、会议室自成一页、扫描在「秘书」的
 *    后台任务里),长期记忆散在两处(语义记忆一页、沉淀的技能埋在「扩展与工具」底部)。
 * ③ **按「这个开关改的是什么」归页,不按「它由什么触发」**。所以到点自动计时归「待办」(它改的是
 *    待办的计时与完成状态)而不是那个 IM 集成的页。
 *
 * `group` 只是左栏里的一行灰字,不可点、不进路由 —— 它让 12 页看起来是 4 组,而不是一条长名单。
 */
export const CORE_PAGES = [
  // 名字、邮箱、职位放在「通用」页最上面(和「个人主页」挨着),不单开一页。
  {
    id: 'general',
    name: '通用',
    group: '使用',
    items: [
      { label: '名字', anchor: 'profile-name', alias: '名字 姓名 署名 题注 Chatelaine 工作手账 个人信息' },
      { label: '联系邮箱', anchor: 'profile-email', alias: '邮箱 email mailto VAPID 推送 web push 个人信息' },
      { label: '职位', anchor: 'profile-role', alias: '职位 角色 岗位 role SRE 告警 个人信息' },
      { label: '个人主页', anchor: 'homepage', alias: 'homepage 首页 起始页' },
      { label: '每日灵感', anchor: 'inspiration', alias: '定位 位置 欢迎页 示例' },
      { label: '天气城市', anchor: 'weather', alias: '天气 城市 新标签页' },
      { label: '默认项目存放目录', anchor: 'default-project-dir', alias: '新建项目 存放目录 项目路径 managedRoot' }
    ]
  },
  {
    id: 'appearance',
    name: '外观',
    group: '使用',
    items: [
      { label: '风格包', anchor: 'skin', alias: 'skin 皮肤 主题包 外观' },
      { label: '外观主题', anchor: 'theme', alias: '深色 浅色 暗色 主题 dark light' },
      {
        label: '标签条样式',
        anchor: 'tab-style',
        alias: '标签 tab 样式 chrome safari firefox 编辑器 下划线 浏览器'
      },
      { label: '文件改动 diff 块', anchor: 'diff-theme', alias: 'diff 对比 红绿' },
      { label: 'html 预览配色', anchor: 'preview-theme', alias: 'html 预览 iframe 浅色 深色 跟随系统 原生 皮肤配色 染色 prefers-color-scheme 主题' },
      { label: 'md 预览配色', anchor: 'md-preview-theme', alias: 'markdown md 预览 浅色纸面 深色 跟随皮肤 github 纸 主题' },
      { label: '文件图标', anchor: 'icon-theme', alias: '图标 icon 文件树' },
      { label: '背景图片', anchor: 'background', alias: '壁纸 背景 透明度 毛玻璃' }
    ]
  },
  {
    id: 'input',
    name: '输入',
    group: '使用',
    items: [
      { label: '快捷键', anchor: 'shortcuts', alias: '键位 改绑 keybinding 热键 前缀键 后续键' },
      {
        // 三个旋钮共用一条索引 —— 它们同在一个 settings__field 里,anchor 只有一个;
        // 「延迟」「位置」这些词收进 alias 就够,不必拆成三条(这张表是手写的,条目越少越不容易失配)。
        label: '快捷键提示面板',
        anchor: 'which-key',
        alias: 'which-key whichkey emacs 前缀键 leader 提示 弹出 忘了 记不住 快捷键是什么 延迟 停顿 位置 底部 顶部 右下角 居中'
      },
      {
        label: '标签编号',
        anchor: 'tab-numbers',
        alias: '编号 序号 数字 第几个 标签 tab number 1-9 一直显示 常驻'
      },
      { label: '终端里的 ⌥ 键', anchor: 'terminal-meta', alias: '终端 option alt meta ⌥B ⌥F 跳词 删词 ∫ ƒ 特殊符号' },
      { label: '语音输入', anchor: 'voice', alias: '语音 说话 麦克风 ASR 火山 Seed' }
    ]
  },
  {
    id: 'editor',
    name: '编辑器',
    group: '使用',
    items: [
      { label: '自动保存', anchor: 'autosave', alias: '保存 代码编辑器' },
      { label: '字号与换行', anchor: 'editor-display', alias: '字号 大小 换行 代码编辑器' }
    ]
  },
  // 「语言服务」自己一页,不并进「编辑器」:§11 那张失败表 + 一张 server 清单,塞进
  // 编辑器页会把「自动保存/字号」这种一眼就能改完的东西埋在底下。而且 explainProblem
  // 里那几句回显说的就是「设置 → 语言服务里打开」—— 文案已经许诺了这一页的存在。
  {
    id: 'lsp',
    name: '语言服务',
    group: '使用',
    items: [
      // 用户会用来找这一页的词,十有八九不是「语言服务」—— 是「跳转」「跳不过去」「lsp」。
      { label: '跳到定义', anchor: 'lsp', alias: 'lsp 语言服务 跳转 跳定义 goto definition F12 代码导航' },
      {
        label: '语言服务器',
        anchor: 'lsp-servers',
        alias: 'tsserver sourcekit gopls 语言服务器 没装 server 安装 内存'
      },
      {
        label: '添加语言',
        // alias 里塞具体语言名是有意的:要找这个界面的人想的是「Kotlin 怎么办」,
        // 不是「添加语言在哪」。单子里有四十多种,这儿只能放最可能被搜的那几个。
        anchor: 'lsp-add',
        alias: '添加语言 扩容 新语言 c++ clangd java kotlin ruby php lua rust 更多语言 语言列表'
      }
    ]
  },
  {
    id: 'butler',
    name: '助理',
    group: '助理',
    items: [
      { label: '名字与头像', anchor: 'profile', alias: '助理 秘书 管家 名字 头像 avatar' },
      { label: '人设', anchor: 'persona', alias: '口吻 风格 称呼 主人 persona 恢复默认' },
      {
        label: '吊挂装饰',
        anchor: 'hanger',
        alias: '绳子 绳索 藤蔓 打结 钻孔 动画 弹落 摆落 面板 装饰 挂'
      },
      { label: '助理的权限', anchor: 'butler-perms', alias: '权限 全权 只读 只看不动 工具' },
      { label: '后台任务', anchor: 'jobs', alias: '定时 扫描 日程同步 job' },
      // 这条的入口是「后台任务」里那条 job 下面的参数(jobOption),没有自己的 field ——
      // 所以 anchor 指向 jobs。搜「未提交」「没推」的人多半不知道它藏在后台任务底下。
      {
        label: '有活放着没管',
        anchor: 'jobs',
        alias: '未提交 没提交 未推 没推 push commit 项目 放多久 git'
      },
      // 同上 —— 清理策略也是 jobOption,没有自己的 field。搜「占用」「清理」「变小」的人
      // 完全想不到它在「后台任务」底下,所以 alias 要往「磁盘满了怎么办」那一侧铺。
      {
        label: '历史索引的清理策略',
        anchor: 'jobs',
        alias: '清理 留存 保留 多久 占用 磁盘 空间 变小 压实 vacuum 索引 体积 上限 瘦身'
      },
      { label: '需要你关注', anchor: 'attention', alias: '提醒 弹出 提前量 会议提醒' },
      { label: '快捷按钮', anchor: 'chip-pins', alias: '钉住 固定 chip 按钮 格子 放点音乐 同步会议 插件建议' }
    ]
  },
  {
    id: 'tasks',
    name: '待办',
    group: '助理',
    items: [
      { label: '待办状态流', anchor: 'workflow', alias: '状态 TODO NEXT DONE 工作流' },
      {
        label: '项目与容量',
        anchor: 'task-projects',
        alias: '项目 project 颜色 文件夹 容量 每天 小时 排期 工时 同名会议 继承'
      },
      {
        label: 'AI 排期规则',
        anchor: 'task-plan-rules',
        alias: '排期 AI 规则 提示词 prompt 模型 自动排 草案 要求 习惯'
      },
      // 两条都叫「标签」,但搜的人问的是两件事:上面这条是**会话**的词表,下面这条是**待办**的
      // 自动猜词。alias 里把"点线""秘书猜的""关掉"这些症状词收进来 —— 会来搜的人多半是看见
      // 待办行上多了几个虚下划线的词,想知道那是什么、怎么不要。
      { label: '预设标签', anchor: 'tags', alias: '标签 tag 会话 对话 分类' },
      {
        label: '待办自动打标签',
        anchor: 'task-autotag',
        alias: '标签 tag 助理 秘书 自动 猜 点线 虚线 收下 否掉 关掉 省钱 额度'
      },
      { label: '到点自动计时', anchor: 'clock', alias: '计时 打卡 会议 自动完成' }
    ]
  },
  {
    id: 'memory',
    name: '记忆',
    group: '助理',
    items: [
      { label: '记忆', anchor: 'memory', alias: '记住 忘记 过目 常驻' },
      { label: '沉淀的技能', anchor: 'skills', alias: '技能 skill 操作手册 学到的' },
      { label: '记住的密钥', anchor: 'secrets', alias: '密钥 密码 token 凭据 secret 钥匙串' }
    ]
  },
  {
    id: 'model',
    name: '模型',
    group: '连接',
    items: [
      {
        label: '引擎和账号',
        anchor: 'source',
        alias: '接入 引擎 账号 默认 登录 订阅 官方登录 claude codex chatgpt cursor 自建网关 服务地址 baseUrl 令牌 token API key'
      },
      { label: '各处用哪个模型', anchor: 'slots', alias: '模型 opus sonnet haiku 槽位 插件' },
      {
        label: '上下文压缩',
        anchor: 'compact',
        alias: '压缩 compact 阈值 窗口 上下文 token 省钱 花销 额度 摘要 autocompact'
      },
      {
        label: '猜你想说',
        anchor: 'suggest-pause',
        alias: '输入框灰字 灰字 猜你下一句 提示 预测 建议 补全 Tab 暂停 阈值 额度 用量 prompt suggestion'
      },
      {
        label: '换账号后接着聊',
        anchor: 'cross-account',
        alias: '换账号 切账号 续聊 接着聊 旧对话 发不出去 没有发出去 另一个账号 归属 网关 订阅 组织 session-owner sign-in'
      },
      { label: '主对话的工具权限', anchor: 'agent-perms', alias: '权限 放行 禁用 allow deny 红线' }
    ]
  },
  {
    id: 'harness',
    name: '节点',
    group: '连接',
    items: [
      // 一格顶掉了原来的三格(节点清单 / 能力矩阵 / 登记远端项目)。alias 把那三批词全收进来 ——
      // 搜「能力矩阵」「登记远端项目」的人得落在这儿,而不是落空;「当前项目在哪台节点」这件事
      // 现在归顶部项目管理区,但这一格的说明里写了指路,搜到它也不算白跑。
      // ⚠️ 2026-08-31 页名从「引擎」改叫「节点」(§10 第 8 条),alias 里两个词都留着 ——
      // 老习惯搜「引擎」的人不该落空。
      {
        label: '节点(在哪跑 agent)',
        anchor: 'harness-list',
        alias:
          'harness 节点 引擎 执行面 colima 远程 本机 vm 新建 删除 默认 能力 capabilities 矩阵 降级 模型覆盖 网关 令牌 token 远端 项目 目录 路径 指派 绑定'
      },
      // 会来搜这一格的人,搜的几乎一定是**症状**(「历史不见了」「会话没了」「少了」),不是
      // 「claude-home」这个词 —— 所以 alias 里症状词放最前面。它也是唯一能自查那次配置根搬家的入口。
      {
        label: '本机的会话记录目录',
        anchor: 'claude-home',
        alias:
          '历史 不见了 没了 丢了 少了 空了 会话 对话 侧栏 迁移 搬家 接过来 claude-home CLAUDE_CONFIG_DIR ~/.claude 配置根 配置主权 换账号 网关 检查点 回退 命令历史'
      }
    ]
  },
  {
    id: 'mcp',
    name: '扩展',
    group: '连接',
    items: [
      // 这几条同挂在「扩展」这一页,但彼此独立——技能/子代理/命令/hooks/工具白名单/agent shell 不是 MCP
      // 服务器的子配置,只是恰好同一页(见 `settings.tsx` cat === 'mcp' 那段注释)。之前这五个
      // 全塞进一条 alias 挂在 `mcp` 锚点下,搜"自定义子代理"这类词是搜不到的——拆开才补得上。
      { label: 'MCP 服务器', anchor: 'mcp', alias: 'MCP 外部工具 插件 密钥 运维' },
      { label: '本地技能', anchor: 'user-skills', alias: '技能 skill 自己写 GitHub 安装 npx skills add' },
      { label: '自定义子代理', anchor: 'user-agents', alias: '子代理 subagent agents 独立上下文 派给' },
      { label: '自定义 slash 命令', anchor: 'user-commands', alias: '命令 command slash / 斜杠' },
      { label: '用户 hooks', anchor: 'user-hooks', alias: 'hook 钩子 事件 PreToolUse PostToolUse 旁白' },
      { label: '工具集白名单', anchor: 'tool-policy', alias: '工具 白名单 黑名单 禁用 改名 alias allowedTools disallowedTools' },
      {
        label: 'agent 命令用的 shell',
        anchor: 'agent-shell',
        alias: 'shell bash zsh 终端 CLAUDE_CODE_SHELL run_on_host 宿主 命令 no matches found homebrew'
      }
    ]
  },
  {
    id: 'remote',
    name: '手机',
    group: '连接',
    items: [
      { label: '手机远程', anchor: 'remote', alias: '手机 远程 iPhone 遥控 远程控制 remote 在外面用 出门 ZeroTier' },
      { label: '扫码配对', anchor: 'remote-pair', alias: '二维码 扫码 配对 QR pair 加设备 新手机 绑定' },
      // 「图标 主屏 添加到主屏幕」是刻意加的:主屏图标没出来时,人会去搜"图标",而答案在这一栏(装 CA)。
      { label: '装证书', anchor: 'remote-cert', alias: '证书 CA HTTPS 不安全 警告 语音 麦克风 信任 图标 主屏 添加到主屏幕 PWA 网页App' },
      { label: '已配对的手机', anchor: 'remote-devices', alias: '设备 吊销 解绑 撤销 revoke 断开 已连接 在线' },
      // 「没收到 / 不响 / 静音」是刻意加的:推送不好使时人会去搜这几个词,而这一栏里那颗
      // 「发一条测试通知」正是唯一能判定它通不通的东西。
      {
        label: '通知',
        anchor: 'remote-push',
        alias: '通知 推送 push 提醒 通知栏 权限卡 叫我 后台 没收到 不响 静音 添加到主屏幕'
      },
      { label: '地址与端口', anchor: 'remote-network', alias: '地址 端口 port IP 网卡 ZeroTier 局域网' },
      { label: '自动关闭', anchor: 'remote-auto', alias: '闲置 自动关闭 锁屏 解锁 超时' }
    ]
  },
  // 「插件」组(2026-12-20 从「连接」里拆出来):第一页是「插件管理」(plugins-settings.tsx,装 / 卸 / 开关 / 能力),
  // 后面跟着每个有设置卡的插件各自一页(settingsTable() 按主进程给的 IntegrationInfo 拼进来)。
  // 原来插件管理和各插件的页都混在「连接」里,和模型 / 节点 / 手机并排,还有一页「集成」兜底收没占页的那几家 ——
  // 「集成」是内置集成时代的叫法,现在外部系统一律以插件接进来,兜底页去掉,每家都按自己的名字占一页。
  // 和「扩展」分开:那页配的是 MCP 服务器(给模型用的工具),这里管的是 Selena 自己的扩展包。
  // 页名「插件管理」超了 2–3 字的规矩:叫「管理」在搜索结果的「落在哪页」那一栏里读不出是管什么的。
  // 插件市场也在这一页(VS Code 式):一张列表「有更新 → 已安装 → 市场上还有」,
  // 点「详情」下钻整页;插件源(可以配好几个)是这一页里下钻的另一张。
  {
    id: 'plugins',
    name: '插件管理',
    group: '插件',
    items: [
      { label: '插件管理', anchor: 'plugins', alias: '插件 plugin 扩展包 安装 卸载 本地目录 开发 tgz 能力 权限 出口 集成 integration' },
      { label: '插件市场', anchor: 'plugin-market', alias: '市场 商店 store marketplace 下载 安装 更新 升级 更多插件 远程' },
      { label: '插件源', anchor: 'plugin-sources', alias: '源 地址 index.json registry 仓库 url 服务 市场' },
      { label: '插件进程', anchor: 'plugin-host', alias: '插件 宿主 崩溃 重启 安全模式 SELENA_NO_PLUGINS' }
    ]
  },
  // 用量和诊断一样是「只读的现状」,不是配置 —— 所以归在「其他」而不是「连接」。
  {
    id: 'usage',
    name: '用量',
    group: '其他',
    items: [
      // 「用量」这一页人会用一堆不同的词去找它 —— 额度、token、缓存、花了多少钱、贵。alias 都收着。
      {
        label: '用量详情',
        alias: '用量 额度 token 令牌 缓存 命中率 花了多少 费用 成本 钱 贵 quota usage cost 统计 上下文'
      }
    ]
  },
  // 日志和用量、诊断同理是「只读的现状」。刻意**不**并进「诊断」那一页:那页答的是
  // 「她现在连着什么、放行了什么」(状态),日志答的是「刚才发生了什么」(流水),
  // 两者一页并排会让 5000 行流水把两行状态压没。
  {
    id: 'logs',
    name: '日志',
    group: '其他',
    items: [
      // 找日志的人搜的词五花八门:报错、终端、控制台、console、stderr、崩溃、调试。全收着。
      {
        label: '运行日志',
        anchor: 'logs',
        alias: '日志 log 报错 错误 警告 终端 控制台 console stderr 输出 崩溃 调试 debug 排错 dev 打印'
      }
    ]
  },
  {
    id: 'diag',
    name: '诊断',
    group: '其他',
    items: [
      { label: 'Selena 能力总览', anchor: 'capabilities', alias: '能力 工具 技能 连接状态' },
      {
        label: '卡顿监测',
        anchor: 'stall',
        alias: '卡顿 转圈 无响应 beachball 鼠标转圈 界面没反应 主进程卡死 CPU profile 诊断'
      },
      { label: '审计日志', anchor: 'audit', alias: '审计 日志 记录 权限判定' }
    ]
  },
  {
    id: 'about',
    name: '关于',
    group: '其他',
    items: [
      { label: '关于 Selena', alias: '版本 关于 about' }
    ]
  }
] as const satisfies ReadonlyArray<{ id: string; name: string; group: string; items: readonly SettingsItem[] }>

export type CoreCat = (typeof CORE_PAGES)[number]['id']
/** 插件自己占的页:`integ:<插件 id>`(id 前缀沿用内置集成时代的叫法,外面的跳转 / 探针认它)。 */
export type IntegCat = `integ:${string}`
export type SettingsCat = CoreCat | IntegCat

/**
 * 「打开设置时直接落到某一节」——外面那些"去设置里改这个"的入口用它。
 *
 * `anchor` 就是字段上的 `id`(见 `fieldId()`),和搜索索引用的是同一套锚点,所以
 * 不必为跳转再维护第二份坐标。给了 cat 不给 anchor 就只切页。
 *
 * `enter` = 光标直接进那一节(默认停在搜索框)。只给「进来就是为了填这一格」的入口。
 */
export type SettingsJump = {
  cat: SettingsCat
  anchor?: string
  domId?: string
  enter?: boolean
  /** 「插件管理」直接开在这个插件的详情页。`note` 写在它的按钮底下:为什么把人带到这儿。 */
  plugin?: PluginLanding
}
export interface PluginLanding {
  id: string
  note: string
}

/** 左栏的一页。`integrationId` = 这一页画的是哪个插件的设置卡。 */
export interface SettingsPage {
  id: SettingsCat
  name: string
  group: string
  integrationId?: string
}

/** 搜索命中的一条。 */
export interface SettingsHit extends SettingsItem {
  cat: SettingsCat
}

export const integCat = (integrationId: string): IntegCat => `integ:${integrationId}`
export const isIntegCat = (c: string): c is IntegCat => c.startsWith('integ:')
/** 集成设置卡里 section 块的 DOM id(integ-blocks.tsx 的 SectionBlock 照这个挂)。 */
export const integAnchorId = (integrationId: string, anchor: string): string => `integ:${integrationId}:${anchor}`
/** 集成设置卡整块的 DOM id(integrations.tsx 的 IntegSettingsOne 照这个挂)。 */
export const integCardId = (integrationId: string): string => `set-integ-${integrationId}`

/** 插件管理页上那一行的 DOM id(plugins-settings.tsx 的 PluginRow 照这个挂)。没设置卡的插件,搜它的名字落到这一行。 */
export const pluginRowId = (pluginId: string): string => `set-plugin-${pluginId}`

/**
 * 搜索索引:关键词 → 落到哪一页的哪一节。
 *
 * 刻意是**手写的表**而不是去扫 DOM —— 设置项分散在十几个组件里,其中大半只在自己那一页
 * 挂载(没渲染就扫不到),而"搜得到"必须对**所有**页成立,包括你从没打开过的那几页。
 * 插件也一样:它的条目是登记时声明的(IntegSettingsPage.index),不是去它的卡里扫。
 *
 * 有设置卡的插件一律自己占一页,接在「插件」组的「插件管理」后面(按登记顺序);页名取 `page.name`,
 * 没给就用插件登记的名字。没设置卡的不占页,搜它的名字落到「插件管理」页上它那一行。
 */
export function settingsTable(infos: readonly IntegrationInfo[]): { pages: SettingsPage[]; index: SettingsHit[] } {
  const own = infos.filter((i) => i.settings)
  const pages: SettingsPage[] = []
  for (const p of CORE_PAGES) {
    pages.push({ id: p.id, name: p.name, group: p.group })
    // 插件各自的页接在「插件管理」后面。
    if (p.id === 'plugins')
      for (const i of own) pages.push({ id: integCat(i.id), name: i.page?.name || i.name, group: p.group, integrationId: i.id })
  }
  const index: SettingsHit[] = []
  for (const p of CORE_PAGES) for (const it of p.items as readonly SettingsItem[]) index.push({ cat: p.id, ...it })
  for (const i of infos) {
    if (!i.settings) {
      index.push({ cat: 'plugins', label: i.name, domId: pluginRowId(i.id), ...(i.alias ? { alias: i.alias } : {}) })
      continue
    }
    const cat = integCat(i.id)
    index.push({ cat, label: i.name, domId: integCardId(i.id), ...(i.alias ? { alias: i.alias } : {}) })
    for (const e of i.page?.index ?? [])
      index.push({ cat, label: e.label, ...(e.anchor ? { domId: integAnchorId(i.id, e.anchor) } : {}), alias: [i.name, e.alias].filter(Boolean).join(' ') })
  }
  return { pages, index }
}
