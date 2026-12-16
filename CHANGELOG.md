# Changelog

## [0.3.1] - 2026-12-16

### Fixed

- Corrected the npm `wechatctl` bin path so the CLI is installed correctly.

## [0.3.0] - 2026-12-16

### Added

- 原生 `/resume` 选择 QQ 会话时，自动通过共享租约和 QQ Link 交接接口释放原会话，再打开同一个 Pi session。
- `/new` 或切换到其他会话时自动归还 QQ 会话租约。
- QQ 会话被微信接管时，QQ Link 拒绝并发写入；租约随进程死亡自动回收。

## [0.2.1] - 2026-12-16

### Fixed

- 增加 daemon 单实例锁，避免多个进程同时轮询和写数据库。
- 安全重载配置前停止旧 Pi RPC，避免会话与租约泄漏。
- 优雅停止时先中止 RPC，再等待工作线程退出后关闭 SQLite。
- owner 策略在缺少扫码用户 ID 时默认拒绝，不再放行陌生消息。
- Pi prompt 被拒绝时清理等待监听器和定时器。
- macOS LaunchAgent 与 Linux systemd 固定 `PI_CLI_PATH` 和 PATH；修复 macOS 停止后无法再次启动的问题。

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
