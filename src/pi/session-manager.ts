import { getAgentDir, getPaths } from "../config.js";
import type { Store } from "../store/database.js";
import type { SessionMapping, WechatConfig } from "../types.js";
import { RpcClient } from "./rpc-client.js";
import type { PromptImage } from "./rpc-client.js";
import { acquireSessionLease, readSessionLease, releaseSessionLease, transferSessionLease } from "pi-bridge-core";

export class PiSessionManager {
  private rpc?: RpcClient;
  private currentPeer?: string;
  private currentSessionPath?: string;
  private readonly accountId: string;
  private readonly paths: ReturnType<typeof getPaths>;
  private readonly cwd: string;
  private readonly lastUsed = new Map<string, number>();

  constructor(
    private readonly store: Store,
    private readonly config: WechatConfig,
    accountId: string,
    cwd = getPaths().workspace,
  ) {
    this.accountId = accountId;
    this.paths = getPaths();
    this.cwd = cwd;
  }

  private leaseResource(peerId: string): string {
    return `session:${this.accountId}:${peerId}`;
  }

  private leaseOwner(): string {
    return "wechat:" + process.pid;
  }

  private acquirePathLease(sessionPath: string): void {
    if (!acquireSessionLease(sessionPath, this.leaseOwner())) {
      throw new Error("Pi session is already leased by another client");
    }
  }

  private async ensureRpc(): Promise<RpcClient> {
    if (this.rpc) return this.rpc;
    const rpc = new RpcClient({
      cliPath: process.env.PI_CLI_PATH || undefined,
      cwd: this.cwd,
      env: { ...process.env, PI_CODING_AGENT_DIR: getAgentDir() },
    });
    await rpc.start();
    this.rpc = rpc;
    return rpc;
  }

  async ensureSession(peerId: string): Promise<SessionMapping> {
    const resource = this.leaseResource(peerId);
    if (!this.store.tryAcquireLease(resource, `worker:${process.pid}`, process.pid)) {
      throw new Error(`Session is currently owned by a TUI: ${peerId}`);
    }
    let mapping = this.store.getSession(this.accountId, peerId);
    const previousPath = this.currentSessionPath;
    const rpc = await this.ensureRpc();
    if (!mapping) {
      const result = await rpc.newSession();
      if (result.cancelled) throw new Error("Pi cancelled session creation");
      const state = await rpc.getState();
      if (!state.sessionFile) throw new Error("Pi did not create a persistent session file");
      const title = this.config.sessionTitlePrefix + " · " + peerId;
      await rpc.setSessionName(title);
      mapping = { accountId: this.accountId, peerId, sessionPath: state.sessionFile, title, updatedAt: Date.now() };
      this.acquirePathLease(mapping.sessionPath);
      this.store.upsertSession(this.accountId, peerId, mapping.sessionPath, title);
    } else if (mapping.sessionPath !== this.currentSessionPath) {
      this.acquirePathLease(mapping.sessionPath);
      const result = await rpc.switchSession(mapping.sessionPath);
      if (result.cancelled) {
        releaseSessionLease(mapping.sessionPath, this.leaseOwner());
        throw new Error("Pi cancelled session switch");
      }
    }
    this.acquirePathLease(mapping.sessionPath);
    if (previousPath && previousPath !== mapping.sessionPath) releaseSessionLease(previousPath, this.leaseOwner());
    this.currentPeer = peerId;
    this.currentSessionPath = mapping.sessionPath;
    this.touchLastUsed(peerId);
    return mapping;
  }

  async run(peerId: string, text: string, images?: PromptImage[]): Promise<string> {
    const mapping = await this.ensureSession(peerId);
    if (mapping.sessionPath !== this.currentSessionPath) throw new Error("Pi session changed unexpectedly");
    const rpc = await this.ensureRpc();
    if (images?.length) {
      const state = await rpc.getState();
      if (!state.model?.input?.includes("image")) throw new Error("Current model does not support image input");
    }
    const result = await rpc.runPrompt(text, this.config.promptTimeoutMs, images);
    if (result.aborted) throw new Error("Pi prompt was aborted");
    return result.text;
  }

  async newPeerSession(peerId: string): Promise<SessionMapping> {
    const resource = this.leaseResource(peerId);
    if (!this.store.tryAcquireLease(resource, `worker:${process.pid}`, process.pid)) {
      throw new Error(`Session is currently owned by a TUI: ${peerId}`);
    }
    const previousPath = this.currentSessionPath;
    const rpc = await this.ensureRpc();
    const result = await rpc.newSession();
    if (result.cancelled) throw new Error("Pi cancelled session creation");
    const state = await rpc.getState();
    if (!state.sessionFile) throw new Error("Pi did not create a persistent session file");
    const title = `${this.config.sessionTitlePrefix} · ${peerId}`;
    await rpc.setSessionName(title);
    const mapping: SessionMapping = { accountId: this.accountId, peerId, sessionPath: state.sessionFile, title, updatedAt: Date.now() };
    this.acquirePathLease(mapping.sessionPath);
    this.store.upsertSession(this.accountId, peerId, mapping.sessionPath, title);
    if (previousPath && previousPath !== mapping.sessionPath) releaseSessionLease(previousPath, this.leaseOwner());
    this.currentPeer = peerId;
    this.currentSessionPath = mapping.sessionPath;
    this.touchLastUsed(peerId);
    return mapping;
  }

  async switchPeerSession(peerId: string, sessionPath: string, title?: string): Promise<SessionMapping> {
    const resource = this.leaseResource(peerId);
    if (!this.store.tryAcquireLease(resource, `worker:${process.pid}`, process.pid)) {
      throw new Error(`Session is currently owned by a TUI: ${peerId}`);
    }
    const previousPath = this.currentSessionPath;
    this.acquirePathLease(sessionPath);
    const rpc = await this.ensureRpc();
    const result = await rpc.switchSession(sessionPath);
    if (result.cancelled) {
      if (sessionPath !== previousPath) releaseSessionLease(sessionPath, this.leaseOwner());
      throw new Error("Pi cancelled session switch");
    }
    const mapping: SessionMapping = {
      accountId: this.accountId,
      peerId,
      sessionPath,
      title: title || this.store.getSession(this.accountId, peerId)?.title || `${this.config.sessionTitlePrefix} · ${peerId}`,
      updatedAt: Date.now(),
    };
    await rpc.setSessionName(mapping.title);
    this.store.upsertSession(this.accountId, peerId, mapping.sessionPath, mapping.title);
    if (previousPath && previousPath !== sessionPath) releaseSessionLease(previousPath, this.leaseOwner());
    this.currentPeer = peerId;
    this.currentSessionPath = mapping.sessionPath;
    return mapping;
  }

  async rename(peerId: string, name: string): Promise<string> {
    await this.ensureSession(peerId);
    const rpc = await this.ensureRpc();
    await rpc.setSessionName(name);
    const mapping = this.store.getSession(this.accountId, peerId);
    if (mapping) this.store.upsertSession(this.accountId, peerId, mapping.sessionPath, name);
    return name;
  }

  async state(peerId: string): Promise<Awaited<ReturnType<RpcClient["getState"]>>> {
    await this.ensureSession(peerId);
    return this.ensureRpc().then((rpc) => rpc.getState());
  }

  async stats(peerId: string): Promise<Awaited<ReturnType<RpcClient["getSessionStats"]>>> {
    await this.ensureSession(peerId);
    return this.ensureRpc().then((rpc) => rpc.getSessionStats());
  }

  async commands(peerId: string): Promise<Awaited<ReturnType<RpcClient["getCommands"]>>> {
    await this.ensureSession(peerId);
    return this.ensureRpc().then((rpc) => rpc.getCommands());
  }

  async models(peerId: string): Promise<Awaited<ReturnType<RpcClient["getAvailableModels"]>>> {
    await this.ensureSession(peerId);
    return this.ensureRpc().then((rpc) => rpc.getAvailableModels());
  }

  async setModel(peerId: string, provider: string, modelId: string): Promise<{ provider: string; id: string }> {
    await this.ensureSession(peerId);
    return this.ensureRpc().then((rpc) => rpc.setModel(provider, modelId));
  }

  async thinkingLevels(peerId: string): Promise<string[]> {
    await this.ensureSession(peerId);
    return this.ensureRpc().then((rpc) => rpc.getAvailableThinkingLevels());
  }

  async setThinkingLevel(peerId: string, level: string): Promise<void> {
    await this.ensureSession(peerId);
    return this.ensureRpc().then((rpc) => rpc.setThinkingLevel(level));
  }

  async stopCurrent(peerId: string): Promise<void> {
    await this.ensureSession(peerId);
    return this.ensureRpc().then((rpc) => rpc.abort());
  }

  async releaseForTui(peerId: string, tuiPid = process.pid): Promise<SessionMapping> {
    const mapping = this.store.getSession(this.accountId, peerId);
    if (!mapping) throw new Error(`No WeChat session found for ${peerId}`);
    const tuiOwner = `tui:${tuiPid}`;
    const lease = readSessionLease(mapping.sessionPath);
    if (lease && lease.owner !== tuiOwner && lease.owner !== this.leaseOwner() && isAlive(lease.pid)) {
      throw new Error("Pi session is leased by another client");
    }
    // Keep the worker's lease until its RPC process has actually exited.
    if (this.currentPeer === peerId || this.currentSessionPath === mapping.sessionPath) {
      const rpc = this.rpc;
      if (rpc) await rpc.stop();
      this.rpc = undefined;
      this.currentPeer = undefined;
      this.currentSessionPath = undefined;
    }
    const transferred = transferSessionLease(mapping.sessionPath, this.leaseOwner(), tuiOwner, tuiPid) ||
      acquireSessionLease(mapping.sessionPath, tuiOwner, tuiPid);
    if (!transferred) throw new Error("Could not transfer the Pi session lease to TUI");
    this.store.releaseLease(this.leaseResource(peerId), `worker:${process.pid}`);
    return mapping;
  }

  async attachAfterTui(peerId: string, tuiPid = process.pid): Promise<SessionMapping> {
    const mapping = this.store.getSession(this.accountId, peerId);
    if (!mapping) throw new Error(`No WeChat session found for ${peerId}`);
    const resource = this.leaseResource(peerId);
    if (!this.store.tryAcquireLease(resource, `worker:${process.pid}`, process.pid)) {
      throw new Error(`Session is still owned by another process: ${peerId}`);
    }
    const previousPath = this.currentSessionPath;
    const tuiOwner = `tui:${tuiPid}`;
    if (!transferSessionLease(mapping.sessionPath, tuiOwner, this.leaseOwner(), process.pid) && !acquireSessionLease(mapping.sessionPath, this.leaseOwner())) {
      throw new Error(`Could not reclaim the Pi session lease from TUI: ${peerId}`);
    }
    const rpc = await this.ensureRpc();
    const result = await rpc.switchSession(mapping.sessionPath);
    if (result.cancelled) {
      releaseSessionLease(mapping.sessionPath, this.leaseOwner());
      throw new Error("Pi cancelled session switch");
    }
    if (previousPath && previousPath !== mapping.sessionPath) releaseSessionLease(previousPath, this.leaseOwner());
    this.currentPeer = peerId;
    this.currentSessionPath = mapping.sessionPath;
    return mapping;
  }

  recoverCrashedTuiLeases(): void {
    for (const mapping of this.store.listSessions()) {
      if (mapping.accountId !== this.accountId) continue;
      const lease = this.store.getLease(this.leaseResource(mapping.peerId));
      if (lease?.owner.startsWith("tui:") && (!isAlive(lease.pid) || readSessionLease(mapping.sessionPath)?.owner !== lease.owner)) {
        this.store.releaseLease(this.leaseResource(mapping.peerId), lease.owner);
      }
    }
  }

  async stop(): Promise<void> {
    const rpc = this.rpc;
    const sessionPath = this.currentSessionPath;
    this.rpc = undefined;
    this.currentPeer = undefined;
    this.currentSessionPath = undefined;
    if (rpc) await rpc.stop();
    if (sessionPath) releaseSessionLease(sessionPath, this.leaseOwner());
    for (const mapping of this.store.listSessions()) {
      if (mapping.accountId === this.accountId) this.store.releaseLease(this.leaseResource(mapping.peerId), `worker:${process.pid}`);
    }
  }

  reclaimIdleSessions(): { reclaimed: number; remaining: number } {
    const idleThreshold = this.config.workerIdleMs || 30 * 60 * 1000;
    const now = Date.now();
    const toRelease: string[] = [];
    for (const mapping of this.store.listSessions()) {
      if (mapping.accountId !== this.accountId) continue;
      const last = this.lastUsed.get(mapping.peerId) ?? mapping.updatedAt;
      if (now - last >= idleThreshold && mapping.peerId !== this.currentPeer) {
        toRelease.push(mapping.peerId);
      }
    }
    for (const peerId of toRelease) {
      const mapping = this.store.getSession(this.accountId, peerId);
      if (mapping) releaseSessionLease(mapping.sessionPath, this.leaseOwner());
      this.store.releaseLease(this.leaseResource(peerId), `worker:${process.pid}`);
      this.lastUsed.delete(peerId);
    }
    return { reclaimed: toRelease.length, remaining: this.store.listSessions().filter((m) => m.accountId === this.accountId).length };
  }

  private touchLastUsed(peerId: string): void {
    this.lastUsed.set(peerId, Date.now());
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
