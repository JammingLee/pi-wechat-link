import assert from "node:assert/strict";
import { describe, it } from "node:test";
import wechatExtension, { lookupSession } from "../src/extension.js";

describe("WeChat extension resume policy", () => {
  it("fails open when the daemon is unavailable", async () => {
    const result = await lookupSession("/tmp/missing.sock", "/tmp/session.jsonl", async () => {
      throw new Error("connect ENOENT");
    });
    assert.equal(result, null);
  });

  it("returns a managed session mapping when the daemon is available", async () => {
    const mapping = {
      accountId: "account",
      peerId: "owner",
      sessionPath: "/tmp/session.jsonl",
      title: "微信",
      updatedAt: 1,
    };
    const result = await lookupSession("/tmp/wechat.sock", "/tmp/session.jsonl", async () => mapping);
    assert.deepEqual(result, mapping);
  });
});

// Exercise the hooks registered with Pi, without starting a real TUI or daemon.
describe("TUI session ownership hooks", () => {
  it("claims ordinary sessions, releases the old session on resume, and retains a lease during reload", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { readSessionLease } = await import("pi-bridge-core");
    const dir = mkdtempSync(join(tmpdir(), "pi-tui-hooks-"));
    const oldAgent = process.env.PI_CODING_AGENT_DIR;
    const oldHome = process.env.PI_WECHAT_HOME;
    process.env.PI_CODING_AGENT_DIR = dir;
    process.env.PI_WECHAT_HOME = dir;
    const hooks = new Map<string, (...args: any[]) => any>();
    const pi = { on: (name: string, handler: (...args: any[]) => any) => hooks.set(name, handler), registerCommand: () => {} };
    let current = join(dir, "first.jsonl");
    const ctx = { mode: "tui", sessionManager: { getSessionFile: () => current }, isIdle: () => true, ui: { notify: () => {} }, shutdown: () => assert.fail("must not shut down") };
    try {
      wechatExtension(pi as any);
      await hooks.get("session_start")!({}, ctx);
      assert.equal(readSessionLease(current)?.owner, "tui:" + process.pid);
      const first = current;
      const target = join(dir, "second.jsonl");
      assert.equal(await hooks.get("session_before_switch")!({ reason: "resume", targetSessionFile: target }, ctx), undefined);
      await hooks.get("session_shutdown")!({ reason: "resume", targetSessionFile: target }, ctx);
      assert.equal(readSessionLease(first), undefined);
      assert.equal(readSessionLease(target)?.owner, "tui:" + process.pid);
      current = target;
      await hooks.get("session_start")!({}, ctx);
      await hooks.get("session_shutdown")!({ reason: "reload" }, ctx);
      assert.equal(readSessionLease(current)?.owner, "tui:" + process.pid);
      await hooks.get("session_shutdown")!({ reason: "quit" }, ctx);
      assert.equal(readSessionLease(current), undefined);
    } finally {
      if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldAgent;
      if (oldHome === undefined) delete process.env.PI_WECHAT_HOME; else process.env.PI_WECHAT_HOME = oldHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps Pi native resume flow for ordinary sessions while managed QQ sessions still wait for idle", async () => {
    const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { readSessionLease } = await import("pi-bridge-core");
    const dir = mkdtempSync(join(tmpdir(), "pi-tui-native-"));
    const oldAgent = process.env.PI_CODING_AGENT_DIR;
    const oldHome = process.env.PI_WECHAT_HOME;
    process.env.PI_CODING_AGENT_DIR = dir;
    process.env.PI_WECHAT_HOME = dir;
    const hooks = new Map<string, (...args: any[]) => any>();
    const pi = { on: (name: string, handler: (...args: any[]) => any) => hooks.set(name, handler), registerCommand: () => {} };
    const first = join(dir, "first.jsonl");
    const second = join(dir, "second.jsonl");
    const qqSession = join(dir, "qq-session.jsonl");
    mkdirSync(join(dir, "qq"), { recursive: true });
    writeFileSync(join(dir, "qq", "state.json"), JSON.stringify({ sessions: { qq: qqSession } }));
    const notices: Array<{ text: string; level: string }> = [];
    const ctx = {
      mode: "tui",
      sessionManager: { getSessionFile: () => first },
      isIdle: () => false,
      ui: { notify: (text: string, level: string) => notices.push({ text, level }) },
      shutdown: () => assert.fail("must not shut down"),
    };
    try {
      wechatExtension(pi as any);
      await hooks.get("session_start")!({}, ctx);
      assert.equal(readSessionLease(first)?.owner, "tui:" + process.pid);

      // Ordinary local sessions follow Pi's native resume flow even while not idle.
      assert.equal(await hooks.get("session_before_switch")!({ reason: "resume", targetSessionFile: second }, ctx), undefined);
      assert.equal(readSessionLease(second)?.owner, "tui:" + process.pid);
      await hooks.get("session_shutdown")!({ reason: "resume", targetSessionFile: second }, ctx);
      assert.equal(readSessionLease(first), undefined);

      // QQ-managed sessions still require the TUI to be idle before handoff.
      const qqResult = await hooks.get("session_before_switch")!({ reason: "resume", targetSessionFile: qqSession }, ctx);
      assert.deepEqual(qqResult, { cancel: true });
      assert.ok(notices.some((note) => note.text === "Wait for the current response before switching sessions"));
      assert.equal(readSessionLease(qqSession), undefined);
    } finally {
      if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldAgent;
      if (oldHome === undefined) delete process.env.PI_WECHAT_HOME; else process.env.PI_WECHAT_HOME = oldHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cancels a switch to a live writer and blocks input after lease loss", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { acquireSessionLease, releaseSessionLease } = await import("pi-bridge-core");
    const dir = mkdtempSync(join(tmpdir(), "pi-tui-conflict-"));
    const oldAgent = process.env.PI_CODING_AGENT_DIR;
    const oldHome = process.env.PI_WECHAT_HOME;
    process.env.PI_CODING_AGENT_DIR = dir;
    process.env.PI_WECHAT_HOME = dir;
    const hooks = new Map<string, (...args: any[]) => any>();
    const pi = { on: (name: string, handler: (...args: any[]) => any) => hooks.set(name, handler), registerCommand: () => {} };
    const current = join(dir, "owned.jsonl");
    let shutdown = false;
    const ctx = { mode: "tui", sessionManager: { getSessionFile: () => current }, isIdle: () => true, ui: { notify: () => {} }, shutdown: () => { shutdown = true; } };
    try {
      wechatExtension(pi as any);
      acquireSessionLease(current, "wechat:test");
      assert.deepEqual(await hooks.get("session_before_switch")!({ reason: "resume", targetSessionFile: current }, ctx), { cancel: true });
      await hooks.get("session_start")!({}, ctx);
      assert.equal(shutdown, true);
      assert.deepEqual(await hooks.get("input")!({}, ctx), { action: "handled" });
      assert.equal((await hooks.get("tool_call")!({}, ctx)).block, true);
      releaseSessionLease(current, "wechat:test");
    } finally {
      if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldAgent;
      if (oldHome === undefined) delete process.env.PI_WECHAT_HOME; else process.env.PI_WECHAT_HOME = oldHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
