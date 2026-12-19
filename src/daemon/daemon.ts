import { releaseSessionLease } from "pi-bridge-core";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { getPaths, loadConfig, type Paths } from "../config.js";
import { loadAccount } from "../ilink/account.js";
import {
  getConfig,
  getUpdates,
  ILinkError,
  explainILinkError,
  isRateLimit,
  isSessionNotReady,
  isStaleToken,
  notifyStart,
  notifyStop,
  sendMessage,
  sendTyping,
} from "../ilink/client.js";
import { PiSessionManager } from "../pi/session-manager.js";
import type { PromptImage } from "../pi/rpc-client.js";
import { downloadFile, downloadImages, videoMetadata } from "../ilink/media.js";
import { transcribeVoice } from "../ilink/voice.js";
import { downloadVideoFrames } from "../ilink/video.js";
import { extractFileContent } from "../ilink/file.js";
import { Store } from "../store/database.js";
import type { ILinkMessage, InboundRecord, IpcCommand, SessionMapping, WechatAccount, WechatConfig } from "../types.js";
import { appendLog, chunkText, extractText, newId, nowMs, sleep } from "../util.js";
import { IpcServer } from "./ipc.js";
import { handleRemoteCommand, newOutboxId, remoteCommandName } from "./commands.js";
import { isAuthorizedPeer } from "./auth.js";
import { InboundMergeQueue } from "./merge.js";
import { releaseAllQqSessions } from "./qq-handoff.js";
import { refMessageKey, renderRefMessage } from "./ref.js";

interface InboundItem {
  record: InboundRecord;
  message: ILinkMessage;
  peerId: string;
  text: string;
  refText: string;
  hasImages: boolean;
  hasVoice: boolean;
  hasFile: boolean;
  hasVideo: boolean;
  isCommand: boolean;
}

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
  private readonly queuedNoticePeers = new Set<string>();
  private readonly stoppedPeers = new Set<string>();
  private readonly metrics = {
    messagesProcessed: 0,
    messagesFailed: 0,
    totalProcessingMs: 0,
    windowStart: Date.now(),
    windowMessages: 0,
  };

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
        if (raw === process.pid) {
          throw new Error(`WeChat daemon is already running (pid ${raw})`);
        }
        try {
          process.kill(raw, 0);
        } catch {
          unlinkSync(this.paths.pidFile);
          this.log("info", "stale pid removed", { pid: raw });
          writeFileSync(this.paths.pidFile, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
          return;
        }
        if (!this.isLikelyWechatDaemon(raw)) {
          this.log("warn", "pid belongs to another process; removing stale marker", { pid: raw });
          unlinkSync(this.paths.pidFile);
          writeFileSync(this.paths.pidFile, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
          return;
        }
        throw new Error(`WeChat daemon is already running (pid ${raw})`);
      }
      unlinkSync(this.paths.pidFile);
    }
    writeFileSync(this.paths.pidFile, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
  }

  private isLikelyWechatDaemon(pid: number): boolean {
    try {
      if (process.platform === "linux" && existsSync(`/proc/${pid}/cmdline`)) {
        const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
        return cmdline.includes("pi-wechat-link") || cmdline.includes("wechatctl");
      }
      const result = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
      if (result.status !== 0 || !result.stdout) return false;
      const command = result.stdout.trim();
      return command.includes("pi-wechat-link") || command.includes("wechatctl");
    } catch {
      return true;
    }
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
    const recovered = this.store.recoverSendingOutbox();
    if (recovered > 0) this.log("warn", "recovered sending outbox after abnormal shutdown", { recovered });
    const cleaned = this.store.cleanupInterruptedInbound();
    if (cleaned > 0) this.log("info", "cleaned interrupted inbound after abnormal shutdown", { cleaned });
    this.timers.push(setInterval(() => void this.processPending(), 1_000));
    this.timers.push(setInterval(() => void this.processOutbox(), 1_000));
    this.timers.push(setInterval(() => this.sessions?.recoverCrashedTuiLeases(), 5_000));
    this.timers.push(setInterval(() => this.reclaimIdleSessions(), 60_000));
    this.timers.push(setInterval(() => this.cleanupStaleInbound(), 60 * 60 * 1_000));
    this.timers.push(setInterval(() => this.cleanupOutbox(), 6 * 60 * 60 * 1_000));
    if (this.account) void this.gatewayLoop();
    this.log("info", "daemon started", { pid: process.pid, configured: Boolean(this.account) });
  }

  private recordSuccess(durationMs: number, messageCount: number): void {
    this.metrics.messagesProcessed += messageCount;
    this.metrics.totalProcessingMs += durationMs;
    this.metrics.windowMessages += messageCount;
  }

  private recordFailure(messageCount: number): void {
    this.metrics.messagesFailed += messageCount;
  }

  private reclaimIdleSessions(): void {
    try {
      const result = this.sessions?.reclaimIdleSessions();
      if (result && result.reclaimed > 0) {
        this.log("info", "idle sessions reclaimed", result);
      }
    } catch (error) {
      this.log("warn", "idle session reclaim failed", { error: String(error) });
    }
  }

  private cleanupStaleInbound(): void {
    try {
      const cleaned = this.store.cleanupInterruptedInbound();
      if (cleaned > 0) this.log("info", "cleaned stale interrupted inbound", { cleaned });
    } catch (error) {
      this.log("warn", "cleanup stale inbound failed", { error: String(error) });
    }
  }

  private cleanupOutbox(): void {
    try {
      const result = this.store.cleanupOutbox();
      if (result.deletedSent > 0 || result.deletedFailed > 0) {
        this.log("info", "outbox cleaned up", result);
      }
    } catch (error) {
      this.log("warn", "outbox cleanup failed", { error: String(error) });
    }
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
          const accepted = this.store.acceptMessages(account.accountId, response.msgs || [], response.get_updates_buf);
          void this.handleUrgentStops(accepted);
          if (this.processing) {
            for (const peerId of new Set(accepted.map((item) => item.peerId))) {
              if (this.queuedNoticePeers.has(peerId)) continue;
              this.queuedNoticePeers.add(peerId);
              this.enqueueReply(peerId, "已收到你的新消息，当前任务完成后会继续处理。");
            }
          }
          void this.processPending();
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

  private async handleUrgentStops(records: InboundRecord[]): Promise<void> {
    for (const record of records) {
      let message: ILinkMessage;
      try {
        message = JSON.parse(record.payload) as ILinkMessage;
      } catch {
        continue;
      }
      const peerId = String(message.from_user_id || "").trim();
      if (!peerId || extractText(message.item_list).trim().toLowerCase() !== "/stop") continue;
      this.store.markDone(record.id);
      if (!this.isAuthorized(peerId)) continue;
      if (this.processing) this.stoppedPeers.add(peerId);
      try {
        await this.sessions!.stopCurrent(peerId);
        this.enqueueReply(peerId, "已停止当前生成。");
      } catch (error) {
        this.log("warn", "stop command failed", { error: String(error) });
        if (!this.abortController.signal.aborted) this.enqueueReply(peerId, "停止失败，请稍后重试。");
      }
    }
  }

  private async processPending(): Promise<void> {
    if (this.processing || this.controlRunning || this.handoffInProgress || !this.account || this.abortController.signal.aborted) return;
    this.processing = true;
    const queue = new InboundMergeQueue<InboundItem>({
      imageWaitMs: this.config.mergeImageWaitMs,
      textWaitMs: this.config.mergeTextWaitMs,
      maxBatchMs: this.config.mergeMaxBatchMs,
    });
    const claimed = new Set<number>();
    let stop = false;
    try {
      while (!stop && !this.abortController.signal.aborted && !this.handoffInProgress) {
        this.ingestPending(claimed, queue);
        queue.finalizeDue(nowMs());
        const batch = queue.nextReady();
        if (batch) {
          stop = batch.kind === "command"
            ? await this.executeCommandBatch(batch.items)
            : await this.executeMergedBatch(batch.items);
          continue;
        }
        const deadline = queue.nextDeadline();
        if (deadline === undefined) break;
        const waitMs = Math.min(50, Math.max(0, deadline - nowMs()));
        if (waitMs > 0) await sleep(waitMs, this.abortController.signal).catch(() => undefined);
      }
    } catch (error) {
      this.log("error", "process pending failed", { error: String(error) });
    } finally {
      this.processing = false;
      this.queuedNoticePeers.clear();
    }
  }

  private ingestPending(claimed: Set<number>, queue: InboundMergeQueue<InboundItem>): void {
    for (const record of this.store.listPending()) {
      if (claimed.has(record.id)) continue;
      let message: ILinkMessage;
      try {
        message = JSON.parse(record.payload) as ILinkMessage;
      } catch (error) {
        this.log("error", "invalid inbound payload", { id: record.id, error: String(error) });
        this.store.markDone(record.id);
        continue;
      }
      const item = this.describeInbound(record, message);
      if (!item) continue;
      claimed.add(record.id);
      const kind = item.isCommand ? "command" : item.hasImages ? "image" : "text";
      const opened = queue.push({ peerId: item.peerId, at: record.createdAt, kind, item });
      const noticeKey = `merge-image-notice:${record.id}`;
      if (opened && item.hasImages && !item.text && !this.store.getMeta(noticeKey)) {
        this.enqueueReply(item.peerId, "图片已收到，可继续发送图片或补充文字；等待结束后会自动发送给 Pi。");
        this.store.setMeta(noticeKey, "1");
      }
    }
  }

  private describeInbound(record: InboundRecord, message: ILinkMessage): InboundItem | undefined {
    const account = this.account;
    if (!account) return undefined;
    const peerId = String(message.from_user_id || "").trim();
    if (!peerId) {
      this.log("warn", "ignored inbound message without sender", { id: record.id });
      this.store.markDone(record.id);
      return undefined;
    }
    if (!this.isAuthorized(peerId)) {
      this.log("info", "dropped unauthorized inbound message", { peerId });
      this.store.markDone(record.id);
      return undefined;
    }
    if (message.context_token) this.store.setContextToken(account.accountId, peerId, message.context_token);
    const items = message.item_list || [];
    const refTexts: string[] = [];
    for (const item of items) {
      const ref = item.ref_msg;
      if (!ref) continue;
      const key = refMessageKey(ref);
      if (ref.message_item) {
        refTexts.push(renderRefMessage(ref));
        if (key) this.store.cacheRefMessage(account.accountId, peerId, key, ref);
      } else if (key) {
        const cached = this.store.getRefMessage(account.accountId, peerId, key);
        if (cached) refTexts.push(renderRefMessage(cached));
      } else {
        refTexts.push(renderRefMessage(ref));
      }
    }
    const refText = refTexts.filter(Boolean).length ? `[引用消息]\n${refTexts.filter(Boolean).join("\n")}` : "";
    const hasImages = items.some((item) => item.type === 2 && item.image_item);
    const hasVoice = items.some((item) => item.type === 3 && item.voice_item);
    const hasFile = items.some((item) => item.type === 4 && item.file_item) || items.some((item) => item.type === 5 && item.file_item);
    const hasVideo = items.some((item) => item.type === 5 && item.video_item);
    const text = extractText(items).trim();
    if (!text && !refText && !hasImages && !hasVoice && !hasFile && !hasVideo) {
      this.log("info", "ignored unsupported non-text inbound message", {
        peerId,
        items: items.map((item) => {
          const video = item.video_item as { media?: Record<string, unknown>; thumb_media?: Record<string, unknown> } | undefined;
          return {
            type: item.type,
            fields: Object.keys(item),
            videoFields: video ? Object.keys(video) : undefined,
            mediaFields: video?.media && typeof video.media === "object" ? Object.keys(video.media) : undefined,
            thumbMediaFields: video?.thumb_media && typeof video.thumb_media === "object" ? Object.keys(video.thumb_media) : undefined,
          };
        }),
      });
      this.store.markDone(record.id);
      return undefined;
    }
    return { record, message, peerId, text, refText, hasImages, hasVoice, hasFile, hasVideo, isCommand: !hasImages && !hasVoice && !hasFile && !hasVideo && text.startsWith("/") };
  }

  private async executeCommandBatch(items: InboundItem[]): Promise<boolean> {
    const item = items[0];
    const account = this.account;
    if (!item || !account) return false;
    if (!this.store.markProcessing(item.record.id)) return false;
    try {
      const handled = await handleRemoteCommand(item.text, {
        account,
        config: this.config,
        store: this.store,
        sessions: this.sessions!,
        paths: this.paths,
        reply: (target, reply) => this.enqueueReply(target, reply),
        status: () => this.statusSnapshot(),
        restart: () => setTimeout(() => void this.stop(), 100),
      }, item.peerId);
      if (handled) {
        this.store.markDone(item.record.id);
        return false;
      }
      const commandName = remoteCommandName(item.text);
      const commands = await this.sessions!.commands(item.peerId);
      if (!commands.some((command) => command.name === commandName)) {
        this.enqueueReply(item.peerId, "未知命令。发送 /commands 查看支持的命令，或 /prompts 查看 Pi 模板。");
        this.store.markDone(item.record.id);
        return false;
      }
    } catch (error) {
      return this.handleExecutionError(error, [item]);
    }
    return this.executePrompt([item], item.text, []);
  }

  private async executeMergedBatch(items: InboundItem[]): Promise<boolean> {
    const account = this.account;
    if (!account) return false;
    const active = items.filter((item) => this.store.markProcessing(item.record.id));
    const first = active[0];
    if (!first) return false;
    const peerId = first.peerId;
    const usable: InboundItem[] = [];
    const images: PromptImage[] = [];
    const voiceNotes: string[] = [];
    const fileNotes: string[] = [];
    const videoNotes: string[] = [];
    for (const item of active) {
      if (item.hasVideo) {
        try {
          const videoItem = item.message.item_list?.find((entry) => entry.type === 5 && entry.video_item);
          if (!videoItem) throw new Error("Video item is missing");
          const frames = await downloadVideoFrames(videoItem, this.config.cdnBaseUrl, this.abortController.signal);
          const meta = videoMetadata(videoItem);
          const details = [
            meta?.size != null ? `${(meta.size / 1024 / 1024).toFixed(1)}MB` : undefined,
            meta?.duration != null ? `${meta.duration}秒` : undefined,
            meta?.width != null && meta?.height != null ? `${meta.width}x${meta.height}` : undefined,
          ].filter(Boolean).join(", ");
          videoNotes.push(`[视频${details ? `: ${details}` : ""}]`);
          images.push(...frames.slice(0, Math.max(0, 4 - images.length)));
          usable.push(item);
        } catch (error) {
          const videoItem = item.message.item_list?.find((entry) => entry.type === 5 && entry.video_item);
          this.log("warn", "inbound video thumbnail could not be prepared", {
            peerId,
            error: error instanceof Error ? error.message : String(error),
            videoCompleted: videoItem?.is_completed,
            videoSize: videoItem?.video_item?.video_size,
            thumbSize: videoItem?.video_item?.thumb_size,
            hasFullUrl: Boolean(videoItem?.video_item?.thumb_media?.full_url),
            hasEncryptQueryParam: Boolean(videoItem?.video_item?.thumb_media?.encrypt_query_param),
          });
          if (!this.abortController.signal.aborted) this.enqueueReply(peerId, /ffmpeg/i.test(error instanceof Error ? error.message : "")
            ? "视频处理组件 ffmpeg 不可用，请联系管理员。"
            : "视频暂时无法读取，请尝试重新发送。");
          this.store.markDone(item.record.id);
        }
        continue;
      }
      if (item.hasVoice) {
        try {
          const note = item.text || await transcribeVoice(item.message, this.config.cdnBaseUrl, this.abortController.signal);
          voiceNotes.push(note);
          usable.push(item);
        } catch (error) {
          this.log("warn", "inbound voice could not be prepared", { peerId, error: error instanceof Error ? error.message : String(error) });
          if (!this.abortController.signal.aborted) this.enqueueReply(peerId, "语音暂时无法转写，请尝试重新发送或改为文字。");
          this.store.markDone(item.record.id);
        }
        continue;
      }
      if (item.hasFile) {
        try {
          const file = await downloadFile(item.message, this.config.cdnBaseUrl, this.abortController.signal);
          const content = await extractFileContent(file.name, file.data);
          fileNotes.push(`[文件: ${file.name} ${file.data.length} 字节${content ? `\n<attachment_text>\n${content}\n</attachment_text>` : "；内容暂不支持解析"}]`);
          usable.push(item);
        } catch (error) {
          this.log("warn", "inbound file could not be prepared", { peerId, error: error instanceof Error ? error.message : String(error) });
          if (!this.abortController.signal.aborted) this.enqueueReply(peerId, "文件暂时无法读取，请尝试重新发送。");
          this.store.markDone(item.record.id);
        }
        continue;
      }
      if (!item.hasImages) {
        usable.push(item);
        continue;
      }
      try {
        const downloaded = await downloadImages(item.message.item_list, this.config.cdnBaseUrl, this.abortController.signal);
        images.push(...downloaded);
        usable.push(item);
      } catch (error) {
        this.log("warn", "inbound image could not be prepared", { peerId, error: error instanceof Error ? error.message : String(error) });
        if (!this.abortController.signal.aborted) this.enqueueReply(peerId, "图片暂时无法读取，请尝试重新发送。");
        this.store.markDone(item.record.id);
      }
    }
    if (!usable.length) return false;
    const promptText = [voiceNotes.join("\n"), fileNotes.join("\n"), videoNotes.join("\n"), usable.map((item) => [item.refText, item.text].filter(Boolean).join("\n")).filter(Boolean).join("\n")].filter(Boolean).join("\n") || "请描述这张图片。";
    return this.executePrompt(usable, promptText, images);
  }

  private async executePrompt(items: InboundItem[], promptText: string, promptImages: PromptImage[]): Promise<boolean> {
    const account = this.account;
    const peerId = items[0]?.peerId;
    if (!account || !peerId) return false;
    const startedAt = Date.now();
    let typingTicket: string | undefined;
    let progressTimer: NodeJS.Timeout | undefined;
    let warningTimer: NodeJS.Timeout | undefined;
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

    progressTimer = setTimeout(() => {
      if (!this.abortController.signal.aborted) this.enqueueReply(peerId, "任务仍在处理中，完成后会自动回复。");
    }, this.config.promptProgressAfterMs);
    const warningAfterMs = Math.max(0, this.config.promptTimeoutMs - this.config.promptTimeoutWarningMs);
    if (warningAfterMs > 0) {
      warningTimer = setTimeout(() => {
        if (!this.abortController.signal.aborted) this.enqueueReply(peerId, `任务即将达到 ${Math.ceil(this.config.promptTimeoutMs / 60_000)} 分钟上限；届时会停止，可现在发送 /stop 取消。`);
      }, warningAfterMs);
    }

    try {
      const reply = await this.sessions!.run(peerId, promptText, promptImages.length ? promptImages : undefined);
      const chunks = chunkText(reply.trim() || "（Pi 未返回文本回复）");
      for (const chunk of chunks) this.store.enqueueOutbox(account.accountId, peerId, newId("wechat"), chunk);
      for (const item of items) this.store.markDone(item.record.id);
      this.recordSuccess(Date.now() - startedAt, items.length);
      return false;
    } catch (error) {
      this.recordFailure(items.length);
      return this.handleExecutionError(error, items);
    } finally {
      if (progressTimer) clearTimeout(progressTimer);
      if (warningTimer) clearTimeout(warningTimer);
      if (typingTicket) {
        await sendTyping({ baseUrl: account.baseUrl, token: account.token, userId: peerId, typingTicket, status: 2, signal: this.abortController.signal }).catch((error) => {
          this.log("debug", "typing stop failed", { error: String(error) });
        });
      }
    }
  }

  private handleExecutionError(error: unknown, items: InboundItem[]): boolean {
    if (error instanceof Error && /owned by a TUI|leased by|lease guard/.test(error.message)) {
      for (const item of items) this.store.markPending(item.record.id);
      return true;
    }
    const peerId = items[0]?.peerId;
    if (peerId && this.stoppedPeers.delete(peerId)) {
      for (const item of items) this.store.markDone(item.record.id);
      return false;
    }
    this.log("error", "inbound processing failed", { ids: items.map((item) => item.record.id), error: String(error) });
    if (peerId && this.isAuthorized(peerId) && !this.abortController.signal.aborted) {
      this.enqueueReply(peerId, error instanceof Error && error.message === "Current model does not support image input"
        ? "当前模型不支持图片识别，请用 /model 切换到支持图片的模型后重发。"
        : error instanceof Error && /prompt timed out after/.test(error.message)
          ? `任务已达到 ${Math.ceil(this.config.promptTimeoutMs / 60_000)} 分钟上限并已停止，请重新发送。`
          : error instanceof ILinkError ? explainILinkError(error) : "这条消息暂时处理失败，请稍后重试。");
    }
    for (const item of items) this.store.markDone(item.record.id);
    return false;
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
    const now = Date.now();
    const windowMs = now - this.metrics.windowStart;
    const windowRate = windowMs > 0 ? (this.metrics.windowMessages / windowMs) * 60_000 : 0;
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
      metrics: {
        messagesProcessed: this.metrics.messagesProcessed,
        messagesFailed: this.metrics.messagesFailed,
        avgProcessingMs: this.metrics.messagesProcessed > 0 ? Math.round(this.metrics.totalProcessingMs / this.metrics.messagesProcessed) : 0,
        messagesPerMinute: Math.round(windowRate),
      },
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
      const mapping = await this.sessions.releaseForTui(peerId, pid);
      if (!this.store.tryAcquireLease(`session:${this.account.accountId}:${peerId}`, `tui:${pid}`, pid)) {
        releaseSessionLease(mapping.sessionPath, `tui:${pid}`);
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
      return await this.sessions.attachAfterTui(mapping.peerId, pid);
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
