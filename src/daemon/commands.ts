import { readFileSync } from "node:fs";
import { isQqSessionPath } from "pi-bridge-core";
import type { Paths } from "../config.js";
import { formatSessionList, listWorkspaceSessions, searchWorkspaceSessions } from "../pi/session-list.js";
import type { PiSessionManager } from "../pi/session-manager.js";
import type { Store } from "../store/database.js";
import type { SessionMapping, WechatAccount, WechatConfig } from "../types.js";
import { newId } from "../util.js";
import { handoffQqSession, releaseQqSession } from "./qq-handoff.js";

export interface RemoteCommandDeps {
  account: WechatAccount;
  config: WechatConfig;
  store: Store;
  sessions: PiSessionManager;
  paths: Paths;
  reply: (peerId: string, text: string) => void;
  status: () => unknown;
  restart: () => void;
}

function helpText(): string {
  return [
    "**会话**",
    "/new - 新建当前微信会话对应的 Pi 会话",
    "/name [名称] - 查看或设置当前会话名称",
    "/resume - 列出历史会话；/resume 编号 - 恢复；/resume page 2 - 翻页",
    "/search 关键词 - 搜索历史会话",
    "/status - 查看连接、工作区、模型、思考强度和上下文",
    "/usage - 查看 Token、工具调用和累计费用",
    "/stop - 停止当前生成",
    "",
    "**模型与命令**",
    "/model - 列出模型；/model 编号或 provider/model - 切换",
    "/thinking - 查看思考强度；/thinking 强度 - 切换",
    "/workspace - 查看当前工作区",
    "/prompts - 列出 Pi Prompt Templates",
    "/skills - 列出 Pi 技能",
    "/commands - 查看本帮助；/help 同义",
    "",
    "**管理**",
    "/logs [行数] - 查看最近日志",
    "/config - 查看当前配置",
    "/restart - 重启微信后台",
    "/start - 后台启动说明",
    "",
    "其他 Pi 扩展命令、Prompt Template 和 Skill 命令会直接交给 Pi 执行。",
  ].join("\n");
}

function currentTitle(mapping: SessionMapping | undefined, peerId: string): string {
  return mapping?.title || `微信 · ${peerId}`;
}

export async function handleRemoteCommand(input: string, deps: RemoteCommandDeps, peerId: string): Promise<boolean> {
  const [action = "", ...rest] = input.trim().split(/\s+/);
  const arg = rest.join(" ").trim();
  const command = action.replace(/^\//, "").toLowerCase();
  const reply = (text: string) => deps.reply(peerId, text);

  try {
    switch (command) {
      case "help":
      case "commands":
        reply(helpText());
        return true;
      case "new": {
        const previous = deps.store.getSession(deps.account.accountId, peerId);
        const mapping = await deps.sessions.newPeerSession(peerId);
        releaseQqSession(previous?.sessionPath);
        reply(`已新建当前微信会话对应的 Pi 会话：${mapping.title}`);
        return true;
      }
      case "name": {
        if (!arg) {
          const mapping = deps.store.getSession(deps.account.accountId, peerId);
          reply(`当前会话名称：${currentTitle(mapping, peerId)}`);
        } else {
          const name = await deps.sessions.rename(peerId, arg);
          reply(`会话已命名为：${name}`);
        }
        return true;
      }
      case "resume": {
        const sessions = listWorkspaceSessions(deps.paths.workspace, deps.paths.sessionDir, 100);
        if (!sessions.length) {
          reply("当前工作区暂无历史会话。");
          return true;
        }
        if (!arg) {
          reply(formatSessionList(sessions, 1));
          return true;
        }
        if (/^page\s+\d+$/i.test(arg)) {
          reply(formatSessionList(sessions, Number(arg.match(/\d+/)?.[0] || 1)));
          return true;
        }
        let selected: (typeof sessions)[number] | undefined;
        if (/^\d+$/.test(arg)) selected = sessions[Number(arg) - 1];
        else selected = sessions.find((session) => session.id === arg || session.path === arg || session.name === arg);
        if (!selected && arg) selected = sessions.filter((session) => `${session.name || ""} ${session.firstMessage}`.toLowerCase().includes(arg.toLowerCase()))[0];
        if (!selected) {
          reply("会话编号、名称或 ID 无效，请重新发送 /resume 查看列表。");
          return true;
        }
        const previous = deps.store.getSession(deps.account.accountId, peerId);
        const needsHandoff = isQqSessionPath(selected.path);
        if (needsHandoff) await handoffQqSession(selected.path);
        let mapping: SessionMapping;
        try {
          mapping = await deps.sessions.switchPeerSession(peerId, selected.path, selected.name || selected.firstMessage || undefined);
        } catch (error) {
          if (needsHandoff) releaseQqSession(selected.path);
          throw error;
        }
        if (previous?.sessionPath !== selected.path) releaseQqSession(previous?.sessionPath);
        reply(`已恢复会话：${mapping.title}`);
        return true;
      }
      case "search": {
        if (!arg) {
          reply("用法：/search 关键词");
          return true;
        }
        const results = searchWorkspaceSessions(deps.paths.workspace, deps.paths.sessionDir, arg, 10);
        if (!results.length) {
          reply(`未找到包含“${arg}” 的历史会话。`);
          return true;
        }
        reply(["历史会话搜索结果：", ...results.map((session, index) => `${index + 1}. ${session.name || session.firstMessage || session.id}\n${session.path}`), "发送 /resume 编号或会话 ID 恢复。"].join("\n"));
        return true;
      }
      case "status": {
        const state = await deps.sessions.state(peerId);
        const stats = await deps.sessions.stats(peerId);
        const model = state.model ? `${state.model.provider}/${state.model.id}` : "未选择";
        const context = stats.contextUsage ? `${stats.contextUsage.tokens}/${stats.contextUsage.contextWindow}（${stats.contextUsage.percent}%）` : "暂无统计";
        reply([
          `后台：${JSON.stringify(deps.status())}`,
          `工作区：${deps.paths.workspace}`,
          `模型：${model}`,
          `思考强度：${state.thinkingLevel}`,
          `上下文：${context}`,
          `当前生成：${state.isStreaming ? "进行中" : "空闲"}`,
        ].join("\n"));
        return true;
      }
      case "usage": {
        const stats = await deps.sessions.stats(peerId);
        reply([
          "**会话用量**",
          `输入 Token：${stats.tokens.input}`,
          `输出 Token：${stats.tokens.output}`,
          `缓存读取：${stats.tokens.cacheRead}`,
          `缓存写入：${stats.tokens.cacheWrite}`,
          `工具调用：${stats.toolCalls}`,
          `累计费用：${stats.cost ?? "未知"}`,
        ].join("\n"));
        return true;
      }
      case "model": {
        const models = await deps.sessions.models(peerId);
        const state = await deps.sessions.state(peerId);
        const current = state.model ? `${state.model.provider}/${state.model.id}` : "";
        if (!arg) {
          reply(["**可用模型**", ...models.map((model, index) => `${index + 1}. ${model.provider}/${model.id}${`${model.provider}/${model.id}` === current ? "（当前）" : ""}`), "发送 /model 编号或 provider/model 切换。"].join("\n"));
          return true;
        }
        const selected = /^\d+$/.test(arg) ? models[Number(arg) - 1] : models.find((model) => `${model.provider}/${model.id}` === arg || model.id === arg);
        if (!selected) {
          reply("未找到该模型，请重新发送 /model 查看列表。");
          return true;
        }
        const model = await deps.sessions.setModel(peerId, selected.provider, selected.id);
        reply(`已切换模型：${model.provider}/${model.id}`);
        return true;
      }
      case "thinking": {
        const levels = await deps.sessions.thinkingLevels(peerId);
        const state = await deps.sessions.state(peerId);
        if (!arg) {
          reply(`**思考强度：${state.thinkingLevel}**\n可选：${levels.join("、")}\n发送 /thinking 强度切换。`);
          return true;
        }
        if (!levels.includes(arg)) {
          reply(`无效思考强度。可选：${levels.join("、")}`);
          return true;
        }
        await deps.sessions.setThinkingLevel(peerId, arg);
        reply(`已切换思考强度：${arg}`);
        return true;
      }
      case "stop":
        await deps.sessions.stopCurrent(peerId);
        reply("已停止当前生成。");
        return true;
      case "prompts": {
        const commands = await deps.sessions.commands(peerId);
        const prompts = commands.filter((item) => item.source === "prompt");
        reply(prompts.length ? ["**Pi Prompt Templates**", ...prompts.map((item) => `/${item.name}${item.description ? ` - ${item.description}` : ""}`)].join("\n") : "未发现 Pi Prompt Templates。");
        return true;
      }
      case "skills": {
        const commands = await deps.sessions.commands(peerId);
        const skills = commands.filter((item) => item.source === "skill");
        reply(skills.length ? ["**Pi 技能**", ...skills.map((item) => `/${item.name}${item.description ? ` - ${item.description}` : ""}`)].join("\n") : "未发现 Pi 技能。");
        return true;
      }
      case "workspace":
        reply(`当前工作区：${deps.paths.workspace}`);
        return true;
      case "logs": {
        const count = Math.max(1, Math.min(200, Number(arg) || 30));
        const lines = readFileSync(deps.paths.logFile, "utf8").trim().split("\n").slice(-count);
        reply(lines.length ? lines.join("\n") : "暂无日志。");
        return true;
      }
      case "config":
        reply([
          `账号：${deps.account.accountId}`,
          `私聊策略：${deps.config.dmPolicy}`,
          `允许用户：${deps.config.allowedUsers.length}`,
          `工作区：${deps.paths.workspace}`,
          `长轮询：${deps.config.longPollTimeoutMs}ms`,
          `发送重试：${deps.config.maxSendRetries}`,
          `重启提醒：${deps.config.notifyOnStart ? "开启" : "关闭"}`,
          `消息合并：图片等待 ${deps.config.mergeImageWaitMs}ms / 文字等待 ${deps.config.mergeTextWaitMs}ms / 整批最长 ${deps.config.mergeMaxBatchMs}ms`,
          `Pi 任务超时：${deps.config.promptTimeoutMs}ms / 处理中提醒：${deps.config.promptProgressAfterMs}ms / 超时前预警：${deps.config.promptTimeoutWarningMs}ms`,
        ].join("\n"));
        return true;
      case "restart":
        reply("正在重启微信后台...");
        deps.restart();
        return true;
      case "start":
        reply("微信后台当前已运行；如已停止，请在容器终端执行 wechatctl run 或重启容器。");
        return true;
      default:
        return false;
    }
  } catch (error) {
    reply(`命令失败：${error instanceof Error ? error.message : String(error)}`);
    return true;
  }
}

export function remoteCommandName(input: string): string {
  return input.trim().split(/\s+/)[0]?.replace(/^\//, "").toLowerCase() || "";
}

export function newOutboxId(): string {
  return newId("wechat-command");
}
