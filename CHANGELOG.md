# Changelog

## [Unreleased]

## [0.4.2] - 2026-12-23

### Fixed

- Publish the store lease heartbeat expiry reclaim and failure-metrics fixes that were missing from the npm 0.4.1 artifact.
- Synchronize the iLink client version with the package version.

## [0.4.1] - 2026-12-19

### Fixed

- Store 会话租约增加 60 秒心跳过期回收，避免 PID 被其他进程复用时消息无限重试。
- 租约占用不再计入 `messagesFailed`，避免指标被重试次数污染。

## [0.4.0] - 2026-12-19

### Added

- 支持微信视频消息：下载并解密 `type: 5` 视频主文件，用 ffmpeg 提取最多 4 个场景关键帧，并把视频大小、时长和分辨率一起发给 Pi。
- 支持语音转写：优先使用消息自带文本；没有文本时用 ffmpeg 转 WAV，并调用 whisper 转成中文文字。
- 支持文件内容解析：文本文件直接读取，PDF/Office 等文档通过 markitdown 提取最多 50,000 字符。
- 增加引用消息缓存：保存 `ref_msg` 内容并支持按消息 ID 恢复。
- 增加 iLink 错误分类提示，区分登录失效、限流、超时、网络、HTTP 5xx 和协议异常。
- 增加 Mac 远程 7 天 soak 采集脚本，通过 `unc` 监控 NAS 容器、内存、SQLite/WAL 和日志大小。

### Fixed

- 自动清理 daemon 残留 PID，并识别 PID 被其他进程复用的情况。
- Supervisor 重启前预清理 stale PID，避免反复崩溃。
- IPC 请求支持超时重试，daemon 重启期间的控制命令更稳健。
- 会话租约增加心跳与 60 秒过期回收，避免 PID 复用导致误判。
- 实现空闲 Worker 回收，并修复重启后每分钟重复回收同一会话的问题。
- 增加 SIGKILL 后 outbox `sending` 状态恢复与 interrupted inbound 清理。
- daemon 日志超过 5 MB 自动轮转；发件箱定期清理过期 sent/failed 记录。
- `/status` 增加处理量、失败量、平均耗时和每分钟消息数指标。
- 视频 CDN 回退下载保留 `taskid` 等额外参数，并对 404 做有限重试。
- 修复 GitHub Actions 中本地 `pi-bridge-core` 类型声明路径。
- Make the Pi prompt timeout configurable (10-minute default), warn 30 seconds before timeout, send one progress notice for long-running prompts, acknowledge newly queued messages, and process `/stop` urgently during active generation.
- Keep Pi's native resume flow for ordinary local TUI sessions; only WeChat/QQ managed sessions require idle checks and handoff while silent lease protection remains.
- Show meaningful `/resume` summaries by stripping remote untrusted-message wrappers and displaying the session name alongside the first real user message.
- Send a one-time receipt hint when an image-only batch opens, so users know they can continue adding images or text during the merge window.
- Merge consecutive WeChat messages into one Pi prompt: images wait 8s, text waits 2s, multiple images restart the wait up to a 20s batch cap; timed-out messages become follow-ups and slash commands stay standalone.
- Download and decrypt official iLink image messages and forward image content through Pi RPC.
- Reply explicitly on image preparation/model failures rather than silently discarding messages.
- Protect TUI and background sessions with shared leases; return old leases on native resume and preserve them during reload.
- Serialize core lease mutations and preserve deferred QQ messages.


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
