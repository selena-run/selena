<p align="center">
  <a href="https://selena.run"><img src=".github/banner.svg" width="880" alt="Selena"></a>
</p>

<p align="center">
  <b>
    <a href="https://selena.run">官网</a> |
    <a href="https://selena.run/#download">下载</a> |
    <a href="#截图">截图</a> |
    <a href="https://selena.run/guide/">使用文档</a> |
    <a href="PLUGINS.md">写插件</a> |
    <a href="CONTRIBUTING.md">参与</a> |
    <a href="https://selena.run/guide/faq">常见问题</a>
  </b>
</p>

<p align="center">
  <a href="https://github.com/selena-run/selena/releases/latest"><img src="https://img.shields.io/github/v/release/selena-run/selena" alt="最新版本"></a>
  <a href="https://github.com/selena-run/selena/actions/workflows/ci.yml"><img src="https://github.com/selena-run/selena/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI 状态"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/selena-run/selena" alt="许可"></a>
</p>

---

**AI 桌面工作台**。默认用 Claude Code,也可换成 Codex。对话、编辑器、Git、终端和预览在一个窗口里,另有助理管待办和提醒。

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/screenshots/main-dark.webp"><img src=".github/screenshots/main-light.webp" alt="Selena 主界面:左边是对话,右边是代码编辑器,右上角弹出助理面板"></picture>

- **AI 对话**:底层是官方的 [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk)(Claude Code 作为库)。
  多标签对话,每个标签一个项目目录;工具调用、权限确认、diff 都摊开给你看,不替你藏。
- **配套的工作面**:代码编辑器(Monaco + LSP)、Git 面板(magit 风格)、集成终端、内嵌预览(dev server 起来自动切过去)。
- **助理**:待办和排期、到点主动提醒、长期记忆;她有自己的会话和一组受限的工具。
- **插件**:助理的数据来源、设置页、会话工具、命令策略都能由插件提供 —— 见 [PLUGINS.md](PLUGINS.md)。
- **皮肤**:几套风格差别很大的界面皮,在设置里换。

## 截图

| 权限确认 | 代码编辑器 |
|:---:|:---:|
| ![对话里弹出的权限卡,写着要改哪个文件、改哪几行](.github/screenshots/permission.webp) | ![代码编辑器与文件树](.github/screenshots/editor.webp) |
| **Git 面板** | **项目内搜索** |
| ![magit 风格的 Git 面板](.github/screenshots/git.webp) | ![在项目里搜索 coupon,按文件列出命中](.github/screenshots/helm-ag.webp) |
| **助理** | **排期看板** |
| ![助理面板:需要你关注、今天的事、待裁决](.github/screenshots/butler.webp) | ![排期看板:待排、周一到周五,每天的容量条](.github/screenshots/board.webp) |
| **皮肤:倒影** | **皮肤:手账** |
| ![倒影皮肤的浅色界面](.github/screenshots/skin-mirror.webp) | ![手账皮肤的浅色界面](.github/screenshots/skin-journal.webp) |

首图是内置的默认皮肤;其余截图用的是「倒影」和「手账」,两套都是外观插件,在 设置 → 插件管理 里安装。更多介绍见官网的[功能一览](https://selena.run/features)。

## 平台

| 平台 | 支持情况 |
|---|---|
| macOS(Apple Silicon / Intel) | 支持 |
| Linux(x64 / arm64) | 支持,但没有通知中心小组件和系统手势这类 macOS 专属功能 |
| Windows | 暂不支持 |

## 从源码跑

前置:Node.js **≥ 22.22.2**、npm、git。

```bash
npm install
node node_modules/electron/install.js   # 下载 Electron 本体(只第一次 / 升级 Electron 之后要)
npm run dev        # 开发模式(带 HMR)
```

第二行不能省:现在的 `electron` npm 包装的时候不再下载本体,要等第一次用到才下;而 `npm run dev` 走的
electron-vite 不会替你补下,`npm run dev` 会先检查、缺了就停下并提示这一句。国内网络慢的话在前面加
`ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`。

常用命令:

| 命令 | 干什么 |
|---|---|
| `npm run dev` | 开发模式启动 |
| `npm run build` | 类型检查 + 构建到 `out/` |
| `npm run package` | 打包成本机可装的应用(macOS 走 `scripts/package.sh`,ad-hoc 签名) |
| `npm run verify` | 类型检查 + lint + 单测,提交前跑这个 |
| `npm test` | 单测(vitest) |
| `npm run e2e:all` | 端到端探针(真起 Electron;Linux 无显示器时加 `SELENA_E2E_XVFB=1` 并用 `xvfb-run -a`) |

## 登录

Selena 不经手你的账号密码。两个引擎的账号分开配置。

### Claude Code

- **API key 或网关**(推荐):填服务地址和密钥。Anthropic 官方 API key 的服务地址填 `https://api.anthropic.com`;用网关就填网关给的地址。
- **Claude 订阅**:Selena 给你一条带好路径的 `claude auth login` 命令,你在**自己的终端**里跑完登录,回来点「我已登录,继续」。
  Anthropic 要求第三方应用使用 API key。用订阅登录可能不被允许,账号可能因此受限,请先阅读[当前条款](https://code.claude.com/docs/en/legal-and-compliance)。

### Codex

先安装 OpenAI 的 `codex` 命令行,再在 设置 → 模型 → 引擎和账号 的 Codex 下面添加账号:

- **API key 或网关**:OpenAI 官方 API key 的服务地址填 `https://api.openai.com/v1`;使用网关时,网关需要支持 Responses 接口。
- **ChatGPT 登录**:使用 `codex` 自带的登录,凭据由 Codex 保存,Selena 不读取。
  OpenAI 允许本地或开源应用使用这种登录,但不允许用于商业服务或托管服务,详见[官方说明](https://learn.chatgpt.com/docs/app-server)的 Auth endpoints 一节。

OpenAI 只在[支持的国家和地区](https://developers.openai.com/api/docs/supported-countries)提供 API 服务。在列表之外访问,账号可能被封禁或暂停。

## 插件

- 写插件:看 [PLUGINS.md](PLUGINS.md),从 [`plugins/public/hello`](plugins/public/hello/) 起步(免构建,拷走就能改)。
- 装插件:设置 → 插件管理。公开的插件在官网的插件源里,安装包默认就带这个源,选一个点「安装」;也可以加别的源、从目录或 `.tgz` 安装,或者添加本地开发目录(改了自动重载)。
- 只想给模型加工具:写一个 MCP server,在 设置 → 扩展 里加上即可,不需要 Selena 插件。

## 参与

报问题、提 PR 见 [CONTRIBUTING.md](CONTRIBUTING.md);安全漏洞请走 [SECURITY.md](SECURITY.md) 里的私密报告。

## 许可

[Apache License 2.0](LICENSE)。第三方组件(字体、图标、以非 Apache 许可发布的依赖)的许可见 [NOTICE](NOTICE)。
