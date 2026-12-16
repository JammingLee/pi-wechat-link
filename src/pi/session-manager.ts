import { getAgentDir, getPaths } from "../config.js";
import type { Store } from "../store/database.js";
import type { SessionMapping, WechatConfig } from "../types.js";
import { RpcClient } from "./rpc-client.js";

export class PiSessionManager {
  private rpc?: RpcClient;
  private currentPeer?: string;
  private currentSessionPath?: string;
  private readonly accountId: string;
  private readonly paths: ReturnType<typeof getPaths>;
  private readonly cwd: string;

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
    const rpc = await this.ensureRpc();
    let mapping = this.store.getSession(this.accountId, peerId);
    if (!mapping) {
      const result = await rpc.newSession();
      if (result.cancelled) throw new Error("Pi cancelled session creation");
      const state = await rpc.getState();
      if (!state.sessionFile) throw new Error("Pi did not create a persistent session file");
      const title = `${this.config.sessionTitlePrefix} · ${peerId}`;
      await rpc.setSessionName(title);
      mapping = { accountId: this.accountId, peerId, sessionPath: state.sessionFile, title, updatedAt: Date.now() };
      this.store.upsertSession(this.accountId, peerId, mapping.sessionPath, title);
    } else if (mapping.sessionPath !== this.currentSessionPath) {
      const result = await rpc.switchSession(mapping.sessionPath);
      if (result.cancelled) throw new Error("Pi cancelled session switch");
    }
    this.currentPeer = peerId;
    this.currentSessionPath = mapping.sessionPath;
    return mapping;
  }

  async run(peerId: string, text: string): Promise<string> {
    const mapping = await this.ensureSession(peerId);
    if (mapping.sessionPath !== this.currentSessionPath) throw new Error("Pi session changed unexpectedly");
    const rpc = await this.ensureRpc();
    const result = await rpc.runPrompt(text);
    if (result.aborted) throw new Error("Pi prompt was aborted");
    return result.text;
  }

  async releaseForTui(peerId: string): Promise<SessionMapping> {
    const mapping = this.store.getSession(this.accountId, peerId);
    if (!mapping) throw new Error(`No WeChat session found for ${peerId}`);
    if (this.currentPeer === peerId || this.currentSessionPath === mapping.sessionPath) {
      const rpc = this.rpc;
      this.rpc = undefined;
      this.currentPeer = undefined;
      this.currentSessionPath = undefined;
      if (rpc) await rpc.stop();
    }
    this.store.releaseLease(this.leaseResource(peerId), `worker:${process.pid}`);
    return mapping;
  }

  async attachAfterTui(peerId: string): Promise<SessionMapping> {
    const mapping = this.store.getSession(this.accountId, peerId);
    if (!mapping) throw new Error(`No WeChat session found for ${peerId}`);
    const resource = this.leaseResource(peerId);
    if (!this.store.tryAcquireLease(resource, `worker:${process.pid}`, process.pid)) {
      throw new Error(`Session is still owned by another process: ${peerId}`);
    }
    const rpc = await this.ensureRpc();
    const result = await rpc.switchSession(mapping.sessionPath);
    if (result.cancelled) throw new Error("Pi cancelled session switch");
    this.currentPeer = peerId;
    this.currentSessionPath = mapping.sessionPath;
    return mapping;
  }

  recoverCrashedTuiLeases(): void {
    for (const mapping of this.store.listSessions()) {
      if (mapping.accountId !== this.accountId) continue;
      const lease = this.store.getLease(this.leaseResource(mapping.peerId));
      if (lease?.owner.startsWith("tui:") && !isAlive(lease.pid)) {
        this.store.releaseLease(this.leaseResource(mapping.peerId), lease.owner);
      }
    }
  }

  async stop(): Promise<void> {
    const rpc = this.rpc;
    this.rpc = undefined;
    this.currentPeer = undefined;
    this.currentSessionPath = undefined;
    if (rpc) await rpc.stop();
    for (const mapping of this.store.listSessions()) {
      if (mapping.accountId === this.accountId) this.store.releaseLease(this.leaseResource(mapping.peerId), `worker:${process.pid}`);
    }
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
