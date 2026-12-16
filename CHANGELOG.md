# Changelog

## [0.1.1] - 2026-12-16

### Fixed

- Pi RPC 子进程不再继承 `PI_SESSION_FILE`、`PI_SESSION_ID`、`PI_SESSION_NAME`，避免附着或重命名用户当前 TUI 会话。
- 微信 daemon 停止或不可用时，Pi 原生 `/resume` 保持可用，不再被插件拦截。
- `/wechat detach` 后自动切换到新会话，避免 TUI 与后台并发写同一微信会话。

### Tests

- 新增 RPC 环境隔离回归测试。
- 新增 daemon 不可用时 native resume fail-open 回归测试。
