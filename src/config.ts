import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { WechatConfig } from "./types.js";
import { atomicWriteJson, readJson } from "./util.js";

export interface Paths {
  home: string;
  configFile: string;
  accountFile: string;
  databaseFile: string;
  socketFile: string;
  logFile: string;
  pidFile: string;
  sessionDir: string;
  workspace: string;
}

export function getPaths(env: NodeJS.ProcessEnv = process.env): Paths {
  const home = resolve(env.PI_WECHAT_HOME || join(homedir(), ".pi", "agent", "wechat"));
  return {
    home,
    configFile: join(home, "config.json"),
    accountFile: join(home, "account.json"),
    databaseFile: join(home, "state.sqlite"),
    socketFile: join(home, "wechat.sock"),
    logFile: join(home, "logs", "daemon.log"),
    pidFile: join(home, "daemon.pid"),
    sessionDir: env.PI_CODING_AGENT_SESSION_DIR || join(homedir(), ".pi", "agent", "sessions"),
    workspace: resolve(env.PI_WECHAT_WORKSPACE || process.cwd()),
  };
}

export function getAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"));
}

export const DEFAULT_CONFIG: WechatConfig = {
  accountId: "",
  baseUrl: "https://ilinkai.weixin.qq.com",
  cdnBaseUrl: "https://novac2c.cdn.weixin.qq.com/c2c",
  dmPolicy: "owner",
  allowedUsers: [],
  sessionTitlePrefix: "微信",
  workerIdleMs: 30 * 60 * 1000,
  requestTimeoutMs: 15_000,
  longPollTimeoutMs: 35_000,
  maxSendRetries: 4,
  notifyOnStart: true,
  mergeImageWaitMs: 8_000,
  mergeTextWaitMs: 2_000,
  mergeMaxBatchMs: 20_000,
  promptTimeoutMs: 10 * 60 * 1000,
  promptProgressAfterMs: 2 * 60 * 1000,
  promptTimeoutWarningMs: 30_000,
};

export function loadConfig(path: string): WechatConfig {
  const saved = readJson<Partial<WechatConfig>>(path) || {};
  return {
    ...DEFAULT_CONFIG,
    ...saved,
    allowedUsers: Array.isArray(saved.allowedUsers) ? saved.allowedUsers.filter((item): item is string => typeof item === "string") : [],
  };
}

export function saveConfig(path: string, config: WechatConfig): void {
  atomicWriteJson(path, config);
}
