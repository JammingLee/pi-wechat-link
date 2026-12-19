# Pi WeChat Link

让 Pi 通过微信官方 iLink Bot 通道收发私聊消息。支持 macOS 与 Linux/NAS 独立运行，后台常驻，不依赖保持 Pi 终端打开。

## 当前能力

- 微信扫码登录，凭据本地保存（`0600`）
- 文本、图片、语音、文件和视频私聊自动转发给 Pi，最终文字回复自动发回微信
- 图片：官方 iLink AES-128-ECB 解密，每条最多 4 张、下载上限约 10 MB
- 视频：下载主文件并用 ffmpeg 提取最多 4 个场景关键帧，同时发送大小、时长和分辨率
- 语音：优先使用消息自带转写文本；没有文本时用 ffmpeg + whisper 转成中文
- 文件：文本直接读取，PDF/Office 等通过 markitdown 提取内容（最多 50,000 字符）
- 引用消息：缓存 `ref_msg` 内容，并支持按消息 ID 恢复
- 连续消息合并：先图后文、先文后图、多图与连续文字按等待窗口合并为一个 Pi 问题；图片等待 8 秒、文字等待 2 秒、整批最长 20 秒，超时后作为同一会话的后续追问，`/new`、`/resume` 等命令单独处理；纯图片首批到达时发送一次“已收到、可继续补充”的提示
- 每个微信用户独立映射到 Pi 持久会话
- SQLite 持久化游标、收件箱、去重记录、`context_token` 和发件箱
- 重启恢复未执行消息；已开始但中断的任务不自动重跑
- `/wechat resume` 与 `/wechat detach` 同机会话交接
- 原生 `/resume` 打开微信会话时自动申请后台租约
- macOS LaunchAgent 与 Linux systemd user service
- NAS Docker 前台 Supervisor 模式
- 正在输入状态、长轮询重连、限频退避、token 失效暂停
- 重启连接后发送微信提醒（可用 `notifyOnStart: false` 关闭）
- 微信端支持 QQ Link 风格常用斜杠命令与 Pi 模板/技能命令透传；`/resume` 列表会清理 QQ/微信远端消息包裹文本，并同时展示会话名与真实首条消息摘要
- 原生 `/resume` 可自动接管 QQ 会话，无需特殊指令

## 当前边界

- 支持文本、图片、语音、文件和视频输入；图片/视频识别要求当前 Pi 模型支持 image 输入。
- 语音转写需要 `whisper`，视频关键帧需要 `ffmpeg`，文档解析需要 `markitdown`；缺少工具时会明确回复，不影响其他消息。
- 图片识别每条最多 4 张、下载上限约 10 MB；视频下载上限约 50 MB。
- 不支持群聊；官方能力只声明 direct。
- 不保证主动推送；回复依赖最新 `context_token`。
- 同一个 iLink 账号不要在两台设备同时轮询。
- 微信 ClawBot 入口仍为灰度能力，需先在手机微信中确认可用。

## 环境要求

- Node.js `>=22.19.0`
- Pi `>=1.10.0`
- 微信手机端可用 ClawBot 插件
- macOS 或 Linux
- 可选运行时工具：`ffmpeg`、`whisper`、`markitdown`（NAS 技能环境已提供文档解析工具）

## 安装

推荐直接安装到 Pi：

```bash
pi install npm:pi-wechat-link@latest
```

仅安装 CLI：

```bash
npx --yes --package=pi-wechat-link@latest wechatctl login
```

源码开发安装（仅 Mac 开发环境）：

```bash
cd ~/Documents/Projects/pi-wechat-link
npm install
npm run build
npm link
pi install "$PWD"
```

验证：

```bash
wechatctl doctor
pi --version
node --version
```

## 登录微信

```bash
wechatctl login
```

终端会显示二维码和备用链接。用微信扫码并在手机确认；如果要求验证码，按提示输入手机显示的数字。

登录成功后：

```bash
wechatctl run
```

保持该进程运行，然后用微信给机器人发一条文本消息。

## macOS 后台服务

```bash
wechatctl install-service
wechatctl service-status
wechatctl logs
```

LaunchAgent 路径：

```text
~/Library/LaunchAgents/com.pi.wechat-link.plist
```

常用命令：

```bash
wechatctl start-service
wechatctl stop-service
wechatctl restart-service
wechatctl uninstall-service
```

Mac 睡眠、关机或重启时入口会离线；这是系统行为，无法由本插件消除。

## NAS / Docker

NAS 只安装 npm 运行版，不放置源码、构建产物或开发依赖：

```bash
pi install npm:pi-wechat-link@0.4.0
```

启动脚本直接调用 Pi 安装目录中的 CLI：

```bash
WECHAT_CLI=/root/.pi/agent/npm/node_modules/pi-wechat-link/dist/src/cli.js
ln -sf "$WECHAT_CLI" /usr/local/bin/wechatctl
node "$WECHAT_CLI" supervise
```

Compose 挂载示例：

```yaml
volumes:
  - /volume3/docker/pi-agent/config:/root/.pi/agent
  - /volume3/docker/pi-agent/workspace:/workspace
environment:
  PI_WECHAT_WORKSPACE: /workspace
```

注意：不要覆盖现有 QQ 和天气任务的启动命令。视频运行时需要 `ffmpeg`，可放在 `/workspace/bin/ffmpeg` 并通过 `PI_WECHAT_FFMPEG` 指定。

## Pi 命令

安装 Pi 包后，在 Pi TUI 中使用：

```text
/wechat status
/wechat resume
/wechat detach
/wechat send 你好
/wechat login
```

- `/wechat resume`：等待当前任务结束，后台停止写会话，TUI 打开同一微信会话。
- `/wechat detach`：TUI 交还会话，后台恢复处理微信消息。
- 直接使用 Pi 原生 `/resume` 选择微信会话，也会自动完成租约申请；普通本地会话保持 Pi 原生恢复流程（仅保留隐形的共享租约保护）。
- 微信 daemon 未运行时，原生 `/resume` 保持可用，不会被插件拦截。
- TUI 接管期间，新微信消息进入持久化队列，不并发执行。

## 微信端斜杠命令

直接在微信私聊中发送：

```text
/help
/new
/name 会话名称
/resume
/resume 2
/resume page 2
/search 关键词
/status
/usage
/model
/model stepfun/step-5
/thinking
/thinking high
/stop
/prompts
/skills
/workspace
/logs 50
/config
/restart
```

Pi 扩展命令、Prompt Template 和 Skill 命令会继续透传给 Pi RPC 执行。

## CLI

```bash
wechatctl run
wechatctl login
wechatctl status
wechatctl send "你好"
wechatctl resume [peer-id]
wechatctl detach [peer-id]
wechatctl stop
wechatctl doctor
wechatctl logs
wechatctl supervise
```

## 配置与数据

默认目录：

```text
~/.pi/agent/wechat/
├── config.json
├── account.json
├── state.sqlite
├── state.sqlite-wal
├── state.sqlite-shm
├── wechat.sock
├── daemon.pid
└── logs/
```

可用环境变量：

| 变量 | 用途 |
|---|---|
| `PI_WECHAT_HOME` | 配置、数据库、日志目录 |
| `PI_WECHAT_WORKSPACE` | Pi Worker 工作目录 |
| `PI_CLI_PATH` | 自定义 `pi` 可执行文件路径 |
| `PI_CODING_AGENT_DIR` | Pi Agent 配置目录 |
| `PI_CODING_AGENT_SESSION_DIR` | Pi 会话目录 |
| `PI_WECHAT_FFMPEG` | 自定义 ffmpeg 路径 |
| `PI_WECHAT_WHISPER` | 自定义 whisper 路径 |
| `PI_WECHAT_MARKITDOWN` | 自定义 markitdown 路径 |
| `PI_WECHAT_PYTHON` | 自定义 Python 路径（SILK 语音转换） |

`config.json` 可调项：`mergeImageWaitMs`（默认 `8000`）、`mergeTextWaitMs`（默认 `2000`）、`mergeMaxBatchMs`（默认 `20000`）、`promptTimeoutMs`（Pi 单次任务硬超时，默认 `600000`）、`promptProgressAfterMs`（长任务处理中提醒时间，默认 `120000`）和 `promptTimeoutWarningMs`（超时前预警时间，默认 `30000`）。Pi 超时后会中止任务，不会自动重跑；运行期间新消息会收到一次排队提示，`/stop` 会优先中止当前生成。

## 安全

- 默认只允许扫码微信 owner。
- 可在 `config.json` 将 `dmPolicy` 改为 `allowlist` 并填写 `allowedUsers`。
- token、账号文件和 SQLite 数据库权限为 `0600`。
- IPC 使用 Unix socket，权限 `0600`，仅本机当前用户可连接。
- 不要在 Git 中提交 `account.json`、数据库、日志或会话。
- 微信消息中的内容仍可能诱导模型执行工具；高风险场景应限制 Pi 工具权限。

## 测试

```bash
npm test
```

测试包含：

- iLink 请求头、版本标识、长轮询超时、uint64 ID 精度
- SQLite 游标/收件箱/去重/租约/发件箱
- Pi RPC 会话创建、切换和最终文本提取
- IPC Unix socket
- Mock iLink + Fake Pi 的端到端文本消息闭环
- 连续消息合并窗口：先图后文、多图重启等待与最长 20 秒上限、先文后图、连续文字、超时后续追问、斜杠命令独立处理

## 协议来源

- Tencent 官方仓库：https://github.com/Tencent/openclaw-weixin
- 官方协议文档：https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md
- Hermes 官方插件：https://github.com/NousResearch/hermes-official-plugins/tree/main/weixin
- 微信开放文档：https://developers.weixin.qq.com/doc/aispeech/knowledge/openapi/Clawbotrelated.html

详见 `docs/protocol.md`。
