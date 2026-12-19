import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { extractFileContent } from "../src/ilink/file.js";

describe("WeChat file content extraction", () => {
  it("reads text files directly and removes control characters", async () => {
    const text = await extractFileContent("notes.md", Buffer.from("# 标题\n正文\u0000\n"));
    assert.equal(text, "# 标题\n正文");
  });

  it("uses markitdown for document files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-wechat-file-test-"));
    const markitdown = join(dir, "markitdown");
    writeFileSync(markitdown, "#!/bin/sh\nprintf '# PDF 内容\\n'\n");
    chmodSync(markitdown, 0o755);
    const old = process.env.PI_WECHAT_MARKITDOWN;
    process.env.PI_WECHAT_MARKITDOWN = markitdown;
    try {
      const text = await extractFileContent("report.pdf", Buffer.from("fixture-pdf"));
      assert.equal(text, "# PDF 内容");
    } finally {
      if (old === undefined) delete process.env.PI_WECHAT_MARKITDOWN;
      else process.env.PI_WECHAT_MARKITDOWN = old;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns empty content when parsing is unavailable", async () => {
    const old = process.env.PI_WECHAT_MARKITDOWN;
    process.env.PI_WECHAT_MARKITDOWN = "/nonexistent/markitdown";
    try {
      const text = await extractFileContent("report.pdf", Buffer.from("fixture-pdf"));
      assert.equal(text, "");
    } finally {
      if (old === undefined) delete process.env.PI_WECHAT_MARKITDOWN;
      else process.env.PI_WECHAT_MARKITDOWN = old;
    }
  });
});
