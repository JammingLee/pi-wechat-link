# Changelog

## [0.2.0] - 2026-12-16

### Added

- 微信端支持 QQ Link 风格常用斜杠命令：`/new`、`/name`、`/resume`、`/search`、`/status`、`/usage`、`/model`、`/thinking`、`/stop`、`/prompts`、`/skills`、`/workspace`、`/logs`、`/config`、`/restart`、`/start`、`/help`。
- `/resume` 支持列表、编号恢复、分页、名称/ID/路径恢复；`/search` 支持历史会话搜索。
- Pi 扩展命令、Prompt Template 与 Skill 命令继续透传 Pi RPC 执行。

## [0.1.2] - 2026-12-16

### Added

- 重启并在首次成功长轮询后，向最近联系的微信用户发送连接恢复提醒。
- 可通过 `notifyOnStart: false` 关闭提醒。

## [0.1.1] - 2026-12-16

### Fixed

- Pi RPC 子进程不再继承 `PI_SESSION_FILE`、`PI_SESSION_ID`、`PI_SESSION_NAME`，避免附着或重命名用户当前 TUI 会话。
- 微信 daemon 停止或不可用时，Pi 原生 `/resume` 保持可用，不再被插件拦截。
- `/wechat detach` 后自动切换到新会话，避免 TUI 与后台并发写同一微信会话。

### Tests

- 新增 RPC 环境隔离回归测试。
- 新增 daemon 不可用时 native resume fail-open 回归测试。
