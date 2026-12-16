import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { IpcServer, ipcRequest } from "../src/daemon/ipc.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("IPC", () => {
  it("round-trips a command over a Unix socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-wechat-ipc-"));
    dirs.push(dir);
    const socketPath = join(dir, "wechat.sock");
    const server = new IpcServer(socketPath, (command) => ({ received: command.type }));
    await server.start();
    const result = await ipcRequest(socketPath, { type: "status" });
    assert.deepEqual(result, { received: "status" });
    await server.stop();
  });
});
