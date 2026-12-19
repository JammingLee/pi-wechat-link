import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SessionMapping } from "./types.js";
import { getPaths } from "./config.js";
import { ipcRequest } from "./daemon/ipc.js";
import { acquireSessionLease, isQqSessionPath, readSessionLease, releaseSessionLease, requestSessionHandoff } from "pi-bridge-core";

const tuiOwner = `tui:${process.pid}`;

export async function lookupSession(
  socketPath: string,
  sessionPath: string,
  request: typeof ipcRequest = ipcRequest,
): Promise<SessionMapping | null> {
  try {
    return (await request(socketPath, { type: "lookup", sessionPath })) as SessionMapping | null;
  } catch {
    // Native Pi session switching must remain available when the optional WeChat daemon is stopped.
    return null;
  }
}

export default function wechatExtension(pi: ExtensionAPI) {
  const socketPath = getPaths().socketFile;
  const leasedPaths = new Set<string>();

  async function claimTuiLease(sessionPath: string): Promise<void> {
    const current = readSessionLease(sessionPath);
    if (current?.owner === tuiOwner) { leasedPaths.add(sessionPath); return; }
    if (acquireSessionLease(sessionPath, tuiOwner)) { leasedPaths.add(sessionPath); return; }
    if (current?.owner.startsWith("qq:") && isQqSessionPath(sessionPath)) {
      const handoff = await requestSessionHandoff(sessionPath, 35_000, { owner: tuiOwner, pid: process.pid });
      if (!handoff.requested) throw new Error("QQ could not hand off this session");
      leasedPaths.add(sessionPath);
      return;
    }
    if (!acquireSessionLease(sessionPath, tuiOwner)) {
      const owner = readSessionLease(sessionPath)?.owner || "another client";
      throw new Error(`Pi session is currently in use by ${owner}`);
    }
    leasedPaths.add(sessionPath);
  }

  async function releaseTuiLease(sessionPath: string): Promise<void> {
    try {
      const mapping = await lookupSession(socketPath, sessionPath);
      if (mapping && readSessionLease(sessionPath)?.owner === tuiOwner) {
        await ipcRequest(socketPath, { type: "detach", peerId: mapping.peerId, sessionPath, pid: process.pid }, 10_000);
      }
    } finally {
      releaseSessionLease(sessionPath, tuiOwner);
      leasedPaths.delete(sessionPath);
    }
  }

  async function prepareSession(sessionPath: string, mapping?: SessionMapping | null): Promise<void> {
    const resolved = mapping === undefined ? await lookupSession(socketPath, sessionPath) : mapping;
    if (resolved) await ipcRequest(socketPath, { type: "resume", peerId: resolved.peerId, pid: process.pid });
    await claimTuiLease(sessionPath);
  }

  pi.registerCommand("wechat", {
    description: "Manage the WeChat bridge: status, resume, detach, send, login",
    getArgumentCompletions: (prefix) => {
      const commands = ["status", "resume", "detach", "send", "login"];
      return commands.filter((command) => command.startsWith(prefix)).map((value) => ({ value, label: value }));
    },
    handler: async (args, ctx) => {
      const [subcommand, ...rest] = args.trim().split(/\s+/);
      const value = rest.join(" ").trim();
      try {
        switch (subcommand || "status") {
          case "status": {
            const status = (await ipcRequest(socketPath, { type: "status" })) as {
              configured: boolean;
              connected: boolean;
              accountId: string;
              queue: { pending: number; interrupted: number; outboxPending: number; sessions: number };
              lastError: string | null;
            };
            ctx.ui.notify(
              `WeChat ${status.configured ? "configured" : "not configured"} · ${status.connected ? "connected" : "disconnected"}\n` +
                `pending=${status.queue.pending} interrupted=${status.queue.interrupted} outbox=${status.queue.outboxPending} sessions=${status.queue.sessions}` +
                (status.lastError ? `\nlast error: ${status.lastError}` : ""),
              status.configured ? "info" : "warning",
            );
            break;
          }
          case "login":
            ctx.ui.notify("Run `wechatctl login` in a terminal, scan the QR code, then `/wechat status`.", "info");
            break;
          case "resume": {
            if (ctx.mode !== "tui") throw new Error("`/wechat resume` requires interactive Pi");
            await ctx.waitForIdle();
            const mapping = (await ipcRequest(socketPath, { type: "resume", peerId: value || undefined, pid: process.pid })) as SessionMapping;
            await claimTuiLease(mapping.sessionPath);
            let attached = ctx.sessionManager.getSessionFile() === mapping.sessionPath;
            try {
              if (!attached) {
                const result = await ctx.switchSession(mapping.sessionPath, {
                  withSession: async (replacement) => replacement.ui.notify("WeChat session attached: " + mapping.peerId, "info"),
                });
                if (result.cancelled) throw new Error("Pi cancelled the session switch");
                attached = true;
              } else ctx.ui.notify("WeChat session attached: " + mapping.peerId, "info");
            } finally {
              if (!attached) await releaseTuiLease(mapping.sessionPath);
            }
            break;
          }
          case "detach": {
            const sessionPath = ctx.sessionManager.getSessionFile();
            if (!sessionPath) throw new Error("Current Pi session is not persistent");
            const mapping = await lookupSession(socketPath, sessionPath);
            if (!mapping) throw new Error("Current session is not managed by WeChat");
            // The shutdown hook runs after the current agent has stopped. Only
            // then may the background worker reclaim the session file.
            await ctx.newSession({
              withSession: async (replacement) => replacement.ui.notify("WeChat session returned to background: " + mapping.peerId, "info"),
            });
            break;
          }
          case "send": {
            if (!value) throw new Error("Usage: /wechat send <message>");
            const result = (await ipcRequest(socketPath, { type: "send", text: value })) as { peerId: string; queued: number };
            ctx.ui.notify(`Queued ${result.queued} WeChat reply chunk(s) for ${result.peerId}`, "info");
            break;
          }
          default:
            ctx.ui.notify("Usage: /wechat [status|resume|detach|send <text>|login]", "warning");
        }
      } catch (error) {
        ctx.ui.notify(`WeChat: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    const sessionPath = ctx.sessionManager.getSessionFile();
    if (!sessionPath) return;
    try {
      await prepareSession(sessionPath);
    } catch (error) {
      ctx.ui.notify("Cannot safely attach session: " + (error instanceof Error ? error.message : String(error)), "error");
      ctx.shutdown();
    }
  });

  pi.on("session_before_switch", async (event, ctx) => {
    if (ctx.mode !== "tui" || event.reason !== "resume" || !event.targetSessionFile) return;
    try {
      const target = event.targetSessionFile;
      const mapping = await lookupSession(socketPath, target);
      const managed = Boolean(mapping) || isQqSessionPath(target);
      if (managed && !ctx.isIdle()) {
        ctx.ui.notify("Wait for the current response before switching sessions", "warning");
        return { cancel: true };
      }
      // Ordinary local sessions keep Pi's native resume flow; only the shared
      // lease is maintained so the bridge cannot take over a session silently.
      await prepareSession(target, mapping);
    } catch (error) {
      ctx.ui.notify("Cannot attach session: " + (error instanceof Error ? error.message : String(error)), "error");
      return { cancel: true };
    }
  });

  pi.on("input", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    const sessionPath = ctx.sessionManager.getSessionFile();
    if (!sessionPath) return;
    try {
      // A cancelled switch can leave a prepared target. Return those leases
      // before accepting more input in the original session.
      for (const path of leasedPaths) if (path !== sessionPath) await releaseTuiLease(path);
      await claimTuiLease(sessionPath);
    } catch (error) {
      ctx.ui.notify("Session is unavailable: " + (error instanceof Error ? error.message : String(error)), "error");
      return { action: "handled" as const };
    }
  });

  pi.on("tool_call", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    const sessionPath = ctx.sessionManager.getSessionFile();
    if (sessionPath && readSessionLease(sessionPath)?.owner !== tuiOwner) {
      return { block: true, reason: "Session ownership was lost", terminate: true };
    }
  });

  pi.on("session_shutdown", async (event, ctx) => {
    if (ctx.mode !== "tui" || event.reason === "reload") return;
    const sessionPath = ctx.sessionManager.getSessionFile();
    if (!sessionPath || (event.reason === "resume" && event.targetSessionFile === sessionPath)) return;
    try { await releaseTuiLease(sessionPath); }
    catch (error) { ctx.ui.notify("WeChat detach failed: " + (error instanceof Error ? error.message : String(error)), "warning"); }
    if (event.reason === "quit") {
      for (const path of leasedPaths) {
        try { await releaseTuiLease(path); } catch {}
      }
    }
  });
}
