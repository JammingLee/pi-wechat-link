import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { RpcSessionState } from "@earendil-works/pi-coding-agent";
import { RpcClient } from "../src/pi/rpc-client.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Pi RPC client", () => {
  it("creates and resumes sessions and extracts the final assistant text", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-wechat-rpc-"));
    dirs.push(dir);
    const fixture = resolve("tests/fixtures/fake-pi.mjs");
    chmodSync(fixture, 0o755);
    const oldSessionFile = process.env.PI_SESSION_FILE;
    const oldSessionId = process.env.PI_SESSION_ID;
    const oldSessionName = process.env.PI_SESSION_NAME;
    process.env.PI_SESSION_FILE = "/tmp/user-active-session.jsonl";
    process.env.PI_SESSION_ID = "user-active-session";
    process.env.PI_SESSION_NAME = "user-active-name";
    const client = new RpcClient({
      cliPath: process.execPath,
      args: [fixture],
      cwd: dir,
      env: { ...process.env, FAKE_PI_SESSION_DIR: dir },
      requestTimeoutMs: 5_000,
    });
    try {
      await client.start();
      const initialState = (await client.getState()) as RpcSessionState & {
        inheritedSessionFile?: string | null;
        inheritedSessionId?: string | null;
        inheritedSessionName?: string | null;
      };
      assert.equal(initialState.inheritedSessionFile, null);
      assert.equal(initialState.inheritedSessionId, null);
      assert.equal(initialState.inheritedSessionName, null);
      await client.newSession();
      const state = await client.getState();
      assert.match(state.sessionFile || "", /fake-.*\.jsonl$/);
      const result = await client.runPrompt("hello", 5_000);
      assert.equal(result.text, "echo:hello");
      assert.equal(result.aborted, false);
      await client.switchSession(state.sessionFile!);
      assert.equal((await client.getState()).sessionFile, state.sessionFile);
    } finally {
      await client.stop();
      if (oldSessionFile === undefined) delete process.env.PI_SESSION_FILE;
      else process.env.PI_SESSION_FILE = oldSessionFile;
      if (oldSessionId === undefined) delete process.env.PI_SESSION_ID;
      else process.env.PI_SESSION_ID = oldSessionId;
      if (oldSessionName === undefined) delete process.env.PI_SESSION_NAME;
      else process.env.PI_SESSION_NAME = oldSessionName;
    }
  });

  it("cleans up the pending run after a prompt rejection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-wechat-rpc-reject-"));
    dirs.push(dir);
    const fixture = resolve("tests/fixtures/fake-pi.mjs");
    chmodSync(fixture, 0o755);
    const client = new RpcClient({
      cliPath: process.execPath,
      args: [fixture],
      cwd: dir,
      env: { ...process.env, FAKE_PI_SESSION_DIR: dir, FAKE_PI_REJECT_FIRST_PROMPT: "1" },
      requestTimeoutMs: 5_000,
    });
    try {
      await client.start();
      await assert.rejects(() => client.runPrompt("first", 5_000), /fake prompt failure/);
      const result = await client.runPrompt("second", 5_000);
      assert.equal(result.text, "echo:second");
    } finally {
      await client.stop();
    }
  });
});
