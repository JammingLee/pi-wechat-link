import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { appendLog } from "../src/util.js";

describe("log rotation", () => {
  it("rotates daemon logs after 5 MB", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-wechat-log-"));
    const path = join(dir, "daemon.log");
    try {
      appendLog(path, "info", "x".repeat(5 * 1024 * 1024 + 1));
      appendLog(path, "info", "after rotation");
      assert.ok(existsSync(`${path}.1`));
      assert.ok(statSync(`${path}.1`).size > 5 * 1024 * 1024);
      assert.ok(statSync(path).size < 1024);
      assert.match(readFileSync(path, "utf8"), /after rotation/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
