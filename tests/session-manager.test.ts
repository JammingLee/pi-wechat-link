import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { acquireSessionLease, readSessionLease, releaseSessionLease } from "pi-bridge-core";
import { DEFAULT_CONFIG } from "../src/config.js";
import { PiSessionManager } from "../src/pi/session-manager.js";
import { Store } from "../src/store/database.js";

it("preserves ownership over 100 WeChat/TUI handoffs and rejects images for text-only models", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-wechat-handoff-"));
  const names = ["PI_CODING_AGENT_DIR", "PI_WECHAT_HOME", "PI_CLI_PATH", "FAKE_PI_SESSION_DIR", "FAKE_PI_TEXT_ONLY"] as const;
  const saved = names.map((name) => process.env[name]);
  const wrapper = join(dir, "fake-pi");
  writeFileSync(wrapper, "#!/bin/sh\nexec " + process.execPath + " " + resolve("tests/fixtures/fake-pi.mjs") + ' "$@"\n');
  chmodSync(wrapper, 0o755);
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.PI_WECHAT_HOME = dir;
  process.env.PI_CLI_PATH = wrapper;
  process.env.FAKE_PI_SESSION_DIR = dir;
  process.env.FAKE_PI_TEXT_ONLY = "1";
  const store = new Store(join(dir, "state.sqlite"));
  const manager = new PiSessionManager(store, DEFAULT_CONFIG, "bot", dir);
  try {
    const mapping = await manager.ensureSession("owner");
    const worker = "wechat:" + process.pid;
    const tui = "tui:" + process.pid;
    for (let i = 0; i < 100; i++) {
      await manager.releaseForTui("owner");
      assert.equal(readSessionLease(mapping.sessionPath)?.owner, tui);
      assert.equal(acquireSessionLease(mapping.sessionPath, worker), false);
      await manager.attachAfterTui("owner");
      assert.equal(readSessionLease(mapping.sessionPath)?.owner, worker);
      assert.equal(acquireSessionLease(mapping.sessionPath, tui), false);
    }
    await assert.rejects(manager.run("owner", "describe", [{ type: "image", data: "AA==", mimeType: "image/png" }]), /does not support image input/);
    assert.equal(await manager.run("owner", "hello"), "echo:hello");
    releaseSessionLease(mapping.sessionPath, worker);
    acquireSessionLease(mapping.sessionPath, "tui:other");
    await assert.rejects(manager.run("owner", "must not write"), /leased by another client/);
    releaseSessionLease(mapping.sessionPath, "tui:other");
  } finally {
    await manager.stop();
    store.close();
    names.forEach((name, i) => { if (saved[i] === undefined) delete process.env[name]; else process.env[name] = saved[i]; });
    rmSync(dir, { recursive: true, force: true });
  }
});
