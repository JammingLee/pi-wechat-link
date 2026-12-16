import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { getPaths, loadConfig, type Paths } from "../config.js";
import { loadAccount } from "../ilink/account.js";
import {
  getConfig,
  getUpdates,
  ILinkError,
  isRateLimit,
  isSessionNotReady,
  isStaleToken,
  notifyStart,
  notifyStop,
  sendMessage,
  sendTyping,
} from "../ilink/client.js";
import { PiSessionManager } from "../pi/session-manager.js";
import { Store } from "../store/database.js";
import type { ILinkMessage, IpcCommand, SessionMapping, WechatAccount, WechatConfig } from "../types.js";
import { appendLog, chunkText, extractText, newId, nowMs, sleep } from "../util.js";
import { IpcServer } from "./ipc.js";
import { handleRemoteCommand, newOutboxId, remoteCommandName } from "./commands.js";
import { isAuthorizedPeer } from "./auth.js";
import { releaseAllQqSessions } from "./qq-handoff.js";

export class WechatDaemon {
  private readonly paths: Paths = getPaths();
  private config: WechatConfig = loadConfig(this.paths.configFile);
  private account?: WechatAccount;
  private readonly store: Store;
  private sessions?: PiSessionManager;
  private ipc?: IpcServer;
  private readonly abortController = new AbortController();
  private readonly timers: NodeJS.Timeout[] = [];
  private connected = false;
  private pausedUntil = 0;
  private lastError = "";
  private processing = false;
  private sending = false;
  private controlRunning = false;
  private handoffInProgress = false;
  private startupNotificationQueued = false;

  constructor() {
    this.acquireSingleton();
    try {
      this.store = new Store(this.paths.databaseFile);
      this.loadConfiguration();
    } catch (error) {
      this.releaseSingleton();
      throw error;
    }
  }

  private acquireSingleton(): void {
    if (existsSync(this.paths.pidFile)) {
      const raw = Number(readFileSync(this.paths.pidFile, "utf8").trim());
      if (Number.isInteger(raw) && raw > 0) {
        try {
          process.kill(raw, 0);
          throw new Error(`WeChat daemon is already running (pid ${raw})`);
        } catch (error) {
          if (error instanceof Error && error.message.startsWith("WeChat daemon is already running")) throw error;
        }
      }
      unlinkSync(this.paths.pidFile);
    }
    writeFileSync(this.paths.pidFile, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
  }

  private releaseSingleton(): void {
    try {
      if (Number(readFileSync(this.paths.pidFile, "utf8").trim()) === process.pid) unlinkSync(this.paths.pidFile);
    } catch {
      // Already removed.
    }
  }

  private loadConfiguration(): void {
    this.config = loadConfig(this.paths.configFile);
    this.account = loadAccount(this.paths.accountFile);
    if (this.account) {
      this.config.accountId = this.account.accountId;
      this.config.baseUrl = this.account.baseUrl || this.config.baseUrl;
      this.sessions = new PiSessionManager(this.store, this.config, this.account.accountId, this.paths.workspace);
    } else {
      this.sessions = undefined;
    }
  }

  private async reload(): Promise<void> {
    this.handoffInProgress = true;
    try {
      await this.waitForProcessing();
      const previous = this.sessions;
      this.sessions = undefined;
      if (previous) await previous.stop();
      releaseAllQqSessions();
      this.startupNotificationQueued = false;
      this.loadConfiguration();
    } finally {
      this.handoffInProgress = false;
    }
  }

  async start(): Promise<void> {
    this.ipc = new IpcServer(this.paths.socketFile, (command) => this.handleIpc(command));
    await this.ipc.start();
    this.timers.push(setInterval(() => void this.processPending(), 1_000));
    this.timers.push(setInterval(() => void this.processOutbox(), 1_000));
    this.timers.push(setInterval(() => this.sessions?.recoverCrashedTuiLeases(), 5_000));
    if (this.account) void this.gatewayLoop();
    this.log("info", "daemon started", { pid: process.pid, configured: Boolean(this.account) });
  }

  private log(level: string, message: string, fields?: Record<string, unknown>): void {
    appendLog(this.paths.logFile, level, message, fields);
  }

  private async gatewayLoop(): Promise<void> {
    while (!this.abortController.signal.aborted) {
      const account = this.account;
      if (!account) {
        await sleep(5_000, this.abortController.signal).catch(() => undefined);
        continue;
      }
      if (this.pausedUntil > Date.now()) {
        await sleep(Math.min(this.pausedUntil - Date.now(), 60_000), this.abortController.signal).catch(() => undefined);
        continue;
      }
      try {
        await notifyStart({ baseUrl: account.baseUrl, token: account.token, signal: this.abortController.signal });
      } catch (error) {
        this.log("warn", "notifystart failed", { error: String(error) });
      }
      let failures = 0;
      while (!this.abortController.signal.aborted && this.account === account) {
        const cursor = this.store.getMeta(`cursor:${account.accountId}`) || "";
        try {
          const response = await getUpdates({
            baseUrl: account.baseUrl,
            token: account.token,
            cursor,
            timeoutMs: this.config.longPollTimeoutMs,
            signal: this.abortController.signal,
          });
          failures = 0;
          this.connected = true;
          this.lastError = "";
          this.store.acceptMessages(account.accountId, response.msgs || [], response.get_updates_buf);
          this.queueStartupNotification(account);
        } catch (error) {
          this.connected = false;
          this.lastError = error instanceof Error ? error.message : String(error);
          if (isStaleToken(error)) {
            this.pausedUntil = Date.now() + 60 * 60_000;
            this.log("error", "iLink token stale; pausing for one hour", { error: this.lastError });
            break;
          }
          failures++;
          const delay = failures >= 3 ? 30_000 : 2_000 * failures;
          this.log("warn", "getupdates failed", { error: this.lastError, failures, delay });
          await sleep(delay, this.abortController.signal).catch(() => undefined);
        }
      }
    }
  }

  private async processPending(): Promise<void> {
    if (this.processing || this.controlRunning || this.handoffInProgress || !this.account || this.abortController.signal.aborted) return;
    this.processing = true;
    try {
      while (!this.abortController.signal.aborted && !this.handoffInProgress) {
        const record = this.store.nextPending();
        if (!record) break;
        if (!this.store.markProcessing(record.id)) continue;
        try {
          await this.processInbound(record.id, JSON.parse(record.payload) as ILinkMessage);
        } catch (error) {
          if (error instanceof Error && error.message.includes("owned by a TUI")) {
            this.store.markPending(record.id);
            break;
          }
          this.log("error", "inbound processing failed", { id: record.id, error: String(error) });
          this.store.markDone(record.id);
        }
      }
    } finally {
      this.processing = false;
    }
  }

  private async processInbound(id: number, message: ILinkMessage): Promise<void> {
    const account = this.account;
    if (!account) throw new Error("WeChat account is not configured");
    const peerId = String(message.from_user_id || "").trim();
    if (!peerId) throw new Error("Inbound message has no sender");
    if (!this.isAuthorized(peerId)) {
      this.log("info", "dropped unauthorized inbound message", { peerId });
      this.store.markDone(id);
      return;
    }
    if (message.context_token) this.store.setContextToken(account.accountId, peerId, message.context_token);
    const text = extractText(message.item_list).trim();
    if (!text) {
      this.log("info", "ignored non-text inbound message in text-only milestone", { peerId });
      this.store.markDone(id);
      return;
    }

    if (text.startsWith("/")) {
      const handled = await handleRemoteCommand(text, {
        account,
        config: this.config,
        store: this.store,
        sessions: this.sessions!,
        paths: this.paths,
        reply: (target, reply) => this.enqueueReply(target, reply),
        status: () => this.statusSnapshot(),
        restart: () => setTimeout(() => void this.stop(), 100),
      }, peerId);
      if (handled) {
        this.store.markDone(id);
        return;
      }
      const commandName = remoteCommandName(text);
      const commands = await this.sessions!.commands(peerId);
      if (!commands.some((item) => item.name === commandName)) {
        this.enqueueReply(peerId, "未知命令。发送 /commands 查看支持的命令，或 /prompts 查看 Pi 模板。");
        this.store.markDone(id);
        return;
      }
    }

    let typingTicket: string | undefined;
    try {
      const config = await getConfig({
        baseUrl: account.baseUrl,
        token: account.token,
        userId: peerId,
        contextToken: this.store.getContextToken(account.accountId, peerId),
        signal: this.abortController.signal,
      });
      typingTicket = config.typing_ticket;
      if (typingTicket) await sendTyping({ baseUrl: account.baseUrl, token: account.token, userId: peerId, typingTicket, status: 1, signal: this.abortController.signal });
    } catch (error) {
      this.log("debug", "typing start failed", { error: String(error) });
    }

    try {
      const reply = await this.sessions!.run(peerId, text);
      const chunks = chunkText(reply.trim() || "（Pi 未返回文本回复）");
      for (const chunk of chunks) this.store.enqueueOutbox(account.accountId, peerId, newId("wechat"), chunk);
      this.store.markDone(id);
    } finally {
      if (typingTicket) {
        await sendTyping({ baseUrl: account.baseUrl, token: account.token, userId: peerId, typingTicket, status: 2, signal: this.abortController.signal }).catch((error) => {
          this.log("debug", "typing stop failed", { error: String(error) });
        });
      }
    }
  }

  private queueStartupNotification(account: WechatAccount): void {
    if (this.startupNotificationQueued || !this.config.notifyOnStart) return;
    this.startupNotificationQueued = true;
    const peerId = account.userId || this.store.listSessions()[0]?.peerId;
    if (!peerId) return;
    if (!this.store.getContextToken(account.accountId, peerId)) {
      this.log("info", "startup notification skipped: no context token yet", { peerId });
      return;
    }
    this.store.enqueueOutbox(account.accountId, peerId, newId("wechat-start"), "✅ Pi 微信桥接已重新连接。");
    this.log("info", "startup notification queued", { peerId });
  }

  private isAuthorized(peerId: string): boolean {
    return isAuthorizedPeer(this.account, this.config, peerId);
  }

  private async processOutbox(): Promise<void> {
    if (this.sending || !this.account || this.abortController.signal.aborted) return;
    this.sending = true;
    try {
      while (!this.abortController.signal.aborted) {
        const record = this.store.nextOutbox();
        if (!record) break;
        this.store.markOutboxSending(record.id);
        try {
          await sendMessage({
            baseUrl: this.account.baseUrl,
            token: this.account.token,
            to: record.peerId,
            text: record.text,
            contextToken: this.store.getContextToken(record.accountId, record.peerId),
            clientId: record.clientId,
            signal: this.abortController.signal,
          });
          this.store.markOutboxSent(record.id);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (isStaleToken(error)) {
            this.pausedUntil = Date.now() + 60 * 60_000;
            this.store.rescheduleOutbox(record.id, record.attempts + 1, this.pausedUntil, message);
            this.log("error", "outbound token stale; paused for one hour", { error: message });
            break;
          }
          if (record.attempts + 1 >= this.config.maxSendRetries) {
            this.store.markOutboxFailed(record.id, message);
            this.log("error", "outbound message failed permanently", { id: record.id, error: message });
            continue;
          }
          const delay = isSessionNotReady(error) ? 60_000 : Math.min(60_000, 2_000 * 2 ** record.attempts);
          this.store.rescheduleOutbox(record.id, record.attempts + 1, Date.now() + delay, message);
          this.log("warn", "outbound send retry scheduled", { id: record.id, error: message, delay, rateLimit: isRateLimit(error) });
        }
      }
    } finally {
      this.sending = false;
    }
  }

  private resolvePeer(explicit?: string): string {
    if (explicit) return explicit;
    if (this.account?.userId) return this.account.userId;
    const first = this.store.listSessions()[0];
    if (first) return first.peerId;
    throw new Error("No WeChat peer is available; send a message to the bot first");
  }

  private async waitForProcessing(): Promise<void> {
    const deadline = Date.now() + 35_000;
    while ((this.processing || this.controlRunning) && Date.now() < deadline) await sleep(100);
    if (this.processing || this.controlRunning) throw new Error("Pi is still busy; cannot hand off the session yet");
  }

  private enqueueReply(peerId: string, text: string): void {
    for (const chunk of chunkText(text)) this.store.enqueueOutbox(this.account!.accountId, peerId, newOutboxId(), chunk);
  }

  private statusSnapshot(): unknown {
    return {
      daemonPid: process.pid,
      configured: Boolean(this.account),
      accountId: this.account?.accountId || "",
      ownerId: this.account?.userId || "",
      connected: this.connected,
      pausedUntil: this.pausedUntil || null,
      lastError: this.lastError || null,
      queue: this.store.status(),
      sessions: this.store.listSessions(),
    };
  }

  private async handleIpc(command: IpcCommand): Promise<unknown> {
    switch (command.type) {
      case "status":
        return this.statusSnapshot();
      case "send":
        return this.sendFromControl(command.text, command.peerId);
      case "resume":
        return this.resumeForTui(command.peerId, command.pid || process.pid);
      case "detach":
        return this.detachFromTui(command.peerId, command.sessionPath, command.pid || process.pid);
      case "lookup":
        return this.store.findSessionByPath(command.sessionPath) || null;
      case "reload":
        await this.reload();
        return { ok: true };
      case "shutdown":
        setTimeout(() => void this.stop(), 50);
        return { ok: true };
    }
  }

  private async sendFromControl(text: string, explicitPeer?: string): Promise<{ peerId: string; queued: number }> {
    if (this.controlRunning) throw new Error("Pi is busy handling another control request");
    this.controlRunning = true;
    try {
      const account = this.account;
      if (!account) throw new Error("WeChat account is not configured; run wechatctl login");
      const peerId = this.resolvePeer(explicitPeer);
      if (!this.isAuthorized(peerId)) throw new Error("Peer is not authorized");
      const reply = await this.sessions!.run(peerId, text);
      const chunks = chunkText(reply.trim() || "（Pi 未返回文本回复）");
      for (const chunk of chunks) this.store.enqueueOutbox(account.accountId, peerId, newId("wechat"), chunk);
      return { peerId, queued: chunks.length };
    } finally {
      this.controlRunning = false;
    }
  }

  private async resumeForTui(explicitPeer: string | undefined, pid: number): Promise<SessionMapping> {
    if (!this.sessions || !this.account) throw new Error("WeChat account is not configured");
    this.handoffInProgress = true;
    try {
      await this.waitForProcessing();
      const peerId = this.resolvePeer(explicitPeer);
      const mapping = await this.sessions.releaseForTui(peerId);
      if (!this.store.tryAcquireLease(`session:${this.account.accountId}:${peerId}`, `tui:${pid}`, pid)) {
        throw new Error(`Could not acquire TUI session lease for ${peerId}`);
      }
      return mapping;
    } finally {
      this.handoffInProgress = false;
    }
  }

  private async detachFromTui(explicitPeer: string | undefined, sessionPath: string | undefined, pid: number): Promise<SessionMapping> {
    if (!this.sessions || !this.account) throw new Error("WeChat account is not configured");
    this.handoffInProgress = true;
    try {
      await this.waitForProcessing();
      const peerId = this.resolvePeer(explicitPeer);
      const mapping = sessionPath ? this.store.findSessionByPath(sessionPath) : this.store.getSession(this.account.accountId, peerId);
      if (!mapping) throw new Error("WeChat session mapping not found");
      const resource = `session:${this.account.accountId}:${mapping.peerId}`;
      const lease = this.store.getLease(resource);
      if (lease && lease.owner !== `tui:${pid}`) throw new Error("TUI does not own this session lease");
      this.store.releaseLease(resource, `tui:${pid}`);
      return await this.sessions.attachAfterTui(mapping.peerId);
    } finally {
      this.handoffInProgress = false;
    }
  }

  private async waitForWorkers(): Promise<void> {
    const deadline = Date.now() + 15_000;
    while ((this.processing || this.sending || this.controlRunning) && Date.now() < deadline) await sleep(50);
    if (this.processing || this.sending || this.controlRunning) {
      this.log("warn", "shutdown timed out waiting for workers", { processing: this.processing, sending: this.sending, controlRunning: this.controlRunning });
    }
  }

  async stop(): Promise<void> {
    if (this.abortController.signal.aborted) return;
    this.abortController.abort();
    for (const timer of this.timers) clearInterval(timer);
    if (this.account) {
      await notifyStop({ baseUrl: this.account.baseUrl, token: this.account.token }).catch((error) => {
        this.log("warn", "notifystop failed", { error: String(error) });
      });
    }
    await this.ipc?.stop();
    await this.sessions?.stop();
    releaseAllQqSessions();
    await this.waitForWorkers();
    this.store.close();
    this.releaseSingleton();
    this.log("info", "daemon stopped");
  }
}
