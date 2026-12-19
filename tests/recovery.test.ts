import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Store } from "../src/store/database.js";

describe("abnormal shutdown recovery", () => {
  it("recovers an outbox row left in sending state by SIGKILL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-wechat-sigkill-"));
    const path = join(dir, "state.sqlite");
    try {
      const storeUrl = new URL("../src/store/database.js", import.meta.url).href;
      const code = `import { Store } from ${JSON.stringify(storeUrl)}; const store = new Store(process.argv[1]); store.enqueueOutbox("account", "owner", "client-1", "hello"); const row = store.nextOutbox(); store.markOutboxSending(row.id); process.kill(process.pid, "SIGKILL");`;
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", code, path], { stdio: "ignore" });
        child.on("error", reject);
        child.on("exit", (code, signal) => {
          if (signal === "SIGKILL") resolve();
          else reject(new Error(`expected SIGKILL, got code=${code} signal=${signal}`));
        });
      });
      const reopened = new Store(path);
      assert.equal(reopened.recoverSendingOutbox(), 1);
      assert.equal(reopened.nextOutbox()?.text, "hello");
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
