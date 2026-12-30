# 安全问题

发现安全漏洞,请**不要**开公开的 issue,用 GitHub 的私密报告:

https://github.com/selena-run/selena/security/advisories/new

(仓库页 → Security → Report a vulnerability)

请写上:

- 用的版本或提交号,系统和 CPU 架构
- 怎么复现,能造成什么后果
- 截图和日志里的密钥、令牌请先抹掉

## 范围

- 本仓库的代码,包括 `plugins/public/` 下的插件
- 安装脚本 https://selena.run/install.sh 和官网插件源里的插件包

Claude Code、Codex 本身的漏洞请报给各自的厂商。第三方插件的问题请报给插件作者:插件和 Selena 有同样的系统权限,装之前请确认来源。

## 支持的版本

只修最新版本。
