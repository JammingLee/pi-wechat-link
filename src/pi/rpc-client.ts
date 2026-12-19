import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { JsonAgentSessionEvent, RpcSessionState } from "@earendil-works/pi-coding-agent";

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export interface RpcClientOptions {
  cliPath?: string;
  args?: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
}

export interface PromptResult {
  text: string;
  aborted: boolean;
  events: JsonAgentSessionEvent[];
}

export interface PromptImage {
  type: "image";
  data: string;
  mimeType: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class RpcClient {
  private child?: ChildProcessWithoutNullStreams;
  private buffer = "";
  private stderr = "";
  private nextId = 1;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly listeners = new Set<(event: JsonAgentSessionEvent) => void>();
  private readonly options: Required<Pick<RpcClientOptions, "cwd" | "requestTimeoutMs">> & RpcClientOptions;

  constructor(options: RpcClientOptions) {
    this.options = { requestTimeoutMs: 30_000, ...options };
  }

  async start(): Promise<void> {
    if (this.child) return;
    const env = { ...(this.options.env || process.env) };
    delete env.PI_FEISHU_DAEMON;
    delete env.PI_SESSION_FILE;
    delete env.PI_SESSION_ID;
    delete env.PI_SESSION_NAME;
    const child = spawn(this.options.cliPath || "pi", [...(this.options.args || []), "--mode", "rpc"], {
      cwd: this.options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr.on("data", (chunk: string) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-65_536);
    });
    child.on("exit", (code, signal) => {
      const error = new Error(`Pi RPC exited code=${code ?? "?"} signal=${signal ?? "?"}: ${this.stderr.slice(-1000)}`);
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(error);
      }
      this.pending.clear();
      this.child = undefined;
    });
    child.on("error", (error) => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(error);
      }
      this.pending.clear();
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    await this.getState();
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    while (true) {
      const index = this.buffer.indexOf("\n");
      if (index < 0) return;
      const line = this.buffer.slice(0, index).replace(/\r$/, "");
      this.buffer = this.buffer.slice(index + 1);
      if (!line.trim()) continue;
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      this.handleRecord(record);
    }
  }

  private handleRecord(record: unknown): void {
    if (!record || typeof record !== "object") return;
    const value = record as Record<string, unknown>;
    if (value.type === "response") {
      const id = typeof value.id === "string" ? value.id : "";
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (value.success === true) pending.resolve(value.data);
      else pending.reject(new Error(typeof value.error === "string" ? value.error : `Pi RPC command failed: ${JSON.stringify(value)}`));
      return;
    }
    for (const listener of this.listeners) listener(record as JsonAgentSessionEvent);
  }

  private request<T>(command: string, payload: Record<string, unknown> = {}): Promise<T> {
    if (!this.child) return Promise.reject(new Error("Pi RPC is not running"));
    const id = `wechat-${this.nextId++}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Pi RPC command ${command} timed out`));
      }, this.options.requestTimeoutMs);
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject, timer });
      this.child?.stdin.write(`${JSON.stringify({ id, type: command, ...payload })}\n`);
    });
  }

  onEvent(listener: (event: JsonAgentSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getState(): Promise<RpcSessionState> {
    return this.request<RpcSessionState>("get_state");
  }

  newSession(): Promise<{ cancelled: boolean }> {
    return this.request<{ cancelled: boolean }>("new_session");
  }

  switchSession(sessionPath: string): Promise<{ cancelled: boolean }> {
    return this.request<{ cancelled: boolean }>("switch_session", { sessionPath });
  }

  setSessionName(name: string): Promise<void> {
    return this.request<void>("set_session_name", { name });
  }

  getAvailableModels(): Promise<Array<{ provider: string; id: string; contextWindow: number; reasoning: boolean }>> {
    return this.request("get_available_models");
  }

  setModel(provider: string, modelId: string): Promise<{ provider: string; id: string }> {
    return this.request("set_model", { provider, modelId });
  }

  getAvailableThinkingLevels(): Promise<string[]> {
    return this.request("get_available_thinking_levels");
  }

  setThinkingLevel(level: string): Promise<void> {
    return this.request("set_thinking_level", { level });
  }

  getSessionStats(): Promise<{
    sessionFile?: string;
    sessionId: string;
    userMessages: number;
    assistantMessages: number;
    toolCalls: number;
    totalMessages: number;
    tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number };
    cost: number;
    contextUsage?: { tokens: number; contextWindow: number; percent: number };
  }> {
    return this.request("get_session_stats");
  }

  getCommands(): Promise<Array<{ name: string; description?: string; source: "extension" | "prompt" | "skill" }>> {
    return this.request("get_commands");
  }

  async prompt(message: string, images?: PromptImage[]): Promise<{ disposition: string }> {
    return this.request<{ disposition: string }>("prompt", { message, ...(images?.length ? { images } : {}) });
  }

  async getLastAssistantText(): Promise<string | null> {
    return this.request<string | null>("get_last_assistant_text");
  }

  async abort(): Promise<void> {
    await this.request<void>("abort");
  }

  async runPrompt(message: string, timeoutMs = 300_000, images?: PromptImage[]): Promise<PromptResult> {
    const events: JsonAgentSessionEvent[] = [];
    let finalText = "";
    let fallbackText = "";
    let settled = false;
    let aborted = false;
    let cancelWait: (() => void) | undefined;

    const completion = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        unsubscribe();
        void this.abort().finally(() => reject(new Error(`Pi prompt timed out after ${timeoutMs}ms`)));
      }, timeoutMs);
      const unsubscribe = this.onEvent((event) => {
        events.push(event);
        if (event.type === "message_end" && event.message.role === "assistant") {
          const text = assistantText(event.message);
          if (text) {
            fallbackText = text;
            if (event.message.stopReason !== "toolUse") finalText = text;
          }
        }
        if (event.type === "agent_settled") {
          settled = true;
          aborted = event.aborted;
          clearTimeout(timer);
          unsubscribe();
          resolve();
        }
      });
      cancelWait = () => {
        clearTimeout(timer);
        unsubscribe();
        resolve();
      };
    });

    let disposition: { disposition: string };
    try {
      disposition = await this.prompt(message, images);
    } catch (error) {
      cancelWait?.();
      throw error;
    }
    if (disposition.disposition === "handled") {
      cancelWait?.();
    } else {
      await completion;
    }
    if (!settled && !finalText) {
      const last = await this.getLastAssistantText();
      if (last) finalText = last;
    }
    return { text: finalText || fallbackText, aborted, events };
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    if (!child.stdin.destroyed && child.stdin.writable) child.stdin.end();
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const waitForExit = async (timeoutMs: number) => {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([exited, new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); })]);
      } finally { if (timer) clearTimeout(timer); }
    };
    await waitForExit(10_000);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await waitForExit(3_000);
    }
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
  }

  getStderr(): string {
    return this.stderr;
  }
}

function assistantText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((item): item is { type: string; text?: string } => Boolean(item) && typeof item === "object" && (item as { type?: string }).type === "text")
    .map((item) => item.text || "")
    .join("\n")
    .trim();
}

export function rpcErrorMessage(error: unknown): string {
  return errorMessage(error);
}
