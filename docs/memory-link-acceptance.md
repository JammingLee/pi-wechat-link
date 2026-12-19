# 记忆链路验收指南

## 前置条件
- NAS 已安装 `pi-memory` 扩展
- 容器内已安装 `qmd`：`npm install -g @tobilu/qmd`
- 已执行：`qmd collection add /root/.pi/agent/memory --name pi-memory && qmd embed`

## 验收步骤

### 1. 写入记忆
通过微信向 NAS Pi 发送：
```
请记住：我 favorite 的模型是 step-3.7-flash
```

### 2. 新会话
发送 `/new` 开启新会话

### 3. 回忆验证
发送：
```
我 favorite 的模型是什么？
```

### 4. 预期结果
Pi 应回答：step-3.7-flash

## 故障排查
- 若提示 `memory_search requires qmd`，检查 qmd 是否安装
- 若搜索无结果，检查 qmd collection 是否已添加并 embed
- 查看 NAS 日志：`wechatctl logs` 或 `docker logs pi-agent`
