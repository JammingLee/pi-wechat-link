import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SessionMapping } from "./types.js";
import { getPaths } from "./config.js";
import { ipcRequest } from "./daemon/ipc.js";

let resumeInProgress = false;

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
            resumeInProgress = true;
            try {
              const mapping = (await ipcRequest(socketPath, { type: "resume", peerId: value || undefined, pid: process.pid })) as SessionMapping;
              const current = ctx.sessionManager.getSessionFile();
              if (current !== mapping.sessionPath) {
                const result = await ctx.switchSession(mapping.sessionPath, {
                  withSession: async (replacement) => replacement.ui.notify(`WeChat session attached: ${mapping.peerId}`, "info"),
                });
                if (result.cancelled) throw new Error("Pi cancelled the session switch");
              } else {
                ctx.ui.notify(`WeChat session attached: ${mapping.peerId}`, "info");
              }
            } finally {
              resumeInProgress = false;
            }
            break;
          }
          case "detach": {
            const sessionPath = ctx.sessionManager.getSessionFile();
            if (!sessionPath) throw new Error("Current Pi session is not persistent");
            const mapping = await lookupSession(socketPath, sessionPath);
            if (!mapping) throw new Error("Current session is not managed by WeChat");
            await ipcRequest(socketPath, { type: "detach", peerId: mapping.peerId, sessionPath, pid: process.pid });
            await ctx.newSession({
              withSession: async (replacement) => replacement.ui.notify(`WeChat session returned to background: ${mapping.peerId}`, "info"),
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
      const mapping = await lookupSession(socketPath, sessionPath);
      if (mapping) await ipcRequest(socketPath, { type: "resume", peerId: mapping.peerId, pid: process.pid });
    } catch {
      // The daemon may be stopped; normal Pi use must remain available.
    }
  });

  pi.on("session_before_switch", async (event, ctx) => {
    if (ctx.mode !== "tui" || event.reason !== "resume" || !event.targetSessionFile) return;
    try {
      const mapping = await lookupSession(socketPath, event.targetSessionFile);
      if (!mapping) return;
      if (!ctx.isIdle()) return { cancel: true };
      await ipcRequest(socketPath, { type: "resume", peerId: mapping.peerId, pid: process.pid });
      resumeInProgress = true;
    } catch (error) {
      return { cancel: true, reason: error instanceof Error ? error.message : String(error) };
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (ctx.mode !== "tui" || resumeInProgress) return;
    const sessionPath = ctx.sessionManager.getSessionFile();
    if (!sessionPath) return;
    try {
      const mapping = await lookupSession(socketPath, sessionPath);
      if (!mapping) return;
      await ipcRequest(socketPath, { type: "detach", peerId: mapping.peerId, sessionPath, pid: process.pid }, 10_000);
    } catch {
      // Daemon recovery will reclaim a dead TUI lease.
    }
  });
}
