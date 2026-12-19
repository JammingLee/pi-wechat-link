import { randomBytes } from "node:crypto";
import type { GetUpdatesResponse, ILinkMessage, SendMessageResponse } from "../types.js";

export const ILINK_BASE_URL = "https://ilinkai.weixin.qq.com";
export const CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
export const PROTOCOL_VERSION = "2.4.10";
export const CLIENT_VERSION = "0.4.0";
export const CHANNEL_VERSION = `${PROTOCOL_VERSION}/pi-wechat-link-${CLIENT_VERSION}`;
export const BOT_AGENT = `PiWechatLink/${CLIENT_VERSION}`;

const [major, minor, patch] = PROTOCOL_VERSION.split(".").map(Number);
export const ILINK_APP_CLIENT_VERSION = String(((major ?? 0) << 16) | ((minor ?? 0) << 8) | (patch ?? 0));

export class ILinkError extends Error {
  readonly ret?: number;
  readonly errcode?: number;
  readonly kind: "http" | "api" | "network" | "timeout" | "aborted" | "protocol";

  constructor(
    message: string,
    options: { kind?: ILinkError["kind"]; ret?: number; errcode?: number; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ILinkError";
    this.kind = options.kind ?? "api";
    this.ret = options.ret;
    this.errcode = options.errcode;
  }
}

export function isStaleToken(error: unknown): boolean {
  return error instanceof ILinkError && (error.ret === -14 || error.errcode === -14);
}

export function isRateLimit(error: unknown): boolean {
  return error instanceof ILinkError && (error.ret === -2 || error.errcode === -2);
}

export function isSessionNotReady(error: unknown): boolean {
  return error instanceof ILinkError && isRateLimit(error) && /unknown error|prepare failed/i.test(error.message);
}

export function explainILinkError(error: unknown): string {
  if (!(error instanceof ILinkError)) return error instanceof Error ? error.message : String(error);
  if (isStaleToken(error)) return "微信登录已失效，请重新扫码登录（/login）。";
  if (isRateLimit(error)) return isSessionNotReady(error)
    ? "微信会话尚未就绪或触发限流，请稍后重试。"
    : "请求过于频繁，请稍后重试。";
  if (error.kind === "timeout") return "微信接口超时，请稍后重试。";
  if (error.kind === "network") return "网络连接失败，请检查 NAS 网络后重试。";
  if (error.kind === "aborted") return "请求已取消。";
  if (error.kind === "http") {
    const status = Number(error.message.match(/HTTP\s+(\d+)/i)?.[1]);
    if (status === 401 || status === 403) return "微信接口鉴权失败，请重新扫码登录（/login）。";
    if (status === 404) return "微信资源不存在或已过期，请重新发送。";
    if (status === 429) return "请求过于频繁，请稍后重试。";
    if (status >= 500) return "微信服务暂时不可用，请稍后重试。";
    return "微信接口请求失败，请稍后重试。";
  }
  if (error.kind === "protocol") return "微信接口返回异常，请稍后重试。";
  const code = error.ret ?? error.errcode;
  return code == null ? "微信接口请求失败，请稍后重试。" : `微信接口错误（${code}），请稍后重试。`;
}

interface RequestOptions {
  baseUrl?: string;
  endpoint: string;
  method?: "GET" | "POST";
  token?: string;
  body?: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
  auth?: "bot" | "none";
  includeBaseInfo?: boolean;
}

function commonHeaders(): Record<string, string> {
  return {
    "iLink-App-Id": "bot",
    "iLink-App-ClientVersion": ILINK_APP_CLIENT_VERSION,
  };
}

function botHeaders(token: string | undefined): Record<string, string> {
  const uin = Buffer.from(String(randomBytes(4).readUInt32BE(0)), "utf8").toString("base64");
  return {
    ...commonHeaders(),
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": uin,
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

function baseInfo(): Record<string, string> {
  return { channel_version: CHANNEL_VERSION, bot_agent: BOT_AGENT };
}

function abortError(signal?: AbortSignal): ILinkError {
  return new ILinkError(signal?.aborted ? "iLink request aborted" : "iLink request timed out", {
    kind: signal?.aborted ? "aborted" : "timeout",
  });
}

export async function requestJson<T>(options: RequestOptions): Promise<T> {
  const baseUrl = options.baseUrl || ILINK_BASE_URL;
  const method = options.method || "POST";
  const includeBase = options.includeBaseInfo ?? true;
  const payload = options.body === undefined ? undefined : includeBase ? { ...(options.body as object), base_info: baseInfo() } : options.body;
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
  const externalAbort = () => controller.abort();
  options.signal?.addEventListener("abort", externalAbort, { once: true });
  if (options.signal?.aborted) controller.abort();

  const headers = options.auth === "none" ? commonHeaders() : botHeaders(options.token);
  if (method === "POST") headers["Content-Type"] = "application/json";

  try {
    const response = await fetch(new URL(options.endpoint, `${baseUrl.replace(/\/$/, "")}/`), {
      method,
      headers,
      body,
      signal: controller.signal,
    });
    const raw = await response.text();
    if (!response.ok) {
      throw new ILinkError(`iLink ${method} ${options.endpoint} HTTP ${response.status}: ${raw.slice(0, 200)}`, {
        kind: "http",
      });
    }
    if (!raw.trim()) throw new ILinkError(`iLink ${options.endpoint} returned an empty response`, { kind: "protocol" });
    return parseLosslessJson<T>(raw);
  } catch (error) {
    if (error instanceof ILinkError) throw error;
    if (controller.signal.aborted) throw abortError(options.signal);
    throw new ILinkError(`iLink ${method} ${options.endpoint} failed: ${error instanceof Error ? error.message : String(error)}`, {
      kind: "network",
      cause: error,
    });
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", externalAbort);
  }
}

const LOSSLESS_ID_FIELDS = new Set(["message_id", "msg_id", "svr_id"]);

/** Preserve uint64 identifiers before JSON.parse converts them to imprecise numbers. */
export function parseLosslessJson<T>(raw: string): T {
  let output = "";
  let index = 0;
  while (index < raw.length) {
    if (raw[index] !== '"') {
      output += raw[index++];
      continue;
    }
    const stringStart = index;
    index++;
    let escaped = false;
    while (index < raw.length) {
      const char = raw[index++];
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') break;
    }
    const token = raw.slice(stringStart, index);
    output += token;
    let cursor = index;
    while (/\s/.test(raw[cursor] ?? "")) cursor++;
    if (raw[cursor] !== ":") continue;
    let key: unknown;
    try {
      key = JSON.parse(token);
    } catch {
      continue;
    }
    if (typeof key !== "string" || !LOSSLESS_ID_FIELDS.has(key)) continue;
    output += raw.slice(index, cursor + 1);
    cursor++;
    while (/\s/.test(raw[cursor] ?? "")) cursor++;
    const numberStart = cursor;
    if (raw[cursor] === "-") cursor++;
    while (/\d/.test(raw[cursor] ?? "")) cursor++;
    if (cursor > numberStart && !(cursor === numberStart + 1 && raw[numberStart] === "-")) {
      output += `"${raw.slice(numberStart, cursor)}"`;
      index = cursor;
    } else {
      index = numberStart;
    }
  }
  return JSON.parse(output) as T;
}

function assertSuccess(response: { ret?: number; errcode?: number; errmsg?: string }, operation: string): void {
  const ret = response.ret;
  const errcode = response.errcode;
  if ((ret !== undefined && ret !== 0) || (errcode !== undefined && errcode !== 0)) {
    throw new ILinkError(`iLink ${operation} failed ret=${ret ?? "?"} errcode=${errcode ?? "?"} errmsg=${response.errmsg || "unknown error"}`, {
      ret,
      errcode,
    });
  }
}

export async function getUpdates(params: {
  baseUrl: string;
  token: string;
  cursor: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<GetUpdatesResponse> {
  try {
    const response = await requestJson<GetUpdatesResponse>({
      baseUrl: params.baseUrl,
      endpoint: "ilink/bot/getupdates",
      token: params.token,
      body: { get_updates_buf: params.cursor },
      timeoutMs: params.timeoutMs,
      signal: params.signal,
    });
    assertSuccess(response, "getupdates");
    return response;
  } catch (error) {
    if (error instanceof ILinkError && error.kind === "timeout") {
      return { ret: 0, msgs: [], get_updates_buf: params.cursor };
    }
    throw error;
  }
}

function stripMarkdown(text: string): string {
  return text
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*{3}(.+?)\*{3}/g, "$1")
    .replace(/\*{2}(.+?)\*{2}/g, "$1")
    .replace(/\*(.+?)\*/g, "$1")
    .replace(/_{3}(.+?)_{3}/g, "$1")
    .replace(/_{2}(.+?)_{2}/g, "$1")
    .replace(/_(.+?)_/g, "$1")
    .replace(/`{3,}[\s\S]*?`{3,}/g, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s*[-*+]\s+/gm, "- ")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]+\)/g, "")
    .replace(/^\s*>\s+/gm, "")
    .replace(/^---$/gm, "")
    .trim();
}

export async function sendMessage(params: {
  baseUrl: string;
  token: string;
  to: string;
  text: string;
  contextToken?: string;
  clientId: string;
  signal?: AbortSignal;
}): Promise<SendMessageResponse> {
  const body = {
    msg: {
      from_user_id: "",
      to_user_id: params.to,
      client_id: params.clientId,
      message_type: 2,
      message_state: 2,
      ...(params.contextToken ? { context_token: params.contextToken } : {}),
      item_list: [{ type: 1, text_item: { text: params.text } }],
    },
  };
  const response = await requestJson<SendMessageResponse>({
    baseUrl: params.baseUrl,
    endpoint: "ilink/bot/sendmessage",
    token: params.token,
    body,
    signal: params.signal,
  });
  if (response.errcode === 400 && /invalid msg type|format|markdown/i.test(response.errmsg || "")) {
    if (params.text !== stripMarkdown(params.text)) {
      return sendMessage({ ...params, text: stripMarkdown(params.text) });
    }
  }
  assertSuccess(response, "sendmessage");
  return response;
}

export async function getConfig(params: {
  baseUrl: string;
  token: string;
  userId: string;
  contextToken?: string;
  signal?: AbortSignal;
}): Promise<{ ret?: number; typing_ticket?: string }> {
  const response = await requestJson<{ ret?: number; typing_ticket?: string }>({
    baseUrl: params.baseUrl,
    endpoint: "ilink/bot/getconfig",
    token: params.token,
    body: { ilink_user_id: params.userId, ...(params.contextToken ? { context_token: params.contextToken } : {}) },
    timeoutMs: 10_000,
    signal: params.signal,
  });
  assertSuccess(response, "getconfig");
  return response;
}

export async function sendTyping(params: {
  baseUrl: string;
  token: string;
  userId: string;
  typingTicket: string;
  status: 1 | 2;
  signal?: AbortSignal;
}): Promise<void> {
  await requestJson({
    baseUrl: params.baseUrl,
    endpoint: "ilink/bot/sendtyping",
    token: params.token,
    body: { ilink_user_id: params.userId, typing_ticket: params.typingTicket, status: params.status },
    timeoutMs: 10_000,
    signal: params.signal,
  });
}

export async function notifyStart(params: { baseUrl: string; token: string; signal?: AbortSignal }): Promise<void> {
  const response = await requestJson<{ ret?: number; errcode?: number; errmsg?: string }>({
    baseUrl: params.baseUrl,
    endpoint: "ilink/bot/msg/notifystart",
    token: params.token,
    body: {},
    timeoutMs: 10_000,
    signal: params.signal,
  });
  assertSuccess(response, "notifystart");
}

export async function notifyStop(params: { baseUrl: string; token: string; signal?: AbortSignal }): Promise<void> {
  const response = await requestJson<{ ret?: number; errcode?: number; errmsg?: string }>({
    baseUrl: params.baseUrl,
    endpoint: "ilink/bot/msg/notifystop",
    token: params.token,
    body: {},
    timeoutMs: 10_000,
    signal: params.signal,
  });
  assertSuccess(response, "notifystop");
}

export type { ILinkMessage };
