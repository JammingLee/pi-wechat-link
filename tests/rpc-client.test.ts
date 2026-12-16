import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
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
    const client = new RpcClient({
      cliPath: process.execPath,
      args: [fixture],
      cwd: dir,
      env: { ...process.env, FAKE_PI_SESSION_DIR: dir },
      requestTimeoutMs: 5_000,
    });
    await client.start();
    await client.newSession();
    const state = await client.getState();
    assert.match(state.sessionFile || "", /fake-.*\.jsonl$/);
    const result = await client.runPrompt("hello", 5_000);
    assert.equal(result.text, "echo:hello");
    assert.equal(result.aborted, false);
    await client.switchSession(state.sessionFile!);
    assert.equal((await client.getState()).sessionFile, state.sessionFile);
    await client.stop();
  });
});
